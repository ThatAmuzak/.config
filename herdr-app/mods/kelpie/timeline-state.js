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
      space: null,
      spaceName: null,
      isSubagent: false,
      sessionName: null,
      nativeSessionId: null,
      sessionFile: null,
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
    activeTurnStartedAt: null,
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

let nextItemRev = 1;
function bumpRev(item) {
  if (item && typeof item === "object") item._rev = nextItemRev++;
  return item;
}

function syncAssistantBlockText(item, type, singleBlock) {
  if (item.blocks.length === 1 && singleBlock && singleBlock.type === type) {
    if (type === "text") item.text = singleBlock.text;
    else item.thinking = singleBlock.text;
    return;
  }
  let count = 0;
  for (let i = 0; i < item.blocks.length; i++) {
    if (item.blocks[i]?.type === type) count += 1;
  }
  if (count === 1 && singleBlock) {
    if (type === "text") item.text = singleBlock.text;
    else item.thinking = singleBlock.text;
    return;
  }
  const sep = type === "thinking" ? "\n" : "";
  let out = "";
  let first = true;
  for (let i = 0; i < item.blocks.length; i++) {
    const b = item.blocks[i];
    if (b?.type !== type) continue;
    if (!first && sep) out += sep;
    out += b.text;
    first = false;
  }
  if (type === "text") item.text = out;
  else item.thinking = out;
}

function hydrateItems(state, rawItems) {
  state.items = [];
  for (const raw of rawItems) {
    if (!raw) continue;
    const item = bumpRev({ ...raw });
    if (item.role === "user") pushUserItemReconcilingSkill(state.items, item);
    else state.items.push(item);
  }
  rebuildIndexes(state);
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
  const isDelta = snapshot.mode === "delta" && !Array.isArray(snapshot.timeline);
  if (!isDelta) {
    hydrateItems(state, Array.isArray(snapshot.timeline) ? snapshot.timeline : []);
    state.seq = Number.isInteger(snapshot.seq) ? snapshot.seq : 0;
    state.activeTurnStartedAt = deriveActiveTurnStartedAt(state);
  }
  if (Array.isArray(snapshot.events)) {
    for (const ev of snapshot.events) applyEvent(state, ev);
  }
  if (isDelta && Number.isInteger(snapshot.seq) && snapshot.seq > state.seq) {
    state.seq = snapshot.seq;
  }
}

function ensureAssistant(state, messageId, ts) {
  const id = messageId || state.activeAssistantId || `assistant-${state.seq}`;
  let item = state.assistantById.get(id);
  if (!item) {
    item = bumpRev({
      id,
      role: "assistant",
      blocks: [],
      text: "",
      thinking: "",
      done: false,
      stopReason: null,
      ts: ts ?? Date.now(),
    });
    state.assistantById.set(id, item);
    state.items.push(item);
  }
  state.activeAssistantId = id;
  return item;
}

function ensureTool(state, id, event) {
  let item = state.toolById.get(id);
  if (!item) {
    item = bumpRev({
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
    });
    state.toolById.set(id, item);
    state.items.push(item);
  }
  return item;
}

function deriveActiveTurnStartedAt(state) {
  if (!state?.meta?.streaming) return null;
  for (let i = state.items.length - 1; i >= 0; i--) {
    const it = state.items[i];
    if (!it) continue;
    if (it.role === "turn_summary") return null;
    if (it.role === "user" && it.delivery !== "steer") {
      return Number.isFinite(it.ts) && it.ts > 0 ? it.ts : null;
    }
  }
  return null;
}

function hasActivityInCurrentTurn(items) {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (!it) continue;
    if (it.role === "turn_summary") break;
    if (it.role === "assistant" || it.role === "tool") return true;
    if (it.role === "user" && it.delivery !== "steer") break;
  }
  return false;
}

function finalizeActiveAssistant(state) {
  if (state.activeAssistantId) {
    const active = state.assistantById.get(state.activeAssistantId);
    if (active && !active.done) {
      active.done = true;
      bumpRev(active);
    }
    state.activeAssistantId = null;
  }
  for (let i = state.items.length - 1; i >= 0; i--) {
    const item = state.items[i];
    if (item && item.role === "assistant" && !item.done) {
      item.done = true;
      bumpRev(item);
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
  if (!patch || typeof patch !== "object") return;
  const next = { ...meta.usage };
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) next[k] = v;
  }
  if (
    patch.inputTokens !== undefined ||
    patch.cacheReadTokens !== undefined ||
    patch.cacheWriteTokens !== undefined
  ) {
    const inp = Number.isFinite(next.inputTokens) ? Math.max(0, next.inputTokens) : 0;
    const read = Number.isFinite(next.cacheReadTokens) ? Math.max(0, next.cacheReadTokens) : 0;
    const write = Number.isFinite(next.cacheWriteTokens) ? Math.max(0, next.cacheWriteTokens) : 0;
    const denom = inp + read + write;
    if (denom > 0) next.cacheHitRate = read / denom;
  }
  if (patch.contextTokens !== undefined || patch.contextWindow !== undefined) {
    if (
      Number.isFinite(next.contextTokens) &&
      next.contextTokens > 0 &&
      Number.isFinite(next.contextWindow) &&
      next.contextWindow > 0
    ) {
      next.contextPercent = Math.max(0, Math.min(100, (next.contextTokens / next.contextWindow) * 100));
    } else if (patch.contextTokens === null) {
      next.contextPercent = null;
    }
  }
  meta.usage = next;
}

export function applyEvent(state, event) {
  if (!event || typeof event !== "object") {
    return { changed: false, fileEdited: false, turnCompleted: false, sessionReset: false };
  }
  if (Number.isInteger(event.seq)) {
    if (event.seq <= state.seq) {
      return { changed: false, fileEdited: false, turnCompleted: false, sessionReset: false };
    }
    state.seq = event.seq;
  }

  let fileEdited = false;
  let turnCompleted = false;
  let sessionReset = false;
  const meta = state.meta;

  switch (event.type) {
    case "session_ready": {
      if (event.replace) {
        state.items = [];
        state.activeTurnStartedAt = null;
        rebuildIndexes(state);
      }
      meta.status = "idle";
      if (event.capabilities) meta.capabilities = { ...DEFAULT_CAPABILITIES, ...event.capabilities };
      if (event.nativeSessionId !== undefined) meta.nativeSessionId = event.nativeSessionId;
      if (event.sessionFile !== undefined) meta.sessionFile = event.sessionFile;
      if (event.sessionName !== undefined) {
        if (event.sessionName !== null || !meta.isSubagent || !meta.sessionName) {
          meta.sessionName = event.sessionName;
        }
      }
      if (event.model !== undefined) meta.model = event.model;
      if (event.thinkingLevel !== undefined) meta.thinkingLevel = event.thinkingLevel;
      if (Array.isArray(event.availableModels)) meta.availableModels = event.availableModels;
      if (Array.isArray(event.availableThinkingLevels)) meta.availableThinkingLevels = event.availableThinkingLevels;
      if (Array.isArray(event.commands)) meta.commands = event.commands;
      if (event.startupContext !== undefined) meta.startupContext = event.startupContext;
      if (Array.isArray(event.history) && event.history.length > 0 && state.items.length === 0) {
        hydrateItems(state, event.history);
      }
      if (event.usage) mergeUsage(meta, event.usage);
      break;
    }

    case "session_reset": {
      sessionReset = true;
      hydrateItems(state, Array.isArray(event.history) ? event.history : []);
      state.activeTurnStartedAt = null;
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
      if (event.sessionFile !== undefined) meta.sessionFile = event.sessionFile;
      if (event.nativeSessionId !== undefined) meta.nativeSessionId = event.nativeSessionId;
      if (event.sessionName !== undefined) meta.sessionName = event.sessionName;
      if (event.space !== undefined) {
        const prevSpace = meta.space;
        meta.space = event.space;
        if (event.spaceName === undefined && event.space !== prevSpace) {
          meta.spaceName = null;
        }
      }
      if (event.spaceName !== undefined) meta.spaceName = event.spaceName;
      if (Array.isArray(event.availableModels)) meta.availableModels = event.availableModels;
      if (Array.isArray(event.availableThinkingLevels)) meta.availableThinkingLevels = event.availableThinkingLevels;
      if (event.startupContext !== undefined) meta.startupContext = event.startupContext;
      break;
    }

    case "turn_started": {
      meta.status = "working";
      meta.streaming = true;
      if (!Number.isFinite(state.activeTurnStartedAt) || state.activeTurnStartedAt <= 0) {
        state.activeTurnStartedAt = Number.isFinite(event.ts) && event.ts > 0 ? event.ts : Date.now();
      }
      break;
    }

    case "turn_completed": {
      const ts = Number.isFinite(event.ts) && event.ts > 0 ? event.ts : Date.now();
      const startedAt = state.activeTurnStartedAt;
      let turnDurationMs = null;
      if (Number.isFinite(event.turnDurationMs) && event.turnDurationMs >= 0) {
        turnDurationMs = Math.round(event.turnDurationMs);
      } else if (Number.isFinite(event.usage?.turnDurationMs) && event.usage.turnDurationMs >= 0) {
        turnDurationMs = Math.round(event.usage.turnDurationMs);
      } else if (Number.isFinite(startedAt) && startedAt > 0 && ts >= startedAt) {
        turnDurationMs = Math.max(0, Math.round(ts - startedAt));
      }
      state.activeTurnStartedAt = null;
      meta.streaming = false;
      meta.status = event.aborted ? "idle" : event.error ? "error" : "idle";
      finalizeActiveAssistant(state);
      if (event.usage) mergeUsage(meta, event.usage);
      if (!event.aborted && !event.error) {
        const summaryFromEvent =
          event.turnSummaryItem && event.turnSummaryItem.role === "turn_summary"
            ? event.turnSummaryItem
            : null;
        const summaryId = summaryFromEvent?.id || `turn-summary-${state.seq}`;
        const alreadyExists = state.items.some(
          (it) => it && it.role === "turn_summary" && it.id === summaryId
        );
        const durMs = Number.isFinite(summaryFromEvent?.durationMs)
          ? summaryFromEvent.durationMs
          : turnDurationMs;
        if (!alreadyExists && durMs !== null && hasActivityInCurrentTurn(state.items)) {
          state.items.push(
            bumpRev({
              id: summaryId,
              role: "turn_summary",
              durationMs: durMs,
              ts: Number.isFinite(summaryFromEvent?.ts) ? summaryFromEvent.ts : ts,
            })
          );
        }
      }
      turnCompleted = true;
      break;
    }

    case "user_message": {
      if (!meta.streaming && event.delivery !== "steer") {
        state.activeTurnStartedAt = Number.isFinite(event.ts) && event.ts > 0 ? event.ts : Date.now();
      }
      const userItem = bumpRev({
        id: event.messageId || `user-${state.seq}`,
        role: "user",
        text: event.text ?? "",
        delivery: event.delivery ?? "prompt",
        ts: event.ts ?? Date.now(),
      });
      if (Array.isArray(event.media) && event.media.length > 0) {
        userItem.media = event.media;
      }
      pushUserItemReconcilingSkill(state.items, userItem);
      break;
    }

    case "message_start": {
      if (event.role === "assistant") {
        const item = ensureAssistant(state, event.messageId, event.ts);
        if (event.model) {
          item.model = event.model;
          bumpRev(item);
        }
      } else if (event.role === "user") {
        const existing = event.messageId
          ? state.items.find((it) => it.role === "user" && it.id === event.messageId)
          : null;
        const hasMedia = Array.isArray(event.media) && event.media.length > 0;
        if (!existing && (typeof event.text === "string" || hasMedia)) {
          const userItem = bumpRev({
            id: event.messageId || `user-${state.seq}`,
            role: "user",
            text: event.text ?? "",
            ts: event.ts ?? Date.now(),
          });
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
      syncAssistantBlockText(item, "text", block);
      bumpRev(item);
      break;
    }

    case "thinking_delta": {
      const item = ensureAssistant(state, event.messageId, event.ts);
      const idx = Number.isInteger(event.contentIndex) ? event.contentIndex : 0;
      const block = ensureBlock(item, idx, "thinking");
      block.text += event.delta ?? "";
      syncAssistantBlockText(item, "thinking", block);
      bumpRev(item);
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
          syncAssistantBlockText(item, "thinking", null);
          syncAssistantBlockText(item, "text", null);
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
        bumpRev(item);
        state.activeAssistantId = null;
      }
      break;
    }

    case "tool_start": {
      const id = event.toolCallId || `tool-${state.seq}`;
      const item = ensureTool(state, id, event);
      item.toolName = event.toolName || item.toolName;
      item.args = event.args ?? item.args;
      item.status = "running";
      if (Array.isArray(event.diffs)) item.diffs = event.diffs;
      if (Array.isArray(event.media) && event.media.length > 0) item.media = event.media;
      if (event.filePath) item.filePath = event.filePath;
      bumpRev(item);
      break;
    }

    case "tool_update": {
      const id = event.toolCallId;
      if (id) {
        const item = ensureTool(state, id, event);
        if (event.args !== undefined) item.args = event.args;
        if (typeof event.partialOutput === "string") item.output = event.partialOutput;
        else if (typeof event.output === "string") item.output = event.output;
        if (Array.isArray(event.diffs)) item.diffs = event.diffs;
        if (Array.isArray(event.media) && event.media.length > 0) item.media = event.media;
        if (Number.isInteger(event.exitCode)) item.exitCode = event.exitCode;
        if (event.filePath) item.filePath = event.filePath;
        bumpRev(item);
      }
      break;
    }

    case "tool_done":
    case "tool_error": {
      const id = event.toolCallId || `tool-${state.seq}`;
      const item = ensureTool(state, id, event);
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
      bumpRev(item);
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
      state.items.push(
        bumpRev({
          id: `notice-${state.seq}`,
          role: "notice",
          level: event.level || "info",
          text: event.message || event.text || "",
          ts: event.ts ?? Date.now(),
        })
      );
      break;
    }

    case "error": {
      state.items.push(
        bumpRev({
          id: `error-${state.seq}`,
          role: "error",
          text: event.message || event.error || "Unknown error",
          ts: event.ts ?? Date.now(),
        })
      );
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
      return { changed: false, fileEdited: false, turnCompleted: false, sessionReset: false };
  }

  return { changed: true, fileEdited, turnCompleted, sessionReset };
}
