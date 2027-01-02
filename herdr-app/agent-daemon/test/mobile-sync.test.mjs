import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import test from "node:test";
import zlib from "node:zlib";
import { AgyAcpAdapter } from "../src/adapters/agy-acp.mjs";
import { ClaudeStreamJsonAdapter } from "../src/adapters/claude-stream-json.mjs";
import { CodexAppServerAdapter } from "../src/adapters/codex-app-server.mjs";
import { OpencodeAcpAdapter } from "../src/adapters/opencode-acp.mjs";
import { PiRpcAdapter } from "../src/adapters/pi-rpc.mjs";
import { compactSummary, diffCompactSummary, projectEventToMobileOp } from "../src/mobile-sync.mjs";
import { SessionRegistry } from "../src/registry.mjs";
import { createDaemonServer } from "../src/server.mjs";
import { SessionTimeline } from "../src/timeline.mjs";

const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);

function createFakeAdapterFactory() {
  const adapters = new Map();
  const factory = ({ id, options = {}, onEvent }) => {
    const adapter = {
      id,
      options,
      onEvent,
      async start() {
        onEvent({
          type: "session_ready",
          sessionName: options.name || null,
          model: { id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "anthropic" },
          thinkingLevel: "medium",
          capabilities: {
            streamsThinking: true,
            supportsSteer: true,
            supportsFollowUp: true,
          },
          history: Array.isArray(options._initialHistory) ? options._initialHistory : [],
        });
      },
      async prompt(text) {
        onEvent({ type: "user_message", messageId: `u_${crypto.randomBytes(4).toString("hex")}`, text });
        return { accepted: true };
      },
      async abort() {
        return { aborted: true };
      },
      async close() {},
    };
    adapters.set(id, adapter);
    return adapter;
  };
  return { factory, adapters };
}

function encodeClientFrame(opcode, payload, { rsv1 = false } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const mask = crypto.randomBytes(4);
  const first = 0x80 | (rsv1 ? 0x40 : 0x00) | (opcode & 0x0f);
  let header;
  if (data.length < 126) {
    header = Buffer.from([first, 0x80 | data.length]);
  } else if (data.length < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = first;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = first;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  const masked = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

async function connectMobileV2(port, { token = "tok" } = {}) {
  const key = crypto.randomBytes(16).toString("base64");
  const sock = net.createConnection({ host: "127.0.0.1", port });
  await new Promise((res, rej) => {
    sock.once("connect", res);
    sock.once("error", rej);
  });
  sock.write(
    [
      "GET /ws?client=mobile&v=2 HTTP/1.1",
      `Host: 127.0.0.1:${port}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      `Authorization: Bearer ${token}`,
      "Sec-WebSocket-Extensions: permessage-deflate",
      "",
      "",
    ].join("\r\n")
  );

  let buf = Buffer.alloc(0);
  await new Promise((resolve, reject) => {
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx !== -1) {
        sock.off("data", onData);
        buf = buf.subarray(idx + 4);
        resolve();
      }
    };
    sock.on("data", onData);
    sock.once("error", reject);
  });

  const inflate = zlib.createInflateRaw({ windowBits: 12 });
  const messages = [];
  const waiters = [];
  let inflateChain = Promise.resolve();

  const emitMessage = (text) => {
    const parsed = JSON.parse(text);
    const idx = waiters.findIndex((w) => !w.predicate || w.predicate(parsed));
    if (idx !== -1) {
      const [w] = waiters.splice(idx, 1);
      w.resolve(parsed);
      return;
    }
    messages.push(parsed);
  };

  const parseFrames = () => {
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const rsv1 = (b0 & 0x40) !== 0;
      const opcode = b0 & 0x0f;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      if (buf.length < off + len) return;
      const payload = buf.subarray(off, off + len);
      buf = buf.subarray(off + len);
      if (opcode === 0x1) {
        if (rsv1) {
          inflateChain = inflateChain.then(
            () =>
              new Promise((resolve, reject) => {
                const chunks = [];
                const onD = (c) => chunks.push(c);
                inflate.on("data", onD);
                inflate.write(Buffer.concat([payload, DEFLATE_TAIL]));
                inflate.flush(zlib.constants.Z_SYNC_FLUSH, (err) => {
                  inflate.off("data", onD);
                  if (err) return reject(err);
                  emitMessage(Buffer.concat(chunks).toString("utf8"));
                  resolve();
                });
              })
          );
        } else {
          emitMessage(payload.toString("utf8"));
        }
      }
    }
  };

  sock.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    parseFrames();
  });
  parseFrames();

  const waitFor = (predicate, timeoutMs = 3000) => {
    const idx = messages.findIndex((m) => !predicate || predicate(m));
    if (idx !== -1) return Promise.resolve(messages.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      const timer = setTimeout(() => {
        const wi = waiters.indexOf(waiter);
        if (wi !== -1) waiters.splice(wi, 1);
        reject(new Error("Timed out waiting for WS message"));
      }, timeoutMs);
      waiter.resolve = (val) => {
        clearTimeout(timer);
        resolve(val);
      };
      waiters.push(waiter);
    });
  };

  let reqSeq = 1;
  const request = (type, fields = {}) => {
    const id = `req_${reqSeq++}`;
    sock.write(encodeClientFrame(0x1, Buffer.from(JSON.stringify({ id, type, ...fields }), "utf8")));
    return waitFor((m) => m.type === "response" && m.id === id);
  };

  const close = () => {
    inflate.close();
    sock.destroy();
  };

  await waitFor((m) => m.type === "hello");
  return { waitFor, request, close, clearMessages: () => { messages.length = 0; } };
}

async function createTestServer(t) {
  const { factory, adapters } = createFakeAdapterFactory();
  const config = {
    daemonVersion: "0.3.0-test",
    protocolVersion: 1,
    coalesceMs: 5,
    allowTailscale: false,
    allowedHosts: [],
    allowedTailscaleUsers: [],
    wsPingIntervalMs: 0,
    wsAuthCheckIntervalMs: 0,
  };
  const registry = new SessionRegistry(config);
  registry.registerAdapter("pi", factory);
  const { server, closeAllClients } = createDaemonServer({
    config,
    registry,
    startedAt: new Date().toISOString(),
    token: "tok",
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    closeAllClients();
    await registry.closeAll();
    server.close();
  });
  return { port: server.address().port, registry, adapters };
}

test("sync_init retains ALL live active and idle subagents beyond top-N prefetch cap and prioritizes active subagents", async (t) => {
  const { port, registry, adapters } = await createTestServer(t);

  await registry.createSession({ id: "parent_1", harness: "pi", cwd: "C:/repo", name: "Parent 1" });
  await registry.createSession({ id: "parent_2", harness: "pi", cwd: "C:/repo", name: "Parent 2" });
  await registry.createSession({
    id: "sub_idle_1",
    harness: "pi",
    cwd: "C:/repo",
    name: "Idle Worker 1",
    isSubagent: true,
    parent: "parent_1",
  });
  await registry.createSession({
    id: "sub_idle_2",
    harness: "pi",
    cwd: "C:/repo",
    name: "Idle Worker 2",
    isSubagent: true,
    parent: "parent_1",
  });
  await registry.createSession({
    id: "sub_active",
    harness: "pi",
    cwd: "C:/repo",
    name: "Active Worker",
    isSubagent: true,
    parent: "parent_1",
  });

  // Put sub_active into working state so it has higher priority than idle sessions.
  adapters.get("sub_active").onEvent({ type: "turn_started" });
  registry.getSession("sub_active").coalescer.flush();

  const mobile = await connectMobileV2(port);
  t.after(() => mobile.close());

  const initResp = await mobile.request("sync_init", {
    mode: "foreground",
    focused: "parent_1",
    tail: 30,
    syncLimit: 2,
    cursors: {},
  });
  assert.equal(initResp.ok, true);

  const ids = initResp.data.sessions.map((s) => s.id).sort();
  assert.deepEqual(ids, ["parent_1", "parent_2", "sub_active", "sub_idle_1", "sub_idle_2"]);

  const subActive = initResp.data.sessions.find((s) => s.id === "sub_active");
  assert.equal(subActive.sub, true);
  assert.equal(subActive.par, "parent_1");
  assert.equal(subActive.st, "working");
  assert.equal(subActive.str, true);

  // Timeline prefetch respects syncLimit=2, prioritizing focused parent_1 and working sub_active.
  assert.deepEqual(Object.keys(initResp.data.sync).sort(), ["parent_1", "sub_active"]);

  // Re-running sync_init (e.g. reconnect / relaunch / reload) STILL retains all live idle & active subagents.
  const reinitResp = await mobile.request("sync_init", {
    mode: "foreground",
    focused: null,
    tail: 30,
    syncLimit: 2,
    cursors: {},
  });
  assert.equal(reinitResp.ok, true);
  assert.deepEqual(
    reinitResp.data.sessions.map((s) => s.id).sort(),
    ["parent_1", "parent_2", "sub_active", "sub_idle_1", "sub_idle_2"]
  );
});

test("real-time subagent spawn push, untracked status/preview diffs, and cold subagent open returning full tail", async (t) => {
  const { port, registry, adapters } = await createTestServer(t);

  await registry.createSession({ id: "parent_1", harness: "pi", cwd: "C:/repo", name: "Main" });

  const mobile = await connectMobileV2(port);
  t.after(() => mobile.close());

  // syncLimit=1 is already full with parent_1.
  const initResp = await mobile.request("sync_init", {
    mode: "foreground",
    focused: null,
    tail: 30,
    syncLimit: 1,
    cursors: {},
  });
  assert.equal(initResp.ok, true);
  mobile.clearMessages();

  // Spawn a brand-new subagent while connected: mobile MUST immediately receive sc.
  await registry.createSession({
    id: "sub_live",
    harness: "pi",
    cwd: "C:/repo",
    name: "Code Reviewer",
    isSubagent: true,
    parent: "parent_1",
  });
  const scBatch = await mobile.waitFor(
    (m) => m.type === "sync_batch" && m.ops.some((op) => op.t === "sc" && op.s === "sub_live")
  );
  const scOp = scBatch.ops.find((op) => op.t === "sc" && op.s === "sub_live");
  assert.equal(scOp.session.sub, true);
  assert.equal(scOp.session.name, "Code Reviewer");

  // Subagent runs a multi-step turn while untracked: mobile receives working status, preview, and idle status.
  const subAdapter = adapters.get("sub_live");
  subAdapter.onEvent({ type: "user_message", messageId: "sub_u1", text: "Review PR #42" });
  subAdapter.onEvent({ type: "turn_started" });
  subAdapter.onEvent({ type: "thinking_delta", messageId: "sub_a1", delta: "Checking files..." });
  subAdapter.onEvent({ type: "tool_start", toolCallId: "sub_t1", toolName: "read", args: { path: "app.js" } });
  subAdapter.onEvent({ type: "tool_done", toolCallId: "sub_t1", toolName: "read", output: "ok" });
  subAdapter.onEvent({ type: "text_delta", messageId: "sub_a2", delta: "Found 2 issues in app.js." });
  subAdapter.onEvent({
    type: "message_end",
    role: "assistant",
    messageId: "sub_a2",
    text: "Found 2 issues in app.js.",
    stopReason: "end_turn",
  });
  subAdapter.onEvent({ type: "turn_completed" });
  registry.getSession("sub_live").coalescer.flush();

  const previewBatch = await mobile.waitFor(
    (m) =>
      m.type === "sync_batch" &&
      m.ops.some((op) => op.t === "sp" && op.s === "sub_live" && op.prev === "Found 2 issues in app.js.")
  );
  assert.ok(previewBatch);

  // Opening the cold/untracked subagent via sync_mode immediately delivers authoritative full tail + summary!
  const openResp = await mobile.request("sync_mode", {
    mode: "foreground",
    focused: "sub_live",
  });
  assert.equal(openResp.ok, true);
  assert.ok(openResp.data.session);
  assert.equal(openResp.data.session.id, "sub_live");
  assert.equal(openResp.data.session.prev, "Found 2 issues in app.js.");
  assert.ok(openResp.data.slice);
  assert.equal(openResp.data.slice.mode, "tail");
  assert.equal(openResp.data.slice.items.length, 5);
  assert.equal(openResp.data.slice.items[0].text, "Review PR #42");
  assert.equal(openResp.data.slice.items[3].text, "Found 2 issues in app.js.");
  assert.equal(openResp.data.slice.items[4].role, "turn_summary");
  assert.ok(openResp.data.slice.ep);
});

test("home preview prefers latest non-empty assistant text, ignores thinking/tool noise, and updates promptly across turns and reset", async (t) => {
  const { port, registry, adapters } = await createTestServer(t);

  await registry.createSession({ id: "sess_prev", harness: "pi", cwd: "C:/repo", name: "Preview Test" });
  const adapter = adapters.get("sess_prev");
  const entry = registry.getSession("sess_prev");

  const mobile = await connectMobileV2(port);
  t.after(() => mobile.close());
  await mobile.request("sync_init", { mode: "foreground", focused: null, tail: 30, syncLimit: 10, cursors: {} });
  mobile.clearMessages();

  // Before any assistant text exists, preview falls back to latest user message.
  adapter.onEvent({ type: "user_message", messageId: "u1", text: "Fix the login bug" });
  entry.coalescer.flush();
  assert.equal(entry.timeline.getSummary().lastPreview, "Fix the login bug");

  // Thinking-only / tool-only assistant message must NOT clear or overwrite preview with thinking noise.
  adapter.onEvent({ type: "turn_started" });
  adapter.onEvent({ type: "thinking_delta", messageId: "a_think", delta: "Internal secret reasoning" });
  adapter.onEvent({
    type: "message_end",
    role: "assistant",
    messageId: "a_think",
    text: "",
    thinking: "Internal secret reasoning",
  });
  adapter.onEvent({ type: "tool_start", toolCallId: "t1", toolName: "bash", args: { command: "npm test" } });
  adapter.onEvent({ type: "tool_done", toolCallId: "t1", toolName: "bash", output: "all pass" });
  entry.coalescer.flush();
  assert.equal(entry.timeline.getSummary().lastPreview, "Fix the login bug");

  // Assistant sends actual text reply -> preview updates immediately and broadcasts sp diff.
  adapter.onEvent({ type: "text_delta", messageId: "a1", delta: "Login bug fixed in auth.ts." });
  adapter.onEvent({
    type: "message_end",
    role: "assistant",
    messageId: "a1",
    text: "Login bug fixed in auth.ts.",
    stopReason: "end_turn",
  });
  adapter.onEvent({ type: "turn_completed" });
  entry.coalescer.flush();
  assert.equal(entry.timeline.getSummary().lastPreview, "Login bug fixed in auth.ts.");
  const sp1 = await mobile.waitFor(
    (m) =>
      m.type === "sync_batch" &&
      m.ops.some((op) => op.t === "sp" && op.s === "sess_prev" && op.prev === "Login bug fixed in auth.ts.")
  );
  assert.ok(sp1);

  // Turn 2: user sends follow-up + agent runs tools/thinking -> preview stays on latest assistant text (not user prompt).
  adapter.onEvent({ type: "user_message", messageId: "u2", text: "Now add unit tests" });
  adapter.onEvent({ type: "turn_started" });
  adapter.onEvent({ type: "thinking_delta", messageId: "a2_think", delta: "Planning tests..." });
  adapter.onEvent({ type: "message_end", role: "assistant", messageId: "a2_think", text: "", thinking: "Planning tests..." });
  entry.coalescer.flush();
  assert.equal(entry.timeline.getSummary().lastPreview, "Login bug fixed in auth.ts.");

  // Turn 2 assistant finalizes text -> preview advances to turn 2's reply.
  adapter.onEvent({ type: "text_delta", messageId: "a2", delta: "Added 6 unit tests and verified." });
  adapter.onEvent({
    type: "message_end",
    role: "assistant",
    messageId: "a2",
    text: "Added 6 unit tests and verified.",
    stopReason: "end_turn",
  });
  adapter.onEvent({ type: "turn_completed" });
  entry.coalescer.flush();
  assert.equal(entry.timeline.getSummary().lastPreview, "Added 6 unit tests and verified.");
  const sp2 = await mobile.waitFor(
    (m) =>
      m.type === "sync_batch" &&
      m.ops.some((op) => op.t === "sp" && op.s === "sess_prev" && op.prev === "Added 6 unit tests and verified.")
  );
  assert.ok(sp2);

  // Session reset clears preview and emits prev: null in compact diff.
  const beforeResetCompact = compactSummary(entry.timeline.getSummary());
  adapter.onEvent({ type: "session_reset" });
  entry.coalescer.flush();
  const afterResetCompact = compactSummary(entry.timeline.getSummary());
  assert.equal(afterResetCompact.prev, undefined);
  const resetDiff = diffCompactSummary(beforeResetCompact, afterResetCompact);
  assert.equal(resetDiff.prev, null);
});

test("forced reload bypasses cursors, epoch/boundary mismatch forces fresh tail, and session_ready history emits reset", async (t) => {
  const { port, registry, adapters } = await createTestServer(t);

  await registry.createSession({ id: "sess_hist", harness: "pi", cwd: "C:/repo", name: "Resumed" });
  const adapter = adapters.get("sess_hist");
  const entry = registry.getSession("sess_hist");

  const mobile = await connectMobileV2(port);
  t.after(() => mobile.close());

  const init0 = await mobile.request("sync_init", {
    mode: "foreground",
    focused: "sess_hist",
    tail: 30,
    syncLimit: 10,
    cursors: {},
  });
  const initialEpoch = init0.data.sync.sess_hist.ep;
  assert.ok(initialEpoch);
  mobile.clearMessages();

  // Hydrate history via session_ready WITHOUT replace:true (as happens on resume/restart).
  adapter.onEvent({
    type: "session_ready",
    history: [
      { id: "h_u1", role: "user", text: "Earlier question", ts: 100 },
      { id: "h_a1", role: "assistant", text: "Earlier answer", done: true, ts: 101 },
      { id: "h_u2", role: "user", text: "Second question", ts: 102 },
      { id: "h_a2", role: "assistant", text: "Second answer", done: true, ts: 103 },
    ],
  });
  entry.coalescer.flush();

  // Live mobile client MUST receive a reset op containing hydrated history + new epoch!
  const resetBatch = await mobile.waitFor(
    (m) => m.type === "sync_batch" && m.ops.some((op) => op.t === "reset" && op.s === "sess_hist")
  );
  const resetOp = resetBatch.ops.find((op) => op.t === "reset" && op.s === "sess_hist");
  assert.equal(resetOp.items.length, 4);
  assert.ok(resetOp.ep);
  assert.notEqual(resetOp.ep, initialEpoch);

  const curSeq = entry.timeline.seq;
  const curEp = entry.timeline.timelineEpoch;

  // 1. Matching rich cursor -> up_to_date
  const upToDate = await mobile.request("sync_init", {
    mode: "foreground",
    focused: "sess_hist",
    tail: 30,
    syncLimit: 10,
    cursors: {
      sess_hist: { seq: curSeq, ep: curEp, total: 4, count: 4, oldestId: "h_u1", latestId: "h_a2" },
    },
  });
  assert.equal(upToDate.data.sync.sess_hist.mode, "up_to_date");

  // 2. Stale epoch with matching seq -> MUST send full tail!
  const staleEp = await mobile.request("sync_init", {
    mode: "foreground",
    focused: "sess_hist",
    tail: 30,
    syncLimit: 10,
    cursors: {
      sess_hist: { seq: curSeq, ep: initialEpoch, total: 4, count: 4, oldestId: "h_u1", latestId: "h_a2" },
    },
  });
  assert.equal(staleEp.data.sync.sess_hist.mode, "tail");
  assert.equal(staleEp.data.sync.sess_hist.items.length, 4);

  // 3. Partial local history (client only has last 2 items, missing pre-restart messages) with matching seq & ep -> MUST send full tail!
  const partialHist = await mobile.request("sync_init", {
    mode: "foreground",
    focused: "sess_hist",
    tail: 30,
    syncLimit: 10,
    cursors: {
      sess_hist: { seq: curSeq, ep: curEp, total: 2, count: 2, oldestId: "h_u2", latestId: "h_a2" },
    },
  });
  assert.equal(partialHist.data.sync.sess_hist.mode, "tail");
  assert.equal(partialHist.data.sync.sess_hist.items.length, 4);

  // 4. forceFull: true in sync_init bypasses valid matching cursor!
  const forcedInit = await mobile.request("sync_init", {
    mode: "foreground",
    focused: "sess_hist",
    tail: 30,
    syncLimit: 10,
    forceFull: true,
    cursors: {
      sess_hist: { seq: curSeq, ep: curEp, total: 4, count: 4, oldestId: "h_u1", latestId: "h_a2" },
    },
  });
  assert.equal(forcedInit.data.sync.sess_hist.mode, "tail");
  assert.equal(forcedInit.data.sync.sess_hist.items.length, 4);

  // 5. forceTail: true in sync_mode bypasses valid matching cursor and returns full tail + fresh summary!
  const forcedMode = await mobile.request("sync_mode", {
    mode: "foreground",
    focused: "sess_hist",
    forceTail: true,
    cursor: { seq: curSeq, ep: curEp, total: 4, count: 4, oldestId: "h_u1", latestId: "h_a2" },
  });
  assert.equal(forcedMode.ok, true);
  assert.equal(forcedMode.data.slice.mode, "tail");
  assert.equal(forcedMode.data.slice.items.length, 4);
  assert.equal(forcedMode.data.session.prev, "Second answer");
});

test("all 5 adapters generate unique per-instance message ID prefixes and SessionTimeline prevents ID collisions on reopen", () => {
  const AdapterClasses = [
    PiRpcAdapter,
    AgyAcpAdapter,
    OpencodeAcpAdapter,
    CodexAppServerAdapter,
    ClaudeStreamJsonAdapter,
  ];
  for (const AdapterCls of AdapterClasses) {
    const a1 = new AdapterCls({ id: "s1", cwd: "C:/repo", config: {}, options: {}, onEvent: () => {} });
    const a2 = new AdapterCls({ id: "s1", cwd: "C:/repo", config: {}, options: {}, onEvent: () => {} });
    assert.ok(typeof a1.msgIdPrefix === "string" && a1.msgIdPrefix.length >= 8, `${AdapterCls.name} missing msgIdPrefix`);
    assert.ok(typeof a2.msgIdPrefix === "string" && a2.msgIdPrefix.length >= 8, `${AdapterCls.name} missing msgIdPrefix`);
    assert.notEqual(a1.msgIdPrefix, a2.msgIdPrefix, `${AdapterCls.name} msgIdPrefix should differ across instances`);
  }

  // Defensive timeline guard: even if a reopened adapter re-emits user-1 / asst-1,
  // timeline remaps IDs so new user messages are never dropped and new assistant replies stay at the bottom.
  const tl = new SessionTimeline({ id: "s_reopen", harness: "agy", cwd: "C:/repo" });
  tl.apply({ type: "session_ready" });

  // Turn 1 before adapter reopen
  tl.apply({ type: "user_message", messageId: "user-1", text: "First prompt" });
  tl.apply({ type: "message_start", role: "assistant", messageId: "asst-1" });
  tl.apply({ type: "text_delta", messageId: "asst-1", delta: "First reply" });
  tl.apply({ type: "message_end", role: "assistant", messageId: "asst-1", text: "First reply" });
  tl.apply({ type: "tool_start", toolCallId: "tool-old-1", toolName: "edit_file", args: { path: "a.ts" } });
  tl.apply({ type: "tool_done", toolCallId: "tool-old-1", toolName: "edit_file", output: "ok" });
  tl.apply({ type: "turn_completed" });

  // Turn 2 after adapter reopen re-emitting colliding user-1 & asst-1
  const u2Ev = tl.apply({ type: "user_message", messageId: "user-1", text: "Second prompt after reload" });
  tl.apply({ type: "tool_start", toolCallId: "tool-new-1", toolName: "write_file", args: { path: "b.ts" } });
  tl.apply({ type: "tool_done", toolCallId: "tool-new-1", toolName: "write_file", output: "wrote" });
  const a2Start = tl.apply({ type: "message_start", role: "assistant", messageId: "asst-1" });
  const a2Delta = tl.apply({ type: "text_delta", messageId: "asst-1", delta: "Second reply after tool" });
  const a2End = tl.apply({ type: "message_end", role: "assistant", messageId: "asst-1", text: "Second reply after tool" });
  tl.apply({ type: "turn_completed" });

  assert.notEqual(u2Ev.messageId, "user-1");
  assert.notEqual(a2Start.messageId, "asst-1");
  assert.equal(a2Delta.messageId, a2Start.messageId);
  assert.equal(a2End.messageId, a2Start.messageId);

  // Strict ordering & uniqueness:
  // [user-1, asst-1, tool-old-1, turn_summary, user-1-s*, tool-new-1, asst-1-s*, turn_summary]
  assert.equal(tl.items.length, 8);
  const idSet = new Set(tl.items.map((it) => it.id));
  assert.equal(idSet.size, 8);
  assert.equal(tl.items[0].text, "First prompt");
  assert.equal(tl.items[1].text, "First reply");
  assert.equal(tl.items[2].id, "tool-old-1");
  assert.equal(tl.items[3].role, "turn_summary");
  assert.equal(tl.items[4].text, "Second prompt after reload");
  assert.equal(tl.items[5].id, "tool-new-1");
  assert.equal(tl.items[6].text, "Second reply after tool");
  assert.equal(tl.items[7].role, "turn_summary");
  assert.equal(tl.getSummary().lastPreview, "Second reply after tool");
});

test("SessionTimeline tracks turn duration, appends turn_summary, skips it in preview, preserves activeTurnStartedAt, and mobile-sync emits dur/ts", () => {
  const tl = new SessionTimeline({ id: "s_dur", harness: "agy", cwd: "C:/repo" });
  tl.apply({ type: "session_ready", ts: 1000 });

  // Prompt starts the turn clock.
  tl.apply({ type: "user_message", messageId: "u1", text: "Do work", ts: 2000 });
  tl.apply({ type: "turn_started", ts: 2050 });
  assert.equal(tl.activeTurnStartedAt, 2000);

  // Mid-turn steer must NOT reset activeTurnStartedAt.
  tl.apply({ type: "user_message", messageId: "u1_s", text: "Also check Y", delivery: "steer", ts: 5000 });
  assert.equal(tl.activeTurnStartedAt, 2000);

  // Snapshot round-trip preserves activeTurnStartedAt.
  const exported = tl.exportState();
  assert.equal(exported.activeTurnStartedAt, 2000);
  const tl2 = new SessionTimeline({ id: "s_dur", harness: "agy", cwd: "C:/repo" });
  tl2.restoreState(exported);
  assert.equal(tl2.activeTurnStartedAt, 2000);

  tl2.apply({ type: "message_start", role: "assistant", messageId: "a1", ts: 6000 });
  tl2.apply({ type: "text_delta", messageId: "a1", delta: "All done.", ts: 6100 });
  const meEv = tl2.apply({ type: "message_end", role: "assistant", messageId: "a1", text: "All done.", ts: 8000 });
  const tcEv = tl2.apply({ type: "turn_completed", ts: 14500 });

  assert.equal(tl2.activeTurnStartedAt, null);
  assert.equal(tcEv.turnDurationMs, 12500);
  assert.equal(tcEv.usage.turnDurationMs, 12500);
  assert.ok(tcEv.turnSummaryItem);
  assert.equal(tcEv.turnSummaryItem.role, "turn_summary");
  assert.equal(tcEv.turnSummaryItem.durationMs, 12500);
  assert.equal(tcEv.turnSummaryItem.ts, 14500);

  // Home preview skips turn_summary and keeps assistant text.
  assert.equal(tl2.getSummary().lastPreview, "All done.");

  // Mobile tail projection preserves role, durationMs, and ts.
  const tail = tl2.getTimelineTail(10, { mobile: true });
  const lastMobile = tail.items[tail.items.length - 1];
  assert.equal(lastMobile.role, "turn_summary");
  assert.equal(lastMobile.durationMs, 12500);
  assert.equal(lastMobile.ts, 14500);

  // Mobile compact ops include dur/ts on tc and ts on me.
  const meOp = projectEventToMobileOp(meEv, tl2);
  assert.equal(meOp.ts, 8000);
  const tcOp = projectEventToMobileOp(tcEv, tl2);
  assert.equal(tcOp.t, "tc");
  assert.equal(tcOp.dur, 12500);
  assert.equal(tcOp.ts, 14500);

  // Aborted / errored turns do NOT append turn_summary.
  const countBefore = tl2.items.length;
  tl2.apply({ type: "user_message", messageId: "u2", text: "Abort me", ts: 20000 });
  tl2.apply({ type: "turn_started", ts: 20010 });
  tl2.apply({ type: "text_delta", messageId: "a2", delta: "partial", ts: 20500 });
  tl2.apply({ type: "turn_completed", aborted: true, ts: 21000 });
  assert.equal(tl2.items.filter((i) => i.role === "turn_summary").length, 1);
  assert.equal(tl2.items.length, countBefore + 2);
});
