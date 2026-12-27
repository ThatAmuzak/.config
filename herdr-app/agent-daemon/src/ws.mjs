import crypto from "node:crypto";
import { EventEmitter } from "node:events";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_CONTROL_BYTES = 125;
const DEFAULT_MAX_WRITABLE_BYTES = 4 * 1024 * 1024;

function extractBareHost(hostHeader) {
  if (typeof hostHeader !== "string") return "";
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1) return "";
    const rest = trimmed.slice(closeIdx + 1);
    if (rest && !/^:\d+$/.test(rest)) return "";
    return trimmed.slice(0, closeIdx + 1);
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1) {
    const portPart = trimmed.slice(colonIdx + 1);
    if (!/^\d+$/.test(portPart)) return "";
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
}

function parseIpv6Groups(raw) {
  let addr = raw.trim().toLowerCase();
  if (addr.startsWith("[") && addr.endsWith("]")) {
    addr = addr.slice(1, -1);
  }
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);
  if (!addr || !/^[0-9a-f:]+$/.test(addr)) return null;

  const doubleColonParts = addr.split("::");
  if (doubleColonParts.length > 2) return null;

  const parsePart = (part) => {
    if (!part) return [];
    const segs = part.split(":");
    const nums = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      nums.push(Number.parseInt(seg, 16));
    }
    return nums;
  };

  if (doubleColonParts.length === 1) {
    const groups = parsePart(doubleColonParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parsePart(doubleColonParts[0]);
  const right = parsePart(doubleColonParts[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

export function isTailscaleIpv4(bareHost) {
  const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(
    bareHost
  );
  if (!m) return false;
  const a = Number.parseInt(m[1], 10);
  const b = Number.parseInt(m[2], 10);
  const c = Number.parseInt(m[3], 10);
  const d = Number.parseInt(m[4], 10);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  return a === 100 && b >= 64 && b <= 127;
}

export function isTailscaleIpv6(bareHost) {
  const groups = parseIpv6Groups(bareHost);
  if (!groups) return false;
  return groups[0] === 0xfd7a && groups[1] === 0x115c && groups[2] === 0xa1e0;
}

export function isTailscaleDnsName(bareHost) {
  if (!bareHost.endsWith(".ts.net")) return false;
  const prefix = bareHost.slice(0, -".ts.net".length);
  if (!prefix) return false;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(
    prefix
  );
}

export function isTailscaleHost(bareHost) {
  if (typeof bareHost !== "string" || !bareHost) return false;
  return isTailscaleDnsName(bareHost) || isTailscaleIpv4(bareHost) || isTailscaleIpv6(bareHost);
}

function matchesCustomAllowedHost(bareHost, fullLower, allowedHosts) {
  if (!Array.isArray(allowedHosts) || allowedHosts.length === 0) return false;
  const bareUnbracketed =
    bareHost.startsWith("[") && bareHost.endsWith("]") ? bareHost.slice(1, -1) : bareHost;
  for (const rawEntry of allowedHosts) {
    if (typeof rawEntry !== "string") continue;
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === bareHost || entry === bareUnbracketed || entry === fullLower) return true;
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(1); // ".example.com"
      if (bareHost.endsWith(suffix) && bareHost.length > suffix.length) return true;
    }
  }
  return false;
}

function stripBrackets(host) {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function isLoopbackBareHost(bare) {
  return bare === "127.0.0.1" || bare === "localhost" || bare === "[::1]" || bare === "::1";
}

export function isAllowedHost(hostHeader, options = {}) {
  if (!hostHeader || !String(hostHeader).trim()) return false;
  const fullLower = String(hostHeader).trim().toLowerCase();
  const bare = extractBareHost(fullLower);
  if (!bare) return false;
  if (isLoopbackBareHost(bare)) {
    return true;
  }
  const allowTailscale = options.allowTailscale !== false;
  if (allowTailscale && isTailscaleHost(bare)) {
    return true;
  }
  if (matchesCustomAllowedHost(bare, fullLower, options.allowedHosts)) {
    return true;
  }
  return false;
}

export function isAllowedOrigin(originHeader, options = {}, requestHost = "") {
  if (!originHeader) return true;
  try {
    const url = new URL(originHeader);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const originBare = extractBareHost(url.hostname);
    if (!originBare) return false;
    if (isLoopbackBareHost(originBare)) return true;
    if (matchesCustomAllowedHost(originBare, url.host.toLowerCase(), options.allowedHosts)) {
      return true;
    }
    if (requestHost && isAllowedHost(requestHost, options)) {
      const reqBare = extractBareHost(requestHost);
      if (reqBare && stripBrackets(originBare) === stripBrackets(reqBare)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function isValidWebSocketKey(key) {
  if (typeof key !== "string") return false;
  const trimmed = key.trim();
  if (!/^[A-Za-z0-9+/]{22}==$/.test(trimmed)) return false;
  try {
    return Buffer.from(trimmed, "base64").length === 16;
  } catch {
    return false;
  }
}

function hasConnectionUpgrade(header) {
  if (typeof header !== "string") return false;
  return header
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .includes("upgrade");
}

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(String(text || ""), "utf8");
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  // Walk back off continuation bytes (10xxxxxx) to stay on valid UTF-8 boundary.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end);
}

export function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const op = opcode & 0x0f;
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  if ((op & 0x08) !== 0 && len > MAX_CONTROL_BYTES) {
    throw new RangeError(`Control frame payload exceeds ${MAX_CONTROL_BYTES} bytes: ${len}`);
  }

  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | op;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | op;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | op;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

export class WebSocketConnection extends EventEmitter {
  constructor(socket, head, options = {}) {
    super();
    this.socket = socket;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.fragOpcode = 0;
    this.fragChunks = [];
    this.fragBytes = 0;
    this.maxWritableBytes = Number.isInteger(options.maxWritableBytes) && options.maxWritableBytes > 0
      ? options.maxWritableBytes
      : DEFAULT_MAX_WRITABLE_BYTES;
    this.alive = true;
    this.pingTimer = null;
    this.onPingTick = typeof options.onPingTick === "function" ? options.onPingTick : null;
    const pingIntervalMs =
      Number.isInteger(options.pingIntervalMs) && options.pingIntervalMs > 0
        ? options.pingIntervalMs
        : 0;

    socket.setNoDelay(true);
    socket.on("data", (chunk) => this.#onData(chunk));
    socket.on("end", () => this.#finalizeClose(1000, ""));
    socket.on("close", () => this.#finalizeClose(1006, ""));
    socket.on("error", (err) => {
      if (!this.closed) this.emit("error", err);
      this.#finalizeClose(1006, "");
    });

    if (pingIntervalMs > 0) {
      this.pingTimer = setInterval(() => {
        if (this.closed) {
          this.#clearPingTimer();
          return;
        }
        if (this.onPingTick && this.onPingTick(this) === false) {
          return;
        }
        if (this.closed) {
          this.#clearPingTimer();
          return;
        }
        if (!this.alive) {
          this.close(1001, "Ping timeout");
          const sock = this.socket;
          const killTimer = setTimeout(() => {
            if (!sock.destroyed) sock.destroy();
          }, 25);
          if (typeof killTimer.unref === "function") killTimer.unref();
          return;
        }
        this.alive = false;
        this.ping();
      }, pingIntervalMs);
      if (typeof this.pingTimer.unref === "function") {
        this.pingTimer.unref();
      }
    }

    if (head && head.length > 0) {
      this.#onData(head);
    }
  }

  #clearPingTimer() {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  #canWrite(extraBytes = 0) {
    if (this.closed || this.socket.destroyed) return false;
    if (this.socket.writableLength + extraBytes > this.maxWritableBytes) {
      this.socket.destroy();
      this.#finalizeClose(1009, "Client backpressure exceeded");
      return false;
    }
    return true;
  }

  sendText(text) {
    const data = Buffer.from(String(text), "utf8");
    if (!this.#canWrite(data.length + 10)) return false;
    return this.socket.write(encodeFrame(0x1, data));
  }

  sendJson(value) {
    return this.sendText(JSON.stringify(value));
  }

  ping(payload = Buffer.alloc(0)) {
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    if (data.length > MAX_CONTROL_BYTES) {
      throw new RangeError(`Ping payload exceeds ${MAX_CONTROL_BYTES} bytes`);
    }
    if (!this.#canWrite(data.length + 2)) return false;
    return this.socket.write(encodeFrame(0x9, data));
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = true;
    this.#clearPingTimer();
    this.#clearBuffers();
    try {
      const reasonBuf = truncateUtf8(reason, MAX_CONTROL_BYTES - 2);
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      if (!this.socket.destroyed) {
        this.socket.end(encodeFrame(0x8, payload));
      }
    } catch {
      this.socket.destroy();
    }
    this.emit("close", code, reason);
  }

  #clearBuffers() {
    this.buffer = Buffer.alloc(0);
    this.fragOpcode = 0;
    this.fragChunks = [];
    this.fragBytes = 0;
  }

  #finalizeClose(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.#clearPingTimer();
    this.#clearBuffers();
    this.emit("close", code, reason);
  }

  #onData(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (!this.closed && this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.close(1002, "Reserved bits must be zero");
        return;
      }

      if (!masked) {
        this.close(1002, "Client frames must be masked");
        return;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl) {
        if (!fin) {
          this.close(1002, "Control frames must not be fragmented");
          return;
        }
        if (payloadLen > MAX_CONTROL_BYTES) {
          this.close(1002, "Control frame payload too large");
          return;
        }
      }

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          this.close(1009, "Frame too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.close(1009, "Frame too large");
        return;
      }

      const totalLen = offset + 4 + payloadLen;
      if (this.buffer.length < totalLen) return;

      const maskKey = this.buffer.subarray(offset, offset + 4);
      const rawPayload = this.buffer.subarray(offset + 4, totalLen);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = rawPayload[i] ^ maskKey[i & 3];
      }

      this.buffer = this.buffer.subarray(totalLen);
      this.#handleFrame(fin, opcode, payload);
    }
  }

  #handleFrame(fin, opcode, payload) {
    this.alive = true;
    if (opcode === 0x8) {
      let code = 1000;
      let reason = "";
      if (payload.length === 1) {
        this.close(1002, "Invalid close frame");
        return;
      }
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString("utf8");
      }
      if (!this.socket.destroyed) {
        try {
          this.socket.end(encodeFrame(0x8, payload.subarray(0, 2)));
        } catch {
          this.socket.destroy();
        }
      }
      this.#finalizeClose(code, reason);
      return;
    }
    if (opcode === 0x9) {
      if (this.#canWrite(payload.length + 2)) {
        this.socket.write(encodeFrame(0xa, payload));
      }
      return;
    }
    if (opcode === 0xa) {
      this.emit("pong", payload);
      return;
    }

    if (opcode === 0x1 || opcode === 0x2) {
      if (this.fragOpcode !== 0) {
        this.close(1002, "Unexpected data frame during fragmentation");
        return;
      }
      if (fin) {
        if (opcode === 0x1) this.emit("message", payload.toString("utf8"));
        else this.emit("binary", payload);
      } else {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
        this.fragBytes = payload.length;
      }
      return;
    }

    if (opcode === 0x0) {
      if (this.fragOpcode === 0) {
        this.close(1002, "Unexpected continuation frame");
        return;
      }
      this.fragBytes += payload.length;
      if (this.fragBytes > MAX_PAYLOAD_BYTES) {
        this.close(1009, "Message too large");
        return;
      }
      this.fragChunks.push(payload);
      if (fin) {
        const merged = Buffer.concat(this.fragChunks);
        const origOpcode = this.fragOpcode;
        this.fragOpcode = 0;
        this.fragChunks = [];
        this.fragBytes = 0;
        if (origOpcode === 0x1) this.emit("message", merged.toString("utf8"));
        else this.emit("binary", merged);
      }
      return;
    }

    this.close(1003, "Unsupported opcode");
  }
}

export function handleWebSocketUpgrade(req, socket, head, options = {}) {
  const onEarlyError = () => {
    try {
      socket.destroy();
    } catch {
      // Ignore destroy errors during failed upgrade.
    }
  };
  socket.once("error", onEarlyError);

  const upgrade = String(req.headers.upgrade || "").toLowerCase();
  const key = req.headers["sec-websocket-key"];
  const version = req.headers["sec-websocket-version"];

  if (
    upgrade !== "websocket" ||
    !hasConnectionUpgrade(req.headers.connection) ||
    !isValidWebSocketKey(key) ||
    version !== "13"
  ) {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return null;
  }

  if (!isAllowedOrigin(req.headers.origin, options, req.headers.host)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return null;
  }

  const accept = crypto.createHash("sha1").update(`${key.trim()}${WS_GUID}`).digest("base64");
  const headers = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "\r\n",
  ];
  socket.write(headers.join("\r\n"));
  const conn = new WebSocketConnection(socket, head, options);
  socket.off("error", onEarlyError);
  return conn;
}
