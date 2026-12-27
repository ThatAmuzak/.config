import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emitFileEvent } from "../src/file-events.mjs";
import { expandAttachmentsForPrompt } from "../src/clipboard.mjs";
import { normalizeHistory } from "../src/adapters/pi-rpc.mjs";
import { linkifyLocalFileMarkdown } from "../../mods/unified-agent/format.js";

test("normalizeHistory preserves toolResult durationMs for pi sessions", () => {
  const messages = [
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "tc-1", name: "powershell", arguments: { command: "echo hi" } },
        { type: "toolCall", id: "tc-2", name: "read", arguments: { path: "foo.js" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "tc-1",
      toolName: "powershell",
      content: [{ type: "text", text: "hi" }],
      durationMs: 1281.4,
      isError: false,
    },
    {
      role: "toolResult",
      toolCallId: "tc-2",
      toolName: "read",
      content: [{ type: "text", text: "ok" }],
      isError: false,
    },
  ];
  const items = normalizeHistory(messages);
  const t1 = items.find((it) => it.toolCallId === "tc-1");
  const t2 = items.find((it) => it.toolCallId === "tc-2");
  assert.equal(t1.durationMs, 1281);
  assert.equal(t2.durationMs, null);
});

test("emitFileEvent persists explicit flag for user-initiated opens", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-r2-ev-"));
  try {
    const evPath = path.join(tmpDir, "file-events.jsonl");
    const rec1 = emitFileEvent({
      fileEventsPath: evPath,
      rawPath: "C:\\tmp\\demo.py",
      cwd: tmpDir,
      explicit: true,
    });
    const rec2 = emitFileEvent({
      fileEventsPath: evPath,
      rawPath: "C:\\tmp\\bg.py",
      cwd: tmpDir,
    });
    assert.equal(rec1.explicit, true);
    assert.equal("explicit" in rec2, false);
    const lines = fs.readFileSync(evPath, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(lines[0].explicit, true);
    assert.equal(lines[1].explicit, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("expandAttachmentsForPrompt encodes images to base64 and appends non-image paths", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-r2-att-"));
  try {
    const imgPath = path.join(tmpDir, "sample.png");
    const pdfPath = path.join(tmpDir, "spec.pdf");
    const vidPath = path.join(tmpDir, "clip.mp4");
    fs.writeFileSync(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    fs.writeFileSync(pdfPath, "%PDF-1.4");
    fs.writeFileSync(vidPath, "fake-mp4");

    const expanded = expandAttachmentsForPrompt("Check these", [], [
      { kind: "image", path: imgPath, mimeType: "image/png" },
      { kind: "pdf", path: pdfPath, mimeType: "application/pdf" },
      { kind: "video", path: vidPath, mimeType: "video/mp4" },
    ]);
    assert.equal(expanded.images.length, 1);
    assert.equal(expanded.images[0].mimeType, "image/png");
    assert.ok(expanded.images[0].data.length > 0);
    assert.match(expanded.text, /Check these/);
    assert.match(expanded.text, /\[Attached pdf:/);
    assert.match(expanded.text, /\[Attached video:/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("linkifyLocalFileMarkdown converts local file links and code spans into herdr-file links", () => {
  const md = "Wrote `./scratch.py`, mentioned `main.js`, edited [main](file:///C:/Users/risha/main.js), and see https://example.com/a.py";
  const out = linkifyLocalFileMarkdown(md);
  assert.match(out, /\[\.\/scratch\.py\]\(herdr-file:\/\/\.%2Fscratch\.py\)/);
  assert.match(out, /`main\.js`/);
  assert.doesNotMatch(out, /herdr-file:\/\/main\.js/);
  assert.match(out, /\[main\]\(herdr-file:\/\/C%3A%2FUsers%2Frisha%2Fmain\.js\)/);
  assert.match(out, /https:\/\/example\.com\/a\.py/);
});
