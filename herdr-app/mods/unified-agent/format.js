export function normSlashes(p) {
  if (typeof p !== "string") return "";
  let s = p.trim().replace(/\\/g, "/");
  if (s.startsWith("//")) s = "//" + s.slice(2).replace(/\/+/g, "/");
  else s = s.replace(/\/+/g, "/");
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) s = s.replace(/\/+$/, "");
  return s;
}

export function folderDisplay(cwd, homeDir) {
  if (!cwd) return "";
  const normCwd = normSlashes(cwd);
  const normHome = normSlashes(homeDir || "");
  if (normHome) {
    if (normCwd.toLowerCase() === normHome.toLowerCase()) return "~";
    if (normCwd.toLowerCase().startsWith(normHome.toLowerCase() + "/")) {
      return "~" + normCwd.slice(normHome.length);
    }
  }
  return normCwd;
}

export function shortFileName(p) {
  const s = normSlashes(p);
  if (!s) return "";
  const parts = s.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : s;
}

function decodeFileUrlPart(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

export function resolvePath(rawPath, cwd, homeDir = "") {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim();
  const isFileUrl = /^file:\/\/\/?/i.test(trimmed);
  let s = isFileUrl ? decodeFileUrlPart(trimmed.replace(/^file:\/\/\/?/i, "")) : trimmed;
  if (/^\/[A-Za-z]:[\\/]/.test(s)) s = s.slice(1);
  if (!s) return "";
  const stripped = stripLineCol(s).path;
  if ((stripped === "~" || /^~[\\/]/.test(stripped)) && homeDir) {
    const rest = stripped.slice(1).replace(/^[\\/]+/, "");
    return normSlashes(rest ? `${normSlashes(homeDir)}/${rest}` : homeDir);
  }
  if (/^[A-Za-z]:[\\/]/.test(stripped) || stripped.startsWith("/")) {
    return normSlashes(stripped);
  }
  const base = normSlashes(cwd || "");
  if (!base) return normSlashes(stripped);
  const stack = base.split("/").filter(Boolean);
  const isWinDrive = /^[A-Za-z]:$/.test(stack[0] || "");
  for (const seg of normSlashes(stripped).split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > (isWinDrive ? 1 : 0)) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return (isWinDrive ? "" : "/") + stack.join("/");
}

export function stripLineCol(raw) {
  const s = String(raw || "").trim();
  const hashMatch = /^(.*)#L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(s);
  if (hashMatch) {
    return { path: hashMatch[1], line: Number(hashMatch[2]), column: hashMatch[3] ? Number(hashMatch[3]) : null };
  }
  const colonMatch = /^(.+?):(\d+)(?::(\d+))?(?:-\d+)?$/.exec(s);
  if (colonMatch && !/^[A-Za-z]$/.test(colonMatch[1])) {
    return { path: colonMatch[1], line: Number(colonMatch[2]), column: colonMatch[3] ? Number(colonMatch[3]) : null };
  }
  return { path: s, line: null, column: null };
}

export function formatTokens(n) {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}m`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${rem}s`;
}

export function formatCost(costUsd, supported) {
  if (!supported) return "N/A";
  if (!Number.isFinite(costUsd)) return "—";
  if (costUsd === 0) return "$0.00";
  if (costUsd < 0.001) return "<$0.001";
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(3)}`;
}

export function formatCacheHit(rate, supported) {
  if (!supported) return "—";
  if (!Number.isFinite(rate)) return "—";
  return `${Math.round(rate * 100)}%`;
}

export function formatTps(tps, supported) {
  if (!supported) return "—";
  if (!Number.isFinite(tps) || tps <= 0) return "—";
  return `${tps.toFixed(tps >= 100 ? 0 : 1)} t/s`;
}

export function formatModelLabel(model) {
  if (!model) return "—";
  if (typeof model === "string") return model;
  if (model.provider && model.id) return `${model.provider}/${model.id}`;
  return model.id || model.name || "—";
}

export const TOKYO_NIGHT = {
  bgDark: "#16161e",
  bgCanvas: "#1a1b26",
  topbar: "#1f2335",
  surface: "#24283b",
  surfaceBright: "#3b4261",
  fg: "#c0caf5",
  fgMuted: "#565f89",
  blue: "#7aa2f7",
  purple: "#9d7cd8",
  mauve: "#bb9af7",
  cyan: "#7dcfff",
  teal: "#73daca",
  green: "#9ece6a",
  yellow: "#e0af68",
  orange: "#ff9e64",
  red: "#f7768e",
};

export function tokyoNightTheme(baseTheme, isDark = true) {
  if (!isDark) return baseTheme;
  const tn = TOKYO_NIGHT;
  return {
    ...baseTheme,
    background: tn.bgCanvas,
    canvas: tn.bgDark,
    chrome: tn.bgDark,
    topbar: tn.topbar,
    surface: tn.surface,
    surfaceBright: tn.surfaceBright,
    popover: tn.surface,
    raised: "#292e42",
    hover: tn.surfaceBright + "55",
    selected: tn.blue + "26",
    border: tn.surfaceBright + "88",
    input: tn.surfaceBright,
    foreground: tn.fg,
    muted: "#a9b1d6",
    dim: "#7a84ab",
    accent: tn.blue,
    accent_foreground: tn.bgDark,
    solid: tn.blue,
    solid_foreground: tn.bgDark,
    working: tn.cyan,
    blocked: tn.yellow,
    done: tn.green,
    idle: tn.teal,
    purple: tn.purple,
    mauve: tn.mauve,
    orange: tn.orange,
    ansi1: tn.red,
    ansi2: tn.green,
    ansi3: tn.yellow,
    ansi4: tn.blue,
    ansi5: tn.mauve,
    ansi6: tn.cyan,
    teal: tn.teal,
    fgMuted: tn.fgMuted,
  };
}

export function harnessIconPath(harness) {
  const h = String(harness || "").trim().toLowerCase();
  if (h === "pi") return "mods/unified-agent/assets/pi.svg";
  if (h === "agy") return "mods/unified-agent/assets/agy.svg";
  return null;
}

export function harnessAccentColor(harness, t) {
  const h = String(harness || "").trim().toLowerCase();
  if (h === "pi") return t.ansi4 || TOKYO_NIGHT.blue;
  if (h === "agy") return t.ansi5 || TOKYO_NIGHT.mauve;
  return t.accent || TOKYO_NIGHT.blue;
}

export function parseGitStatusPorcelain(stdout, stashedCount = 0) {
  const lines = String(stdout || "").split(/\r?\n/);
  let branch = "";
  let ahead = 0;
  let behind = 0;
  let conflicted = 0;
  let staged = 0;
  let modified = 0;
  let renamed = 0;
  let deleted = 0;
  let untracked = 0;
  const stashed = Math.max(0, Number.isFinite(stashedCount) ? Math.floor(stashedCount) : 0);

  for (const raw of lines) {
    if (!raw || raw.length < 2) continue;
    if (raw.startsWith("## ")) {
      const header = raw.slice(3).trim();
      const bracketMatch = /\[([^\]]+)\]\s*$/.exec(header);
      if (bracketMatch) {
        const meta = bracketMatch[1];
        const aheadMatch = /\bahead\s+(\d+)\b/.exec(meta);
        const behindMatch = /\bbehind\s+(\d+)\b/.exec(meta);
        if (aheadMatch) ahead = Number(aheadMatch[1]) || 0;
        if (behindMatch) behind = Number(behindMatch[1]) || 0;
      }
      const noBrackets = bracketMatch ? header.slice(0, bracketMatch.index).trim() : header;
      if (/^No commits yet on\s+/i.test(noBrackets)) {
        branch = noBrackets.replace(/^No commits yet on\s+/i, "").trim();
      } else if (/^HEAD\s+\(no branch\)/i.test(noBrackets)) {
        branch = "HEAD";
      } else {
        branch = noBrackets.split("...")[0].trim();
      }
      continue;
    }

    const x = raw[0];
    const y = raw[1];
    const xy = x + y;
    if (xy === "??") {
      untracked += 1;
    } else if (
      xy === "DD" ||
      xy === "AU" ||
      xy === "UD" ||
      xy === "UA" ||
      xy === "DU" ||
      xy === "AA" ||
      xy === "UU"
    ) {
      conflicted += 1;
    } else {
      if (x === "R" || y === "R") renamed += 1;
      if (x === "D" || y === "D") deleted += 1;
      if (x === "A" || x === "M" || x === "C" || x === "T") staged += 1;
      if (y === "M" || y === "T") modified += 1;
    }
  }

  const changedCount = conflicted + staged + modified + renamed + deleted + untracked;
  const dirty = changedCount > 0;
  const upToDate = !dirty && stashed === 0 && ahead === 0 && behind === 0;
  return {
    branch,
    conflicted,
    stashed,
    staged,
    modified,
    renamed,
    deleted,
    untracked,
    ahead,
    behind,
    changedCount,
    dirty,
    upToDate,
  };
}

export function buildGitStatusTokens(gitStatus, t) {
  if (!gitStatus || typeof gitStatus !== "object") return [];
  const red = t.ansi1 || TOKYO_NIGHT.red;
  const green = t.ansi2 || TOKYO_NIGHT.green;
  const yellow = t.ansi3 || TOKYO_NIGHT.yellow;
  const cyan = t.ansi6 || TOKYO_NIGHT.cyan;
  const mauve = t.mauve || t.ansi5 || TOKYO_NIGHT.mauve;
  const orange = t.orange || t.ansi3 || TOKYO_NIGHT.orange;
  const teal = t.teal || t.idle || TOKYO_NIGHT.teal;

  const tokens = [];
  if (gitStatus.conflicted > 0) tokens.push({ key: "conflicted", text: `=${gitStatus.conflicted}`, color: red, bold: true });
  if (gitStatus.stashed > 0) tokens.push({ key: "stashed", glyph: "\uf487", text: `${gitStatus.stashed}`, color: cyan, bold: false });
  if (gitStatus.staged > 0) tokens.push({ key: "staged", text: `+${gitStatus.staged}`, color: green, bold: true });
  if (gitStatus.modified > 0) tokens.push({ key: "modified", text: `!${gitStatus.modified}`, color: yellow, bold: true });
  if (gitStatus.renamed > 0) tokens.push({ key: "renamed", text: `»${gitStatus.renamed}`, color: mauve, bold: false });
  if (gitStatus.deleted > 0) tokens.push({ key: "deleted", text: `✘${gitStatus.deleted}`, color: red, bold: false });
  if (gitStatus.untracked > 0) tokens.push({ key: "untracked", text: `?${gitStatus.untracked}`, color: orange, bold: false });
  if (gitStatus.ahead > 0 && gitStatus.behind > 0) {
    tokens.push({ key: "diverged", text: `⇕⇡${gitStatus.ahead}⇣${gitStatus.behind}`, color: cyan, bold: true });
  } else if (gitStatus.ahead > 0) {
    tokens.push({ key: "ahead", text: `⇡${gitStatus.ahead}`, color: cyan, bold: true });
  } else if (gitStatus.behind > 0) {
    tokens.push({ key: "behind", text: `⇣${gitStatus.behind}`, color: cyan, bold: true });
  }
  if (tokens.length === 0 && gitStatus.upToDate) {
    tokens.push({ key: "clean", text: "✓", color: teal, bold: false });
  }
  return tokens;
}

function formatIsoReset(iso) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?Z$/i.exec(String(iso || "").trim());
  if (m) return `${m[1]} ${m[2]} UTC`;
  return String(iso || "").trim();
}

export function formatUsageInt(n) {
  if (!Number.isFinite(n)) return "—";
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function parseAgyUsageOutput(text) {
  const raw = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!raw) return null;
  const lines = raw.split("\n");

  // 1) TSV format: Group\tLabel\tNN%[\tISO]
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length > 0 && nonEmpty.every((l) => l.includes("\t"))) {
    const groups = [];
    const groupByName = new Map();
    for (const line of nonEmpty) {
      const parts = line.split("\t");
      if (parts.length < 3 || parts.length > 4) return null;
      const groupName = parts[0].trim();
      const label = parts[1].trim();
      const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(parts[2].trim());
      if (!groupName || !label || !pctMatch) return null;
      const remainingPct = Math.max(0, Math.min(100, Number(pctMatch[1])));
      const resetIso = (parts[3] || "").trim() || null;
      const resetRaw = resetIso ? formatIsoReset(resetIso) : null;
      let group = groupByName.get(groupName);
      if (!group) {
        group = { name: groupName, buckets: [] };
        groupByName.set(groupName, group);
        groups.push(group);
      }
      group.buckets.push({ label, remainingPct, resetRaw, resetIso });
    }
    if (groups.length === 0) return null;
    return { format: "tsv", session: null, groups };
  }

  // 2) ACP Markdown format (### Session / ### Quota)
  if (!/^###\s+Quota\b/m.test(raw)) return null;
  let section = null;
  let session = null;
  const groups = [];
  let currentGroup = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^###\s+Session$/i.test(trimmed)) {
      section = "session";
      session = session || {
        contextUsed: null,
        contextLimit: null,
        contextPercent: null,
        totalTokens: null,
      };
      continue;
    }
    if (/^###\s+Quota$/i.test(trimmed)) {
      section = "quota";
      continue;
    }
    if (section === "session") {
      const ctxMatch = /^-\s+Context:\s*([\d,]+)\s*\/\s*([\d,]+)\s*tokens\s*\((\d+(?:\.\d+)?)%\)$/i.exec(trimmed);
      if (ctxMatch) {
        session.contextUsed = Number(ctxMatch[1].replace(/,/g, ""));
        session.contextLimit = Number(ctxMatch[2].replace(/,/g, ""));
        session.contextPercent = Math.max(0, Math.min(100, Number(ctxMatch[3])));
        continue;
      }
      const totalMatch = /^-\s+Total tokens:\s*([\d,]+)$/i.exec(trimmed);
      if (totalMatch) {
        session.totalTokens = Number(totalMatch[1].replace(/,/g, ""));
        continue;
      }
      return null;
    }
    if (section === "quota") {
      const groupMatch = /^-\s+\*\*(.+?)\*\*$/.exec(trimmed);
      if (groupMatch) {
        currentGroup = { name: groupMatch[1].trim(), buckets: [] };
        groups.push(currentGroup);
        continue;
      }
      const bucketMatch = /^-\s+([^:]+):\s*(\d+(?:\.\d+)?)%(?:\s*\(resets\s+([^)]+)\))?$/i.exec(trimmed);
      if (bucketMatch && currentGroup) {
        const resetRaw = bucketMatch[3] ? bucketMatch[3].trim() : null;
        currentGroup.buckets.push({
          label: bucketMatch[1].trim(),
          remainingPct: Math.max(0, Math.min(100, Number(bucketMatch[2]))),
          resetRaw,
          resetIso: null,
        });
        continue;
      }
      return null;
    }
    return null;
  }

  const validGroups = groups.filter((g) => g.buckets.length > 0);
  if (validGroups.length === 0) return null;
  const hasSession =
    session &&
    (Number.isFinite(session.contextUsed) ||
      Number.isFinite(session.contextLimit) ||
      Number.isFinite(session.totalTokens));
  return {
    format: "acp",
    session: hasSession ? session : null,
    groups: validGroups,
  };
}

export function computeUsageCardHeight(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const outerPadY = 8; // py(4)
  const cardBorder = 2; // border_1()
  const headerH = 33; // h(32) + border_b_1()
  const bodyPadY = 20; // py(10)
  const bodyGap = 10;
  const sections = [];

  if (usage.session) {
    // label(14) + gap(6) + ctx(30) + gap(6) + total(18) + pb(10) + border_b(1)
    sections.push(85);
  }

  const groups = Array.isArray(usage.groups) ? usage.groups : [];
  if (groups.length > 0) {
    let qH = 14; // "QUOTA" label
    for (const g of groups) {
      // group border(2) + py(18) + title(18)
      let gH = 38;
      for (const b of g.buckets || []) {
        // with reset: label(18)+gap(4)+bar(6)+gap(4)+reset(14)=46; without: 18+4+6=28
        gH += 8 + (b.resetRaw ? 46 : 28);
      }
      qH += 8 + gH;
    }
    sections.push(qH);
  }

  const innerH = sections.reduce((a, b) => a + b, 0) + Math.max(0, sections.length - 1) * bodyGap;
  return outerPadY + cardBorder + headerH + bodyPadY + innerH;
}

export function untab(text) {
  return String(text || "").replace(/[^\t]*\t/g, (s) =>
    s.slice(0, -1).padEnd(s.length - 1 - ((s.length - 1) % 4) + 4)
  );
}

const READ_TOOL_RE = /^(?:read|read_file|view_file)$/i;
const WRITE_TOOL_RE = /^(?:write|write_file|write_to_file|create_file)$/i;
const EDIT_TOOL_RE = /^(?:edit|edit_file|replace_file_content|multi_replace_file_content|patch|apply_patch)$/i;
const MAX_SYNTH_WRITE_LINES = 500;
const EDIT_COLLAPSED_DIFF_LINES = 60;
const WRITE_COLLAPSED_DIFF_LINES = 12;
const DEFAULT_COLLAPSED_DIFF_LINES = 4;
const EXPANDED_DIFF_LINES = 250;

export function isReadTool(toolName) {
  return READ_TOOL_RE.test(String(toolName || "").trim());
}

export function isWriteTool(toolName) {
  return WRITE_TOOL_RE.test(String(toolName || "").trim());
}

export function isEditTool(toolName) {
  return EDIT_TOOL_RE.test(String(toolName || "").trim());
}

export function formatToolPath(rawPath, cwd = "", homeDir = "") {
  if (!rawPath) return "";
  const rawStr = String(rawPath).trim();
  if (!rawStr) return "";
  if (!cwd && !homeDir) {
    return /^[A-Za-z]:[\\/]|^\//.test(rawStr) ? shortFileName(rawStr) : normSlashes(rawStr);
  }
  const abs = resolvePath(rawStr, cwd, homeDir);
  if (!abs) return shortFileName(rawStr);
  if (cwd) {
    const normCwd = normSlashes(cwd);
    const prefix = normCwd.endsWith("/") ? normCwd : normCwd + "/";
    if (abs.toLowerCase().startsWith(prefix.toLowerCase())) {
      return abs.slice(prefix.length) || shortFileName(abs);
    }
  }
  if (homeDir) {
    return folderDisplay(abs, homeDir);
  }
  return abs;
}

export function formatReadLineRange(args) {
  const a = args && typeof args === "object" ? args : {};
  const toPosInt = (v) => {
    const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN;
    return Number.isInteger(n) && n >= 1 ? n : null;
  };

  const startLine = toPosInt(a.StartLine ?? a.start_line ?? a.startLine);
  const endLine = toPosInt(a.EndLine ?? a.end_line ?? a.endLine);
  if (startLine !== null && endLine !== null) {
    return startLine === endLine ? `(line ${startLine})` : `(lines ${startLine}-${endLine})`;
  }
  if (startLine !== null) return `(from line ${startLine})`;
  if (endLine !== null) return `(lines 1-${endLine})`;

  const offset = toPosInt(a.offset ?? a.Offset);
  const limit = toPosInt(a.limit ?? a.Limit);
  if (offset !== null && limit !== null) {
    const end = offset + limit - 1;
    return offset === end ? `(line ${offset})` : `(lines ${offset}-${end})`;
  }
  if (offset !== null) return `(from line ${offset})`;
  if (limit !== null) return `(lines 1-${limit})`;

  return "";
}

export function summarizeToolArgs(toolName, args, filePath, cwd = "", homeDir = "", opts = {}) {
  const name = String(toolName || "").toLowerCase();
  const a = args && typeof args === "object" ? args : {};
  const rawCmd =
    (typeof a.command === "string" && a.command.trim()) ||
    (typeof a.CommandLine === "string" && a.CommandLine.trim()) ||
    (typeof a.cmd === "string" && a.cmd.trim()) ||
    "";
  if (rawCmd) {
    const normalized = rawCmd.replace(/\r\n?/g, "\n").trim();
    if (opts.expanded) return normalized;
    const nlIdx = normalized.indexOf("\n");
    if (nlIdx === -1) return normalized;
    return `${normalized.slice(0, nlIdx).trimEnd()}…`;
  }
  if (isReadTool(name)) {
    const target = filePath || a.path || a.Path || a.file || "";
    const pathLabel = target ? formatToolPath(target, cwd, homeDir) : "";
    const rangeLabel = formatReadLineRange(a);
    if (pathLabel && rangeLabel) return `${pathLabel} ${rangeLabel}`;
    return pathLabel || rangeLabel;
  }
  if (isWriteTool(name) || isEditTool(name)) {
    const target = filePath || a.path || a.Path || a.file || "";
    if (target) return formatToolPath(target, cwd, homeDir);
  }
  if (filePath) return shortFileName(filePath);
  if (typeof a.path === "string" && a.path.trim()) return shortFileName(a.path);
  if (typeof a.Path === "string" && a.Path.trim()) return shortFileName(a.Path);
  if (typeof a.pattern === "string" && a.pattern.trim()) return a.pattern.trim();
  if (typeof a.query === "string" && a.query.trim()) return a.query.trim();
  if (typeof a.url === "string" && a.url.trim()) return a.url.trim();
  if (name === "tool") return "";
  const keys = Object.keys(a);
  if (!keys.length) return "";
  const first = a[keys[0]];
  if (typeof first === "string" && first.trim()) return first.trim().replace(/\s+/g, " ").slice(0, 80);
  return "";
}

function buildUnifiedDiffFromTexts(oldText, newText, contextLines = 2) {
  const oldLines = oldText ? String(oldText).replace(/\r\n/g, "\n").split("\n") : [];
  const newLines = newText ? String(newText).replace(/\r\n/g, "\n").split("\n") : [];
  const maxLines = 400;
  if (oldLines.length + newLines.length > maxLines * 2) {
    const out = [];
    out.push({ kind: "@", num: "", text: `@@ -1,${oldLines.length} +1,${newLines.length} @@ (preview truncated)` });
    for (let i = 0; i < Math.min(20, oldLines.length); i++) out.push({ kind: "-", num: String(i + 1), text: untab(oldLines[i]) });
    for (let i = 0; i < Math.min(20, newLines.length); i++) out.push({ kind: "+", num: String(i + 1), text: untab(newLines[i]) });
    return out;
  }

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);
  if (oldMid.length === 0 && newMid.length === 0) return [];

  const ctxStart = Math.max(0, prefix - contextLines);
  const ctxEndCount = Math.min(contextLines, suffix);
  const out = [];
  const oldCount = (prefix - ctxStart) + oldMid.length + ctxEndCount;
  const newCount = (prefix - ctxStart) + newMid.length + ctxEndCount;
  out.push({ kind: "@", num: "", text: `@@ -${ctxStart + 1},${oldCount} +${ctxStart + 1},${newCount} @@` });
  for (let i = ctxStart; i < prefix; i++) {
    out.push({ kind: " ", num: String(i + 1), text: untab(oldLines[i]) });
  }
  for (let i = 0; i < oldMid.length; i++) {
    out.push({ kind: "-", num: String(prefix + i + 1), text: untab(oldMid[i]) });
  }
  for (let i = 0; i < newMid.length; i++) {
    out.push({ kind: "+", num: String(prefix + i + 1), text: untab(newMid[i]) });
  }
  const tailStart = oldLines.length - suffix;
  const newTailStart = newLines.length - suffix;
  for (let i = 0; i < ctxEndCount; i++) {
    out.push({ kind: " ", num: String(newTailStart + i + 1), text: untab(oldLines[tailStart + i]) });
  }
  return out;
}

function parseUnifiedDiffString(diffStr) {
  const lines = String(diffStr || "").replace(/\r\n/g, "\n").split("\n");
  const rows = [];
  let oldNum = 0;
  let newNum = 0;
  for (const line of lines) {
    if (line === "" && rows.length > 0 && lines[lines.length - 1] === "") continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) {
      oldNum = Number(hunk[1]);
      newNum = Number(hunk[2]);
      rows.push({ kind: "@", num: "", text: line });
      continue;
    }
    // pi edit tool emits lines like "-1 code", "+1 code", " 2 code"
    const numberedDiff = /^([+-])\s*(\d+)\s(.*)$/.exec(line);
    if (numberedDiff) {
      rows.push({ kind: numberedDiff[1], num: numberedDiff[2], text: untab(numberedDiff[3]) });
      continue;
    }
    const numberedCtx = /^\s+(\d+)\s(.*)$/.exec(line);
    if (numberedCtx) {
      rows.push({ kind: " ", num: numberedCtx[1], text: untab(numberedCtx[2]) });
      continue;
    }
    const ch = line[0];
    if (ch === "+") {
      rows.push({ kind: "+", num: newNum > 0 ? String(newNum++) : "", text: untab(line.slice(1)) });
    } else if (ch === "-") {
      rows.push({ kind: "-", num: oldNum > 0 ? String(oldNum++) : "", text: untab(line.slice(1)) });
    } else if (ch === " ") {
      if (oldNum > 0) oldNum++;
      rows.push({ kind: " ", num: newNum > 0 ? String(newNum++) : "", text: untab(line.slice(1)) });
    } else {
      rows.push({ kind: " ", num: "", text: untab(line) });
    }
  }
  return rows;
}

function extractWriteContent(args) {
  const a = args && typeof args === "object" ? args : {};
  for (const key of ["content", "Content", "CodeContent", "newText", "new_content", "file_content"]) {
    if (typeof a[key] === "string" && a[key].length > 0) return a[key];
  }
  return "";
}

function buildWriteDiffLines(content, maxLines = MAX_SYNTH_WRITE_LINES) {
  const normalized = String(content).replace(/\r\n/g, "\n");
  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  const lines = body.split("\n");
  const count = Math.min(lines.length, maxLines);
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push({ kind: "+", num: String(i + 1), text: untab(lines[i]) });
  }
  return { lines: out, totalLines: lines.length };
}

function extractDiffInfo(tool) {
  const diffs = Array.isArray(tool?.diffs) ? tool.diffs : [];
  if (diffs.length > 0) {
    const all = [];
    for (const d of diffs) {
      if (!d) continue;
      if (typeof d.diff === "string" && d.diff.trim()) {
        all.push(...parseUnifiedDiffString(d.diff));
      } else if (typeof d.patch === "string" && d.patch.trim()) {
        all.push(...parseUnifiedDiffString(d.patch));
      } else if (typeof d.newText === "string") {
        all.push(...buildUnifiedDiffFromTexts(d.oldText ?? "", d.newText));
      }
    }
    if (all.length > 0) {
      return { lines: all, totalLines: all.length };
    }
  }
  if (isWriteTool(tool?.toolName)) {
    const content = extractWriteContent(tool?.args);
    if (content) {
      return buildWriteDiffLines(content);
    }
  }
  return { lines: [], totalLines: 0 };
}

export function extractDiffLines(tool) {
  return extractDiffInfo(tool).lines;
}

export function parseMarkdownSegments(text) {
  const source = String(text || "").replace(/\r\n/g, "\n");
  if (!source) return [];
  const segments = [];
  const fenceRe = /```([^\n`]*)\n/g;
  let pos = 0;
  let match;
  while ((match = fenceRe.exec(source)) !== null) {
    if (match.index > pos) {
      const md = source.slice(pos, match.index).trimEnd();
      if (md.trim()) segments.push({ type: "md", text: md });
    }
    const lang = (match[1] || "").trim();
    const bodyStart = match.index + match[0].length;
    const closeIdx = source.indexOf("\n```", bodyStart);
    if (closeIdx === -1) {
      // Unclosed fence while streaming.
      const endTrim = source.endsWith("```") ? source.slice(bodyStart, -3) : source.slice(bodyStart);
      segments.push({ type: "code", lang, code: endTrim, streaming: true });
      pos = source.length;
      break;
    }
    const code = source.slice(bodyStart, closeIdx);
    segments.push({ type: "code", lang, code, streaming: false });
    const afterClose = source.indexOf("\n", closeIdx + 4);
    pos = afterClose === -1 ? source.length : afterClose + 1;
    fenceRe.lastIndex = pos;
  }
  if (pos < source.length) {
    const rest = source.slice(pos).trim();
    if (rest) segments.push({ type: "md", text: rest });
  }
  return segments;
}

const RASTER_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|mkv|avi|m4v)$/i;
const AUDIO_EXT_RE = /\.(?:mp3|wav|m4a|aac|ogg|opus|flac)$/i;
const MEDIA_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|heic|heif|mp4|webm|mov|mkv|avi|m4v|mp3|wav|m4a|aac|ogg|opus|flac)$/i;
const KNOWN_EXT_RE = /\.(?:[cm]?[jt]sx?|jsonc?|mjs|cjs|py|rs|go|rb|java|kt|c|h|cc|cpp|hpp|cs|sh|ps1|psm1|bat|cmd|toml|ya?ml|ini|cfg|conf|xml|html?|css|scss|less|md|org|txt|sql|lua|vim|el|nix|zig|swift|dart|vue|svelte|graphql|proto|lock|jsonl|csv|png|jpe?g|gif|webp|bmp|svg|ico|heic|heif|mp4|webm|mov|mkv|avi|m4v|mp3|wav|m4a|aac|ogg|opus|flac)$/i;

export function isMediaFilePath(filePath) {
  const { path: base } = stripLineCol(filePath);
  return MEDIA_EXT_RE.test(String(base || "").trim());
}

export function getMediaKind(input) {
  const s = String(input || "").trim().toLowerCase();
  if (!s) return null;
  if (s === "image/svg+xml") return null;
  if (s.startsWith("image/")) return "image";
  if (s.startsWith("video/")) return "video";
  if (s.startsWith("audio/")) return "audio";
  const { path: base } = stripLineCol(s.split(/[?#]/)[0]);
  if (/\.svg$/i.test(base)) return null;
  if (RASTER_IMAGE_EXT_RE.test(base)) return "image";
  if (VIDEO_EXT_RE.test(base)) return "video";
  if (AUDIO_EXT_RE.test(base)) return "audio";
  return null;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function getMediaExtBadge(filePath, mimeType = "") {
  const cleanPath = stripLineCol(String(filePath || "").split(/[?#]/)[0]).path;
  const dot = cleanPath.lastIndexOf(".");
  if (dot !== -1 && dot > cleanPath.lastIndexOf("/")) {
    const ext = cleanPath.slice(dot + 1).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
    if (ext && ext.length <= 5) return ext === "JPEG" ? "JPG" : ext;
  }
  const mime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  const map = {
    "image/png": "PNG",
    "image/jpeg": "JPG",
    "image/webp": "WEBP",
    "image/gif": "GIF",
    "image/bmp": "BMP",
    "video/mp4": "MP4",
    "video/webm": "WEBM",
    "video/quicktime": "MOV",
    "video/x-matroska": "MKV",
    "video/x-msvideo": "AVI",
    "video/x-m4v": "M4V",
    "audio/mpeg": "MP3",
    "audio/wav": "WAV",
    "audio/x-wav": "WAV",
    "audio/mp4": "M4A",
    "audio/x-m4a": "M4A",
    "audio/aac": "AAC",
    "audio/ogg": "OGG",
    "audio/opus": "OPUS",
    "audio/flac": "FLAC",
  };
  return map[mime] || "MEDIA";
}

export function computeImageDisplaySize({ width, height, maxWidth = 360, maxHeight = 240 } = {}) {
  const mw = Math.max(120, Number.isFinite(maxWidth) ? maxWidth : 360);
  const mh = Math.max(80, Number.isFinite(maxHeight) ? maxHeight : 240);
  const nw = Number(width);
  const nh = Number(height);
  if (!Number.isFinite(nw) || nw <= 0 || !Number.isFinite(nh) || nh <= 0) {
    return {
      width: Math.min(280, mw),
      height: Math.min(180, mh),
    };
  }
  const scale = Math.min(1, mw / nw, mh / nh);
  return {
    width: Math.max(48, Math.round(nw * scale)),
    height: Math.max(48, Math.round(nh * scale)),
  };
}

export function extractMediaPaths(text, cwd = "", homeDir = "") {
  const src = String(text || "");
  if (!src) return [];
  const seen = new Set();
  const out = [];

  const addCandidate = (raw) => {
    const cleaned = String(raw || "").trim().replace(/[),.;'"`>]+$/, "").replace(/^[<(`'"]+/, "");
    if (!cleaned || cleaned.length > 320) return;
    if (/^https?:\/\//i.test(cleaned) || /^mailto:/i.test(cleaned) || /^data:/i.test(cleaned)) return;
    const isFileUrl = /^file:\/\//i.test(cleaned);
    const decoded = isFileUrl ? decodeFileUrlPart(cleaned.replace(/^file:\/\/\/?/i, "")) : cleaned;
    const { path: basePath } = stripLineCol(decoded);
    if (!basePath || !getMediaKind(basePath)) return;
    const hasWinDrive = /^[A-Za-z]:[\\/]/.test(basePath);
    const hasSlash = basePath.includes("/") || basePath.includes("\\");
    if (!isFileUrl && !hasWinDrive && !hasSlash && !cwd) return;
    const abs = resolvePath(basePath, cwd, homeDir);
    if (!abs || !getMediaKind(abs)) return;
    const key = abs.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(abs);
  };

  // Markdown images ![alt](url) and links [label](url)
  const withoutMdLinks = replaceMarkdownLinks(src, (_full, _label, url) => {
    if (!/^https?:\/\//i.test(url) && !/^mailto:/i.test(url) && !/^#/i.test(url)) {
      addCandidate(url);
    }
    return " ";
  });

  // Inline code spans (allowing spaces when pointing to a media file)
  const codeSpanRe = /`([^`\n]{2,260})`/g;
  let m;
  while ((m = codeSpanRe.exec(withoutMdLinks)) !== null) {
    addCandidate(m[1].trim());
  }

  // Quoted absolute local paths containing spaces
  const quotedAbsRe = /["']((?:file:\/\/\/?|[A-Za-z]:[\\/]|\/(?:Users|home|tmp|var|opt|etc|mnt|private)\/)[^"'\n]{2,260})["']/gi;
  while ((m = quotedAbsRe.exec(withoutMdLinks)) !== null) {
    addCandidate(m[1]);
  }

  // Bare absolute local paths (Windows drive, file://, POSIX absolute)
  const rawAbsRe = /(?<![A-Za-z0-9_:/\\])(file:\/\/\/?(?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+|[A-Za-z]:[\\/](?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+|\/(?:Users|home|tmp|var|opt|etc|mnt|private)\/(?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+)/gi;
  while ((m = rawAbsRe.exec(withoutMdLinks)) !== null) {
    addCandidate(m[1]);
  }

  return out.slice(0, 6);
}

function extractNonImageMediaPaths(text, cwd = "", homeDir = "") {
  return extractMediaPaths(text, cwd, homeDir).filter((p) => getMediaKind(p) !== "image");
}

function getMediaMetaEntry(mediaMeta, rawPath) {
  if (!mediaMeta || !rawPath) return undefined;
  const norm = normSlashes(rawPath);
  const lower = norm.toLowerCase();
  if (typeof mediaMeta.get === "function") {
    if (mediaMeta.has(rawPath)) return mediaMeta.get(rawPath);
    if (mediaMeta.has(norm)) return mediaMeta.get(norm);
    if (mediaMeta.has(lower)) return mediaMeta.get(lower);
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(mediaMeta, rawPath)) return mediaMeta[rawPath];
  if (Object.prototype.hasOwnProperty.call(mediaMeta, norm)) return mediaMeta[norm];
  if (Object.prototype.hasOwnProperty.call(mediaMeta, lower)) return mediaMeta[lower];
  return undefined;
}

export function collectUnresolvedMediaPaths(items, cwd = "", homeDir = "", mediaMeta = null) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const out = [];
  const seen = new Set();

  const enqueue = (rawPath) => {
    const abs = resolvePath(rawPath, cwd, homeDir);
    if (!abs || !getMediaKind(abs)) return;
    const lower = abs.toLowerCase();
    if (seen.has(lower)) return;
    if (getMediaMetaEntry(mediaMeta, abs) !== undefined) return;
    seen.add(lower);
    out.push(abs);
  };

  for (const item of items) {
    if (!item) continue;
    if (Array.isArray(item.media)) {
      for (const m of item.media) {
        if (m?.kind === "image" && !m.previewPath && m.path) enqueue(m.path);
      }
    }
    if (item.role === "user") {
      if (item.text) {
        for (const p of extractNonImageMediaPaths(item.text, cwd, homeDir)) enqueue(p);
      }
      continue;
    }
    if (item.role === "assistant") {
      const blocks = Array.isArray(item.blocks) ? item.blocks : [];
      for (const block of blocks) {
        if (block?.media?.kind === "image" && !block.media.previewPath && block.media.path) {
          enqueue(block.media.path);
        } else if (block?.type === "text" && block.text) {
          const segs = parseMarkdownSegments(block.text);
          for (const seg of segs) {
            if (seg.type === "md") {
              for (const p of extractNonImageMediaPaths(seg.text, cwd, homeDir)) enqueue(p);
            }
          }
        }
      }
      if (blocks.length === 0 && item.text) {
        const segs = parseMarkdownSegments(item.text);
        for (const seg of segs) {
          if (seg.type === "md") {
            for (const p of extractNonImageMediaPaths(seg.text, cwd, homeDir)) enqueue(p);
          }
        }
      }
      continue;
    }
    if (item.role === "tool") {
      if (isReadTool(item.toolName) && item.status !== "error" && item.filePath && getMediaKind(item.filePath)) {
        enqueue(item.filePath);
      }
    }
  }
  return out;
}

function buildMediaCardRow({ key, entry, contentW }) {
  const mediaKind = entry.kind || getMediaKind(entry.mimeType) || getMediaKind(entry.path);
  if (!mediaKind) return null;
  const filePath = entry.path || "";
  const previewPath = entry.previewPath || null;
  const posterPath = entry.posterPath || null;
  const name = entry.name || shortFileName(filePath) || mediaKind;
  const extBadge = getMediaExtBadge(name || filePath, entry.mimeType);
  const sizeText = Number.isFinite(entry.sizeBytes) ? formatBytes(entry.sizeBytes) : "";
  const dimsText =
    mediaKind === "image" && Number(entry.width) > 0 && Number(entry.height) > 0
      ? `${Math.round(entry.width)}×${Math.round(entry.height)}`
      : "";
  const outerPadY = 6;

  if (mediaKind === "image") {
    const maxCardW = Math.min(380, Math.max(220, contentW - 12));
    const captionH = 34;
    if (previewPath) {
      const fitted = computeImageDisplaySize({
        width: entry.width,
        height: entry.height,
        maxWidth: maxCardW,
        maxHeight: 240,
      });
      const cardW = Math.max(220, Math.min(maxCardW, fitted.width));
      const cardH = fitted.height + captionH;
      return {
        key,
        kind: "media-card",
        mediaKind: "image",
        filePath,
        previewPath,
        posterPath: null,
        name,
        mimeType: entry.mimeType || "",
        extBadge,
        sizeText,
        dimsText,
        cardW,
        cardH,
        imgW: fitted.width,
        imgH: fitted.height,
        height: cardH + outerPadY,
      };
    }
    const imgH = 72;
    const cardH = imgH + captionH;
    return {
      key,
      kind: "media-card",
      mediaKind: "image",
      filePath,
      previewPath: null,
      posterPath: null,
      name,
      mimeType: entry.mimeType || "",
      extBadge,
      sizeText,
      dimsText,
      cardW: Math.min(340, maxCardW),
      cardH,
      imgW: Math.min(340, maxCardW),
      imgH,
      height: cardH + outerPadY,
    };
  }

  if (mediaKind === "video") {
    const cardW = Math.min(360, Math.max(240, contentW - 12));
    const previewH = 160;
    const captionH = 36;
    const cardH = previewH + captionH;
    return {
      key,
      kind: "media-card",
      mediaKind: "video",
      filePath,
      previewPath,
      posterPath,
      name,
      mimeType: entry.mimeType || "",
      extBadge,
      sizeText,
      dimsText: "",
      cardW,
      cardH,
      imgW: cardW,
      imgH: previewH,
      height: cardH + outerPadY,
    };
  }

  // Audio card
  const cardW = Math.min(340, Math.max(240, contentW - 12));
  const cardH = 62;
  return {
    key,
    kind: "media-card",
    mediaKind: "audio",
    filePath,
    previewPath: null,
    posterPath: null,
    name,
    mimeType: entry.mimeType || "",
    extBadge,
    sizeText,
    dimsText: "",
    cardW,
    cardH,
    imgW: 0,
    imgH: 0,
    height: cardH + outerPadY,
  };
}

function collectVerifiedMediaEntries(structuredList, candidatePaths, mediaMeta) {
  const out = [];
  const seen = new Set();
  const pushEntry = (entry) => {
    if (!entry || typeof entry !== "object") return;
    if (entry.exists === false) return;
    const kind = entry.kind || getMediaKind(entry.mimeType) || getMediaKind(entry.path);
    if (!kind) return;
    const resolved = entry.path ? getMediaMetaEntry(mediaMeta, entry.path) : undefined;
    const merged = resolved && resolved !== null ? { ...entry, ...resolved, name: entry.name || resolved.name } : entry;
    const dedupKey = String(merged.path || merged.previewPath || "").toLowerCase();
    if (dedupKey && seen.has(dedupKey)) return;
    if (dedupKey) seen.add(dedupKey);
    out.push({ ...merged, kind });
  };
  if (Array.isArray(structuredList)) {
    for (const item of structuredList) pushEntry(item);
  }
  if (Array.isArray(candidatePaths) && mediaMeta) {
    for (const p of candidatePaths) {
      const meta = getMediaMetaEntry(mediaMeta, p);
      if (meta && meta.exists !== false) {
        pushEntry({ ...meta, path: meta.path || p });
      }
    }
  }
  return out;
}

function isRawAbsolutePathText(text) {
  const s = String(text || "").trim();
  return (
    /^file:\/\//i.test(s) ||
    /^[A-Za-z]:[\\/]/.test(s) ||
    /^\/(?:Users|home|tmp|var|opt|etc|mnt|private|[a-z])\//.test(s)
  );
}

function replaceMarkdownLinks(text, replacer) {
  const src = String(text || "");
  let out = "";
  let i = 0;
  while (i < src.length) {
    const openBracket = src.indexOf("[", i);
    if (openBracket === -1) {
      out += src.slice(i);
      break;
    }
    const closeBracket = src.indexOf("]", openBracket + 1);
    if (closeBracket === -1 || src[closeBracket + 1] !== "(") {
      out += src.slice(i, openBracket + 1);
      i = openBracket + 1;
      continue;
    }
    const label = src.slice(openBracket + 1, closeBracket);
    if (label.includes("\n") || label.includes("[")) {
      out += src.slice(i, openBracket + 1);
      i = openBracket + 1;
      continue;
    }
    const urlStart = closeBracket + 2;
    let depth = 1;
    let j = urlStart;
    while (j < src.length && depth > 0) {
      const ch = src[j];
      if (ch === "\n" || ch === " " || ch === "\t") break;
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      j += 1;
    }
    if (depth !== 0) {
      out += src.slice(i, closeBracket + 2);
      i = closeBracket + 2;
      continue;
    }
    const url = src.slice(urlStart, j - 1);
    const full = src.slice(openBracket, j);
    out += src.slice(i, openBracket) + replacer(full, label, url);
    i = j;
  }
  return out;
}

function formatInlineFileLabel(rawLabel, rawTarget) {
  const label = String(rawLabel || "").trim();
  const target = String(rawTarget || "").trim();
  const { path: targetPath, line } = stripLineCol(
    /^file:\/\//i.test(target) ? decodeFileUrlPart(target.replace(/^file:\/\/\/?/i, "")) : target
  );
  if (label && !isRawAbsolutePathText(label)) {
    return label;
  }
  const decodedLabel = label
    ? stripLineCol(
        /^file:\/\//i.test(label)
          ? decodeFileUrlPart(label.replace(/^file:\/\/\/?/i, ""))
          : decodeFileUrlPart(label)
      ).path
    : "";
  const base = shortFileName(decodedLabel || targetPath);
  if (!base) return label || target;
  return line && !/:\d+$/.test(base) ? `${base}:${line}` : base;
}

function shortenAbsoluteToken(token) {
  const raw = String(token || "").trim();
  if (!raw || /^https?:\/\//i.test(raw) || /^mailto:/i.test(raw)) return null;
  const isFileUrl = /^file:\/\//i.test(raw);
  const decoded = isFileUrl ? decodeFileUrlPart(raw.replace(/^file:\/\/\/?/i, "")) : raw;
  const normalized = /^\/[A-Za-z]:[\\/]/.test(decoded) ? decoded.slice(1) : decoded;
  const { path: basePath, line } = stripLineCol(normalized);
  if (!basePath || !KNOWN_EXT_RE.test(basePath)) return null;
  if (!isFileUrl && !isRawAbsolutePathText(basePath)) return null;
  const name = shortFileName(basePath);
  if (!name) return null;
  return line ? `${name}:${line}` : name;
}

export function extractFileLinks(text, cwd, homeDir = "") {
  const src = String(text || "");
  if (!src) return [];
  const seen = new Set();
  const out = [];

  const addCandidate = (raw, labelOverride) => {
    const cleaned = String(raw || "").trim().replace(/[),.;'"`>]+$/, "").replace(/^[<(`'"]+/, "");
    if (!cleaned || cleaned.length > 260) return;
    if (/^https?:\/\//i.test(cleaned) || /^mailto:/i.test(cleaned)) return;
    const isFileUrl = /^file:\/\//i.test(cleaned);
    const decoded = isFileUrl ? decodeFileUrlPart(cleaned.replace(/^file:\/\/\/?/i, "")) : cleaned;
    const { path: basePath, line } = stripLineCol(decoded);
    if (!basePath) return;
    const hasWinDrive = /^[A-Za-z]:[\\/]/.test(basePath);
    const looksLikePath = isFileUrl || hasWinDrive || ((basePath.includes("/") || basePath.includes("\\")) && KNOWN_EXT_RE.test(basePath)) || KNOWN_EXT_RE.test(basePath);
    if (!looksLikePath) return;
    if (!isFileUrl && !hasWinDrive && !basePath.includes("/") && !basePath.includes("\\") && /^[^a-zA-Z0-9_]/.test(basePath)) return;
    if (!isFileUrl && !KNOWN_EXT_RE.test(basePath)) return;
    if (/\s/.test(basePath) && !hasWinDrive && !isFileUrl) return;
    const abs = resolvePath(basePath, cwd, homeDir);
    if (!abs || seen.has(abs.toLowerCase())) return;
    seen.add(abs.toLowerCase());
    const fallbackLabel = shortFileName(abs) + (line ? `:${line}` : "");
    const cleanOverride = labelOverride && !isRawAbsolutePathText(labelOverride) ? labelOverride : "";
    const label = cleanOverride ? (cleanOverride.length <= 42 ? cleanOverride : fallbackLabel) : fallbackLabel;
    out.push({ path: abs, line: line || null, label });
  };

  // Explicit markdown links [label](file:///... or relative path), handling balanced parens in URLs.
  const withoutMdLinks = replaceMarkdownLinks(src, (_full, label, url) => {
    if (!/^https?:\/\//i.test(url) && !/^mailto:/i.test(url) && !/^#/i.test(url)) {
      addCandidate(url, label.trim());
    }
    return " ";
  });

  // Inline code spans containing file paths
  const codeSpanRe = /`([^`\n]{2,220})`/g;
  let m;
  while ((m = codeSpanRe.exec(withoutMdLinks)) !== null) {
    const token = m[1].trim();
    if (!/\s/.test(token)) addCandidate(token);
  }

  // Bare raw absolute local paths in prose (Windows drive, file://, POSIX absolute)
  const rawAbsRe = /(?<![A-Za-z0-9_:/\\])(file:\/\/\/?(?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+|[A-Za-z]:[\\/](?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+|\/(?:Users|home|tmp|var|opt|etc|mnt|private)\/(?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+)/gi;
  while ((m = rawAbsRe.exec(withoutMdLinks)) !== null) {
    addCandidate(m[1]);
  }

  return out.slice(0, 6);
}

export function estimateWrappedLines(text, maxCharsPerLine) {
  const cols = Math.max(24, maxCharsPerLine || 72);
  const lines = String(text || "").split("\n");
  let total = 0;
  for (const line of lines) {
    total += Math.max(1, Math.ceil((line.length || 1) / cols));
  }
  return total;
}

export function rewriteLocalFileMarkdownLinks(mdText) {
  let out = String(mdText || "");
  if (!out) return out;

  // 1. Replace markdown links pointing to file:// or local file paths with clean inline code labels.
  out = replaceMarkdownLinks(out, (full, label, url) => {
    if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url) || /^#/i.test(url)) return full;
    const isFileUrl = /^file:\/\//i.test(url);
    const stripped = stripLineCol(isFileUrl ? decodeFileUrlPart(url.replace(/^file:\/\/\/?/i, "")) : url).path;
    const isLocalFile =
      isFileUrl ||
      isRawAbsolutePathText(stripped) ||
      (/^(?:\.\.?[\\/])/.test(stripped) && KNOWN_EXT_RE.test(stripped)) ||
      ((stripped.includes("/") || stripped.includes("\\")) && KNOWN_EXT_RE.test(stripped)) ||
      KNOWN_EXT_RE.test(stripped);
    if (!isLocalFile) return full;
    return `\`${formatInlineFileLabel(label, url)}\``;
  });

  // 2. Shorten absolute local paths inside inline code spans.
  out = out.replace(/`([^`\n]{2,260})`/g, (full, inner) => {
    const trimmed = inner.trim();
    if (/\s/.test(trimmed)) return full;
    const short = shortenAbsoluteToken(trimmed);
    return short ? `\`${short}\`` : full;
  });

  // 3. Shorten bare raw file:// URLs and absolute local paths outside code spans/HTTP URLs.
  out = out.replace(
    /(`[^`\n]*`|https?:\/\/[^\s)<>]+)|(?<![A-Za-z0-9_:/\\])(file:\/\/\/?(?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+|[A-Za-z]:[\\/](?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+|\/(?:Users|home|tmp|var|opt|etc|mnt|private)\/(?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+)/gi,
    (full, protectedChunk, rawPath) => {
      if (protectedChunk) return protectedChunk;
      if (!rawPath) return full;
      const trailMatch = /([.,;:!?]+)$/.exec(rawPath);
      const trail = trailMatch ? trailMatch[1] : "";
      const core = trail ? rawPath.slice(0, -trail.length) : rawPath;
      const short = shortenAbsoluteToken(core);
      return short ? `\`${short}\`${trail}` : full;
    }
  );

  return out;
}

const SKILL_BLOCK_RE = /^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/;

export function parseSkillBlock(text) {
  const normalized = String(text || "").replace(/\r\n/g, "\n");
  const m = SKILL_BLOCK_RE.exec(normalized);
  if (!m) return null;
  return {
    name: m[1].trim(),
    location: m[2].trim(),
    body: m[3] || "",
    userMessage: (m[4] || "").trim(),
  };
}

function isLocalCandidateToken(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed || /\s/.test(trimmed) || /^https?:\/\//i.test(trimmed)) return false;
  const isFileUrl = /^file:\/\//i.test(trimmed);
  const decoded = isFileUrl ? decodeFileUrlPart(trimmed.replace(/^file:\/\/\/?/i, "")) : trimmed;
  const stripped = stripLineCol(decoded).path;
  if (!stripped) return false;
  return Boolean(
    shortenAbsoluteToken(trimmed) ||
      (/^(?:\.\.?[\\/])/.test(stripped) && KNOWN_EXT_RE.test(stripped)) ||
      ((stripped.includes("/") || stripped.includes("\\")) && KNOWN_EXT_RE.test(stripped)) ||
      (/^[A-Za-z0-9._-]+$/.test(stripped) && KNOWN_EXT_RE.test(stripped))
  );
}

function resolveCandidateFilePath(rawTarget, cwd = "", homeDir = "") {
  const raw = String(rawTarget || "").trim();
  if (!raw) return "";
  const isFileUrl = /^file:\/\//i.test(raw);
  const decoded = isFileUrl ? decodeFileUrlPart(raw.replace(/^file:\/\/\/?/i, "")) : raw;
  const normalized = /^\/[A-Za-z]:[\\/]/.test(decoded) ? decoded.slice(1) : decoded;
  const stripped = stripLineCol(normalized).path;
  if (!stripped) return "";
  const isAbs = isFileUrl || /^[A-Za-z]:[\\/]/.test(stripped) || stripped.startsWith("/") || ((stripped === "~" || /^~[\\/]/.test(stripped)) && Boolean(homeDir));
  if (!isAbs && !cwd) return "";
  return resolvePath(stripped, cwd, homeDir);
}

function fileExistsInCache(resolvedPath, fileExistsCache) {
  if (!fileExistsCache) return true;
  if (!resolvedPath) return false;
  if (typeof fileExistsCache === "function") return Boolean(fileExistsCache(resolvedPath));
  if (fileExistsCache instanceof Map) {
    const entry = fileExistsCache.get(resolvedPath.toLowerCase());
    return entry === true || Boolean(entry && typeof entry === "object" && entry.isFile === true);
  }
  return false;
}

export function collectCandidateFilePaths(items, cwd = "", homeDir = "", fileExistsCache = null) {
  const seen = new Set();
  const out = [];
  const add = (raw) => {
    const resolved = resolveCandidateFilePath(raw, cwd, homeDir);
    if (!resolved) return;
    const key = resolved.toLowerCase();
    if (seen.has(key)) return;
    if (fileExistsCache instanceof Map && fileExistsCache.has(key)) return;
    seen.add(key);
    out.push(resolved);
  };
  const scanMarkdown = (src) => {
    const text = String(src || "");
    if (!text) return;
    const withoutMdLinks = replaceMarkdownLinks(text, (_full, _label, url) => {
      if (!/^https?:\/\//i.test(url) && !/^mailto:/i.test(url) && !/^#/i.test(url) && !/^herdr-file:\/\//i.test(url)) {
        const isFileUrl = /^file:\/\//i.test(url);
        const stripped = stripLineCol(isFileUrl ? decodeFileUrlPart(url.replace(/^file:\/\/\/?/i, "")) : url).path;
        if (
          isFileUrl ||
          isRawAbsolutePathText(stripped) ||
          (/^(?:\.\.?[\\/])/.test(stripped) && KNOWN_EXT_RE.test(stripped)) ||
          ((stripped.includes("/") || stripped.includes("\\")) && KNOWN_EXT_RE.test(stripped)) ||
          KNOWN_EXT_RE.test(stripped)
        ) {
          add(stripped);
        }
      }
      return " ";
    });
    const codeSpanRe = /`([^`\n]{2,260})`/g;
    let m;
    while ((m = codeSpanRe.exec(withoutMdLinks)) !== null) {
      const token = m[1].trim();
      if (isLocalCandidateToken(token)) add(token);
    }
    const rawAbsRe = /(?<![A-Za-z0-9_:/\\])(file:\/\/\/?(?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+|[A-Za-z]:[\\/](?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+|\/(?:Users|home|tmp|var|opt|etc|mnt|private)\/(?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+)/gi;
    while ((m = rawAbsRe.exec(withoutMdLinks)) !== null) {
      const core = m[1].replace(/([.,;:!?]+)$/, "");
      if (shortenAbsoluteToken(core)) add(core);
    }
  };

  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue;
    if (item.role === "user") {
      const skill = parseSkillBlock(item.text);
      if (skill && skill.body) scanMarkdown(skill.body);
      continue;
    }
    if (item.role !== "assistant") continue;
    const blocks = Array.isArray(item.blocks) && item.blocks.length > 0
      ? item.blocks
      : item.text
        ? [{ type: "text", text: item.text }]
        : [];
    for (const block of blocks) {
      if (!block || block.type !== "text" || !block.text) continue;
      for (const seg of parseMarkdownSegments(block.text)) {
        if (seg.type === "md") scanMarkdown(seg.text);
      }
    }
  }
  return out;
}

/**
 * Convert local markdown file links, inline code file paths, and bare absolute/file:// paths
 * into clickable `[label](herdr-file://...)` markdown links for TextView.on_link_click.
 * When `fileExistsCache` (Map or predicate) is provided, only verified existing files become links.
 */
export function linkifyLocalFileMarkdown(mdText, fileExistsCache = null, opts = {}) {
  let out = String(mdText || "");
  if (!out) return out;
  const cwd = opts?.cwd || "";
  const homeDir = opts?.homeDir || "";

  const makeLink = (label, rawTarget) => {
    const safeLabel = String(label || rawTarget || "").replace(/[\[\]]/g, "\\$&");
    const encoded = encodeURIComponent(String(rawTarget || ""));
    return `[${safeLabel}](herdr-file://${encoded})`;
  };

  // 1. Convert markdown links pointing to file:// or local files into clickable herdr-file:// links.
  out = replaceMarkdownLinks(out, (full, label, url) => {
    if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url) || /^#/i.test(url) || /^herdr-file:\/\//i.test(url)) {
      return full;
    }
    const isFileUrl = /^file:\/\//i.test(url);
    const stripped = stripLineCol(isFileUrl ? decodeFileUrlPart(url.replace(/^file:\/\/\/?/i, "")) : url).path;
    const isLocalFile =
      isFileUrl ||
      isRawAbsolutePathText(stripped) ||
      (/^(?:\.\.?[\\/])/.test(stripped) && KNOWN_EXT_RE.test(stripped)) ||
      ((stripped.includes("/") || stripped.includes("\\")) && KNOWN_EXT_RE.test(stripped)) ||
      KNOWN_EXT_RE.test(stripped);
    if (!isLocalFile) return full;
    const cleanLabel = formatInlineFileLabel(label, url);
    if (!fileExistsCache) return makeLink(cleanLabel, stripped);
    const resolved = resolveCandidateFilePath(stripped, cwd, homeDir);
    return fileExistsInCache(resolved, fileExistsCache)
      ? makeLink(cleanLabel, resolved)
      : `\`${cleanLabel}\``;
  });

  // 2. Convert inline code spans that look like local file paths into clickable inline links.
  out = out.replace(/`([^`\n]{2,260})`/g, (full, inner) => {
    const trimmed = inner.trim();
    if (/\s/.test(trimmed) || /^https?:\/\//i.test(trimmed)) return full;
    const stripped = stripLineCol(trimmed).path;
    const short = shortenAbsoluteToken(trimmed);
    const isLocal =
      Boolean(short) ||
      (/^(?:\.\.?[\\/])/.test(stripped) && KNOWN_EXT_RE.test(stripped)) ||
      ((stripped.includes("/") || stripped.includes("\\")) && KNOWN_EXT_RE.test(stripped));
    if (!isLocal) return full;
    if (!fileExistsCache) return makeLink(short || trimmed, stripped);
    const resolved = resolveCandidateFilePath(stripped, cwd, homeDir);
    return fileExistsInCache(resolved, fileExistsCache)
      ? makeLink(short || trimmed, resolved)
      : full;
  });

  // 3. Convert bare file:// URLs and absolute local paths outside existing links/code spans.
  out = out.replace(
    /(\[[^\]]*\]\([^)]*\)|`[^`\n]*`|https?:\/\/[^\s)<>]+)|(?<![A-Za-z0-9_:/\\])(file:\/\/\/?(?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+|[A-Za-z]:[\\/](?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+|\/(?:Users|home|tmp|var|opt|etc|mnt|private)\/(?:[^\s`"'<>()[\]]|\([^\s`"'<>()[\]]*\))+)/gi,
    (full, protectedChunk, rawPath) => {
      if (protectedChunk) return protectedChunk;
      if (!rawPath) return full;
      const trailMatch = /([.,;:!?]+)$/.exec(rawPath);
      const trail = trailMatch ? trailMatch[1] : "";
      const core = trail ? rawPath.slice(0, -trail.length) : rawPath;
      const short = shortenAbsoluteToken(core);
      if (!short) return full;
      const target = /^file:\/\//i.test(core)
        ? stripLineCol(decodeFileUrlPart(core.replace(/^file:\/\/\/?/i, ""))).path
        : stripLineCol(core).path;
      if (!fileExistsCache) return `${makeLink(short, target)}${trail}`;
      const resolved = resolveCandidateFilePath(target, cwd, homeDir);
      return fileExistsInCache(resolved, fileExistsCache)
        ? `${makeLink(short, resolved)}${trail}`
        : `\`${short}\`${trail}`;
    }
  );

  return out;
}

export function estimatePillStripHeight(links, contentW, fontSize = 11) {
  const arr = Array.isArray(links) ? links : [];
  if (arr.length === 0) return 0;
  const charW = fontSize * 0.65;
  const padX = 18;
  const gapX = 5;
  const rowH = 22;
  const gapY = 5;
  const leadW = 16;
  let lines = 1;
  let x = leadW;
  for (const link of arr) {
    const labelLen = String(link?.label || "").length;
    const w = Math.min(Math.max(44, contentW - leadW - 8), Math.ceil(labelLen * charW + padX));
    if (x > leadW && x + gapX + w > contentW) {
      lines += 1;
      x = leadW + w;
    } else {
      x += (x > leadW ? gapX : 0) + w;
    }
  }
  return lines * rowH + Math.max(0, lines - 1) * gapY + 12;
}

export function estimateMarkdownHeight(mdText, contentWidthPx, fontSize) {
  const charsPerLine = Math.max(28, Math.floor((contentWidthPx - 24) / (fontSize * 0.52)));
  const rawLines = String(mdText || "").split("\n");
  let h = 8;
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      h += 10;
    } else if (/^#{1,6}\s/.test(trimmed)) {
      h += Math.ceil(fontSize * 2.1);
    } else if (/^[-*+]\s|^\d+\.\s/.test(trimmed)) {
      const wrapped = Math.max(1, Math.ceil(trimmed.length / Math.max(24, charsPerLine - 4)));
      h += wrapped * Math.ceil(fontSize * 1.5) + 3;
    } else if (/^>/.test(trimmed)) {
      const wrapped = Math.max(1, Math.ceil(trimmed.length / Math.max(24, charsPerLine - 3)));
      h += wrapped * Math.ceil(fontSize * 1.5) + 4;
    } else if (/^[-*_]{3,}$/.test(trimmed)) {
      h += 14;
    } else {
      const wrapped = Math.max(1, Math.ceil(trimmed.length / charsPerLine));
      h += wrapped * Math.ceil(fontSize * 1.48);
    }
  }
  return Math.max(28, h + 6);
}

export function buildFlatRows(items, opts = {}) {
  const {
    cwd = "",
    homeDir = "",
    widthPx = 760,
    fontSize = 13,
    monoSize = 12,
    collapsedCot = new Set(),
    cotDefaultCollapsed = false,
    expandedTools = new Set(),
    toolsDefaultExpanded = false,
    expandedSkills = new Set(),
    expandedFileGroups = new Set(),
    copiedKey = null,
    mediaMeta = null,
    fileExistsCache = null,
    sessionStreaming = false,
    now = Date.now(),
  } = opts;

  const contentW = Math.max(260, widthPx - 32);
  const proseChars = Math.max(28, Math.floor((contentW - 24) / (fontSize * 0.54)));
  const monoChars = Math.max(28, Math.floor((contentW - 36) / (monoSize * 0.61)));
  const rows = [];

  for (const item of items) {
    if (!item) continue;

    if (item.role === "user") {
      const text = String(item.text || "");
      const skill = parseSkillBlock(text);
      if (skill) {
        const skillId = `${item.id}`;
        const expanded = expandedSkills.has(skillId);
        rows.push({
          key: `skill-hdr:${skillId}`,
          kind: "skill-hdr",
          skillId,
          name: skill.name,
          location: skill.location,
          locationDisplay: folderDisplay(skill.location, homeDir),
          expanded,
          height: 28,
        });
        if (expanded && skill.body.trim()) {
          const mdText = rewriteLocalFileMarkdownLinks(skill.body);
          rows.push({
            key: `skill-md:${skillId}`,
            kind: "md",
            text: mdText,
            rawText: skill.body,
            height: estimateMarkdownHeight(mdText, contentW, fontSize),
          });
        }
        const mediaEntries = collectVerifiedMediaEntries(
          item.media,
          skill.userMessage ? extractNonImageMediaPaths(skill.userMessage, cwd, homeDir) : [],
          mediaMeta
        );
        if (skill.userMessage) {
          const promptItem = { ...item, text: skill.userMessage };
          const lines = estimateWrappedLines(skill.userMessage, proseChars);
          const height = Math.max(36, 18 + lines * Math.ceil(fontSize * 1.45) + (item.delivery && item.delivery !== "prompt" ? 16 : 0));
          rows.push({
            key: `user:${item.id}`,
            kind: "user",
            item: promptItem,
            height: height + 8,
          });
        }
        for (let mi = 0; mi < mediaEntries.length; mi++) {
          const card = buildMediaCardRow({
            key: `media:user:${item.id}:${mi}`,
            entry: mediaEntries[mi],
            contentW,
          });
          if (card) rows.push(card);
        }
        continue;
      }
      const mediaEntries = collectVerifiedMediaEntries(
        item.media,
        text ? extractNonImageMediaPaths(text, cwd, homeDir) : [],
        mediaMeta
      );
      if (text.trim() || mediaEntries.length === 0) {
        const lines = estimateWrappedLines(text, proseChars);
        const height = Math.max(36, 18 + lines * Math.ceil(fontSize * 1.45) + (item.delivery && item.delivery !== "prompt" ? 16 : 0));
        rows.push({
          key: `user:${item.id}`,
          kind: "user",
          item,
          height: height + 8,
        });
      }
      for (let mi = 0; mi < mediaEntries.length; mi++) {
        const card = buildMediaCardRow({
          key: `media:user:${item.id}:${mi}`,
          entry: mediaEntries[mi],
          contentW,
        });
        if (card) rows.push(card);
      }
      continue;
    }

    if (item.role === "assistant") {
      const blocks = Array.isArray(item.blocks) && item.blocks.length > 0
        ? item.blocks
        : [
            ...(item.thinking ? [{ type: "thinking", text: item.thinking }] : []),
            ...(item.text ? [{ type: "text", text: item.text }] : []),
          ];
      const emittedMediaKeys = new Set();

      for (let bi = 0; bi < blocks.length; bi++) {
        const block = blocks[bi];
        if (!block) continue;
        if (block.media) {
          const entries = collectVerifiedMediaEntries([block.media], [], mediaMeta);
          for (let mi = 0; mi < entries.length; mi++) {
            const card = buildMediaCardRow({
              key: `media:asst:${item.id}:${bi}:${mi}`,
              entry: entries[mi],
              contentW,
            });
            if (card) {
              emittedMediaKeys.add(String(card.filePath || card.previewPath || "").toLowerCase());
              rows.push(card);
            }
          }
          continue;
        }
        if (!block.text) continue;

        if (block.type === "thinking") {
          const cotId = `${item.id}:${bi}`;
          const isCollapsed = collapsedCot.has(cotId) ? !cotDefaultCollapsed : cotDefaultCollapsed;
          const preview = String(block.text).replace(/\s+/g, " ").trim().slice(0, 80);
          rows.push({
            key: `cot-hdr:${cotId}`,
            kind: "cot-hdr",
            cotId,
            collapsed: isCollapsed,
            streaming: Boolean(sessionStreaming && !item.done && bi === blocks.length - 1),
            preview,
            height: 24,
          });
          if (!isCollapsed) {
            const cotLines = String(block.text).replace(/\r\n/g, "\n").split("\n");
            for (let li = 0; li < cotLines.length; li++) {
              const lineText = cotLines[li];
              const wrapCount = Math.max(1, Math.ceil((lineText.length || 1) / Math.max(28, proseChars - 4)));
              rows.push({
                key: `cot-ln:${cotId}:${li}`,
                kind: "cot-line",
                cotId,
                text: lineText,
                isLast: li === cotLines.length - 1,
                height: wrapCount * Math.ceil((fontSize - 1) * 1.42) + (li === cotLines.length - 1 ? 8 : 1),
              });
            }
          }
          continue;
        }

        if (block.type === "text") {
          const parsedUsage =
            item.done || !sessionStreaming ? parseAgyUsageOutput(block.text) : null;
          if (parsedUsage) {
            rows.push({
              key: `usage-card:${item.id}:${bi}`,
              kind: "usage-card",
              usage: parsedUsage,
              height: computeUsageCardHeight(parsedUsage),
            });
            continue;
          }
          const segs = parseMarkdownSegments(block.text);
          const mdCombined = segs
            .filter((s) => s.type === "md")
            .map((s) => s.text)
            .join("\n");
          const rawFileLinks = item.done && mdCombined ? extractFileLinks(mdCombined, cwd, homeDir) : [];
          const fileLinks = fileExistsCache
            ? rawFileLinks.filter((l) => fileExistsInCache(l?.path, fileExistsCache))
            : rawFileLinks;
          for (let si = 0; si < segs.length; si++) {
            const seg = segs[si];
            if (seg.type === "md") {
              const mdText = rewriteLocalFileMarkdownLinks(seg.text);
              rows.push({
                key: `md:${item.id}:${bi}:${si}`,
                kind: "md",
                text: mdText,
                rawText: seg.text,
                height: estimateMarkdownHeight(mdText, contentW, fontSize),
              });
            } else if (seg.type === "code") {
              const codeKey = `code:${item.id}:${bi}:${si}`;
              const codeLines = String(seg.code || "").split("\n");
              rows.push({
                key: `code-hdr:${codeKey}`,
                kind: "code-hdr",
                codeKey,
                lang: seg.lang || "text",
                code: seg.code || "",
                copied: copiedKey === codeKey,
                height: 28,
              });
              const displayLines = codeLines.slice(0, 120);
              for (let ci = 0; ci < displayLines.length; ci++) {
                const ln = displayLines[ci];
                const isFirst = ci === 0;
                const isLast = ci === displayLines.length - 1 && codeLines.length <= 120;
                rows.push({
                  key: `code-ln:${codeKey}:${ci}`,
                  kind: "code-line",
                  text: untab(ln),
                  isFirst,
                  isLast,
                  height: Math.ceil(monoSize * 1.45) + (isFirst ? 7 : 0) + (isLast ? 8 : 0),
                });
              }
              if (codeLines.length > 120) {
                rows.push({
                  key: `code-trunc:${codeKey}`,
                  kind: "code-line",
                  text: `… ${codeLines.length - 120} more lines (click header to copy all)`,
                  isFirst: false,
                  isLast: true,
                  dim: true,
                  height: Math.ceil(monoSize * 1.5) + 8,
                });
              }
            }
          }
          if (fileLinks.length === 1) {
            const link = fileLinks[0];
            rows.push({
              key: `file:${item.id}:${bi}:0`,
              kind: "file-link",
              link,
              isMedia: isMediaFilePath(link.path),
              isLast: true,
              height: 27,
            });
          } else if (fileLinks.length > 1) {
            const groupId = `${item.id}:${bi}`;
            const isExpanded = expandedFileGroups.has(groupId);
            rows.push({
              key: `file-strip:${groupId}`,
              kind: "file-strip",
              groupId,
              links: fileLinks,
              expanded: isExpanded,
              height: estimatePillStripHeight(fileLinks, contentW, 11),
            });
            if (isExpanded) {
              for (let fi = 0; fi < fileLinks.length; fi++) {
                const link = fileLinks[fi];
                rows.push({
                  key: `file:${groupId}:${fi}`,
                  kind: "file-link",
                  groupId,
                  link,
                  isMedia: isMediaFilePath(link.path),
                  isLast: fi === fileLinks.length - 1,
                  height: fi === fileLinks.length - 1 ? 26 : 23,
                });
              }
            }
          }
          const mdMediaPaths = item.done && mdCombined ? extractNonImageMediaPaths(mdCombined, cwd, homeDir) : [];
          const mdMediaEntries = collectVerifiedMediaEntries([], mdMediaPaths, mediaMeta);
          for (let mi = 0; mi < mdMediaEntries.length; mi++) {
            const entry = mdMediaEntries[mi];
            const dk = String(entry.path || entry.previewPath || "").toLowerCase();
            if (dk && emittedMediaKeys.has(dk)) continue;
            const card = buildMediaCardRow({
              key: `media:md:${item.id}:${bi}:${mi}`,
              entry,
              contentW,
            });
            if (card) {
              if (dk) emittedMediaKeys.add(dk);
              rows.push(card);
            }
          }
        }
      }

      if (Array.isArray(item.media) && item.media.length > 0) {
        const extraEntries = collectVerifiedMediaEntries(item.media, [], mediaMeta);
        for (let mi = 0; mi < extraEntries.length; mi++) {
          const entry = extraEntries[mi];
          const dk = String(entry.path || entry.previewPath || "").toLowerCase();
          if (dk && emittedMediaKeys.has(dk)) continue;
          const card = buildMediaCardRow({
            key: `media:asst-item:${item.id}:${mi}`,
            entry,
            contentW,
          });
          if (card) {
            if (dk) emittedMediaKeys.add(dk);
            rows.push(card);
          }
        }
      }

      if (item.errorMessage) {
        rows.push({
          key: `asst-err:${item.id}`,
          kind: "error",
          text: item.errorMessage,
          height: 20 + estimateWrappedLines(item.errorMessage, proseChars) * Math.ceil(fontSize * 1.4),
        });
      }
      continue;
    }

    if (item.role === "tool") {
      const toolId = item.toolCallId || item.id;
      const isExpanded = expandedTools.has(toolId) ? !toolsDefaultExpanded : toolsDefaultExpanded;
      const durationMs = Number.isFinite(item.durationMs)
        ? item.durationMs
        : item.status === "running" && item.startedAt
          ? Math.max(0, now - item.startedAt)
          : null;
      const isRead = isReadTool(item.toolName);
      const isWrite = isWriteTool(item.toolName);
      const isEdit = isEditTool(item.toolName);
      const { lines: diffLines, totalLines: totalDiffLines } = extractDiffInfo(item);
      const outputLines = item.output
        ? String(item.output).replace(/\r\n/g, "\n").split("\n")
        : [];
      const summary = summarizeToolArgs(item.toolName, item.args, item.filePath, cwd, homeDir, {
        expanded: isExpanded,
      });
      const resolvedFile = item.filePath ? resolvePath(item.filePath, cwd, homeDir) : "";
      const collapsedDiffLimit = isEdit
        ? EDIT_COLLAPSED_DIFF_LINES
        : isWrite
          ? WRITE_COLLAPSED_DIFF_LINES
          : DEFAULT_COLLAPSED_DIFF_LINES;
      const shownDiff = diffLines.length > 0
        ? diffLines.slice(0, isExpanded ? EXPANDED_DIFF_LINES : collapsedDiffLimit)
        : [];
      const hiddenDiff = Math.max(0, totalDiffLines - shownDiff.length);
      const showOutput =
        outputLines.length > 0 &&
        (isExpanded || item.status === "error" || (!isRead && diffLines.length === 0));
      const hasBody = Boolean(resolvedFile) || diffLines.length > 0 || outputLines.length > 0;
      const hasVisibleBody =
        Boolean(resolvedFile && isExpanded) || shownDiff.length > 0 || hiddenDiff > 0 || showOutput;

      rows.push({
        key: `tool-hdr:${toolId}`,
        kind: "tool-hdr",
        toolId,
        toolName: item.toolName || "tool",
        summary,
        status: item.status || "running",
        durationText: durationMs !== null ? formatDuration(durationMs) : "",
        exitCode: item.exitCode,
        expanded: isExpanded,
        hasBody,
        isLast: !hasVisibleBody,
        height: 30,
      });

      if (resolvedFile && isExpanded) {
        rows.push({
          key: `tool-file:${toolId}`,
          kind: "tool-file",
          toolId,
          status: item.status || "running",
          filePath: resolvedFile,
          label: folderDisplay(resolvedFile),
          isLast: shownDiff.length === 0 && hiddenDiff === 0 && !showOutput,
          height: 24,
        });
      }

      if (shownDiff.length > 0) {
        for (let di = 0; di < shownDiff.length; di++) {
          rows.push({
            key: `tool-diff:${toolId}:${di}`,
            kind: "tool-diff",
            toolId,
            status: item.status || "running",
            diff: shownDiff[di],
            isLast: di === shownDiff.length - 1 && hiddenDiff === 0 && !showOutput,
            height: Math.ceil(monoSize * 1.48),
          });
        }
        if (hiddenDiff > 0) {
          rows.push({
            key: `tool-more-diff:${toolId}`,
            kind: "tool-more",
            toolId,
            status: item.status || "running",
            text: `… ${hiddenDiff} more diff lines · click or Ctrl+O to ${isExpanded ? "collapse" : "expand"}`,
            isLast: !showOutput,
            height: 22,
          });
        }
      }

      if (showOutput) {
        const maxLines = isExpanded ? 120 : 3;
        const shownOut = outputLines.slice(0, maxLines).map((line) => untab(line));
        const hiddenOut = outputLines.length - shownOut.length;
        const isFirst = shownDiff.length === 0 && hiddenDiff === 0 && !(resolvedFile && isExpanded);
        const isLast = hiddenOut === 0;
        let totalWrappedLines = 0;
        for (const text of shownOut) {
          totalWrappedLines += isExpanded
            ? Math.max(1, Math.min(3, Math.ceil((text.length || 1) / monoChars)))
            : 1;
        }
        rows.push({
          key: `tool-out:${toolId}`,
          kind: "tool-out",
          toolId,
          status: item.status || "running",
          text: shownOut.join("\n"),
          lineCount: shownOut.length,
          isFirst,
          isLast,
          height: totalWrappedLines * Math.ceil(monoSize * 1.42) + (isFirst ? 5 : 2) + (isLast ? 5 : 2),
        });
        if (hiddenOut > 0) {
          rows.push({
            key: `tool-more-out:${toolId}`,
            kind: "tool-more",
            toolId,
            status: item.status || "running",
            text: `… ${hiddenOut} more lines · click or Ctrl+O to ${isExpanded ? "collapse" : "expand"}`,
            isLast: true,
            height: 22,
          });
        }
      }

      const toolMediaCandidates =
        isRead && item.status !== "error" && resolvedFile && getMediaKind(resolvedFile)
          ? [resolvedFile]
          : [];
      const toolMediaEntries = collectVerifiedMediaEntries(item.media, toolMediaCandidates, mediaMeta);
      for (let mi = 0; mi < toolMediaEntries.length; mi++) {
        const card = buildMediaCardRow({
          key: `media:tool:${toolId}:${mi}`,
          entry: toolMediaEntries[mi],
          contentW,
        });
        if (card) rows.push(card);
      }

      // Small bottom spacer after each tool card.
      rows.push({
        key: `tool-gap:${toolId}`,
        kind: "spacer",
        height: 6,
      });
      continue;
    }

    if (item.role === "notice") {
      rows.push({
        key: `notice:${item.id}`,
        kind: "notice",
        level: item.level || "info",
        text: item.text || "",
        height: Math.max(26, 12 + estimateWrappedLines(item.text || "", proseChars) * Math.ceil(fontSize * 1.38)),
      });
      continue;
    }

    if (item.role === "error") {
      rows.push({
        key: `error:${item.id}`,
        kind: "error",
        text: item.text || "",
        height: Math.max(30, 16 + estimateWrappedLines(item.text || "", proseChars) * Math.ceil(fontSize * 1.4)),
      });
    }
  }

  if (rows.length > 0) {
    rows.push({ key: "tail-spacer", kind: "spacer", height: 12 });
  }
  return rows;
}
