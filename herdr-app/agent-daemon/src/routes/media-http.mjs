import fs from "node:fs";
import { resolveMediaKey, saveUploadedAttachment } from "../media.mjs";
import { formatError } from "../protocol.mjs";
import { readRawBodyLimited, sendJson, sendPayloadTooLarge } from "./http-utils.mjs";

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

function isMultipartFormData(contentType) {
  if (typeof contentType !== "string") return false;
  return contentType.split(";")[0].trim().toLowerCase() === "multipart/form-data";
}

async function parseMultipartUpload(rawBody, contentType) {
  let form;
  try {
    form = await new Response(rawBody, {
      headers: { "content-type": contentType },
    }).formData();
  } catch {
    return null;
  }

  let fallbackPart = null;
  for (const [name, value] of form.entries()) {
    if (value && typeof value === "object" && typeof value.arrayBuffer === "function") {
      const buffer = Buffer.from(await value.arrayBuffer());
      const filename = typeof value.name === "string" ? value.name : "";
      const mimeType = typeof value.type === "string" ? value.type : "";
      if (filename) {
        return { buffer, filename, mimeType };
      }
      if (!fallbackPart && (name === "file" || name === "attachment")) {
        fallbackPart = { buffer, filename: "", mimeType };
      }
    } else if (typeof value === "string" && !fallbackPart && (name === "file" || name === "attachment")) {
      fallbackPart = { buffer: Buffer.from(value, "utf8"), filename: "", mimeType: "" };
    }
  }
  return fallbackPart;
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

export async function handleUploadRequest(req, res, config) {
  const contentType = String(req.headers["content-type"] || "");
  const isMultipart = isMultipartFormData(contentType);
  const declaredLen = Number.parseInt(String(req.headers["content-length"] || ""), 10);
  const streamLimit = isMultipart ? MAX_UPLOAD_BYTES + MULTIPART_OVERHEAD_BYTES : MAX_UPLOAD_BYTES;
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

    if (isMultipart) {
      const parsedPart = await parseMultipartUpload(rawBody, contentType);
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
}

export function handleMediaRequest(req, res, { method, pathname, rawPathOnly, config }) {
  if (rawPathOnly.startsWith("/media/")) {
    const rawTail = rawPathOnly.slice("/media/".length);
    if (!rawTail || /(?:^|\/)\.\.(?:\/|$)|%2e%2e|%2f|%5c|\/|\\|\x00/i.test(rawTail)) {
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
  if (resolved.mimeType === "image/svg+xml") {
    baseHeaders["Content-Security-Policy"] =
      "sandbox; default-src 'none'; style-src 'unsafe-inline'";
  }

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
}
