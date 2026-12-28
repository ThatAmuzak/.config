import crypto from "node:crypto";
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
import { makeEvent } from "./protocol.mjs";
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
    const subscribers = new Set();

    const spaceLookup =
      (initialSpace && !initialSpaceName) || (!initialSpace && initialSpaceName)
        ? ensureHerdrSpace({
            space: initialSpace,
            spaceName: initialSpaceName,
            folder: cwd,
            config: this.config,
          }).catch(() => ({ space: initialSpace, spaceName: initialSpaceName, created: false }))
        : null;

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
        timeline.meta.sessionName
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

      if (rawEvent.type === "session_reset") {
        entry.autoTitled = false;
      }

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
          space: timeline.meta.space || "",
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
      autoTitled: Boolean(timeline.meta.sessionName),
      autoTitleInFlight: false,
    };

    this.sessions.set(id, entry);

    try {
      await adapter.start();
      coalescer.flush();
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
              onAdapterEvent({ type: "state_update", ...patch });
              coalescer.flush();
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
        const res = await adapter.abort();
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
      case "respond_request":
        return adapter.respondToRequest(payload.requestId, payload);
      case "switch_session":
        return adapter.switchSession(
          payload.sessionPath ?? payload.path ?? payload.conversationId ?? payload.targetSessionId
        );
      case "new_session":
        return adapter.newSession();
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

  async closeSession(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.closing) return false;
    entry.closing = true;
    entry.coalescer.flush();
    entry.coalescer.dispose();
    this.sessions.delete(sessionId);

    const childIds = [];
    for (const [cid, child] of this.sessions.entries()) {
      if (!child.closing && child.timeline?.meta?.parent === sessionId) {
        childIds.push(cid);
      }
    }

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
    if (childIds.length > 0) {
      await Promise.allSettled(childIds.map((cid) => this.closeSession(cid)));
    }
    return true;
  }

  async closeAll() {
    const ids = Array.from(this.sessions.keys());
    await Promise.allSettled(ids.map((id) => this.closeSession(id)));
  }
}
