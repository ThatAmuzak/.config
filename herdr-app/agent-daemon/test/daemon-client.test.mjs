import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const testState = {
  connectImpl: async () => {
    throw new Error("No mock WebSocket configured");
  },
  execImpl: async () => ({ code: 0, stdout: "", stderr: "" }),
  readTextFileImpl: async () =>
    JSON.stringify({ port: 4321, token: "tok-test", wsUrl: "ws://127.0.0.1:4321/ws" }),
};

globalThis.__UA_DAEMON_CLIENT_TEST__ = testState;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "websocket" || specifier === "herdr") {
      return { url: `mock:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:websocket") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export const WebSocket = { connect: (u, opts) => globalThis.__UA_DAEMON_CLIENT_TEST__.connectImpl(u, opts) };`,
      };
    }
    if (url === "mock:herdr") {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          `export function appHome() { return "/mock-home"; }`,
          `export function exec(cmd, args, opts) { return globalThis.__UA_DAEMON_CLIENT_TEST__.execImpl(cmd, args, opts); }`,
          `export function readTextFile(p, opts) { return globalThis.__UA_DAEMON_CLIENT_TEST__.readTextFileImpl(p, opts); }`,
        ].join("\n"),
      };
    }
    return nextLoad(url, context);
  },
});

const { DaemonClient } = await import("../../mods/kelpie/daemon-client.js");

function createMockSocket({ onWrite } = {}) {
  const queue = [];
  const waiters = [];
  let closed = false;
  const written = [];

  const pushMsg = (msg) => {
    if (waiters.length > 0) {
      const w = waiters.shift();
      w.resolve(msg);
    } else {
      queue.push(msg);
    }
  };

  const failReads = (err) => {
    while (waiters.length > 0) {
      const w = waiters.shift();
      w.reject(err);
    }
  };

  const socket = {
    written,
    get isClosed() {
      return closed;
    },
    pushJson(obj) {
      pushMsg(JSON.stringify(obj));
    },
    pushRaw(val) {
      pushMsg(val);
    },
    fail(err) {
      failReads(err);
    },
    read() {
      if (queue.length > 0) {
        return Promise.resolve(queue.shift());
      }
      return new Promise((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    },
    async write(data) {
      written.push(data);
      if (onWrite) {
        return onWrite(data, socket);
      }
    },
    async close() {
      closed = true;
    },
  };
  return socket;
}

function createFakeCx() {
  let nextTaskId = 1;
  const timers = [];

  const makeTask = (entry) => ({
    cancel() {
      entry.cancelled = true;
    },
    is_done() {
      return entry.done || entry.cancelled;
    },
  });

  const cx = {
    timers,
    spawn(fn) {
      const entry = { id: nextTaskId++, cancelled: false, done: false };
      Promise.resolve()
        .then(() => fn(cx))
        .finally(() => {
          entry.done = true;
        });
      return makeTask(entry);
    },
    sleep() {
      return Promise.resolve();
    },
    timer: {
      after(ms, fn) {
        const entry = { id: nextTaskId++, kind: "after", ms, fn, cancelled: false, done: false };
        timers.push(entry);
        return makeTask(entry);
      },
      every(ms, fn) {
        const entry = { id: nextTaskId++, kind: "every", ms, fn, cancelled: false, done: false };
        timers.push(entry);
        return makeTask(entry);
      },
    },
  };

  return cx;
}

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function activeTimers(cx, kind) {
  return cx.timers.filter((t) => !t.cancelled && !t.done && (!kind || t.kind === kind));
}

async function runTimer(entry, cx) {
  entry.done = true;
  await entry.fn(cx);
  if (entry.kind === "every" && !entry.cancelled) {
    entry.done = false;
  }
}

test("connects, handles request/response/events, and keeps connection alive on heartbeat pong", async () => {
  const sock = createMockSocket({
    onWrite(raw, s) {
      const msg = JSON.parse(raw);
      if (msg.type === "ping") {
        s.pushJson({ type: "response", id: msg.id, ok: true, data: { ts: Date.now() } });
      } else if (msg.type === "list_sessions") {
        s.pushJson({ type: "response", id: msg.id, ok: true, data: { sessions: [] } });
      }
    },
  });
  testState.connectImpl = async () => sock;

  const statuses = [];
  const events = [];
  const cx = createFakeCx();
  const client = new DaemonClient({
    onEvent: (ev) => events.push(ev),
    onStatus: (status, reason, info) => statuses.push({ status, reason, info }),
    heartbeatIntervalMs: 1000,
    heartbeatTimeoutMs: 500,
  });

  const ok = await client.connect(cx);
  assert.equal(ok, true);
  assert.equal(client.connected, true);
  assert.equal(client.status, "connected");
  assert.equal(client.phase, "connected");
  assert.equal(statuses.length, 2);
  assert.equal(statuses[0].status, "connecting");
  assert.equal(statuses[0].info.phase, "connecting");
  assert.equal(statuses[1].status, "connected");
  assert.equal(statuses[1].info.phase, "connected");

  sock.pushJson({ type: "hello", protocolVersion: 1 });
  sock.pushJson({ type: "event", event: { kind: "delta", text: "hi" } });
  await flush();
  assert.equal(events.length, 1);

  const res = await client.request("list_sessions");
  assert.deepEqual(res, { sessions: [] });

  // Fire heartbeat tick; pong replies immediately so no disconnect or status churn.
  const hbTimers = activeTimers(cx, "every");
  assert.equal(hbTimers.length, 1);
  await runTimer(hbTimers[0], cx);
  await flush();
  assert.equal(client.connected, true);
  assert.equal(statuses.length, 2);
  assert.equal(client.heartbeatPendingId, null);

  await client.close();
  assert.equal(client.connected, false);
});

test("detects silent half-open socket via heartbeat timeout and auto-reconnects", async () => {
  let connectCount = 0;
  let sock1;
  let sock2;
  testState.connectImpl = async () => {
    connectCount += 1;
    if (connectCount === 1) {
      sock1 = createMockSocket(); // Never answers ping, read() hangs forever.
      return sock1;
    }
    sock2 = createMockSocket();
    return sock2;
  };

  const statuses = [];
  const disconnects = [];
  const reconnects = [];
  const scheduled = [];
  const cx = createFakeCx();
  const client = new DaemonClient({
    onStatus: (status, reason, info) => statuses.push({ status, reason, info }),
    onDisconnect: (info) => disconnects.push(info),
    onReconnect: (info) => reconnects.push(info),
    onReconnectScheduled: (info) => scheduled.push(info),
    heartbeatIntervalMs: 1000,
    heartbeatTimeoutMs: 500,
    backoffBaseMs: 300,
    backoffMaxMs: 8000,
  });

  await client.connect(cx);
  await flush();

  const pendingReq = client.request("prompt", { text: "hello" });
  const pendingAssertion = assert.rejects(pendingReq, /Heartbeat timed out/);
  const hbTick = activeTimers(cx, "every")[0];
  await runTimer(hbTick, cx);
  await flush();

  // Trigger heartbeat timeout while read() is still hanging.
  const timeoutTimer = activeTimers(cx, "after").find((t) => t.ms === 500);
  assert.ok(timeoutTimer, "expected heartbeat timeout timer");
  await runTimer(timeoutTimer, cx);
  await flush();

  await pendingAssertion;
  assert.equal(client.connected, false);
  assert.equal(sock1.isClosed, true);
  assert.equal(disconnects.length, 1);
  assert.equal(disconnects[0].wasConnected, true);
  assert.equal(disconnects[0].phase, "reconnecting");
  assert.match(disconnects[0].reason, /Heartbeat timed out/);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].nextRetryMs, 300);
  assert.equal(scheduled[0].attempt, 1);

  // Fire reconnect timer -> reconnects on sock2 and resets backoff.
  const reconnTimer = activeTimers(cx, "after").find((t) => t.ms === 300);
  assert.ok(reconnTimer, "expected reconnect timer");
  await runTimer(reconnTimer, cx);
  await flush();

  assert.equal(connectCount, 2);
  assert.equal(client.connected, true);
  assert.equal(client.retryAttempt, 0);
  assert.equal(reconnects.length, 1);
  assert.equal(reconnects[0].wasConnected, true);
  assert.equal(statuses.at(-1).status, "connected");

  await client.close();
});

test("inbound traffic after heartbeat ping defers disconnect timeout", async () => {
  const sock = createMockSocket(); // Does not reply to ping, but streams events.
  testState.connectImpl = async () => sock;

  const disconnects = [];
  const cx = createFakeCx();
  const client = new DaemonClient({
    onDisconnect: (info) => disconnects.push(info),
    heartbeatIntervalMs: 1000,
    heartbeatTimeoutMs: 500,
  });

  await client.connect(cx);
  await flush();

  const hbTick = activeTimers(cx, "every")[0];
  await runTimer(hbTick, cx);
  await flush();

  // Streaming event arrives after ping was sent.
  sock.pushJson({ type: "event", event: { kind: "delta", text: "still alive" } });
  await flush();

  const timeoutTimer = activeTimers(cx, "after").find((t) => t.ms === 500);
  assert.ok(timeoutTimer);
  await runTimer(timeoutTimer, cx);
  await flush();

  assert.equal(client.connected, true);
  assert.equal(disconnects.length, 0);
  assert.equal(client.heartbeatPendingId, null);

  await client.close();
});

test("write failure on request flips connected=false immediately and schedules reconnect", async () => {
  let connectCount = 0;
  let sock1;
  testState.connectImpl = async () => {
    connectCount += 1;
    if (connectCount === 1) {
      sock1 = createMockSocket({
        onWrite(raw) {
          const msg = JSON.parse(raw);
          if (msg.type === "prompt") {
            throw new Error("websockets disconnected");
          }
        },
      });
      return sock1;
    }
    return createMockSocket();
  };

  const disconnects = [];
  const statuses = [];
  const cx = createFakeCx();
  const client = new DaemonClient({
    onDisconnect: (info) => disconnects.push(info),
    onStatus: (status, reason, info) => statuses.push({ status, reason, info }),
    heartbeatIntervalMs: 0,
    backoffBaseMs: 300,
  });

  await client.connect(cx);
  await flush();

  await assert.rejects(client.request("prompt", { text: "yo" }), /websockets disconnected/);
  // Must be disconnected immediately, not stuck at connected=true!
  assert.equal(client.connected, false);
  assert.equal(sock1.isClosed, true);
  assert.equal(disconnects.length, 1);
  assert.equal(disconnects[0].reason, "websockets disconnected");
  assert.equal(statuses.at(-1).status, "disconnected");
  assert.equal(statuses.at(-1).reason, "websockets disconnected");

  // Read loop wakes up and schedules reconnect even though sock1.read() never rejected.
  await flush();
  const reconnTimer = activeTimers(cx, "after").find((t) => t.ms === 300);
  assert.ok(reconnTimer, "expected reconnect timer after write failure");
  await runTimer(reconnTimer, cx);
  await flush();
  assert.equal(connectCount, 2);
  assert.equal(client.connected, true);

  await client.close();
});

test("EOF (null read) disconnects cleanly instead of looping and reconnects", async () => {
  let connectCount = 0;
  let sock1;
  testState.connectImpl = async () => {
    connectCount += 1;
    if (connectCount === 1) {
      sock1 = createMockSocket();
      return sock1;
    }
    return createMockSocket();
  };

  const disconnects = [];
  const cx = createFakeCx();
  const client = new DaemonClient({
    onDisconnect: (info) => disconnects.push(info),
    heartbeatIntervalMs: 0,
  });

  await client.connect(cx);
  await flush();

  sock1.pushRaw(null);
  await flush();

  assert.equal(client.connected, false);
  assert.equal(disconnects.length, 1);
  assert.equal(disconnects[0].reason, "WebSocket closed");
  assert.equal(activeTimers(cx, "after").length, 1);

  await client.close();
});

test("exponential backoff caps at backoffMaxMs and resets on successful open", async () => {
  let shouldFail = true;
  testState.connectImpl = async () => {
    if (shouldFail) throw new Error("daemon offline");
    return createMockSocket();
  };
  testState.execImpl = async () => ({ code: 1, stdout: "", stderr: "fail" });

  const delays = [];
  const cx = createFakeCx();
  const client = new DaemonClient({
    onReconnectScheduled: (info) => delays.push(info.nextRetryMs),
    heartbeatIntervalMs: 0,
    backoffBaseMs: 300,
    backoffMaxMs: 8000,
    backoffMaxAttempt: 6,
  });

  await client.connect(cx);
  for (let i = 0; i < 7; i++) {
    const t = activeTimers(cx, "after")[0];
    assert.ok(t);
    await runTimer(t, cx);
    await flush();
  }
  assert.deepEqual(delays, [300, 600, 1200, 2400, 4800, 8000, 8000, 8000]);

  // Now recover; retryAttempt resets to 0.
  shouldFail = false;
  const recoveryTimer = activeTimers(cx, "after")[0];
  await runTimer(recoveryTimer, cx);
  await flush();
  assert.equal(client.connected, true);
  assert.equal(client.retryAttempt, 0);

  // Drop again; backoff restarts at 300ms.
  delays.length = 0;
  client.socket.fail(new Error("dropped"));
  await flush();
  assert.deepEqual(delays, [300]);

  await client.close();
});

test("connect timeout rejects hung WebSocket.connect and closes late socket", async () => {
  let lateSocket;
  let resolveConnect;
  testState.connectImpl = () =>
    new Promise((resolve) => {
      resolveConnect = resolve;
    });
  testState.execImpl = async () => ({ code: 1, stdout: "", stderr: "no launch" });

  const statuses = [];
  const cx = createFakeCx();
  const client = new DaemonClient({
    onStatus: (status, reason) => statuses.push({ status, reason }),
    connectTimeoutMs: 250,
    heartbeatIntervalMs: 0,
  });

  const p = client.connect(cx);
  await flush();
  const timeoutTimer = activeTimers(cx, "after").find((t) => t.ms === 250);
  assert.ok(timeoutTimer, "expected connect timeout timer");
  await runTimer(timeoutTimer, cx);
  const ok = await p;
  assert.equal(ok, false);
  assert.match(statuses.at(-1).reason, /timed out/i);

  // Late socket should be closed automatically rather than leaked.
  lateSocket = createMockSocket();
  resolveConnect(lateSocket);
  await flush();
  assert.equal(lateSocket.isClosed, true);

  await client.close();
});

test("request timeout rejects hung non-heartbeat request via per-request timer", async () => {
  const sock = createMockSocket({
    onWrite(raw, s) {
      const msg = JSON.parse(raw);
      if (msg.type === "ping") {
        s.pushJson({ type: "response", id: msg.id, ok: true, data: { ts: Date.now() } });
      }
      // Intentionally ignore "slow_op" so it expires.
    },
  });
  testState.connectImpl = async () => sock;

  const cx = createFakeCx();
  const client = new DaemonClient({
    heartbeatIntervalMs: 1000,
    heartbeatTimeoutMs: 500,
    requestTimeoutMs: 250,
  });

  await client.connect(cx);
  await flush();

  const slowPromise = client.request("slow_op", {});
  const reqTimer = activeTimers(cx, "after").find((t) => t.ms === 250);
  assert.ok(reqTimer, "expected per-request timeout timer");
  await runTimer(reqTimer, cx);
  await assert.rejects(slowPromise, /timed out: slow_op/);
  assert.equal(client.connected, true);

  await client.close();
});

test("close() disposes cleanly without reconnect or extra status callbacks", async () => {
  const sock = createMockSocket();
  testState.connectImpl = async () => sock;

  const statuses = [];
  const cx = createFakeCx();
  const client = new DaemonClient({
    onStatus: (status) => statuses.push(status),
    heartbeatIntervalMs: 1000,
  });

  await client.connect(cx);
  await flush();
  const pending = client.request("prompt", { text: "x" });
  const beforeCloseCount = statuses.length;

  await client.close();
  await assert.rejects(pending, /Client closed/);
  await flush();

  assert.equal(sock.isClosed, true);
  assert.equal(statuses.length, beforeCloseCount);
  assert.equal(activeTimers(cx, "after").length, 0);
  assert.equal(activeTimers(cx, "every").length, 0);
});

test("daemon relaunch retries after cooldown instead of latching forever", async () => {
  let execCalls = 0;
  testState.connectImpl = async () => {
    throw new Error("stale port");
  };
  testState.execImpl = async () => {
    execCalls += 1;
    return { code: 1, stdout: "", stderr: "transient failure" };
  };

  const cx = createFakeCx();
  const client = new DaemonClient({
    heartbeatIntervalMs: 0,
    backoffBaseMs: 50,
    daemonRelaunchCooldownMs: 30,
  });

  await client.connect(cx);
  assert.equal(execCalls, 1);

  // Immediately retrying within cooldown does not relaunch again.
  await runTimer(activeTimers(cx, "after")[0], cx);
  await flush();
  assert.equal(execCalls, 1);

  // After cooldown elapses, reconnect attempts relaunch again.
  await new Promise((r) => setTimeout(r, 45));
  await runTimer(activeTimers(cx, "after")[0], cx);
  await flush();
  assert.equal(execCalls, 2);

  await client.close();
});

test("planned daemon reloading frame triggers fast reloading reconnect phase", async () => {
  let connectCount = 0;
  let sock1;
  let sock2;
  testState.connectImpl = async () => {
    connectCount += 1;
    if (connectCount === 1) {
      sock1 = createMockSocket();
      return sock1;
    }
    sock2 = createMockSocket();
    return sock2;
  };

  const disconnects = [];
  const reconnects = [];
  const cx = createFakeCx();
  const client = new DaemonClient({
    onDisconnect: (info) => disconnects.push(info),
    onReconnect: (info) => reconnects.push(info),
    heartbeatIntervalMs: 0,
    backoffBaseMs: 1000,
    backoffMaxMs: 8000,
  });

  await client.connect(cx);
  sock1.pushJson({ type: "reloading", reason: "Daemon reloaded", retryAfterMs: 120, generation: 2 });
  sock1.pushRaw(null);
  await flush();

  assert.equal(disconnects.length, 1);
  assert.equal(disconnects[0].phase, "reloading");
  assert.equal(disconnects[0].nextRetryMs, 120);
  const timers = activeTimers(cx, "after");
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 120);

  await runTimer(timers[0], cx);
  await flush();

  assert.equal(client.connected, true);
  assert.equal(client.phase, "connected");
  assert.equal(reconnects.length, 1);

  await client.close();
});
