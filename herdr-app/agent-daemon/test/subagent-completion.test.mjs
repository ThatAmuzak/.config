import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_AUTO_CLOSE_QUIET_MS,
  createSubagentCompletionTracker,
  getCompletionSnapshot,
  inspectOutboundReportCommand,
  isAutoCloseEligible,
  isBlockedReportText,
  recordEvent,
  recordOutboundReport,
} from "../src/subagent-completion.mjs";

function makeClock(initial = 10_000) {
  let now = initial;
  return {
    now: () => now,
    advance(ms) {
      now += ms;
      return now;
    },
    set(ms) {
      now = ms;
      return now;
    },
  };
}

test("happy path: daemon_message outbound report + final assistant response + >=1000ms quiet", () => {
  const clock = makeClock(10_000);
  const tracker = createSubagentCompletionTracker({
    sessionId: "sess_child1",
    now: clock.now,
  });

  recordEvent(tracker, { type: "session_ready", ts: clock.now() });
  assert.equal(isAutoCloseEligible(tracker, clock.now()), false);

  recordEvent(tracker, { type: "user_message", text: "Do task", ts: clock.advance(10) });
  recordEvent(tracker, { type: "turn_started", ts: clock.advance(10) });
  recordEvent(tracker, {
    type: "tool_start",
    toolCallId: "tc1",
    toolName: "bash",
    args: { command: 'hc-msg sess_parent "Implemented X. Validation passed."' },
    ts: clock.advance(100),
  });

  const recorded = recordOutboundReport(tracker, {
    target: "sess_parent",
    text: "Implemented X. Validation passed.",
    via: "daemon_message",
    ts: clock.advance(50),
  });
  assert.equal(recorded, true);

  recordEvent(tracker, {
    type: "tool_done",
    toolCallId: "tc1",
    toolName: "bash",
    exitCode: 0,
    ts: clock.advance(50),
  });

  // Still in turn and no final assistant response yet.
  assert.equal(getCompletionSnapshot(tracker).readyForAutoClose, false);
  assert.equal(isAutoCloseEligible(tracker, clock.now()), false);

  recordEvent(tracker, { type: "message_start", role: "assistant", ts: clock.advance(50) });
  recordEvent(tracker, { type: "text_delta", delta: "Reported back to parent.", ts: clock.advance(50) });
  recordEvent(tracker, {
    type: "message_end",
    role: "assistant",
    text: "Reported back to parent.",
    stopReason: "end_turn",
    ts: clock.advance(50),
  });
  recordEvent(tracker, { type: "turn_completed", aborted: false, ts: clock.advance(30) });

  const doneAt = clock.now();
  const snap0 = getCompletionSnapshot(tracker, doneAt);
  assert.equal(snap0.reportSent, true);
  assert.equal(snap0.reportSource, "daemon_message");
  assert.equal(snap0.reportBlocked, false);
  assert.equal(snap0.hasFinalAssistantResponse, true);
  assert.equal(snap0.turnCompletedNormally, true);
  assert.equal(snap0.readyForAutoClose, true);
  assert.equal(snap0.autoCloseEligible, false);
  assert.equal(snap0.reason, "quiet_window_pending");
  assert.equal(snap0.quietSince, doneAt);
  assert.equal(snap0.autoCloseAfterAt, doneAt + DEFAULT_AUTO_CLOSE_QUIET_MS);

  // Passive usage_update during quiet window does not delay auto-close.
  recordEvent(tracker, { type: "usage_update", usage: { totalTokens: 1234 }, ts: clock.advance(200) });
  assert.equal(isAutoCloseEligible(tracker, doneAt + 999), false);
  assert.equal(isAutoCloseEligible(tracker, doneAt + 1000), true);

  const snapReady = getCompletionSnapshot(tracker, doneAt + 1000);
  assert.equal(snapReady.autoCloseEligible, true);
  assert.equal(snapReady.state, "eligible");
  assert.equal(snapReady.reason, "eligible");
  assert.equal(isAutoCloseEligible(snapReady, doneAt + 1000), true);
  assert.equal(isAutoCloseEligible(snapReady, doneAt + 999), false);
});

test("tool-call fallback detects hc send and hc-msg directly when daemon_message is absent", () => {
  const clock = makeClock(20_000);
  const tracker = createSubagentCompletionTracker({
    sessionId: "sess_child2",
    now: clock.now,
  });

  recordEvent(tracker, { type: "turn_started", ts: clock.now() });
  recordEvent(tracker, {
    type: "tool_start",
    toolCallId: "tc_send",
    toolName: "run_command",
    args: { CommandLine: 'hc send t1w "Implemented feature Y. Tests pass."' },
    ts: clock.advance(50),
  });
  recordEvent(tracker, {
    type: "tool_done",
    toolCallId: "tc_send",
    toolName: "run_command",
    exitCode: 0,
    ts: clock.advance(50),
  });
  recordEvent(tracker, {
    type: "message_end",
    role: "assistant",
    text: "All done and sent report.",
    stopReason: "stop",
    ts: clock.advance(50),
  });
  recordEvent(tracker, { type: "turn_completed", aborted: false, ts: clock.advance(50) });

  const doneAt = clock.now();
  const snap = getCompletionSnapshot(tracker, doneAt + 1000);
  assert.equal(snap.reportSent, true);
  assert.equal(snap.reportSource, "tool_call");
  assert.equal(snap.reportTarget, "t1w");
  assert.equal(snap.autoCloseEligible, true);
});

test("report-sent path works for non-daemon hc terminal target", () => {
  const clock = makeClock(30_000);
  const tracker = createSubagentCompletionTracker({ sessionId: "sess_child3", now: clock.now });

  recordEvent(tracker, { type: "turn_started", ts: clock.now() });
  recordOutboundReport(tracker, {
    target: "t4c",
    text: "Implemented Z. Checks passed.",
    via: "report_sent",
    ts: clock.advance(50),
  });
  recordEvent(tracker, {
    type: "message_end",
    role: "assistant",
    text: "Completed.",
    ts: clock.advance(50),
  });
  recordEvent(tracker, { type: "turn_completed", aborted: false, ts: clock.advance(20) });

  assert.equal(isAutoCloseEligible(tracker, clock.now() + 999), false);
  assert.equal(isAutoCloseEligible(tracker, clock.now() + 1000), true);
});

test("does NOT auto-close when subagent finishes without sending hc-msg / hc send", () => {
  const clock = makeClock(40_000);
  const tracker = createSubagentCompletionTracker({ now: clock.now });

  recordEvent(tracker, { type: "turn_started", ts: clock.now() });
  recordEvent(tracker, {
    type: "message_end",
    role: "assistant",
    text: "I paused here waiting for quota.",
    stopReason: "stop",
    ts: clock.advance(100),
  });
  recordEvent(tracker, { type: "turn_completed", aborted: false, ts: clock.advance(50) });

  const snap = getCompletionSnapshot(tracker, clock.now() + 10_000);
  assert.equal(snap.readyForAutoClose, false);
  assert.equal(snap.autoCloseEligible, false);
  assert.equal(snap.reason, "no_outbound_report");
});

test("does NOT auto-close on quota/rate-limit error (pi-rpc shape: error event + turn_completed without error field)", () => {
  const clock = makeClock(50_000);
  const tracker = createSubagentCompletionTracker({ now: clock.now });

  recordEvent(tracker, { type: "turn_started", ts: clock.now() });
  recordOutboundReport(tracker, {
    target: "sess_parent",
    text: "Progress update: step 1 done.",
    via: "daemon_message",
    ts: clock.advance(100),
  });
  recordEvent(tracker, {
    type: "message_end",
    role: "assistant",
    text: "",
    stopReason: "error",
    errorMessage: "429 Too Many Requests: quota exhausted",
    ts: clock.advance(100),
  });
  recordEvent(tracker, {
    type: "error",
    source: "model",
    message: "429 Too Many Requests: quota exhausted",
    ts: clock.advance(5),
  });
  recordEvent(tracker, { type: "turn_completed", aborted: false, ts: clock.advance(5) });

  const snap = getCompletionSnapshot(tracker, clock.now() + 10_000);
  assert.equal(snap.turnCompletedNormally, false);
  assert.equal(snap.readyForAutoClose, false);
  assert.equal(snap.autoCloseEligible, false);
  assert.equal(snap.reason, "turn_error");
});

test("does NOT auto-close on turn_completed with error field or fatal error", () => {
  const clock = makeClock(60_000);
  const tracker = createSubagentCompletionTracker({ now: clock.now });

  recordEvent(tracker, { type: "turn_started", ts: clock.now() });
  recordOutboundReport(tracker, { target: "sess_parent", text: "Done.", ts: clock.advance(50) });
  recordEvent(tracker, { type: "text_delta", delta: "Finalizing...", ts: clock.advance(50) });
  recordEvent(tracker, {
    type: "turn_completed",
    aborted: false,
    error: "API rate limit exceeded",
    ts: clock.advance(50),
  });

  const snap = getCompletionSnapshot(tracker, clock.now() + 10_000);
  assert.equal(snap.readyForAutoClose, false);
  assert.equal(snap.autoCloseEligible, false);
  assert.equal(snap.reason, "turn_error");
});

test("does NOT auto-close when user interrupts/aborts subagent (before or after hc-msg)", () => {
  const clock = makeClock(70_000);
  const tracker = createSubagentCompletionTracker({ now: clock.now });

  recordEvent(tracker, { type: "turn_started", ts: clock.now() });
  recordOutboundReport(tracker, { target: "sess_parent", text: "Done.", ts: clock.advance(50) });
  recordEvent(tracker, { type: "text_delta", delta: "Partial final text", ts: clock.advance(50) });
  recordEvent(tracker, {
    type: "message_end",
    role: "assistant",
    text: "Partial final text",
    stopReason: "aborted",
    ts: clock.advance(50),
  });
  recordEvent(tracker, { type: "turn_completed", aborted: true, ts: clock.advance(10) });

  const snap = getCompletionSnapshot(tracker, clock.now() + 10_000);
  assert.equal(snap.readyForAutoClose, false);
  assert.equal(snap.autoCloseEligible, false);
  assert.equal(snap.reason, "turn_aborted");
});

test("does NOT auto-close when subagent sends BLOCKED or question hc-msg", () => {
  for (const msg of [
    "BLOCKED: Should I keep backward compatibility?",
    "[BLOCKED] Need API token to continue",
    "QUESTION: Which database migration should run first?",
    "Before editing config.json, should I preserve old keys?",
    "Status: BLOCKED - waiting for confirmation",
  ]) {
    const clock = makeClock(80_000);
    const tracker = createSubagentCompletionTracker({ now: clock.now });

    recordEvent(tracker, { type: "turn_started", ts: clock.now() });
    recordEvent(tracker, {
      type: "tool_start",
      toolCallId: "tc_b",
      toolName: "bash",
      args: { command: `hc-msg sess_parent "${msg}"` },
      ts: clock.advance(50),
    });
    recordOutboundReport(tracker, {
      target: "sess_parent",
      text: msg,
      via: "daemon_message",
      ts: clock.advance(20),
    });
    recordEvent(tracker, {
      type: "tool_done",
      toolCallId: "tc_b",
      toolName: "bash",
      exitCode: 0,
      ts: clock.advance(20),
    });
    recordEvent(tracker, {
      type: "message_end",
      role: "assistant",
      text: "Waiting for parent reply.",
      stopReason: "end_turn",
      ts: clock.advance(50),
    });
    recordEvent(tracker, { type: "turn_completed", aborted: false, ts: clock.advance(20) });

    const snap = getCompletionSnapshot(tracker, clock.now() + 10_000);
    assert.equal(snap.reportBlocked, true, `expected blocked for: ${msg}`);
    assert.equal(snap.readyForAutoClose, false, `must not auto-close for: ${msg}`);
    assert.equal(snap.autoCloseEligible, false);
    assert.equal(snap.reason, "blocked_report");
  }
});

test("normal completion reports mentioning 'blocked' in prose are NOT misclassified as blocked", () => {
  assert.equal(
    isBlockedReportText(
      "Implemented subagent completion tracker. Fixed blocked status handling. Validation: 12/12 tests passed."
    ),
    false
  );
  assert.equal(
    isBlockedReportText(
      "Implemented X. Open risks/questions: Should we update docs later? Recommended next step: Wire hooks."
    ),
    false
  );
});

test("order matters: assistant text BEFORE hc-msg does NOT satisfy final response requirement", () => {
  const clock = makeClock(90_000);
  const tracker = createSubagentCompletionTracker({ now: clock.now });

  recordEvent(tracker, { type: "turn_started", ts: clock.now() });
  recordEvent(tracker, {
    type: "message_end",
    role: "assistant",
    text: "Sending report now.",
    stopReason: "tool_use",
    ts: clock.advance(50),
  });
  recordEvent(tracker, {
    type: "tool_start",
    toolCallId: "tc1",
    toolName: "bash",
    args: { command: 'hc-msg sess_parent "Done."' },
    ts: clock.advance(50),
  });
  recordOutboundReport(tracker, { target: "sess_parent", text: "Done.", ts: clock.advance(20) });
  recordEvent(tracker, {
    type: "tool_done",
    toolCallId: "tc1",
    toolName: "bash",
    exitCode: 0,
    ts: clock.advance(20),
  });
  // Turn ends without any final assistant response after hc-msg.
  recordEvent(tracker, { type: "turn_completed", aborted: false, ts: clock.advance(20) });

  const snap = getCompletionSnapshot(tracker, clock.now() + 10_000);
  assert.equal(snap.reportSent, true);
  assert.equal(snap.hasFinalAssistantResponse, false);
  assert.equal(snap.readyForAutoClose, false);
  assert.equal(snap.reason, "no_final_response");
});

test("keeps pane open if subagent keeps working (runs tools) after hc-msg until post-tool final response", () => {
  const clock = makeClock(100_000);
  const tracker = createSubagentCompletionTracker({ now: clock.now });

  recordEvent(tracker, { type: "turn_started", ts: clock.now() });
  recordOutboundReport(tracker, { target: "sess_parent", text: "Checkpoint 1.", ts: clock.advance(50) });
  recordEvent(tracker, {
    type: "message_end",
    role: "assistant",
    text: "Running one more check...",
    ts: clock.advance(50),
  });
  // Starts another tool -> clears prior assistant text as "final".
  recordEvent(tracker, {
    type: "tool_start",
    toolCallId: "tc2",
    toolName: "bash",
    args: { command: "npm test" },
    ts: clock.advance(50),
  });
  assert.equal(getCompletionSnapshot(tracker).readyForAutoClose, false);

  recordEvent(tracker, { type: "tool_done", toolCallId: "tc2", toolName: "bash", exitCode: 0, ts: clock.advance(200) });
  // If turn ends right now with no final assistant text after tc2 -> NOT eligible.
  recordEvent(tracker, { type: "turn_completed", aborted: false, ts: clock.advance(20) });
  assert.equal(getCompletionSnapshot(tracker, clock.now() + 5000).readyForAutoClose, false);
  assert.equal(getCompletionSnapshot(tracker, clock.now() + 5000).reason, "no_final_response");
});

test("trailing activity during the 1000ms quiet window delays eligibility", () => {
  const clock = makeClock(110_000);
  const tracker = createSubagentCompletionTracker({ now: clock.now });

  recordEvent(tracker, { type: "turn_started", ts: clock.now() });
  recordOutboundReport(tracker, { target: "sess_parent", text: "Finished.", ts: clock.advance(50) });
  recordEvent(tracker, { type: "message_end", role: "assistant", text: "Done.", ts: clock.advance(50) });
  recordEvent(tracker, { type: "turn_completed", aborted: false, ts: clock.advance(50) });

  const tDone = clock.now();
  assert.equal(isAutoCloseEligible(tracker, tDone + 500), false);

  // Trailing text delta arrives 600ms after turn_completed.
  recordEvent(tracker, { type: "text_delta", delta: " ", ts: tDone + 600 });
  assert.equal(isAutoCloseEligible(tracker, tDone + 1000), false);
  assert.equal(isAutoCloseEligible(tracker, tDone + 1599), false);
  assert.equal(isAutoCloseEligible(tracker, tDone + 1600), true);
});

test("follow-up turn resets completion state and requires a fresh hc-msg + final response + 1s quiet", () => {
  const clock = makeClock(120_000);
  const tracker = createSubagentCompletionTracker({ now: clock.now });

  // Turn 1: completes and becomes eligible.
  recordEvent(tracker, { type: "turn_started", ts: clock.now() });
  recordOutboundReport(tracker, { target: "sess_parent", text: "Turn 1 done.", ts: clock.advance(50) });
  recordEvent(tracker, { type: "message_end", role: "assistant", text: "Turn 1 summary.", ts: clock.advance(50) });
  recordEvent(tracker, { type: "turn_completed", aborted: false, ts: clock.advance(20) });
  clock.advance(1200);
  assert.equal(isAutoCloseEligible(tracker, clock.now()), true);

  // User/parent wakes parked subagent with a follow-up message.
  recordEvent(tracker, { type: "user_message", text: "Please also fix edge case B", ts: clock.advance(50) });
  // Even BEFORE turn_started fires, prior turn eligibility must be immediately invalidated.
  assert.equal(isAutoCloseEligible(tracker, clock.now() + 5000), false);

  // Turn 2 starts and completes WITHOUT sending a fresh hc-msg -> MUST NOT auto-close.
  recordEvent(tracker, { type: "turn_started", ts: clock.advance(20) });
  recordEvent(tracker, { type: "message_end", role: "assistant", text: "Fixed edge case B.", ts: clock.advance(100) });
  recordEvent(tracker, { type: "turn_completed", aborted: false, ts: clock.advance(20) });
  assert.equal(isAutoCloseEligible(tracker, clock.now() + 5000), false);
  assert.equal(getCompletionSnapshot(tracker, clock.now() + 5000).reason, "no_outbound_report");

  // Turn 3 sends fresh hc-msg + final response + 1s quiet -> eligible again!
  recordEvent(tracker, { type: "turn_started", ts: clock.advance(50) });
  recordOutboundReport(tracker, { target: "sess_parent", text: "Edge case B fixed.", ts: clock.advance(50) });
  recordEvent(tracker, { type: "message_end", role: "assistant", text: "Reported.", ts: clock.advance(50) });
  recordEvent(tracker, { type: "turn_completed", aborted: false, ts: clock.advance(20) });
  assert.equal(isAutoCloseEligible(tracker, clock.now() + 999), false);
  assert.equal(isAutoCloseEligible(tracker, clock.now() + 1000), true);
});

test("pending approval/user-input requests and queued messages prevent auto-close", () => {
  const clock = makeClock(130_000);
  const tracker = createSubagentCompletionTracker({ now: clock.now });

  recordEvent(tracker, { type: "turn_started", ts: clock.now() });
  recordOutboundReport(tracker, { target: "sess_parent", text: "Done.", ts: clock.advance(50) });
  recordEvent(tracker, { type: "approval_request", requestId: "req1", ts: clock.advance(50) });
  recordEvent(tracker, { type: "message_end", role: "assistant", text: "Waiting.", ts: clock.advance(50) });
  recordEvent(tracker, { type: "turn_completed", aborted: false, ts: clock.advance(20) });
  assert.equal(isAutoCloseEligible(tracker, clock.now() + 5000), false);
  assert.equal(getCompletionSnapshot(tracker).reason, "pending_request");

  // Test queued messages blocking auto-close.
  const tracker2 = createSubagentCompletionTracker({ now: clock.now });
  recordEvent(tracker2, { type: "turn_started", ts: clock.now() });
  recordOutboundReport(tracker2, { target: "sess_parent", text: "Done.", ts: clock.advance(50) });
  recordEvent(tracker2, { type: "queue_update", steering: [], followUp: ["one more thing"], ts: clock.advance(20) });
  recordEvent(tracker2, { type: "message_end", role: "assistant", text: "Done.", ts: clock.advance(50) });
  recordEvent(tracker2, { type: "turn_completed", aborted: false, ts: clock.advance(20) });
  assert.equal(isAutoCloseEligible(tracker2, clock.now() + 5000), false);
  assert.equal(getCompletionSnapshot(tracker2).reason, "queued_messages");
});

test("failed hc-msg tool call and non-report shell commands mentioning hc-msg are ignored", () => {
  const clock = makeClock(140_000);
  const tracker = createSubagentCompletionTracker({ now: clock.now });

  recordEvent(tracker, { type: "turn_started", ts: clock.now() });
  // Non-report shell command searching for hc-msg.
  recordEvent(tracker, {
    type: "tool_start",
    toolCallId: "tc_rg",
    toolName: "bash",
    args: { command: 'rg -n "hc-msg" hc-spawn.mjs' },
    ts: clock.advance(50),
  });
  recordEvent(tracker, { type: "tool_done", toolCallId: "tc_rg", toolName: "bash", exitCode: 0, ts: clock.advance(50) });

  // Failed hc-msg tool call (non-zero exit code).
  recordEvent(tracker, {
    type: "tool_start",
    toolCallId: "tc_fail",
    toolName: "bash",
    args: { command: 'hc-msg sess_parent "Done"' },
    ts: clock.advance(50),
  });
  recordEvent(tracker, { type: "tool_done", toolCallId: "tc_fail", toolName: "bash", exitCode: 1, ts: clock.advance(50) });

  // Errored hc-msg tool call (tool_error).
  recordEvent(tracker, {
    type: "tool_start",
    toolCallId: "tc_err",
    toolName: "bash",
    args: { command: 'hc-msg sess_parent "Done"' },
    ts: clock.advance(50),
  });
  recordEvent(tracker, { type: "tool_error", toolCallId: "tc_err", toolName: "bash", ts: clock.advance(50) });

  recordEvent(tracker, { type: "message_end", role: "assistant", text: "Tried reporting.", ts: clock.advance(50) });
  recordEvent(tracker, { type: "turn_completed", aborted: false, ts: clock.advance(20) });

  assert.equal(getCompletionSnapshot(tracker, clock.now() + 5000).reportSent, false);
  assert.equal(isAutoCloseEligible(tracker, clock.now() + 5000), false);
});

test("inspectOutboundReportCommand parses real invocations and rejects non-invocations", () => {
  assert.deepEqual(
    inspectOutboundReportCommand('hc-msg sess_abc "Implemented X. Validation passed."'),
    {
      command: "hc-msg",
      target: "sess_abc",
      text: "Implemented X. Validation passed.",
      from: null,
    }
  );
  assert.deepEqual(
    inspectOutboundReportCommand('echo ok; hc-msg --steer --from sess_me sess_abc "BLOCKED: need input"'),
    {
      command: "hc-msg",
      target: "sess_abc",
      text: "BLOCKED: need input",
      from: "sess_me",
    }
  );
  assert.deepEqual(
    inspectOutboundReportCommand('& "C:\\Users\\risha\\.config\\pi\\bin\\hc-msg.ps1" t1w "All done"'),
    {
      command: "hc-msg",
      target: "t1w",
      text: "All done",
      from: null,
    }
  );
  assert.deepEqual(
    inspectOutboundReportCommand('node C:\\Users\\risha\\.config\\pi\\bin\\hc-msg.mjs sess_1 "Finished"'),
    {
      command: "hc-msg",
      target: "sess_1",
      text: "Finished",
      from: null,
    }
  );
  assert.deepEqual(
    inspectOutboundReportCommand('hc send --json t4c "Completed task"'),
    {
      command: "hc send",
      target: "t4c",
      text: "Completed task",
      from: null,
    }
  );
  assert.equal(inspectOutboundReportCommand('rg "hc-msg" main.js'), null);
  assert.equal(inspectOutboundReportCommand("cat hc-msg.mjs"), null);
  assert.equal(inspectOutboundReportCommand("hc-msg --help"), null);
  assert.equal(inspectOutboundReportCommand("hc get t4c --json"), null);
  assert.equal(inspectOutboundReportCommand("hc ls --json"), null);
});

test("exportState and restoreState preserve completion state across hot-reload", () => {
  const clock = makeClock(150_000);
  const tracker1 = createSubagentCompletionTracker({ sessionId: "sess_r1", now: clock.now });

  recordEvent(tracker1, { type: "turn_started", ts: clock.now() });
  recordOutboundReport(tracker1, { target: "sess_parent", text: "Done.", ts: clock.advance(50) });
  recordEvent(tracker1, { type: "message_end", role: "assistant", text: "All set.", ts: clock.advance(50) });
  recordEvent(tracker1, { type: "turn_completed", aborted: false, ts: clock.advance(20) });

  const exported = tracker1.exportState();
  const tracker2 = createSubagentCompletionTracker({ sessionId: "sess_r1", now: clock.now });
  tracker2.restoreState(JSON.parse(JSON.stringify(exported)));

  assert.equal(isAutoCloseEligible(tracker2, clock.now() + 999), false);
  assert.equal(isAutoCloseEligible(tracker2, clock.now() + 1000), true);
});
