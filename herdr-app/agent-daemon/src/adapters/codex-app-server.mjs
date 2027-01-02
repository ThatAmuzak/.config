import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { resolveCodexBinary } from "../config.mjs";
import { discoverStartupContext } from "../discovery.mjs";
import { attachJsonlLineReader } from "../jsonl.mjs";
import {
  extractMediaForToolRead,
  extractMediaFromContent,
  extractMediaFromPromptImages,
  mergeMediaLists,
  persistBase64Media,
} from "../media.mjs";
import {
  computeCacheHitRate,
  computeContextPercent,
  formatError,
} from "../protocol.mjs";
import { mergeCodexRateLimits, normalizeCodexRateLimits } from "../quota.mjs";
import {
  buildChildEnv,
  buildMediaCtx,
  createMessageIdPrefix,
  createStderrRingBuffer,
  normalizeWindowsDrivePath,
  recordField,
  stringField,
  terminateChildProcess,
  zeroUsageTotals,
} from "./process-utils.mjs";

const CODEX_CAPABILITIES = Object.freeze({
  streamsThinking: true,
  supportsSteer: true,
  supportsFollowUp: false,
  reportsCost: false,
  reportsCacheHit: true,
  reportsTps: false,
  reportsContextWindow: true,
  nativeDiffs: true,
  supportsModelSwitch: true,
  supportsEffortCycle: true,
  supportsTree: false,
});

const INIT_TIMEOUT_MS = 30000;
const SESSION_OP_TIMEOUT_MS = 20000;
const MAX_LIST_PAGES = 10;
const VALID_SANDBOX_MODES = new Set(["read-only", "workspace-write", "danger-full-access"]);

export const normalizeCodexPath = normalizeWindowsDrivePath;

export function stripCodexModelPrefix(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed.replace(/^codex[:/]/i, "").trim();
}

function readCodexModelsCacheContextWindows(codexHome = null) {
  const map = new Map();
  const baseDir = codexHome || path.join(os.homedir(), ".codex");
  const cachePath = path.join(baseDir, "models_cache.json");
  try {
    if (!fs.existsSync(cachePath)) return map;
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const slug = stringField(entry.slug) || stringField(entry.model) || stringField(entry.id);
      const cw = entry.context_window ?? entry.contextWindow;
      if (slug && typeof cw === "number" && Number.isFinite(cw) && cw > 0) {
        map.set(slug.toLowerCase(), cw);
      }
    }
  } catch {
    // Non-fatal fallback.
  }
  return map;
}

function normalizeCodexModelEntry(raw, contextWindowBySlug = new Map()) {
  const m = recordField(raw);
  const slug = stringField(m.model) || stringField(m.id);
  if (!slug) return null;
  const name = stringField(m.displayName) || slug;
  const rawEfforts = Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [];
  const supportedEfforts = [];
  for (const eff of rawEfforts) {
    if (typeof eff === "string" && eff.trim()) {
      supportedEfforts.push(eff.trim());
    } else if (eff && typeof eff === "object" && typeof eff.reasoningEffort === "string" && eff.reasoningEffort.trim()) {
      supportedEfforts.push(eff.reasoningEffort.trim());
    }
  }
  const defaultEffort = stringField(m.defaultReasoningEffort) || supportedEfforts[0] || null;
  const modalities = Array.isArray(m.inputModalities)
    ? m.inputModalities.filter((x) => typeof x === "string" && x.trim())
    : ["text", "image"];
  const cw =
    (typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow) && m.contextWindow > 0
      ? m.contextWindow
      : null) ??
    contextWindowBySlug.get(slug.toLowerCase()) ??
    null;

  return {
    id: slug,
    name,
    provider: "codex",
    ref: `codex/${slug}`,
    reasoning: supportedEfforts.length > 0,
    contextWindow: cw,
    maxTokens: null,
    input: modalities.length > 0 ? modalities : ["text", "image"],
    cost: null,
    harness: "codex",
    hidden: Boolean(m.hidden),
    isDefault: Boolean(m.isDefault),
    supportedEfforts,
    defaultEffort,
  };
}

function toPublicModel(entry) {
  return {
    id: entry.id,
    name: entry.name,
    provider: entry.provider || "codex",
    ref: entry.ref || `codex/${entry.id}`,
    reasoning: Boolean(entry.reasoning),
    contextWindow: Number.isFinite(entry.contextWindow) ? entry.contextWindow : null,
    maxTokens: Number.isFinite(entry.maxTokens) ? entry.maxTokens : null,
    input: Array.isArray(entry.input) && entry.input.length > 0 ? entry.input : ["text", "image"],
    cost: null,
    harness: "codex",
  };
}

function toIsoTimestamp(raw) {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  return null;
}

function cleanConversationTitle(raw) {
  const oneLine = String(raw || "").replace(/\s+/g, " ").trim();
  if (!oneLine) return "";
  return oneLine.length > 96 ? `${oneLine.slice(0, 93)}…` : oneLine;
}

function convertFileChangesToDiffs(changes) {
  if (!Array.isArray(changes)) return [];
  const diffs = [];
  for (const ch of changes) {
    const rec = recordField(ch);
    const p = normalizeCodexPath(rec.path);
    const diffStr = typeof rec.diff === "string" ? rec.diff : "";
    if (!p) continue;
    const entry = { path: p };
    if (diffStr) entry.diff = diffStr;
    const kindType = stringField(recordField(rec.kind).type);
    if (kindType) entry.kind = kindType;
    const movePath = normalizeCodexPath(recordField(rec.kind).move_path);
    if (movePath) entry.movePath = movePath;
    diffs.push(entry);
  }
  return diffs;
}

function fileChangeToolName(changes) {
  if (!Array.isArray(changes) || changes.length === 0) return "apply_patch";
  const allAdd = changes.every((c) => recordField(recordField(c).kind).type === "add");
  return allAdd ? "write_file" : "apply_patch";
}

function extractMcpContentText(content, structuredContent) {
  const parts = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      const rec = recordField(block);
      if (typeof rec.text === "string" && rec.text.length > 0) {
        parts.push(rec.text);
      } else if (rec.type === "resource" && typeof recordField(rec.resource).text === "string") {
        parts.push(rec.resource.text);
      }
    }
  }
  if (parts.length > 0) return parts.join("\n");
  if (structuredContent !== undefined && structuredContent !== null) {
    try {
      return typeof structuredContent === "string"
        ? structuredContent
        : JSON.stringify(structuredContent, null, 2);
    } catch {
      return String(structuredContent);
    }
  }
  return "";
}

function extractDynamicToolText(contentItems) {
  if (!Array.isArray(contentItems)) return "";
  const parts = [];
  for (const item of contentItems) {
    const rec = recordField(item);
    if (typeof rec.text === "string" && rec.text.length > 0) {
      parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

function extractReasoningItemText(item) {
  const rec = recordField(item);
  const summary = Array.isArray(rec.summary)
    ? rec.summary.filter((s) => typeof s === "string" && s.length > 0).join("\n\n")
    : "";
  if (summary) return summary;
  const content = Array.isArray(rec.content)
    ? rec.content.filter((s) => typeof s === "string" && s.length > 0).join("\n")
    : "";
  return content;
}

function extractUserInputText(content) {
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    const rec = recordField(block);
    if (rec.type === "text" && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

function buildCodexUserInputs(text, images = [], mediaCtx = {}) {
  const inputs = [];
  if (typeof text === "string" && text.length > 0) {
    inputs.push({ type: "text", text });
  }
  if (Array.isArray(images)) {
    for (const img of images) {
      if (!img || typeof img !== "object") continue;
      if (typeof img.path === "string" && img.path.trim()) {
        inputs.push({ type: "localImage", path: img.path.trim() });
      } else if (typeof img.data === "string" && img.data.length > 0) {
        const mimeType = img.mimeType || img.mediaType || "image/png";
        const persisted = mediaCtx?.cacheDir
          ? persistBase64Media({
              data: img.data,
              mimeType,
              name: img.name || img.filename || "",
              cacheDir: mediaCtx.cacheDir,
              appHome: mediaCtx.appHome,
            })
          : null;
        if (persisted?.path) {
          inputs.push({ type: "localImage", path: persisted.path });
        } else {
          const url = /^data:/i.test(img.data) ? img.data : `data:${mimeType};base64,${img.data}`;
          inputs.push({ type: "image", url });
        }
      }
    }
  }
  if (inputs.length === 0) {
    inputs.push({ type: "text", text: "" });
  }
  return inputs;
}

function buildCommandApprovalMessage(params) {
  const p = recordField(params);
  const parts = [];
  if (typeof p.command === "string" && p.command.trim()) {
    parts.push(`Command: ${p.command.trim()}`);
  }
  const cwd = normalizeCodexPath(p.cwd);
  if (cwd) parts.push(`Cwd: ${cwd}`);
  if (typeof p.reason === "string" && p.reason.trim()) {
    parts.push(`Reason: ${p.reason.trim()}`);
  }
  return parts.join("\n");
}

function buildFileApprovalMessage(params, trackedTool = null) {
  const p = recordField(params);
  const parts = [];
  const paths = [];
  if (Array.isArray(trackedTool?.diffs)) {
    for (const d of trackedTool.diffs) {
      if (d?.path) paths.push(d.path);
    }
  } else if (trackedTool?.filePath) {
    paths.push(trackedTool.filePath);
  }
  if (paths.length > 0) {
    parts.push(`Files: ${paths.join(", ")}`);
  }
  if (typeof p.grantRoot === "string" && p.grantRoot.trim()) {
    parts.push(`Root: ${p.grantRoot.trim()}`);
  }
  if (typeof p.reason === "string" && p.reason.trim()) {
    parts.push(`Reason: ${p.reason.trim()}`);
  }
  return parts.join("\n");
}

function normalizeTokenBreakdown(raw) {
  const b = recordField(raw);
  const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const inputTokens = num(b.inputTokens);
  const outputTokens = num(b.outputTokens);
  const cacheReadTokens = num(b.cachedInputTokens);
  const cacheWriteTokens = num(b.cacheWriteInputTokens);
  const reasoningTokens =
    typeof b.reasoningOutputTokens === "number" && Number.isFinite(b.reasoningOutputTokens)
      ? b.reasoningOutputTokens
      : null;
  const totalTokens =
    typeof b.totalTokens === "number" && Number.isFinite(b.totalTokens) && b.totalTokens >= 0
      ? b.totalTokens
      : inputTokens + outputTokens;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
  };
}

function hydrateThreadHistory(thread, mediaCtx = {}) {
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  const items = [];
  let seq = 0;

  for (const turn of turns) {
    const turnItems = Array.isArray(turn?.items) ? turn.items : [];
    let pendingAssistant = null;

    const flushAssistant = (stopReason = null) => {
      if (!pendingAssistant) return;
      pendingAssistant.done = true;
      pendingAssistant.stopReason = stopReason;
      pendingAssistant.thinking = pendingAssistant.blocks
        .filter((b) => b.type === "thinking")
        .map((b) => b.text)
        .join("\n");
      pendingAssistant.text = pendingAssistant.blocks
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
      pendingAssistant = null;
    };

    const ensureAssistant = (blockType) => {
      if (!pendingAssistant) {
        pendingAssistant = {
          id: `hist-asst-${++seq}`,
          role: "assistant",
          blocks: [],
          text: "",
          thinking: "",
          done: true,
          stopReason: null,
          ts: Date.now(),
        };
        items.push(pendingAssistant);
      }
      const last = pendingAssistant.blocks[pendingAssistant.blocks.length - 1];
      if (!last || last.type !== blockType) {
        pendingAssistant.blocks.push({ type: blockType, text: "" });
      }
      return pendingAssistant.blocks[pendingAssistant.blocks.length - 1];
    };

    for (const rawItem of turnItems) {
      const it = recordField(rawItem);
      const kind = it.type;
      if (kind === "userMessage") {
        flushAssistant(null);
        const text = extractUserInputText(it.content);
        const media = extractMediaFromContent(it.content, mediaCtx);
        items.push({
          id: stringField(it.id) || `hist-user-${++seq}`,
          role: "user",
          text,
          ...(media.length > 0 ? { media } : {}),
          ts: Date.now(),
        });
      } else if (kind === "reasoning") {
        const thought = extractReasoningItemText(it);
        if (thought) {
          const block = ensureAssistant("thinking");
          block.text += (block.text ? "\n\n" : "") + thought;
        }
      } else if (kind === "agentMessage" || kind === "plan") {
        const text = typeof it.text === "string" ? it.text : "";
        if (text) {
          const block = ensureAssistant("text");
          block.text += (block.text ? "\n\n" : "") + text;
        }
      } else if (kind === "commandExecution") {
        flushAssistant(null);
        const toolCallId = stringField(it.id) || `hist-cmd-${++seq}`;
        const isError = it.status === "failed" || it.status === "declined";
        items.push({
          id: toolCallId,
          role: "tool",
          toolCallId,
          toolName: "bash",
          args: {
            command: typeof it.command === "string" ? it.command : "",
            ...(it.cwd ? { cwd: normalizeCodexPath(it.cwd) } : {}),
          },
          status: it.status === "inProgress" ? "running" : isError ? "error" : "done",
          output: typeof it.aggregatedOutput === "string" ? it.aggregatedOutput : "",
          diffs: [],
          isError,
          exitCode: Number.isInteger(it.exitCode) ? it.exitCode : null,
          durationMs: Number.isFinite(it.durationMs) ? it.durationMs : null,
          filePath: null,
          ts: Date.now(),
        });
      } else if (kind === "fileChange") {
        flushAssistant(null);
        const toolCallId = stringField(it.id) || `hist-fc-${++seq}`;
        const diffs = convertFileChangesToDiffs(it.changes);
        const filePath = diffs[0]?.path ?? null;
        const isError = it.status === "failed" || it.status === "declined";
        items.push({
          id: toolCallId,
          role: "tool",
          toolCallId,
          toolName: fileChangeToolName(it.changes),
          args: filePath ? { path: filePath } : {},
          status: it.status === "inProgress" ? "running" : isError ? "error" : "done",
          output: "",
          diffs,
          isError,
          exitCode: null,
          durationMs: null,
          filePath,
          ts: Date.now(),
        });
      } else if (kind === "mcpToolCall") {
        flushAssistant(null);
        const toolCallId = stringField(it.id) || `hist-mcp-${++seq}`;
        const toolName = it.server ? `${it.server}.${it.tool}` : stringField(it.tool) || "mcp_tool";
        const isError = it.status === "failed" || Boolean(it.error);
        const output = isError
          ? stringField(recordField(it.error).message) || "MCP tool failed"
          : extractMcpContentText(it.result?.content, it.result?.structuredContent);
        const media = extractMediaFromContent(it.result?.content, mediaCtx);
        items.push({
          id: toolCallId,
          role: "tool",
          toolCallId,
          toolName,
          args: recordField(it.arguments),
          status: it.status === "inProgress" ? "running" : isError ? "error" : "done",
          output,
          diffs: [],
          ...(media.length > 0 ? { media } : {}),
          isError,
          exitCode: null,
          durationMs: Number.isFinite(it.durationMs) ? it.durationMs : null,
          filePath: null,
          ts: Date.now(),
        });
      } else if (kind === "dynamicToolCall") {
        flushAssistant(null);
        const toolCallId = stringField(it.id) || `hist-dyn-${++seq}`;
        const isError = it.status === "failed" || it.success === false;
        const output = extractDynamicToolText(it.contentItems);
        items.push({
          id: toolCallId,
          role: "tool",
          toolCallId,
          toolName: stringField(it.tool) || "tool",
          args: recordField(it.arguments),
          status: it.status === "inProgress" ? "running" : isError ? "error" : "done",
          output,
          diffs: [],
          isError,
          exitCode: null,
          durationMs: Number.isFinite(it.durationMs) ? it.durationMs : null,
          filePath: null,
          ts: Date.now(),
        });
      } else if (kind === "webSearch") {
        flushAssistant(null);
        const toolCallId = stringField(it.id) || `hist-ws-${++seq}`;
        items.push({
          id: toolCallId,
          role: "tool",
          toolCallId,
          toolName: "web_search",
          args: { query: typeof it.query === "string" ? it.query : "" },
          status: "done",
          output: "",
          diffs: [],
          isError: false,
          exitCode: null,
          durationMs: null,
          filePath: null,
          ts: Date.now(),
        });
      } else if (kind === "imageView") {
        flushAssistant(null);
        const toolCallId = stringField(it.id) || `hist-img-${++seq}`;
        const filePath = normalizeCodexPath(it.path);
        const media = extractMediaForToolRead({
          toolName: "view_image",
          filePath,
          args: filePath ? { path: filePath } : {},
          isError: false,
          mediaCtx,
        });
        items.push({
          id: toolCallId,
          role: "tool",
          toolCallId,
          toolName: "view_image",
          args: filePath ? { path: filePath } : {},
          status: "done",
          output: "",
          diffs: [],
          ...(media.length > 0 ? { media } : {}),
          isError: false,
          exitCode: null,
          durationMs: null,
          filePath,
          ts: Date.now(),
        });
      }
    }

    const turnStop =
      turn?.status === "completed"
        ? "end_turn"
        : turn?.status === "interrupted"
          ? "cancelled"
          : turn?.status === "failed"
            ? "error"
            : null;
    flushAssistant(turnStop);
  }

  return items;
}

export function buildCodexSpawnSpec(
  config,
  internal = {},
  env = process.env,
  platform = process.platform
) {
  if (internal.spawnCommand) {
    return {
      command: internal.spawnCommand,
      args: Array.isArray(internal.spawnArgs) ? internal.spawnArgs : [],
    };
  }
  const command = resolveCodexBinary(config?.codexBinary, env, platform);
  return { command, args: ["app-server", "--stdio"] };
}

export class CodexAppServerAdapter {
  constructor({ id, cwd, config, options = {}, internal = {}, onEvent, onFileEdited }) {
    this.id = id;
    this.cwd = cwd;
    this.config = config;
    this.options = options;
    this.internal = internal;
    this.onEvent = onEvent;
    this.onFileEdited = onFileEdited;

    this.proc = null;
    this.detachStdout = null;
    this.pendingRpc = new Map();
    this.pendingPrompts = new Map();
    this.stderrBuf = createStderrRingBuffer();
    this.closed = false;
    this.closing = false;
    this.closePromise = null;
    this.exited = false;
    this.exitPromise = null;

    this.rpcSeq = 0;
    this.msgIdPrefix = createMessageIdPrefix();
    this.messageSeq = 0;
    this.turnEpoch = 0;
    this.streaming = false;
    this.activeTurnId = null;
    this.activeTurnIdPromise = null;
    this.activeTurnIdResolve = null;
    this.activeTurnIdReject = null;
    this.activeTurnPromise = null;
    this.activeTurnResolve = null;
    this.turnStartMs = null;
    this.turnAborted = false;

    this.codexHome = null;
    this.nativeSessionId = null;
    this.sessionName = options.name ? String(options.name).trim() : null;
    this.rawModelCatalog = [];
    this.availableModels = [];
    this.availableThinkingLevels = [];
    this.currentModel = null;
    this.thinkingLevel = null;
    this.pendingModelOverride = null;
    this.pendingEffortOverride = null;
    this.commands = [];
    this.contextWindow = null;
    this.contextTokens = null;
    this.totals = zeroUsageTotals({ reasoningTokens: null });
    this.accountInfo = null;
    this.cachedRateLimits = null;

    this.toolMeta = new Map();
    this.pendingSteers = [];
    this.streamedItemIds = new Set();
    this.completedItemIds = new Set();
    this.currentAssistant = null;
    this.currentItemId = null;
  }

  async start() {
    const { command, args } = buildCodexSpawnSpec(this.config, this.internal);
    const resolvedCwd = path.resolve(this.cwd);
    if (!fs.existsSync(resolvedCwd)) {
      throw new Error(`Working directory does not exist: ${resolvedCwd}`);
    }

    const child = spawn(command, args, {
      cwd: resolvedCwd,
      env: buildChildEnv(this.internal, this.options, this.id),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = child;

    this.exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        this.exited = true;
        this.#cancelPendingPrompts();
        this.#settleActiveTurnOnExit(
          `codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"})${this.stderrBuf.formatSuffix()}`
        );
        this.#rejectAllPending(
          new Error(
            `codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"})${this.stderrBuf.formatSuffix()}`
          )
        );
        if (!this.closed && !this.closing) {
          this.onEvent({
            type: "error",
            source: "codex-app-server",
            fatal: true,
            message: `codex process exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${this.stderrBuf.formatSuffix()}`,
          });
        }
        resolve({ code, signal });
      });
      child.once("error", (err) => {
        this.exited = true;
        this.#cancelPendingPrompts();
        this.#settleActiveTurnOnExit(`Failed to spawn codex app-server: ${formatError(err)}`);
        this.#rejectAllPending(err);
        if (!this.closed && !this.closing) {
          this.onEvent({
            type: "error",
            source: "codex-app-server",
            fatal: true,
            message: `Failed to spawn codex app-server: ${formatError(err)}`,
          });
        }
        resolve({ code: null, signal: null, error: err });
      });
    });

    child.stderr.on("data", (chunk) => {
      this.stderrBuf.push(chunk);
    });

    this.detachStdout = attachJsonlLineReader(child.stdout, (line) => {
      this.#handleStdoutLine(line);
    });

    const initRes = await this.#sendRequest(
      "initialize",
      {
        clientInfo: {
          name: "herdr-agent-daemon",
          title: "Herdr Agent Daemon",
          version: this.config?.daemonVersion || "0.1.0",
        },
        capabilities: {
          experimentalApi: true,
        },
      },
      INIT_TIMEOUT_MS
    );
    this.codexHome = stringField(initRes?.codexHome) || null;
    this.#sendNotify("initialized", {});

    await this.#refreshModelsQuietly();
    await this.#refreshSkillsQuietly(resolvedCwd);

    const resumeId = this.#resolveResumeId(this.options);
    const wantContinue = this.options.continue === true || this.options.resume === true;
    let history = [];

    if (resumeId) {
      history = await this.#resumeExistingThread(resumeId, resolvedCwd);
    } else if (wantContinue) {
      const threads = await this.#listThreadsQuietly(resolvedCwd, 20);
      if (threads.length > 0) {
        history = await this.#resumeExistingThread(threads[0].id, resolvedCwd);
      } else {
        await this.#startNewThread(resolvedCwd);
      }
    } else {
      await this.#startNewThread(resolvedCwd);
    }

    this.#applyInitialEffortOption(this.options);

    this.onEvent({
      type: "session_ready",
      capabilities: { ...CODEX_CAPABILITIES },
      nativeSessionId: this.nativeSessionId,
      sessionFile: null,
      sessionName: this.sessionName,
      model: this.currentModel,
      thinkingLevel: this.thinkingLevel,
      availableModels: this.availableModels,
      availableThinkingLevels: this.availableThinkingLevels,
      commands: this.commands,
      startupContext: this.#buildStartupContext(),
      usage: this.#buildUsageSnapshot(),
      history,
    });
  }

  async prompt(text, opts = {}) {
    if (this.closed || this.exited) {
      throw new Error("Cannot send prompt: codex app-server process is not running");
    }
    if (!this.nativeSessionId) {
      throw new Error("Cannot send prompt: Codex thread is not initialized");
    }
    if (this.streaming) {
      throw new Error("A turn is already in progress");
    }

    const messageText = String(text ?? "");
    const mediaCtx = this.#mediaCtx();
    const input = buildCodexUserInputs(messageText, opts.images, mediaCtx);
    const media = extractMediaFromPromptImages(opts.images, mediaCtx);

    this.turnEpoch += 1;
    const epoch = this.turnEpoch;
    this.streaming = true;
    this.turnAborted = false;
    this.turnStartMs = performance.now();
    this.#clearPendingSteers({ emitUpdate: true });
    this.#beginTurnIdWaiter();

    this.onEvent({
      type: "user_message",
      messageId: `user-${this.msgIdPrefix}-${++this.messageSeq}`,
      text: messageText,
      ...(media.length > 0 ? { media } : {}),
      delivery: "prompt",
    });
    this.onEvent({ type: "turn_started" });

    let resolveTurn;
    const turnPromise = new Promise((resolve) => {
      resolveTurn = resolve;
    });
    this.activeTurnPromise = turnPromise;
    this.activeTurnResolve = resolveTurn;
    turnPromise.finally(() => {
      if (this.activeTurnPromise === turnPromise) {
        this.activeTurnPromise = null;
        this.activeTurnResolve = null;
      }
    });

    const params = {
      threadId: this.nativeSessionId,
      input,
      approvalPolicy: this.#approvalPolicy(),
    };
    const modelToSend = this.pendingModelOverride || this.currentModel?.id || null;
    if (modelToSend) params.model = modelToSend;
    const effortToSend = this.pendingEffortOverride || this.thinkingLevel || null;
    if (effortToSend) params.effort = effortToSend;

    try {
      const result = await this.#sendRequest("turn/start", params, SESSION_OP_TIMEOUT_MS);
      if (this.closed || this.closing || epoch !== this.turnEpoch) {
        return { started: false, sessionId: this.nativeSessionId };
      }
      this.pendingModelOverride = null;
      this.pendingEffortOverride = null;
      const turnId = stringField(result?.turn?.id);
      if (turnId) this.#resolveTurnIdWaiter(turnId);
      return { started: true, sessionId: this.nativeSessionId, turnId: this.activeTurnId };
    } catch (err) {
      if (epoch === this.turnEpoch && !this.closed && !this.closing) {
        this.#flushAssistant("error");
        const turnDurationMs =
          this.turnStartMs !== null ? Math.round(performance.now() - this.turnStartMs) : null;
        this.turnStartMs = null;
        this.streaming = false;
        this.#clearTurnIdWaiter("Cannot steer: Codex turn failed to start");
        const message = formatError(err);
        this.onEvent({ type: "error", source: "codex-app-server", message });
        this.onEvent({
          type: "turn_completed",
          aborted: false,
          error: message,
          usage: turnDurationMs !== null ? { turnDurationMs } : undefined,
        });
        resolveTurn?.();
      }
      throw err;
    }
  }

  async steer(text, opts = {}) {
    if (this.closed || this.exited) {
      throw new Error("Cannot steer: codex app-server process is not running");
    }
    if (!this.nativeSessionId || !this.streaming) {
      throw new Error("Cannot steer: no active Codex turn in progress");
    }

    // Handle pre-turn/started race window while turn/start is still in flight.
    if (!this.activeTurnId && this.activeTurnIdPromise) {
      const epoch = this.turnEpoch;
      let timer = null;
      try {
        await Promise.race([
          this.activeTurnIdPromise,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("Cannot steer: timed out waiting for Codex turn to start")),
              10000
            );
            if (typeof timer.unref === "function") timer.unref();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (this.closed || this.exited || !this.streaming || epoch !== this.turnEpoch || !this.activeTurnId) {
        throw new Error("Cannot steer: no active Codex turn in progress");
      }
    }

    if (!this.activeTurnId) {
      throw new Error("Cannot steer: no active Codex turn in progress");
    }

    const messageText = String(text ?? "");
    const mediaCtx = this.#mediaCtx();
    const input = buildCodexUserInputs(messageText, opts.images, mediaCtx);
    const media = extractMediaFromPromptImages(opts.images, mediaCtx);

    const steerEntry = {
      text: messageText,
      media,
      ts: Date.now(),
    };
    this.pendingSteers.push(steerEntry);
    this.onEvent({
      type: "queue_update",
      steering: this.pendingSteers.map((s) => s.text),
      followUp: [],
    });

    let res;
    try {
      res = await this.#sendRequest(
        "turn/steer",
        {
          threadId: this.nativeSessionId,
          expectedTurnId: this.activeTurnId,
          input,
        },
        SESSION_OP_TIMEOUT_MS
      );
    } catch (err) {
      const idx = this.pendingSteers.indexOf(steerEntry);
      if (idx !== -1) {
        this.pendingSteers.splice(idx, 1);
        this.onEvent({
          type: "queue_update",
          steering: this.pendingSteers.map((s) => s.text),
          followUp: [],
        });
      }
      const rawMsg = formatError(err);
      const errInfo = recordField(recordField(err?.data).codexErrorInfo);
      if (errInfo.activeTurnNotSteerable) {
        const turnKind = stringField(recordField(errInfo.activeTurnNotSteerable).turnKind) || "active";
        throw new Error(`Cannot steer during Codex ${turnKind} turn`);
      }
      if (/NoActiveTurn|ExpectedTurnMismatch/i.test(rawMsg)) {
        throw new Error(`Cannot steer: active Codex turn changed or already finished (${rawMsg})`);
      }
      throw err;
    }

    return { steered: true, turnId: stringField(res?.turnId) || this.activeTurnId };
  }

  async followUp() {
    throw new Error("codex app-server does not support native follow-up queues");
  }

  async abort() {
    if (this.closed || this.exited || !this.nativeSessionId) {
      return { aborted: false };
    }
    this.turnAborted = true;
    this.#clearPendingSteers({ emitUpdate: true });
    this.#cancelPendingPrompts();
    if (this.activeTurnId) {
      try {
        await this.#sendRequest(
          "turn/interrupt",
          { threadId: this.nativeSessionId, turnId: this.activeTurnId },
          5000
        );
      } catch {
        // Best-effort interrupt.
      }
    }
    return { aborted: true };
  }

  async clearQueue() {
    return { cleared: true, steering: 0, followUp: 0 };
  }

  async setModel(provider, modelId) {
    const raw = modelId ?? provider;
    const target = stripCodexModelPrefix(String(raw ?? ""));
    if (!target) throw new Error("modelId is required");

    const catalogEntry = this.#findCatalogModel(target);
    const nextId = catalogEntry?.id || target;
    const prevId = this.currentModel?.id ?? null;

    this.#applyActiveModel(nextId, this.thinkingLevel);
    this.pendingModelOverride = nextId;
    if (this.thinkingLevel) {
      this.pendingEffortOverride = this.thinkingLevel;
    }

    if (this.currentModel?.id !== prevId) {
      this.onEvent({ type: "usage_update", usage: this.#buildUsageSnapshot() });
    }
    this.onEvent({
      type: "state_update",
      model: this.currentModel,
      thinkingLevel: this.thinkingLevel,
      availableModels: this.availableModels,
      availableThinkingLevels: this.availableThinkingLevels,
    });
    return { model: this.currentModel, thinkingLevel: this.thinkingLevel };
  }

  async cycleModel() {
    if (this.availableModels.length === 0) {
      return { model: this.currentModel };
    }
    const currentId = this.currentModel?.id;
    const idx = this.availableModels.findIndex((m) => m.id === currentId);
    const next = this.availableModels[(idx + 1) % this.availableModels.length];
    return this.setModel("codex", next.id);
  }

  async getModels() {
    return { models: this.availableModels };
  }

  async setThinkingLevel(level) {
    const rawTarget = String(level ?? "").trim();
    if (!rawTarget) throw new Error("thinking level is required");

    let resolved = rawTarget;
    if (this.availableThinkingLevels.length > 0) {
      const matched = this.availableThinkingLevels.find(
        (l) => l.toLowerCase() === rawTarget.toLowerCase()
      );
      if (!matched) {
        throw new Error(
          `Thinking level "${rawTarget}" is not available for model ${this.currentModel?.id || "unknown"}`
        );
      }
      resolved = matched;
    }

    this.thinkingLevel = resolved;
    this.pendingEffortOverride = resolved;
    this.onEvent({
      type: "state_update",
      model: this.currentModel,
      thinkingLevel: this.thinkingLevel,
      availableModels: this.availableModels,
      availableThinkingLevels: this.availableThinkingLevels,
    });
    return { level: this.thinkingLevel, model: this.currentModel };
  }

  async cycleThinkingLevel() {
    if (this.availableThinkingLevels.length === 0) {
      return { level: this.thinkingLevel };
    }
    const idx = this.availableThinkingLevels.indexOf(this.thinkingLevel);
    const next = this.availableThinkingLevels[(idx + 1) % this.availableThinkingLevels.length];
    return this.setThinkingLevel(next);
  }

  async getCommands() {
    return { commands: this.commands };
  }

  async listConversations(cwd, limit = 50) {
    const resolvedCwd = path.resolve(cwd || this.cwd);
    const maxItems = Number.isInteger(limit) && limit > 0 ? Math.min(200, limit) : 50;
    const threads = await this.#listThreadsQuietly(resolvedCwd, maxItems);
    return threads.slice(0, maxItems).map((t) => {
      const rawTitle = stringField(t.name) || stringField(t.preview) || "";
      const title = cleanConversationTitle(rawTitle);
      return {
        id: t.id,
        sessionId: t.id,
        title: title || t.id.slice(0, 12),
        hasTitle: Boolean(title),
        cwd: normalizeCodexPath(t.cwd) || resolvedCwd,
        updatedAt: toIsoTimestamp(t.updatedAt),
        harness: "codex",
      };
    });
  }

  async getState() {
    return {
      sessionId: this.nativeSessionId,
      sessionName: this.sessionName,
      isStreaming: this.streaming,
      model: this.currentModel,
      thinkingLevel: this.thinkingLevel,
      availableModels: this.availableModels,
      availableThinkingLevels: this.availableThinkingLevels,
      commands: this.commands,
    };
  }

  async getStats() {
    const usage = this.#buildUsageSnapshot();
    this.onEvent({ type: "usage_update", usage });
    return { usage };
  }

  async getUsage() {
    const checkedAt = new Date().toISOString();
    let readErr = null;
    if (!this.closed && !this.exited && this.proc?.stdin?.writable) {
      const rateLimitsPromise = this.#sendRequest("account/rateLimits/read", {}, 10000).catch((err) => {
        readErr = err;
        return null;
      });
      const accountPromise = this.accountInfo
        ? Promise.resolve(this.accountInfo)
        : this.#sendRequest("account/read", {}, 5000).catch(() => null);
      const [rateLimitsRes, accountRes] = await Promise.all([rateLimitsPromise, accountPromise]);
      if (accountRes && typeof accountRes === "object") {
        this.accountInfo = accountRes;
      }
      if (rateLimitsRes && typeof rateLimitsRes === "object") {
        this.cachedRateLimits = mergeCodexRateLimits(this.cachedRateLimits, rateLimitsRes);
      }
    }

    if (this.cachedRateLimits) {
      return normalizeCodexRateLimits(this.cachedRateLimits, this.accountInfo, checkedAt);
    }

    if (readErr) {
      const msg = formatError(readErr);
      const isAuth = /auth|login|unauthorized|401/i.test(msg);
      return {
        harness: "codex",
        checkedAt,
        plan: stringField(this.accountInfo?.account?.planType) || null,
        account: stringField(this.accountInfo?.account?.email) || null,
        description: null,
        groups: [],
        credits: null,
        unavailable: {
          reason: isAuth ? "unauthenticated" : "probe_failed",
          message: isAuth
            ? "Codex CLI is not authenticated. Run `codex login` to view rate limits."
            : `Failed to fetch Codex rate limits: ${msg}`,
        },
      };
    }

    return normalizeCodexRateLimits({}, this.accountInfo, checkedAt);
  }

  async respondToRequest(requestId, payload = {}) {
    if (!requestId) throw new Error("requestId is required");
    const pending = this.pendingPrompts.get(requestId);
    if (!pending) {
      throw new Error(`Unknown or expired requestId: ${requestId}`);
    }

    if (pending.kind === "command_approval" || pending.kind === "file_approval") {
      const decision = this.#buildApprovalDecision(pending, payload);
      this.pendingPrompts.delete(requestId);
      this.#sendResponse(pending.rpcId, { decision });
      this.onEvent({ type: "request_resolved", requestId });
      return { resolved: true, requestId };
    }

    if (pending.kind === "user_input") {
      const answers = this.#buildUserInputAnswers(pending.questions, payload);
      this.pendingPrompts.delete(requestId);
      this.#sendResponse(pending.rpcId, { answers });
      this.onEvent({ type: "request_resolved", requestId });
      return { resolved: true, requestId };
    }

    throw new Error(`Unsupported pending request kind: ${pending.kind}`);
  }

  async switchSession(sessionId) {
    const target = stringField(sessionId);
    if (!target) throw new Error("sessionId is required");
    const resolvedCwd = path.resolve(this.cwd);
    await this.#cancelAndSettleActiveTurn();
    this.#clearTransientState();
    const history = await this.#resumeExistingThread(target, resolvedCwd);
    this.onEvent({
      type: "session_reset",
      nativeSessionId: this.nativeSessionId,
      sessionFile: null,
      sessionName: this.sessionName,
      model: this.currentModel,
      thinkingLevel: this.thinkingLevel,
      availableModels: this.availableModels,
      availableThinkingLevels: this.availableThinkingLevels,
      commands: this.commands,
      startupContext: this.#buildStartupContext(),
      usage: this.#buildUsageSnapshot(),
      history,
    });
    return { sessionId: this.nativeSessionId };
  }

  async newSession() {
    const resolvedCwd = path.resolve(this.cwd);
    await this.#cancelAndSettleActiveTurn();
    this.#clearTransientState();
    await this.#startNewThread(resolvedCwd);
    this.onEvent({
      type: "session_reset",
      nativeSessionId: this.nativeSessionId,
      sessionFile: null,
      sessionName: this.sessionName,
      model: this.currentModel,
      thinkingLevel: this.thinkingLevel,
      availableModels: this.availableModels,
      availableThinkingLevels: this.availableThinkingLevels,
      commands: this.commands,
      startupContext: this.#buildStartupContext(),
      usage: this.#buildUsageSnapshot(),
      history: [],
    });
    return { sessionId: this.nativeSessionId };
  }

  async setSessionName(name) {
    const clean = String(name ?? "").trim() || null;
    this.sessionName = clean;
    this.onEvent({ type: "state_update", sessionName: this.sessionName });
    if (clean && this.nativeSessionId && !this.closed && !this.exited) {
      try {
        await this.#sendRequest(
          "thread/name/set",
          { threadId: this.nativeSessionId, name: clean },
          5000
        );
      } catch {
        // Non-fatal if server rejects rename.
      }
    }
    return { sessionName: this.sessionName };
  }

  async close() {
    if (this.closePromise) return this.closePromise;
    if (this.closed) return;
    this.closing = true;
    this.turnEpoch += 1;
    this.closePromise = this.#doClose();
    return this.closePromise;
  }

  async #doClose() {
    this.#clearPendingSteers({ emitUpdate: false });
    this.#cancelPendingPrompts();

    const child = this.proc;
    if (child && !this.exited && this.nativeSessionId && child.stdin.writable) {
      if (this.streaming && this.activeTurnId) {
        try {
          await this.#sendRequest(
            "turn/interrupt",
            { threadId: this.nativeSessionId, turnId: this.activeTurnId },
            750
          );
        } catch {
          // Best-effort interrupt before closing.
        }
      }
      try {
        await this.#sendRequest("thread/unsubscribe", { threadId: this.nativeSessionId }, 500);
      } catch {
        // Best-effort unsubscribe.
      }
    }

    this.closed = true;
    this.#clearTurnIdWaiter("Cannot steer: Codex session closed");
    this.activeTurnResolve?.();
    this.#rejectAllPending(new Error("Session closed"));
    if (this.detachStdout) {
      this.detachStdout();
      this.detachStdout = null;
    }

    await terminateChildProcess(child, this.exitPromise, () => this.exited);
  }

  #shouldSkipPermissions() {
    return (
      this.options.skipPermissions === true ||
      (this.options.isSubagent === true && this.options.skipPermissions !== false)
    );
  }

  #approvalPolicy() {
    return this.#shouldSkipPermissions() ? "never" : "on-request";
  }

  #sandboxOption() {
    const rawMode = stringField(this.options.mode);
    if (rawMode && VALID_SANDBOX_MODES.has(rawMode)) {
      return rawMode;
    }
    if (this.#shouldSkipPermissions()) {
      return "danger-full-access";
    }
    return undefined;
  }

  #resolveResumeId(options) {
    const explicit =
      stringField(options.conversationId) ||
      (typeof options.resume === "string" && options.resume.trim() ? options.resume.trim() : undefined) ||
      stringField(options.sessionPath) ||
      stringField(options.sessionFile);
    return explicit ?? null;
  }

  #mediaCtx() {
    return buildMediaCtx(this.config, this.cwd);
  }

  #buildStartupContext() {
    return discoverStartupContext({
      harness: "codex",
      cwd: this.cwd,
      piDir: this.config?.piDir,
      commands: this.commands,
    });
  }

  async #refreshModelsQuietly() {
    const cwMap = readCodexModelsCacheContextWindows(this.codexHome);
    const seen = new Set();
    const collected = [];
    let cursor;
    try {
      for (let page = 0; page < 5; page++) {
        const res = await this.#sendRequest(
          "model/list",
          { ...(cursor ? { cursor } : {}) },
          SESSION_OP_TIMEOUT_MS
        );
        const list = Array.isArray(res?.data) ? res.data : [];
        for (const item of list) {
          const norm = normalizeCodexModelEntry(item, cwMap);
          if (!norm || seen.has(norm.id)) continue;
          seen.add(norm.id);
          collected.push(norm);
        }
        const next = stringField(res?.nextCursor);
        if (!next) break;
        cursor = next;
      }
    } catch {
      // Non-fatal: thread/start still reports active model.
    }
    this.rawModelCatalog = collected;
    this.#rebuildAvailableModels();
  }

  async #refreshSkillsQuietly(cwd) {
    try {
      const res = await this.#sendRequest(
        "skills/list",
        { cwds: [cwd] },
        SESSION_OP_TIMEOUT_MS
      );
      const entries = Array.isArray(res?.data) ? res.data : [];
      const seen = new Set();
      const cmds = [];
      for (const entry of entries) {
        const list = Array.isArray(entry?.skills) ? entry.skills : [];
        for (const sk of list) {
          if (sk?.enabled === false) continue;
          const name = stringField(sk?.name);
          if (!name) continue;
          const key = name.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          cmds.push({
            name,
            description: stringField(sk.shortDescription) || stringField(sk.description) || "",
            source: "skill",
            scope: stringField(sk.scope) || null,
            path: normalizeCodexPath(sk.path) || null,
          });
        }
      }
      this.commands = cmds;
    } catch {
      // Non-fatal: filesystem discovery still populates startupContext.skills.
    }
  }

  async #startNewThread(cwd) {
    const requestedModel = stripCodexModelPrefix(this.options.model || "");
    const params = {
      cwd,
      approvalPolicy: this.#approvalPolicy(),
    };
    const sandbox = this.#sandboxOption();
    if (sandbox) params.sandbox = sandbox;
    if (requestedModel) params.model = requestedModel;
    if (typeof this.options.systemPrompt === "string" && this.options.systemPrompt.trim()) {
      params.baseInstructions = this.options.systemPrompt.trim();
    }
    if (typeof this.options.appendSystemPrompt === "string" && this.options.appendSystemPrompt.trim()) {
      params.developerInstructions = this.options.appendSystemPrompt.trim();
    }
    if (this.options.noSession === true) {
      params.ephemeral = true;
    }

    const res = await this.#sendRequest("thread/start", params, SESSION_OP_TIMEOUT_MS);
    const thread = recordField(res?.thread);
    const threadId = stringField(thread.id) || stringField(thread.sessionId);
    if (!threadId) {
      throw new Error("Codex thread/start returned no thread id");
    }
    this.nativeSessionId = threadId;
    this.#applyThreadMeta(res, requestedModel);
  }

  async #resumeExistingThread(threadId, cwd) {
    const requestedModel = stripCodexModelPrefix(this.options.model || "");
    const params = {
      threadId,
      cwd,
      approvalPolicy: this.#approvalPolicy(),
    };
    const sandbox = this.#sandboxOption();
    if (sandbox) params.sandbox = sandbox;
    if (requestedModel) params.model = requestedModel;
    if (typeof this.options.appendSystemPrompt === "string" && this.options.appendSystemPrompt.trim()) {
      params.developerInstructions = this.options.appendSystemPrompt.trim();
    }

    const res = await this.#sendRequest("thread/resume", params, SESSION_OP_TIMEOUT_MS);
    const thread = recordField(res?.thread);
    this.nativeSessionId = stringField(thread.id) || threadId;
    this.#applyThreadMeta(res, requestedModel);

    let turnsSource = thread;
    if (!Array.isArray(thread.turns) || thread.turns.length === 0) {
      try {
        const readRes = await this.#sendRequest(
          "thread/read",
          { threadId: this.nativeSessionId, includeTurns: true },
          SESSION_OP_TIMEOUT_MS
        );
        if (Array.isArray(readRes?.thread?.turns) && readRes.thread.turns.length > 0) {
          turnsSource = readRes.thread;
        }
      } catch {
        // Non-fatal fallback.
      }
    }
    return hydrateThreadHistory(turnsSource, this.#mediaCtx());
  }

  async #listThreadsQuietly(cwd, limit = 50) {
    const byId = new Map();
    const seenCursors = new Set();
    let cursor;
    try {
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const res = await this.#sendRequest(
          "thread/list",
          {
            cwd,
            limit: Math.min(100, limit),
            sortKey: "updated_at",
            sortDirection: "desc",
            archived: false,
            ...(cursor ? { cursor } : {}),
          },
          SESSION_OP_TIMEOUT_MS
        );
        const list = Array.isArray(res?.data) ? res.data : [];
        for (const item of list) {
          const rec = recordField(item);
          const id = stringField(rec.id);
          if (!id) continue;
          if (!byId.has(id)) {
            byId.set(id, rec);
          }
        }
        if (byId.size >= limit) break;
        const next = stringField(res?.nextCursor);
        if (!next || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
    } catch {
      return [];
    }
    return Array.from(byId.values()).sort((a, b) => {
      const at = Number(a.updatedAt) || 0;
      const bt = Number(b.updatedAt) || 0;
      return bt - at;
    });
  }

  #findCatalogModel(slug) {
    if (!slug) return null;
    const lower = slug.toLowerCase();
    return (
      this.rawModelCatalog.find((m) => m.id === slug) ||
      this.rawModelCatalog.find((m) => m.id.toLowerCase() === lower) ||
      null
    );
  }

  #rebuildAvailableModels() {
    const activeId = this.currentModel?.id || null;
    this.availableModels = this.rawModelCatalog
      .filter((m) => !m.hidden || (activeId && m.id === activeId))
      .map(toPublicModel);
  }

  #applyActiveModel(modelId, preferredEffort = null) {
    const slug = stringField(modelId);
    if (!slug) return;
    const catalog = this.#findCatalogModel(slug);
    if (catalog) {
      if (catalog.contextWindow && !this.contextWindow) {
        this.contextWindow = catalog.contextWindow;
      }
      this.currentModel = toPublicModel({
        ...catalog,
        contextWindow: this.contextWindow ?? catalog.contextWindow,
      });
      this.availableThinkingLevels = [...catalog.supportedEfforts];
      if (preferredEffort) {
        const match = this.availableThinkingLevels.find(
          (l) => l.toLowerCase() === String(preferredEffort).toLowerCase()
        );
        this.thinkingLevel = match || catalog.defaultEffort || preferredEffort;
      } else {
        this.thinkingLevel = catalog.defaultEffort || this.availableThinkingLevels[0] || null;
      }
    } else {
      this.currentModel = {
        id: slug,
        name: slug,
        provider: "codex",
        ref: `codex/${slug}`,
        reasoning: Boolean(preferredEffort || this.availableThinkingLevels.length > 0),
        contextWindow: this.contextWindow,
        maxTokens: null,
        input: ["text", "image"],
        cost: null,
        harness: "codex",
      };
      if (preferredEffort) {
        this.thinkingLevel = preferredEffort;
      }
    }
    this.#rebuildAvailableModels();
  }

  #applyThreadMeta(res, fallbackModelId = null) {
    const rec = recordField(res);
    const thread = recordField(rec.thread);
    const threadName = stringField(thread.name);
    if (threadName && !(this.options.isSubagent && String(this.options.name || "").trim())) {
      this.sessionName = threadName;
    }
    const modelId = stringField(rec.model) || stringField(thread.model) || fallbackModelId;
    const effort = stringField(rec.reasoningEffort) || stringField(thread.reasoningEffort) || null;
    if (modelId) {
      this.#applyActiveModel(modelId, effort);
    } else if (effort) {
      this.thinkingLevel = effort;
    }
  }

  #applyInitialEffortOption(options) {
    const raw = stringField(options.effort ?? options.thinkingLevel ?? options.thinking);
    if (!raw) return;
    if (this.availableThinkingLevels.length > 0) {
      const matched = this.availableThinkingLevels.find(
        (l) => l.toLowerCase() === raw.toLowerCase()
      );
      if (matched) {
        this.thinkingLevel = matched;
        this.pendingEffortOverride = matched;
      }
    } else {
      this.thinkingLevel = raw;
      this.pendingEffortOverride = raw;
    }
  }

  #buildUsageSnapshot(turnDurationMs = null) {
    const usage = {
      inputTokens: this.totals.inputTokens,
      outputTokens: this.totals.outputTokens,
      cacheReadTokens: this.totals.cacheReadTokens,
      cacheWriteTokens: this.totals.cacheWriteTokens,
      reasoningTokens: this.totals.reasoningTokens,
      totalTokens: this.totals.totalTokens,
      cacheHitRate: computeCacheHitRate(
        this.totals.inputTokens,
        this.totals.cacheReadTokens,
        this.totals.cacheWriteTokens
      ),
      costUsd: null,
      contextTokens: this.contextTokens,
      contextWindow: this.contextWindow,
      contextPercent: computeContextPercent(this.contextTokens, this.contextWindow),
      tps: null,
    };
    if (turnDurationMs !== null) {
      usage.turnDurationMs = turnDurationMs;
    }
    return usage;
  }

  async #cancelAndSettleActiveTurn(timeoutMs = 1500) {
    this.turnEpoch += 1;
    if (this.streaming && this.nativeSessionId && this.activeTurnId) {
      this.turnAborted = true;
      try {
        await this.#sendRequest(
          "turn/interrupt",
          { threadId: this.nativeSessionId, turnId: this.activeTurnId },
          Math.min(timeoutMs, 1000)
        );
      } catch {
        // Best-effort interrupt.
      }
    }
    const active = this.activeTurnPromise;
    if (active) {
      let timer = null;
      await Promise.race([
        active.catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          if (typeof timer.unref === "function") timer.unref();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
  }

  #settleActiveTurnOnExit(message) {
    if (!this.streaming) return;
    this.#flushAssistant(this.turnAborted ? "cancelled" : "error");
    if (this.turnAborted) {
      this.#clearPendingSteers({ emitUpdate: true });
    } else {
      this.#flushPendingSteers({ requireNoTools: false });
    }
    const turnDurationMs =
      this.turnStartMs !== null ? Math.round(performance.now() - this.turnStartMs) : null;
    this.turnStartMs = null;
    this.streaming = false;
    this.#clearTurnIdWaiter("Cannot steer: codex app-server exited");
    if (!this.closed && !this.closing) {
      this.onEvent({
        type: "turn_completed",
        aborted: this.turnAborted,
        error: this.turnAborted ? undefined : message,
        usage: turnDurationMs !== null ? { turnDurationMs } : undefined,
      });
    }
    this.activeTurnResolve?.();
  }

  #beginTurnIdWaiter() {
    this.#clearTurnIdWaiter();
    this.activeTurnId = null;
    this.activeTurnIdPromise = new Promise((resolve, reject) => {
      this.activeTurnIdResolve = resolve;
      this.activeTurnIdReject = reject;
    });
    // Prevent unhandled rejection when no steer() caller is awaiting the turn ID.
    this.activeTurnIdPromise.catch(() => {});
  }

  #resolveTurnIdWaiter(turnId) {
    this.activeTurnId = turnId;
    const resolve = this.activeTurnIdResolve;
    this.activeTurnIdResolve = null;
    this.activeTurnIdReject = null;
    this.activeTurnIdPromise = null;
    resolve?.(turnId);
  }

  #clearTurnIdWaiter(rejectReason = null) {
    this.activeTurnId = null;
    const reject = this.activeTurnIdReject;
    this.activeTurnIdResolve = null;
    this.activeTurnIdReject = null;
    this.activeTurnIdPromise = null;
    if (reject && rejectReason) {
      reject(new Error(rejectReason));
    }
  }

  #clearTransientState() {
    this.turnEpoch += 1;
    this.#clearPendingSteers({ emitUpdate: true });
    this.#cancelPendingPrompts();
    this.toolMeta.clear();
    this.streamedItemIds.clear();
    this.completedItemIds.clear();
    this.currentAssistant = null;
    this.currentItemId = null;
    this.#clearTurnIdWaiter("Cannot steer: Codex session reset");
    this.turnStartMs = null;
    this.turnAborted = false;
    this.streaming = false;
    this.contextTokens = null;
    this.sessionName = null;
    this.totals = zeroUsageTotals({ reasoningTokens: null });
  }

  #clearPendingSteers({ emitUpdate = false } = {}) {
    if (this.pendingSteers.length === 0) return;
    this.pendingSteers = [];
    if (emitUpdate) {
      this.onEvent({ type: "queue_update", steering: [], followUp: [] });
    }
  }

  #flushPendingSteers({ requireNoTools = true } = {}) {
    if (this.pendingSteers.length === 0) return false;
    if (requireNoTools && this.toolMeta.size > 0) return false;
    const toFlush = this.pendingSteers.splice(0);
    this.#flushAssistant(null);
    for (const steer of toFlush) {
      this.onEvent({
        type: "user_message",
        messageId: `user-${this.msgIdPrefix}-${++this.messageSeq}`,
        text: steer.text,
        ...(steer.media && steer.media.length > 0 ? { media: steer.media } : {}),
        delivery: "steer",
        ts: steer.ts,
      });
    }
    this.onEvent({
      type: "queue_update",
      steering: [],
      followUp: [],
    });
    return true;
  }

  #ensureAssistantBlock(itemId, blockType) {
    if (!this.currentAssistant) {
      const messageId = `asst-${this.msgIdPrefix}-${++this.messageSeq}`;
      this.currentAssistant = {
        messageId,
        blocks: [],
      };
      this.currentItemId = itemId || null;
      this.onEvent({
        type: "message_start",
        role: "assistant",
        messageId,
        model: this.currentModel?.id || null,
      });
    }
    const blocks = this.currentAssistant.blocks;
    if (blocks.length === 0 || blocks[blocks.length - 1].type !== blockType) {
      blocks.push({ type: blockType, text: "" });
    }
    this.currentItemId = itemId || this.currentItemId;
    return {
      messageId: this.currentAssistant.messageId,
      contentIndex: blocks.length - 1,
      block: blocks[blocks.length - 1],
    };
  }

  #flushAssistant(stopReason) {
    if (!this.currentAssistant) return;
    const { messageId, blocks } = this.currentAssistant;
    const thinking = blocks
      .filter((b) => b.type === "thinking")
      .map((b) => b.text)
      .join("\n");
    const text = blocks
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    const media = blocks.filter((b) => b.media).map((b) => b.media);
    this.currentAssistant = null;
    this.currentItemId = null;
    this.onEvent({
      type: "message_end",
      role: "assistant",
      messageId,
      blocks,
      text,
      thinking,
      ...(media.length > 0 ? { media } : {}),
      stopReason,
    });
  }

  #handleStdoutLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    // JSON-RPC response to our client request
    if (msg.method === undefined && msg.id !== undefined && msg.id !== null) {
      const id = Number(msg.id);
      const pending = this.pendingRpc.get(id);
      if (!pending) return;
      this.pendingRpc.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `Codex RPC error ${msg.error.code}`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (msg.method === undefined) return;

    // JSON-RPC server request (expects response with same id)
    if (msg.id !== undefined && msg.id !== null) {
      this.#handleServerRequest(msg.id, msg.method, msg.params);
      return;
    }

    // JSON-RPC server notification
    this.#handleNotification(msg.method, msg.params);
  }

  #handleServerRequest(rpcId, method, params) {
    if (this.closed || this.closing) return;
    const p = recordField(params);

    if (method === "item/commandExecution/requestApproval") {
      if (this.#shouldSkipPermissions()) {
        this.#sendResponse(rpcId, { decision: "accept" });
        return;
      }
      const requestId = `cmd-${rpcId}`;
      const amendment = Array.isArray(p.proposedExecpolicyAmendment) && p.proposedExecpolicyAmendment.length > 0
        ? p.proposedExecpolicyAmendment
        : null;
      const options = [
        { optionId: "accept", id: "accept", label: "Allow once", kind: "allow_once" },
        { optionId: "acceptForSession", id: "acceptForSession", label: "Allow for session", kind: "allow_always" },
        ...(amendment
          ? [{ optionId: "acceptWithExecpolicyAmendment", id: "acceptWithExecpolicyAmendment", label: "Allow matching commands", kind: "allow_always" }]
          : []),
        { optionId: "decline", id: "decline", label: "Decline", kind: "reject_once" },
        { optionId: "cancel", id: "cancel", label: "Cancel turn", kind: "reject_always" },
      ];
      this.pendingPrompts.set(requestId, {
        kind: "command_approval",
        rpcId,
        options,
        amendment,
      });
      this.onEvent({
        type: "approval_request",
        requestId,
        method: "command_approval",
        title: p.command ? `Run command: ${String(p.command).slice(0, 80)}` : "Allow command execution?",
        message: buildCommandApprovalMessage(p),
        options,
      });
      return;
    }

    if (method === "item/fileChange/requestApproval") {
      if (this.#shouldSkipPermissions()) {
        this.#sendResponse(rpcId, { decision: "accept" });
        return;
      }
      const requestId = `file-${rpcId}`;
      const tracked = p.itemId ? this.toolMeta.get(String(p.itemId)) : null;
      const options = [
        { optionId: "accept", id: "accept", label: "Allow once", kind: "allow_once" },
        { optionId: "acceptForSession", id: "acceptForSession", label: "Allow for session", kind: "allow_always" },
        { optionId: "decline", id: "decline", label: "Decline", kind: "reject_once" },
        { optionId: "cancel", id: "cancel", label: "Cancel turn", kind: "reject_always" },
      ];
      this.pendingPrompts.set(requestId, {
        kind: "file_approval",
        rpcId,
        options,
      });
      this.onEvent({
        type: "approval_request",
        requestId,
        method: "file_change_approval",
        title: tracked?.filePath ? `Apply changes to ${path.basename(tracked.filePath)}?` : "Apply file changes?",
        message: buildFileApprovalMessage(p, tracked),
        options,
      });
      return;
    }

    if (method === "item/tool/requestUserInput") {
      const questions = Array.isArray(p.questions) ? p.questions.map(recordField) : [];
      const firstQ = questions[0] || {};
      const requestId = `input-${rpcId}`;
      const options = Array.isArray(firstQ.options)
        ? firstQ.options.map((o) => {
            const rec = recordField(o);
            const label = stringField(rec.label) || "Option";
            return { optionId: label, id: label, label, description: stringField(rec.description) || "" };
          })
        : undefined;
      this.pendingPrompts.set(requestId, {
        kind: "user_input",
        rpcId,
        questions,
      });
      this.onEvent({
        type: "user_input_request",
        requestId,
        method: "tool_user_input",
        title: stringField(firstQ.header) || "Input requested",
        message: questions.map((q) => stringField(q.question)).filter(Boolean).join("\n") || "",
        options,
      });
      return;
    }

    this.#sendError(rpcId, -32601, `Unsupported server request: ${method}`);
  }

  #buildApprovalDecision(pending, payload) {
    if (payload.cancelled === true || payload.action === "cancel") {
      return "cancel";
    }
    const chosen = stringField(payload.optionId) || stringField(payload.value);
    if (chosen) {
      if (chosen === "acceptWithExecpolicyAmendment" && pending.amendment) {
        return { acceptWithExecpolicyAmendment: { execpolicy_amendment: pending.amendment } };
      }
      if (
        chosen === "accept" ||
        chosen === "acceptForSession" ||
        chosen === "decline" ||
        chosen === "cancel"
      ) {
        return chosen;
      }
      const lower = chosen.toLowerCase();
      if (lower.includes("session") || lower.includes("always")) return "acceptForSession";
      if (lower.includes("allow") || lower.includes("accept")) return "accept";
      if (lower.includes("cancel")) return "cancel";
      if (lower.includes("decline") || lower.includes("reject") || lower.includes("deny")) return "decline";
      throw new Error(`Invalid approval option: ${chosen}`);
    }
    const decision =
      typeof payload.confirmed === "boolean"
        ? payload.confirmed
        : typeof payload.allow === "boolean"
          ? payload.allow
          : null;
    if (decision !== null) {
      return decision ? "accept" : "decline";
    }
    return "cancel";
  }

  #buildUserInputAnswers(questions, payload) {
    if (payload.answers && typeof payload.answers === "object" && !Array.isArray(payload.answers)) {
      return payload.answers;
    }
    const answers = {};
    const singleVal = stringField(payload.value) || stringField(payload.optionId) || "";
    for (const q of questions) {
      const qid = stringField(q.id);
      if (!qid) continue;
      answers[qid] = { answers: singleVal ? [singleVal] : [] };
    }
    return answers;
  }

  #cancelPendingPrompts() {
    for (const [requestId, pending] of this.pendingPrompts) {
      this.pendingPrompts.delete(requestId);
      if (!this.exited && this.proc?.stdin?.writable) {
        if (pending.kind === "command_approval" || pending.kind === "file_approval") {
          this.#sendResponse(pending.rpcId, { decision: "cancel" });
        } else if (pending.kind === "user_input") {
          this.#sendResponse(pending.rpcId, { answers: {} });
        }
      }
      this.onEvent({ type: "request_resolved", requestId });
    }
  }

  #handleNotification(method, params) {
    if (this.closed || this.closing) return;
    const p = recordField(params);

    // Ignore notifications targeting a different thread than our active one.
    if (
      this.nativeSessionId &&
      typeof p.threadId === "string" &&
      p.threadId.length > 0 &&
      p.threadId !== this.nativeSessionId
    ) {
      return;
    }

    switch (method) {
      case "turn/started": {
        const turnId = stringField(recordField(p.turn).id);
        if (turnId) this.#resolveTurnIdWaiter(turnId);
        break;
      }

      case "item/started": {
        this.#handleItemStarted(recordField(p.item));
        break;
      }

      case "item/completed": {
        this.#handleItemCompleted(recordField(p.item));
        break;
      }

      case "item/agentMessage/delta":
      case "item/plan/delta": {
        const delta = typeof p.delta === "string" ? p.delta : "";
        if (!delta) break;
        this.#flushPendingSteers({ requireNoTools: true });
        const itemId = stringField(p.itemId);
        if (itemId) this.streamedItemIds.add(itemId);
        const slot = this.#ensureAssistantBlock(itemId, "text");
        slot.block.text += delta;
        this.onEvent({
          type: "text_delta",
          messageId: slot.messageId,
          contentIndex: slot.contentIndex,
          delta,
        });
        break;
      }

      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const delta = typeof p.delta === "string" ? p.delta : "";
        if (!delta) break;
        this.#flushPendingSteers({ requireNoTools: true });
        const itemId = stringField(p.itemId);
        if (itemId) this.streamedItemIds.add(itemId);
        const slot = this.#ensureAssistantBlock(itemId, "thinking");
        slot.block.text += delta;
        this.onEvent({
          type: "thinking_delta",
          messageId: slot.messageId,
          contentIndex: slot.contentIndex,
          delta,
        });
        break;
      }

      case "item/reasoning/summaryPartAdded": {
        const itemId = stringField(p.itemId);
        if (
          this.currentAssistant &&
          this.currentAssistant.blocks.length > 0 &&
          this.currentAssistant.blocks[this.currentAssistant.blocks.length - 1].type === "thinking"
        ) {
          const last = this.currentAssistant.blocks[this.currentAssistant.blocks.length - 1];
          if (last.text.length > 0 && !last.text.endsWith("\n\n")) {
            const delta = last.text.endsWith("\n") ? "\n" : "\n\n";
            last.text += delta;
            if (itemId) this.streamedItemIds.add(itemId);
            this.onEvent({
              type: "thinking_delta",
              messageId: this.currentAssistant.messageId,
              contentIndex: this.currentAssistant.blocks.length - 1,
              delta,
            });
          }
        }
        break;
      }

      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta": {
        const itemId = stringField(p.itemId);
        const delta = typeof p.delta === "string" ? p.delta : "";
        if (!itemId || !delta) break;
        const meta = this.toolMeta.get(itemId);
        if (!meta) break;
        meta.output = (meta.output || "") + delta;
        this.onEvent({
          type: "tool_update",
          toolCallId: itemId,
          toolName: meta.toolName,
          args: meta.args,
          partialOutput: meta.output,
          diffs: meta.diffs?.length > 0 ? meta.diffs : undefined,
          filePath: meta.filePath,
        });
        break;
      }

      case "item/fileChange/patchUpdated": {
        const itemId = stringField(p.itemId);
        if (!itemId) break;
        const meta = this.toolMeta.get(itemId);
        const diffs = convertFileChangesToDiffs(p.changes);
        const filePath = diffs[0]?.path ?? meta?.filePath ?? null;
        if (meta) {
          meta.diffs = diffs;
          meta.filePath = filePath;
        }
        this.onEvent({
          type: "tool_update",
          toolCallId: itemId,
          toolName: meta?.toolName || fileChangeToolName(p.changes),
          args: meta?.args || (filePath ? { path: filePath } : {}),
          diffs: diffs.length > 0 ? diffs : undefined,
          filePath,
        });
        break;
      }

      case "item/mcpToolCall/progress": {
        const itemId = stringField(p.itemId);
        const message = stringField(p.message);
        if (!itemId || !message) break;
        const meta = this.toolMeta.get(itemId);
        if (!meta) break;
        meta.output = meta.output ? `${meta.output}\n${message}` : message;
        this.onEvent({
          type: "tool_update",
          toolCallId: itemId,
          toolName: meta.toolName,
          args: meta.args,
          partialOutput: meta.output,
          filePath: meta.filePath,
        });
        break;
      }

      case "account/rateLimits/updated": {
        this.cachedRateLimits = mergeCodexRateLimits(this.cachedRateLimits, p);
        break;
      }

      case "thread/tokenUsage/updated": {
        const tu = recordField(p.tokenUsage);
        if (tu.total) {
          this.totals = normalizeTokenBreakdown(tu.total);
        }
        if (typeof tu.modelContextWindow === "number" && Number.isFinite(tu.modelContextWindow) && tu.modelContextWindow > 0) {
          this.contextWindow = tu.modelContextWindow;
          if (this.currentModel) {
            this.currentModel = { ...this.currentModel, contextWindow: tu.modelContextWindow };
          }
        }
        if (tu.last) {
          const last = normalizeTokenBreakdown(tu.last);
          const ctx = last.totalTokens > 0 ? last.totalTokens : last.inputTokens + last.outputTokens;
          if (ctx > 0) this.contextTokens = ctx;
        }
        this.onEvent({
          type: "usage_update",
          usage: this.#buildUsageSnapshot(),
        });
        break;
      }

      case "thread/name/updated": {
        const name = stringField(p.threadName);
        if (name && !(this.options.isSubagent && String(this.options.name || "").trim())) {
          this.sessionName = name;
          this.onEvent({ type: "state_update", sessionName: name });
        }
        break;
      }

      case "serverRequest/resolved": {
        const resolvedRpcId = p.requestId;
        for (const [reqId, pending] of this.pendingPrompts) {
          if (pending.rpcId === resolvedRpcId) {
            this.pendingPrompts.delete(reqId);
            this.onEvent({ type: "request_resolved", requestId: reqId });
            break;
          }
        }
        break;
      }

      case "error": {
        if (p.willRetry === true) break;
        const errMsg = stringField(recordField(p.error).message);
        if (errMsg) {
          this.onEvent({ type: "error", source: "codex-app-server", message: errMsg });
        }
        break;
      }

      case "turn/completed": {
        this.#handleTurnCompleted(recordField(p.turn));
        break;
      }

      default:
        break;
    }
  }

  #handleItemStarted(item) {
    const kind = item.type;
    const itemId = stringField(item.id);
    if (!itemId) return;

    if (kind === "userMessage") {
      this.#flushPendingSteers({ requireNoTools: false });
      return;
    }

    if (kind === "reasoning" || kind === "agentMessage" || kind === "plan") {
      this.#flushPendingSteers({ requireNoTools: true });
      return;
    }

    if (kind === "commandExecution") {
      this.#flushAssistant(null);
      const args = {
        command: typeof item.command === "string" ? item.command : "",
        ...(item.cwd ? { cwd: normalizeCodexPath(item.cwd) } : {}),
      };
      this.toolMeta.set(itemId, {
        type: "commandExecution",
        toolName: "bash",
        args,
        output: "",
        diffs: [],
        media: [],
        filePath: null,
        startMs: performance.now(),
      });
      this.onEvent({
        type: "tool_start",
        toolCallId: itemId,
        toolName: "bash",
        args,
        filePath: null,
      });
      return;
    }

    if (kind === "fileChange") {
      this.#flushAssistant(null);
      const diffs = convertFileChangesToDiffs(item.changes);
      const filePath = diffs[0]?.path ?? null;
      const toolName = fileChangeToolName(item.changes);
      const args = filePath ? { path: filePath } : {};
      this.toolMeta.set(itemId, {
        type: "fileChange",
        toolName,
        args,
        output: "",
        diffs,
        media: [],
        filePath,
        startMs: performance.now(),
      });
      this.onEvent({
        type: "tool_start",
        toolCallId: itemId,
        toolName,
        args,
        filePath,
        diffs: diffs.length > 0 ? diffs : undefined,
      });
      return;
    }

    if (kind === "mcpToolCall") {
      this.#flushAssistant(null);
      const toolName = item.server
        ? `${item.server}.${item.tool}`
        : stringField(item.tool) || "mcp_tool";
      const args = recordField(item.arguments);
      this.toolMeta.set(itemId, {
        type: "mcpToolCall",
        toolName,
        args,
        output: "",
        diffs: [],
        media: [],
        filePath: null,
        startMs: performance.now(),
      });
      this.onEvent({
        type: "tool_start",
        toolCallId: itemId,
        toolName,
        args,
        filePath: null,
      });
      return;
    }

    if (kind === "dynamicToolCall") {
      this.#flushAssistant(null);
      const toolName = stringField(item.tool) || "tool";
      const args = recordField(item.arguments);
      this.toolMeta.set(itemId, {
        type: "dynamicToolCall",
        toolName,
        args,
        output: "",
        diffs: [],
        media: [],
        filePath: null,
        startMs: performance.now(),
      });
      this.onEvent({
        type: "tool_start",
        toolCallId: itemId,
        toolName,
        args,
        filePath: null,
      });
      return;
    }

    if (kind === "webSearch") {
      this.#flushAssistant(null);
      const args = { query: typeof item.query === "string" ? item.query : "" };
      this.toolMeta.set(itemId, {
        type: "webSearch",
        toolName: "web_search",
        args,
        output: "",
        diffs: [],
        media: [],
        filePath: null,
        startMs: performance.now(),
      });
      this.onEvent({
        type: "tool_start",
        toolCallId: itemId,
        toolName: "web_search",
        args,
        filePath: null,
      });
      return;
    }

    if (kind === "imageView") {
      this.#flushAssistant(null);
      const filePath = normalizeCodexPath(item.path);
      const args = filePath ? { path: filePath } : {};
      const media = extractMediaForToolRead({
        toolName: "view_image",
        filePath,
        args,
        isError: false,
        mediaCtx: this.#mediaCtx(),
      });
      this.toolMeta.set(itemId, {
        type: "imageView",
        toolName: "view_image",
        args,
        output: "",
        diffs: [],
        media,
        filePath,
        startMs: performance.now(),
      });
      this.onEvent({
        type: "tool_start",
        toolCallId: itemId,
        toolName: "view_image",
        args,
        filePath,
        ...(media.length > 0 ? { media } : {}),
      });
    }
  }

  #handleItemCompleted(item) {
    const kind = item.type;
    const itemId = stringField(item.id);
    if (!itemId) return;
    this.completedItemIds.add(itemId);

    if (kind === "agentMessage" || kind === "plan") {
      const fullText = typeof item.text === "string" ? item.text : "";
      if (!this.streamedItemIds.has(itemId) && fullText) {
        this.#flushPendingSteers({ requireNoTools: true });
        const slot = this.#ensureAssistantBlock(itemId, "text");
        slot.block.text += fullText;
        this.onEvent({
          type: "text_delta",
          messageId: slot.messageId,
          contentIndex: slot.contentIndex,
          delta: fullText,
        });
      }
      this.streamedItemIds.delete(itemId);
      return;
    }

    if (kind === "reasoning") {
      if (!this.streamedItemIds.has(itemId)) {
        const thought = extractReasoningItemText(item);
        if (thought) {
          this.#flushPendingSteers({ requireNoTools: true });
          const slot = this.#ensureAssistantBlock(itemId, "thinking");
          slot.block.text += thought;
          this.onEvent({
            type: "thinking_delta",
            messageId: slot.messageId,
            contentIndex: slot.contentIndex,
            delta: thought,
          });
        }
      }
      this.streamedItemIds.delete(itemId);
      return;
    }

    if (kind === "commandExecution") {
      const meta = this.toolMeta.get(itemId);
      this.toolMeta.delete(itemId);
      const args = meta?.args || {
        command: typeof item.command === "string" ? item.command : "",
        ...(item.cwd ? { cwd: normalizeCodexPath(item.cwd) } : {}),
      };
      const exitCode = Number.isInteger(item.exitCode) ? item.exitCode : null;
      const durationMs = Number.isFinite(item.durationMs)
        ? item.durationMs
        : meta
          ? Math.round(performance.now() - meta.startMs)
          : null;
      const output =
        typeof item.aggregatedOutput === "string"
          ? item.aggregatedOutput
          : (meta?.output ?? "");
      const isError = item.status === "failed" || item.status === "declined";
      this.onEvent({
        type: isError ? "tool_error" : "tool_done",
        toolCallId: itemId,
        toolName: "bash",
        args,
        output: output || (isError && exitCode !== null ? `Command exited with code ${exitCode}.` : ""),
        diffs: [],
        exitCode,
        durationMs,
        filePath: null,
      });
      return;
    }

    if (kind === "fileChange") {
      const meta = this.toolMeta.get(itemId);
      this.toolMeta.delete(itemId);
      const diffs = convertFileChangesToDiffs(item.changes);
      const finalDiffs = diffs.length > 0 ? diffs : (meta?.diffs ?? []);
      const filePath = finalDiffs[0]?.path ?? meta?.filePath ?? null;
      const toolName = meta?.toolName || fileChangeToolName(item.changes);
      const args = filePath ? { path: filePath } : (meta?.args ?? {});
      const durationMs = meta ? Math.round(performance.now() - meta.startMs) : null;
      const isError = item.status === "failed" || item.status === "declined";

      if (!isError && this.onFileEdited) {
        const editedPaths = new Set();
        for (const d of finalDiffs) {
          if (d.path) editedPaths.add(d.path);
          if (d.movePath) editedPaths.add(d.movePath);
        }
        for (const target of editedPaths) {
          this.onFileEdited({ path: target, cwd: this.cwd });
        }
      }

      this.onEvent({
        type: isError ? "tool_error" : "tool_done",
        toolCallId: itemId,
        toolName,
        args,
        output: meta?.output ?? "",
        diffs: finalDiffs,
        exitCode: null,
        durationMs,
        filePath,
      });
      return;
    }

    if (kind === "mcpToolCall") {
      const meta = this.toolMeta.get(itemId);
      this.toolMeta.delete(itemId);
      const toolName =
        meta?.toolName ||
        (item.server ? `${item.server}.${item.tool}` : stringField(item.tool) || "mcp_tool");
      const args = meta?.args || recordField(item.arguments);
      const durationMs = Number.isFinite(item.durationMs)
        ? item.durationMs
        : meta
          ? Math.round(performance.now() - meta.startMs)
          : null;
      const isError = item.status === "failed" || Boolean(item.error);
      const output = isError
        ? stringField(recordField(item.error).message) || "MCP tool failed"
        : extractMcpContentText(item.result?.content, item.result?.structuredContent);
      const media = mergeMediaLists(
        meta?.media,
        extractMediaFromContent(item.result?.content, this.#mediaCtx())
      );
      this.onEvent({
        type: isError ? "tool_error" : "tool_done",
        toolCallId: itemId,
        toolName,
        args,
        output,
        diffs: [],
        ...(media.length > 0 ? { media } : {}),
        exitCode: null,
        durationMs,
        filePath: null,
      });
      return;
    }

    if (kind === "dynamicToolCall") {
      const meta = this.toolMeta.get(itemId);
      this.toolMeta.delete(itemId);
      const toolName = meta?.toolName || stringField(item.tool) || "tool";
      const args = meta?.args || recordField(item.arguments);
      const durationMs = Number.isFinite(item.durationMs)
        ? item.durationMs
        : meta
          ? Math.round(performance.now() - meta.startMs)
          : null;
      const isError = item.status === "failed" || item.success === false;
      const output = extractDynamicToolText(item.contentItems);
      this.onEvent({
        type: isError ? "tool_error" : "tool_done",
        toolCallId: itemId,
        toolName,
        args,
        output,
        diffs: [],
        exitCode: null,
        durationMs,
        filePath: null,
      });
      return;
    }

    if (kind === "webSearch") {
      const meta = this.toolMeta.get(itemId);
      this.toolMeta.delete(itemId);
      const durationMs = meta ? Math.round(performance.now() - meta.startMs) : null;
      let output = "";
      if (Array.isArray(item.results) && item.results.length > 0) {
        output = `${item.results.length} search result${item.results.length === 1 ? "" : "s"}`;
      }
      this.onEvent({
        type: "tool_done",
        toolCallId: itemId,
        toolName: "web_search",
        args: meta?.args || { query: typeof item.query === "string" ? item.query : "" },
        output,
        diffs: [],
        exitCode: null,
        durationMs,
        filePath: null,
      });
      return;
    }

    if (kind === "imageView") {
      const meta = this.toolMeta.get(itemId);
      this.toolMeta.delete(itemId);
      const filePath = normalizeCodexPath(item.path) ?? meta?.filePath ?? null;
      const args = filePath ? { path: filePath } : (meta?.args ?? {});
      const media = mergeMediaLists(
        meta?.media,
        extractMediaForToolRead({
          toolName: "view_image",
          filePath,
          args,
          isError: false,
          mediaCtx: this.#mediaCtx(),
        })
      );
      const durationMs = meta ? Math.round(performance.now() - meta.startMs) : null;
      this.onEvent({
        type: "tool_done",
        toolCallId: itemId,
        toolName: "view_image",
        args,
        output: "",
        diffs: [],
        ...(media.length > 0 ? { media } : {}),
        exitCode: null,
        durationMs,
        filePath,
      });
      return;
    }

    if (kind === "contextCompaction") {
      this.onEvent({
        type: "notice",
        level: "info",
        source: "codex-app-server",
        message: "Context compacted",
      });
    }
  }

  #handleTurnCompleted(turn) {
    if (Array.isArray(turn.items)) {
      for (const rawItem of turn.items) {
        const it = recordField(rawItem);
        const itemId = stringField(it.id);
        if (!itemId || this.completedItemIds.has(itemId)) continue;
        this.#handleItemCompleted(it);
      }
    }
    this.completedItemIds.clear();
    const status = stringField(turn.status) || "completed";
    const stopReason =
      status === "interrupted" ? "cancelled" : status === "failed" ? "error" : "end_turn";
    this.#flushAssistant(stopReason);
    if (status === "interrupted" || this.turnAborted) {
      this.#clearPendingSteers({ emitUpdate: true });
    } else {
      this.#flushPendingSteers({ requireNoTools: false });
    }

    const turnDurationMs =
      Number.isFinite(turn.durationMs)
        ? turn.durationMs
        : this.turnStartMs !== null
          ? Math.round(performance.now() - this.turnStartMs)
          : null;
    this.turnStartMs = null;
    this.streaming = false;
    this.#clearTurnIdWaiter("Cannot steer: Codex turn already completed");

    const aborted = status === "interrupted" || this.turnAborted;
    const errorMessage =
      status === "failed"
        ? stringField(recordField(turn.error).message) || "Codex turn failed"
        : null;

    const usage = this.#buildUsageSnapshot(turnDurationMs);
    this.onEvent({ type: "usage_update", usage });
    if (errorMessage) {
      this.onEvent({ type: "error", source: "codex-app-server", message: errorMessage });
    }
    this.onEvent({
      type: "turn_completed",
      aborted,
      error: errorMessage || undefined,
      usage: turnDurationMs !== null ? { ...usage, turnDurationMs } : usage,
    });
    this.activeTurnResolve?.();
  }

  #sendRequest(method, params = {}, timeoutMs = SESSION_OP_TIMEOUT_MS) {
    if (this.closed || this.exited || !this.proc || this.proc.stdin.destroyed) {
      return Promise.reject(new Error(`Cannot send ${method}: codex app-server process is not running`));
    }
    const id = ++this.rpcSeq;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pendingRpc.delete(id);
              reject(new Error(`Codex RPC request timed out: ${method} (${timeoutMs}ms)`));
            }, timeoutMs)
          : null;
      if (timer && typeof timer.unref === "function") timer.unref();

      this.pendingRpc.set(id, { method, resolve, reject, timer });
      try {
        this.#writeRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  #sendNotify(method, params = {}) {
    if (this.closed || this.exited || !this.proc || this.proc.stdin.destroyed) return;
    try {
      this.#writeRaw({ jsonrpc: "2.0", method, params });
    } catch {
      // Ignore write errors during shutdown.
    }
  }

  #sendResponse(id, result) {
    if (this.exited || !this.proc || this.proc.stdin.destroyed) return;
    try {
      this.#writeRaw({ jsonrpc: "2.0", id, result });
    } catch {
      // Ignore write errors during shutdown.
    }
  }

  #sendError(id, code, message) {
    if (this.exited || !this.proc || this.proc.stdin.destroyed) return;
    try {
      this.#writeRaw({ jsonrpc: "2.0", id, error: { code, message } });
    } catch {
      // Ignore write errors during shutdown.
    }
  }

  #writeRaw(record) {
    if (!this.proc || this.proc.stdin.destroyed) {
      throw new Error("codex app-server stdin is closed");
    }
    this.proc.stdin.write(`${JSON.stringify(record)}\n`);
  }

  #rejectAllPending(err) {
    for (const pending of this.pendingRpc.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingRpc.clear();
  }
}
