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

  // 6. Submitting a prompt automatically clears draft and broadcasts clear
  desktop.messages.length = 0;
  mobile.messages.length = 0;
  await mobile.send("prompt", { sessionId: "sess_draft", text: "Final message", clientId: "mobile_1" });
  const clearedDesktop = await desktop.waitForMessage(
    (m) => m.type === "draft_updated" && m.sessionId === "sess_draft" && m.text === ""
  );
  assert.equal(clearedDesktop.text, "");
  const snapAfterSubmit = await desktop.send("get_snapshot", { sessionId: "sess_draft" });
  assert.equal(snapAfterSubmit.draft, null);
});
