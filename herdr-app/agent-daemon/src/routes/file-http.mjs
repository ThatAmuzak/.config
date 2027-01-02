import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeSlashes } from "../media.mjs";
import { formatError } from "../protocol.mjs";
import { sendJson } from "./http-utils.mjs";

const DEFAULT_FILE_VIEW_MAX_BYTES = 524288;
const MIN_FILE_VIEW_MAX_BYTES = 1024;
const MAX_FILE_VIEW_MAX_BYTES = 2 * 1024 * 1024;

const LANGUAGE_BY_EXT = Object.freeze({
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "jsx",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".json": "json",
  ".jsonc": "json",
  ".md": "markdown",
  ".markdown": "markdown",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".dart": "dart",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".swift": "swift",
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".cs": "csharp",
  ".rb": "ruby",
  ".php": "php",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
  ".ps1": "powershell",
  ".psm1": "powershell",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
  ".ini": "ini",
  ".xml": "xml",
  ".html": "html",
  ".htm": "html",
  ".css": "css",
  ".scss": "scss",
  ".sql": "sql",
  ".graphql": "graphql",
  ".gql": "graphql",
  ".txt": "text",
});

function inferLanguageForFile(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (base === "dockerfile") return "dockerfile";
  if (base === "makefile") return "makefile";
  const ext = path.extname(base);
  return LANGUAGE_BY_EXT[ext] || "text";
}

export function resolveFileCandidatePath(rawPath, cwd) {
  if (typeof rawPath !== "string") return null;
  let cleaned = rawPath.trim();
  if (!cleaned || cleaned.includes("\0")) return null;

  if (/^file:\/\/\/?/i.test(cleaned)) {
    cleaned = cleaned.replace(/^file:\/\/\/?/i, "");
    const hashIdx = cleaned.indexOf("#");
    if (hashIdx !== -1) cleaned = cleaned.slice(0, hashIdx);
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // Keep raw if malformed encoding.
    }
    if (/^\/[A-Za-z]:[\\/]/.test(cleaned)) cleaned = cleaned.slice(1);
  }

  cleaned = cleaned.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, "");

  if (cleaned === "~") {
    cleaned = os.homedir();
  } else if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    cleaned = path.join(os.homedir(), cleaned.slice(2));
  }

  const base = cwd && cwd.trim() ? cwd : process.cwd();
  const resolveWithBase = (p) => (path.isAbsolute(p) ? path.resolve(p) : path.resolve(base, p));

  const direct = resolveWithBase(cleaned);
  if (fs.existsSync(direct)) return direct;

  const lineColMatch = /^(.+?):(\d+)(?:-\d+)?(?::\d+)?$/.exec(cleaned);
  if (lineColMatch && lineColMatch[1].length > 1) {
    return resolveWithBase(lineColMatch[1]);
  }
  return direct;
}

export function normalizeForPathCompare(p) {
  const resolved = path.resolve(p).replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isRealPathInside(realTarget, realParent) {
  const rel = path.relative(realParent, realTarget);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function isRealPathAllowedInSession(realTarget, entry, { includeTextMedia = false } = {}) {
  let realCwd;
  try {
    realCwd = fs.realpathSync(entry.cwd);
  } catch {
    realCwd = path.resolve(entry.cwd);
  }

  if (isRealPathInside(realTarget, realCwd)) {
    return true;
  }
  const targetNorm = normalizeForPathCompare(realTarget);
  const matchesAny = (list) => {
    for (const refPath of list) {
      const resolvedRef = resolveFileCandidatePath(refPath, entry.cwd);
      if (!resolvedRef) continue;
      try {
        const realRef = fs.realpathSync(resolvedRef);
        if (normalizeForPathCompare(realRef) === targetNorm) {
          return true;
        }
      } catch {
        // Ignore missing referenced file.
      }
    }
    return false;
  };
  if (matchesAny(entry.timeline.getReferencedFilePaths())) {
    return true;
  }
  if (includeTextMedia && typeof entry.timeline.getReferencedMediaPaths === "function") {
    if (matchesAny(entry.timeline.getReferencedMediaPaths())) {
      return true;
    }
  }
  return false;
}

function trimTrailingPartialUtf8(buf) {
  if (buf.length === 0) return buf;
  let end = buf.length;
  let contCount = 0;
  while (end > 0 && contCount < 3 && (buf[end - 1] & 0xc0) === 0x80) {
    end -= 1;
    contCount += 1;
  }
  if (end === 0) return buf;
  const lead = buf[end - 1];
  let expectedLen = 1;
  if ((lead & 0x80) === 0) expectedLen = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return buf;

  const actualLen = buf.length - (end - 1);
  return actualLen < expectedLen ? buf.subarray(0, end - 1) : buf;
}

export function handleFileRequest(reqUrl, res, registry) {
  const sessionId = reqUrl.searchParams.get("sessionId") || "";
  const rawFilePath = reqUrl.searchParams.get("path") || "";
  const maxBytesRaw = reqUrl.searchParams.get("maxBytes");
  const parsedMaxBytes =
    maxBytesRaw !== null ? Number.parseInt(maxBytesRaw, 10) : DEFAULT_FILE_VIEW_MAX_BYTES;
  const maxBytes = Number.isInteger(parsedMaxBytes)
    ? Math.max(MIN_FILE_VIEW_MAX_BYTES, Math.min(MAX_FILE_VIEW_MAX_BYTES, parsedMaxBytes))
    : DEFAULT_FILE_VIEW_MAX_BYTES;

  const entry = sessionId ? registry.getSession(sessionId) : null;
  if (!entry) {
    sendJson(res, 404, { ok: false, error: `Session not found: ${sessionId}` });
    return;
  }
  const absCandidate = resolveFileCandidatePath(rawFilePath, entry.cwd);
  if (!absCandidate) {
    sendJson(res, 400, { ok: false, error: "Invalid file path" });
    return;
  }

  let realTarget;
  try {
    realTarget = fs.realpathSync(absCandidate);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      sendJson(res, 404, { ok: false, error: "File not found" });
      return;
    }
    sendJson(res, 400, { ok: false, error: formatError(err) });
    return;
  }

  let stat;
  try {
    stat = fs.statSync(realTarget);
  } catch (err) {
    sendJson(res, 404, { ok: false, error: formatError(err) });
    return;
  }
  if (!stat.isFile()) {
    sendJson(res, 400, { ok: false, error: "Target path is not a file" });
    return;
  }

  let realCwd;
  try {
    realCwd = fs.realpathSync(entry.cwd);
  } catch {
    realCwd = path.resolve(entry.cwd);
  }

  const allowed = isRealPathAllowedInSession(realTarget, entry);

  if (!allowed) {
    sendJson(res, 403, { ok: false, error: "Forbidden: file outside session scope" });
    return;
  }

  const readLen = Math.min(stat.size, maxBytes);
  const buf = Buffer.allocUnsafe(readLen);
  let bytesRead = 0;
  let fd;
  try {
    fd = fs.openSync(realTarget, "r");
    if (readLen > 0) {
      bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  const slice = buf.subarray(0, bytesRead);
  const probeSlice = slice.subarray(0, Math.min(slice.length, 8192));
  const isBinary = probeSlice.includes(0);
  const truncated = !isBinary && stat.size > maxBytes;
  const content = isBinary
    ? ""
    : (truncated ? trimTrailingPartialUtf8(slice) : slice).toString("utf8");
  const lineCount = isBinary || content.length === 0 ? 0 : content.split(/\r?\n/).length;

  let displayPath;
  if (isRealPathInside(realTarget, realCwd)) {
    displayPath = normalizeSlashes(path.relative(realCwd, realTarget));
  } else {
    const homeDir = os.homedir();
    if (isRealPathInside(realTarget, homeDir)) {
      displayPath = `~/${normalizeSlashes(path.relative(homeDir, realTarget))}`;
    } else {
      displayPath = normalizeSlashes(realTarget);
    }
  }

  sendJson(res, 200, {
    ok: true,
    path: normalizeSlashes(realTarget),
    displayPath,
    name: path.basename(realTarget),
    language: inferLanguageForFile(realTarget),
    sizeBytes: stat.size,
    truncated,
    isBinary,
    lineCount,
    content,
  });
}
