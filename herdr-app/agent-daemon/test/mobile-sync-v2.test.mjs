import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import test from "node:test";
import zlib from "node:zlib";
import { createDaemonServer } from "../src/server.mjs";
import { SessionRegistry } from "../src/registry.mjs";
import {
  SessionTimeline,
  projectItemForMobile,
  projectOutputTail,
  projectSlimArgs,
} from "../src/timeline.mjs";
import { parsePerMessageDeflateOffer } from "../src/ws.mjs";
import { compactSummary, diffCompactSummary } from "../src/mobile-sync.mjs";

const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);

function createFakeAdapterFactory() {
  const adapters = new Map();
  const factory = ({ id, onEvent }) => {
    const adapter = {
      id,
      onEvent,
      async start() {
        onEvent({
          type: "session_ready",
          sessionName: "Fake V2",
          model: { id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "anthropic" },
          thinkingLevel: "medium",
          availableThinkingLevels: ["low", "medium", "high"],
          availableModels: Array.from({ length: 20 }, (_, i) => ({
            id: `model-${i}`,
            name: `Model ${i}`,
            provider: "anthropic",
          })),
          commands: Array.from({ length: 30 }, (_, i) => ({
            name: `cmd-${i}`,
            description: `Command description ${i} with extra metadata`,
          })),
          startupContext: {
            contextFiles: [{ path: "AGENTS.md", label: "AGENTS.md", scope: "project" }],
            skills: [{ name: "test-skill", source: "global" }],
            extensions: [],
          },
          capabilities: {
            streamsThinking: true,
            supportsSteer: true,
            supportsFollowUp: true,
          },
        });
      },
      async prompt(text) {
        onEvent({ type: "user_message", messageId: `u_${Date.now()}`, text });
        return { accepted: true };
      },
      async steer(text) {
        return { steered: text };
      },
      async abort() {
        return { aborted: true };
      },
      async respondToRequest(requestId, payload) {
        return { requestId, payload };
      },
      async setSessionName(name) {
        onEvent({ type: "state_update", sessionName: name });
        return { name };
      },
      async setModel(provider, modelId) {
        onEvent({ type: "state_update", model: { id: modelId, provider } });
        return { provider, modelId };
      },
      async setThinkingLevel(level) {
        onEvent({ type: "state_update", thinkingLevel: level });
        return { level };
      },
      async getModels() {
        return [{ id: "claude-sonnet-4", provider: "anthropic" }];
      },
      async getCommands() {
        return [{ name: "help", description: "Help" }];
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

async function connectRawWs(port, pathWithQuery, { offerDeflate = false, token = "tok" } = {}) {
  const key = crypto.randomBytes(16).toString("base64");
  const sock = net.createConnection({ host: "127.0.0.1", port });
  await new Promise((res, rej) => {
    sock.once("connect", res);
    sock.once("error", rej);
  });
  const reqHeaders = [
    `GET ${pathWithQuery} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    `Authorization: Bearer ${token}`,
  ];
  if (offerDeflate) {
    reqHeaders.push("Sec-WebSocket-Extensions: permessage-deflate");
  }
  reqHeaders.push("", "");
  sock.write(reqHeaders.join("\r\n"));

  let buf = Buffer.alloc(0);
  const responseHeaders = await new Promise((resolve, reject) => {
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx !== -1) {
        sock.off("data", onData);
        const raw = buf.subarray(0, idx).toString("utf8");
        buf = buf.subarray(idx + 4);
        resolve(raw);
      }
    };
    sock.on("data", onData);
    sock.once("error", reject);
  });

  const extMatch = /^sec-websocket-extensions:\s*(.+)$/im.exec(responseHeaders);
  const negotiatedExt = extMatch ? extMatch[1].trim() : null;
  const isDeflate = Boolean(negotiatedExt && negotiatedExt.includes("permessage-deflate"));

  const inflate = isDeflate ? zlib.createInflateRaw({ windowBits: 12 }) : null;
  const deflate = isDeflate ? zlib.createDeflateRaw({ windowBits: 15, level: 3 }) : null;
  const messages = [];
  const waiters = [];
  let wireBytesIn = 0;
  let rawBytesIn = 0;
  let rsv1Seen = false;
  let inflateChain = Promise.resolve();
  let deflateChain = Promise.resolve();

  const emitMessage = (text) => {
    if (waiters.length > 0) {
      const { predicate, resolve } = waiters[0];
      const parsed = JSON.parse(text);
      if (!predicate || predicate(parsed)) {
        waiters.shift();
        resolve(parsed);
        return;
      }
      // Scan all waiters
      const idx = waiters.findIndex((w) => !w.predicate || w.predicate(parsed));
      if (idx !== -1) {
        const [w] = waiters.splice(idx, 1);
        w.resolve(parsed);
        return;
      }
    }
    messages.push(JSON.parse(text));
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
      wireBytesIn += off + len;
      buf = buf.subarray(off + len);
      if (opcode === 0x1) {
        if (rsv1 && inflate) {
          rsv1Seen = true;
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
                  const merged = Buffer.concat(chunks);
                  rawBytesIn += merged.length;
                  emitMessage(merged.toString("utf8"));
                  resolve();
                });
              })
          );
        } else {
          rawBytesIn += payload.length;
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
    if (idx !== -1) {
      return Promise.resolve(messages.splice(idx, 1)[0]);
    }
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

  const sendJson = (obj, { compress = false } = {}) => {
    const raw = Buffer.from(JSON.stringify(obj), "utf8");
    if (compress && deflate) {
      deflateChain = deflateChain.then(
        () =>
          new Promise((resolve) => {
            const chunks = [];
            const onD = (c) => chunks.push(c);
            deflate.on("data", onD);
            deflate.write(raw);
            deflate.flush(zlib.constants.Z_SYNC_FLUSH, () => {
              deflate.off("data", onD);
              let out = Buffer.concat(chunks);
              if (out.length >= 4 && out.subarray(-4).equals(DEFLATE_TAIL)) {
                out = out.subarray(0, out.length - 4);
              }
              sock.write(encodeClientFrame(0x1, out, { rsv1: true }));
              resolve();
            });
          })
      );
      return;
    }
    sock.write(encodeClientFrame(0x1, raw));
  };

  let reqSeq = 1;
  const request = (type, fields = {}, opts = {}) => {
    const id = `r_${reqSeq++}`;
    sendJson({ id, type, ...fields }, opts);
    return waitFor((m) => m.type === "response" && m.id === id);
  };

  const close = () => {
    inflate?.close();
    deflate?.close();
    sock.destroy();
  };

  return {
    responseHeaders,
    negotiatedExt,
    isDeflate,
    waitFor,
    sendJson,
    sendRaw: (buf) => sock.write(buf),
    request,
    close,
    getStats: () => ({ wireBytesIn, rawBytesIn, rsv1Seen }),
    clearMessages: () => {
      messages.length = 0;
    },
  };
}

test("parsePerMessageDeflateOffer handles RFC 7692 client_max_window_bits strictly for OkHttp 4.12.0", () => {
  const okhttp = parsePerMessageDeflateOffer("permessage-deflate", 12);
  assert.ok(okhttp);
  assert.equal(okhttp.header, "permessage-deflate; server_max_window_bits=12");
  assert.equal(okhttp.serverWindowBits, 12);
  assert.equal(okhttp.clientWindowBits, 15);
  assert.equal(okhttp.header.includes("client_max_window_bits"), false);

  const bareClientMax = parsePerMessageDeflateOffer("permessage-deflate; client_max_window_bits", 12);
  assert.ok(bareClientMax);
  assert.equal(bareClientMax.header, "permessage-deflate; server_max_window_bits=12; client_max_window_bits=12");
  assert.equal(bareClientMax.clientWindowBits, 12);

  const clampedClientMax = parsePerMessageDeflateOffer("permessage-deflate; client_max_window_bits=10", 12);
  assert.ok(clampedClientMax);
  assert.equal(clampedClientMax.header, "permessage-deflate; server_max_window_bits=12; client_max_window_bits=10");
  assert.equal(clampedClientMax.clientWindowBits, 10);

  const takeover = parsePerMessageDeflateOffer(
    "permessage-deflate; server_no_context_takeover; client_no_context_takeover",
    12
  );
  assert.ok(takeover);
  assert.equal(
    takeover.header,
    "permessage-deflate; server_max_window_bits=12; server_no_context_takeover; client_no_context_takeover"
  );

  assert.equal(parsePerMessageDeflateOffer("x-unknown"), null);
  assert.equal(parsePerMessageDeflateOffer("permessage-deflate; bad_param=1"), null);
  assert.equal(parsePerMessageDeflateOffer("permessage-deflate; server_max_window_bits=8"), null);
  assert.equal(parsePerMessageDeflateOffer("permessage-deflate; client_max_window_bits=8"), null);
  assert.equal(parsePerMessageDeflateOffer(""), null);
});

test("SessionTimeline eventLog compacts old consecutive deltas while keeping delta replay exact", () => {
  const tl = new SessionTimeline({ id: "s1", harness: "pi", cwd: "C:/repo" });
  tl.apply({ type: "session_ready" });
  tl.apply({ type: "user_message", messageId: "u1", text: "go" });
  const beforeDeltaSeq = tl.seq;

  for (let i = 0; i < 6100; i++) {
    tl.apply({ type: "text_delta", messageId: "a1", contentIndex: 0, delta: "a" });
  }
  const afterDeltaSeq = tl.seq;
  assert.ok(tl.eventLog.length <= 6000);
  // Before the compacted delta: exact replay works.
  assert.equal(tl.canDeltaFrom(beforeDeltaSeq), true);
  // Inside the compacted delta (not in recent 200): must return false to prevent duplicate text.
  assert.equal(tl.canDeltaFrom(beforeDeltaSeq + 50), false);
  // Inside recent uncompacted tail: exact replay works.
  assert.equal(tl.canDeltaFrom(afterDeltaSeq - 10), true);
  assert.equal(tl.getDeltaEvents(afterDeltaSeq - 10).length, 10);
});

test("lean mobile projections strip blocks, collapsed tool output, huge args, and cap tails/diffs", () => {
  const assistant = projectItemForMobile({
    id: "a1",
    role: "assistant",
    text: "Final answer",
    thinking: "x".repeat(600),
    blocks: [
      { type: "thinking", text: "x".repeat(600) },
      { type: "text", text: "Final answer" },
    ],
    done: true,
    ts: 1,
  });
  assert.equal(assistant.blocks, undefined);
  assert.equal(assistant.thinking.length, 300);
  assert.equal(assistant.thinkingTruncated, true);
  assert.equal(assistant.thinkingBytes, 600);

  const readTool = projectItemForMobile({
    id: "t1",
    role: "tool",
    toolCallId: "t1",
    toolName: "read",
    status: "done",
    isError: false,
    args: { path: "src/app.ts", content: "BIG".repeat(1000) },
    output: "line\n".repeat(500),
    ts: 2,
  });
  assert.equal(readTool.output, undefined);
  assert.equal(readTool.outputTruncated, true);
  assert.equal(readTool.outputBytes, 2500);
  assert.equal(readTool.outputLines, 501);
  assert.equal(readTool.argsTruncated, true);
  assert.equal(readTool.args.content, undefined);
  assert.equal(readTool.args.path, "src/app.ts");

  const shellTail = projectOutputTail(
    Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n"),
    12,
    1024
  );
  assert.equal(shellTail.split("\n").length, 12);
  assert.ok(shellTail.endsWith("line 30"));

  const slimArgs = projectSlimArgs({
    path: "a.txt",
    Content: "huge",
    command: "c".repeat(400),
  });
  assert.equal(slimArgs.argsTruncated, true);
  assert.equal(slimArgs.args.Content, undefined);
  assert.equal(slimArgs.args.command.length, 256);

  const diffPatch = diffCompactSummary(
    compactSummary({ id: "s1", harness: "pi", status: "idle", streaming: false, seq: 1 }),
    compactSummary({ id: "s1", harness: "pi", status: "working", streaming: true, seq: 2 })
  );
  assert.deepEqual(diffPatch, { t: "sp", s: "s1", st: "working", str: true });
});

test("Mobile Sync v2 end-to-end: stateful deflate, sync_init, sync_batch, checkpoint mode, hydrate_item, load_older, get_session_meta", async (t) => {
  const { factory, adapters } = createFakeAdapterFactory();
  const config = {
    daemonVersion: "0.2.0-test",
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
  const { port } = server.address();

  const created = await registry.createSession({ id: "sess_1", harness: "pi", cwd: "C:/repo" });
  const adapter = adapters.get("sess_1");
  // Populate 45 items including a big read tool output and a big diff edit tool.
  for (let i = 0; i < 40; i++) {
    adapter.onEvent({ type: "user_message", messageId: `u_${i}`, text: `Prompt ${i}` });
    adapter.onEvent({ type: "text_delta", messageId: `a_${i}`, contentIndex: 0, delta: `Reply ${i} with repeated JSON payload context ` });
    adapter.onEvent({ type: "message_end", messageId: `a_${i}`, role: "assistant", text: `Reply ${i} with repeated JSON payload context ` });
  }
  const bigFile = Array.from({ length: 1200 }, (_, i) => `export const line_${i} = "value_${i}";`).join("\n");
  adapter.onEvent({ type: "tool_start", toolCallId: "read_1", toolName: "read", args: { path: "src/big.ts" } });
  adapter.onEvent({ type: "tool_done", toolCallId: "read_1", toolName: "read", output: bigFile, durationMs: 12 });
  const bigDiff = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? `-old line ${i}` : `+new line ${i}`)).join("\n");
  adapter.onEvent({ type: "tool_start", toolCallId: "edit_1", toolName: "edit", args: { path: "src/edit.ts", old_string: "a", new_string: "b" } });
  adapter.onEvent({ type: "tool_done", toolCallId: "edit_1", toolName: "edit", diffs: [{ path: "src/edit.ts", unified: `@@ -1,20 +1,20 @@\n${bigDiff}` }], durationMs: 8 });
  registry.getSession("sess_1").coalescer.flush();

  const desktop = await connectRawWs(port, "/ws", { offerDeflate: true });
  const desktopHello = await desktop.waitFor((m) => m.type === "hello");
  assert.equal(desktopHello.protocolVersion, 1);
  assert.equal(desktop.negotiatedExt, null);
  const desktopSnap = await desktop.request("subscribe", { sessionId: "sess_1" });
  const desktopBytes = Buffer.byteLength(JSON.stringify(desktopSnap), "utf8");

  const mobile = await connectRawWs(port, "/ws?client=mobile&v=2", { offerDeflate: true });
  assert.equal(mobile.negotiatedExt, "permessage-deflate; server_max_window_bits=12");
  const mobileHello = await mobile.waitFor((m) => m.type === "hello");
  assert.equal(mobileHello.protocolVersion, 2);

  // Use compressed client frame for sync_init to test client->server inflate path.
  const initResp = await mobile.request(
    "sync_init",
    { mode: "foreground", focused: "sess_1", tail: 30, syncLimit: 20, cursors: {} },
    { compress: true }
  );
  assert.equal(initResp.ok, true);
  assert.equal(initResp.data.sync.sess_1.mode, "tail");
  assert.equal(initResp.data.sync.sess_1.hasOlder, true);
  assert.equal(initResp.data.sync.sess_1.items.length, 30);
  // Summary omits static metadata bloat
  const s1 = initResp.data.sessions.find((s) => s.id === "sess_1");
  assert.equal(s1.availableModels, undefined);
  assert.equal(s1.commands, undefined);
  assert.equal(s1.startupContext, undefined);
  // Read output is stripped; edit diff is capped
  const readItem = initResp.data.sync.sess_1.items.find((it) => it.id === "read_1");
  assert.equal(readItem.output, undefined);
  assert.equal(readItem.outputTruncated, true);
  assert.ok(readItem.outputBytes > 20000);
  const editItem = initResp.data.sync.sess_1.items.find((it) => it.id === "edit_1");
  assert.equal(editItem.diffTruncated, true);
  assert.equal(editItem.diffAdded, 20);
  assert.equal(editItem.diffRemoved, 20);

  const stats = mobile.getStats();
  assert.equal(stats.rsv1Seen, true);
  assert.ok(stats.wireBytesIn < stats.rawBytesIn * 0.4, `expected >60% deflate savings, got wire=${stats.wireBytesIn} raw=${stats.rawBytesIn}`);
  assert.ok(stats.wireBytesIn < desktopBytes * 0.08, `expected >92% total savings vs desktop, got mobileWire=${stats.wireBytesIn} desktop=${desktopBytes}`);
  console.log(
    `[v2-bench] desktop=${desktopBytes}B mobileRaw=${stats.rawBytesIn}B mobileWire=${stats.wireBytesIn}B (${((1 - stats.wireBytesIn / desktopBytes) * 100).toFixed(1)}% smaller)`
  );

  // load_older pagination
  const oldestId = initResp.data.sync.sess_1.oldestId;
  const olderResp = await mobile.request("load_older", { sessionId: "sess_1", beforeItemId: oldestId, limit: 35 });
  assert.equal(olderResp.ok, true);
  assert.ok(olderResp.data.items.length > 0);
  assert.equal(olderResp.data.items.some((it) => it.id === oldestId), false);

  // hydrate_item returns full untruncated read output
  const hydrateResp = await mobile.request("hydrate_item", { sessionId: "sess_1", itemId: "read_1", kind: "output" });
  assert.equal(hydrateResp.ok, true);
  assert.equal(hydrateResp.data.output, bigFile);
  assert.equal(hydrateResp.data.truncated, false);

  // get_session_meta returns full static metadata lazily
  const metaResp = await mobile.request("get_session_meta", { sessionId: "sess_1" });
  assert.equal(metaResp.ok, true);
  assert.equal(metaResp.data.availableModels.length, 20);
  assert.equal(metaResp.data.commands.length, 30);
  assert.ok(metaResp.data.startupContext);

  // Foreground streaming coalesces deltas into sync_batch (~60ms)
  mobile.clearMessages();
  adapter.onEvent({ type: "turn_started" });
  adapter.onEvent({ type: "text_delta", messageId: "live_1", contentIndex: 0, delta: "Hello " });
  adapter.onEvent({ type: "text_delta", messageId: "live_1", contentIndex: 0, delta: "world!" });
  const batch = await mobile.waitFor(
    (m) => m.type === "sync_batch" && m.ops.some((op) => op.t === "td" && op.id === "live_1")
  );
  const tdOp = batch.ops.find((op) => op.t === "td" && op.id === "live_1");
  assert.equal(tdOp.d, "Hello world!");

  // Foreground message_end omits tx/th
  adapter.onEvent({ type: "message_end", messageId: "live_1", role: "assistant", text: "Hello world!", stopReason: "end_turn" });
  const meBatch = await mobile.waitFor(
    (m) => m.type === "sync_batch" && m.ops.some((op) => op.t === "me" && op.id === "live_1")
  );
  const meOp = meBatch.ops.find((op) => op.t === "me" && op.id === "live_1");
  assert.equal(meOp.tx, undefined);
  assert.equal(meOp.sr, "end_turn");

  // Switch to background checkpoint mode
  const bgRes = await mobile.request("sync_mode", { mode: "background", focused: "sess_1" });
  assert.equal(bgRes.ok, true);
  assert.equal(bgRes.data.mode, "background");

  mobile.clearMessages();
  adapter.onEvent({ type: "text_delta", messageId: "bg_1", contentIndex: 0, delta: "streamed in background " });
  adapter.onEvent({ type: "tool_update", toolCallId: "sh_1", partialOutput: "running..." });
  // Switch back to foreground mid-stream -> catchup includes in-flight item!
  const fgRes = await mobile.request("sync_mode", { mode: "foreground", focused: "sess_1" });
  assert.equal(fgRes.ok, true);
  assert.ok(fgRes.data.catchup);
  assert.equal(fgRes.data.catchup.item.id, "bg_1");
  assert.equal(fgRes.data.catchup.item.text, "streamed in background ");

  // Now test background checkpoint message_end INCLUDES tx
  await mobile.request("sync_mode", { mode: "background", focused: "sess_1" });
  mobile.clearMessages();
  adapter.onEvent({ type: "message_end", messageId: "bg_1", role: "assistant", text: "Final BG answer" });
  const bgMeBatch = await mobile.waitFor(
    (m) => m.type === "sync_batch" && m.ops.some((op) => op.t === "me" && op.id === "bg_1")
  );
  const bgMeOp = bgMeBatch.ops.find((op) => op.t === "me" && op.id === "bg_1");
  assert.equal(bgMeOp.tx, "Final BG answer");

  // Existing RPCs still work on mobile v2
  const promptRes = await mobile.request("prompt", { sessionId: "sess_1", text: "ping" });
  assert.equal(promptRes.ok, true);
  assert.equal(promptRes.data.accepted, true);

  desktop.close();
  mobile.close();
  closeAllClients();
  await registry.closeAll();
  await new Promise((resolve) => server.close(resolve));
});

test("P0/P1 regressions: FIFO compressed+uncompressed ordering, capabilities, Inbox-then-Chat catchup, create_session no V1 dup, checkpoint tdone arg, queue/usage, untracked alerts", async (t) => {
  const { factory, adapters } = createFakeAdapterFactory();
  const config = {
    daemonVersion: "0.2.0-test",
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
  const { port } = server.address();

  await registry.createSession({ id: "s_main", harness: "pi", cwd: "C:/repo" });
  await registry.createSession({ id: "s_extra", harness: "pi", cwd: "C:/repo2" });
  const aMain = adapters.get("s_main");
  const aExtra = adapters.get("s_extra");

  const mobile = await connectRawWs(port, "/ws?client=mobile&v=2", { offerDeflate: true });
  t.after(() => mobile.close());
  await mobile.waitFor((m) => m.type === "hello");

  // P0-1: send a compressed frame immediately followed by an uncompressed frame in one TCP write; responses must stay FIFO.
  const f1Payload = Buffer.from(
    JSON.stringify({ id: "fifo_1", type: "sync_init", mode: "foreground", focused: "s_main", tail: 30, syncLimit: 1, cursors: { pad: 0, padding: "x".repeat(1500) } }),
    "utf8"
  );
  let f1Comp = zlib.deflateRawSync(f1Payload, { windowBits: 15, level: 3 });
  const f2Payload = Buffer.from(
    JSON.stringify({ id: "fifo_2", type: "sync_mode", mode: "background", focused: null }),
    "utf8"
  );
  const f1 = encodeClientFrame(0x1, f1Comp, { rsv1: true });
  const f2 = encodeClientFrame(0x1, f2Payload, { rsv1: false });
  const order = [];
  const p1 = mobile.waitFor((m) => m.type === "response" && m.id === "fifo_1").then((r) => { order.push("init"); return r; });
  const p2 = mobile.waitFor((m) => m.type === "response" && m.id === "fifo_2").then((r) => { order.push("mode"); return r; });
  // Write both frames back-to-back in the same order on the wire using the test socket via sendJson?
  // Add a direct raw frame helper call using a fresh net socket write below:
  mobile.sendRaw(Buffer.concat([f1, f2]));
  const [initRes, bgModeRes] = await Promise.all([p1, p2]);
  assert.equal(initRes.ok, true);
  assert.equal(bgModeRes.ok, true);
  assert.deepEqual(order, ["init", "mode"]);

  // P0-3: capabilities included in sync_init summary.
  const sMainSum = initRes.data.sessions.find((s) => s.id === "s_main");
  assert.ok(sMainSum.cap);
  assert.equal(sMainSum.cap.supportsSteer, true);
  assert.equal(sMainSum.cap.supportsFollowUp, true);

  // P0-4: background -> foreground Inbox (focused=null) -> tap into s_main returns catchup with assistant + running tool.
  mobile.clearMessages();
  aMain.onEvent({ type: "text_delta", messageId: "mid_bg", contentIndex: 0, delta: "secret bg text " });
  aMain.onEvent({ type: "tool_start", toolCallId: "rt_1", toolName: "powershell", args: { command: "echo hi" } });
  aMain.onEvent({ type: "tool_update", toolCallId: "rt_1", partialOutput: "hi" });
  // P1-6: checkpoint tdone carries slim arg.
  aMain.onEvent({ type: "tool_start", toolCallId: "rd_bg", toolName: "read", args: { path: "README.md", content: "stripme" } });
  aMain.onEvent({ type: "tool_done", toolCallId: "rd_bg", toolName: "read", output: "hello world" });
  const rdBatch = await mobile.waitFor((m) => m.type === "sync_batch" && m.ops.some((op) => op.t === "tdone" && op.id === "rd_bg"));
  const rdOp = rdBatch.ops.find((op) => op.t === "tdone" && op.id === "rd_bg");
  assert.equal(rdOp.arg.path, "README.md");
  assert.equal(rdOp.arg.content, undefined);

  // P1-11: untracked session (s_extra outside syncLimit=1) still delivers turn_completed.
  aExtra.onEvent({ type: "turn_completed" });
  const extraTc = await mobile.waitFor((m) => m.type === "sync_batch" && m.ops.some((op) => op.t === "tc" && op.s === "s_extra"));
  assert.ok(extraTc);

  // Foreground on Inbox (focused: null) first:
  const inboxFg = await mobile.request("sync_mode", { mode: "foreground", focused: null });
  assert.equal(inboxFg.ok, true);
  assert.equal(inboxFg.data.catchup, undefined);

  // Then tap into s_main: catchup MUST still fire with in-flight assistant + running tool!
  const chatFg = await mobile.request("sync_mode", { mode: "foreground", focused: "s_main" });
  assert.equal(chatFg.ok, true);
  assert.ok(chatFg.data.catchup);
  assert.equal(chatFg.data.catchup.item.text, "secret bg text ");
  assert.ok(chatFg.data.catchup.items.some((it) => it.id === "rt_1" && it.status === "running"));

  // P1-2: queue_update and usage_update delivered in v2.
  aMain.onEvent({ type: "queue_update", steering: ["s1"], followUp: ["f1"] });
  aMain.onEvent({ type: "usage_update", usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 } });
  const qBatch = await mobile.waitFor((m) => m.type === "sync_batch" && m.ops.some((op) => op.t === "queue"));
  assert.deepEqual(qBatch.ops.find((op) => op.t === "queue").steering, ["s1"]);

  // P1-5: session_reset includes hasOlder, oldestId, total.
  aMain.onEvent({ type: "session_reset" });
  const rstBatch = await mobile.waitFor((m) => m.type === "sync_batch" && m.ops.some((op) => op.t === "reset"));
  const rstOp = rstBatch.ops.find((op) => op.t === "reset");
  assert.equal(typeof rstOp.hasOlder, "boolean");
  assert.equal(typeof rstOp.total, "number");

  // P1-1: create_session from mobile v2 must NOT subscribe to V1 entry.subscribers.
  const created = await mobile.request("create_session", { harness: "pi", cwd: "C:/repo3", subscribe: true });
  assert.equal(created.ok, true);
  const entry = registry.getSession(created.data.session.id);
  assert.equal(entry.subscribers.size, 0);
});
