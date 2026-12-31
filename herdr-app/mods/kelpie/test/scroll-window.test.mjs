import test from "node:test";
import assert from "node:assert/strict";
import {
  WINDOW_BASE_SIZE,
  WINDOW_MAX_SIZE,
  WINDOW_SHIFT_STEP,
  applyRowSizeChange,
  applyScrollSync,
  clearScrollMeasurements,
  computePrefetchPx,
  computeVisibleWindowBounds,
  createScrollWindowState,
  ensurePrefixHeights,
  findRowIndexAtY,
  getRowHeight,
  resetScrollWindowState,
  rowHeightSig,
} from "../scroll-window.js";

function makeRows(count, height = 50) {
  const rows = [];
  for (let i = 0; i < count; i++) {
    rows.push({ key: `r:${i}`, kind: "md", text: `row ${i}`, height });
  }
  return rows;
}

function makeIndexMap(rows) {
  const map = new Map();
  for (let i = 0; i < rows.length; i++) map.set(rows[i].key, i);
  return map;
}

test("small timelines render all rows with zero top spacer", () => {
  const state = createScrollWindowState();
  const rows = makeRows(40, 30);
  const bounds = computeVisibleWindowBounds(state, rows);
  assert.deepEqual(bounds, { start: 0, end: 40, topSpacerH: 0, bottomSpacerH: 8 });
  assert.equal(state.winStart, 0);
  assert.equal(state.winEnd, null);
});

test("prefixHeights and findRowIndexAtY use measured heights when signature matches", () => {
  const state = createScrollWindowState();
  const rows = makeRows(10, 40);
  state.measuredHeights.set("r:2", { h: 100, sig: "5" }); // "row 2".length === 5
  state.measuredHeights.set("r:3", { h: 200, sig: "999" }); // mismatched sig ignored

  const arr = ensurePrefixHeights(state, rows);
  assert.equal(arr[0], 0);
  assert.equal(arr[2], 80);
  assert.equal(arr[3], 180);
  assert.equal(arr[4], 220);
  assert.equal(getRowHeight(state, rows[2]), 100);
  assert.equal(getRowHeight(state, rows[3]), 40);

  assert.equal(findRowIndexAtY(state, rows, 0), 0);
  assert.equal(findRowIndexAtY(state, rows, 79), 1);
  assert.equal(findRowIndexAtY(state, rows, 80), 2);
  assert.equal(findRowIndexAtY(state, rows, 179), 2);
  assert.equal(findRowIndexAtY(state, rows, 180), 3);
  assert.equal(findRowIndexAtY(state, rows, 9999), 9);
});

test("computePrefetchPx respects min floor and viewport multiplier", () => {
  assert.equal(computePrefetchPx(400), 700);
  assert.equal(computePrefetchPx(800), 1000);
});

test("upward scroll prepends with soft-cap hysteresis before evicting bottom", () => {
  const state = createScrollWindowState();
  const rows = makeRows(400, 50); // total 20000px
  state.winStart = 280;
  state.winEnd = null;
  const b0 = computeVisibleWindowBounds(state, rows);
  assert.equal(b0.start, 280);
  assert.equal(b0.end, 400);
  assert.equal(b0.topSpacerH, 280 * 50);
  assert.equal(b0.bottomSpacerH, 8);

  // Near top edge of current window -> prepend 40 without evicting bottom (160 <= 200)
  const r1 = applyScrollSync(state, rows, {
    offset: { y: b0.topSpacerH + 200 },
    viewport: { height: 600 },
    content: { height: 20008 },
  });
  assert.equal(r1.changed, true);
  assert.equal(r1.reason, "prepend");
  assert.equal(r1.autoFollow, false);
  assert.equal(state.winStart, 240);
  assert.equal(state.winEnd, null);

  // Prepend again -> 200 rows (still at soft cap)
  const b1 = computeVisibleWindowBounds(state, rows);
  const r2 = applyScrollSync(state, rows, {
    offset: { y: b1.topSpacerH + 100 },
    viewport: { height: 600 },
    content: { height: 20008 },
  });
  assert.equal(r2.changed, true);
  assert.equal(state.winStart, 200);
  assert.equal(state.winEnd, null);

  // Prepend again -> exceeds WINDOW_MAX_SIZE (200), evicts from bottom
  const b2 = computeVisibleWindowBounds(state, rows);
  const r3 = applyScrollSync(state, rows, {
    offset: { y: b2.topSpacerH + 100 },
    viewport: { height: 600 },
    content: { height: 20008 },
  });
  assert.equal(r3.changed, true);
  assert.equal(r3.reason, "prepend");
  assert.equal(state.winStart, 160);
  assert.equal(state.winEnd, 160 + WINDOW_MAX_SIZE);
});

test("downward scroll appends and evicts top after exceeding soft cap", () => {
  const state = createScrollWindowState();
  const rows = makeRows(400, 50);
  state.winStart = 40;
  state.winEnd = 240;
  const b0 = computeVisibleWindowBounds(state, rows);
  const renderedH = 200 * 50;

  const r1 = applyScrollSync(state, rows, {
    offset: { y: b0.topSpacerH + renderedH - 700 },
    viewport: { height: 600 },
    content: { height: 20008 },
  });
  assert.equal(r1.changed, true);
  assert.equal(r1.reason, "append");
  assert.equal(state.winEnd, 280);
  assert.equal(state.winStart, 80);
});

test("large scrollbar jump re-centers window and resets topSpacerDrift", () => {
  const state = createScrollWindowState();
  const rows = makeRows(400, 50);
  state.winStart = 280;
  state.winEnd = null;
  state.topSpacerDrift = -120;

  const r = applyScrollSync(state, rows, {
    offset: { y: 5000 }, // 5000 - (-120) = 5120 -> row 102
    viewport: { height: 600 },
    content: { height: 20008 },
  });
  assert.equal(r.changed, true);
  assert.equal(r.reason, "jump");
  assert.equal(state.topSpacerDrift, 0);
  const expectedStart = 102 - Math.floor(WINDOW_BASE_SIZE * 0.4);
  assert.equal(state.winStart, expectedStart);
  assert.equal(state.winEnd, expectedStart + WINDOW_BASE_SIZE);
});

test("selection drag suppresses window shifts", () => {
  const state = createScrollWindowState();
  const rows = makeRows(400, 50);
  state.winStart = 280;
  state.winEnd = null;
  const r = applyScrollSync(
    state,
    rows,
    { offset: { y: 0 }, viewport: { height: 600 }, content: { height: 20008 } },
    { pointerInContent: true }
  );
  assert.equal(r.changed, false);
  assert.equal(r.reason, "selection-drag");
});

test("topSpacerDrift absorbs error above viewport and resets at winStart === 0", () => {
  const state = createScrollWindowState();
  const rows = makeRows(300, 50);
  const idxMap = makeIndexMap(rows);
  state.winStart = 100;
  state.winEnd = 220;
  const bounds = computeVisibleWindowBounds(state, rows);
  state.topSpacerHeight = bounds.topSpacerH;

  // Row 100 sits above offset.y = 5300 and grew from 50 -> 80 (+30)
  const r = applyRowSizeChange(state, rows, idxMap, "r:100", 80, 5300, false);
  assert.equal(r.measured, true);
  assert.equal(r.driftChanged, true);
  assert.equal(state.topSpacerDrift, -30);

  // When window reaches winStart === 0, drift resets to 0
  state.winStart = 0;
  state.winEnd = 120;
  const bTop = computeVisibleWindowBounds(state, rows);
  assert.equal(state.topSpacerDrift, 0);
  assert.equal(bTop.topSpacerH, 0);
});

test("last-row size change triggers tailFollow when autoFollow is true", () => {
  const state = createScrollWindowState();
  const rows = makeRows(200, 50);
  const idxMap = makeIndexMap(rows);
  const r = applyRowSizeChange(state, rows, idxMap, "r:199", 95, 9000, true);
  assert.equal(r.measured, true);
  assert.equal(r.tailFollow, true);
  assert.equal(r.driftChanged, false);
});

test("resetScrollWindowState and clearScrollMeasurements reset state cleanly", () => {
  const state = createScrollWindowState();
  state.winStart = 50;
  state.winEnd = 170;
  state.topSpacerDrift = -40;
  state.measuredHeights.set("r:1", { h: 80, sig: "1" });

  clearScrollMeasurements(state);
  assert.equal(state.measuredHeights.size, 0);
  assert.equal(state.topSpacerDrift, 0);
  assert.equal(state.prefixDirty, true);
  assert.equal(state.winStart, 50);

  state.measuredHeights.set("r:2", { h: 90, sig: "1" });
  resetScrollWindowState(state, true);
  assert.equal(state.winStart, 0);
  assert.equal(state.winEnd, null);
  assert.equal(state.measuredHeights.size, 0);
  assert.equal(state.topSpacerDrift, 0);
});

test("window shift step constant matches spec", () => {
  assert.equal(WINDOW_BASE_SIZE, 120);
  assert.equal(WINDOW_MAX_SIZE, 200);
  assert.equal(WINDOW_SHIFT_STEP, 40);
});

test("batched on_size_change above viewport does not double-count prior growth or shrink", () => {
  // Growth batch: rows 60..99 grow by +20 each above offsetY = 5000 (row 100 starts at 5000)
  const sGrow = createScrollWindowState();
  const rowsGrow = makeRows(300, 50);
  const idxGrow = makeIndexMap(rowsGrow);
  sGrow.winStart = 60;
  sGrow.winEnd = 180;
  const bGrow = computeVisibleWindowBounds(sGrow, rowsGrow, false);
  sGrow.topSpacerHeight = bGrow.topSpacerH;

  let driftUpdates = 0;
  for (let i = 60; i < 100; i++) {
    const res = applyRowSizeChange(sGrow, rowsGrow, idxGrow, `r:${i}`, 70, 5000, false);
    assert.equal(res.measured, true);
    if (res.driftChanged) driftUpdates++;
  }
  assert.equal(driftUpdates, 40);
  assert.equal(sGrow.topSpacerDrift, -800);

  // Shrink batch: rows 60..99 shrink by -20 each; row 100 (at 5000) must NOT be misclassified
  const sShrink = createScrollWindowState();
  const rowsShrink = makeRows(300, 50);
  const idxShrink = makeIndexMap(rowsShrink);
  sShrink.winStart = 60;
  sShrink.winEnd = 180;
  const bShrink = computeVisibleWindowBounds(sShrink, rowsShrink, false);
  sShrink.topSpacerHeight = bShrink.topSpacerH;

  for (let i = 60; i < 100; i++) {
    applyRowSizeChange(sShrink, rowsShrink, idxShrink, `r:${i}`, 30, 5000, false);
  }
  assert.equal(sShrink.topSpacerDrift, 800);
  // Row 100 sits at anchored y = 5000..5050, which is INSIDE viewport (> 5000 + 4)
  const r100 = applyRowSizeChange(sShrink, rowsShrink, idxShrink, "r:100", 80, 5000, false);
  assert.equal(r100.driftChanged, false);
  assert.equal(sShrink.topSpacerDrift, 800);
});

test("topSpacerDrift does not accumulate negative when topSpacer is already clamped at 0", () => {
  const state = createScrollWindowState();
  const rows = makeRows(200, 10); // winStart=10 -> arr[10]=100
  const idxMap = makeIndexMap(rows);
  state.winStart = 10;
  state.winEnd = 130;
  state.topSpacerDrift = -100; // rawTop is already 0
  ensurePrefixHeights(state, rows);

  const res = applyRowSizeChange(state, rows, idxMap, "r:10", 30, 500, false);
  assert.equal(res.measured, true);
  assert.equal(res.driftChanged, false);
  assert.equal(state.topSpacerDrift, -100);
});

test("tall viewport with short rows respects scrollDir and never ping-pongs", () => {
  const state = createScrollWindowState();
  const rows = makeRows(400, 20); // 120 rows = 2400px, 200 rows = 4000px
  state.winStart = 100;
  state.winEnd = 300;
  const b0 = computeVisibleWindowBounds(state, rows, false);
  const vp = { height: 1200 };
  const content = { height: 8008 };

  // Scrolling down near middle of window must NOT prepend
  const rDown = applyScrollSync(
    state,
    rows,
    { offset: { y: b0.topSpacerH + 2200 }, viewport: vp, content },
    { scrollDir: "down", autoFollow: false }
  );
  if (rDown.changed) {
    assert.equal(rDown.reason, "append");
    assert.ok(state.winEnd > 300);
  } else {
    assert.equal(rDown.reason, "in-bounds");
  }

  // Scrolling up near top edge must prepend, not append
  const b1 = computeVisibleWindowBounds(state, rows, false);
  const rUp = applyScrollSync(
    state,
    rows,
    { offset: { y: b1.topSpacerH + 50 }, viewport: vp, content },
    { scrollDir: "up", autoFollow: false }
  );
  assert.equal(rUp.changed, true);
  assert.equal(rUp.reason, "prepend");
});

test("streaming growth with autoFollow=false keeps row 0 pinned instead of evicting it", () => {
  const state = createScrollWindowState();
  const rows = makeRows(205, 40);
  state.winStart = 0;
  state.winEnd = null;

  const b = computeVisibleWindowBounds(state, rows, false);
  assert.equal(b.start, 0);
  assert.equal(b.end, WINDOW_MAX_SIZE);
  assert.equal(state.winStart, 0);
  assert.equal(state.winEnd, WINDOW_MAX_SIZE);
});

test("timeline shrink below winEnd resets state.winEnd to null", () => {
  const state = createScrollWindowState();
  state.winStart = 80;
  state.winEnd = 250;
  const rows = makeRows(200, 40);

  const b = computeVisibleWindowBounds(state, rows, false);
  assert.equal(b.end, 200);
  assert.equal(state.winEnd, null);
});

test("empty timeline and boundary row counts", () => {
  const state = createScrollWindowState();
  assert.deepEqual(computeVisibleWindowBounds(state, []), {
    start: 0,
    end: 0,
    topSpacerH: 0,
    bottomSpacerH: 8,
  });

  for (const count of [119, 120]) {
    const s = createScrollWindowState();
    const b = computeVisibleWindowBounds(s, makeRows(count, 20));
    assert.equal(b.start, 0);
    assert.equal(b.end, count);
    assert.equal(b.topSpacerH, 0);
  }

  const s121 = createScrollWindowState();
  s121.winStart = 1;
  s121.winEnd = null;
  const b121 = computeVisibleWindowBounds(s121, makeRows(121, 20), true);
  assert.equal(b121.start, 1);
  assert.equal(b121.end, 121);

  const s201 = createScrollWindowState();
  s201.winStart = 0;
  s201.winEnd = null;
  const b201 = computeVisibleWindowBounds(s201, makeRows(201, 20), true);
  assert.equal(b201.start, 1);
  assert.equal(b201.end, 201);
});

test("scrollbar jumps to bottom and top edges update autoFollow accurately", () => {
  const state = createScrollWindowState();
  const rows = makeRows(400, 50); // total 20000
  state.winStart = 0;
  state.winEnd = 120;

  const rBottom = applyScrollSync(state, rows, {
    offset: { y: 19408 },
    viewport: { height: 600 },
    content: { height: 20008 },
  });
  assert.equal(rBottom.changed, true);
  assert.equal(rBottom.reason, "jump");
  assert.equal(rBottom.autoFollow, true);
  assert.equal(state.winEnd, null);

  const rTop = applyScrollSync(state, rows, {
    offset: { y: 0 },
    viewport: { height: 600 },
    content: { height: 20008 },
  });
  assert.equal(rTop.changed, true);
  assert.equal(rTop.reason, "jump");
  assert.equal(rTop.autoFollow, false);
  assert.equal(state.winStart, 0);
});

test("invalid or sub-threshold applyRowSizeChange inputs are ignored and rowHeightSig covers all kinds", () => {
  const state = createScrollWindowState();
  const rows = makeRows(10, 40);
  const idxMap = makeIndexMap(rows);

  assert.equal(applyRowSizeChange(state, rows, idxMap, "r:0", NaN, 0, false).measured, false);
  assert.equal(applyRowSizeChange(state, rows, idxMap, "r:0", 0, 0, false).measured, false);
  assert.equal(applyRowSizeChange(state, rows, idxMap, "r:0", -5, 0, false).measured, false);
  assert.equal(applyRowSizeChange(state, rows, idxMap, "r:0", 40.5, 0, false).measured, false);
  assert.equal(applyRowSizeChange(state, rows, idxMap, "missing", 100, 0, false).measured, false);

  assert.equal(rowHeightSig({ kind: "user", item: { text: "hello" } }), "5");
  assert.equal(rowHeightSig({ kind: "tool-hdr", expanded: true, summary: "abc" }), "1:3");
  assert.equal(rowHeightSig({ kind: "tool-hdr", expanded: false, summary: "abc" }), "0:3");
  assert.equal(rowHeightSig({ kind: "tool-diff", diff: { text: "abcd" } }), "4");
  assert.equal(rowHeightSig({ kind: "notice", text: "warn" }), "4");
  assert.equal(rowHeightSig({ kind: "error", text: "boom!" }), "5");
  assert.equal(rowHeightSig({ kind: "cot-line", text: "hmm" }), "3");
  assert.equal(rowHeightSig({ kind: "code-line", text: "const x=1" }), "9");
  assert.equal(rowHeightSig({ kind: "tool-out", text: "ok" }), "2");
  assert.equal(rowHeightSig({ kind: "md", text: "hi" }), "2");
  assert.equal(rowHeightSig({ kind: "spacer" }), "s");
});
