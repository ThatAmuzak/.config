export function stripInsertedNewline(prev, cur, prevRange = null) {
  if (typeof prev !== "string" || typeof cur !== "string") {
    return { found: false, text: typeof cur === "string" ? cur : "", index: -1 };
  }
  if (
    prevRange &&
    Number.isFinite(prevRange.start) &&
    Number.isFinite(prevRange.end) &&
    prevRange.end > prevRange.start
  ) {
    const s = Math.max(0, Math.min(prevRange.start, prev.length));
    const e = Math.max(s, Math.min(prevRange.end, prev.length));
    const withLf = prev.slice(0, s) + "\n" + prev.slice(e);
    const withCrLf = prev.slice(0, s) + "\r\n" + prev.slice(e);
    if (cur === withLf || cur === withCrLf) {
      return { found: true, text: prev, index: s };
    }
  }
  if (cur.length === prev.length + 1) {
    let i = 0;
    while (i < prev.length && prev[i] === cur[i]) i += 1;
    if (cur[i] === "\n" && prev.slice(i) === cur.slice(i + 1)) {
      return { found: true, text: prev, index: i };
    }
  }
  if (cur.length === prev.length + 2) {
    let i = 0;
    while (i < prev.length && prev[i] === cur[i]) i += 1;
    if (cur[i] === "\r" && cur[i + 1] === "\n" && prev.slice(i) === cur.slice(i + 2)) {
      return { found: true, text: prev, index: i };
    }
  }
  return { found: false, text: cur, index: -1 };
}

const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

export function deletePrevWord(text, sel = null) {
  const s = typeof text === "string" ? text : "";
  const start = sel && Number.isFinite(sel.start) ? Math.max(0, Math.min(sel.start, s.length)) : s.length;
  const end = sel && Number.isFinite(sel.end) ? Math.max(start, Math.min(sel.end, s.length)) : start;
  if (end > start) {
    return { text: s.slice(0, start) + s.slice(end), cursor: start };
  }
  if (end === 0) return { text: s, cursor: 0 };
  let i = end;
  while (i > 0 && /\s/.test(s[i - 1])) i -= 1;
  if (i > 0 && WORD_CHAR_RE.test(s[i - 1])) {
    while (i > 0 && WORD_CHAR_RE.test(s[i - 1])) i -= 1;
  } else {
    while (i > 0 && !/\s/.test(s[i - 1]) && !WORD_CHAR_RE.test(s[i - 1])) i -= 1;
  }
  return { text: s.slice(0, i) + s.slice(end), cursor: i };
}

// FiraCode Nerd Font metrics: advanceWidth 1200 / unitsPerEm 1950.
export const DEFAULT_MONO_CHAR_WIDTH_RATIO = 1200 / 1950;

export function computeComposerWrapCols(widthPx, fontSize, options = {}) {
  const w = Number.isFinite(widthPx) ? widthPx : 0;
  const fs = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 13;
  const padX = Number.isFinite(options.horizontalPaddingPx) ? options.horizontalPaddingPx : 8;
  const borderX = Number.isFinite(options.borderPx) ? options.borderPx : 2;
  const scrollbarPx = Number.isFinite(options.scrollbarPx) ? options.scrollbarPx : 0;
  const ratio =
    Number.isFinite(options.charWidthRatio) && options.charWidthRatio > 0
      ? options.charWidthRatio
      : DEFAULT_MONO_CHAR_WIDTH_RATIO;
  const usableW = Math.max(1, w - padX - borderX - scrollbarPx);
  return Math.max(8, Math.floor(usableW / (fs * ratio)));
}

const COMBINING_RE = /\p{M}/u;

function isZeroWidthCodePoint(cp) {
  if (cp === 0x0d) return true;
  if (cp < 0x0300) return false;
  return (
    cp === 0x200d ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    cp === 0x2060 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef) ||
    COMBINING_RE.test(String.fromCodePoint(cp))
  );
}

function isWideCodePoint(cp) {
  if (cp < 0x1100) return false;
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa70 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function isRegionalIndicator(cp) {
  return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

function nextCluster(s, i, limit) {
  const c0 = s.charCodeAt(i);
  if (c0 === 0x09) {
    return { start: i, end: i + 1, width: 0, isSpace: true, isTab: true };
  }
  // ASCII fast path: printable ASCII not followed by a combining/non-ASCII code unit.
  if (c0 >= 0x20 && c0 < 0x7f) {
    const nextIdx = i + 1;
    if (nextIdx >= limit || s.charCodeAt(nextIdx) < 0x7f) {
      return { start: i, end: nextIdx, width: 1, isSpace: c0 === 0x20, isTab: false };
    }
  }

  const start = i;
  const cp = s.codePointAt(i);
  const firstLen = cp > 0xffff ? 2 : 1;
  let end = Math.min(limit, i + firstLen);

  const isSpace = cp === 0x20 || (cp >= 0x0a && cp <= 0x0d) || (cp >= 0x80 && /\s/.test(s.slice(start, end)));
  let width = isZeroWidthCodePoint(cp) ? 0 : isWideCodePoint(cp) ? 2 : 1;

  if (isRegionalIndicator(cp) && end < limit) {
    const nextCp = s.codePointAt(end);
    if (isRegionalIndicator(nextCp)) {
      end = Math.min(limit, end + (nextCp > 0xffff ? 2 : 1));
      width = 2;
    }
  }

  while (end < limit) {
    const nextCode = s.charCodeAt(end);
    if (nextCode >= 0x20 && nextCode < 0x7f) break;
    const nextCp = s.codePointAt(end);
    const nextLen = nextCp > 0xffff ? 2 : 1;
    if (nextCp === 0x200d) {
      end = Math.min(limit, end + nextLen);
      if (end < limit) {
        const joinCp = s.codePointAt(end);
        const joinLen = joinCp > 0xffff ? 2 : 1;
        end = Math.min(limit, end + joinLen);
        width = 2;
      }
      continue;
    }
    if (isZeroWidthCodePoint(nextCp)) {
      if (nextCp === 0xfe0f && width === 1) width = 2;
      end = Math.min(limit, end + nextLen);
      continue;
    }
    break;
  }

  return { start, end, width, isSpace, isTab: false };
}

function clusterDisplayWidth(cluster, col, tabWidth) {
  return cluster.isTab ? tabWidth - (col % tabWidth) : cluster.width;
}

function isPureAsciiRange(s, start, end) {
  for (let i = start; i < end; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c >= 0x7f) return false;
  }
  return true;
}

function clampToClusterBoundary(s, row, offset) {
  const limit = row.end;
  if (offset <= row.start) return row.start;
  if (offset >= limit) return limit;
  if (row.ascii) return offset;
  let i = row.start;
  let prev = row.start;
  while (i < limit) {
    const c = nextCluster(s, i, limit);
    if (c.end > offset) return prev;
    if (c.end === offset) return offset;
    prev = c.end;
    i = c.end;
  }
  return limit;
}

function visualColAtOffset(s, row, offset, tabWidth) {
  const clamped = Math.max(row.start, Math.min(offset, row.end));
  if (row.ascii) return clamped - row.start;
  let i = row.start;
  let col = 0;
  while (i < clamped) {
    const c = nextCluster(s, i, row.end);
    if (c.start >= clamped) break;
    col += clusterDisplayWidth(c, col, tabWidth);
    i = c.end;
  }
  return col;
}

function rowMaxCursorOffset(s, row) {
  if (!row.softWrap) return row.end;
  if (row.visEnd < row.end) return row.visEnd;
  if (row.ascii) return Math.max(row.start, row.end - 1);
  let i = row.start;
  let lastStart = row.start;
  while (i < row.end) {
    const c = nextCluster(s, i, row.end);
    lastStart = c.start;
    i = c.end;
  }
  return lastStart;
}

function offsetAtVisualCol(s, row, targetCol, tabWidth) {
  const maxOffset = rowMaxCursorOffset(s, row);
  if (targetCol <= 0 || maxOffset <= row.start) return row.start;
  if (row.ascii) {
    return Math.min(maxOffset, row.start + targetCol);
  }
  let i = row.start;
  let col = 0;
  let bestOffset = row.start;
  let bestDiff = targetCol;
  while (i < maxOffset) {
    const c = nextCluster(s, i, row.end);
    const w = clusterDisplayWidth(c, col, tabWidth);
    const nextCol = col + w;
    const nextOffset = Math.min(c.end, maxOffset);
    const diffStart = Math.abs(targetCol - col);
    const diffEnd = Math.abs(targetCol - nextCol);
    if (diffStart < bestDiff) {
      bestDiff = diffStart;
      bestOffset = c.start;
    }
    if (diffEnd <= bestDiff) {
      bestDiff = diffEnd;
      bestOffset = nextOffset;
    }
    if (nextCol >= targetCol) break;
    col = nextCol;
    i = c.end;
  }
  return bestOffset;
}

let cachedLinesEntry = null;

export function buildVisualLines(s, cols, options = {}) {
  const text = typeof s === "string" ? s : "";
  const maxCols =
    cols === Infinity
      ? Infinity
      : Math.max(1, Math.floor(Number.isFinite(cols) ? cols : 1));
  const tabWidth =
    Number.isFinite(options.tabWidth) && options.tabWidth > 0
      ? Math.floor(options.tabWidth)
      : 4;

  if (
    cachedLinesEntry &&
    cachedLinesEntry.text === text &&
    cachedLinesEntry.maxCols === maxCols &&
    cachedLinesEntry.tabWidth === tabWidth
  ) {
    return cachedLinesEntry.rows;
  }

  const rows = [];
  let lineStart = 0;

  while (lineStart <= text.length) {
    const nl = text.indexOf("\n", lineStart);
    const rawLineEnd = nl === -1 ? text.length : nl;
    const contentEnd =
      rawLineEnd > lineStart && text[rawLineEnd - 1] === "\r"
        ? rawLineEnd - 1
        : rawLineEnd;

    if (contentEnd === lineStart) {
      rows.push({ start: lineStart, end: lineStart, visEnd: lineStart, softWrap: false, ascii: true });
    } else if (maxCols === Infinity) {
      rows.push({
        start: lineStart,
        end: contentEnd,
        visEnd: contentEnd,
        softWrap: false,
        ascii: isPureAsciiRange(text, lineStart, contentEnd),
      });
    } else {
      let segStart = lineStart;
      while (segStart < contentEnd) {
        let i = segStart;
        let col = 0;
        let inSpace = false;
        let wsRunStart = segStart;
        let lastBreak = null;
        let wrapped = false;
        let asciiOnly = true;

        while (i < contentEnd) {
          const code = text.charCodeAt(i);
          if (code >= 0x20 && code < 0x7f && (i + 1 >= contentEnd || text.charCodeAt(i + 1) < 0x7f)) {
            if (col + 1 > maxCols && i > segStart) {
              if (code === 0x20) {
                let nextSegStart = i + 1;
                while (nextSegStart < contentEnd && text.charCodeAt(nextSegStart) === 0x20) {
                  nextSegStart += 1;
                }
                while (nextSegStart < contentEnd) {
                  const ws = nextCluster(text, nextSegStart, contentEnd);
                  if (!ws.isSpace) break;
                  nextSegStart = ws.end;
                }
                const visEnd = inSpace ? wsRunStart : i;
                if (nextSegStart >= contentEnd) {
                  rows.push({ start: segStart, end: contentEnd, visEnd, softWrap: false, ascii: asciiOnly });
                  segStart = contentEnd;
                } else {
                  rows.push({ start: segStart, end: nextSegStart, visEnd, softWrap: true, ascii: asciiOnly });
                  segStart = nextSegStart;
                }
              } else if (lastBreak && lastBreak.breakStart > segStart) {
                rows.push({
                  start: segStart,
                  end: lastBreak.breakStart,
                  visEnd: lastBreak.visEnd,
                  softWrap: true,
                  ascii: asciiOnly,
                });
                segStart = lastBreak.breakStart;
              } else {
                rows.push({
                  start: segStart,
                  end: i,
                  visEnd: i,
                  softWrap: true,
                  ascii: asciiOnly,
                });
                segStart = i;
              }
              wrapped = true;
              break;
            }
            col += 1;
            if (code === 0x20) {
              if (!inSpace) {
                wsRunStart = i;
                inSpace = true;
              }
              lastBreak = { breakStart: i + 1, visEnd: wsRunStart };
            } else {
              inSpace = false;
            }
            i += 1;
            continue;
          }

          asciiOnly = false;
          const c = nextCluster(text, i, contentEnd);
          const w = clusterDisplayWidth(c, col, tabWidth);

          if (col + w > maxCols && i > segStart) {
            if (c.isSpace) {
              let nextSegStart = c.end;
              while (nextSegStart < contentEnd) {
                const ws = nextCluster(text, nextSegStart, contentEnd);
                if (!ws.isSpace) break;
                nextSegStart = ws.end;
              }
              const visEnd = inSpace ? wsRunStart : c.start;
              if (nextSegStart >= contentEnd) {
                rows.push({ start: segStart, end: contentEnd, visEnd, softWrap: false, ascii: false });
                segStart = contentEnd;
              } else {
                rows.push({ start: segStart, end: nextSegStart, visEnd, softWrap: true, ascii: false });
                segStart = nextSegStart;
              }
            } else if (lastBreak && lastBreak.breakStart > segStart) {
              rows.push({
                start: segStart,
                end: lastBreak.breakStart,
                visEnd: lastBreak.visEnd,
                softWrap: true,
                ascii: false,
              });
              segStart = lastBreak.breakStart;
            } else {
              rows.push({
                start: segStart,
                end: c.start,
                visEnd: c.start,
                softWrap: true,
                ascii: false,
              });
              segStart = c.start;
            }
            wrapped = true;
            break;
          }

          col += w;
          if (c.isSpace) {
            if (!inSpace) {
              wsRunStart = c.start;
              inSpace = true;
            }
            lastBreak = { breakStart: c.end, visEnd: wsRunStart };
          } else {
            inSpace = false;
          }
          i = c.end;
        }

        if (!wrapped) {
          rows.push({ start: segStart, end: contentEnd, visEnd: contentEnd, softWrap: false, ascii: asciiOnly });
          break;
        }
      }
    }

    if (nl === -1) break;
    lineStart = nl + 1;
  }

  cachedLinesEntry = { text, maxCols, tabWidth, rows };
  return rows;
}

export function moveCursorVertically(text, cursor, direction, wrapCols = 0, options = {}) {
  const s = typeof text === "string" ? text : "";
  const pos = Number.isFinite(cursor) ? Math.max(0, Math.min(cursor, s.length)) : s.length;
  const tabWidth =
    Number.isFinite(options.tabWidth) && options.tabWidth > 0
      ? Math.floor(options.tabWidth)
      : 4;
  const effectiveCols = Number.isFinite(wrapCols) && wrapCols > 0 ? wrapCols : Infinity;
  const rows = buildVisualLines(s, effectiveCols, { tabWidth });

  let rowIdx = rows.length - 1;
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    if (r.softWrap ? pos >= r.start && pos < r.end : pos >= r.start && pos <= r.end) {
      rowIdx = i;
      break;
    }
  }
  const curRow = rows[rowIdx];
  const safePos = clampToClusterBoundary(s, curRow, Math.min(pos, curRow.end));
  const currentCol = visualColAtOffset(s, curRow, safePos, tabWidth);
  const targetCol = Number.isFinite(options.desiredCol) ? options.desiredCol : currentCol;

  if (direction === "up") {
    if (rowIdx === 0) {
      return { boundary: true, cursor: 0, moved: pos !== 0, visualCol: targetCol };
    }
    const nextCursor = offsetAtVisualCol(s, rows[rowIdx - 1], targetCol, tabWidth);
    return { boundary: false, cursor: nextCursor, moved: nextCursor !== pos, visualCol: targetCol };
  }

  if (rowIdx === rows.length - 1) {
    return { boundary: true, cursor: s.length, moved: pos !== s.length, visualCol: targetCol };
  }
  const nextCursor = offsetAtVisualCol(s, rows[rowIdx + 1], targetCol, tabWidth);
  return { boundary: false, cursor: nextCursor, moved: nextCursor !== pos, visualCol: targetCol };
}

export function parseCommandArgv(cmd) {
  const s = String(cmd || "").trim();
  if (!s) return [];
  const argv = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = "";
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        argv.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) argv.push(cur);
  return argv;
}
