export const BUILTIN_COMMANDS = [
  {
    name: "resume",
    description: "Browse and resume a past conversation",
    source: "builtin",
    immediate: true,
  },
  {
    name: "clear",
    description: "Start a fresh conversation",
    source: "builtin",
    immediate: true,
  },
  {
    name: "exit",
    description: "Close this agent session",
    source: "builtin",
    immediate: true,
  },
  {
    name: "quit",
    description: "Close this agent session",
    source: "builtin",
    immediate: true,
  },
  {
    name: "copy",
    description: "Copy last assistant message to clipboard",
    source: "builtin",
    immediate: true,
  },
];

function isSegmentBoundaryChar(ch) {
  return ch === "/" || ch === "\\" || ch === ":";
}

function isWordBoundaryChar(ch) {
  return (
    isSegmentBoundaryChar(ch) ||
    ch === "-" ||
    ch === "_" ||
    ch === "." ||
    ch === " " ||
    ch === "\t"
  );
}

function splitOrderlessTerms(query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return [];
  return q.split(/\s+/).filter(Boolean);
}

function scoreFlexTerm(t, term) {
  let qi = 0;
  let score = 0;
  let prevMatch = -2;
  let firstMatch = -1;
  for (let ti = 0; ti < t.length && qi < term.length; ti++) {
    if (t[ti] !== term[qi]) continue;
    if (firstMatch === -1) firstMatch = ti;
    score += 4;
    if (ti === prevMatch + 1) score += 6;
    if (ti === 0) {
      score += 8;
    } else if (isSegmentBoundaryChar(t[ti - 1])) {
      score += 6;
    } else if (isWordBoundaryChar(t[ti - 1])) {
      score += 4;
    }
    prevMatch = ti;
    qi += 1;
  }
  if (qi < term.length) return -1;
  const span = prevMatch - firstMatch + 1;
  const gapPenalty = Math.max(0, span - term.length) * 1.5;
  const raw = score - gapPenalty - firstMatch * 0.25 - t.length * 0.02;
  // Cap flex strictly below literal substring matches (tier >= 400).
  return Math.max(1, Math.min(280, raw));
}

function scoreOrderlessTermInText(text, term, allowFlex = true) {
  const t = String(text || "").toLowerCase();
  if (!t || !term) return -1;
  if (t === term) return 1200;

  let bestLiteral = -1;
  let searchFrom = 0;
  while (searchFrom <= t.length - term.length) {
    const idx = t.indexOf(term, searchFrom);
    if (idx === -1) break;
    let candidate;
    if (idx === 0) {
      candidate = 1050 - t.length * 0.01;
    } else {
      const prev = t[idx - 1];
      const base = isSegmentBoundaryChar(prev)
        ? 900
        : isWordBoundaryChar(prev)
          ? 780
          : 500;
      candidate = base - idx * 0.5 - t.length * 0.01;
    }
    if (candidate > bestLiteral) bestLiteral = candidate;
    if (idx === 0) break;
    searchFrom = idx + 1;
  }
  if (bestLiteral >= 0) return bestLiteral;
  return allowFlex ? scoreFlexTerm(t, term) : -1;
}

export function fuzzyScore(text, query, options = {}) {
  const terms = splitOrderlessTerms(query);
  if (terms.length === 0) return 0;
  const t = String(text || "").toLowerCase();
  if (!t) return -1;
  const allowFlex = options.allowFlex !== false;

  let total = 0;
  for (const term of terms) {
    const s = scoreOrderlessTermInText(t, term, allowFlex);
    if (s < 0) return -1;
    total += s;
  }
  return total;
}

export function fuzzyFilter(items, query, getSearch, maxItems = 100, options = {}) {
  if (!Array.isArray(items)) return [];
  const terms = splitOrderlessTerms(query);
  if (terms.length === 0) return items.slice(0, maxItems);
  const scored = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const search = String(getSearch(item) || "");
    const s = fuzzyScore(search, query, options);
    if (s >= 0) scored.push({ item, score: s, len: search.length, index: i });
  }
  scored.sort((a, b) => b.score - a.score || a.len - b.len || a.index - b.index);
  return scored.slice(0, maxItems).map((x) => x.item);
}

export function orderlessFilter(items, query, getFields, maxItems = 100, options = {}) {
  if (!Array.isArray(items)) return [];
  const terms = splitOrderlessTerms(query);
  if (terms.length === 0) return items.slice(0, maxItems);
  const allowFlex = options.allowFlex !== false;

  const scored = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const rawFields = getFields(item);
    const fields = Array.isArray(rawFields)
      ? rawFields.map((f) =>
          typeof f === "string"
            ? { text: f, tier: 0 }
            : { text: String(f?.text || ""), tier: Number.isFinite(f?.tier) ? f.tier : 0 }
        )
      : [];
    if (fields.length === 0) continue;

    let matched = true;
    let total = 0;
    for (const term of terms) {
      let best = -Infinity;
      for (const f of fields) {
        if (!f.text) continue;
        const s = scoreOrderlessTermInText(f.text, term, allowFlex);
        if (s >= 0) {
          const weighted = f.tier + s;
          if (weighted > best) best = weighted;
        }
      }
      if (best === -Infinity) {
        matched = false;
        break;
      }
      total += best;
    }
    if (matched) {
      scored.push({ item, score: total, primaryLen: fields[0].text.length, index: i });
    }
  }

  scored.sort(
    (a, b) => b.score - a.score || a.primaryLen - b.primaryLen || a.index - b.index
  );
  return scored.slice(0, maxItems).map((x) => x.item);
}

export function filterCommands(commands, query, maxItems = 60, options = {}) {
  return orderlessFilter(
    commands,
    query,
    (c) => [
      { text: c?.name || "", tier: 2000 },
      { text: c?.description || "", tier: 0 },
      { text: c?.source || "", tier: -100 },
    ],
    maxItems,
    options
  );
}

export function mergeCommands(sessionCommands) {
  const seen = new Set();
  const merged = [];
  for (const cmd of BUILTIN_COMMANDS) {
    const key = cmd.name.toLowerCase();
    seen.add(key);
    merged.push({ ...cmd });
  }
  if (Array.isArray(sessionCommands)) {
    for (const raw of sessionCommands) {
      if (!raw || typeof raw.name !== "string") continue;
      const name = raw.name.replace(/^\/+/, "").trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({
        name,
        description: raw.description || "",
        source: raw.source || "extension",
        immediate: false,
      });
    }
  }
  return merged;
}

export function detectComposerTrigger(text, cursorPos) {
  const s = typeof text === "string" ? text : "";
  const end =
    Number.isFinite(cursorPos) && cursorPos >= 0 && cursorPos <= s.length
      ? cursorPos
      : s.length;
  const before = s.slice(0, end);

  // Leading slash command/skill menu when the whole composer starts with "/" and has no whitespace before cursor.
  if (before.startsWith("/") && !/\s/.test(before)) {
    return {
      kind: "command",
      query: before.slice(1),
      start: 0,
      end,
    };
  }

  // Workspace file reference menu after "@", at start of text or after whitespace.
  const atMatch = /(^|\s)@([^\s]*)$/.exec(before);
  if (atMatch) {
    const tokenLen = atMatch[2].length + 1;
    return {
      kind: "file",
      query: atMatch[2],
      start: end - tokenLen,
      end,
    };
  }

  return null;
}

export function formatRelativeAge(isoOrMs) {
  if (!isoOrMs) return "";
  const ts = typeof isoOrMs === "number" ? isoOrMs : Date.parse(String(isoOrMs));
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  return `${months}mo ago`;
}

export function splitRelPath(relPath) {
  const s = String(relPath || "").replace(/\\/g, "/");
  const idx = s.lastIndexOf("/");
  if (idx === -1) return { dir: "", name: s };
  return { dir: s.slice(0, idx + 1), name: s.slice(idx + 1) };
}

export function normalizeApprovalMode(req) {
  if (!req) return "choice";
  if (req.method === "input") return "input";
  if (req.method === "editor") return "editor";
  if (req.method === "elicitation") {
    const opts = extractElicitationOptions(req);
    return opts.length > 0 ? "choice" : "input";
  }
  return "choice";
}

function extractElicitationOptions(req) {
  if (Array.isArray(req?.options) && req.options.length > 0) {
    return req.options.map((o, i) => {
      if (typeof o === "string") return { key: String(i + 1), label: o, value: o, kind: "" };
      return {
        key: String(i + 1),
        label: o.label || o.name || o.title || o.value || o.id || `Option ${i + 1}`,
        value: o.value ?? o.optionId ?? o.id ?? o.label ?? o.name ?? "",
        optionId: o.optionId || o.id || undefined,
        kind: o.kind || "",
      };
    });
  }
  const props = req?.requestedSchema?.properties;
  if (props && typeof props === "object") {
    const keys = Object.keys(props);
    if (keys.length === 1) {
      const prop = props[keys[0]];
      if (Array.isArray(prop?.enum) && prop.enum.length > 0) {
        return prop.enum.map((v, i) => ({
          key: String(i + 1),
          label: String(v),
          value: String(v),
          fieldName: keys[0],
          kind: "",
        }));
      }
    }
  }
  return [];
}

export function normalizeApprovalOptions(req) {
  if (!req) return [];
  if (req.method === "confirm") {
    return [
      { key: "1", label: "Allow", confirmed: true, kind: "allow" },
      { key: "2", label: "Deny", confirmed: false, kind: "reject" },
    ];
  }
  if (req.method === "request_permission") {
    const raw = Array.isArray(req.options) ? req.options : [];
    if (raw.length === 0) {
      return [
        { key: "1", label: "Allow", confirmed: true, kind: "allow" },
        { key: "2", label: "Deny", confirmed: false, kind: "reject" },
      ];
    }
    return raw.map((o, i) => ({
      key: String(i + 1),
      label: o.label || o.name || o.optionId || `Option ${i + 1}`,
      optionId: o.optionId || o.id || "",
      value: o.optionId || o.id || o.label || "",
      kind: o.kind || "",
    }));
  }
  if (req.method === "select") {
    const raw = Array.isArray(req.options) ? req.options : [];
    return raw.map((o, i) => {
      if (typeof o === "string") {
        return { key: String(i + 1), label: o, value: o, kind: "" };
      }
      return {
        key: String(i + 1),
        label: o.label || o.name || o.value || `Option ${i + 1}`,
        value: o.value ?? o.label ?? o.name ?? "",
        kind: o.kind || "",
      };
    });
  }
  if (req.method === "elicitation") {
    return extractElicitationOptions(req);
  }
  return [];
}

export function formatContextWindowShort(tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1000000) return `${Math.round(tokens / 100000) / 10}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
  return String(tokens);
}

export function extractPathToken(text, cursorPos) {
  const s = typeof text === "string" ? text : "";
  const end =
    Number.isFinite(cursorPos) && cursorPos >= 0 && cursorPos <= s.length
      ? cursorPos
      : s.length;
  const before = s.slice(0, end);

  // Skip leading slash commands such as "/ex".
  if (before.startsWith("/") && !/\s/.test(before) && !before.slice(1).includes("/")) {
    return null;
  }

  let start = end;
  let quote = "";
  // Support quoted paths containing spaces (e.g. "C:\Program Files\f).
  const openQuoteIdx = Math.max(before.lastIndexOf('"'), before.lastIndexOf("'"));
  if (openQuoteIdx !== -1) {
    const q = before[openQuoteIdx];
    const chBefore = openQuoteIdx > 0 ? before[openQuoteIdx - 1] : " ";
    const afterQuote = before.slice(openQuoteIdx + 1);
    if ((/\s/.test(chBefore) || openQuoteIdx === 0) && !afterQuote.includes(q)) {
      start = openQuoteIdx + 1;
      quote = q;
    }
  }
  if (!quote) {
    const m = /(?:^|\s)([^\s]+)$/.exec(before);
    if (!m) return null;
    start = end - m[1].length;
  }

  const fullToken = before.slice(start, end);
  if (!fullToken || fullToken.startsWith("@")) return null;

  const isPathLike =
    fullToken === "~" ||
    fullToken === "." ||
    fullToken === ".." ||
    fullToken.startsWith("~/") ||
    fullToken.startsWith("~\\") ||
    fullToken.startsWith("./") ||
    fullToken.startsWith(".\\") ||
    fullToken.startsWith("../") ||
    fullToken.startsWith("..\\") ||
    fullToken.startsWith("/") ||
    fullToken.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(fullToken) ||
    fullToken.includes("/") ||
    fullToken.includes("\\");
  if (!isPathLike) return null;

  if (fullToken === "~") {
    return {
      quote,
      dirPart: "~/",
      basePart: "",
      fullToken,
      start,
      end,
      sep: "/",
      dirTrail: "/",
    };
  }

  const lastSlash = fullToken.lastIndexOf("/");
  const lastBackslash = fullToken.lastIndexOf("\\");
  const lastSep = Math.max(lastSlash, lastBackslash);
  if (lastSep === -1) return null;

  const sep = fullToken[lastSep];
  const dirPart = fullToken.slice(0, lastSep + 1);
  const basePart = fullToken.slice(lastSep + 1);
  return {
    quote,
    dirPart,
    basePart,
    fullToken,
    start,
    end,
    sep,
    dirTrail: sep === "\\" ? "\\" : "/",
  };
}

export function commonPrefix(names) {
  if (!Array.isArray(names) || names.length === 0) return "";
  let prefix = String(names[0] || "");
  for (let i = 1; i < names.length; i++) {
    const next = String(names[i] || "");
    const maxLen = Math.min(prefix.length, next.length);
    let len = 0;
    while (len < maxLen && prefix[len].toLowerCase() === next[len].toLowerCase()) {
      len += 1;
    }
    prefix = prefix.slice(0, len);
    if (!prefix) break;
  }
  return prefix;
}

export function filterPathEntries(entries, query, maxItems = 100, options = {}) {
  if (!Array.isArray(entries)) return [];
  const terms = splitOrderlessTerms(query);
  const showHidden =
    options.showHidden === true || terms.some((term) => term.startsWith("."));
  const visible = [];
  for (const entry of entries) {
    const name = typeof entry?.name === "string" ? entry.name : "";
    if (!name) continue;
    if (!showHidden && name.startsWith(".")) continue;
    visible.push(entry);
  }
  visible.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  if (terms.length === 0) return visible.slice(0, maxItems);
  return orderlessFilter(
    visible,
    query,
    (entry) => [{ text: entry?.name || "", tier: 0 }],
    maxItems,
    { allowFlex: options.allowFlex === true }
  );
}

export function resolvePathAccept(pickerOrToken, item) {
  const dirPart = typeof pickerOrToken?.dirPart === "string" ? pickerOrToken.dirPart : "";
  const dirTrail =
    typeof pickerOrToken?.dirTrail === "string" && pickerOrToken.dirTrail
      ? pickerOrToken.dirTrail
      : dirPart.includes("\\")
        ? "\\"
        : "/";
  const quote = typeof pickerOrToken?.quote === "string" ? pickerOrToken.quote : "";
  const rawRange = pickerOrToken?.triggerRange || {
    start: Number.isFinite(pickerOrToken?.start) ? pickerOrToken.start : 0,
    end: Number.isFinite(pickerOrToken?.end) ? pickerOrToken.end : 0,
  };
  const range = { start: rawRange.start, end: rawRange.end };
  const name = typeof item?.name === "string" ? item.name : "";
  const isDir = Boolean(item?.isDir);
  const completed = `${dirPart}${name}${isDir ? dirTrail : ""}`;
  const nextEnd = range.start + completed.length;
  return {
    completed,
    range,
    nextCursor: nextEnd,
    keepOpen: isDir,
    nextDirPart: isDir ? completed : null,
    dirTrail,
    quote,
    nextTriggerRange: isDir ? { start: range.start, end: nextEnd } : null,
  };
}

export function createPathPickerState({
  dirPart = "",
  dirTrail = "/",
  quote = "",
  query = "",
  triggerRange = { start: 0, end: 0 },
  items = [],
  loading = false,
  error = "",
  maxItems = 100,
  allowFlex = false,
} = {}) {
  const normalizedItems = Array.isArray(items)
    ? items.map((m) => ({
        name: m?.name || "",
        isDir: Boolean(m?.isDir),
        dirTrail,
        display: `${m?.name || ""}${m?.isDir ? dirTrail : ""}`,
      }))
    : [];
  const filtered = filterPathEntries(normalizedItems, query, maxItems, { allowFlex });
  return {
    kind: "path",
    query,
    dirPart,
    dirTrail,
    quote,
    items: normalizedItems,
    filtered,
    selectedIndex: 0,
    savedRange: null,
    triggerRange: { start: triggerRange.start, end: triggerRange.end },
    loading: Boolean(loading),
    error: String(error || ""),
  };
}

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
  return (
    cp === 0x0d ||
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
  const start = i;
  const cp = s.codePointAt(i);
  const firstLen = cp > 0xffff ? 2 : 1;
  let end = Math.min(limit, i + firstLen);

  if (cp === 0x09) {
    return { start, end, width: 0, isSpace: true, isTab: true };
  }

  const isSpace = /\s/.test(s.slice(start, end));
  let width = isZeroWidthCodePoint(cp) ? 0 : isWideCodePoint(cp) ? 2 : 1;

  // Pair regional indicators (flag emojis).
  if (isRegionalIndicator(cp) && end < limit) {
    const nextCp = s.codePointAt(end);
    if (isRegionalIndicator(nextCp)) {
      end = Math.min(limit, end + (nextCp > 0xffff ? 2 : 1));
      width = 2;
    }
  }

  // Attach trailing combining marks, variation selectors, and ZWJ continuations.
  while (end < limit) {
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
  if (cluster.isTab) return tabWidth - (col % tabWidth);
  return cluster.width;
}

function clampToClusterBoundary(s, row, offset) {
  const limit = row.end;
  if (offset <= row.start) return row.start;
  if (offset >= limit) return limit;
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
  // Hard-wrapped row with no trailing whitespace: stay strictly before row.end
  // because row.end is the first character of the following visual row.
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

export function buildVisualLines(s, cols, options = {}) {
  const text = typeof s === "string" ? s : "";
  const maxCols = Math.max(1, Math.floor(Number.isFinite(cols) ? cols : 1));
  const tabWidth =
    Number.isFinite(options.tabWidth) && options.tabWidth > 0
      ? Math.floor(options.tabWidth)
      : 4;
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
      rows.push({ start: lineStart, end: lineStart, visEnd: lineStart, softWrap: false });
    } else {
      let segStart = lineStart;
      while (segStart < contentEnd) {
        let i = segStart;
        let col = 0;
        let inSpace = false;
        let wsRunStart = segStart;
        let lastBreak = null;
        let wrapped = false;

        while (i < contentEnd) {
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
                rows.push({ start: segStart, end: contentEnd, visEnd, softWrap: false });
                segStart = contentEnd;
              } else {
                rows.push({ start: segStart, end: nextSegStart, visEnd, softWrap: true });
                segStart = nextSegStart;
              }
            } else if (lastBreak && lastBreak.breakStart > segStart) {
              rows.push({
                start: segStart,
                end: lastBreak.breakStart,
                visEnd: lastBreak.visEnd,
                softWrap: true,
              });
              segStart = lastBreak.breakStart;
            } else {
              rows.push({
                start: segStart,
                end: c.start,
                visEnd: c.start,
                softWrap: true,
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
          rows.push({ start: segStart, end: contentEnd, visEnd: contentEnd, softWrap: false });
          break;
        }
      }
    }

    if (nl === -1) break;
    lineStart = nl + 1;
  }

  return rows;
}

export function moveCursorVertically(text, cursor, direction, wrapCols = 0, options = {}) {
  const s = typeof text === "string" ? text : "";
  const pos = Number.isFinite(cursor) ? Math.max(0, Math.min(cursor, s.length)) : s.length;
  const tabWidth =
    Number.isFinite(options.tabWidth) && options.tabWidth > 0
      ? Math.floor(options.tabWidth)
      : 4;

  if (Number.isFinite(wrapCols) && wrapCols > 0) {
    const rows = buildVisualLines(s, wrapCols, { tabWidth });
    let rowIdx = rows.length - 1;
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      if (r.softWrap ? pos >= r.start && pos < r.end : pos >= r.start && pos <= r.end) {
        rowIdx = i;
        break;
      }
    }
    const curRow = rows[rowIdx];
    const safePos = clampToClusterBoundary(s, curRow, pos);
    const col = visualColAtOffset(s, curRow, safePos, tabWidth);

    if (direction === "up") {
      if (rowIdx === 0) {
        return { boundary: true, cursor: 0, moved: pos !== 0 };
      }
      const nextCursor = offsetAtVisualCol(s, rows[rowIdx - 1], col, tabWidth);
      return { boundary: false, cursor: nextCursor, moved: nextCursor !== pos };
    }
    if (rowIdx === rows.length - 1) {
      return { boundary: true, cursor: s.length, moved: pos !== s.length };
    }
    const nextCursor = offsetAtVisualCol(s, rows[rowIdx + 1], col, tabWidth);
    return { boundary: false, cursor: nextCursor, moved: nextCursor !== pos };
  }

  const lineStart = pos === 0 ? 0 : s.lastIndexOf("\n", pos - 1) + 1;
  const rawLineEnd = s.indexOf("\n", lineStart);
  const lineEnd = rawLineEnd === -1 ? s.length : rawLineEnd;
  const contentEnd = lineEnd > lineStart && s[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
  const curRow = { start: lineStart, end: contentEnd, visEnd: contentEnd, softWrap: false };
  const safePos = clampToClusterBoundary(s, curRow, Math.min(pos, contentEnd));
  const col = visualColAtOffset(s, curRow, safePos, tabWidth);

  if (direction === "up") {
    if (lineStart === 0) {
      return { boundary: true, cursor: 0, moved: pos !== 0 };
    }
    const prevRawEnd = lineStart - 1;
    const prevStart = prevRawEnd > 0 ? s.lastIndexOf("\n", prevRawEnd - 1) + 1 : 0;
    const prevContentEnd =
      prevRawEnd > prevStart && s[prevRawEnd - 1] === "\r" ? prevRawEnd - 1 : prevRawEnd;
    const prevRow = { start: prevStart, end: prevContentEnd, visEnd: prevContentEnd, softWrap: false };
    const nextCursor = offsetAtVisualCol(s, prevRow, col, tabWidth);
    return { boundary: false, cursor: nextCursor, moved: nextCursor !== pos };
  }

  if (rawLineEnd === -1) {
    return { boundary: true, cursor: s.length, moved: pos !== s.length };
  }
  const nextStart = rawLineEnd + 1;
  const afterNl = s.indexOf("\n", nextStart);
  const nextRawEnd = afterNl === -1 ? s.length : afterNl;
  const nextContentEnd =
    nextRawEnd > nextStart && s[nextRawEnd - 1] === "\r" ? nextRawEnd - 1 : nextRawEnd;
  const nextRow = { start: nextStart, end: nextContentEnd, visEnd: nextContentEnd, softWrap: false };
  const nextCursor = offsetAtVisualCol(s, nextRow, col, tabWidth);
  return { boundary: false, cursor: nextCursor, moved: nextCursor !== pos };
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
      if (ch === quote) {
        quote = "";
      } else {
        cur += ch;
      }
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
