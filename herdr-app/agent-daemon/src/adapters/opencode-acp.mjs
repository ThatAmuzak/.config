import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { resolveOpencodeBinary } from "../config.mjs";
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
import {
  buildChildEnv,
  buildMediaCtx,
  createStderrRingBuffer,
  forceKillTree,
  waitForExit,
  zeroUsageTotals,
} from "./process-utils.mjs";

const OPENCODE_CAPABILITIES = Object.freeze({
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

const INIT_TIMEOUT_MS = 30000;
const SESSION_OP_TIMEOUT_MS = 20000;
const MAX_SESSION_LIST_PAGES = 10;
const PLACEHOLDER_TITLE_RE = /^New session - \d{4}-/;

const FILE_MUTATION_TOOLS = new Set([
  "edit",
  "edit_file",
  "write",
  "write_file",
  "write_to_file",
  "create_file",
  "patch",
  "apply_patch",
  "replace_file_content",
  "multi_replace_file_content",
]);

function stringField(value) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function recordField(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function normalizeAcpPath(rawPath) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const winDrive = /^\/([A-Za-z]:[\\/].*)$/.exec(trimmed);
  return winDrive ? winDrive[1] : trimmed;
}

export function isPlaceholderSessionTitle(title) {
  return typeof title !== "string" || !title.trim() || PLACEHOLDER_TITLE_RE.test(title.trim());
}

export function parseOpencodeModelValue(rawValue, name = null) {
  const trimmed = typeof rawValue === "string" ? rawValue.trim() : "";
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  const provider = slash > 0 ? trimmed.slice(0, slash) : "opencode";
  const id = slash > 0 ? trimmed.slice(slash + 1) : trimmed;
  return {
    provider,
    id,
    ref: trimmed,
    name: stringField(name) ?? trimmed,
    harness: "opencode",
  };
}

function stripOpencodeHarnessPrefix(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed.replace(/^opencode:/i, "");
}

export function resolveOpencodeModelTarget(provider, modelId, rawAvailableModels = []) {
  let rawProv = typeof provider === "string" ? provider.trim() : "";
  let rawModel = typeof modelId === "string" ? modelId.trim() : "";
  if (!rawModel && rawProv) {
    rawModel = rawProv;
    rawProv = "";
  }
  rawModel = stripOpencodeHarnessPrefix(rawModel);
  if (!rawModel) return "";

  const available = Array.isArray(rawAvailableModels) ? rawAvailableModels : [];
  const findExact = (candidate) =>
    available.find((m) => m.ref === candidate) ??
    available.find((m) => m.ref.toLowerCase() === candidate.toLowerCase()) ??
    null;

  if (rawProv) {
    const combined = rawModel.startsWith(`${rawProv}/`) ? rawModel : `${rawProv}/${rawModel}`;
    const combinedHit = findExact(combined);
    if (combinedHit) return combinedHit.ref;
    const directHit = findExact(rawModel);
    if (directHit) return directHit.ref;

    const combinedLower = combined.toLowerCase();
    const combinedIdMatches = available.filter((m) => m.id.toLowerCase() === combinedLower);
    if (combinedIdMatches.length === 1) return combinedIdMatches[0].ref;
    if (combinedIdMatches.length > 1) {
      throw new Error(
        `Ambiguous OpenCode model "${combined}": matches ${combinedIdMatches.map((m) => m.ref).join(", ")}`
      );
    }

    return combined;
  }

  const exactHit = findExact(rawModel);
  if (exactHit) return exactHit.ref;

  const lower = rawModel.toLowerCase();
  const idMatches = available.filter((m) => m.id.toLowerCase() === lower);
  if (idMatches.length === 1) return idMatches[0].ref;
  if (idMatches.length > 1) {
    throw new Error(
      `Ambiguous OpenCode model "${rawModel}": matches ${idMatches.map((m) => m.ref).join(", ")}`
    );
  }

  const tailMatches = available.filter((m) => {
    const seg = m.ref.split("/").pop();
    return seg && seg.toLowerCase() === lower;
  });
  if (tailMatches.length === 1) return tailMatches[0].ref;
  if (tailMatches.length > 1) {
    throw new Error(
      `Ambiguous OpenCode model "${rawModel}": matches ${tailMatches.map((m) => m.ref).join(", ")}`
    );
  }

  return rawModel;
}

function flattenConfigSelectOptions(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  const out = [];
  for (const entry of rawOptions) {
    if (!entry || typeof entry !== "object") continue;
    if (Array.isArray(entry.options)) {
      for (const nested of entry.options) {
        if (nested && typeof nested === "object") out.push(nested);
      }
    } else {
      out.push(entry);
    }
  }
  return out;
}

function extractChunkText(content) {
  if (typeof content === "string") return content;
  const rec = recordField(content);
  return typeof rec.text === "string" ? rec.text : "";
}

function extractToolName(update, fallbackName = null) {
  const meta = recordField(update._meta);
  const metaTool =
    stringField(recordField(meta.mcp).tool) ??
    stringField(recordField(meta.opencode).tool) ??
    stringField(meta.toolName);
  if (metaTool) return metaTool;

  const directName = stringField(update.name);
  if (directName === "call_mcp_tool") {
    const wrapped = stringField(recordField(update.rawInput).ToolName);
    if (wrapped) return wrapped;
  }
  if (directName) return directName;

  if (typeof update.title === "string") {
    const trimmedTitle = update.title.trim();
    const runMatch = /(?:Run|Running)\s+([A-Za-z_][\w.-]*)/i.exec(trimmedTitle);
    if (runMatch) return runMatch[1];
    const headMatch = /^([a-z][a-z0-9_.-]*)(?:\s|$)/i.exec(trimmedTitle);
    if (headMatch && FILE_MUTATION_TOOLS.has(headMatch[1].toLowerCase())) {
      return headMatch[1].toLowerCase();
    }
  }
  return fallbackName ?? stringField(update.kind) ?? "tool";
}

function extractToolArgs(update) {
  if (stringField(update.name) === "call_mcp_tool") {
    const wrapped = recordField(update.rawInput).Arguments;
    if (wrapped && typeof wrapped === "object" && !Array.isArray(wrapped)) {
      return wrapped;
    }
  }
  if (update.args && typeof update.args === "object" && !Array.isArray(update.args)) {
    return update.args;
  }
  const rawInput = recordField(update.rawInput);
  if (
    rawInput.arguments &&
    typeof rawInput.arguments === "object" &&
    !Array.isArray(rawInput.arguments)
  ) {
    return rawInput.arguments;
  }
  return rawInput;
}

function extractDiffs(content) {
  if (!Array.isArray(content)) return [];
  const diffs = [];
  for (const entry of content) {
    const rec = recordField(entry);
    if (rec.type !== "diff") continue;
    const diffPath = normalizeAcpPath(rec.path);
    const newText = typeof rec.newText === "string" ? rec.newText : undefined;
    if (!diffPath || newText === undefined) continue;
    const diff = { path: diffPath, newText };
    if (typeof rec.oldText === "string") diff.oldText = rec.oldText;
    diffs.push(diff);
  }
  return diffs;
}

function extractContentText(content) {
  if (!Array.isArray(content)) return undefined;
  const parts = [];
  for (const entry of content) {
    const rec = recordField(entry);
    if (rec.type === "diff") continue;
    const inner = recordField(rec.content ?? rec);
    if (typeof inner.text === "string" && inner.text.length > 0) {
      parts.push(inner.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function extractRawOutputText(rawOutput) {
  if (typeof rawOutput === "string" && rawOutput.length > 0) return rawOutput;
  const rec = recordField(rawOutput);
  return stringField(rec.output) ?? stringField(rec.text);
}

function extractExitCode(rawOutput) {
  const rec = recordField(rawOutput);
  const code = rec.exit_code ?? rec.exitCode;
  return typeof code === "number" && Number.isInteger(code) ? code : null;
}

function extractFilePath(update, args, diffs) {
  if (Array.isArray(update.locations) && update.locations.length > 0) {
    const locPath = normalizeAcpPath(recordField(update.locations[0]).path);
    if (locPath) return locPath;
  }
  const argObj = recordField(args);
  for (const key of ["path", "Path", "filePath", "file_path", "TargetFile", "file"]) {
    const candidate = normalizeAcpPath(argObj[key]);
    if (candidate) return candidate;
  }
  if (Array.isArray(diffs) && diffs.length > 0 && diffs[0].path) {
    return diffs[0].path;
  }
  return null;
}

function normalizeCommand(cmd) {
  const rec = recordField(cmd);
  const name = stringField(rec.name);
  if (!name) return null;
  return {
    name,
    description: typeof rec.description === "string" ? rec.description : "",
    source: "native",
    scope: null,
    path: null,
  };
}

function buildPermissionMessage(toolCall) {
  const tc = recordField(toolCall);
  const parts = [];
  if (typeof tc.kind === "string" && tc.kind) parts.push(`Kind: ${tc.kind}`);
  const filePath = extractFilePath(tc, tc.rawInput, []);
  if (filePath) parts.push(`Path: ${filePath}`);
  if (tc.rawInput && typeof tc.rawInput === "object") {
    const cmd = tc.rawInput.CommandLine ?? tc.rawInput.command;
    if (typeof cmd === "string" && cmd.trim()) {
      parts.push(`Command: ${cmd.trim()}`);
    }
  }
  return parts.join("\n");
}

function normalizePromptUsage(raw) {
  const u = recordField(raw);
  const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const inputTokens = num(u.inputTokens);
  const outputTokens = num(u.outputTokens);
  if (inputTokens === undefined || outputTokens === undefined) {
    return null;
  }
  const cacheReadTokens = num(u.cachedReadTokens) ?? num(u.cacheReadTokens) ?? 0;
  const cacheWriteTokens = num(u.cachedWriteTokens) ?? num(u.cacheWriteTokens) ?? 0;
  const reasoningTokens = num(u.thoughtTokens) ?? num(u.reasoningTokens);
  const totalTokens =
    num(u.totalTokens) ?? inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

function extractCostAmount(costObj) {
  const amount = recordField(costObj).amount;
  return typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? amount : null;
}

function mapStopReason(stopReason) {
  switch (stopReason) {
    case "end_turn":
      return { aborted: false, error: null };
    case "cancelled":
      return { aborted: true, error: null };
    case "max_tokens":
      return { aborted: false, error: "Response hit the token cap" };
    case "refusal":
      return { aborted: false, error: "Model refused the request" };
    case "max_turn_requests":
      return { aborted: false, error: "Turn exceeded the request limit" };
    default:
      return { aborted: false, error: null };
  }
}

export function buildOpencodeSpawnSpec(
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
  const resolved = resolveOpencodeBinary(config?.opencodeBinary, env, platform);
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(resolved)) {
    return {
      command: env.ComSpec?.trim() || "cmd.exe",
      args: ["/d", "/s", "/c", resolved, "acp"],
    };
  }
  return { command: resolved, args: ["acp"] };
}

function translateRpcError(method, err) {
  if (err && typeof err.code === "number" && err.code === -32000) {
    const detail = stringField(recordField(err.data).message) ?? err.message;
    return new Error(
      `OpenCode ACP authentication required for ${method}: ${detail}. Run opencode auth login in a terminal.`
    );
  }
  return err instanceof Error ? err : new Error(`OpenCode ACP ${method} failed: ${String(err)}`);
}

function buildPromptBlocks(text, images = []) {
  const blocks = [];
  if (typeof text === "string" && text.length > 0) {
    blocks.push({ type: "text", text });
  }
  if (Array.isArray(images)) {
    for (const img of images) {
      if (img && typeof img.data === "string" && typeof img.mimeType === "string") {
        blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
      }
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "" });
  }
  return blocks;
}

function extractContentMedia(content, mediaCtx = {}) {
  if (!content) return [];
  return extractMediaFromContent(content, mediaCtx);
}

function createReplayCollector(mediaCtx = {}) {
  const items = [];
  const toolsById = new Map();
  let currentAssistant = null;
  let currentStepId = null;

  const flushAssistant = () => {
    if (!currentAssistant) return;
    currentAssistant.done = true;
    currentAssistant.thinking = currentAssistant.blocks
      .filter((b) => b.type === "thinking")
      .map((b) => b.text)
      .join("\n");
    currentAssistant.text = currentAssistant.blocks
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    currentAssistant = null;
    currentStepId = null;
  };

  const ensureAssistant = (stepId, blockType) => {
    if (!currentAssistant || (stepId && currentStepId && stepId !== currentStepId)) {
      flushAssistant();
      currentAssistant = {
        id: `hist-asst-${items.length}`,
        role: "assistant",
        blocks: [{ type: blockType, text: "" }],
        text: "",
        thinking: "",
        done: true,
        stopReason: null,
        ts: Date.now(),
      };
      currentStepId = stepId || null;
      items.push(currentAssistant);
    }
    const blocks = currentAssistant.blocks;
    const last = blocks[blocks.length - 1];
    if (!last || last.type !== blockType) {
      blocks.push({ type: blockType, text: "" });
    }
    return blocks[blocks.length - 1];
  };

  return {
    push(update) {
      const u = recordField(update);
      const kind = u.sessionUpdate;
      if (kind === "user_message_chunk") {
        flushAssistant();
        const text = extractChunkText(u.content);
        const media = extractContentMedia(u.content, mediaCtx);
        const prev = items[items.length - 1];
        if (prev && prev.role === "user" && prev.replay) {
          prev.text += text;
          if (media.length > 0) prev.media = mergeMediaLists(prev.media, media);
        } else {
          const userItem = {
            id: `hist-user-${items.length}`,
            role: "user",
            text,
            replay: true,
            ts: Date.now(),
          };
          if (media.length > 0) userItem.media = media;
          items.push(userItem);
        }
        return;
      }
      if (kind === "agent_message_chunk") {
        const delta = extractChunkText(u.content);
        const media = extractContentMedia(u.content, mediaCtx);
        if (!delta && media.length === 0) return;
        if (delta) {
          const block = ensureAssistant(stringField(u.messageId), "text");
          block.text += delta;
        }
        if (media.length > 0) {
          if (!currentAssistant) {
            ensureAssistant(stringField(u.messageId), "text");
            currentAssistant.blocks = currentAssistant.blocks.filter(
              (b) => b.type !== "text" || b.text
            );
          }
          for (const m of media) {
            currentAssistant.blocks.push({ type: m.kind, media: m });
          }
          currentAssistant.media = mergeMediaLists(currentAssistant.media, media);
        }
        return;
      }
      if (kind === "agent_thought_chunk") {
        const delta = extractChunkText(u.content);
        if (!delta) return;
        const block = ensureAssistant(stringField(u.messageId), "thinking");
        block.text += delta;
        return;
      }
      if (kind === "tool_call") {
        flushAssistant();
        const toolCallId = stringField(u.toolCallId);
        if (!toolCallId) return;
        const toolName = extractToolName(u);
        const args = extractToolArgs(u);
        const diffs = extractDiffs(u.content);
        const filePath = extractFilePath(u, args, diffs);
        const isError = u.status === "failed";
        const media = mergeMediaLists(
          extractContentMedia(u.content, mediaCtx),
          extractMediaForToolRead({ toolName, filePath, args, isError, mediaCtx })
        );
        const item = {
          id: toolCallId,
          role: "tool",
          toolCallId,
          toolName,
          args,
          status: u.status === "completed" ? "done" : isError ? "error" : "running",
          output: extractContentText(u.content) ?? extractRawOutputText(u.rawOutput) ?? "",
          diffs,
          isError,
          exitCode: extractExitCode(u.rawOutput),
          durationMs: null,
          filePath,
          ts: Date.now(),
        };
        if (media.length > 0) item.media = media;
        toolsById.set(toolCallId, item);
        items.push(item);
        return;
      }
      if (kind === "tool_call_update") {
        const toolCallId = stringField(u.toolCallId);
        if (!toolCallId) return;
        let item = toolsById.get(toolCallId);
        if (!item) {
          const args = extractToolArgs(u);
          const diffs = extractDiffs(u.content);
          item = {
            id: toolCallId,
            role: "tool",
            toolCallId,
            toolName: extractToolName(u),
            args,
            status: "running",
            output: "",
            diffs,
            isError: false,
            exitCode: null,
            durationMs: null,
            filePath: extractFilePath(u, args, diffs),
            ts: Date.now(),
          };
          toolsById.set(toolCallId, item);
          items.push(item);
        }
        const extractedArgs = extractToolArgs(u);
        if (Object.keys(extractedArgs).length > 0) {
          item.args = extractedArgs;
        }
        const nextName = extractToolName(u, item.toolName);
        if (nextName) item.toolName = nextName;
        const diffs = extractDiffs(u.content);
        if (diffs.length > 0) item.diffs = diffs;
        const nextPath = extractFilePath(u, item.args, item.diffs);
        if (nextPath) item.filePath = nextPath;
        const isUpdateError = u.status === "failed";
        const contentMedia = extractContentMedia(u.content, mediaCtx);
        const readMedia = extractMediaForToolRead({
          toolName: item.toolName,
          filePath: item.filePath,
          args: item.args,
          isError: isUpdateError,
          mediaCtx,
        });
        const mergedMedia = mergeMediaLists(item.media, mergeMediaLists(contentMedia, readMedia));
        if (mergedMedia.length > 0) item.media = mergedMedia;
        const output = extractContentText(u.content) ?? extractRawOutputText(u.rawOutput);
        if (output !== undefined) item.output = output;
        const exitCode = extractExitCode(u.rawOutput);
        if (exitCode !== null) item.exitCode = exitCode;
        if (u.status === "completed") {
          item.status = "done";
          item.isError = false;
        } else if (u.status === "failed") {
          item.status = "error";
          item.isError = true;
        }
      }
    },
    finish() {
      flushAssistant();
      return items.map((it) => {
        if (it.replay) {
          const { replay: _replay, ...clean } = it;
          return clean;
        }
        return it;
      });
    },
  };
}

export class OpencodeAcpAdapter {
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
    this.messageSeq = 0;
    this.turnEpoch = 0;
    this.streaming = false;
    this.activeTurnPromise = null;
    this.turnStartMs = null;
    this.turnAborted = false;

    this.nativeSessionId = null;
    this.loadingSessionId = null;
    this.sessionName = options.name ? String(options.name).trim() : null;
    this.currentModel = null;
    this.currentRawModelValue = null;
    this.thinkingLevel = null;
    this.currentMode = null;
    this.modelConfigId = "model";
    this.effortConfigId = "effort";
    this.modeConfigId = "mode";
    this.rawAvailableModels = [];
    this.availableModels = [];
    this.availableThinkingLevels = [];
    this.hasNativeThoughtLevel = false;
    this.commands = [];
    this.contextWindow = null;
    this.contextTokens = null;
    this.costUsd = null;
    this.baseTotals = zeroUsageTotals({ reasoningTokens: null });

    this.toolMeta = new Map();
    this.currentAssistant = null;
    this.currentStepId = null;
    this.replayCollector = null;
  }

  async start() {
    const { command, args } = buildOpencodeSpawnSpec(this.config, this.internal);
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
        this.#rejectAllPending(
          new Error(
            `opencode ACP exited (code=${code ?? "null"}, signal=${signal ?? "null"})${this.stderrBuf.formatSuffix()}`
          )
        );
        if (!this.closed && !this.closing) {
          this.onEvent({
            type: "error",
            source: "opencode-acp",
            fatal: true,
            message: `opencode process exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${this.stderrBuf.formatSuffix()}`,
          });
        }
        resolve({ code, signal });
      });
      child.once("error", (err) => {
        this.exited = true;
        this.#cancelPendingPrompts();
        this.#rejectAllPending(err);
        if (!this.closed && !this.closing) {
          this.onEvent({
            type: "error",
            source: "opencode-acp",
            fatal: true,
            message: `Failed to spawn opencode ACP: ${formatError(err)}`,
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

    await this.#sendRequest(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: "herdr-agent-daemon",
          title: "Herdr Agent Daemon",
          version: this.config?.daemonVersion || "0.1.0",
        },
      },
      INIT_TIMEOUT_MS
    );

    const resumeId = this.#resolveResumeId(this.options);
    const wantContinue = this.options.continue === true || this.options.resume === true;
    let history = [];

    if (resumeId) {
      history = await this.#openExistingSession(resumeId, resolvedCwd);
    } else if (wantContinue) {
      const sessions = await this.#listSessionsQuietly(resolvedCwd);
      if (sessions.length > 0) {
        history = await this.#openExistingSession(sessions[0].sessionId, resolvedCwd);
      } else {
        await this.#createNewSession(resolvedCwd);
      }
    } else {
      await this.#createNewSession(resolvedCwd);
    }

    await this.#applyInitialOptions(this.options);

    this.onEvent({
      type: "session_ready",
      capabilities: { ...OPENCODE_CAPABILITIES },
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
      throw new Error("Cannot send prompt: opencode ACP process is not running");
    }
    if (!this.nativeSessionId) {
      throw new Error("Cannot send prompt: ACP session is not initialized");
    }
    if (this.streaming) {
      throw new Error("A turn is already in progress");
    }

    const messageText = String(text ?? "");
    const blocks = buildPromptBlocks(messageText, opts.images);
    const media = extractMediaFromPromptImages(opts.images, this.#mediaCtx());

    this.turnEpoch += 1;
    const epoch = this.turnEpoch;
    this.streaming = true;
    this.turnAborted = false;
    this.turnStartMs = performance.now();

    this.onEvent({
      type: "user_message",
      messageId: `user-${++this.messageSeq}`,
      text: messageText,
      ...(media.length > 0 ? { media } : {}),
      delivery: "prompt",
    });
    this.onEvent({ type: "turn_started" });

    const turnPromise = this.#runTurn(blocks, epoch);
    this.activeTurnPromise = turnPromise;
    turnPromise.finally(() => {
      if (this.activeTurnPromise === turnPromise) {
        this.activeTurnPromise = null;
      }
    });

    return { started: true, sessionId: this.nativeSessionId };
  }

  async steer() {
    throw new Error("opencode ACP does not support mid-turn steer");
  }

  async followUp() {
    throw new Error("opencode ACP does not support follow-up queues");
  }

  async abort() {
    if (this.closed || this.exited || !this.nativeSessionId) {
      return { aborted: false };
    }
    this.turnAborted = true;
    this.#sendNotify("session/cancel", { sessionId: this.nativeSessionId });
    this.#cancelPendingPrompts();
    return { aborted: true };
  }

  async clearQueue() {
    return { cleared: true, steering: 0, followUp: 0 };
  }

  async setModel(provider, modelId) {
    const target = resolveOpencodeModelTarget(provider, modelId, this.rawAvailableModels);
    if (!target) throw new Error("modelId is required");
    const prevRef = this.currentModel?.ref ?? null;
    const result = await this.#sendRequest(
      "session/set_config_option",
      {
        sessionId: this.nativeSessionId,
        configId: this.modelConfigId || "model",
        value: target,
      },
      SESSION_OP_TIMEOUT_MS
    );
    const { modelChanged } = this.#applySessionMeta(result, { fallbackModelValue: target });
    if (modelChanged || this.currentModel?.ref !== prevRef) {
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
    const currentRef = this.currentModel?.ref;
    const idx = this.availableModels.findIndex((m) => m.ref === currentRef);
    const next = this.availableModels[(idx + 1) % this.availableModels.length];
    return this.setModel(undefined, next.ref);
  }

  async getModels() {
    return { models: this.availableModels };
  }

  async setThinkingLevel(level) {
    const rawTarget = String(level ?? "").trim();
    if (!rawTarget) throw new Error("thinking level is required");
    if (!this.hasNativeThoughtLevel || !this.effortConfigId) {
      throw new Error(
        `Thinking level "${rawTarget}" is not available for model ${this.currentModel?.ref || "unknown"}`
      );
    }
    const result = await this.#sendRequest(
      "session/set_config_option",
      {
        sessionId: this.nativeSessionId,
        configId: this.effortConfigId,
        value: rawTarget,
      },
      SESSION_OP_TIMEOUT_MS
    );
    this.#applySessionMeta(result, { fallbackThinkingLevel: rawTarget });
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
    const sessions = await this.#listSessionsQuietly(resolvedCwd);
    return sessions.slice(0, maxItems).map((s) => {
      const hasTitle = !isPlaceholderSessionTitle(s.title);
      return {
        id: s.sessionId,
        sessionId: s.sessionId,
        title: s.title || s.sessionId.slice(0, 12),
        hasTitle,
        cwd: s.cwd || resolvedCwd,
        updatedAt: s.updatedAt || null,
        harness: "opencode",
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

  async respondToRequest(requestId, payload = {}) {
    if (!requestId) throw new Error("requestId is required");
    const pending = this.pendingPrompts.get(requestId);
    if (!pending) {
      throw new Error(`Unknown or expired requestId: ${requestId}`);
    }

    if (pending.kind === "permission") {
      const response = this.#buildPermissionResponse(pending.options, payload);
      this.pendingPrompts.delete(requestId);
      this.#sendResponse(pending.rpcId, response);
      this.onEvent({ type: "request_resolved", requestId });
      return { resolved: true, requestId };
    }

    if (pending.kind === "elicitation") {
      if (
        payload.action !== undefined &&
        payload.action !== "accept" &&
        payload.action !== "decline" &&
        payload.action !== "cancel"
      ) {
        throw new Error(`Invalid elicitation action: ${String(payload.action)}`);
      }
      let response;
      if (payload.cancelled === true || payload.action === "cancel") {
        response = { action: "cancel" };
      } else if (payload.action === "decline" || payload.confirmed === false) {
        response = { action: "decline" };
      } else {
        let content;
        if (payload.content !== undefined) {
          if (
            !payload.content ||
            typeof payload.content !== "object" ||
            Array.isArray(payload.content)
          ) {
            throw new Error("Elicitation content must be a plain object");
          }
          content = payload.content;
        } else if (payload.value !== undefined) {
          content = { value: payload.value };
        } else {
          content = {};
        }
        response = { action: "accept", content };
      }
      this.pendingPrompts.delete(requestId);
      this.#sendResponse(pending.rpcId, response);
      this.onEvent({ type: "request_resolved", requestId });
      return { resolved: true, requestId };
    }

    throw new Error(`Unsupported pending request kind: ${pending.kind}`);
  }

  async #cancelAndSettleActiveTurn(timeoutMs = 1500) {
    this.turnEpoch += 1;
    if (this.streaming && this.nativeSessionId) {
      this.turnAborted = true;
      this.#sendNotify("session/cancel", { sessionId: this.nativeSessionId });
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

  async switchSession(sessionId) {
    const target = stringField(sessionId);
    if (!target) throw new Error("sessionId is required");
    const resolvedCwd = path.resolve(this.cwd);
    await this.#cancelAndSettleActiveTurn();
    const rollback = this.#snapshotSessionState();
    this.#clearTransientState();
    let history;
    try {
      history = await this.#openExistingSession(target, resolvedCwd);
    } catch (err) {
      this.#restoreSessionState(rollback);
      throw err;
    }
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
    await this.#createNewSession(resolvedCwd);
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
    this.#cancelPendingPrompts();

    const child = this.proc;
    if (child && !this.exited && this.nativeSessionId && child.stdin.writable) {
      try {
        await this.#sendRequest("session/close", { sessionId: this.nativeSessionId }, 750);
      } catch {
        // Best-effort close before terminating the process.
      }
    }

    this.closed = true;
    this.#rejectAllPending(new Error("Session closed"));
    if (this.detachStdout) {
      this.detachStdout();
      this.detachStdout = null;
    }

    if (!child || this.exited) return;

    try {
      child.stdin.end();
    } catch {
      // Ignore already-closed stdin.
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

  async #runTurn(blocks, epoch) {
    try {
      const result = await this.#sendRequest(
        "session/prompt",
        { sessionId: this.nativeSessionId, prompt: blocks },
        0
      );
      if (this.closed || this.closing || epoch !== this.turnEpoch) return;

      const mapped = mapStopReason(result?.stopReason);
      this.#flushAssistant(result?.stopReason ?? null);

      const turnUsage = normalizePromptUsage(result?.usage);
      if (turnUsage) {
        this.#commitUsage(turnUsage);
      }
      const promptCost =
        extractCostAmount(result?.cost) ?? extractCostAmount(recordField(result?.usage).cost);
      this.#applyCostAmount(promptCost);

      const turnDurationMs =
        this.turnStartMs !== null ? Math.round(performance.now() - this.turnStartMs) : null;
      this.turnStartMs = null;
      this.streaming = false;

      const usage = this.#buildUsageSnapshot(turnDurationMs);
      this.onEvent({ type: "usage_update", usage });
      if (mapped.error) {
        this.onEvent({ type: "error", source: "opencode-acp", message: mapped.error });
      }
      this.onEvent({
        type: "turn_completed",
        aborted: mapped.aborted || this.turnAborted,
        error: mapped.error || undefined,
        usage: turnDurationMs !== null ? { ...usage, turnDurationMs } : usage,
      });
    } catch (err) {
      if (this.closed || this.closing || epoch !== this.turnEpoch) return;
      this.#flushAssistant(this.turnAborted && !this.exited ? "cancelled" : "error");
      const turnDurationMs =
        this.turnStartMs !== null ? Math.round(performance.now() - this.turnStartMs) : null;
      this.turnStartMs = null;
      this.streaming = false;
      const aborted = this.turnAborted && !this.exited;
      const message = aborted ? undefined : formatError(err);
      if (message) {
        this.onEvent({ type: "error", source: "opencode-acp", message });
      }
      this.onEvent({
        type: "turn_completed",
        aborted,
        error: message,
        usage: turnDurationMs !== null ? { turnDurationMs } : undefined,
      });
    }
  }

  async #createNewSession(cwd) {
    const result = await this.#sendRequest(
      "session/new",
      { cwd, mcpServers: [] },
      SESSION_OP_TIMEOUT_MS
    );
    const sessionId = stringField(result?.sessionId);
    if (!sessionId) {
      throw new Error("OpenCode ACP session/new returned no sessionId");
    }
    this.nativeSessionId = sessionId;
    this.#applySessionMeta(result);
  }

  #mediaCtx() {
    return buildMediaCtx(this.config, this.cwd);
  }

  async #openExistingSession(sessionId, cwd) {
    this.loadingSessionId = sessionId;
    this.replayCollector = createReplayCollector(this.#mediaCtx());
    try {
      const result = await this.#sendRequest(
        "session/load",
        { sessionId, cwd, mcpServers: [] },
        SESSION_OP_TIMEOUT_MS
      );
      this.nativeSessionId = sessionId;
      this.#applySessionMeta(result);
      return this.replayCollector.finish();
    } catch (err) {
      if (err && err.code === -32601) {
        const result = await this.#sendRequest(
          "session/resume",
          { sessionId, cwd },
          SESSION_OP_TIMEOUT_MS
        );
        this.nativeSessionId = sessionId;
        this.#applySessionMeta(result);
        return this.replayCollector.finish();
      }
      throw err;
    } finally {
      this.loadingSessionId = null;
      this.replayCollector = null;
    }
  }

  async #listSessionsQuietly(cwd) {
    const byId = new Map();
    const seenCursors = new Set();
    let cursor;
    try {
      for (let page = 0; page < MAX_SESSION_LIST_PAGES; page++) {
        const result = await this.#sendRequest(
          "session/list",
          { cwd, ...(cursor ? { cursor } : {}) },
          SESSION_OP_TIMEOUT_MS
        );
        const list = Array.isArray(result?.sessions) ? result.sessions : [];
        for (const item of list) {
          const rec = recordField(item);
          const id = stringField(rec.sessionId);
          if (!id) continue;
          const updatedAt = stringField(rec.updatedAt);
          const prev = byId.get(id);
          const prevTs = prev?.updatedAt ? Date.parse(prev.updatedAt) : Number.NaN;
          const nextTs = updatedAt ? Date.parse(updatedAt) : Number.NaN;
          if (
            !prev ||
            (Number.isFinite(nextTs) && (!Number.isFinite(prevTs) || nextTs > prevTs))
          ) {
            byId.set(id, {
              sessionId: id,
              cwd: stringField(rec.cwd),
              title: stringField(rec.title),
              updatedAt,
            });
          }
        }
        const next = stringField(result?.nextCursor);
        if (!next || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
    } catch {
      return [];
    }
    return Array.from(byId.values()).sort((a, b) => {
      const at = a.updatedAt ? Date.parse(a.updatedAt) : 0;
      const bt = b.updatedAt ? Date.parse(b.updatedAt) : 0;
      return (Number.isFinite(bt) ? bt : 0) - (Number.isFinite(at) ? at : 0);
    });
  }

  #shouldSkipPermissions() {
    return (
      this.options.skipPermissions === true ||
      (this.options.isSubagent === true && this.options.skipPermissions !== false)
    );
  }

  #buildStartupContext() {
    return discoverStartupContext({
      harness: "opencode",
      cwd: this.cwd,
      piDir: this.config?.piDir,
      commands: this.commands,
    });
  }

  async #applyInitialOptions(options) {
    if (options.model || options.provider) {
      const target = resolveOpencodeModelTarget(
        options.provider,
        options.model,
        this.rawAvailableModels
      );
      if (target) {
        const res = await this.#sendRequest(
          "session/set_config_option",
          {
            sessionId: this.nativeSessionId,
            configId: this.modelConfigId || "model",
            value: target,
          },
          SESSION_OP_TIMEOUT_MS
        );
        this.#applySessionMeta(res, { fallbackModelValue: target });
      }
    }

    const effort = stringField(options.effort ?? options.thinkingLevel ?? options.thinking);
    if (effort) {
      await this.setThinkingLevel(effort);
    }

    const mode = stringField(options.mode);
    if (mode) {
      try {
        const res = await this.#sendRequest(
          "session/set_config_option",
          {
            sessionId: this.nativeSessionId,
            configId: this.modeConfigId || "mode",
            value: mode,
          },
          SESSION_OP_TIMEOUT_MS
        );
        this.#applySessionMeta(res);
      } catch {
        // Non-fatal: server defaults remain active if mode is unsupported.
      }
    }
  }

  #resolveResumeId(options) {
    const explicit =
      stringField(options.conversationId) ||
      (typeof options.resume === "string" && options.resume.trim()
        ? options.resume.trim()
        : undefined) ||
      stringField(options.sessionPath) ||
      stringField(options.sessionFile);
    return explicit ?? null;
  }

  #applySessionMeta(meta, fallbacks = {}) {
    const prevModelRef = this.currentModel?.ref ?? null;
    const rec = recordField(meta);
    const metaTitle =
      stringField(rec.title) || stringField(recordField(rec.sessionInfo).title);
    if (
      metaTitle &&
      !isPlaceholderSessionTitle(metaTitle) &&
      !(this.options.isSubagent && String(this.options.name || "").trim())
    ) {
      this.sessionName = metaTitle;
    }

    const modelsBlock = recordField(rec.models);
    if (Array.isArray(modelsBlock.availableModels) && modelsBlock.availableModels.length > 0) {
      this.rawAvailableModels = modelsBlock.availableModels
        .filter((m) => m && typeof m.modelId === "string" && m.modelId.length > 0)
        .map((m) => parseOpencodeModelValue(m.modelId, m.name))
        .filter(Boolean);
    }

    const configOptions = Array.isArray(rec.configOptions) ? rec.configOptions : null;
    let sawModelOption = false;
    let sawThoughtLevel = false;
    if (configOptions) {
      for (const opt of configOptions) {
        const o = recordField(opt);
        const optId = stringField(o.id);
        const optCategory = stringField(o.category);

        if (optCategory === "model" || optId === "model") {
          if (optId) this.modelConfigId = optId;
          if (typeof o.currentValue === "string" && o.currentValue.length > 0) {
            this.currentRawModelValue = o.currentValue;
            sawModelOption = true;
          }
          const flattenedModels = flattenConfigSelectOptions(o.options);
          if (flattenedModels.length > 0) {
            this.rawAvailableModels = flattenedModels
              .filter((item) => item && typeof item.value === "string" && item.value.length > 0)
              .map((item) => parseOpencodeModelValue(item.value, item.name))
              .filter(Boolean);
          }
        } else if (
          optCategory === "thought_level" ||
          optId === "effort" ||
          optId === "thought_level"
        ) {
          if (optId) this.effortConfigId = optId;
          const flattenedLevels = flattenConfigSelectOptions(o.options);
          const levels = flattenedLevels
            .map((item) => stringField(recordField(item).value))
            .filter(Boolean);
          if (levels.length > 0) {
            sawThoughtLevel = true;
            this.hasNativeThoughtLevel = true;
            this.availableThinkingLevels = levels;
            if (typeof o.currentValue === "string") this.thinkingLevel = o.currentValue;
          }
        } else if (optCategory === "mode" || optId === "mode") {
          if (optId) this.modeConfigId = optId;
          if (typeof o.currentValue === "string") this.currentMode = o.currentValue;
        }
      }
      if (!sawThoughtLevel) {
        this.hasNativeThoughtLevel = false;
        this.availableThinkingLevels = [];
        this.thinkingLevel = null;
      }
    }

    const explicitModelValue = stringField(modelsBlock.currentModelId);
    if (!sawModelOption) {
      if (explicitModelValue) {
        this.currentRawModelValue = explicitModelValue;
      } else if (stringField(fallbacks.fallbackModelValue)) {
        this.currentRawModelValue = fallbacks.fallbackModelValue;
      }
    }
    if (
      !sawThoughtLevel &&
      this.hasNativeThoughtLevel &&
      stringField(fallbacks.fallbackThinkingLevel)
    ) {
      this.thinkingLevel = fallbacks.fallbackThinkingLevel;
    }

    const modesBlock = recordField(rec.modes);
    if (!this.currentMode && typeof modesBlock.currentModeId === "string") {
      this.currentMode = modesBlock.currentModeId;
    }

    const currentRaw =
      this.currentRawModelValue ??
      stringField(fallbacks.fallbackModelValue) ??
      this.currentModel?.ref ??
      null;

    const modelChanged = Boolean(prevModelRef && currentRaw && currentRaw !== prevModelRef);
    if (modelChanged) {
      this.contextWindow = null;
      this.contextTokens = null;
    }

    this.availableModels = this.rawAvailableModels.map((m) => ({
      id: m.id,
      name: m.name,
      provider: m.provider,
      ref: m.ref,
      harness: "opencode",
      reasoning: this.hasNativeThoughtLevel,
      contextWindow: currentRaw && m.ref === currentRaw ? this.contextWindow : null,
      maxTokens: null,
      input: ["text", "image"],
      cost: null,
    }));

    if (currentRaw) {
      const matched = this.availableModels.find((m) => m.ref === currentRaw);
      if (matched) {
        this.currentModel = matched;
      } else {
        const parsed = parseOpencodeModelValue(currentRaw);
        if (parsed) {
          this.currentModel = {
            id: parsed.id,
            name: parsed.name,
            provider: parsed.provider,
            ref: parsed.ref,
            harness: "opencode",
            reasoning: this.hasNativeThoughtLevel,
            contextWindow: this.contextWindow,
            maxTokens: null,
            input: ["text", "image"],
            cost: null,
          };
        }
      }
    }

    return { modelChanged };
  }

  #applyCostAmount(costAmount) {
    if (
      typeof costAmount === "number" &&
      Number.isFinite(costAmount) &&
      costAmount >= 0 &&
      (this.costUsd === null || costAmount >= this.costUsd)
    ) {
      this.costUsd = costAmount;
    }
  }

  #snapshotSessionState() {
    return {
      nativeSessionId: this.nativeSessionId,
      sessionName: this.sessionName,
      currentModel: this.currentModel,
      currentRawModelValue: this.currentRawModelValue,
      thinkingLevel: this.thinkingLevel,
      currentMode: this.currentMode,
      modelConfigId: this.modelConfigId,
      effortConfigId: this.effortConfigId,
      modeConfigId: this.modeConfigId,
      rawAvailableModels: [...this.rawAvailableModels],
      availableModels: [...this.availableModels],
      availableThinkingLevels: [...this.availableThinkingLevels],
      hasNativeThoughtLevel: this.hasNativeThoughtLevel,
      commands: [...this.commands],
      contextWindow: this.contextWindow,
      contextTokens: this.contextTokens,
      costUsd: this.costUsd,
      baseTotals: { ...this.baseTotals },
    };
  }

  #restoreSessionState(snap) {
    this.nativeSessionId = snap.nativeSessionId;
    this.sessionName = snap.sessionName;
    this.currentModel = snap.currentModel;
    this.currentRawModelValue = snap.currentRawModelValue;
    this.thinkingLevel = snap.thinkingLevel;
    this.currentMode = snap.currentMode;
    this.modelConfigId = snap.modelConfigId;
    this.effortConfigId = snap.effortConfigId;
    this.modeConfigId = snap.modeConfigId;
    this.rawAvailableModels = snap.rawAvailableModels;
    this.availableModels = snap.availableModels;
    this.availableThinkingLevels = snap.availableThinkingLevels;
    this.hasNativeThoughtLevel = snap.hasNativeThoughtLevel;
    this.commands = snap.commands;
    this.contextWindow = snap.contextWindow;
    this.contextTokens = snap.contextTokens;
    this.costUsd = snap.costUsd;
    this.baseTotals = snap.baseTotals;
  }

  #commitUsage(turnUsage) {
    this.baseTotals = {
      inputTokens: this.baseTotals.inputTokens + turnUsage.inputTokens,
      outputTokens: this.baseTotals.outputTokens + turnUsage.outputTokens,
      cacheReadTokens: this.baseTotals.cacheReadTokens + turnUsage.cacheReadTokens,
      cacheWriteTokens: this.baseTotals.cacheWriteTokens + turnUsage.cacheWriteTokens,
      reasoningTokens:
        turnUsage.reasoningTokens !== undefined
          ? (this.baseTotals.reasoningTokens ?? 0) + turnUsage.reasoningTokens
          : this.baseTotals.reasoningTokens,
      totalTokens: this.baseTotals.totalTokens + turnUsage.totalTokens,
    };
  }

  #buildUsageSnapshot(turnDurationMs = null, liveTurnUsage = null) {
    const inputTokens = this.baseTotals.inputTokens + (liveTurnUsage?.inputTokens ?? 0);
    const outputTokens = this.baseTotals.outputTokens + (liveTurnUsage?.outputTokens ?? 0);
    const cacheReadTokens =
      this.baseTotals.cacheReadTokens + (liveTurnUsage?.cacheReadTokens ?? 0);
    const cacheWriteTokens =
      this.baseTotals.cacheWriteTokens + (liveTurnUsage?.cacheWriteTokens ?? 0);
    const totalTokens = this.baseTotals.totalTokens + (liveTurnUsage?.totalTokens ?? 0);
    const reasoningTokens =
      liveTurnUsage?.reasoningTokens !== undefined
        ? (this.baseTotals.reasoningTokens ?? 0) + liveTurnUsage.reasoningTokens
        : this.baseTotals.reasoningTokens;

    const usage = {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
      cacheHitRate: computeCacheHitRate(inputTokens, cacheReadTokens, cacheWriteTokens),
      costUsd: this.costUsd,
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

  #clearTransientState() {
    this.turnEpoch += 1;
    this.#cancelPendingPrompts();
    this.toolMeta.clear();
    this.currentAssistant = null;
    this.currentStepId = null;
    this.turnStartMs = null;
    this.turnAborted = false;
    this.streaming = false;
    this.contextWindow = null;
    this.contextTokens = null;
    this.costUsd = null;
    this.sessionName = null;
    this.commands = [];
    this.hasNativeThoughtLevel = false;
    this.baseTotals = zeroUsageTotals({ reasoningTokens: null });
  }

  #ensureAssistantBlock(stepId, blockType) {
    if (
      !this.currentAssistant ||
      (stepId && this.currentStepId && stepId !== this.currentStepId)
    ) {
      this.#flushAssistant(null);
      const messageId = `asst-${++this.messageSeq}`;
      this.currentAssistant = {
        messageId,
        blocks: [],
      };
      this.currentStepId = stepId || null;
      this.onEvent({
        type: "message_start",
        role: "assistant",
        messageId,
        model: this.currentModel?.ref || this.currentModel?.id || null,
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
    this.currentStepId = null;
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

    if (msg.method === undefined && msg.id !== undefined && msg.id !== null) {
      const id = Number(msg.id);
      const pending = this.pendingRpc.get(id);
      if (!pending) return;
      this.pendingRpc.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `ACP error ${msg.error.code}`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        pending.reject(translateRpcError(pending.method, err));
      } else {
        if (
          pending.method === "session/new" ||
          pending.method === "session/load" ||
          pending.method === "session/resume"
        ) {
          const resultSessionId = stringField(msg.result?.sessionId);
          if (resultSessionId) {
            this.nativeSessionId = resultSessionId;
          } else if (this.loadingSessionId) {
            this.nativeSessionId = this.loadingSessionId;
          }
        }
        pending.resolve(msg.result);
      }
      return;
    }

    if (msg.method === undefined) return;

    if (msg.id !== undefined && msg.id !== null) {
      this.#handleServerRequest(msg.id, msg.method, msg.params);
      return;
    }

    this.#handleNotification(msg.method, msg.params);
  }

  #handleServerRequest(rpcId, method, params) {
    if (this.closed || this.closing) return;
    if (method === "session/request_permission") {
      const p = recordField(params);
      const options = Array.isArray(p.options) ? p.options.map(recordField) : [];
      if (this.#shouldSkipPermissions()) {
        const allow =
          options.find(
            (o) =>
              typeof o.kind === "string" &&
              o.kind.startsWith("allow") &&
              typeof o.optionId === "string" &&
              o.optionId.length > 0
          ) ??
          options.find(
            (o) =>
              typeof o.optionId === "string" && o.optionId.toLowerCase().startsWith("allow")
          );
        if (allow) {
          this.#sendResponse(rpcId, {
            outcome: { outcome: "selected", optionId: allow.optionId },
          });
          return;
        }
      }

      const requestId = `perm-${rpcId}`;
      const tc = recordField(p.toolCall);
      this.pendingPrompts.set(requestId, { kind: "permission", rpcId, options });
      this.onEvent({
        type: "approval_request",
        requestId,
        method: "request_permission",
        title: stringField(tc.title) ?? `Allow ${extractToolName(tc)}?`,
        message: buildPermissionMessage(tc),
        options: options.map((o) => ({
          optionId: stringField(o.optionId) ?? "",
          id: stringField(o.optionId) ?? "",
          label: stringField(o.name) ?? stringField(o.optionId) ?? "Option",
          kind: stringField(o.kind) ?? "",
        })),
      });
      return;
    }

    if (method === "elicitation/create") {
      const p = recordField(params);
      const requestId = `elicit-${rpcId}`;
      this.pendingPrompts.set(requestId, { kind: "elicitation", rpcId, schema: p.requestedSchema });
      this.onEvent({
        type: "user_input_request",
        requestId,
        method: "elicitation",
        title: stringField(p.title) ?? "Input requested",
        message: stringField(p.message) ?? "",
        options: Array.isArray(p.options) ? p.options : undefined,
        requestedSchema:
          p.requestedSchema && typeof p.requestedSchema === "object"
            ? p.requestedSchema
            : undefined,
      });
      return;
    }

    this.#sendError(rpcId, -32601, `Client capability not enabled: ${method}`);
  }

  #buildPermissionResponse(options, payload) {
    if (payload.cancelled === true || payload.action === "cancel") {
      return { outcome: { outcome: "cancelled" } };
    }
    if (typeof payload.optionId === "string" && payload.optionId.length > 0) {
      if (!options.some((o) => o.optionId === payload.optionId)) {
        throw new Error(`Invalid permission optionId: ${payload.optionId}`);
      }
      return { outcome: { outcome: "selected", optionId: payload.optionId } };
    }
    if (typeof payload.value === "string" && payload.value.length > 0) {
      const match = options.find(
        (o) => o.optionId === payload.value || o.name === payload.value
      );
      if (match && match.optionId) {
        return { outcome: { outcome: "selected", optionId: match.optionId } };
      }
      throw new Error(`Invalid permission option: ${payload.value}`);
    }
    const decision =
      typeof payload.confirmed === "boolean"
        ? payload.confirmed
        : typeof payload.allow === "boolean"
          ? payload.allow
          : null;
    if (decision !== null) {
      const prefix = decision ? "allow" : "reject";
      const match =
        options.find(
          (o) =>
            typeof o.kind === "string" &&
            o.kind.startsWith(prefix) &&
            typeof o.optionId === "string" &&
            o.optionId.length > 0
        ) ??
        options.find(
          (o) => typeof o.optionId === "string" && o.optionId.toLowerCase().startsWith(prefix)
        );
      if (match && match.optionId) {
        return { outcome: { outcome: "selected", optionId: match.optionId } };
      }
      return { outcome: { outcome: "cancelled" } };
    }
    return { outcome: { outcome: "cancelled" } };
  }

  #cancelPendingPrompts() {
    for (const [requestId, pending] of this.pendingPrompts) {
      this.pendingPrompts.delete(requestId);
      if (!this.exited && this.proc?.stdin?.writable) {
        if (pending.kind === "permission") {
          this.#sendResponse(pending.rpcId, { outcome: { outcome: "cancelled" } });
        } else if (pending.kind === "elicitation") {
          this.#sendResponse(pending.rpcId, { action: "cancel" });
        }
      }
      this.onEvent({ type: "request_resolved", requestId });
    }
  }

  #handleNotification(method, params) {
    if (this.closed || this.closing) return;
    if (method === "auth_required") {
      this.onEvent({
        type: "notice",
        level: "warning",
        source: "opencode-acp",
        message: "Authentication required. Run opencode auth login in a terminal.",
      });
      return;
    }
    if (method !== "session/update") return;
    const p = recordField(params);
    const expectedSessionId = this.loadingSessionId || this.nativeSessionId;
    const notifSessionId = stringField(p.sessionId);
    if (expectedSessionId && notifSessionId && notifSessionId !== expectedSessionId) {
      return;
    }
    const update = recordField(p.update);
    const kind = update.sessionUpdate;
    if (typeof kind !== "string") return;

    if (kind === "available_commands_update") {
      const raw = Array.isArray(update.availableCommands) ? update.availableCommands : [];
      this.commands = raw.map(normalizeCommand).filter(Boolean);
      this.onEvent({ type: "commands_update", commands: this.commands });
      return;
    }

    if (kind === "config_option_update") {
      const { modelChanged } = this.#applySessionMeta({ configOptions: update.configOptions });
      if (modelChanged && !this.replayCollector) {
        this.onEvent({ type: "usage_update", usage: this.#buildUsageSnapshot() });
      }
      this.onEvent({
        type: "state_update",
        model: this.currentModel,
        thinkingLevel: this.thinkingLevel,
        availableModels: this.availableModels,
        availableThinkingLevels: this.availableThinkingLevels,
      });
      return;
    }

    if (kind === "session_info_update") {
      const title = stringField(update.title);
      if (
        title &&
        !isPlaceholderSessionTitle(title) &&
        !(this.options.isSubagent && String(this.options.name || "").trim())
      ) {
        this.sessionName = title;
        this.onEvent({ type: "state_update", sessionName: title });
      }
      return;
    }

    if (kind === "usage_update") {
      if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) {
        this.contextWindow = update.size;
        if (this.currentModel) {
          this.currentModel = { ...this.currentModel, contextWindow: update.size };
        }
      }
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
        if (update.used > 0 || this.contextTokens === null) {
          this.contextTokens = update.used;
        }
      }
      this.#applyCostAmount(extractCostAmount(update.cost));
      const turnUsage =
        normalizePromptUsage(update.usage) ??
        normalizePromptUsage(recordField(recordField(update._meta).opencode).turnUsage);
      if (!this.replayCollector) {
        this.onEvent({
          type: "usage_update",
          usage: this.#buildUsageSnapshot(null, turnUsage),
        });
      }
      return;
    }

    if (this.replayCollector) {
      this.replayCollector.push(update);
      return;
    }

    switch (kind) {
      case "agent_thought_chunk": {
        const delta = extractChunkText(update.content);
        if (!delta) break;
        const slot = this.#ensureAssistantBlock(stringField(update.messageId), "thinking");
        slot.block.text += delta;
        this.onEvent({
          type: "thinking_delta",
          messageId: slot.messageId,
          contentIndex: slot.contentIndex,
          delta,
        });
        break;
      }

      case "agent_message_chunk": {
        const delta = extractChunkText(update.content);
        const media = extractContentMedia(update.content, this.#mediaCtx());
        if (!delta && media.length === 0) break;
        if (delta) {
          const slot = this.#ensureAssistantBlock(stringField(update.messageId), "text");
          slot.block.text += delta;
          this.onEvent({
            type: "text_delta",
            messageId: slot.messageId,
            contentIndex: slot.contentIndex,
            delta,
          });
        }
        if (media.length > 0) {
          if (!this.currentAssistant) {
            const slot = this.#ensureAssistantBlock(stringField(update.messageId), "text");
            if (!slot.block.text) this.currentAssistant.blocks.pop();
          }
          for (const m of media) {
            this.currentAssistant.blocks.push({ type: m.kind, media: m });
          }
        }
        break;
      }

      case "tool_call": {
        const toolCallId = stringField(update.toolCallId);
        if (!toolCallId) break;
        this.#flushAssistant(null);
        const mediaCtx = this.#mediaCtx();
        const toolName = extractToolName(update);
        const args = extractToolArgs(update);
        const diffs = extractDiffs(update.content);
        const filePath = extractFilePath(update, args, diffs);
        const media = mergeMediaLists(
          extractContentMedia(update.content, mediaCtx),
          extractMediaForToolRead({ toolName, filePath, args, isError: false, mediaCtx })
        );
        this.toolMeta.set(toolCallId, {
          startMs: performance.now(),
          toolName,
          kind: stringField(update.kind) ?? null,
          args,
          diffs,
          media,
          filePath,
        });
        this.onEvent({
          type: "tool_start",
          toolCallId,
          toolName,
          args,
          filePath,
          diffs: diffs.length > 0 ? diffs : undefined,
          ...(media.length > 0 ? { media } : {}),
        });
        break;
      }

      case "tool_call_update": {
        const toolCallId = stringField(update.toolCallId);
        if (!toolCallId) break;
        const mediaCtx = this.#mediaCtx();
        const meta = this.toolMeta.get(toolCallId);
        const toolName = extractToolName(update, meta?.toolName ?? null);
        const extractedArgs = extractToolArgs(update);
        const args = Object.keys(extractedArgs).length > 0 ? extractedArgs : (meta?.args ?? {});
        const newDiffs = extractDiffs(update.content);
        const diffs = newDiffs.length > 0 ? newDiffs : (meta?.diffs ?? []);
        const filePath = extractFilePath(update, args, diffs) ?? meta?.filePath ?? null;
        const newMedia = mergeMediaLists(
          extractContentMedia(update.content, mediaCtx),
          extractMediaForToolRead({
            toolName,
            filePath,
            args,
            isError: update.status === "failed",
            mediaCtx,
          })
        );
        const media = mergeMediaLists(meta?.media, newMedia);
        const output = extractContentText(update.content) ?? extractRawOutputText(update.rawOutput);
        const exitCode = extractExitCode(update.rawOutput);
        const kindValue = stringField(update.kind) ?? meta?.kind ?? null;

        if (update.status === "failed") {
          this.toolMeta.delete(toolCallId);
          const durationMs = meta ? Math.round(performance.now() - meta.startMs) : null;
          this.onEvent({
            type: "tool_error",
            toolCallId,
            toolName,
            args,
            output:
              output ?? (exitCode !== null ? `Command exited with code ${exitCode}.` : "tool failed"),
            diffs,
            ...(media.length > 0 ? { media } : {}),
            exitCode,
            durationMs,
            filePath,
          });
          break;
        }

        if (update.status === "completed") {
          this.toolMeta.delete(toolCallId);
          const durationMs = meta ? Math.round(performance.now() - meta.startMs) : null;
          this.#emitFileEdits(toolName, kindValue, diffs, filePath);
          this.onEvent({
            type: "tool_done",
            toolCallId,
            toolName,
            args,
            output: output ?? "",
            diffs,
            ...(media.length > 0 ? { media } : {}),
            exitCode,
            durationMs,
            filePath,
          });
          break;
        }

        if (meta) {
          meta.toolName = toolName;
          meta.kind = kindValue;
          meta.args = args;
          meta.diffs = diffs;
          meta.media = media;
          meta.filePath = filePath;
        }
        this.onEvent({
          type: "tool_update",
          toolCallId,
          toolName,
          args,
          partialOutput: output,
          diffs: diffs.length > 0 ? diffs : undefined,
          ...(media.length > 0 ? { media } : {}),
          exitCode,
          filePath,
        });
        break;
      }

      default:
        break;
    }
  }

  #emitFileEdits(toolName, kindValue, diffs, filePath) {
    if (!this.onFileEdited) return;
    const targets = new Set();
    for (const diff of diffs) {
      if (diff.path) targets.add(diff.path);
    }
    if (
      targets.size === 0 &&
      filePath &&
      (kindValue === "edit" || FILE_MUTATION_TOOLS.has(String(toolName || "").toLowerCase()))
    ) {
      targets.add(filePath);
    }
    for (const target of targets) {
      this.onFileEdited({ path: target, cwd: this.cwd });
    }
  }

  #sendRequest(method, params = {}, timeoutMs = SESSION_OP_TIMEOUT_MS) {
    if (this.closed || this.exited || !this.proc || this.proc.stdin.destroyed) {
      return Promise.reject(
        new Error(`Cannot send ${method}: opencode ACP process is not running`)
      );
    }
    const id = ++this.rpcSeq;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pendingRpc.delete(id);
              reject(new Error(`OpenCode ACP request timed out: ${method} (${timeoutMs}ms)`));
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
      throw new Error("opencode ACP stdin is closed");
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
