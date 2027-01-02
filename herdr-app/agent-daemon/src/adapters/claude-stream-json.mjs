import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { resolveClaudeBinary as resolveClaudeBinaryFromConfig } from "../config.mjs";
import { discoverStartupContext } from "../discovery.mjs";
import { attachJsonlLineReader } from "../jsonl.mjs";
import {
  extractMediaForToolRead,
  extractMediaFromContent,
  extractMediaFromPromptImages,
  mergeMediaLists,
} from "../media.mjs";
import {
  computeCacheHitRate,
  computeContextPercent,
  formatError,
} from "../protocol.mjs";
import { mergeClaudeRateLimitEvent, normalizeClaudeUsagePayload } from "../quota.mjs";
import {
  buildChildEnv,
  buildMediaCtx,
  createMessageIdPrefix,
  createStderrRingBuffer,
  forceKillTree,
  normalizeWindowsDrivePath,
  recordField,
  stringField,
  waitForExit,
  zeroUsageTotals,
} from "./process-utils.mjs";

const CLAUDE_CAPABILITIES = Object.freeze({
  streamsThinking: true,
  supportsSteer: false,
  supportsFollowUp: false,
  reportsCost: true,
  reportsCacheHit: true,
  reportsTps: false,
  reportsContextWindow: true,
  nativeDiffs: true,
  supportsModelSwitch: true,
  supportsEffortCycle: true,
  supportsTree: false,
});

const INIT_TIMEOUT_MS = 20000;
const CONTROL_OP_TIMEOUT_MS = 15000;
const ABORT_SETTLE_TIMEOUT_MS = 2500;
const DEFAULT_EFFORT_LEVELS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
const VALID_PERMISSION_MODES = new Set([
  "default",
  "manual",
  "acceptEdits",
  "auto",
  "bypassPermissions",
  "dontAsk",
  "plan",
]);
const FILE_MUTATION_TOOLS = new Set([
  "edit",
  "write",
  "multiedit",
  "notebookedit",
  "edit_file",
  "write_file",
  "create_file",
]);

function normalizePathForCompare(p) {
  if (typeof p !== "string") return "";
  let s = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") s = s.toLowerCase();
  return s;
}

export const normalizeClaudePath = normalizeWindowsDrivePath;

export function stripClaudeProviderPrefix(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed.replace(/^(?:claude|anthropic)[:/]/i, "");
}

export function resolveClaudeBinary(
  configured,
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir()
) {
  const explicit =
    (typeof configured === "string" && configured.trim()) ||
    (typeof env?.AGENT_DAEMON_CLAUDE_BINARY === "string" && env.AGENT_DAEMON_CLAUDE_BINARY.trim()) ||
    "";
  return resolveClaudeBinaryFromConfig(explicit, env, platform, homeDir);
}

export function resolveClaudeDir(config = {}, env = process.env) {
  if (typeof config?.claudeDir === "string" && config.claudeDir.trim()) {
    return config.claudeDir.trim();
  }
  if (typeof env?.CLAUDE_CONFIG_DIR === "string" && env.CLAUDE_CONFIG_DIR.trim()) {
    return env.CLAUDE_CONFIG_DIR.trim();
  }
  return path.join(os.homedir(), ".claude");
}

export function buildClaudeCliArgs({
  model = null,
  effort = null,
  resumeId = null,
  continueLatest = false,
  noSession = false,
  skipPermissions = true,
  mode = null,
  systemPrompt = null,
  appendSystemPrompt = null,
  tools = null,
  settingSources = "user,project,local",
  mcpConfig = null,
} = {}) {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-prompt-tool",
    "stdio",
  ];

  if (settingSources) {
    args.push("--setting-sources", String(settingSources));
  }

  if (skipPermissions) {
    args.push("--permission-mode", "bypassPermissions", "--dangerously-skip-permissions");
  } else {
    const resolvedMode =
      typeof mode === "string" && VALID_PERMISSION_MODES.has(mode.trim())
        ? mode.trim()
        : "default";
    args.push("--permission-mode", resolvedMode);
  }

  const cleanModel = stripClaudeProviderPrefix(model || "");
  if (cleanModel) {
    args.push("--model", cleanModel);
  }

  const cleanEffort = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  if (cleanEffort) {
    args.push("--effort", cleanEffort);
  }

  if (typeof resumeId === "string" && resumeId.trim()) {
    args.push("--resume", resumeId.trim());
  } else if (continueLatest) {
    args.push("--continue");
  }

  if (noSession) {
    args.push("--no-session-persistence");
  }

  if (typeof systemPrompt === "string" && systemPrompt.trim()) {
    args.push("--system-prompt", systemPrompt);
  }

  if (typeof appendSystemPrompt === "string" && appendSystemPrompt.trim()) {
    args.push("--append-system-prompt", appendSystemPrompt);
  }

  if (Array.isArray(tools) && tools.length > 0) {
    args.push("--tools", tools.join(","));
  }

  if (typeof mcpConfig === "string" && mcpConfig.trim()) {
    args.push("--mcp-config", mcpConfig.trim());
  }

  return args;
}

export function buildClaudeSpawnSpec(
  config,
  internal = {},
  cliArgs = [],
  env = process.env,
  platform = process.platform
) {
  if (internal.spawnCommand) {
    const prefix = Array.isArray(internal.spawnArgs) ? internal.spawnArgs : [];
    const passCli = internal.passCliArgs !== false;
    return {
      command: internal.spawnCommand,
      args: passCli ? [...prefix, ...cliArgs] : [...prefix],
    };
  }
  const command = resolveClaudeBinary(config?.claudeBinary, env, platform);
  return { command, args: [...cliArgs] };
}

function extractFilePathFromToolArgs(toolName, args) {
  const rec = recordField(args);
  for (const key of ["file_path", "path", "filePath", "notebook_path", "target_file", "file"]) {
    const candidate = normalizeClaudePath(rec[key]);
    if (candidate) return candidate;
  }
  return null;
}

export function synthesizeClaudeToolDiffs(toolName, args, filePath = null) {
  const nameLower = String(toolName || "").trim().toLowerCase();
  const rec = recordField(args);
  const resolvedPath = filePath || extractFilePathFromToolArgs(toolName, rec);

  if (nameLower === "edit" || nameLower === "edit_file") {
    const oldText = typeof rec.old_string === "string" ? rec.old_string : undefined;
    const newText = typeof rec.new_string === "string" ? rec.new_string : undefined;
    if (resolvedPath && newText !== undefined) {
      return [{ path: resolvedPath, oldText: oldText ?? "", newText }];
    }
    return [];
  }

  if (nameLower === "multiedit") {
    const edits = Array.isArray(rec.edits) ? rec.edits : [];
    const diffs = [];
    for (const edit of edits) {
      const e = recordField(edit);
      if (typeof e.new_string === "string" && resolvedPath) {
        diffs.push({
          path: resolvedPath,
          oldText: typeof e.old_string === "string" ? e.old_string : "",
          newText: e.new_string,
        });
      }
    }
    return diffs;
  }

  if (nameLower === "write" || nameLower === "write_file" || nameLower === "create_file") {
    const newText = typeof rec.content === "string" ? rec.content : undefined;
    if (resolvedPath && newText !== undefined) {
      return [{ path: resolvedPath, oldText: "", newText }];
    }
    return [];
  }

  return [];
}

function extractToolResultText(content, toolUseResult = null) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (!block) continue;
      if (typeof block === "string") {
        parts.push(block);
      } else if (block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  const extra = recordField(toolUseResult);
  if (typeof extra.stdout === "string" || typeof extra.stderr === "string") {
    return [extra.stdout || "", extra.stderr || ""].filter(Boolean).join("\n");
  }
  if (typeof extra.content === "string") return extra.content;
  if (typeof extra.text === "string") return extra.text;
  return "";
}

function extractExitCodeFromResult(toolUseResult) {
  const rec = recordField(toolUseResult);
  const code = rec.exitCode ?? rec.exit_code;
  return typeof code === "number" && Number.isInteger(code) ? code : null;
}

function normalizeClaudeCommand(cmd) {
  if (typeof cmd === "string" && cmd.trim()) {
    return {
      name: cmd.trim().replace(/^\//, ""),
      description: "",
      source: "native",
      scope: null,
      path: null,
    };
  }
  const rec = recordField(cmd);
  const name = stringField(rec.name)?.replace(/^\//, "");
  if (!name) return null;
  const source = rec.builtin ? "native" : stringField(rec.source) ?? "user";
  return {
    name,
    description: typeof rec.description === "string" ? rec.description : "",
    source,
    scope: stringField(rec.source) ?? null,
    path: null,
  };
}

function normalizeInitModels(rawModels) {
  if (!Array.isArray(rawModels)) {
    return { models: [], aliasToId: new Map(), defaultModelId: null };
  }
  const aliasToId = new Map();
  let defaultModelId = null;
  const seenIds = new Set();
  const namedResolvedIds = new Set();

  for (const m of rawModels) {
    const rec = recordField(m);
    const val = stringField(rec.value);
    const resolved = stringField(rec.resolvedModel) || val;
    if (!val || !resolved) continue;
    aliasToId.set(val.toLowerCase(), resolved);
    aliasToId.set(resolved.toLowerCase(), resolved);
    if (val === "default") {
      defaultModelId = resolved;
    } else {
      namedResolvedIds.add(resolved);
    }
  }

  const models = [];
  for (const m of rawModels) {
    const rec = recordField(m);
    const val = stringField(rec.value);
    const resolved = stringField(rec.resolvedModel) || val;
    if (!val || !resolved) continue;
    // Skip synthetic "default" entry when its resolved model already has a named entry.
    if (val === "default" && namedResolvedIds.has(resolved)) continue;
    if (seenIds.has(resolved)) continue;
    seenIds.add(resolved);

    const effortLevels = Array.isArray(rec.supportedEffortLevels)
      ? rec.supportedEffortLevels.map((l) => String(l).trim().toLowerCase()).filter(Boolean)
      : [];

    models.push({
      id: resolved,
      name: stringField(rec.displayName) || resolved,
      provider: "claude",
      ref: `claude/${resolved}`,
      reasoning: Boolean(rec.supportsEffort || rec.supportsAdaptiveThinking || effortLevels.length > 0),
      contextWindow: Number.isFinite(rec.contextWindow) ? rec.contextWindow : null,
      maxTokens: Number.isFinite(rec.maxTokens) ? rec.maxTokens : null,
      input: ["text", "image"],
      cost: null,
      alias: val,
      supportedEffortLevels: effortLevels.length > 0 ? effortLevels : [...DEFAULT_EFFORT_LEVELS],
    });
  }

  return { models, aliasToId, defaultModelId };
}

function buildPermissionMessage(toolName, input, decisionReason, blockedPath) {
  const parts = [];
  if (toolName) parts.push(`Tool: ${toolName}`);
  const rec = recordField(input);
  const filePath = normalizeClaudePath(blockedPath) || extractFilePathFromToolArgs(toolName, rec);
  if (filePath) parts.push(`Path: ${filePath}`);
  const cmd = stringField(rec.command) || stringField(rec.CommandLine);
  if (cmd) parts.push(`Command: ${cmd.trim()}`);
  if (typeof decisionReason === "string" && decisionReason.trim()) {
    parts.push(`Reason: ${decisionReason.trim()}`);
  }
  return parts.join("\n");
}

function buildPromptUserMessage(text, images = [], sessionId = null) {
  const blocks = [];
  if (typeof text === "string" && text.length > 0) {
    blocks.push({ type: "text", text });
  }
  if (Array.isArray(images)) {
    for (const img of images) {
      if (img && typeof img.data === "string" && typeof img.mimeType === "string") {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: img.mimeType,
            data: img.data,
          },
        });
      }
    }
  }
  const content =
    blocks.length === 1 && blocks[0].type === "text"
      ? blocks[0].text
      : blocks.length > 0
        ? blocks
        : "";
  const msg = {
    type: "user",
    message: {
      role: "user",
      content,
    },
  };
  if (sessionId) {
    msg.session_id = sessionId;
  }
  return msg;
}

function numField(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractResultUsage(msg) {
  const u = recordField(msg?.usage);
  const inputTokens = numField(u.input_tokens);
  const outputTokens = numField(u.output_tokens);
  const cacheReadTokens = numField(u.cache_read_input_tokens) ?? 0;
  const cacheWriteTokens = numField(u.cache_creation_input_tokens) ?? 0;

  let contextWindow = null;
  const modelUsage = recordField(msg?.modelUsage);
  for (const entry of Object.values(modelUsage)) {
    const rec = recordField(entry);
    const cw = numField(rec.contextWindow);
    if (cw && cw > 0) {
      contextWindow = cw;
      break;
    }
  }

  const totalCostUsd = numField(msg?.total_cost_usd);
  if (inputTokens === undefined && outputTokens === undefined && totalCostUsd === undefined) {
    return { turnUsage: null, contextWindow, totalCostUsd: null };
  }

  const inTok = inputTokens ?? 0;
  const outTok = outputTokens ?? 0;
  return {
    turnUsage: {
      inputTokens: inTok,
      outputTokens: outTok,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens: inTok + outTok + cacheReadTokens + cacheWriteTokens,
    },
    contextWindow,
    totalCostUsd: totalCostUsd ?? null,
  };
}

function cleanTitle(raw) {
  const oneLine = String(raw || "").replace(/\s+/g, " ").trim();
  if (!oneLine) return "";
  return oneLine.length > 96 ? `${oneLine.slice(0, 93)}…` : oneLine;
}

function extractUserTextFromRecord(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function readPrefixText(filePath, maxBytes = 16 * 1024) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

export function listClaudeSessionFiles({ claudeDir, cwd, limit = 50 } = {}) {
  const root = claudeDir || path.join(os.homedir(), ".claude");
  const projectsDir = path.join(root, "projects");
  if (!fs.existsSync(projectsDir)) return [];

  const targetCwdNorm = cwd ? normalizePathForCompare(cwd) : "";
  const maxItems = Number.isInteger(limit) && limit > 0 ? Math.min(200, limit) : 50;

  let dirs;
  try {
    dirs = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates = [];
  for (const dirEnt of dirs) {
    if (!dirEnt.isDirectory()) continue;
    const projectPath = path.join(projectsDir, dirEnt.name);
    let files;
    try {
      files = fs.readdirSync(projectPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const fileEnt of files) {
      if (!fileEnt.isFile() || !fileEnt.name.endsWith(".jsonl")) continue;
      const fullPath = path.join(projectPath, fileEnt.name);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(fullPath).mtimeMs;
      } catch {
        continue;
      }
      candidates.push({ fullPath, mtimeMs, fallbackId: fileEnt.name.slice(0, -6) });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const results = [];
  for (const cand of candidates) {
    if (results.length >= maxItems) break;
    const head = readPrefixText(cand.fullPath);
    if (!head) continue;
    let sessionId = cand.fallbackId;
    let sessionCwd = "";
    let firstUser = "";
    let title = "";
    for (const line of head.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!sessionCwd && typeof obj.cwd === "string" && obj.cwd.trim()) {
        sessionCwd = obj.cwd.trim();
      }
      if (typeof obj.sessionId === "string" && obj.sessionId.trim()) {
        sessionId = obj.sessionId.trim();
      } else if (typeof obj.session_id === "string" && obj.session_id.trim()) {
        sessionId = obj.session_id.trim();
      }
      if (!title && obj.type === "summary" && typeof obj.summary === "string") {
        title = obj.summary.trim();
      }
      if (!firstUser && obj.type === "user" && obj.message?.role === "user") {
        const txt = extractUserTextFromRecord(obj.message.content).trim();
        if (txt) firstUser = txt;
      }
      if (sessionCwd && (title || firstUser)) break;
    }

    if (targetCwdNorm && sessionCwd && normalizePathForCompare(sessionCwd) !== targetCwdNorm) {
      continue;
    }
    if (targetCwdNorm && !sessionCwd) {
      continue;
    }

    results.push({
      id: sessionId,
      sessionId,
      sessionPath: cand.fullPath,
      cwd: sessionCwd || cwd || "",
      title: cleanTitle(title || firstUser) || sessionId.slice(0, 12),
      hasTitle: Boolean(title || firstUser),
      updatedAt: new Date(cand.mtimeMs).toISOString(),
      harness: "claude",
    });
  }

  return results;
}

export function loadClaudeTranscriptHistory(sessionId, { claudeDir, cwd, mediaCtx = {} } = {}) {
  if (!sessionId) return [];
  const root = claudeDir || path.join(os.homedir(), ".claude");
  const projectsDir = path.join(root, "projects");
  if (!fs.existsSync(projectsDir)) return [];

  let targetFile = null;
  try {
    for (const dirEnt of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!dirEnt.isDirectory()) continue;
      const candidate = path.join(projectsDir, dirEnt.name, `${sessionId}.jsonl`);
      if (fs.existsSync(candidate)) {
        targetFile = candidate;
        break;
      }
    }
  } catch {
    return [];
  }
  if (!targetFile) return [];

  let raw;
  try {
    raw = fs.readFileSync(targetFile, "utf8");
  } catch {
    return [];
  }

  const items = [];
  const toolsById = new Map();

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (obj.isSidechain || obj.parent_tool_use_id) continue;
    const ts = obj.timestamp ? Date.parse(obj.timestamp) || Date.now() : Date.now();

    if (obj.type === "user" && obj.message?.role === "user") {
      const content = obj.message.content;
      if (Array.isArray(content) && content.some((b) => b?.type === "tool_result")) {
        for (const block of content) {
          if (block?.type !== "tool_result" || !block.tool_use_id) continue;
          const toolItem = toolsById.get(block.tool_use_id);
          if (!toolItem) continue;
          toolItem.output = extractToolResultText(block.content, obj.tool_use_result);
          toolItem.isError = Boolean(block.is_error);
          toolItem.status = toolItem.isError ? "error" : "done";
          const exitCode = extractExitCodeFromResult(obj.tool_use_result);
          if (exitCode !== null) toolItem.exitCode = exitCode;
        }
        continue;
      }
      const text = extractUserTextFromRecord(content);
      const media = extractMediaFromContent(content, mediaCtx);
      if (text || media.length > 0) {
        const userItem = {
          id: `hist-user-${items.length}`,
          role: "user",
          text,
          ts,
        };
        if (media.length > 0) userItem.media = media;
        items.push(userItem);
      }
      continue;
    }

    if (obj.type === "assistant" && obj.message?.role === "assistant") {
      const content = Array.isArray(obj.message.content) ? obj.message.content : [];
      const blocks = [];
      const toolCalls = [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "thinking" && typeof block.thinking === "string") {
          blocks.push({ type: "thinking", text: block.thinking });
        } else if (block.type === "text" && typeof block.text === "string") {
          blocks.push({ type: "text", text: block.text });
        } else if (block.type === "tool_use" && block.id) {
          toolCalls.push(block);
        }
      }
      if (blocks.length > 0) {
        items.push({
          id: `hist-asst-${items.length}`,
          role: "assistant",
          blocks,
          text: blocks.filter((b) => b.type === "text").map((b) => b.text).join(""),
          thinking: blocks.filter((b) => b.type === "thinking").map((b) => b.text).join("\n"),
          done: true,
          stopReason: obj.message.stop_reason ?? null,
          ts,
        });
      }
      for (const tc of toolCalls) {
        const toolName = stringField(tc.name) || "tool";
        const args = recordField(tc.input);
        const filePath = extractFilePathFromToolArgs(toolName, args);
        const diffs = synthesizeClaudeToolDiffs(toolName, args, filePath);
        const toolItem = {
          id: tc.id,
          role: "tool",
          toolCallId: tc.id,
          toolName,
          args,
          status: "done",
          output: "",
          diffs,
          isError: false,
          exitCode: null,
          durationMs: null,
          filePath,
          ts,
        };
        toolsById.set(tc.id, toolItem);
        items.push(toolItem);
      }
    }
  }

  return items;
}

export class ClaudeStreamJsonAdapter {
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
    this.pendingControls = new Map();
    this.pendingPrompts = new Map();
    this.stderrBuf = createStderrRingBuffer();
    this.closed = false;
    this.closing = false;
    this.restarting = false;
    this.closePromise = null;
    this.exited = false;
    this.exitPromise = null;

    this.controlSeq = 0;
    this.msgIdPrefix = createMessageIdPrefix();
    this.messageSeq = 0;
    this.turnEpoch = 0;
    this.streaming = false;
    this.activeTurnResolve = null;
    this.activeTurnPromise = null;
    this.turnStartMs = null;
    this.turnAborted = false;

    this.nativeSessionId = this.#resolveResumeId(options);
    this.sessionName = options.name ? String(options.name).trim() : null;
    this.currentModel = null;
    this.requestedModel = stripClaudeProviderPrefix(options.model || "") || null;
    this.thinkingLevel =
      stringField(options.effort ?? options.thinkingLevel ?? options.thinking)?.toLowerCase() ?? null;
    this.currentMode = stringField(options.mode) ?? (this.#shouldSkipPermissions() ? "bypassPermissions" : "default");
    this.availableModels = [];
    this.modelAliasMap = new Map();
    this.availableThinkingLevels = [...DEFAULT_EFFORT_LEVELS];
    this.commands = [];
    this.contextWindow = null;
    this.contextTokens = null;
    this.baseTotals = zeroUsageTotals({ costUsd: 0 });
    this.lastProcessCostUsd = 0;
    this.accountInfo = null;
    this.liveRateLimits = new Map();

    this.toolMeta = new Map();
    this.streamingToolsByIndex = new Map();
    this.currentAssistant = null;
    this.streamedMessageIds = new Set();
    this.activeAnthropicMessageId = null;
    this.activeStopReason = null;
  }

  async start() {
    const resolvedCwd = path.resolve(this.cwd);
    if (!fs.existsSync(resolvedCwd)) {
      throw new Error(`Working directory does not exist: ${resolvedCwd}`);
    }

    const resumeId = this.#resolveResumeId(this.options);
    const wantContinue = this.options.continue === true || this.options.resume === true;

    await this.#spawnProcess({
      resumeId,
      continueLatest: !resumeId && wantContinue,
    });

    const history = resumeId
      ? loadClaudeTranscriptHistory(resumeId, {
          claudeDir: this.#claudeDir(),
          cwd: resolvedCwd,
          mediaCtx: this.#mediaCtx(),
        })
      : [];

    this.onEvent({
      type: "session_ready",
      capabilities: { ...CLAUDE_CAPABILITIES },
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
    if (this.closed) {
      throw new Error("Cannot send prompt: Claude session is closed");
    }
    if (this.streaming) {
      throw new Error("A turn is already in progress");
    }

    if (this.exited || !this.proc || this.proc.stdin.destroyed) {
      await this.#spawnProcess({ resumeId: this.nativeSessionId });
    }

    const messageText = String(text ?? "");
    const media = extractMediaFromPromptImages(opts.images, this.#mediaCtx());
    const payload = buildPromptUserMessage(messageText, opts.images, this.nativeSessionId);

    this.turnEpoch += 1;
    this.streaming = true;
    this.turnAborted = false;
    this.turnStartMs = performance.now();
    this.streamedMessageIds.clear();
    this.streamingToolsByIndex.clear();
    this.activeAnthropicMessageId = null;
    this.activeStopReason = null;

    this.onEvent({
      type: "user_message",
      messageId: `user-${this.msgIdPrefix}-${++this.messageSeq}`,
      text: messageText,
      ...(media.length > 0 ? { media } : {}),
      delivery: "prompt",
    });
    this.onEvent({ type: "turn_started" });

    this.activeTurnPromise = new Promise((resolve) => {
      this.activeTurnResolve = resolve;
    });

    try {
      this.#writeRaw(payload);
    } catch (err) {
      this.#finishTurn({
        aborted: false,
        error: formatError(err),
        emitErrorEvent: true,
      });
      throw err;
    }

    return { started: true, sessionId: this.nativeSessionId };
  }

  async steer() {
    throw new Error("Claude Code stream-json does not support mid-turn steer");
  }

  async followUp() {
    throw new Error("Claude Code stream-json does not support follow-up queues");
  }

  async abort() {
    if (this.closed || !this.streaming) {
      return { aborted: false };
    }
    this.turnAborted = true;
    this.#cancelPendingPrompts({ interrupt: true });

    if (!this.exited && this.proc?.stdin?.writable) {
      try {
        await this.#sendControlRequest({ subtype: "interrupt" }, 3000);
      } catch {
        // Fall back to waiting / hard kill below.
      }
    }

    if (this.streaming && this.activeTurnPromise) {
      let timer = null;
      await Promise.race([
        this.activeTurnPromise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, ABORT_SETTLE_TIMEOUT_MS);
          if (typeof timer.unref === "function") timer.unref();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }

    if (this.streaming) {
      await this.#killProcessQuietly();
      this.#finishTurn({ aborted: true, error: null, emitErrorEvent: false });
      if (!this.closed && !this.closing && this.nativeSessionId) {
        try {
          await this.#spawnProcess({ resumeId: this.nativeSessionId });
        } catch {
          // Will respawn on next prompt.
        }
      }
    }

    return { aborted: true };
  }

  async clearQueue() {
    return { cleared: true, steering: 0, followUp: 0 };
  }

  async setModel(provider, modelId) {
    const raw = modelId ?? provider;
    const stripped = stripClaudeProviderPrefix(String(raw ?? ""));
    if (!stripped) throw new Error("modelId is required");
    const resolvedTarget = this.modelAliasMap.get(stripped.toLowerCase()) || stripped;

    let appliedLive = false;
    if (!this.exited && this.proc?.stdin?.writable) {
      try {
        const res = await this.#sendControlRequest(
          { subtype: "set_model", model: resolvedTarget },
          CONTROL_OP_TIMEOUT_MS
        );
        const reported = stringField(res?.model) || resolvedTarget;
        this.requestedModel = reported;
        this.#setCurrentModelById(reported);
        appliedLive = true;
      } catch {
        // Fallback to respawn with --resume + --model below.
      }
    }

    if (!appliedLive) {
      this.requestedModel = resolvedTarget;
      this.#setCurrentModelById(resolvedTarget);
      if (!this.streaming) {
        await this.#restartProcess({ resumeId: this.nativeSessionId });
      }
    }

    this.onEvent({
      type: "state_update",
      model: this.currentModel,
      thinkingLevel: this.thinkingLevel,
      availableModels: this.availableModels,
      availableThinkingLevels: this.availableThinkingLevels,
    });
    this.onEvent({ type: "usage_update", usage: this.#buildUsageSnapshot() });
    return { model: this.currentModel, thinkingLevel: this.thinkingLevel };
  }

  async cycleModel() {
    if (this.availableModels.length === 0) {
      return { model: this.currentModel };
    }
    const currentId = this.currentModel?.id;
    const idx = this.availableModels.findIndex((m) => m.id === currentId);
    const next = this.availableModels[(idx + 1) % this.availableModels.length];
    return this.setModel("claude", next.id);
  }

  async getModels() {
    return { models: this.availableModels };
  }

  async setThinkingLevel(level) {
    const normalized = String(level ?? "").trim().toLowerCase();
    if (!normalized) throw new Error("thinking level is required");
    if (
      this.availableThinkingLevels.length > 0 &&
      !this.availableThinkingLevels.includes(normalized)
    ) {
      throw new Error(
        `Thinking level "${normalized}" is not supported (valid: ${this.availableThinkingLevels.join(", ")})`
      );
    }

    let appliedLive = false;
    if (!this.exited && this.proc?.stdin?.writable) {
      try {
        await this.#sendControlRequest(
          { subtype: "apply_flag_settings", settings: { effortLevel: normalized } },
          CONTROL_OP_TIMEOUT_MS
        );
        appliedLive = true;
      } catch {
        // Fallback to respawn with --resume + --effort below.
      }
    }

    this.thinkingLevel = normalized;
    if (!appliedLive && !this.streaming) {
      await this.#restartProcess({ resumeId: this.nativeSessionId });
    }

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
    return listClaudeSessionFiles({
      claudeDir: this.#claudeDir(),
      cwd: resolvedCwd,
      limit,
    });
  }

  async getState() {
    return {
      sessionId: this.nativeSessionId,
      sessionName: this.sessionName,
      isStreaming: this.streaming,
      model: this.currentModel,
      thinkingLevel: this.thinkingLevel,
      mode: this.currentMode,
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
    let getUsageRes = null;
    let probeErr = null;
    if (!this.closed && !this.exited && this.proc?.stdin?.writable) {
      try {
        getUsageRes = await this.#sendControlRequest(
          { subtype: "get_usage", skip_behaviors: true },
          10000
        );
      } catch (err) {
        probeErr = err;
      }
    }

    if (getUsageRes || this.liveRateLimits.size > 0) {
      return normalizeClaudeUsagePayload(
        getUsageRes || {},
        this.liveRateLimits,
        this.accountInfo,
        checkedAt
      );
    }

    if (probeErr) {
      return {
        harness: "claude",
        checkedAt,
        plan: stringField(this.accountInfo?.subscriptionType) || null,
        account: stringField(this.accountInfo?.emailAddress) || null,
        description: null,
        groups: [],
        credits: null,
        unavailable: {
          reason: "probe_failed",
          message: `Failed to fetch Claude usage: ${formatError(probeErr)}`,
        },
      };
    }

    return normalizeClaudeUsagePayload({}, this.liveRateLimits, this.accountInfo, checkedAt);
  }

  async respondToRequest(requestId, payload = {}) {
    if (!requestId) throw new Error("requestId is required");
    const pending = this.pendingPrompts.get(requestId);
    if (!pending) {
      throw new Error(`Unknown or expired requestId: ${requestId}`);
    }

    const decision = this.#buildPermissionResponse(pending, payload);
    this.pendingPrompts.delete(requestId);
    this.#sendControlResponseSuccess(pending.controlRequestId, decision);
    this.onEvent({ type: "request_resolved", requestId });
    return { resolved: true, requestId };
  }

  async switchSession(sessionId) {
    const target = stringField(sessionId);
    if (!target) throw new Error("sessionId is required");
    await this.#stopActiveTurnForReset();
    this.#clearTransientState();
    this.nativeSessionId = target;
    await this.#restartProcess({ resumeId: target });
    const history = loadClaudeTranscriptHistory(target, {
      claudeDir: this.#claudeDir(),
      cwd: path.resolve(this.cwd),
      mediaCtx: this.#mediaCtx(),
    });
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
    await this.#stopActiveTurnForReset();
    this.#clearTransientState();
    this.nativeSessionId = null;
    await this.#restartProcess({ resumeId: null });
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
    this.sessionName = String(name ?? "").trim() || null;
    this.onEvent({ type: "state_update", sessionName: this.sessionName });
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
    this.#cancelPendingPrompts({ interrupt: true });
    this.closed = true;
    this.#rejectAllPendingControls(new Error("Session closed"));
    if (this.activeTurnResolve) {
      const r = this.activeTurnResolve;
      this.activeTurnResolve = null;
      r();
    }
    await this.#killProcessQuietly();
  }

  async #stopActiveTurnForReset() {
    this.turnEpoch += 1;
    if (this.streaming) {
      this.turnAborted = true;
      this.#cancelPendingPrompts({ interrupt: true });
      if (!this.exited && this.proc?.stdin?.writable) {
        try {
          await this.#sendControlRequest({ subtype: "interrupt" }, 1500);
        } catch {
          // Process will be restarted anyway.
        }
      }
    }
    if (this.activeTurnResolve) {
      const r = this.activeTurnResolve;
      this.activeTurnResolve = null;
      r();
    }
    this.streaming = false;
  }

  async #restartProcess({ resumeId = null } = {}) {
    this.restarting = true;
    try {
      await this.#killProcessQuietly();
      await this.#spawnProcess({ resumeId });
    } finally {
      this.restarting = false;
    }
  }

  async #killProcessQuietly() {
    const child = this.proc;
    this.proc = null;
    if (this.detachStdout) {
      this.detachStdout();
      this.detachStdout = null;
    }
    this.#rejectAllPendingControls(new Error("Process restarting"));
    if (!child || this.exited) return;

    try {
      child.stdin.end();
    } catch {
      // Ignore closed stdin.
    }

    const exitedGracefully = await waitForExit(this.exitPromise, this.exited, 1500);
    if (!exitedGracefully && !this.exited) {
      if (process.platform === "win32") {
        forceKillTree(child);
        await waitForExit(this.exitPromise, this.exited, 1000);
      } else {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore kill race.
        }
        const exitedAfterTerm = await waitForExit(this.exitPromise, this.exited, 750);
        if (!exitedAfterTerm && !this.exited) {
          forceKillTree(child);
          await waitForExit(this.exitPromise, this.exited, 1000);
        }
      }
    }
  }

  async #spawnProcess({ resumeId = null, continueLatest = false } = {}) {
    const resolvedCwd = path.resolve(this.cwd);
    const cliArgs = buildClaudeCliArgs({
      model: this.requestedModel,
      effort: this.thinkingLevel,
      resumeId,
      continueLatest,
      noSession: this.options.noSession === true,
      skipPermissions: this.#shouldSkipPermissions(),
      mode: this.currentMode,
      systemPrompt: this.options.systemPrompt,
      appendSystemPrompt: this.options.appendSystemPrompt,
      tools: this.options.tools,
      settingSources: this.internal.settingSources ?? "user,project,local",
      mcpConfig: this.internal.mcpConfig ?? null,
    });
    const { command, args } = buildClaudeSpawnSpec(this.config, this.internal, cliArgs);

    this.stderrBuf = createStderrRingBuffer();
    this.exited = false;
    this.lastProcessCostUsd = 0;

    const child = spawn(command, args, {
      cwd: resolvedCwd,
      env: buildChildEnv(this.internal, this.options, this.id),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = child;

    this.exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        if (this.proc === child) this.exited = true;
        this.#cancelPendingPrompts({ interrupt: false });
        const suffix = this.stderrBuf.formatSuffix();
        this.#rejectAllPendingControls(
          new Error(`claude exited (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`)
        );
        if (this.proc === child && !this.closed && !this.closing && !this.restarting) {
          if (this.streaming) {
            this.#finishTurn({
              aborted: this.turnAborted,
              error: this.turnAborted
                ? null
                : `claude process exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`,
              emitErrorEvent: !this.turnAborted,
            });
          } else {
            this.onEvent({
              type: "error",
              source: "claude-stream-json",
              fatal: true,
              message: `claude process exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`,
            });
          }
        }
        resolve({ code, signal });
      });
      child.once("error", (err) => {
        if (this.proc === child) this.exited = true;
        this.#cancelPendingPrompts({ interrupt: false });
        this.#rejectAllPendingControls(err);
        if (this.proc === child && !this.closed && !this.closing && !this.restarting) {
          this.onEvent({
            type: "error",
            source: "claude-stream-json",
            fatal: true,
            message: `Failed to spawn claude: ${formatError(err)}`,
          });
        }
        resolve({ code: null, signal: null, error: err });
      });
    });

    child.stderr.on("data", (chunk) => {
      this.stderrBuf.push(chunk);
    });

    this.detachStdout = attachJsonlLineReader(child.stdout, (line) => {
      if (this.proc !== child) return;
      this.#handleStdoutLine(line);
    });

    try {
      const initRes = await this.#sendControlRequest({ subtype: "initialize" }, INIT_TIMEOUT_MS);
      this.#applyInitializeResponse(initRes);
    } catch (err) {
      if (this.exited || this.closed) {
        throw err;
      }
      // If a mock or older binary didn't answer initialize, continue if process is still alive.
      if (this.requestedModel && !this.currentModel) {
        this.#setCurrentModelById(this.requestedModel);
      }
    }
  }

  #applyInitializeResponse(res) {
    const rec = recordField(res);
    if (Array.isArray(rec.commands) && rec.commands.length > 0) {
      const parsed = rec.commands.map(normalizeClaudeCommand).filter(Boolean);
      if (parsed.length > 0) this.commands = parsed;
    }

    if (Array.isArray(rec.models) && rec.models.length > 0) {
      const { models, aliasToId, defaultModelId } = normalizeInitModels(rec.models);
      if (models.length > 0) {
        this.availableModels = models;
        this.modelAliasMap = aliasToId;
      }
      const targetId =
        (this.requestedModel && (aliasToId.get(this.requestedModel.toLowerCase()) || this.requestedModel)) ||
        this.currentModel?.id ||
        defaultModelId ||
        models[0]?.id ||
        null;
      if (targetId) {
        this.#setCurrentModelById(targetId);
      }
    } else if (this.requestedModel && !this.currentModel) {
      this.#setCurrentModelById(this.requestedModel);
    }

    const permMode = stringField(rec.current_permission_mode);
    if (permMode) {
      this.currentMode = permMode;
    }

    if (rec.account && typeof rec.account === "object") {
      this.accountInfo = rec.account;
    }
  }

  #setCurrentModelById(modelId) {
    const clean = stripClaudeProviderPrefix(modelId || "");
    if (!clean) return;
    const matched = this.availableModels.find(
      (m) => m.id === clean || m.id.toLowerCase() === clean.toLowerCase()
    );
    if (matched) {
      this.currentModel = {
        ...matched,
        contextWindow: this.contextWindow ?? matched.contextWindow,
      };
      if (Array.isArray(matched.supportedEffortLevels) && matched.supportedEffortLevels.length > 0) {
        this.availableThinkingLevels = [...matched.supportedEffortLevels];
      }
    } else {
      this.currentModel = {
        id: clean,
        name: clean,
        provider: "claude",
        ref: `claude/${clean}`,
        reasoning: true,
        contextWindow: this.contextWindow,
        maxTokens: null,
        input: ["text", "image"],
        cost: null,
      };
    }
  }

  #shouldSkipPermissions() {
    return this.options.skipPermissions !== false;
  }

  #resolveResumeId(options) {
    const explicit =
      stringField(options?.conversationId) ||
      (typeof options?.resume === "string" && options.resume.trim() ? options.resume.trim() : undefined) ||
      stringField(options?.sessionPath) ||
      stringField(options?.sessionFile);
    return explicit ?? null;
  }

  #claudeDir() {
    return resolveClaudeDir(this.config);
  }

  #mediaCtx() {
    return buildMediaCtx(this.config, this.cwd);
  }

  #buildStartupContext() {
    return discoverStartupContext({
      harness: "claude",
      cwd: this.cwd,
      piDir: this.config?.piDir,
      commands: this.commands,
    });
  }

  #clearTransientState() {
    this.turnEpoch += 1;
    this.#cancelPendingPrompts({ interrupt: false });
    this.toolMeta.clear();
    this.streamingToolsByIndex.clear();
    this.streamedMessageIds.clear();
    this.currentAssistant = null;
    this.activeAnthropicMessageId = null;
    this.activeStopReason = null;
    this.turnStartMs = null;
    this.turnAborted = false;
    this.streaming = false;
    this.contextTokens = null;
    this.sessionName = null;
    this.baseTotals = zeroUsageTotals({ costUsd: 0 });
    this.lastProcessCostUsd = 0;
    this.accountInfo = null;
    this.liveRateLimits = new Map();
  }

  #ensureAssistantBlock(blockType) {
    if (!this.currentAssistant) {
      const messageId = `asst-${this.msgIdPrefix}-${++this.messageSeq}`;
      this.currentAssistant = { messageId, blocks: [] };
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
    return {
      messageId: this.currentAssistant.messageId,
      contentIndex: blocks.length - 1,
      block: blocks[blocks.length - 1],
    };
  }

  #flushAssistant(stopReason = null) {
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
    if (!msg || typeof msg !== "object" || this.closed || this.closing) return;

    if (msg.type === "control_response") {
      this.#handleControlResponse(msg);
      return;
    }

    if (msg.type === "control_request") {
      this.#handleControlRequest(msg);
      return;
    }

    if (msg.type === "system") {
      this.#handleSystemMessage(msg);
      return;
    }

    if (msg.type === "stream_event") {
      if (msg.parent_tool_use_id) return;
      this.#handleStreamEvent(msg);
      return;
    }

    if (msg.type === "rate_limit_event") {
      if (msg.rate_limit_info && typeof msg.rate_limit_info === "object") {
        mergeClaudeRateLimitEvent(this.liveRateLimits, msg.rate_limit_info);
      }
      return;
    }

    if (msg.type === "assistant") {
      if (msg.api_error_params?.rate_limit_info && typeof msg.api_error_params.rate_limit_info === "object") {
        mergeClaudeRateLimitEvent(this.liveRateLimits, msg.api_error_params.rate_limit_info);
      }
      if (msg.parent_tool_use_id) return;
      this.#handleAssistantMessage(msg);
      return;
    }

    if (msg.type === "user") {
      if (msg.parent_tool_use_id) return;
      this.#handleUserToolResultMessage(msg);
      return;
    }

    if (msg.type === "result") {
      this.#handleResultMessage(msg);
    }
  }

  #handleControlResponse(msg) {
    const resp = recordField(msg.response);
    const reqId = stringField(resp.request_id);
    if (!reqId) return;
    const pending = this.pendingControls.get(reqId);
    if (!pending) return;
    this.pendingControls.delete(reqId);
    if (pending.timer) clearTimeout(pending.timer);
    if (resp.subtype === "error") {
      const err = new Error(stringField(resp.error) || "Claude control request failed");
      if (resp.error_code) err.code = resp.error_code;
      pending.reject(err);
    } else {
      pending.resolve(resp.response ?? {});
    }
  }

  #handleControlRequest(msg) {
    const controlRequestId = stringField(msg.request_id);
    const req = recordField(msg.request);
    if (!controlRequestId) return;

    if (req.subtype === "can_use_tool") {
      const toolName = stringField(req.tool_name) || "tool";
      const input = recordField(req.input);
      if (this.#shouldSkipPermissions()) {
        this.#sendControlResponseSuccess(controlRequestId, {
          behavior: "allow",
          updatedInput: input,
        });
        return;
      }

      const suggestions = Array.isArray(req.permission_suggestions)
        ? req.permission_suggestions
        : [];
      const options = [
        { optionId: "allow", id: "allow", label: "Allow", kind: "allow_once" },
        ...(suggestions.length > 0
          ? [{ optionId: "allow_always", id: "allow_always", label: "Allow for session", kind: "allow_always" }]
          : []),
        { optionId: "deny", id: "deny", label: "Deny", kind: "reject_once" },
      ];
      const requestId = `perm-${controlRequestId}`;
      this.pendingPrompts.set(requestId, {
        kind: "permission",
        controlRequestId,
        toolName,
        input,
        suggestions,
        options,
      });
      this.onEvent({
        type: "approval_request",
        requestId,
        method: "can_use_tool",
        title: `Allow ${toolName}?`,
        message: buildPermissionMessage(toolName, input, req.decision_reason, req.blocked_path),
        options,
      });
      return;
    }

    this.#sendControlResponseError(
      controlRequestId,
      `Unsupported control request subtype: ${String(req.subtype || "unknown")}`
    );
  }

  #buildPermissionResponse(pending, payload) {
    const input = pending.input ?? {};
    const allowAlways = () => ({
      behavior: "allow",
      updatedInput: input,
      ...(Array.isArray(pending.suggestions) && pending.suggestions.length > 0
        ? { updatedPermissions: pending.suggestions }
        : {}),
    });
    const allowOnce = () => ({
      behavior: "allow",
      updatedInput: input,
    });
    const deny = (interrupt = false) => ({
      behavior: "deny",
      message: typeof payload.message === "string" && payload.message.trim()
        ? payload.message.trim()
        : interrupt
          ? "Permission prompt cancelled"
          : "Permission denied by user",
      ...(interrupt ? { interrupt: true } : {}),
    });

    if (payload.cancelled === true || payload.action === "cancel") {
      return deny(true);
    }

    const optId =
      stringField(payload.optionId) ||
      stringField(payload.value) ||
      stringField(payload.decision);
    if (optId) {
      const lower = optId.toLowerCase();
      if (lower === "allow_always" || lower === "allow for session" || lower === "acceptforsession") {
        return allowAlways();
      }
      if (lower === "allow" || lower === "allow_once" || lower === "accept") {
        return allowOnce();
      }
      if (lower === "deny" || lower === "reject" || lower === "reject_once" || lower === "decline") {
        return deny(false);
      }
      throw new Error(`Invalid permission option: ${optId}`);
    }

    const confirmed =
      typeof payload.confirmed === "boolean"
        ? payload.confirmed
        : typeof payload.allow === "boolean"
          ? payload.allow
          : null;
    if (confirmed === true) return allowOnce();
    if (confirmed === false) return deny(false);

    return deny(true);
  }

  #cancelPendingPrompts({ interrupt = false } = {}) {
    for (const [requestId, pending] of this.pendingPrompts) {
      this.pendingPrompts.delete(requestId);
      if (!this.exited && this.proc?.stdin?.writable) {
        this.#sendControlResponseSuccess(pending.controlRequestId, {
          behavior: "deny",
          message: "Permission prompt cancelled",
          ...(interrupt ? { interrupt: true } : {}),
        });
      }
      this.onEvent({ type: "request_resolved", requestId });
    }
  }

  #handleSystemMessage(msg) {
    if (msg.subtype === "init") {
      let stateChanged = false;
      const sid = stringField(msg.session_id);
      if (sid && sid !== this.nativeSessionId) {
        this.nativeSessionId = sid;
        stateChanged = true;
      }
      const modelId = stringField(msg.model);
      if (modelId && modelId !== this.currentModel?.id) {
        this.#setCurrentModelById(modelId);
        stateChanged = true;
      }
      const mode = stringField(msg.permissionMode);
      if (mode) {
        this.currentMode = mode;
      }

      const rawCmds = [
        ...(Array.isArray(msg.slash_commands) ? msg.slash_commands : []),
        ...(Array.isArray(msg.skills) ? msg.skills : []),
      ];
      if (rawCmds.length > 0) {
        const existingNames = new Set(this.commands.map((c) => c.name));
        let added = false;
        for (const item of rawCmds) {
          const normalized = normalizeClaudeCommand(item);
          if (normalized && !existingNames.has(normalized.name)) {
            this.commands.push(normalized);
            existingNames.add(normalized.name);
            added = true;
          }
        }
        if (added) {
          this.onEvent({ type: "commands_update", commands: this.commands });
        }
      }

      if (stateChanged) {
        this.onEvent({
          type: "state_update",
          nativeSessionId: this.nativeSessionId,
          model: this.currentModel,
          thinkingLevel: this.thinkingLevel,
          availableModels: this.availableModels,
          availableThinkingLevels: this.availableThinkingLevels,
        });
      }
      return;
    }

    if (msg.subtype === "status") {
      const compacting = msg.status === "compacting";
      this.onEvent({ type: "state_update", compacting });
      return;
    }

    if (msg.subtype === "compact_boundary") {
      this.onEvent({ type: "state_update", compacting: false });
      this.onEvent({
        type: "notice",
        level: "info",
        source: "claude-stream-json",
        message: "Conversation compacted.",
      });
    }
  }

  #handleStreamEvent(msg) {
    const sid = stringField(msg.session_id);
    if (sid && !this.nativeSessionId) {
      this.nativeSessionId = sid;
      this.onEvent({ type: "state_update", nativeSessionId: sid });
    }

    const ev = recordField(msg.event);
    switch (ev.type) {
      case "message_start": {
        const inner = recordField(ev.message);
        this.activeAnthropicMessageId = stringField(inner.id) || null;
        this.activeStopReason = null;
        const modelId = stringField(inner.model);
        if (modelId && modelId !== this.currentModel?.id) {
          this.#setCurrentModelById(modelId);
          this.onEvent({ type: "state_update", model: this.currentModel });
        }
        this.#updateContextFromMessageUsage(inner.usage);
        break;
      }

      case "content_block_start": {
        const cb = recordField(ev.content_block);
        const idx = ev.index;
        if (cb.type === "thinking") {
          if (this.activeAnthropicMessageId) this.streamedMessageIds.add(this.activeAnthropicMessageId);
          const slot = this.#ensureAssistantBlock("thinking");
          if (typeof cb.thinking === "string" && cb.thinking.length > 0) {
            slot.block.text += cb.thinking;
            this.onEvent({
              type: "thinking_delta",
              messageId: slot.messageId,
              contentIndex: slot.contentIndex,
              delta: cb.thinking,
            });
          }
        } else if (cb.type === "text") {
          if (this.activeAnthropicMessageId) this.streamedMessageIds.add(this.activeAnthropicMessageId);
          const slot = this.#ensureAssistantBlock("text");
          if (typeof cb.text === "string" && cb.text.length > 0) {
            slot.block.text += cb.text;
            this.onEvent({
              type: "text_delta",
              messageId: slot.messageId,
              contentIndex: slot.contentIndex,
              delta: cb.text,
            });
          }
        } else if (cb.type === "tool_use") {
          this.#flushAssistant(null);
          const toolCallId = stringField(cb.id);
          const toolName = stringField(cb.name) || "tool";
          if (toolCallId && Number.isInteger(idx)) {
            this.streamingToolsByIndex.set(idx, {
              toolCallId,
              toolName,
              partialJson: "",
              initialInput: recordField(cb.input),
            });
          }
        }
        break;
      }

      case "content_block_delta": {
        const delta = recordField(ev.delta);
        if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking.length > 0) {
          if (this.activeAnthropicMessageId) this.streamedMessageIds.add(this.activeAnthropicMessageId);
          const slot = this.#ensureAssistantBlock("thinking");
          slot.block.text += delta.thinking;
          this.onEvent({
            type: "thinking_delta",
            messageId: slot.messageId,
            contentIndex: slot.contentIndex,
            delta: delta.thinking,
          });
        } else if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
          if (this.activeAnthropicMessageId) this.streamedMessageIds.add(this.activeAnthropicMessageId);
          const slot = this.#ensureAssistantBlock("text");
          slot.block.text += delta.text;
          this.onEvent({
            type: "text_delta",
            messageId: slot.messageId,
            contentIndex: slot.contentIndex,
            delta: delta.text,
          });
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const pendingTool = this.streamingToolsByIndex.get(ev.index);
          if (pendingTool) {
            pendingTool.partialJson += delta.partial_json;
          }
        }
        break;
      }

      case "content_block_stop": {
        const pendingTool = this.streamingToolsByIndex.get(ev.index);
        if (pendingTool) {
          this.streamingToolsByIndex.delete(ev.index);
          let parsedInput = pendingTool.initialInput;
          if (pendingTool.partialJson.trim()) {
            try {
              parsedInput = JSON.parse(pendingTool.partialJson);
            } catch {
              // Wait for full assistant message to supply parsed input.
            }
          }
          this.#startToolCall(pendingTool.toolCallId, pendingTool.toolName, parsedInput);
        }
        break;
      }

      case "message_delta": {
        const d = recordField(ev.delta);
        if (stringField(d.stop_reason)) {
          this.activeStopReason = d.stop_reason;
        }
        break;
      }

      case "message_stop": {
        this.#flushAssistant(this.activeStopReason);
        break;
      }

      default:
        break;
    }
  }

  #handleAssistantMessage(msg) {
    const sid = stringField(msg.session_id);
    if (sid && !this.nativeSessionId) {
      this.nativeSessionId = sid;
      this.onEvent({ type: "state_update", nativeSessionId: sid });
    }

    const inner = recordField(msg.message);
    const modelId = stringField(inner.model);
    if (modelId && modelId !== this.currentModel?.id) {
      this.#setCurrentModelById(modelId);
      this.onEvent({ type: "state_update", model: this.currentModel });
    }
    this.#updateContextFromMessageUsage(inner.usage);

    const content = Array.isArray(inner.content) ? inner.content : [];
    const anthropicMsgId = stringField(inner.id);
    const alreadyStreamed =
      Boolean(anthropicMsgId && this.streamedMessageIds.has(anthropicMsgId)) ||
      Boolean(this.currentAssistant && this.currentAssistant.blocks.length > 0);
    const stopReason = stringField(inner.stop_reason) ?? this.activeStopReason ?? null;

    if (!alreadyStreamed) {
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0) {
          const slot = this.#ensureAssistantBlock("thinking");
          slot.block.text += block.thinking;
          this.onEvent({
            type: "thinking_delta",
            messageId: slot.messageId,
            contentIndex: slot.contentIndex,
            delta: block.thinking,
          });
        } else if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
          const slot = this.#ensureAssistantBlock("text");
          slot.block.text += block.text;
          this.onEvent({
            type: "text_delta",
            messageId: slot.messageId,
            contentIndex: slot.contentIndex,
            delta: block.text,
          });
        }
      }
    }

    this.#flushAssistant(stopReason);

    for (const block of content) {
      if (!block || block.type !== "tool_use") continue;
      const toolCallId = stringField(block.id);
      if (!toolCallId) continue;
      const toolName = stringField(block.name) || "tool";
      const args = recordField(block.input);
      this.#startToolCall(toolCallId, toolName, args);
    }
  }

  #startToolCall(toolCallId, toolName, args) {
    const cleanArgs = recordField(args);
    const filePath = extractFilePathFromToolArgs(toolName, cleanArgs);
    const diffs = synthesizeClaudeToolDiffs(toolName, cleanArgs, filePath);
    const media = extractMediaForToolRead({
      toolName,
      filePath,
      args: cleanArgs,
      isError: false,
      mediaCtx: this.#mediaCtx(),
    });

    const existing = this.toolMeta.get(toolCallId);
    if (existing) {
      const mergedArgs = Object.keys(cleanArgs).length > 0 ? cleanArgs : existing.args;
      const mergedDiffs = diffs.length > 0 ? diffs : existing.diffs;
      const mergedFilePath = filePath || existing.filePath;
      const mergedMedia = mergeMediaLists(existing.media, media);
      existing.args = mergedArgs;
      existing.diffs = mergedDiffs;
      existing.filePath = mergedFilePath;
      existing.media = mergedMedia;
      this.onEvent({
        type: "tool_update",
        toolCallId,
        toolName: existing.toolName,
        args: mergedArgs,
        filePath: mergedFilePath,
        diffs: mergedDiffs.length > 0 ? mergedDiffs : undefined,
        ...(mergedMedia.length > 0 ? { media: mergedMedia } : {}),
      });
      return;
    }

    this.toolMeta.set(toolCallId, {
      startMs: performance.now(),
      toolName,
      args: cleanArgs,
      diffs,
      filePath,
      media,
    });
    this.onEvent({
      type: "tool_start",
      toolCallId,
      toolName,
      args: cleanArgs,
      filePath,
      diffs: diffs.length > 0 ? diffs : undefined,
      ...(media.length > 0 ? { media } : {}),
    });
  }

  #handleUserToolResultMessage(msg) {
    const inner = recordField(msg.message);
    const content = Array.isArray(inner.content) ? inner.content : [];
    const mediaCtx = this.#mediaCtx();

    for (const block of content) {
      if (!block || block.type !== "tool_result") continue;
      const toolCallId = stringField(block.tool_use_id);
      if (!toolCallId) continue;

      const meta = this.toolMeta.get(toolCallId);
      this.toolMeta.delete(toolCallId);

      const toolName = meta?.toolName || "tool";
      const args = meta?.args ?? {};
      const diffs = meta?.diffs ?? [];
      const filePath = meta?.filePath ?? null;
      const isError = Boolean(block.is_error);
      const output = extractToolResultText(block.content, msg.tool_use_result);
      const exitCode = extractExitCodeFromResult(msg.tool_use_result);
      const durationMs = meta ? Math.round(performance.now() - meta.startMs) : null;
      const media = mergeMediaLists(
        meta?.media,
        mergeMediaLists(
          extractMediaFromContent(block.content, mediaCtx),
          extractMediaForToolRead({ toolName, filePath, args, isError, mediaCtx })
        )
      );

      if (isError) {
        this.onEvent({
          type: "tool_error",
          toolCallId,
          toolName,
          args,
          output: output || "tool failed",
          diffs,
          ...(media.length > 0 ? { media } : {}),
          exitCode,
          durationMs,
          filePath,
        });
      } else {
        this.#emitFileEdits(toolName, diffs, filePath);
        this.onEvent({
          type: "tool_done",
          toolCallId,
          toolName,
          args,
          output,
          diffs,
          ...(media.length > 0 ? { media } : {}),
          exitCode,
          durationMs,
          filePath,
        });
      }
    }
  }

  #handleResultMessage(msg) {
    const sid = stringField(msg.session_id);
    if (sid && sid !== this.nativeSessionId) {
      this.nativeSessionId = sid;
      this.onEvent({ type: "state_update", nativeSessionId: sid });
    }

    this.#flushAssistant(msg.is_error ? "error" : "end_turn");

    const { turnUsage, contextWindow, totalCostUsd } = extractResultUsage(msg);
    if (contextWindow && contextWindow > 0) {
      this.contextWindow = contextWindow;
      if (this.currentModel) {
        this.currentModel = { ...this.currentModel, contextWindow };
      }
    }
    if (turnUsage) {
      this.baseTotals = {
        inputTokens: this.baseTotals.inputTokens + turnUsage.inputTokens,
        outputTokens: this.baseTotals.outputTokens + turnUsage.outputTokens,
        cacheReadTokens: this.baseTotals.cacheReadTokens + turnUsage.cacheReadTokens,
        cacheWriteTokens: this.baseTotals.cacheWriteTokens + turnUsage.cacheWriteTokens,
        totalTokens: this.baseTotals.totalTokens + turnUsage.totalTokens,
        costUsd: this.baseTotals.costUsd,
      };
    }
    if (totalCostUsd !== null) {
      // Claude's result.total_cost_usd is cumulative for the active process; add only the delta.
      const deltaCost =
        totalCostUsd >= this.lastProcessCostUsd
          ? totalCostUsd - this.lastProcessCostUsd
          : totalCostUsd;
      this.lastProcessCostUsd = totalCostUsd;
      this.baseTotals.costUsd = Number(((this.baseTotals.costUsd ?? 0) + deltaCost).toFixed(8));
    }

    const isError = Boolean(msg.is_error) && !this.turnAborted;
    let errorMessage = null;
    if (isError) {
      if (Array.isArray(msg.errors) && msg.errors.length > 0) {
        errorMessage = msg.errors.map(String).join("; ");
      } else if (typeof msg.result === "string" && msg.result.trim()) {
        errorMessage = msg.result.trim();
      } else {
        errorMessage = stringField(msg.subtype) || "Claude turn failed";
      }
    }

    const reportedDuration =
      typeof msg.duration_ms === "number" && Number.isFinite(msg.duration_ms)
        ? Math.round(msg.duration_ms)
        : null;

    this.#finishTurn({
      aborted: this.turnAborted,
      error: errorMessage,
      emitErrorEvent: Boolean(errorMessage),
      reportedDurationMs: reportedDuration,
    });
  }

  #finishTurn({ aborted = false, error = null, emitErrorEvent = false, reportedDurationMs = null } = {}) {
    this.#flushAssistant(aborted ? "cancelled" : error ? "error" : "end_turn");
    const turnDurationMs =
      reportedDurationMs ??
      (this.turnStartMs !== null ? Math.round(performance.now() - this.turnStartMs) : null);
    this.turnStartMs = null;
    this.streaming = false;

    const usage = this.#buildUsageSnapshot(turnDurationMs);
    this.onEvent({ type: "usage_update", usage });
    if (emitErrorEvent && error) {
      this.onEvent({ type: "error", source: "claude-stream-json", message: error });
    }
    this.onEvent({
      type: "turn_completed",
      aborted: Boolean(aborted),
      error: error || undefined,
      usage: turnDurationMs !== null ? { ...usage, turnDurationMs } : usage,
    });

    if (this.activeTurnResolve) {
      const resolve = this.activeTurnResolve;
      this.activeTurnResolve = null;
      resolve();
    }
  }

  #updateContextFromMessageUsage(rawUsage) {
    const u = recordField(rawUsage);
    const input = numField(u.input_tokens);
    const cacheRead = numField(u.cache_read_input_tokens) ?? 0;
    const cacheWrite = numField(u.cache_creation_input_tokens) ?? 0;
    if (input !== undefined || cacheRead > 0 || cacheWrite > 0) {
      const ctx = (input ?? 0) + cacheRead + cacheWrite;
      if (ctx > 0) {
        this.contextTokens = ctx;
      }
    }
  }

  #buildUsageSnapshot(turnDurationMs = null) {
    const {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      costUsd,
    } = this.baseTotals;
    const usage = {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens: null,
      totalTokens,
      cacheHitRate: computeCacheHitRate(inputTokens, cacheReadTokens, cacheWriteTokens),
      costUsd: typeof costUsd === "number" && Number.isFinite(costUsd) ? costUsd : null,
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

  #emitFileEdits(toolName, diffs, filePath) {
    if (!this.onFileEdited) return;
    const targets = new Set();
    for (const diff of diffs) {
      if (diff?.path) targets.add(diff.path);
    }
    if (
      targets.size === 0 &&
      filePath &&
      FILE_MUTATION_TOOLS.has(String(toolName || "").trim().toLowerCase())
    ) {
      targets.add(filePath);
    }
    for (const target of targets) {
      this.onFileEdited({ path: target, cwd: this.cwd });
    }
  }

  #sendControlRequest(request, timeoutMs = CONTROL_OP_TIMEOUT_MS) {
    if (this.closed || this.exited || !this.proc || this.proc.stdin.destroyed) {
      return Promise.reject(new Error(`Cannot send control request: claude process is not running`));
    }
    const requestId = `ctrl_${++this.controlSeq}`;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pendingControls.delete(requestId);
              reject(new Error(`Claude control request timed out: ${request.subtype} (${timeoutMs}ms)`));
            }, timeoutMs)
          : null;
      if (timer && typeof timer.unref === "function") timer.unref();

      this.pendingControls.set(requestId, { resolve, reject, timer, subtype: request.subtype });
      try {
        this.#writeRaw({
          type: "control_request",
          request_id: requestId,
          request,
        });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pendingControls.delete(requestId);
        reject(err);
      }
    });
  }

  #sendControlResponseSuccess(requestId, response) {
    if (this.exited || !this.proc || this.proc.stdin.destroyed) return;
    try {
      this.#writeRaw({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response,
        },
      });
    } catch {
      // Ignore write error during shutdown.
    }
  }

  #sendControlResponseError(requestId, errorMessage) {
    if (this.exited || !this.proc || this.proc.stdin.destroyed) return;
    try {
      this.#writeRaw({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: requestId,
          error: errorMessage,
        },
      });
    } catch {
      // Ignore write error during shutdown.
    }
  }

  #writeRaw(record) {
    if (!this.proc || this.proc.stdin.destroyed) {
      throw new Error("claude stdin is closed");
    }
    this.proc.stdin.write(`${JSON.stringify(record)}\n`);
  }

  #rejectAllPendingControls(err) {
    for (const pending of this.pendingControls.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingControls.clear();
  }
}
