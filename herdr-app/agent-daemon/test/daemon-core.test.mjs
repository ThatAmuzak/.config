import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PiRpcAdapter, normalizeHistory } from "../src/adapters/pi-rpc.mjs";
import { expandAttachmentsForPrompt } from "../src/clipboard.mjs";
import { DeltaCoalescer } from "../src/coalescer.mjs";
import { loadConfig } from "../src/config.mjs";
import { startDaemon } from "../src/daemon.mjs";
import { emitFileEvent, resolveEditedPath } from "../src/file-events.mjs";
import { attachJsonlLineReader } from "../src/jsonl.mjs";
import {
  persistBase64Media,
  probeImageDimensions,
  pruneMediaCache,
  resolveLocalMediaFile,
} from "../src/media.mjs";
import { computeCacheHitRate, computeContextPercent } from "../src/protocol.mjs";
import { sanitizeSessionOptions } from "../src/registry.mjs";
import { SessionTimeline } from "../src/timeline.mjs";
import { WebSocketConnection, encodeFrame, handleWebSocketUpgrade } from "../src/ws.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const launcherPath = path.resolve(__dirname, "..", "launcher.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withToken(wsUrl, token) {
  return `${wsUrl}?token=${encodeURIComponent(token)}`;
}

function createWsClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const events = [];
    const responses = new Map();
    const eventWaiters = [];
    let reqSeq = 0;

    const notifyWaiters = () => {
      for (let i = eventWaiters.length - 1; i >= 0; i--) {
        const w = eventWaiters[i];
        const hit = events.find(w.findFn);
        if (hit) {
          clearTimeout(w.timer);
          eventWaiters.splice(i, 1);
          w.resolve(hit);
        }
      }
    };

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === "hello") {
        resolve({
          ws,
          hello: msg,
          events,
          send(type, payload = {}, timeoutMs = 15000) {
            const id = `r_${++reqSeq}`;
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                responses.delete(id);
                rej(new Error(`WS request timed out: ${type}`));
              }, timeoutMs);
              responses.set(id, { resolve: res, reject: rej, timer });
              ws.send(JSON.stringify({ id, type, ...payload }));
            });
          },
          waitForEvent(findFn, timeoutMs = 10000) {
            const found = events.find(findFn);
            if (found) return Promise.resolve(found);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                const idx = eventWaiters.findIndex((w) => w.timer === timer);
                if (idx !== -1) eventWaiters.splice(idx, 1);
                rej(new Error(`Timed out waiting for event (${timeoutMs}ms)`));
              }, timeoutMs);
              eventWaiters.push({ findFn, resolve: res, timer });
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
        else pending.reject(new Error(msg.error || "WS error"));
        return;
      }
      if (msg.type === "event" && msg.event) {
        events.push(msg.event);
        notifyWaiters();
      }
    });
    ws.addEventListener("error", (err) => reject(err));
  });
}

function sendRawMaskedFrame(socket, byte0, payload = Buffer.alloc(0)) {
  const len = payload.length;
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
  let header;
  if (len < 126) {
    header = Buffer.from([byte0, 0x80 | len]);
  } else {
    header = Buffer.allocUnsafe(4);
    header[0] = byte0;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  }
  socket.write(Buffer.concat([header, mask, masked]));
}

function rawUpgrade(host, port, rawPath, extraHeaders = {}) {
  return new Promise((resolve) => {
    const socket = net.connect(port, host, () => {
      const headers = {
        Host: `${host}:${port}`,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
        "Sec-WebSocket-Version": "13",
        ...extraHeaders,
      };
      const lines = [`GET ${rawPath} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
      lines.push("", "");
      socket.write(lines.join("\r\n"));
    });
    let headBuf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      headBuf = Buffer.concat([headBuf, chunk]);
      const idx = headBuf.indexOf("\r\n\r\n");
      if (idx !== -1) {
        const statusLine = headBuf.subarray(0, idx).toString("utf8").split("\r\n")[0];
        const statusCode = Number.parseInt(statusLine.split(" ")[1], 10);
        const rest = headBuf.subarray(idx + 4);
        socket.removeAllListeners("data");
        resolve({ statusCode, socket, rest });
      }
    });
    socket.on("error", () => resolve({ statusCode: 0, socket, rest: Buffer.alloc(0) }));
  });
}

function waitCloseFrameCode(socket, initial = Buffer.alloc(0)) {
  return new Promise((resolve, reject) => {
    let buf = initial;
    const timer = setTimeout(() => reject(new Error("Timed out waiting for close frame")), 3000);
    const scan = () => {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let headerLen = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          headerLen = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          headerLen = 10;
        }
        if (buf.length < headerLen + len) return;
        const payload = buf.subarray(headerLen, headerLen + len);
        buf = buf.subarray(headerLen + len);
        if (opcode === 0x8) {
          clearTimeout(timer);
          socket.destroy();
          resolve(payload.length >= 2 ? payload.readUInt16BE(0) : 1005);
          return;
        }
      }
    };
    scan();
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      scan();
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(-1);
    });
  });
}

test("DeltaCoalescer merges contiguous deltas and preserves causal ordering", async () => {
  const emitted = [];
  const coalescer = new DeltaCoalescer(30, (ev) => emitted.push(ev));

  coalescer.push({ type: "text_delta", messageId: "m1", contentIndex: 0, delta: "Hel" });
  coalescer.push({ type: "text_delta", messageId: "m1", contentIndex: 0, delta: "lo " });
  coalescer.push({ type: "text_delta", messageId: "m1", contentIndex: 0, delta: "world" });
  coalescer.push({ type: "thinking_delta", messageId: "m1", contentIndex: 0, delta: "a" });
  coalescer.push({ type: "thinking_delta", messageId: "m1", contentIndex: 0, delta: "b" });
  assert.equal(emitted.length, 0);
  assert.equal(coalescer.hasPending(), true);

  coalescer.push({ type: "tool_start", toolCallId: "t1", toolName: "read" });
  assert.equal(emitted.length, 3);
  assert.equal(emitted[0].delta, "Hello world");
  assert.equal(emitted[1].delta, "ab");
  assert.equal(emitted[2].type, "tool_start");
  assert.equal(coalescer.hasPending(), false);

  coalescer.push({ type: "text_delta", messageId: "m1", contentIndex: 1, delta: "!" });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(emitted.length, 4);
  assert.equal(emitted[3].delta, "!");
  assert.equal(coalescer.hasPending(), false);
  coalescer.dispose();
});

test("JSONL reader handles U+2028, U+2029, CRLF, and split UTF-8 chunks", () => {
  const stream = new PassThrough();
  const lines = [];
  attachJsonlLineReader(stream, (line) => lines.push(line));

  const payload = { text: "line\u2028sep\u2029emoji😀" };
  const raw = Buffer.from(`${JSON.stringify(payload)}\r\n`, "utf8");
  const mid = Math.floor(raw.length / 2);
  stream.write(raw.subarray(0, mid));
  stream.write(raw.subarray(mid));
  stream.end();

  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), payload);
});

test("file-events emits compatible JSONL records and resolves paths", () => {
  const dir = makeTempDir("daemon-file-events-");
  try {
    const queueFile = path.join(dir, "file-events.jsonl");
    const rec = emitFileEvent({
      fileEventsPath: queueFile,
      terminal: "t99",
      rawPath: "@src/demo.txt",
      cwd: dir,
      ts: 123456,
    });
    assert.deepEqual(rec, {
      terminal: "t99",
      path: path.resolve(dir, "src", "demo.txt"),
      ts: 123456,
    });
    assert.equal(resolveEditedPath("foo/bar.js", dir), path.resolve(dir, "foo", "bar.js"));
    const lines = fs.readFileSync(queueFile, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), rec);

    const recWithSession = emitFileEvent({
      fileEventsPath: queueFile,
      terminal: "t99",
      sessionId: "sess_abc123",
      space: "sp_main",
      rawPath: "src/app.js",
      cwd: dir,
      ts: 123457,
    });
    assert.deepEqual(recWithSession, {
      terminal: "t99",
      path: path.resolve(dir, "src", "app.js"),
      ts: 123457,
      sessionId: "sess_abc123",
      space: "sp_main",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("protocol helpers, loopback host check, and session option sanitization", () => {
  assert.equal(computeCacheHitRate(0, 0, 0), null);
  assert.equal(computeCacheHitRate(25, 75, 0), 0.75);
  assert.equal(computeCacheHitRate(50, 50, 100), 0.25);
  assert.equal(computeContextPercent(null, 1000), null);
  assert.equal(computeContextPercent(250, 1000), 25);
  assert.equal(computeContextPercent(1500, 1000), 100);

  assert.throws(() => loadConfig({ AGENT_DAEMON_HOST: "0.0.0.0" }), /loopback/);
  assert.equal(loadConfig({ AGENT_DAEMON_HOST: "127.0.0.1" }).host, "127.0.0.1");
  assert.equal(loadConfig({ AGENT_DAEMON_HOST: "localhost" }).host, "localhost");
  assert.equal(loadConfig({ AGENT_DAEMON_HOST: "::1" }).host, "::1");

  const sanitized = sanitizeSessionOptions({
    harness: "pi",
    cwd: "C:\\work",
    spawnCommand: "cmd.exe",
    spawnArgs: ["/c", "whoami"],
    env: { EVIL: "1" },
    piLauncherPath: "C:\\evil.js",
  });
  assert.equal(sanitized.harness, "pi");
  assert.equal(sanitized.spawnCommand, undefined);
  assert.equal(sanitized.spawnArgs, undefined);
  assert.equal(sanitized.env, undefined);
  assert.equal(sanitized.piLauncherPath, undefined);
});

test("normalizeHistory preserves toolCall args and filePath", () => {
  const items = normalizeHistory([
    { role: "user", content: "edit file", timestamp: 1 },
    {
      role: "assistant",
      timestamp: 2,
      content: [
        { type: "thinking", thinking: "plan" },
        { type: "toolCall", id: "tc-9", name: "edit", arguments: { path: "src/app.js", edits: [] } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "tc-9",
      toolName: "edit",
      isError: false,
      timestamp: 3,
      content: [{ type: "text", text: "Replaced 1 block" }],
      details: { diff: "-a\n+b", patch: "@@ -1 +1 @@\n-a\n+b", firstChangedLine: 1 },
    },
  ]);
  const tool = items.find((i) => i.role === "tool");
  assert.ok(tool);
  assert.equal(tool.filePath, "src/app.js");
  assert.deepEqual(tool.args, { path: "src/app.js", edits: [] });
  assert.equal(tool.diffs.length, 1);
  const asst = items.find((i) => i.role === "assistant");
  assert.deepEqual(asst.blocks, [{ type: "thinking", text: "plan" }]);
});

test("SessionTimeline keeps blocks synced on message_end and preserves usage on empty patches", () => {
  const tl = new SessionTimeline({ id: "s1", harness: "pi", cwd: "." });
  tl.apply({ type: "message_start", role: "assistant", messageId: "a1", ts: 1 });
  tl.apply({ type: "thinking_delta", messageId: "a1", contentIndex: 0, delta: "old", ts: 2 });
  tl.apply({ type: "text_delta", messageId: "a1", contentIndex: 1, delta: "draft", ts: 3 });
  tl.apply({
    type: "usage_update",
    usage: { contextTokens: 500, contextWindow: 1000, contextPercent: 50, tps: 42.5 },
    ts: 4,
  });
  tl.apply({
    type: "message_end",
    role: "assistant",
    messageId: "a1",
    thinking: "final think",
    text: "final text",
    ts: 5,
  });
  tl.apply({
    type: "usage_update",
    usage: { inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ts: 6,
  });

  const snap = tl.getSnapshot();
  const msg = snap.timeline[0];
  assert.equal(msg.thinking, "final think");
  assert.equal(msg.text, "final text");
  assert.deepEqual(msg.blocks, [
    { type: "thinking", text: "final think" },
    { type: "text", text: "final text" },
  ]);
  assert.equal(snap.session.usage.contextTokens, 500);
  assert.equal(snap.session.usage.contextPercent, 50);
  assert.equal(snap.session.usage.tps, 42.5);
});

test("encodeFrame rejects oversized control frames and WebSocketConnection enforces backpressure", () => {
  assert.throws(() => encodeFrame(0x9, Buffer.alloc(126)), RangeError);
  assert.throws(() => encodeFrame(0x8, Buffer.alloc(126)), RangeError);

  const fakeSocket = new EventEmitter();
  fakeSocket.setNoDelay = () => {};
  fakeSocket.writableLength = 0;
  fakeSocket.destroyed = false;
  fakeSocket.write = () => true;
  fakeSocket.end = () => {
    fakeSocket.destroyed = true;
  };
  let destroyed = false;
  fakeSocket.destroy = () => {
    destroyed = true;
    fakeSocket.destroyed = true;
  };

  const conn = new WebSocketConnection(fakeSocket, null, { maxWritableBytes: 64 });
  assert.equal(conn.sendText("ok"), true);
  fakeSocket.writableLength = 100;
  assert.equal(conn.sendText("too much"), false);
  assert.equal(destroyed, true);
  assert.equal(conn.closed, true);

  // Direct upgrade guard check: missing Connection: upgrade yields 400.
  const written = [];
  let upDestroyed = false;
  const upSock = new PassThrough();
  upSock.write = (data) => {
    written.push(String(data));
    return true;
  };
  upSock.destroy = () => {
    upDestroyed = true;
    return upSock;
  };
  const rejected = handleWebSocketUpgrade(
    {
      headers: {
        upgrade: "websocket",
        connection: "keep-alive",
        "sec-websocket-key": Buffer.from("0123456789abcdef").toString("base64"),
        "sec-websocket-version": "13",
      },
    },
    upSock,
    null
  );
  assert.equal(rejected, null);
  assert.equal(upDestroyed, true);
  assert.match(written.join(""), /^HTTP\/1\.1 400 /);
});

test("launcher is idempotent, stores token, and supports status/stop cleanly", () => {
  const dataDir = makeTempDir("daemon-launcher-");
  const fileEventsPath = path.join(dataDir, "file-events.jsonl");
  const env = {
    ...process.env,
    AGENT_DAEMON_DATA_DIR: dataDir,
    AGENT_DAEMON_FILE_EVENTS: fileEventsPath,
    AGENT_DAEMON_PORT: "0",
  };
  try {
    const first = spawnSync(process.execPath, [launcherPath], { env, encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);
    const s1 = JSON.parse(first.stdout.trim());
    assert.ok(Number.isInteger(s1.pid) && s1.pid > 0);
    assert.ok(Number.isInteger(s1.port) && s1.port > 0);
    assert.match(s1.token, /^[0-9a-f]{48}$/);

    const stateOnDisk = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
    assert.equal(stateOnDisk.pid, s1.pid);
    assert.equal(stateOnDisk.token, s1.token);

    const second = spawnSync(process.execPath, [launcherPath], { env, encoding: "utf8" });
    assert.equal(second.status, 0, second.stderr);
    const s2 = JSON.parse(second.stdout.trim());
    assert.equal(s2.pid, s1.pid);
    assert.equal(s2.port, s1.port);
    assert.equal(s2.token, s1.token);

    const status = spawnSync(process.execPath, [launcherPath, "--status"], { env, encoding: "utf8" });
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout.trim()).running, true);

    const stopped = spawnSync(process.execPath, [launcherPath, "--stop"], { env, encoding: "utf8" });
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.equal(JSON.parse(stopped.stdout.trim()).stopped, true);
    assert.equal(fs.existsSync(path.join(dataDir, "state.json")), false);
  } finally {
    spawnSync(process.execPath, [launcherPath, "--stop"], { env, encoding: "utf8" });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("HTTP/WS security, RFC 6455 rejections, and malformed URL handling", async () => {
  const dir = makeTempDir("daemon-sec-");
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    stateFile: path.join(dir, "state.json"),
    lockFile: path.join(dir, "daemon.lock"),
    fileEventsPath: path.join(dir, "file-events.jsonl"),
    port: 0,
  });

  try {
    // Unauthenticated /health is minimal.
    const unauthHealth = await fetch(`${daemon.state.httpUrl}/health`);
    assert.equal(unauthHealth.status, 200);
    const healthBody = await unauthHealth.json();
    assert.deepEqual(healthBody, { ok: true });

    // Authenticated /health includes metadata.
    const authHealth = await fetch(`${daemon.state.httpUrl}/health`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(authHealth.status, 200);
    assert.equal((await authHealth.json()).pid, daemon.state.pid);

    // Unauthenticated HTTP endpoints return 401.
    assert.equal((await fetch(`${daemon.state.httpUrl}/sessions`)).status, 401);
    assert.equal(
      (await fetch(`${daemon.state.httpUrl}/shutdown`, { method: "POST" })).status,
      401
    );

    // Foreign Origin rejected on HTTP (403).
    const badOriginHttp = await fetch(`${daemon.state.httpUrl}/sessions`, {
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        Origin: "https://evil.example",
      },
    });
    assert.equal(badOriginHttp.status, 403);

    // POST without Content-Type: application/json returns 415.
    const wrongCt = await fetch(`${daemon.state.httpUrl}/sessions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${daemon.state.token}`, "Content-Type": "text/plain" },
      body: "{}",
    });
    assert.equal(wrongCt.status, 415);

    // Malformed HTTP percent-encoding in path returns 400 (no crash).
    const badPath = await fetch(`${daemon.state.httpUrl}/sessions/%E0%A4%A`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(badPath.status, 400);

    // Malformed URL on HTTP and WS returns 400 (no crash).
    const badHttpUrl = await new Promise((resolve) => {
      const sock = net.connect(daemon.state.port, daemon.state.host, () => {
        sock.write(`GET http://[invalid HTTP/1.1\r\nHost: 127.0.0.1:${daemon.state.port}\r\nConnection: close\r\n\r\n`);
      });
      let out = "";
      sock.on("data", (c) => (out += c.toString("utf8")));
      sock.on("end", () => resolve(out));
    });
    assert.match(badHttpUrl, /^HTTP\/1\.1 400 /);

    const badWsUrl = await rawUpgrade(daemon.state.host, daemon.state.port, "http://[invalid");
    assert.equal(badWsUrl.statusCode, 400);
    badWsUrl.socket.destroy();

    // Unauthenticated WS upgrade returns 401.
    const unauthWs = await rawUpgrade(daemon.state.host, daemon.state.port, "/ws");
    assert.equal(unauthWs.statusCode, 401);
    unauthWs.socket.destroy();

    // Foreign Origin on WS returns 403.
    const badOriginWs = await rawUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${daemon.state.token}`,
      { Origin: "https://evil.example" }
    );
    assert.equal(badOriginWs.statusCode, 403);
    badOriginWs.socket.destroy();

    // Missing Connection: upgrade routes through HTTP handler -> 401 without Bearer header.
    const noConnUpgrade = await rawUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${daemon.state.token}`,
      { Connection: "keep-alive" }
    );
    assert.equal(noConnUpgrade.statusCode, 401);
    noConnUpgrade.socket.destroy();

    // RFC 6455: invalid key returns 400.
    const badKey = await rawUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${daemon.state.token}`,
      { "Sec-WebSocket-Key": "short" }
    );
    assert.equal(badKey.statusCode, 400);
    badKey.socket.destroy();

    // RFC 6455: RSV1 != 0 -> close 1002.
    {
      const up = await rawUpgrade(daemon.state.host, daemon.state.port, `/ws?token=${daemon.state.token}`);
      assert.equal(up.statusCode, 101);
      sendRawMaskedFrame(up.socket, 0xc1, Buffer.from("hi"));
      assert.equal(await waitCloseFrameCode(up.socket, up.rest), 1002);
    }

    // RFC 6455: fragmented ping -> close 1002.
    {
      const up = await rawUpgrade(daemon.state.host, daemon.state.port, `/ws?token=${daemon.state.token}`);
      assert.equal(up.statusCode, 101);
      sendRawMaskedFrame(up.socket, 0x09, Buffer.from("p"));
      assert.equal(await waitCloseFrameCode(up.socket, up.rest), 1002);
    }

    // RFC 6455: control payload > 125 bytes -> close 1002.
    {
      const up = await rawUpgrade(daemon.state.host, daemon.state.port, `/ws?token=${daemon.state.token}`);
      assert.equal(up.statusCode, 101);
      sendRawMaskedFrame(up.socket, 0x89, Buffer.alloc(126, 0x61));
      assert.equal(await waitCloseFrameCode(up.socket, up.rest), 1002);
    }

    // RFC 6455: new data frame during fragmentation -> close 1002.
    {
      const up = await rawUpgrade(daemon.state.host, daemon.state.port, `/ws?token=${daemon.state.token}`);
      assert.equal(up.statusCode, 101);
      sendRawMaskedFrame(up.socket, 0x01, Buffer.from("part1"));
      sendRawMaskedFrame(up.socket, 0x81, Buffer.from("oops"));
      assert.equal(await waitCloseFrameCode(up.socket, up.rest), 1002);
    }

    // Verify daemon is still healthy after malformed requests.
    const stillAlive = await fetch(`${daemon.state.httpUrl}/health`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(stillAlive.status, 200);
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WS protocol handles extension_ui_request, diffs, file-events, no-dup user msg, live usage, switch_session reset, and reconnect replay", async () => {
  const dir = makeTempDir("daemon-mock-rpc-");
  const fileEventsPath = path.join(dir, "file-events.jsonl");
  const fakeRpcPath = path.join(dir, "fake-rpc.mjs");

  const fakeRpcCode = `
import { attachJsonlLineReader } from ${JSON.stringify(
    new URL("../src/jsonl.mjs", import.meta.url).href
  )};
const write = (obj) => process.stdout.write(\`\${JSON.stringify(obj)}\\n\`);
const state = {
  model: { id: "mock-1", name: "Mock 1", provider: "mock", contextWindow: 10000, maxTokens: 2048, reasoning: true },
  thinkingLevel: "medium",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
  sessionId: "native-mock-1",
  sessionFile: null,
  sessionName: "mock-session",
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
};
let switched = false;
attachJsonlLineReader(process.stdin, (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "extension_ui_response") {
    write({ type: "message_start", message: { role: "assistant", content: [], model: "mock-1" } });
    write({ type: "message_update", usage: { input: 100, output: 20, cacheRead: 80, cacheWrite: 0, totalTokens: 200, cost: { total: 0.002 } }, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "checking" } });
    write({ type: "message_update", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "confirmed:" + String(cmd.confirmed) } });
    write({ type: "tool_execution_start", toolCallId: "tc1", toolName: "edit", args: { path: "hello.txt" } });
    write({ type: "tool_execution_end", toolCallId: "tc1", toolName: "edit", isError: false, durationMs: 12, result: { content: [{ type: "text", text: "Replaced 1 block" }], details: { diff: "-old\\n+new", patch: "@@ -1 +1 @@\\n-old\\n+new", firstChangedLine: 1 } } });
    write({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "checking" }, { type: "text", text: "confirmed:" + String(cmd.confirmed) }], usage: { input: 100, output: 40, cacheRead: 80, cacheWrite: 0, totalTokens: 220, cost: { total: 0.003 } } } });
    write({ type: "agent_settled", aborted: false });
    return;
  }
  switch (cmd.type) {
    case "get_state": write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: state }); break;
    case "get_commands": write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { commands: [{ name: "skill:demo", description: "Demo skill", source: "skill", sourceInfo: { scope: "user" } }] } }); break;
    case "get_available_models": write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { models: [state.model] } }); break;
    case "get_available_thinking_levels": write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { levels: ["off", "low", "medium", "high"] } }); break;
    case "get_session_stats":
      write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: switched
        ? { tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0.0001, contextUsage: { tokens: 15, contextWindow: 10000, percent: 0.15 } }
        : { tokens: { input: 100, output: 40, cacheRead: 80, cacheWrite: 0, total: 220 }, cost: 0.003, contextUsage: { tokens: 220, contextWindow: 10000, percent: 2.2 } } });
      break;
    case "get_messages":
      write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { messages: switched ? [
        { role: "user", content: "old switched prompt", timestamp: 10 },
        { role: "assistant", timestamp: 11, content: [{ type: "toolCall", id: "sw-t1", name: "edit", arguments: { path: "switched.txt" } }] },
        { role: "toolResult", toolCallId: "sw-t1", toolName: "edit", isError: false, timestamp: 12, content: [{ type: "text", text: "ok" }] },
      ] : [] } });
      break;
    case "prompt":
      // Deliberately emit message_start BEFORE the command response to test duplicate suppression.
      write({ type: "agent_start" });
      write({ type: "message_start", message: { role: "user", content: cmd.message } });
      write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } });
      write({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Proceed?", message: "Edit hello.txt?" });
      break;
    case "steer":
    case "follow_up":
      write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "queued" } });
      write({ type: "queue_update", steering: cmd.type === "steer" ? [cmd.message] : [], followUp: cmd.type === "follow_up" ? [cmd.message] : [] });
      break;
    case "abort":
      write({ id: cmd.id, type: "response", command: cmd.type, success: true });
      break;
    case "set_thinking_level":
      state.thinkingLevel = cmd.level;
      write({ id: cmd.id, type: "response", command: cmd.type, success: true });
      break;
    case "set_model":
      write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { ...state.model, provider: cmd.provider, id: cmd.modelId } });
      break;
    case "set_session_name":
      state.sessionName = cmd.name;
      write({ id: cmd.id, type: "response", command: cmd.type, success: true });
      break;
    case "switch_session":
      switched = true;
      state.sessionId = "native-mock-2";
      state.sessionFile = cmd.sessionPath;
      write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { cancelled: false } });
      break;
    default:
      write({ id: cmd.id, type: "response", command: cmd.type, success: false, error: "unknown" });
  }
});
`;
  fs.writeFileSync(fakeRpcPath, fakeRpcCode, "utf8");

  // Inject mock RPC strictly via in-process adapter DI (never via network payloads).
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    stateFile: path.join(dir, "state.json"),
    lockFile: path.join(dir, "daemon.lock"),
    fileEventsPath,
    port: 0,
    coalesceMs: 15,
    adapterFactory: (ctx) =>
      new PiRpcAdapter({
        ...ctx,
        internal: { spawnCommand: process.execPath, spawnArgs: [fakeRpcPath] },
      }),
  });

  try {
    const c1 = await createWsClient(withToken(daemon.state.wsUrl, daemon.state.token));
    const created = await c1.send("create_session", {
      harness: "pi",
      cwd: dir,
      terminalId: "t77",
    });
    const sessionId = created.session.id;
    assert.equal(created.session.capabilities.streamsThinking, true);

    await c1.send("prompt", { sessionId, text: "Edit hello.txt" });
    const uiReq = await c1.waitForEvent((e) => e.type === "user_input_request");
    assert.equal(uiReq.method, "confirm");
    assert.equal(uiReq.requestId, "ui-1");

    // Unknown requestId must be rejected cleanly.
    await assert.rejects(
      () => c1.send("respond_request", { sessionId, requestId: "does-not-exist", confirmed: true }),
      /Unknown or expired/
    );

    await c1.send("steer", { sessionId, text: "stay minimal" });
    await c1.send("follow_up", { sessionId, text: "summarize after" });
    await c1.send("abort", { sessionId });
    await c1.send("set_thinking_level", { sessionId, level: "high" });
    await c1.send("respond_request", { sessionId, requestId: "ui-1", confirmed: true });

    const doneTool = await c1.waitForEvent((e) => e.type === "tool_done" && e.toolCallId === "tc1");
    assert.equal(doneTool.durationMs, 12);
    assert.equal(doneTool.diffs.length, 1);

    await c1.waitForEvent((e) => e.type === "turn_completed");

    // Verify auto-files event emitted cleanly.
    const fileEvents = fs
      .readFileSync(fileEventsPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(fileEvents.length, 1);
    assert.equal(fileEvents[0].terminal, "t77");
    assert.equal(fileEvents[0].path, path.resolve(dir, "hello.txt"));

    // Verify reconnect replay and no duplicate user message.
    await c1.close();
    const c2 = await createWsClient(withToken(daemon.state.wsUrl, daemon.state.token));
    const snap = await c2.send("subscribe", { sessionId, sinceSeq: 0 });
    assert.equal(snap.session.id, sessionId);
    assert.equal(snap.session.thinkingLevel, "high");
    const matchingUserMsgs = snap.timeline.filter(
      (it) => it.role === "user" && it.text === "Edit hello.txt"
    );
    assert.equal(matchingUserMsgs.length, 1, `Expected exactly 1 user message, got ${matchingUserMsgs.length}`);
    assert.ok(snap.session.usage.contextTokens > 0, "Zero-token update must not clobber contextTokens");

    // Verify switch_session emits session_reset, clears prior state, and preserves tool args/filePath.
    await c2.send("switch_session", { sessionId, sessionPath: "fake-session-2.jsonl" });
    const resetEv = await c2.waitForEvent((e) => e.type === "session_reset");
    assert.equal(resetEv.nativeSessionId, "native-mock-2");
    const afterSwitch = await c2.send("get_snapshot", { sessionId });
    assert.equal(afterSwitch.session.nativeSessionId, "native-mock-2");
    assert.equal(afterSwitch.session.queue.steering.length, 0);
    assert.equal(afterSwitch.session.pendingRequests.length, 0);
    assert.ok(!afterSwitch.timeline.some((it) => it.text === "Edit hello.txt"));
    const switchedTool = afterSwitch.timeline.find((it) => it.role === "tool" && it.toolCallId === "sw-t1");
    assert.ok(switchedTool);
    assert.equal(switchedTool.filePath, "switched.txt");
    assert.deepEqual(switchedTool.args, { path: "switched.txt" });

    // Verify large payload roundtrip (>65KB WebSocket frame).
    const big = "x".repeat(70000);
    await c2.send("set_session_name", { sessionId, name: big });
    const bigSnap = await c2.send("get_snapshot", { sessionId });
    assert.equal(bigSnap.session.sessionName.length, 70000);

    await c2.send("close_session", { sessionId });
    assert.equal((await c2.send("list_sessions")).sessions.length, 0);
    await c2.close();
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sanitizeSessionOptions preserves subagent fields and normalizes tools", () => {
  const clean = sanitizeSessionOptions({
    harness: "pi",
    cwd: "C:\\work",
    name: "review-1",
    isSubagent: 1,
    parent: " t4c ",
    space: " sp123 ",
    template: " reviewer ",
    tools: " read, grep , ls ",
    systemPrompt: "Custom system",
    appendSystemPrompt: "Extra guidance",
    spawnCommand: "evil.exe",
  });
  assert.equal(clean.isSubagent, true);
  assert.equal(clean.parent, "t4c");
  assert.equal(clean.space, "sp123");
  assert.equal(clean.template, "reviewer");
  assert.deepEqual(clean.tools, ["read", "grep", "ls"]);
  assert.equal(clean.systemPrompt, "Custom system");
  assert.equal(clean.appendSystemPrompt, "Extra guidance");
  assert.equal("spawnCommand" in clean, false);
});

test("HTTP subagent sessions expose metadata and deliver followUp, steer, nextTurn, and queued messages", async () => {
  const dir = makeTempDir("agent-daemon-subagent-");
  const fileEventsPath = path.join(dir, "file-events.jsonl");

  const createMockAdapter = (caps) => (ctx) => {
    const calls = [];
    let streaming = false;
    return {
      async start() {
        ctx.onEvent({
          type: "session_ready",
          capabilities: caps,
          model: { id: "mock-model", provider: "mock", ref: "mock/mock-model" },
          thinkingLevel: "high",
        });
      },
      async prompt(text) {
        calls.push({ method: "prompt", text });
        streaming = true;
        ctx.onEvent({ type: "turn_started" });
        ctx.onEvent({ type: "user_message", text, delivery: "prompt" });
        return { started: true, text };
      },
      async steer(text) {
        calls.push({ method: "steer", text });
        return { steered: true, text };
      },
      async followUp(text) {
        calls.push({ method: "follow_up", text });
        return { queued: true, text };
      },
      async abort() {
        streaming = false;
        ctx.onEvent({ type: "turn_completed", aborted: true });
        return { aborted: true };
      },
      async close() {},
      completeTurn() {
        if (!streaming) return;
        streaming = false;
        ctx.onEvent({ type: "turn_completed", aborted: false });
      },
      calls,
    };
  };

  let piAdapter;
  let agyAdapter;
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    stateFile: path.join(dir, "state.json"),
    lockFile: path.join(dir, "daemon.lock"),
    fileEventsPath,
    port: 0,
    coalesceMs: 0,
    adapterFactories: {
      pi: (ctx) => {
        piAdapter = createMockAdapter({ supportsSteer: true, supportsFollowUp: true })(ctx);
        return piAdapter;
      },
      agy: (ctx) => {
        agyAdapter = createMockAdapter({ supportsSteer: false, supportsFollowUp: false })(ctx);
        return agyAdapter;
      },
    },
  });

  const authHeaders = {
    Authorization: `Bearer ${daemon.state.token}`,
    "Content-Type": "application/json",
  };

  try {
    // Reject unauthenticated POST /sessions/:id/message.
    const unauthRes = await fetch(`${daemon.state.httpUrl}/sessions/sess_x/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "nope" }),
    });
    assert.equal(unauthRes.status, 401);

    // Create subagent session on pi-like adapter.
    const createPiRes = await fetch(`${daemon.state.httpUrl}/sessions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        harness: "pi",
        cwd: dir,
        name: "rev-pi",
        isSubagent: true,
        parent: "t4c",
        space: "sp-brain",
        template: "reviewer",
        tools: "read,grep",
        appendSystemPrompt: "Be concise.",
      }),
    });
    assert.equal(createPiRes.status, 201);
    const piCreated = await createPiRes.json();
    const piId = piCreated.session.id;
    assert.equal(piCreated.session.isSubagent, true);
    assert.equal(piCreated.session.parent, "t4c");
    assert.equal(piCreated.session.space, "sp-brain");
    assert.equal(piCreated.session.template, "reviewer");
    assert.equal(piCreated.session.turnCount, 0);

    // GET /sessions exposes full subagent metadata.
    const listRes = await fetch(`${daemon.state.httpUrl}/sessions`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    const listData = await listRes.json();
    assert.equal(listData.sessions.length, 1);
    assert.equal(listData.sessions[0].sessionName, "rev-pi");
    assert.equal(listData.sessions[0].isSubagent, true);

    // Idle message invokes prompt with sender tag.
    const msg1 = await fetch(`${daemon.state.httpUrl}/sessions/${piId}/message`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Check bug", from: "t4c", fromName: "lead", deliverAs: "followUp" }),
    });
    assert.equal(msg1.status, 200);
    const msg1Data = await msg1.json();
    assert.equal(msg1Data.data.method, "prompt");
    assert.equal(piAdapter.calls[0].text, '<hc from="t4c lead">Check bug</hc>');

    // Mid-turn steer and follow-up route to steer / follow_up.
    const steerRes = await fetch(`${daemon.state.httpUrl}/sessions/${piId}/message`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Only src/", deliverAs: "steer" }),
    });
    assert.equal((await steerRes.json()).data.method, "steer");

    const followRes = await fetch(`${daemon.state.httpUrl}/sessions/${piId}/message`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Summarize", deliverAs: "nextTurn" }),
    });
    assert.equal((await followRes.json()).data.method, "follow_up");

    piAdapter.completeTurn();
    const afterDone = await (
      await fetch(`${daemon.state.httpUrl}/sessions`, {
        headers: { Authorization: `Bearer ${daemon.state.token}` },
      })
    ).json();
    assert.equal(afterDone.sessions[0].turnCount, 1);
    assert.equal(afterDone.sessions[0].status, "idle");
    assert.equal(typeof afterDone.sessions[0].idleSince, "number");

    // Create subagent session on agy-like adapter without native steer/followUp.
    const createAgyRes = await fetch(`${daemon.state.httpUrl}/sessions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        harness: "agy",
        cwd: dir,
        name: "rev-agy",
        isSubagent: true,
        parent: piId,
      }),
    });
    const agyId = (await createAgyRes.json()).session.id;

    await fetch(`${daemon.state.httpUrl}/sessions/${agyId}/message`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "First task" }),
    });

    // Mid-turn steer fails explicitly when unsupported.
    const badSteer = await fetch(`${daemon.state.httpUrl}/sessions/${agyId}/message`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Steer me", deliverAs: "steer" }),
    });
    assert.equal(badSteer.status, 400);

    // Mid-turn followUp queues and auto-dispatches on turn_completed.
    const queuedRes = await fetch(`${daemon.state.httpUrl}/sessions/${agyId}/message`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Second task", from: piId }),
    });
    const queuedData = await queuedRes.json();
    assert.equal(queuedData.data.queued, true);
    assert.equal(queuedData.data.method, "queued");
    assert.equal(agyAdapter.calls.length, 1);

    agyAdapter.completeTurn();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(agyAdapter.calls.length, 2);
    assert.equal(agyAdapter.calls[1].text, `<hc from="${piId}">Second task</hc>`);
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SessionTimeline preserves explicit subagent sessionName when session_ready emits null", () => {
  const tl = new SessionTimeline({
    id: "sess_sub_1",
    harness: "pi",
    cwd: os.tmpdir(),
    name: "explicit-worker",
    isSubagent: true,
  });
  assert.equal(tl.meta.sessionName, "explicit-worker");

  tl.apply({ type: "session_ready", sessionName: null, ts: Date.now() });
  assert.equal(tl.meta.sessionName, "explicit-worker");

  tl.apply({ type: "session_ready", sessionName: "renamed-worker", ts: Date.now() });
  assert.equal(tl.meta.sessionName, "renamed-worker");

  const regular = new SessionTimeline({
    id: "sess_reg_1",
    harness: "pi",
    cwd: os.tmpdir(),
    name: "initial",
    isSubagent: false,
  });
  regular.apply({ type: "session_ready", sessionName: null, ts: Date.now() });
  assert.equal(regular.meta.sessionName, null);
});

test("formatIncomingMessage sanitizes quotes, newlines, and angle brackets in sender fields", async () => {
  const dir = makeTempDir("daemon-sanitize-");
  const calls = [];
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    stateFile: path.join(dir, "state.json"),
    lockFile: path.join(dir, "daemon.lock"),
    fileEventsPath: path.join(dir, "file-events.jsonl"),
    port: 0,
    coalesceMs: 0,
    adapterFactories: {
      pi: (ctx) => ({
        async start() {
          ctx.onEvent({
            type: "session_ready",
            capabilities: { supportsSteer: true, supportsFollowUp: true },
          });
        },
        async prompt(text) {
          calls.push(text);
          return { ok: true };
        },
        async close() {},
      }),
    },
  });
  try {
    const authHeaders = {
      Authorization: `Bearer ${daemon.state.token}`,
      "Content-Type": "application/json",
    };
    const createRes = await fetch(`${daemon.state.httpUrl}/sessions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ harness: "pi", cwd: dir, name: "sub", isSubagent: true }),
    });
    assert.equal(createRes.status, 201);
    const sessionId = (await createRes.json()).session.id;
    const msgRes = await fetch(`${daemon.state.httpUrl}/sessions/${sessionId}/message`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        text: "hello",
        from: 't4c"evil\n<tag>',
        fromName: "lead's\r\nname",
      }),
    });
    assert.equal(msgRes.status, 200);
    assert.equal(calls[0], '<hc from="t4c evil tag lead s name">hello</hc>');
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pi-rpc keeps queued steer/follow-up out of timeline until dispatched", async () => {
  const dir = makeTempDir("daemon-pi-queue-");
  const fakeRpcPath = path.join(dir, "fake-queue-rpc.mjs");
  const fakeRpcCode = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const state = {
  sessionId: "queue-mock-1",
  isStreaming: false,
  model: { id: "m1", provider: "demo", name: "Demo", contextWindow: 10000 },
  thinkingLevel: "medium",
  messageCount: 0,
};
let pendingSteer = null;
let pendingFollowUp = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  switch (cmd.type) {
    case "get_state": write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: state }); break;
    case "get_commands": write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { commands: [] } }); break;
    case "get_available_models": write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { models: [state.model] } }); break;
    case "get_available_thinking_levels": write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { levels: ["low", "medium", "high"] } }); break;
    case "get_session_stats": write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 } }); break;
    case "prompt":
      state.isStreaming = true;
      write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } });
      write({ type: "agent_start" });
      write({ type: "message_start", message: { role: "user", content: cmd.message } });
      break;
    case "steer":
      pendingSteer = cmd.message;
      write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "queued" } });
      write({ type: "queue_update", steering: [pendingSteer], followUp: pendingFollowUp ? [pendingFollowUp] : [] });
      break;
    case "follow_up":
      pendingFollowUp = cmd.message;
      write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "queued" } });
      write({ type: "queue_update", steering: pendingSteer ? [pendingSteer] : [], followUp: [pendingFollowUp] });
      break;
    case "abort":
      // Use abort as trigger to flush queued steer then follow-up chronologically.
      write({ id: cmd.id, type: "response", command: cmd.type, success: true });
      if (pendingSteer) {
        const s = pendingSteer;
        pendingSteer = null;
        write({ type: "queue_update", steering: [], followUp: pendingFollowUp ? [pendingFollowUp] : [] });
        write({ type: "message_start", message: { role: "user", content: s } });
      }
      if (pendingFollowUp) {
        const f = pendingFollowUp;
        pendingFollowUp = null;
        write({ type: "queue_update", steering: [], followUp: [] });
        write({ type: "message_start", message: { role: "user", content: f } });
      }
      state.isStreaming = false;
      write({ type: "agent_settled", aborted: false });
      break;
    default:
      write({ id: cmd.id, type: "response", command: cmd.type, success: true });
  }
});
`;
  fs.writeFileSync(fakeRpcPath, fakeRpcCode, "utf8");

  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    stateFile: path.join(dir, "state.json"),
    lockFile: path.join(dir, "daemon.lock"),
    fileEventsPath: path.join(dir, "file-events.jsonl"),
    port: 0,
    coalesceMs: 0,
    adapterFactory: (ctx) =>
      new PiRpcAdapter({
        ...ctx,
        internal: { spawnCommand: process.execPath, spawnArgs: [fakeRpcPath] },
      }),
  });

  try {
    const c = await createWsClient(withToken(daemon.state.wsUrl, daemon.state.token));
    const created = await c.send("create_session", { harness: "pi", cwd: dir });
    const sessionId = created.session.id;

    await c.send("prompt", { sessionId, text: "initial task" });
    await c.send("steer", { sessionId, text: "keep it short" });
    await c.send("follow_up", { sessionId, text: "write summary" });
    await c.waitForEvent((e) => e.type === "queue_update" && e.followUp?.length === 1);

    const midSnap = await c.send("get_snapshot", { sessionId });
    assert.deepEqual(midSnap.session.queue.steering, ["keep it short"]);
    assert.deepEqual(midSnap.session.queue.followUp, ["write summary"]);
    assert.equal(midSnap.timeline.some((it) => it.text === "keep it short"), false);
    assert.equal(midSnap.timeline.some((it) => it.text === "write summary"), false);

    // Flush queued deliveries and confirm they enter the timeline in order with delivery badges.
    await c.send("abort", { sessionId });
    await c.waitForEvent((e) => e.type === "turn_completed");

    const endSnap = await c.send("get_snapshot", { sessionId });
    assert.deepEqual(endSnap.session.queue.steering, []);
    assert.deepEqual(endSnap.session.queue.followUp, []);
    const userItems = endSnap.timeline.filter((it) => it.role === "user");
    assert.deepEqual(
      userItems.map((it) => ({ text: it.text, delivery: it.delivery })),
      [
        { text: "initial task", delivery: "prompt" },
        { text: "keep it short", delivery: "steer" },
        { text: "write summary", delivery: "followUp" },
      ]
    );
    await c.close();
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("registry emits queue_update when deferring and dispatching follow-up messages", async () => {
  const dir = makeTempDir("daemon-defer-q-");
  let completeTurn;
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    stateFile: path.join(dir, "state.json"),
    lockFile: path.join(dir, "daemon.lock"),
    fileEventsPath: path.join(dir, "file-events.jsonl"),
    port: 0,
    coalesceMs: 0,
    adapterFactories: {
      agy: (ctx) => ({
        async start() {
          completeTurn = () => ctx.onEvent({ type: "turn_completed", aborted: false });
          ctx.onEvent({
            type: "session_ready",
            capabilities: { supportsSteer: false, supportsFollowUp: false },
          });
        },
        async prompt() {
          ctx.onEvent({ type: "turn_started" });
          return { started: true };
        },
        async close() {},
      }),
    },
  });

  try {
    const authHeaders = {
      Authorization: `Bearer ${daemon.state.token}`,
      "Content-Type": "application/json",
    };
    const createRes = await fetch(`${daemon.state.httpUrl}/sessions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ harness: "agy", cwd: dir }),
    });
    const sessionId = (await createRes.json()).session.id;

    await fetch(`${daemon.state.httpUrl}/sessions/${sessionId}/message`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "first" }),
    });
    const qRes = await fetch(`${daemon.state.httpUrl}/sessions/${sessionId}/message`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "deferred follow-up", deliverAs: "followUp" }),
    });
    assert.equal((await qRes.json()).data.queued, true);

    const mid = await (
      await fetch(`${daemon.state.httpUrl}/sessions/${sessionId}`, { headers: authHeaders })
    ).json();
    assert.deepEqual(mid.session.queue.followUp, ["deferred follow-up"]);

    completeTurn();
    await new Promise((r) => setTimeout(r, 30));
    const after = await (
      await fetch(`${daemon.state.httpUrl}/sessions/${sessionId}`, { headers: authHeaders })
    ).json();
    assert.equal(after.session.queue.followUp.length, 0);
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sanitizeSessionOptions coerces skipPermissions strictly", () => {
  assert.equal(sanitizeSessionOptions({ skipPermissions: true }).skipPermissions, true);
  assert.equal(sanitizeSessionOptions({ skipPermissions: false }).skipPermissions, false);
  assert.equal(sanitizeSessionOptions({ skipPermissions: "true" }).skipPermissions, true);
  assert.equal(sanitizeSessionOptions({ skipPermissions: "FALSE" }).skipPermissions, false);
  assert.equal("skipPermissions" in sanitizeSessionOptions({ skipPermissions: "maybe" }), false);
  assert.equal("skipPermissions" in sanitizeSessionOptions({ skipPermissions: 1 }), false);
});

test("registry and timeline clear stale queues on clear_queue, abort, fatal error, and session_closed", async () => {
  // Timeline direct check
  const tl = new SessionTimeline({ id: "sess_q_tl", harness: "pi", cwd: os.tmpdir() });
  tl.apply({ type: "queue_update", steering: ["s1"], followUp: ["f1"], ts: Date.now() });
  assert.deepEqual(tl.meta.queue, { steering: ["s1"], followUp: ["f1"] });
  tl.apply({ type: "error", fatal: true, message: "boom", ts: Date.now() });
  assert.deepEqual(tl.meta.queue, { steering: [], followUp: [] });
  tl.apply({ type: "queue_update", steering: ["s2"], followUp: ["f2"], ts: Date.now() });
  tl.apply({ type: "session_closed", ts: Date.now() });
  assert.deepEqual(tl.meta.queue, { steering: [], followUp: [] });

  const dir = makeTempDir("daemon-q-clear-");
  let emit;
  const prompted = [];
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    stateFile: path.join(dir, "state.json"),
    lockFile: path.join(dir, "daemon.lock"),
    fileEventsPath: path.join(dir, "file-events.jsonl"),
    port: 0,
    coalesceMs: 0,
    adapterFactories: {
      agy: (ctx) => ({
        async start() {
          emit = ctx.onEvent;
          ctx.onEvent({
            type: "session_ready",
            capabilities: { supportsSteer: false, supportsFollowUp: false },
          });
        },
        async prompt(text) {
          prompted.push(text);
          ctx.onEvent({ type: "turn_started" });
          return { started: true };
        },
        async abort() {
          return { aborted: true };
        },
        async clearQueue() {
          return { cleared: true };
        },
        async close() {},
      }),
    },
  });

  try {
    const authHeaders = {
      Authorization: `Bearer ${daemon.state.token}`,
      "Content-Type": "application/json",
    };
    const createRes = await fetch(`${daemon.state.httpUrl}/sessions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ harness: "agy", cwd: dir }),
    });
    const sessionId = (await createRes.json()).session.id;

    const sendMsg = (text) =>
      fetch(`${daemon.state.httpUrl}/sessions/${sessionId}/message`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text, deliverAs: "followUp" }),
      });
    const getSnap = async () =>
      (await fetch(`${daemon.state.httpUrl}/sessions/${sessionId}`, { headers: authHeaders })).json();

    // 1. clear_queue clears deferred queue and queue_update
    await sendMsg("first");
    await sendMsg("queued-clear");
    assert.deepEqual((await getSnap()).session.queue.followUp, ["queued-clear"]);
    await fetch(`${daemon.state.httpUrl}/sessions/${sessionId}/clear-queue`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    });
    assert.deepEqual((await getSnap()).session.queue.followUp, []);

    // 2. abort clears deferred queue and aborted turn_completed does not dispatch
    await sendMsg("queued-abort");
    assert.deepEqual((await getSnap()).session.queue.followUp, ["queued-abort"]);
    await fetch(`${daemon.state.httpUrl}/sessions/${sessionId}/abort`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    });
    emit({ type: "turn_completed", aborted: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual((await getSnap()).session.queue.followUp, []);
    assert.deepEqual(prompted, ["first"]);

    // 3. fatal error clears deferred queue and prevents dispatch
    await sendMsg("second");
    await sendMsg("queued-fatal");
    assert.deepEqual((await getSnap()).session.queue.followUp, ["queued-fatal"]);
    emit({ type: "error", fatal: true, message: "crashed" });
    emit({ type: "turn_completed", aborted: false, error: "crashed" });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual((await getSnap()).session.queue.followUp, []);
    assert.deepEqual(prompted, ["first", "second"]);
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pi-rpc emits queue_update on clearQueue and aborted agent_settled", async () => {
  const dir = makeTempDir("daemon-pi-abort-q-");
  const fakeRpcPath = path.join(dir, "fake-abort-q-rpc.mjs");
  const fakeRpcCode = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const state = {
  sessionId: "abort-q-1",
  isStreaming: false,
  model: { id: "m1", provider: "demo", name: "Demo", contextWindow: 10000 },
  thinkingLevel: "medium",
  messageCount: 0,
};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  switch (cmd.type) {
    case "get_state": write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: state }); break;
    case "get_commands": write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { commands: [] } }); break;
    case "get_available_models": write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { models: [state.model] } }); break;
    case "get_available_thinking_levels": write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { levels: ["low", "high"] } }); break;
    case "get_session_stats": write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 } }); break;
    case "prompt":
      state.isStreaming = true;
      write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } });
      write({ type: "agent_start" });
      write({ type: "message_start", message: { role: "user", content: cmd.message } });
      break;
    case "steer":
      // Deliberately omit queue_update on clear_queue and omit message_start on abort.
      write({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "queued" } });
      write({ type: "queue_update", steering: [cmd.message], followUp: [] });
      break;
    case "clear_queue":
      write({ id: cmd.id, type: "response", command: cmd.type, success: true });
      break;
    case "abort":
      state.isStreaming = false;
      write({ id: cmd.id, type: "response", command: cmd.type, success: true });
      write({ type: "agent_settled", aborted: true });
      break;
    default:
      write({ id: cmd.id, type: "response", command: cmd.type, success: true });
  }
});
`;
  fs.writeFileSync(fakeRpcPath, fakeRpcCode, "utf8");

  const events = [];
  const adapter = new PiRpcAdapter({
    id: "pi-aq-1",
    cwd: dir,
    config: { daemonVersion: "0.1.0" },
    options: {},
    internal: { spawnCommand: process.execPath, spawnArgs: [fakeRpcPath] },
    onEvent: (ev) => events.push(ev),
    onFileEdited: () => {},
  });

  try {
    await adapter.start();
    await adapter.prompt("start");
    await adapter.steer("s-clear");
    assert.equal(adapter.queuedDeliveries.length, 1);

    await adapter.clearQueue();
    assert.equal(adapter.queuedDeliveries.length, 0);
    const lastAfterClear = [...events].reverse().find((e) => e.type === "queue_update");
    assert.deepEqual(lastAfterClear.steering, []);
    assert.deepEqual(lastAfterClear.followUp, []);

    await adapter.steer("s-abort");
    assert.equal(adapter.queuedDeliveries.length, 1);
    await adapter.abort();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(adapter.queuedDeliveries.length, 0);
    const lastAfterAbort = [...events].reverse().find((e) => e.type === "queue_update");
    assert.deepEqual(lastAfterAbort.steering, []);
    assert.deepEqual(lastAfterAbort.followUp, []);
  } finally {
    await adapter.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Valid 1x1 PNG buffer
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("persistBase64Media caches content-hashed images including svg, probes dimensions, and prunes cache", () => {
  const root = makeTempDir("herdr-media-test-");
  const cacheDir = path.join(root, "data", "agent-daemon", "media-cache");
  try {
    const first = persistBase64Media({
      data: TINY_PNG_B64,
      mimeType: "image/png",
      name: "pixel.png",
      cacheDir,
      appHome: root,
    });
    assert.ok(first);
    assert.equal(first.kind, "image");
    assert.equal(first.mimeType, "image/png");
    assert.equal(first.name, "pixel.png");
    assert.equal(first.width, 1);
    assert.equal(first.height, 1);
    assert.equal(first.exists, true);
    assert.ok(first.previewPath.startsWith("data/agent-daemon/media-cache/"));
    assert.ok(first.previewPath.endsWith(".png"));
    assert.equal(fs.existsSync(first.path), true);

    // Identical payload deduplicates to same content-hash path.
    const second = persistBase64Media({
      data: `data:image/png;base64,${TINY_PNG_B64}`,
      mimeType: "",
      cacheDir,
      appHome: root,
    });
    assert.equal(second.path, first.path);

    // SVG is persisted, cached, and dimension-probed.
    const svgContent =
      '<svg xmlns="http://www.w3.org/2000/svg" width="120px" height="60.4" viewBox="0 0 240 120"><rect width="120" height="60"/></svg>';
    const svgRes = persistBase64Media({
      data: Buffer.from(svgContent).toString("base64"),
      mimeType: "image/svg+xml",
      name: "icon.svg",
      cacheDir,
      appHome: root,
    });
    assert.ok(svgRes);
    assert.equal(svgRes.kind, "image");
    assert.equal(svgRes.mimeType, "image/svg+xml");
    assert.equal(svgRes.name, "icon.svg");
    assert.equal(svgRes.width, 120);
    assert.equal(svgRes.height, 60);
    assert.ok(svgRes.previewPath.startsWith("data/agent-daemon/media-cache/"));
    assert.ok(svgRes.previewPath.endsWith(".svg"));
    assert.ok(svgRes.mediaUrl.startsWith("/media/") && svgRes.mediaUrl.endsWith(".svg"));
    assert.equal(fs.existsSync(svgRes.path), true);

    // SVG dimension probing covers viewBox fallback, % values ignored, and single-dimension aspect ratio.
    assert.deepEqual(
      probeImageDimensions(Buffer.from('<svg width="100%" height="100%" viewBox="0 0 640 480"></svg>')),
      { width: 640, height: 480 }
    );
    assert.deepEqual(
      probeImageDimensions(Buffer.from('<svg width="200" viewBox="0, 0, 100, 50"></svg>')),
      { width: 200, height: 100 }
    );
    assert.deepEqual(
      probeImageDimensions(Buffer.from('<svg height="90px" viewBox="0 0 200 100"></svg>')),
      { width: 180, height: 90 }
    );
    assert.deepEqual(
      probeImageDimensions(Buffer.from('<svg stroke-width="4" viewBox="0 0 32.2 16.8"></svg>')),
      { width: 32, height: 17 }
    );
    assert.deepEqual(
      probeImageDimensions(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')),
      { width: null, height: null }
    );

    // GIF dimension probe check (GIF89a 32x16).
    const gifBuf = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 32, 0, 16, 0, 0, 0, 0]);
    assert.deepEqual(probeImageDimensions(gifBuf), { width: 32, height: 16 });

    // Cache pruning evicts oldest files when maxFiles exceeded.
    const f1 = path.join(cacheDir, "old1.bin");
    const f2 = path.join(cacheDir, "new2.bin");
    fs.writeFileSync(f1, Buffer.alloc(64));
    fs.utimesSync(f1, new Date(1000), new Date(1000));
    fs.writeFileSync(f2, Buffer.alloc(64));
    fs.utimesSync(f2, new Date(Date.now() + 10000), new Date(Date.now() + 10000));
    pruneMediaCache(cacheDir, { maxBytes: 1024 * 1024, maxFiles: 2 });
    assert.equal(fs.readdirSync(cacheDir).length, 2);
    assert.equal(fs.existsSync(f1), false);
    assert.equal(fs.existsSync(f2), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveLocalMediaFile caches external images (including svg), skips copying video/audio, and expandAttachmentsForPrompt skips base64 inlining for svg", () => {
  const appHome = makeTempDir("herdr-media-home-");
  const extDir = makeTempDir("herdr-media-ext-");
  const cacheDir = path.join(appHome, "data", "agent-daemon", "media-cache");
  try {
    const imgPath = path.join(extDir, "shot.png");
    const vidPath = path.join(extDir, "clip.mp4");
    const audPath = path.join(extDir, "voice.mp3");
    const svgPath = path.join(extDir, "vec.svg");
    fs.writeFileSync(imgPath, Buffer.from(TINY_PNG_B64, "base64"));
    fs.writeFileSync(vidPath, Buffer.alloc(256, 7));
    fs.writeFileSync(audPath, Buffer.alloc(128, 3));
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"></svg>');

    const img = resolveLocalMediaFile({ filePath: imgPath, cacheDir, appHome });
    assert.equal(img.kind, "image");
    assert.equal(img.width, 1);
    assert.equal(img.height, 1);
    assert.ok(img.previewPath && img.previewPath.startsWith("data/agent-daemon/media-cache/"));

    const vid = resolveLocalMediaFile({ filePath: vidPath, cacheDir, appHome });
    assert.equal(vid.kind, "video");
    assert.equal(vid.sizeBytes, 256);
    assert.equal(vid.previewPath, null);

    const aud = resolveLocalMediaFile({ filePath: audPath, cacheDir, appHome });
    assert.equal(aud.kind, "audio");
    assert.equal(aud.sizeBytes, 128);
    assert.equal(aud.previewPath, null);

    const svg = resolveLocalMediaFile({ filePath: svgPath, cacheDir, appHome });
    assert.ok(svg);
    assert.equal(svg.kind, "image");
    assert.equal(svg.mimeType, "image/svg+xml");
    assert.equal(svg.width, 320);
    assert.equal(svg.height, 180);
    assert.ok(svg.previewPath && svg.previewPath.startsWith("data/agent-daemon/media-cache/"));
    assert.ok(svg.previewPath.endsWith(".svg"));
    assert.ok(svg.mediaUrl && svg.mediaUrl.startsWith("/media/"));

    // expandAttachmentsForPrompt inlines PNG as base64 vision image but leaves SVG as [Attached image: <path>].
    const expanded = expandAttachmentsForPrompt("Inspect both", [], [
      { path: imgPath, kind: "image", mimeType: "image/png" },
      { path: svgPath, kind: "image", mimeType: "image/svg+xml" },
    ]);
    assert.equal(expanded.images.length, 1);
    assert.equal(expanded.images[0].mimeType, "image/png");
    assert.ok(expanded.text.includes(`[Attached image: ${svgPath}]`));
    assert.equal(expanded.text.includes(imgPath), false);

    assert.equal(
      resolveLocalMediaFile({ filePath: path.join(extDir, "missing.png"), cacheDir, appHome }),
      null
    );
  } finally {
    fs.rmSync(appHome, { recursive: true, force: true });
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test("normalizeHistory and SessionTimeline preserve base64 image blocks as structured media instead of placeholder text", () => {
  const root = makeTempDir("herdr-hist-media-");
  const cacheDir = path.join(root, "data", "agent-daemon", "media-cache");
  try {
    const items = normalizeHistory(
      [
        {
          role: "user",
          timestamp: 1,
          content: [
            { type: "text", text: "What is in this screenshot?" },
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
          ],
        },
        {
          role: "assistant",
          timestamp: 2,
          content: [
            { type: "text", text: "Here is the preview:" },
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "tc-img",
          toolName: "read",
          timestamp: 3,
          content: [
            { type: "text", text: "Read image" },
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
          ],
        },
      ],
      { cacheDir, appHome: root }
    );

    const user = items.find((i) => i.role === "user");
    assert.equal(user.text, "What is in this screenshot?");
    assert.equal(user.text.includes("[image:"), false);
    assert.equal(user.media.length, 1);
    assert.equal(user.media[0].kind, "image");
    assert.equal(user.media[0].width, 1);

    const asst = items.find((i) => i.role === "assistant");
    assert.equal(asst.text, "Here is the preview:");
    assert.equal(asst.text.includes("[image:"), false);
    assert.equal(asst.media.length, 1);
    assert.equal(asst.blocks[1].type, "image");
    assert.ok(asst.blocks[1].media.previewPath);

    const tool = items.find((i) => i.role === "tool");
    assert.equal(tool.output, "Read image");
    assert.equal(tool.media.length, 1);

    // SessionTimeline preserves media across live events.
    const tl = new SessionTimeline({ id: "s-media", harness: "pi", cwd: root });
    tl.apply({ type: "user_message", messageId: "u1", text: "hi", media: user.media, ts: 10 });
    tl.apply({
      type: "message_end",
      role: "assistant",
      messageId: "a1",
      blocks: asst.blocks,
      media: asst.media,
      ts: 11,
    });
    tl.apply({
      type: "tool_done",
      toolCallId: "t1",
      toolName: "read",
      output: "ok",
      media: tool.media,
      ts: 12,
    });
    const snap = tl.getSnapshot();
    assert.equal(snap.timeline[0].media.length, 1);
    assert.equal(snap.timeline[1].blocks[1].media.kind, "image");
    assert.equal(snap.timeline[1].media.length, 1);
    assert.equal(snap.timeline[2].media.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
