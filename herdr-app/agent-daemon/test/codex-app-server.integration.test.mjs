import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  CodexAppServerAdapter,
  buildCodexSpawnSpec,
  normalizeCodexPath,
  stripCodexModelPrefix,
} from "../src/adapters/codex-app-server.mjs";
import { resolveCodexBinary } from "../src/config.mjs";
import { startDaemon } from "../src/daemon.mjs";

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
          send(type, payload = {}, timeoutMs = 30000) {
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
          waitForEvent(pred, timeoutMs = 30000) {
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

test("codex helpers normalize paths, strip prefixes, and resolve standalone binary", () => {
  assert.equal(normalizeCodexPath("/C:/Users/dev/file.ts"), "C:/Users/dev/file.ts");
  assert.equal(normalizeCodexPath("C:\\Users\\dev\\file.ts"), "C:\\Users\\dev\\file.ts");
  assert.equal(normalizeCodexPath(""), null);

  assert.equal(stripCodexModelPrefix("codex:gpt-6-luna"), "gpt-6-luna");
  assert.equal(stripCodexModelPrefix("codex/gpt-6-luna"), "gpt-6-luna");
  assert.equal(stripCodexModelPrefix("gpt-6-luna"), "gpt-6-luna");

  const tmpHome = makeTempDir("codex-resolve-");
  try {
    const standalone = path.join(
      tmpHome,
      ".codex",
      "packages",
      "standalone",
      "current",
      "bin",
      "codex.exe"
    );
    fs.mkdirSync(path.dirname(standalone), { recursive: true });
    fs.writeFileSync(standalone, "");

    assert.equal(resolveCodexBinary("C:\\custom\\codex.exe", {}, "win32", tmpHome), "C:\\custom\\codex.exe");
    assert.equal(resolveCodexBinary("", { PATH: "" }, "win32", tmpHome), standalone);

    const spec = buildCodexSpawnSpec({ codexBinary: standalone });
    assert.equal(spec.command, standalone);
    assert.deepEqual(spec.args, ["app-server", "--stdio"]);
  } finally {
    removeDirQuietly(tmpHome);
  }
});

test("codex app-server adapter handles init, streaming, steer, approvals, diffs, model/effort, resume, and close", async () => {
  const dir = makeTempDir("agent-daemon-codex-unit-");
  const fileEventsPath = path.join(dir, "file-events.jsonl");
  const fakeCodexPath = path.join(dir, "fake-codex.mjs");
  const editedFile = path.join(dir, "demo.txt");
  fs.writeFileSync(editedFile, "before\n", "utf8");

  const fakeCodexCode = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let initializedClient = null;
let sawInitializedNotify = false;
let activeThreadId = "thr_1";
let activeTurnId = null;
let turnSeq = 0;
let serverReqSeq = 100;
let lastTurnParams = null;
let steeredTexts = [];
let pendingCmdResolve = null;
let pendingFileResolve = null;
let renamedTo = null;
let unsubscribed = false;

const MODELS = [
  {
    id: "gpt-6-luna",
    model: "gpt-6-luna",
    displayName: "GPT-6-Luna",
    description: "Luna model",
    hidden: false,
    isDefault: true,
    defaultReasoningEffort: "medium",
    inputModalities: ["text", "image"],
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Fast" },
      { reasoningEffort: "medium", description: "Balanced" },
      { reasoningEffort: "high", description: "Deep" },
    ],
  },
  {
    id: "gpt-5.6-luna",
    model: "gpt-5.6-luna",
    displayName: "GPT-5.6-Luna",
    description: "Older Luna",
    hidden: false,
    isDefault: false,
    defaultReasoningEffort: "low",
    inputModalities: ["text"],
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Fast" },
      { reasoningEffort: "high", description: "Deep" },
    ],
  },
];

const sendServerRequest = (method, params) => {
  const id = ++serverReqSeq;
  write({ jsonrpc: "2.0", id, method, params });
  return id;
};

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  // Response to server->client approval requests
  if (msg.method === undefined && msg.id !== undefined) {
    if (pendingCmdResolve && pendingCmdResolve.id === msg.id) {
      const fn = pendingCmdResolve.resolve;
      pendingCmdResolve = null;
      fn(msg.result);
    } else if (pendingFileResolve && pendingFileResolve.id === msg.id) {
      const fn = pendingFileResolve.resolve;
      pendingFileResolve = null;
      fn(msg.result);
    }
    return;
  }

  if (msg.method === "initialized") {
    sawInitializedNotify = true;
    return;
  }

  const { id, method, params = {} } = msg;

  if (method === "initialize") {
    initializedClient = params.clientInfo;
    write({
      jsonrpc: "2.0",
      id,
      result: {
        codexHome: ${JSON.stringify(dir)},
        platformFamily: "windows",
        platformOs: "windows",
        userAgent: "codex-fake/0.180.0",
      },
    });
    return;
  }

  if (method === "model/list") {
    write({ jsonrpc: "2.0", id, result: { data: MODELS, nextCursor: null } });
    return;
  }

  if (method === "skills/list") {
    write({
      jsonrpc: "2.0",
      id,
      result: {
        data: [
          {
            cwd: params.cwds?.[0] || "",
            errors: [],
            skills: [
              {
                name: "debugging",
                description: "Systematic debugging",
                shortDescription: "Debug issues",
                enabled: true,
                path: "/skills/debugging/SKILL.md",
                scope: "user",
              },
            ],
          },
        ],
      },
    });
    return;
  }

  if (method === "thread/start") {
    activeThreadId = "thr_" + (++turnSeq);
    write({
      jsonrpc: "2.0",
      id,
      result: {
        approvalPolicy: params.approvalPolicy || "on-request",
        approvalsReviewer: "user",
        cwd: params.cwd || ${JSON.stringify(dir)},
        model: params.model || "gpt-6-luna",
        modelProvider: "openai",
        reasoningEffort: "medium",
        sandbox: { type: "workspaceWrite" },
        thread: {
          id: activeThreadId,
          sessionId: activeThreadId,
          cwd: params.cwd || ${JSON.stringify(dir)},
          model: params.model || "gpt-6-luna",
          modelProvider: "openai",
          name: null,
          preview: "",
          cliVersion: "0.180.0",
          createdAt: Math.floor(Date.now() / 1000),
          updatedAt: Math.floor(Date.now() / 1000),
          ephemeral: Boolean(params.ephemeral),
          projectId: null,
          source: "appServer",
          status: { type: "idle" },
          turns: [],
        },
      },
    });
    return;
  }

  if (method === "thread/list") {
    write({
      jsonrpc: "2.0",
      id,
      result: {
        data: [
          {
            id: "thr_saved_99",
            sessionId: "thr_saved_99",
            cwd: params.cwd || ${JSON.stringify(dir)},
            name: "Saved Codex Thread",
            preview: "Refactor adapter",
            updatedAt: 1767300000,
            createdAt: 1767290000,
          },
        ],
        nextCursor: null,
      },
    });
    return;
  }

  if (method === "thread/resume") {
    activeThreadId = params.threadId;
    write({
      jsonrpc: "2.0",
      id,
      result: {
        approvalPolicy: params.approvalPolicy || "on-request",
        approvalsReviewer: "user",
        cwd: params.cwd || ${JSON.stringify(dir)},
        model: "gpt-5.6-luna",
        modelProvider: "openai",
        reasoningEffort: "high",
        sandbox: { type: "workspaceWrite" },
        thread: {
          id: activeThreadId,
          sessionId: activeThreadId,
          cwd: params.cwd || ${JSON.stringify(dir)},
          model: "gpt-5.6-luna",
          modelProvider: "openai",
          name: "Saved Codex Thread",
          preview: "Refactor adapter",
          cliVersion: "0.180.0",
          createdAt: 1767290000,
          updatedAt: 1767300000,
          ephemeral: false,
          projectId: null,
          source: "appServer",
          status: { type: "idle" },
          turns: [
            {
              id: "turn_old_1",
              status: "completed",
              items: [
                { id: "u1", type: "userMessage", content: [{ type: "text", text: "Fix demo.txt" }] },
                { id: "r1", type: "reasoning", summary: ["Checking demo.txt"], content: [] },
                {
                  id: "fc1",
                  type: "fileChange",
                  status: "completed",
                  changes: [
                    {
                      path: ${JSON.stringify(editedFile)},
                      kind: { type: "update", move_path: null },
                      diff: "@@ -1,1 +1,1 @@\\n-old\\n+new",
                    },
                  ],
                },
                { id: "a1", type: "agentMessage", text: "Fixed demo.txt." },
              ],
            },
          ],
        },
      },
    });
    return;
  }

  if (method === "thread/name/set") {
    renamedTo = params.name;
    write({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "thread/unsubscribe") {
    unsubscribed = true;
    write({ jsonrpc: "2.0", id, result: { status: "unsubscribed" } });
    return;
  }

  if (method === "turn/steer") {
    if (params.expectedTurnId !== activeTurnId) {
      write({ jsonrpc: "2.0", id, error: { code: -32000, message: "Turn mismatch" } });
      return;
    }
    const text = (params.input || []).filter((x) => x.type === "text").map((x) => x.text).join("");
    steeredTexts.push(text);
    write({ jsonrpc: "2.0", id, result: { turnId: activeTurnId } });
    write({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: activeThreadId, turnId: activeTurnId, itemId: "msg_steer", delta: "Steered: " + text },
    });
    write({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: activeThreadId,
        turnId: activeTurnId,
        completedAtMs: Date.now(),
        item: { id: "msg_steer", type: "agentMessage", text: "Steered: " + text },
      },
    });
    write({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: activeThreadId,
        turn: { id: activeTurnId, status: "completed", items: [] },
      },
    });
    activeTurnId = null;
    return;
  }

  if (method === "turn/interrupt") {
    write({ jsonrpc: "2.0", id, result: {} });
    if (activeTurnId) {
      const tid = activeTurnId;
      activeTurnId = null;
      write({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: activeThreadId,
          turn: { id: tid, status: "interrupted", items: [] },
        },
      });
    }
    return;
  }

  if (method === "turn/start") {
    lastTurnParams = params;
    const text = (params.input || []).filter((x) => x.type === "text").map((x) => x.text).join("");
    activeTurnId = "turn_" + (++turnSeq);
    write({
      jsonrpc: "2.0",
      id,
      result: { turn: { id: activeTurnId, status: "inProgress", items: [] } },
    });
    write({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: activeThreadId, turn: { id: activeTurnId, status: "inProgress", items: [] } },
    });

    if (text.includes("WAIT_FOR_STEER")) {
      write({
        jsonrpc: "2.0",
        method: "item/reasoning/summaryTextDelta",
        params: { threadId: activeThreadId, turnId: activeTurnId, itemId: "rs_steer", summaryIndex: 0, delta: "Working..." },
      });
      return;
    }

    if (text.includes("CHECK_OVERRIDES")) {
      const summary = JSON.stringify({
        client: initializedClient?.name,
        sawInit: sawInitializedNotify,
        model: params.model,
        effort: params.effort,
        approvalPolicy: params.approvalPolicy,
        renamedTo,
      });
      write({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId: activeThreadId, turnId: activeTurnId, itemId: "msg_ovr", delta: summary },
      });
      write({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: activeThreadId,
          turn: { id: activeTurnId, status: "completed", items: [] },
        },
      });
      activeTurnId = null;
      return;
    }

    // Full workflow turn: reasoning -> command approval -> command exec -> file approval -> fileChange diff -> agentMessage -> usage -> complete
    const tid = activeThreadId;
    const turnId = activeTurnId;
    (async () => {
      write({
        jsonrpc: "2.0",
        method: "item/started",
        params: { threadId: tid, turnId, startedAtMs: Date.now(), item: { id: "rs_1", type: "reasoning", summary: [], content: [] } },
      });
      write({
        jsonrpc: "2.0",
        method: "item/reasoning/summaryTextDelta",
        params: { threadId: tid, turnId, itemId: "rs_1", summaryIndex: 0, delta: "Plan step 1" },
      });
      write({
        jsonrpc: "2.0",
        method: "item/reasoning/summaryPartAdded",
        params: { threadId: tid, turnId, itemId: "rs_1", summaryIndex: 1 },
      });
      write({
        jsonrpc: "2.0",
        method: "item/reasoning/summaryTextDelta",
        params: { threadId: tid, turnId, itemId: "rs_1", summaryIndex: 1, delta: "Plan step 2" },
      });

      // Command tool + approval
      write({
        jsonrpc: "2.0",
        method: "item/started",
        params: {
          threadId: tid,
          turnId,
          startedAtMs: Date.now(),
          item: { id: "cmd_1", type: "commandExecution", command: "echo hi", commandActions: [], cwd: ${JSON.stringify(dir)}, status: "inProgress" },
        },
      });
      const cmdDecision = await new Promise((resolve) => {
        const reqId = sendServerRequest("item/commandExecution/requestApproval", {
          threadId: tid,
          turnId,
          itemId: "cmd_1",
          command: "echo hi",
          cwd: ${JSON.stringify(dir)},
          reason: "Run echo",
          startedAtMs: Date.now(),
        });
        pendingCmdResolve = { id: reqId, resolve };
      });
      write({
        jsonrpc: "2.0",
        method: "item/commandExecution/outputDelta",
        params: { threadId: tid, turnId, itemId: "cmd_1", delta: "hi (" + JSON.stringify(cmdDecision.decision) + ")\\n" },
      });
      write({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId: tid,
          turnId,
          completedAtMs: Date.now(),
          item: {
            id: "cmd_1",
            type: "commandExecution",
            command: "echo hi",
            commandActions: [],
            cwd: ${JSON.stringify(dir)},
            status: "completed",
            exitCode: 0,
            durationMs: 42,
            aggregatedOutput: "hi (" + JSON.stringify(cmdDecision.decision) + ")\\n",
          },
        },
      });

      // File change tool + approval + diff
      write({
        jsonrpc: "2.0",
        method: "item/started",
        params: {
          threadId: tid,
          turnId,
          startedAtMs: Date.now(),
          item: {
            id: "fc_1",
            type: "fileChange",
            status: "inProgress",
            changes: [{ path: ${JSON.stringify(editedFile)}, kind: { type: "update", move_path: null }, diff: "@@ -1,1 +1,1 @@\\n-before\\n+after" }],
          },
        },
      });
      const fileDecision = await new Promise((resolve) => {
        const reqId = sendServerRequest("item/fileChange/requestApproval", {
          threadId: tid,
          turnId,
          itemId: "fc_1",
          reason: "Update demo.txt",
          startedAtMs: Date.now(),
        });
        pendingFileResolve = { id: reqId, resolve };
      });
      write({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId: tid,
          turnId,
          completedAtMs: Date.now(),
          item: {
            id: "fc_1",
            type: "fileChange",
            status: fileDecision.decision === "decline" ? "declined" : "completed",
            changes: [{ path: ${JSON.stringify(editedFile)}, kind: { type: "update", move_path: null }, diff: "@@ -1,1 +1,1 @@\\n-before\\n+after" }],
          },
        },
      });

      // Final agent message + token usage
      write({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId: tid, turnId, itemId: "msg_1", delta: "Done " },
      });
      write({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId: tid, turnId, itemId: "msg_1", delta: "editing!" },
      });
      write({
        jsonrpc: "2.0",
        method: "thread/tokenUsage/updated",
        params: {
          threadId: tid,
          turnId,
          tokenUsage: {
            modelContextWindow: 272000,
            last: { inputTokens: 1200, cachedInputTokens: 600, outputTokens: 200, reasoningOutputTokens: 80, totalTokens: 1400 },
            total: { inputTokens: 1200, cachedInputTokens: 600, outputTokens: 200, reasoningOutputTokens: 80, totalTokens: 1400 },
          },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: tid,
          turn: { id: turnId, status: "completed", durationMs: 123, items: [] },
        },
      });
      activeTurnId = null;
    })();
    return;
  }

  write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method: " + method } });
});
`;

  fs.writeFileSync(fakeCodexPath, fakeCodexCode, "utf8");

  const daemon = await startDaemon({
    embedded: true,
    host: "127.0.0.1",
    port: 0,
    dataDir: path.join(dir, "data"),
    appHome: dir,
    fileEventsPath,
    coalesceMs: 0,
    adapterFactories: {
      codex: (ctx) =>
        new CodexAppServerAdapter({
          ...ctx,
          internal: {
            spawnCommand: process.execPath,
            spawnArgs: [fakeCodexPath],
          },
        }),
    },
  });

  try {
    assert.ok(daemon.state.harnesses.includes("codex"));

    const client = await createWsClient(
      `${daemon.state.wsUrl}?token=${encodeURIComponent(daemon.state.token)}`
    );
    try {
      const created = await client.send("create_session", {
        harness: "codex",
        cwd: dir,
        skipPermissions: false,
      });
      const sessionId = created.session.id;
      await client.send("subscribe", { sessionId });

      const snap0 = await client.send("get_snapshot", { sessionId });
      assert.equal(snap0.session.harness, "codex");
      assert.equal(snap0.session.capabilities.supportsSteer, true);
      assert.equal(snap0.session.capabilities.nativeDiffs, true);
      assert.equal(snap0.session.model.id, "gpt-6-luna");
      assert.equal(snap0.session.thinkingLevel, "medium");
      assert.deepEqual(snap0.session.availableThinkingLevels, ["low", "medium", "high"]);
      assert.ok(snap0.session.commands.some((c) => c.name === "debugging"));

      // Turn 1: full turn with interactive approvals + streaming + diffs + usage
      await client.send("prompt", { sessionId, text: "Edit demo.txt" });

      const cmdApproval = await client.waitForEvent(
        (e) => e.type === "approval_request" && e.method === "command_approval"
      );
      assert.match(cmdApproval.message, /echo hi/);
      await client.send("resolve_request", {
        sessionId,
        requestId: cmdApproval.requestId,
        optionId: "acceptForSession",
      });

      const fileApproval = await client.waitForEvent(
        (e) => e.type === "approval_request" && e.method === "file_change_approval"
      );
      await client.send("resolve_request", {
        sessionId,
        requestId: fileApproval.requestId,
        optionId: "accept",
      });

      await client.waitForEvent((e) => e.type === "turn_completed");

      const snap1 = await client.send("get_snapshot", { sessionId });
      const asst1 = snap1.timeline.filter((i) => i.role === "assistant");
      assert.ok(asst1.some((a) => a.thinking.includes("Plan step 1") && a.thinking.includes("Plan step 2")));
      assert.ok(asst1.some((a) => a.text === "Done editing!"));
      const cmdTool = snap1.timeline.find((i) => i.role === "tool" && i.toolName === "bash");
      assert.equal(cmdTool.status, "done");
      assert.equal(cmdTool.exitCode, 0);
      assert.match(cmdTool.output, /acceptForSession/);
      const fcTool = snap1.timeline.find((i) => i.role === "tool" && i.toolName === "apply_patch");
      assert.equal(fcTool.status, "done");
      assert.equal(fcTool.diffs.length, 1);
      assert.match(fcTool.diffs[0].diff, /\+after/);
      assert.equal(snap1.session.usage.contextWindow, 272000);
      assert.equal(snap1.session.usage.contextTokens, 1400);

      // Verify onFileEdited emitted file-events.jsonl
      assert.ok(fs.existsSync(fileEventsPath));
      const feText = fs.readFileSync(fileEventsPath, "utf8");
      assert.match(feText, /demo\.txt/);

      // Turn 2: native mid-turn steer
      client.events.length = 0;
      await client.send("prompt", { sessionId, text: "WAIT_FOR_STEER" });
      await client.waitForEvent((e) => e.type === "thinking_delta");
      const steerRes = await client.send("steer", { sessionId, text: "Pivot now" });
      assert.equal(steerRes.steered, true);
      await client.waitForEvent((e) => e.type === "turn_completed");
      const snap2 = await client.send("get_snapshot", { sessionId });
      assert.ok(snap2.timeline.some((i) => i.role === "assistant" && i.text.includes("Steered: Pivot now")));

      // Model switch + effort switch + session rename
      await client.send("set_model", { sessionId, provider: "codex", modelId: "gpt-5.6-luna" });
      await client.send("set_thinking_level", { sessionId, level: "high" });
      await client.send("rename_session", { sessionId, name: "Codex Integration" });

      client.events.length = 0;
      await client.send("prompt", { sessionId, text: "CHECK_OVERRIDES" });
      await client.waitForEvent((e) => e.type === "turn_completed");
      const snap3 = await client.send("get_snapshot", { sessionId });
      const lastAsst = [...snap3.timeline].reverse().find((i) => i.role === "assistant");
      const payload = JSON.parse(lastAsst.text);
      assert.equal(payload.client, "herdr-agent-daemon");
      assert.equal(payload.sawInit, true);
      assert.equal(payload.model, "gpt-5.6-luna");
      assert.equal(payload.effort, "high");
      assert.equal(payload.approvalPolicy, "on-request");
      assert.equal(payload.renamedTo, "Codex Integration");

      // List conversations & switch/resume thread with history hydration
      const convRes = await client.send("list_conversations", { sessionId, harness: "codex", cwd: dir });
      assert.equal(convRes.conversations.length, 1);
      assert.equal(convRes.conversations[0].id, "thr_saved_99");
      assert.equal(convRes.conversations[0].title, "Saved Codex Thread");

      await client.send("switch_session", { sessionId, conversationId: "thr_saved_99" });
      const snapResumed = await client.send("get_snapshot", { sessionId });
      assert.equal(snapResumed.session.nativeSessionId, "thr_saved_99");
      assert.equal(snapResumed.session.sessionName, "Saved Codex Thread");
      assert.ok(snapResumed.timeline.some((i) => i.role === "user" && i.text === "Fix demo.txt"));
      assert.ok(snapResumed.timeline.some((i) => i.role === "tool" && i.toolName === "apply_patch"));
      assert.ok(snapResumed.timeline.some((i) => i.role === "assistant" && i.text === "Fixed demo.txt."));

      // Turn interrupt / abort test
      client.events.length = 0;
      await client.send("prompt", { sessionId, text: "WAIT_FOR_STEER" });
      await client.waitForEvent((e) => e.type === "thinking_delta");
      await client.send("abort", { sessionId });
      const abortedEv = await client.waitForEvent((e) => e.type === "turn_completed");
      assert.equal(abortedEv.aborted, true);

      // Skip permissions auto-approval test
      const createdAuto = await client.send("create_session", {
        harness: "codex",
        cwd: dir,
        skipPermissions: true,
      });
      const autoId = createdAuto.session.id;
      await client.send("subscribe", { sessionId: autoId });
      client.events.length = 0;
      await client.send("prompt", { sessionId: autoId, text: "Auto approve turn" });
      await client.waitForEvent((e) => e.type === "turn_completed" && e.sessionId === autoId);
      assert.equal(
        client.events.some((e) => e.type === "approval_request" && e.sessionId === autoId),
        false
      );

      await client.send("close_session", { sessionId });
      await client.send("close_session", { sessionId: autoId });
    } finally {
      await client.close();
    }
  } finally {
    await daemon.shutdown();
    removeDirQuietly(dir);
  }
});

test("codex app-server adapter resolves pre-turn/started activeTurnId race window cleanly on immediate steer", async () => {
  const dir = makeTempDir("agent-daemon-codex-race-");
  const fakeCodexPath = path.join(dir, "fake-codex-race.mjs");

  const fakeCode = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let activeThreadId = "thr_race_1";
let activeTurnId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialized") return;

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    write({ jsonrpc: "2.0", id, result: { codexHome: ${JSON.stringify(dir)}, userAgent: "fake/1" } });
    return;
  }
  if (method === "model/list") {
    write({ jsonrpc: "2.0", id, result: { data: [], nextCursor: null } });
    return;
  }
  if (method === "skills/list") {
    write({ jsonrpc: "2.0", id, result: { data: [] } });
    return;
  }
  if (method === "thread/start") {
    write({
      jsonrpc: "2.0",
      id,
      result: {
        cwd: params.cwd || ${JSON.stringify(dir)},
        model: "gpt-6-luna",
        reasoningEffort: "medium",
        thread: { id: activeThreadId, cwd: params.cwd || ${JSON.stringify(dir)}, turns: [] },
      },
    });
    return;
  }
  if (method === "turn/start") {
    // Deliberately delay turn/start response and turn/started notification to trigger the race window.
    setTimeout(() => {
      activeTurnId = "turn_delayed_77";
      write({
        jsonrpc: "2.0",
        id,
        result: { turn: { id: activeTurnId, status: "inProgress", items: [] } },
      });
      write({
        jsonrpc: "2.0",
        method: "turn/started",
        params: { threadId: activeThreadId, turn: { id: activeTurnId, status: "inProgress", items: [] } },
      });
    }, 80);
    return;
  }
  if (method === "turn/steer") {
    if (params.expectedTurnId !== activeTurnId) {
      write({ jsonrpc: "2.0", id, error: { code: -32600, message: "ExpectedTurnMismatch" } });
      return;
    }
    const text = (params.input || []).filter((x) => x.type === "text").map((x) => x.text).join("");
    write({ jsonrpc: "2.0", id, result: { turnId: activeTurnId } });
    write({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: activeThreadId, turnId: activeTurnId, itemId: "msg_r", delta: "RaceSteered:" + text },
    });
    write({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: activeThreadId, turn: { id: activeTurnId, status: "completed", items: [] } },
    });
    activeTurnId = null;
    return;
  }
  if (method === "thread/unsubscribe") {
    write({ jsonrpc: "2.0", id, result: { status: "unsubscribed" } });
    return;
  }
  write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method: " + method } });
});
`;
  fs.writeFileSync(fakeCodexPath, fakeCode, "utf8");

  const events = [];
  const adapter = new CodexAppServerAdapter({
    id: "codex-race-1",
    cwd: dir,
    config: { daemonVersion: "0.1.0" },
    options: { skipPermissions: true },
    internal: { spawnCommand: process.execPath, spawnArgs: [fakeCodexPath] },
    onEvent: (ev) => events.push(ev),
    onFileEdited: () => {},
  });

  try {
    await adapter.start();

    // Fire prompt() without awaiting its turn/start RPC response, then immediately call steer()
    // while streaming === true and activeTurnId === null.
    const promptPromise = adapter.prompt("Slow start");
    assert.equal(adapter.streaming, true);
    assert.equal(adapter.activeTurnId, null);

    const steerPromise = adapter.steer("Immediate pivot");
    const [promptRes, steerRes] = await Promise.all([promptPromise, steerPromise]);
    assert.equal(promptRes.started, true);
    assert.equal(steerRes.steered, true);
    assert.equal(steerRes.turnId, "turn_delayed_77");

    // Wait for turn_completed
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !events.some((e) => e.type === "turn_completed")) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(events.some((e) => e.type === "message_end" && e.text === "RaceSteered:Immediate pivot"));
  } finally {
    await adapter.close();
    removeDirQuietly(dir);
  }
});

test("codex app-server adapter defers mid-turn steer user_message until after in-flight tools complete and before post-steer output", async () => {
  const dir = makeTempDir("agent-daemon-codex-steer-order-");
  const fakeCodexPath = path.join(dir, "fake-codex-order.mjs");

  const fakeCode = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let activeThreadId = "thr_order_1";
let activeTurnId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialized") return;

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    write({ jsonrpc: "2.0", id, result: { codexHome: ${JSON.stringify(dir)}, userAgent: "fake/1" } });
    return;
  }
  if (method === "model/list") {
    write({ jsonrpc: "2.0", id, result: { data: [], nextCursor: null } });
    return;
  }
  if (method === "skills/list") {
    write({ jsonrpc: "2.0", id, result: { data: [] } });
    return;
  }
  if (method === "thread/start") {
    write({
      jsonrpc: "2.0",
      id,
      result: {
        cwd: params.cwd || ${JSON.stringify(dir)},
        model: "gpt-6-luna",
        reasoningEffort: "medium",
        thread: { id: activeThreadId, cwd: params.cwd || ${JSON.stringify(dir)}, turns: [] },
      },
    });
    return;
  }
  if (method === "turn/start") {
    activeTurnId = "turn_order_1";
    write({ jsonrpc: "2.0", id, result: { turn: { id: activeTurnId, status: "inProgress", items: [] } } });
    write({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: activeThreadId, turn: { id: activeTurnId, status: "inProgress", items: [] } },
    });
    write({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: activeThreadId,
        turnId: activeTurnId,
        item: { id: "cmd_pre_1", type: "commandExecution", command: "echo hi", cwd: ${JSON.stringify(dir)}, status: "inProgress" },
      },
    });
    return;
  }
  if (method === "turn/steer") {
    write({ jsonrpc: "2.0", id, result: { turnId: activeTurnId } });
    // Even if a reasoning delta arrives before the tool finishes, steer must wait until cmd_pre_1 finishes.
    setTimeout(() => {
      write({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId: activeThreadId,
          turnId: activeTurnId,
          item: { id: "cmd_pre_1", type: "commandExecution", command: "echo hi", aggregatedOutput: "hi", exitCode: 0, status: "completed" },
        },
      });
    }, 25);
    setTimeout(() => {
      write({
        jsonrpc: "2.0",
        method: "item/reasoning/summaryTextDelta",
        params: { threadId: activeThreadId, turnId: activeTurnId, itemId: "rs_post", summaryIndex: 0, delta: "Post-steer reasoning" },
      });
      write({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId: activeThreadId, turnId: activeTurnId, itemId: "msg_post", delta: "Post-steer reply" },
      });
      write({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: activeThreadId, turn: { id: activeTurnId, status: "completed", items: [] } },
      });
      activeTurnId = null;
    }, 55);
    return;
  }
  if (method === "thread/unsubscribe") {
    write({ jsonrpc: "2.0", id, result: { status: "unsubscribed" } });
    return;
  }
  write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method: " + method } });
});
`;
  fs.writeFileSync(fakeCodexPath, fakeCode, "utf8");

  const events = [];
  const adapter = new CodexAppServerAdapter({
    id: "codex-order-1",
    cwd: dir,
    config: { daemonVersion: "0.1.0" },
    options: { skipPermissions: true },
    internal: { spawnCommand: process.execPath, spawnArgs: [fakeCodexPath] },
    onEvent: (ev) => events.push(ev),
    onFileEdited: () => {},
  });

  try {
    await adapter.start();
    await adapter.prompt("Run a tool");

    const startDeadline = Date.now() + 3000;
    while (Date.now() < startDeadline && !events.some((e) => e.type === "tool_start" && e.toolCallId === "cmd_pre_1")) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const steerRes = await adapter.steer("Pivot after tool");
    assert.equal(steerRes.steered, true);
    assert.equal(events.some((e) => e.type === "user_message" && e.delivery === "steer"), false);
    const lastQueue = [...events].reverse().find((e) => e.type === "queue_update");
    assert.deepEqual(lastQueue?.steering, ["Pivot after tool"]);

    const doneDeadline = Date.now() + 3000;
    while (Date.now() < doneDeadline && !events.some((e) => e.type === "turn_completed")) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const toolDoneIdx = events.findIndex((e) => e.type === "tool_done" && e.toolCallId === "cmd_pre_1");
    const steerIdx = events.findIndex(
      (e) => e.type === "user_message" && e.delivery === "steer" && e.text === "Pivot after tool"
    );
    const queueClearIdx = events.findIndex(
      (e, i) => i > steerIdx && e.type === "queue_update" && e.steering.length === 0
    );
    const postThinkIdx = events.findIndex(
      (e) => e.type === "thinking_delta" && e.delta.includes("Post-steer reasoning")
    );
    const postTextIdx = events.findIndex(
      (e) => e.type === "text_delta" && e.delta.includes("Post-steer reply")
    );

    assert.ok(toolDoneIdx !== -1, "tool_done expected");
    assert.ok(steerIdx !== -1, "flushed steer user_message expected");
    assert.ok(queueClearIdx !== -1, "queue clear expected");
    assert.ok(postThinkIdx !== -1 && postTextIdx !== -1, "post-steer reasoning/reply expected");
    assert.ok(toolDoneIdx < steerIdx, "steer bubble must appear AFTER in-flight tool_done");
    assert.ok(steerIdx < postThinkIdx, "steer bubble must appear BEFORE post-steer reasoning");
    assert.ok(postThinkIdx < postTextIdx, "post-steer reasoning must precede reply");
  } finally {
    await adapter.close();
    removeDirQuietly(dir);
  }
});
