import { WebSocket } from "websocket";
import { appHome, exec, readTextFile } from "herdr";
import { normSlashes } from "./format.js";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 10000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 6000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_BACKOFF_BASE_MS = 300;
const DEFAULT_BACKOFF_MAX_MS = 8000;
const DEFAULT_BACKOFF_MAX_ATTEMPT = 6;
const DEFAULT_DAEMON_RELAUNCH_COOLDOWN_MS = 10000;

function normalizeMs(value, fallback, allowZero = false) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (allowZero && value === 0) return 0;
  return value > 0 ? Math.floor(value) : fallback;
}

function errorMessage(err, fallback = "") {
  if (err === null || err === undefined) return fallback;
  const msg = typeof err === "string" ? err : err?.message;
  const text = String(msg ?? err).trim();
  return text || fallback;
}

function daemonStatePath() {
  return `${normSlashes(appHome())}/data/agent-daemon/state.json`;
}

function daemonLauncherPath() {
  return `${normSlashes(appHome())}/agent-daemon/launcher.mjs`;
}

async function readDaemonState() {
  try {
    const raw = await readTextFile(daemonStatePath());
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !parsed.token || (!parsed.wsUrl && !parsed.port)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function ensureDaemonAndReadState() {
  const existing = await readDaemonState();
  if (existing) return { state: existing, launched: false };
  const res = await exec("node", [daemonLauncherPath()], { timeout: 15000 });
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || `launcher exit ${res.code}`).trim());
  }
  const stdout = (res.stdout || "").trim();
  if (stdout) {
    try {
      const parsed = JSON.parse(stdout);
      if (parsed?.token && (parsed.wsUrl || parsed.port)) {
        return { state: parsed, launched: true };
      }
    } catch {
      // Fall through to re-reading state.json.
    }
  }
  const fresh = await readDaemonState();
  if (!fresh) throw new Error("Agent daemon started but state.json is missing");
  return { state: fresh, launched: true };
}

function buildWsUrl(state) {
  const base = state.wsUrl || `ws://127.0.0.1:${state.port}/ws`;
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}token=${encodeURIComponent(state.token)}`;
}

function cancelTask(task) {
  if (!task) return;
  try {
    task.cancel?.();
  } catch {
    // Ignore already-completed timer task.
  }
}

export class DaemonClient {
  constructor({
    onEvent,
    onDraftUpdated,
    onStatus,
    onDisconnect,
    onReconnect,
    onReconnectScheduled,
    heartbeatIntervalMs,
    heartbeatTimeoutMs,
    connectTimeoutMs,
    requestTimeoutMs,
    backoffBaseMs,
    backoffMaxMs,
    backoffMaxAttempt,
    daemonRelaunchCooldownMs,
  } = {}) {
    this.onEvent = onEvent;
    this.onDraftUpdated = onDraftUpdated;
    this.onStatus = onStatus;
    this.onDisconnect = onDisconnect;
    this.onReconnect = onReconnect;
    this.onReconnectScheduled = onReconnectScheduled;

    this.heartbeatIntervalMs = normalizeMs(heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS, true);
    this.heartbeatTimeoutMs = normalizeMs(heartbeatTimeoutMs, DEFAULT_HEARTBEAT_TIMEOUT_MS);
    this.connectTimeoutMs = normalizeMs(connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS, true);
    this.requestTimeoutMs = normalizeMs(requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, true);
    this.backoffBaseMs = normalizeMs(backoffBaseMs, DEFAULT_BACKOFF_BASE_MS);
    this.backoffMaxMs = Math.max(this.backoffBaseMs, normalizeMs(backoffMaxMs, DEFAULT_BACKOFF_MAX_MS));
    this.backoffMaxAttempt =
      typeof backoffMaxAttempt === "number" && Number.isFinite(backoffMaxAttempt) && backoffMaxAttempt >= 0
        ? Math.floor(backoffMaxAttempt)
        : DEFAULT_BACKOFF_MAX_ATTEMPT;
    this.daemonRelaunchCooldownMs = normalizeMs(
      daemonRelaunchCooldownMs,
      DEFAULT_DAEMON_RELAUNCH_COOLDOWN_MS,
      true
    );

    this.conn = null;
    this.socket = null;
    this.connected = false;
    this.connecting = false;
    this.disposed = false;
    this.hasConnectedOnce = false;
    this.status = "connecting";
    this.phase = "connecting";
    this.reconnecting = false;
    this.nextRetryMs = null;
    this.lastError = "";
    this.lastRxAt = null;
    this.rxSeq = 0;
    this.lastDisconnectAt = null;
    this.daemonState = null;

    this.nextId = 1;
    this.pending = new Map();
    this.lastDaemonLaunchAt = 0;
    this.retryAttempt = 0;
    this.reconnectTask = null;
    this.heartbeatTask = null;
    this.heartbeatTimeoutTask = null;
    this.heartbeatPendingId = null;
    this.heartbeatSentAt = 0;
    this.activeCx = null;
  }

  getConnectionState(wasConnected = this.hasConnectedOnce) {
    return {
      status: this.status,
      phase: this.phase,
      connected: this.connected,
      connecting: this.connecting,
      reconnecting: this.reconnecting,
      reason: this.lastError,
      attempt: this.retryAttempt,
      nextRetryMs: this.nextRetryMs,
      wasConnected: Boolean(wasConnected),
      lastRxAt: this.lastRxAt,
      lastDisconnectAt: this.lastDisconnectAt,
    };
  }

  #cancelReconnect() {
    cancelTask(this.reconnectTask);
    this.reconnectTask = null;
  }

  #stopHeartbeat() {
    cancelTask(this.heartbeatTask);
    this.heartbeatTask = null;
    cancelTask(this.heartbeatTimeoutTask);
    this.heartbeatTimeoutTask = null;
    this.heartbeatPendingId = null;
    this.heartbeatSentAt = 0;
  }

  #computeBackoffMs(attemptIndex) {
    const exp = Math.min(Math.max(0, attemptIndex), this.backoffMaxAttempt);
    return Math.min(this.backoffMaxMs, this.backoffBaseMs * Math.pow(2, exp));
  }

  #claimNextRetry() {
    const delayMs = this.#computeBackoffMs(this.retryAttempt);
    this.retryAttempt += 1;
    return { attempt: this.retryAttempt, delayMs };
  }

  #connectSocketWithTimeout(url, cx) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timerTask = null;
      const clearTimer = () => {
        cancelTask(timerTask);
        timerTask = null;
      };
      if (this.connectTimeoutMs > 0 && cx?.timer?.after) {
        timerTask = cx.timer.after(this.connectTimeoutMs, () => {
          timerTask = null;
          if (settled) return;
          settled = true;
          reject(new Error(`WebSocket connect timed out after ${this.connectTimeoutMs}ms`));
        });
      }
      WebSocket.connect(url).then(
        (sock) => {
          clearTimer();
          if (settled) {
            sock?.close?.().catch?.(() => {});
            return;
          }
          settled = true;
          resolve(sock);
        },
        (err) => {
          clearTimer();
          if (settled) return;
          settled = true;
          reject(err);
        }
      );
    });
  }

  #createConn(socket) {
    return {
      socket,
      closed: false,
      disconnectBegun: false,
      reconnectHandled: false,
      reloading: false,
      reloadReason: "",
      reloadRetryMs: 150,
      reason: "",
      retryDelayMs: null,
      retryInfo: null,
      onClose: null,
    };
  }

  #markConnClosed(conn, reason) {
    if (!conn || conn.closed) return;
    conn.closed = true;
    conn.reason = reason || "Disconnected from agent daemon";
    if (conn.onClose) {
      const cb = conn.onClose;
      conn.onClose = null;
      cb(conn.reason);
    }
  }

  #beginDisconnect(conn, rawReason) {
    const reason = errorMessage(rawReason, "Disconnected from agent daemon");
    const wasActive = Boolean(conn && this.conn === conn);
    if (conn && conn.disconnectBegun) {
      this.#markConnClosed(conn, reason);
      return conn.retryInfo;
    }
    if (conn) conn.disconnectBegun = true;

    if (wasActive) {
      this.conn = null;
      this.socket = null;
      this.connected = false;
      this.#stopHeartbeat();
      this.#rejectAll(new Error(reason));
    }

    if (conn) {
      this.#markConnClosed(conn, reason);
      try {
        conn.socket?.close?.().catch?.(() => {});
      } catch {
        // Ignore close errors on dead socket.
      }
    }

    if (this.disposed || !wasActive) {
      return null;
    }

    const isPlannedReload = Boolean(conn?.reloading);
    if (isPlannedReload) {
      this.lastDaemonLaunchAt = 0;
    }
    const { delayMs } = isPlannedReload
      ? { delayMs: normalizeMs(conn.reloadRetryMs, 150) }
      : this.#claimNextRetry();
    if (isPlannedReload) {
      this.retryAttempt = Math.max(1, this.retryAttempt);
    }
    this.status = "disconnected";
    this.phase = isPlannedReload ? "reloading" : "reconnecting";
    this.reconnecting = true;
    this.nextRetryMs = delayMs;
    this.lastError = isPlannedReload ? conn.reloadReason || "Daemon reloading" : reason;
    this.lastDisconnectAt = Date.now();
    const info = this.getConnectionState(true);
    if (conn) {
      conn.retryDelayMs = delayMs;
      conn.retryInfo = info;
    }
    this.onDisconnect?.(info);
    this.onStatus?.("disconnected", reason, info);
    return info;
  }

  async #invokeOnReconnect(info, cx) {
    try {
      await this.onReconnect?.(info, cx);
    } catch (err) {
      console.warn?.("DaemonClient onReconnect failed:", err);
    }
  }

  async connect(cx) {
    if (this.disposed || this.connecting || this.connected) return this.connected;
    if (cx) this.activeCx = cx;
    this.connecting = true;
    this.#cancelReconnect();
    const isReconnecting = this.hasConnectedOnce || this.retryAttempt > 0;
    const wasReloading = this.phase === "reloading";
    this.status = "connecting";
    this.phase = wasReloading ? "reloading" : isReconnecting ? "reconnecting" : "connecting";
    this.reconnecting = isReconnecting;
    this.nextRetryMs = null;
    this.onStatus?.("connecting", isReconnecting ? this.lastError : "", this.getConnectionState());

    try {
      const ensured = await ensureDaemonAndReadState();
      let state = ensured.state;
      if (ensured.launched) {
        this.lastDaemonLaunchAt = Date.now();
      }
      if (this.disposed) return false;
      let socket;
      try {
        socket = await this.#connectSocketWithTimeout(buildWsUrl(state), cx);
      } catch (err) {
        const now = Date.now();
        const canRelaunch =
          this.lastDaemonLaunchAt === 0 || now - this.lastDaemonLaunchAt >= this.daemonRelaunchCooldownMs;
        if (canRelaunch && !this.disposed) {
          this.lastDaemonLaunchAt = now;
          const res = await exec("node", [daemonLauncherPath()], { timeout: 15000 });
          if (res.code !== 0) throw err;
          state = await readDaemonState();
          if (!state) throw err;
          socket = await this.#connectSocketWithTimeout(buildWsUrl(state), cx);
        } else {
          throw err;
        }
      }
      if (this.disposed) {
        await socket.close().catch(() => {});
        return false;
      }

      const prevWasConnected = this.hasConnectedOnce;
      const conn = this.#createConn(socket);
      this.hasConnectedOnce = true;
      this.lastDaemonLaunchAt = 0;
      this.retryAttempt = 0;
      this.nextRetryMs = null;
      this.lastError = "";
      this.reconnecting = false;
      this.daemonState = state;
      this.conn = conn;
      this.socket = socket;
      this.connected = true;
      this.lastRxAt = Date.now();
      this.status = "connected";
      this.phase = "connected";

      // Start read loop and heartbeat before onStatus so any immediate request() failure
      // or close() from the callback goes through the unified disconnect path.
      this.#readLoop(conn, cx);
      this.#startHeartbeat(conn, cx);
      this.onStatus?.("connected", "", this.getConnectionState(prevWasConnected));
      return true;
    } catch (err) {
      const reason = errorMessage(err, "Failed to connect to agent daemon");
      this.connected = false;
      this.socket = null;
      this.conn = null;
      this.connecting = false;
      this.#stopHeartbeat();
      if (!this.disposed) {
        const { delayMs } = this.#claimNextRetry();
        this.status = "disconnected";
        this.phase = "reconnecting";
        this.reconnecting = true;
        this.nextRetryMs = delayMs;
        this.lastError = reason;
        const info = this.getConnectionState(this.hasConnectedOnce);
        this.onStatus?.("disconnected", reason, info);
        this.#scheduleReconnect(cx, delayMs, info);
      }
      return false;
    } finally {
      this.connecting = false;
    }
  }

  retryNow(cx) {
    if (this.disposed || this.connected || this.connecting) return;
    this.#cancelReconnect();
    this.retryAttempt = 0;
    this.nextRetryMs = null;
    this.lastDaemonLaunchAt = 0;
    const prevWasConnected = this.hasConnectedOnce;
    cx.spawn(async (taskCx) => {
      const ok = await this.connect(taskCx);
      if (ok && !this.disposed) {
        await this.#invokeOnReconnect(this.getConnectionState(prevWasConnected), taskCx);
      }
    });
  }

  #startHeartbeat(conn, cx) {
    this.#stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0 || !cx?.timer?.every) return;
    this.heartbeatTask = cx.timer.every(this.heartbeatIntervalMs, (timerCx) => {
      if (this.disposed || this.conn !== conn || conn.closed || !this.connected) {
        this.#stopHeartbeat();
        return;
      }
      this.#sweepExpiredRequests(Date.now());
      this.#sendHeartbeat(conn, timerCx);
    });
  }

  #sendHeartbeat(conn, timerCx) {
    if (this.heartbeatPendingId !== null) return;
    const id = this.nextId++;
    const sentAt = Date.now();
    const sentRxSeq = this.rxSeq;
    const packet = JSON.stringify({ id, type: "ping" });
    this.heartbeatPendingId = id;
    this.heartbeatSentAt = sentAt;
    cancelTask(this.heartbeatTimeoutTask);
    if (timerCx?.timer?.after) {
      this.heartbeatTimeoutTask = timerCx.timer.after(this.heartbeatTimeoutMs, (timeoutCx) => {
        this.heartbeatTimeoutTask = null;
        if (this.disposed || this.conn !== conn || conn.closed || !this.connected) return;
        if (this.heartbeatPendingId !== id) return;
        if (this.rxSeq > sentRxSeq) {
          this.heartbeatPendingId = null;
          this.heartbeatSentAt = 0;
          return;
        }
        const reason = `Heartbeat timed out after ${this.heartbeatTimeoutMs}ms`;
        const info = this.#beginDisconnect(conn, reason);
        if (!this.disposed && !this.connected && !this.connecting && !this.reconnectTask && !conn.reconnectHandled) {
          conn.reconnectHandled = true;
          this.#scheduleReconnect(timeoutCx, conn.retryDelayMs, info);
        }
      });
    }

    timerCx.spawn(async (writeCx) => {
      try {
        await conn.socket.write(packet);
      } catch (err) {
        if (this.heartbeatPendingId === id) {
          this.heartbeatPendingId = null;
          this.heartbeatSentAt = 0;
          cancelTask(this.heartbeatTimeoutTask);
          this.heartbeatTimeoutTask = null;
        }
        if (!this.disposed && this.conn === conn && !conn.closed) {
          const reason = errorMessage(err, "WebSocket write failed");
          const info = this.#beginDisconnect(conn, reason);
          if (!this.disposed && !this.connected && !this.connecting && !this.reconnectTask && !conn.reconnectHandled) {
            conn.reconnectHandled = true;
            this.#scheduleReconnect(writeCx, conn.retryDelayMs, info);
          }
        }
      }
    });
  }

  #sweepExpiredRequests(now) {
    for (const [id, p] of this.pending.entries()) {
      if (p.deadlineAt > 0 && now >= p.deadlineAt) {
        this.pending.delete(id);
        cancelTask(p.timerTask);
        p.reject(new Error(`Agent daemon request timed out: ${p.type}`));
      }
    }
  }

  #handleIncoming(conn, msg) {
    this.lastRxAt = Date.now();
    this.rxSeq += 1;
    if (typeof msg !== "string") return;
    let parsed;
    try {
      parsed = JSON.parse(msg);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    if (parsed.type === "response" && parsed.id !== undefined) {
      if (parsed.id === this.heartbeatPendingId) {
        this.heartbeatPendingId = null;
        this.heartbeatSentAt = 0;
        cancelTask(this.heartbeatTimeoutTask);
        this.heartbeatTimeoutTask = null;
      }
      const p = this.pending.get(parsed.id);
      if (p && p.conn === conn) {
        this.pending.delete(parsed.id);
        cancelTask(p.timerTask);
        if (parsed.ok) p.resolve(parsed.data);
        else p.reject(new Error(parsed.error || "Daemon request failed"));
      }
    } else if (parsed.type === "reloading") {
      conn.reloading = true;
      conn.reloadReason =
        typeof parsed.reason === "string" && parsed.reason.trim()
          ? parsed.reason.trim()
          : "Daemon reloading";
      conn.reloadRetryMs = normalizeMs(parsed.retryAfterMs, 150);
    } else if (parsed.type === "draft_updated") {
      this.onDraftUpdated?.(parsed);
    } else if (parsed.type === "event" && parsed.event) {
      this.onEvent?.(parsed.event);
    }
    this.#sweepExpiredRequests(this.lastRxAt);
  }

  #readLoop(conn, cx) {
    cx.spawn(async (taskCx) => {
      this.activeCx = taskCx;
      let disconnectReason = "";
      try {
        while (!this.disposed && this.conn === conn && !conn.closed) {
          const readResult = await new Promise((resolve) => {
            let settled = false;
            const finish = (val) => {
              if (settled) return;
              settled = true;
              if (conn.onClose === onClose) conn.onClose = null;
              resolve(val);
            };
            const onClose = (reason) => finish({ kind: "closed", reason });
            if (conn.closed) {
              finish({ kind: "closed", reason: conn.reason });
              return;
            }
            conn.onClose = onClose;
            try {
              conn.socket.read().then(
                (msg) => finish({ kind: "msg", msg }),
                (err) => finish({ kind: "err", err })
              );
            } catch (err) {
              finish({ kind: "err", err });
            }
          });

          if (readResult.kind === "closed") {
            disconnectReason = readResult.reason || disconnectReason;
            break;
          }
          if (readResult.kind === "err") {
            disconnectReason = errorMessage(readResult.err, "WebSocket read failed");
            break;
          }
          const msg = readResult.msg;
          if (this.disposed || this.conn !== conn || conn.closed) break;
          if (msg === null || msg === undefined) {
            disconnectReason = "WebSocket closed";
            break;
          }
          this.#handleIncoming(conn, msg);
        }
      } catch (err) {
        disconnectReason = errorMessage(err, "Disconnected from agent daemon");
      } finally {
        if (this.conn === conn) {
          this.#beginDisconnect(conn, disconnectReason || "Disconnected from agent daemon");
        } else if (!conn.closed) {
          this.#markConnClosed(conn, disconnectReason || "Disconnected from agent daemon");
        }
        if (
          !this.disposed &&
          !this.connected &&
          !this.connecting &&
          !this.reconnectTask &&
          !conn.reconnectHandled
        ) {
          conn.reconnectHandled = true;
          this.#scheduleReconnect(taskCx, conn.retryDelayMs, conn.retryInfo);
        }
      }
    });
  }

  #scheduleReconnect(cx, delayMs = null, info = null) {
    if (this.disposed || this.connected || this.connecting || !cx?.timer?.after) return;
    this.#cancelReconnect();
    let effectiveDelay = delayMs;
    let effectiveInfo = info;
    if (effectiveDelay === null || effectiveDelay === undefined) {
      const next = this.#claimNextRetry();
      effectiveDelay = next.delayMs;
      this.status = "disconnected";
      this.phase = "reconnecting";
      this.reconnecting = true;
      this.nextRetryMs = effectiveDelay;
      effectiveInfo = this.getConnectionState(this.hasConnectedOnce);
    }
    this.reconnectTask = cx.timer.after(effectiveDelay, async (timerCx) => {
      this.reconnectTask = null;
      if (this.disposed || this.connected || this.connecting) return;
      const prevWasConnected = this.hasConnectedOnce;
      const ok = await this.connect(timerCx);
      if (ok && !this.disposed) {
        await this.#invokeOnReconnect(this.getConnectionState(prevWasConnected), timerCx);
      }
    });
    if (effectiveInfo) {
      this.onReconnectScheduled?.(effectiveInfo);
    }
  }

  async request(type, payload = {}, options = {}) {
    const conn = this.conn;
    if (!conn || conn.closed || !this.connected) {
      throw new Error("Not connected to agent daemon");
    }
    const id = this.nextId++;
    const timeoutMs = normalizeMs(options?.timeoutMs, this.requestTimeoutMs, true);
    const deadlineAt = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
    const packet = JSON.stringify({ id, type, ...payload });
    const timerCx = options?.cx || this.activeCx;
    return new Promise((resolve, reject) => {
      let timerTask = null;
      if (timeoutMs > 0 && timerCx?.timer?.after) {
        timerTask = timerCx.timer.after(timeoutMs, () => {
          const p = this.pending.get(id);
          if (!p) return;
          this.pending.delete(id);
          p.reject(new Error(`Agent daemon request timed out: ${type}`));
        });
      }
      this.pending.set(id, { resolve, reject, conn, type, deadlineAt, timerTask });
      let writePromise;
      try {
        writePromise = conn.socket.write(packet);
      } catch (err) {
        this.pending.delete(id);
        cancelTask(timerTask);
        this.#beginDisconnect(conn, errorMessage(err, "WebSocket write failed"));
        reject(err);
        return;
      }
      Promise.resolve(writePromise).catch((err) => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          cancelTask(timerTask);
          reject(err);
        }
        if (this.conn === conn && !conn.closed) {
          this.#beginDisconnect(conn, errorMessage(err, "WebSocket write failed"));
        }
      });
    });
  }

  #rejectAll(err) {
    for (const p of this.pending.values()) {
      cancelTask(p.timerTask);
      p.reject(err);
    }
    this.pending.clear();
  }

  async close() {
    this.disposed = true;
    this.connected = false;
    this.connecting = false;
    this.reconnecting = false;
    this.nextRetryMs = null;
    this.#cancelReconnect();
    this.#stopHeartbeat();
    this.#rejectAll(new Error("Client closed"));
    const conn = this.conn;
    this.conn = null;
    this.socket = null;
    if (conn) {
      conn.disconnectBegun = true;
      conn.reconnectHandled = true;
      this.#markConnClosed(conn, "Client closed");
      await conn.socket?.close?.().catch?.(() => {});
    }
  }
}
