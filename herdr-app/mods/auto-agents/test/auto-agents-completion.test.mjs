import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTO_CLOSE_QUIET_MS,
  computeQuietWakeDelayMs,
  createAutoCloseTracker,
  evaluateDaemonSubagentAutoClose,
  evaluateLegacySubagentAutoClose,
  pruneAutoCloseTracker,
} from "../completion-policy.js";
import {
  createSubagentCompletionTracker,
  getCompletionSnapshot,
  recordEvent,
  recordOutboundReport,
} from "../../../agent-daemon/src/subagent-completion.mjs";

function makeReadySession(overrides = {}) {
  const quietSince = overrides.quietSince ?? 10_000;
  return {
    id: "sess_sub1",
    isSubagent: true,
    status: "idle",
    streaming: false,
    pendingRequests: [],
    queue: { steering: [], followUp: [] },
    seq: 42,
    updatedAt: quietSince,
    timelineCount: 6,
    lastPreview: "Reported results to parent.",
    subagentCompletion: {
      turnIndex: 1,
      state: "awaiting_quiet",
      reportSent: true,
      reportSentAt: quietSince - 100,
      reportSource: "daemon_message",
      reportTarget: "sess_parent",
      reportBlocked: false,
      hasFinalAssistantResponse: true,
      finalAssistantTextAt: quietSince - 20,
      turnCompletedNormally: true,
      turnCompletedAt: quietSince,
      lastActivityAt: quietSince,
      quietSince,
      quietMs: AUTO_CLOSE_QUIET_MS,
      autoCloseAfterAt: quietSince + AUTO_CLOSE_QUIET_MS,
      readyForAutoClose: true,
      autoCloseEligible: false,
      reason: "quiet_window_pending",
      ...(overrides.subagentCompletion || {}),
    },
    ...overrides,
  };
}

test("daemon subagent: waits during 1000ms quiet window, then closes at >=1000ms", () => {
  const tracker = createAutoCloseTracker();
  const s = makeReadySession({ quietSince: 10_000 });

  const d0 = evaluateDaemonSubagentAutoClose(s, tracker, 10_400);
  assert.equal(d0.action, "wait_quiet");
  assert.equal(d0.remainingMs, 600);

  // Passive usage_update bumps seq and updatedAt only -> must NOT reset quiet timer.
  const sPassive = { ...s, seq: 43, updatedAt: 10_700 };
  const d1 = evaluateDaemonSubagentAutoClose(sPassive, tracker, 10_999);
  assert.equal(d1.action, "wait_quiet");
  assert.equal(d1.remainingMs, 1);

  const d2 = evaluateDaemonSubagentAutoClose(sPassive, tracker, 11_000);
  assert.equal(d2.action, "close");
  assert.equal(d2.reason, "eligible");
});

test("daemon subagent: trailing output change during quiet window pushes auto-close forward by 1000ms", () => {
  const tracker = createAutoCloseTracker();
  const s0 = makeReadySession({ quietSince: 10_000 });

  assert.equal(evaluateDaemonSubagentAutoClose(s0, tracker, 10_500).action, "wait_quiet");

  // New text appears in lastPreview at t=10_800 while idle.
  const s1 = { ...s0, lastPreview: "Reported results to parent. (extra detail)", timelineCount: 7 };
  const d1 = evaluateDaemonSubagentAutoClose(s1, tracker, 10_800);
  assert.equal(d1.action, "wait_quiet");
  assert.equal(d1.remainingMs, 1000);

  // Still must wait until 11_800.
  assert.equal(evaluateDaemonSubagentAutoClose(s1, tracker, 11_799).action, "wait_quiet");
  assert.equal(evaluateDaemonSubagentAutoClose(s1, tracker, 11_800).action, "close");
});

test("daemon subagent: backward-compatible when subagentCompletion is absent (pre-reload daemon)", () => {
  const tracker = createAutoCloseTracker();
  const preReloadSession = {
    id: "sess_old",
    isSubagent: true,
    status: "idle",
    streaming: false,
    turnCount: 1,
    lastTurnCompletedAt: 10_000,
  };
  const decision = evaluateDaemonSubagentAutoClose(preReloadSession, tracker, 20_000);
  assert.equal(decision.action, "keep_open");
  assert.equal(decision.reason, "completion_unavailable");
});

test("daemon subagent: refuses to auto-close on error, abort, no report, blocked report, pending request, queue, or keepOpen", () => {
  const tracker = createAutoCloseTracker();

  const cases = [
    ["no_outbound_report", makeReadySession({ subagentCompletion: { readyForAutoClose: false, reportSent: false, reason: "no_outbound_report" } })],
    ["blocked_report", makeReadySession({ subagentCompletion: { readyForAutoClose: false, reportBlocked: true, reason: "blocked_report" } })],
    ["turn_aborted", makeReadySession({ subagentCompletion: { readyForAutoClose: false, turnCompletedNormally: false, reason: "turn_aborted" } })],
    ["turn_error", makeReadySession({ subagentCompletion: { readyForAutoClose: false, turnCompletedNormally: false, reason: "turn_error" } })],
    ["no_final_response", makeReadySession({ subagentCompletion: { readyForAutoClose: false, hasFinalAssistantResponse: false, reason: "no_final_response" } })],
    ["pending_request", makeReadySession({ pendingRequests: [{ requestId: "r1" }] })],
    ["queued_messages", makeReadySession({ queue: { steering: [], followUp: ["extra"] } })],
    ["working", makeReadySession({ status: "working", streaming: true })],
    ["error_status", makeReadySession({ status: "error" })],
  ];

  for (const [label, sess] of cases) {
    const decision = evaluateDaemonSubagentAutoClose(sess, tracker, 50_000);
    assert.equal(decision.action, "keep_open", `expected keep_open for ${label}`);
  }

  const keepOpenDecision = evaluateDaemonSubagentAutoClose(
    makeReadySession(),
    tracker,
    50_000,
    { keepOpen: true }
  );
  assert.equal(keepOpenDecision.action, "keep_open");
  assert.equal(keepOpenDecision.reason, "keep_open");
});

test("end-to-end: daemon tracker + auto-agents policy handle follow-up turn reset cleanly", () => {
  let now = 100_000;
  const daemonTracker = createSubagentCompletionTracker({ sessionId: "sess_e2e", now: () => now });
  const uiTracker = createAutoCloseTracker();

  const buildSession = (status, preview) => ({
    id: "sess_e2e",
    isSubagent: true,
    status,
    streaming: status === "working",
    pendingRequests: [],
    queue: { steering: [], followUp: [] },
    timelineCount: 4,
    lastPreview: preview,
    subagentCompletion: getCompletionSnapshot(daemonTracker, now),
  });

  // Turn 1: report + final response + quiet -> closes.
  recordEvent(daemonTracker, { type: "turn_started", ts: now });
  assert.equal(evaluateDaemonSubagentAutoClose(buildSession("working", ""), uiTracker, now).action, "keep_open");

  now += 100;
  recordOutboundReport(daemonTracker, { target: "sess_parent", text: "Turn 1 finished.", ts: now });
  now += 100;
  recordEvent(daemonTracker, { type: "message_end", role: "assistant", text: "Done with turn 1.", ts: now });
  now += 20;
  recordEvent(daemonTracker, { type: "turn_completed", aborted: false, ts: now });

  assert.equal(evaluateDaemonSubagentAutoClose(buildSession("idle", "Done with turn 1."), uiTracker, now).action, "wait_quiet");
  now += 1000;
  assert.equal(evaluateDaemonSubagentAutoClose(buildSession("idle", "Done with turn 1."), uiTracker, now).action, "close");

  // Follow-up turn wakes parked subagent.
  now += 200;
  recordEvent(daemonTracker, { type: "user_message", text: "Follow-up task", ts: now });
  recordEvent(daemonTracker, { type: "turn_started", ts: now + 10 });
  now += 10;
  assert.equal(evaluateDaemonSubagentAutoClose(buildSession("working", "Done with turn 1."), uiTracker, now).action, "keep_open");

  // Turn 2 ends without sending a fresh hc-msg -> MUST stay open.
  now += 100;
  recordEvent(daemonTracker, { type: "message_end", role: "assistant", text: "Stopped early.", ts: now });
  now += 10;
  recordEvent(daemonTracker, { type: "turn_completed", aborted: false, ts: now });
  now += 5000;
  assert.equal(evaluateDaemonSubagentAutoClose(buildSession("idle", "Stopped early."), uiTracker, now).action, "keep_open");
});

test("legacy hc terminal subagent: enforces outbound hc-msg label, non-blocked, fresh turn, and 1000ms quiet", () => {
  const tracker = createAutoCloseTracker();

  // Starts working at t=1000.
  assert.equal(
    evaluateLegacySubagentAutoClose(
      { address: "t9a", state: "live", status: "working", status_ms: 1000, turn: 1, labels: {} },
      tracker,
      1000,
      { hasBeenActive: true }
    ).action,
    "keep_open"
  );

  // Finishes WITHOUT hc.report_sent_ms -> stays open.
  assert.equal(
    evaluateLegacySubagentAutoClose(
      { address: "t9a", state: "live", status: "done", status_ms: 1500, turn: 1, labels: {} },
      tracker,
      5000,
      { hasBeenActive: true }
    ).action,
    "keep_open"
  );

  // Finishes WITH hc.report_blocked=1 -> stays open.
  assert.equal(
    evaluateLegacySubagentAutoClose(
      {
        address: "t9a",
        state: "live",
        status: "done",
        status_ms: 1500,
        turn: 1,
        labels: { "hc.report_sent_ms": "1400", "hc.report_blocked": "1" },
      },
      tracker,
      5000,
      { hasBeenActive: true }
    ).action,
    "keep_open"
  );

  // Finishes WITH valid report in current turn -> waits 1000ms then closes.
  const validDone = {
    address: "t9a",
    state: "live",
    status: "done",
    status_ms: 1500,
    turn: 1,
    labels: { "hc.report_sent_ms": "1400", "hc.report_blocked": "0" },
  };
  assert.equal(evaluateLegacySubagentAutoClose(validDone, tracker, 2000, { hasBeenActive: true }).action, "wait_quiet");
  assert.equal(evaluateLegacySubagentAutoClose(validDone, tracker, 2500, { hasBeenActive: true }).action, "close");

  // Follow-up turn starts at t=3000; old report_sent_ms (1400 < 3000) must NOT auto-close turn 2!
  assert.equal(
    evaluateLegacySubagentAutoClose(
      { address: "t9a", state: "live", status: "working", status_ms: 3000, turn: 2, labels: validDone.labels },
      tracker,
      3000,
      { hasBeenActive: true }
    ).action,
    "keep_open"
  );
  const turn2StaleReport = {
    address: "t9a",
    state: "live",
    status: "done",
    status_ms: 3500,
    turn: 2,
    labels: { "hc.report_sent_ms": "1400", "hc.report_blocked": "0" },
  };
  const dStale = evaluateLegacySubagentAutoClose(turn2StaleReport, tracker, 10_000, { hasBeenActive: true });
  assert.equal(dStale.action, "keep_open");
  assert.equal(dStale.reason, "stale_outbound_report");

  pruneAutoCloseTracker(tracker, new Set(), new Set());
  assert.equal(tracker.legacy.size, 0);
});

test("computeQuietWakeDelayMs schedules short wake only when finishing before next tick", () => {
  assert.equal(computeQuietWakeDelayMs(Infinity, 600), null);
  assert.equal(computeQuietWakeDelayMs(0, 600), null);
  assert.equal(computeQuietWakeDelayMs(600, 600), null);
  assert.equal(computeQuietWakeDelayMs(950, 600), null);
  assert.equal(computeQuietWakeDelayMs(200, 600), 230);
  assert.equal(computeQuietWakeDelayMs(5, 600), 50);
});
