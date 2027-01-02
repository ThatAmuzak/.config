import test from "node:test";
import assert from "node:assert/strict";
import { buildFlatRows, collectUnresolvedMediaPaths } from "../format.js";

function makeMediaMeta() {
  return new Map([
    [
      "c:/tmp/shot.png",
      {
        kind: "image",
        path: "C:/tmp/shot.png",
        previewPath: "data/agent-daemon/media-cache/shot.png",
        mimeType: "image/png",
        name: "shot.png",
        sizeBytes: 2048,
        width: 400,
        height: 200,
        exists: true,
      },
    ],
    [
      "c:/tmp/demo.mp4",
      {
        kind: "video",
        path: "C:/tmp/demo.mp4",
        previewPath: null,
        posterPath: "data/agent-daemon/media-cache/demo.jpg",
        mimeType: "video/mp4",
        name: "demo.mp4",
        sizeBytes: 102400,
        exists: true,
      },
    ],
    [
      "c:/tmp/track.mp3",
      {
        kind: "audio",
        path: "C:/tmp/track.mp3",
        previewPath: null,
        mimeType: "audio/mpeg",
        name: "track.mp3",
        sizeBytes: 51200,
        exists: true,
      },
    ],
  ]);
}

test("collectUnresolvedMediaPaths includes image, video, and audio paths from user and assistant text", () => {
  const items = [
    {
      id: "u1",
      role: "user",
      text: "Check C:/tmp/shot.png please",
    },
    {
      id: "a1",
      role: "assistant",
      done: true,
      blocks: [
        {
          type: "text",
          text: [
            "Rendered `C:/tmp/demo.mp4` and [track](C:/tmp/track.mp3).",
            "```txt",
            "C:/tmp/ignored-in-code.png",
            "```",
          ].join("\n"),
        },
      ],
    },
  ];

  const paths = collectUnresolvedMediaPaths(items, "C:/repo", "C:/Users/me", new Map());
  assert.deepEqual(paths, ["C:/tmp/shot.png", "C:/tmp/track.mp3", "C:/tmp/demo.mp4"]);
});

test("buildFlatRows renders inline media cards for completed assistant image, video, and audio paths", () => {
  const mediaMeta = makeMediaMeta();
  const completedItems = [
    {
      id: "a1",
      role: "assistant",
      done: true,
      blocks: [
        {
          type: "text",
          text: "Outputs: C:/tmp/shot.png, `C:/tmp/demo.mp4`, and [audio](C:/tmp/track.mp3).",
        },
      ],
    },
  ];

  const rows = buildFlatRows(completedItems, { cwd: "C:/repo", widthPx: 720, mediaMeta });
  const cards = rows.filter((r) => r.kind === "media-card");
  assert.deepEqual(
    cards.map((c) => [c.mediaKind, c.filePath]),
    [
      ["audio", "C:/tmp/track.mp3"],
      ["video", "C:/tmp/demo.mp4"],
      ["image", "C:/tmp/shot.png"],
    ]
  );

  // Streaming assistant text should not emit inline media cards before completion.
  const streamingRows = buildFlatRows(
    [{ ...completedItems[0], done: false }],
    { cwd: "C:/repo", widthPx: 720, mediaMeta }
  );
  assert.equal(streamingRows.filter((r) => r.kind === "media-card").length, 0);
});

test("buildFlatRows deduplicates assistant text media cards against read-tool cards in the same turn (including rowCache)", () => {
  const mediaMeta = makeMediaMeta();
  const rowCache = new WeakMap();

  const readTool = {
    id: "t1",
    role: "tool",
    toolCallId: "t1",
    toolName: "read",
    filePath: "C:/tmp/shot.png",
    args: { path: "C:/tmp/shot.png" },
    status: "done",
    _rev: 1,
  };
  const asst1 = {
    id: "a1",
    role: "assistant",
    done: true,
    _rev: 1,
    blocks: [{ type: "text", text: "Inspected C:/tmp/shot.png and generated C:/tmp/track.mp3." }],
  };
  const summary = { id: "s1", role: "turn_summary", durationMs: 2000, ts: 2000, _rev: 1 };
  const user2 = { id: "u2", role: "user", text: "Show shot again", ts: 3000, _rev: 1 };
  const asst2 = {
    id: "a2",
    role: "assistant",
    done: true,
    _rev: 1,
    blocks: [{ type: "text", text: "Here it is again: C:/tmp/shot.png" }],
  };

  // First build before media resolves (empty meta).
  const initialRows = buildFlatRows([readTool, asst1, summary, user2, asst2], {
    cwd: "C:/repo",
    widthPx: 720,
    mediaMeta: new Map(),
    mediaVersion: 0,
    rowCache,
  });
  assert.equal(initialRows.filter((r) => r.kind === "media-card").length, 0);

  // Second build after media resolves with rowCache populated.
  const rows = buildFlatRows([readTool, asst1, summary, user2, asst2], {
    cwd: "C:/repo",
    widthPx: 720,
    mediaMeta,
    mediaVersion: 1,
    rowCache,
  });
  const cards = rows.filter((r) => r.kind === "media-card");
  assert.deepEqual(
    cards.map((c) => [c.key, c.filePath]),
    [
      ["media:tool:t1:0", "C:/tmp/shot.png"],
      ["media:md:a1:0:1", "C:/tmp/track.mp3"],
      ["media:md:a2:0:0", "C:/tmp/shot.png"],
    ]
  );

  // Failed read tool emits no card, so assistant text still renders the image card.
  const failedRead = { ...readTool, status: "error", _rev: 2 };
  const failRows = buildFlatRows([failedRead, asst1], {
    cwd: "C:/repo",
    widthPx: 720,
    mediaMeta,
    mediaVersion: 1,
    rowCache,
  });
  const failCards = failRows.filter((r) => r.kind === "media-card");
  assert.deepEqual(
    failCards.map((c) => [c.key, c.filePath]),
    [
      ["media:md:a1:0:0", "C:/tmp/shot.png"],
      ["media:md:a1:0:1", "C:/tmp/track.mp3"],
    ]
  );
});
