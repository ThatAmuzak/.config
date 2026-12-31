import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgyAcpAdapter } from "../src/adapters/agy-acp.mjs";
import { OpencodeAcpAdapter } from "../src/adapters/opencode-acp.mjs";
import { PiRpcAdapter, normalizeHistory } from "../src/adapters/pi-rpc.mjs";
import {
  extractMediaForToolRead,
  inferMediaKind,
  inferMimeType,
  isActiveReadTool,
  mergeMediaLists,
  resolveMediaKey,
} from "../src/media.mjs";
import { SessionTimeline, projectItemForMobile } from "../src/timeline.mjs";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQzwAEjFAMAA7BAwX7jX9cAAAAAElFTkSuQmCC",
  "base64"
);
const TINY_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="#123456"/></svg>',
  "utf8"
);
const TINY_MP4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00]);
const TINY_MP3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
const TINY_HEIC = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);

function makeFixtureDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kelpie-media-read-"));
  const cacheDir = path.join(dir, "cache");
  const files = {
    png: path.join(dir, "sample.png"),
    svg: path.join(dir, "diagram.svg"),
    heic: path.join(dir, "photo.heic"),
    mp4: path.join(dir, "clip.mp4"),
    mp3: path.join(dir, "audio.mp3"),
  };
  fs.writeFileSync(files.png, TINY_PNG);
  fs.writeFileSync(files.svg, TINY_SVG);
  fs.writeFileSync(files.heic, TINY_HEIC);
  fs.writeFileSync(files.mp4, TINY_MP4);
  fs.writeFileSync(files.mp3, TINY_MP3);
  return {
    dir,
    cacheDir,
    files,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function writeScript(dir, name, source) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source, "utf8");
  return file;
}

async function waitForEvent(events, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for event. Seen: ${events.map((e) => e.type).join(", ")}`);
}

test("media classification covers modern image, video, and audio extensions", () => {
  const imageExts = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".heic", ".heif", ".avif", ".ico", ".tif", ".tiff"];
  for (const ext of imageExts) {
    assert.equal(inferMediaKind("", `file${ext}`), "image", `image ext ${ext}`);
    assert.ok(inferMimeType("", `file${ext}`).startsWith("image/"), `image mime ${ext}`);
  }
  for (const ext of [".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v"]) {
    assert.equal(inferMediaKind("", `clip${ext}`), "video", `video ext ${ext}`);
  }
  for (const ext of [".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".flac"]) {
    assert.equal(inferMediaKind("", `track${ext}`), "audio", `audio ext ${ext}`);
  }
});

test("isActiveReadTool matches only active file-read tools, never shell or listing tools", () => {
  for (const name of ["read", "read_file", "READ_FILE", "view_file", "read_media", "read_image", "view_image", "open_file"]) {
    assert.equal(isActiveReadTool(name), true, name);
  }
  for (const name of ["bash", "powershell", "pwsh", "run_command", "shell", "terminal", "execute", "ls", "list_dir", "list_files", "find", "find_by_name", "glob", "grep", "grep_search", "search", "edit", "edit_file", "write", "write_file"]) {
    assert.equal(isActiveReadTool(name), false, name);
  }
});

test("extractMediaForToolRead resolves image (png/svg/heic), video, and audio reads and blocks shell/errors", () => {
  const fx = makeFixtureDir();
  try {
    const mediaCtx = { cacheDir: fx.cacheDir, appHome: fx.dir, cwd: fx.dir };

    const pngMedia = extractMediaForToolRead({ toolName: "read_file", filePath: fx.files.png, mediaCtx });
    assert.equal(pngMedia.length, 1);
    assert.equal(pngMedia[0].kind, "image");
    assert.equal(pngMedia[0].mimeType, "image/png");
    assert.equal(pngMedia[0].width, 2);
    assert.equal(pngMedia[0].height, 2);
    assert.ok(pngMedia[0].mediaUrl?.startsWith("/media/"));

    const svgMedia = extractMediaForToolRead({ toolName: "view_file", args: { Path: fx.files.svg }, mediaCtx });
    assert.equal(svgMedia.length, 1);
    assert.equal(svgMedia[0].kind, "image");
    assert.equal(svgMedia[0].mimeType, "image/svg+xml");
    assert.equal(svgMedia[0].width, 120);
    assert.equal(svgMedia[0].height, 80);

    const heicMedia = extractMediaForToolRead({ toolName: "read", filePath: "photo.heic", mediaCtx });
    assert.equal(heicMedia.length, 1);
    assert.equal(heicMedia[0].mimeType, "image/heic");

    const mp4Media = extractMediaForToolRead({ toolName: "read_file", filePath: fx.files.mp4, mediaCtx });
    assert.equal(mp4Media.length, 1);
    assert.equal(mp4Media[0].kind, "video");
    assert.equal(mp4Media[0].mimeType, "video/mp4");
    assert.ok(mp4Media[0].mediaUrl?.startsWith("/media/ref-"));
    const mp4Key = decodeURIComponent(mp4Media[0].mediaUrl.slice("/media/".length));
    assert.equal(resolveMediaKey(mp4Key, fx.cacheDir)?.mimeType, "video/mp4");

    const mp3Media = extractMediaForToolRead({ toolName: "read_file", filePath: fx.files.mp3, mediaCtx });
    assert.equal(mp3Media.length, 1);
    assert.equal(mp3Media[0].kind, "audio");
    assert.equal(mp3Media[0].mimeType, "audio/mpeg");

    // Negative cases: shell/listing tools and failed reads must not attach media.
    assert.deepEqual(extractMediaForToolRead({ toolName: "run_command", filePath: fx.files.png, mediaCtx }), []);
    assert.deepEqual(extractMediaForToolRead({ toolName: "bash", args: { command: `ls ${fx.files.png}` }, mediaCtx }), []);
    assert.deepEqual(extractMediaForToolRead({ toolName: "find_by_name", filePath: fx.files.svg, mediaCtx }), []);
    assert.deepEqual(extractMediaForToolRead({ toolName: "read_file", filePath: fx.files.png, isError: true, mediaCtx }), []);

    // Deduplication across repeated resolutions.
    assert.equal(mergeMediaLists(pngMedia, pngMedia).length, 1);
  } finally {
    fx.cleanup();
  }
});

test("timeline preserves media on tool_start and projectItemForMobile keeps media when output is stripped", () => {
  const tl = new SessionTimeline({ id: "s1", harness: "agy", cwd: "/tmp" });
  const sampleMedia = [{ kind: "image", path: "/tmp/a.png", mediaUrl: "/media/a.png", mimeType: "image/png", name: "a.png" }];
  tl.apply({
    type: "tool_start",
    toolCallId: "tc-1",
    toolName: "read_file",
    args: { Path: "/tmp/a.png" },
    filePath: "/tmp/a.png",
    media: sampleMedia,
  });
  assert.deepEqual(tl.items[0].media, sampleMedia);

  tl.apply({
    type: "tool_done",
    toolCallId: "tc-1",
    toolName: "read_file",
    output: "x".repeat(2000),
    media: sampleMedia,
  });
  const mobile = projectItemForMobile(tl.items[0]);
  assert.equal(mobile.output, undefined);
  assert.deepEqual(mobile.media, sampleMedia);
});

test("agy-acp emits media previews for active file reads (png/svg/mp4/mp3) on live + replay, never for run_command output", async () => {
  const fx = makeFixtureDir();
  const script = writeScript(
    fx.dir,
    "fake-agy.mjs",
    `import readline from "node:readline";
const files = ${JSON.stringify(fx.files)};
const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const emitReplay = () => {
  const updates = [
    { sessionUpdate: "tool_call", toolCallId: "r-png", name: "read_file", rawInput: { Path: files.png }, status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "r-png", status: "completed", rawOutput: "Read image" },
    { sessionUpdate: "tool_call", toolCallId: "r-svg", name: "tool", status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "r-svg", name: "view_file", rawInput: { Path: files.svg }, status: "completed", rawOutput: "<svg/>" },
    { sessionUpdate: "tool_call", toolCallId: "r-mp4", name: "read_file", rawInput: { Path: files.mp4 }, status: "completed" },
    { sessionUpdate: "tool_call", toolCallId: "r-mp3", name: "read_file", rawInput: { Path: files.mp3 }, status: "completed" },
    { sessionUpdate: "tool_call", toolCallId: "r-cmd", name: "run_command", rawInput: { CommandLine: "dir" }, status: "completed", rawOutput: files.png + "\\n" + files.svg + "\\n" + files.mp4 + "\\n" + files.mp3 },
  ];
  for (const update of updates) write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-1", update } });
};
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === "session/new") return write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-1" } });
  if (msg.method === "session/load") {
    emitReplay();
    return write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-1" } });
  }
  if (msg.method === "session/prompt") {
    const live = [
      { sessionUpdate: "tool_call", toolCallId: "l-png", name: "read_file", rawInput: { Path: files.png }, status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "l-png", status: "completed", rawOutput: "ok" },
      { sessionUpdate: "tool_call", toolCallId: "l-svg", name: "read_file", rawInput: { Path: files.svg }, status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "l-svg", status: "completed", rawOutput: "<svg/>" },
      { sessionUpdate: "tool_call", toolCallId: "l-mp4", name: "read_file", rawInput: { Path: files.mp4 }, status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "l-mp4", status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "l-mp3", name: "read_file", rawInput: { Path: files.mp3 }, status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "l-mp3", status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "l-cmd", name: "run_command", rawInput: { CommandLine: "ls" }, status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "l-cmd", status: "completed", rawOutput: files.png + "\\n" + files.mp4 },
    ];
    for (const update of live) write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-1", update } });
    return write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`
  );

  try {
    const liveEvents = [];
    const liveAdapter = new AgyAcpAdapter({
      id: "agy-live",
      cwd: fx.dir,
      config: { mediaCacheDir: fx.cacheDir, appHome: fx.dir },
      internal: { spawnCommand: process.execPath, spawnArgs: [script] },
      onEvent: (ev) => liveEvents.push(ev),
    });
    await liveAdapter.start();
    await liveAdapter.prompt("read media");
    await waitForEvent(liveEvents, (e) => e.type === "turn_completed");
    await liveAdapter.close();

    assert.equal(liveEvents.find((e) => e.type === "tool_start" && e.toolCallId === "l-png")?.media?.[0]?.mimeType, "image/png");
    assert.equal(liveEvents.find((e) => e.type === "tool_done" && e.toolCallId === "l-svg")?.media?.[0]?.mimeType, "image/svg+xml");
    assert.equal(liveEvents.find((e) => e.type === "tool_done" && e.toolCallId === "l-mp4")?.media?.[0]?.kind, "video");
    assert.equal(liveEvents.find((e) => e.type === "tool_done" && e.toolCallId === "l-mp3")?.media?.[0]?.kind, "audio");
    assert.equal(liveEvents.find((e) => e.type === "tool_done" && e.toolCallId === "l-cmd")?.media, undefined);

    const replayEvents = [];
    const replayAdapter = new AgyAcpAdapter({
      id: "agy-replay",
      cwd: fx.dir,
      config: { mediaCacheDir: fx.cacheDir, appHome: fx.dir },
      options: { resume: "agy-1" },
      internal: { spawnCommand: process.execPath, spawnArgs: [script] },
      onEvent: (ev) => replayEvents.push(ev),
    });
    await replayAdapter.start();
    await replayAdapter.close();

    const ready = replayEvents.find((e) => e.type === "session_ready");
    assert.equal(ready.history.find((i) => i.id === "r-png")?.media?.[0]?.mimeType, "image/png");
    assert.equal(ready.history.find((i) => i.id === "r-svg")?.media?.[0]?.mimeType, "image/svg+xml");
    assert.equal(ready.history.find((i) => i.id === "r-mp4")?.media?.[0]?.kind, "video");
    assert.equal(ready.history.find((i) => i.id === "r-mp3")?.media?.[0]?.kind, "audio");
    assert.equal(ready.history.find((i) => i.id === "r-cmd")?.media, undefined);
  } finally {
    fx.cleanup();
  }
});

test("opencode-acp emits media previews for active file reads (png/svg/mp4/mp3) on live + replay, never for bash output", async () => {
  const fx = makeFixtureDir();
  const script = writeScript(
    fx.dir,
    "fake-oc.mjs",
    `import readline from "node:readline";
const files = ${JSON.stringify(fx.files)};
const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const emit = (updates) => {
  for (const update of updates) write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "oc-1", update } });
};
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === "session/new") return write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "oc-1" } });
  if (msg.method === "session/load") {
    emit([
      { sessionUpdate: "tool_call", toolCallId: "oc-r-png", name: "read", rawInput: { filePath: files.png }, status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "oc-r-svg", name: "read_file", rawInput: { path: files.svg }, status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "oc-r-mp4", name: "read", rawInput: { filePath: files.mp4 }, status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "oc-r-mp3", name: "read", rawInput: { filePath: files.mp3 }, status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "oc-r-bash", name: "bash", rawInput: { command: "ls" }, status: "completed", rawOutput: files.png + "\\n" + files.mp3 },
    ]);
    return write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "oc-1" } });
  }
  if (msg.method === "session/prompt") {
    emit([
      { sessionUpdate: "tool_call", toolCallId: "oc-l-png", name: "read", rawInput: { filePath: files.png }, status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "oc-l-png", status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "oc-l-svg", name: "read", rawInput: { filePath: files.svg }, status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "oc-l-svg", status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "oc-l-mp4", name: "read", rawInput: { filePath: files.mp4 }, status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "oc-l-mp4", status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "oc-l-mp3", name: "read", rawInput: { filePath: files.mp3 }, status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "oc-l-mp3", status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "oc-l-bash", name: "bash", rawInput: { command: "rg png" }, status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "oc-l-bash", status: "completed", rawOutput: files.png + "\\n" + files.svg },
    ]);
    return write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`
  );

  try {
    const liveEvents = [];
    const liveAdapter = new OpencodeAcpAdapter({
      id: "oc-live",
      cwd: fx.dir,
      config: { mediaCacheDir: fx.cacheDir, appHome: fx.dir },
      internal: { spawnCommand: process.execPath, spawnArgs: [script] },
      onEvent: (ev) => liveEvents.push(ev),
    });
    await liveAdapter.start();
    await liveAdapter.prompt("read media");
    await waitForEvent(liveEvents, (e) => e.type === "turn_completed");
    await liveAdapter.close();

    assert.equal(liveEvents.find((e) => e.type === "tool_start" && e.toolCallId === "oc-l-png")?.media?.[0]?.mimeType, "image/png");
    assert.equal(liveEvents.find((e) => e.type === "tool_done" && e.toolCallId === "oc-l-svg")?.media?.[0]?.mimeType, "image/svg+xml");
    assert.equal(liveEvents.find((e) => e.type === "tool_done" && e.toolCallId === "oc-l-mp4")?.media?.[0]?.kind, "video");
    assert.equal(liveEvents.find((e) => e.type === "tool_done" && e.toolCallId === "oc-l-mp3")?.media?.[0]?.kind, "audio");
    assert.equal(liveEvents.find((e) => e.type === "tool_done" && e.toolCallId === "oc-l-bash")?.media, undefined);

    const replayEvents = [];
    const replayAdapter = new OpencodeAcpAdapter({
      id: "oc-replay",
      cwd: fx.dir,
      config: { mediaCacheDir: fx.cacheDir, appHome: fx.dir },
      options: { resume: "oc-1" },
      internal: { spawnCommand: process.execPath, spawnArgs: [script] },
      onEvent: (ev) => replayEvents.push(ev),
    });
    await replayAdapter.start();
    await replayAdapter.close();

    const ready = replayEvents.find((e) => e.type === "session_ready");
    assert.equal(ready.history.find((i) => i.id === "oc-r-png")?.media?.[0]?.mimeType, "image/png");
    assert.equal(ready.history.find((i) => i.id === "oc-r-svg")?.media?.[0]?.mimeType, "image/svg+xml");
    assert.equal(ready.history.find((i) => i.id === "oc-r-mp4")?.media?.[0]?.kind, "video");
    assert.equal(ready.history.find((i) => i.id === "oc-r-mp3")?.media?.[0]?.kind, "audio");
    assert.equal(ready.history.find((i) => i.id === "oc-r-bash")?.media, undefined);
  } finally {
    fx.cleanup();
  }
});

test("pi-rpc emits media previews for active read tool calls on live + history replay, never for bash listings", async () => {
  const fx = makeFixtureDir();
  const script = writeScript(
    fx.dir,
    "fake-pi.mjs",
    `import readline from "node:readline";
const files = ${JSON.stringify(fx.files)};
const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "get_state") return write({ type: "response", id: msg.id, command: "get_state", success: true, data: { sessionId: "pi-1", messageCount: 0 } });
  if (msg.type === "get_commands") return write({ type: "response", id: msg.id, command: "get_commands", success: true, data: { commands: [] } });
  if (msg.type === "get_available_models") return write({ type: "response", id: msg.id, command: "get_available_models", success: true, data: { models: [] } });
  if (msg.type === "get_available_thinking_levels") return write({ type: "response", id: msg.id, command: "get_available_thinking_levels", success: true, data: { levels: [] } });
  if (msg.type === "get_session_stats") return write({ type: "response", id: msg.id, command: "get_session_stats", success: true, data: {} });
  if (msg.type === "prompt") {
    write({ type: "response", id: msg.id, command: "prompt", success: true, data: {} });
    write({ type: "agent_start" });
    write({ type: "tool_execution_start", toolCallId: "p-png", toolName: "read", args: { path: files.png } });
    write({ type: "tool_execution_end", toolCallId: "p-png", toolName: "read", isError: false, result: { content: [{ type: "text", text: "image read" }] } });
    write({ type: "tool_execution_start", toolCallId: "p-svg", toolName: "read", args: { path: files.svg } });
    write({ type: "tool_execution_end", toolCallId: "p-svg", toolName: "read", isError: false, result: { content: [{ type: "text", text: "<svg/>" }] } });
    write({ type: "tool_execution_start", toolCallId: "p-mp4", toolName: "read", args: { path: files.mp4 } });
    write({ type: "tool_execution_end", toolCallId: "p-mp4", toolName: "read", isError: false, result: { content: [{ type: "text", text: "video" }] } });
    write({ type: "tool_execution_start", toolCallId: "p-mp3", toolName: "read", args: { path: files.mp3 } });
    write({ type: "tool_execution_end", toolCallId: "p-mp3", toolName: "read", isError: false, result: { content: [{ type: "text", text: "audio" }] } });
    write({ type: "tool_execution_start", toolCallId: "p-bash", toolName: "bash", args: { command: "ls" } });
    write({ type: "tool_execution_end", toolCallId: "p-bash", toolName: "bash", isError: false, result: { content: [{ type: "text", text: files.png + "\\n" + files.mp4 }] } });
    write({ type: "agent_settled", aborted: false });
  }
});
`
  );

  try {
    const events = [];
    const adapter = new PiRpcAdapter({
      id: "pi-live",
      cwd: fx.dir,
      config: { mediaCacheDir: fx.cacheDir, appHome: fx.dir },
      internal: { spawnCommand: process.execPath, spawnArgs: [script] },
      onEvent: (ev) => events.push(ev),
    });
    await adapter.start();
    await adapter.prompt("read files");
    await waitForEvent(events, (e) => e.type === "turn_completed");
    await adapter.close();

    assert.equal(events.find((e) => e.type === "tool_start" && e.toolCallId === "p-png")?.media?.[0]?.mimeType, "image/png");
    assert.equal(events.find((e) => e.type === "tool_done" && e.toolCallId === "p-svg")?.media?.[0]?.mimeType, "image/svg+xml");
    assert.equal(events.find((e) => e.type === "tool_done" && e.toolCallId === "p-mp4")?.media?.[0]?.kind, "video");
    assert.equal(events.find((e) => e.type === "tool_done" && e.toolCallId === "p-mp3")?.media?.[0]?.kind, "audio");
    assert.equal(events.find((e) => e.type === "tool_done" && e.toolCallId === "p-bash")?.media, undefined);

    const history = normalizeHistory(
      [
        {
          role: "assistant",
          content: [
            { type: "toolCall", id: "h-png", name: "read", arguments: { path: fx.files.png } },
            { type: "toolCall", id: "h-svg", name: "read", arguments: { path: fx.files.svg } },
            { type: "toolCall", id: "h-mp4", name: "read", arguments: { path: fx.files.mp4 } },
            { type: "toolCall", id: "h-mp3", name: "read", arguments: { path: fx.files.mp3 } },
            { type: "toolCall", id: "h-bash", name: "bash", arguments: { command: "ls" } },
          ],
        },
        { role: "toolResult", toolCallId: "h-png", toolName: "read", content: [{ type: "text", text: "ok" }] },
        { role: "toolResult", toolCallId: "h-svg", toolName: "read", content: [{ type: "text", text: "<svg/>" }] },
        { role: "toolResult", toolCallId: "h-mp4", toolName: "read", content: [{ type: "text", text: "ok" }] },
        { role: "toolResult", toolCallId: "h-mp3", toolName: "read", content: [{ type: "text", text: "ok" }] },
        { role: "toolResult", toolCallId: "h-bash", toolName: "bash", content: [{ type: "text", text: `${fx.files.png}\n${fx.files.mp4}` }] },
      ],
      { cacheDir: fx.cacheDir, appHome: fx.dir, cwd: fx.dir }
    );

    assert.equal(history.find((i) => i.id === "h-png")?.media?.[0]?.mimeType, "image/png");
    assert.equal(history.find((i) => i.id === "h-svg")?.media?.[0]?.mimeType, "image/svg+xml");
    assert.equal(history.find((i) => i.id === "h-mp4")?.media?.[0]?.kind, "video");
    assert.equal(history.find((i) => i.id === "h-mp3")?.media?.[0]?.kind, "audio");
    assert.equal(history.find((i) => i.id === "h-bash")?.media, undefined);
  } finally {
    fx.cleanup();
  }
});
