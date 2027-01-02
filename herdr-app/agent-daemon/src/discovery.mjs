import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_FILE_LIMIT = 200;
const MAX_FILE_LIMIT = 500;
const MAX_SCAN_FILES = 4000;
const DEFAULT_CONVERSATION_LIMIT = 50;
const MAX_CONVERSATION_LIMIT = 200;
const MAX_SESSION_HEAD_BYTES = 16 * 1024;
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "build",
  "__pycache__",
  ".venv",
  "venv",
  ".next",
]);

function normalizePathForCompare(p) {
  if (typeof p !== "string") return "";
  let s = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") s = s.toLowerCase();
  return s;
}

function resolveRealSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const WORKSPACE_FILES_CACHE_TTL_MS = 5000;
const WORKSPACE_FILES_CACHE_MAX = 16;
const workspaceFilesCache = new Map();

function isInsideDir(candidate, parent, preResolvedParent = null) {
  const realParent = preResolvedParent || resolveRealSafe(parent);
  const realCandidate = resolveRealSafe(candidate);
  const rel = path.relative(realParent, realCandidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function clampConversationLimit(limit) {
  const n = Number.isInteger(limit) ? limit : Number.parseInt(String(limit ?? ""), 10);
  if (!Number.isInteger(n) || n <= 0) return DEFAULT_CONVERSATION_LIMIT;
  return Math.max(1, Math.min(MAX_CONVERSATION_LIMIT, n));
}

export function fuzzyScore(text, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return 0;
  const t = String(text || "").toLowerCase();
  if (!t) return -1;

  const exactIdx = t.indexOf(q);
  if (exactIdx === 0) return 1000 - t.length * 0.01;
  if (exactIdx > 0) {
    const prev = t[exactIdx - 1];
    const boundary = prev === "/" || prev === "\\" || prev === "-" || prev === "_" || prev === "." || prev === " ";
    return (boundary ? 700 : 450) - exactIdx * 2 - t.length * 0.01;
  }

  let qi = 0;
  let score = 0;
  let prevMatch = -2;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) continue;
    score += 10;
    if (ti === prevMatch + 1) score += 18;
    if (ti === 0) {
      score += 20;
    } else {
      const prev = t[ti - 1];
      if (prev === "/" || prev === "\\" || prev === "-" || prev === "_" || prev === "." || prev === " ") {
        score += 16;
      }
    }
    prevMatch = ti;
    qi += 1;
  }
  if (qi < q.length) return -1;
  return score - t.length * 0.02;
}

export function fuzzyFilter(items, query, getSearch, maxItems = DEFAULT_FILE_LIMIT) {
  const q = String(query || "").trim();
  if (!q) return items.slice(0, maxItems);
  const scored = [];
  for (const item of items) {
    const s = fuzzyScore(getSearch(item), q);
    if (s >= 0) scored.push({ item, score: s });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxItems).map((x) => x.item);
}

export function readModelsStoreFallback(piDir) {
  if (!piDir) return [];
  const storePath = path.join(piDir, "models-store.json");
  try {
    if (!fs.existsSync(storePath)) return [];
    const raw = JSON.parse(fs.readFileSync(storePath, "utf8"));
    if (!raw || typeof raw !== "object") return [];
    const models = [];
    for (const [providerKey, entry] of Object.entries(raw)) {
      const list = Array.isArray(entry?.models) ? entry.models : [];
      for (const m of list) {
        if (!m || typeof m.id !== "string" || !m.id.trim()) continue;
        const provider = typeof m.provider === "string" && m.provider.trim() ? m.provider.trim() : providerKey;
        models.push({
          id: m.id,
          name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : m.id,
          provider,
          ref: provider ? `${provider}/${m.id}` : m.id,
          reasoning: Boolean(m.reasoning),
          contextWindow: Number.isFinite(m.contextWindow) ? m.contextWindow : null,
          maxTokens: Number.isFinite(m.maxTokens) ? m.maxTokens : null,
          input: Array.isArray(m.input) ? m.input : ["text"],
          cost: m.cost ?? null,
          harness: "pi",
        });
      }
    }
    return models;
  } catch {
    return [];
  }
}

function readPrefixText(filePath, maxBytes = MAX_SESSION_HEAD_BYTES) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function extractUserPreview(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
      return block.text;
    }
  }
  return "";
}

function cleanTitle(raw) {
  const oneLine = String(raw || "").replace(/\s+/g, " ").trim();
  if (!oneLine) return "";
  return oneLine.length > 96 ? `${oneLine.slice(0, 93)}…` : oneLine;
}

function parsePiSessionSummary(filePath, fallbackCwd) {
  const head = readPrefixText(filePath);
  if (!head) return null;
  const lines = head.split(/\r?\n/);
  let header = null;
  let sessionName = "";
  let firstUserText = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!header && obj?.type === "session") {
      header = obj;
      continue;
    }
    if (obj?.type === "session_info" && typeof obj.name === "string" && obj.name.trim()) {
      sessionName = obj.name.trim();
    }
    if (!firstUserText && obj?.type === "message" && obj.message?.role === "user") {
      firstUserText = extractUserPreview(obj.message.content);
    }
    if (sessionName && firstUserText) break;
  }

  if (!header?.id) return null;
  let updatedAt = typeof header.timestamp === "string" ? header.timestamp : null;
  try {
    const stat = fs.statSync(filePath);
    updatedAt = stat.mtime.toISOString();
  } catch {
    // Keep header timestamp fallback.
  }

  return {
    id: String(header.id),
    sessionId: String(header.id),
    sessionPath: filePath,
    cwd: typeof header.cwd === "string" ? header.cwd : fallbackCwd || "",
    title: cleanTitle(sessionName || firstUserText) || String(header.id).slice(0, 12),
    updatedAt,
    harness: "pi",
  };
}

function encodePiDirCandidates(cwd) {
  const resolved = path.resolve(cwd);
  const replaced = resolved.replace(/[:\\/]/g, "-").replace(/-+$/, "");
  return new Set([`--${replaced}--`.toLowerCase(), `--${replaced}---`.toLowerCase()]);
}

export function listPiConversations({ piDir, cwd, limit = DEFAULT_CONVERSATION_LIMIT } = {}) {
  if (!piDir) return [];
  const sessionsRoot = path.resolve(piDir, "sessions");
  if (!fs.existsSync(sessionsRoot)) return [];

  const maxItems = clampConversationLimit(limit);
  const targetCwdNorm = cwd ? normalizePathForCompare(cwd) : "";
  const candidates = cwd ? encodePiDirCandidates(cwd) : null;

  let dirEntries;
  try {
    dirEntries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const realSessionsRoot = resolveRealSafe(sessionsRoot);
  const matchedDirs = [];
  for (const entry of dirEntries) {
    if (!entry.isDirectory()) continue;
    const fullDir = path.resolve(sessionsRoot, entry.name);
    if (!isInsideDir(fullDir, sessionsRoot, realSessionsRoot)) continue;
    if (!candidates || candidates.has(entry.name.toLowerCase())) {
      matchedDirs.push(fullDir);
    }
  }

  // Fallback: match by first session header's cwd when directory naming differs.
  if (targetCwdNorm && matchedDirs.length === 0) {
    for (const entry of dirEntries) {
      if (!entry.isDirectory()) continue;
      const fullDir = path.resolve(sessionsRoot, entry.name);
      if (!isInsideDir(fullDir, sessionsRoot, realSessionsRoot)) continue;
      try {
        const firstJsonl = fs.readdirSync(fullDir).find((n) => n.endsWith(".jsonl"));
        if (!firstJsonl) continue;
        const headLine = readPrefixText(path.join(fullDir, firstJsonl), 2048).split(/\r?\n/)[0];
        if (!headLine) continue;
        const obj = JSON.parse(headLine);
        if (obj?.type === "session" && obj.cwd && normalizePathForCompare(obj.cwd) === targetCwdNorm) {
          matchedDirs.push(fullDir);
        }
      } catch {
        // Ignore unreadable session directory.
      }
    }
  }

  const files = [];
  for (const dir of matchedDirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const fullPath = path.resolve(dir, entry.name);
      if (!isInsideDir(fullPath, sessionsRoot, realSessionsRoot)) continue;
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(fullPath).mtimeMs;
      } catch {
        continue;
      }
      files.push({ fullPath, mtimeMs });
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const results = [];
  for (const f of files.slice(0, maxItems * 2)) {
    const summary = parsePiSessionSummary(f.fullPath, cwd);
    if (!summary) continue;
    if (targetCwdNorm && summary.cwd && normalizePathForCompare(summary.cwd) !== targetCwdNorm) {
      continue;
    }
    results.push(summary);
    if (results.length >= maxItems) break;
  }
  return results;
}

export function listRecentWorkspaces({ piDir, sessions = [], limit = 50 } = {}) {
  const maxItems = clampConversationLimit(limit);
  const byKey = new Map();

  const upsert = (rawCwd, { active = false, tsMs = 0 } = {}) => {
    if (typeof rawCwd !== "string" || !rawCwd.trim()) return;
    const cwd = rawCwd.trim();
    const key = normalizePathForCompare(cwd);
    if (!key) return;
    const existing = byKey.get(key);
    const label = path.basename(cwd.replace(/[\\/]+$/, "")) || cwd;
    if (existing) {
      if (active) existing.activeCount += 1;
      if (tsMs > existing.lastUsedAtMs) existing.lastUsedAtMs = tsMs;
    } else {
      byKey.set(key, {
        cwd,
        label,
        activeCount: active ? 1 : 0,
        lastUsedAtMs: tsMs || 0,
      });
    }
  };

  for (const s of sessions) {
    if (!s || typeof s.cwd !== "string") continue;
    const ts = Number.isFinite(s.updatedAt)
      ? s.updatedAt
      : Number.isFinite(s.createdAt)
        ? s.createdAt
        : Date.now();
    upsert(s.cwd, { active: true, tsMs: ts });
  }

  if (piDir) {
    const sessionsRoot = path.resolve(piDir, "sessions");
    if (fs.existsSync(sessionsRoot)) {
      let dirEntries = [];
      try {
        dirEntries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
      } catch {
        dirEntries = [];
      }
      const realSessionsRoot = resolveRealSafe(sessionsRoot);
      for (const entry of dirEntries) {
        if (!entry.isDirectory()) continue;
        const fullDir = path.resolve(sessionsRoot, entry.name);
        if (!isInsideDir(fullDir, sessionsRoot, realSessionsRoot)) continue;
        let files;
        try {
          files = fs.readdirSync(fullDir, { withFileTypes: true });
        } catch {
          continue;
        }
        let newestFile = null;
        let newestMtime = 0;
        for (const f of files) {
          if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
          const fullPath = path.resolve(fullDir, f.name);
          if (!isInsideDir(fullPath, sessionsRoot, realSessionsRoot)) continue;
          try {
            const st = fs.statSync(fullPath);
            if (st.mtimeMs >= newestMtime) {
              newestMtime = st.mtimeMs;
              newestFile = fullPath;
            }
          } catch {
            // Ignore racing file removal.
          }
        }
        if (!newestFile) continue;
        try {
          const headLine = readPrefixText(newestFile, 2048).split(/\r?\n/)[0];
          if (!headLine) continue;
          const obj = JSON.parse(headLine);
          if (obj?.type === "session" && typeof obj.cwd === "string" && obj.cwd.trim()) {
            upsert(obj.cwd, { active: false, tsMs: newestMtime });
          }
        } catch {
          // Ignore malformed session header.
        }
      }
    }
  }

  const list = Array.from(byKey.values());
  list.sort((a, b) => {
    if (a.activeCount > 0 !== b.activeCount > 0) {
      return a.activeCount > 0 ? -1 : 1;
    }
    return b.lastUsedAtMs - a.lastUsedAtMs;
  });

  return list.slice(0, maxItems).map(({ cwd, label, activeCount, lastUsedAtMs }) => ({
    cwd,
    label,
    activeCount,
    lastUsedAt: new Date(lastUsedAtMs || 0).toISOString(),
  }));
}

function runCommandLines(cmd, args, cwd, timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout) => {
        if (err && (!stdout || stdout.length === 0)) {
          resolve(null);
          return;
        }
        const lines = String(stdout || "")
          .split(/\r?\n/)
          .map((l) => l.trim().replace(/\\/g, "/"))
          .filter(Boolean);
        resolve(lines);
      }
    );
  });
}

function walkFilesFallback(rootDir, maxCount) {
  const results = [];
  const stack = [""];
  while (stack.length > 0 && results.length < maxCount) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= maxCount) break;
      const name = entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        stack.push(relDir ? `${relDir}/${name}` : name);
      } else if (entry.isFile()) {
        results.push(relDir ? `${relDir}/${name}` : name);
      }
    }
  }
  return results;
}

export async function listWorkspaceFiles({ cwd, query = "", limit = DEFAULT_FILE_LIMIT } = {}) {
  if (typeof cwd !== "string" || !cwd.trim()) {
    throw new Error("cwd is required");
  }
  const resolved = path.resolve(cwd.trim());
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`Directory not found: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Path is not a directory: ${resolved}`);
  }

  const maxItems = Math.max(1, Math.min(MAX_FILE_LIMIT, Number.isInteger(limit) ? limit : DEFAULT_FILE_LIMIT));
  const cacheKey = normalizePathForCompare(resolved);
  const now = Date.now();
  const cached = workspaceFilesCache.get(cacheKey);
  let bounded;
  let truncated;
  if (cached && now - cached.at < WORKSPACE_FILES_CACHE_TTL_MS && cached.mtimeMs === stat.mtimeMs) {
    bounded = cached.bounded;
    truncated = cached.truncated;
  } else {
    let allFiles = await runCommandLines(
      "rg",
      ["--files", "--hidden", "--glob", "!.git", "--glob", "!node_modules"],
      resolved
    );
    if (!allFiles) {
      allFiles = await runCommandLines(
        "git",
        ["--no-optional-locks", "-c", "core.fsmonitor=false", "ls-files", "--cached", "--others", "--exclude-standard"],
        resolved
      );
    }
    if (!allFiles) {
      allFiles = walkFilesFallback(resolved, MAX_SCAN_FILES);
    }
    truncated = allFiles.length > MAX_SCAN_FILES;
    bounded = truncated ? allFiles.slice(0, MAX_SCAN_FILES) : allFiles;
    if (workspaceFilesCache.size >= WORKSPACE_FILES_CACHE_MAX) {
      const oldestKey = workspaceFilesCache.keys().next().value;
      if (oldestKey !== undefined) workspaceFilesCache.delete(oldestKey);
    }
    workspaceFilesCache.set(cacheKey, { at: now, mtimeMs: stat.mtimeMs, bounded, truncated });
  }
  const q = String(query || "").trim();
  const files = q
    ? fuzzyFilter(bounded, q, (p) => p, maxItems)
    : bounded.slice(0, maxItems);

  return {
    cwd: resolved,
    files,
    totalScanned: bounded.length,
    truncated: truncated || files.length < bounded.length,
  };
}

function formatContextLabel(filePath, cwd, homeDir) {
  const normFile = path.resolve(filePath).replace(/\\/g, "/");
  if (cwd) {
    const normCwd = path.resolve(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
    const cmpFile = process.platform === "win32" ? normFile.toLowerCase() : normFile;
    const cmpCwd = process.platform === "win32" ? normCwd.toLowerCase() : normCwd;
    if (cmpFile.startsWith(cmpCwd + "/")) {
      return normFile.slice(normCwd.length + 1);
    }
  }
  if (homeDir) {
    const normHome = path.resolve(homeDir).replace(/\\/g, "/").replace(/\/+$/, "");
    const cmpFile = process.platform === "win32" ? normFile.toLowerCase() : normFile;
    const cmpHome = process.platform === "win32" ? normHome.toLowerCase() : normHome;
    if (cmpFile.startsWith(cmpHome + "/")) {
      return "~" + normFile.slice(normHome.length);
    }
  }
  return normFile;
}

function isReadableFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function scanSkillsDir(dirPath, scope, seenNames, out) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dirPath, entry.name);
    let skillName = null;
    if (entry.isDirectory()) {
      const skillMd = path.join(full, "SKILL.md");
      if (isReadableFile(skillMd)) {
        skillName = entry.name;
      }
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      skillName = entry.name.replace(/\.md$/i, "");
    }
    if (!skillName) continue;
    const key = skillName.toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    out.push({ name: skillName, source: scope, path: full });
  }
}

function scanExtensionsDir(dirPath, scope, seenNames, out) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dirPath, entry.name);
    let extName = null;
    if (entry.isFile() && /\.(?:ts|js|mjs|cjs)$/i.test(entry.name)) {
      extName = entry.name.replace(/\.(?:ts|js|mjs|cjs)$/i, "");
    } else if (entry.isDirectory()) {
      for (const idx of ["index.ts", "index.js", "index.mjs", "index.cjs"]) {
        if (isReadableFile(path.join(full, idx))) {
          extName = entry.name;
          break;
        }
      }
    }
    if (!extName) continue;
    const key = extName.toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    out.push({ name: extName, source: scope, path: full });
  }
}

function collectAncestorDirs(cwd) {
  if (!cwd) return [];
  const dirs = [];
  let cur = path.resolve(cwd);
  for (;;) {
    dirs.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

export function discoverStartupContext({
  harness = "pi",
  cwd = "",
  piDir = "",
  homeDir = os.homedir(),
  commands = [],
} = {}) {
  const resolvedCwd = cwd ? path.resolve(cwd) : "";
  const effectivePiDir = piDir || path.join(homeDir, ".config", "pi");
  const contextFiles = [];
  const seenContext = new Set();

  const addContextFile = (filePath, scope) => {
    if (!filePath || !isReadableFile(filePath)) return;
    const normKey = normalizePathForCompare(resolveRealSafe(filePath));
    if (!normKey || seenContext.has(normKey)) return;
    seenContext.add(normKey);
    contextFiles.push({
      path: path.resolve(filePath).replace(/\\/g, "/"),
      label: formatContextLabel(filePath, resolvedCwd, homeDir),
      scope,
    });
  };

  // Global context files first.
  if (harness === "agy") {
    addContextFile(path.join(homeDir, ".gemini", "AGENTS.md"), "global");
    addContextFile(path.join(homeDir, ".gemini", "CLAUDE.md"), "global");
    addContextFile(path.join(homeDir, ".gemini", "antigravity-cli", "AGENTS.md"), "global");
    addContextFile(path.join(homeDir, ".gemini", "antigravity-cli", "CLAUDE.md"), "global");
  } else if (harness === "opencode") {
    const opencodeDir = path.join(homeDir, ".config", "opencode");
    addContextFile(path.join(opencodeDir, "AGENTS.md"), "global");
    addContextFile(path.join(opencodeDir, "CLAUDE.md"), "global");
  } else if (harness === "codex") {
    const codexDir = path.join(homeDir, ".codex");
    addContextFile(path.join(codexDir, "AGENTS.md"), "global");
    addContextFile(path.join(codexDir, "AGENTS.override.md"), "global");
  } else if (harness === "claude") {
    const claudeDir = path.join(homeDir, ".claude");
    addContextFile(path.join(claudeDir, "CLAUDE.md"), "global");
    addContextFile(path.join(claudeDir, "AGENTS.md"), "global");
  } else {
    addContextFile(path.join(effectivePiDir, "AGENTS.md"), "global");
    addContextFile(path.join(effectivePiDir, "CLAUDE.md"), "global");
  }

  // Walk ancestors from filesystem root down to cwd.
  const ancestors = collectAncestorDirs(resolvedCwd).reverse();
  for (const dir of ancestors) {
    addContextFile(path.join(dir, "AGENTS.md"), "workspace");
    addContextFile(path.join(dir, "CLAUDE.md"), "workspace");
  }

  // Skills discovery.
  const skills = [];
  const seenSkills = new Set();
  if (harness === "agy") {
    scanSkillsDir(path.join(homeDir, ".gemini", "skills"), "global", seenSkills, skills);
    scanSkillsDir(path.join(homeDir, ".gemini", "antigravity-cli", "skills"), "global", seenSkills, skills);
    for (const dir of ancestors) {
      scanSkillsDir(path.join(dir, ".agents", "skills"), "workspace", seenSkills, skills);
      scanSkillsDir(path.join(dir, ".gemini", "skills"), "workspace", seenSkills, skills);
    }
    if (Array.isArray(commands)) {
      for (const cmd of commands) {
        if (!cmd || typeof cmd.name !== "string" || !cmd.name.trim()) continue;
        const name = cmd.name.trim();
        const key = name.toLowerCase();
        if (seenSkills.has(key)) continue;
        seenSkills.add(key);
        skills.push({
          name,
          source: cmd.source || "native",
          ...(cmd.path ? { path: cmd.path } : {}),
        });
      }
    }
  } else if (harness === "opencode") {
    const opencodeDir = path.join(homeDir, ".config", "opencode");
    scanSkillsDir(path.join(opencodeDir, "skills"), "global", seenSkills, skills);
    scanSkillsDir(path.join(opencodeDir, "skill"), "global", seenSkills, skills);
    scanSkillsDir(path.join(homeDir, ".agents", "skills"), "global", seenSkills, skills);
    for (const dir of ancestors) {
      scanSkillsDir(path.join(dir, ".opencode", "skills"), "workspace", seenSkills, skills);
      scanSkillsDir(path.join(dir, ".opencode", "skill"), "workspace", seenSkills, skills);
      scanSkillsDir(path.join(dir, ".agents", "skills"), "workspace", seenSkills, skills);
    }
    if (Array.isArray(commands)) {
      for (const cmd of commands) {
        if (!cmd || typeof cmd.name !== "string" || !cmd.name.trim()) continue;
        const name = cmd.name.trim();
        const key = name.toLowerCase();
        if (seenSkills.has(key)) continue;
        seenSkills.add(key);
        skills.push({
          name,
          source: cmd.source || "native",
          ...(cmd.path ? { path: cmd.path } : {}),
        });
      }
    }
  } else if (harness === "codex") {
    const codexDir = path.join(homeDir, ".codex");
    scanSkillsDir(path.join(codexDir, "skills"), "global", seenSkills, skills);
    scanSkillsDir(path.join(homeDir, ".agents", "skills"), "global", seenSkills, skills);
    for (const dir of ancestors) {
      scanSkillsDir(path.join(dir, ".codex", "skills"), "workspace", seenSkills, skills);
      scanSkillsDir(path.join(dir, ".agents", "skills"), "workspace", seenSkills, skills);
    }
    if (Array.isArray(commands)) {
      for (const cmd of commands) {
        if (!cmd || typeof cmd.name !== "string" || !cmd.name.trim()) continue;
        const name = cmd.name.trim();
        const key = name.toLowerCase();
        if (seenSkills.has(key)) continue;
        seenSkills.add(key);
        skills.push({
          name,
          source: cmd.source || "skill",
          ...(cmd.path ? { path: cmd.path } : {}),
        });
      }
    }
  } else if (harness === "claude") {
    const claudeDir = path.join(homeDir, ".claude");
    scanSkillsDir(path.join(claudeDir, "skills"), "global", seenSkills, skills);
    scanSkillsDir(path.join(homeDir, ".agents", "skills"), "global", seenSkills, skills);
    for (const dir of ancestors) {
      scanSkillsDir(path.join(dir, ".claude", "skills"), "workspace", seenSkills, skills);
      scanSkillsDir(path.join(dir, ".agents", "skills"), "workspace", seenSkills, skills);
    }
    if (Array.isArray(commands)) {
      for (const cmd of commands) {
        if (!cmd || typeof cmd.name !== "string" || !cmd.name.trim()) continue;
        const name = cmd.name.trim();
        const key = name.toLowerCase();
        if (seenSkills.has(key)) continue;
        seenSkills.add(key);
        skills.push({
          name,
          source: cmd.source || "native",
          ...(cmd.path ? { path: cmd.path } : {}),
        });
      }
    }
  } else {
    scanSkillsDir(path.join(effectivePiDir, "skills"), "global", seenSkills, skills);
    for (const dir of ancestors) {
      scanSkillsDir(path.join(dir, ".pi", "skills"), "workspace", seenSkills, skills);
      scanSkillsDir(path.join(dir, ".agents", "skills"), "workspace", seenSkills, skills);
    }
    if (Array.isArray(commands)) {
      for (const cmd of commands) {
        if (!cmd || cmd.source !== "skill" || typeof cmd.name !== "string") continue;
        const name = cmd.name.replace(/^skill:/i, "").trim();
        if (!name) continue;
        const key = name.toLowerCase();
        if (seenSkills.has(key)) continue;
        seenSkills.add(key);
        skills.push({
          name,
          source: cmd.scope || "skill",
          ...(cmd.path ? { path: cmd.path } : {}),
        });
      }
    }
  }

  skills.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

  // Extensions / plugins discovery.
  const extensions = [];
  if (harness === "opencode") {
    const seenExt = new Set();
    const opencodeDir = path.join(homeDir, ".config", "opencode");
    scanExtensionsDir(path.join(opencodeDir, "plugins"), "global", seenExt, extensions);
    scanExtensionsDir(path.join(opencodeDir, "plugin"), "global", seenExt, extensions);
    for (const dir of ancestors) {
      scanExtensionsDir(path.join(dir, ".opencode", "plugins"), "workspace", seenExt, extensions);
      scanExtensionsDir(path.join(dir, ".opencode", "plugin"), "workspace", seenExt, extensions);
    }
    extensions.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  } else if (harness !== "agy" && harness !== "codex" && harness !== "claude") {
    const seenExt = new Set();
    scanExtensionsDir(path.join(effectivePiDir, "extensions"), "global", seenExt, extensions);
    if (resolvedCwd) {
      scanExtensionsDir(path.join(resolvedCwd, ".pi", "extensions"), "workspace", seenExt, extensions);
    }
    const settingsPath = path.join(effectivePiDir, "settings.json");
    if (isReadableFile(settingsPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
        const pkgList = Array.isArray(raw?.packages) ? raw.packages : [];
        for (const pkg of pkgList) {
          const rawPkg =
            typeof pkg === "string"
              ? pkg
              : pkg && typeof pkg === "object"
                ? (pkg.source || pkg.name || pkg.path || "")
                : "";
          if (typeof rawPkg !== "string" || !rawPkg.trim()) continue;
          const clean = rawPkg.trim().replace(/^npm:/i, "");
          const key = clean.toLowerCase();
          if (seenExt.has(key)) continue;
          seenExt.add(key);
          extensions.push({ name: clean, source: "package" });
        }
        const extList = Array.isArray(raw?.extensions) ? raw.extensions : [];
        for (const ext of extList) {
          if (typeof ext !== "string" || !ext.trim()) continue;
          const clean = path.basename(ext.trim()).replace(/\.(?:ts|js|mjs|cjs)$/i, "");
          const key = clean.toLowerCase();
          if (seenExt.has(key)) continue;
          seenExt.add(key);
          extensions.push({ name: clean, source: "settings", path: ext.trim() });
        }
      } catch {
        // Ignore malformed settings.json during startup context discovery.
      }
    }
    extensions.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  return { contextFiles, skills, extensions };
}
