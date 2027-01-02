import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { BlockList, isIP } from "node:net";
import zlib from "node:zlib";
import { isLoopbackHost } from "./config.mjs";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_CONTROL_BYTES = 125;
const DEFAULT_MAX_WRITABLE_BYTES = 4 * 1024 * 1024;
const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);
const DEFAULT_DEFLATE_WINDOW_BITS = 12;
const DEFAULT_DEFLATE_LEVEL = 3;

const TAILSCALE_SUBNETS = new BlockList();
TAILSCALE_SUBNETS.addSubnet("100.64.0.0", 10, "ipv4");
TAILSCALE_SUBNETS.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

export function extractBareHost(hostHeader) {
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

function stripBracketsAndZone(raw) {
  let addr = String(raw || "").trim().toLowerCase();
  if (addr.startsWith("[") && addr.endsWith("]")) {
    addr = addr.slice(1, -1);
  }
  const zoneIdx = addr.indexOf("%");
  return zoneIdx !== -1 ? addr.slice(0, zoneIdx) : addr;
}

export function isTailscaleIpv4(bareHost) {
  const addr = String(bareHost || "").trim();
  return isIP(addr) === 4 && TAILSCALE_SUBNETS.check(addr, "ipv4");
}

export function isTailscaleIpv6(bareHost) {
  const addr = stripBracketsAndZone(bareHost);
  return isIP(addr) === 6 && TAILSCALE_SUBNETS.check(addr, "ipv6");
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

export function isAllowedHost(hostHeader, options = {}) {
  if (!hostHeader || !String(hostHeader).trim()) return false;
  const fullLower = String(hostHeader).trim().toLowerCase();
  const bare = extractBareHost(fullLower);
  if (!bare) return false;
  if (isLoopbackHost(bare)) {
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

const PROXY_HEADERS = new Set([
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
]);

export function hasProxyOrTailscaleHeaders(headers) {
  if (!headers || typeof headers !== "object") return false;
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (PROXY_HEADERS.has(lower) || lower.startsWith("tailscale-")) {
      if (headers[key] !== undefined) return true;
    }
  }
  return false;
}

export function isAllowedTailscaleUser(
  hostHeader,
  tailscaleUserLoginHeader,
  allowedTailscaleUsers,
  { headers = null, authKind = null } = {}
) {
  if (!Array.isArray(allowedTailscaleUsers) || allowedTailscaleUsers.length === 0) {
    return true;
  }
  const normalizedAllowed = new Set(
    allowedTailscaleUsers
      .map((u) => (typeof u === "string" ? u.trim().toLowerCase() : ""))
      .filter(Boolean)
  );
  if (normalizedAllowed.size === 0) {
    return true;
  }
  const hasLoginHeader =
    tailscaleUserLoginHeader !== undefined ||
    Boolean(headers && headers["tailscale-user-login"] !== undefined);
  const hasProxyHeaders = hasProxyOrTailscaleHeaders(headers);
  const bare = extractBareHost(hostHeader);
  const nonLoopbackHost = !bare || !isLoopbackHost(bare);
  const isMobileAuth = authKind === "mobile";

  if (!hasLoginHeader && !hasProxyHeaders && !nonLoopbackHost && !isMobileAuth) {
    return true;
  }
  if (typeof tailscaleUserLoginHeader !== "string") {
    return false;
  }
  const login = tailscaleUserLoginHeader.trim().toLowerCase();
  return login.length > 0 && normalizedAllowed.has(login);
}

export function isAllowedOrigin(originHeader, options = {}, requestHost = "") {
  if (!originHeader) return true;
  try {
    const url = new URL(originHeader);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const originBare = extractBareHost(url.hostname);
    if (!originBare) return false;
    if (isLoopbackHost(originBare)) return true;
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

export function parsePerMessageDeflateOffer(headerValue, serverMaxWindowBits = DEFAULT_DEFLATE_WINDOW_BITS) {
  if (typeof headerValue !== "string" || !headerValue.trim()) return null;
  const offers = headerValue.split(",").map((s) => s.trim()).filter(Boolean);
  for (const offer of offers) {
    const parts = offer.split(";").map((s) => s.trim()).filter(Boolean);
    if (parts[0]?.toLowerCase() !== "permessage-deflate") continue;

    let serverNoContextTakeover = false;
    let clientNoContextTakeover = false;
    let clientOfferedMaxWindow = false;
    let clientMaxWindowBits = 15;
    let serverWindowBits = Math.max(9, Math.min(15, serverMaxWindowBits));
    let invalid = false;

    for (let i = 1; i < parts.length; i++) {
      const param = parts[i];
      const eq = param.indexOf("=");
      const key = (eq === -1 ? param : param.slice(0, eq)).trim().toLowerCase();
      const rawVal = eq === -1 ? null : param.slice(eq + 1).trim().replace(/^"|"$/g, "");

      if (key === "server_no_context_takeover") {
        if (rawVal !== null) {
          invalid = true;
          break;
        }
        serverNoContextTakeover = true;
      } else if (key === "client_no_context_takeover") {
        if (rawVal !== null) {
          invalid = true;
          break;
        }
        clientNoContextTakeover = true;
      } else if (key === "server_max_window_bits") {
        const n = rawVal !== null && /^\d+$/.test(rawVal) ? Number.parseInt(rawVal, 10) : NaN;
        // Node zlib raw deflate requires windowBits >= 9; reject 8 rather than violating RFC 7692.
        if (!Number.isInteger(n) || n < 9 || n > 15) {
          invalid = true;
          break;
        }
        serverWindowBits = Math.min(serverWindowBits, n);
      } else if (key === "client_max_window_bits") {
        clientOfferedMaxWindow = true;
        if (rawVal === null) {
          clientMaxWindowBits = Math.max(9, Math.min(15, serverMaxWindowBits));
        } else {
          const n = /^\d+$/.test(rawVal) ? Number.parseInt(rawVal, 10) : NaN;
          if (!Number.isInteger(n) || n < 9 || n > 15) {
            invalid = true;
            break;
          }
          clientMaxWindowBits = Math.min(n, Math.max(9, serverMaxWindowBits));
        }
      } else {
        invalid = true;
        break;
      }
    }

    if (invalid) continue;

    const responseParts = ["permessage-deflate", `server_max_window_bits=${serverWindowBits}`];
    if (serverNoContextTakeover) responseParts.push("server_no_context_takeover");
    if (clientNoContextTakeover) responseParts.push("client_no_context_takeover");
    // Only echo client_max_window_bits when the client offered it (RFC 7692 §7.1.2.2).
    if (clientOfferedMaxWindow) {
      responseParts.push(`client_max_window_bits=${clientMaxWindowBits}`);
    }

    return {
      header: responseParts.join("; "),
      serverWindowBits,
      clientWindowBits: clientOfferedMaxWindow ? clientMaxWindowBits : 15,
      serverNoContextTakeover,
      clientNoContextTakeover,
    };
  }
  return null;
}

export function encodeFrame(opcode, payload = Buffer.alloc(0), { rsv1 = false } = {}) {
  const op = opcode & 0x0f;
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  if ((op & 0x08) !== 0 && len > MAX_CONTROL_BYTES) {
    throw new RangeError(`Control frame payload exceeds ${MAX_CONTROL_BYTES} bytes: ${len}`);
  }

  const firstByte = 0x80 | (rsv1 ? 0x40 : 0x00) | op;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = firstByte;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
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
    this.fragCompressed = false;
    this.maxWritableBytes = Number.isInteger(options.maxWritableBytes) && options.maxWritableBytes > 0
      ? options.maxWritableBytes
      : DEFAULT_MAX_WRITABLE_BYTES;
    this.alive = true;
    this.pingTimer = null;
    this.authTimer = null;
    this.onPingTick = typeof options.onPingTick === "function" ? options.onPingTick : null;

    this.deflateConfig = options.deflate || null;
    this.deflateEnabled = Boolean(this.deflateConfig);
    this.deflateStream = null;
    this.inflateStream = null;
    this.deflateQueue = [];
    this.deflateQueueBytes = 0;
    this.deflateBusy = false;
    this.inflateQueue = [];
    this.inflateBusy = false;
    this.pendingCloseAfterDeflate = null;
    this.bytesSentRaw = 0;
    this.bytesSentWire = 0;
    if (this.deflateEnabled) {
      this.deflateStream = zlib.createDeflateRaw({
        windowBits: this.deflateConfig.serverWindowBits || DEFAULT_DEFLATE_WINDOW_BITS,
        level: this.deflateConfig.level ?? DEFAULT_DEFLATE_LEVEL,
      });
      this.deflateStream.on("error", () => {});
      this.inflateStream = zlib.createInflateRaw({
        windowBits: this.deflateConfig.clientWindowBits || 15,
        maxOutputLength: MAX_PAYLOAD_BYTES,
      });
      this.inflateStream.on("error", () => {});
    }
    const pingIntervalMs =
      Number.isInteger(options.pingIntervalMs) && options.pingIntervalMs > 0
        ? options.pingIntervalMs
        : 0;
    const authCheckIntervalMs =
      Number.isInteger(options.authCheckIntervalMs) && options.authCheckIntervalMs > 0
        ? options.authCheckIntervalMs
        : 30000;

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
    } else if (this.onPingTick && authCheckIntervalMs > 0) {
      this.authTimer = setInterval(() => {
        if (this.closed) {
          this.#clearPingTimer();
          return;
        }
        this.onPingTick(this);
      }, authCheckIntervalMs);
      if (typeof this.authTimer.unref === "function") {
        this.authTimer.unref();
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
    if (this.authTimer !== null) {
      clearInterval(this.authTimer);
      this.authTimer = null;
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

  #drainDeflateQueue() {
    if (this.closed || this.deflateBusy || !this.deflateStream || this.deflateStream.destroyed) return;
    const item = this.deflateQueue.shift();
    if (!item) {
      if (this.pendingCloseAfterDeflate) {
        const { code, reason, timer } = this.pendingCloseAfterDeflate;
        this.pendingCloseAfterDeflate = null;
        if (timer) clearTimeout(timer);
        this.close(code, reason, { flush: false, gracefulEnd: true });
      }
      return;
    }
    this.deflateQueueBytes = Math.max(0, this.deflateQueueBytes - item.data.length);
    this.deflateBusy = true;
    const chunks = [];
    let settled = false;
    const stream = this.deflateStream;
    const onData = (chunk) => chunks.push(chunk);
    const onErr = () => {
      if (settled) return;
      settled = true;
      stream.off("data", onData);
      stream.off("error", onErr);
      this.deflateBusy = false;
      this.deflateQueue.length = 0;
      this.deflateQueueBytes = 0;
    };
    stream.on("data", onData);
    stream.once("error", onErr);
    try {
      stream.write(item.data);
      stream.flush(zlib.constants.Z_SYNC_FLUSH, (flushErr) => {
        if (settled) return;
        settled = true;
        stream.off("data", onData);
        stream.off("error", onErr);
        this.deflateBusy = false;
        if (flushErr || this.closed || this.socket.destroyed || stream.destroyed) {
          this.deflateQueue.length = 0;
          this.deflateQueueBytes = 0;
          return;
        }
        let compressed = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        if (
          compressed.length >= 4 &&
          compressed[compressed.length - 4] === 0x00 &&
          compressed[compressed.length - 3] === 0x00 &&
          compressed[compressed.length - 2] === 0xff &&
          compressed[compressed.length - 1] === 0xff
        ) {
          compressed = compressed.subarray(0, compressed.length - 4);
        }
        const frame = encodeFrame(item.opcode, compressed, { rsv1: true });
        this.bytesSentWire += frame.length;
        if (this.#canWrite(frame.length)) {
          this.socket.write(frame);
        }
        if (this.deflateConfig.serverNoContextTakeover && !stream.destroyed) {
          stream.reset();
        }
        this.#drainDeflateQueue();
      });
    } catch {
      onErr();
    }
  }

  #enqueueInbound(opcode, payload, compressed) {
    // Route both compressed and uncompressed frames through the FIFO queue to preserve wire order.
    this.inflateQueue.push({ opcode, payload, compressed });
    this.#drainInflateQueue();
  }

  #drainInflateQueue() {
    while (!this.inflateBusy && this.inflateQueue.length > 0 && !this.closed) {
      const item = this.inflateQueue.shift();
      if (!item.compressed) {
        if (item.opcode === 0x1) this.emit("message", item.payload.toString("utf8"));
        else this.emit("binary", item.payload);
        continue;
      }
      if (!this.inflateStream) return;
      this.inflateBusy = true;
      const chunks = [];
      let total = 0;
      let settled = false;
      const stream = this.inflateStream;
      const finishError = (err) => {
        if (settled) return;
        settled = true;
        stream.off("data", onData);
        stream.off("error", onErr);
        this.inflateBusy = false;
        if (this.closed) return;
        const tooLarge = total > MAX_PAYLOAD_BYTES || err?.code === "ERR_BUFFER_TOO_LARGE";
        this.close(tooLarge ? 1009 : 1002, tooLarge ? "Message too large" : "Invalid compressed frame");
      };
      const onData = (chunk) => {
        total += chunk.length;
        if (total > MAX_PAYLOAD_BYTES) {
          finishError({ code: "ERR_BUFFER_TOO_LARGE" });
          return;
        }
        chunks.push(chunk);
      };
      const onErr = (err) => finishError(err);
      stream.on("data", onData);
      stream.once("error", onErr);
      try {
        stream.write(Buffer.concat([item.payload, DEFLATE_TAIL]));
        stream.flush(zlib.constants.Z_SYNC_FLUSH, (flushErr) => {
          if (settled) return;
          settled = true;
          stream.off("data", onData);
          stream.off("error", onErr);
          this.inflateBusy = false;
          if (this.closed) return;
          if (flushErr) {
            const tooLarge = total > MAX_PAYLOAD_BYTES || flushErr?.code === "ERR_BUFFER_TOO_LARGE";
            this.close(tooLarge ? 1009 : 1002, tooLarge ? "Message too large" : "Invalid compressed frame");
            return;
          }
          const merged = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
          if (this.deflateConfig.clientNoContextTakeover) {
            stream.reset();
          }
          if (item.opcode === 0x1) this.emit("message", merged.toString("utf8"));
          else this.emit("binary", merged);
          this.#drainInflateQueue();
        });
      } catch (err) {
        finishError(err);
      }
      return;
    }
  }

  sendText(text) {
    const data = Buffer.from(String(text), "utf8");
    this.bytesSentRaw += data.length;
    if (this.deflateEnabled) {
      if (this.closed || this.pendingCloseAfterDeflate || this.socket.destroyed) return false;
      if (this.socket.writableLength + this.deflateQueueBytes + data.length > this.maxWritableBytes) {
        this.socket.destroy();
        this.#finalizeClose(1009, "Client backpressure exceeded");
        return false;
      }
      this.deflateQueueBytes += data.length;
      this.deflateQueue.push({ opcode: 0x1, data });
      this.#drainDeflateQueue();
      return true;
    }
    const frame = encodeFrame(0x1, data);
    this.bytesSentWire += frame.length;
    if (!this.#canWrite(frame.length)) return false;
    return this.socket.write(frame);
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

  #sendCloseFrame(code, reason, { gracefulEnd = false } = {}) {
    try {
      const reasonBuf = truncateUtf8(reason, MAX_CONTROL_BYTES - 2);
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      if (!this.socket.destroyed) {
        if (gracefulEnd) {
          this.socket.write(encodeFrame(0x8, payload));
          const sock = this.socket;
          const endTimer = setTimeout(() => {
            try {
              if (!sock.destroyed) sock.end();
            } catch {
              // Ignore already-closed socket.
            }
          }, 100);
          if (typeof endTimer.unref === "function") endTimer.unref();
        } else {
          this.socket.end(encodeFrame(0x8, payload));
        }
      }
    } catch {
      this.socket.destroy();
    }
  }

  close(code = 1000, reason = "", { flush = false, gracefulEnd = false } = {}) {
    if (this.closed) return;
    if (
      flush &&
      this.deflateEnabled &&
      !this.socket.destroyed &&
      (this.deflateBusy || this.deflateQueue.length > 0)
    ) {
      if (!this.pendingCloseAfterDeflate) {
        const timer = setTimeout(() => {
          if (this.pendingCloseAfterDeflate) {
            this.pendingCloseAfterDeflate = null;
            this.close(code, reason, { flush: false, gracefulEnd: true });
          }
        }, 250);
        if (typeof timer.unref === "function") timer.unref();
        this.pendingCloseAfterDeflate = { code, reason, timer };
      }
      return;
    }
    this.closed = true;
    this.#clearPingTimer();
    this.#clearBuffers();
    this.#closeZlib();
    this.#sendCloseFrame(code, reason, { gracefulEnd: gracefulEnd || flush });
    this.emit("close", code, reason);
  }

  #closeZlib() {
    this.deflateQueue.length = 0;
    this.deflateQueueBytes = 0;
    this.inflateQueue.length = 0;
    if (this.pendingCloseAfterDeflate?.timer) {
      clearTimeout(this.pendingCloseAfterDeflate.timer);
    }
    this.pendingCloseAfterDeflate = null;
    if (this.deflateStream) {
      try {
        this.deflateStream.close();
      } catch {
        // Ignore close errors.
      }
      this.deflateStream = null;
    }
    if (this.inflateStream) {
      try {
        this.inflateStream.close();
      } catch {
        // Ignore close errors.
      }
      this.inflateStream = null;
    }
  }

  #clearBuffers() {
    this.buffer = Buffer.alloc(0);
    this.fragOpcode = 0;
    this.fragChunks = [];
    this.fragBytes = 0;
    this.fragCompressed = false;
  }

  #finalizeClose(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.#clearPingTimer();
    this.#clearBuffers();
    this.#closeZlib();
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
      const rsv1 = (rsv & 0x40) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      const isControl = (opcode & 0x08) !== 0;
      const rsv1Allowed = this.deflateEnabled && !isControl && opcode !== 0x0;
      if ((rsv & 0x30) !== 0 || (rsv1 && !rsv1Allowed)) {
        this.close(1002, "Reserved bits must be zero");
        return;
      }

      if (!masked) {
        this.close(1002, "Client frames must be masked");
        return;
      }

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
      this.#handleFrame(fin, opcode, payload, rsv1);
    }
  }

  #handleFrame(fin, opcode, payload, compressed = false) {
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
        if (this.deflateEnabled) {
          this.#enqueueInbound(opcode, payload, compressed);
        } else if (opcode === 0x1) {
          this.emit("message", payload.toString("utf8"));
        } else {
          this.emit("binary", payload);
        }
      } else {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
        this.fragBytes = payload.length;
        this.fragCompressed = compressed;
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
        const wasCompressed = this.fragCompressed;
        this.fragOpcode = 0;
        this.fragChunks = [];
        this.fragBytes = 0;
        this.fragCompressed = false;
        if (this.deflateEnabled) {
          this.#enqueueInbound(origOpcode, merged, wasCompressed);
        } else if (origOpcode === 0x1) {
          this.emit("message", merged.toString("utf8"));
        } else {
          this.emit("binary", merged);
        }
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

  const deflate =
    options.enableDeflate === true
      ? parsePerMessageDeflateOffer(
          req.headers["sec-websocket-extensions"],
          options.deflateWindowBits ?? DEFAULT_DEFLATE_WINDOW_BITS
        )
      : null;

  const accept = crypto.createHash("sha1").update(`${key.trim()}${WS_GUID}`).digest("base64");
  const headers = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
  ];
  if (deflate) {
    headers.push(`Sec-WebSocket-Extensions: ${deflate.header}`);
  }
  headers.push("\r\n");
  socket.write(headers.join("\r\n"));
  const conn = new WebSocketConnection(socket, head, {
    ...options,
    deflate: deflate ? { ...deflate, level: options.deflateLevel ?? DEFAULT_DEFLATE_LEVEL } : null,
  });
  socket.off("error", onEarlyError);
  return conn;
}
