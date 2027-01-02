import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AgyAcpAdapter, groupAgyModelFamilies, normalizeAcpPath } from "../src/adapters/agy-acp.mjs";
import { startDaemon } from "../src/daemon.mjs";
import { sanitizeSessionOptions } from "../src/registry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const launcherPath = path.resolve(__dirname, "..", "launcher.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirQuietly(dir) {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      // Allow Windows to release directory handles after child teardown.
    }
  }
}

function createWsClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const events = [];
    const responses = new Map();
    const waiters = [];
    let seq = 0;

    const flushWaiters = () => {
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

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === "hello") {
        resolve({
          hello: msg,
          events,
          send(type, payload = {}, timeoutMs = 45000) {
            const id = `req_${++seq}`;
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                responses.delete(id);
                rej(new Error(`WS request timed out: ${type} (${timeoutMs}ms)`));
              }, timeoutMs);
              responses.set(id, { resolve: res, reject: rej, timer });
              ws.send(JSON.stringify({ id, type, ...payload }));
            });
          },
          waitForEvent(pred, timeoutMs = 90000) {
            const existing = events.find(pred);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                const idx = waiters.findIndex((w) => w.timer === timer);
                if (idx !== -1) waiters.splice(idx, 1);
                rej(
                  new Error(
                    `Timed out waiting for event (${timeoutMs}ms). Seen: ${events.map((e) => e.type).join(",")}`
                  )
                );
              }, timeoutMs);
              waiters.push({ pred, resolve: res, timer });
            });
          },
          close() {
            return new Promise((res) => {
              if (ws.readyState === WebSocket.CLOSED) return res();
              ws.addEventListener("close", () => res(), { once: true });
              ws.close();
            });
          },
        });
        return;
      }
      if (msg.type === "response" && msg.id) {
        const pending = responses.get(msg.id);
        if (!pending) return;
        responses.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) pending.resolve(msg.data);
        else pending.reject(new Error(msg.error || "WS command failed"));
        return;
      }
      if (msg.type === "event" && msg.event) {
        events.push(msg.event);
        flushWaiters();
      }
    });
    ws.addEventListener("error", (err) => reject(err));
  });
}

test("normalizeAcpPath strips POSIX prefix on Windows drive paths and sanitizeSessionOptions blocks spawn overrides", () => {
  assert.equal(normalizeAcpPath("/C:/Users/dev/file.txt"), "C:/Users/dev/file.txt");
  assert.equal(normalizeAcpPath("C:\\Users\\dev\\file.txt"), "C:\\Users\\dev\\file.txt");
  assert.equal(normalizeAcpPath("/home/dev/file.txt"), "/home/dev/file.txt");
  assert.equal(normalizeAcpPath(""), null);

  const sanitized = sanitizeSessionOptions({
    harness: "agy",
    cwd: "C:\\work",
    model: "gemini-helium-medium",
    effort: "high",
    conversationId: "conv-123",
    mode: "auto",
    skipPermissions: true,
    spawnCommand: "cmd.exe",
    spawnArgs: ["/c", "whoami"],
    env: { EVIL: "1" },
  });
  assert.equal(sanitized.harness, "agy");
  assert.equal(sanitized.effort, "high");
  assert.equal(sanitized.conversationId, "conv-123");
  assert.equal(sanitized.mode, "auto");
  assert.equal(sanitized.skipPermissions, true);
  assert.equal("spawnCommand" in sanitized, false);
  assert.equal("spawnArgs" in sanitized, false);
  assert.equal("env" in sanitized, false);
});

test("agy-acp adapter unit contract via fake ACP stdio server", async () => {
  const dir = makeTempDir("agent-daemon-agy-unit-");
  const fileEventsPath = path.join(dir, "file-events.jsonl");
  const fakeAcpPath = path.join(dir, "fake-acp.mjs");
  const editedFile = path.join(dir, "hello.txt");

  const fakeAcpCode = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let currentModel = "gemini-4-neon";
let currentEffort = "high";
let currentMode = "default";
let activeSessionId = "conv-new-1";
let pendingPromptRpcId = null;
let promptAborted = false;
let permissionReply = null;
let elicitReply = null;
let turnCount = 0;

function configOptions() {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "gemini-4-neon", name: "Gemini Neon" },
        { value: "gemini-helium", name: "Gemini Helium" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: currentEffort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: currentMode,
      options: [
        { value: "default", name: "Default" },
        { value: "accept-edits", name: "Accept edits" },
      ],
    },
  ];
}

function modelsBlock() {
  return {
    availableModels: [
      { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
      { modelId: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
      { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
    ],
    currentModelId: currentModel + "-" + currentEffort,
  };
}

function sendCommands() {
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: activeSessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "goal", description: "Run until done." },
          { name: "compact", description: "Compact context." },
        ],
      },
    },
  });
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Response to server-to-client request
  if (msg.method === undefined && msg.id !== undefined) {
    if (msg.id === 9001) {
      permissionReply = msg.result;
      finishPrimaryTurn();
    } else if (msg.id === 9002) {
      elicitReply = msg.result;
      finishPrimaryTurn();
    }
    return;
  }

  if (msg.method === "session/cancel") {
    promptAborted = true;
    if (pendingPromptRpcId !== null) {
      const id = pendingPromptRpcId;
      pendingPromptRpcId = null;
      write({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
    return;
  }

  switch (msg.method) {
    case "initialize":
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "Fake ACP", version: "1.0.0" },
          agentCapabilities: { loadSession: true },
        },
      });
      break;

    case "session/new":
      activeSessionId = "conv-new-1";
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: activeSessionId, models: modelsBlock(), configOptions: configOptions() },
      });
      sendCommands();
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: "usage_update", used: 0, size: 1048576 },
        },
      });
      break;

    case "session/list":
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessions: [
            { sessionId: "conv-older", cwd: process.cwd(), title: "Older", updatedAt: "2026-01-01T00:00:00Z" },
            { sessionId: "conv-latest", cwd: process.cwd(), title: "Latest", updatedAt: "2026-12-01T00:00:00Z" },
          ],
        },
      });
      break;

    case "session/load":
      activeSessionId = msg.params.sessionId;
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Prior question" } },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Prior thought" }, messageId: "h-1" },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Prior answer" }, messageId: "h-1" },
        },
      });
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: activeSessionId, models: modelsBlock(), configOptions: configOptions() },
      });
      sendCommands();
      break;

    case "session/set_config_option":
      if (msg.params.configId === "model") {
        if (msg.params.value === "gemini-helium-medium") {
          currentModel = "gemini-helium";
          currentEffort = "medium";
        } else if (msg.params.value === "gemini-helium-high") {
          currentModel = "gemini-helium";
          currentEffort = "high";
        } else {
          currentModel = msg.params.value;
        }
      } else if (msg.params.configId === "thought_level") {
        currentEffort = msg.params.value;
      } else if (msg.params.configId === "mode") {
        currentMode = msg.params.value;
      }
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { configOptions: configOptions() },
      });
      break;

    case "session/prompt": {
      turnCount += 1;
      pendingPromptRpcId = msg.id;
      promptAborted = false;
      const text = msg.params.prompt?.[0]?.text || "";

      if (text === "CANCEL_ME") {
        // Wait for session/cancel notification.
        break;
      }

      // Emit a live available_commands_update mid-session as well.
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              { name: "goal", description: "Run until done." },
              { name: "compact", description: "Compact context." },
              { name: "plan", description: "Plan task." },
            ],
          },
        },
      });

      permissionReply = null;
      elicitReply = null;

      // Stream thought + text deltas across two chunks each to test coalescing.
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: activeSessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Plan " }, messageId: "step-1" } },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: activeSessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "step 1." }, messageId: "step-1" } },
      });
      // Emit a native edit tool_call + tool_call_update with POSIX-prefixed Windows path and diff.
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-edit-1",
            name: "edit_file",
            kind: "edit",
            status: "in_progress",
            rawInput: { Path: ${JSON.stringify(editedFile)}, Target: "old", Replacement: "new" },
            locations: [{ path: ${JSON.stringify(editedFile)} }],
          },
        },
      });
      setTimeout(() => {
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-edit-1",
              status: "completed",
              kind: "edit",
              locations: [{ path: "/" + ${JSON.stringify(editedFile.replaceAll("\\", "/"))} }],
              rawOutput: { exit_code: 0, output: "edited ok" },
              content: [
                { type: "diff", path: "/" + ${JSON.stringify(editedFile.replaceAll("\\", "/"))}, oldText: "old line", newText: "new line" },
              ],
            },
          },
        });
        // Also emit a shell failure with non-zero exitCode.
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-cmd-1",
              name: "run_command",
              kind: "execute",
              status: "in_progress",
              rawInput: { CommandLine: "false" },
            },
          },
        });
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-cmd-1",
              status: "failed",
              rawOutput: { exit_code: 2, output: "boom" },
            },
          },
        });
        // Legacy approved-echo must be suppressed.
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-echo-1",
              status: "failed",
              rawOutput: "approved but never executed",
            },
          },
        });
        // Request permission and elicitation before completing the turn.
        write({
          jsonrpc: "2.0",
          id: 9001,
          method: "session/request_permission",
          params: {
            sessionId: activeSessionId,
            toolCall: { toolCallId: "tc-cmd-2", kind: "execute", title: "Run dangerous cmd?", rawInput: { CommandLine: "echo ok" } },
            options: [
              { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
              { optionId: "reject-once", kind: "reject_once", name: "Reject" },
            ],
          },
        });
        write({
          jsonrpc: "2.0",
          id: 9002,
          method: "elicitation/create",
          params: {
            sessionId: activeSessionId,
            title: "Need input",
            message: "Choose name",
            requestedSchema: { type: "object", properties: { name: { type: "string" } } },
          },
        });
      }, 25);
      break;
    }

    case "session/close":
      write({ jsonrpc: "2.0", id: msg.id, result: {} });
      break;

    default:
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported: " + msg.method } });
  }
});

function finishPrimaryTurn() {
  if (!permissionReply || !elicitReply || promptAborted || pendingPromptRpcId === null) return;
  const id = pendingPromptRpcId;
  pendingPromptRpcId = null;
  const permStr = permissionReply?.outcome?.optionId || permissionReply?.outcome?.outcome;
  const elicitStr = elicitReply?.action + ":" + (elicitReply?.content?.value ?? "");
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: activeSessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm=" + permStr + " " }, messageId: "step-2" } },
  });
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: activeSessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "elicit=" + elicitStr }, messageId: "step-2" } },
  });
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: activeSessionId,
      update: {
        sessionUpdate: "usage_update",
        used: 1200,
        size: 1048576,
        _meta: {
          antigravity: {
            turnUsage: {
              inputTokens: 800,
              outputTokens: 200,
              cachedReadTokens: 200,
              cachedWriteTokens: 0,
              thoughtTokens: 50,
              totalTokens: 1200,
            },
          },
        },
      },
    },
  });
  write({
    jsonrpc: "2.0",
    id,
    result: {
      stopReason: "end_turn",
      usage: {
        inputTokens: 800,
        outputTokens: 200,
        cachedReadTokens: 200,
        cachedWriteTokens: 0,
        thoughtTokens: 50,
        totalTokens: 1200,
      },
    },
  });
}
`;
  fs.writeFileSync(fakeAcpPath, fakeAcpCode, "utf8");

  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    stateFile: path.join(dir, "state.json"),
    lockFile: path.join(dir, "daemon.lock"),
    fileEventsPath,
    port: 0,
    coalesceMs: 33,
    adapterFactories: {
      agy: (ctx) =>
        new AgyAcpAdapter({
          ...ctx,
          internal: { spawnCommand: process.execPath, spawnArgs: [fakeAcpPath] },
        }),
    },
  });

  try {
    const ws = await createWsClient(`${daemon.state.wsUrl}?token=${encodeURIComponent(daemon.state.token)}`);
    assert.ok(ws.hello.harnesses.includes("agy"));
    assert.ok(ws.hello.harnesses.includes("pi"));

    const created = await ws.send("create_session", {
      harness: "agy",
      cwd: dir,
      model: "gemini-helium-medium",
      skipPermissions: false,
      terminalId: "t_agy_unit",
    });
    const sessionId = created.session.id;

    // Honest capabilities check.
    const caps = created.session.capabilities;
    assert.equal(caps.streamsThinking, true);
    assert.equal(caps.nativeDiffs, true);
    assert.equal(caps.reportsCost, false);
    assert.equal(caps.reportsTps, false);
    assert.equal(caps.supportsSteer, true);
    assert.equal(caps.supportsFollowUp, false);
    assert.equal(caps.reportsContextWindow, true);
    assert.equal(caps.reportsCacheHit, true);
    assert.equal(caps.supportsModelSwitch, true);
    assert.equal(caps.supportsEffortCycle, true);
    // Backwards-compatible sibling model ID decomposes into clean base model + separate effort.
    assert.equal(created.session.model.id, "gemini-helium");
    assert.equal(created.session.model.name, "Gemini Helium");
    assert.equal(created.session.thinkingLevel, "medium");
    assert.deepEqual(
      created.session.availableModels.map((m) => ({ id: m.id, name: m.name })),
      [
        { id: "gemini-4-neon", name: "Gemini Neon" },
        { id: "gemini-helium", name: "Gemini Helium" },
      ]
    );

    // Honest errors for idle steer / unsupported follow-up queues.
    await assert.rejects(() => ws.send("steer", { sessionId, text: "nope" }), /no active agy turn/i);
    await assert.rejects(() => ws.send("follow_up", { sessionId, text: "nope" }), /follow-up/i);

    assert.equal(created.session.commands.length, 2);
    assert.equal(created.session.commands[0].name, "goal");

    // Start turn and verify live commands update + permission + elicitation handling.
    await ws.send("prompt", { sessionId, text: "Run edits and checks" });
    const cmdsEv = await ws.waitForEvent((e) => e.type === "commands_update" && e.commands.length === 3);
    assert.equal(cmdsEv.commands[2].name, "plan");
    const permEv = await ws.waitForEvent((e) => e.type === "approval_request");
    assert.equal(permEv.method, "request_permission");
    assert.equal(permEv.options.length, 2);

    const elicitEv = await ws.waitForEvent((e) => e.type === "user_input_request");
    assert.equal(elicitEv.method, "elicitation");

    // Invalid optionId rejected cleanly.
    await assert.rejects(
      () => ws.send("respond_request", { sessionId, requestId: permEv.requestId, optionId: "bogus" }),
      /Invalid permission optionId/
    );

    await ws.send("respond_request", { sessionId, requestId: permEv.requestId, optionId: "allow-once" });
    await ws.send("respond_request", { sessionId, requestId: elicitEv.requestId, value: "alice" });

    const doneTurn = await ws.waitForEvent((e) => e.type === "turn_completed");
    assert.equal(doneTurn.aborted, false);

    // Thinking + text coalescing produced full content.
    const snap = await ws.send("get_snapshot", { sessionId });
    const allThinking = snap.timeline
      .filter((it) => it.role === "assistant")
      .map((it) => it.thinking)
      .join("");
    const allText = snap.timeline
      .filter((it) => it.role === "assistant")
      .map((it) => it.text)
      .join("");
    assert.equal(allThinking, "Plan step 1.");
    assert.equal(allText, "perm=allow-once elicit=accept:alice");

    // Edit diff, path normalization, exitCode, duration, and suppressed approved-echo.
    const editTool = snap.timeline.find((it) => it.toolCallId === "tc-edit-1");
    assert.ok(editTool);
    assert.equal(editTool.toolName, "edit_file");
    assert.equal(editTool.status, "done");
    assert.equal(editTool.exitCode, 0);
    assert.ok(Number.isFinite(editTool.durationMs));
    assert.equal(editTool.diffs.length, 1);
    assert.equal(editTool.diffs[0].oldText, "old line");
    assert.equal(editTool.diffs[0].newText, "new line");
    assert.equal(editTool.diffs[0].path, editedFile.replaceAll("\\", "/"));

    const failedCmd = snap.timeline.find((it) => it.toolCallId === "tc-cmd-1");
    assert.ok(failedCmd);
    assert.equal(failedCmd.status, "error");
    assert.equal(failedCmd.exitCode, 2);
    assert.equal(failedCmd.output, "boom");

    assert.equal(
      snap.timeline.some((it) => it.toolCallId === "tc-echo-1"),
      false,
      "Legacy approved-echo failure should be dropped"
    );

    // auto-files emitted for native diff edit.
    const fileEvents = fs
      .readFileSync(fileEventsPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(fileEvents.length, 1);
    assert.equal(fileEvents[0].terminal, "t_agy_unit");
    assert.equal(path.resolve(fileEvents[0].path), path.resolve(editedFile));

    // Honest usage metrics: tokens, cache hit rate, context window present; cost/tps null.
    assert.equal(snap.session.usage.totalTokens, 1200);
    assert.equal(snap.session.usage.contextTokens, 1200);
    assert.equal(snap.session.usage.contextWindow, 1048576);
    assert.equal(snap.session.usage.costUsd, null);
    assert.equal(snap.session.usage.tps, null);
    assert.ok(snap.session.usage.cacheHitRate > 0);

    // Effort & model switching keeps model ID/name clean and effort separate.
    await ws.send("set_thinking_level", { sessionId, level: "high" });
    const afterEffort = await ws.send("get_snapshot", { sessionId });
    assert.equal(afterEffort.session.thinkingLevel, "high");
    assert.equal(afterEffort.session.model.id, "gemini-helium");
    assert.equal(afterEffort.session.model.name, "Gemini Helium");

    // Turn cancel / interrupt.
    const prevTurnCount = ws.events.filter((e) => e.type === "turn_completed").length;
    await ws.send("prompt", { sessionId, text: "CANCEL_ME" });
    await ws.send("abort", { sessionId });
    const afterAbort = await ws.waitForEvent(
      (e) =>
        e.type === "turn_completed" &&
        ws.events.filter((x) => x.type === "turn_completed").length > prevTurnCount &&
        e.aborted === true
    );
    assert.equal(afterAbort.aborted, true);

    // Continue (-c) picks the most recent session from session/list and replays history.
    const contCreated = await ws.send("create_session", {
      harness: "agy",
      cwd: dir,
      continue: true,
    });
    assert.equal(contCreated.session.nativeSessionId, "conv-latest");
    assert.ok(contCreated.snapshot.timeline.some((it) => it.role === "user" && it.text === "Prior question"));
    assert.ok(contCreated.snapshot.timeline.some((it) => it.role === "assistant" && it.thinking === "Prior thought" && it.text === "Prior answer"));

    // Explicit resume (conversationId) + switch_session.
    const resCreated = await ws.send("create_session", {
      harness: "agy",
      cwd: dir,
      conversationId: "conv-explicit-9",
    });
    assert.equal(resCreated.session.nativeSessionId, "conv-explicit-9");
    await ws.send("switch_session", { sessionId: resCreated.session.id, conversationId: "conv-switched-2" });
    const switchedSnap = await ws.send("get_snapshot", { sessionId: resCreated.session.id });
    assert.equal(switchedSnap.session.nativeSessionId, "conv-switched-2");

    await ws.send("close_session", { sessionId });
    await ws.send("close_session", { sessionId: contCreated.session.id });
    await ws.send("close_session", { sessionId: resCreated.session.id });
    await ws.close();
  } finally {
    await daemon.shutdown();
    removeDirQuietly(dir);
  }
});

test("agy-acp regression guards: turnEpoch, re-entrant close, elicitation/permission validation, session reset, and crash-after-cancel", async () => {
  const dir = makeTempDir("agent-daemon-agy-reg-");
  const fakeAcpPath = path.join(dir, "fake-reg-acp.mjs");
  const closeCountFile = path.join(dir, "close-count.txt");

  const fakeCode = `
import fs from "node:fs";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let activeSessionId = "s-1";
let closeCount = 0;

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === undefined) return;

  if (msg.method === "session/cancel") {
    return;
  }

  switch (msg.method) {
    case "initialize":
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      break;
    case "session/new":
      activeSessionId = "s-new-" + msg.id;
      write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: activeSessionId, configOptions: [] } });
      break;
    case "session/load":
      activeSessionId = msg.params.sessionId;
      write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: activeSessionId, configOptions: [] } });
      break;
    case "session/prompt": {
      const text = msg.params.prompt?.[0]?.text || "";
      if (text === "STALE_TURN") {
        setTimeout(() => {
          write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }, 120);
        break;
      }
      if (text === "ELICIT_TEST") {
        write({
          jsonrpc: "2.0",
          id: 7001,
          method: "elicitation/create",
          params: { sessionId: activeSessionId, title: "T", message: "M", requestedSchema: { type: "object" } },
        });
        setTimeout(() => write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }), 150);
        break;
      }
      if (text === "PERM_NO_ALLOW") {
        write({
          jsonrpc: "2.0",
          id: 7002,
          method: "session/request_permission",
          params: {
            sessionId: activeSessionId,
            toolCall: { toolCallId: "tc-p", kind: "execute", title: "Run?" },
            options: [{ optionId: "reject-only", kind: "reject_once", name: "Reject" }],
          },
        });
        setTimeout(() => write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }), 150);
        break;
      }
      if (text === "PERM_EMPTY_OPTS") {
        write({
          jsonrpc: "2.0",
          id: 7003,
          method: "session/request_permission",
          params: {
            sessionId: activeSessionId,
            toolCall: { toolCallId: "tc-empty", kind: "execute", title: "Empty?" },
            options: [],
          },
        });
        setTimeout(() => write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }), 150);
        break;
      }
      if (text === "EMIT_META") {
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: activeSessionId, update: { sessionUpdate: "session_info_update", title: "Old Title" } },
        });
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "oldcmd", description: "old" }] },
          },
        });
        write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        break;
      }
      if (text === "CRASH_AFTER_CANCEL") {
        setTimeout(() => process.exit(1), 60);
        break;
      }
      write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      break;
    }
    case "session/close":
      closeCount += 1;
      fs.writeFileSync(${JSON.stringify(closeCountFile)}, String(closeCount), "utf8");
      setTimeout(() => write({ jsonrpc: "2.0", id: msg.id, result: {} }), 40);
      break;
    default:
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
  }
});
`;
  fs.writeFileSync(fakeAcpPath, fakeCode, "utf8");

  // 1. turnEpoch guard + stale sessionName/commands reset + elicitation/permission validation + re-entrant close
  const events = [];
  const adapter = new AgyAcpAdapter({
    id: "reg-1",
    cwd: dir,
    config: { daemonVersion: "0.1.0" },
    options: { skipPermissions: true },
    internal: { spawnCommand: process.execPath, spawnArgs: [fakeAcpPath] },
    onEvent: (ev) => events.push(ev),
    onFileEdited: () => {},
  });

  try {
    await adapter.start();

    // Populate sessionName and commands, then switchSession clears them.
    await adapter.prompt("EMIT_META");
    await waitUntil(() => events.some((e) => e.type === "turn_completed"));
    assert.equal(adapter.sessionName, "Old Title");
    assert.equal(adapter.commands.length, 1);

    await adapter.switchSession("s-clean");
    assert.equal(adapter.sessionName, null);
    assert.equal(adapter.commands.length, 0);
    const resetEv = events.find((e) => e.type === "session_reset");
    assert.equal(resetEv.sessionName, null);
    assert.deepEqual(resetEv.commands, []);

    // turnEpoch: start slow prompt, switchSession mid-flight, stale completion must be ignored.
    const completedBefore = events.filter((e) => e.type === "turn_completed").length;
    await adapter.prompt("STALE_TURN");
    await adapter.newSession();
    assert.equal(adapter.streaming, false);
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(events.filter((e) => e.type === "turn_completed").length, completedBefore);

    // Elicitation validation: reject array/non-object content and unknown action; allow decline/cancel.
    await adapter.prompt("ELICIT_TEST");
    const elicitReq = await waitUntil(() => events.find((e) => e.type === "user_input_request"));
    await assert.rejects(
      () => adapter.respondToRequest(elicitReq.requestId, { action: "bogus" }),
      /Invalid elicitation action/
    );
    await assert.rejects(
      () => adapter.respondToRequest(elicitReq.requestId, { action: "accept", content: ["bad"] }),
      /plain object/
    );
    await assert.rejects(
      () => adapter.respondToRequest(elicitReq.requestId, { action: "accept", content: "bad" }),
      /plain object/
    );
    await adapter.respondToRequest(elicitReq.requestId, { action: "decline" });
    await waitUntil(() => events.filter((e) => e.type === "turn_completed").length > completedBefore);

    // skipPermissions must NOT fall back to options[0] when no allow* optionId exists.
    const completedBeforePerm = events.filter((e) => e.type === "turn_completed").length;
    await adapter.prompt("PERM_NO_ALLOW");
    const permNoAllow = await waitUntil(() =>
      events.find((e) => e.type === "approval_request" && e.title === "Run?")
    );
    await adapter.respondToRequest(permNoAllow.requestId, { cancelled: true });
    await waitUntil(() => events.filter((e) => e.type === "turn_completed").length > completedBeforePerm);

    // optionId validation must reject even when options array is empty.
    const completedBeforeEmpty = events.filter((e) => e.type === "turn_completed").length;
    await adapter.prompt("PERM_EMPTY_OPTS");
    const permEmpty = await waitUntil(() =>
      events.find((e) => e.type === "approval_request" && e.title === "Empty?")
    );
    await assert.rejects(
      () => adapter.respondToRequest(permEmpty.requestId, { optionId: "nonexistent" }),
      /Invalid permission optionId/
    );
    await adapter.respondToRequest(permEmpty.requestId, { cancelled: true });
    await waitUntil(() => events.filter((e) => e.type === "turn_completed").length > completedBeforeEmpty);

    // Re-entrant close() sends session/close only once and emits no fatal error.
    await Promise.all([adapter.close(), adapter.close()]);
    assert.equal(fs.readFileSync(closeCountFile, "utf8"), "1");
    assert.equal(events.some((e) => e.type === "error" && e.fatal === true), false);

    // 2. Child crash while turnAborted === true must preserve error status instead of clearing to idle.
    const crashEvents = [];
    const crashAdapter = new AgyAcpAdapter({
      id: "reg-crash",
      cwd: dir,
      config: { daemonVersion: "0.1.0" },
      options: {},
      internal: { spawnCommand: process.execPath, spawnArgs: [fakeAcpPath] },
      onEvent: (ev) => crashEvents.push(ev),
      onFileEdited: () => {},
    });
    await crashAdapter.start();
    await crashAdapter.prompt("CRASH_AFTER_CANCEL");
    await crashAdapter.abort();
    const crashDone = await waitUntil(() => crashEvents.find((e) => e.type === "turn_completed"));
    assert.equal(crashDone.aborted, false);
    assert.ok(typeof crashDone.error === "string" && crashDone.error.length > 0);
    await crashAdapter.close();
  } finally {
    await adapter.close();
    removeDirQuietly(dir);
  }
});

test("agy-acp defaults to skipPermissions and synthesizes effort cycling across sibling models", async () => {
  const dir = makeTempDir("agent-daemon-agy-effort-");
  const fakeAcpPath = path.join(dir, "fake-effort-acp.mjs");
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Test rules\n", "utf8");

  const fakeCode = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let currentModelId = "gemini-neon-medium";
let currentMode = "default";
let activeSessionId = "s-effort-1";
let permOutcome = null;
const modeCalls = [];

function modelsBlock() {
  return {
    availableModels: [
      { modelId: "gemini-neon-low", name: "Gemini Neon (Low)" },
      { modelId: "gemini-neon-medium", name: "Gemini Neon (Medium)" },
      { modelId: "gemini-neon-high", name: "Gemini Neon (High)" },
      { modelId: "gemini-neon-xhigh", name: "Gemini Neon (XHigh)" },
      { modelId: "standalone-fast", name: "Standalone Fast" },
    ],
    currentModelId,
  };
}

function configOptions() {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModelId,
      options: modelsBlock().availableModels.map((m) => ({ value: m.modelId, name: m.name })),
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: currentMode,
      options: [
        { value: "default", name: "Default" },
        { value: "accept-edits", name: "Accept edits" },
      ],
    },
  ];
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === undefined && msg.id === 8001) {
    permOutcome = msg.result?.outcome || null;
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "perm=" + (permOutcome?.optionId || "none") + ",mode=" + modeCalls.join(",") },
          messageId: "m-1",
        },
      },
    });
    write({ jsonrpc: "2.0", id: 100, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === undefined) return;

  switch (msg.method) {
    case "initialize":
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      break;
    case "session/new":
      write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: activeSessionId, models: modelsBlock(), configOptions: configOptions() } });
      break;
    case "session/set_config_option":
      if (msg.params.configId === "model") {
        currentModelId = msg.params.value;
        if (currentModelId === "gemini-neon-low") {
          // Simulate server returning empty {} on success.
          write({ jsonrpc: "2.0", id: msg.id, result: {} });
          break;
        }
      } else if (msg.params.configId === "mode") {
        currentMode = msg.params.value;
        modeCalls.push(msg.params.value);
      }
      write({ jsonrpc: "2.0", id: msg.id, result: { models: modelsBlock(), configOptions: configOptions() } });
      break;
    case "session/prompt":
      write({
        jsonrpc: "2.0",
        id: 8001,
        method: "session/request_permission",
        params: {
          sessionId: activeSessionId,
          toolCall: { toolCallId: "tc-auto", kind: "execute", title: "Run tool?" },
          options: [
            { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
            { optionId: "reject-once", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      // Replace response id tracking via a fixed follow-up id mismatch fallback:
      break;
    default:
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
  }
});
`;
  const fixedFakeCode = fakeCode.replace(
    "case \"session/prompt\":",
    "case \"session/prompt\":\n      globalThis.__promptRpcId = msg.id;"
  ).replace(
    "write({ jsonrpc: \"2.0\", id: 100, result: { stopReason: \"end_turn\" } });",
    "write({ jsonrpc: \"2.0\", id: globalThis.__promptRpcId, result: { stopReason: \"end_turn\" } });"
  );
  fs.writeFileSync(fakeAcpPath, fixedFakeCode, "utf8");

  const events = [];
  const adapter = new AgyAcpAdapter({
    id: "effort-1",
    cwd: dir,
    config: { daemonVersion: "0.1.0" },
    options: {}, // skipPermissions omitted -> YOLO default
    internal: { spawnCommand: process.execPath, spawnArgs: [fakeAcpPath] },
    onEvent: (ev) => events.push(ev),
    onFileEdited: () => {},
  });

  try {
    await adapter.start();
    const ready = events.find((e) => e.type === "session_ready");
    assert.ok(ready);
    assert.deepEqual(ready.availableThinkingLevels, ["low", "medium", "high", "xhigh"]);
    assert.equal(ready.thinkingLevel, "medium");
    // Model picker exposes clean deduplicated models without effort baked into id or name.
    assert.equal(ready.model.id, "gemini-neon");
    assert.equal(ready.model.name, "Gemini Neon");
    assert.deepEqual(
      ready.availableModels.map((m) => ({ id: m.id, name: m.name })),
      [
        { id: "gemini-neon", name: "Gemini Neon" },
        { id: "standalone-fast", name: "Standalone Fast" },
      ]
    );
    assert.ok(ready.startupContext);
    assert.ok(ready.startupContext.contextFiles.some((f) => f.label === "AGENTS.md"));
    assert.deepEqual(ready.startupContext.extensions, []);

    // Auto-approve default: no approval_request emitted, default mode accept-edits applied.
    await adapter.prompt("run");
    const done = await waitUntil(() => events.find((e) => e.type === "turn_completed"));
    assert.equal(done.aborted, false);
    assert.equal(events.some((e) => e.type === "approval_request"), false);
    const msgEnd = events.find((e) => e.type === "message_end");
    assert.equal(msgEnd.text, "perm=allow-once,mode=accept-edits");

    // Cycle effort: medium -> high -> xhigh -> low via sibling wire IDs while keeping clean model ID/name.
    const c1 = await adapter.cycleThinkingLevel();
    assert.equal(c1.level, "high");
    assert.equal(adapter.currentModel.id, "gemini-neon");
    assert.equal(adapter.currentModel.name, "Gemini Neon");
    assert.equal(adapter.activeWireModelId, "gemini-neon-high");

    const c2 = await adapter.setThinkingLevel("xhigh");
    assert.equal(c2.level, "xhigh");
    assert.equal(adapter.currentModel.id, "gemini-neon");
    assert.equal(adapter.activeWireModelId, "gemini-neon-xhigh");

    const c3 = await adapter.cycleThinkingLevel();
    assert.equal(c3.level, "low");
    assert.equal(adapter.currentModel.id, "gemini-neon");
    assert.equal(adapter.activeWireModelId, "gemini-neon-low");

    await assert.rejects(() => adapter.setThinkingLevel("bogus"), /not available/);

    // Switching to a model with no effort siblings clears synthesized effort levels.
    await adapter.setModel("agy", "standalone-fast");
    assert.equal(adapter.currentModel.id, "standalone-fast");
    assert.deepEqual(adapter.availableThinkingLevels, []);
    assert.equal(adapter.thinkingLevel, null);

    // Switching back via clean base model ID picks default effort seamlessly.
    await adapter.setModel("agy", "gemini-neon");
    assert.equal(adapter.currentModel.id, "gemini-neon");
    assert.equal(adapter.thinkingLevel, "medium");
    assert.equal(adapter.activeWireModelId, "gemini-neon-medium");

    // Backwards-compatible explicit sibling ID still decomposes cleanly into base model + effort.
    await adapter.setModel("agy", "gemini-neon-xhigh");
    assert.equal(adapter.currentModel.id, "gemini-neon");
    assert.equal(adapter.thinkingLevel, "xhigh");
    assert.equal(adapter.activeWireModelId, "gemini-neon-xhigh");
  } finally {
    await adapter.close();
    removeDirQuietly(dir);
  }
});

test("groupAgyModelFamilies deduplicates sibling effort variants cleanly", () => {
  const grouped = groupAgyModelFamilies([
    { id: "gemini-4-neon-xhigh", name: "Gemini Neon (XHigh)" },
    { id: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
    { id: "gemini-4-neon-high", name: "Gemini Neon (High)" },
    { id: "gemini-4-neon-medium", name: "Gemini Neon (Medium)" },
    { id: "standalone-fast", name: "Standalone Fast" },
  ]);
  assert.equal(grouped.families.length, 2);
  assert.equal(grouped.families[0].id, "gemini-4-neon");
  assert.equal(grouped.families[0].name, "Gemini Neon");
  assert.deepEqual(grouped.families[0].levels, ["low", "medium", "high", "xhigh"]);
  assert.equal(grouped.families[0].siblings.get("xhigh"), "gemini-4-neon-xhigh");
  assert.equal(grouped.families[1].id, "standalone-fast");
  assert.deepEqual(grouped.families[1].levels, []);
});

test("agy-acp live mid-turn steering: overlapping session/prompt without cancel, combined usage, pending prompt guard, and -32603 defense", async () => {
  const dir = makeTempDir("agent-daemon-agy-steer-");
  const fakeAcpPath = path.join(dir, "fake-steer-acp.mjs");

  const fakeCode = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let activeSessionId = "s-steer-1";
let cancelCount = 0;
let p1Id = null;
let p1Timer = null;

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === undefined && msg.id === 9101) {
    // Permission resolved -> finish blocked turn.
    if (p1Id !== null) {
      const id = p1Id;
      p1Id = null;
      write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    }
    return;
  }
  if (msg.method === undefined) return;

  if (msg.method === "session/cancel") {
    cancelCount += 1;
    return;
  }

  switch (msg.method) {
    case "initialize":
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      break;
    case "session/new":
      write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: activeSessionId, configOptions: [] } });
      break;
    case "session/prompt": {
      const text = msg.params.prompt?.[0]?.text || "";
      if (text === "PRIMARY_SLOW") {
        p1Id = msg.id;
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "p1-part1 " }, messageId: "m1" },
          },
        });
        break;
      }
      if (text === "STEER_INJECT") {
        const firstId = p1Id;
        p1Id = null;
        // Resolve P1 first with partial usage, then emit steered output and resolve P2 with more usage.
        setTimeout(() => {
          write({
            jsonrpc: "2.0",
            id: firstId,
            result: {
              stopReason: "end_turn",
              usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 120 },
            },
          });
        }, 20);
        setTimeout(() => {
          write({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: activeSessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "steered-ok cancel=" + cancelCount },
                messageId: "m2",
              },
            },
          });
          write({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              stopReason: "end_turn",
              usage: { inputTokens: 50, outputTokens: 30, cachedReadTokens: 10, cachedWriteTokens: 0, totalTokens: 90 },
            },
          });
        }, 60);
        break;
      }
      if (text === "PRIMARY_WITH_PERM") {
        p1Id = msg.id;
        write({
          jsonrpc: "2.0",
          id: 9101,
          method: "session/request_permission",
          params: {
            sessionId: activeSessionId,
            toolCall: { toolCallId: "tc-p1", kind: "execute", title: "Allow cmd?" },
            options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow" }],
          },
        });
        break;
      }
      if (text === "PRIMARY_FOR_32603") {
        p1Id = msg.id;
        p1Timer = setTimeout(() => {
          const id = p1Id;
          p1Id = null;
          write({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: activeSessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "primary-survived" }, messageId: "m3" },
            },
          });
          write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        }, 80);
        break;
      }
      if (text === "STEER_32603") {
        write({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32603, message: "Internal error: blocked on interaction" },
        });
        break;
      }
      write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      break;
    }
    case "session/close":
      if (p1Timer) clearTimeout(p1Timer);
      write({ jsonrpc: "2.0", id: msg.id, result: {} });
      break;
    default:
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
  }
});
`;
  fs.writeFileSync(fakeAcpPath, fakeCode, "utf8");

  const events = [];
  const adapter = new AgyAcpAdapter({
    id: "steer-1",
    cwd: dir,
    config: { daemonVersion: "0.1.0" },
    options: { skipPermissions: false },
    internal: { spawnCommand: process.execPath, spawnArgs: [fakeAcpPath] },
    onEvent: (ev) => events.push(ev),
    onFileEdited: () => {},
  });

  try {
    await adapter.start();

    // 1. Concurrent steer overlaps P1 without cancel; single turn_completed with summed usage.
    await adapter.prompt("PRIMARY_SLOW");
    await waitUntil(() => events.some((e) => e.type === "text_delta" && e.delta.includes("p1-part1")));
    const steerRes = await adapter.steer("STEER_INJECT");
    assert.equal(steerRes.steered, true);
    assert.equal(events.some((e) => e.type === "user_message" && e.delivery === "steer"), false);
    assert.ok(
      events.some(
        (e) => e.type === "queue_update" && Array.isArray(e.steering) && e.steering[0] === "STEER_INJECT"
      ),
      "Steer should appear immediately in queue_update before ingestion"
    );

    const turnDone = await waitUntil(() => events.find((e) => e.type === "turn_completed"));
    assert.equal(turnDone.aborted, false);
    assert.equal(events.filter((e) => e.type === "turn_completed").length, 1);
    assert.equal(turnDone.usage.totalTokens, 210);
    assert.equal(turnDone.usage.inputTokens, 150);
    assert.equal(turnDone.usage.outputTokens, 50);
    const steerMsgIdx = events.findIndex((e) => e.type === "user_message" && e.delivery === "steer");
    const steeredReplyIdx = events.findIndex(
      (e) => e.type === "text_delta" && e.delta.includes("steered-ok cancel=0")
    );
    assert.ok(steerMsgIdx !== -1 && steeredReplyIdx !== -1 && steerMsgIdx < steeredReplyIdx);
    assert.ok(
      events.some((e) => e.type === "message_end" && e.text.includes("steered-ok cancel=0")),
      "Steered prompt should complete without issuing session/cancel"
    );

    // 2. Pending permission prompt blocks steer cleanly.
    events.length = 0;
    await adapter.prompt("PRIMARY_WITH_PERM");
    const permReq = await waitUntil(() => events.find((e) => e.type === "approval_request"));
    await assert.rejects(() => adapter.steer("SHOULD_REJECT"), /pending permission or question/i);
    await adapter.respondToRequest(permReq.requestId, { optionId: "allow-once" });
    await waitUntil(() => events.find((e) => e.type === "turn_completed"));

    // 3. -32603 race error on steered prompt emits non-fatal error without aborting P1.
    events.length = 0;
    await adapter.prompt("PRIMARY_FOR_32603");
    await adapter.steer("STEER_32603");
    const nonFatalErr = await waitUntil(() => events.find((e) => e.type === "error" && e.fatal === false));
    assert.match(nonFatalErr.message, /waiting on an interaction/i);
    assert.equal(adapter.streaming, true);
    const survivedTurn = await waitUntil(() => events.find((e) => e.type === "turn_completed"));
    assert.equal(survivedTurn.aborted, false);
    assert.equal(
      events.some((e) => e.type === "user_message" && e.delivery === "steer" && e.text === "STEER_32603"),
      false,
      "Rejected -32603 steer should be removed from pendingSteers and never emitted"
    );
    assert.ok(events.some((e) => e.type === "message_end" && e.text.includes("primary-survived")));
  } finally {
    await adapter.close();
    removeDirQuietly(dir);
  }
});

test("agy-acp defers mid-turn steer user_message until after in-flight tool batch completes and before post-steer output", async () => {
  const dir = makeTempDir("agent-daemon-agy-steer-order-");
  const fakeAcpPath = path.join(dir, "fake-steer-order-acp.mjs");

  const fakeCode = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let activeSessionId = "s-order-1";
let p1Id = null;

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === undefined) return;
  switch (msg.method) {
    case "initialize":
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      break;
    case "session/new":
      write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: activeSessionId, configOptions: [] } });
      break;
    case "session/prompt": {
      const text = msg.params.prompt?.[0]?.text || "";
      if (text === "PRIMARY_TOOL") {
        p1Id = msg.id;
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Pre-tool thought" }, messageId: "m1" },
          },
        });
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-pre-1",
              kind: "execute",
              title: "Run check",
              rawInput: { command: "echo hi" },
            },
          },
        });
        break;
      }
      if (text === "STEER_AFTER_TOOL") {
        const firstId = p1Id;
        p1Id = null;
        // Finish the in-flight tool call BEFORE emitting post-steer thinking/reply.
        setTimeout(() => {
          write({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: activeSessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc-pre-1",
                status: "completed",
                content: [{ type: "content", content: { type: "text", text: "hi" } }],
              },
            },
          });
          write({ jsonrpc: "2.0", id: firstId, result: { stopReason: "end_turn" } });
        }, 25);
        setTimeout(() => {
          write({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: activeSessionId,
              update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Post-steer thought" }, messageId: "m2" },
            },
          });
          write({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: activeSessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Post-steer reply" }, messageId: "m2" },
            },
          });
          write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }, 55);
        break;
      }
      write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      break;
    }
    case "session/close":
      write({ jsonrpc: "2.0", id: msg.id, result: {} });
      break;
    default:
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
  }
});
`;
  fs.writeFileSync(fakeAcpPath, fakeCode, "utf8");

  const events = [];
  const adapter = new AgyAcpAdapter({
    id: "steer-order-1",
    cwd: dir,
    config: { daemonVersion: "0.1.0" },
    options: { skipPermissions: true },
    internal: { spawnCommand: process.execPath, spawnArgs: [fakeAcpPath] },
    onEvent: (ev) => events.push(ev),
    onFileEdited: () => {},
  });

  try {
    await adapter.start();
    await adapter.prompt("PRIMARY_TOOL");
    await waitUntil(() => events.some((e) => e.type === "tool_start" && e.toolCallId === "tc-pre-1"));

    await adapter.steer("STEER_AFTER_TOOL");
    // Immediately after steer(), queue_update is populated and NO steer user_message is emitted yet.
    assert.equal(events.some((e) => e.type === "user_message" && e.delivery === "steer"), false);
    const lastQueue = [...events].reverse().find((e) => e.type === "queue_update");
    assert.deepEqual(lastQueue?.steering, ["STEER_AFTER_TOOL"]);

    await waitUntil(() => events.some((e) => e.type === "turn_completed"));

    const toolDoneIdx = events.findIndex((e) => e.type === "tool_done" && e.toolCallId === "tc-pre-1");
    const steerIdx = events.findIndex(
      (e) => e.type === "user_message" && e.delivery === "steer" && e.text === "STEER_AFTER_TOOL"
    );
    const queueClearIdx = events.findIndex(
      (e, i) => i > steerIdx && e.type === "queue_update" && e.steering.length === 0
    );
    const postThinkIdx = events.findIndex(
      (e) => e.type === "thinking_delta" && e.delta.includes("Post-steer thought")
    );
    const postTextIdx = events.findIndex(
      (e) => e.type === "text_delta" && e.delta.includes("Post-steer reply")
    );

    assert.ok(toolDoneIdx !== -1, "tool_done expected");
    assert.ok(steerIdx !== -1, "flushed steer user_message expected");
    assert.ok(queueClearIdx !== -1, "queue clear expected");
    assert.ok(postThinkIdx !== -1 && postTextIdx !== -1, "post-steer thinking/reply expected");
    assert.ok(toolDoneIdx < steerIdx, "steer bubble must appear AFTER in-flight tool_done");
    assert.ok(steerIdx < postThinkIdx, "steer bubble must appear BEFORE post-steer thinking");
    assert.ok(postThinkIdx < postTextIdx, "post-steer thinking must precede reply");
  } finally {
    await adapter.close();
    removeDirQuietly(dir);
  }
});

async function waitUntil(pred, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = pred();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for condition (${timeoutMs}ms)`);
}

test(
  "real agy acp with gemini-helium-medium over daemon WebSocket API",
  { timeout: 180000 },
  async () => {
    const tempRoot = makeTempDir("agent-daemon-agy-int-");
    const dataDir = path.join(tempRoot, "data");
    const workDir = path.join(tempRoot, "work");
    const fileEventsPath = path.join(tempRoot, "file-events.jsonl");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, "note.txt"), "hello before\n", "utf8");

    const env = {
      ...process.env,
      AGENT_DAEMON_DATA_DIR: dataDir,
      AGENT_DAEMON_FILE_EVENTS: fileEventsPath,
      AGENT_DAEMON_PORT: "0",
    };

    try {
      const launched = spawnSync(process.execPath, [launcherPath], { env, encoding: "utf8" });
      assert.equal(launched.status, 0, launched.stderr);
      const daemonState = JSON.parse(launched.stdout.trim());
      assert.ok(daemonState.harnesses.includes("agy"));

      const ws = await createWsClient(`${daemonState.wsUrl}?token=${encodeURIComponent(daemonState.token)}`);
      const created = await ws.send("create_session", {
        harness: "agy",
        cwd: workDir,
        model: "gemini-helium-medium",
        mode: "accept-edits",
        terminalId: "t_agy_int",
      });

      const session = created.session;
      const sessionId = session.id;
      assert.equal(session.harness, "agy");
      assert.equal(session.status, "idle");
      assert.equal(session.model.id, "gemini-helium");
      assert.equal(session.thinkingLevel, "medium");
      assert.equal(session.capabilities.streamsThinking, true);
      assert.equal(session.capabilities.reportsCost, false);
      assert.equal(session.capabilities.reportsTps, false);
      assert.equal(session.capabilities.reportsContextWindow, true);
      assert.equal(session.capabilities.nativeDiffs, true);

      await ws.send("prompt", {
        sessionId,
        text: "First read note.txt using read_file. Then solve this logic puzzle carefully step by step before answering: Alice, Bob, and Carol each own a different pet (cat, dog, fish) and like a different color (red, blue, green). Alice does not have the cat or red. Bob likes blue. The person with the dog likes green. Consider all valid permutations thoroughly, include the exact text from note.txt, and state every valid solution clearly.",
      });

      const settled = await ws.waitForEvent((e) => e.type === "turn_completed", 120000);
      assert.equal(settled.aborted, false);

      const textDeltas = ws.events.filter((e) => e.type === "text_delta" && e.delta.length > 0);
      const thinkingDeltas = ws.events.filter((e) => e.type === "thinking_delta" && e.delta.length > 0);
      const toolStarts = ws.events.filter((e) => e.type === "tool_start");
      const toolDones = ws.events.filter((e) => e.type === "tool_done");
      const commandsEvents = ws.events.filter((e) => e.type === "commands_update");

      assert.ok(textDeltas.length > 0, "Expected streaming text_delta events");
      assert.ok(
        thinkingDeltas.length > 0,
        `Expected streaming thinking_delta events. Event types: ${Array.from(new Set(ws.events.map((e) => e.type))).join(",")}`
      );
      assert.ok(toolStarts.length > 0, "Expected at least one tool_start event");
      assert.ok(toolDones.length > 0, "Expected at least one tool_done event");
      assert.ok(
        toolDones.some((t) => typeof t.output === "string" && t.output.includes("hello before")),
        "Expected read tool output to contain note.txt contents"
      );
      assert.ok(toolDones.some((t) => Number.isFinite(t.durationMs)), "Expected tool durationMs");
      assert.ok(commandsEvents.length > 0, "Expected available_commands_update event");

      const snap = await ws.send("get_snapshot", { sessionId });
      assert.equal(snap.session.usage.costUsd, null);
      assert.equal(snap.session.usage.tps, null);
      assert.ok(snap.session.usage.totalTokens > 0);
      assert.ok(snap.session.usage.contextWindow > 0);

      console.log(
        JSON.stringify({
          model: snap.session.model?.ref,
          textDeltas: textDeltas.length,
          thinkingDeltas: thinkingDeltas.length,
          tools: toolDones.map((t) => `${t.toolName}(${t.durationMs}ms)`),
          commands: snap.session.commands.length,
          usage: snap.session.usage,
        })
      );

      await ws.send("close_session", { sessionId });
      const afterClose = await ws.send("list_sessions");
      assert.equal(afterClose.sessions.length, 0);
      await ws.close();
    } finally {
      spawnSync(process.execPath, [launcherPath, "--stop"], { env, encoding: "utf8" });
      removeDirQuietly(tempRoot);
    }
  }
);
