import crypto from "node:crypto";
import { DeltaCoalescer } from "./coalescer.mjs";
import {
  clampConversationLimit,
  listRecentWorkspaces,
  readModelsStoreFallback,
} from "./discovery.mjs";
import { emitFileEvent } from "./file-events.mjs";
import { expandAttachmentsForPrompt } from "./clipboard.mjs";
import { makeEvent } from "./protocol.mjs";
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
  "template",
]);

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
    } else if (key === "tools") {
      const normalized = normalizeTools(raw.tools);
      if (normalized && normalized.length > 0) clean.tools = normalized;
    } else if (key === "parent" || key === "space" || key === "template") {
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
        const provider = m.provider || (harness === "agy" ? "agy" : null);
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
      const provider = m.provider || (harness === "agy" ? "agy" : null);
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

    const cwd = options.cwd || process.cwd();
    const terminalId = typeof options.terminalId === "string" ? options.terminalId.trim() : "";
    const timeline = new SessionTimeline({
      id,
      harness,
      cwd,
      terminalId,
      name: options.name || "",
      isSubagent: Boolean(options.isSubagent),
      parent: options.parent || null,
      space: options.space || null,
      template: options.template || null,
    });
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

    const emitCanonical = (rawEvent) => {
      const prevStatus = timeline.meta.status;
      const prevName = timeline.meta.sessionName;
      const prevModel = modelKey(timeline.meta.model);
      const prevSpace = timeline.meta.space;

      const sequenced = timeline.apply(rawEvent);
      if (Array.isArray(rawEvent.availableModels) && rawEvent.availableModels.length > 0) {
        this.recordHarnessModels(harness, rawEvent.availableModels);
      }
      broadcast({ type: "event", event: sequenced });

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
          const metaChanged =
            (rawEvent.type === "session_ready" ||
              rawEvent.type === "state_update" ||
              rawEvent.type === "session_reset") &&
            (timeline.meta.sessionName !== prevName ||
              modelKey(timeline.meta.model) !== prevModel ||
              timeline.meta.space !== prevSpace);
          if (statusChanged || rawEvent.type === "request_resolved" || metaChanged) {
            this.broadcastLobby({
              kind: "session_updated",
              ts,
              session: timeline.getSummary(),
            });
          }
        }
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
          if (entry.closing || timeline.meta.streaming) {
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
          space: typeof options.space === "string" ? options.space : "",
          rawPath,
          cwd: editCwd || cwd,
        });
      } catch {
        // Non-fatal: never disrupt active session execution.
      }
    };

    const adapter = factory({
      id,
      cwd,
      terminalId,
      config: this.config,
      options,
      internal,
      onEvent: onAdapterEvent,
      onFileEdited,
    });

    const entry = {
      id,
      harness,
      cwd,
      terminalId,
      adapter,
      timeline,
      coalescer,
      subscribers,
      deferredMessages: [],
      broadcast,
      emitDeferredQueueUpdate,
      closing: false,
      readyForLobby: false,
    };

    this.sessions.set(id, entry);

    try {
      await adapter.start();
      coalescer.flush();
      entry.readyForLobby = true;
      const summary = entry.timeline.getSummary();
      this.broadcastLobby({
        kind: "session_created",
        ts: Date.now(),
        session: summary,
      });
      return summary;
    } catch (err) {
      coalescer.dispose();
      this.sessions.delete(id);
      try {
        await adapter.close();
      } catch {
        // Ignore cleanup failure after failed start.
      }
      throw err;
    }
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
    for (const entry of this.sessions.values()) {
      entry.subscribers.delete(client);
    }
  }

  async runAction(sessionId, action, payload = {}) {
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new Error(`Session not found: ${sessionId}`);
    const adapter = entry.adapter;

    switch (action) {
      case "prompt": {
        const expanded = expandAttachmentsForPrompt(
          payload.text ?? payload.message ?? "",
          payload.images,
          payload.attachments
        );
        return adapter.prompt(expanded.text, {
          images: expanded.images,
          streamingBehavior: payload.streamingBehavior,
        });
      }
      case "steer": {
        const expanded = expandAttachmentsForPrompt(
          payload.text ?? payload.message ?? "",
          payload.images,
          payload.attachments
        );
        return adapter.steer(expanded.text, {
          images: expanded.images,
        });
      }
      case "follow_up":
      case "followUp": {
        const expanded = expandAttachmentsForPrompt(
          payload.text ?? payload.message ?? "",
          payload.images,
          payload.attachments
        );
        return adapter.followUp(expanded.text, {
          images: expanded.images,
        });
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

        if (!streaming) {
          const result = await adapter.prompt(formatted, { images: expanded.images });
          return { delivered: true, via: "daemon", sessionId, deliverAs, method: "prompt", result };
        }

        if (deliverAs === "steer") {
          if (!caps.supportsSteer) {
            throw new Error(`Session ${sessionId} (${entry.harness}) does not support mid-turn steer`);
          }
          const result = await adapter.steer(formatted, { images: expanded.images });
          return { delivered: true, via: "daemon", sessionId, deliverAs, method: "steer", result };
        }

        if (caps.supportsFollowUp) {
          const result = await adapter.followUp(formatted, { images: expanded.images });
          return { delivered: true, via: "daemon", sessionId, deliverAs, method: "follow_up", result };
        }

        entry.deferredMessages.push({
          text: formatted,
          images: expanded.images,
          deliverAs,
          ts: payload.ts ?? Date.now(),
        });
        entry.emitDeferredQueueUpdate();
        return { delivered: true, queued: true, via: "daemon", sessionId, deliverAs, method: "queued" };
      }
      case "abort": {
        const hadDeferred = entry.deferredMessages.length > 0;
        entry.deferredMessages.length = 0;
        const res = await adapter.abort();
        if (hadDeferred) entry.emitDeferredQueueUpdate();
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
      case "respond_request":
        return adapter.respondToRequest(payload.requestId, payload);
      case "switch_session":
        return adapter.switchSession(
          payload.sessionPath ?? payload.path ?? payload.conversationId ?? payload.targetSessionId
        );
      case "new_session":
        return adapter.newSession();
      case "set_session_name":
        return adapter.setSessionName(payload.name);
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

  async closeSession(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.closing) return false;
    entry.closing = true;
    entry.coalescer.flush();
    entry.coalescer.dispose();
    this.sessions.delete(sessionId);

    try {
      await entry.adapter.close();
    } finally {
      const closedEvent = entry.timeline.apply(makeEvent(sessionId, "session_closed", {}));
      entry.broadcast({ type: "event", event: closedEvent });
      this.broadcastLobby({
        kind: "session_closed",
        ts: closedEvent.ts ?? Date.now(),
        session: entry.timeline.getSummary(),
      });
      entry.subscribers.clear();
    }
    return true;
  }

  async closeAll() {
    const ids = Array.from(this.sessions.keys());
    await Promise.allSettled(ids.map((id) => this.closeSession(id)));
  }
}
