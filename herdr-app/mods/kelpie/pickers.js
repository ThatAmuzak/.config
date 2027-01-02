export const BUILTIN_COMMANDS = [
  { name: "usage", description: "Show remaining quota & session usage", source: "builtin", immediate: true },
  { name: "status", description: "Show remaining quota & session usage (alias for /usage)", source: "builtin", immediate: true },
  { name: "search", description: "Search messages in this conversation (exact match)", source: "builtin", immediate: true },
  { name: "tree", description: "Browse and jump to any branch in the session tree", source: "builtin", immediate: true },
  { name: "models", description: "Switch active session model", source: "builtin", immediate: true },
  { name: "resume", description: "Browse and resume a past conversation", source: "builtin", immediate: true },
  { name: "new", description: "Start a fresh conversation", source: "builtin", immediate: true },
  { name: "clear", description: "Start a fresh conversation", source: "builtin", immediate: true },
  { name: "exit", description: "Close this agent session", source: "builtin", immediate: true },
  { name: "quit", description: "Close this agent session", source: "builtin", immediate: true },
  { name: "copy", description: "Copy last assistant message to clipboard", source: "builtin", immediate: true },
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
    if (ti === 0) score += 8;
    else if (isSegmentBoundaryChar(t[ti - 1])) score += 6;
    else if (isWordBoundaryChar(t[ti - 1])) score += 4;
    prevMatch = ti;
    qi += 1;
  }
  if (qi < term.length) return -1;
  const span = prevMatch - firstMatch + 1;
  const gapPenalty = Math.max(0, span - term.length) * 1.5;
  const raw = score - gapPenalty - firstMatch * 0.25 - t.length * 0.02;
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
      const base = isSegmentBoundaryChar(prev) ? 900 : isWordBoundaryChar(prev) ? 780 : 500;
      candidate = base - idx * 0.5 - t.length * 0.01;
    }
    if (candidate > bestLiteral) bestLiteral = candidate;
    if (idx === 0) break;
    searchFrom = idx + 1;
  }
  if (bestLiteral >= 0) return bestLiteral;
  return allowFlex ? scoreFlexTerm(t, term) : -1;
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

  scored.sort((a, b) => b.score - a.score || a.primaryLen - b.primaryLen || a.index - b.index);
  return scored.slice(0, maxItems).map((x) => x.item);
}

export function fuzzyFilter(items, query, getSearch, maxItems = 100, options = {}) {
  return orderlessFilter(items, query, (x) => [String(getSearch(x) || "")], maxItems, options);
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
    Number.isFinite(cursorPos) && cursorPos >= 0 && cursorPos <= s.length ? cursorPos : s.length;
  const before = s.slice(0, end);

  const searchMatch = /^\/search\s+([\s\S]*)$/i.exec(before);
  if (searchMatch && !searchMatch[1].includes("\n")) {
    return { kind: "search-inline", query: searchMatch[1], start: 0, end };
  }

  if (before.startsWith("/") && !/\s/.test(before)) {
    return { kind: "command", query: before.slice(1), start: 0, end };
  }

  const atMatch = /(^|\s)@([^\s]*)$/.exec(before);
  if (atMatch) {
    const tokenLen = atMatch[2].length + 1;
    return { kind: "file", query: atMatch[2], start: end - tokenLen, end };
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
  return `${Math.floor(days / 30)}mo ago`;
}

export function splitRelPath(relPath) {
  const s = String(relPath || "").replace(/\\/g, "/");
  const idx = s.lastIndexOf("/");
  if (idx === -1) return { dir: "", name: s };
  return { dir: s.slice(0, idx + 1), name: s.slice(idx + 1) };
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
    Number.isFinite(cursorPos) && cursorPos >= 0 && cursorPos <= s.length ? cursorPos : s.length;
  const before = s.slice(0, end);

  if (before.startsWith("/") && !/\s/.test(before) && !before.slice(1).includes("/")) {
    return null;
  }

  let start = end;
  let quote = "";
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
    return { quote, dirPart: "~/", basePart: "", fullToken, start, end, sep: "/", dirTrail: "/" };
  }

  const lastSep = Math.max(fullToken.lastIndexOf("/"), fullToken.lastIndexOf("\\"));
  if (lastSep === -1) return null;

  const sep = fullToken[lastSep];
  return {
    quote,
    dirPart: fullToken.slice(0, lastSep + 1),
    basePart: fullToken.slice(lastSep + 1),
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
    while (len < maxLen && prefix[len].toLowerCase() === next[len].toLowerCase()) len += 1;
    prefix = prefix.slice(0, len);
    if (!prefix) break;
  }
  return prefix;
}

export function filterPathEntries(entries, query, maxItems = 100, options = {}) {
  if (!Array.isArray(entries)) return [];
  const terms = splitOrderlessTerms(query);
  const showHidden = options.showHidden === true || terms.some((term) => term.startsWith("."));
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

const SEARCHABLE_ROW_ROLES = {
  user: "you",
  "skill-md": "skill",
  md: "asst",
  "cot-line": "cot",
  "code-line": "code",
  "tool-hdr": "tool",
  "tool-out": "out",
  "tool-diff": "diff",
  notice: "info",
  error: "err",
};

const searchIndexCache = new WeakMap();

function rowSearchText(row) {
  if (!row) return "";
  if (row.kind === "tool-hdr") {
    return `${row.toolName || ""} ${row.summary || ""}`.trim();
  }
  if (row.kind === "tool-diff") {
    return String(row.diff?.text || "");
  }
  return String(row.text || "");
}

export function buildTimelineSearchIndex(rows) {
  if (!Array.isArray(rows)) return [];
  const cached = searchIndexCache.get(rows);
  if (cached) return cached;
  const entries = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const role = row ? SEARCHABLE_ROW_ROLES[row.kind] : null;
    if (!role) continue;
    const text = rowSearchText(row);
    if (!text) continue;
    entries.push({
      rowIndex: i,
      rowKey: row.key,
      role,
      text,
      lower: text.toLowerCase(),
    });
  }
  searchIndexCache.set(rows, entries);
  return entries;
}

function extractMatchSnippet(text, hitIdx, matchLen, maxLen = 108) {
  const lineStart = text.lastIndexOf("\n", Math.max(0, hitIdx - 1)) + 1;
  const rawLineEnd = text.indexOf("\n", hitIdx + matchLen);
  const lineEnd = rawLineEnd === -1 ? text.length : rawLineEnd;
  const line = text.slice(lineStart, lineEnd);
  const relHit = hitIdx - lineStart;

  if (line.length <= maxLen) {
    return {
      before: line.slice(0, relHit).replace(/\s+/g, " "),
      match: line.slice(relHit, relHit + matchLen),
      after: line.slice(relHit + matchLen).replace(/\s+/g, " "),
    };
  }

  const budget = Math.max(20, maxLen - matchLen);
  const leftBudget = Math.floor(budget * 0.42);
  const rightBudget = budget - leftBudget;
  const winStart = Math.max(0, relHit - leftBudget);
  const winEnd = Math.min(line.length, relHit + matchLen + rightBudget);
  const lead = winStart > 0 ? "…" : "";
  const trail = winEnd < line.length ? "…" : "";
  return {
    before: lead + line.slice(winStart, relHit).replace(/\s+/g, " "),
    match: line.slice(relHit, relHit + matchLen),
    after: line.slice(relHit + matchLen, winEnd).replace(/\s+/g, " ") + trail,
  };
}

export function searchTimelineExact(rowsOrIndex, query, maxMatches = 80) {
  const index = Array.isArray(rowsOrIndex) && rowsOrIndex[0]?.lower !== undefined
    ? rowsOrIndex
    : buildTimelineSearchIndex(rowsOrIndex);
  const rawQuery = String(query ?? "");
  if (!rawQuery) {
    const recent = [];
    for (let i = index.length - 1; i >= 0 && recent.length < Math.min(30, maxMatches); i--) {
      const e = index[i];
      if (e.role !== "you" && e.role !== "asst") continue;
      const firstLine = e.text.replace(/\s+/g, " ").trim().slice(0, 108);
      if (!firstLine) continue;
      recent.push({
        rowIndex: e.rowIndex,
        rowKey: e.rowKey,
        role: e.role,
        before: firstLine,
        match: "",
        after: "",
      });
    }
    return recent;
  }

  const caseSensitive = /[A-Z]/.test(rawQuery);
  const needle = caseSensitive ? rawQuery : rawQuery.toLowerCase();
  const nLen = needle.length;
  const hits = [];
  const maxPerRow = 4;

  for (let i = 0; i < index.length && hits.length < maxMatches; i++) {
    const entry = index[i];
    const haystack = caseSensitive ? entry.text : entry.lower;
    let from = 0;
    let rowHits = 0;
    let lastLineStart = -1;
    while (from <= haystack.length - nLen && rowHits < maxPerRow && hits.length < maxMatches) {
      const idx = haystack.indexOf(needle, from);
      if (idx === -1) break;
      const lineStart = entry.text.lastIndexOf("\n", Math.max(0, idx - 1)) + 1;
      if (lineStart !== lastLineStart) {
        lastLineStart = lineStart;
        const snip = extractMatchSnippet(entry.text, idx, nLen);
        hits.push({
          rowIndex: entry.rowIndex,
          rowKey: entry.rowKey,
          role: entry.role,
          offset: idx,
          before: snip.before,
          match: snip.match,
          after: snip.after,
        });
        rowHits += 1;
      }
      from = idx + nLen;
    }
  }
  return hits;
}

export const TREE_FILTER_MODES = ["default", "user", "labeled", "all"];

export function filterTreeNodes(nodes, query, mode = "default", maxItems = 250) {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];
  const q = String(query || "").trim();
  const caseSensitive = /[A-Z]/.test(q);
  const needle = caseSensitive ? q : q.toLowerCase();
  const out = [];

  for (let i = 0; i < nodes.length && out.length < maxItems; i++) {
    const node = nodes[i];
    if (!node) continue;
    if (mode === "user" && node.role !== "user" && !node.isLeaf) continue;
    if (mode === "labeled" && !node.label && !node.isLeaf) continue;
    if (mode === "default" && node.defaultHidden && !node.isLeaf) continue;

    if (needle) {
      const rawHay = `${node.label || ""} ${node.role || ""} ${node.preview || ""} ${node.fullText || ""}`;
      const hay = caseSensitive ? rawHay : rawHay.toLowerCase();
      if (!hay.includes(needle)) continue;
    }
    out.push(node);
  }
  return out;
}
