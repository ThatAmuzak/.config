import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DeltaCoalescer } from "./coalescer.mjs";
import {
  clampConversationLimit,
  listRecentWorkspaces,
  readModelsStoreFallback,
} from "./discovery.mjs";
import { emitFileEvent } from "./file-events.mjs";
import { expandAttachmentsForPrompt } from "./clipboard.mjs";
import { isNativeConversationHarness, isSelfProviderHarness } from "./harness-meta.mjs";
import { makeEvent } from "./protocol.mjs";
import { buildSessionUsageSummary } from "./quota.mjs";
import { ensureHerdrSpace } from "./spaces.mjs";
import { SessionTimeline } from "./timeline.mjs";

const ALLOWED_SESSION_OPTIONS = new Set([
  "id",
  "harness",
  "cwd",
  "terminalId",
  "name",
  "provider",
  "model",
  "thinkingLevel",
  "thinking",
  "effort",
  "mode",
  "skipPermissions",
  "conversationId",
  "sessionPath",
  "sessionFile",
  "resume",
  "continue",
  "noSession",
  "tools",
  "appendSystemPrompt",
  "systemPrompt",
  "isSubagent",
  "parent",
  "space",
  "spaceName",
  "paneId",
  "template",
]);

const AUTO_TITLE_MAX_LEN = 48;
const MAX_DRAFT_CHARS = 256 * 1024;
const SPACE_NAME_START_WAIT_MS = 500;
const SPACE_CREATE_START_WAIT_MS = 3500;

export function normalizeSessionCwd(rawCwd, homeDir = os.homedir()) {
  if (typeof rawCwd !== "string") return undefined;
  let trimmed = rawCwd.trim();
  if (!trimmed) return undefined;
  if (process.platform === "win32") {
    const winDrive = /^\/([A-Za-z]:[\\/].*)$/.exec(trimmed);
    if (winDrive) trimmed = winDrive[1];
  }
  const baseHome = path.resolve(homeDir || os.homedir());
  if (trimmed === "~") {
    return baseHome;
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(baseHome, trimmed.slice(2));
  }
  if (path.isAbsolute(trimmed)) {
    return path.resolve(trimmed);
  }
  return path.resolve(baseHome, trimmed);
}

export function deriveTitleFromPrompt(rawText, maxLen = AUTO_TITLE_MAX_LEN) {
  let text = String(rawText ?? "").replace(/\r\n/g, "\n").trim();
  if (!text) return "";

  const hcWrap = /^<hc\b[^>]*>([\s\S]*?)<\/hc>$/i.exec(text);
  if (hcWrap) {
    text = hcWrap[1].trim();
  }

  const expandedSkill = /^<skill\s+name="([^"]+)"[^>]*>[\s\S]*?<\/skill>(?:\s*([\s\S]*))?$/i.exec(text);
  if (expandedSkill) {
    text = (expandedSkill[2] || "").trim() || expandedSkill[1].trim();
  }

  const skillCmd = /^\/skill:([^\s]+)(?:\s+([\s\S]*))?$/i.exec(text);
  if (skillCmd) {
    text = (skillCmd[2] || "").trim() || skillCmd[1].trim();
  }

  text = text.replace(/\[Attached [^\]]+\]/gi, " ");

  const firstMeaningfulLine =
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("```")) || "";

  let cleaned = firstMeaningfulLine
    .replace(/^#+\s+/, "")
    .replace(/^[-*•>]+\s+/, "")
    .replace(/\s+/g, " ")
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim();

  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;

  const limit = Math.max(8, maxLen - 1);
  let cut = cleaned.slice(0, limit);
  const lastSpace = cut.lastIndexOf(" ");
  if (lastSpace >= Math.floor(limit * 0.5)) {
    cut = cut.slice(0, lastSpace);
  }
  cut = cut.replace(/[,;:.!?\-–—/\s]+$/, "").trim();
  return cut ? `${cut}…` : `${cleaned.slice(0, limit).trim()}…`;
}

function normalizeTools(value) {
  if (Array.isArray(value)) {
    return value.map((t) => String(t).trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
  }
  return undefined;
}

function sanitizeTagAttr(value) {
  return String(value ?? "")
    .replace(/["'\r\n<>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatIncomingMessage(payload = {}) {
  const text = String(payload.text ?? payload.message ?? "");
  const from = typeof payload.from === "string" ? sanitizeTagAttr(payload.from) : "";
  const fromName = typeof payload.fromName === "string" ? sanitizeTagAttr(payload.fromName) : "";
  if (!from && !fromName) return text;
  const label = fromName ? `${from || "unknown"} ${fromName}` : from;
  return `<hc from="${label}">${text}</hc>`;
}

export function sanitizeSessionOptions(raw = {}) {
  const clean = {};
  if (!raw || typeof raw !== "object") return clean;
  for (const key of ALLOWED_SESSION_OPTIONS) {
    if (raw[key] === undefined) continue;
    if (key === "isSubagent") {
      clean.isSubagent = Boolean(raw.isSubagent);
    } else if (key === "skipPermissions") {
      if (typeof raw.skipPermissions === "boolean") {
        clean.skipPermissions = raw.skipPermissions;
      } else if (typeof raw.skipPermissions === "string") {
        const lower = raw.skipPermissions.trim().toLowerCase();
        if (lower === "true") clean.skipPermissions = true;
        else if (lower === "false") clean.skipPermissions = false;
      }
    } else if (key === "cwd") {
      const normalizedCwd = normalizeSessionCwd(raw.cwd);
      if (normalizedCwd) clean.cwd = normalizedCwd;
    } else if (key === "tools") {
      const normalized = normalizeTools(raw.tools);
      if (normalized && normalized.length > 0) clean.tools = normalized;
    } else if (
      key === "parent" ||
      key === "space" ||
      key === "spaceName" ||
      key === "paneId" ||
      key === "template"
    ) {
      if (typeof raw[key] === "string" && raw[key].trim()) clean[key] = raw[key].trim();
    } else {
      clean[key] = raw[key];
    }
  }
  return clean;
}

export class SessionRegistry {
  constructor(config) {
    this.config = config;
    this.adapters = new Map();
    this.sessions = new Map();
    this.modelsByHarness = new Map();
    this.lobbySubscribers = new Set();
    this.mobileV2Clients = new Set();
  }

  registerMobileV2Client(client) {
    this.mobileV2Clients.add(client);
  }

  unregisterMobileV2Client(client) {
    this.mobileV2Clients.delete(client);
  }

  registerAdapter(harness, factory) {
    this.adapters.set(harness, factory);
  }

  listHarnesses() {
    return Array.from(this.adapters.keys());
  }

  listSessions() {
    return Array.from(this.sessions.values()).map((entry) => entry.timeline.getSummary());
  }

  listWorkspaces(limit = 50) {
    return listRecentWorkspaces({
      piDir: this.config.piDir,
      sessions: this.listSessions(),
      limit,
    });
  }

  subscribeLobby(client) {
    this.lobbySubscribers.add(client);
    return { sessions: this.listSessions() };
  }

  unsubscribeLobby(client) {
    this.lobbySubscribers.delete(client);
  }

  broadcastLobby(event) {
    if (this.lobbySubscribers.size === 0) return;
    const payload = JSON.stringify({ type: "lobby_event", event });
    for (const client of this.lobbySubscribers) {
      if (client.closed) {
        this.lobbySubscribers.delete(client);
        continue;
      }
      const ok = client.sendText(payload);
      if (!ok) {
        this.lobbySubscribers.delete(client);
      }
    }
  }

  recordHarnessModels(harness, models) {
    if (!harness || !Array.isArray(models) || models.length === 0) return;
    const normalized = models
      .filter((m) => m && typeof m.id === "string" && m.id.trim())
      .map((m) => {
        const provider = m.provider || (isSelfProviderHarness(harness) ? harness : null);
        const ref = m.ref || (provider ? `${provider}/${m.id}` : m.id);
        return { ...m, provider, ref, harness };
      });
    if (normalized.length > 0) {
      this.modelsByHarness.set(harness, normalized);
    }
  }

  listAllModels(options = {}) {
    const { includeStoreFallback = true } = options;
    const seen = new Set();
    const out = [];
    const addModel = (m, harness) => {
      if (!m || typeof m.id !== "string" || !m.id.trim()) return;
      const provider = m.provider || (isSelfProviderHarness(harness) ? harness : null);
      const ref = m.ref || (provider ? `${provider}/${m.id}` : m.id);
      const key = `${harness}:${ref}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ ...m, provider, ref, harness });
    };

    for (const entry of this.sessions.values()) {
      for (const m of entry.timeline.meta.availableModels || []) {
        addModel(m, entry.harness);
      }
    }
    for (const [harness, list] of this.modelsByHarness.entries()) {
      for (const m of list) addModel(m, harness);
    }
    if (includeStoreFallback && !this.modelsByHarness.has("pi")) {
      const piModels = readModelsStoreFallback(this.config.piDir);
      for (const m of piModels) addModel(m, "pi");
    }
    return out;
  }

  getSession(sessionId) {
    return this.sessions.get(sessionId) ?? null;
  }

  getSnapshot(sessionId, sinceSeq = null, options = {}) {
    const entry = this.sessions.get(sessionId);
    if (!entry) return null;
    entry.coalescer.flush();
    return entry.timeline.getSnapshot(sinceSeq, options);
  }

  getBusySessionCount() {
    let count = 0;
    for (const entry of this.sessions.values()) {
      if (entry.closing) continue;
      if (
        entry.timeline.meta.streaming ||
        (Array.isArray(entry.timeline.meta.pendingRequests) &&
          entry.timeline.meta.pendingRequests.length > 0)
      ) {
        count += 1;
      }
    }
    return count;
  }

  isSessionBusy(entry, callerSessionId = null) {
    if (!entry || entry.closing) return false;
    if (callerSessionId && entry.id === callerSessionId) return true;
    if (entry.timeline.meta.streaming) return true;
    if (
      Array.isArray(entry.timeline.meta.pendingRequests) &&
      entry.timeline.meta.pendingRequests.length > 0
    ) {
      return true;
    }
    return false;
  }

  exportSessionCheckpoint(entry, { includeEventLog = false } = {}) {
    entry.coalescer?.flush?.();
    return {
      id: entry.id,
      harness: entry.harness,
      cwd: entry.cwd,
      terminalId: entry.terminalId || "",
      origin: entry.timeline?.meta?.origin ?? null,
      options: entry.options ? structuredClone(entry.options) : {},
      timeline: entry.timeline.exportState({ includeEventLog }),
      deferredMessages: Array.isArray(entry.deferredMessages)
        ? structuredClone(entry.deferredMessages)
        : [],
      autoTitled: Boolean(entry.autoTitled),
    };
  }

  exportAllCheckpoints({ includeEventLog = false } = {}) {
    const entries = Array.from(this.sessions.values()).filter((e) => !e.closing);
    // Order parents before children so parent lookups resolve cleanly on restore.
    entries.sort((a, b) => {
      const aSub = a.timeline?.meta?.isSubagent ? 1 : 0;
      const bSub = b.timeline?.meta?.isSubagent ? 1 : 0;
      if (aSub !== bSub) return aSub - bSub;
      return (a.timeline?.meta?.createdAt ?? 0) - (b.timeline?.meta?.createdAt ?? 0);
    });
    return entries.map((entry) => this.exportSessionCheckpoint(entry, { includeEventLog }));
  }

  buildResumeOptions(checkpoint, { allowResumePointer = true } = {}) {
    const meta = checkpoint?.timeline?.meta || {};
    const base = sanitizeSessionOptions(checkpoint?.options || {});
    delete base.id;
    delete base.continue;
    delete base.resume;
    delete base.sessionPath;
    delete base.sessionFile;
    delete base.conversationId;

    const harness = checkpoint.harness || base.harness || "pi";
    const out = {
      ...base,
      harness,
      cwd: normalizeSessionCwd(checkpoint.cwd || meta.cwd || base.cwd) || path.resolve(process.cwd()),
    };

    const termId = checkpoint.terminalId || meta.terminalId || base.terminalId;
    if (termId) out.terminalId = termId;
    if (meta.sessionName) out.name = meta.sessionName;
    if (meta.space) out.space = meta.space;
    if (meta.spaceName) out.spaceName = meta.spaceName;
    if (meta.paneId) out.paneId = meta.paneId;
    if (meta.isSubagent) out.isSubagent = true;
    if (meta.parent) out.parent = meta.parent;
    if (meta.template) out.template = meta.template;

    if (meta.model) {
      if (typeof meta.model === "string") {
        out.model = meta.model;
      } else if (typeof meta.model === "object") {
        if (meta.model.provider) out.provider = meta.model.provider;
        if (harness === "opencode" && meta.model.ref) {
          out.model = meta.model.ref;
        } else if (meta.model.id) {
          out.model = meta.model.id;
        } else if (meta.model.ref) {
          out.model = meta.model.ref;
        }
      }
    }
    if (meta.thinkingLevel) {
      out.thinkingLevel = meta.thinkingLevel;
      if (isNativeConversationHarness(harness)) {
        out.effort = meta.thinkingLevel;
      }
    }

    if (allowResumePointer && base.noSession !== true) {
      if (harness === "pi") {
        const sf = typeof meta.sessionFile === "string" ? meta.sessionFile.trim() : "";
        if (sf && fs.existsSync(sf)) {
          out.sessionFile = sf;
        }
      } else if (isNativeConversationHarness(harness)) {
        const nativeId = typeof meta.nativeSessionId === "string" ? meta.nativeSessionId.trim() : "";
        if (nativeId) {
          out.conversationId = nativeId;
        }
      }
    }

    return out;
  }

  #buildSessionEntry({
    id,
    harness,
    cwd,
    terminalId = "",
    timeline,
    options = {},
    internal = {},
    deferredMessages = [],
    autoTitled = false,
    readyForLobby = false,
    pendingAdapterRecycle = false,
  }) {
    const subscribers = new Set();

    const broadcast = (message) => {
      const payload = JSON.stringify(message);
      for (const client of subscribers) {
        if (client.closed) {
          subscribers.delete(client);
          continue;
        }
        const ok = client.sendText(payload);
        if (!ok) {
          subscribers.delete(client);
        }
      }
    };

    const emitDeferredQueueUpdate = () => {
      if (timeline.meta.capabilities?.supportsFollowUp || timeline.meta.capabilities?.supportsSteer) {
        return;
      }
      onAdapterEvent({
        type: "queue_update",
        steering: entry.deferredMessages
          .filter((m) => m.deliverAs === "steer")
          .map((m) => m.text),
        followUp: entry.deferredMessages
          .filter((m) => m.deliverAs !== "steer")
          .map((m) => m.text),
      });
    };

    const modelKey = (m) => {
      if (!m) return "";
      if (typeof m === "string") return m;
      return String(m.ref || m.id || "");
    };

    const maybeAutoTitle = async () => {
      if (
        entry.closing ||
        entry.autoTitled ||
        entry.autoTitleInFlight ||
        timeline.meta.isSubagent ||
        timeline.meta.sessionName ||
        !entry.adapter
      ) {
        return;
      }
      entry.autoTitleInFlight = true;
      try {
        let resolvedTitle = null;

        // 1. Try querying the backend for a server/extension-generated title.
        const nativeId = timeline.meta.nativeSessionId;
        if (nativeId && typeof entry.adapter.listConversations === "function") {
          try {
            const list = await entry.adapter.listConversations(entry.cwd, 20);
            if (Array.isArray(list)) {
              const matched = list.find(
                (c) => c && (c.sessionId === nativeId || c.id === nativeId)
              );
              if (matched && matched.hasTitle !== false && typeof matched.title === "string") {
                const candidate = matched.title.trim();
                if (
                  candidate &&
                  candidate !== nativeId &&
                  candidate !== nativeId.slice(0, 12)
                ) {
                  resolvedTitle = candidate;
                }
              }
            }
          } catch {
            // Non-fatal: fall through to prompt-derived fallback.
          }
        } else if (typeof entry.adapter.getState === "function") {
          try {
            const st = await entry.adapter.getState();
            if (typeof st?.sessionName === "string" && st.sessionName.trim()) {
              resolvedTitle = st.sessionName.trim();
            }
          } catch {
            // Non-fatal: fall through to prompt-derived fallback.
          }
        }

        if (entry.closing || timeline.meta.sessionName) return;

        if (resolvedTitle) {
          entry.autoTitled = true;
          if (entry.adapter && "sessionName" in entry.adapter && !entry.adapter.sessionName) {
            entry.adapter.sessionName = resolvedTitle;
          }
          onAdapterEvent({ type: "state_update", sessionName: resolvedTitle });
          coalescer.flush();
          return;
        }

        // 2. Fallback: derive a concise readable title from the first user prompt.
        const firstUser = timeline.items.find(
          (it) => it && it.role === "user" && typeof it.text === "string" && it.text.trim().length > 0
        );
        const derived = firstUser ? deriveTitleFromPrompt(firstUser.text) : "";
        if (!derived || entry.closing || timeline.meta.sessionName) return;

        entry.autoTitled = true;
        if (entry.harness === "pi" && typeof entry.adapter.setSessionName === "function") {
          try {
            await entry.adapter.setSessionName(derived);
            coalescer.flush();
          } catch {
            // Fall through to emitting state_update directly.
          }
        }
        if (!entry.closing && !timeline.meta.sessionName) {
          if (entry.adapter && "sessionName" in entry.adapter && !entry.adapter.sessionName) {
            entry.adapter.sessionName = derived;
          }
          onAdapterEvent({ type: "state_update", sessionName: derived });
          coalescer.flush();
        }
      } finally {
        entry.autoTitleInFlight = false;
      }
    };

    const emitCanonical = (rawEvent) => {
      const prevStatus = timeline.meta.status;
      const prevName = timeline.meta.sessionName;
      const prevModel = modelKey(timeline.meta.model);
      const prevSpace = timeline.meta.space;
      const prevSpaceName = timeline.meta.spaceName;

      const prevDraftRev = Number.isInteger(timeline.meta.draftRev) ? timeline.meta.draftRev : 0;
      if (rawEvent.type === "session_reset") {
        entry.autoTitled = false;
      }

      const sequenced = timeline.apply(rawEvent);
      if (Array.isArray(rawEvent.availableModels) && rawEvent.availableModels.length > 0) {
        this.recordHarnessModels(harness, rawEvent.availableModels);
      }
      broadcast({ type: "event", event: sequenced });
      if (this.mobileV2Clients.size > 0) {
        for (const client of this.mobileV2Clients) {
          if (client.closed) {
            this.mobileV2Clients.delete(client);
            continue;
          }
          client.mobileSync?.pushEvent(id, sequenced, timeline);
        }
      }
      if (
        !entry.closing &&
        (timeline.meta.draftRev ?? 0) > prevDraftRev &&
        timeline.meta.draftState?.reason === "reset"
      ) {
        this.#broadcastDraftUpdate(entry, timeline.meta.draftState);
      }

      if (entry.readyForLobby && !entry.closing) {
        const ts = sequenced.ts ?? Date.now();
        if (rawEvent.type === "approval_request" || rawEvent.type === "user_input_request") {
          const request =
            timeline.meta.pendingRequests.find((r) => r.requestId === rawEvent.requestId) || {
              requestId: rawEvent.requestId,
              kind: rawEvent.type,
              method: rawEvent.method,
              title: rawEvent.title ?? "",
              message: rawEvent.message ?? "",
              options: rawEvent.options ?? undefined,
              ts,
            };
          this.broadcastLobby({
            kind: "approval_pending",
            ts,
            session: timeline.getSummary(),
            request,
          });
        } else if (rawEvent.type === "turn_completed") {
          this.broadcastLobby({
            kind: "turn_completed",
            ts,
            session: timeline.getSummary(),
          });
        } else if (rawEvent.type === "error" && rawEvent.fatal) {
          this.broadcastLobby({
            kind: "error",
            ts,
            session: timeline.getSummary(),
            error: rawEvent.message || rawEvent.error || "Unknown error",
          });
        } else if (rawEvent.type === "session_closed") {
          this.broadcastLobby({
            kind: "session_closed",
            ts,
            session: timeline.getSummary(),
          });
        } else {
          const statusChanged = timeline.meta.status !== prevStatus;
          const nameChanged = timeline.meta.sessionName !== prevName;
          const spaceChanged =
            timeline.meta.space !== prevSpace || timeline.meta.spaceName !== prevSpaceName;
          const modelChanged =
            (rawEvent.type === "session_ready" ||
              rawEvent.type === "state_update" ||
              rawEvent.type === "session_reset") &&
            modelKey(timeline.meta.model) !== prevModel;
          if (
            statusChanged ||
            rawEvent.type === "request_resolved" ||
            nameChanged ||
            spaceChanged ||
            modelChanged
          ) {
            this.broadcastLobby({
              kind: "session_updated",
              ts,
              session: timeline.getSummary(),
            });
          }
        }
      }

      if (
        rawEvent.type === "turn_completed" &&
        !rawEvent.aborted &&
        !rawEvent.error &&
        !entry.closing &&
        !timeline.meta.isSubagent &&
        !timeline.meta.sessionName &&
        !entry.autoTitled &&
        !entry.autoTitleInFlight
      ) {
        setImmediate(() => {
          void maybeAutoTitle();
        });
      }

      if (rawEvent.type === "session_closed" || (rawEvent.type === "error" && rawEvent.fatal)) {
        if (entry.deferredMessages.length > 0) {
          entry.deferredMessages.length = 0;
          emitDeferredQueueUpdate();
        }
      }
      if (
        rawEvent.type === "turn_completed" &&
        !rawEvent.aborted &&
        !rawEvent.error &&
        !entry.closing &&
        !timeline.meta.streaming &&
        entry.deferredMessages.length > 0
      ) {
        const next = entry.deferredMessages.shift();
        emitDeferredQueueUpdate();
        setImmediate(() => {
          if (entry.closing || timeline.meta.streaming || !entry.adapter) {
            entry.deferredMessages.unshift(next);
            emitDeferredQueueUpdate();
            return;
          }
          void entry.adapter.prompt(next.text, { images: next.images }).catch((err) => {
            onAdapterEvent({
              type: "error",
              source: "daemon",
              fatal: false,
              message: `Failed to dispatch queued message: ${err instanceof Error ? err.message : String(err)}`,
            });
          });
        });
      } else if (
        rawEvent.type === "turn_completed" &&
        entry.pendingAdapterRecycle &&
        !entry.closing &&
        !timeline.meta.streaming &&
        timeline.meta.pendingRequests.length === 0 &&
        entry.deferredMessages.length === 0
      ) {
        entry.pendingAdapterRecycle = false;
        const timer = setTimeout(() => {
          void this.recycleSessionAdapter(id);
        }, 150);
        if (typeof timer.unref === "function") timer.unref();
      }
    };

    const coalescer = new DeltaCoalescer(this.config.coalesceMs, emitCanonical);

    const onAdapterEvent = (rawEvent) => {
      coalescer.push(makeEvent(id, rawEvent.type, rawEvent));
    };

    const onFileEdited = ({ path: rawPath, cwd: editCwd }) => {
      try {
        emitFileEvent({
          fileEventsPath: this.config.fileEventsPath,
          terminal: terminalId,
          sessionId: id,
          space: timeline.meta.space || "",
          rawPath,
          cwd: editCwd || cwd,
        });
      } catch {
        // Non-fatal: never disrupt active session execution.
      }
    };

    const entry = {
      id,
      harness,
      cwd,
      terminalId,
      options: { ...options },
      internal,
      adapter: null,
      adapterHooks: null,
      timeline,
      coalescer,
      subscribers,
      deferredMessages: Array.isArray(deferredMessages) ? deferredMessages : [],
      broadcast,
      emitDeferredQueueUpdate,
      onAdapterEvent,
      onFileEdited,
      closing: false,
      readyForLobby: Boolean(readyForLobby),
      autoTitled: Boolean(autoTitled || timeline.meta.sessionName),
      autoTitleInFlight: false,
      restorePromise: null,
      restoreError: null,
      pendingAdapterRecycle: Boolean(pendingAdapterRecycle),
    };

    return entry;
  }

  #createBoundAdapter(entry, options, { restoring = false } = {}) {
    const factory = this.adapters.get(entry.harness);
    if (!factory) {
      throw new Error(`Unsupported harness: ${entry.harness}`);
    }
    let firstReadyPending = Boolean(restoring);
    const adapterHooks = {
      onEvent: (rawEvent) => {
        if (firstReadyPending && rawEvent?.type === "session_ready") {
          firstReadyPending = false;
          entry.onAdapterEvent({ ...rawEvent, _restoring: true });
          return;
        }
        entry.onAdapterEvent(rawEvent);
      },
      onFileEdited: (info) => entry.onFileEdited(info),
    };
    const adapter = factory({
      id: entry.id,
      cwd: entry.cwd,
      terminalId: entry.terminalId,
      config: this.config,
      options,
      internal: entry.internal || {},
      onEvent: (ev) => adapterHooks.onEvent(ev),
      onFileEdited: (info) => adapterHooks.onFileEdited(info),
    });
    return { adapter, adapterHooks };
  }

  // internal is strictly for in-process adapter dependency injection (e.g., tests).
  // Never pass network payload fields into internal.
  async createSession(rawOptions = {}, internal = {}) {
    const options = sanitizeSessionOptions(rawOptions);
    const harness = options.harness || "pi";
    const factory = this.adapters.get(harness);
    if (!factory) {
      throw new Error(`Unsupported harness: ${harness}`);
    }

    const id = options.id || `sess_${crypto.randomBytes(6).toString("hex")}`;
    if (this.sessions.has(id)) {
      throw new Error(`Session already exists: ${id}`);
    }

    const cwd = normalizeSessionCwd(options.cwd) || path.resolve(process.cwd());
    const terminalId = typeof options.terminalId === "string" ? options.terminalId.trim() : "";
    const initialSpace = options.space || null;
    const initialSpaceName = options.spaceName || null;
    const origin =
      typeof internal.origin === "string" && internal.origin.trim()
        ? internal.origin.trim()
        : null;
    const timeline = new SessionTimeline({
      id,
      harness,
      cwd,
      terminalId,
      name: options.name || "",
      isSubagent: Boolean(options.isSubagent),
      parent: options.parent || null,
      space: initialSpace,
      spaceName: initialSpaceName,
      paneId: options.paneId || null,
      origin,
      template: options.template || null,
    });

    const spaceLookup =
      (initialSpace && !initialSpaceName) || (!initialSpace && initialSpaceName)
        ? ensureHerdrSpace({
            space: initialSpace,
            spaceName: initialSpaceName,
            folder: cwd,
            config: this.config,
          }).catch(() => ({ space: initialSpace, spaceName: initialSpaceName, created: false }))
        : null;

    const entry = this.#buildSessionEntry({
      id,
      harness,
      cwd,
      terminalId,
      timeline,
      options,
      internal,
      readyForLobby: false,
    });
    const { adapter, adapterHooks } = this.#createBoundAdapter(entry, options, { restoring: false });
    entry.adapter = adapter;
    entry.adapterHooks = adapterHooks;

    this.sessions.set(id, entry);

    try {
      await adapter.start();
      entry.coalescer.flush();
      if (
        spaceLookup &&
        timeline.meta.space === initialSpace &&
        timeline.meta.spaceName === initialSpaceName
      ) {
        const waitMs =
          !initialSpace && initialSpaceName
            ? Number.isFinite(this.config.herdrSpaceCreateWaitMs) && this.config.herdrSpaceCreateWaitMs > 0
              ? this.config.herdrSpaceCreateWaitMs
              : SPACE_CREATE_START_WAIT_MS
            : SPACE_NAME_START_WAIT_MS;
        let timer = null;
        const resolved = await Promise.race([
          spaceLookup,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(undefined), waitMs);
            if (typeof timer.unref === "function") timer.unref();
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (resolved && typeof resolved === "object") {
          if (resolved.space) timeline.meta.space = resolved.space;
          if (resolved.spaceName) timeline.meta.spaceName = resolved.spaceName;
        } else if (resolved === undefined) {
          void spaceLookup.then((late) => {
            if (
              entry.closing ||
              !late ||
              typeof late !== "object" ||
              timeline.meta.space !== initialSpace ||
              timeline.meta.spaceName !== initialSpaceName
            ) {
              return;
            }
            const patch = {};
            if (late.space && late.space !== timeline.meta.space) patch.space = late.space;
            if (late.spaceName && late.spaceName !== timeline.meta.spaceName) {
              patch.spaceName = late.spaceName;
            }
            if (Object.keys(patch).length > 0) {
              entry.onAdapterEvent({ type: "state_update", ...patch });
              entry.coalescer.flush();
            }
          });
        }
      }
      entry.readyForLobby = true;
      const summary = entry.timeline.getSummary();
      this.broadcastLobby({
        kind: "session_created",
        ts: Date.now(),
        session: summary,
      });
      if (this.mobileV2Clients.size > 0) {
        for (const client of this.mobileV2Clients) {
          if (client.closed) {
            this.mobileV2Clients.delete(client);
            continue;
          }
          client.mobileSync?.pushLobbyEvent("session_created", summary);
        }
      }
      return summary;
    } catch (err) {
      entry.coalescer.dispose();
      this.sessions.delete(id);
      try {
        await adapter.close();
      } catch {
        // Ignore cleanup failure after failed start.
      }
      throw err;
    }
  }

  adoptLiveSession(oldEntry, { scheduleRecycleOnIdle = false } = {}) {
    if (!oldEntry || oldEntry.closing || this.sessions.has(oldEntry.id)) return null;
    oldEntry.coalescer?.flush?.();
    oldEntry.coalescer?.dispose?.();
    oldEntry.subscribers?.clear?.();

    const exported = oldEntry.timeline.exportState({ includeEventLog: true });
    const meta = exported.meta || {};
    const timeline = new SessionTimeline({
      id: oldEntry.id,
      harness: oldEntry.harness,
      cwd: oldEntry.cwd,
      terminalId: oldEntry.terminalId || "",
      name: meta.sessionName || "",
      isSubagent: Boolean(meta.isSubagent),
      parent: meta.parent || null,
      space: meta.space || null,
      spaceName: meta.spaceName || null,
      paneId: meta.paneId || null,
      origin: meta.origin || null,
      template: meta.template || null,
    });
    timeline.restoreState(exported);

    const entry = this.#buildSessionEntry({
      id: oldEntry.id,
      harness: oldEntry.harness,
      cwd: oldEntry.cwd,
      terminalId: oldEntry.terminalId || "",
      timeline,
      options: oldEntry.options || {},
      internal: oldEntry.internal || {},
      deferredMessages: Array.isArray(oldEntry.deferredMessages) ? [...oldEntry.deferredMessages] : [],
      autoTitled: Boolean(oldEntry.autoTitled),
      readyForLobby: true,
      pendingAdapterRecycle: Boolean(scheduleRecycleOnIdle),
    });

    entry.adapter = oldEntry.adapter;
    entry.adapterHooks = oldEntry.adapterHooks || null;
    if (entry.adapterHooks) {
      entry.adapterHooks.onEvent = entry.onAdapterEvent;
      entry.adapterHooks.onFileEdited = entry.onFileEdited;
    }
    if (entry.adapter) {
      entry.adapter.onEvent = entry.onAdapterEvent;
      entry.adapter.onFileEdited = entry.onFileEdited;
      if ("config" in entry.adapter) entry.adapter.config = this.config;
    }

    this.sessions.set(entry.id, entry);
    return entry;
  }

  restoreSessionFromCheckpoint(checkpoint, { closeOldAdapter = null, internal = {} } = {}) {
    if (!checkpoint?.id || this.sessions.has(checkpoint.id)) return null;
    const harness = checkpoint.harness || checkpoint.options?.harness || "pi";
    if (!this.adapters.has(harness)) return null;

    const meta = checkpoint.timeline?.meta || {};
    const cwd = normalizeSessionCwd(checkpoint.cwd || meta.cwd) || path.resolve(process.cwd());
    const terminalId = typeof checkpoint.terminalId === "string" ? checkpoint.terminalId.trim() : "";

    const timeline = new SessionTimeline({
      id: checkpoint.id,
      harness,
      cwd,
      terminalId,
      name: meta.sessionName || "",
      isSubagent: Boolean(meta.isSubagent),
      parent: meta.parent || null,
      space: meta.space || null,
      spaceName: meta.spaceName || null,
      paneId: meta.paneId || null,
      origin: checkpoint.origin ?? meta.origin ?? null,
      template: meta.template || null,
    });
    if (checkpoint.timeline) {
      timeline.restoreState(checkpoint.timeline);
    }
    // Restored sessions are idle until an explicit new turn starts.
    timeline.meta.streaming = false;
    timeline.meta.compacting = false;
    timeline.meta.pendingRequests = [];
    if (timeline.meta.status === "working" || timeline.meta.status === "starting" || timeline.meta.status === "blocked") {
      timeline.meta.status = "idle";
    }

    const entry = this.#buildSessionEntry({
      id: checkpoint.id,
      harness,
      cwd,
      terminalId,
      timeline,
      options: checkpoint.options || {},
      internal,
      deferredMessages: Array.isArray(checkpoint.deferredMessages)
        ? structuredClone(checkpoint.deferredMessages)
        : [],
      autoTitled: Boolean(checkpoint.autoTitled),
      readyForLobby: true,
    });

    this.sessions.set(entry.id, entry);

    const startRestoredAdapter = async () => {
      try {
        if (typeof closeOldAdapter === "function") {
          try {
            await closeOldAdapter();
          } catch {
            // Ignore close error on superseded adapter.
          }
        }
        if (entry.closing) return { ok: false, cancelled: true };

        const resumeOpts = this.buildResumeOptions(checkpoint, { allowResumePointer: true });
        const hadResumePointer = Boolean(resumeOpts.sessionFile || resumeOpts.conversationId);
        let bound = this.#createBoundAdapter(entry, resumeOpts, { restoring: true });
        try {
          await bound.adapter.start();
        } catch (err) {
          try {
            await bound.adapter.close();
          } catch {
            // Ignore cleanup failure after failed resume.
          }
          const turnCount = Number(meta.turnCount) || 0;
          if (!hadResumePointer || turnCount > 0 || entry.closing) {
            throw err;
          }
          // 0-turn sessions may not have been persisted by ACP/pi yet; start clean with same options.
          const freshOpts = this.buildResumeOptions(checkpoint, { allowResumePointer: false });
          bound = this.#createBoundAdapter(entry, freshOpts, { restoring: true });
          await bound.adapter.start();
        }

        if (entry.closing) {
          try {
            await bound.adapter.close();
          } catch {
            // Ignore close error.
          }
          return { ok: false, cancelled: true };
        }

        entry.adapter = bound.adapter;
        entry.adapterHooks = bound.adapterHooks;
        entry.restoreError = null;
        entry.coalescer.flush();
        return { ok: true, id: entry.id };
      } catch (err) {
        entry.restoreError = err instanceof Error ? err : new Error(String(err));
        if (!entry.closing) {
          entry.onAdapterEvent({
            type: "notice",
            level: "warning",
            source: "daemon",
            message: `Session reload failed to reattach backend: ${entry.restoreError.message}`,
          });
          entry.coalescer.flush();
        }
        return { ok: false, id: entry.id, error: entry.restoreError.message };
      } finally {
        entry.restorePromise = null;
      }
    };

    entry.restorePromise = startRestoredAdapter();
    return entry;
  }

  async recycleSessionAdapter(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.closing || entry.restorePromise) return false;
    if (
      entry.timeline.meta.streaming ||
      entry.timeline.meta.pendingRequests.length > 0 ||
      entry.deferredMessages.length > 0 ||
      entry.options?.noSession === true
    ) {
      return false;
    }

    const oldAdapter = entry.adapter;
    const oldHooks = entry.adapterHooks;
    const checkpoint = this.exportSessionCheckpoint(entry, { includeEventLog: true });
    entry.adapter = null;
    entry.adapterHooks = null;
    if (oldHooks) {
      oldHooks.onEvent = () => {};
      oldHooks.onFileEdited = () => {};
    }
    if (oldAdapter) {
      oldAdapter.onEvent = () => {};
      oldAdapter.onFileEdited = () => {};
    }

    const recyclePromise = (async () => {
      try {
        if (oldAdapter) {
          try {
            await oldAdapter.close();
          } catch {
            // Ignore close failure on old adapter.
          }
        }
        if (entry.closing) return false;

        const resumeOpts = this.buildResumeOptions(checkpoint, { allowResumePointer: true });
        const hadResumePointer = Boolean(resumeOpts.sessionFile || resumeOpts.conversationId);
        let bound = this.#createBoundAdapter(entry, resumeOpts, { restoring: true });
        try {
          await bound.adapter.start();
        } catch (err) {
          try {
            await bound.adapter.close();
          } catch {
            // Ignore cleanup failure.
          }
          const turnCount = Number(entry.timeline.meta.turnCount) || 0;
          if (!hadResumePointer || turnCount > 0 || entry.closing) {
            throw err;
          }
          const freshOpts = this.buildResumeOptions(checkpoint, { allowResumePointer: false });
          bound = this.#createBoundAdapter(entry, freshOpts, { restoring: true });
          await bound.adapter.start();
        }

        if (entry.closing) {
          try {
            await bound.adapter.close();
          } catch {
            // Ignore close failure.
          }
          return false;
        }
        entry.adapter = bound.adapter;
        entry.adapterHooks = bound.adapterHooks;
        entry.restoreError = null;
        entry.coalescer.flush();
        return true;
      } catch (err) {
        entry.restoreError = err instanceof Error ? err : new Error(String(err));
        if (!entry.closing) {
          entry.onAdapterEvent({
            type: "notice",
            level: "warning",
            source: "daemon",
            message: `Deferred session reload failed: ${entry.restoreError.message}`,
          });
          entry.coalescer.flush();
        }
        return false;
      } finally {
        entry.restorePromise = null;
      }
    })();

    entry.restorePromise = recyclePromise;
    return recyclePromise;
  }

  subscribe(sessionId, client, sinceSeq = null, options = {}) {
    const entry = this.sessions.get(sessionId);
    if (!entry) return null;
    entry.coalescer.flush();
    entry.subscribers.add(client);
    return entry.timeline.getSnapshot(sinceSeq, options);
  }

  unsubscribe(sessionId, client) {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.subscribers.delete(client);
  }

  unsubscribeAll(client) {
    this.lobbySubscribers.delete(client);
    this.mobileV2Clients.delete(client);
    for (const entry of this.sessions.values()) {
      entry.subscribers.delete(client);
    }
  }

  #broadcastDraftUpdate(entry, { text, rev, reason, updatedAt, sourceClientId }) {
    const resolvedRev = Number.isInteger(rev) ? rev : (entry.timeline?.meta?.draftRev ?? 0);
    const resolvedReason = typeof reason === "string" && reason ? reason : text ? "edit" : "clear";
    const frame = {
      type: "draft_updated",
      sessionId: entry.id,
      text,
      rev: resolvedRev,
      reason: resolvedReason,
      updatedAt,
      sourceClientId: sourceClientId ?? null,
    };
    entry.broadcast(frame);
    if (this.mobileV2Clients.size > 0) {
      const payload = JSON.stringify(frame);
      for (const client of this.mobileV2Clients) {
        if (client.closed) {
          this.mobileV2Clients.delete(client);
          continue;
        }
        if (entry.subscribers.has(client)) continue;
        const ok = client.sendText(payload);
        if (!ok) {
          this.mobileV2Clients.delete(client);
        }
      }
    }
  }

  setSessionDraft(sessionId, payload = {}) {
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new Error(`Session not found: ${sessionId}`);
    if (entry.closing) throw new Error(`Session closed: ${sessionId}`);

    const rawText = typeof payload.text === "string" ? payload.text : "";
    const text = rawText.length > MAX_DRAFT_CHARS ? rawText.slice(0, MAX_DRAFT_CHARS) : rawText;
    const rawSource = payload.sourceClientId ?? payload.clientId;
    const sourceClientId =
      typeof rawSource === "string" && rawSource.trim() ? rawSource.trim() : null;
    const updatedAt =
      typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) && payload.updatedAt > 0
        ? Math.floor(payload.updatedAt)
        : Date.now();
    const baseRev =
      Number.isInteger(payload.baseRev) && payload.baseRev >= 0 ? payload.baseRev : null;
    const force = payload.force === true;

    const prev = entry.timeline.meta.draft;
    const currentRev = Number.isInteger(entry.timeline.meta.draftRev) ? entry.timeline.meta.draftRev : 0;
    const prevState = entry.timeline.meta.draftState || {
      text: prev?.text ?? "",
      rev: currentRev,
      reason: prev?.text ? "edit" : "none",
      updatedAt: prev?.updatedAt ?? 0,
      sourceClientId: prev?.sourceClientId ?? null,
    };

    // Optimistic concurrency via monotonic server revision (clock-skew-free).
    if (!force && baseRev !== null && baseRev < currentRev) {
      return {
        sessionId,
        draft: prev,
        draftRev: currentRev,
        draftState: prevState,
        ignored: true,
      };
    }

    // Legacy fallback: reject out-of-order packets from the same client when baseRev is omitted.
    if (
      !force &&
      baseRev === null &&
      prev &&
      sourceClientId &&
      prev.sourceClientId === sourceClientId &&
      updatedAt < prev.updatedAt
    ) {
      return {
        sessionId,
        draft: prev,
        draftRev: currentRev,
        draftState: prevState,
        ignored: true,
      };
    }

    if (text.length === 0) {
      const changed = prev !== null;
      if (!changed && !force) {
        return { sessionId, draft: null, draftRev: currentRev, draftState: prevState };
      }
      const nextRev = currentRev + 1;
      const nextState = {
        text: "",
        rev: nextRev,
        reason: "clear",
        updatedAt,
        sourceClientId,
      };
      entry.timeline.meta.draft = null;
      entry.timeline.meta.draftRev = nextRev;
      entry.timeline.meta.draftState = nextState;
      this.#broadcastDraftUpdate(entry, nextState);
      return { sessionId, draft: null, draftRev: nextRev, draftState: nextState };
    }

    if (!force && prev && prev.text === text && prev.sourceClientId === sourceClientId) {
      return { sessionId, draft: prev, draftRev: currentRev, draftState: prevState };
    }

    const nextRev = currentRev + 1;
    const nextDraft = { text, rev: nextRev, reason: "edit", updatedAt, sourceClientId };
    entry.timeline.meta.draft = nextDraft;
    entry.timeline.meta.draftRev = nextRev;
    entry.timeline.meta.draftState = nextDraft;
    this.#broadcastDraftUpdate(entry, nextDraft);
    return { sessionId, draft: nextDraft, draftRev: nextRev, draftState: nextDraft };
  }

  #clearDraftOnSubmit(entry, sourceClientId = null, reason = "submit") {
    if (!entry || entry.closing || !entry.timeline?.meta) return null;
    const currentRev = Number.isInteger(entry.timeline.meta.draftRev) ? entry.timeline.meta.draftRev : 0;
    const nextRev = currentRev + 1;
    const cleanSource =
      typeof sourceClientId === "string" && sourceClientId.trim() ? sourceClientId.trim() : null;
    const nextState = {
      text: "",
      rev: nextRev,
      reason,
      updatedAt: Date.now(),
      sourceClientId: cleanSource,
    };
    entry.timeline.meta.draft = null;
    entry.timeline.meta.draftRev = nextRev;
    entry.timeline.meta.draftState = nextState;
    this.#broadcastDraftUpdate(entry, nextState);
    return nextState;
  }

  async runAction(sessionId, action, payload = {}) {
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new Error(`Session not found: ${sessionId}`);
    if (
      action !== "close" &&
      action !== "close_session" &&
      action !== "set_space" &&
      action !== "set_draft" &&
      action !== "report_sent"
    ) {
      if (entry.restorePromise) {
        await entry.restorePromise;
      }
      if (entry.closing || !this.sessions.has(sessionId)) {
        throw new Error(`Session closed: ${sessionId}`);
      }
      if (!entry.adapter) {
        throw entry.restoreError || new Error(`Session backend unavailable: ${sessionId}`);
      }
    }
    const adapter = entry.adapter;

    switch (action) {
      case "set_draft":
        return this.setSessionDraft(sessionId, payload);
      case "prompt": {
        const expanded = expandAttachmentsForPrompt(
          payload.text ?? payload.message ?? "",
          payload.images,
          payload.attachments
        );
        const res = await adapter.prompt(expanded.text, {
          images: expanded.images,
          streamingBehavior: payload.streamingBehavior,
        });
        this.#clearDraftOnSubmit(entry, payload.clientId ?? payload.sourceClientId ?? null);
        return res;
      }
      case "steer": {
        const expanded = expandAttachmentsForPrompt(
          payload.text ?? payload.message ?? "",
          payload.images,
          payload.attachments
        );
        const res = await adapter.steer(expanded.text, {
          images: expanded.images,
        });
        this.#clearDraftOnSubmit(entry, payload.clientId ?? payload.sourceClientId ?? null);
        return res;
      }
      case "follow_up":
      case "followUp": {
        const expanded = expandAttachmentsForPrompt(
          payload.text ?? payload.message ?? "",
          payload.images,
          payload.attachments
        );
        const res = await adapter.followUp(expanded.text, {
          images: expanded.images,
        });
        this.#clearDraftOnSubmit(entry, payload.clientId ?? payload.sourceClientId ?? null);
        return res;
      }
      case "message": {
        const rawText = payload.text ?? payload.message;
        if (typeof rawText !== "string") {
          throw new Error("message text is required");
        }
        const deliverAs =
          payload.deliverAs === "steer" || payload.deliverAs === "nextTurn"
            ? payload.deliverAs
            : "followUp";
        const expanded = expandAttachmentsForPrompt(
          rawText,
          payload.images,
          payload.attachments
        );
        const formatted = formatIncomingMessage({
          text: expanded.text,
          from: payload.from,
          fromName: payload.fromName,
        });
        const streaming = Boolean(entry.timeline.meta.streaming);
        const caps = entry.timeline.meta.capabilities || {};
        const isUserSubmission = !payload.from && !payload.fromName;
        const submitSource = payload.clientId ?? payload.sourceClientId ?? null;
        const recordSenderReport = () => {
          if (typeof payload.from === "string" && payload.from.trim() && payload.from.trim() !== sessionId) {
            this.sessions.get(payload.from.trim())?.timeline?.recordOutboundReport({
              target: sessionId,
              text: rawText,
              via: "daemon_message",
              ts: payload.ts ?? Date.now(),
            });
          }
        };

        if (!streaming) {
          const result = await adapter.prompt(formatted, { images: expanded.images });
          recordSenderReport();
          if (isUserSubmission) this.#clearDraftOnSubmit(entry, submitSource);
          return { delivered: true, via: "daemon", sessionId, deliverAs, method: "prompt", result };
        }

        if (deliverAs === "steer") {
          if (!caps.supportsSteer) {
            throw new Error(`Session ${sessionId} (${entry.harness}) does not support mid-turn steer`);
          }
          const result = await adapter.steer(formatted, { images: expanded.images });
          recordSenderReport();
          if (isUserSubmission) this.#clearDraftOnSubmit(entry, submitSource);
          return { delivered: true, via: "daemon", sessionId, deliverAs, method: "steer", result };
        }

        if (caps.supportsFollowUp) {
          const result = await adapter.followUp(formatted, { images: expanded.images });
          recordSenderReport();
          if (isUserSubmission) this.#clearDraftOnSubmit(entry, submitSource);
          return { delivered: true, via: "daemon", sessionId, deliverAs, method: "follow_up", result };
        }

        entry.deferredMessages.push({
          text: formatted,
          images: expanded.images,
          deliverAs,
          ts: payload.ts ?? Date.now(),
        });
        recordSenderReport();
        entry.emitDeferredQueueUpdate();
        if (isUserSubmission) this.#clearDraftOnSubmit(entry, submitSource);
        return { delivered: true, queued: true, via: "daemon", sessionId, deliverAs, method: "queued" };
      }
      case "report_sent": {
        const recorded = entry.timeline.recordOutboundReport({
          target: payload.target,
          text: payload.text ?? payload.message ?? "",
          via: payload.via || "report_sent",
          blocked: payload.blocked,
          kind: payload.kind,
          ts: payload.ts ?? Date.now(),
        });
        return {
          recorded,
          subagentCompletion: entry.timeline.getSummary().subagentCompletion ?? null,
        };
      }
      case "abort": {
        const res = await adapter.abort();
        entry.timeline.recordCompletionEvent({ type: "turn_aborted", ts: Date.now() });
        if (entry.deferredMessages.length > 0) {
          entry.deferredMessages.length = 0;
          entry.emitDeferredQueueUpdate();
        }
        return res;
      }
      case "clear_queue": {
        entry.deferredMessages.length = 0;
        const res = await adapter.clearQueue();
        entry.emitDeferredQueueUpdate();
        return res;
      }
      case "set_model":
        return adapter.setModel(payload.provider, payload.modelId ?? payload.model);
      case "cycle_model":
        return adapter.cycleModel();
      case "get_models":
        return adapter.getModels();
      case "set_thinking_level":
        return adapter.setThinkingLevel(payload.level);
      case "cycle_thinking_level":
        return adapter.cycleThinkingLevel();
      case "get_commands":
        return adapter.getCommands();
      case "get_state":
        return adapter.getState();
      case "get_stats":
        return adapter.getStats();
      case "get_usage": {
        const quota =
          typeof adapter.getUsage === "function"
            ? await adapter.getUsage(payload)
            : {
                harness: entry.harness,
                checkedAt: new Date().toISOString(),
                plan: null,
                account: null,
                description: null,
                groups: [],
                credits: null,
                unavailable: {
                  reason: "unsupported",
                  message: `Provider quota limits are not exposed by the ${entry.harness} harness.`,
                },
              };
        return {
          ...quota,
          harness: quota?.harness || entry.harness,
          session: buildSessionUsageSummary(
            entry.timeline.meta.usage,
            entry.timeline.meta.model
          ),
        };
      }
      case "respond_request":
        return adapter.respondToRequest(payload.requestId, payload);
      case "switch_session": {
        const revBefore = entry.timeline.meta.draftRev ?? 0;
        const res = await adapter.switchSession(
          payload.sessionPath ?? payload.path ?? payload.conversationId ?? payload.targetSessionId
        );
        entry.coalescer.flush();
        if ((entry.timeline.meta.draftRev ?? 0) === revBefore) {
          this.#clearDraftOnSubmit(entry, payload.clientId ?? payload.sourceClientId ?? null, "reset");
        }
        return res;
      }
      case "new_session": {
        const revBefore = entry.timeline.meta.draftRev ?? 0;
        const res = await adapter.newSession();
        entry.coalescer.flush();
        if ((entry.timeline.meta.draftRev ?? 0) === revBefore) {
          this.#clearDraftOnSubmit(entry, payload.clientId ?? payload.sourceClientId ?? null, "reset");
        }
        return res;
      }
      case "get_tree":
        if (typeof adapter.getTree === "function") {
          return adapter.getTree();
        }
        throw new Error(`Session tree is not supported by harness: ${entry.harness}`);
      case "navigate_tree":
        if (typeof adapter.navigateTree === "function") {
          return adapter.navigateTree(payload.targetId ?? payload.entryId, payload);
        }
        throw new Error(`Session tree navigation is not supported by harness: ${entry.harness}`);
      case "set_session_name":
        return adapter.setSessionName(payload.name);
      case "set_space": {
        const rawSpace =
          typeof payload.space === "string" && payload.space.trim()
            ? payload.space.trim()
            : null;
        const rawSpaceName =
          typeof payload.spaceName === "string" && payload.spaceName.trim()
            ? payload.spaceName.trim()
            : null;
        let nextSpace = null;
        let nextSpaceName = null;
        if (rawSpace || rawSpaceName) {
          const ensured = await ensureHerdrSpace({
            space: rawSpace,
            spaceName: rawSpaceName,
            folder: entry.cwd,
            config: this.config,
          });
          nextSpace = ensured.space;
          nextSpaceName = ensured.spaceName;
        }
        if (
          entry.timeline.meta.space !== nextSpace ||
          entry.timeline.meta.spaceName !== nextSpaceName
        ) {
          entry.coalescer.push(
            makeEvent(sessionId, "state_update", {
              space: nextSpace,
              spaceName: nextSpaceName,
            })
          );
          entry.coalescer.flush();
        }
        return {
          space: entry.timeline.meta.space,
          spaceName: entry.timeline.meta.spaceName,
        };
      }
      case "list_conversations":
        if (typeof adapter.listConversations === "function") {
          const limit = clampConversationLimit(payload.limit);
          return { conversations: await adapter.listConversations(payload.cwd, limit) };
        }
        return { conversations: [] };
      case "close":
      case "close_session":
        await this.closeSession(sessionId);
        return { closed: true, sessionId };
      default:
        throw new Error(`Unknown session action: ${action}`);
    }
  }

  async closeSession(sessionId, { silent = false } = {}) {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.closing) return false;
    entry.closing = true;
    entry.coalescer.flush();
    entry.coalescer.dispose();
    this.sessions.delete(sessionId);

    const childIds = [];
    if (!silent) {
      for (const [cid, child] of this.sessions.entries()) {
        if (!child.closing && child.timeline?.meta?.parent === sessionId) {
          childIds.push(cid);
        }
      }
    }

    try {
      if (entry.restorePromise) {
        await entry.restorePromise.catch(() => {});
      }
      if (entry.adapter) {
        await entry.adapter.close();
      }
    } finally {
      if (!silent) {
        const closedEvent = entry.timeline.apply(makeEvent(sessionId, "session_closed", {}));
        const closedSummary = entry.timeline.getSummary();
        entry.broadcast({ type: "event", event: closedEvent });
        this.broadcastLobby({
          kind: "session_closed",
          ts: closedEvent.ts ?? Date.now(),
          session: closedSummary,
        });
        if (this.mobileV2Clients.size > 0) {
          for (const client of this.mobileV2Clients) {
            if (client.closed) {
              this.mobileV2Clients.delete(client);
              continue;
            }
            client.mobileSync?.pushLobbyEvent("session_closed", closedSummary);
          }
        }
      }
      entry.subscribers.clear();
    }
    if (childIds.length > 0) {
      await Promise.allSettled(childIds.map((cid) => this.closeSession(cid, { silent })));
    }
    return true;
  }

  async closeAll({ silent = false } = {}) {
    const ids = Array.from(this.sessions.keys());
    await Promise.allSettled(ids.map((id) => this.closeSession(id, { silent })));
  }
}
