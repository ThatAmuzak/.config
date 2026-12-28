import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildChildEnv } from "../src/adapters/process-utils.mjs";
import { flattenPiTree } from "../src/adapters/pi-rpc.mjs";
import { loadConfig } from "../src/config.mjs";
import { startDaemon } from "../src/daemon.mjs";
import { SessionTimeline } from "../src/timeline.mjs";
import { buildFlatRows, parseMarkdownSegments } from "../../mods/kelpie/format.js";
import {
  buildTimelineSearchIndex,
  detectComposerTrigger,
  filterTreeNodes,
  searchTimelineExact,
} from "../../mods/kelpie/pickers.js";
import { applyEvent, createTimelineState } from "../../mods/kelpie/timeline-state.js";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function wsConnectAndRequest(wsUrl, token, request) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error(`WS request timed out: ${request.type}`));
    }, 5000);
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id: "req-1", ...request }));
    });
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === "response" && msg.id === "req-1") {
        clearTimeout(timer);
        ws.close();
        resolve(msg);
      }
    });
    ws.addEventListener("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

test("buildChildEnv strips HC_TERMINAL_ID and all AGENT_DAEMON_* variables", () => {
  const prevDaemonVar = process.env.AGENT_DAEMON_MOBILE_TOKENS_FILE;
  const prevHcVar = process.env.HC_TERMINAL_ID;
  process.env.AGENT_DAEMON_MOBILE_TOKENS_FILE = "/leaked/mobile-tokens.json";
  process.env.HC_TERMINAL_ID = "t_parent_99";
  try {
    const childEnv = buildChildEnv({ env: { CUSTOM_FLAG: "1" } }, { parent: "p_1" }, "sess_1");
    assert.equal(childEnv.CUSTOM_FLAG, "1");
    assert.equal(childEnv.AGENT_SESSION_ID, "sess_1");
    assert.equal(childEnv.AGENT_PARENT_ID, "p_1");
    assert.equal(childEnv.HC_TERMINAL_ID, undefined);
    for (const k of Object.keys(childEnv)) {
      assert.equal(k.startsWith("AGENT_DAEMON_"), false, `leaked env var: ${k}`);
    }
  } finally {
    if (prevDaemonVar === undefined) delete process.env.AGENT_DAEMON_MOBILE_TOKENS_FILE;
    else process.env.AGENT_DAEMON_MOBILE_TOKENS_FILE = prevDaemonVar;
    if (prevHcVar === undefined) delete process.env.HC_TERMINAL_ID;
    else process.env.HC_TERMINAL_ID = prevHcVar;
  }
});

test("loadConfig reads allowedHosts, allowTailscale, wsPingIntervalMs, and coalesceMs from config.json", () => {
  const dir = makeTempDir("kelpie-cfg-");
  try {
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        coalesceMs: 50,
        wsPingIntervalMs: 12000,
        allowedHosts: ["custom.ts.net", "devbox.local"],
        allowTailscale: false,
      }),
      "utf8"
    );
    const cfg = loadConfig({ AGENT_DAEMON_DATA_DIR: dir });
    assert.equal(cfg.coalesceMs, 50);
    assert.equal(cfg.wsPingIntervalMs, 12000);
    assert.deepEqual(cfg.allowedHosts, ["custom.ts.net", "devbox.local"]);
    assert.equal(cfg.allowTailscale, false);

    // Explicit env overrides win over config.json.
    const envCfg = loadConfig({
      AGENT_DAEMON_DATA_DIR: dir,
      AGENT_DAEMON_COALESCE_MS: "16",
      AGENT_DAEMON_WS_PING_MS: "20000",
      AGENT_DAEMON_ALLOW_TAILSCALE: "1",
    });
    assert.equal(envCfg.coalesceMs, 16);
    assert.equal(envCfg.wsPingIntervalMs, 20000);
    assert.equal(envCfg.allowTailscale, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("startDaemon isolates derived paths when dataDir is overridden despite ambient AGENT_DAEMON_* env", async () => {
  const dir = makeTempDir("kelpie-daemon-env-");
  const prevTokens = process.env.AGENT_DAEMON_MOBILE_TOKENS_FILE;
  const prevMedia = process.env.AGENT_DAEMON_MEDIA_CACHE_DIR;
  process.env.AGENT_DAEMON_MOBILE_TOKENS_FILE = path.join(os.tmpdir(), "should-not-be-used-tokens.json");
  process.env.AGENT_DAEMON_MEDIA_CACHE_DIR = path.join(os.tmpdir(), "should-not-be-used-media");

  let daemon;
  try {
    daemon = await startDaemon({ embedded: true, dataDir: dir, port: 0 });
    assert.equal(daemon.config.mobileTokensFile, path.join(dir, "mobile-tokens.json"));
    assert.equal(daemon.config.mediaCacheDir, path.join(dir, "media-cache"));
  } finally {
    if (daemon) await daemon.shutdown();
    if (prevTokens === undefined) delete process.env.AGENT_DAEMON_MOBILE_TOKENS_FILE;
    else process.env.AGENT_DAEMON_MOBILE_TOKENS_FILE = prevTokens;
    if (prevMedia === undefined) delete process.env.AGENT_DAEMON_MEDIA_CACHE_DIR;
    else process.env.AGENT_DAEMON_MEDIA_CACHE_DIR = prevMedia;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SessionTimeline clears streaming and finalizes active assistant on mid-turn fatal error", () => {
  const tl = new SessionTimeline({ id: "s1", harness: "pi", cwd: "/repo" });
  tl.apply({ type: "turn_started" });
  tl.apply({ type: "text_delta", messageId: "a1", delta: "Working on it..." });
  assert.equal(tl.meta.streaming, true);
  assert.equal(tl.items[0].done, false);

  tl.apply({ type: "error", message: "Adapter crashed", fatal: true });
  assert.equal(tl.meta.streaming, false);
  assert.equal(tl.meta.status, "error");
  assert.equal(tl.items[0].done, true);
  assert.equal(tl.items[1].role, "error");
});

test("WS stat_files and set_space RPCs operate end-to-end", async () => {
  const dir = makeTempDir("kelpie-ws-rpc-");
  const sampleFile = path.join(dir, "hello.txt");
  fs.writeFileSync(sampleFile, "hello", "utf8");

  let daemon;
  try {
    daemon = await startDaemon({ embedded: true, dataDir: dir, port: 0 });
    const statRes = await wsConnectAndRequest(daemon.state.wsUrl, daemon.state.token, {
      type: "stat_files",
      paths: [sampleFile, path.join(dir, "missing.txt"), dir],
    });
    assert.equal(statRes.ok, true);
    const results = statRes.data.results;
    assert.equal(results[sampleFile].exists, true);
    assert.equal(results[sampleFile].isFile, true);
    assert.equal(results[path.join(dir, "missing.txt")].exists, false);
    assert.equal(results[dir].exists, true);
    assert.equal(results[dir].isFile, false);

    // Unknown session returns clean error for set_space
    const spaceRes = await wsConnectAndRequest(daemon.state.wsUrl, daemon.state.token, {
      type: "set_space",
      sessionId: "sess_nonexistent",
      space: "sp_1",
    });
    assert.equal(spaceRes.ok, false);
  } finally {
    if (daemon) await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("hc-spawn --dry-run keeps leading slash command at byte 0 for agy harness", () => {
  const hcSpawnPath = path.join(os.homedir(), ".config", "pi", "bin", "hc-spawn.mjs");
  if (!fs.existsSync(hcSpawnPath)) return;
  const stdout = execFileSync(
    process.execPath,
    [
      hcSpawnPath,
      "--harness",
      "agy",
      "--template",
      "reviewer",
      "--name",
      "dryrun-agy-slash",
      "--parent",
      "t_parent_1",
      "--space",
      "sp_test",
      "--dry-run",
      "/skill:test inspect changes",
    ],
    { encoding: "utf8" }
  );
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.sessionOptions.harness, "agy");
  assert.equal(parsed.sessionOptions.space, "sp_test");
  assert.ok(
    parsed.first_message.text.startsWith("/skill:test inspect changes"),
    `Expected leading slash command at byte 0, got: ${parsed.first_message.text.slice(0, 80)}`
  );
});

test("buildFlatRows rowCache reuses completed item rows and invalidates on mutation or toggle", () => {
  const st = createTimelineState();
  applyEvent(st, { type: "user_message", seq: 1, messageId: "u1", text: "Hello" });
  applyEvent(st, { type: "thinking_delta", seq: 2, messageId: "a1", delta: "Deep thought" });
  applyEvent(st, { type: "text_delta", seq: 3, messageId: "a1", delta: "Answer text" });
  applyEvent(st, { type: "message_end", seq: 4, role: "assistant", messageId: "a1" });
  applyEvent(st, {
    type: "tool_done",
    seq: 5,
    toolCallId: "t1",
    toolName: "bash",
    output: "l1\nl2\nl3\nl4\nl5",
  });

  const rowCache = new WeakMap();
  const collapsedCot = new Set();
  const expandedTools = new Set();
  const baseOpts = {
    cwd: "C:/repo",
    homeDir: "C:/Users/test",
    widthPx: 800,
    rowCache,
    collapsedCot,
    expandedTools,
    fileExistsVersion: 1,
    mediaVersion: 1,
  };

  const rows1 = buildFlatRows(st.items, baseOpts);
  const userRow1 = rows1.find((r) => r.key === "user:u1");
  const mdRow1 = rows1.find((r) => r.kind === "md");
  const toolRow1 = rows1.find((r) => r.key === "tool-hdr:t1");

  // Streaming a new item must reuse exact object identity for completed items.
  applyEvent(st, { type: "text_delta", seq: 6, messageId: "a2", delta: "streaming" });
  const rows2 = buildFlatRows(st.items, { ...baseOpts, sessionStreaming: true });
  assert.strictEqual(rows2.find((r) => r.key === "user:u1"), userRow1);
  assert.strictEqual(rows2.find((r) => r.key === mdRow1.key), mdRow1);
  assert.strictEqual(rows2.find((r) => r.key === "tool-hdr:t1"), toolRow1);

  // Toggling tool expansion invalidates only that tool while keeping user/assistant cached.
  expandedTools.add("t1");
  const rows3 = buildFlatRows(st.items, { ...baseOpts, sessionStreaming: true });
  assert.strictEqual(rows3.find((r) => r.key === "user:u1"), userRow1);
  assert.strictEqual(rows3.find((r) => r.key === mdRow1.key), mdRow1);
  assert.notStrictEqual(rows3.find((r) => r.key === "tool-hdr:t1"), toolRow1);
  assert.equal(rows3.find((r) => r.key === "tool-hdr:t1").expanded, true);

  // Toggling CoT invalidates that assistant item.
  collapsedCot.add("a1:0");
  const rows4 = buildFlatRows(st.items, { ...baseOpts, sessionStreaming: true });
  assert.equal(rows4.find((r) => r.key === "cot-hdr:a1:0").collapsed, true);
  assert.equal(rows4.some((r) => r.kind === "cot-line" && r.cotId === "a1:0"), false);

  // Bumping fileExistsVersion invalidates assistant markdown rows cleanly.
  const rows5 = buildFlatRows(st.items, { ...baseOpts, fileExistsVersion: 2 });
  assert.notStrictEqual(rows5.find((r) => r.key === mdRow1.key), mdRow1);
});

test("parseMarkdownSegments closes indented fenced code blocks and dedents body", () => {
  const md = [
    "2. **Or**, run this in a shell:",
    "   ```powershell",
    "   node launcher.mjs --stop",
    "   node launcher.mjs",
    "   ```",
    "",
    "Which way would you like to go?",
  ].join("\n");

  const segs = parseMarkdownSegments(md);
  assert.equal(segs.length, 3);
  assert.equal(segs[0].type, "md");
  assert.equal(segs[0].text, "2. **Or**, run this in a shell:");
  assert.equal(segs[1].type, "code");
  assert.equal(segs[1].lang, "powershell");
  assert.equal(segs[1].streaming, false);
  assert.equal(segs[1].code, "node launcher.mjs --stop\nnode launcher.mjs");
  assert.equal(segs[2].type, "md");
  assert.equal(segs[2].text, "Which way would you like to go?");

  const quoted = [
    "> Note:",
    "> ```powershell",
    "> node launcher.mjs --stop",
    "> ```",
    "After quote.",
  ].join("\n");
  const qSegs = parseMarkdownSegments(quoted);
  assert.equal(qSegs.length, 3);
  assert.equal(qSegs[0].type, "md");
  assert.equal(qSegs[1].type, "code");
  assert.equal(qSegs[1].lang, "powershell");
  assert.equal(qSegs[1].code, "node launcher.mjs --stop");
  assert.equal(qSegs[2].type, "md");
  assert.equal(qSegs[2].text, "After quote.");
});

test("closeSession cascade-closes child subagents and /health reports codeMtime", async () => {
  const dir = makeTempDir("kelpie-cascade-");
  const closedIds = [];
  const fakeAdapter = ({ id }) => ({
    async start() {},
    async close() {
      closedIds.push(id);
    },
  });

  let daemon;
  try {
    daemon = await startDaemon({
      embedded: true,
      dataDir: dir,
      port: 0,
      adapterFactories: { pi: fakeAdapter, agy: fakeAdapter },
    });

    const healthRes = await fetch(`${daemon.state.httpUrl}/health`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.ok(Number.isInteger(health.codeMtime) && health.codeMtime > 0);

    const parent = await daemon.registry.createSession({ harness: "agy", cwd: dir });
    const child = await daemon.registry.createSession({
      harness: "pi",
      cwd: dir,
      isSubagent: true,
      parent: parent.id,
      name: "sub-1",
    });
    const grandchild = await daemon.registry.createSession({
      harness: "pi",
      cwd: dir,
      isSubagent: true,
      parent: child.id,
      name: "sub-2",
    });

    assert.equal(daemon.registry.listSessions().length, 3);
    await daemon.registry.closeSession(parent.id);
    assert.equal(daemon.registry.listSessions().length, 0);
    assert.ok(closedIds.includes(parent.id));
    assert.ok(closedIds.includes(child.id));
    assert.ok(closedIds.includes(grandchild.id));
  } finally {
    if (daemon) await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildFlatRows consolidates multiline CoT and code blocks into single rows for 60fps scrolling", () => {
  const st = createTimelineState();
  const thinking = Array.from({ length: 40 }, (_, i) => `thought line ${i}`).join("\n");
  const code = Array.from({ length: 80 }, (_, i) => `const x${i} = ${i};`).join("\n");
  applyEvent(st, { type: "thinking_delta", seq: 1, messageId: "a1", contentIndex: 0, delta: thinking });
  applyEvent(st, { type: "text_delta", seq: 2, messageId: "a1", contentIndex: 1, delta: `\`\`\`js\n${code}\n\`\`\`` });
  applyEvent(st, { type: "message_end", seq: 3, role: "assistant", messageId: "a1" });

  const rows = buildFlatRows(st.items, { cwd: "C:/repo", homeDir: "C:/Users/test", widthPx: 800 });
  const cotRows = rows.filter((r) => r.kind === "cot-line");
  const codeRows = rows.filter((r) => r.kind === "code-line");
  assert.equal(cotRows.length, 1);
  assert.equal(codeRows.length, 1);
  assert.ok(cotRows[0].text.includes("thought line 39"));
  assert.ok(codeRows[0].text.includes("const x79 = 79;"));
});

test("searchTimelineExact finds smart-case exact matches rapidly and detectComposerTrigger recognizes /search", () => {
  const trigger = detectComposerTrigger("/search buttery smooth", 22);
  assert.equal(trigger?.kind, "search-inline");
  assert.equal(trigger?.query, "buttery smooth");

  const rows = [];
  for (let i = 0; i < 600; i++) {
    rows.push({
      key: `md:${i}`,
      kind: "md",
      text: i === 42
        ? "First sentence.\nThis line has Buttery Smooth scrolling!\nThird sentence."
        : i === 400
          ? "Another mention of buttery smooth performance on battery."
          : `Filler paragraph number ${i} with ordinary prose.`,
    });
  }

  const idx = buildTimelineSearchIndex(rows);
  assert.strictEqual(buildTimelineSearchIndex(rows), idx);

  const lowerHits = searchTimelineExact(idx, "buttery smooth");
  assert.equal(lowerHits.length, 2);
  assert.equal(lowerHits[0].rowIndex, 42);
  assert.equal(lowerHits[0].match, "Buttery Smooth");
  assert.equal(lowerHits[1].rowIndex, 400);

  // Smart-case: uppercase query enforces exact case.
  const caseHits = searchTimelineExact(idx, "Buttery Smooth");
  assert.equal(caseHits.length, 1);
  assert.equal(caseHits[0].rowIndex, 42);
});

test("flattenPiTree prioritizes active branch, builds connectors, and filterTreeNodes filters cleanly", () => {
  const tree = [
    {
      entry: {
        id: "e1",
        parentId: null,
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "Root question" }] },
      },
      children: [
        {
          entry: {
            id: "e2",
            parentId: "e1",
            type: "message",
            message: { role: "assistant", content: [{ type: "text", text: "Branch A reply" }] },
          },
          label: "alt-approach",
          children: [],
        },
        {
          entry: {
            id: "e3",
            parentId: "e1",
            type: "message",
            message: { role: "assistant", content: [{ type: "text", text: "Branch B active reply" }] },
          },
          children: [],
        },
      ],
    },
  ];

  const flat = flattenPiTree(tree, "e3");
  assert.equal(flat.length, 3);
  assert.equal(flat[0].id, "e1");
  assert.equal(flat[0].isActivePath, true);
  // Active branch (e3) should be ordered before non-active sibling (e2).
  assert.equal(flat[1].id, "e3");
  assert.equal(flat[1].isLeaf, true);
  assert.equal(flat[1].prefix, "├─ ");
  assert.equal(flat[2].id, "e2");
  assert.equal(flat[2].label, "alt-approach");
  assert.equal(flat[2].prefix, "└─ ");

  const userOnly = filterTreeNodes(flat, "", "user");
  assert.deepEqual(userOnly.map((n) => n.id), ["e1", "e3"]); // user + current leaf

  const labeledOnly = filterTreeNodes(flat, "", "labeled");
  assert.deepEqual(labeledOnly.map((n) => n.id), ["e3", "e2"]); // leaf + labeled

  const searched = filterTreeNodes(flat, "Branch A", "default");
  assert.deepEqual(searched.map((n) => n.id), ["e2"]);
});

test("WS get_tree and navigate_tree RPCs dispatch through registry end-to-end", async () => {
  const dir = makeTempDir("kelpie-tree-rpc-");
  const navigated = [];
  const fakeAdapter = () => ({
    async start() {},
    async close() {},
    async getTree() {
      return { leafId: "e2", nodes: [{ id: "e1", role: "user", preview: "Hi", isLeaf: false }] };
    },
    async navigateTree(targetId) {
      navigated.push(targetId);
      return { cancelled: false, leafId: targetId, editorText: "Hi" };
    },
  });

  let daemon;
  try {
    daemon = await startDaemon({
      embedded: true,
      dataDir: dir,
      port: 0,
      adapterFactories: { pi: fakeAdapter, agy: fakeAdapter },
    });
    const sess = await daemon.registry.createSession({ harness: "pi", cwd: dir });
    const treeRes = await wsConnectAndRequest(daemon.state.wsUrl, daemon.state.token, {
      type: "get_tree",
      sessionId: sess.id,
    });
    assert.equal(treeRes.ok, true);
    assert.equal(treeRes.data.leafId, "e2");
    assert.equal(treeRes.data.nodes.length, 1);

    const navRes = await wsConnectAndRequest(daemon.state.wsUrl, daemon.state.token, {
      type: "navigate_tree",
      sessionId: sess.id,
      targetId: "e1",
    });
    assert.equal(navRes.ok, true);
    assert.equal(navRes.data.editorText, "Hi");
    assert.deepEqual(navigated, ["e1"]);
  } finally {
    if (daemon) await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
