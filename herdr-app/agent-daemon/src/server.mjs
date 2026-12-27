import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { clampConversationLimit, listPiConversations, listWorkspaceFiles } from "./discovery.mjs";
import { emitFileEvent } from "./file-events.mjs";
import {
  normalizeSlashes,
  resolveLocalMediaFile,
  resolveMediaKey,
  saveUploadedAttachment,
} from "./media.mjs";
import { authenticateMobileToken, isMobileTokenIdActive } from "./mobile-tokens.mjs";
import { readClipboardAttachments } from "./clipboard.mjs";
import { formatError } from "./protocol.mjs";
import { sanitizeSessionOptions } from "./registry.mjs";
import { handleWebSocketUpgrade, isAllowedHost, isAllowedOrigin } from "./ws.mjs";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;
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

function readRawBodyLimited(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error(`Upload exceeds ${maxBytes} byte limit`);
        err.code = "PAYLOAD_TOO_LARGE";
        req.pause();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function parseMultipartBoundary(contentType) {
  if (typeof contentType !== "string") return null;
  const mediaType = contentType.split(";")[0].trim().toLowerCase();
  if (mediaType !== "multipart/form-data") return null;
  const match = /;\s*boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
  if (!match) return null;
  return (match[1] ?? match[2] ?? "").trim() || null;
}

function parseDispositionHeader(value) {
  const out = { name: "", filename: "" };
  if (typeof value !== "string") return out;
  const nameMatch = /;\s*name=(?:"([^"]*)"|([^\s;]+))/i.exec(value);
  if (nameMatch) out.name = nameMatch[1] ?? nameMatch[2] ?? "";

  // RFC 5987 filename*=UTF-8''...
  const fnStarMatch = /;\s*filename\*=([^;]+)/i.exec(value);
  if (fnStarMatch) {
    const raw = fnStarMatch[1].trim().replace(/^"|"$/g, "");
    const parts = raw.split("''");
    const encoded = parts.length >= 2 ? parts.slice(1).join("''") : raw;
    try {
      out.filename = decodeURIComponent(encoded);
      return out;
    } catch {
      out.filename = encoded;
      return out;
    }
  }

  const fnMatch = /;\s*filename=(?:"((?:[^"\\]|\\.)*)"|([^\s;]+))/i.exec(value);
  if (fnMatch) {
    out.filename = (fnMatch[1] ?? fnMatch[2] ?? "").replace(/\\(.)/g, "$1");
  }
  return out;
}

function parseMultipartUpload(bodyBuf, boundary) {
  const delim = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from("\r\n\r\n");
  let pos = bodyBuf.indexOf(delim);
  if (pos === -1) return null;

  let fallbackPart = null;

  while (pos !== -1) {
    pos += delim.length;
    // Closing delimiter `--boundary--`
    if (bodyBuf[pos] === 0x2d && bodyBuf[pos + 1] === 0x2d) break;
    if (bodyBuf[pos] === 0x0d && bodyBuf[pos + 1] === 0x0a) pos += 2;
    else if (bodyBuf[pos] === 0x0a) pos += 1;

    const nextDelim = bodyBuf.indexOf(delim, pos);
    if (nextDelim === -1) break;

    let partEnd = nextDelim;
    if (partEnd >= pos + 2 && bodyBuf[partEnd - 2] === 0x0d && bodyBuf[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    } else if (partEnd >= pos + 1 && bodyBuf[partEnd - 1] === 0x0a) {
      partEnd -= 1;
    }

    const headerEnd = bodyBuf.indexOf(headerSep, pos);
    if (headerEnd !== -1 && headerEnd < partEnd) {
      const headerStr = bodyBuf.subarray(pos, headerEnd).toString("utf8");
      const contentStart = headerEnd + headerSep.length;
      const partData = bodyBuf.subarray(contentStart, partEnd);

      const headers = {};
      for (const line of headerStr.split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon === -1) continue;
        headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      const disp = parseDispositionHeader(headers["content-disposition"] || "");
      const partMime = headers["content-type"] || "";

      if (disp.filename) {
        return {
          buffer: Buffer.from(partData),
          filename: disp.filename,
          mimeType: partMime,
        };
      }
      if (!fallbackPart && (disp.name === "file" || disp.name === "attachment")) {
        fallbackPart = {
          buffer: Buffer.from(partData),
          filename: disp.filename || "",
          mimeType: partMime,
        };
      }
    }

    pos = nextDelim;
  }

  return fallbackPart;
}

function sendPayloadTooLarge(req, res, message = "Upload exceeds 25 MB limit") {
  req.resume();
  sendJson(res, 413, { ok: false, error: message });
  const timer = setTimeout(() => {
    try {
      if (!req.socket.destroyed) req.socket.destroy();
    } catch {
      // Ignore destroy errors.
    }
  }, 5000);
  if (typeof timer.unref === "function") timer.unref();
  req.once("end", () => clearTimeout(timer));
}

function sendJson(res, status, body, extraHeaders = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(data);
}

function resolveFileCandidatePath(rawPath, cwd) {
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

  // Strip #L123 or #L123-L456 anchor
  cleaned = cleaned.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, "");

  // Expand leading ~
  if (cleaned === "~") {
    cleaned = os.homedir();
  } else if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    cleaned = path.join(os.homedir(), cleaned.slice(2));
  }

  // Strip trailing :line or :line:col or :line-line if not an existing literal path
  // and colon is after Windows drive letter prefix (index > 1).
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

function normalizeForPathCompare(p) {
  const resolved = path.resolve(p).replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isRealPathInside(realTarget, realParent) {
  const rel = path.relative(realParent, realTarget);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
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

function parseByteRange(rangeHeader, totalSize) {
  if (typeof rangeHeader !== "string") return null;
  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) return { invalid: true };
  const startStr = match[1];
  const endStr = match[2];
  if (!startStr && !endStr) return { invalid: true };
  if (totalSize === 0) return { invalid: true };

  let start;
  let end;
  if (!startStr) {
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    end = endStr ? Math.min(Number.parseInt(endStr, 10), totalSize - 1) : totalSize - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || start > end) {
    return { invalid: true };
  }
  return { start, end };
}

function ifNoneMatchMatches(headerValue, etag) {
  if (typeof headerValue !== "string" || !headerValue.trim()) return false;
  const cleanTarget = etag.replace(/^W\//i, "");
  for (const part of headerValue.split(",")) {
    const tag = part.trim();
    if (!tag) continue;
    if (tag === "*") return true;
    if (tag === etag || tag.replace(/^W\//i, "") === cleanTarget) return true;
  }
  return false;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const declaredLen = Number.parseInt(String(req.headers["content-length"] || ""), 10);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_BODY_BYTES) {
      const err = new Error("Request body too large");
      err.code = "PAYLOAD_TOO_LARGE";
      reject(err);
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        const err = new Error("Request body too large");
        err.code = "PAYLOAD_TOO_LARGE";
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${formatError(err)}`));
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function isJsonContentType(header) {
  if (typeof header !== "string") return false;
  const mediaType = header.split(";")[0].trim().toLowerCase();
  return mediaType === "application/json";
}

function digestToken(value) {
  return crypto.createHash("sha256").update(String(value)).digest();
}

function verifyToken(expectedDigest, provided) {
  if (!expectedDigest) return true;
  if (typeof provided !== "string" || provided.length === 0) return false;
  const providedDigest = digestToken(provided);
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

function extractBearerToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return "";
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match ? match[1].trim() : "";
}

function parseRequestUrl(req) {
  try {
    return new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
  } catch {
    return null;
  }
}

export function createDaemonServer({ config, registry, startedAt, token, onShutdown }) {
  const expectedTokenDigest = token ? digestToken(token) : null;
  const clients = new Set();
  const hostCheckOptions = {
    allowTailscale: config.allowTailscale !== false,
    allowedHosts: Array.isArray(config.allowedHosts) ? config.allowedHosts : [],
  };

  const authenticateRequestToken = (provided) => {
    if (!expectedTokenDigest) {
      return { ok: true, kind: "desktop", tokenId: null };
    }
    if (verifyToken(expectedTokenDigest, provided)) {
      return { ok: true, kind: "desktop", tokenId: null };
    }
    if (config.mobileTokensFile) {
      const mobile = authenticateMobileToken(provided, config.mobileTokensFile);
      if (mobile.ok) return mobile;
    }
    return { ok: false, kind: null, tokenId: null };
  };

  const isWsAuthStillValid = (ws) => {
    if (ws.authScope !== "mobile") return true;
    if (!ws.mobileTokenId || !config.mobileTokensFile) return false;
    return isMobileTokenIdActive(ws.mobileTokenId, config.mobileTokensFile);
  };

  const closeRevokedWs = (ws) => {
    ws.close(4001, "Token revoked");
    const sock = ws.socket;
    const killTimer = setTimeout(() => {
      try {
        if (sock && !sock.destroyed) sock.destroy();
      } catch {
        // Ignore destroy errors.
      }
    }, 25);
    if (typeof killTimer.unref === "function") killTimer.unref();
  };

  const handleWsMessage = async (ws, raw) => {
    if (!isWsAuthStillValid(ws)) {
      closeRevokedWs(ws);
      return;
    }

    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (err) {
      ws.sendJson({ type: "response", ok: false, error: `Invalid JSON: ${formatError(err)}` });
      return;
    }

    const id = msg?.id;
    const type = msg?.type;
    const reply = (payload) => {
      if (!ws.closed) {
        ws.sendJson({ type: "response", id, ...payload });
      }
    };

    try {
      switch (type) {
        case "ping":
          reply({ ok: true, data: { ts: Date.now() } });
          return;

        case "list_harnesses":
          reply({ ok: true, data: { harnesses: registry.listHarnesses() } });
          return;

        case "list_sessions":
          reply({ ok: true, data: { sessions: registry.listSessions() } });
          return;

        case "list_workspaces":
          reply({
            ok: true,
            data: { workspaces: registry.listWorkspaces(msg.limit) },
          });
          return;

        case "subscribe_lobby": {
          const data = registry.subscribeLobby(ws);
          reply({ ok: true, data });
          return;
        }

        case "unsubscribe_lobby": {
          registry.unsubscribeLobby(ws);
          reply({ ok: true, data: { unsubscribed: true } });
          return;
        }

        case "list_models": {
          const activeEntry = msg.sessionId ? registry.getSession(msg.sessionId) : null;
          const models = registry.listAllModels({
            includeStoreFallback: msg.includeStoreFallback !== false,
          });
          reply({
            ok: true,
            data: {
              models,
              activeHarness: activeEntry?.harness ?? null,
              activeModel: activeEntry?.timeline?.meta?.model ?? null,
            },
          });
          return;
        }

        case "list_conversations": {
          const activeEntry = msg.sessionId ? registry.getSession(msg.sessionId) : null;
          const harness = String(msg.harness || activeEntry?.harness || "pi").trim();
          const cwd = typeof msg.cwd === "string" && msg.cwd.trim() ? msg.cwd.trim() : activeEntry?.cwd || "";
          const limit = clampConversationLimit(msg.limit);
          let conversations = [];
          if (harness === "agy") {
            const target = activeEntry?.harness === "agy"
              ? activeEntry
              : Array.from(registry.sessions.values()).find((e) => e.harness === "agy");
            if (target && typeof target.adapter.listConversations === "function") {
              conversations = await target.adapter.listConversations(cwd || target.cwd, limit);
            }
          } else {
            conversations = listPiConversations({ piDir: config.piDir, cwd, limit });
          }
          reply({ ok: true, data: { harness, cwd, conversations } });
          return;
        }

        case "list_files": {
          const activeEntry = msg.sessionId ? registry.getSession(msg.sessionId) : null;
          const cwd = typeof msg.cwd === "string" && msg.cwd.trim() ? msg.cwd.trim() : activeEntry?.cwd || "";
          const query = typeof msg.query === "string" ? msg.query : "";
          const limit = Number.isInteger(msg.limit) ? msg.limit : 200;
          const data = await listWorkspaceFiles({ cwd, query, limit });
          reply({ ok: true, data });
          return;
        }

        case "create_session": {
          const safeOptions = sanitizeSessionOptions(msg.options ?? { ...msg, id: undefined });
          const session = await registry.createSession(safeOptions);
          if (msg.subscribe !== false) {
            const snapshot = registry.subscribe(session.id, ws);
            reply({ ok: true, data: { session, snapshot } });
          } else {
            reply({ ok: true, data: { session } });
          }
          return;
        }

        case "subscribe": {
          const sessionId = msg.sessionId;
          const sinceSeq = Number.isInteger(msg.sinceSeq) ? msg.sinceSeq : null;
          const snapshot = registry.subscribe(sessionId, ws, sinceSeq, {
            deltaOnly: msg.deltaOnly === true,
          });
          if (!snapshot) {
            reply({ ok: false, error: `Session not found: ${sessionId}` });
            return;
          }
          reply({ ok: true, data: snapshot });
          return;
        }

        case "unsubscribe": {
          registry.unsubscribe(msg.sessionId, ws);
          reply({ ok: true, data: { sessionId: msg.sessionId } });
          return;
        }

        case "get_snapshot": {
          const sinceSeq = Number.isInteger(msg.sinceSeq) ? msg.sinceSeq : null;
          const snapshot = registry.getSnapshot(msg.sessionId, sinceSeq, {
            deltaOnly: msg.deltaOnly === true,
          });
          if (!snapshot) {
            reply({ ok: false, error: `Session not found: ${msg.sessionId}` });
            return;
          }
          reply({ ok: true, data: snapshot });
          return;
        }

        case "close_session": {
          const closed = await registry.closeSession(msg.sessionId);
          reply({ ok: true, data: { closed, sessionId: msg.sessionId } });
          return;
        }

        case "open_file": {
          const record = emitFileEvent({
            fileEventsPath: config.fileEventsPath,
            terminal: typeof msg.terminalId === "string" ? msg.terminalId : "",
            sessionId: typeof msg.sessionId === "string" ? msg.sessionId : "",
            space: typeof msg.spaceId === "string" ? msg.spaceId : "",
            rawPath: msg.path,
            cwd: typeof msg.cwd === "string" ? msg.cwd : "",
            explicit: msg.explicit === true,
          });
          if (!record) {
            reply({ ok: false, error: "Invalid file path" });
            return;
          }
          reply({ ok: true, data: record });
          return;
        }

        case "read_clipboard": {
          if (ws.authScope !== "desktop") {
            reply({ ok: false, error: "Forbidden for mobile token" });
            return;
          }
          const data = await readClipboardAttachments({
            cacheDir: config.mediaCacheDir,
            appHome: config.appHome,
          });
          reply({ ok: true, data });
          return;
        }

        case "resolve_media": {
          if (ws.authScope !== "desktop") {
            reply({ ok: false, error: "Forbidden for mobile token" });
            return;
          }
          const rawPaths = Array.isArray(msg.paths) ? msg.paths.slice(0, 64) : [];
          const cwd = typeof msg.cwd === "string" ? msg.cwd : "";
          const items = {};
          for (const raw of rawPaths) {
            if (typeof raw !== "string" || !raw.trim()) continue;
            items[raw] = resolveLocalMediaFile({
              filePath: raw,
              cwd,
              cacheDir: config.mediaCacheDir,
              appHome: config.appHome,
            });
          }
          reply({ ok: true, data: { items } });
          return;
        }

        case "prompt":
        case "steer":
        case "follow_up":
        case "followUp":
        case "message":
        case "abort":
        case "clear_queue":
        case "set_model":
        case "cycle_model":
        case "get_models":
        case "set_thinking_level":
        case "cycle_thinking_level":
        case "get_commands":
        case "get_state":
        case "get_stats":
        case "respond_request":
        case "switch_session":
        case "new_session":
        case "set_session_name": {
          const data = await registry.runAction(msg.sessionId, type, msg);
          reply({ ok: true, data });
          return;
        }

        default:
          reply({ ok: false, error: `Unknown message type: ${String(type)}` });
      }
    } catch (err) {
      reply({ ok: false, error: formatError(err) });
    }
  };

  const server = http.createServer(async (req, res) => {
    if (!req.headers.host || !String(req.headers.host).trim()) {
      sendJson(res, 400, { ok: false, error: "Missing Host header" });
      return;
    }

    if (!isAllowedHost(req.headers.host, hostCheckOptions)) {
      sendJson(res, 403, { ok: false, error: "Forbidden host" });
      return;
    }

    if (!isAllowedOrigin(req.headers.origin, hostCheckOptions, req.headers.host)) {
      sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      return;
    }

    const reqUrl = parseRequestUrl(req);
    if (!reqUrl) {
      sendJson(res, 400, { ok: false, error: "Bad request URL" });
      return;
    }

    const pathname = reqUrl.pathname;
    const method = req.method || "GET";
    const auth = authenticateRequestToken(extractBearerToken(req));
    const authed = auth.ok;

    if (method === "GET" && pathname === "/health") {
      if (!authed) {
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        version: config.daemonVersion,
        protocolVersion: config.protocolVersion,
        startedAt,
        harnesses: registry.listHarnesses(),
        sessionCount: registry.listSessions().length,
      });
      return;
    }

    if (!authed) {
      sendJson(res, 401, { ok: false, error: "Unauthorized" });
      return;
    }

    // Raw & multipart uploads must run before the JSON-only 415 guard.
    if (method === "POST" && pathname === "/uploads") {
      const contentType = String(req.headers["content-type"] || "");
      const boundary = parseMultipartBoundary(contentType);
      const declaredLen = Number.parseInt(String(req.headers["content-length"] || ""), 10);
      const streamLimit = boundary ? MAX_UPLOAD_BYTES + MULTIPART_OVERHEAD_BYTES : MAX_UPLOAD_BYTES;
      if (Number.isFinite(declaredLen) && declaredLen > streamLimit) {
        sendPayloadTooLarge(req, res);
        return;
      }

      let rawBody;
      try {
        rawBody = await readRawBodyLimited(req, streamLimit);
      } catch (err) {
        if (err?.code === "PAYLOAD_TOO_LARGE") {
          sendPayloadTooLarge(req, res);
          return;
        }
        sendJson(res, 400, { ok: false, error: formatError(err) });
        return;
      }

      try {
        let fileBuf;
        let filename = "";
        let mimeType = "";

        if (boundary) {
          const parsedPart = parseMultipartUpload(rawBody, boundary);
          if (!parsedPart) {
            sendJson(res, 400, { ok: false, error: "No file part found in multipart upload" });
            return;
          }
          if (parsedPart.buffer.length > MAX_UPLOAD_BYTES) {
            sendJson(res, 413, { ok: false, error: "Upload exceeds 25 MB limit" });
            return;
          }
          fileBuf = parsedPart.buffer;
          filename = parsedPart.filename;
          mimeType = parsedPart.mimeType;
        } else {
          if (rawBody.length > MAX_UPLOAD_BYTES) {
            sendJson(res, 413, { ok: false, error: "Upload exceeds 25 MB limit" });
            return;
          }
          fileBuf = rawBody;
          const rawHeaderName = String(req.headers["x-filename"] || "").trim();
          try {
            filename = rawHeaderName ? decodeURIComponent(rawHeaderName) : "";
          } catch {
            filename = rawHeaderName;
          }
          mimeType = contentType;
        }

        const attachment = saveUploadedAttachment({
          buffer: fileBuf,
          filename,
          mimeType,
          cacheDir: config.mediaCacheDir,
          appHome: config.appHome,
        });
        sendJson(res, 201, { ok: true, attachment });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: formatError(err) });
      }
      return;
    }

    if (method === "POST" && !isJsonContentType(req.headers["content-type"])) {
      sendJson(res, 415, { ok: false, error: "Content-Type must be application/json" });
      return;
    }

    try {
      // Authenticated media streaming with Range & ETag support.
      const rawPathOnly = String(req.url || "").split("?")[0];
      if ((method === "GET" || method === "HEAD") && (pathname.startsWith("/media/") || rawPathOnly.startsWith("/media/"))) {
        if (rawPathOnly.startsWith("/media/")) {
          const rawTail = rawPathOnly.slice("/media/".length);
          if (
            !rawTail ||
            /(?:^|\/)\.\.(?:\/|$)|%2e%2e|%2f|%5c|\/|\\|\x00/i.test(rawTail)
          ) {
            sendJson(res, 403, { ok: false, error: "Forbidden media key" });
            return;
          }
        }
        const rawKey = pathname.slice("/media/".length);
        let decodedKey;
        try {
          decodedKey = decodeURIComponent(rawKey);
        } catch {
          sendJson(res, 400, { ok: false, error: "Malformed media key" });
          return;
        }
        const resolved = resolveMediaKey(decodedKey, config.mediaCacheDir);
        if (resolved?.error === "forbidden") {
          sendJson(res, 403, { ok: false, error: "Forbidden media key" });
          return;
        }
        if (!resolved) {
          sendJson(res, 404, { ok: false, error: "Media not found" });
          return;
        }

        const stat = resolved.stat || fs.statSync(resolved.filePath);
        const totalSize = stat.size;
        const etag = `"${totalSize.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
        const baseHeaders = {
          "Content-Type": resolved.mimeType,
          ETag: etag,
          "Cache-Control": "private, max-age=86400",
          "Accept-Ranges": "bytes",
          "X-Content-Type-Options": "nosniff",
        };

        if (ifNoneMatchMatches(req.headers["if-none-match"], etag)) {
          res.writeHead(304, baseHeaders);
          res.end();
          return;
        }

        const rangeHeader = req.headers.range;
        if (typeof rangeHeader === "string" && rangeHeader.trim()) {
          const parsedRange = parseByteRange(rangeHeader, totalSize);
          if (!parsedRange || parsedRange.invalid) {
            res.writeHead(416, {
              ...baseHeaders,
              "Content-Range": `bytes */${totalSize}`,
              "Content-Length": 0,
            });
            res.end();
            return;
          }
          const { start, end } = parsedRange;
          const chunkLen = end - start + 1;
          res.writeHead(206, {
            ...baseHeaders,
            "Content-Range": `bytes ${start}-${end}/${totalSize}`,
            "Content-Length": chunkLen,
          });
          if (method === "HEAD") {
            res.end();
            return;
          }
          const stream = fs.createReadStream(resolved.filePath, { start, end });
          stream.on("error", () => {
            if (!res.headersSent) res.writeHead(500);
            res.end();
          });
          stream.pipe(res);
          return;
        }

        res.writeHead(200, {
          ...baseHeaders,
          "Content-Length": totalSize,
        });
        if (method === "HEAD" || totalSize === 0) {
          res.end();
          return;
        }
        const stream = fs.createReadStream(resolved.filePath);
        stream.on("error", () => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
        stream.pipe(res);
        return;
      }

      if (method === "GET" && pathname === "/file") {
        const sessionId = reqUrl.searchParams.get("sessionId") || "";
        const rawFilePath = reqUrl.searchParams.get("path") || "";
        const maxBytesRaw = reqUrl.searchParams.get("maxBytes");
        const parsedMaxBytes = maxBytesRaw !== null ? Number.parseInt(maxBytesRaw, 10) : DEFAULT_FILE_VIEW_MAX_BYTES;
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

        let allowed = isRealPathInside(realTarget, realCwd);
        if (!allowed) {
          const targetNorm = normalizeForPathCompare(realTarget);
          const referenced = entry.timeline.getReferencedFilePaths();
          for (const refPath of referenced) {
            const resolvedRef = resolveFileCandidatePath(refPath, entry.cwd);
            if (!resolvedRef) continue;
            try {
              const realRef = fs.realpathSync(resolvedRef);
              if (normalizeForPathCompare(realRef) === targetNorm) {
                allowed = true;
                break;
              }
            } catch {
              // Ignore missing referenced file.
            }
          }
        }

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
        return;
      }

      if (method === "GET" && pathname === "/workspaces") {
        const limitRaw = reqUrl.searchParams.get("limit");
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
        sendJson(res, 200, { ok: true, workspaces: registry.listWorkspaces(limit) });
        return;
      }

      if (method === "POST" && pathname === "/shutdown") {
        if (auth.kind !== "desktop") {
          sendJson(res, 403, { ok: false, error: "Forbidden for mobile token" });
          return;
        }
        sendJson(res, 200, { ok: true, shuttingDown: true });
        if (onShutdown) {
          setImmediate(() => {
            void onShutdown();
          });
        }
        return;
      }

      if (method === "GET" && pathname === "/sessions") {
        sendJson(res, 200, { ok: true, sessions: registry.listSessions() });
        return;
      }

      if (method === "GET" && pathname === "/models") {
        const sessionId = reqUrl.searchParams.get("sessionId") || "";
        const activeEntry = sessionId ? registry.getSession(sessionId) : null;
        const models = registry.listAllModels();
        sendJson(res, 200, {
          ok: true,
          models,
          activeHarness: activeEntry?.harness ?? null,
          activeModel: activeEntry?.timeline?.meta?.model ?? null,
        });
        return;
      }

      if (method === "GET" && pathname === "/conversations") {
        const sessionId = reqUrl.searchParams.get("sessionId") || "";
        const activeEntry = sessionId ? registry.getSession(sessionId) : null;
        const harness = reqUrl.searchParams.get("harness") || activeEntry?.harness || "pi";
        const cwd = reqUrl.searchParams.get("cwd") || activeEntry?.cwd || "";
        const limit = clampConversationLimit(reqUrl.searchParams.get("limit"));
        let conversations = [];
        if (harness === "agy") {
          const target = activeEntry?.harness === "agy"
            ? activeEntry
            : Array.from(registry.sessions.values()).find((e) => e.harness === "agy");
          if (target && typeof target.adapter.listConversations === "function") {
            conversations = await target.adapter.listConversations(cwd || target.cwd, limit);
          }
        } else {
          conversations = listPiConversations({ piDir: config.piDir, cwd, limit });
        }
        sendJson(res, 200, { ok: true, harness, cwd, conversations });
        return;
      }

      if (method === "GET" && pathname === "/files") {
        const sessionId = reqUrl.searchParams.get("sessionId") || "";
        const activeEntry = sessionId ? registry.getSession(sessionId) : null;
        const cwd = reqUrl.searchParams.get("cwd") || activeEntry?.cwd || "";
        const query = reqUrl.searchParams.get("query") || "";
        const limitRaw = reqUrl.searchParams.get("limit");
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 200;
        const data = await listWorkspaceFiles({ cwd, query, limit });
        sendJson(res, 200, { ok: true, ...data });
        return;
      }

      if (method === "POST" && pathname === "/sessions") {
        const body = await readJsonBody(req);
        const session = await registry.createSession(sanitizeSessionOptions(body));
        sendJson(res, 201, { ok: true, session });
        return;
      }

      const match = /^\/sessions\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
      if (match) {
        let sessionId;
        let sub = null;
        try {
          sessionId = decodeURIComponent(match[1]);
          sub = match[2] ? decodeURIComponent(match[2]) : null;
        } catch {
          sendJson(res, 400, { ok: false, error: "Malformed session path" });
          return;
        }

        if (!sub && method === "GET") {
          const sinceParam = reqUrl.searchParams.get("sinceSeq");
          const sinceSeq = sinceParam !== null ? Number.parseInt(sinceParam, 10) : null;
          const deltaParam = reqUrl.searchParams.get("deltaOnly");
          const deltaOnly = deltaParam === "1" || deltaParam === "true";
          const snapshot = registry.getSnapshot(
            sessionId,
            Number.isInteger(sinceSeq) ? sinceSeq : null,
            { deltaOnly }
          );
          if (!snapshot) {
            sendJson(res, 404, { ok: false, error: `Session not found: ${sessionId}` });
            return;
          }
          sendJson(res, 200, { ok: true, ...snapshot });
          return;
        }

        if (!sub && method === "DELETE") {
          const closed = await registry.closeSession(sessionId);
          sendJson(
            res,
            closed ? 200 : 404,
            closed ? { ok: true, closed: true } : { ok: false, error: `Session not found: ${sessionId}` }
          );
          return;
        }

        if (sub && method === "POST") {
          const body = await readJsonBody(req);
          const action = sub.replaceAll("-", "_");
          const data = await registry.runAction(sessionId, action, body);
          sendJson(res, 200, { ok: true, data });
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      if (err?.code === "PAYLOAD_TOO_LARGE") {
        sendPayloadTooLarge(req, res, err.message || "Request body too large");
        return;
      }
      const msg = formatError(err);
      const status = msg.startsWith("Session not found:") ? 404 : 400;
      sendJson(res, status, { ok: false, error: msg });
    }
  });

  server.on("upgrade", (req, socket, head) => {
    const onEarlyError = () => {
      try {
        socket.destroy();
      } catch {
        // Ignore errors during failed upgrade.
      }
    };
    socket.once("error", onEarlyError);

    if (!req.headers.host || !String(req.headers.host).trim()) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    if (!isAllowedHost(req.headers.host, hostCheckOptions)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    if (!isAllowedOrigin(req.headers.origin, hostCheckOptions, req.headers.host)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const reqUrl = parseRequestUrl(req);
    if (!reqUrl) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    if (reqUrl.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const wsToken = reqUrl.searchParams.get("token") || extractBearerToken(req);
    const auth = authenticateRequestToken(wsToken);
    if (!auth.ok) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const ws = handleWebSocketUpgrade(req, socket, head, {
      ...hostCheckOptions,
      pingIntervalMs: config.wsPingIntervalMs,
      onPingTick: (conn) => {
        if (!isWsAuthStillValid(conn)) {
          closeRevokedWs(conn);
          return false;
        }
        return true;
      },
    });
    socket.off("error", onEarlyError);
    if (!ws) return;

    ws.authScope = auth.kind;
    ws.mobileTokenId = auth.tokenId;

    clients.add(ws);
    ws.on("message", (text) => {
      void handleWsMessage(ws, text);
    });
    ws.on("close", () => {
      clients.delete(ws);
      registry.unsubscribeAll(ws);
    });
    ws.on("error", () => {
      clients.delete(ws);
      registry.unsubscribeAll(ws);
    });
    ws.sendJson({
      type: "hello",
      protocolVersion: config.protocolVersion,
      daemonVersion: config.daemonVersion,
      pid: process.pid,
      harnesses: registry.listHarnesses(),
    });
  });

  return {
    server,
    clients,
    closeAllClients() {
      for (const client of clients) {
        client.close(1001, "Daemon shutting down");
      }
      clients.clear();
    },
  };
}
