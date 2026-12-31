import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startDaemon } from "../src/daemon.mjs";
import { createMobileToken } from "../src/mobile-tokens.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const launcherPath = path.resolve(__dirname, "..", "launcher.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    const responses = new Map();
    let reqSeq = 0;
    let closeInfo = null;
    const closeWaiters = [];

    ws.addEventListener("close", (ev) => {
      closeInfo = { code: ev.code, reason: ev.reason };
      while (closeWaiters.length > 0) closeWaiters.shift()(closeInfo);
    });

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      messages.push(msg);
      if (msg.type === "hello") {
        resolve({
          ws,
          hello: msg,
          messages,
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
          waitForClose(timeoutMs = 5000) {
            if (closeInfo) return Promise.resolve(closeInfo);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => rej(new Error("Timed out waiting for WS close")), timeoutMs);
              closeWaiters.push((info) => {
                clearTimeout(timer);
                res(info);
              });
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
      }
    });
    ws.addEventListener("error", (err) => reject(err));
  });
}

function createFakeAdapterFactory(harness, { record, sessionFile = null, failResume = false } = {}) {
  let seq = 0;
  return (ctx) => {
    const instanceId = `${harness}-inst-${++seq}`;
    const adapter = {
      instanceId,
      id: ctx.id,
      cwd: ctx.cwd,
      options: ctx.options,
      config: ctx.config,
      onEvent: ctx.onEvent,
      onFileEdited: ctx.onFileEdited,
      closed: false,
      started: false,
      nativeSessionId: ctx.options.conversationId || `native-${harness}-${seq}`,
      sessionName: ctx.options.name || null,
      async start() {
        record.starts.push({
          instanceId,
          id: ctx.id,
          harness,
          options: structuredClone(ctx.options),
        });
        if (failResume && (ctx.options.conversationId || ctx.options.sessionFile)) {
          throw new Error("Empty session not persisted on backend");
        }
        adapter.started = true;
        adapter.onEvent({
          type: "session_ready",
          nativeSessionId: adapter.nativeSessionId,
          sessionFile: harness === "pi" ? ctx.options.sessionFile || sessionFile : null,
          sessionName: adapter.sessionName,
          model: { id: ctx.options.model || "test-model", provider: harness, ref: `${harness}/${ctx.options.model || "test-model"}` },
          thinkingLevel: ctx.options.thinkingLevel || ctx.options.effort || "medium",
          availableModels: [{ id: "test-model", name: "Test Model", provider: harness }],
          availableThinkingLevels: ["low", "medium", "high"],
          commands: [{ name: "help", description: "Help" }],
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        });
      },
      async prompt(text) {
        record.prompts.push({ instanceId, id: ctx.id, text });
        adapter.onEvent({ type: "user_message", messageId: `u-${Date.now()}`, text });
        adapter.onEvent({ type: "turn_started" });
        adapter.onEvent({ type: "text_delta", messageId: `a-${Date.now()}`, delta: `echo:${text}` });
        adapter.onEvent({
          type: "message_end",
          role: "assistant",
          text: `echo:${text}`,
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.01 },
        });
        adapter.onEvent({ type: "turn_completed" });
        return { ok: true };
      },
      async abort() {
        return { ok: true };
      },
      async close() {
        adapter.closed = true;
        record.closes.push({ instanceId, id: ctx.id, harness });
      },
    };
    record.instances.set(instanceId, adapter);
    return adapter;
  };
}

test("hot reload preserves idle sessions, seq, timeline, mobile v2 sync, and blocks mobile /reload", async () => {
  const dir = makeTempDir("kelpie-hotreload-");
  const piSessionFile = path.join(dir, "pi-session.jsonl");
  fs.writeFileSync(piSessionFile, '{"type":"session"}\n', "utf8");

  const record = { starts: [], closes: [], prompts: [], instances: new Map() };
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    coalesceMs: 0,
    adapterFactories: {
      pi: createFakeAdapterFactory("pi", { record, sessionFile: piSessionFile }),
      agy: createFakeAdapterFactory("agy", { record }),
      opencode: createFakeAdapterFactory("opencode", { record }),
    },
  });

  try {
    const mobileTok = createMobileToken({
      filePath: daemon.config.mobileTokensFile,
      label: "test-phone",
    });

    // Mobile tokens cannot invoke POST /reload.
    const mobReloadRes = await fetch(`${daemon.state.httpUrl}/reload`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mobileTok.token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(mobReloadRes.status, 403);

    const piSess = await daemon.registry.createSession({
      harness: "pi",
      cwd: dir,
      name: "Pi Main",
      space: "sp-1",
      spaceName: "Kelpie",
      model: "claude-4",
      thinkingLevel: "high",
    });
    await daemon.registry.runAction(piSess.id, "prompt", { text: "hello pi" });

    const agySess = await daemon.registry.createSession({
      harness: "agy",
      cwd: dir,
      name: "Agy Helper",
      isSubagent: true,
      parent: piSess.id,
      space: "sp-1",
      spaceName: "Kelpie",
    });
    await daemon.registry.runAction(agySess.id, "prompt", { text: "subtask" });

    const prePiSnap = daemon.registry.getSnapshot(piSess.id);
    const preSeq = prePiSnap.seq;
    const preItemCount = prePiSnap.timeline.length;
    assert.ok(preSeq > 0);
    assert.ok(preItemCount >= 2);
    assert.equal(prePiSnap.session.usage.totalTokens, 150);

    const desktopWs = await connectWs(`${daemon.state.wsUrl}?token=${encodeURIComponent(daemon.state.token)}`);
    await desktopWs.send("subscribe", { sessionId: piSess.id });

    const mobileWs = await connectWs(
      `${daemon.state.wsUrl}?token=${encodeURIComponent(mobileTok.token)}&client=mobile&v=2`
    );
    const initBefore = await mobileWs.send("sync_init", {
      mode: "foreground",
      focused: piSess.id,
      cursors: {},
    });
    assert.equal(initBefore.sync[piSess.id].seq, preSeq);

    const desktopCloseP = desktopWs.waitForClose();
    const mobileCloseP = mobileWs.waitForClose();

    const reloadRes = await fetch(`${daemon.state.httpUrl}/reload`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ waitForRestore: true }),
    });
    assert.equal(reloadRes.status, 200);
    const reloadBody = await reloadRes.json();
    assert.equal(reloadBody.ok, true);
    assert.equal(reloadBody.mode, "hot");
    assert.equal(reloadBody.generation, 1);
    assert.equal(reloadBody.sessions.total, 2);
    assert.equal(reloadBody.sessions.reopened, 2);
    assert.equal(reloadBody.sessions.adopted, 0);
    assert.equal(reloadBody.sessions.failed, 0);

    const [desktopClose, mobileClose] = await Promise.all([desktopCloseP, mobileCloseP]);
    assert.equal(desktopClose.code, 1012);
    assert.equal(mobileClose.code, 1012);
    assert.ok(desktopWs.messages.some((m) => m.type === "reloading"));
    assert.ok(mobileWs.messages.some((m) => m.type === "reloading"));
    // Crucially, NO session_closed event was emitted during reload.
    assert.equal(
      desktopWs.messages.some((m) => m.type === "event" && m.event?.type === "session_closed"),
      false
    );
    assert.equal(
      mobileWs.messages.some(
        (m) => m.type === "sync_batch" && Array.isArray(m.ops) && m.ops.some((o) => o.t === "sx")
      ),
      false
    );

    // Old adapters were closed, and new adapters were started with resume pointers.
    assert.equal(record.closes.length, 2);
    const piRestarts = record.starts.filter((s) => s.id === piSess.id);
    assert.equal(piRestarts.length, 2);
    assert.equal(piRestarts[1].options.sessionFile, piSessionFile);
    assert.equal(piRestarts[1].options.thinkingLevel, "high");

    const agyRestarts = record.starts.filter((s) => s.id === agySess.id);
    assert.equal(agyRestarts.length, 2);
    assert.ok(agyRestarts[1].options.conversationId);

    // Reconnect desktop with deltaOnly: true and verify seq monotonicity + preserved timeline & usage.
    const desktopWs2 = await connectWs(`${daemon.state.wsUrl}?token=${encodeURIComponent(daemon.state.token)}`);
    assert.equal(desktopWs2.hello.reloadGeneration, 1);
    const resub = await desktopWs2.send("subscribe", {
      sessionId: piSess.id,
      sinceSeq: preSeq,
      deltaOnly: true,
    });
    assert.equal(resub.mode, "delta");
    assert.ok(resub.seq >= preSeq);
    assert.equal(resub.session.sessionName, "Pi Main");
    assert.equal(resub.session.space, "sp-1");
    assert.equal(resub.session.spaceName, "Kelpie");
    assert.equal(resub.session.usage.totalTokens, 150);

    // Reconnect mobile v2 with pre-reload cursor and verify delta/up_to_date sync without pruning.
    const mobileWs2 = await connectWs(
      `${daemon.state.wsUrl}?token=${encodeURIComponent(mobileTok.token)}&client=mobile&v=2`
    );
    const initAfter = await mobileWs2.send("sync_init", {
      mode: "foreground",
      focused: piSess.id,
      cursors: { [piSess.id]: preSeq },
    });
    assert.ok(
      initAfter.sync[piSess.id].mode === "up_to_date" || initAfter.sync[piSess.id].mode === "delta"
    );
    assert.ok(initAfter.sync[piSess.id].seq >= preSeq);

    // Prompting the reopened session hits the NEW adapter instance cleanly.
    await desktopWs2.send("prompt", { sessionId: piSess.id, text: "after reload" });
    assert.equal(record.prompts.at(-1).instanceId, "pi-inst-2");
    assert.equal(record.prompts.at(-1).text, "after reload");

    const postSnap = daemon.registry.getSnapshot(piSess.id);
    assert.ok(postSnap.timeline.length > preItemCount);
    assert.ok(postSnap.seq > preSeq);

    await desktopWs2.close();
    await mobileWs2.close();
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("hot reload adopts busy/caller sessions live without killing them and recycles after idle", async () => {
  const dir = makeTempDir("kelpie-hotreload-busy-");
  const record = { starts: [], closes: [], prompts: [], instances: new Map() };
  let liveAdapter = null;

  const busyFactory = (ctx) => {
    const adapter = createFakeAdapterFactory("agy", { record })(ctx);
    const origStart = adapter.start.bind(adapter);
    adapter.start = async () => {
      liveAdapter = adapter;
      return origStart();
    };
    adapter.prompt = async (text) => {
      record.prompts.push({ instanceId: adapter.instanceId, id: ctx.id, text });
      adapter.onEvent({ type: "user_message", messageId: "u-busy", text });
      adapter.onEvent({ type: "turn_started" });
      adapter.onEvent({ type: "text_delta", messageId: "a-busy", delta: "working..." });
      return { ok: true };
    };
    return adapter;
  };

  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    coalesceMs: 0,
    adapterFactories: {
      agy: busyFactory,
    },
  });

  try {
    const sess = await daemon.registry.createSession({ harness: "agy", cwd: dir, name: "Caller" });
    await daemon.registry.runAction(sess.id, "prompt", { text: "edit and reload" });
    const preSeq = daemon.registry.getSnapshot(sess.id).seq;
    const firstAdapter = liveAdapter;

    // Reload while session is streaming AND marked as callerSessionId.
    const reloadRes = await daemon.reload({ callerSessionId: sess.id, waitForRestore: true });
    assert.equal(reloadRes.sessions.adopted, 1);
    assert.equal(reloadRes.sessions.reopened, 0);
    assert.equal(firstAdapter.closed, false);

    // Connect a WS client to the NEW generation and verify live tokens from the adopted adapter arrive!
    const ws = await connectWs(`${daemon.state.wsUrl}?token=${encodeURIComponent(daemon.state.token)}`);
    const sub = await ws.send("subscribe", { sessionId: sess.id, sinceSeq: preSeq, deltaOnly: true });
    assert.equal(sub.mode, "delta");
    assert.equal(sub.session.streaming, true);

    firstAdapter.onEvent({ type: "text_delta", messageId: "a-busy", delta: " still alive!" });
    firstAdapter.onEvent({
      type: "message_end",
      role: "assistant",
      messageId: "a-busy",
      text: "working... still alive!",
    });
    firstAdapter.onEvent({ type: "turn_completed" });

    // Wait briefly for deferred idle adapter recycle (150ms timer + start).
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !firstAdapter.closed) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(firstAdapter.closed, true);
    assert.equal(record.starts.length, 2);

    const finalSnap = daemon.registry.getSnapshot(sess.id);
    assert.ok(finalSnap.timeline.some((it) => it.role === "assistant" && it.text.includes("still alive!")));
    assert.ok(finalSnap.seq > preSeq);

    await ws.close();
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpoint-and-restart preserves sessions, token, seq, timeline, and handles 0-turn fallback", async () => {
  const dir = makeTempDir("kelpie-checkpoint-");
  const record1 = { starts: [], closes: [], prompts: [], instances: new Map() };
  const daemon1 = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    coalesceMs: 0,
    adapterFactories: {
      agy: createFakeAdapterFactory("agy", { record: record1 }),
      opencode: createFakeAdapterFactory("opencode", { record: record1 }),
    },
  });

  const savedToken = daemon1.state.token;
  const s1 = await daemon1.registry.createSession({
    harness: "agy",
    cwd: dir,
    name: "Persisted Chat",
    space: "sp-main",
    spaceName: "Main",
  });
  await daemon1.registry.runAction(s1.id, "prompt", { text: "remember me" });

  // 0-turn session whose resume will fail once on daemon2 and fall back cleanly.
  const s2 = await daemon1.registry.createSession({
    harness: "opencode",
    cwd: dir,
    name: "Fresh Empty",
    space: "sp-main",
  });

  const preSeq1 = daemon1.registry.getSnapshot(s1.id).seq;
  const ws = await connectWs(`${daemon1.state.wsUrl}?token=${encodeURIComponent(savedToken)}`);
  const closeP = ws.waitForClose();

  await daemon1.shutdown({ preserveSessions: true, reason: "Daemon restarting" });
  const closeInfo = await closeP;
  assert.equal(closeInfo.code, 1012);
  assert.ok(ws.messages.some((m) => m.type === "reloading"));
  assert.equal(
    ws.messages.some((m) => m.type === "event" && m.event?.type === "session_closed"),
    false
  );

  const checkpointPath = path.join(dir, "sessions-checkpoint.json");
  assert.equal(fs.existsSync(checkpointPath), true);

  const record2 = { starts: [], closes: [], prompts: [], instances: new Map() };
  const daemon2 = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    coalesceMs: 0,
    adapterFactories: {
      agy: createFakeAdapterFactory("agy", { record: record2 }),
      opencode: createFakeAdapterFactory("opencode", { record: record2, failResume: true }),
    },
  });

  try {
    // Checkpoint file consumed and desktop token preserved seamlessly.
    assert.equal(fs.existsSync(checkpointPath), false);
    assert.equal(daemon2.state.token, savedToken);
    assert.equal(daemon2.restoredSessionsCount, 2);

    // Sessions exist IMMEDIATELY after startDaemon resolves.
    const listed = daemon2.registry.listSessions();
    assert.equal(listed.length, 2);
    assert.ok(listed.some((s) => s.id === s1.id));
    assert.ok(listed.some((s) => s.id === s2.id));

    await daemon2.initialRestorePromise;

    const restored1 = daemon2.registry.getSnapshot(s1.id);
    assert.ok(restored1.seq >= preSeq1);
    assert.equal(restored1.session.sessionName, "Persisted Chat");
    assert.equal(restored1.session.space, "sp-main");
    assert.equal(restored1.session.spaceName, "Main");
    assert.ok(restored1.timeline.some((it) => it.role === "assistant" && it.text === "echo:remember me"));

    // 0-turn session fell back to fresh start without conversationId after first attempt failed.
    const opStarts = record2.starts.filter((s) => s.id === s2.id);
    assert.equal(opStarts.length, 2);
    assert.ok(opStarts[0].options.conversationId);
    assert.equal(opStarts[1].options.conversationId, undefined);

    // Both restored sessions accept new prompts cleanly.
    await daemon2.registry.runAction(s1.id, "prompt", { text: "round 2" });
    await daemon2.registry.runAction(s2.id, "prompt", { text: "first turn" });
    assert.equal(record2.prompts.length, 2);
  } finally {
    await daemon2.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("launcher.mjs --reload and --restart work end-to-end against an isolated detached daemon", async () => {
  const dir = makeTempDir("kelpie-launcher-reload-");
  const env = {
    ...process.env,
    AGENT_DAEMON_DATA_DIR: dir,
    AGENT_DAEMON_PORT: "0",
  };
  delete env.AGENT_SESSION_ID;

  const runLauncher = (args, extraEnv = {}) =>
    spawnSync(process.execPath, [launcherPath, ...args], {
      env: { ...env, ...extraEnv },
      encoding: "utf8",
      windowsHide: true,
      timeout: 20000,
    });

  try {
    const startRes = runLauncher([]);
    assert.equal(startRes.status, 0, startRes.stderr || startRes.stdout);
    const started = JSON.parse(startRes.stdout);
    assert.ok(Number.isInteger(started.pid) && started.pid > 0);

    const statusRes = runLauncher(["--status"]);
    assert.equal(statusRes.status, 0);
    const status = JSON.parse(statusRes.stdout);
    assert.equal(status.supportsHotReload, true);
    assert.equal(status.reloadGeneration, 0);

    // Hot reload keeps the same PID and bumps reloadGeneration.
    const reloadRes = runLauncher(["--reload"]);
    assert.equal(reloadRes.status, 0, reloadRes.stderr || reloadRes.stdout);
    const reloaded = JSON.parse(reloadRes.stdout);
    assert.equal(reloaded.ok, true);
    assert.equal(reloaded.mode, "hot");
    assert.equal(reloaded.pid, started.pid);
    assert.equal(reloaded.generation, 1);

    // Full checkpoint-restart spawns a new PID while preserving token.
    const restartRes = runLauncher(["--restart"]);
    assert.equal(restartRes.status, 0, restartRes.stderr || restartRes.stdout);
    const restarted = JSON.parse(restartRes.stdout);
    assert.equal(restarted.ok, true);
    assert.equal(restarted.mode, "restart");
    assert.notEqual(restarted.pid, started.pid);
    assert.equal(restarted.token, started.token);
    assert.equal(restarted.preservedSessions, true);
  } finally {
    runLauncher(["--stop"]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
