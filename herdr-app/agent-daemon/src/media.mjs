import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_CACHE_BYTES = 128 * 1024 * 1024;
export const DEFAULT_MAX_CACHE_FILES = 256;
export const MAX_MEDIA_COPY_BYTES = 25 * 1024 * 1024;

const IMAGE_MIME_BY_EXT = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
});

const VIDEO_MIME_BY_EXT = Object.freeze({
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".m4v": "video/x-m4v",
});

const AUDIO_MIME_BY_EXT = Object.freeze({
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".flac": "audio/flac",
});

const MIME_TO_EXT = Object.freeze({
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
  "image/svg+xml": ".svg",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/avif": ".avif",
  "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico",
  "image/tiff": ".tiff",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/x-matroska": ".mkv",
  "video/x-msvideo": ".avi",
  "video/x-m4v": ".m4v",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/aac": ".aac",
  "audio/ogg": ".ogg",
  "audio/opus": ".opus",
  "audio/flac": ".flac",
});

const BASE64_DATA_URL_RE = /^data:([^;,]+)?(?:;[^;,]*)*;base64,([\s\S]+)$/i;
const MAX_MEDIA_REF_ENTRIES = 4096;
const mediaRefRegistry = new Map();

export function buildMediaUrl(key) {
  return `/media/${encodeURIComponent(String(key))}`;
}

function safeExt(rawExt) {
  const lower = String(rawExt || "").trim().toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(lower) ? lower : "";
}

export function registerMediaRef(absPath, mimeType = "") {
  if (typeof absPath !== "string" || !absPath.trim()) return null;
  let realPath;
  try {
    realPath = fs.realpathSync(absPath);
  } catch {
    realPath = path.resolve(absPath);
  }
  const kind = inferMediaKind(mimeType, realPath);
  const resolvedMime = inferMimeType(mimeType, realPath, kind);
  const ext = safeExt(path.extname(realPath)) || safeExt(extensionForMedia(resolvedMime, realPath, kind));
  const hash16 = crypto.createHash("sha256").update(realPath).digest("hex").slice(0, 16);
  const key = `ref-${hash16}${ext}`;

  if (mediaRefRegistry.has(key)) {
    mediaRefRegistry.delete(key);
  }
  mediaRefRegistry.set(key, { realPath, mimeType: resolvedMime });
  while (mediaRefRegistry.size > MAX_MEDIA_REF_ENTRIES) {
    const oldestKey = mediaRefRegistry.keys().next().value;
    mediaRefRegistry.delete(oldestKey);
  }
  return key;
}

export function isValidMediaKey(key) {
  if (typeof key !== "string" || key.length === 0) return false;
  if (key === "." || key === "..") return false;
  if (key.includes("..") || key.includes("/") || key.includes("\\") || key.includes("\0")) {
    return false;
  }
  if (/[\x00-\x1f\x7f]/.test(key)) return false;
  return true;
}

function isFileInsideDir(filePath, dirPath) {
  try {
    const realDir = fs.realpathSync(dirPath);
    const realFile = fs.realpathSync(filePath);
    const rel = path.relative(realDir, realFile);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

export function resolveMediaKey(key, cacheDir) {
  if (!isValidMediaKey(key)) {
    return { error: "forbidden" };
  }

  const registered = mediaRefRegistry.get(key);
  if (registered) {
    try {
      const realPath = fs.realpathSync(registered.realPath);
      const stat = fs.statSync(realPath);
      if (stat.isFile()) {
        return {
          filePath: realPath,
          mimeType: registered.mimeType || inferMimeType("", realPath),
          sizeBytes: stat.size,
          stat,
        };
      }
    } catch {
      return null;
    }
  }

  if (cacheDir) {
    try {
      if (fs.existsSync(cacheDir)) {
        const realCacheDir = fs.realpathSync(cacheDir);
        const candidate = path.join(realCacheDir, key);
        if (fs.existsSync(candidate)) {
          const realCandidate = fs.realpathSync(candidate);
          const rel = path.relative(realCacheDir, realCandidate);
          if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
            return { error: "forbidden" };
          }
          const stat = fs.statSync(realCandidate);
          if (stat.isFile()) {
            return {
              filePath: realCandidate,
              mimeType: inferMimeType("", realCandidate),
              sizeBytes: stat.size,
              stat,
            };
          }
        }
      }
    } catch {
      return null;
    }
  }

  return null;
}

export function saveUploadedAttachment({
  buffer,
  filename = "",
  mimeType = "",
  cacheDir,
  appHome = null,
  maxCacheBytes = DEFAULT_MAX_CACHE_BYTES,
  maxCacheFiles = DEFAULT_MAX_CACHE_FILES,
} = {}) {
  if (!Buffer.isBuffer(buffer) || !cacheDir) {
    throw new Error("Upload buffer and cacheDir are required");
  }
  fs.mkdirSync(cacheDir, { recursive: true });

  const cleanOriginal = path
    .basename(String(filename || "").replace(/\\/g, "/"))
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, "")
    .trim();
  const cleanedMime = cleanMime(mimeType);
  const mediaKind = inferMediaKind(cleanedMime, cleanOriginal);
  const originalExt = safeExt(path.extname(cleanOriginal));

  let ext = originalExt;
  if (!ext) {
    if (MIME_TO_EXT[cleanedMime]) ext = MIME_TO_EXT[cleanedMime];
    else if (cleanedMime === "application/pdf") ext = ".pdf";
    else if (cleanedMime === "text/plain") ext = ".txt";
    else if (cleanedMime === "text/markdown") ext = ".md";
    else if (cleanedMime === "application/json") ext = ".json";
    else if (mediaKind) ext = extensionForMedia(cleanedMime, cleanOriginal, mediaKind);
    else ext = ".bin";
  }

  let kind = mediaKind;
  if (!kind) {
    if (ext === ".pdf" || cleanedMime === "application/pdf") kind = "pdf";
    else kind = "file";
  }

  const resolvedMime =
    cleanedMime ||
    (kind === "pdf"
      ? "application/pdf"
      : inferMimeType("", cleanOriginal || `upload${ext}`, mediaKind));

  const savedFilename = `upload-${crypto.randomUUID()}${ext}`;
  const fullPath = path.join(cacheDir, savedFilename);
  const tmp = `${fullPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buffer);
  fs.renameSync(tmp, fullPath);
  pruneMediaCache(cacheDir, { maxBytes: maxCacheBytes, maxFiles: maxCacheFiles });

  const dims = kind === "image" ? probeImageDimensions(buffer) : { width: null, height: null };
  const displayName = cleanOriginal || savedFilename;

  return {
    path: normalizeSlashes(fullPath),
    previewPath: toAppHomeRelative(fullPath, appHome),
    mediaUrl: buildMediaUrl(savedFilename),
    kind,
    mimeType: resolvedMime,
    name: displayName,
    sizeBytes: buffer.length,
    width: dims.width,
    height: dims.height,
  };
}

export function normalizeSlashes(p) {
  if (typeof p !== "string") return "";
  let s = p.trim().replace(/\\/g, "/");
  if (s.startsWith("//")) s = "//" + s.slice(2).replace(/\/+/g, "/");
  else s = s.replace(/\/+/g, "/");
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) s = s.replace(/\/+$/, "");
  return s;
}

function decodeFileUrl(raw) {
  const s = String(raw || "").trim();
  if (!/^file:\/\/\/?/i.test(s)) return s;
  let stripped = s.replace(/^file:\/\/\/?/i, "");
  try {
    stripped = decodeURIComponent(stripped);
  } catch {
    // Keep raw if malformed encoding.
  }
  if (/^\/[A-Za-z]:[\\/]/.test(stripped)) stripped = stripped.slice(1);
  return stripped;
}

function cleanMime(mimeType) {
  if (typeof mimeType !== "string") return "";
  return mimeType.split(";")[0].trim().toLowerCase();
}

export function inferMediaKind(mimeType, filePath = "") {
  const mime = cleanMime(mimeType);
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";

  const ext = path.extname(String(filePath || "").split(/[?#]/)[0]).toLowerCase();
  if (IMAGE_MIME_BY_EXT[ext]) return "image";
  if (VIDEO_MIME_BY_EXT[ext]) return "video";
  if (AUDIO_MIME_BY_EXT[ext]) return "audio";
  return null;
}

const TEXT_MEDIA_RAW_ABS_PART =
  "(?:file:\\/\\/\\/?(?:[^\\s`\"'<>()\\[\\]]|\\([^\\s`\"'<>()\\[\\]]*\\))+|[A-Za-z]:[\\\\/](?:[^\\s`\"'<>()\\[\\]]|\\([^\\s`\"'<>()\\[\\]]*\\))+|~(?!\\w)[\\\\/](?:[^\\s`\"'<>()\\[\\]]|\\([^\\s`\"'<>()\\[\\]]*\\))+|\\/(?:Users|home|tmp|var|opt|etc|mnt|private)\\/(?:[^\\s`\"'<>()\\[\\]]|\\([^\\s`\"'<>()\\[\\]]*\\))+)";
const TEXT_MEDIA_BARE_ABS_RE = new RegExp(`(?<![A-Za-z0-9_:/\\\\])(${TEXT_MEDIA_RAW_ABS_PART})`, "gi");
const TEXT_MEDIA_QUOTED_RE =
  /["']((?:file:\/\/\/?|[A-Za-z]:[\\/]|~[\\/]|\/(?:Users|home|tmp|var|opt|etc|mnt|private)\/)[^"'\n]{2,260})["']/gi;

function stripFencedCodeBlocks(text) {
  const lines = String(text || "").split(/\r?\n/);
  const out = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (const line of lines) {
    if (!fenceChar) {
      const open = /^\s*(`{3,}|~{3,})/.exec(line);
      if (open) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        continue;
      }
      out.push(line);
    } else {
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }
  return out.join("\n");
}

function extractMarkdownLinkTargets(text) {
  const targets = [];
  let out = "";
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("[", i);
    if (start === -1) {
      out += text.slice(i);
      break;
    }
    const closeBracket = text.indexOf("](", start + 1);
    if (closeBracket === -1) {
      out += text.slice(i);
      break;
    }
    let depth = 1;
    let j = closeBracket + 2;
    while (j < text.length && depth > 0) {
      const ch = text[j];
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      j += 1;
    }
    if (depth !== 0) {
      out += text.slice(i, closeBracket + 2);
      i = closeBracket + 2;
      continue;
    }
    const labelStart = start > 0 && text[start - 1] === "!" ? start - 1 : start;
    out += text.slice(i, labelStart) + " ";
    targets.push(text.slice(closeBracket + 2, j - 1));
    i = j;
  }
  return { targets, stripped: out };
}

export function extractTextMediaPaths(text, cwd = "", homeDir = os.homedir()) {
  const src = stripFencedCodeBlocks(text);
  if (!src) return [];
  const seen = new Set();
  const out = [];

  const addCandidate = (raw) => {
    const cleaned = String(raw || "")
      .trim()
      .replace(/[),.;'"`>]+$/, "")
      .replace(/^[<(`'"]+/, "");
    if (!cleaned || cleaned.length > 320 || cleaned.includes("\0")) return;
    if (/^https?:\/\//i.test(cleaned) || /^mailto:/i.test(cleaned) || /^data:/i.test(cleaned)) {
      return;
    }
    const isFileUrl = /^file:\/\/\/?/i.test(cleaned);
    let basePath = decodeFileUrl(cleaned);
    if (/^\/[A-Za-z]:[\\/]/.test(basePath)) basePath = basePath.slice(1);
    basePath = basePath.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, "");
    const lineColMatch = /^(.+?):(\d+)(?:-\d+)?(?::\d+)?$/.exec(basePath);
    if (lineColMatch && lineColMatch[1].length > 1 && inferMediaKind("", lineColMatch[1])) {
      basePath = lineColMatch[1];
    }
    if (!basePath || !inferMediaKind("", basePath)) return;

    const isTilde = basePath === "~" || basePath.startsWith("~/") || basePath.startsWith("~\\");
    if (isTilde && homeDir) {
      basePath = basePath === "~" ? homeDir : path.join(homeDir, basePath.slice(2));
    }
    const hasWinDrive = /^[A-Za-z]:[\\/]/.test(basePath);
    const hasSlash = basePath.includes("/") || basePath.includes("\\");
    if (!isFileUrl && !hasWinDrive && !hasSlash && !cwd) return;

    const abs = path.isAbsolute(basePath)
      ? path.resolve(basePath)
      : cwd
        ? path.resolve(cwd, basePath)
        : "";
    if (!abs || !inferMediaKind("", abs)) return;
    const norm = normalizeSlashes(abs);
    const key = norm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(norm);
  };

  const { targets, stripped: withoutMdLinks } = extractMarkdownLinkTargets(src);
  for (const url of targets) {
    if (!/^https?:\/\//i.test(url) && !/^mailto:/i.test(url) && !/^#/i.test(url)) {
      addCandidate(url);
    }
  }

  const codeSpanRe = /`([^`\n]{2,260})`/g;
  let m;
  while ((m = codeSpanRe.exec(withoutMdLinks)) !== null) {
    addCandidate(m[1].trim());
  }

  TEXT_MEDIA_QUOTED_RE.lastIndex = 0;
  while ((m = TEXT_MEDIA_QUOTED_RE.exec(withoutMdLinks)) !== null) {
    addCandidate(m[1]);
  }

  TEXT_MEDIA_BARE_ABS_RE.lastIndex = 0;
  while ((m = TEXT_MEDIA_BARE_ABS_RE.exec(withoutMdLinks)) !== null) {
    addCandidate(m[1]);
  }

  return out;
}

export function inferMimeType(mimeType, filePath = "", kind = null) {
  const mime = cleanMime(mimeType);
  if (mime) return mime === "image/jpg" ? "image/jpeg" : mime;
  const ext = path.extname(String(filePath || "").split(/[?#]/)[0]).toLowerCase();
  if (IMAGE_MIME_BY_EXT[ext]) return IMAGE_MIME_BY_EXT[ext];
  if (VIDEO_MIME_BY_EXT[ext]) return VIDEO_MIME_BY_EXT[ext];
  if (AUDIO_MIME_BY_EXT[ext]) return AUDIO_MIME_BY_EXT[ext];
  if (kind === "image") return "image/png";
  if (kind === "video") return "video/mp4";
  if (kind === "audio") return "audio/mpeg";
  return "application/octet-stream";
}

export function extensionForMedia(mimeType, filePath = "", kind = null) {
  const mime = cleanMime(mimeType);
  if (MIME_TO_EXT[mime]) return MIME_TO_EXT[mime];
  const ext = path.extname(String(filePath || "").split(/[?#]/)[0]).toLowerCase();
  if (IMAGE_MIME_BY_EXT[ext] || VIDEO_MIME_BY_EXT[ext] || AUDIO_MIME_BY_EXT[ext]) {
    return ext === ".jpeg" ? ".jpg" : ext;
  }
  if (kind === "video") return ".mp4";
  if (kind === "audio") return ".mp3";
  return ".png";
}

export function toAppHomeRelative(filePath, appHome) {
  if (!filePath || !appHome) return null;
  const absFile = normalizeSlashes(path.resolve(filePath));
  const absHome = normalizeSlashes(path.resolve(appHome));
  if (!absHome) return null;
  const prefix = absHome.endsWith("/") ? absHome : absHome + "/";
  const compareFile = process.platform === "win32" ? absFile.toLowerCase() : absFile;
  const comparePrefix = process.platform === "win32" ? prefix.toLowerCase() : prefix;
  if (!compareFile.startsWith(comparePrefix)) return null;
  return absFile.slice(prefix.length) || null;
}

export function probeImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) {
    return { width: null, height: null };
  }

  // PNG: 8-byte signature + IHDR chunk length/type + width/height uint32BE
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }

  // GIF: GIF87a / GIF89a + width/height uint16LE
  if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    if (width > 0 && height > 0) return { width, height };
  }

  // BMP: BM header + DIB width/height int32LE
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const width = Math.abs(buf.readInt32LE(18));
    const height = Math.abs(buf.readInt32LE(22));
    if (width > 0 && height > 0) return { width, height };
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 30 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === "VP8 " && buf.length >= 30) {
      if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      }
    } else if (chunk === "VP8L" && buf.length >= 25) {
      const b0 = buf[21];
      const b1 = buf[22];
      const b2 = buf[23];
      const b3 = buf[24];
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      if (width > 0 && height > 0) return { width, height };
    }
  }

  // JPEG: scan SOF markers
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buf[offset + 1];
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) return { width, height };
        break;
      }
      if (marker === 0xda) break; // SOS
      offset += segLen;
    }
  }

  // SVG: header-only scan of the first 4096 bytes for <svg ...> width/height/viewBox
  const svgDims = probeSvgDimensions(buf);
  if (svgDims.width !== null && svgDims.height !== null) {
    return svgDims;
  }

  return { width: null, height: null };
}

function parseSvgLength(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.endsWith("%")) return null;
  const match = /^([+]?(?:\d+(?:\.\d+)?|\.\d+))\s*(?:px)?$/i.exec(trimmed);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function readSvgAttr(attrs, name) {
  const re = new RegExp(`(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const match = re.exec(attrs);
  if (!match) return null;
  return match[1] !== undefined ? match[1] : match[2];
}

function probeSvgDimensions(buf) {
  const head = buf
    .subarray(0, Math.min(buf.length, 4096))
    .toString("utf8")
    .replace(/<!--[\s\S]*?-->/g, " ");
  const svgTag = /<svg\b([^>]*)>/i.exec(head);
  if (!svgTag) return { width: null, height: null };

  const attrs = svgTag[1] || "";
  let width = parseSvgLength(readSvgAttr(attrs, "width"));
  let height = parseSvgLength(readSvgAttr(attrs, "height"));

  let vbWidth = null;
  let vbHeight = null;
  const rawViewBox = readSvgAttr(attrs, "viewBox");
  if (rawViewBox) {
    const parts = rawViewBox
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (
      parts.length === 4 &&
      parts.every((n) => Number.isFinite(n)) &&
      parts[2] > 0 &&
      parts[3] > 0
    ) {
      vbWidth = parts[2];
      vbHeight = parts[3];
    }
  }

  if (width !== null && height === null && vbWidth && vbHeight) {
    height = (width * vbHeight) / vbWidth;
  } else if (height !== null && width === null && vbWidth && vbHeight) {
    width = (height * vbWidth) / vbHeight;
  } else if (width === null && height === null && vbWidth && vbHeight) {
    width = vbWidth;
    height = vbHeight;
  }

  if (
    width !== null &&
    height !== null &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    const rw = Math.round(width);
    const rh = Math.round(height);
    if (rw > 0 && rh > 0) return { width: rw, height: rh };
  }
  return { width: null, height: null };
}

export function pruneMediaCache(
  cacheDir,
  { maxBytes = DEFAULT_MAX_CACHE_BYTES, maxFiles = DEFAULT_MAX_CACHE_FILES } = {}
) {
  if (!cacheDir) return;
  try {
    if (!fs.existsSync(cacheDir)) return;
    const entries = [];
    let totalBytes = 0;
    for (const dirent of fs.readdirSync(cacheDir, { withFileTypes: true })) {
      if (!dirent.isFile() || dirent.name.endsWith(".tmp")) continue;
      const full = path.join(cacheDir, dirent.name);
      try {
        const st = fs.statSync(full);
        entries.push({ full, size: st.size, mtimeMs: st.mtimeMs });
        totalBytes += st.size;
      } catch {
        // Ignore racing deletions.
      }
    }
    if (totalBytes <= maxBytes && entries.length <= maxFiles) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let count = entries.length;
    for (const entry of entries) {
      if (totalBytes <= maxBytes && count <= maxFiles) break;
      try {
        fs.unlinkSync(entry.full);
        totalBytes -= entry.size;
        count -= 1;
      } catch {
        // Ignore unlock/delete race.
      }
    }
  } catch {
    // Best-effort cache pruning.
  }
}

function writeBufferCached(buf, ext, cacheDir, { maxCacheBytes, maxCacheFiles } = {}) {
  const hash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 20);
  fs.mkdirSync(cacheDir, { recursive: true });
  const filename = `${hash}${ext}`;
  const fullPath = path.join(cacheDir, filename);
  if (!fs.existsSync(fullPath)) {
    const tmp = `${fullPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, buf);
    try {
      fs.renameSync(tmp, fullPath);
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // Ignore cleanup failure.
      }
      if (!fs.existsSync(fullPath)) throw new Error(`Failed to persist media cache file: ${filename}`);
    }
    pruneMediaCache(cacheDir, {
      maxBytes: maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES,
      maxFiles: maxCacheFiles ?? DEFAULT_MAX_CACHE_FILES,
    });
  } else {
    try {
      const now = new Date();
      fs.utimesSync(fullPath, now, now);
    } catch {
      // Non-fatal mtime touch.
    }
  }
  return fullPath;
}

export function persistBase64Media({
  data,
  mimeType = "",
  name = "",
  cacheDir,
  appHome = null,
  maxCacheBytes = DEFAULT_MAX_CACHE_BYTES,
  maxCacheFiles = DEFAULT_MAX_CACHE_FILES,
} = {}) {
  if (typeof data !== "string" || !cacheDir) return null;
  let rawMime = mimeType;
  let b64 = data.trim();
  const dataUrlMatch = BASE64_DATA_URL_RE.exec(b64);
  if (dataUrlMatch) {
    if (!rawMime && dataUrlMatch[1]) rawMime = dataUrlMatch[1];
    b64 = dataUrlMatch[2];
  }
  if (!b64) return null;

  const kind = inferMediaKind(rawMime, name);
  if (!kind) return null;

  let buf;
  try {
    buf = Buffer.from(b64.replace(/\s+/g, ""), "base64");
  } catch {
    return null;
  }
  if (!buf || buf.length === 0) return null;

  const resolvedMime = inferMimeType(rawMime, name, kind);
  const ext = extensionForMedia(resolvedMime, name, kind);
  const fullPath = writeBufferCached(buf, ext, cacheDir, { maxCacheBytes, maxCacheFiles });
  const dims = kind === "image" ? probeImageDimensions(buf) : { width: null, height: null };
  const fileName = name && String(name).trim() ? path.basename(String(name).trim()) : path.basename(fullPath);

  return {
    kind,
    path: normalizeSlashes(fullPath),
    previewPath: toAppHomeRelative(fullPath, appHome),
    mediaUrl: buildMediaUrl(path.basename(fullPath)),
    mimeType: resolvedMime,
    name: fileName,
    sizeBytes: buf.length,
    width: dims.width,
    height: dims.height,
    exists: true,
  };
}

export function resolveLocalMediaFile({
  filePath,
  cwd = "",
  cacheDir = null,
  appHome = null,
  maxCopyBytes = MAX_MEDIA_COPY_BYTES,
  maxCacheBytes = DEFAULT_MAX_CACHE_BYTES,
  maxCacheFiles = DEFAULT_MAX_CACHE_FILES,
} = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) return null;
  let raw = decodeFileUrl(filePath);
  if (/^\/[A-Za-z]:[\\/]/.test(raw)) raw = raw.slice(1);
  if (!raw || /^https?:\/\//i.test(raw)) return null;

  const absPath = path.isAbsolute(raw) ? path.resolve(raw) : cwd ? path.resolve(cwd, raw) : path.resolve(raw);
  let st;
  try {
    st = fs.statSync(absPath);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  const kind = inferMediaKind("", absPath);
  if (!kind) return null;

  const mimeType = inferMimeType("", absPath, kind);
  const name = path.basename(absPath);
  let previewPath = toAppHomeRelative(absPath, appHome);
  let cachedPath = null;
  let width = null;
  let height = null;

  if (kind === "image" && st.size > 0 && st.size <= maxCopyBytes) {
    try {
      const buf = fs.readFileSync(absPath);
      const dims = probeImageDimensions(buf);
      width = dims.width;
      height = dims.height;
      if (!previewPath && cacheDir) {
        const ext = extensionForMedia(mimeType, absPath, kind);
        cachedPath = writeBufferCached(buf, ext, cacheDir, { maxCacheBytes, maxCacheFiles });
        previewPath = toAppHomeRelative(cachedPath, appHome);
      }
    } catch {
      // Leave previewPath/dims null on read failure.
    }
  }

  let mediaUrl = null;
  if (cachedPath) {
    mediaUrl = buildMediaUrl(path.basename(cachedPath));
  } else if (cacheDir && isFileInsideDir(absPath, cacheDir)) {
    mediaUrl = buildMediaUrl(path.basename(absPath));
  } else {
    const key = registerMediaRef(absPath, mimeType);
    if (key) mediaUrl = buildMediaUrl(key);
  }

  return {
    kind,
    path: normalizeSlashes(absPath),
    previewPath,
    mediaUrl,
    mimeType,
    name,
    sizeBytes: st.size,
    width,
    height,
    exists: true,
  };
}

function normalizeMediaBlock(entry, mediaCtx = {}) {
  if (!entry || typeof entry !== "object") return null;
  const { cacheDir, appHome, cwd } = mediaCtx;
  const inner =
    entry.type === "content" && entry.content && typeof entry.content === "object"
      ? entry.content
      : entry;

  const type = typeof inner.type === "string" ? inner.type.toLowerCase() : "";

  // Base64 direct or Anthropic source.data form
  const sourceObj = inner.source && typeof inner.source === "object" ? inner.source : null;
  const b64Data =
    typeof inner.data === "string"
      ? inner.data
      : sourceObj?.type === "base64" && typeof sourceObj.data === "string"
        ? sourceObj.data
        : null;
  const rawMime =
    inner.mimeType || inner.mediaType || inner.media_type || sourceObj?.media_type || sourceObj?.mimeType || "";
  const rawName = inner.name || inner.filename || inner.fileName || "";

  if (
    type === "image" ||
    type === "video" ||
    type === "audio" ||
    type === "media"
  ) {
    const fallbackMime =
      type === "video"
        ? "video/mp4"
        : type === "audio"
          ? "audio/mpeg"
          : type === "image"
            ? "image/png"
            : "";
    if (b64Data) {
      return persistBase64Media({
        data: b64Data,
        mimeType: rawMime || fallbackMime,
        name: rawName,
        cacheDir,
        appHome,
      });
    }
    const candidatePath = inner.path || inner.filePath || inner.uri || sourceObj?.url || "";
    if (typeof candidatePath === "string" && candidatePath.trim()) {
      if (BASE64_DATA_URL_RE.test(candidatePath.trim())) {
        return persistBase64Media({
          data: candidatePath,
          mimeType: rawMime,
          name: rawName,
          cacheDir,
          appHome,
        });
      }
      return resolveLocalMediaFile({ filePath: candidatePath, cwd, cacheDir, appHome });
    }
    return null;
  }

  // MCP resource / resource_link blocks
  if (type === "resource" && inner.resource && typeof inner.resource === "object") {
    const res = inner.resource;
    const resMime = res.mimeType || res.mediaType || "";
    const resUri = typeof res.uri === "string" ? res.uri : "";
    const resName = res.name || (resUri ? path.basename(decodeFileUrl(resUri)) : "");
    if (!inferMediaKind(resMime, resUri)) return null;
    if (typeof res.blob === "string" && res.blob.length > 0) {
      return persistBase64Media({
        data: res.blob,
        mimeType: resMime,
        name: resName,
        cacheDir,
        appHome,
      });
    }
    if (resUri) {
      return resolveLocalMediaFile({ filePath: resUri, cwd, cacheDir, appHome });
    }
    return null;
  }

  if (type === "resource_link" && typeof inner.uri === "string") {
    if (!inferMediaKind(inner.mimeType || "", inner.uri)) return null;
    return resolveLocalMediaFile({ filePath: inner.uri, cwd, cacheDir, appHome });
  }

  return null;
}

export function extractMediaFromContent(content, mediaCtx = {}) {
  if (!content) return [];
  const list = Array.isArray(content) ? content : [content];
  const out = [];
  const seen = new Set();
  for (const entry of list) {
    const item = normalizeMediaBlock(entry, mediaCtx);
    if (!item) continue;
    const key = (item.previewPath || item.path || "").toLowerCase();
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(item);
  }
  return out;
}

export function extractMediaFromPromptImages(images, mediaCtx = {}) {
  if (!Array.isArray(images) || images.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const img of images) {
    if (!img || typeof img !== "object") continue;
    let item = null;
    if (typeof img.data === "string" && img.data.length > 0) {
      item = persistBase64Media({
        data: img.data,
        mimeType: img.mimeType || img.mediaType || "image/png",
        name: img.name || img.filename || "",
        cacheDir: mediaCtx.cacheDir,
        appHome: mediaCtx.appHome,
      });
    } else if (typeof img.path === "string" && img.path.trim()) {
      item = resolveLocalMediaFile({
        filePath: img.path,
        cwd: mediaCtx.cwd || "",
        cacheDir: mediaCtx.cacheDir,
        appHome: mediaCtx.appHome,
      });
    }
    if (!item) continue;
    const key = (item.previewPath || item.path || "").toLowerCase();
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(item);
  }
  return out;
}

const ACTIVE_READ_TOOLS = new Set([
  "read",
  "read_file",
  "view_file",
  "read_media",
  "read_image",
  "view_image",
  "open_file",
]);

const TOOL_FILE_ARG_KEYS = [
  "path",
  "Path",
  "file_path",
  "filePath",
  "FilePath",
  "AbsolutePath",
  "absolute_path",
  "TargetFile",
  "target_file",
  "file",
  "uri",
];

export function isActiveReadTool(toolName) {
  return ACTIVE_READ_TOOLS.has(String(toolName || "").trim().toLowerCase());
}

export function mergeMediaLists(prev = [], next = []) {
  if (!Array.isArray(next) || next.length === 0) return Array.isArray(prev) ? prev : [];
  const out = Array.isArray(prev) ? [...prev] : [];
  const seen = new Set(
    out.map((m) => String(m?.previewPath || m?.path || "").toLowerCase()).filter(Boolean)
  );
  for (const item of next) {
    if (!item) continue;
    const key = String(item.previewPath || item.path || "").toLowerCase();
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(item);
  }
  return out;
}

export function extractMediaForToolRead({
  toolName,
  filePath = null,
  args = null,
  isError = false,
  mediaCtx = {},
} = {}) {
  if (isError || !isActiveReadTool(toolName)) return [];
  let candidate = typeof filePath === "string" && filePath.trim() ? filePath.trim() : "";
  if (!candidate && args && typeof args === "object" && !Array.isArray(args)) {
    for (const key of TOOL_FILE_ARG_KEYS) {
      if (typeof args[key] === "string" && args[key].trim()) {
        candidate = args[key].trim();
        break;
      }
    }
  }
  if (!candidate) return [];
  if (!inferMediaKind("", decodeFileUrl(candidate))) return [];
  const item = resolveLocalMediaFile({
    filePath: candidate,
    cwd: mediaCtx?.cwd || "",
    cacheDir: mediaCtx?.cacheDir || null,
    appHome: mediaCtx?.appHome || null,
  });
  return item ? [item] : [];
}
