import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildFlatRows,
  buildGitStatusTokens,
  collectUnresolvedMediaPaths,
  computeImageDisplaySize,
  computeUsageCardHeight,
  extractDiffInfo,
  extractMediaPaths,
  formatBytes,
  formatReadLineRange,
  formatToolPath,
  getMediaExtBadge,
  getMediaKind,
  harnessAccentColor,
  harnessDisplayName,
  harnessIconPath,
  isEditTool,
  isMediaFilePath,
  isReadTool,
  isWriteTool,
  linkifyLocalFileMarkdown,
  parseAgyUsageOutput,
  parseGitStatusPorcelain,
  stripLineCol,
  summarizeToolArgs,
  tokyoNightTheme,
} from "../../mods/kelpie/format.js";
import {
  buildVisualLines,
  moveCursorVertically,
} from "../../mods/kelpie/composer-text.js";
import {
  applyEvent,
  applySnapshot,
  createTimelineState,
} from "../../mods/kelpie/timeline-state.js";
import {
  parseExpandedSkill,
  parseSkillInvocation,
  pendingUserMatchesText,
} from "../src/adapters/pi-rpc.mjs";

test("tool kind helpers classify read, write, and edit aliases", () => {
  assert.equal(isReadTool("read"), true);
  assert.equal(isReadTool("read_file"), true);
  assert.equal(isReadTool("view_file"), true);
  assert.equal(isReadTool("write"), false);

  assert.equal(isWriteTool("write"), true);
  assert.equal(isWriteTool("write_file"), true);
  assert.equal(isWriteTool("write_to_file"), true);
  assert.equal(isWriteTool("create_file"), true);
  assert.equal(isWriteTool("edit"), false);

  assert.equal(isEditTool("edit"), true);
  assert.equal(isEditTool("edit_file"), true);
  assert.equal(isEditTool("replace_file_content"), true);
  assert.equal(isEditTool("multi_replace_file_content"), true);
  assert.equal(isEditTool("apply_patch"), true);
  assert.equal(isEditTool("read"), false);
});

test("formatToolPath returns cwd-relative path, home-relative path, or fallback", () => {
  assert.equal(
    formatToolPath("C:\\repo\\src\\app.js", "C:\\repo", "C:\\Users\\dev"),
    "src/app.js"
  );
  assert.equal(
    formatToolPath("C:/Users/dev/.config/settings.json", "C:/repo", "C:/Users/dev"),
    "~/.config/settings.json"
  );
  assert.equal(formatToolPath("src/index.js"), "src/index.js");
});

test("formatReadLineRange handles offset/limit and start/end line variants", () => {
  assert.equal(formatReadLineRange({ offset: 10, limit: 50 }), "(lines 10-59)");
  assert.equal(formatReadLineRange({ offset: 10, limit: 1 }), "(line 10)");
  assert.equal(formatReadLineRange({ offset: 25 }), "(from line 25)");
  assert.equal(formatReadLineRange({ limit: 40 }), "(lines 1-40)");
  assert.equal(formatReadLineRange({ StartLine: 120, EndLine: 200 }), "(lines 120-200)");
  assert.equal(formatReadLineRange({ start_line: 5, end_line: 5 }), "(line 5)");
  assert.equal(formatReadLineRange({ startLine: 12 }), "(from line 12)");
  assert.equal(formatReadLineRange({}), "");
});

test("write tool card synthesizes green '+' lines from args.content and hides redundant output when collapsed", () => {
  const item = {
    id: "w1",
    role: "tool",
    toolCallId: "w1",
    toolName: "write",
    status: "done",
    filePath: "C:/repo/src/new.js",
    args: {
      path: "C:/repo/src/new.js",
      content: "const a = 1;\nconst b = 2;\nexport { a, b };\n",
    },
    output: "Successfully wrote 44 bytes to C:/repo/src/new.js",
    diffs: [],
  };

  const diffInfo = extractDiffInfo(item);
  assert.deepEqual(diffInfo.lines, [
    { kind: "+", num: "1", text: "const a = 1;" },
    { kind: "+", num: "2", text: "const b = 2;" },
    { kind: "+", num: "3", text: "export { a, b };" },
  ]);

  const collapsed = buildFlatRows([item], { cwd: "C:/repo", toolsDefaultExpanded: false });
  const hdr = collapsed.find((r) => r.kind === "tool-hdr");
  assert.equal(hdr.summary, "src/new.js");
  assert.equal(hdr.isLast, false);
  const diffRows = collapsed.filter((r) => r.kind === "tool-diff");
  assert.equal(diffRows.length, 3);
  assert.equal(diffRows[2].isLast, true);
  assert.equal(collapsed.filter((r) => r.kind === "tool-out").length, 0);

  const expanded = buildFlatRows([item], { cwd: "C:/repo", toolsDefaultExpanded: true });
  assert.equal(expanded.filter((r) => r.kind === "tool-file").length, 1);
  assert.equal(expanded.filter((r) => r.kind === "tool-diff").length, 3);
  assert.equal(expanded.filter((r) => r.kind === "tool-out").length, 1);
});

test("write tool card supports agy Content/CodeContent, prefers real diffs, and reports total hidden lines", () => {
  const realDiffItem = {
    id: "w-real",
    role: "tool",
    toolCallId: "w-real",
    toolName: "write_file",
    status: "done",
    filePath: "a.txt",
    args: { Path: "a.txt", Content: "ignored\n" },
    diffs: [{ path: "a.txt", oldText: "before", newText: "after" }],
    output: "",
  };
  const realLines = extractDiffInfo(realDiffItem).lines;
  assert.ok(realLines.some((l) => l.kind === "-" && l.text === "before"));
  assert.ok(realLines.some((l) => l.kind === "+" && l.text === "after"));

  const bigContent = Array.from({ length: 620 }, (_, i) => `line ${i + 1}`).join("\n");
  const bigItem = {
    id: "w-big",
    role: "tool",
    toolCallId: "w-big",
    toolName: "write_to_file",
    status: "done",
    filePath: "big.txt",
    args: { Path: "big.txt", CodeContent: bigContent },
    diffs: [],
    output: "ok",
  };
  const collapsed = buildFlatRows([bigItem], { toolsDefaultExpanded: false });
  assert.equal(collapsed.filter((r) => r.kind === "tool-diff").length, 12);
  const moreCollapsed = collapsed.find((r) => r.kind === "tool-more");
  assert.match(moreCollapsed.text, /608 more diff lines/);

  const expanded = buildFlatRows([bigItem], { toolsDefaultExpanded: true });
  assert.equal(expanded.filter((r) => r.kind === "tool-diff").length, 250);
  const moreExpanded = expanded.find((r) => r.kind === "tool-more");
  assert.match(moreExpanded.text, /370 more diff lines/);
});

test("write tool card still shows error output when collapsed", () => {
  const item = {
    id: "w-err",
    role: "tool",
    toolCallId: "w-err",
    toolName: "write",
    status: "error",
    filePath: "locked.txt",
    args: { path: "locked.txt", content: "x\ny" },
    output: "EACCES: permission denied",
    diffs: [],
  };
  const rows = buildFlatRows([item], { toolsDefaultExpanded: false });
  assert.equal(rows.filter((r) => r.kind === "tool-diff").length, 2);
  assert.equal(rows.filter((r) => r.kind === "tool-out").length, 1);
  assert.equal(rows.find((r) => r.kind === "tool-diff" && r.isLast), undefined);
});

test("read tool card is compact when collapsed and shows path + line range", () => {
  const item = {
    id: "r1",
    role: "tool",
    toolCallId: "r1",
    toolName: "read",
    status: "done",
    filePath: "C:/repo/mods/kelpie/main.js",
    args: { path: "C:/repo/mods/kelpie/main.js", offset: 100, limit: 50 },
    output: "line 100\nline 101\nline 102\nline 103",
    diffs: [],
  };

  assert.equal(
    summarizeToolArgs(item.toolName, item.args, item.filePath, "C:/repo"),
    "mods/kelpie/main.js (lines 100-149)"
  );

  const collapsed = buildFlatRows([item], { cwd: "C:/repo", toolsDefaultExpanded: false });
  const hdr = collapsed.find((r) => r.kind === "tool-hdr");
  assert.equal(hdr.summary, "mods/kelpie/main.js (lines 100-149)");
  assert.equal(hdr.isLast, true);
  assert.equal(collapsed.filter((r) => r.kind === "tool-file").length, 0);
  assert.equal(collapsed.filter((r) => r.kind === "tool-out").length, 0);
  assert.equal(collapsed.filter((r) => r.kind === "tool-more").length, 0);

  const expanded = buildFlatRows([item], { cwd: "C:/repo", toolsDefaultExpanded: true });
  assert.equal(expanded.find((r) => r.kind === "tool-hdr").isLast, false);
  assert.equal(expanded.filter((r) => r.kind === "tool-file").length, 1);
  const expandedOut = expanded.filter((r) => r.kind === "tool-out");
  assert.equal(expandedOut.length, 1);
  assert.equal(expandedOut[0].lineCount, 4);
  assert.equal(expandedOut[0].text, "line 100\nline 101\nline 102\nline 103");
  assert.equal(expandedOut[0].isFirst, false);
  assert.equal(expandedOut[0].isLast, true);
});

test("read tool card shows error output even when collapsed", () => {
  const item = {
    id: "r-err",
    role: "tool",
    toolCallId: "r-err",
    toolName: "read_file",
    status: "error",
    filePath: "C:/repo/missing.js",
    args: { Path: "C:/repo/missing.js", StartLine: 1, EndLine: 20 },
    output: "ENOENT: no such file",
    diffs: [],
  };
  const rows = buildFlatRows([item], { cwd: "C:/repo", toolsDefaultExpanded: false });
  assert.equal(rows.find((r) => r.kind === "tool-hdr").summary, "missing.js (lines 1-20)");
  assert.equal(rows.find((r) => r.kind === "tool-hdr").isLast, false);
  assert.equal(rows.filter((r) => r.kind === "tool-out").length, 1);
});

test("edit tool card renders inline diff lines by default up to 60 collapsed and 250 expanded", () => {
  const mediumDiff = Array.from({ length: 45 }, (_, i) => `+${i + 1} line ${i + 1}`).join("\n");
  const mediumEdit = {
    id: "e1",
    role: "tool",
    toolCallId: "e1",
    toolName: "edit",
    status: "done",
    filePath: "C:/repo/src/foo.js",
    args: { path: "C:/repo/src/foo.js" },
    diffs: [{ path: "C:/repo/src/foo.js", diff: mediumDiff }],
    output: "Successfully replaced 1 block",
  };

  const medCollapsed = buildFlatRows([mediumEdit], { cwd: "C:/repo", toolsDefaultExpanded: false });
  assert.equal(medCollapsed.find((r) => r.kind === "tool-hdr").summary, "src/foo.js");
  assert.equal(medCollapsed.filter((r) => r.kind === "tool-diff").length, 45);
  assert.equal(medCollapsed.filter((r) => r.kind === "tool-more").length, 0);
  assert.equal(medCollapsed.filter((r) => r.kind === "tool-out").length, 0);

  const largeDiff = Array.from({ length: 280 }, (_, i) => `+${i + 1} line ${i + 1}`).join("\n");
  const largeEdit = { ...mediumEdit, id: "e2", toolCallId: "e2", diffs: [{ diff: largeDiff }] };

  const lgCollapsed = buildFlatRows([largeEdit], { cwd: "C:/repo", toolsDefaultExpanded: false });
  assert.equal(lgCollapsed.filter((r) => r.kind === "tool-diff").length, 60);
  assert.match(lgCollapsed.find((r) => r.kind === "tool-more").text, /220 more diff lines/);

  const lgExpanded = buildFlatRows([largeEdit], { cwd: "C:/repo", toolsDefaultExpanded: true });
  assert.equal(lgExpanded.filter((r) => r.kind === "tool-diff").length, 250);
  assert.match(lgExpanded.find((r) => r.kind === "tool-more").text, /30 more diff lines/);
});

test("non-file tool cards retain compact 3-line collapsed output preview", () => {
  const item = {
    id: "sh1",
    role: "tool",
    toolCallId: "sh1",
    toolName: "bash",
    status: "done",
    args: { command: "ls -la" },
    output: "a\nb\nc\nd\ne",
    diffs: [],
  };
  const rows = buildFlatRows([item], { toolsDefaultExpanded: false });
  const outRows = rows.filter((r) => r.kind === "tool-out");
  assert.equal(outRows.length, 1);
  assert.equal(outRows[0].lineCount, 3);
  assert.equal(outRows[0].text, "a\nb\nc");
  assert.equal(outRows[0].isFirst, true);
  assert.equal(outRows[0].isLast, false);
  assert.equal(rows.filter((r) => r.kind === "tool-more").length, 1);
});

test("isMediaFilePath detects image, video, and audio extensions", () => {
  for (const ext of [
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".ico", ".heic", ".heif",
    ".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v",
    ".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".flac",
  ]) {
    assert.equal(isMediaFilePath(`C:/media/sample${ext}`), true, ext);
  }
  assert.equal(isMediaFilePath("C:/media/photo.PNG"), true);
  assert.equal(isMediaFilePath("C:/media/clip.mp4:1"), true);
  assert.equal(isMediaFilePath("C:/repo/main.js"), false);
  assert.equal(isMediaFilePath("C:/repo/README.md"), false);
});

test("buildFlatRows emits zero legacy file-link/file-strip rows and precomputes linkifyLocalFileMarkdown on md rows", () => {
  const fileExistsCache = new Map([
    ["c:/repo/src/helper.ts", { exists: true, isFile: true }],
    ["c:/tmp/shot.png", { exists: true, isFile: true }],
  ]);
  const item = {
    id: "a1",
    role: "assistant",
    done: true,
    blocks: [
      {
        type: "text",
        text: "Updated `./src/helper.ts` and [shot](file:///C:/tmp/shot.png).\n```js\nconst fake = './src/helper.ts';\n```",
      },
    ],
  };
  const rows = buildFlatRows([item], { cwd: "C:/repo", fileExistsCache });
  assert.equal(rows.filter((r) => r.kind === "file-link" || r.kind === "file-strip").length, 0);
  const mdRow = rows.find((r) => r.kind === "md");
  assert.ok(mdRow);
  assert.match(mdRow.text, /\[\.\/src\/helper\.ts\]\(herdr-file:\/\/C%3A%2Frepo%2Fsrc%2Fhelper\.ts\)/);
  assert.match(mdRow.text, /\[shot\]\(herdr-file:\/\/C%3A%2Ftmp%2Fshot\.png\)/);
  // Fenced code blocks remain raw untouched code rows (code-hdr + code-line).
  const codeHdr = rows.find((r) => r.kind === "code-hdr");
  assert.ok(codeHdr);
  assert.match(codeHdr.code, /const fake = '\.\/src\/helper\.ts';/);
  const codeLine = rows.find((r) => r.kind === "code-line");
  assert.ok(codeLine);
  assert.match(codeLine.text, /const fake = '\.\/src\/helper\.ts';/);
});

test("stripLineCol handles hash and colon line ranges", () => {
  assert.deepEqual(stripLineCol("src/app.js#L10-L20"), { path: "src/app.js", line: 10, column: null });
  assert.deepEqual(stripLineCol("src/app.js#L10-20"), { path: "src/app.js", line: 10, column: null });
  assert.deepEqual(stripLineCol("src/app.js#L10C3-L20C9"), { path: "src/app.js", line: 10, column: 3 });
  assert.deepEqual(stripLineCol("src/app.js:15-25"), { path: "src/app.js", line: 15, column: null });
  assert.deepEqual(stripLineCol("src/app.js:15:4-25"), { path: "src/app.js", line: 15, column: 4 });
});

test("media helpers classify images (including svg), videos, and audio", () => {
  assert.equal(getMediaKind("C:/tmp/photo.PNG"), "image");
  assert.equal(getMediaKind("C:/tmp/pic.jpeg"), "image");
  assert.equal(getMediaKind("C:/tmp/anim.webp"), "image");
  assert.equal(getMediaKind("C:/tmp/icon.svg"), "image");
  assert.equal(getMediaKind("C:/tmp/clip.mp4"), "video");
  assert.equal(getMediaKind("C:/tmp/demo.webm"), "video");
  assert.equal(getMediaKind("C:/tmp/movie.mkv"), "video");
  assert.equal(getMediaKind("C:/tmp/song.mp3"), "audio");
  assert.equal(getMediaKind("C:/tmp/voice.opus"), "audio");
  assert.equal(getMediaKind("C:/tmp/track.flac"), "audio");
  assert.equal(getMediaKind("image/svg+xml"), "image");
  assert.equal(getMediaKind("image/png"), "image");
  assert.equal(getMediaKind("video/mp4"), "video");
  assert.equal(getMediaKind("audio/mpeg"), "audio");

  assert.equal(formatBytes(420), "420 B");
  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(formatBytes(15 * 1024), "15 KB");
  assert.equal(formatBytes(3.4 * 1024 * 1024), "3.4 MB");

  assert.equal(getMediaExtBadge("C:/tmp/photo.jpeg"), "JPG");
  assert.equal(getMediaExtBadge("C:/tmp/icon.svg"), "SVG");
  assert.equal(getMediaExtBadge("", "image/svg+xml"), "SVG");
  assert.equal(getMediaExtBadge("C:/tmp/clip.mp4"), "MP4");
  assert.equal(getMediaExtBadge("", "audio/opus"), "OPUS");

  const wide = computeImageDisplaySize({ width: 1200, height: 600, maxWidth: 360, maxHeight: 240 });
  assert.deepEqual(wide, { width: 360, height: 180 });
  const tall = computeImageDisplaySize({ width: 400, height: 1000, maxWidth: 360, maxHeight: 240 });
  assert.deepEqual(tall, { width: 96, height: 240 });
  const small = computeImageDisplaySize({ width: 120, height: 80, maxWidth: 360, maxHeight: 240 });
  assert.deepEqual(small, { width: 120, height: 80 });
  const unknown = computeImageDisplaySize({ width: null, height: null, maxWidth: 360, maxHeight: 240 });
  assert.deepEqual(unknown, { width: 280, height: 180 });
});

test("extractMediaPaths and collectUnresolvedMediaPaths handle markdown, code spans, quoted paths, svg, and skip code fences", () => {
  const text = [
    "Look at ![shot](file:///C:/tmp/shot.png)",
    "and `C:/tmp/My Video.mp4`",
    'and "C:\\tmp\\voice note.wav"',
    "and C:/tmp/logo.svg",
    "and https://example.com/remote.png",
  ].join(" ");
  const found = extractMediaPaths(text, "C:/repo");
  assert.deepEqual(found, [
    "C:/tmp/shot.png",
    "C:/tmp/My Video.mp4",
    "C:/tmp/voice note.wav",
    "C:/tmp/logo.svg",
  ]);

  const items = [
    { id: "u1", role: "user", text: "Check C:/tmp/a.png and C:/tmp/missing.png" },
    {
      id: "a1",
      role: "assistant",
      done: true,
      blocks: [
        { type: "text", text: "See `C:/tmp/b.mp4`\n```js\nconst x = 'C:/tmp/in-code.png';\n```" },
        { type: "image", media: { kind: "image", path: "C:/tmp/no-preview.png", name: "no-preview.png" } },
      ],
    },
    { id: "t1", role: "tool", toolName: "read", filePath: "C:/tmp/c.mp3", output: "saved C:/tmp/d.webp" },
    { id: "t2", role: "tool", toolName: "read", filePath: "C:/tmp/icon.svg", output: "" },
  ];
  const cached = new Map([["c:/tmp/missing.png", null]]);
  const unresolved = collectUnresolvedMediaPaths(items, "C:/repo", "", cached);
  assert.deepEqual(unresolved, [
    "C:/tmp/a.png",
    "C:/tmp/b.mp4",
    "C:/tmp/no-preview.png",
    "C:/tmp/c.mp3",
    "C:/tmp/icon.svg",
  ]);
});

test("buildFlatRows emits exact-height media-card rows only for structured or verified media", () => {
  const mediaMeta = new Map([
    [
      "c:/tmp/shot.png",
      {
        kind: "image",
        path: "C:/tmp/shot.png",
        previewPath: "data/agent-daemon/media-cache/abc.png",
        mimeType: "image/png",
        name: "shot.png",
        sizeBytes: 24576,
        width: 800,
        height: 400,
        exists: true,
      },
    ],
    [
      "c:/tmp/demo.mp4",
      {
        kind: "video",
        path: "C:/tmp/demo.mp4",
        previewPath: null,
        mimeType: "video/mp4",
        name: "demo.mp4",
        sizeBytes: 4 * 1024 * 1024,
        exists: true,
      },
    ],
    [
      "c:/tmp/voice.ogg",
      {
        kind: "audio",
        path: "C:/tmp/voice.ogg",
        previewPath: null,
        mimeType: "audio/ogg",
        name: "voice.ogg",
        sizeBytes: 82 * 1024,
        exists: true,
      },
    ],
    ["c:/tmp/missing.png", null],
  ]);

  const items = [
    {
      id: "u-img-only",
      role: "user",
      text: "",
      media: [
        {
          kind: "image",
          path: "C:/tmp/shot.png",
          previewPath: "data/agent-daemon/media-cache/abc.png",
          mimeType: "image/png",
          name: "shot.png",
          sizeBytes: 24576,
          width: 800,
          height: 400,
          exists: true,
        },
      ],
    },
    {
      id: "a-mixed",
      role: "assistant",
      done: true,
      blocks: [
        {
          type: "text",
          text: "Check C:/tmp/shot.png, C:/tmp/demo.mp4, C:/tmp/voice.ogg, and C:/tmp/missing.png.",
        },
      ],
    },
    {
      id: "t-vid",
      role: "tool",
      toolCallId: "t-vid",
      toolName: "read",
      status: "done",
      filePath: "C:/tmp/demo.mp4",
      output: "",
    },
  ];

  const rows = buildFlatRows(items, { cwd: "C:/repo", widthPx: 760, mediaMeta });
  assert.equal(rows.filter((r) => r.kind === "user").length, 0);

  const cards = rows.filter((r) => r.kind === "media-card");
  assert.equal(cards.length, 5);
  assert.equal(cards.some((c) => c.filePath.includes("missing.png")), false);
  assert.equal(cards.filter((c) => c.mediaKind === "image").length, 2);

  const imgCard = cards.find((c) => c.mediaKind === "image");
  assert.equal(imgCard.previewPath, "data/agent-daemon/media-cache/abc.png");
  assert.equal(imgCard.dimsText, "800×400");
  assert.equal(imgCard.sizeText, "24 KB");
  assert.equal(imgCard.height, imgCard.imgH + 34 + 6);

  const vidCard = cards.find((c) => c.mediaKind === "video");
  assert.equal(vidCard.extBadge, "MP4");
  assert.equal(vidCard.sizeText, "4.0 MB");
  assert.equal(vidCard.height, 160 + 36 + 6);

  const audCard = cards.find((c) => c.mediaKind === "audio");
  assert.equal(audCard.extBadge, "OGG");
  assert.equal(audCard.sizeText, "82 KB");
  assert.equal(audCard.height, 62 + 6);
});

test("parseGitStatusPorcelain handles clean, dirty, conflicted, stashed, renamed, deleted, ahead/behind/diverged, detached, and unborn", () => {
  const clean = parseGitStatusPorcelain("## main...origin/main\n", 0);
  assert.equal(clean.branch, "main");
  assert.equal(clean.dirty, false);
  assert.equal(clean.upToDate, true);
  assert.equal(clean.changedCount, 0);

  const dirty = parseGitStatusPorcelain(
    "## feat/ui...origin/feat/ui [ahead 2, behind 1]\n" +
      "M  staged.js\n" +
      " M modified.js\n" +
      "MM both.js\n" +
      "A  added.js\n" +
      "R  old.js -> new.js\n" +
      " D deleted.js\n" +
      "UU conflict.js\n" +
      "?? untracked.js\n",
    3
  );
  assert.equal(dirty.branch, "feat/ui");
  assert.equal(dirty.ahead, 2);
  assert.equal(dirty.behind, 1);
  assert.equal(dirty.staged, 3);
  assert.equal(dirty.modified, 2);
  assert.equal(dirty.renamed, 1);
  assert.equal(dirty.deleted, 1);
  assert.equal(dirty.conflicted, 1);
  assert.equal(dirty.untracked, 1);
  assert.equal(dirty.stashed, 3);
  assert.equal(dirty.dirty, true);
  assert.equal(dirty.upToDate, false);
  assert.equal(dirty.changedCount, 9);

  const aheadOnly = parseGitStatusPorcelain("## main...origin/main [ahead 4]\n", 0);
  assert.equal(aheadOnly.ahead, 4);
  assert.equal(aheadOnly.behind, 0);
  assert.equal(aheadOnly.upToDate, false);

  const behindOnly = parseGitStatusPorcelain("## main...origin/main [behind 5]\n", 0);
  assert.equal(behindOnly.ahead, 0);
  assert.equal(behindOnly.behind, 5);
  assert.equal(behindOnly.upToDate, false);

  const detached = parseGitStatusPorcelain("## HEAD (no branch)\n", 0);
  assert.equal(detached.branch, "HEAD");
  assert.equal(detached.upToDate, true);

  const unborn = parseGitStatusPorcelain("## No commits yet on main\n", 0);
  assert.equal(unborn.branch, "main");
  assert.equal(unborn.upToDate, true);
});

test("buildGitStatusTokens emits Starship symbols and uses light-theme fallback for untracked", () => {
  const darkTheme = tokyoNightTheme({}, true);
  const cleanTokens = buildGitStatusTokens(parseGitStatusPorcelain("## main...origin/main\n", 0), darkTheme);
  assert.deepEqual(cleanTokens.map((tok) => tok.text), ["✓"]);

  const aheadTokens = buildGitStatusTokens(parseGitStatusPorcelain("## main...origin/main [ahead 2]\n", 0), darkTheme);
  assert.deepEqual(aheadTokens.map((tok) => tok.text), ["⇡2"]);

  const behindTokens = buildGitStatusTokens(parseGitStatusPorcelain("## main...origin/main [behind 3]\n", 0), darkTheme);
  assert.deepEqual(behindTokens.map((tok) => tok.text), ["⇣3"]);

  const fullStatus = parseGitStatusPorcelain(
    "## dev...origin/dev [ahead 2, behind 1]\n" +
      "UU a\n" +
      "M  b\n" +
      " M c\n" +
      "R  d -> e\n" +
      " D f\n" +
      "?? g\n",
    1
  );
  const fullTokens = buildGitStatusTokens(fullStatus, darkTheme);
  assert.deepEqual(
    fullTokens.map((tok) => `${tok.glyph || ""}${tok.text}`),
    ["=1", "\uf4871", "+1", "!1", "»1", "✘1", "?1", "⇕⇡2⇣1"]
  );

  const lightTheme = { ansi1: "#b00020", ansi2: "#1b5e20", ansi3: "#8a5a00", ansi5: "#6a1b9a", ansi6: "#006064" };
  const lightTokens = buildGitStatusTokens(fullStatus, lightTheme);
  const untracked = lightTokens.find((tok) => tok.key === "untracked");
  assert.equal(untracked.color, "#8a5a00");
});

test("harness helpers resolve kelpie asset path, display names, accent colors, and cot-hdr streaming gates on sessionStreaming", () => {
  assert.equal(harnessIconPath("pi"), "mods/kelpie/assets/kelpie.png");
  assert.equal(harnessIconPath("AGY"), "mods/kelpie/assets/kelpie.png");
  assert.equal(harnessIconPath("opencode"), "mods/kelpie/assets/kelpie.png");
  assert.equal(harnessIconPath("other"), "mods/kelpie/assets/kelpie.png");

  assert.equal(harnessDisplayName("pi"), "Kelpie-Pi");
  assert.equal(harnessDisplayName("agy"), "Kelpie-Agy");
  assert.equal(harnessDisplayName("opencode"), "Kelpie-OpenCode");
  assert.equal(harnessDisplayName("other"), "Kelpie");

  const darkTheme = tokyoNightTheme({}, true);
  assert.equal(harnessAccentColor("opencode", darkTheme), darkTheme.teal);
  assert.equal(harnessAccentColor("opencode", { ansi2: "#1b5e20" }), "#1b5e20");
  assert.equal(harnessAccentColor("opencode", {}), "#73daca");

  const unfinished = [
    {
      id: "a1",
      role: "assistant",
      done: false,
      blocks: [{ type: "thinking", text: "Checking state..." }],
    },
  ];
  const idleRows = buildFlatRows(unfinished, { sessionStreaming: false });
  assert.equal(idleRows.find((r) => r.kind === "cot-hdr").streaming, false);

  const activeRows = buildFlatRows(unfinished, { sessionStreaming: true });
  assert.equal(activeRows.find((r) => r.kind === "cot-hdr").streaming, true);
});

test("parseAgyUsageOutput parses ACP markdown and TSV formats and rejects ordinary prose", () => {
  const acpText = [
    "### Session",
    "- Context: 12,345 / 1,048,576 tokens (1%)",
    "- Total tokens: 98,765",
    "",
    "### Quota",
    "- **Gemini Models**",
    "  - Weekly Limit Remaining: 55% (resets 2026-12-29 15:38 +07)",
    "  - Five Hour Limit Remaining: 47% (resets 2026-12-27 12:09 +07)",
    "- **Claude and GPT models**",
    "  - Weekly Limit Remaining: 100%",
    "  - Five Hour Limit Remaining: 100%",
  ].join("\n");

  const parsedAcp = parseAgyUsageOutput(acpText);
  assert.equal(parsedAcp.format, "acp");
  assert.deepEqual(parsedAcp.session, {
    contextUsed: 12345,
    contextLimit: 1048576,
    contextPercent: 1,
    totalTokens: 98765,
  });
  assert.equal(parsedAcp.groups.length, 2);
  assert.equal(parsedAcp.groups[0].name, "Gemini Models");
  assert.equal(parsedAcp.groups[0].buckets[0].remainingPct, 55);
  assert.equal(parsedAcp.groups[0].buckets[0].resetRaw, "2026-12-29 15:38 +07");
  assert.equal(parsedAcp.groups[1].buckets[0].resetRaw, null);

  const tsvText = [
    "Gemini Models\tWeekly Limit Remaining\t55%\t2026-12-29T08:38:34Z",
    "Gemini Models\tFive Hour Limit Remaining\t47%\t2026-12-27T05:09:35Z",
    "Claude and GPT models\tWeekly Limit Remaining\t100%\t",
  ].join("\n");
  const parsedTsv = parseAgyUsageOutput(tsvText);
  assert.equal(parsedTsv.format, "tsv");
  assert.equal(parsedTsv.session, null);
  assert.equal(parsedTsv.groups.length, 2);
  assert.equal(parsedTsv.groups[0].buckets[0].resetRaw, "2026-12-29 08:38 UTC");
  assert.equal(parsedTsv.groups[1].buckets[0].resetRaw, null);

  assert.equal(parseAgyUsageOutput("Here is a normal reply about usage limits."), null);
  assert.equal(parseAgyUsageOutput("### Quota\n- **Gemini Models**\n  - Weekly: 50%\nExtra prose line."), null);

  const rowsDone = buildFlatRows(
    [{ id: "u1", role: "assistant", done: true, blocks: [{ type: "text", text: acpText }] }],
    { sessionStreaming: false }
  );
  assert.equal(rowsDone.length, 2); // usage-card + tail-spacer
  assert.equal(rowsDone[0].kind, "usage-card");
  assert.equal(rowsDone[0].height, computeUsageCardHeight(parsedAcp));

  const rowsStreaming = buildFlatRows(
    [{ id: "u2", role: "assistant", done: false, blocks: [{ type: "text", text: acpText }] }],
    { sessionStreaming: true }
  );
  assert.equal(rowsStreaming[0].kind, "md");
});

test("linkifyLocalFileMarkdown ignores bare filenames and linkifies explicit/relative paths that resolve", () => {
  const cache = new Map([
    ["c:/repo/main.js", { exists: true, isFile: true }],
    ["c:/repo/src/app.js", { exists: true, isFile: true }],
    ["c:/repo/other/util.js", { exists: true, isFile: true }],
    ["c:/users/dev/notes.md", { exists: true, isFile: true }],
  ]);
  const opts = { cwd: "C:/repo", homeDir: "C:/Users/dev" };

  assert.equal(linkifyLocalFileMarkdown("Check `main.js` and `main.js:42`.", cache, opts), "Check `main.js` and `main.js:42`.");
  assert.equal(linkifyLocalFileMarkdown("Check `main.js`.", null, opts), "Check `main.js`.");

  assert.equal(
    linkifyLocalFileMarkdown("Open `./src/app.js`.", cache, opts),
    "Open [./src/app.js](herdr-file://C%3A%2Frepo%2Fsrc%2Fapp.js)."
  );
  assert.equal(
    linkifyLocalFileMarkdown("See `src/app.js:10` and `src\\app.js`.", cache, opts),
    "See [src/app.js:10](herdr-file://C%3A%2Frepo%2Fsrc%2Fapp.js) and [src\\app.js](herdr-file://C%3A%2Frepo%2Fsrc%2Fapp.js)."
  );
  assert.equal(
    linkifyLocalFileMarkdown("See `~/notes.md` and [main](main.js).", cache, opts),
    "See [~/notes.md](herdr-file://C%3A%2FUsers%2Fdev%2Fnotes.md) and [main](herdr-file://C%3A%2Frepo%2Fmain.js)."
  );
  assert.equal(
    linkifyLocalFileMarkdown("See `../repo/other/util.js`.", cache, opts),
    "See [../repo/other/util.js](herdr-file://C%3A%2Frepo%2Fother%2Futil.js)."
  );
  assert.equal(
    linkifyLocalFileMarkdown("Missing `./src/missing.js`.", cache, opts),
    "Missing `./src/missing.js`."
  );
});

test("inline image previews render for user/assistant text, attachments, read tool images, and structured media blocks (not shell/write/errored read)", () => {
  const mediaMeta = new Map([
    [
      "c:/tmp/foo.png",
      {
        kind: "image",
        path: "C:/tmp/foo.png",
        previewPath: "data/agent-daemon/media-cache/foo.png",
        mimeType: "image/png",
        name: "foo.png",
        sizeBytes: 12345,
        width: 320,
        height: 200,
        exists: true,
      },
    ],
  ]);

  const negativeItems = [
    { id: "sh1", role: "tool", toolCallId: "sh1", toolName: "powershell", status: "done", output: "C:/tmp/foo.png\nfoo.png\n" },
    { id: "ls1", role: "tool", toolCallId: "ls1", toolName: "bash", status: "done", output: "ls output: C:\\tmp\\foo.png" },
    { id: "wr1", role: "tool", toolCallId: "wr1", toolName: "write", status: "done", filePath: "C:/tmp/foo.png", output: "Wrote C:/tmp/foo.png" },
    { id: "rd-err", role: "tool", toolCallId: "rd-err", toolName: "read", status: "error", filePath: "C:/tmp/foo.png", output: "ENOENT" },
  ];
  assert.deepEqual(collectUnresolvedMediaPaths(negativeItems, "C:/repo"), []);
  const negRows = buildFlatRows(negativeItems, { cwd: "C:/repo", mediaMeta });
  assert.equal(negRows.filter((r) => r.kind === "media-card").length, 0);

  const textPositiveItems = [
    { id: "u-txt", role: "user", text: "Check C:/tmp/foo.png" },
    { id: "a-txt", role: "assistant", done: true, blocks: [{ type: "text", text: "Found ![foo](file:///C:/tmp/foo.png) and `C:/tmp/foo.png`." }] },
  ];
  assert.deepEqual(collectUnresolvedMediaPaths(textPositiveItems, "C:/repo"), ["C:/tmp/foo.png"]);
  const textPosRows = buildFlatRows(textPositiveItems, { cwd: "C:/repo", mediaMeta });
  const textPosCards = textPosRows.filter((r) => r.kind === "media-card");
  assert.equal(textPosCards.length, 2);
  assert.ok(textPosCards.every((c) => c.mediaKind === "image" && c.previewPath === "data/agent-daemon/media-cache/foo.png"));

  const positiveItems = [
    { id: "u-att", role: "user", text: "What is this?", media: [{ kind: "image", path: "C:/tmp/foo.png", name: "foo.png" }] },
    { id: "rd-ok", role: "tool", toolCallId: "rd-ok", toolName: "read", status: "done", filePath: "C:/tmp/foo.png", output: "" },
    { id: "a-struct", role: "assistant", done: true, blocks: [{ type: "image", media: { kind: "image", path: "C:/tmp/foo.png", name: "foo.png" } }] },
  ];
  assert.deepEqual(collectUnresolvedMediaPaths(positiveItems, "C:/repo"), ["C:/tmp/foo.png"]);
  const posRows = buildFlatRows(positiveItems, { cwd: "C:/repo", mediaMeta });
  const posCards = posRows.filter((r) => r.kind === "media-card");
  assert.equal(posCards.length, 3);
  assert.ok(posCards.every((c) => c.mediaKind === "image" && c.previewPath === "data/agent-daemon/media-cache/foo.png"));

  const svgMeta = new Map([
    [
      "c:/tmp/diagram.svg",
      {
        kind: "image",
        path: "C:/tmp/diagram.svg",
        previewPath: "data/agent-daemon/media-cache/diagram.svg",
        mimeType: "image/svg+xml",
        name: "diagram.svg",
        sizeBytes: 4096,
        width: 800,
        height: 400,
        exists: true,
      },
    ],
  ]);
  const svgRows = buildFlatRows(
    [{ id: "rd-svg", role: "tool", toolCallId: "rd-svg", toolName: "read", status: "done", filePath: "C:/tmp/diagram.svg", output: "" }],
    { cwd: "C:/repo", widthPx: 760, mediaMeta: svgMeta }
  );
  const svgCard = svgRows.find((r) => r.kind === "media-card");
  assert.ok(svgCard);
  assert.equal(svgCard.mediaKind, "image");
  assert.equal(svgCard.extBadge, "SVG");
  assert.equal(svgCard.previewPath, "data/agent-daemon/media-cache/diagram.svg");
  assert.equal(svgCard.dimsText, "800×400");
  assert.equal(svgCard.imgW, 380);
  assert.equal(svgCard.imgH, 190);
});

test("pi-rpc skill invocation matches expanded <skill> block without duplicating", () => {
  const expanded = '<skill name="begin" location="C:/skills/begin/SKILL.md">\n# Begin\nFollow steps.\n</skill>\n\nDo the work';
  assert.deepEqual(parseSkillInvocation("/skill:begin Do the work"), { name: "begin", userMessage: "Do the work" });
  assert.deepEqual(parseExpandedSkill(expanded), { name: "begin", userMessage: "Do the work" });
  assert.equal(pendingUserMatchesText("/skill:begin Do the work", expanded), true);
  assert.equal(pendingUserMatchesText("/skill:begin   Do the work  ", expanded), true);
  assert.equal(
    pendingUserMatchesText("/skill:begin", '<skill name="begin" location="C:/skills/begin/SKILL.md">\n# Begin\n</skill>'),
    true
  );
  assert.equal(pendingUserMatchesText("/skill:other Do the work", expanded), false);
  assert.equal(pendingUserMatchesText("/skill:begin Different text", expanded), false);
  assert.equal(pendingUserMatchesText("plain prompt", expanded), false);
});

test("timeline-state reconciles duplicate raw /skill: + expanded <skill> user messages", () => {
  const expanded = '<skill name="begin" location="C:/skills/begin/SKILL.md">\n# Begin\nBody\n</skill>\n\ntrailing task';
  const state = createTimelineState();
  applyEvent(state, {
    seq: 1,
    type: "user_message",
    messageId: "user-1",
    text: "/skill:begin trailing task",
    delivery: "steer",
    media: [{ kind: "image", path: "C:/tmp/pic.png" }],
  });
  applyEvent(state, {
    seq: 2,
    type: "message_start",
    role: "user",
    messageId: "user-2",
    text: expanded,
  });

  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].text, expanded);
  assert.equal(state.items[0].delivery, "steer");
  assert.equal(state.items[0].media?.length, 1);

  const rows = buildFlatRows(state.items, { cwd: "C:/repo" });
  assert.equal(rows.filter((r) => r.kind === "skill-hdr").length, 1);
  const userRows = rows.filter((r) => r.kind === "user");
  assert.equal(userRows.length, 1);
  assert.equal(userRows[0].item.text, "trailing task");

  const snapState = createTimelineState();
  applySnapshot(snapState, {
    seq: 5,
    timeline: [
      { id: "u1", role: "user", text: "/skill:begin trailing task", delivery: "prompt" },
      { id: "u2", role: "user", text: expanded },
    ],
  });
  assert.equal(snapState.items.length, 1);
  assert.equal(snapState.items[0].text, expanded);
});

test("composer-text visual line wrapping supports ASCII fast path, Unicode/emoji, unified unwrapped mode, and sticky desiredCol", () => {
  // Soft-wrapped ASCII paragraph
  const text = "alpha beta gamma delta";
  const rows = buildVisualLines(text, 10);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].ascii, true);
  assert.equal(text.slice(rows[0].start, rows[0].visEnd), "alpha beta");
  assert.equal(text.slice(rows[1].start, rows[1].visEnd), "gamma");
  assert.equal(text.slice(rows[2].start, rows[2].visEnd), "delta");
  // Cache returns identical reference on repeat call
  assert.strictEqual(buildVisualLines(text, 10), rows);

  // Sticky desiredCol across a shorter middle line (unwrapped mode wrapCols=0)
  const multi = "0123456789\nhi\nabcdefghij";
  const down1 = moveCursorVertically(multi, 8, "down", 0);
  assert.equal(down1.boundary, false);
  assert.equal(down1.visualCol, 8);
  assert.equal(down1.cursor, 13); // end of "hi"
  const down2 = moveCursorVertically(multi, down1.cursor, "down", 0, { desiredCol: down1.visualCol });
  assert.equal(down2.boundary, false);
  assert.equal(down2.cursor, 14 + 8); // column 8 on "abcdefghij"

  // Unicode wide chars + emoji ZWJ cluster boundary safety
  const unicodeText = "你好world\n👨‍👩‍👧‍👦abc";
  const uRows = buildVisualLines(unicodeText, Infinity);
  assert.equal(uRows.length, 2);
  assert.equal(uRows[0].ascii, false);
  const uDown = moveCursorVertically(unicodeText, 2, "down", 0); // after "你好" (visual col 4)
  assert.equal(uDown.boundary, false);
  assert.equal(uDown.visualCol, 4);
  assert.ok(uDown.cursor > unicodeText.indexOf("\n"));
});
