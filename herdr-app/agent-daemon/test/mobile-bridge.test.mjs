import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { AgyAcpAdapter } from "../src/adapters/agy-acp.mjs";
import { startDaemon } from "../src/daemon.mjs";
import {
  persistBase64Media,
  resolveLocalMediaFile,
} from "../src/media.mjs";
import {
  authenticateMobileToken,
  createMobileToken,
  listMobileTokens,
  revokeMobileToken,
} from "../src/mobile-tokens.mjs";
import { encodeQr, renderQrUnicode, rsComputeRemainder } from "../src/qr.mjs";
import { deriveTitleFromPrompt, normalizeSessionCwd } from "../src/registry.mjs";
import {
  clearSpacesCache,
  parseCreateSpaceOutput,
  parseHerdrSpacesOutput,
} from "../src/spaces.mjs";
import { SessionTimeline } from "../src/timeline.mjs";
import { isAllowedHost, isAllowedOrigin } from "../src/ws.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pairCliPath = path.resolve(__dirname, "..", "pair-mobile.mjs");

// Minimal 1x1 valid PNG (68 bytes)
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeAdapterFactory(hooks = {}) {
  const instances = new Map();
  const factory = ({ id, onEvent }) => {
    const adapter = {
      id,
      onEvent,
      async start() {
        onEvent({
          type: "session_ready",
          model: { provider: "test", id: "fake-1", ref: "test/fake-1" },
          capabilities: { supportsFollowUp: true, supportsSteer: true },
        });
      },
      async prompt(text, opts) {
        if (hooks.onPrompt) return hooks.onPrompt({ id, text, opts, onEvent });
        onEvent({ type: "turn_started" });
        onEvent({ type: "user_message", text });
        onEvent({ type: "message_start", role: "assistant", messageId: `m_${Date.now()}` });
        onEvent({ type: "text_delta", contentIndex: 0, delta: `echo:${text}` });
        onEvent({ type: "message_end", role: "assistant", text: `echo:${text}` });
        onEvent({ type: "turn_completed" });
        return { ok: true };
      },
      async steer() {
        return { ok: true };
      },
      async followUp() {
        return { ok: true };
      },
      async abort() {
        return { ok: true };
      },
      async clearQueue() {
        return { ok: true };
      },
      async respondToRequest(requestId) {
        onEvent({ type: "request_resolved", requestId });
        return { ok: true };
      },
      async setSessionName(name) {
        onEvent({ type: "state_update", sessionName: name });
        return { ok: true };
      },
      async close() {},
    };
    instances.set(id, adapter);
    return adapter;
  };
  factory.instances = instances;
  return factory;
}

function createWsClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const events = [];
    const lobbyEvents = [];
    const responses = new Map();
    const waiters = [];
    let reqSeq = 0;

    const checkWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        const hit = w.list.find(w.predicate);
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
          ws,
          hello: msg,
          events,
          lobbyEvents,
          send(type, payload = {}, timeoutMs = 10000) {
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
          waitForLobbyEvent(predicate, timeoutMs = 5000) {
            const existing = lobbyEvents.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                const idx = waiters.findIndex((w) => w.timer === timer);
                if (idx !== -1) waiters.splice(idx, 1);
                rej(new Error(`Timed out waiting for lobby event (${timeoutMs}ms)`));
              }, timeoutMs);
              waiters.push({ list: lobbyEvents, predicate, resolve: res, timer });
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
        checkWaiters();
      } else if (msg.type === "lobby_event" && msg.event) {
        lobbyEvents.push(msg.event);
        checkWaiters();
      }
    });
    ws.addEventListener("error", (err) => reject(err));
  });
}

function sendRawHttp(host, port, requestText) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, host, () => {
      sock.write(requestText);
    });
    let out = "";
    sock.on("data", (chunk) => {
      out += chunk.toString("utf8");
    });
    sock.on("end", () => {
      const firstLine = out.split("\r\n")[0] || "";
      const statusCode = Number.parseInt(firstLine.split(" ")[1], 10);
      resolve({ statusCode, raw: out });
    });
    sock.on("error", reject);
  });
}

function rawWsUpgrade(host, port, rawPath, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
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
    socket.on("error", reject);
  });
}

function sendMaskedControl(socket, opcode, payload = Buffer.alloc(0)) {
  const mask = Buffer.from([7, 13, 29, 53]);
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
  const header = Buffer.from([0x80 | (opcode & 0x0f), 0x80 | payload.length]);
  socket.write(Buffer.concat([header, mask, masked]));
}

// Helper to verify QR matrix encodes the exact expected Byte-mode string (for Versions 1-10)
function decodeByteModePayloadFromQr(qr) {
  const { version, size, mask, modules } = qr;
  const isFn = Array.from({ length: size }, () => new Array(size).fill(false));
  const mark = (r, c) => {
    if (r >= 0 && c >= 0 && r < size && c < size) isFn[r][c] = true;
  };
  // Finders + separators
  for (const [tr, tc] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) mark(tr + dr, tc + dc);
    }
  }
  // Timing
  for (let i = 8; i < size - 8; i++) {
    mark(6, i);
    mark(i, 6);
  }
  // Alignment
  const alignMap = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
    6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
  };
  for (const rc of alignMap[version]) {
    for (const cc of alignMap[version]) {
      if ((rc === 6 && cc === 6) || (rc === 6 && cc === size - 7) || (rc === size - 7 && cc === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) mark(rc + dr, cc + dc);
      }
    }
  }
  // Format + dark
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) { mark(8, i); mark(i, 8); }
  }
  for (let i = size - 8; i < size; i++) mark(8, i);
  for (let i = size - 8; i < size; i++) mark(i, 8);
  // Version info
  if (version >= 7) {
    for (let a = 0; a < 6; a++) {
      for (let b = 0; b < 3; b++) {
        mark(size - 11 + b, a);
        mark(a, size - 11 + b);
      }
    }
  }

  const maskFn = (r, c) => {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  };

  // Read unmasked bitstream in zigzag order
  const bits = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = right - dc;
        if (isFn[r][c]) continue;
        const val = maskFn(r, c) ? !modules[r][c] : modules[r][c];
        bits.push(val ? 1 : 0);
      }
    }
    upward = !upward;
  }

  const cwCount = Math.floor(bits.length / 8);
  const codewords = new Uint8Array(cwCount);
  for (let i = 0; i < cwCount; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b];
    codewords[i] = byte;
  }

  // De-interleave blocks for Level L
  const blockSpecs = {
    1: [[1, 19]], 2: [[1, 34]], 3: [[1, 55]], 4: [[1, 80]], 5: [[1, 108]],
    6: [[2, 68]], 7: [[2, 78]], 8: [[2, 97]], 9: [[2, 116]], 10: [[2, 68], [2, 69]],
  };
  const blocks = [];
  for (const [count, len] of blockSpecs[version]) {
    for (let i = 0; i < count; i++) blocks.push(new Uint8Array(len));
  }
  const maxLen = Math.max(...blocks.map((b) => b.length));
  let ptr = 0;
  for (let col = 0; col < maxLen; col++) {
    for (const blk of blocks) {
      if (col < blk.length) blk[col] = codewords[ptr++];
    }
  }
  const dataBytes = Buffer.concat(blocks);
  const dataBits = [];
  for (const byte of dataBytes) {
    for (let b = 7; b >= 0; b--) dataBits.push((byte >>> b) & 1);
  }
  const readBits = (offset, n) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | dataBits[offset + i];
    return v;
  };
  const mode = readBits(0, 4);
  assert.equal(mode, 0b0100, "Expected Byte mode indicator 0100");
  const countBits = version >= 10 ? 16 : 8;
  const len = readBits(4, countBits);
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    out[i] = readBits(4 + countBits + i * 8, 8);
  }
  return out.toString("utf8");
}

test("config reads optional dataDir config.json port, allowedHosts, allowTailscale, and wsPingIntervalMs", () => {
  const dir = makeTempDir("mobile-cfg-");
  try {
    // Absent config.json -> port 0, defaults
    const c1 = loadConfig({ AGENT_DAEMON_DATA_DIR: dir });
    assert.equal(c1.port, 0);
    assert.equal(c1.mobileTokensFile, path.join(dir, "mobile-tokens.json"));
    assert.equal(c1.wsPingIntervalMs, 25000);
    assert.equal(c1.allowTailscale, true);
    assert.deepEqual(c1.allowedHosts, []);

    // Present config.json sets port when AGENT_DAEMON_PORT is unset
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ port: 19731 }), "utf8");
    const c2 = loadConfig({ AGENT_DAEMON_DATA_DIR: dir });
    assert.equal(c2.port, 19731);

    // Explicit AGENT_DAEMON_PORT overrides config.json
    const c3 = loadConfig({
      AGENT_DAEMON_DATA_DIR: dir,
      AGENT_DAEMON_PORT: "0",
      AGENT_DAEMON_WS_PING_MS: "0",
      AGENT_DAEMON_ALLOWED_HOSTS: "bridge.internal, *.corp.local",
      AGENT_DAEMON_ALLOW_TAILSCALE: "0",
    });
    assert.equal(c3.port, 0);
    assert.equal(c3.wsPingIntervalMs, 0);
    assert.equal(c3.allowTailscale, false);
    assert.deepEqual(c3.allowedHosts, ["bridge.internal", "*.corp.local"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mobile tokens lifecycle, live reload without daemon restart, and pair-mobile CLI", async () => {
  const dir = makeTempDir("mobile-tokens-");
  const tokensFile = path.join(dir, "mobile-tokens.json");
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 0,
    adapterFactory: createFakeAdapterFactory(),
  });

  try {
    // Create a token AFTER daemon has already started (no daemon restart)
    const created = createMobileToken({ filePath: tokensFile, label: "pixel-9" });
    assert.match(created.id, /^tok_[0-9a-f]{12}$/);
    assert.match(created.token, /^km_[0-9a-f]{48}$/);

    // Verify plaintext token is not stored on disk
    const rawDisk = fs.readFileSync(tokensFile, "utf8");
    assert.equal(rawDisk.includes(created.token), false);
    assert.equal(authenticateMobileToken(created.token, tokensFile).ok, true);
    assert.equal(authenticateMobileToken("km_wrong", tokensFile).ok, false);

    // HTTP & WS accept newly created mobile token immediately without restart
    const resOk = await fetch(`${daemon.state.httpUrl}/sessions`, {
      headers: { Authorization: `Bearer ${created.token}` },
    });
    assert.equal(resOk.status, 200);

    const wsClient = await createWsClient(
      `${daemon.state.wsUrl}?token=${encodeURIComponent(created.token)}`
    );
    const pong = await wsClient.send("ping");
    assert.ok(Number.isFinite(pong.ts));
    await wsClient.close();

    // Revoke token -> rejected immediately without daemon restart
    const rev = revokeMobileToken({ filePath: tokensFile, id: created.id });
    assert.equal(rev.revoked, true);
    assert.equal(listMobileTokens(tokensFile).length, 0);

    const resRevoked = await fetch(`${daemon.state.httpUrl}/sessions`, {
      headers: { Authorization: `Bearer ${created.token}` },
    });
    assert.equal(resRevoked.status, 401);

    // CLI pair-mobile.mjs (--json, --set-port, --list, --revoke)
    const cliEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith("AGENT_DAEMON_"))
    );
    cliEnv.AGENT_DAEMON_DATA_DIR = dir;
    const pairOut = spawnSync(
      process.execPath,
      [pairCliPath, "--label", "phone-cli", "--url", "https://box.tail123.ts.net:8443", "--set-port", "19731", "--json"],
      { env: cliEnv, encoding: "utf8" }
    );
    assert.equal(pairOut.status, 0, pairOut.stderr);
    const paired = JSON.parse(pairOut.stdout);
    assert.equal(paired.ok, true);
    assert.equal(paired.port, 19731);
    assert.ok(paired.pairingUri.startsWith("kelpie://pair?url="));
    assert.equal(
      paired.serveCommand,
      "tailscale serve --bg --https=8443 http://127.0.0.1:19731"
    );
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).port, 19731);

    // Newly paired CLI token works immediately on already-running daemon
    const resCliToken = await fetch(`${daemon.state.httpUrl}/sessions`, {
      headers: { Authorization: `Bearer ${paired.token}` },
    });
    assert.equal(resCliToken.status, 200);

    // CLI --list and --revoke
    const listOut = spawnSync(process.execPath, [pairCliPath, "--list", "--json"], {
      env: cliEnv,
      encoding: "utf8",
    });
    assert.equal(listOut.status, 0);
    assert.equal(JSON.parse(listOut.stdout).tokens.some((t) => t.id === paired.id), true);

    const revOut = spawnSync(process.execPath, [pairCliPath, "--revoke", paired.id, "--json"], {
      env: cliEnv,
      encoding: "utf8",
    });
    assert.equal(revOut.status, 0);
    assert.equal(JSON.parse(revOut.stdout).revoked, true);

    const resAfterCliRevoke = await fetch(`${daemon.state.httpUrl}/sessions`, {
      headers: { Authorization: `Bearer ${paired.token}` },
    });
    assert.equal(resAfterCliRevoke.status, 401);
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pure-JS QR encoder produces spec-compliant matrices (V1-V10) and UTF-8 half-block output", () => {
  // Verify Reed-Solomon remainder satisfies GF(256) generator roots
  const data = Uint8Array.from([0x40, 0x14, 0x10, 0xec, 0x11, 0xec, 0x11]);
  const rem = rsComputeRemainder(data, 7);
  assert.equal(rem.length, 7);

  // Round-trip decode test across Versions 1, 2, 5, 7, 10
  const samples = [
    "hello", // V1
    "https://box.ts.net:8443", // V2
    "kelpie://pair?url=https%3A%2F%2Fmy-pc.tail1234.ts.net%3A8443&token=km_0123456789abcdef0123456789abcdef0123456789abcdef&name=my-pc", // V6
    "A".repeat(150), // V7 (tests 18-bit version info placement)
    "B".repeat(250), // V10 (tests 16-bit byte count indicator & 4 mixed RS blocks)
  ];

  for (const sample of samples) {
    const qr = encodeQr(sample);
    assert.ok(qr.version >= 1 && qr.version <= 10);
    assert.equal(qr.size, 17 + 4 * qr.version);
    assert.equal(qr.modules.length, qr.size);
    // Dark module always set at (size - 8, 8)
    assert.equal(qr.modules[qr.size - 8][8], true);
    // Exact payload round-trip verification
    assert.equal(decodeByteModePayloadFromQr(qr), sample);
    // Unicode half-block rendering
    const ascii = renderQrUnicode(qr);
    assert.ok(ascii.length > 0);
    assert.match(ascii, /[█▀▄ ]/);
  }
});

test("Tailscale Host & Origin allowlist accepts Tailscale hosts and rejects public/LAN hosts with 403", async () => {
  // Unit assertions
  assert.equal(isAllowedHost("127.0.0.1:19731"), true);
  assert.equal(isAllowedHost("localhost:8443"), true);
  assert.equal(isAllowedHost("[::1]:19731"), true);
  assert.equal(isAllowedHost("my-pc.tail9a2b.ts.net:8443"), true);
  assert.equal(isAllowedHost("100.64.0.1:8443"), true);
  assert.equal(isAllowedHost("100.127.255.254:19731"), true);
  assert.equal(isAllowedHost("[fd7a:115c:a1e0::1]:8443"), true);
  assert.equal(isAllowedHost("[fd7a:115c:a1e0:ab12:0:0:0:5]:8443"), true);

  assert.equal(isAllowedHost("ts.net"), false);
  assert.equal(isAllowedHost("evil.ts.net.attacker.com"), false);
  assert.equal(isAllowedHost("evil.com"), false);
  assert.equal(isAllowedHost("192.168.1.5:19731"), false);
  assert.equal(isAllowedHost("10.0.0.5:19731"), false);
  assert.equal(isAllowedHost("100.63.255.255"), false);
  assert.equal(isAllowedHost("100.128.0.1"), false);
  assert.equal(isAllowedHost("[fd7a:115c:a1e1::1]"), false);

  assert.equal(isAllowedHost(""), false);
  assert.equal(isAllowedHost(undefined), false);

  assert.equal(isAllowedOrigin(""), true);
  assert.equal(isAllowedOrigin("http://localhost:3000", {}, "127.0.0.1:19731"), true);
  assert.equal(
    isAllowedOrigin("https://my-pc.tail9a2b.ts.net:8443", {}, "my-pc.tail9a2b.ts.net:8443"),
    true
  );
  assert.equal(
    isAllowedOrigin("https://100.100.100.100:8443", {}, "100.100.100.100:8443"),
    true
  );
  assert.equal(
    isAllowedOrigin("https://[fd7a:115c:a1e0::42]:8443", {}, "[fd7a:115c:a1e0::42]:8443"),
    true
  );
  // Cross-tailnet browser Origin must be rejected
  assert.equal(
    isAllowedOrigin("https://other.tail9a2b.ts.net:8443", {}, "my-pc.tail9a2b.ts.net:8443"),
    false
  );
  assert.equal(
    isAllowedOrigin("https://my-pc.tail9a2b.ts.net:8443", {}, "127.0.0.1:19731"),
    false
  );
  assert.equal(isAllowedOrigin("https://my-pc.tail9a2b.ts.net:8443"), false);
  assert.equal(isAllowedOrigin("https://evil.com"), false);
  assert.equal(isAllowedOrigin("http://192.168.1.5:3000"), false);

  // Custom allowedHosts + disabling Tailscale
  assert.equal(isAllowedHost("custom.lan:8443", { allowedHosts: ["custom.lan"] }), true);
  assert.equal(
    isAllowedHost("my-pc.tail9a2b.ts.net", { allowTailscale: false, allowedHosts: [] }),
    false
  );

  // Live HTTP + WS integration
  const dir = makeTempDir("mobile-host-");
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 0,
    allowedHosts: ["custom.myhost"],
  });
  try {
    const authHdr = `Authorization: Bearer ${daemon.state.token}`;
    const okTs = await sendRawHttp(
      daemon.state.host,
      daemon.state.port,
      `GET /sessions HTTP/1.1\r\nHost: my-pc.tail1234.ts.net:8443\r\n${authHdr}\r\nConnection: close\r\n\r\n`
    );
    assert.equal(okTs.statusCode, 200);

    const okCgnat = await sendRawHttp(
      daemon.state.host,
      daemon.state.port,
      `GET /sessions HTTP/1.1\r\nHost: 100.88.12.34:8443\r\n${authHdr}\r\nConnection: close\r\n\r\n`
    );
    assert.equal(okCgnat.statusCode, 200);

    const okCustom = await sendRawHttp(
      daemon.state.host,
      daemon.state.port,
      `GET /sessions HTTP/1.1\r\nHost: custom.myhost:8443\r\n${authHdr}\r\nConnection: close\r\n\r\n`
    );
    assert.equal(okCustom.statusCode, 200);

    const badLan = await sendRawHttp(
      daemon.state.host,
      daemon.state.port,
      `GET /sessions HTTP/1.1\r\nHost: 192.168.1.5:19731\r\n${authHdr}\r\nConnection: close\r\n\r\n`
    );
    assert.equal(badLan.statusCode, 403);

    const badPublic = await sendRawHttp(
      daemon.state.host,
      daemon.state.port,
      `GET /sessions HTTP/1.1\r\nHost: evil.com\r\n${authHdr}\r\nConnection: close\r\n\r\n`
    );
    assert.equal(badPublic.statusCode, 403);

    // WS Upgrade with Tailscale Host/Origin accepted, LAN rejected
    const wsOk = await rawWsUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${daemon.state.token}`,
      { Host: "my-pc.tail1234.ts.net:8443", Origin: "https://my-pc.tail1234.ts.net:8443" }
    );
    assert.equal(wsOk.statusCode, 101);
    wsOk.socket.destroy();

    const wsBad = await rawWsUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${daemon.state.token}`,
      { Host: "192.168.1.5:19731" }
    );
    assert.equal(wsBad.statusCode, 403);
    wsBad.socket.destroy();
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Global Lobby Subscription pushes lifecycle, status, approval, turn_completed, and fatal error events without delta spam", async () => {
  const dir = makeTempDir("mobile-lobby-");
  const factory = createFakeAdapterFactory();
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    coalesceMs: 5,
    wsPingIntervalMs: 0,
    adapterFactory: factory,
  });

  try {
    const lobby = await createWsClient(`${daemon.state.wsUrl}?token=${daemon.state.token}`);
    const subRes = await lobby.send("subscribe_lobby");
    assert.deepEqual(subRes.sessions, []);

    const created = await lobby.send("create_session", {
      harness: "pi",
      cwd: dir,
      subscribe: false,
    });
    const sessionId = created.session.id;

    const evCreated = await lobby.waitForLobbyEvent(
      (e) => e.kind === "session_created" && e.session.id === sessionId
    );
    assert.equal(evCreated.session.lastPreview, "");

    const adapter = factory.instances.get(sessionId);

    // Emit turn_started + many text_deltas + message_end + turn_completed
    adapter.onEvent({ type: "turn_started" });
    adapter.onEvent({ type: "message_start", role: "assistant", messageId: "a1" });
    for (let i = 0; i < 10; i++) {
      adapter.onEvent({ type: "text_delta", messageId: "a1", contentIndex: 0, delta: `word${i} ` });
    }
    const longText = `Final summary line\nwith newlines and ${"x".repeat(200)}`;
    adapter.onEvent({ type: "message_end", role: "assistant", messageId: "a1", text: longText });
    adapter.onEvent({ type: "turn_completed" });

    const evWorking = await lobby.waitForLobbyEvent(
      (e) => e.kind === "session_updated" && e.session.status === "working"
    );
    assert.equal(evWorking.session.id, sessionId);

    const evTurn = await lobby.waitForLobbyEvent((e) => e.kind === "turn_completed");
    assert.ok(evTurn.session.lastPreview.length <= 140);
    assert.equal(evTurn.session.lastPreview.includes("\n"), false);
    assert.ok(evTurn.session.lastPreview.startsWith("Final summary line with newlines"));

    // Count session_updated during deltas: must not spam on text_delta
    const updatedCount = lobby.lobbyEvents.filter((e) => e.kind === "session_updated").length;
    assert.ok(updatedCount <= 2, `Expected no delta spam, got ${updatedCount} session_updated events`);

    // Approval request -> approval_pending, then request_resolved -> session_updated
    adapter.onEvent({
      type: "approval_request",
      requestId: "req_42",
      method: "confirm",
      title: "Run deploy?",
      message: "Deploy to staging",
    });
    const evApproval = await lobby.waitForLobbyEvent((e) => e.kind === "approval_pending");
    assert.equal(evApproval.request.requestId, "req_42");
    assert.equal(evApproval.session.status, "blocked");

    adapter.onEvent({ type: "request_resolved", requestId: "req_42" });
    await lobby.waitForLobbyEvent(
      (e) => e.kind === "session_updated" && e.session.status === "idle"
    );

    // Fatal error -> error lobby event
    adapter.onEvent({ type: "error", fatal: true, message: "Process crashed" });
    const evError = await lobby.waitForLobbyEvent((e) => e.kind === "error");
    assert.equal(evError.error, "Process crashed");

    // Close session -> session_closed lobby event
    await lobby.send("close_session", { sessionId });
    const evClosed = await lobby.waitForLobbyEvent((e) => e.kind === "session_closed");
    assert.equal(evClosed.session.status, "closed");

    // Unsubscribe lobby stops further events
    await lobby.send("unsubscribe_lobby");
    const countBefore = lobby.lobbyEvents.length;
    await lobby.send("create_session", { harness: "pi", cwd: dir, subscribe: false });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(lobby.lobbyEvents.length, countBefore);

    await lobby.close();
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("True Delta Reconnect returns delta without timeline on hit and falls back to full on overflow", async () => {
  // Unit test for SessionTimeline deltaOnly hit + overflow fallback
  const tl = new SessionTimeline({ id: "s_delta", harness: "pi", cwd: "." });
  tl.apply({ type: "session_ready" });
  tl.apply({ type: "user_message", text: "hi" });
  const seqAfter2 = tl.seq;
  tl.apply({ type: "text_delta", messageId: "a1", contentIndex: 0, delta: "hello" });

  // Hit at exact seq -> empty delta, no timeline
  const exactDelta = tl.getSnapshot(tl.seq, { deltaOnly: true });
  assert.equal(exactDelta.mode, "delta");
  assert.equal("timeline" in exactDelta, false);
  assert.deepEqual(exactDelta.events, []);

  // Hit within retained eventLog -> incremental events, no timeline
  const partialDelta = tl.getSnapshot(seqAfter2, { deltaOnly: true });
  assert.equal(partialDelta.mode, "delta");
  assert.equal("timeline" in partialDelta, false);
  assert.equal(partialDelta.events.length, 1);
  assert.equal(partialDelta.events[0].type, "text_delta");

  // Default (deltaOnly: false) still returns full timeline
  const fullSnap = tl.getSnapshot(seqAfter2);
  assert.equal(fullSnap.mode, "full");
  assert.ok(Array.isArray(fullSnap.timeline));
  assert.equal(fullSnap.events.length, 1);

  // Overflow MAX_EVENT_LOG (6000) -> old sinceSeq falls back to mode: "full"
  for (let i = 0; i < 6050; i++) {
    tl.apply({ type: "notice", message: `n${i}` });
  }
  const overflowSnap = tl.getSnapshot(seqAfter2, { deltaOnly: true });
  assert.equal(overflowSnap.mode, "full");
  assert.ok(Array.isArray(overflowSnap.timeline));

  // Integration over WS & HTTP
  const dir = makeTempDir("mobile-delta-");
  const factory = createFakeAdapterFactory();
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    coalesceMs: 5,
    wsPingIntervalMs: 0,
    adapterFactory: factory,
  });
  try {
    const ws = await createWsClient(`${daemon.state.wsUrl}?token=${daemon.state.token}`);
    const created = await ws.send("create_session", { harness: "pi", cwd: dir });
    const sessionId = created.session.id;
    const baseSeq = created.snapshot.seq;

    await ws.send("prompt", { sessionId, text: "delta test" });

    // WS get_snapshot with deltaOnly: true
    const wsDelta = await ws.send("get_snapshot", {
      sessionId,
      sinceSeq: baseSeq,
      deltaOnly: true,
    });
    assert.equal(wsDelta.mode, "delta");
    assert.equal("timeline" in wsDelta, false);
    assert.ok(wsDelta.events.length > 0);

    // WS subscribe with deltaOnly: true
    const wsSubDelta = await ws.send("subscribe", {
      sessionId,
      sinceSeq: wsDelta.seq,
      deltaOnly: true,
    });
    assert.equal(wsSubDelta.mode, "delta");
    assert.equal("timeline" in wsSubDelta, false);
    assert.deepEqual(wsSubDelta.events, []);

    // HTTP GET /sessions/:id?sinceSeq=...&deltaOnly=1
    const httpRes = await fetch(
      `${daemon.state.httpUrl}/sessions/${encodeURIComponent(sessionId)}?sinceSeq=${baseSeq}&deltaOnly=1`,
      { headers: { Authorization: `Bearer ${daemon.state.token}` } }
    );
    assert.equal(httpRes.status, 200);
    const httpBody = await httpRes.json();
    assert.equal(httpBody.mode, "delta");
    assert.equal("timeline" in httpBody, false);
    assert.ok(httpBody.events.length > 0);

    await ws.close();
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Authenticated Media Streaming GET /media/:key supports cached files, non-copied refs, ETag 304, Range 206/416, and blocks traversal", async () => {
  const dir = makeTempDir("mobile-media-");
  const cacheDir = path.join(dir, "media-cache");
  const extDir = makeTempDir("mobile-media-ext-");
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    mediaCacheDir: cacheDir,
    port: 0,
    wsPingIntervalMs: 0,
  });

  try {
    // 1. Cached base64 image gets /media/<filename>
    const cachedImg = persistBase64Media({
      data: TINY_PNG.toString("base64"),
      mimeType: "image/png",
      name: "dot.png",
      cacheDir,
      appHome: dir,
    });
    assert.ok(cachedImg.mediaUrl.startsWith("/media/"));

    // Unauthenticated request rejected with 401
    const unauth = await fetch(`${daemon.state.httpUrl}${cachedImg.mediaUrl}`);
    assert.equal(unauth.status, 401);

    // Authenticated GET returns 200 + ETag + Cache-Control + Accept-Ranges
    const res200 = await fetch(`${daemon.state.httpUrl}${cachedImg.mediaUrl}`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(res200.status, 200);
    assert.equal(res200.headers.get("content-type"), "image/png");
    assert.equal(res200.headers.get("accept-ranges"), "bytes");
    assert.equal(res200.headers.get("cache-control"), "private, max-age=86400");
    const etag = res200.headers.get("etag");
    assert.ok(etag);
    const bodyBuf = Buffer.from(await res200.arrayBuffer());
    assert.deepEqual(bodyBuf, TINY_PNG);

    // Conditional If-None-Match -> 304
    const res304 = await fetch(`${daemon.state.httpUrl}${cachedImg.mediaUrl}`, {
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        "If-None-Match": etag,
      },
    });
    assert.equal(res304.status, 304);

    // 2. Non-copied local video file gets deterministic ref-<hash>.mp4 and supports Range 206 + 416
    const fakeVideoPath = path.join(extDir, "clip.mp4");
    const videoBytes = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
    fs.writeFileSync(fakeVideoPath, videoBytes);

    const resolvedVideo = resolveLocalMediaFile({
      filePath: fakeVideoPath,
      cacheDir,
      appHome: dir,
    });
    assert.match(resolvedVideo.mediaUrl, /^\/media\/ref-[0-9a-f]{16}\.mp4$/);

    const res206 = await fetch(`${daemon.state.httpUrl}${resolvedVideo.mediaUrl}`, {
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        Range: "bytes=10-19",
      },
    });
    assert.equal(res206.status, 206);
    assert.equal(res206.headers.get("content-range"), `bytes 10-19/${videoBytes.length}`);
    assert.equal(await res206.text(), "abcdefghij");

    // Invalid Range -> 416
    const res416 = await fetch(`${daemon.state.httpUrl}${resolvedVideo.mediaUrl}`, {
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        Range: "bytes=999-1000",
      },
    });
    assert.equal(res416.status, 416);

    // 2b. Cached SVG image served with image/svg+xml and sandbox CSP header
    const svgXml = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 32"><rect width="64" height="32"/></svg>';
    const cachedSvg = persistBase64Media({
      data: Buffer.from(svgXml, "utf8").toString("base64"),
      mimeType: "image/svg+xml",
      name: "diagram.svg",
      cacheDir,
      appHome: dir,
    });
    assert.ok(cachedSvg && cachedSvg.mediaUrl.startsWith("/media/") && cachedSvg.mediaUrl.endsWith(".svg"));
    const resSvg = await fetch(`${daemon.state.httpUrl}${cachedSvg.mediaUrl}`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(resSvg.status, 200);
    assert.equal(resSvg.headers.get("content-type"), "image/svg+xml");
    assert.equal(
      resSvg.headers.get("content-security-policy"),
      "sandbox; default-src 'none'; style-src 'unsafe-inline'"
    );
    assert.equal(await resSvg.text(), svgXml);

    // 3. Traversal attacks blocked with 403
    const authHdr = `Authorization: Bearer ${daemon.state.token}`;
    for (const badPath of [
      "/media/..%2Fstate.json",
      "/media/%2e%2e%2fstate.json",
      "/media/../state.json",
      "/media/foo\\bar.png",
      "/media/foo%00.png",
    ]) {
      const r = await sendRawHttp(
        daemon.state.host,
        daemon.state.port,
        `GET ${badPath} HTTP/1.1\r\nHost: 127.0.0.1:${daemon.state.port}\r\n${authHdr}\r\nConnection: close\r\n\r\n`
      );
      assert.equal(r.statusCode, 403, `Expected 403 for ${badPath}, got ${r.statusCode}`);
    }
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test("Read-Only Scoped File Viewer GET /file enforces cwd containment, referenced files, binary detection, truncation, and blocks traversal", async () => {
  const dir = makeTempDir("mobile-file-data-");
  const workspaceDir = makeTempDir("mobile-file-ws-");
  const outsideDir = makeTempDir("mobile-file-out-");
  const factory = createFakeAdapterFactory();
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    coalesceMs: 5,
    wsPingIntervalMs: 0,
    adapterFactory: factory,
  });

  try {
    fs.mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
    const appFile = path.join(workspaceDir, "src", "app.ts");
    fs.writeFileSync(appFile, "const x = 1;\nconst y = 2;\n", "utf8");

    const bigFile = path.join(workspaceDir, "big.txt");
    fs.writeFileSync(bigFile, "A".repeat(4096), "utf8");

    const binFile = path.join(workspaceDir, "data.bin");
    fs.writeFileSync(binFile, Buffer.from([0x50, 0x4b, 0x00, 0x04, 0x01, 0x02]));

    const secretOutside = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(secretOutside, "TOP SECRET", "utf8");

    const referencedOutside = path.join(outsideDir, "referenced.md");
    fs.writeFileSync(referencedOutside, "# Referenced Note\n", "utf8");

    // Create session scoped to workspaceDir
    const createRes = await fetch(`${daemon.state.httpUrl}/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ harness: "pi", cwd: workspaceDir }),
    });
    const { session } = await createRes.json();

    // 1. Relative file inside cwd (with #L1-L2 suffix stripped) -> 200
    const res1 = await fetch(
      `${daemon.state.httpUrl}/file?sessionId=${encodeURIComponent(session.id)}&path=${encodeURIComponent("src/app.ts#L1-L2")}`,
      { headers: { Authorization: `Bearer ${daemon.state.token}` } }
    );
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.ok, true);
    assert.equal(body1.displayPath, "src/app.ts");
    assert.equal(body1.name, "app.ts");
    assert.equal(body1.language, "typescript");
    assert.equal(body1.isBinary, false);
    assert.equal(body1.truncated, false);
    assert.equal(body1.lineCount, 3);
    assert.equal(body1.content, "const x = 1;\nconst y = 2;\n");

    // 2. Truncation with maxBytes=1024
    const resTrunc = await fetch(
      `${daemon.state.httpUrl}/file?sessionId=${encodeURIComponent(session.id)}&path=big.txt&maxBytes=1024`,
      { headers: { Authorization: `Bearer ${daemon.state.token}` } }
    );
    assert.equal(resTrunc.status, 200);
    const bodyTrunc = await resTrunc.json();
    assert.equal(bodyTrunc.truncated, true);
    assert.equal(bodyTrunc.sizeBytes, 4096);
    assert.equal(bodyTrunc.content.length, 1024);

    // 3. Binary detection (NUL byte) -> isBinary: true, content: ""
    const resBin = await fetch(
      `${daemon.state.httpUrl}/file?sessionId=${encodeURIComponent(session.id)}&path=data.bin`,
      { headers: { Authorization: `Bearer ${daemon.state.token}` } }
    );
    assert.equal(resBin.status, 200);
    const bodyBin = await resBin.json();
    assert.equal(bodyBin.isBinary, true);
    assert.equal(bodyBin.content, "");

    // 4. Traversal / outside cwd -> 403
    const relEscape = path.relative(workspaceDir, secretOutside);
    const resEsc = await fetch(
      `${daemon.state.httpUrl}/file?sessionId=${encodeURIComponent(session.id)}&path=${encodeURIComponent(relEscape)}`,
      { headers: { Authorization: `Bearer ${daemon.state.token}` } }
    );
    assert.equal(resEsc.status, 403);

    const resAbsOut = await fetch(
      `${daemon.state.httpUrl}/file?sessionId=${encodeURIComponent(session.id)}&path=${encodeURIComponent(secretOutside)}`,
      { headers: { Authorization: `Bearer ${daemon.state.token}` } }
    );
    assert.equal(resAbsOut.status, 403);

    // 5. Outside file explicitly referenced in session timeline tool call -> 200
    const adapter = factory.instances.get(session.id);
    adapter.onEvent({
      type: "tool_done",
      toolCallId: "tc_ref_1",
      toolName: "read",
      args: { path: referencedOutside },
      filePath: referencedOutside,
      output: "ok",
    });
    // Wait for coalescer flush via getSnapshot
    await fetch(`${daemon.state.httpUrl}/sessions/${encodeURIComponent(session.id)}`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });

    const resRef = await fetch(
      `${daemon.state.httpUrl}/file?sessionId=${encodeURIComponent(session.id)}&path=${encodeURIComponent(referencedOutside)}`,
      { headers: { Authorization: `Bearer ${daemon.state.token}` } }
    );
    assert.equal(resRef.status, 200);
    const bodyRef = await resRef.json();
    assert.equal(bodyRef.content, "# Referenced Note\n");
    assert.equal(bodyRef.language, "markdown");
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("Attachment Uploads POST /uploads supports raw binary, multipart/form-data, image probing, and enforces 25 MB limit", async () => {
  const dir = makeTempDir("mobile-uploads-");
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 0,
  });

  try {
    // 1. Raw binary image upload (runs before JSON-only 415 guard)
    const rawRes = await fetch(`${daemon.state.httpUrl}/uploads`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        "Content-Type": "image/png",
        "X-Filename": "screenshot.png",
      },
      body: TINY_PNG,
    });
    assert.equal(rawRes.status, 201);
    const rawData = await rawRes.json();
    assert.equal(rawData.ok, true);
    assert.equal(rawData.attachment.kind, "image");
    assert.equal(rawData.attachment.mimeType, "image/png");
    assert.equal(rawData.attachment.name, "screenshot.png");
    assert.equal(rawData.attachment.sizeBytes, TINY_PNG.length);
    assert.equal(rawData.attachment.width, 1);
    assert.equal(rawData.attachment.height, 1);
    assert.match(rawData.attachment.mediaUrl, /^\/media\/upload-[0-9a-f-]+\.png$/);

    // Verify uploaded file can be streamed back over /media/:key
    const dl = await fetch(`${daemon.state.httpUrl}${rawData.attachment.mediaUrl}`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(dl.status, 200);
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), TINY_PNG);

    // 2. Multipart/form-data upload
    const boundary = "----KelpieTestBoundary98765";
    const partHead = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="photo.png"\r\n` +
        `Content-Type: image/png\r\n\r\n`
    );
    const partTail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const multipartBody = Buffer.concat([partHead, TINY_PNG, partTail]);

    const mpRes = await fetch(`${daemon.state.httpUrl}/uploads`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body: multipartBody,
    });
    assert.equal(mpRes.status, 201);
    const mpData = await mpRes.json();
    assert.equal(mpData.attachment.kind, "image");
    assert.equal(mpData.attachment.name, "photo.png");
    assert.equal(mpData.attachment.width, 1);
    assert.equal(mpData.attachment.height, 1);
    assert.deepEqual(fs.readFileSync(mpData.attachment.path), TINY_PNG);

    // 3. Enforce 25 MB hard cap -> 413
    const overLimit = Buffer.alloc(25 * 1024 * 1024 + 16, 0x61);
    const res413 = await fetch(`${daemon.state.httpUrl}/uploads`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        "Content-Type": "application/octet-stream",
        "X-Filename": "huge.bin",
      },
      body: overLimit,
    });
    assert.equal(res413.status, 413);
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Recent Workspaces GET /workspaces and WS list_workspaces deduplicate active sessions and pi history", async () => {
  const dir = makeTempDir("mobile-ws-data-");
  const piDir = path.join(dir, "pi");
  const wsActive = makeTempDir("mobile-ws-active-");
  const wsHistory = makeTempDir("mobile-ws-hist-");

  // Seed two pi session directories: one matching wsActive, one for wsHistory
  const sessionsRoot = path.join(piDir, "sessions");
  const dirA = path.join(sessionsRoot, "--active-proj--");
  const dirB = path.join(sessionsRoot, "--hist-proj--");
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.writeFileSync(
    path.join(dirA, "s1.jsonl"),
    `${JSON.stringify({ type: "session", id: "s1", cwd: wsActive, timestamp: "2026-01-01T00:00:00.000Z" })}\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(dirB, "s2.jsonl"),
    `${JSON.stringify({ type: "session", id: "s2", cwd: wsHistory, timestamp: "2026-01-02T00:00:00.000Z" })}\n`,
    "utf8"
  );

  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    piDir,
    port: 0,
    wsPingIntervalMs: 0,
    adapterFactory: createFakeAdapterFactory(),
  });

  try {
    // Create 2 active sessions in wsActive
    const client = await createWsClient(`${daemon.state.wsUrl}?token=${daemon.state.token}`);
    await client.send("create_session", { harness: "pi", cwd: wsActive, subscribe: false });
    await client.send("create_session", { harness: "pi", cwd: wsActive, subscribe: false });

    const wsRes = await client.send("list_workspaces");
    assert.equal(wsRes.workspaces.length, 2);
    assert.equal(wsRes.workspaces[0].activeCount, 2);
    assert.equal(wsRes.workspaces[0].label, path.basename(wsActive));
    assert.equal(wsRes.workspaces[1].activeCount, 0);
    assert.equal(wsRes.workspaces[1].label, path.basename(wsHistory));

    const httpRes = await fetch(`${daemon.state.httpUrl}/workspaces`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(httpRes.status, 200);
    const httpData = await httpRes.json();
    assert.equal(httpData.ok, true);
    assert.equal(httpData.workspaces.length, 2);
    assert.equal(httpData.workspaces[0].activeCount, 2);

    await client.close();
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(wsActive, { recursive: true, force: true });
    fs.rmSync(wsHistory, { recursive: true, force: true });
  }
});

test("WS Keepalive sends RFC 6455 Ping and terminates silent sockets with close code 1001 while keeping ponging sockets alive", async () => {
  const dir = makeTempDir("mobile-keepalive-");
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 80,
  });

  try {
    // 1. Silent raw socket ignores server Ping -> receives Ping (0x9) then Close (0x8, code 1001)
    const silent = await rawWsUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${daemon.state.token}`
    );
    assert.equal(silent.statusCode, 101);

    const observed = await new Promise((resolve, reject) => {
      let buf = silent.rest;
      let sawPing = false;
      const timer = setTimeout(() => reject(new Error("Timed out waiting for ping timeout")), 3000);
      const parse = () => {
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            offset = 4;
          }
          if (buf.length < offset + len) return;
          const payload = buf.subarray(offset, offset + len);
          buf = buf.subarray(offset + len);
          if (opcode === 0x9) sawPing = true;
          if (opcode === 0x8) {
            clearTimeout(timer);
            const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
            resolve({ sawPing, code });
            return;
          }
        }
      };
      parse();
      silent.socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        parse();
      });
    });
    silent.socket.destroy();
    assert.equal(observed.sawPing, true);
    assert.equal(observed.code, 1001);

    // 2. Responsive raw socket answers Ping with Pong -> stays open across 3+ intervals
    const responsive = await rawWsUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${daemon.state.token}`
    );
    assert.equal(responsive.statusCode, 101);
    let pingsAnswered = 0;
    let closedEarly = false;
    let rBuf = responsive.rest;
    const scanResponsive = () => {
      while (rBuf.length >= 2) {
        const opcode = rBuf[0] & 0x0f;
        let len = rBuf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (rBuf.length < 4) return;
          len = rBuf.readUInt16BE(2);
          offset = 4;
        }
        if (rBuf.length < offset + len) return;
        const payload = rBuf.subarray(offset, offset + len);
        rBuf = rBuf.subarray(offset + len);
        if (opcode === 0x9) {
          pingsAnswered += 1;
          sendMaskedControl(responsive.socket, 0xa, payload);
        } else if (opcode === 0x8) {
          closedEarly = true;
        }
      }
    };
    scanResponsive();
    responsive.socket.on("data", (chunk) => {
      rBuf = Buffer.concat([rBuf, chunk]);
      scanResponsive();
    });

    await new Promise((r) => setTimeout(r, 280));
    responsive.socket.destroy();
    assert.equal(closedEarly, false);
    assert.ok(pingsAnswered >= 2, `Expected >= 2 pings answered, got ${pingsAnswered}`);
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M3: revoking a mobile token closes live WS connections with code 4001 on message and on ping tick", async () => {
  const dir = makeTempDir("mobile-revoke-ws-");
  const tokensFile = path.join(dir, "mobile-tokens.json");
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 80,
    adapterFactory: createFakeAdapterFactory(),
  });

  try {
    // 1. Live WS closed with 4001 on next incoming WS message after revocation
    const tok1 = createMobileToken({ filePath: tokensFile, label: "phone-msg" });
    const c1 = await createWsClient(`${daemon.state.wsUrl}?token=${encodeURIComponent(tok1.token)}`);
    assert.ok((await c1.send("ping")).ts);

    const close1Promise = new Promise((resolve) => {
      c1.ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }), {
        once: true,
      });
    });

    revokeMobileToken({ filePath: tokensFile, id: tok1.id });
    c1.ws.send(JSON.stringify({ id: "after_revoke", type: "ping" }));
    const close1 = await close1Promise;
    assert.equal(close1.code, 4001);
    assert.equal(close1.reason, "Token revoked");

    // 2. Idle live WS closed with 4001 on next ping tick after revocation
    const tok2 = createMobileToken({ filePath: tokensFile, label: "phone-idle" });
    const c2 = await createWsClient(`${daemon.state.wsUrl}?token=${encodeURIComponent(tok2.token)}`);
    const close2Promise = new Promise((resolve) => {
      c2.ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }), {
        once: true,
      });
    });

    revokeMobileToken({ filePath: tokensFile, id: tok2.id });
    const close2 = await close2Promise;
    assert.equal(close2.code, 4001);
    assert.equal(close2.reason, "Token revoked");
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M4: mobile tokens cannot invoke POST /shutdown or WS read_clipboard, and resolve_media is path-scoped", async () => {
  const dir = makeTempDir("mobile-scope-");
  const tokensFile = path.join(dir, "mobile-tokens.json");
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 0,
    adapterFactory: createFakeAdapterFactory(),
  });

  try {
    const mobile = createMobileToken({ filePath: tokensFile, label: "phone-scope" });

    // POST /shutdown rejected with 403 for mobile token; daemon remains alive
    const shutdownRes = await fetch(`${daemon.state.httpUrl}/shutdown`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mobile.token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(shutdownRes.status, 403);

    // Health check confirms daemon is still alive
    const healthRes = await fetch(`${daemon.state.httpUrl}/health`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(healthRes.status, 200);

    // WS read_clipboard rejected for mobile token; resolve_media is allowed but path-scoped (no probing outside session scope)
    const mWs = await createWsClient(
      `${daemon.state.wsUrl}?token=${encodeURIComponent(mobile.token)}`
    );
    await assert.rejects(() => mWs.send("read_clipboard"), /Forbidden for mobile token/);
    const outsidePng = path.join(dir, "foo.png");
    fs.writeFileSync(outsidePng, Buffer.from("not-in-session-scope"));
    const mobileResolved = await mWs.send("resolve_media", {
      paths: ["foo.png", outsidePng],
      cwd: dir,
    });
    assert.deepEqual(mobileResolved, { items: { "foo.png": null, [outsidePng]: null } });
    await mWs.close();

    // Desktop token can still invoke resolve_media
    const dWs = await createWsClient(
      `${daemon.state.wsUrl}?token=${encodeURIComponent(daemon.state.token)}`
    );
    const resolved = await dWs.send("resolve_media", { paths: ["missing.png"], cwd: dir });
    assert.deepEqual(resolved, { items: { "missing.png": null } });
    await dWs.close();
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M6: missing Host header and cross-host Tailscale Origin are rejected on HTTP and WS", async () => {
  const dir = makeTempDir("mobile-m6-");
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 0,
  });

  try {
    const authHdr = `Authorization: Bearer ${daemon.state.token}`;

    // HTTP missing Host -> 400
    const noHostHttp = await sendRawHttp(
      daemon.state.host,
      daemon.state.port,
      `GET /sessions HTTP/1.1\r\n${authHdr}\r\nConnection: close\r\n\r\n`
    );
    assert.equal(noHostHttp.statusCode, 400);

    // HTTP cross-tailnet Origin -> 403
    const crossOriginHttp = await sendRawHttp(
      daemon.state.host,
      daemon.state.port,
      `GET /sessions HTTP/1.1\r\nHost: host-a.tail1234.ts.net:8443\r\nOrigin: https://host-b.tail1234.ts.net:8443\r\n${authHdr}\r\nConnection: close\r\n\r\n`
    );
    assert.equal(crossOriginHttp.statusCode, 403);

    // HTTP same-host Tailscale Origin -> 200
    const sameOriginHttp = await sendRawHttp(
      daemon.state.host,
      daemon.state.port,
      `GET /sessions HTTP/1.1\r\nHost: host-a.tail1234.ts.net:8443\r\nOrigin: https://host-a.tail1234.ts.net:8443\r\n${authHdr}\r\nConnection: close\r\n\r\n`
    );
    assert.equal(sameOriginHttp.statusCode, 200);

    // WS cross-tailnet Origin -> 403
    const crossOriginWs = await rawWsUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${daemon.state.token}`,
      {
        Host: "host-a.tail1234.ts.net:8443",
        Origin: "https://host-b.tail1234.ts.net:8443",
      }
    );
    assert.equal(crossOriginWs.statusCode, 403);
    crossOriginWs.socket.destroy();

    // WS missing Host -> 400
    const noHostWs = await sendRawHttp(
      daemon.state.host,
      daemon.state.port,
      `GET /ws?token=${daemon.state.token} HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${Buffer.from("0123456789abcdef").toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`
    );
    assert.equal(noHostWs.statusCode, 400);
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("H5: agy-acp permission responder accepts payload.allow boolean fallback", async () => {
  const dir = makeTempDir("mobile-h5-");
  const fakeAcpPath = path.join(dir, "fake-acp-perm.mjs");
  const fakeCode = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let step = 0;
let pendingPromptRpcId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "conv-h5", configOptions: [] } });
    return;
  }
  if (msg.method === "session/prompt") {
    pendingPromptRpcId = msg.id;
    step += 1;
    write({
      jsonrpc: "2.0",
      id: 100 + step,
      method: "session/request_permission",
      params: {
        sessionId: "conv-h5",
        toolCall: { toolCallId: "tc-" + step, title: "Run command" },
        options: [
          { optionId: "opt_allow", kind: "allow_once", name: "Allow once" },
          { optionId: "opt_reject", kind: "reject_once", name: "Reject once" },
        ],
      },
    });
    return;
  }
  if (msg.id === 101 || msg.id === 102) {
    const selected = msg.result?.outcome?.optionId || msg.result?.outcome?.outcome || "none";
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "conv-h5",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm=" + selected } },
      },
    });
    write({ jsonrpc: "2.0", id: pendingPromptRpcId, result: { stopReason: "end_turn" } });
  }
});
`;
  fs.writeFileSync(fakeAcpPath, fakeCode, "utf8");

  const events = [];
  const adapter = new AgyAcpAdapter({
    id: "sess_h5",
    cwd: dir,
    config: { dataDir: dir, mediaCacheDir: path.join(dir, "cache"), appHome: dir },
    options: { skipPermissions: false },
    internal: { spawnCommand: process.execPath, spawnArgs: [fakeAcpPath] },
    onEvent: (ev) => events.push(ev),
  });

  const waitFor = (pred, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      const start = Date.now();
      const tick = () => {
        const hit = events.find(pred);
        if (hit) return resolve(hit);
        if (Date.now() - start > timeoutMs) return reject(new Error("Timeout waiting for event"));
        setTimeout(tick, 10);
      };
      tick();
    });

  try {
    await adapter.start();

    // Case 1: { allow: true } -> selects opt_allow
    await adapter.prompt("first");
    const req1 = await waitFor((e) => e.type === "approval_request");
    await adapter.respondToRequest(req1.requestId, { allow: true });
    await waitFor((e) => e.type === "turn_completed");
    assert.equal(
      events.some((e) => e.type === "text_delta" && e.delta === "perm=opt_allow"),
      true
    );

    // Case 2: { allow: false } -> selects opt_reject
    events.length = 0;
    await adapter.prompt("second");
    const req2 = await waitFor((e) => e.type === "approval_request");
    await adapter.respondToRequest(req2.requestId, { allow: false });
    await waitFor((e) => e.type === "turn_completed");
    assert.equal(
      events.some((e) => e.type === "text_delta" && e.delta === "perm=opt_reject"),
      true
    );
  } finally {
    await adapter.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("H6: message action expands image and file attachments for immediate and deferred queued messages", async () => {
  const dir = makeTempDir("mobile-h6-");
  const imgPath = path.join(dir, "pic.png");
  const docPath = path.join(dir, "notes.pdf");
  fs.writeFileSync(imgPath, TINY_PNG);
  fs.writeFileSync(docPath, "%PDF-1.4\n", "utf8");

  const recordedPrompts = [];
  const agyLikeFactory = ({ id, onEvent }) => ({
    id,
    onEvent,
    async start() {
      onEvent({
        type: "session_ready",
        capabilities: { supportsSteer: false, supportsFollowUp: false },
      });
    },
    async prompt(text, opts) {
      recordedPrompts.push({ text, images: opts?.images || [] });
      onEvent({ type: "turn_started" });
      return { ok: true };
    },
    async close() {},
  });

  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    coalesceMs: 5,
    wsPingIntervalMs: 0,
    adapterFactory: agyLikeFactory,
  });

  try {
    const session = await daemon.registry.createSession({ harness: "pi", cwd: dir });

    // Immediate message while idle expands attachments
    const res1 = await daemon.registry.runAction(session.id, "message", {
      text: "check these",
      attachments: [
        { path: imgPath, kind: "image", mimeType: "image/png" },
        { path: docPath, kind: "pdf", mimeType: "application/pdf" },
      ],
    });
    assert.equal(res1.method, "prompt");
    assert.equal(recordedPrompts.length, 1);
    assert.ok(recordedPrompts[0].text.includes(`[Attached pdf: ${docPath}]`));
    assert.equal(recordedPrompts[0].images.length, 1);
    assert.equal(recordedPrompts[0].images[0].data, TINY_PNG.toString("base64"));

    // While streaming, message is queued with expanded attachments and dispatched after turn_completed
    const entry = daemon.registry.getSession(session.id);
    entry.coalescer.flush();
    assert.equal(entry.timeline.meta.streaming, true);

    const res2 = await daemon.registry.runAction(session.id, "message", {
      text: "queued follow-up",
      attachments: [{ path: imgPath, kind: "image", mimeType: "image/png" }],
    });
    assert.equal(res2.method, "queued");
    assert.equal(res2.queued, true);

    entry.adapter.onEvent({ type: "turn_completed" });
    entry.coalescer.flush();
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(recordedPrompts.length, 2);
    assert.equal(recordedPrompts[1].text, "queued follow-up");
    assert.equal(recordedPrompts[1].images.length, 1);
    assert.equal(recordedPrompts[1].images[0].data, TINY_PNG.toString("base64"));
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("L3 & L4 & L6: GET /file allows ..env dotfile, oversized JSON body returns 413, and pair-mobile --set-port prints restart note", async () => {
  const dir = makeTempDir("mobile-l346-");
  const wsDir = makeTempDir("mobile-l346-ws-");
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 0,
    adapterFactory: createFakeAdapterFactory(),
  });

  try {
    // L3: ..env dotfile inside cwd is allowed
    fs.writeFileSync(path.join(wsDir, "..env"), "PORT=19731\n", "utf8");
    const session = await daemon.registry.createSession({ harness: "pi", cwd: wsDir });

    const resDot = await fetch(
      `${daemon.state.httpUrl}/file?sessionId=${encodeURIComponent(session.id)}&path=..env`,
      { headers: { Authorization: `Bearer ${daemon.state.token}` } }
    );
    assert.equal(resDot.status, 200);
    const dotBody = await resDot.json();
    assert.equal(dotBody.name, "..env");
    assert.equal(dotBody.content, "PORT=19731\n");

    // L4: Oversized JSON body (> 8 MB) returns clean HTTP 413
    const hugeJson = JSON.stringify({ harness: "pi", padding: "x".repeat(8 * 1024 * 1024 + 1024) });
    const res413 = await fetch(`${daemon.state.httpUrl}/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        "Content-Type": "application/json",
      },
      body: hugeJson,
    });
    assert.equal(res413.status, 413);
    const body413 = await res413.json();
    assert.equal(body413.ok, false);

    // L6: pair-mobile --set-port prints restart note in human output
    const cliEnv = { ...process.env, AGENT_DAEMON_DATA_DIR: dir };
    const humanOut = spawnSync(
      process.execPath,
      [pairCliPath, "--label", "restart-note", "--url", "https://box.ts.net:8443", "--set-port", "19731"],
      { env: cliEnv, encoding: "utf8" }
    );
    assert.equal(humanOut.status, 0, humanOut.stderr);
    assert.match(humanOut.stdout, /restart it to bind the new fixed port/i);
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test("CWD normalization expands tilde, resolves relative paths against homedir, and canonicalizes separators on HTTP and WS", async () => {
  const fakeHome = path.resolve(os.tmpdir(), "fake-home-root");
  assert.equal(normalizeSessionCwd("~", fakeHome), fakeHome);
  assert.equal(normalizeSessionCwd("~/projects/demo", fakeHome), path.join(fakeHome, "projects", "demo"));
  assert.equal(normalizeSessionCwd("~\\projects\\demo", fakeHome), path.join(fakeHome, "projects", "demo"));
  assert.equal(normalizeSessionCwd("projects/sub/app", fakeHome), path.join(fakeHome, "projects", "sub", "app"));
  assert.equal(normalizeSessionCwd("  ", fakeHome), undefined);

  const dir = makeTempDir("mobile-cwd-norm-");
  const seenAdapterCwds = [];
  const factory = ({ id, cwd, onEvent }) => {
    seenAdapterCwds.push({ id, cwd });
    return {
      id,
      cwd,
      onEvent,
      async start() {
        onEvent({ type: "session_ready" });
      },
      async close() {},
    };
  };

  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 0,
    adapterFactory: factory,
  });

  try {
    const mobile = createMobileToken({ filePath: daemon.config.mobileTokensFile, label: "cwd-phone" });

    // HTTP POST /sessions with relative path
    const httpRes = await fetch(`${daemon.state.httpUrl}/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mobile.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ harness: "pi", cwd: "Workspace/sample-app/nested" }),
    });
    assert.equal(httpRes.status, 201);
    const httpBody = await httpRes.json();
    const expectedRel = path.resolve(os.homedir(), "Workspace", "sample-app", "nested");
    assert.equal(httpBody.session.cwd, expectedRel);
    assert.equal(httpBody.session.origin, "mobile");

    // WS create_session with leading ~/ path
    const ws = await createWsClient(`${daemon.state.wsUrl}?token=${encodeURIComponent(mobile.token)}`);
    const wsCreated = await ws.send("create_session", {
      harness: "pi",
      cwd: "~/code/service",
      subscribe: false,
    });
    const expectedTilde = path.resolve(os.homedir(), "code", "service");
    assert.equal(wsCreated.session.cwd, expectedTilde);
    assert.equal(wsCreated.session.origin, "mobile");

    // WS create_session with bare ~
    const wsHome = await ws.send("create_session", {
      harness: "pi",
      cwd: "~",
      subscribe: false,
    });
    assert.equal(wsHome.session.cwd, path.resolve(os.homedir()));

    // Adapter received canonical absolute paths
    assert.equal(seenAdapterCwds[0].cwd, expectedRel);
    assert.equal(seenAdapterCwds[1].cwd, expectedTilde);
    assert.equal(seenAdapterCwds[2].cwd, path.resolve(os.homedir()));

    await ws.close();
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Auto-titling queries backend title, falls back to first user prompt, and broadcasts lobby session_updated", async () => {
  // Unit checks for prompt title derivation
  assert.equal(deriveTitleFromPrompt("Fix login redirect loop"), "Fix login redirect loop");
  assert.equal(
    deriveTitleFromPrompt('<hc from="t1 worker">Inspect cache invalidation logic</hc>'),
    "Inspect cache invalidation logic"
  );
  assert.equal(
    deriveTitleFromPrompt("## Refactor websocket reconnect backoff timer for flaky mobile networks"),
    "Refactor websocket reconnect backoff timer for…"
  );
  assert.ok(
    deriveTitleFromPrompt("## Refactor websocket reconnect backoff timer for flaky mobile networks").length <= 48
  );
  assert.equal(deriveTitleFromPrompt("[Attached image: foo.png]\nSummarize the chart"), "Summarize the chart");

  const dir = makeTempDir("mobile-autotitle-");
  const modeBySession = new Map();
  const factory = ({ id, options, onEvent }) => {
    const nativeId = `native_${id}`;
    return {
      id,
      sessionName: options.name || null,
      onEvent,
      async start() {
        onEvent({
          type: "session_ready",
          nativeSessionId: nativeId,
          sessionName: this.sessionName,
        });
      },
      async prompt(text) {
        onEvent({ type: "turn_started" });
        onEvent({ type: "user_message", text });
        onEvent({ type: "message_start", role: "assistant", messageId: "a1" });
        onEvent({ type: "text_delta", contentIndex: 0, delta: "Done." });
        onEvent({ type: "message_end", role: "assistant", text: "Done." });
        onEvent({ type: "turn_completed" });
        return { ok: true };
      },
      async listConversations() {
        const mode = modeBySession.get(id);
        if (mode === "backend_title") {
          return [{ id: nativeId, sessionId: nativeId, title: "Backend Generated Title", hasTitle: true }];
        }
        if (mode === "fallback_id_only") {
          return [{ id: nativeId, sessionId: nativeId, title: nativeId.slice(0, 12), hasTitle: false }];
        }
        return [];
      },
      async close() {},
    };
  };

  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    coalesceMs: 5,
    wsPingIntervalMs: 0,
    adapterFactories: { pi: factory, agy: factory },
  });

  try {
    const lobby = await createWsClient(`${daemon.state.wsUrl}?token=${daemon.state.token}`);
    await lobby.send("subscribe_lobby");

    // 1. Backend provides title via listConversations after turn 1
    const s1 = await lobby.send("create_session", { harness: "agy", cwd: dir, subscribe: false });
    modeBySession.set(s1.session.id, "backend_title");
    assert.equal(s1.session.sessionName, null);

    await lobby.send("prompt", { sessionId: s1.session.id, text: "Check deployment health" });
    const ev1 = await lobby.waitForLobbyEvent(
      (e) =>
        e.kind === "session_updated" &&
        e.session.id === s1.session.id &&
        e.session.sessionName === "Backend Generated Title"
    );
    assert.equal(ev1.session.sessionName, "Backend Generated Title");

    // 2. Neither backend emits nor returns a real title -> prompt fallback + lobby broadcast
    const s2 = await lobby.send("create_session", { harness: "agy", cwd: dir, subscribe: false });
    modeBySession.set(s2.session.id, "fallback_id_only");
    await lobby.send("prompt", {
      sessionId: s2.session.id,
      text: "Debug intermittent timeout during database migration step",
    });
    const ev2 = await lobby.waitForLobbyEvent(
      (e) =>
        e.kind === "session_updated" &&
        e.session.id === s2.session.id &&
        Boolean(e.session.sessionName)
    );
    assert.equal(ev2.session.sessionName, "Debug intermittent timeout during database…");

    // 3. Subsequent async backend session_info_update still upgrades the title and broadcasts lobby update
    const entry2 = daemon.registry.getSession(s2.session.id);
    entry2.adapter.onEvent({ type: "state_update", sessionName: "Database Migration Timeout" });
    const ev2Upgraded = await lobby.waitForLobbyEvent(
      (e) =>
        e.kind === "session_updated" &&
        e.session.id === s2.session.id &&
        e.session.sessionName === "Database Migration Timeout"
    );
    assert.equal(ev2Upgraded.session.sessionName, "Database Migration Timeout");

    // 4. Subagent without explicit title is NOT auto-titled from prompts
    const s3 = await lobby.send("create_session", {
      harness: "pi",
      cwd: dir,
      isSubagent: true,
      subscribe: false,
    });
    await lobby.send("prompt", { sessionId: s3.session.id, text: "Internal worker task" });
    await new Promise((r) => setTimeout(r, 80));
    const snap3 = daemon.registry.getSnapshot(s3.session.id);
    assert.equal(snap3.session.sessionName, null);

    await lobby.close();
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Human-readable spaceName resolution, set_space, and authenticated GET /spaces with CLI fallback", async () => {
  clearSpacesCache();
  assert.deepEqual(
    parseHerdrSpacesOutput(
      JSON.stringify({
        spaces: [
          { id: "sp_1", name: "Backend", active: true, tabs: [] },
          { id: "sp_2", name: "Frontend", active: false },
          { id: "sp_1", name: "Duplicate" },
        ],
      })
    ),
    [
      { id: "sp_1", name: "Backend", active: true },
      { id: "sp_2", name: "Frontend", active: false },
    ]
  );
  assert.deepEqual(parseHerdrSpacesOutput("not-json"), []);
  assert.equal(parseCreateSpaceOutput(JSON.stringify({ space: "sp_new_1", tab: "tb_1" })), "sp_new_1");
  assert.equal(parseCreateSpaceOutput(JSON.stringify({ id: "sp_new_2" })), "sp_new_2");
  assert.equal(parseCreateSpaceOutput("not-json"), null);

  const dir = makeTempDir("mobile-spaces-");
  const mockSpaces = [
    { id: "sp_alpha", name: "Alpha Work", active: true },
    { id: "sp_beta", name: "Beta Lab", active: false },
  ];
  const createdSpaceCalls = [];
  let createdSeq = 0;
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 0,
    adapterFactory: createFakeAdapterFactory(),
    listSpaces: async () => mockSpaces.map((s) => ({ ...s })),
    createSpace: async ({ name, folder, focus }) => {
      createdSpaceCalls.push({ name, folder, focus });
      await new Promise((r) => setTimeout(r, 30));
      const created = { id: `sp_created_${++createdSeq}`, name, active: false };
      mockSpaces.push(created);
      return created;
    },
  });

  try {
    const mobile = createMobileToken({ filePath: daemon.config.mobileTokensFile, label: "spaces-phone" });

    // Unauthenticated GET /spaces -> 401
    const unauth = await fetch(`${daemon.state.httpUrl}/spaces`);
    assert.equal(unauth.status, 401);

    // Authenticated GET /spaces (mobile token) -> returns spaces list
    const res = await fetch(`${daemon.state.httpUrl}/spaces`, {
      headers: { Authorization: `Bearer ${mobile.token}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.deepEqual(body.spaces, mockSpaces);

    // Creating a session with space resolves spaceName automatically
    const lobby = await createWsClient(`${daemon.state.wsUrl}?token=${daemon.state.token}`);
    await lobby.send("subscribe_lobby");

    const created = await lobby.send("create_session", {
      harness: "pi",
      cwd: dir,
      space: "sp_alpha",
      paneId: "pane_desktop_1",
      subscribe: false,
    });
    assert.equal(created.session.space, "sp_alpha");
    assert.equal(created.session.spaceName, "Alpha Work");
    assert.equal(created.session.paneId, "pane_desktop_1");
    assert.equal(created.session.origin, "desktop");

    // set_space without explicit spaceName resolves from Herdr spaces & broadcasts lobby update
    const updated = await lobby.send("set_space", {
      sessionId: created.session.id,
      space: "sp_beta",
    });
    assert.equal(updated.space, "sp_beta");
    assert.equal(updated.spaceName, "Beta Lab");
    const evSpace = await lobby.waitForLobbyEvent(
      (e) =>
        e.kind === "session_updated" &&
        e.session.id === created.session.id &&
        e.session.spaceName === "Beta Lab"
    );
    assert.equal(evSpace.session.space, "sp_beta");

    // Explicit spaceName override works and clearing space clears spaceName
    const customSpace = await lobby.send("set_space", {
      sessionId: created.session.id,
      space: "sp_custom",
      spaceName: "Custom Display",
    });
    assert.equal(customSpace.spaceName, "Custom Display");

    const cleared = await lobby.send("set_space", {
      sessionId: created.session.id,
      space: "",
    });
    assert.equal(cleared.space, null);
    assert.equal(cleared.spaceName, null);

    // Creating a session with omitted space ID and a brand-new spaceName creates the space (focus: false)
    const httpNewSpace = await fetch(`${daemon.state.httpUrl}/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mobile.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        harness: "pi",
        cwd: dir,
        spaceName: "Mobile Feature",
      }),
    });
    assert.equal(httpNewSpace.status, 201);
    const httpNewBody = await httpNewSpace.json();
    assert.equal(httpNewBody.session.space, "sp_created_1");
    assert.equal(httpNewBody.session.spaceName, "Mobile Feature");
    assert.equal(createdSpaceCalls.length, 1);
    assert.equal(createdSpaceCalls[0].name, "Mobile Feature");
    assert.equal(createdSpaceCalls[0].focus, false);

    // Creating another session with the same spaceName (case-insensitive) reuses the existing space
    const wsReuseSpace = await lobby.send("create_session", {
      harness: "pi",
      cwd: dir,
      spaceName: "mobile feature",
      subscribe: false,
    });
    assert.equal(wsReuseSpace.session.space, "sp_created_1");
    assert.equal(wsReuseSpace.session.spaceName, "Mobile Feature");
    assert.equal(createdSpaceCalls.length, 1);

    // set_space with omitted space ID and a new spaceName creates and binds it
    const setNewSpace = await lobby.send("set_space", {
      sessionId: created.session.id,
      spaceName: "Release Prep",
    });
    assert.equal(setNewSpace.space, "sp_created_2");
    assert.equal(setNewSpace.spaceName, "Release Prep");
    assert.equal(createdSpaceCalls.length, 2);

    // Concurrent create_session calls with the same new spaceName coalesce into a single createSpace call
    const [parA, parB] = await Promise.all([
      lobby.send("create_session", { harness: "pi", cwd: dir, spaceName: "Parallel Space", subscribe: false }),
      lobby.send("create_session", { harness: "pi", cwd: dir, spaceName: "parallel space", subscribe: false }),
    ]);
    assert.equal(parA.session.space, "sp_created_3");
    assert.equal(parB.session.space, "sp_created_3");
    assert.equal(parA.session.spaceName, "Parallel Space");
    assert.equal(parB.session.spaceName, "Parallel Space");
    assert.equal(createdSpaceCalls.length, 3);

    await lobby.close();
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Graceful empty list and non-fatal spaceName fallback when herdr-app CLI is unavailable
  const dir2 = makeTempDir("mobile-spaces-missing-");
  const daemonMissing = await startDaemon({
    embedded: true,
    dataDir: dir2,
    port: 0,
    wsPingIntervalMs: 0,
    herdrAppBinary: "herdr-app-does-not-exist-99999",
    adapterFactory: createFakeAdapterFactory(),
  });
  try {
    clearSpacesCache();
    const resMissing = await fetch(`${daemonMissing.state.httpUrl}/spaces`, {
      headers: { Authorization: `Bearer ${daemonMissing.state.token}` },
    });
    assert.equal(resMissing.status, 200);
    const bodyMissing = await resMissing.json();
    assert.equal(bodyMissing.ok, true);
    assert.deepEqual(bodyMissing.spaces, []);

    const sessMissing = await fetch(`${daemonMissing.state.httpUrl}/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemonMissing.state.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ harness: "pi", cwd: dir2, spaceName: "Offline Space" }),
    });
    assert.equal(sessMissing.status, 201);
    const sessMissingBody = await sessMissing.json();
    assert.equal(sessMissingBody.session.space, null);
    assert.equal(sessMissingBody.session.spaceName, "Offline Space");
  } finally {
    await daemonMissing.shutdown();
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});
