export const WINDOW_BASE_SIZE = 120;
export const WINDOW_MAX_SIZE = 200;
export const WINDOW_SHIFT_STEP = 40;
export const MIN_PREFETCH_PX = 700;
export const PREFETCH_VIEWPORT_FACTOR = 1.25;
export const BOTTOM_SPACER_PAD_PX = 8;

export function createScrollWindowState(opts = {}) {
  return {
    windowBaseSize: opts.windowBaseSize ?? WINDOW_BASE_SIZE,
    windowMaxSize: opts.windowMaxSize ?? WINDOW_MAX_SIZE,
    windowShiftStep: opts.windowShiftStep ?? WINDOW_SHIFT_STEP,
    winStart: 0,
    winEnd: null,
    measuredHeights: new Map(),
    prefixHeights: new Float64Array(1),
    prefixDirty: true,
    topSpacerDrift: 0,
    topSpacerHeight: 0,
  };
}

export function resetScrollWindowState(state, clearMeasurements = true) {
  state.winStart = 0;
  state.winEnd = null;
  state.topSpacerDrift = 0;
  state.topSpacerHeight = 0;
  state.prefixDirty = true;
  if (clearMeasurements) {
    state.measuredHeights.clear();
  }
}

export function clearScrollMeasurements(state) {
  state.measuredHeights.clear();
  state.topSpacerDrift = 0;
  state.prefixDirty = true;
}

export function rowHeightSig(row) {
  if (!row) return "s";
  if (row.kind === "md" || row.kind === "cot-line" || row.kind === "code-line" || row.kind === "tool-out") {
    return `${row.text?.length || 0}`;
  }
  if (row.kind === "user") {
    const len = row.item?.text?.length || 0;
    return row.mathSig ? `${len}:${row.mathSig}` : `${len}`;
  }
  if (row.kind === "math-block" || row.kind === "math-chip") {
    return row.svgPath ? `${row.svgW}x${row.svgH}` : row.error ? "err" : `raw:${row.tex?.length || 0}`;
  }
  if (row.kind === "tool-hdr") return `${row.expanded ? 1 : 0}:${row.summary?.length || 0}`;
  if (row.kind === "tool-diff") return `${row.diff?.text?.length || 0}`;
  if (row.kind === "turn-summary") return `${row.durationMs || 0}:${row.ts || 0}`;
  if (row.kind === "notice" || row.kind === "error") return `${row.text?.length || 0}`;
  return "s";
}

export function getRowHeight(state, row) {
  if (!row) return 24;
  const m = state.measuredHeights.get(row.key);
  if (m && m.sig === rowHeightSig(row)) return m.h;
  return row.height || 24;
}

export function ensurePrefixHeights(state, rows) {
  const n = rows.length;
  if (!state.prefixDirty && state.prefixHeights.length === n + 1) return state.prefixHeights;
  const arr = new Float64Array(n + 1);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    arr[i] = acc;
    acc += getRowHeight(state, rows[i]);
  }
  arr[n] = acc;
  state.prefixHeights = arr;
  state.prefixDirty = false;
  return arr;
}

export function findRowIndexAtY(state, rows, targetY) {
  if (rows.length === 0) return 0;
  const arr = ensurePrefixHeights(state, rows);
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid + 1] <= targetY) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, Math.min(rows.length - 1, lo));
}

export function computeVisibleWindowBounds(state, rows, autoFollow = true) {
  const total = rows.length;
  if (total === 0) {
    state.winStart = 0;
    state.winEnd = null;
    state.topSpacerDrift = 0;
    return { start: 0, end: 0, topSpacerH: 0, bottomSpacerH: BOTTOM_SPACER_PAD_PX };
  }
  if (total <= state.windowBaseSize) {
    state.winStart = 0;
    state.winEnd = null;
    state.topSpacerDrift = 0;
    return { start: 0, end: total, topSpacerH: 0, bottomSpacerH: BOTTOM_SPACER_PAD_PX };
  }
  let end =
    state.winEnd === null
      ? total
      : Math.max(state.windowBaseSize, Math.min(total, state.winEnd));
  let start =
    state.winEnd === null
      ? Math.max(0, Math.min(state.winStart, total - state.windowBaseSize))
      : Math.max(0, Math.min(state.winStart, end - state.windowBaseSize));

  if (end - start > state.windowMaxSize) {
    if (autoFollow) {
      start = end - state.windowMaxSize;
    } else {
      end = Math.min(total, start + state.windowMaxSize);
    }
  }
  state.winStart = start;
  state.winEnd = end >= total ? null : end;

  const arr = ensurePrefixHeights(state, rows);
  if (start === 0) state.topSpacerDrift = 0;
  const rawTop = arr[start] + state.topSpacerDrift;
  const topSpacerH = start === 0 ? 0 : Math.max(0, Math.round(rawTop));
  const bottomSpacerH = Math.max(
    BOTTOM_SPACER_PAD_PX,
    Math.round(arr[total] - arr[end]) + BOTTOM_SPACER_PAD_PX
  );
  return { start, end, topSpacerH, bottomSpacerH };
}

export function computePrefetchPx(viewportHeight) {
  return Math.max(MIN_PREFETCH_PX, Math.round((viewportHeight || 0) * PREFETCH_VIEWPORT_FACTOR));
}

export function applyScrollSync(state, rows, metrics, opts = {}) {
  const total = rows.length;
  if (total <= state.windowBaseSize) return { changed: false, reason: "small" };
  if (opts.pointerInContent) return { changed: false, reason: "selection-drag" };

  const offset = metrics?.offset;
  const vp = metrics?.viewport;
  const content = metrics?.content;
  if (!offset || !vp || !content || vp.height <= 0 || content.height <= 0) {
    return { changed: false, reason: "no-metrics" };
  }

  const autoFollowHint = opts.autoFollow ?? state.winEnd === null;
  const { start, end, topSpacerH, bottomSpacerH } = computeVisibleWindowBounds(state, rows, autoFollowHint);
  const renderedH = Math.max(0, content.height - topSpacerH - bottomSpacerH);
  const prefetchPx = computePrefetchPx(vp.height);
  const maxSafePrefetch = Math.max(160, Math.floor(Math.max(0, renderedH - vp.height) * 0.35));
  const effectivePrefetch = Math.min(prefetchPx, maxSafePrefetch);
  const viewTop = offset.y;
  const viewBottom = offset.y + vp.height;

  // Case 1: Large jump (scrollbar thumb drag landed inside topSpacer or bottomSpacer)
  if (viewBottom < topSpacerH || viewTop > topSpacerH + renderedH) {
    const targetIdx = findRowIndexAtY(state, rows, Math.max(0, viewTop - state.topSpacerDrift));
    const nextStart = Math.max(0, targetIdx - Math.floor(state.windowBaseSize * 0.4));
    const nextEnd = Math.min(total, nextStart + state.windowBaseSize);
    state.winStart = nextStart;
    state.winEnd = nextEnd >= total ? null : nextEnd;
    state.topSpacerDrift = 0;
    const atBottom = nextEnd >= total && viewBottom >= content.height - 16;
    return { changed: true, reason: "jump", autoFollow: atBottom };
  }

  const topDist = viewTop - topSpacerH;
  const bottomDist = topSpacerH + renderedH - viewBottom;
  const needPrepend = start > 0 && topDist < effectivePrefetch;
  const needAppend = end < total && bottomDist < effectivePrefetch;

  if (!needPrepend && !needAppend) return { changed: false, reason: "in-bounds" };

  let doPrepend = needPrepend;
  if (needPrepend && needAppend) {
    if (opts.scrollDir === "down") doPrepend = false;
    else if (opts.scrollDir === "up") doPrepend = true;
    else doPrepend = topDist <= bottomDist;
  }

  if (doPrepend) {
    const nextStart = Math.max(0, start - state.windowShiftStep);
    const nextEnd =
      end - nextStart > state.windowMaxSize
        ? Math.min(total, nextStart + state.windowMaxSize)
        : end;
    state.winStart = nextStart;
    state.winEnd = nextEnd >= total ? null : nextEnd;
    if (nextStart === 0) state.topSpacerDrift = 0;
    return { changed: true, reason: "prepend", autoFollow: false };
  }

  const nextEnd = Math.min(total, end + state.windowShiftStep);
  const nextStart =
    nextEnd - start > state.windowMaxSize
      ? Math.max(0, nextEnd - state.windowMaxSize)
      : start;
  state.winStart = nextStart;
  state.winEnd = nextEnd >= total ? null : nextEnd;
  if (nextStart === 0) state.topSpacerDrift = 0;
  return { changed: true, reason: "append" };
}

export function applyRowSizeChange(state, rows, rowIndexMap, rowKey, measuredH, offsetY, autoFollow) {
  if (!Number.isFinite(measuredH) || measuredH <= 0) {
    return { measured: false, tailFollow: false, driftChanged: false };
  }
  const idx = rowIndexMap.get(rowKey);
  if (idx === undefined) return { measured: false, tailFollow: false, driftChanged: false };
  const row = rows[idx];
  const sig = rowHeightSig(row);
  const prevH = getRowHeight(state, row);
  const dh = measuredH - prevH;
  if (Math.abs(dh) < 0.75) return { measured: false, tailFollow: false, driftChanged: false };

  state.measuredHeights.set(rowKey, { h: measuredH, sig });
  if (!state.prefixDirty && state.prefixHeights.length === rows.length + 1) {
    const arr = state.prefixHeights;
    for (let i = idx + 1; i <= rows.length; i++) arr[i] += dh;
  } else {
    state.prefixDirty = true;
  }

  if (autoFollow && idx >= rows.length - 3) {
    return { measured: true, tailFollow: true, driftChanged: false, dh };
  }

  let driftChanged = false;
  if (state.winStart > 0 && idx >= state.winStart && Number.isFinite(offsetY)) {
    const arr = ensurePrefixHeights(state, rows);
    const anchoredRowBottomY = arr[idx + 1] + state.topSpacerDrift;
    if (anchoredRowBottomY - dh <= offsetY + 4) {
      const currentRawTop = arr[state.winStart] + state.topSpacerDrift;
      if (!(dh > 0 && currentRawTop <= 0)) {
        state.topSpacerDrift -= dh;
        driftChanged = true;
      }
    }
  }
  return { measured: true, tailFollow: false, driftChanged, dh };
}
