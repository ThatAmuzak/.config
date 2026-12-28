import { formatError } from "../protocol.mjs";

export const MAX_BODY_BYTES = 8 * 1024 * 1024;

export function sendJson(res, status, body, extraHeaders = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(data);
}

export function sendPayloadTooLarge(req, res, message = "Upload exceeds 25 MB limit") {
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

export function readRawBodyLimited(req, maxBytes, limitMessage = `Upload exceeds ${maxBytes} byte limit`) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error(limitMessage);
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

export async function readJsonBody(req) {
  const declaredLen = Number.parseInt(String(req.headers["content-length"] || ""), 10);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_BODY_BYTES) {
    const err = new Error("Request body too large");
    err.code = "PAYLOAD_TOO_LARGE";
    throw err;
  }
  const raw = await readRawBodyLimited(req, MAX_BODY_BYTES, "Request body too large");
  if (raw.length === 0) return {};
  try {
    const text = raw.toString("utf8").trim();
    return text ? JSON.parse(text) : {};
  } catch (err) {
    throw new Error(`Invalid JSON body: ${formatError(err)}`);
  }
}

export function isJsonContentType(header) {
  if (typeof header !== "string") return false;
  const mediaType = header.split(";")[0].trim().toLowerCase();
  return mediaType === "application/json";
}

export function parseRequestUrl(req) {
  try {
    return new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
  } catch {
    return null;
  }
}
