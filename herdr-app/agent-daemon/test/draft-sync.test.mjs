import assert from "node:assert/strict";
import test from "node:test";
import { createDaemonServer } from "../src/server.mjs";
import { SessionRegistry } from "../src/registry.mjs";
import { compactSummary } from "../src/mobile-sync.mjs";

function createFakeAdapterFactory() {
  const adapters = new Map();
  const factory = ({ id, onEvent }) => {
    const adapter = {
      id,
      onEvent,
      async start() {
        onEvent({
          type: "session_ready",
          sessionName: "Draft Test",
          model: { id: "gemini-4-neon", name: "Gemini Neon", provider: "agy" },
          thinkingLevel: "high",
          availableThinkingLevels: ["low", "medium", "high", "xhigh"],
          capabilities: {
            streamsThinking: true,
            supportsSteer: true,
            supportsFollowUp: false,
            supportsModelSwitch: true,
            supportsEffortCycle: true,
          },
        });
      },
      async prompt(text) {
        onEvent({ type: "user_message", messageId: `u_${Date.now()}`, text });
        return { started: true };
      },
      async steer(text) {
        onEvent({ type: "user_message", messageId: `s_${Date.now()}`, text, delivery: "steer" });
        return { steered: true };
      },
      async abort() {
        return { aborted: true };
      },
      async newSession() {
        onEvent({ type: "session_reset", history: [] });
        return { reset: true };
      },
      async switchSession(target) {
        onEvent({ type: "session_reset", history: [], sessionFile: target || null });
        return { switched: true, target };
      },
      async close() {},
    };
    adapters.set(id, adapter);
    return adapter;
  };
  return { factory, adapters };
}

function createWsClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    const responses = new Map();
    const waiters = [];
    let seq = 0;

    const flushWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        const hit = messages.find(w.pred);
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
          messages,
          send(type, payload = {}, timeoutMs = 10000) {
            const id = `req_${++seq}`;
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                responses.delete(id);
                rej(new Error(`WS request timed out: ${type}`));
              }, timeoutMs);
              responses.set(id, { resolve: res, reject: rej, timer });
              ws.send(JSON.stringify({ id, type, ...payload }));
            });
          },
          waitForMessage(pred, timeoutMs = 5000) {
            const existing = messages.find(pred);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                const idx = waiters.findIndex((w) => w.timer === timer);
                if (idx !== -1) waiters.splice(idx, 1);
                rej(new Error(`Timed out waiting for message. Seen: ${messages.map((m) => m.type).join(",")}`));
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
      messages.push(msg);
      flushWaiters();
    });
    ws.addEventListener("error", reject);
  });
}

test("cross-device draft sync: WS set_draft, HTTP POST /sessions/:id/draft, snapshots, mobile v2, auto-clear on prompt, and hot-reload preservation", async (t) => {
  const { factory } = createFakeAdapterFactory();
  const config = {
    daemonVersion: "0.2.0-test",
    protocolVersion: 1,
    coalesceMs: 0,
    allowTailscale: false,
    allowedHosts: [],
    allowedTailscaleUsers: [],
    wsPingIntervalMs: 0,
    wsAuthCheckIntervalMs: 0,
  };
  const registry = new SessionRegistry(config);
  registry.registerAdapter("agy", factory);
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

  await registry.createSession({ id: "sess_draft", harness: "agy", cwd: "C:/repo" });

  const desktop = await createWsClient(`ws://127.0.0.1:${port}/ws?token=tok`);
  const mobile = await createWsClient(`ws://127.0.0.1:${port}/ws?token=tok&client=mobile&v=2`);
  t.after(async () => {
    await desktop.close();
    await mobile.close();
  });

  const subSnap = await desktop.send("subscribe", { sessionId: "sess_draft" });
  assert.equal(subSnap.draft, null);

  await mobile.send("sync_init", { mode: "foreground", focused: "sess_draft", tail: 10, syncLimit: 10, cursors: {} });

  // 1. Desktop sets draft -> mobile v2 and desktop receive draft_updated
  const setRes = await desktop.send("set_draft", {
    sessionId: "sess_draft",
    text: "Hello from desktop",
    clientId: "desktop_1",
    updatedAt: 2000,
  });
  assert.equal(setRes.draft.text, "Hello from desktop");
  assert.equal(setRes.draft.sourceClientId, "desktop_1");

  const mobileDraftMsg = await mobile.waitForMessage(
    (m) => m.type === "draft_updated" && m.sessionId === "sess_draft" && m.text === "Hello from desktop"
  );
  assert.equal(mobileDraftMsg.sourceClientId, "desktop_1");
  assert.equal(mobileDraftMsg.updatedAt, 2000);

  // 2. Out-of-order stale update from same client is ignored
  const staleRes = await desktop.send("set_draft", {
    sessionId: "sess_draft",
    text: "Stale text",
    clientId: "desktop_1",
    updatedAt: 1500,
  });
  assert.equal(staleRes.ignored, true);
  assert.equal(staleRes.draft.text, "Hello from desktop");

  // 3. Snapshot and mobile sync_init include persisted draft (and model display name `mn`)
  const snapWithDraft = await desktop.send("get_snapshot", { sessionId: "sess_draft" });
  assert.equal(snapWithDraft.draft.text, "Hello from desktop");
  assert.equal(snapWithDraft.session.draft.text, "Hello from desktop");

  const syncInitWithDraft = await mobile.send("sync_init", {
    mode: "foreground",
    focused: "sess_draft",
    tail: 10,
    syncLimit: 10,
    cursors: {},
  });
  const compactSess = syncInitWithDraft.sessions.find((s) => s.id === "sess_draft");
  assert.equal(compactSess.dr.text, "Hello from desktop");
  assert.equal(compactSess.m, "gemini-4-neon");
  assert.equal(compactSess.mn, "Gemini Neon");
  assert.equal(compactSummary(snapWithDraft.session).dr.text, "Hello from desktop");

  // 4. HTTP POST /sessions/:id/draft updates draft and broadcasts
  desktop.messages.length = 0;
  const httpRes = await fetch(`http://127.0.0.1:${port}/sessions/sess_draft/draft`, {
    method: "POST",
    headers: {
      Authorization: "Bearer tok",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: "Edited from mobile HTTP", clientId: "mobile_1", updatedAt: 2500 }),
  });
  assert.equal(httpRes.status, 200);
  const httpJson = await httpRes.json();
  assert.equal(httpJson.ok, true);
  assert.equal(httpJson.data.draft.text, "Edited from mobile HTTP");

  const desktopGotHttpDraft = await desktop.waitForMessage(
    (m) => m.type === "draft_updated" && m.text === "Edited from mobile HTTP"
  );
  assert.equal(desktopGotHttpDraft.sourceClientId, "mobile_1");

  // 5. Hot-reload / checkpoint preserves draft
  const entry = registry.getSession("sess_draft");
  const checkpoint = registry.exportSessionCheckpoint(entry);
  assert.equal(checkpoint.timeline.meta.draft.text, "Edited from mobile HTTP");
  const registry2 = new SessionRegistry(config);
  registry2.registerAdapter("agy", factory);
  const restored = registry2.restoreSessionFromCheckpoint(checkpoint);
  assert.equal(restored.timeline.meta.draft.text, "Edited from mobile HTTP");
  await restored.restorePromise;
  await registry2.closeAll();

  // 6. Submitting a prompt automatically clears draft and broadcasts clear with reason=submit and monotonic rev
  desktop.messages.length = 0;
  mobile.messages.length = 0;
  await mobile.send("prompt", { sessionId: "sess_draft", text: "Final message", clientId: "mobile_1" });
  const clearedDesktop = await desktop.waitForMessage(
    (m) => m.type === "draft_updated" && m.sessionId === "sess_draft" && m.text === ""
  );
  assert.equal(clearedDesktop.text, "");
  assert.equal(clearedDesktop.reason, "submit");
  assert.equal(clearedDesktop.sourceClientId, "mobile_1");
  assert.ok(Number.isInteger(clearedDesktop.rev) && clearedDesktop.rev > setRes.draftRev);
  const snapAfterSubmit = await desktop.send("get_snapshot", { sessionId: "sess_draft" });
  assert.equal(snapAfterSubmit.draft, null);
  assert.equal(snapAfterSubmit.draftRev, clearedDesktop.rev);
  assert.equal(snapAfterSubmit.draftState.text, "");
  assert.equal(snapAfterSubmit.draftState.reason, "submit");
  assert.equal(snapAfterSubmit.draftState.rev, clearedDesktop.rev);
});

test("draft tombstones, baseRev optimistic concurrency, submit without prior server draft, session_reset, and checkpoint tombstone preservation", async (t) => {
  const { factory } = createFakeAdapterFactory();
  const config = {
    daemonVersion: "0.2.0-test",
    protocolVersion: 1,
    coalesceMs: 0,
    allowTailscale: false,
    allowedHosts: [],
    allowedTailscaleUsers: [],
    wsPingIntervalMs: 0,
    wsAuthCheckIntervalMs: 0,
  };
  const registry = new SessionRegistry(config);
  registry.registerAdapter("agy", factory);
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

  await registry.createSession({ id: "sess_tomb", harness: "agy", cwd: "C:/repo" });
  const desktop = await createWsClient(`ws://127.0.0.1:${port}/ws?token=tok`);
  const mobile = await createWsClient(`ws://127.0.0.1:${port}/ws?token=tok&client=mobile&v=2`);
  t.after(async () => {
    await desktop.close();
    await mobile.close();
  });

  await desktop.send("subscribe", { sessionId: "sess_tomb" });
  await mobile.send("sync_init", { mode: "foreground", focused: "sess_tomb", tail: 10, syncLimit: 10, cursors: {} });

  // 1. Submit when server had NO prior draft still bumps draftRev and broadcasts reason=submit
  desktop.messages.length = 0;
  await mobile.send("prompt", { sessionId: "sess_tomb", text: "Quick send", clientId: "mobile_1" });
  const submitClear = await desktop.waitForMessage(
    (m) => m.type === "draft_updated" && m.sessionId === "sess_tomb" && m.reason === "submit"
  );
  assert.equal(submitClear.rev, 1);
  assert.equal(submitClear.text, "");
  assert.equal(submitClear.sourceClientId, "mobile_1");

  // 2. Stale set_draft carrying baseRev=0 (even with future phone/PC clock!) is rejected after rev=1 submit
  const staleAfterSubmit = await desktop.send("set_draft", {
    sessionId: "sess_tomb",
    text: "Stale pre-submit draft A",
    clientId: "desktop_1",
    baseRev: 0,
    updatedAt: Date.now() + 60_000,
  });
  assert.equal(staleAfterSubmit.ignored, true);
  assert.equal(staleAfterSubmit.draft, null);
  assert.equal(staleAfterSubmit.draftRev, 1);
  assert.equal(staleAfterSubmit.draftState.reason, "submit");

  // 3. Brand-new typing AFTER observing rev=1 succeeds with baseRev=1 -> rev=2
  const freshDraft = await desktop.send("set_draft", {
    sessionId: "sess_tomb",
    text: "Fresh prompt A",
    clientId: "desktop_1",
    baseRev: 1,
    updatedAt: 5000,
  });
  assert.equal(freshDraft.ignored, undefined);
  assert.equal(freshDraft.draftRev, 2);
  assert.equal(freshDraft.draft.text, "Fresh prompt A");
  assert.equal(freshDraft.draft.rev, 2);
  assert.equal(freshDraft.draft.reason, "edit");

  // 4. Phone submits A+B -> rev=3 tombstone preserved in sync_init, sync_mode, get_snapshot, AND hot-reload checkpoint
  desktop.messages.length = 0;
  await mobile.send("prompt", { sessionId: "sess_tomb", text: "Fresh prompt A+B", clientId: "mobile_1" });
  const submitClear2 = await desktop.waitForMessage(
    (m) => m.type === "draft_updated" && m.sessionId === "sess_tomb" && m.rev === 3
  );
  assert.equal(submitClear2.reason, "submit");
  assert.equal(submitClear2.text, "");

  const syncInit = await mobile.send("sync_init", { mode: "foreground", focused: "sess_tomb", tail: 10, syncLimit: 10, cursors: {} });
  const compactSess = syncInit.sessions.find((s) => s.id === "sess_tomb");
  assert.equal(compactSess.dr, undefined);
  assert.deepEqual(
    { text: compactSess.ds.text, rev: compactSess.ds.rev, reason: compactSess.ds.reason, sourceClientId: compactSess.ds.sourceClientId },
    { text: "", rev: 3, reason: "submit", sourceClientId: "mobile_1" }
  );

  // sync_mode without cursor/forceTail still returns session with ds tombstone on foreground resume
  const fgMode = await mobile.send("sync_mode", { mode: "foreground", focused: "sess_tomb" });
  assert.equal(fgMode.session.dr, undefined);
  assert.equal(fgMode.session.ds.rev, 3);
  assert.equal(fgMode.session.ds.reason, "submit");

  // Hot-reload checkpoint preserves empty cleared tombstone
  const entry = registry.getSession("sess_tomb");
  const checkpoint = registry.exportSessionCheckpoint(entry);
  assert.equal(checkpoint.timeline.meta.draft, null);
  assert.equal(checkpoint.timeline.meta.draftRev, 3);
  assert.equal(checkpoint.timeline.meta.draftState.reason, "submit");

  const registry2 = new SessionRegistry(config);
  registry2.registerAdapter("agy", factory);
  const restored = registry2.restoreSessionFromCheckpoint(checkpoint);
  await restored.restorePromise;
  assert.equal(restored.timeline.meta.draft, null);
  assert.equal(restored.timeline.meta.draftRev, 3);
  assert.equal(restored.timeline.meta.draftState.reason, "submit");
  assert.equal(restored.timeline.meta.draftState.sourceClientId, "mobile_1");
  await registry2.closeAll();

  // 5. Explicit clear bumps rev with reason=clear, and new_session / switch_session bumps rev with reason=reset
  await desktop.send("set_draft", { sessionId: "sess_tomb", text: "Temp", clientId: "desktop_1", baseRev: 3 });
  const cleared = await desktop.send("set_draft", { sessionId: "sess_tomb", text: "", clientId: "desktop_1", baseRev: 4 });
  assert.equal(cleared.draft, null);
  assert.equal(cleared.draftRev, 5);
  assert.equal(cleared.draftState.reason, "clear");

  desktop.messages.length = 0;
  await mobile.send("new_session", { sessionId: "sess_tomb", clientId: "mobile_1" });
  const resetClear = await desktop.waitForMessage(
    (m) => m.type === "draft_updated" && m.sessionId === "sess_tomb" && m.reason === "reset"
  );
  assert.equal(resetClear.rev, 6);
  assert.equal(resetClear.text, "");

  desktop.messages.length = 0;
  await mobile.send("switch_session", { sessionId: "sess_tomb", sessionPath: "/tmp/other.jsonl", clientId: "mobile_1" });
  const switchClear = await desktop.waitForMessage(
    (m) => m.type === "draft_updated" && m.sessionId === "sess_tomb" && m.rev === 7 && m.reason === "reset"
  );
  assert.equal(switchClear.text, "");
});
