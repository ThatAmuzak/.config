import crypto from "node:crypto";
import http from "node:http";
import { MobileSyncBuffer } from "./mobile-sync.mjs";
import { authenticateMobileToken, isMobileTokenIdActive } from "./mobile-tokens.mjs";
import { formatError } from "./protocol.mjs";
import { sanitizeSessionOptions } from "./registry.mjs";
import {
  resolveConversationsPayload,
  resolveFilesPayload,
  resolveModelsPayload,
} from "./routes/discovery-helpers.mjs";
import { handleFileRequest } from "./routes/file-http.mjs";
import {
  isJsonContentType,
  parseRequestUrl,
  readJsonBody,
  sendJson,
  sendPayloadTooLarge,
} from "./routes/http-utils.mjs";
import { handleMediaRequest, handleUploadRequest } from "./routes/media-http.mjs";
import { handleOtaApkRequest, handleOtaLatestRequest } from "./routes/ota-http.mjs";
import { createWsMessageHandler } from "./routes/ws-rpc.mjs";
import { listHerdrSpaces } from "./spaces.mjs";
import {
  handleWebSocketUpgrade,
  isAllowedHost,
  isAllowedOrigin,
  isAllowedTailscaleUser,
} from "./ws.mjs";

function digestToken(value) {
  return crypto.createHash("sha256").update(String(value)).digest();
}

function verifyToken(expectedDigest, provided) {
  if (!expectedDigest) return true;
  if (typeof provided !== "string" || provided.length === 0) return false;
  return crypto.timingSafeEqual(expectedDigest, digestToken(provided));
}

function extractBearerToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return "";
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match ? match[1].trim() : "";
}

export function createDaemonServer({
  config,
  registry,
  startedAt,
  codeMtime = 0,
  hostCodeMtime = 0,
  reloadGeneration = 0,
  getReloadState = null,
  token,
  onShutdown,
  onReload = null,
  attachServer = true,
}) {
  const expectedTokenDigest = token ? digestToken(token) : null;
  const clients = new Set();
  const hostCheckOptions = {
    allowTailscale: config.allowTailscale !== false,
    allowedHosts: Array.isArray(config.allowedHosts) ? config.allowedHosts : [],
  };
  const allowedTailscaleUsers = Array.isArray(config.allowedTailscaleUsers)
    ? config.allowedTailscaleUsers
    : [];

  const authenticateRequestToken = (provided) => {
    if (!expectedTokenDigest || verifyToken(expectedTokenDigest, provided)) {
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

  const handleWsMessage = createWsMessageHandler({
    config,
    registry,
    isWsAuthStillValid,
    closeRevokedWs,
  });

  const handleRequest = async (req, res) => {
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
    if (
      !isAllowedTailscaleUser(
        req.headers.host,
        req.headers["tailscale-user-login"],
        allowedTailscaleUsers,
        { headers: req.headers }
      )
    ) {
      sendJson(res, 403, { ok: false, error: "Forbidden Tailscale user" });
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

    if (
      auth.ok &&
      !isAllowedTailscaleUser(
        req.headers.host,
        req.headers["tailscale-user-login"],
        allowedTailscaleUsers,
        { headers: req.headers, authKind: auth.kind }
      )
    ) {
      sendJson(res, 403, { ok: false, error: "Forbidden Tailscale user" });
      return;
    }

    if (method === "GET" && pathname === "/health") {
      if (!auth.ok) {
        sendJson(res, 200, { ok: true });
        return;
      }
      const reloadState = typeof getReloadState === "function" ? getReloadState() : null;
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        version: config.daemonVersion,
        protocolVersion: config.protocolVersion,
        startedAt,
        codeMtime,
        hostCodeMtime,
        reloadGeneration,
        supportsHotReload: typeof onReload === "function",
        reloading: Boolean(reloadState?.reloading),
        harnesses: registry.listHarnesses(),
        sessionCount: registry.listSessions().length,
        busySessionCount:
          typeof registry.getBusySessionCount === "function" ? registry.getBusySessionCount() : 0,
      });
      return;
    }

    if (!auth.ok) {
      sendJson(res, 401, { ok: false, error: "Unauthorized" });
      return;
    }

    // Raw & multipart uploads must run before the JSON-only 415 guard.
    if (method === "POST" && pathname === "/uploads") {
      await handleUploadRequest(req, res, config);
      return;
    }

    if (method === "POST" && !isJsonContentType(req.headers["content-type"])) {
      sendJson(res, 415, { ok: false, error: "Content-Type must be application/json" });
      return;
    }

    try {
      const rawPathOnly = String(req.url || "").split("?")[0];
      if (
        (method === "GET" || method === "HEAD") &&
        (pathname.startsWith("/media/") || rawPathOnly.startsWith("/media/"))
      ) {
        handleMediaRequest(req, res, { method, pathname, rawPathOnly, config });
        return;
      }

      if (method === "GET" && pathname === "/file") {
        handleFileRequest(reqUrl, res, registry);
        return;
      }

      if (method === "GET" && pathname === "/app/latest") {
        handleOtaLatestRequest(req, res, config);
        return;
      }

      if (method === "GET" && pathname === "/app/apk") {
        handleOtaApkRequest(req, res, config);
        return;
      }

      if (method === "GET" && pathname === "/workspaces") {
        const limitRaw = reqUrl.searchParams.get("limit");
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
        sendJson(res, 200, { ok: true, workspaces: registry.listWorkspaces(limit) });
        return;
      }

      if (method === "GET" && pathname === "/spaces") {
        const spaces = await listHerdrSpaces(config);
        sendJson(res, 200, { ok: true, spaces });
        return;
      }

      if (method === "POST" && pathname === "/reload") {
        if (auth.kind !== "desktop") {
          sendJson(res, 403, { ok: false, error: "Forbidden for mobile token" });
          return;
        }
        if (typeof onReload !== "function") {
          sendJson(res, 501, { ok: false, error: "Hot reload is not enabled on this server" });
          return;
        }
        const body = await readJsonBody(req);
        try {
          const result = await onReload(body || {});
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          const status = err?.code === "RELOAD_IN_PROGRESS" ? 409 : 400;
          sendJson(res, status, { ok: false, error: formatError(err), code: err?.code || undefined });
        }
        return;
      }

      if (method === "POST" && pathname === "/shutdown") {
        if (auth.kind !== "desktop") {
          sendJson(res, 403, { ok: false, error: "Forbidden for mobile token" });
          return;
        }
        const body = await readJsonBody(req);
        const preserveSessions = body?.preserveSessions === true;
        sendJson(res, 200, { ok: true, shuttingDown: true, preserveSessions });
        if (onShutdown) {
          setImmediate(() => {
            void onShutdown(body || {});
          });
        }
        return;
      }

      if (method === "GET" && pathname === "/sessions") {
        sendJson(res, 200, { ok: true, sessions: registry.listSessions() });
        return;
      }

      if (method === "GET" && pathname === "/models") {
        const data = resolveModelsPayload({
          registry,
          sessionId: reqUrl.searchParams.get("sessionId") || "",
        });
        sendJson(res, 200, { ok: true, ...data });
        return;
      }

      if (method === "GET" && pathname === "/conversations") {
        const data = await resolveConversationsPayload({
          registry,
          config,
          sessionId: reqUrl.searchParams.get("sessionId") || "",
          harness: reqUrl.searchParams.get("harness") || "",
          cwd: reqUrl.searchParams.get("cwd") || "",
          limit: reqUrl.searchParams.get("limit"),
        });
        sendJson(res, 200, { ok: true, ...data });
        return;
      }

      if (method === "GET" && pathname === "/files") {
        const limitRaw = reqUrl.searchParams.get("limit");
        const data = await resolveFilesPayload({
          registry,
          sessionId: reqUrl.searchParams.get("sessionId") || "",
          cwd: reqUrl.searchParams.get("cwd") || "",
          query: reqUrl.searchParams.get("query") || "",
          limit: limitRaw ? Number.parseInt(limitRaw, 10) : 200,
        });
        sendJson(res, 200, { ok: true, ...data });
        return;
      }

      if (method === "POST" && pathname === "/sessions") {
        const body = await readJsonBody(req);
        const session = await registry.createSession(sanitizeSessionOptions(body), {
          origin: auth.kind,
        });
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
            closed
              ? { ok: true, closed: true }
              : { ok: false, error: `Session not found: ${sessionId}` }
          );
          return;
        }

        if (sub === "usage" && method === "GET") {
          const data = await registry.runAction(sessionId, "get_usage", {});
          sendJson(res, 200, { ok: true, data });
          return;
        }

        if (sub && method === "POST") {
          const body = await readJsonBody(req);
          const action = sub === "draft" ? "set_draft" : sub.replaceAll("-", "_");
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
  };

  const handleUpgrade = (req, socket, head) => {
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
    if (
      !isAllowedTailscaleUser(
        req.headers.host,
        req.headers["tailscale-user-login"],
        allowedTailscaleUsers,
        { headers: req.headers }
      )
    ) {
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
    if (
      !isAllowedTailscaleUser(
        req.headers.host,
        req.headers["tailscale-user-login"],
        allowedTailscaleUsers,
        { headers: req.headers, authKind: auth.kind }
      )
    ) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const isMobileV2 =
      reqUrl.searchParams.get("client") === "mobile" && reqUrl.searchParams.get("v") === "2";

    const ws = handleWebSocketUpgrade(req, socket, head, {
      ...hostCheckOptions,
      enableDeflate: isMobileV2,
      deflateWindowBits: 12,
      deflateLevel: 3,
      pingIntervalMs: config.wsPingIntervalMs,
      authCheckIntervalMs: config.wsAuthCheckIntervalMs,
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
    ws.isMobileV2 = isMobileV2;
    if (isMobileV2) {
      ws.mobileSync = new MobileSyncBuffer(ws, registry);
      registry.registerMobileV2Client(ws);
    }

    clients.add(ws);
    ws.on("message", (text) => {
      void handleWsMessage(ws, text);
    });
    ws.on("close", () => {
      clients.delete(ws);
      ws.mobileSync?.dispose();
      registry.unsubscribeAll(ws);
    });
    ws.on("error", () => {
      clients.delete(ws);
      ws.mobileSync?.dispose();
      registry.unsubscribeAll(ws);
    });
    ws.sendJson({
      type: "hello",
      protocolVersion: isMobileV2 ? 2 : config.protocolVersion,
      daemonVersion: config.daemonVersion,
      pid: process.pid,
      reloadGeneration,
      harnesses: registry.listHarnesses(),
    });
  };

  const server = attachServer ? http.createServer(handleRequest) : null;
  if (server) {
    server.on("upgrade", handleUpgrade);
  }

  return {
    server,
    clients,
    handleRequest,
    handleUpgrade,
    closeAllClients(code = 1001, reason = "Daemon shutting down") {
      for (const client of clients) {
        client.close(code, reason);
      }
      clients.clear();
    },
    notifyReloadingAndCloseAll({
      reason = "Daemon reloaded",
      retryAfterMs = 150,
      generation = reloadGeneration,
    } = {}) {
      const notice = JSON.stringify({
        type: "reloading",
        reason,
        retryAfterMs,
        generation,
      });
      const snapshot = Array.from(clients);
      clients.clear();
      for (const client of snapshot) {
        try {
          if (!client.closed) {
            client.sendText(notice);
          }
        } catch {
          // Ignore send errors on closing socket.
        }
        try {
          client.close(1012, reason, { flush: true });
        } catch {
          // Ignore close errors.
        }
      }
    },
  };
}
