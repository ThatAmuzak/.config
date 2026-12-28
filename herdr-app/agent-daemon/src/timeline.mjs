import {
  DEFAULT_CAPABILITIES,
  computeCacheHitRate,
  computeContextPercent,
  createEmptyUsage,
  normalizeCapabilities,
} from "./protocol.mjs";

const MAX_EVENT_LOG = 2000;
const SKILL_INVOCATION_RE = /^\/skill:([^\s]+)(?:\s+([\s\S]*))?$/;
const EXPANDED_SKILL_RE = /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/;

function parseSkillInvocation(text) {
  const m = SKILL_INVOCATION_RE.exec(String(text || "").replace(/\r\n/g, "\n").trim());
  if (!m) return null;
  return { name: m[1], userMessage: (m[2] || "").trim() };
}

function parseExpandedSkill(text) {
  const m = EXPANDED_SKILL_RE.exec(String(text || "").replace(/\r\n/g, "\n"));
  if (!m) return null;
  return { name: m[1].trim(), userMessage: (m[2] || "").trim() };
}

function pushUserItemReconcilingSkill(items, userItem) {
  const exp = parseExpandedSkill(userItem.text);
  if (exp && items.length > 0) {
    const prev = items[items.length - 1];
    if (prev && prev.role === "user") {
      const inv = parseSkillInvocation(prev.text);
      if (inv && inv.name === exp.name && inv.userMessage === exp.userMessage) {
        const merged = { ...userItem };
        if (merged.delivery === undefined && prev.delivery !== undefined) {
          merged.delivery = prev.delivery;
        }
        if (
          (!Array.isArray(merged.media) || merged.media.length === 0) &&
          Array.isArray(prev.media) &&
          prev.media.length > 0
        ) {
          merged.media = prev.media;
        }
        items[items.length - 1] = merged;
        return;
      }
    }
  }
  items.push(userItem);
}

export class SessionTimeline {
  constructor({
    id,
    harness,
    cwd,
    terminalId = "",
    name = "",
    isSubagent = false,
    parent = null,
    space = null,
    spaceName = null,
    paneId = null,
    origin = null,
    template = null,
  }) {
    const now = Date.now();
    this.meta = {
      id,
      harness,
      cwd,
      terminalId,
      sessionName: name || null,
      isSubagent: Boolean(isSubagent),
      parent: typeof parent === "string" && parent.trim() ? parent.trim() : null,
      space: typeof space === "string" && space.trim() ? space.trim() : null,
      spaceName: typeof spaceName === "string" && spaceName.trim() ? spaceName.trim() : null,
      paneId: typeof paneId === "string" && paneId.trim() ? paneId.trim() : null,
      origin: typeof origin === "string" && origin.trim() ? origin.trim() : null,
      template: typeof template === "string" && template.trim() ? template.trim() : null,
      nativeSessionId: null,
      sessionFile: null,
      status: "starting",
      streaming: false,
      compacting: false,
      turnCount: 0,
      lastTurnCompletedAt: null,
      idleSince: null,
      statusChangedAt: now,
      model: null,
      thinkingLevel: null,
      availableModels: [],
      availableThinkingLevels: [],
      capabilities: { ...DEFAULT_CAPABILITIES },
      usage: createEmptyUsage(),
      queue: { steering: [], followUp: [] },
      commands: [],
      startupContext: null,
      pendingRequests: [],
      createdAt: now,
      updatedAt: now,
    };
    this.seq = 0;
    this.items = [];
    this.eventLog = [];
    this.assistantById = new Map();
    this.toolById = new Map();
    this.activeAssistantId = null;
  }

  apply(rawEvent) {
    this.seq += 1;
    const event = { ...rawEvent, seq: this.seq, sessionId: this.meta.id };
    this.meta.updatedAt = event.ts ?? Date.now();

    switch (event.type) {
      case "session_ready": {
        if (event.replace === true) {
          this.#resetState();
        }
        const prevStatus = this.meta.status;
        this.meta.status = "idle";
        if (prevStatus !== "idle") this.meta.statusChangedAt = event.ts ?? Date.now();
        this.meta.capabilities = normalizeCapabilities(event.capabilities ?? this.meta.capabilities);
        if (event.nativeSessionId !== undefined) this.meta.nativeSessionId = event.nativeSessionId;
        if (event.sessionFile !== undefined) this.meta.sessionFile = event.sessionFile;
        if (event.sessionName !== undefined) {
          if (event.sessionName !== null || !this.meta.isSubagent || !this.meta.sessionName) {
            this.meta.sessionName = event.sessionName;
          }
        }
        if (event.model !== undefined) this.meta.model = event.model;
        if (event.thinkingLevel !== undefined) this.meta.thinkingLevel = event.thinkingLevel;
        if (Array.isArray(event.availableModels)) this.meta.availableModels = event.availableModels;
        if (Array.isArray(event.availableThinkingLevels)) {
          this.meta.availableThinkingLevels = event.availableThinkingLevels;
        }
        if (Array.isArray(event.commands)) this.meta.commands = event.commands;
        if (event.startupContext !== undefined) this.meta.startupContext = event.startupContext;
        if (Array.isArray(event.history) && event.history.length > 0 && this.items.length === 0) {
          this.#hydrateHistory(event.history);
        }
        if (event.usage) this.#mergeUsage(event.usage);
        break;
      }

      case "session_reset": {
        this.#resetState();
        this.meta.status = "idle";
        if (event.nativeSessionId !== undefined) this.meta.nativeSessionId = event.nativeSessionId;
        if (event.sessionFile !== undefined) this.meta.sessionFile = event.sessionFile;
        if (event.sessionName !== undefined) this.meta.sessionName = event.sessionName;
        if (event.model !== undefined) this.meta.model = event.model;
        if (event.thinkingLevel !== undefined) this.meta.thinkingLevel = event.thinkingLevel;
        if (Array.isArray(event.availableModels)) this.meta.availableModels = event.availableModels;
        if (Array.isArray(event.availableThinkingLevels)) {
          this.meta.availableThinkingLevels = event.availableThinkingLevels;
        }
        if (Array.isArray(event.commands)) this.meta.commands = event.commands;
        if (event.startupContext !== undefined) this.meta.startupContext = event.startupContext;
        if (Array.isArray(event.history) && event.history.length > 0) {
          this.#hydrateHistory(event.history);
        }
        if (event.usage) this.#mergeUsage(event.usage);
        break;
      }

      case "state_update": {
        const ts = event.ts ?? Date.now();
        if (event.status !== undefined) {
          if (event.status !== this.meta.status) {
            this.meta.status = event.status;
            this.meta.statusChangedAt = ts;
          }
          if (event.status === "working" || event.status === "blocked" || event.status === "error") {
            this.meta.idleSince = null;
          } else if (event.status === "idle" && this.meta.turnCount > 0 && this.meta.idleSince === null) {
            this.meta.idleSince = ts;
          }
        }
        if (event.streaming !== undefined) this.meta.streaming = Boolean(event.streaming);
        if (event.compacting !== undefined) this.meta.compacting = Boolean(event.compacting);
        if (event.model !== undefined) this.meta.model = event.model;
        if (event.thinkingLevel !== undefined) this.meta.thinkingLevel = event.thinkingLevel;
        if (event.sessionFile !== undefined) this.meta.sessionFile = event.sessionFile;
        if (event.nativeSessionId !== undefined) this.meta.nativeSessionId = event.nativeSessionId;
        if (event.sessionName !== undefined) this.meta.sessionName = event.sessionName;
        if (event.space !== undefined) {
          const nextSpace =
            typeof event.space === "string" && event.space.trim() ? event.space.trim() : null;
          const spaceChanged = nextSpace !== this.meta.space;
          this.meta.space = nextSpace;
          if (event.spaceName === undefined && spaceChanged) {
            this.meta.spaceName = null;
          }
        }
        if (event.spaceName !== undefined) {
          this.meta.spaceName =
            typeof event.spaceName === "string" && event.spaceName.trim()
              ? event.spaceName.trim()
              : null;
        }
        if (Array.isArray(event.availableModels)) this.meta.availableModels = event.availableModels;
        if (Array.isArray(event.availableThinkingLevels)) {
          this.meta.availableThinkingLevels = event.availableThinkingLevels;
        }
        if (event.startupContext !== undefined) this.meta.startupContext = event.startupContext;
        break;
      }

      case "turn_started": {
        const ts = event.ts ?? Date.now();
        if (this.meta.status !== "working") this.meta.statusChangedAt = ts;
        this.meta.status = "working";
        this.meta.streaming = true;
        this.meta.idleSince = null;
        break;
      }

      case "turn_completed": {
        const ts = event.ts ?? Date.now();
        this.meta.streaming = false;
        this.meta.turnCount += 1;
        this.meta.lastTurnCompletedAt = ts;
        const nextStatus = event.aborted ? "idle" : event.error ? "error" : "idle";
        if (nextStatus !== this.meta.status) this.meta.statusChangedAt = ts;
        this.meta.status = nextStatus;
        this.meta.idleSince = nextStatus === "idle" ? ts : null;
        this.activeAssistantId = null;
        if (event.usage) this.#mergeUsage(event.usage);
        break;
      }

      case "user_message": {
        const userItem = {
          id: event.messageId || `user-${this.seq}`,
          role: "user",
          text: event.text ?? "",
          delivery: event.delivery ?? "prompt",
          ts: event.ts,
        };
        if (Array.isArray(event.media) && event.media.length > 0) {
          userItem.media = event.media;
        }
        if (event.images !== undefined) {
          userItem.images = event.images;
        }
        pushUserItemReconcilingSkill(this.items, userItem);
        break;
      }

      case "message_start": {
        if (event.role === "assistant") {
          const item = this.#ensureAssistant(event.messageId, event.ts);
          if (event.model) item.model = event.model;
        } else if (event.role === "user") {
          const existing = event.messageId
            ? this.items.find((it) => it.role === "user" && it.id === event.messageId)
            : null;
          const hasMedia = Array.isArray(event.media) && event.media.length > 0;
          if (!existing && (typeof event.text === "string" || hasMedia)) {
            const userItem = {
              id: event.messageId || `user-${this.seq}`,
              role: "user",
              text: event.text ?? "",
              ts: event.ts,
            };
            if (hasMedia) userItem.media = event.media;
            pushUserItemReconcilingSkill(this.items, userItem);
          }
        }
        break;
      }

      case "text_delta": {
        const item = this.#ensureAssistant(event.messageId, event.ts);
        const idx = Number.isInteger(event.contentIndex) ? event.contentIndex : 0;
        const block = this.#ensureBlock(item, idx, "text");
        block.text += event.delta ?? "";
        let textCount = 0;
        for (let i = 0; i < item.blocks.length; i++) {
          if (item.blocks[i]?.type === "text") textCount += 1;
        }
        if (textCount === 1) {
          item.text = block.text;
        } else {
          item.text = item.blocks
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("");
        }
        break;
      }

      case "thinking_delta": {
        const item = this.#ensureAssistant(event.messageId, event.ts);
        const idx = Number.isInteger(event.contentIndex) ? event.contentIndex : 0;
        const block = this.#ensureBlock(item, idx, "thinking");
        block.text += event.delta ?? "";
        let thinkingCount = 0;
        for (let i = 0; i < item.blocks.length; i++) {
          if (item.blocks[i]?.type === "thinking") thinkingCount += 1;
        }
        if (thinkingCount === 1) {
          item.thinking = block.text;
        } else {
          item.thinking = item.blocks
            .filter((b) => b.type === "thinking")
            .map((b) => b.text)
            .join("\n");
        }
        break;
      }

      case "message_end": {
        if (event.role === "assistant") {
          const item = this.#ensureAssistant(event.messageId, event.ts);
          item.done = true;
          item.stopReason = event.stopReason ?? item.stopReason ?? null;
          if (Array.isArray(event.blocks)) {
            item.blocks = event.blocks.map((b) =>
              b && b.media
                ? { type: b.type || b.media.kind || "media", media: b.media }
                : { type: b.type, text: b.text ?? "" }
            );
            item.thinking = item.blocks
              .filter((b) => b.type === "thinking")
              .map((b) => b.text)
              .join("\n");
            item.text = item.blocks
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("");
          } else {
            if (typeof event.thinking === "string") item.thinking = event.thinking;
            if (typeof event.text === "string") item.text = event.text;
            const syncedBlocks = [];
            if (item.thinking) syncedBlocks.push({ type: "thinking", text: item.thinking });
            if (item.text) syncedBlocks.push({ type: "text", text: item.text });
            item.blocks = syncedBlocks;
          }
          if (Array.isArray(event.media) && event.media.length > 0) {
            item.media = event.media;
          }
          if (typeof event.text === "string") item.text = event.text;
          if (typeof event.thinking === "string") item.thinking = event.thinking;
          if (event.errorMessage) item.errorMessage = event.errorMessage;
          if (event.usage) this.#mergeUsage(event.usage);
          this.activeAssistantId = null;
        }
        break;
      }

      case "tool_start": {
        const id = event.toolCallId || `tool-${this.seq}`;
        const item = this.#ensureTool(id, event);
        item.toolName = event.toolName || item.toolName;
        item.args = event.args ?? item.args;
        item.status = "running";
        if (Array.isArray(event.diffs)) item.diffs = event.diffs;
        if (event.filePath) item.filePath = event.filePath;
        break;
      }

      case "tool_update": {
        const id = event.toolCallId;
        if (id) {
          const item = this.#ensureTool(id, event);
          if (event.args !== undefined) item.args = event.args;
          if (typeof event.partialOutput === "string") item.output = event.partialOutput;
          else if (typeof event.output === "string") item.output = event.output;
          if (Array.isArray(event.diffs)) item.diffs = event.diffs;
          if (Array.isArray(event.media) && event.media.length > 0) item.media = event.media;
          if (Number.isInteger(event.exitCode)) item.exitCode = event.exitCode;
          if (event.filePath) item.filePath = event.filePath;
        }
        break;
      }

      case "tool_done":
      case "tool_error": {
        const id = event.toolCallId || `tool-${this.seq}`;
        const item = this.#ensureTool(id, event);
        item.status = event.type === "tool_error" ? "error" : "done";
        item.isError = event.type === "tool_error";
        if (event.args !== undefined) item.args = event.args;
        if (typeof event.output === "string") item.output = event.output;
        if (Array.isArray(event.diffs)) item.diffs = event.diffs;
        if (Array.isArray(event.media) && event.media.length > 0) item.media = event.media;
        if (Number.isInteger(event.exitCode)) item.exitCode = event.exitCode;
        if (Number.isFinite(event.durationMs)) item.durationMs = event.durationMs;
        if (event.filePath) item.filePath = event.filePath;
        item.completedAt = event.ts;
        break;
      }

      case "usage_update": {
        if (event.usage) this.#mergeUsage(event.usage);
        break;
      }

      case "commands_update": {
        if (Array.isArray(event.commands)) this.meta.commands = event.commands;
        break;
      }

      case "queue_update": {
        this.meta.queue = {
          steering: Array.isArray(event.steering) ? event.steering : [],
          followUp: Array.isArray(event.followUp) ? event.followUp : [],
        };
        break;
      }

      case "approval_request":
      case "user_input_request": {
        const req = {
          requestId: event.requestId,
          kind: event.type,
          method: event.method,
          title: event.title ?? "",
          message: event.message ?? "",
          options: event.options ?? undefined,
          placeholder: event.placeholder ?? undefined,
          prefill: event.prefill ?? undefined,
          timeout: event.timeout ?? undefined,
          requestedSchema: event.requestedSchema ?? undefined,
          ts: event.ts,
        };
        this.meta.pendingRequests = [
          ...this.meta.pendingRequests.filter((r) => r.requestId !== req.requestId),
          req,
        ];
        this.meta.status = "blocked";
        break;
      }

      case "request_resolved": {
        this.meta.pendingRequests = this.meta.pendingRequests.filter(
          (r) => r.requestId !== event.requestId
        );
        if (this.meta.pendingRequests.length === 0 && this.meta.status === "blocked") {
          this.meta.status = this.meta.streaming ? "working" : "idle";
        }
        break;
      }

      case "notice": {
        this.items.push({
          id: `notice-${this.seq}`,
          role: "notice",
          level: event.level || "info",
          text: event.message || event.text || "",
          source: event.source || null,
          ts: event.ts,
        });
        break;
      }

      case "error": {
        this.items.push({
          id: `error-${this.seq}`,
          role: "error",
          text: event.message || event.error || "Unknown error",
          source: event.source || null,
          ts: event.ts,
        });
        if (event.fatal) {
          const ts = event.ts ?? Date.now();
          this.meta.streaming = false;
          this.meta.queue = { steering: [], followUp: [] };
          this.meta.idleSince = null;
          if (this.meta.status !== "error") this.meta.statusChangedAt = ts;
          this.meta.status = "error";
          if (this.activeAssistantId) {
            const active = this.assistantById.get(this.activeAssistantId);
            if (active) active.done = true;
            this.activeAssistantId = null;
          }
        }
        break;
      }

      case "session_closed": {
        this.meta.status = "closed";
        this.meta.streaming = false;
        this.meta.pendingRequests = [];
        this.meta.queue = { steering: [], followUp: [] };
        break;
      }

      default:
        break;
    }

    this.eventLog.push(event);
    if (this.eventLog.length > MAX_EVENT_LOG) {
      this.eventLog.splice(0, this.eventLog.length - MAX_EVENT_LOG);
    }
    return event;
  }

  #computeLastPreview() {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      if (!item || (item.role !== "assistant" && item.role !== "user")) continue;
      let raw = typeof item.text === "string" ? item.text : "";
      if (!raw.trim() && Array.isArray(item.blocks)) {
        raw = item.blocks
          .filter((b) => b?.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join(" ");
      }
      const compact = raw.replace(/\s+/g, " ").trim();
      if (!compact) continue;
      return compact.length > 140 ? `${compact.slice(0, 139)}…` : compact;
    }
    return "";
  }

  getReferencedFilePaths() {
    const paths = new Set();
    const add = (val) => {
      if (typeof val === "string" && val.trim()) {
        paths.add(val.trim());
      }
    };
    for (const item of this.items) {
      if (!item || typeof item !== "object") continue;
      if (item.role === "tool") {
        add(item.filePath);
        if (item.args && typeof item.args === "object") {
          add(item.args.path);
          add(item.args.file_path);
          add(item.args.Path);
          add(item.args.filePath);
          add(item.args.target_file);
          add(item.args.TargetFile);
        }
        if (Array.isArray(item.diffs)) {
          for (const d of item.diffs) {
            if (d && typeof d === "object") {
              add(d.path);
              add(d.filePath);
            }
          }
        }
      }
      if (Array.isArray(item.media)) {
        for (const m of item.media) {
          if (m && typeof m === "object") {
            add(m.path);
          }
        }
      }
    }
    return Array.from(paths);
  }

  getSummary() {
    return {
      ...this.meta,
      seq: this.seq,
      timelineCount: this.items.length,
      lastPreview: this.#computeLastPreview(),
    };
  }

  getSnapshot(sinceSeq = null, { deltaOnly = false } = {}) {
    const hasSince = Number.isInteger(sinceSeq) && sinceSeq >= 0;
    if (deltaOnly === true && hasSince) {
      const canDelta =
        sinceSeq === this.seq ||
        (this.eventLog.length > 0 &&
          sinceSeq >= this.eventLog[0].seq - 1 &&
          sinceSeq <= this.seq);
      if (canDelta) {
        return {
          mode: "delta",
          session: this.getSummary(),
          events: this.eventLog.filter((e) => e.seq > sinceSeq),
          seq: this.seq,
        };
      }
    }

    const base = {
      mode: "full",
      session: this.getSummary(),
      timeline: this.items,
      seq: this.seq,
    };
    if (hasSince) {
      base.events = this.eventLog.filter((e) => e.seq > sinceSeq);
    }
    return base;
  }

  #resetState() {
    this.items = [];
    this.eventLog = [];
    this.assistantById.clear();
    this.toolById.clear();
    this.activeAssistantId = null;
    this.meta.pendingRequests = [];
    this.meta.queue = { steering: [], followUp: [] };
    this.meta.streaming = false;
    this.meta.compacting = false;
    this.meta.usage = createEmptyUsage();
  }

  #ensureTool(id, event) {
    let item = this.toolById.get(id);
    if (!item) {
      item = {
        id,
        role: "tool",
        toolCallId: id,
        toolName: event.toolName || "tool",
        args: event.args ?? {},
        status: "running",
        output: "",
        diffs: Array.isArray(event.diffs) ? event.diffs : [],
        isError: false,
        exitCode: null,
        durationMs: null,
        filePath: event.filePath ?? null,
        startedAt: event.ts,
        ts: event.ts,
      };
      this.toolById.set(id, item);
      this.items.push(item);
    }
    return item;
  }

  #ensureAssistant(messageId, ts) {
    const id = messageId || this.activeAssistantId || `assistant-${this.seq}`;
    let item = this.assistantById.get(id);
    if (!item) {
      item = {
        id,
        role: "assistant",
        blocks: [],
        text: "",
        thinking: "",
        done: false,
        stopReason: null,
        ts: ts ?? Date.now(),
      };
      this.assistantById.set(id, item);
      this.items.push(item);
    }
    this.activeAssistantId = id;
    return item;
  }

  #ensureBlock(item, contentIndex, type) {
    while (item.blocks.length <= contentIndex) {
      item.blocks.push({ type, text: "" });
    }
    const existing = item.blocks[contentIndex];
    if (!existing || existing.type !== type) {
      item.blocks[contentIndex] = { type, text: existing?.text ?? "" };
    }
    return item.blocks[contentIndex];
  }

  #mergeUsage(patch) {
    const next = { ...this.meta.usage };
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) next[k] = v;
    }
    if (
      patch.inputTokens !== undefined ||
      patch.cacheReadTokens !== undefined ||
      patch.cacheWriteTokens !== undefined
    ) {
      const computed = computeCacheHitRate(
        next.inputTokens,
        next.cacheReadTokens,
        next.cacheWriteTokens
      );
      if (computed !== null) next.cacheHitRate = computed;
    }
    if (patch.contextTokens !== undefined || patch.contextWindow !== undefined) {
      if (Number.isFinite(next.contextTokens) && next.contextTokens > 0 && Number.isFinite(next.contextWindow) && next.contextWindow > 0) {
        const pct = computeContextPercent(next.contextTokens, next.contextWindow);
        if (pct !== null) next.contextPercent = pct;
      } else if (patch.contextTokens === null) {
        next.contextPercent = null;
      }
    }
    this.meta.usage = next;
  }

  #hydrateHistory(history) {
    for (const item of history) {
      if (item.role === "user") {
        pushUserItemReconcilingSkill(this.items, item);
        continue;
      }
      if (item.role === "tool" && item.toolCallId) {
        this.toolById.set(item.toolCallId, item);
      } else if (item.role === "assistant" && item.id) {
        this.assistantById.set(item.id, item);
      }
      this.items.push(item);
    }
  }
}
