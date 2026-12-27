import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startDaemon } from "../src/daemon.mjs";
import {
  clampConversationLimit,
  discoverStartupContext,
  fuzzyFilter,
  fuzzyScore,
  listPiConversations,
  listWorkspaceFiles,
  readModelsStoreFallback,
} from "../src/discovery.mjs";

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
    let reqSeq = 0;

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === "hello") {
        resolve({
          ws,
          events,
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
      }
    });
    ws.addEventListener("error", (err) => reject(err));
  });
}

function createStubAdapter({ harness, models = [], conversations = [] }) {
  return (ctx) => ({
    async start() {
      ctx.onEvent({
        type: "session_ready",
        capabilities: {
          streamsThinking: true,
          supportsSteer: harness === "pi",
          supportsFollowUp: harness === "pi",
          reportsCost: harness === "pi",
          reportsCacheHit: true,
          reportsTps: harness === "pi",
          reportsContextWindow: true,
          nativeDiffs: true,
          supportsModelSwitch: true,
          supportsEffortCycle: true,
        },
        nativeSessionId: `${harness}-native-1`,
        model: models[0] ?? null,
        thinkingLevel: "medium",
        availableModels: models,
        availableThinkingLevels: ["low", "medium", "high"],
        commands: [{ name: "status", description: "Show status", source: "extension" }],
      });
    },
    async prompt() {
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
    async setModel(provider, modelId) {
      const m = models.find((x) => x.id === modelId && (!provider || x.provider === provider)) ?? {
        id: modelId,
        provider: provider || harness,
        ref: `${provider || harness}/${modelId}`,
      };
      ctx.onEvent({ type: "state_update", model: m });
      return m;
    },
    async cycleModel() {
      return { model: models[0] ?? null };
    },
    async getModels() {
      return { models };
    },
    async setThinkingLevel(level) {
      ctx.onEvent({ type: "state_update", thinkingLevel: level });
      return { level };
    },
    async cycleThinkingLevel() {
      ctx.onEvent({ type: "state_update", thinkingLevel: "high" });
      return { level: "high" };
    },
    async getCommands() {
      return { commands: [] };
    },
    async getState() {
      return { model: models[0] ?? null, thinkingLevel: "medium" };
    },
    async getStats() {
      return { usage: {} };
    },
    async respondToRequest(requestId) {
      ctx.onEvent({ type: "request_resolved", requestId });
      return { resolved: true, requestId };
    },
    async switchSession() {
      return { cancelled: false };
    },
    async newSession() {
      ctx.onEvent({ type: "session_reset", nativeSessionId: `${harness}-native-2` });
      return { cancelled: false };
    },
    async setSessionName() {
      return { ok: true };
    },
    async listConversations(_cwd, limit) {
      if (Number.isInteger(limit)) {
        return conversations.slice(0, limit);
      }
      return conversations;
    },
    async close() {},
  });
}

test("fuzzyScore and fuzzyFilter rank prefix and boundary matches higher", () => {
  const items = ["src/other/file.js", "src/components/model-picker.js", "models.json", "README.md"];
  assert.ok(fuzzyScore("models.json", "mod") > fuzzyScore("src/other/file.js", "mod"));
  assert.equal(fuzzyScore("README.md", "zzz"), -1);
  const filtered = fuzzyFilter(items, "mp", (x) => x, 10);
  assert.equal(filtered[0], "src/components/model-picker.js");
});

test("readModelsStoreFallback reads provider/model entries", () => {
  const dir = makeTempDir("daemon-models-");
  try {
    fs.writeFileSync(
      path.join(dir, "models-store.json"),
      JSON.stringify({
        "demo-provider": {
          models: [
            { id: "fast-1", name: "Fast One", provider: "demo-provider", reasoning: true, contextWindow: 128000 },
          ],
        },
      }),
      "utf8"
    );
    const models = readModelsStoreFallback(dir);
    assert.equal(models.length, 1);
    assert.equal(models[0].ref, "demo-provider/fast-1");
    assert.equal(models[0].harness, "pi");
    assert.equal(models[0].contextWindow, 128000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("listPiConversations reads matching cwd JSONL summaries sorted newest first", () => {
  const piDir = makeTempDir("daemon-pi-conv-");
  const workCwd = makeTempDir("daemon-work-");
  const otherCwd = makeTempDir("daemon-other-");
  try {
    const encoded = `--${path.resolve(workCwd).replace(/[:\\/]/g, "-").replace(/-+$/, "")}--`;
    const encodedOther = `--${path.resolve(otherCwd).replace(/[:\\/]/g, "-").replace(/-+$/, "")}--`;
    const workSessDir = path.join(piDir, "sessions", encoded);
    const otherSessDir = path.join(piDir, "sessions", encodedOther);
    fs.mkdirSync(workSessDir, { recursive: true });
    fs.mkdirSync(otherSessDir, { recursive: true });

    const oldFile = path.join(workSessDir, "old.jsonl");
    const newFile = path.join(workSessDir, "new.jsonl");
    const otherFile = path.join(otherSessDir, "other.jsonl");

    fs.writeFileSync(
      oldFile,
      [
        JSON.stringify({ type: "session", id: "sess-old", timestamp: "2026-01-01T00:00:00Z", cwd: workCwd }),
        JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "First prompt old" }] } }),
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      newFile,
      [
        JSON.stringify({ type: "session", id: "sess-new", timestamp: "2026-01-02T00:00:00Z", cwd: workCwd }),
        JSON.stringify({ type: "session_info", name: "Renamed Session" }),
        JSON.stringify({ type: "message", message: { role: "user", content: "Ignored because renamed" } }),
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      otherFile,
      JSON.stringify({ type: "session", id: "sess-other", timestamp: "2026-01-03T00:00:00Z", cwd: otherCwd }),
      "utf8"
    );

    const now = new Date();
    fs.utimesSync(oldFile, new Date(now.getTime() - 60000), new Date(now.getTime() - 60000));
    fs.utimesSync(newFile, now, now);

    const list = listPiConversations({ piDir, cwd: workCwd, limit: 10 });
    assert.equal(list.length, 2);
    assert.equal(list[0].id, "sess-new");
    assert.equal(list[0].title, "Renamed Session");
    assert.equal(list[1].id, "sess-old");
    assert.equal(list[1].title, "First prompt old");
  } finally {
    fs.rmSync(piDir, { recursive: true, force: true });
    fs.rmSync(workCwd, { recursive: true, force: true });
    fs.rmSync(otherCwd, { recursive: true, force: true });
  }
});

test("listWorkspaceFiles scans cwd, skips node_modules/.git, and rejects invalid paths", async () => {
  const dir = makeTempDir("daemon-files-");
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "alpha.js"), "a");
    fs.writeFileSync(path.join(dir, "src", "model-picker.js"), "b");
    fs.writeFileSync(path.join(dir, "README.md"), "c");
    fs.writeFileSync(path.join(dir, "node_modules", "pkg", "hidden.js"), "d");
    fs.writeFileSync(path.join(dir, ".git", "config"), "e");

    const all = await listWorkspaceFiles({ cwd: dir, limit: 50 });
    assert.ok(all.files.includes("src/alpha.js"));
    assert.ok(all.files.includes("README.md"));
    assert.ok(!all.files.some((f) => f.includes("node_modules")));
    assert.ok(!all.files.some((f) => f.startsWith(".git/")));

    const filtered = await listWorkspaceFiles({ cwd: dir, query: "modpick", limit: 10 });
    assert.equal(filtered.files[0], "src/model-picker.js");

    await assert.rejects(() => listWorkspaceFiles({ cwd: path.join(dir, "does-not-exist") }), /Directory not found/);
    await assert.rejects(() => listWorkspaceFiles({ cwd: path.join(dir, "README.md") }), /not a directory/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WS and HTTP discovery endpoints enforce auth and return merged models, conversations, and files", async () => {
  const dir = makeTempDir("daemon-disc-e2e-");
  const piDir = path.join(dir, "pi");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(path.join(piDir, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(workDir, "src", "index.js"), "export {};\n");

  const encoded = `--${path.resolve(workDir).replace(/[:\\/]/g, "-").replace(/-+$/, "")}--`;
  const sessDir = path.join(piDir, "sessions", encoded);
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessDir, "chat.jsonl"),
    [
      JSON.stringify({ type: "session", id: "pi-hist-1", timestamp: "2026-02-01T00:00:00Z", cwd: workDir }),
      JSON.stringify({ type: "message", message: { role: "user", content: "Hello history" } }),
    ].join("\n"),
    "utf8"
  );

  const daemon = await startDaemon({
    embedded: true,
    dataDir: path.join(dir, "data"),
    stateFile: path.join(dir, "data", "state.json"),
    lockFile: path.join(dir, "data", "daemon.lock"),
    fileEventsPath: path.join(dir, "data", "file-events.jsonl"),
    piDir,
    port: 0,
    coalesceMs: 10,
    adapterFactories: {
      pi: createStubAdapter({
        harness: "pi",
        models: [{ id: "m-pi", name: "Pi Model", provider: "demo", ref: "demo/m-pi" }],
      }),
      agy: createStubAdapter({
        harness: "agy",
        models: [{ id: "m-agy", name: "Agy Model", provider: "agy", ref: "agy/m-agy" }],
        conversations: [
          { id: "agy-hist-1", sessionId: "agy-hist-1", title: "Agy Past Chat", cwd: workDir, harness: "agy" },
          { id: "agy-hist-2", sessionId: "agy-hist-2", title: "Agy Older Chat", cwd: workDir, harness: "agy" },
        ],
      }),
    },
  });

  try {
    // Unauthenticated HTTP calls must fail with 401.
    for (const route of ["/models", "/conversations", `/files?cwd=${encodeURIComponent(workDir)}`]) {
      const res = await fetch(`${daemon.state.httpUrl}${route}`);
      assert.equal(res.status, 401, `Expected 401 for ${route}`);
    }

    const client = await createWsClient(withToken(daemon.state.wsUrl, daemon.state.token));
    const piSess = await client.send("create_session", { harness: "pi", cwd: workDir });
    const agySess = await client.send("create_session", { harness: "agy", cwd: workDir });

    const modelsRes = await client.send("list_models", { sessionId: piSess.session.id });
    assert.equal(modelsRes.activeHarness, "pi");
    assert.ok(modelsRes.models.some((m) => m.ref === "demo/m-pi" && m.harness === "pi"));
    assert.ok(modelsRes.models.some((m) => m.ref === "agy/m-agy" && m.harness === "agy"));

    const piConv = await client.send("list_conversations", { sessionId: piSess.session.id });
    assert.equal(piConv.harness, "pi");
    assert.equal(piConv.conversations.length, 1);
    assert.equal(piConv.conversations[0].title, "Hello history");

    const agyConv = await client.send("list_conversations", { sessionId: agySess.session.id, limit: 1 });
    assert.equal(agyConv.harness, "agy");
    assert.equal(agyConv.conversations.length, 1);
    assert.equal(agyConv.conversations[0].title, "Agy Past Chat");

    const agyConvAll = await client.send("list_conversations", { sessionId: agySess.session.id, limit: 999 });
    assert.equal(agyConvAll.conversations.length, 2);

    const filesRes = await client.send("list_files", { sessionId: piSess.session.id, query: "idx" });
    assert.deepEqual(filesRes.files, ["src/index.js"]);

    // Verify authenticated HTTP endpoints mirror WS.
    const authHeaders = { Authorization: `Bearer ${daemon.state.token}` };
    const httpModels = await fetch(`${daemon.state.httpUrl}/models?sessionId=${encodeURIComponent(piSess.session.id)}`, {
      headers: authHeaders,
    }).then((r) => r.json());
    assert.equal(httpModels.ok, true);
    assert.equal(httpModels.models.length, 2);

    const httpFiles = await fetch(
      `${daemon.state.httpUrl}/files?cwd=${encodeURIComponent(workDir)}&query=index`,
      { headers: authHeaders }
    ).then((r) => r.json());
    assert.equal(httpFiles.ok, true);
    assert.deepEqual(httpFiles.files, ["src/index.js"]);

    const httpConv = await fetch(
      `${daemon.state.httpUrl}/conversations?sessionId=${encodeURIComponent(agySess.session.id)}&limit=1`,
      { headers: authHeaders }
    ).then((r) => r.json());
    assert.equal(httpConv.ok, true);
    assert.equal(httpConv.conversations.length, 1);
    assert.equal(httpConv.conversations[0].id, "agy-hist-1");

    await client.close();
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("clampConversationLimit enforces [1, 200] bounds with default 50", () => {
  assert.equal(clampConversationLimit(undefined), 50);
  assert.equal(clampConversationLimit(0), 50);
  assert.equal(clampConversationLimit(-5), 50);
  assert.equal(clampConversationLimit("abc"), 50);
  assert.equal(clampConversationLimit("12"), 12);
  assert.equal(clampConversationLimit(999), 200);
  assert.equal(clampConversationLimit(1), 1);
});

test("listPiConversations ignores symlinks escaping sessionsRoot", (t) => {
  const piDir = makeTempDir("daemon-pi-sym-");
  const outsideDir = makeTempDir("daemon-outside-");
  const workCwd = makeTempDir("daemon-sym-work-");
  try {
    const encoded = `--${path.resolve(workCwd).replace(/[:\\/]/g, "-").replace(/-+$/, "")}--`;
    const workSessDir = path.join(piDir, "sessions", encoded);
    fs.mkdirSync(workSessDir, { recursive: true });

    const outsideFile = path.join(outsideDir, "secret.jsonl");
    fs.writeFileSync(
      outsideFile,
      [
        JSON.stringify({ type: "session", id: "sess-escape", timestamp: "2026-02-01T00:00:00Z", cwd: workCwd }),
        JSON.stringify({ type: "message", message: { role: "user", content: "Should not be read" } }),
      ].join("\n"),
      "utf8"
    );

    const linkPath = path.join(workSessDir, "escape.jsonl");
    try {
      fs.symlinkSync(outsideFile, linkPath, "file");
    } catch (err) {
      if (err?.code === "EPERM" || err?.code === "EACCES") {
        t.skip("Symlink creation not permitted in this environment");
        return;
      }
      throw err;
    }

    const list = listPiConversations({ piDir, cwd: workCwd, limit: 10 });
    assert.equal(list.length, 0);
  } finally {
    fs.rmSync(piDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(workCwd, { recursive: true, force: true });
  }
});

test("discoverStartupContext collects context files, skills, and pi extensions", () => {
  const root = makeTempDir("daemon-startup-ctx-");
  const homeDir = path.join(root, "home");
  const piDir = path.join(homeDir, ".config", "pi");
  const repoDir = path.join(root, "repo");
  const workDir = path.join(repoDir, "sub");
  fs.mkdirSync(path.join(piDir, "skills", "global-skill"), { recursive: true });
  fs.mkdirSync(path.join(piDir, "extensions"), { recursive: true });
  fs.mkdirSync(path.join(workDir, ".pi", "skills", "ws-skill"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".agents", "skills", "repo-agent-skill"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".gemini", "skills", "repo-gem-skill"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".gemini", "skills", "gem-skill"), { recursive: true });

  fs.writeFileSync(path.join(piDir, "AGENTS.md"), "# global pi", "utf8");
  fs.writeFileSync(path.join(piDir, "skills", "global-skill", "SKILL.md"), "# g", "utf8");
  fs.writeFileSync(path.join(piDir, "extensions", "my-ext.ts"), "export default {}", "utf8");
  fs.writeFileSync(
    path.join(piDir, "settings.json"),
    JSON.stringify({
      packages: [
        "npm:pi-demo-pkg",
        { source: "npm:pi-obj-source" },
        { name: "pi-obj-name" },
        { path: "local/pi-obj-path" },
      ],
    }),
    "utf8"
  );
  fs.writeFileSync(path.join(repoDir, "AGENTS.md"), "# repo agents", "utf8");
  fs.writeFileSync(path.join(repoDir, ".agents", "skills", "repo-agent-skill", "SKILL.md"), "# ra", "utf8");
  fs.writeFileSync(path.join(repoDir, ".gemini", "skills", "repo-gem-skill", "SKILL.md"), "# rg", "utf8");
  fs.writeFileSync(path.join(workDir, "CLAUDE.md"), "# sub claude", "utf8");
  fs.writeFileSync(path.join(workDir, ".pi", "skills", "ws-skill", "SKILL.md"), "# w", "utf8");
  fs.writeFileSync(path.join(homeDir, ".gemini", "AGENTS.md"), "# global gemini", "utf8");
  fs.writeFileSync(path.join(homeDir, ".gemini", "skills", "gem-skill", "SKILL.md"), "# gem", "utf8");

  try {
    const piCtx = discoverStartupContext({
      harness: "pi",
      cwd: workDir,
      piDir,
      homeDir,
      commands: [{ name: "skill:cmd-skill", source: "skill" }],
    });
    assert.ok(piCtx.contextFiles.some((f) => f.scope === "global" && f.path.endsWith("/.config/pi/AGENTS.md")));
    assert.ok(piCtx.contextFiles.some((f) => f.path.endsWith("/repo/AGENTS.md")));
    assert.ok(piCtx.contextFiles.some((f) => f.label === "CLAUDE.md"));
    assert.deepEqual(
      piCtx.skills.map((s) => s.name),
      ["cmd-skill", "global-skill", "repo-agent-skill", "ws-skill"]
    );
    assert.deepEqual(
      piCtx.extensions.map((e) => e.name),
      ["local/pi-obj-path", "my-ext", "pi-demo-pkg", "pi-obj-name", "pi-obj-source"]
    );

    const agyCtx = discoverStartupContext({
      harness: "agy",
      cwd: workDir,
      piDir,
      homeDir,
      commands: [{ name: "goal", source: "native" }],
    });
    assert.ok(agyCtx.contextFiles.some((f) => f.scope === "global" && f.path.endsWith("/.gemini/AGENTS.md")));
    assert.ok(agyCtx.contextFiles.some((f) => f.path.endsWith("/repo/AGENTS.md")));
    assert.deepEqual(
      agyCtx.skills.map((s) => s.name),
      ["gem-skill", "goal", "repo-agent-skill", "repo-gem-skill"]
    );
    assert.deepEqual(agyCtx.extensions, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
