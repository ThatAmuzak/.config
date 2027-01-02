import fs from "node:fs";
import path from "node:path";
import { readClipboardAttachments } from "../clipboard.mjs";
import { emitFileEvent } from "../file-events.mjs";
import { renderMathBatch } from "../mathjax.mjs";
import { resolveLocalMediaFile } from "../media.mjs";
import { formatError } from "../protocol.mjs";
import { sanitizeSessionOptions } from "../registry.mjs";
import { listHerdrSpaces } from "../spaces.mjs";
import {
  resolveConversationsPayload,
  resolveFilesPayload,
  resolveModelsPayload,
  statLocalFiles,
} from "./discovery-helpers.mjs";
import {
  isRealPathAllowedInSession,
  isRealPathInside,
  normalizeForPathCompare,
  resolveFileCandidatePath,
} from "./file-http.mjs";

function isAbsoluteOrFileUrlOrHome(p) {
  return (
    path.isAbsolute(p) ||
    /^file:\/\/\/?/i.test(p) ||
    p === "~" ||
    p.startsWith("~/") ||
    p.startsWith("~\\")
  );
}

function resolveScopedBaseCwd(rawCwd, scopeEntries) {
  if (typeof rawCwd !== "string" || !rawCwd.trim()) return "";
  let realCwdCandidate;
  try {
    realCwdCandidate = fs.realpathSync(path.resolve(rawCwd.trim()));
  } catch {
    return "";
  }
  const normCandidate = normalizeForPathCompare(realCwdCandidate);
  for (const entry of scopeEntries) {
    if (!entry?.cwd) continue;
    let realEntryCwd;
    try {
      realEntryCwd = fs.realpathSync(entry.cwd);
    } catch {
      realEntryCwd = path.resolve(entry.cwd);
    }
    if (
      normalizeForPathCompare(realEntryCwd) === normCandidate ||
      isRealPathInside(realCwdCandidate, realEntryCwd)
    ) {
      return realCwdCandidate;
    }
  }
  return "";
}

function resolveScopedMediaFile({ rawPath, baseCwd, scopeEntries, cacheDir, appHome }) {
  const trimmed = rawPath.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed)) return null;
  if (!baseCwd && !isAbsoluteOrFileUrlOrHome(trimmed)) return null;

  const absCandidate = resolveFileCandidatePath(trimmed, baseCwd);
  if (!absCandidate) return null;

  let realTarget;
  try {
    realTarget = fs.realpathSync(absCandidate);
  } catch {
    return null;
  }

  let stat;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;

  let allowed = false;
  if (cacheDir) {
    try {
      const realCacheDir = fs.realpathSync(cacheDir);
      if (isRealPathInside(realTarget, realCacheDir)) {
        allowed = true;
      }
    } catch {
      // Ignore missing cacheDir.
    }
  }
  if (!allowed) {
    for (const entry of scopeEntries) {
      if (isRealPathAllowedInSession(realTarget, entry, { includeTextMedia: true })) {
        allowed = true;
        break;
      }
    }
  }
  if (!allowed) return null;

  return resolveLocalMediaFile({
    filePath: realTarget,
    cwd: baseCwd,
    cacheDir,
    appHome,
  });
}

const SESSION_ACTIONS = new Set([
  "prompt",
  "steer",
  "follow_up",
  "followUp",
  "message",
  "abort",
  "clear_queue",
  "set_model",
  "cycle_model",
  "get_models",
  "set_thinking_level",
  "cycle_thinking_level",
  "get_commands",
  "get_state",
  "get_stats",
  "get_usage",
  "respond_request",
  "switch_session",
  "new_session",
  "get_tree",
  "navigate_tree",
  "set_session_name",
  "set_space",
  "set_draft",
]);

export function createWsMessageHandler({ config, registry, isWsAuthStillValid, closeRevokedWs }) {
  return async function handleWsMessage(ws, raw) {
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
      if (SESSION_ACTIONS.has(type)) {
        const data = await registry.runAction(msg.sessionId, type, msg);
        reply({ ok: true, data });
        return;
      }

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
          reply({ ok: true, data: { workspaces: registry.listWorkspaces(msg.limit) } });
          return;

        case "list_spaces":
          reply({ ok: true, data: { spaces: await listHerdrSpaces(config) } });
          return;

        case "sync_init": {
          if (!ws.mobileSync) {
            reply({ ok: false, error: "sync_init requires mobile v2 connection" });
            return;
          }
          reply({
            ok: true,
            data: ws.mobileSync.syncInit({
              mode: msg.mode,
              focused: msg.focused,
              tail: msg.tail,
              syncLimit: msg.syncLimit,
              cursors: msg.cursors,
              forceFull: msg.forceFull === true,
            }),
          });
          return;
        }

        case "sync_mode": {
          if (!ws.mobileSync) {
            reply({ ok: false, error: "sync_mode requires mobile v2 connection" });
            return;
          }
          reply({
            ok: true,
            data: ws.mobileSync.setSyncMode({
              mode: msg.mode,
              focused: msg.focused,
              cursor: msg.cursor,
              forceTail: msg.forceTail === true,
              tail: msg.tail,
            }),
          });
          return;
        }

        case "hydrate_item": {
          const entry = registry.getSession(msg.sessionId);
          if (!entry) {
            reply({ ok: false, error: `Session not found: ${msg.sessionId}` });
            return;
          }
          entry.coalescer.flush();
          const detail = entry.timeline.getItemDetail(msg.itemId, msg.kind || "all");
          if (!detail) {
            reply({ ok: false, error: `Item not found: ${msg.itemId}` });
            return;
          }
          reply({ ok: true, data: detail });
          return;
        }

        case "load_older": {
          const entry = registry.getSession(msg.sessionId);
          if (!entry) {
            reply({ ok: false, error: `Session not found: ${msg.sessionId}` });
            return;
          }
          entry.coalescer.flush();
          const page = entry.timeline.getTimelinePage(
            msg.beforeItemId,
            Number.isInteger(msg.limit) ? msg.limit : 35,
            { mobile: true }
          );
          reply({ ok: true, data: page });
          return;
        }

        case "get_session_meta": {
          const entry = registry.getSession(msg.sessionId);
          if (!entry) {
            reply({ ok: false, error: `Session not found: ${msg.sessionId}` });
            return;
          }
          entry.coalescer.flush();
          reply({ ok: true, data: entry.timeline.getSessionMeta() });
          return;
        }

        case "subscribe_lobby":
          reply({ ok: true, data: registry.subscribeLobby(ws) });
          return;

        case "unsubscribe_lobby":
          registry.unsubscribeLobby(ws);
          reply({ ok: true, data: { unsubscribed: true } });
          return;

        case "list_models":
          reply({
            ok: true,
            data: resolveModelsPayload({
              registry,
              sessionId: msg.sessionId,
              includeStoreFallback: msg.includeStoreFallback !== false,
            }),
          });
          return;

        case "list_conversations":
          reply({
            ok: true,
            data: await resolveConversationsPayload({
              registry,
              config,
              sessionId: msg.sessionId,
              harness: msg.harness,
              cwd: msg.cwd,
              limit: msg.limit,
            }),
          });
          return;

        case "list_files":
          reply({
            ok: true,
            data: await resolveFilesPayload({
              registry,
              sessionId: msg.sessionId,
              cwd: msg.cwd,
              query: msg.query,
              limit: msg.limit,
            }),
          });
          return;

        case "create_session": {
          const safeOptions = sanitizeSessionOptions(msg.options ?? { ...msg, id: undefined });
          const session = await registry.createSession(safeOptions, {
            origin: ws.authScope,
          });
          if (ws.isMobileV2 && ws.mobileSync) {
            if (msg.subscribe !== false) {
              ws.mobileSync.trackedSessions.add(session.id);
              const entry = registry.getSession(session.id);
              const tail = entry?.timeline?.getTimelineTail(30, { mobile: true }) ?? {
                items: [],
                hasOlder: false,
                oldestId: null,
                total: 0,
              };
              reply({
                ok: true,
                data: {
                  session,
                  snapshot: {
                    mode: "full",
                    session,
                    timeline: tail.items,
                    seq: session.seq ?? 0,
                  },
                },
              });
            } else {
              reply({ ok: true, data: { session } });
            }
          } else if (msg.subscribe !== false) {
            const snapshot = registry.subscribe(session.id, ws);
            reply({ ok: true, data: { session, snapshot } });
          } else {
            reply({ ok: true, data: { session } });
          }
          return;
        }

        case "subscribe": {
          const sinceSeq = Number.isInteger(msg.sinceSeq) ? msg.sinceSeq : null;
          const snapshot = registry.subscribe(msg.sessionId, ws, sinceSeq, {
            deltaOnly: msg.deltaOnly === true,
          });
          if (!snapshot) {
            reply({ ok: false, error: `Session not found: ${msg.sessionId}` });
            return;
          }
          reply({ ok: true, data: snapshot });
          return;
        }

        case "unsubscribe":
          registry.unsubscribe(msg.sessionId, ws);
          reply({ ok: true, data: { sessionId: msg.sessionId } });
          return;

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

        case "resolve_request": {
          const data = await registry.runAction(msg.sessionId, "respond_request", msg);
          reply({ ok: true, data });
          return;
        }

        case "rename_session": {
          const data = await registry.runAction(msg.sessionId, "set_session_name", msg);
          reply({ ok: true, data });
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
          const rawPaths = Array.isArray(msg.paths) ? msg.paths.slice(0, 64) : [];
          const cwd = typeof msg.cwd === "string" ? msg.cwd : "";
          const isMobile = ws.authScope !== "desktop";
          let scopeEntries = null;
          let mobileBaseCwd = "";

          if (isMobile) {
            const requestedSessionId =
              typeof msg.sessionId === "string" && msg.sessionId.trim()
                ? msg.sessionId.trim()
                : "";
            if (requestedSessionId) {
              const entry = registry.getSession(requestedSessionId);
              if (!entry) {
                reply({ ok: false, error: `Session not found: ${requestedSessionId}` });
                return;
              }
              scopeEntries = [entry];
              mobileBaseCwd = resolveScopedBaseCwd(cwd, scopeEntries) || entry.cwd || "";
            } else {
              scopeEntries = Array.from(registry.sessions.values());
              mobileBaseCwd = resolveScopedBaseCwd(cwd, scopeEntries) || "";
            }
          }

          const items = {};
          for (const raw of rawPaths) {
            if (typeof raw !== "string" || !raw.trim()) continue;
            if (!isMobile) {
              items[raw] = resolveLocalMediaFile({
                filePath: raw,
                cwd,
                cacheDir: config.mediaCacheDir,
                appHome: config.appHome,
              });
              continue;
            }
            items[raw] = resolveScopedMediaFile({
              rawPath: raw,
              baseCwd: mobileBaseCwd,
              scopeEntries,
              cacheDir: config.mediaCacheDir,
              appHome: config.appHome,
            });
          }
          reply({ ok: true, data: { items } });
          return;
        }

        case "render_math": {
          if (ws.authScope !== "desktop") {
            reply({ ok: false, error: "Forbidden for mobile token" });
            return;
          }
          const items = renderMathBatch({
            items: msg.items,
            cacheDir: config.mediaCacheDir,
            appHome: config.appHome,
          });
          reply({ ok: true, data: { items } });
          return;
        }

        case "stat_files": {
          if (ws.authScope !== "desktop") {
            reply({ ok: false, error: "Forbidden for mobile token" });
            return;
          }
          reply({
            ok: true,
            data: { results: statLocalFiles({ paths: msg.paths, cwd: msg.cwd }) },
          });
          return;
        }

        default:
          reply({ ok: false, error: `Unknown message type: ${String(type)}` });
      }
    } catch (err) {
      reply({ ok: false, error: formatError(err) });
    }
  };
}
