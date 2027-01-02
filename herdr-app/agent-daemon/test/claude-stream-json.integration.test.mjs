import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  ClaudeStreamJsonAdapter,
  buildClaudeCliArgs,
  listClaudeSessionFiles,
  loadClaudeTranscriptHistory,
  normalizeClaudePath,
  resolveClaudeBinary,
  stripClaudeProviderPrefix,
  synthesizeClaudeToolDiffs,
} from "../src/adapters/claude-stream-json.mjs";
import { loadConfig } from "../src/config.mjs";
import { startDaemon } from "../src/daemon.mjs";
import { discoverStartupContext } from "../src/discovery.mjs";
import { SessionTimeline } from "../src/timeline.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirQuietly(dir) {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      // Allow Windows to release handles after child teardown.
    }
  }
}

function createEventCollector(timeline = null) {
  const events = [];
  const waiters = [];

  const flush = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      const hit = events.find(w.pred);
      if (hit) {
        clearTimeout(w.timer);
        waiters.splice(i, 1);
        w.resolve(hit);
      }
    }
  };

  return {
    events,
    onEvent(ev) {
      events.push(ev);
      if (timeline) timeline.apply(ev);
      flush();
    },
    waitFor(pred, timeoutMs = 10000) {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.timer === timer);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(
            new Error(
              `Timed out waiting for event (${timeoutMs}ms). Seen: ${events.map((e) => e.type).join(",")}`
            )
          );
        }, timeoutMs);
        waiters.push({ pred, resolve, timer });
      });
    },
  };
}

test("claude-stream-json helpers normalize paths, build CLI args, and synthesize tool diffs", () => {
  assert.equal(normalizeClaudePath("/C:/Users/dev/app.ts"), "C:/Users/dev/app.ts");
  assert.equal(normalizeClaudePath("C:\\Users\\dev\\app.ts"), "C:\\Users\\dev\\app.ts");
  assert.equal(normalizeClaudePath(""), null);

  assert.equal(stripClaudeProviderPrefix("claude/claude-sonnet-5-6"), "claude-sonnet-5-6");
  assert.equal(stripClaudeProviderPrefix("claude:haiku"), "haiku");
  assert.equal(stripClaudeProviderPrefix("anthropic/claude-opus-5-6"), "claude-opus-5-6");

  const skipArgs = buildClaudeCliArgs({
    model: "claude/claude-haiku-5-5",
    effort: "HIGH",
    resumeId: "sess-abc",
    skipPermissions: true,
    appendSystemPrompt: "callback instructions",
    tools: ["Read", "Edit"],
  });
  assert.ok(skipArgs.includes("-p"));
  assert.ok(skipArgs.includes("stream-json"));
  assert.ok(skipArgs.includes("--include-partial-messages"));
  assert.ok(skipArgs.includes("--permission-prompt-tool"));
  assert.ok(skipArgs.includes("stdio"));
  assert.ok(skipArgs.includes("bypassPermissions"));
  assert.ok(skipArgs.includes("--dangerously-skip-permissions"));
  assert.equal(skipArgs[skipArgs.indexOf("--model") + 1], "claude-haiku-5-5");
  assert.equal(skipArgs[skipArgs.indexOf("--effort") + 1], "high");
  assert.equal(skipArgs[skipArgs.indexOf("--resume") + 1], "sess-abc");
  assert.equal(skipArgs[skipArgs.indexOf("--append-system-prompt") + 1], "callback instructions");
  assert.equal(skipArgs[skipArgs.indexOf("--tools") + 1], "Read,Edit");

  const askArgs = buildClaudeCliArgs({
    skipPermissions: false,
    mode: "acceptEdits",
    continueLatest: true,
    noSession: true,
  });
  assert.equal(askArgs.includes("--dangerously-skip-permissions"), false);
  assert.equal(askArgs[askArgs.indexOf("--permission-mode") + 1], "acceptEdits");
  assert.ok(askArgs.includes("--continue"));
  assert.ok(askArgs.includes("--no-session-persistence"));

  const editDiffs = synthesizeClaudeToolDiffs("Edit", {
    file_path: "C:\\work\\a.js",
    old_string: "const a = 1;",
    new_string: "const a = 2;",
  });
  assert.deepEqual(editDiffs, [
    { path: "C:\\work\\a.js", oldText: "const a = 1;", newText: "const a = 2;" },
  ]);

  const multiDiffs = synthesizeClaudeToolDiffs("MultiEdit", {
    file_path: "C:\\work\\b.js",
    edits: [
      { old_string: "x", new_string: "y" },
      { old_string: "1", new_string: "2" },
    ],
  });
  assert.equal(multiDiffs.length, 2);
  assert.equal(multiDiffs[1].newText, "2");

  const writeDiffs = synthesizeClaudeToolDiffs("Write", {
    file_path: "C:\\work\\c.js",
    content: "hello\n",
  });
  assert.deepEqual(writeDiffs, [{ path: "C:\\work\\c.js", oldText: "", newText: "hello\n" }]);

  assert.equal(resolveClaudeBinary("/custom/claude"), "/custom/claude");
});

test("ClaudeStreamJsonAdapter full lifecycle via mock stream-json stdio harness", async () => {
  const dir = makeTempDir("claude-stream-json-test-");
  const mockPath = path.join(dir, "mock-claude.mjs");
  const spawnLogPath = path.join(dir, "spawns.jsonl");
  const editedFile = path.join(dir, "sample.txt");

  const mockCode = `
import fs from "node:fs";
import readline from "node:readline";

const spawnLog = process.env.MOCK_SPAWN_LOG;
const args = process.argv.slice(2);
const rejectLiveControls = process.env.MOCK_REJECT_LIVE_CONTROLS === "1";

if (spawnLog) {
  fs.appendFileSync(spawnLog, JSON.stringify({
    argv: args,
    baseUrl: process.env.ANTHROPIC_BASE_URL || null,
    authTokenPresent: Boolean(process.env.ANTHROPIC_AUTH_TOKEN),
    hcTermStripped: process.env.HC_TERMINAL_ID === undefined,
  }) + "\\n");
}

const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });

let sessionId = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : "claude-sess-001";
let currentModel = args.includes("--model") ? args[args.indexOf("--model") + 1] : "claude-sonnet-5-6";
let cumulativeCost = 0;
let pendingApproval = null;
let turnCount = 0;

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  if (msg.type === "control_request") {
    const sub = msg.request?.subtype;
    if (sub === "initialize") {
      write({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: {
            commands: [
              { name: "begin", description: "Session start", source: "user" },
              { name: "compact", description: "Compact context", builtin: true },
            ],
            models: [
              {
                value: "default",
                resolvedModel: "claude-opus-5-6",
                displayName: "Default",
                supportsEffort: true,
                supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
              },
              {
                value: "opus",
                resolvedModel: "claude-opus-5-6",
                displayName: "Opus",
                supportsEffort: true,
                supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
              },
              {
                value: "sonnet",
                resolvedModel: "claude-sonnet-5-6",
                displayName: "Sonnet",
                supportsEffort: true,
                supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
              },
              {
                value: "haiku",
                resolvedModel: "claude-haiku-5-5",
                displayName: "Haiku",
                supportsEffort: true,
                supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
              },
            ],
            current_permission_mode: args.includes("--permission-mode")
              ? args[args.indexOf("--permission-mode") + 1]
              : "default",
          },
        },
      });
      return;
    }

    if (sub === "set_model") {
      if (rejectLiveControls) {
        write({
          type: "control_response",
          response: { subtype: "error", request_id: msg.request_id, error: "unsupported" },
        });
        return;
      }
      currentModel = msg.request.model;
      write({
        type: "control_response",
        response: { subtype: "success", request_id: msg.request_id, response: { model: currentModel } },
      });
      return;
    }

    if (sub === "apply_flag_settings") {
      if (rejectLiveControls) {
        write({
          type: "control_response",
          response: { subtype: "error", request_id: msg.request_id, error: "unsupported" },
        });
        return;
      }
      write({
        type: "control_response",
        response: { subtype: "success", request_id: msg.request_id, response: {} },
      });
      return;
    }

    if (sub === "interrupt") {
      write({
        type: "control_response",
        response: { subtype: "success", request_id: msg.request_id, response: { still_queued: [] } },
      });
      write({
        type: "result",
        subtype: "interrupted",
        is_error: false,
        duration_ms: 42,
        session_id: sessionId,
        total_cost_usd: cumulativeCost,
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      });
      return;
    }
  }

  if (msg.type === "control_response" && pendingApproval) {
    const resp = msg.response?.response || {};
    const { toolId, filePath } = pendingApproval;
    pendingApproval = null;
    if (resp.behavior === "allow") {
      write({
        type: "user",
        session_id: sessionId,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: toolId, content: "Edited ok", is_error: false }],
        },
        tool_use_result: { filePath, exitCode: 0 },
      });
      write({
        type: "stream_event",
        session_id: sessionId,
        event: {
          type: "message_start",
          message: { id: "msg_after_tool", model: currentModel, usage: { input_tokens: 150, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 } },
        },
      });
      write({
        type: "stream_event",
        session_id: sessionId,
        event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      });
      write({
        type: "stream_event",
        session_id: sessionId,
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done!" } },
      });
      write({
        type: "stream_event",
        session_id: sessionId,
        event: { type: "message_delta", delta: { stop_reason: "end_turn" } },
      });
      write({ type: "stream_event", session_id: sessionId, event: { type: "message_stop" } });
      write({
        type: "assistant",
        session_id: sessionId,
        message: {
          id: "msg_after_tool",
          role: "assistant",
          model: currentModel,
          content: [{ type: "text", text: "Done!" }],
          stop_reason: "end_turn",
        },
      });
    } else {
      write({
        type: "user",
        session_id: sessionId,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: toolId, content: "Denied: " + (resp.message || ""), is_error: true }],
        },
      });
    }
    cumulativeCost += 0.0025;
    write({
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 120,
      session_id: sessionId,
      total_cost_usd: cumulativeCost,
      usage: {
        input_tokens: 100,
        output_tokens: 40,
        cache_read_input_tokens: 500,
        cache_creation_input_tokens: 50,
      },
      modelUsage: {
        [currentModel]: { contextWindow: 200000 },
      },
    });
    return;
  }

  if (msg.type === "user") {
    turnCount += 1;
    const text = typeof msg.message?.content === "string"
      ? msg.message.content
      : (msg.message?.content || []).map((b) => b.text || "").join("");

    if (turnCount === 1) {
      write({
        type: "system",
        subtype: "init",
        session_id: sessionId,
        model: currentModel,
        permissionMode: args.includes("--permission-mode")
          ? args[args.indexOf("--permission-mode") + 1]
          : "default",
        slash_commands: ["begin", "compact", "extra-cmd"],
      });
    }

    if (text === "SLOW_ABORT") {
      write({
        type: "stream_event",
        session_id: sessionId,
        event: { type: "message_start", message: { id: "msg_slow", model: currentModel } },
      });
      write({
        type: "stream_event",
        session_id: sessionId,
        event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      });
      write({
        type: "stream_event",
        session_id: sessionId,
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Working..." } },
      });
      return;
    }

    if (text === "EDIT_WITH_APPROVAL") {
      const targetFile = process.env.MOCK_EDIT_FILE;
      write({
        type: "stream_event",
        session_id: sessionId,
        event: {
          type: "message_start",
          message: { id: "msg_1", model: currentModel, usage: { input_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 50 } },
        },
      });
      write({
        type: "stream_event",
        session_id: sessionId,
        event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      });
      write({
        type: "stream_event",
        session_id: sessionId,
        event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Let me edit the file." } },
      });
      write({
        type: "stream_event",
        session_id: sessionId,
        event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      });
      write({
        type: "stream_event",
        session_id: sessionId,
        event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Updating " } },
      });
      write({
        type: "stream_event",
        session_id: sessionId,
        event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "sample.txt" } },
      });
      write({
        type: "stream_event",
        session_id: sessionId,
        event: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_edit_1", name: "Edit", input: {} } },
      });
      write({
        type: "stream_event",
        session_id: sessionId,
        event: {
          type: "content_block_delta",
          index: 2,
          delta: {
            type: "input_json_delta",
            partial_json: JSON.stringify({ file_path: targetFile, old_string: "old", new_string: "new" }),
          },
        },
      });
      write({ type: "stream_event", session_id: sessionId, event: { type: "content_block_stop", index: 2 } });
      write({ type: "stream_event", session_id: sessionId, event: { type: "message_stop" } });
      write({
        type: "assistant",
        session_id: sessionId,
        message: {
          id: "msg_1",
          role: "assistant",
          model: currentModel,
          stop_reason: "tool_use",
          content: [
            { type: "thinking", thinking: "Let me edit the file." },
            { type: "text", text: "Updating sample.txt" },
            {
              type: "tool_use",
              id: "toolu_edit_1",
              name: "Edit",
              input: { file_path: targetFile, old_string: "old", new_string: "new" },
            },
          ],
        },
      });

      pendingApproval = { toolId: "toolu_edit_1", filePath: targetFile };
      write({
        type: "control_request",
        request_id: "perm_req_1",
        request: {
          subtype: "can_use_tool",
          tool_name: "Edit",
          input: { file_path: targetFile, old_string: "old", new_string: "new" },
          permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Edit" }] }],
          decision_reason: "Edit requires approval",
          blocked_path: targetFile,
        },
      });
      return;
    }

    // Simple reply turn
    write({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_simple_" + turnCount,
        role: "assistant",
        model: currentModel,
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Echo: " + text }],
        usage: { input_tokens: 50, cache_read_input_tokens: 200, cache_creation_input_tokens: 0 },
      },
    });
    cumulativeCost += 0.001;
    write({
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 55,
      session_id: sessionId,
      total_cost_usd: cumulativeCost,
      usage: { input_tokens: 50, output_tokens: 15, cache_read_input_tokens: 200, cache_creation_input_tokens: 0 },
      modelUsage: { [currentModel]: { contextWindow: 1000000 } },
    });
  }
});
`;
  fs.writeFileSync(mockPath, mockCode, "utf8");

  try {
    const timeline = new SessionTimeline({ id: "sess-claude-test", harness: "claude", cwd: dir });
    const collector = createEventCollector(timeline);
    const editedFiles = [];

    const adapter = new ClaudeStreamJsonAdapter({
      id: "sess-claude-test",
      cwd: dir,
      config: { claudeDir: path.join(dir, ".claude") },
      options: {
        skipPermissions: false,
        model: "sonnet",
        effort: "medium",
        appendSystemPrompt: "extra sys prompt",
      },
      internal: {
        spawnCommand: process.execPath,
        spawnArgs: [mockPath],
        env: {
          MOCK_SPAWN_LOG: spawnLogPath,
          MOCK_EDIT_FILE: editedFile,
          ANTHROPIC_BASE_URL: "https://example.invalid/anthropic",
          ANTHROPIC_AUTH_TOKEN: "test-placeholder",
        },
      },
      onEvent: collector.onEvent,
      onFileEdited: (info) => editedFiles.push(info),
    });

    await adapter.start();

    const readyEv = collector.events.find((e) => e.type === "session_ready");
    assert.ok(readyEv, "expected session_ready");
    assert.equal(readyEv.capabilities.reportsCost, true);
    assert.equal(readyEv.capabilities.nativeDiffs, true);
    assert.equal(readyEv.capabilities.streamsThinking, true);
    assert.equal(readyEv.model.id, "claude-sonnet-5-6");
    assert.equal(readyEv.thinkingLevel, "medium");
    assert.equal(readyEv.availableModels.length, 3);
    assert.ok(readyEv.commands.some((c) => c.name === "begin"));
    assert.ok(readyEv.commands.some((c) => c.name === "compact"));

    // Verify spawn args and env passthrough
    const spawnRecords = fs
      .readFileSync(spawnLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.equal(spawnRecords.length, 1);
    assert.equal(spawnRecords[0].baseUrl, "https://example.invalid/anthropic");
    assert.equal(spawnRecords[0].authTokenPresent, true);
    assert.equal(spawnRecords[0].hcTermStripped, true);
    assert.equal(spawnRecords[0].argv.includes("--dangerously-skip-permissions"), false);
    assert.equal(
      spawnRecords[0].argv[spawnRecords[0].argv.indexOf("--append-system-prompt") + 1],
      "extra sys prompt"
    );

    // Turn 1: Streaming thinking + text + Edit tool diff + approval flow
    await adapter.prompt("EDIT_WITH_APPROVAL");
    const approvalEv = await collector.waitFor((e) => e.type === "approval_request");
    assert.equal(approvalEv.method, "can_use_tool");
    assert.match(approvalEv.title, /Edit/);
    assert.ok(approvalEv.options.some((o) => o.optionId === "allow"));
    assert.ok(approvalEv.options.some((o) => o.optionId === "allow_always"));
    assert.ok(approvalEv.options.some((o) => o.optionId === "deny"));

    await adapter.respondToRequest(approvalEv.requestId, { optionId: "allow" });
    const turn1Done = await collector.waitFor((e) => e.type === "turn_completed");
    assert.equal(turn1Done.aborted, false);
    assert.equal(turn1Done.error, undefined);

    // Verify thinking + text were streamed cleanly without duplication
    const thinkingEvents = collector.events.filter((e) => e.type === "thinking_delta");
    assert.equal(thinkingEvents.map((e) => e.delta).join(""), "Let me edit the file.");
    const textEvents = collector.events.filter((e) => e.type === "text_delta");
    assert.equal(textEvents.map((e) => e.delta).join(""), "Updating sample.txtDone!");

    // Verify tool card, synthesized diff, and onFileEdited
    const toolDone = collector.events.find((e) => e.type === "tool_done" && e.toolCallId === "toolu_edit_1");
    assert.ok(toolDone, "expected tool_done");
    assert.equal(toolDone.toolName, "Edit");
    assert.equal(toolDone.filePath, editedFile);
    assert.deepEqual(toolDone.diffs, [{ path: editedFile, oldText: "old", newText: "new" }]);
    assert.equal(editedFiles.length, 1);
    assert.equal(editedFiles[0].path, editedFile);

    // Verify commands_update merged extra-cmd from system init
    assert.ok(adapter.commands.some((c) => c.name === "extra-cmd"));
    assert.equal(adapter.nativeSessionId, "claude-sess-001");

    // Verify usage, cost, cache hit rate, context window
    assert.equal(timeline.meta.usage.costUsd, 0.0025);
    assert.equal(timeline.meta.usage.contextWindow, 200000);
    assert.equal(timeline.meta.usage.contextTokens, 650);
    assert.ok(timeline.meta.usage.cacheHitRate > 0.7);

    // Live model switch and effort switch
    const modelRes = await adapter.setModel("claude", "haiku");
    assert.equal(modelRes.model.id, "claude-haiku-5-5");
    const effortRes = await adapter.setThinkingLevel("high");
    assert.equal(effortRes.level, "high");

    // Turn 2: Simple non-partial assistant reply + delta cost accumulation
    const prevDoneCount = collector.events.filter((e) => e.type === "turn_completed").length;
    await adapter.prompt("hello world");
    await collector.waitFor(
      () => collector.events.filter((e) => e.type === "turn_completed").length > prevDoneCount
    );
    assert.equal(timeline.meta.usage.costUsd, 0.0035);
    assert.equal(timeline.meta.usage.contextWindow, 1000000);
    assert.ok(timeline.items.some((it) => it.role === "assistant" && it.text === "Echo: hello world"));

    // Turn 3: Abort via interrupt control_request
    const prevDoneCount2 = collector.events.filter((e) => e.type === "turn_completed").length;
    await adapter.prompt("SLOW_ABORT");
    await collector.waitFor((e) => e.type === "text_delta" && e.delta === "Working...");
    const abortRes = await adapter.abort();
    assert.equal(abortRes.aborted, true);
    const abortDone = collector.events.filter((e) => e.type === "turn_completed")[prevDoneCount2];
    assert.ok(abortDone);
    assert.equal(abortDone.aborted, true);

    await adapter.close();
  } finally {
    removeDirQuietly(dir);
  }
});

test("ClaudeStreamJsonAdapter falls back to --resume respawn on model/effort switch and hydrates transcript history", async () => {
  const dir = makeTempDir("claude-resume-test-");
  const claudeDir = path.join(dir, ".claude");
  const projectDir = path.join(claudeDir, "projects", "test-proj");
  fs.mkdirSync(projectDir, { recursive: true });

  const transcriptSessionId = "resume-sess-999";
  const transcriptPath = path.join(projectDir, `${transcriptSessionId}.jsonl`);
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({
        type: "user",
        cwd: dir,
        sessionId: transcriptSessionId,
        timestamp: "2027-01-02T01:00:00.000Z",
        message: { role: "user", content: "Prior question about diffs" },
      }),
      JSON.stringify({
        type: "assistant",
        cwd: dir,
        sessionId: transcriptSessionId,
        timestamp: "2027-01-02T01:00:02.000Z",
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            { type: "thinking", thinking: "Checking file" },
            { type: "text", text: "Updating now." },
            {
              type: "tool_use",
              id: "tu_hist_1",
              name: "Write",
              input: { file_path: path.join(dir, "out.txt"), content: "hi" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        cwd: dir,
        sessionId: transcriptSessionId,
        timestamp: "2027-01-02T01:00:03.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_hist_1", content: "Wrote out.txt", is_error: false }],
        },
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  // Verify discovery & transcript helpers directly
  const listed = listClaudeSessionFiles({ claudeDir, cwd: dir, limit: 10 });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionId, transcriptSessionId);
  assert.equal(listed[0].title, "Prior question about diffs");

  const hist = loadClaudeTranscriptHistory(transcriptSessionId, { claudeDir, cwd: dir });
  assert.equal(hist.length, 3);
  assert.equal(hist[0].role, "user");
  assert.equal(hist[1].role, "assistant");
  assert.equal(hist[1].thinking, "Checking file");
  assert.equal(hist[2].role, "tool");
  assert.equal(hist[2].status, "done");
  assert.equal(hist[2].diffs.length, 1);

  const mockPath = path.join(dir, "mock-fallback.mjs");
  const spawnLogPath = path.join(dir, "spawns.jsonl");
  fs.writeFileSync(
    mockPath,
    `
import fs from "node:fs";
import readline from "node:readline";
fs.appendFileSync(process.env.MOCK_SPAWN_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_request" && m.request?.subtype === "initialize") {
    write({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: m.request_id,
        response: {
          commands: [],
          models: [
            { value: "sonnet", resolvedModel: "claude-sonnet-5-6", displayName: "Sonnet", supportedEffortLevels: ["low", "medium", "high"] },
            { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", supportedEffortLevels: ["low", "medium", "high"] },
          ],
        },
      },
    });
  } else if (m.type === "control_request") {
    write({
      type: "control_response",
      response: { subtype: "error", request_id: m.request_id, error: "unsupported" },
    });
  }
});
`,
    "utf8"
  );

  try {
    const collector = createEventCollector();
    const adapter = new ClaudeStreamJsonAdapter({
      id: "sess-resume-test",
      cwd: dir,
      config: { claudeDir },
      options: {
        conversationId: transcriptSessionId,
        skipPermissions: true,
      },
      internal: {
        spawnCommand: process.execPath,
        spawnArgs: [mockPath],
        env: { MOCK_SPAWN_LOG: spawnLogPath },
      },
      onEvent: collector.onEvent,
    });

    await adapter.start();
    const ready = collector.events.find((e) => e.type === "session_ready");
    assert.equal(ready.nativeSessionId, transcriptSessionId);
    assert.equal(ready.history.length, 3);

    // Fallback model switch and effort switch must respawn with --resume + --model / --effort
    await adapter.setModel("claude", "haiku");
    await adapter.setThinkingLevel("high");

    const spawns = fs
      .readFileSync(spawnLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.equal(spawns.length, 3);
    assert.equal(spawns[0][spawns[0].indexOf("--resume") + 1], transcriptSessionId);
    assert.equal(spawns[1][spawns[1].indexOf("--resume") + 1], transcriptSessionId);
    assert.equal(spawns[1][spawns[1].indexOf("--model") + 1], "claude-haiku-5-5");
    assert.equal(spawns[2][spawns[2].indexOf("--resume") + 1], transcriptSessionId);
    assert.equal(spawns[2][spawns[2].indexOf("--effort") + 1], "high");

    // Verify listConversations through adapter
    const convs = await adapter.listConversations(dir, 10);
    assert.equal(convs.length, 1);
    assert.equal(convs[0].id, transcriptSessionId);

    // Verify newSession clears resume
    await adapter.newSession();
    const spawnsAfterNew = fs
      .readFileSync(spawnLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.equal(spawnsAfterNew.length, 4);
    assert.equal(spawnsAfterNew[3].includes("--resume"), false);
    assert.ok(collector.events.some((e) => e.type === "session_reset"));

    await adapter.close();
  } finally {
    removeDirQuietly(dir);
  }
});

test("startDaemon wires claude harness, config.claudeBinary, startup context discovery, and list_conversations", async () => {
  const dir = makeTempDir("claude-daemon-wire-");
  const claudeDir = path.join(dir, ".claude");
  const projectDir = path.join(claudeDir, "projects", "wire-proj");
  const workspaceSkills = path.join(dir, ".claude", "skills", "demo-skill");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(workspaceSkills, { recursive: true });
  fs.writeFileSync(path.join(dir, "CLAUDE.md"), "# Workspace rules\n", "utf8");
  fs.writeFileSync(path.join(workspaceSkills, "SKILL.md"), "---\nname: demo-skill\n---\n", "utf8");
  fs.writeFileSync(
    path.join(projectDir, "claude-wire-1.jsonl"),
    JSON.stringify({
      type: "user",
      cwd: dir,
      sessionId: "claude-wire-1",
      message: { role: "user", content: "Wire test conversation" },
    }) + "\n",
    "utf8"
  );

  const cfg = loadConfig({ ...process.env, AGENT_DAEMON_CLAUDE_BINARY: "/mock/claude.exe" });
  assert.equal(cfg.claudeBinary, "/mock/claude.exe");

  const startupCtx = discoverStartupContext({ harness: "claude", cwd: dir, commands: [{ name: "compact", source: "native" }] });
  assert.ok(startupCtx.contextFiles.some((f) => f.path.endsWith("/CLAUDE.md")));
  assert.ok(startupCtx.skills.some((s) => s.name === "demo-skill"));
  assert.ok(startupCtx.skills.some((s) => s.name === "compact"));

  const mockPath = path.join(dir, "mock-daemon-claude.mjs");
  fs.writeFileSync(
    mockPath,
    `
import readline from "node:readline";
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_request" && m.request?.subtype === "initialize") {
    write({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: m.request_id,
        response: {
          commands: [{ name: "compact", description: "Compact", builtin: true }],
          models: [{ value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", supportedEffortLevels: ["low", "medium", "high"] }],
        },
      },
    });
  }
});
`,
    "utf8"
  );

  const daemon = await startDaemon({
    embedded: true,
    port: 0,
    dataDir: path.join(dir, "daemon-data"),
    appHome: path.join(dir, "herdr-app"),
    claudeDir,
    adapterFactories: {
      claude: (ctx) =>
        new ClaudeStreamJsonAdapter({
          ...ctx,
          config: { ...ctx.config, claudeDir },
          internal: { spawnCommand: process.execPath, spawnArgs: [mockPath] },
        }),
    },
  });

  try {
    assert.ok(daemon.state.harnesses.includes("claude"), "expected claude in daemon harnesses");
    const convs = await daemon.registry.sessions;
    assert.equal(convs.size, 0);

    // Create a claude session via HTTP API and verify list_conversations
    const createRes = await fetch(`${daemon.state.httpUrl}/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ harness: "claude", cwd: dir, name: "claude-wire" }),
    });
    const created = await createRes.json();
    assert.equal(created.ok, true);
    assert.equal(created.session.harness, "claude");

    const listRes = await fetch(
      `${daemon.state.httpUrl}/conversations?harness=claude&cwd=${encodeURIComponent(dir)}`,
      { headers: { Authorization: `Bearer ${daemon.state.token}` } }
    );
    const listed = await listRes.json();
    assert.equal(listed.ok, true);
    assert.equal(listed.harness, "claude");
    assert.equal(listed.conversations.length, 1);
    assert.equal(listed.conversations[0].id, "claude-wire-1");

    await fetch(`${daemon.state.httpUrl}/sessions/${encodeURIComponent(created.session.id)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
  } finally {
    await daemon.shutdown();
    removeDirQuietly(dir);
  }
});
