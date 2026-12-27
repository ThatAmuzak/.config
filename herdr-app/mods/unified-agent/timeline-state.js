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
        if ((!Array.isArray(merged.media) || merged.media.length === 0) && Array.isArray(prev.media) && prev.media.length > 0) {
          merged.media = prev.media;
        }
        items[items.length - 1] = merged;
        return;
      }
    }
  }
  items.push(userItem);
}

const DEFAULT_CAPABILITIES = {
  streamsThinking: false,
  supportsSteer: false,
  supportsFollowUp: false,
  reportsCost: false,
  reportsCacheHit: false,
  reportsTps: false,
  reportsContextWindow: false,
  nativeDiffs: false,
  supportsModelSwitch: false,
  supportsEffortCycle: false,
};

function createEmptyUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: null,
    totalTokens: 0,
    cacheHitRate: null,
    costUsd: null,
    contextTokens: null,
    contextWindow: null,
    contextPercent: null,
    tps: null,
    turnDurationMs: null,
  };
}

export function createTimelineState() {
  return {
    meta: {
      id: null,
      harness: "",
      cwd: "",
      terminalId: "",
      sessionName: null,
      nativeSessionId: null,
      status: "connecting",
      streaming: false,
      compacting: false,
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
    },
    seq: 0,
    items: [],
    assistantById: new Map(),
    toolById: new Map(),
    activeAssistantId: null,
  };
}

function rebuildIndexes(state) {
  state.assistantById.clear();
  state.toolById.clear();
  state.activeAssistantId = null;
  for (const item of state.items) {
    if (!item) continue;
    if (item.role === "assistant" && item.id) {
      state.assistantById.set(item.id, item);
      if (!item.done) state.activeAssistantId = item.id;
    } else if (item.role === "tool" && (item.toolCallId || item.id)) {
      state.toolById.set(item.toolCallId || item.id, item);
    }
  }
}

export function applySnapshot(state, snapshot) {
  if (!snapshot || typeof snapshot !== "object") return;
  if (snapshot.session) {
    state.meta = {
      ...state.meta,
      ...snapshot.session,
      capabilities: { ...DEFAULT_CAPABILITIES, ...(snapshot.session.capabilities || {}) },
      usage: { ...state.meta.usage, ...(snapshot.session.usage || {}) },
      queue: snapshot.session.queue || { steering: [], followUp: [] },
    };
  }
  const rawItems = Array.isArray(snapshot.timeline) ? snapshot.timeline.map((it) => ({ ...it })) : [];
  state.items = [];
  for (const it of rawItems) {
    if (it && it.role === "user") pushUserItemReconcilingSkill(state.items, it);
    else state.items.push(it);
  }
  state.seq = Number.isInteger(snapshot.seq) ? snapshot.seq : 0;
  rebuildIndexes(state);
  if (Array.isArray(snapshot.events)) {
    for (const ev of snapshot.events) applyEvent(state, ev);
  }
}

function ensureAssistant(state, messageId, ts) {
  const id = messageId || state.activeAssistantId || `assistant-${state.seq}`;
  let item = state.assistantById.get(id);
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
    state.assistantById.set(id, item);
    state.items.push(item);
  }
  state.activeAssistantId = id;
  return item;
}

function finalizeActiveAssistant(state) {
  if (state.activeAssistantId) {
    const active = state.assistantById.get(state.activeAssistantId);
    if (active) active.done = true;
    state.activeAssistantId = null;
  }
  for (let i = state.items.length - 1; i >= 0; i--) {
    const item = state.items[i];
    if (item && item.role === "assistant" && !item.done) {
      item.done = true;
    }
  }
}

function ensureBlock(item, idx, type) {
  while (item.blocks.length <= idx) {
    item.blocks.push({ type, text: "" });
  }
  if (!item.blocks[idx] || item.blocks[idx].type !== type) {
    item.blocks[idx] = { type, text: item.blocks[idx]?.text ?? "" };
  }
  return item.blocks[idx];
}

function mergeUsage(meta, patch) {
  const next = { ...meta.usage };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v !== undefined) next[k] = v;
  }
  if (
    Number.isFinite(next.contextTokens) &&
    next.contextTokens > 0 &&
    Number.isFinite(next.contextWindow) &&
    next.contextWindow > 0
  ) {
    next.contextPercent = Math.max(0, Math.min(100, (next.contextTokens / next.contextWindow) * 100));
  }
  meta.usage = next;
}

export function applyEvent(state, event) {
  if (!event || typeof event !== "object") return { changed: false, fileEdited: false, turnCompleted: false };
  if (Number.isInteger(event.seq)) {
    if (event.seq <= state.seq) return { changed: false, fileEdited: false, turnCompleted: false };
    state.seq = event.seq;
  }

  let fileEdited = false;
  let turnCompleted = false;
  const meta = state.meta;

  switch (event.type) {
    case "session_ready": {
      if (event.replace) {
        state.items = [];
        rebuildIndexes(state);
      }
      meta.status = "idle";
      if (event.capabilities) meta.capabilities = { ...DEFAULT_CAPABILITIES, ...event.capabilities };
      if (event.nativeSessionId !== undefined) meta.nativeSessionId = event.nativeSessionId;
      if (event.sessionName !== undefined) meta.sessionName = event.sessionName;
      if (event.model !== undefined) meta.model = event.model;
      if (event.thinkingLevel !== undefined) meta.thinkingLevel = event.thinkingLevel;
      if (Array.isArray(event.availableModels)) meta.availableModels = event.availableModels;
      if (Array.isArray(event.availableThinkingLevels)) meta.availableThinkingLevels = event.availableThinkingLevels;
      if (Array.isArray(event.commands)) meta.commands = event.commands;
      if (event.startupContext !== undefined) meta.startupContext = event.startupContext;
      if (event.usage) mergeUsage(meta, event.usage);
      break;
    }

    case "session_reset": {
      state.items = Array.isArray(event.history) && event.history.length > 0
        ? event.history.map((it) => ({ ...it }))
        : [];
      rebuildIndexes(state);
      meta.status = "idle";
      meta.streaming = false;
      meta.compacting = false;
      meta.queue = { steering: [], followUp: [] };
      meta.pendingRequests = [];
      meta.usage = createEmptyUsage();
      if (event.nativeSessionId !== undefined) meta.nativeSessionId = event.nativeSessionId;
      if (event.sessionFile !== undefined) meta.sessionFile = event.sessionFile;
      if (event.sessionName !== undefined) meta.sessionName = event.sessionName;
      if (event.model !== undefined) meta.model = event.model;
      if (event.provider !== undefined) meta.provider = event.provider;
      if (event.thinkingLevel !== undefined) meta.thinkingLevel = event.thinkingLevel;
      if (Array.isArray(event.availableModels)) meta.availableModels = event.availableModels;
      if (Array.isArray(event.availableThinkingLevels)) {
        meta.availableThinkingLevels = event.availableThinkingLevels;
      }
      if (Array.isArray(event.commands)) meta.commands = event.commands;
      if (event.startupContext !== undefined) meta.startupContext = event.startupContext;
      if (event.usage) mergeUsage(meta, event.usage);
      break;
    }

    case "state_update": {
      if (event.status !== undefined) meta.status = event.status;
      if (event.streaming !== undefined) meta.streaming = Boolean(event.streaming);
      if (event.compacting !== undefined) meta.compacting = Boolean(event.compacting);
      if (event.model !== undefined) meta.model = event.model;
      if (event.thinkingLevel !== undefined) meta.thinkingLevel = event.thinkingLevel;
      if (event.sessionName !== undefined) meta.sessionName = event.sessionName;
      if (Array.isArray(event.availableModels)) meta.availableModels = event.availableModels;
      if (Array.isArray(event.availableThinkingLevels)) meta.availableThinkingLevels = event.availableThinkingLevels;
      if (event.startupContext !== undefined) meta.startupContext = event.startupContext;
      break;
    }

    case "turn_started": {
      meta.status = "working";
      meta.streaming = true;
      break;
    }

    case "turn_completed": {
      meta.streaming = false;
      meta.status = event.aborted ? "idle" : event.error ? "error" : "idle";
      finalizeActiveAssistant(state);
      if (event.usage) mergeUsage(meta, event.usage);
      turnCompleted = true;
      break;
    }

    case "user_message": {
      const userItem = {
        id: event.messageId || `user-${state.seq}`,
        role: "user",
        text: event.text ?? "",
        delivery: event.delivery ?? "prompt",
        ts: event.ts ?? Date.now(),
      };
      if (Array.isArray(event.media) && event.media.length > 0) {
        userItem.media = event.media;
      }
      pushUserItemReconcilingSkill(state.items, userItem);
      break;
    }

    case "message_start": {
      if (event.role === "assistant") {
        const item = ensureAssistant(state, event.messageId, event.ts);
        if (event.model) item.model = event.model;
      } else if (event.role === "user") {
        const existing = event.messageId
          ? state.items.find((it) => it.role === "user" && it.id === event.messageId)
          : null;
        const hasMedia = Array.isArray(event.media) && event.media.length > 0;
        if (!existing && (typeof event.text === "string" || hasMedia)) {
          const userItem = {
            id: event.messageId || `user-${state.seq}`,
            role: "user",
            text: event.text ?? "",
            ts: event.ts ?? Date.now(),
          };
          if (hasMedia) userItem.media = event.media;
          pushUserItemReconcilingSkill(state.items, userItem);
        }
      }
      break;
    }

    case "text_delta": {
      const item = ensureAssistant(state, event.messageId, event.ts);
      const idx = Number.isInteger(event.contentIndex) ? event.contentIndex : 0;
      const block = ensureBlock(item, idx, "text");
      block.text += event.delta ?? "";
      item.text = item.blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
      break;
    }

    case "thinking_delta": {
      const item = ensureAssistant(state, event.messageId, event.ts);
      const idx = Number.isInteger(event.contentIndex) ? event.contentIndex : 0;
      const block = ensureBlock(item, idx, "thinking");
      block.text += event.delta ?? "";
      item.thinking = item.blocks.filter((b) => b.type === "thinking").map((b) => b.text).join("\n");
      break;
    }

    case "message_end": {
      if (event.role === "assistant") {
        const item = ensureAssistant(state, event.messageId, event.ts);
        item.done = true;
        item.stopReason = event.stopReason ?? item.stopReason ?? null;
        if (Array.isArray(event.blocks)) {
          item.blocks = event.blocks.map((b) =>
            b && b.media
              ? { type: b.type || b.media.kind || "media", media: b.media }
              : { type: b.type, text: b.text ?? "" }
          );
          item.thinking = item.blocks.filter((b) => b.type === "thinking").map((b) => b.text).join("\n");
          item.text = item.blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
        } else {
          if (typeof event.thinking === "string") item.thinking = event.thinking;
          if (typeof event.text === "string") item.text = event.text;
          const synced = [];
          if (item.thinking) synced.push({ type: "thinking", text: item.thinking });
          if (item.text) synced.push({ type: "text", text: item.text });
          item.blocks = synced;
        }
        if (Array.isArray(event.media) && event.media.length > 0) {
          item.media = event.media;
        }
        if (event.errorMessage) item.errorMessage = event.errorMessage;
        if (event.usage) mergeUsage(meta, event.usage);
        state.activeAssistantId = null;
      }
      break;
    }

    case "tool_start": {
      const id = event.toolCallId || `tool-${state.seq}`;
      let item = state.toolById.get(id);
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
          startedAt: event.ts ?? Date.now(),
          ts: event.ts ?? Date.now(),
        };
        state.toolById.set(id, item);
        state.items.push(item);
      } else {
        item.toolName = event.toolName || item.toolName;
        item.args = event.args ?? item.args;
        item.status = "running";
        if (Array.isArray(event.diffs)) item.diffs = event.diffs;
        if (event.filePath) item.filePath = event.filePath;
      }
      break;
    }

    case "tool_update": {
      const id = event.toolCallId;
      if (id) {
        let item = state.toolById.get(id);
        if (!item) {
          item = {
            id,
            role: "tool",
            toolCallId: id,
            toolName: event.toolName || "tool",
            args: event.args ?? {},
            status: "running",
            output: "",
            diffs: [],
            isError: false,
            exitCode: null,
            durationMs: null,
            filePath: event.filePath ?? null,
            startedAt: event.ts ?? Date.now(),
            ts: event.ts ?? Date.now(),
          };
          state.toolById.set(id, item);
          state.items.push(item);
        }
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
      const id = event.toolCallId || `tool-${state.seq}`;
      let item = state.toolById.get(id);
      if (!item) {
        item = {
          id,
          role: "tool",
          toolCallId: id,
          toolName: event.toolName || "tool",
          args: event.args ?? {},
          status: "running",
          output: "",
          diffs: [],
          isError: false,
          exitCode: null,
          durationMs: null,
          filePath: event.filePath ?? null,
          startedAt: event.ts ?? Date.now(),
          ts: event.ts ?? Date.now(),
        };
        state.toolById.set(id, item);
        state.items.push(item);
      }
      item.status = event.type === "tool_error" ? "error" : "done";
      item.isError = event.type === "tool_error";
      if (event.args !== undefined) item.args = event.args;
      if (typeof event.output === "string") item.output = event.output;
      if (Array.isArray(event.diffs)) item.diffs = event.diffs;
      if (Array.isArray(event.media) && event.media.length > 0) item.media = event.media;
      if (Number.isInteger(event.exitCode)) item.exitCode = event.exitCode;
      if (Number.isFinite(event.durationMs)) item.durationMs = event.durationMs;
      if (event.filePath) item.filePath = event.filePath;
      item.completedAt = event.ts ?? Date.now();
      if (item.diffs.length > 0 || (item.filePath && /edit|write|replace|create/i.test(item.toolName))) {
        fileEdited = true;
      }
      break;
    }

    case "usage_update": {
      if (event.usage) mergeUsage(meta, event.usage);
      break;
    }

    case "commands_update": {
      if (Array.isArray(event.commands)) meta.commands = event.commands;
      break;
    }

    case "queue_update": {
      meta.queue = {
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
        options: event.options,
        placeholder: event.placeholder,
        prefill: event.prefill,
        timeout: event.timeout,
        requestedSchema: event.requestedSchema,
        ts: event.ts ?? Date.now(),
      };
      meta.pendingRequests = [...meta.pendingRequests.filter((r) => r.requestId !== req.requestId), req];
      meta.status = "blocked";
      break;
    }

    case "request_resolved": {
      meta.pendingRequests = meta.pendingRequests.filter((r) => r.requestId !== event.requestId);
      if (meta.pendingRequests.length === 0 && meta.status === "blocked") {
        meta.status = meta.streaming ? "working" : "idle";
      }
      break;
    }

    case "notice": {
      state.items.push({
        id: `notice-${state.seq}`,
        role: "notice",
        level: event.level || "info",
        text: event.message || event.text || "",
        ts: event.ts ?? Date.now(),
      });
      break;
    }

    case "error": {
      state.items.push({
        id: `error-${state.seq}`,
        role: "error",
        text: event.message || event.error || "Unknown error",
        ts: event.ts ?? Date.now(),
      });
      if (event.fatal) {
        meta.streaming = false;
        meta.queue = { steering: [], followUp: [] };
        finalizeActiveAssistant(state);
        meta.status = "error";
      }
      break;
    }

    case "session_closed": {
      meta.status = "closed";
      meta.streaming = false;
      finalizeActiveAssistant(state);
      meta.pendingRequests = [];
      meta.queue = { steering: [], followUp: [] };
      break;
    }

    default:
      return { changed: false, fileEdited: false, turnCompleted: false };
  }

  return { changed: true, fileEdited, turnCompleted };
}
