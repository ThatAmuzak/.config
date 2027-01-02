import crypto from "node:crypto";
import { extractTextMediaPaths } from "./media.mjs";
import {
  DEFAULT_CAPABILITIES,
  computeCacheHitRate,
  computeContextPercent,
  createEmptyUsage,
  normalizeCapabilities,
} from "./protocol.mjs";
import {
  createSubagentCompletionTracker,
  getCompletionSnapshot,
  recordEvent as recordSubagentCompletionEvent,
  recordOutboundReport as recordSubagentOutboundReport,
} from "./subagent-completion.mjs";

function createTimelineEpoch() {
  return crypto.randomBytes(6).toString("hex");
}

const MAX_EVENT_LOG = 6000;
const EVENT_LOG_RECENT_UNCOMPACTED = 200;
const MAX_HYDRATE_BYTES = 512 * 1024;
const DEFAULT_MOBILE_OUTPUT_BYTES = 1024;
const DEFAULT_MOBILE_TAIL_LINES = 12;
const DEFAULT_MOBILE_DIFF_LINES = 12;
const DEFAULT_MOBILE_THINKING_CHARS = 300;
const DEFAULT_MOBILE_ARG_STR_CHARS = 256;

const COLLAPSED_BY_DEFAULT_TOOLS = new Set([
  "read",
  "read_file",
  "grep",
  "grep_search",
  "glob",
  "find",
  "find_by_name",
  "list_dir",
  "list_files",
  "ls",
  "search",
]);

const SUMMARY_ARG_KEYS = new Set([
  "path",
  "file_path",
  "filePath",
  "Path",
  "target_file",
  "TargetFile",
  "offset",
  "limit",
  "StartLine",
  "EndLine",
  "command",
  "CommandLine",
  "pattern",
  "query",
  "SearchPath",
  "DirectoryPath",
  "tool",
  "action",
]);

export function isCollapsedByDefaultTool(toolName) {
  return COLLAPSED_BY_DEFAULT_TOOLS.has(String(toolName || "").trim().toLowerCase());
}

export function countLines(text) {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

export function sliceUtf8Safe(text, maxBytes) {
  const buf = Buffer.from(String(text || ""), "utf8");
  if (buf.length <= maxBytes) return { text: String(text || ""), truncated: false, bytes: buf.length };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return {
    text: buf.subarray(0, end).toString("utf8"),
    truncated: true,
    bytes: buf.length,
  };
}

export function projectSlimArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { args: null, argsTruncated: false };
  }
  const out = {};
  let truncated = false;
  for (const [k, v] of Object.entries(args)) {
    if (!SUMMARY_ARG_KEYS.has(k)) {
      truncated = true;
      continue;
    }
    if (typeof v === "string" && v.length > DEFAULT_MOBILE_ARG_STR_CHARS) {
      out[k] = v.slice(0, DEFAULT_MOBILE_ARG_STR_CHARS);
      truncated = true;
    } else if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
    } else {
      truncated = true;
    }
  }
  return { args: out, argsTruncated: truncated };
}

export function projectOutputTail(output, maxLines = DEFAULT_MOBILE_TAIL_LINES, maxBytes = DEFAULT_MOBILE_OUTPUT_BYTES) {
  const raw = typeof output === "string" ? output : "";
  if (!raw) return "";
  const lines = raw.split(/\r?\n/);
  const tailLines = lines.length > maxLines ? lines.slice(-maxLines) : lines;
  const joined = tailLines.join("\n");
  const buf = Buffer.from(joined, "utf8");
  if (buf.length <= maxBytes) return joined;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

export function projectOutputPreview(output, maxBytes = DEFAULT_MOBILE_OUTPUT_BYTES) {
  const raw = typeof output === "string" ? output : "";
  const outL = countLines(raw);
  const sliced = sliceUtf8Safe(raw, maxBytes);
  return {
    output: sliced.text,
    outputTruncated: sliced.truncated,
    outputBytes: sliced.bytes,
    outputLines: outL,
  };
}

function splitDiffLines(text) {
  if (!text) return [];
  return String(text).replace(/\r\n/g, "\n").split("\n");
}

function countUnifiedDiffStats(text) {
  let added = 0;
  let removed = 0;
  const lines = splitDiffLines(text);
  for (const line of lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed, lineCount: lines.length };
}

export function projectDiffsPreview(diffs, maxLines = DEFAULT_MOBILE_DIFF_LINES) {
  if (!Array.isArray(diffs) || diffs.length === 0) {
    return { diffs: [], diffTruncated: false, diffAdded: 0, diffRemoved: 0 };
  }
  let totalAdded = 0;
  let totalRemoved = 0;
  let truncated = false;
  let remaining = maxLines;
  const out = [];

  for (const d of diffs) {
    if (!d || typeof d !== "object") continue;
    const rawUnified = typeof d.unified === "string"
      ? d.unified
      : typeof d.diff === "string"
        ? d.diff
        : typeof d.patch === "string"
          ? d.patch
          : null;

    if (rawUnified !== null) {
      const stats = countUnifiedDiffStats(rawUnified);
      totalAdded += stats.added;
      totalRemoved += stats.removed;
      if (remaining > 0) {
        const lines = splitDiffLines(rawUnified);
        const take = lines.slice(0, remaining);
        remaining -= take.length;
        if (lines.length > take.length) truncated = true;
        const entry = { path: d.path ?? null };
        if (typeof d.unified === "string") entry.unified = take.join("\n");
        else if (typeof d.diff === "string") entry.diff = take.join("\n");
        else entry.patch = take.join("\n");
        out.push(entry);
      } else {
        truncated = true;
      }
      continue;
    }

    const oldLines = typeof d.oldText === "string" ? splitDiffLines(d.oldText) : [];
    const newLines = typeof d.newText === "string" ? splitDiffLines(d.newText) : [];
    totalRemoved += oldLines.length;
    totalAdded += newLines.length;
    if (remaining > 0) {
      const maxOld = Math.min(oldLines.length, Math.max(1, Math.floor(remaining / 2)));
      const maxNew = Math.min(newLines.length, Math.max(1, remaining - maxOld));
      remaining -= maxOld + maxNew;
      if (oldLines.length > maxOld || newLines.length > maxNew) truncated = true;
      out.push({
        path: d.path ?? null,
        oldText: oldLines.slice(0, maxOld).join("\n"),
        newText: newLines.slice(0, maxNew).join("\n"),
      });
    } else {
      truncated = true;
    }
  }

  return { diffs: out, diffTruncated: truncated, diffAdded: totalAdded, diffRemoved: totalRemoved };
}

export function projectItemForMobile(
  item,
  {
    maxOutputBytes = DEFAULT_MOBILE_OUTPUT_BYTES,
    maxDiffLines = DEFAULT_MOBILE_DIFF_LINES,
    maxThinkingChars = DEFAULT_MOBILE_THINKING_CHARS,
  } = {}
) {
  if (!item || typeof item !== "object") return item;

  if (item.role === "assistant") {
    const out = {
      id: item.id,
      role: "assistant",
      text: item.text ?? "",
      done: item.done !== false,
      ts: item.ts ?? 0,
    };
    if (item.stopReason) out.stopReason = item.stopReason;
    if (item.errorMessage) out.errorMessage = item.errorMessage;
    if (Array.isArray(item.media) && item.media.length > 0) out.media = item.media;
    const rawThinking = typeof item.thinking === "string" ? item.thinking : "";
    if (rawThinking) {
      if (out.done && rawThinking.length > maxThinkingChars) {
        out.thinking = rawThinking.slice(0, maxThinkingChars);
        out.thinkingTruncated = true;
        out.thinkingBytes = Buffer.byteLength(rawThinking, "utf8");
      } else {
        out.thinking = rawThinking;
      }
    }
    // Omit blocks[] unless it carries inline media blocks that text/thinking alone cannot represent.
    if (Array.isArray(item.blocks) && item.blocks.some((b) => b && b.media)) {
      out.blocks = item.blocks;
    }
    return out;
  }

  if (item.role === "tool") {
    const { args, argsTruncated } = projectSlimArgs(item.args);
    const rawOutput = typeof item.output === "string" ? item.output : "";
    const outBytes = Buffer.byteLength(rawOutput, "utf8");
    const outLines = countLines(rawOutput);
    const stripOutput =
      item.status === "done" && !item.isError && isCollapsedByDefaultTool(item.toolName);

    let output;
    let outputTruncated;
    if (stripOutput) {
      output = "";
      outputTruncated = outBytes > 0;
    } else if (item.status === "running") {
      output = projectOutputTail(rawOutput, DEFAULT_MOBILE_TAIL_LINES, maxOutputBytes);
      outputTruncated = output.length < rawOutput.length;
    } else {
      const preview = projectOutputPreview(rawOutput, maxOutputBytes);
      output = preview.output;
      outputTruncated = preview.outputTruncated;
    }

    const diffProj = projectDiffsPreview(item.diffs, maxDiffLines);
    const out = {
      id: item.id,
      role: "tool",
      toolCallId: item.toolCallId || item.id,
      toolName: item.toolName || "tool",
      status: item.status || "done",
      isError: Boolean(item.isError),
      ts: item.ts ?? 0,
    };
    if (args) out.args = args;
    if (argsTruncated) out.argsTruncated = true;
    if (output) out.output = output;
    if (outputTruncated) {
      out.outputTruncated = true;
      out.outputBytes = outBytes;
      out.outputLines = outLines;
    }
    if (diffProj.diffs.length > 0) out.diffs = diffProj.diffs;
    if (diffProj.diffTruncated) out.diffTruncated = true;
    if (diffProj.diffAdded > 0) out.diffAdded = diffProj.diffAdded;
    if (diffProj.diffRemoved > 0) out.diffRemoved = diffProj.diffRemoved;
    if (Array.isArray(item.media) && item.media.length > 0) out.media = item.media;
    if (Number.isInteger(item.exitCode)) out.exitCode = item.exitCode;
    if (Number.isFinite(item.durationMs)) out.durationMs = item.durationMs;
    if (item.filePath) out.filePath = item.filePath;
    if (item.startedAt) out.startedAt = item.startedAt;
    if (item.completedAt) out.completedAt = item.completedAt;
    return out;
  }

  if (item.role === "turn_summary") {
    return {
      id: item.id,
      role: "turn_summary",
      durationMs: Number.isFinite(item.durationMs) ? item.durationMs : 0,
      ts: item.ts ?? 0,
    };
  }

  return item;
}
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
        return prev.id || null;
      }
    }
  }
  items.push(userItem);
  return null;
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
      draft: null,
      draftRev: 0,
      draftState: {
        text: "",
        rev: 0,
        reason: "none",
        updatedAt: 0,
        sourceClientId: null,
      },
      createdAt: now,
      updatedAt: now,
    };
    this.seq = 0;
    this.timelineEpoch = createTimelineEpoch();
    this.items = [];
    this.eventLog = [];
    this.itemIds = new Set();
    this.remappedMessageIds = new Map();
    this.assistantById = new Map();
    this.toolById = new Map();
    this.activeAssistantId = null;
    this.activeTurnStartedAt = null;
    this.subagentCompletion = createSubagentCompletionTracker({ sessionId: id });
  }

  apply(rawEvent) {
    this.seq += 1;
    const isRestoring = rawEvent?._restoring === true;
    const cleanedRaw = isRestoring ? { ...rawEvent } : rawEvent;
    if (isRestoring) delete cleanedRaw._restoring;
    const event = { ...cleanedRaw, seq: this.seq, sessionId: this.meta.id };
    this.meta.updatedAt = event.ts ?? Date.now();

    switch (event.type) {
      case "session_ready": {
        if (event.replace === true && !isRestoring) {
          this.#resetState();
        }
        const prevStatus = this.meta.status;
        const nextStatus =
          isRestoring && this.meta.pendingRequests.length > 0 ? "blocked" : "idle";
        this.meta.status = nextStatus;
        if (prevStatus !== nextStatus) this.meta.statusChangedAt = event.ts ?? Date.now();
        this.meta.capabilities = normalizeCapabilities(event.capabilities ?? this.meta.capabilities);
        if (event.nativeSessionId !== undefined && (!isRestoring || event.nativeSessionId !== null)) {
          this.meta.nativeSessionId = event.nativeSessionId;
        }
        if (event.sessionFile !== undefined && (!isRestoring || event.sessionFile !== null)) {
          this.meta.sessionFile = event.sessionFile;
        }
        if (event.sessionName !== undefined) {
          const keepExisting =
            (isRestoring && !event.sessionName && Boolean(this.meta.sessionName)) ||
            (event.sessionName === null && this.meta.isSubagent && Boolean(this.meta.sessionName));
          if (!keepExisting) {
            this.meta.sessionName = event.sessionName;
          }
        }
        if (event.model !== undefined && (!isRestoring || event.model !== null)) {
          this.meta.model = event.model;
        }
        if (event.thinkingLevel !== undefined && (!isRestoring || event.thinkingLevel !== null)) {
          this.meta.thinkingLevel = event.thinkingLevel;
        }
        if (Array.isArray(event.availableModels) && (!isRestoring || event.availableModels.length > 0)) {
          this.meta.availableModels = event.availableModels;
        }
        if (
          Array.isArray(event.availableThinkingLevels) &&
          (!isRestoring || event.availableThinkingLevels.length > 0)
        ) {
          this.meta.availableThinkingLevels = event.availableThinkingLevels;
        }
        if (Array.isArray(event.commands) && (!isRestoring || event.commands.length > 0)) {
          this.meta.commands = event.commands;
        }
        if (event.startupContext !== undefined && (!isRestoring || event.startupContext !== null)) {
          this.meta.startupContext = event.startupContext;
        }
        if (Array.isArray(event.history) && event.history.length > 0 && this.items.length === 0) {
          this.#hydrateHistory(event.history);
          this.timelineEpoch = createTimelineEpoch();
          event.historyHydrated = true;
        }
        if (event.usage) {
          if (isRestoring) this.#mergeUsageNonZero(event.usage);
          else this.#mergeUsage(event.usage);
        }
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
        if (!Number.isFinite(this.activeTurnStartedAt) || this.activeTurnStartedAt <= 0) {
          this.activeTurnStartedAt = ts;
        }
        break;
      }

      case "turn_completed": {
        const ts = event.ts ?? Date.now();
        const startedAt = this.activeTurnStartedAt;
        let turnDurationMs = null;
        if (Number.isFinite(startedAt) && startedAt > 0 && Number.isFinite(ts) && ts >= startedAt) {
          turnDurationMs = Math.max(0, Math.round(ts - startedAt));
        } else if (Number.isFinite(event.turnDurationMs) && event.turnDurationMs >= 0) {
          turnDurationMs = Math.round(event.turnDurationMs);
        } else if (Number.isFinite(event.usage?.turnDurationMs) && event.usage.turnDurationMs >= 0) {
          turnDurationMs = Math.round(event.usage.turnDurationMs);
        }
        this.activeTurnStartedAt = null;

        if (turnDurationMs !== null) {
          event.turnDurationMs = turnDurationMs;
          if (!event.usage) {
            event.usage = { turnDurationMs };
          } else if (event.usage.turnDurationMs === undefined || event.usage.turnDurationMs === null) {
            event.usage = { ...event.usage, turnDurationMs };
          }
        }

        this.meta.streaming = false;
        this.meta.turnCount += 1;
        this.meta.lastTurnCompletedAt = ts;
        const nextStatus = event.aborted ? "idle" : event.error ? "error" : "idle";
        if (nextStatus !== this.meta.status) this.meta.statusChangedAt = ts;
        this.meta.status = nextStatus;
        this.meta.idleSince = nextStatus === "idle" ? ts : null;
        this.activeAssistantId = null;
        this.remappedMessageIds.clear();
        if (event.usage) this.#mergeUsage(event.usage);

        if (!event.aborted && !event.error && turnDurationMs !== null && this.#hasActivityInCurrentTurn()) {
          const summaryId = this.#allocateUniqueId(`turn-summary-${this.seq}`);
          const summaryItem = {
            id: summaryId,
            role: "turn_summary",
            durationMs: turnDurationMs,
            ts,
          };
          this.itemIds.add(summaryId);
          this.items.push(summaryItem);
          event.turnSummaryItem = summaryItem;
        }
        break;
      }

      case "user_message": {
        if (!this.meta.streaming && event.delivery !== "steer") {
          this.activeTurnStartedAt = Number.isFinite(event.ts) && event.ts > 0 ? event.ts : Date.now();
        }
        const userId = this.#allocateUniqueId(event.messageId || `user-${this.seq}`);
        if (userId !== event.messageId) event.messageId = userId;
        const userItem = {
          id: userId,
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
        const replacedId = pushUserItemReconcilingSkill(this.items, userItem);
        if (replacedId) this.itemIds.delete(replacedId);
        this.itemIds.add(userId);
        break;
      }

      case "message_start": {
        if (event.role === "assistant") {
          const resolvedId = this.#resolveAssistantId(event.messageId);
          event.messageId = resolvedId;
          const item = this.#ensureAssistant(resolvedId, event.ts);
          if (event.model) item.model = event.model;
        } else if (event.role === "user") {
          const existing = event.messageId
            ? this.items.find((it) => it.role === "user" && it.id === event.messageId)
            : null;
          const hasMedia = Array.isArray(event.media) && event.media.length > 0;
          if (!existing && (typeof event.text === "string" || hasMedia)) {
            const userId = this.#allocateUniqueId(event.messageId || `user-${this.seq}`);
            if (userId !== event.messageId) event.messageId = userId;
            const userItem = {
              id: userId,
              role: "user",
              text: event.text ?? "",
              ts: event.ts,
            };
            if (hasMedia) userItem.media = event.media;
            const replacedId = pushUserItemReconcilingSkill(this.items, userItem);
            if (replacedId) this.itemIds.delete(replacedId);
            this.itemIds.add(userId);
          }
        }
        break;
      }

      case "text_delta": {
        const resolvedId = this.#resolveAssistantId(event.messageId);
        event.messageId = resolvedId;
        const item = this.#ensureAssistant(resolvedId, event.ts);
        const idx = Number.isInteger(event.contentIndex) ? event.contentIndex : 0;
        const block = this.#ensureBlock(item, idx, "text");
        block.text += event.delta ?? "";
        if (item.blocks.length === 1) {
          item.text = block.text;
        } else {
          let textCount = 0;
          for (let i = 0; i < item.blocks.length; i++) {
            if (item.blocks[i]?.type === "text") textCount += 1;
          }
          if (textCount === 1) {
            item.text = block.text;
          } else {
            let joined = "";
            for (let i = 0; i < item.blocks.length; i++) {
              const b = item.blocks[i];
              if (b?.type === "text") joined += b.text;
            }
            item.text = joined;
          }
        }
        break;
      }

      case "thinking_delta": {
        const resolvedId = this.#resolveAssistantId(event.messageId);
        event.messageId = resolvedId;
        const item = this.#ensureAssistant(resolvedId, event.ts);
        const idx = Number.isInteger(event.contentIndex) ? event.contentIndex : 0;
        const block = this.#ensureBlock(item, idx, "thinking");
        block.text += event.delta ?? "";
        if (item.blocks.length === 1) {
          item.thinking = block.text;
        } else {
          let thinkingCount = 0;
          for (let i = 0; i < item.blocks.length; i++) {
            if (item.blocks[i]?.type === "thinking") thinkingCount += 1;
          }
          if (thinkingCount === 1) {
            item.thinking = block.text;
          } else {
            let joined = "";
            let first = true;
            for (let i = 0; i < item.blocks.length; i++) {
              const b = item.blocks[i];
              if (b?.type !== "thinking") continue;
              if (!first) joined += "\n";
              joined += b.text;
              first = false;
            }
            item.thinking = joined;
          }
        }
        break;
      }

      case "message_end": {
        if (event.role === "assistant") {
          const rawMessageId = event.messageId;
          const resolvedId = this.#resolveAssistantId(rawMessageId);
          event.messageId = resolvedId;
          const item = this.#ensureAssistant(resolvedId, event.ts);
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
          if (rawMessageId && this.remappedMessageIds.get(rawMessageId) === resolvedId) {
            this.remappedMessageIds.delete(rawMessageId);
          }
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
        if (Array.isArray(event.media) && event.media.length > 0) item.media = event.media;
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
        const noticeId = this.#allocateUniqueId(`notice-${this.seq}`);
        this.itemIds.add(noticeId);
        this.items.push({
          id: noticeId,
          role: "notice",
          level: event.level || "info",
          text: event.message || event.text || "",
          source: event.source || null,
          ts: event.ts,
        });
        break;
      }

      case "error": {
        const errorId = this.#allocateUniqueId(`error-${this.seq}`);
        this.itemIds.add(errorId);
        this.items.push({
          id: errorId,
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

    if (!isRestoring) {
      recordSubagentCompletionEvent(this.subagentCompletion, event);
    }

    this.eventLog.push(event);
    if (this.eventLog.length > MAX_EVENT_LOG) {
      this.#compactEventLog();
      if (this.eventLog.length > MAX_EVENT_LOG) {
        this.eventLog.splice(0, this.eventLog.length - MAX_EVENT_LOG);
      }
    }
    return event;
  }

  #compactEventLog() {
    const keepTail = Math.min(EVENT_LOG_RECENT_UNCOMPACTED, this.eventLog.length);
    const compactEnd = this.eventLog.length - keepTail;
    if (compactEnd <= 1) return;

    const compacted = [];
    for (let i = 0; i < compactEnd; i++) {
      const cur = this.eventLog[i];
      const prev = compacted.length > 0 ? compacted[compacted.length - 1] : null;
      if (
        prev &&
        (cur.type === "text_delta" || cur.type === "thinking_delta") &&
        prev.type === cur.type &&
        prev.messageId === cur.messageId &&
        (prev.contentIndex ?? 0) === (cur.contentIndex ?? 0)
      ) {
        compacted[compacted.length - 1] = {
          ...prev,
          delta: `${prev.delta ?? ""}${cur.delta ?? ""}`,
          fromSeq: prev.fromSeq ?? prev.seq,
          seq: cur.seq,
          ts: cur.ts ?? prev.ts,
        };
      } else {
        compacted.push(cur);
      }
    }
    for (let i = compactEnd; i < this.eventLog.length; i++) {
      compacted.push(this.eventLog[i]);
    }
    this.eventLog = compacted;
  }

  #extractItemPreviewText(item) {
    if (!item || typeof item !== "object") return "";
    let raw = typeof item.text === "string" ? item.text : "";
    if (!raw.trim() && Array.isArray(item.blocks)) {
      raw = item.blocks
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join(" ");
    }
    const compact = raw.replace(/\s+/g, " ").trim();
    if (!compact) return "";
    return compact.length > 140 ? `${compact.slice(0, 139)}…` : compact;
  }

  #computeLastPreview() {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      if (!item || item.role !== "assistant") continue;
      const preview = this.#extractItemPreviewText(item);
      if (preview) return preview;
    }
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      if (!item || item.role !== "user") continue;
      const preview = this.#extractItemPreviewText(item);
      if (preview) return preview;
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

  getReferencedMediaPaths() {
    const paths = new Set();
    const add = (val) => {
      if (typeof val === "string" && val.trim()) {
        paths.add(val.trim());
      }
    };
    const addFromText = (text) => {
      if (typeof text !== "string" || !text.trim()) return;
      for (const p of extractTextMediaPaths(text, this.meta.cwd)) {
        add(p);
      }
    };
    for (const item of this.items) {
      if (!item || typeof item !== "object") continue;
      if (Array.isArray(item.media)) {
        for (const m of item.media) {
          if (m && typeof m === "object") add(m.path);
        }
      }
      if (item.role === "user") {
        addFromText(item.text);
      } else if (item.role === "assistant") {
        if (Array.isArray(item.blocks) && item.blocks.length > 0) {
          for (const block of item.blocks) {
            if (block?.media?.path) add(block.media.path);
            else if (block?.type === "text" && block.text) addFromText(block.text);
          }
        } else {
          addFromText(item.text);
        }
      }
    }
    return Array.from(paths);
  }

  recordOutboundReport(info) {
    return recordSubagentOutboundReport(this.subagentCompletion, info);
  }

  recordCompletionEvent(event) {
    return recordSubagentCompletionEvent(this.subagentCompletion, event);
  }

  getSummary() {
    return {
      ...this.meta,
      seq: this.seq,
      timelineEpoch: this.timelineEpoch,
      timelineCount: this.items.length,
      lastPreview: this.#computeLastPreview(),
      ...(this.meta.isSubagent
        ? { subagentCompletion: getCompletionSnapshot(this.subagentCompletion) }
        : {}),
    };
  }

  canDeltaFrom(sinceSeq) {
    if (!Number.isInteger(sinceSeq) || sinceSeq < 0) return false;
    if (sinceSeq === this.seq) return true;
    if (this.eventLog.length === 0) return false;
    const first = this.eventLog[0];
    const earliest = first.fromSeq ?? first.seq;
    if (sinceSeq < earliest - 1 || sinceSeq > this.seq) return false;
    for (let i = 0; i < this.eventLog.length; i++) {
      const ev = this.eventLog[i];
      if (ev.fromSeq !== undefined && sinceSeq >= ev.fromSeq && sinceSeq < ev.seq) {
        return false;
      }
    }
    return true;
  }

  getDeltaEvents(sinceSeq) {
    return this.eventLog.filter((e) => (e.fromSeq ?? e.seq) > sinceSeq);
  }

  getTimelineTail(limit = 30, { mobile = true } = {}) {
    const clamped = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 30));
    const total = this.items.length;
    const start = Math.max(0, total - clamped);
    const slice = this.items.slice(start);
    return {
      items: mobile ? slice.map((it) => projectItemForMobile(it)) : slice,
      hasOlder: start > 0,
      oldestId: slice.length > 0 ? slice[0].id : null,
      latestId: slice.length > 0 ? slice[slice.length - 1].id : null,
      total,
      timelineEpoch: this.timelineEpoch,
    };
  }

  getTimelinePage(beforeItemId, limit = 35, { mobile = true } = {}) {
    const clamped = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 35));
    const total = this.items.length;
    let endIdx = total;
    if (typeof beforeItemId === "string" && beforeItemId.trim()) {
      const found = this.items.findIndex((it) => it && it.id === beforeItemId);
      if (found === -1) {
        return { items: [], hasOlder: false, oldestId: null, total };
      }
      endIdx = found;
    }
    const startIdx = Math.max(0, endIdx - clamped);
    const slice = this.items.slice(startIdx, endIdx);
    return {
      items: mobile ? slice.map((it) => projectItemForMobile(it)) : slice,
      hasOlder: startIdx > 0,
      oldestId: slice.length > 0 ? slice[0].id : null,
      total,
    };
  }

  getItemDetail(itemId, kind = "all") {
    const item =
      this.toolById.get(itemId) ||
      this.assistantById.get(itemId) ||
      this.items.find((it) => it && (it.id === itemId || it.toolCallId === itemId));
    if (!item) return null;

    const result = { itemId: item.id, role: item.role };
    const want = (k) => kind === "all" || kind === k;

    if (item.role === "assistant" && want("thinking")) {
      const sliced = sliceUtf8Safe(item.thinking ?? "", MAX_HYDRATE_BYTES);
      result.thinking = sliced.text;
      result.truncated = sliced.truncated;
      result.bytes = sliced.bytes;
      return result;
    }

    if (item.role === "tool") {
      let truncated = false;
      if (want("output")) {
        const sliced = sliceUtf8Safe(item.output ?? "", MAX_HYDRATE_BYTES);
        result.output = sliced.text;
        result.bytes = sliced.bytes;
        result.lines = countLines(item.output ?? "");
        if (sliced.truncated) truncated = true;
      }
      if (want("diff")) {
        result.diffs = Array.isArray(item.diffs) ? item.diffs : [];
      }
      if (want("args")) {
        const rawArgs = JSON.stringify(item.args ?? {});
        if (Buffer.byteLength(rawArgs, "utf8") <= MAX_HYDRATE_BYTES) {
          result.args = item.args ?? {};
        } else {
          result.args = projectSlimArgs(item.args).args ?? {};
          truncated = true;
        }
      }
      result.truncated = truncated;
      return result;
    }

    return result;
  }

  getSessionMeta() {
    return {
      sessionId: this.meta.id,
      harness: this.meta.harness,
      model: this.meta.model,
      thinkingLevel: this.meta.thinkingLevel,
      availableThinkingLevels: this.meta.availableThinkingLevels,
      availableModels: this.meta.availableModels,
      commands: this.meta.commands,
      startupContext: this.meta.startupContext,
      capabilities: this.meta.capabilities,
      usage: this.meta.usage,
      nativeSessionId: this.meta.nativeSessionId,
      sessionFile: this.meta.sessionFile,
      draft: this.meta.draft,
      draftRev: this.meta.draftRev ?? 0,
      draftState: this.meta.draftState ?? {
        text: "",
        rev: this.meta.draftRev ?? 0,
        reason: "none",
        updatedAt: 0,
        sourceClientId: null,
      },
      turnCount: this.meta.turnCount,
      createdAt: this.meta.createdAt,
      updatedAt: this.meta.updatedAt,
    };
  }

  getSnapshot(sinceSeq = null, { deltaOnly = false } = {}) {
    const hasSince = Number.isInteger(sinceSeq) && sinceSeq >= 0;
    if (deltaOnly === true && hasSince && this.canDeltaFrom(sinceSeq)) {
      return {
        mode: "delta",
        session: this.getSummary(),
        draft: this.meta.draft,
        draftRev: this.meta.draftRev ?? 0,
        draftState: this.meta.draftState ?? null,
        events: this.getDeltaEvents(sinceSeq),
        seq: this.seq,
      };
    }

    const base = {
      mode: "full",
      session: this.getSummary(),
      draft: this.meta.draft,
      draftRev: this.meta.draftRev ?? 0,
      draftState: this.meta.draftState ?? null,
      timeline: this.items,
      seq: this.seq,
    };
    if (hasSince) {
      base.events = this.getDeltaEvents(sinceSeq);
    }
    return base;
  }

  #allocateUniqueId(baseId) {
    const clean = typeof baseId === "string" && baseId.trim() ? baseId.trim() : `item-${this.seq}`;
    if (!this.itemIds.has(clean)) return clean;
    let candidate = `${clean}-s${this.seq}`;
    let n = 1;
    while (this.itemIds.has(candidate)) {
      candidate = `${clean}-s${this.seq}-${n++}`;
    }
    return candidate;
  }

  #resolveAssistantId(rawMessageId) {
    if (typeof rawMessageId === "string" && rawMessageId.trim()) {
      const clean = rawMessageId.trim();
      if (this.remappedMessageIds.has(clean)) {
        return this.remappedMessageIds.get(clean);
      }
      const existingAst = this.assistantById.get(clean);
      if ((existingAst && existingAst.done) || (!existingAst && this.itemIds.has(clean))) {
        const fresh = this.#allocateUniqueId(clean);
        this.remappedMessageIds.set(clean, fresh);
        return fresh;
      }
      return clean;
    }
    if (this.activeAssistantId) {
      const active = this.assistantById.get(this.activeAssistantId);
      if (active && !active.done) return this.activeAssistantId;
    }
    return this.#allocateUniqueId(`assistant-${this.seq}`);
  }

  #hasActivityInCurrentTurn() {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      if (!it) continue;
      if (it.role === "turn_summary") break;
      if (it.role === "assistant" || it.role === "tool") return true;
      if (it.role === "user" && it.delivery !== "steer") break;
    }
    return false;
  }

  #resetState() {
    this.timelineEpoch = createTimelineEpoch();
    this.items = [];
    this.eventLog = [];
    this.itemIds.clear();
    this.remappedMessageIds.clear();
    this.assistantById.clear();
    this.toolById.clear();
    this.activeAssistantId = null;
    this.activeTurnStartedAt = null;
    this.meta.pendingRequests = [];
    this.meta.queue = { steering: [], followUp: [] };
    this.meta.streaming = false;
    this.meta.compacting = false;
    const nextDraftRev = (Number.isInteger(this.meta.draftRev) ? this.meta.draftRev : 0) + 1;
    this.meta.draft = null;
    this.meta.draftRev = nextDraftRev;
    this.meta.draftState = {
      text: "",
      rev: nextDraftRev,
      reason: "reset",
      updatedAt: Date.now(),
      sourceClientId: null,
    };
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
      this.itemIds.add(id);
      this.items.push(item);
    }
    return item;
  }

  #ensureAssistant(messageId, ts) {
    const id = messageId || this.activeAssistantId || this.#allocateUniqueId(`assistant-${this.seq}`);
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
      this.itemIds.add(id);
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

  exportState({ includeEventLog = true } = {}) {
    return {
      meta: structuredClone(this.meta),
      seq: this.seq,
      timelineEpoch: this.timelineEpoch,
      items: structuredClone(this.items),
      eventLog: includeEventLog ? structuredClone(this.eventLog) : [],
      activeAssistantId: this.activeAssistantId,
      activeTurnStartedAt: this.activeTurnStartedAt,
      subagentCompletion: this.subagentCompletion.exportState(),
    };
  }

  restoreState(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return;
    if (snapshot.meta && typeof snapshot.meta === "object") {
      const incoming = structuredClone(snapshot.meta);
      const validReasons = new Set(["none", "edit", "clear", "submit", "reset"]);
      const incomingDraftState =
        incoming.draftState && typeof incoming.draftState === "object" ? incoming.draftState : null;
      const incomingDraft =
        incoming.draft &&
        typeof incoming.draft === "object" &&
        typeof incoming.draft.text === "string" &&
        incoming.draft.text.length > 0
          ? incoming.draft
          : null;
      const restoredDraftRev =
        Number.isInteger(incomingDraftState?.rev) && incomingDraftState.rev >= 0
          ? incomingDraftState.rev
          : Number.isInteger(incoming.draftRev) && incoming.draftRev >= 0
            ? incoming.draftRev
            : Number.isInteger(incomingDraft?.rev) && incomingDraft.rev >= 0
              ? incomingDraft.rev
              : incomingDraft
                ? 1
                : 0;
      const restoredDraftText =
        typeof incomingDraftState?.text === "string"
          ? incomingDraftState.text
          : incomingDraft?.text ?? "";
      const restoredDraftSource =
        typeof incomingDraftState?.sourceClientId === "string" && incomingDraftState.sourceClientId.trim()
          ? incomingDraftState.sourceClientId.trim()
          : typeof incomingDraft?.sourceClientId === "string" && incomingDraft.sourceClientId.trim()
            ? incomingDraft.sourceClientId.trim()
            : null;
      const restoredDraftUpdatedAt = Number.isFinite(incomingDraftState?.updatedAt)
        ? incomingDraftState.updatedAt
        : Number.isFinite(incomingDraft?.updatedAt)
          ? incomingDraft.updatedAt
          : restoredDraftText.length > 0
            ? Date.now()
            : 0;
      const restoredDraftReason = validReasons.has(incomingDraftState?.reason)
        ? incomingDraftState.reason
        : restoredDraftText.length > 0
          ? "edit"
          : restoredDraftRev > 0
            ? "clear"
            : "none";
      const normalizedDraftState = {
        text: restoredDraftText,
        rev: restoredDraftRev,
        reason: restoredDraftReason,
        updatedAt: restoredDraftUpdatedAt,
        sourceClientId: restoredDraftSource,
      };
      const normalizedDraft =
        restoredDraftText.length > 0
          ? {
              text: restoredDraftText,
              rev: restoredDraftRev,
              reason: "edit",
              updatedAt: restoredDraftUpdatedAt,
              sourceClientId: restoredDraftSource,
            }
          : null;

      this.meta = {
        ...this.meta,
        ...incoming,
        capabilities: normalizeCapabilities(incoming.capabilities ?? this.meta.capabilities),
        usage: { ...createEmptyUsage(), ...(incoming.usage || {}) },
        queue: {
          steering: Array.isArray(incoming.queue?.steering) ? incoming.queue.steering : [],
          followUp: Array.isArray(incoming.queue?.followUp) ? incoming.queue.followUp : [],
        },
        pendingRequests: Array.isArray(incoming.pendingRequests) ? incoming.pendingRequests : [],
        availableModels: Array.isArray(incoming.availableModels) ? incoming.availableModels : [],
        availableThinkingLevels: Array.isArray(incoming.availableThinkingLevels)
          ? incoming.availableThinkingLevels
          : [],
        commands: Array.isArray(incoming.commands) ? incoming.commands : [],
        draft: normalizedDraft,
        draftRev: restoredDraftRev,
        draftState: normalizedDraftState,
      };
    }
    this.seq = Number.isInteger(snapshot.seq) && snapshot.seq >= 0 ? snapshot.seq : 0;
    this.timelineEpoch =
      typeof snapshot.timelineEpoch === "string" && snapshot.timelineEpoch.trim()
        ? snapshot.timelineEpoch.trim()
        : createTimelineEpoch();
    this.items = Array.isArray(snapshot.items) ? structuredClone(snapshot.items) : [];
    this.eventLog = Array.isArray(snapshot.eventLog) ? structuredClone(snapshot.eventLog) : [];
    this.itemIds.clear();
    this.remappedMessageIds.clear();
    this.assistantById.clear();
    this.toolById.clear();
    this.activeAssistantId = null;
    for (const item of this.items) {
      if (!item || typeof item !== "object") continue;
      if (item.id) this.itemIds.add(item.id);
      if (item.role === "tool" && (item.toolCallId || item.id)) {
        const tid = item.toolCallId || item.id;
        this.toolById.set(tid, item);
        this.itemIds.add(tid);
      } else if (item.role === "assistant" && item.id) {
        this.assistantById.set(item.id, item);
        if (!item.done) this.activeAssistantId = item.id;
      }
    }
    if (typeof snapshot.activeAssistantId === "string" && this.assistantById.has(snapshot.activeAssistantId)) {
      this.activeAssistantId = snapshot.activeAssistantId;
    }
    this.activeTurnStartedAt =
      Number.isFinite(snapshot.activeTurnStartedAt) && snapshot.activeTurnStartedAt > 0
        ? snapshot.activeTurnStartedAt
        : null;
    if (snapshot.subagentCompletion) {
      this.subagentCompletion.restoreState(snapshot.subagentCompletion);
    }
  }

  #mergeUsageNonZero(patch) {
    if (!patch || typeof patch !== "object") return;
    const filtered = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === null) continue;
      if (typeof v === "number" && v === 0 && Number.isFinite(this.meta.usage?.[k]) && this.meta.usage[k] > 0) {
        continue;
      }
      filtered[k] = v;
    }
    if (Object.keys(filtered).length > 0) {
      this.#mergeUsage(filtered);
    }
  }

  #hydrateHistory(history) {
    for (let i = 0; i < history.length; i++) {
      const rawItem = history[i];
      if (!rawItem || typeof rawItem !== "object") continue;
      const baseId = rawItem.id || rawItem.toolCallId || `hist-${rawItem.role || "item"}-${i}`;
      const uniqueId = this.#allocateUniqueId(baseId);
      const item = uniqueId === rawItem.id ? rawItem : { ...rawItem, id: uniqueId };
      if (item.role === "user") {
        const replacedId = pushUserItemReconcilingSkill(this.items, item);
        if (replacedId) this.itemIds.delete(replacedId);
        this.itemIds.add(item.id);
        continue;
      }
      if (item.role === "tool") {
        const tid = item.toolCallId || item.id;
        this.toolById.set(tid, item);
        this.itemIds.add(item.id);
        this.itemIds.add(tid);
      } else if (item.role === "assistant") {
        this.assistantById.set(item.id, item);
        this.itemIds.add(item.id);
      } else {
        this.itemIds.add(item.id);
      }
      this.items.push(item);
    }
  }
}
