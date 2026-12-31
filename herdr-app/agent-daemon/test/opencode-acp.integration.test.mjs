import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  OpencodeAcpAdapter,
  buildOpencodeSpawnSpec,
  isPlaceholderSessionTitle,
  normalizeAcpPath,
  parseOpencodeModelValue,
  resolveOpencodeModelTarget,
} from "../src/adapters/opencode-acp.mjs";
import { loadConfig, resolveOpencodeBinary } from "../src/config.mjs";
import { startDaemon } from "../src/daemon.mjs";
import { discoverStartupContext } from "../src/discovery.mjs";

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

test("resolveOpencodeBinary and buildOpencodeSpawnSpec resolve win32 exe, sibling exe, cmd fallback, and env/fileConfig overrides", () => {
  const root = makeTempDir("agent-daemon-oc-bin-");
  const dirExe = path.join(root, "dir-exe");
  const dirCmd = path.join(root, "dir-cmd");
  const dirCmdOnly = path.join(root, "dir-cmd-only");
  const dataDir = path.join(root, "data");
  const siblingExe = path.join(dirCmd, "node_modules", "@opencode", "cli", "bin", "opencode.exe");
  const directExe = path.join(dirExe, "opencode.exe");
  const wrappedCmd = path.join(dirCmd, "opencode.cmd");
  const bareCmd = path.join(dirCmdOnly, "opencode.cmd");

  fs.mkdirSync(path.dirname(siblingExe), { recursive: true });
  fs.mkdirSync(dirExe, { recursive: true });
  fs.mkdirSync(dirCmdOnly, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(directExe, "exe");
  fs.writeFileSync(wrappedCmd, "@echo off\n");
  fs.writeFileSync(siblingExe, "exe");
  fs.writeFileSync(bareCmd, "@echo off\n");

  try {
    // PATH opencode.exe preferred over sibling cmd.
    assert.equal(
      resolveOpencodeBinary("", { PATH: `${dirCmd};${dirExe}` }, "win32"),
      directExe
    );
    // Sibling node_modules\@opencode\cli\bin\opencode.exe resolved next to opencode.cmd.
    assert.equal(
      resolveOpencodeBinary("", { PATH: dirCmd }, "win32"),
      siblingExe
    );
    // PATH opencode.cmd without sibling exe falls back to that opencode.cmd.
    assert.equal(
      resolveOpencodeBinary("", { PATH: dirCmdOnly }, "win32"),
      bareCmd
    );
    // PATH opencode.cmd without sibling exe still prefers a later PATH opencode.cmd that has a sibling exe.
    assert.equal(
      resolveOpencodeBinary("", { PATH: `${dirCmdOnly};${dirCmd}` }, "win32"),
      siblingExe
    );
    // Explicitly configured .cmd resolves sibling exe when present.
    assert.equal(
      resolveOpencodeBinary(wrappedCmd, { PATH: "" }, "win32"),
      siblingExe
    );
    // Explicitly configured .cmd without sibling exe spawns via cmd.exe.
    const cmdSpec = buildOpencodeSpawnSpec(
      { opencodeBinary: bareCmd },
      {},
      { ComSpec: "C:\\Windows\\System32\\cmd.exe", PATH: "" },
      "win32"
    );
    assert.equal(cmdSpec.command, "C:\\Windows\\System32\\cmd.exe");
    assert.deepEqual(cmdSpec.args, ["/d", "/s", "/c", bareCmd, "acp"]);

    // Non-win32 defaults to opencode.
    assert.equal(resolveOpencodeBinary("", {}, "linux"), "opencode");

    // loadConfig reads fileConfig.opencodeBinary and gives AGENT_DAEMON_OPENCODE_BINARY priority.
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({ opencodeBinary: directExe }),
      "utf8"
    );
    const fromFile = loadConfig({ AGENT_DAEMON_DATA_DIR: dataDir, PATH: "" });
    assert.equal(fromFile.opencodeBinary, directExe);

    const fromEnv = loadConfig({
      AGENT_DAEMON_DATA_DIR: dataDir,
      AGENT_DAEMON_OPENCODE_BINARY: siblingExe,
      PATH: "",
    });
    assert.equal(fromEnv.opencodeBinary, siblingExe);
  } finally {
    removeDirQuietly(root);
  }
});

test("OpenCode model normalization, target resolution, path normalization, and placeholder title detection", () => {
  assert.equal(normalizeAcpPath("/C:/Users/dev/file.txt"), "C:/Users/dev/file.txt");
  assert.equal(isPlaceholderSessionTitle("New session - 2026-12-30T10:20:30.000Z"), true);
  assert.equal(isPlaceholderSessionTitle(""), true);
  assert.equal(isPlaceholderSessionTitle("Fix login bug"), false);

  const m1 = parseOpencodeModelValue(
    "openrouter/google/gemma-4-26b-a4b-it",
    "OpenRouter / Gemma 4 26B A4B IT"
  );
  assert.deepEqual(m1, {
    provider: "openrouter",
    id: "google/gemma-4-26b-a4b-it",
    ref: "openrouter/google/gemma-4-26b-a4b-it",
    name: "OpenRouter / Gemma 4 26B A4B IT",
    harness: "opencode",
  });

  const m2 = parseOpencodeModelValue("opencode/big-pickle", "Big Pickle");
  const m3 = parseOpencodeModelValue("anthropic/claude-sonnet-4", "Claude Sonnet 4");
  const m4 = parseOpencodeModelValue("bedrock/claude-sonnet-4", "Bedrock Claude Sonnet 4");
  const catalog = [m1, m2, m3, m4];

  assert.equal(
    resolveOpencodeModelTarget("openrouter", "google/gemma-4-26b-a4b-it", catalog),
    "openrouter/google/gemma-4-26b-a4b-it"
  );
  assert.equal(
    resolveOpencodeModelTarget(undefined, "openrouter/google/gemma-4-26b-a4b-it", catalog),
    "openrouter/google/gemma-4-26b-a4b-it"
  );
  assert.equal(
    resolveOpencodeModelTarget(undefined, "opencode:openrouter/google/gemma-4-26b-a4b-it", catalog),
    "openrouter/google/gemma-4-26b-a4b-it"
  );
  assert.equal(resolveOpencodeModelTarget(undefined, "big-pickle", catalog), "opencode/big-pickle");
  assert.equal(
    resolveOpencodeModelTarget(undefined, "google/gemma-4-26b-a4b-it", catalog),
    "openrouter/google/gemma-4-26b-a4b-it"
  );
  // Multi-slash model split on first '/' (e.g. from hc-spawn) still resolves via m.id === combined.
  assert.equal(
    resolveOpencodeModelTarget("google", "gemma-4-26b-a4b-it", catalog),
    "openrouter/google/gemma-4-26b-a4b-it"
  );
  assert.equal(
    resolveOpencodeModelTarget(undefined, "gemma-4-26b-a4b-it", catalog),
    "openrouter/google/gemma-4-26b-a4b-it"
  );
  assert.throws(
    () => resolveOpencodeModelTarget(undefined, "claude-sonnet-4", catalog),
    /Ambiguous OpenCode model/
  );
});

test("opencode-acp adapter full contract via fake ACP stdio server", async () => {
  const dir = makeTempDir("agent-daemon-oc-unit-");
  const piDir = path.join(dir, "pi");
  const fileEventsPath = path.join(dir, "file-events.jsonl");
  const fakeAcpPath = path.join(dir, "fake-opencode-acp.mjs");
  const createdFile = path.join(dir, "brand-new.txt");
  const editedFile = path.join(dir, "existing.txt");
  const setConfigLogPath = path.join(dir, "set-config-log.jsonl");

  // Create a decoy pi session in the same cwd to prove opencode listConversations does NOT fall through to pi.
  const encodedCwd = `--${path.resolve(dir).replace(/[:\\/]/g, "-").replace(/-+$/, "")}--`;
  const decoyPiSessDir = path.join(piDir, "sessions", encodedCwd);
  fs.mkdirSync(decoyPiSessDir, { recursive: true });
  fs.writeFileSync(
    path.join(decoyPiSessDir, "decoy.jsonl"),
    [
      JSON.stringify({ type: "session", id: "pi-decoy-1", timestamp: "2026-01-01T00:00:00Z", cwd: dir }),
      JSON.stringify({ type: "message", message: { role: "user", content: "Decoy pi prompt" } }),
    ].join("\n"),
    "utf8"
  );

  const fakeAcpCode = `
import fs from "node:fs";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const logConfig = (entry) => fs.appendFileSync(${JSON.stringify(setConfigLogPath)}, JSON.stringify(entry) + "\\n");

let currentModel = "opencode/big-pickle";
let currentEffort = "default";
let currentMode = "build";
let activeSessionId = "ses_new_1";
let pendingPromptRpcId = null;
let promptAborted = false;
let permissionReply = null;
let elicitReply = null;
let sessionSeq = 1;
let allowLoadSession = true;

function configOptions() {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "opencode/big-pickle", name: "OpenCode / Big Pickle" },
        { value: "openrouter/google/gemma-4-26b-a4b-it", name: "OpenRouter / Gemma 4 26B A4B IT" },
      ],
    },
    {
      id: "effort",
      name: "Reasoning Effort",
      category: "thought_level",
      type: "select",
      currentValue: currentEffort,
      options: [
        { value: "none", name: "None" },
        { value: "thinking", name: "Thinking" },
        { value: "default", name: "Default" },
      ],
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: currentMode,
      options: [
        { value: "build", name: "Build" },
        { value: "plan", name: "Plan" },
      ],
    },
  ];
}

function modesBlock() {
  return {
    currentModeId: currentMode,
    availableModes: [
      { id: "build", name: "Build" },
      { id: "plan", name: "Plan" },
    ],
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
          { name: "init", description: "Initialize project." },
          { name: "review", description: "Review changes." },
        ],
      },
    },
  });
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  if (msg.method === undefined && msg.id !== undefined) {
    if (msg.id === 8001) {
      permissionReply = msg.result;
      finishTurnIfReady();
    } else if (msg.id === 8002) {
      elicitReply = msg.result;
      finishTurnIfReady();
    } else if (msg.id === 8003) {
      permissionReply = msg.result;
      finishAutoAllowTurn();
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
          agentInfo: { name: "OpenCode", version: "2.7.0" },
          agentCapabilities: { loadSession: true },
        },
      });
      break;

    case "session/new":
      activeSessionId = "ses_new_" + (sessionSeq++);
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: activeSessionId, configOptions: configOptions(), modes: modesBlock() },
      });
      sendCommands();
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "session_info_update",
            title: "New session - 2026-12-30T12:00:00.000Z",
          },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "usage_update",
            used: 0,
            size: 131072,
            cost: { amount: 0, currency: "USD" },
          },
        },
      });
      break;

    case "session/list":
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessions: [
            {
              sessionId: "ses_placeholder",
              cwd: process.cwd(),
              title: "New session - 2026-12-30T10:00:00.000Z",
              updatedAt: "2026-12-30T10:00:00.000Z",
            },
            {
              sessionId: "ses_named",
              cwd: process.cwd(),
              title: "Refactor parser",
              updatedAt: "2026-12-30T11:00:00.000Z",
            },
          ],
          nextCursor: null,
        },
      });
      break;

    case "session/load":
      if (msg.params.sessionId === "ses_resume_fallback") {
        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
        break;
      }
      activeSessionId = msg.params.sessionId;
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Old user prompt" } },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Old thought" }, messageId: "m-1" },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Old reply" }, messageId: "m-1" },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "hist-tc-1",
            name: "write",
            kind: "edit",
            status: "in_progress",
            rawInput: { filePath: ${JSON.stringify(createdFile)} },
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
            toolCallId: "hist-tc-1",
            status: "completed",
            content: [{ type: "diff", path: ${JSON.stringify(createdFile)}, oldText: null, newText: "created" }],
          },
        },
      });
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: activeSessionId, configOptions: configOptions(), modes: modesBlock() },
      });
      sendCommands();
      break;

    case "session/resume":
      activeSessionId = msg.params.sessionId;
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: activeSessionId, configOptions: configOptions(), modes: modesBlock() },
      });
      break;

    case "session/set_config_option":
      logConfig({ configId: msg.params.configId, value: msg.params.value });
      if (msg.params.configId === "model") {
        currentModel = msg.params.value;
      } else if (msg.params.configId === "effort") {
        currentEffort = msg.params.value;
      } else if (msg.params.configId === "mode") {
        currentMode = msg.params.value;
      } else {
        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown configId: " + msg.params.configId } });
        break;
      }
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { configOptions: configOptions() },
      });
      break;

    case "session/prompt": {
      if (pendingPromptRpcId !== null) {
        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Session already has an active ACP prompt" } });
        break;
      }
      pendingPromptRpcId = msg.id;
      promptAborted = false;
      const text = msg.params.prompt?.[0]?.text || "";

      if (text === "CANCEL_ME") {
        break;
      }

      if (text === "SLOW_TURN") {
        setTimeout(() => {
          if (promptAborted || pendingPromptRpcId !== msg.id) return;
          pendingPromptRpcId = null;
          write({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: activeSessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "slow done" }, messageId: "slow-1" },
            },
          });
          write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }, 80);
        break;
      }

      if (text === "QUEUED_FOLLOWUP") {
        pendingPromptRpcId = null;
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "queued ran!" }, messageId: "q-1" },
          },
        });
        write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        break;
      }

      if (text === "AUTO_ALLOW_CHECK") {
        permissionReply = null;
        write({
          jsonrpc: "2.0",
          id: 8003,
          method: "session/request_permission",
          params: {
            sessionId: activeSessionId,
            toolCall: { toolCallId: "tc-auto-1", kind: "execute", title: "Run echo", rawInput: { command: "echo hi" } },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
              { optionId: "reject_once", kind: "reject_once", name: "Reject" },
            ],
          },
        });
        break;
      }

      permissionReply = null;
      elicitReply = null;

      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "session_info_update",
            title: "Created and edited files",
          },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." }, messageId: "step-1" },
        },
      });
      // New file write with oldText: null
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-write-1",
            name: "write",
            kind: "edit",
            status: "in_progress",
            rawInput: { filePath: ${JSON.stringify(createdFile)} },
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
            toolCallId: "tc-write-1",
            status: "completed",
            content: [
              { type: "diff", path: ${JSON.stringify(createdFile)}, oldText: null, newText: "hello brand new\\n" },
            ],
          },
        },
      });
      // Existing file edit with string oldText
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-edit-1",
            name: "edit",
            kind: "edit",
            status: "in_progress",
            rawInput: { filePath: ${JSON.stringify(editedFile)} },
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
            toolCallId: "tc-edit-1",
            status: "completed",
            content: [
              { type: "diff", path: ${JSON.stringify(editedFile)}, oldText: "before", newText: "after" },
            ],
          },
        },
      });
      // Request permission + elicitation
      write({
        jsonrpc: "2.0",
        id: 8001,
        method: "session/request_permission",
        params: {
          sessionId: activeSessionId,
          toolCall: { toolCallId: "tc-bash-1", kind: "execute", title: "Run test", rawInput: { command: "npm test" } },
          options: [
            { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
            { optionId: "reject_once", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      write({
        jsonrpc: "2.0",
        id: 8002,
        method: "elicitation/create",
        params: {
          sessionId: activeSessionId,
          title: "Confirm target",
          message: "Enter target",
        },
      });
      break;
    }

    case "session/close":
      write({ jsonrpc: "2.0", id: msg.id, result: {} });
      break;

    default:
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported: " + msg.method } });
  }
});

function finishAutoAllowTurn() {
  if (!permissionReply || pendingPromptRpcId === null) return;
  const id = pendingPromptRpcId;
  pendingPromptRpcId = null;
  const chosen = permissionReply?.outcome?.optionId || "none";
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: activeSessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "auto=" + chosen }, messageId: "auto-1" },
    },
  });
  write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
}

function finishTurnIfReady() {
  if (!permissionReply || !elicitReply || promptAborted || pendingPromptRpcId === null) return;
  const id = pendingPromptRpcId;
  pendingPromptRpcId = null;
  const permStr = permissionReply?.outcome?.optionId || permissionReply?.outcome?.outcome;
  const elicitStr = elicitReply?.action + ":" + (elicitReply?.content?.value ?? "");
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: activeSessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm=" + permStr + " elicit=" + elicitStr }, messageId: "step-2" },
    },
  });
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: activeSessionId,
      update: {
        sessionUpdate: "usage_update",
        used: 2048,
        size: 131072,
        cost: { amount: 0.0042, currency: "USD" },
      },
    },
  });
  write({
    jsonrpc: "2.0",
    id,
    result: {
      stopReason: "end_turn",
      usage: {
        inputTokens: 1500,
        outputTokens: 300,
        cachedReadTokens: 248,
        cachedWriteTokens: 0,
        totalTokens: 2048,
      },
    },
  });
}
`;
  fs.writeFileSync(fakeAcpPath, fakeAcpCode, "utf8");

  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    piDir,
    stateFile: path.join(dir, "state.json"),
    lockFile: path.join(dir, "daemon.lock"),
    fileEventsPath,
    port: 0,
    coalesceMs: 20,
    adapterFactories: {
      opencode: (ctx) =>
        new OpencodeAcpAdapter({
          ...ctx,
          internal: { spawnCommand: process.execPath, spawnArgs: [fakeAcpPath] },
        }),
    },
  });

  try {
    const ws = await createWsClient(
      `${daemon.state.wsUrl}?token=${encodeURIComponent(daemon.state.token)}`
    );
    assert.ok(ws.hello.harnesses.includes("opencode"));
    assert.ok(ws.hello.harnesses.includes("agy"));
    assert.ok(ws.hello.harnesses.includes("pi"));

    const created = await ws.send("create_session", {
      harness: "opencode",
      cwd: dir,
      terminalId: "t_oc_unit",
    });
    const sessionId = created.session.id;

    // Verify capabilities match ground truth.
    const caps = created.session.capabilities;
    assert.equal(caps.streamsThinking, true);
    assert.equal(caps.supportsSteer, false);
    assert.equal(caps.supportsFollowUp, false);
    assert.equal(caps.reportsCost, true);
    assert.equal(caps.reportsCacheHit, true);
    assert.equal(caps.reportsTps, false);
    assert.equal(caps.reportsContextWindow, true);
    assert.equal(caps.nativeDiffs, true);
    assert.equal(caps.supportsModelSwitch, true);
    assert.equal(caps.supportsEffortCycle, true);
    assert.equal(caps.supportsTree, false);

    // Placeholder title ignored on initial session_info_update.
    assert.equal(created.session.sessionName, null);
    assert.equal(created.session.model.provider, "opencode");
    assert.equal(created.session.model.id, "big-pickle");
    assert.equal(created.session.model.ref, "opencode/big-pickle");
    assert.equal(created.session.model.harness, "opencode");
    assert.equal(created.session.thinkingLevel, "default");
    assert.deepEqual(created.session.availableThinkingLevels, ["none", "thinking", "default"]);

    // Verify mode was NOT forced on startup when options.mode was omitted.
    assert.equal(fs.existsSync(setConfigLogPath), false);

    // Switch model via all supported formats & switch effort using dynamic configId "effort".
    await ws.send("set_model", {
      sessionId,
      provider: "openrouter",
      modelId: "google/gemma-4-26b-a4b-it",
    });
    let snap = await ws.send("get_snapshot", { sessionId });
    assert.equal(snap.session.model.ref, "openrouter/google/gemma-4-26b-a4b-it");
    assert.equal(snap.session.model.provider, "openrouter");
    assert.equal(snap.session.model.id, "google/gemma-4-26b-a4b-it");

    await ws.send("set_model", { sessionId, modelId: "opencode:opencode/big-pickle" });
    snap = await ws.send("get_snapshot", { sessionId });
    assert.equal(snap.session.model.ref, "opencode/big-pickle");

    await ws.send("set_model", { sessionId, modelId: "google/gemma-4-26b-a4b-it" });
    snap = await ws.send("get_snapshot", { sessionId });
    assert.equal(snap.session.model.ref, "openrouter/google/gemma-4-26b-a4b-it");

    await ws.send("set_thinking_level", { sessionId, level: "thinking" });
    snap = await ws.send("get_snapshot", { sessionId });
    assert.equal(snap.session.thinkingLevel, "thinking");

    const configLog = fs
      .readFileSync(setConfigLogPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.ok(configLog.some((e) => e.configId === "effort" && e.value === "thinking"));
    assert.equal(configLog.some((e) => e.configId === "thought_level"), false);
    assert.equal(configLog.some((e) => e.configId === "mode"), false);

    // Honest errors for unsupported queue/tree actions.
    await assert.rejects(() => ws.send("steer", { sessionId, text: "nope" }), /steer/i);
    await assert.rejects(() => ws.send("follow_up", { sessionId, text: "nope" }), /follow-up/i);

    // Prompt triggers permission request (since skipPermissions is NOT set), elicitation, diffs (including oldText: null), cost, and title update.
    await ws.send("prompt", { sessionId, text: "Create and edit files" });
    const permEv = await ws.waitForEvent((e) => e.type === "approval_request");
    const elicitEv = await ws.waitForEvent((e) => e.type === "user_input_request");
    await ws.send("respond_request", {
      sessionId,
      requestId: permEv.requestId,
      optionId: "allow_once",
    });
    await ws.send("respond_request", {
      sessionId,
      requestId: elicitEv.requestId,
      value: "prod",
    });
    const doneTurn = await ws.waitForEvent((e) => e.type === "turn_completed");
    assert.equal(doneTurn.aborted, false);

    snap = await ws.send("get_snapshot", { sessionId });
    assert.equal(snap.session.sessionName, "Created and edited files");
    assert.equal(snap.session.usage.contextTokens, 2048);
    assert.equal(snap.session.usage.contextWindow, 131072);
    assert.equal(snap.session.usage.costUsd, 0.0042);
    assert.equal(snap.session.usage.totalTokens, 2048);
    assert.ok(snap.session.usage.cacheHitRate > 0);
    assert.equal(snap.session.usage.tps, null);

    // Diff with oldText: null omits oldText cleanly; edit diff preserves string oldText.
    const writeTool = snap.timeline.find((it) => it.toolCallId === "tc-write-1");
    assert.ok(writeTool);
    assert.equal(writeTool.status, "done");
    assert.equal(writeTool.diffs.length, 1);
    assert.equal("oldText" in writeTool.diffs[0], false);
    assert.equal(writeTool.diffs[0].newText, "hello brand new\n");

    const editTool = snap.timeline.find((it) => it.toolCallId === "tc-edit-1");
    assert.ok(editTool);
    assert.equal(editTool.diffs[0].oldText, "before");
    assert.equal(editTool.diffs[0].newText, "after");

    // onFileEdited emitted for both files.
    const fileEvents = fs
      .readFileSync(fileEventsPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(fileEvents.length, 2);
    assert.deepEqual(
      fileEvents.map((e) => path.resolve(e.path)).sort(),
      [path.resolve(createdFile), path.resolve(editedFile)].sort()
    );

    // Deferred follow-up queue via registry while streaming.
    const prevTurns = ws.events.filter((e) => e.type === "turn_completed").length;
    await ws.send("prompt", { sessionId, text: "SLOW_TURN" });
    const queuedRes = await ws.send("message", {
      sessionId,
      text: "QUEUED_FOLLOWUP",
      deliverAs: "followUp",
    });
    assert.equal(queuedRes.queued, true);
    assert.equal(queuedRes.method, "queued");
    await ws.waitForEvent(
      () => ws.events.filter((e) => e.type === "turn_completed").length >= prevTurns + 2
    );
    snap = await ws.send("get_snapshot", { sessionId });
    assert.ok(snap.timeline.some((it) => it.role === "assistant" && it.text.includes("queued ran!")));

    // list_conversations (WS + HTTP) routes to opencode adapter, sets hasTitle accurately, and never returns pi decoy.
    const wsConv = await ws.send("list_conversations", { sessionId });
    assert.equal(wsConv.harness, "opencode");
    assert.equal(wsConv.conversations.length, 2);
    const namedConv = wsConv.conversations.find((c) => c.id === "ses_named");
    const placeholderConv = wsConv.conversations.find((c) => c.id === "ses_placeholder");
    assert.equal(namedConv?.hasTitle, true);
    assert.equal(placeholderConv?.hasTitle, false);
    assert.equal(wsConv.conversations.some((c) => c.id === "pi-decoy-1"), false);

    const httpConv = await fetch(
      `${daemon.state.httpUrl}/conversations?harness=opencode&cwd=${encodeURIComponent(dir)}`,
      { headers: { Authorization: `Bearer ${daemon.state.token}` } }
    ).then((r) => r.json());
    assert.equal(httpConv.ok, true);
    assert.equal(httpConv.harness, "opencode");
    assert.equal(httpConv.conversations.length, 2);

    // Explicit mode + skipPermissions: true auto-allows permissions.
    const autoSess = await ws.send("create_session", {
      harness: "opencode",
      cwd: dir,
      mode: "plan",
      skipPermissions: true,
    });
    const configLogAfter = fs
      .readFileSync(setConfigLogPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.ok(configLogAfter.some((e) => e.configId === "mode" && e.value === "plan"));

    const prevTurnsAuto = ws.events.filter((e) => e.type === "turn_completed").length;
    await ws.send("prompt", { sessionId: autoSess.session.id, text: "AUTO_ALLOW_CHECK" });
    await ws.waitForEvent(
      () => ws.events.filter((e) => e.type === "turn_completed").length > prevTurnsAuto
    );
    const autoSnap = await ws.send("get_snapshot", { sessionId: autoSess.session.id });
    assert.ok(autoSnap.timeline.some((it) => it.role === "assistant" && it.text === "auto=allow_once"));

    // session/load replay + session/resume fallback on -32601.
    const loadedSess = await ws.send("create_session", {
      harness: "opencode",
      cwd: dir,
      conversationId: "ses_named",
    });
    assert.equal(loadedSess.session.nativeSessionId, "ses_named");
    assert.ok(loadedSess.snapshot.timeline.some((it) => it.role === "user" && it.text === "Old user prompt"));
    assert.ok(
      loadedSess.snapshot.timeline.some(
        (it) => it.role === "assistant" && it.thinking === "Old thought" && it.text === "Old reply"
      )
    );
    const histTool = loadedSess.snapshot.timeline.find((it) => it.toolCallId === "hist-tc-1");
    assert.ok(histTool);
    assert.equal(histTool.status, "done");
    assert.equal("oldText" in histTool.diffs[0], false);

    await ws.send("switch_session", {
      sessionId: loadedSess.session.id,
      conversationId: "ses_resume_fallback",
    });
    const resumedSnap = await ws.send("get_snapshot", { sessionId: loadedSess.session.id });
    assert.equal(resumedSnap.session.nativeSessionId, "ses_resume_fallback");

    // new_session resets session id.
    await ws.send("new_session", { sessionId: loadedSess.session.id });
    const resetSnap = await ws.send("get_snapshot", { sessionId: loadedSess.session.id });
    assert.ok(resetSnap.session.nativeSessionId.startsWith("ses_new_"));

    // Close all opencode sessions and verify conversations returns [] (not pi decoy!).
    await ws.send("close_session", { sessionId });
    await ws.send("close_session", { sessionId: autoSess.session.id });
    await ws.send("close_session", { sessionId: loadedSess.session.id });

    const emptyOcConv = await fetch(
      `${daemon.state.httpUrl}/conversations?harness=opencode&cwd=${encodeURIComponent(dir)}`,
      { headers: { Authorization: `Bearer ${daemon.state.token}` } }
    ).then((r) => r.json());
    assert.equal(emptyOcConv.ok, true);
    assert.deepEqual(emptyOcConv.conversations, []);

    await ws.close();
  } finally {
    await daemon.shutdown();
    removeDirQuietly(dir);
  }
});

test("discoverStartupContext supports opencode context files, skills, commands, and plugins", () => {
  const root = makeTempDir("daemon-oc-ctx-");
  const homeDir = path.join(root, "home");
  const ocDir = path.join(homeDir, ".config", "opencode");
  const piDir = path.join(homeDir, ".config", "pi");
  const repoDir = path.join(root, "repo");
  const workDir = path.join(repoDir, "pkg");

  fs.mkdirSync(path.join(ocDir, "skills", "global-skills-dir"), { recursive: true });
  fs.mkdirSync(path.join(ocDir, "skill", "global-skill-singular"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".agents", "skills", "home-agent-skill"), { recursive: true });
  fs.mkdirSync(path.join(ocDir, "plugins"), { recursive: true });
  fs.mkdirSync(path.join(ocDir, "plugin"), { recursive: true });
  fs.mkdirSync(path.join(piDir, "extensions"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".opencode", "skills", "repo-oc-skill"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".opencode", "plugins"), { recursive: true });
  fs.mkdirSync(path.join(workDir, ".opencode", "skill", "ws-oc-skill"), { recursive: true });
  fs.mkdirSync(path.join(workDir, ".agents", "skills", "ws-agent-skill"), { recursive: true });

  fs.writeFileSync(path.join(ocDir, "AGENTS.md"), "# global oc agents");
  fs.writeFileSync(path.join(ocDir, "CLAUDE.md"), "# global oc claude");
  fs.writeFileSync(path.join(repoDir, "AGENTS.md"), "# repo agents");
  fs.writeFileSync(path.join(workDir, "CLAUDE.md"), "# pkg claude");
  fs.writeFileSync(path.join(ocDir, "skills", "global-skills-dir", "SKILL.md"), "# g1");
  fs.writeFileSync(path.join(ocDir, "skill", "global-skill-singular", "SKILL.md"), "# g2");
  fs.writeFileSync(path.join(homeDir, ".agents", "skills", "home-agent-skill", "SKILL.md"), "# g3");
  fs.writeFileSync(path.join(repoDir, ".opencode", "skills", "repo-oc-skill", "SKILL.md"), "# w1");
  fs.writeFileSync(path.join(workDir, ".opencode", "skill", "ws-oc-skill", "SKILL.md"), "# w2");
  fs.writeFileSync(path.join(workDir, ".agents", "skills", "ws-agent-skill", "SKILL.md"), "# w3");
  fs.writeFileSync(path.join(ocDir, "plugins", "global-plug.ts"), "export default {}");
  fs.writeFileSync(path.join(ocDir, "plugin", "singular-plug.js"), "export default {}");
  fs.writeFileSync(path.join(repoDir, ".opencode", "plugins", "repo-plug.mjs"), "export default {}");
  fs.writeFileSync(path.join(piDir, "extensions", "pi-only-ext.ts"), "export default {}");

  try {
    const ctx = discoverStartupContext({
      harness: "opencode",
      cwd: workDir,
      piDir,
      homeDir,
      commands: [{ name: "init", source: "native" }],
    });
    assert.ok(ctx.contextFiles.some((f) => f.scope === "global" && f.path.endsWith("/.config/opencode/AGENTS.md")));
    assert.ok(ctx.contextFiles.some((f) => f.scope === "global" && f.path.endsWith("/.config/opencode/CLAUDE.md")));
    assert.ok(ctx.contextFiles.some((f) => f.scope === "workspace" && f.path.endsWith("/repo/AGENTS.md")));
    assert.ok(ctx.contextFiles.some((f) => f.scope === "workspace" && f.label === "CLAUDE.md"));

    assert.deepEqual(
      ctx.skills.map((s) => s.name),
      [
        "global-skill-singular",
        "global-skills-dir",
        "home-agent-skill",
        "init",
        "repo-oc-skill",
        "ws-agent-skill",
        "ws-oc-skill",
      ]
    );
    assert.deepEqual(
      ctx.extensions.map((e) => e.name),
      ["global-plug", "repo-plug", "singular-plug"]
    );
  } finally {
    removeDirQuietly(root);
  }
});

test("hc-spawn --dry-run supports --harness opencode, provider/model inference, and byte-0 task", () => {
  const hcSpawnPath = path.join(os.homedir(), ".config", "pi", "bin", "hc-spawn.mjs");
  if (!fs.existsSync(hcSpawnPath)) return;

  const r1 = spawnSync(
    process.execPath,
    [
      hcSpawnPath,
      "--dry-run",
      "--harness",
      "opencode",
      "--name",
      "oc-worker",
      "--model",
      "openrouter/google/gemma-4-26b-a4b-it",
      "--parent",
      "sess_parent123",
      "/init do the thing",
    ],
    { encoding: "utf8", windowsHide: true }
  );
  assert.equal(r1.status, 0, r1.stderr);
  const out1 = JSON.parse(r1.stdout);
  assert.equal(out1.sessionOptions.harness, "opencode");
  assert.equal(out1.sessionOptions.provider, "openrouter");
  assert.equal(out1.sessionOptions.model, "google/gemma-4-26b-a4b-it");
  assert.ok(out1.first_message.text.startsWith("/init do the thing"));

  const r2 = spawnSync(
    process.execPath,
    [
      hcSpawnPath,
      "--dry-run",
      "--name",
      "oc-infer-1",
      "--model",
      "opencode/big-pickle",
      "hello",
    ],
    { encoding: "utf8", windowsHide: true }
  );
  assert.equal(r2.status, 0, r2.stderr);
  const out2 = JSON.parse(r2.stdout);
  assert.equal(out2.sessionOptions.harness, "opencode");
  assert.equal(out2.sessionOptions.provider, "opencode");
  assert.equal(out2.sessionOptions.model, "big-pickle");

  const r3 = spawnSync(
    process.execPath,
    [
      hcSpawnPath,
      "--dry-run",
      "--name",
      "oc-infer-2",
      "--model",
      "opencode:openrouter/google/gemma-4-26b-a4b-it",
      "hello",
    ],
    { encoding: "utf8", windowsHide: true }
  );
  assert.equal(r3.status, 0, r3.stderr);
  const out3 = JSON.parse(r3.stdout);
  assert.equal(out3.sessionOptions.harness, "opencode");
  assert.equal(out3.sessionOptions.provider, "openrouter");
  assert.equal(out3.sessionOptions.model, "google/gemma-4-26b-a4b-it");
  assert.equal(out3.sessionOptions.skipPermissions, true);

  // Explicit --model opencode:... overrides templateHarness (e.g. worker template uses pi).
  const templatesDir = path.join(os.homedir(), ".config", "herdr-core", "templates");
  if (fs.existsSync(path.join(templatesDir, "worker.md"))) {
    const r4 = spawnSync(
      process.execPath,
      [
        hcSpawnPath,
        "--dry-run",
        "--template",
        "worker",
        "--model",
        "opencode:openrouter/google/gemma-4-26b-a4b-it",
        "--name",
        "oc-worker-override",
        "hi",
      ],
      { encoding: "utf8", windowsHide: true }
    );
    assert.equal(r4.status, 0, r4.stderr);
    const out4 = JSON.parse(r4.stdout);
    assert.equal(out4.sessionOptions.harness, "opencode");
    assert.equal(out4.sessionOptions.provider, "openrouter");
    assert.equal(out4.sessionOptions.model, "google/gemma-4-26b-a4b-it");
    assert.equal(out4.sessionOptions.skipPermissions, true);
  }

  // --legacy-hc --harness opencode without a template launches opencode instead of pi.
  const r5 = spawnSync(
    process.execPath,
    [
      hcSpawnPath,
      "--dry-run",
      "--legacy-hc",
      "--harness",
      "opencode",
      "--name",
      "oc-legacy",
      "do work",
    ],
    { encoding: "utf8", windowsHide: true }
  );
  assert.equal(r5.status, 0, r5.stderr);
  const out5 = JSON.parse(r5.stdout);
  assert.equal(out5.via, "legacy-hc");
  assert.equal(out5.harness, "opencode");
  const sepIdx = out5.hcArgs.indexOf("--");
  assert.ok(sepIdx > 0);
  assert.equal(out5.hcArgs[sepIdx + 1], "opencode");
});

test("opencode-acp review fixes: grouped configOptions, contextWindow reset, sessionId guard, monotonic costUsd, subagent skipPermissions, permission optionId fallback, and switchSession rollback", async () => {
  const dir = makeTempDir("agent-daemon-oc-fixes-");
  const fakeAcpPath = path.join(dir, "fake-opencode-fixes.mjs");
  const fakeCode = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let activeSessionId = "ses_fix_1";
let currentModel = "opencode/big-pickle";
let currentEffort = "default";
let pendingPromptId = null;

function groupedConfigOptions() {
  return [
    {
      id: "model",
      category: "model",
      currentValue: currentModel,
      options: [
        {
          group: "opencode",
          name: "OpenCode",
          options: [{ value: "opencode/big-pickle", name: "Big Pickle" }],
        },
        {
          group: "openrouter",
          name: "OpenRouter",
          options: [{ value: "openrouter/google/gemma-4-26b-a4b-it", name: "Gemma 4" }],
        },
      ],
    },
    {
      id: "effort",
      category: "thought_level",
      currentValue: currentEffort,
      options: [
        {
          group: "levels",
          name: "Levels",
          options: [
            { value: "default", name: "Default" },
            { value: "high", name: "High" },
          ],
        },
      ],
    },
  ];
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === undefined && msg.id !== undefined) {
    if ((msg.id === 9101 || msg.id === 9102) && pendingPromptId !== null) {
      const pid = pendingPromptId;
      pendingPromptId = null;
      const chosen = msg.result?.outcome?.optionId || msg.result?.outcome?.outcome || "none";
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "chosen=" + chosen },
            messageId: "perm-msg-" + msg.id,
          },
        },
      });
      write({ jsonrpc: "2.0", id: pid, result: { stopReason: "end_turn" } });
    }
    return;
  }

  switch (msg.method) {
    case "initialize":
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      break;

    case "session/new":
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: activeSessionId, configOptions: groupedConfigOptions() },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "usage_update",
            used: 4096,
            size: 200000,
            cost: { amount: 0.05, currency: "USD" },
          },
        },
      });
      break;

    case "session/set_config_option":
      if (msg.params.configId === "model") currentModel = msg.params.value;
      if (msg.params.configId === "effort") currentEffort = msg.params.value;
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { configOptions: groupedConfigOptions() },
      });
      break;

    case "session/load":
      if (msg.params.sessionId === "ses_missing") {
        // Emit stale notification for old session and fail load
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "ses_other",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STALE_OTHER" } },
          },
        });
        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "Session not found" } });
        break;
      }
      // During load of ses_target, emit a stale notification from old session AND a valid replay notification
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "STALE_OLD_SESSION" } },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "VALID_REPLAY" } },
        },
      });
      activeSessionId = msg.params.sessionId;
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: activeSessionId, configOptions: groupedConfigOptions() },
      });
      break;

    case "session/prompt": {
      const text = msg.params.prompt?.[0]?.text || "";
      if (text === "COST_AND_STALE_SESSION") {
        // Wrong sessionId notification must be ignored
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "ses_wrong_id",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "WRONG_SESSION_TEXT" },
            },
          },
        });
        // Lower/zero cost update must NOT shrink cumulative costUsd
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: "usage_update",
              used: 5000,
              size: 200000,
              cost: { amount: 0, currency: "USD" },
            },
          },
        });
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "ok-right-session" },
              messageId: "m-right",
            },
          },
        });
        // Smaller cost on prompt result must also NOT shrink cumulative costUsd
        write({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn", cost: { amount: 0.01, currency: "USD" } },
        });
        break;
      }

      if (text === "PUSH_CONFIG_MODEL_CHANGE") {
        currentModel = "opencode/big-pickle";
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: "config_option_update",
              configOptions: groupedConfigOptions(),
            },
          },
        });
        write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        break;
      }

      if (text === "PERM_NO_KIND") {
        pendingPromptId = msg.id;
        write({
          jsonrpc: "2.0",
          id: 9101,
          method: "session/request_permission",
          params: {
            sessionId: activeSessionId,
            toolCall: { toolCallId: "tc-nk", title: "Run cmd" },
            options: [
              { optionId: "allow_session", name: "Allow" },
              { optionId: "reject_once", name: "Reject" },
            ],
          },
        });
        break;
      }

      if (text === "SUBAGENT_PERM") {
        pendingPromptId = msg.id;
        write({
          jsonrpc: "2.0",
          id: 9102,
          method: "session/request_permission",
          params: {
            sessionId: activeSessionId,
            toolCall: { toolCallId: "tc-sub", title: "Run subagent cmd" },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
              { optionId: "reject_once", kind: "reject_once", name: "Reject" },
            ],
          },
        });
        break;
      }

      write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      break;
    }

    case "session/close":
      write({ jsonrpc: "2.0", id: msg.id, result: {} });
      break;
  }
});
`;
  fs.writeFileSync(fakeAcpPath, fakeCode, "utf8");

  const events = [];
  const adapter = new OpencodeAcpAdapter({
    id: "oc-fix-1",
    cwd: dir,
    config: { daemonVersion: "0.1.0" },
    options: {},
    internal: { spawnCommand: process.execPath, spawnArgs: [fakeAcpPath] },
    onEvent: (ev) => events.push(ev),
  });

  const waitFor = (pred, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      const start = Date.now();
      const tick = () => {
        const hit = events.find(pred);
        if (hit) return resolve(hit);
        if (Date.now() - start > timeoutMs) return reject(new Error("Timed out waiting for event"));
        setTimeout(tick, 10);
      };
      tick();
    });

  try {
    await adapter.start();

    // 1. Grouped configOptions flattened for both models and thought_level.
    const state = await adapter.getState();
    assert.deepEqual(
      state.availableModels.map((m) => m.ref),
      ["opencode/big-pickle", "openrouter/google/gemma-4-26b-a4b-it"]
    );
    assert.deepEqual(state.availableThinkingLevels, ["default", "high"]);

    // Wait briefly for initial usage_update to settle (size=200000, cost=0.05).
    await waitFor((e) => e.type === "usage_update" && e.usage.contextWindow === 200000);
    let stats = await adapter.getStats();
    assert.equal(stats.usage.contextWindow, 200000);
    assert.equal(stats.usage.costUsd, 0.05);

    // 2. Wrong params.sessionId ignored & costUsd does not shrink back to 0 or 0.01.
    events.length = 0;
    await adapter.prompt("COST_AND_STALE_SESSION");
    await waitFor((e) => e.type === "turn_completed");
    assert.equal(
      events.some((e) => e.type === "text_delta" && e.delta.includes("WRONG_SESSION_TEXT")),
      false
    );
    assert.equal(
      events.some((e) => e.type === "text_delta" && e.delta.includes("ok-right-session")),
      true
    );
    stats = await adapter.getStats();
    assert.equal(stats.usage.costUsd, 0.05);

    // 3. setModel resets stale contextWindow & contextTokens to null and emits usage_update.
    events.length = 0;
    await adapter.setModel("google", "gemma-4-26b-a4b-it");
    assert.equal(adapter.currentModel.ref, "openrouter/google/gemma-4-26b-a4b-it");
    assert.equal(adapter.currentModel.contextWindow, null);
    const usageAfterSwitch = events.find((e) => e.type === "usage_update");
    assert.ok(usageAfterSwitch);
    assert.equal(usageAfterSwitch.usage.contextWindow, null);
    assert.equal(usageAfterSwitch.usage.contextTokens, null);

    // 4. config_option_update model change also resets contextWindow/contextTokens and emits usage_update.
    adapter.contextWindow = 64000;
    adapter.contextTokens = 1234;
    events.length = 0;
    await adapter.prompt("PUSH_CONFIG_MODEL_CHANGE");
    await waitFor((e) => e.type === "turn_completed");
    assert.equal(adapter.currentModel.ref, "opencode/big-pickle");
    assert.equal(adapter.contextWindow, null);
    assert.equal(adapter.contextTokens, null);
    assert.ok(
      events.some(
        (e) => e.type === "usage_update" && e.usage.contextWindow === null && e.usage.contextTokens === null
      )
    );

    // 5. #buildPermissionResponse falls back to optionId prefix when o.kind is missing.
    events.length = 0;
    await adapter.prompt("PERM_NO_KIND");
    const req = await waitFor((e) => e.type === "approval_request");
    await adapter.respondToRequest(req.requestId, { confirmed: true });
    await waitFor((e) => e.type === "turn_completed");
    assert.equal(
      events.some((e) => e.type === "text_delta" && e.delta === "chosen=allow_session"),
      true
    );

    // 6. switchSession failure rolls back nativeSessionId and costUsd cleanly.
    const prevId = adapter.nativeSessionId;
    const prevCost = adapter.costUsd;
    await assert.rejects(() => adapter.switchSession("ses_missing"), /Session not found/);
    assert.equal(adapter.nativeSessionId, prevId);
    assert.equal(adapter.costUsd, prevCost);

    // 7. switchSession filters out stale notifications from old session during replay.
    events.length = 0;
    await adapter.switchSession("ses_target_2");
    const resetEv = events.find((e) => e.type === "session_reset");
    assert.ok(resetEv);
    assert.equal(resetEv.nativeSessionId, "ses_target_2");
    assert.equal(
      resetEv.history.some((it) => it.text?.includes("STALE_OLD_SESSION")),
      false
    );
    assert.equal(
      resetEv.history.some((it) => it.text?.includes("VALID_REPLAY")),
      true
    );

    // 8. Subagent auto-allows permissions by default (without explicit skipPermissions: true).
    const subEvents = [];
    const subAdapter = new OpencodeAcpAdapter({
      id: "oc-sub-1",
      cwd: dir,
      config: { daemonVersion: "0.1.0" },
      options: { isSubagent: true, name: "worker-oc" },
      internal: { spawnCommand: process.execPath, spawnArgs: [fakeAcpPath] },
      onEvent: (ev) => subEvents.push(ev),
    });
    try {
      await subAdapter.start();
      await subAdapter.prompt("SUBAGENT_PERM");
      await new Promise((resolve, reject) => {
        const start = Date.now();
        const tick = () => {
          if (subEvents.some((e) => e.type === "turn_completed")) return resolve();
          if (Date.now() - start > 4000) return reject(new Error("Subagent turn timed out"));
          setTimeout(tick, 10);
        };
        tick();
      });
      assert.equal(subEvents.some((e) => e.type === "approval_request"), false);
      assert.equal(
        subEvents.some((e) => e.type === "text_delta" && e.delta === "chosen=allow_once"),
        true
      );
    } finally {
      await subAdapter.close();
    }
  } finally {
    await adapter.close();
    removeDirQuietly(dir);
  }
});
