import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { attachJsonlLineReader, serializeJsonLine } from "../jsonl.mjs";
import { discoverStartupContext } from "../discovery.mjs";
import { extractMediaFromContent, extractMediaFromPromptImages } from "../media.mjs";
import {
  computeCacheHitRate,
  computeContextPercent,
  formatError,
} from "../protocol.mjs";

const AGY_CAPABILITIES = Object.freeze({
  streamsThinking: true,
  supportsSteer: false,
  supportsFollowUp: false,
  reportsCost: false,
  reportsCacheHit: true,
  reportsTps: false,
  reportsContextWindow: true,
  nativeDiffs: true,
  supportsModelSwitch: true,
  supportsEffortCycle: true,
});

const INIT_TIMEOUT_MS = 30000;
const SESSION_OP_TIMEOUT_MS = 20000;
const MAX_STDERR_BYTES = 16 * 1024;
const MAX_SESSION_LIST_PAGES = 10;

const FILE_MUTATION_TOOLS = new Set([
  "edit",
  "edit_file",
  "write",
  "write_file",
  "write_to_file",
  "create_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

function stringField(value) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function recordField(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

// agy on Windows sometimes emits POSIX-prefixed drive paths like "/C:/Users/...".
export function normalizeAcpPath(rawPath) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const winDrive = /^\/([A-Za-z]:[\\/].*)$/.exec(trimmed);
  return winDrive ? winDrive[1] : trimmed;
}

function stripProviderPrefix(modelId) {
  if (typeof modelId !== "string") return "";
  const trimmed = modelId.trim();
  if (!trimmed) return "";
  return trimmed.replace(/^(?:agy|antigravity)\//i, "");
}

const EFFORT_LEVEL_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_ID_SUFFIX_RE = /^(.*?)[-_](off|minimal|low|medium|high|xhigh|max)$/i;
const EFFORT_NAME_SUFFIX_RE = /^(.*?)\s*\((off|minimal|low|medium|high|xhigh|max)\)\s*$/i;

function parseModelEffort(model) {
  const id = stringField(model?.id);
  if (id) {
    const idMatch = EFFORT_ID_SUFFIX_RE.exec(id);
    if (idMatch && idMatch[1]) {
      return { source: "id", base: idMatch[1].toLowerCase(), level: idMatch[2].toLowerCase() };
    }
  }
  const name = stringField(model?.name);
  if (name) {
    const nameMatch = EFFORT_NAME_SUFFIX_RE.exec(name);
    if (nameMatch && nameMatch[1].trim()) {
      return {
        source: "name",
        base: nameMatch[1].trim().toLowerCase(),
        level: nameMatch[2].toLowerCase(),
      };
    }
  }
  return null;
}

function findEffortSiblings(currentModelId, rawModels) {
  const siblings = new Map();
  if (!currentModelId || !Array.isArray(rawModels) || rawModels.length === 0) {
    return { siblings, levels: [], currentLevel: null };
  }
  const currentEntry = rawModels.find((m) => m.id === currentModelId) || {
    id: currentModelId,
    name: currentModelId,
  };
  const parsed = parseModelEffort(currentEntry);
  if (!parsed) {
    return { siblings, levels: [], currentLevel: null };
  }
  for (const m of rawModels) {
    const candidate = parseModelEffort(m);
    if (!candidate) continue;
    if (candidate.source !== parsed.source || candidate.base !== parsed.base) continue;
    if (!siblings.has(candidate.level)) {
      siblings.set(candidate.level, m.id);
    }
  }
  if (!siblings.has(parsed.level) && rawModels.some((m) => m.id === currentModelId)) {
    siblings.set(parsed.level, currentModelId);
  }
  const levels = Array.from(siblings.keys()).sort((a, b) => {
    const ai = EFFORT_LEVEL_ORDER.indexOf(a);
    const bi = EFFORT_LEVEL_ORDER.indexOf(b);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return a.localeCompare(b);
  });
  return { siblings, levels, currentLevel: parsed.level };
}

function extractChunkText(content) {
  if (typeof content === "string") return content;
  const rec = recordField(content);
  return typeof rec.text === "string" ? rec.text : "";
}

function extractToolName(update, fallbackName = null) {
  const metaTool = stringField(recordField(recordField(update._meta).mcp).tool);
  if (metaTool) return metaTool;

  const directName = stringField(update.name);
  if (directName === "call_mcp_tool") {
    const wrapped = stringField(recordField(update.rawInput).ToolName);
    if (wrapped) return wrapped;
  }
  if (directName) return directName;

  if (typeof update.title === "string") {
    const match = /(?:Run|Running)\s+([A-Za-z_][\w.]*)/i.exec(update.title);
    if (match) return match[1];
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
  if (rawInput.arguments && typeof rawInput.arguments === "object" && !Array.isArray(rawInput.arguments)) {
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
  for (const key of ["path", "Path", "file_path", "TargetFile", "file"]) {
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
  const totalTokens = num(u.totalTokens);
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) {
    return null;
  }
  const cacheReadTokens = num(u.cachedReadTokens) ?? 0;
  const cacheWriteTokens = num(u.cachedWriteTokens) ?? 0;
  const reasoningTokens = num(u.thoughtTokens);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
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

function buildSpawnSpec(config, internal = {}) {
  // internal is strictly for in-process DI (e.g., tests), never network payloads.
  if (internal.spawnCommand) {
    return {
      command: internal.spawnCommand,
      args: Array.isArray(internal.spawnArgs) ? internal.spawnArgs : [],
    };
  }
  const command =
    config?.agyBinary || (process.platform === "win32" ? "agy.exe" : "agy");
  return { command, args: ["acp"] };
}

function buildChildEnv(internal = {}, options = {}, id = "") {
  const env = { ...process.env };
  delete env.HC_TERMINAL_ID;
  if (id) {
    env.AGENT_SESSION_ID = id;
  }
  if (options?.parent) {
    env.AGENT_PARENT_ID = String(options.parent);
  }
  if (internal.env && typeof internal.env === "object") {
    for (const [k, v] of Object.entries(internal.env)) {
      if (v === undefined || v === null) delete env[k];
      else env[k] = String(v);
    }
  }
  return env;
}

function forceKillTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => {});
      killer.unref();
      return;
    } catch {
      // Fall through to child.kill.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Ignore kill race.
  }
}

function translateRpcError(method, err) {
  if (err && typeof err.code === "number" && err.code === -32000) {
    const detail = stringField(recordField(err.data).message) ?? err.message;
    return new Error(
      `ACP authentication required for ${method}: ${detail}. Run agy in a terminal and complete sign-in.`
    );
  }
  return err instanceof Error ? err : new Error(`ACP ${method} failed: ${String(err)}`);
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

function mergeMediaLists(prev = [], next = []) {
  if (!Array.isArray(next) || next.length === 0) return Array.isArray(prev) ? prev : [];
  const out = Array.isArray(prev) ? [...prev] : [];
  const seen = new Set(out.map((m) => String(m?.previewPath || m?.path || "").toLowerCase()).filter(Boolean));
  for (const item of next) {
    if (!item) continue;
    const key = String(item.previewPath || item.path || "").toLowerCase();
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(item);
  }
  return out;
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
            currentAssistant.blocks = currentAssistant.blocks.filter((b) => b.type !== "text" || b.text);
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
        const args = extractToolArgs(u);
        const diffs = extractDiffs(u.content);
        const media = extractContentMedia(u.content, mediaCtx);
        const item = {
          id: toolCallId,
          role: "tool",
          toolCallId,
          toolName: extractToolName(u),
          args,
          status: u.status === "completed" ? "done" : u.status === "failed" ? "error" : "running",
          output: extractContentText(u.content) ?? extractRawOutputText(u.rawOutput) ?? "",
          diffs,
          isError: u.status === "failed",
          exitCode: extractExitCode(u.rawOutput),
          durationMs: null,
          filePath: extractFilePath(u, args, diffs),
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
        const diffs = extractDiffs(u.content);
        if (diffs.length > 0) item.diffs = diffs;
        const media = extractContentMedia(u.content, mediaCtx);
        if (media.length > 0) item.media = mergeMediaLists(item.media, media);
        const output = extractContentText(u.content) ?? extractRawOutputText(u.rawOutput);
        if (output !== undefined) item.output = output;
        const exitCode = extractExitCode(u.rawOutput);
        if (exitCode !== null) item.exitCode = exitCode;
        if (u.status === "completed") {
          item.status = "done";
          item.isError = false;
        } else if (u.status === "failed") {
          const rawText = extractRawOutputText(u.rawOutput);
          if (rawText && rawText.includes("approved but never executed")) return;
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

export class AgyAcpAdapter {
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
    this.stderrChunks = [];
    this.stderrBytes = 0;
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
    this.sessionName = options.name ? String(options.name).trim() : null;
    this.currentModel = null;
    this.baseModelId = null;
    this.thinkingLevel = null;
    this.currentMode = null;
    this.rawAvailableModels = [];
    this.availableModels = [];
    this.availableThinkingLevels = [];
    this.hasNativeThoughtLevel = false;
    this.nativeThoughtLevels = [];
    this.syntheticEffortMap = new Map();
    this.commands = [];
    this.contextWindow = null;
    this.contextTokens = null;
    this.baseTotals = this.#zeroTotals();

    this.toolMeta = new Map();
    this.currentAssistant = null;
    this.currentStepId = null;
    this.replayCollector = null;
    this.agentInfo = null;
  }

  async start() {
    const { command, args } = buildSpawnSpec(this.config, this.internal);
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
            `agy ACP exited (code=${code ?? "null"}, signal=${signal ?? "null"})${this.#formatStderrSuffix()}`
          )
        );
        if (!this.closed && !this.closing) {
          this.onEvent({
            type: "error",
            source: "agy-acp",
            fatal: true,
            message: `agy process exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${this.#formatStderrSuffix()}`,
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
            source: "agy-acp",
            fatal: true,
            message: `Failed to spawn agy ACP: ${formatError(err)}`,
          });
        }
        resolve({ code: null, signal: null, error: err });
      });
    });

    child.stderr.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this.stderrChunks.push(buf);
      this.stderrBytes += buf.length;
      while (this.stderrBytes > MAX_STDERR_BYTES && this.stderrChunks.length > 0) {
        const dropped = this.stderrChunks.shift();
        this.stderrBytes -= dropped.length;
      }
    });

    this.detachStdout = attachJsonlLineReader(child.stdout, (line) => {
      this.#handleStdoutLine(line);
    });

    const initResult = await this.#sendRequest(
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
    this.agentInfo = recordField(initResult?.agentInfo);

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
      capabilities: { ...AGY_CAPABILITIES },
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
      throw new Error("Cannot send prompt: agy ACP process is not running");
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
    throw new Error("agy ACP does not support mid-turn steer");
  }

  async followUp() {
    throw new Error("agy ACP does not support follow-up queues");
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
    const raw = modelId ?? provider;
    const target = stripProviderPrefix(String(raw ?? ""));
    if (!target) throw new Error("modelId is required");
    const result = await this.#sendRequest(
      "session/set_config_option",
      { sessionId: this.nativeSessionId, configId: "model", value: target },
      SESSION_OP_TIMEOUT_MS
    );
    this.#applySessionMeta(result, { fallbackModelId: target });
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
    return this.setModel("agy", next.id);
  }

  async getModels() {
    return { models: this.availableModels };
  }

  async setThinkingLevel(level) {
    const rawTarget = String(level ?? "").trim();
    if (!rawTarget) throw new Error("thinking level is required");
    if (!this.hasNativeThoughtLevel) {
      const siblingId = this.syntheticEffortMap.get(rawTarget.toLowerCase());
      if (!siblingId) {
        throw new Error(
          `Thinking level "${rawTarget}" is not available for model ${this.currentModel?.id || "unknown"}`
        );
      }
      if (siblingId !== this.currentModel?.id) {
        await this.setModel("agy", siblingId);
      }
      return { level: this.thinkingLevel, model: this.currentModel };
    }
    const result = await this.#sendRequest(
      "session/set_config_option",
      { sessionId: this.nativeSessionId, configId: "thought_level", value: rawTarget },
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
    return sessions.slice(0, maxItems).map((s) => ({
      id: s.sessionId,
      sessionId: s.sessionId,
      title: s.title || s.sessionId.slice(0, 12),
      cwd: s.cwd || resolvedCwd,
      updatedAt: s.updatedAt || null,
      harness: "agy",
    }));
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

  async switchSession(sessionId) {
    const target = stringField(sessionId);
    if (!target) throw new Error("sessionId is required");
    const resolvedCwd = path.resolve(this.cwd);
    if (this.streaming && this.nativeSessionId) {
      this.#sendNotify("session/cancel", { sessionId: this.nativeSessionId });
    }
    this.#clearTransientState();
    const history = await this.#openExistingSession(target, resolvedCwd);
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
    if (this.streaming && this.nativeSessionId) {
      this.#sendNotify("session/cancel", { sessionId: this.nativeSessionId });
    }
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

    const exitedGracefully = await this.#waitExit(1500);
    if (!exitedGracefully && !this.exited) {
      if (process.platform === "win32") {
        // On Windows, SIGTERM kills only the direct PID and skips child trees.
        forceKillTree(child);
        await this.#waitExit(1000);
      } else {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore kill race.
        }
        const exitedAfterTerm = await this.#waitExit(750);
        if (!exitedAfterTerm && !this.exited) {
          forceKillTree(child);
          await this.#waitExit(1000);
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

      const turnDurationMs =
        this.turnStartMs !== null ? Math.round(performance.now() - this.turnStartMs) : null;
      this.turnStartMs = null;
      this.streaming = false;

      const usage = this.#buildUsageSnapshot(turnDurationMs);
      this.onEvent({ type: "usage_update", usage });
      if (mapped.error) {
        this.onEvent({ type: "error", source: "agy-acp", message: mapped.error });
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
        this.onEvent({ type: "error", source: "agy-acp", message });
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
      throw new Error("ACP session/new returned no sessionId");
    }
    this.nativeSessionId = sessionId;
    this.#applySessionMeta(result);
  }

  #mediaCtx() {
    return {
      cacheDir:
        this.config?.mediaCacheDir ||
        (this.config?.dataDir ? path.join(this.config.dataDir, "media-cache") : null),
      appHome: this.config?.appHome || null,
      cwd: this.cwd,
    };
  }

  async #openExistingSession(sessionId, cwd) {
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
          if (!prev || (Number.isFinite(nextTs) && (!Number.isFinite(prevTs) || nextTs > prevTs))) {
            byId.set(id, { sessionId: id, cwd: stringField(rec.cwd), title: stringField(rec.title), updatedAt });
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
    return this.options.skipPermissions !== false;
  }

  #buildStartupContext() {
    return discoverStartupContext({
      harness: "agy",
      cwd: this.cwd,
      piDir: this.config?.piDir,
      commands: this.commands,
    });
  }

  async #applyInitialOptions(options) {
    const model = stripProviderPrefix(options.model || "");
    if (model) {
      const res = await this.#sendRequest(
        "session/set_config_option",
        { sessionId: this.nativeSessionId, configId: "model", value: model },
        SESSION_OP_TIMEOUT_MS
      );
      this.#applySessionMeta(res, { fallbackModelId: model });
    }

    const effort = stringField(options.effort ?? options.thinkingLevel ?? options.thinking);
    if (effort) {
      await this.setThinkingLevel(effort);
    }

    const mode =
      stringField(options.mode) || (this.#shouldSkipPermissions() ? "accept-edits" : undefined);
    if (mode) {
      try {
        const res = await this.#sendRequest(
          "session/set_config_option",
          { sessionId: this.nativeSessionId, configId: "mode", value: mode },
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
      (typeof options.resume === "string" && options.resume.trim() ? options.resume.trim() : undefined) ||
      stringField(options.sessionPath) ||
      stringField(options.sessionFile);
    return explicit ?? null;
  }

  #applySessionMeta(meta, fallbacks = {}) {
    const rec = recordField(meta);
    const modelsBlock = recordField(rec.models);
    if (Array.isArray(modelsBlock.availableModels) && modelsBlock.availableModels.length > 0) {
      this.rawAvailableModels = modelsBlock.availableModels
        .filter((m) => m && typeof m.modelId === "string" && m.modelId.length > 0)
        .map((m) => ({
          id: m.modelId,
          name: m.name || m.modelId,
        }));
    }

    const configOptions = Array.isArray(rec.configOptions) ? rec.configOptions : null;
    let sawModelOption = false;
    let sawThoughtLevel = false;
    if (configOptions) {
      for (const opt of configOptions) {
        const o = recordField(opt);
        if (o.id === "model") {
          if (typeof o.currentValue === "string") {
            this.baseModelId = o.currentValue;
            sawModelOption = true;
          }
          if (this.rawAvailableModels.length === 0 && Array.isArray(o.options)) {
            this.rawAvailableModels = o.options
              .filter((item) => item && typeof item.value === "string" && item.value.length > 0)
              .map((item) => ({ id: item.value, name: item.name || item.value }));
          }
        } else if (o.id === "thought_level") {
          const levels = Array.isArray(o.options)
            ? o.options.map((item) => stringField(recordField(item).value)).filter(Boolean)
            : [];
          if (levels.length > 0) {
            sawThoughtLevel = true;
            this.hasNativeThoughtLevel = true;
            this.nativeThoughtLevels = levels;
            this.availableThinkingLevels = levels;
            this.syntheticEffortMap.clear();
            if (typeof o.currentValue === "string") this.thinkingLevel = o.currentValue;
          }
        } else if (o.id === "mode") {
          if (typeof o.currentValue === "string") this.currentMode = o.currentValue;
        }
      }
      if (!sawThoughtLevel) {
        this.hasNativeThoughtLevel = false;
        this.nativeThoughtLevels = [];
      }
    }

    const explicitModelId = stringField(modelsBlock.currentModelId);
    if (!sawModelOption && !explicitModelId && stringField(fallbacks.fallbackModelId)) {
      this.baseModelId = fallbacks.fallbackModelId;
    }
    if (!sawThoughtLevel && this.hasNativeThoughtLevel && stringField(fallbacks.fallbackThinkingLevel)) {
      this.thinkingLevel = fallbacks.fallbackThinkingLevel;
    }

    const modesBlock = recordField(rec.modes);
    if (!this.currentMode && typeof modesBlock.currentModeId === "string") {
      this.currentMode = modesBlock.currentModeId;
    }

    const currentModelId =
      this.#resolveCurrentModelId(explicitModelId) ??
      stringField(fallbacks.fallbackModelId) ??
      this.currentModel?.id ??
      null;

    if (!this.hasNativeThoughtLevel) {
      const { siblings, levels, currentLevel } = findEffortSiblings(
        currentModelId,
        this.rawAvailableModels
      );
      if (levels.length >= 2) {
        this.syntheticEffortMap = siblings;
        this.availableThinkingLevels = levels;
        this.thinkingLevel = currentLevel;
      } else {
        this.syntheticEffortMap.clear();
        this.availableThinkingLevels = [];
        this.thinkingLevel = null;
      }
    }

    this.availableModels = this.rawAvailableModels.map((m) => ({
      id: m.id,
      name: m.name,
      provider: "agy",
      ref: `agy/${m.id}`,
      reasoning:
        this.hasNativeThoughtLevel ||
        findEffortSiblings(m.id, this.rawAvailableModels).levels.length >= 2,
      contextWindow: this.contextWindow,
      maxTokens: null,
      input: ["text", "image"],
      cost: null,
    }));

    if (currentModelId) {
      const matched = this.availableModels.find((m) => m.id === currentModelId);
      this.currentModel = matched ?? {
        id: currentModelId,
        name: currentModelId,
        provider: "agy",
        ref: `agy/${currentModelId}`,
        reasoning: this.availableThinkingLevels.length > 0,
        contextWindow: this.contextWindow,
        maxTokens: null,
        input: ["text", "image"],
        cost: null,
      };
    }
  }

  #resolveCurrentModelId(explicitCurrentId) {
    if (this.hasNativeThoughtLevel && this.baseModelId && this.thinkingLevel) {
      const combined = `${this.baseModelId}-${this.thinkingLevel}`;
      if (this.rawAvailableModels.some((m) => m.id === combined)) return combined;
    }
    if (this.baseModelId && this.rawAvailableModels.some((m) => m.id === this.baseModelId)) {
      return this.baseModelId;
    }
    if (explicitCurrentId) return explicitCurrentId;
    return this.baseModelId;
  }

  #zeroTotals() {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: null,
      totalTokens: 0,
    };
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
    const cacheReadTokens = this.baseTotals.cacheReadTokens + (liveTurnUsage?.cacheReadTokens ?? 0);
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

  #clearTransientState() {
    this.turnEpoch += 1;
    this.#cancelPendingPrompts();
    this.toolMeta.clear();
    this.currentAssistant = null;
    this.currentStepId = null;
    this.turnStartMs = null;
    this.turnAborted = false;
    this.streaming = false;
    this.contextTokens = null;
    this.sessionName = null;
    this.commands = [];
    this.hasNativeThoughtLevel = false;
    this.nativeThoughtLevels = [];
    this.syntheticEffortMap.clear();
    this.baseTotals = this.#zeroTotals();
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
        const allow = options.find(
          (o) =>
            typeof o.kind === "string" &&
            o.kind.startsWith("allow") &&
            typeof o.optionId === "string" &&
            o.optionId.length > 0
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
        requestedSchema: p.requestedSchema && typeof p.requestedSchema === "object" ? p.requestedSchema : undefined,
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
      const match = options.find(
        (o) => typeof o.kind === "string" && o.kind.startsWith(prefix)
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
        source: "agy-acp",
        message: "Authentication required. Run agy in a terminal to sign in.",
      });
      return;
    }
    if (method !== "session/update") return;
    const p = recordField(params);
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
      this.#applySessionMeta({ configOptions: update.configOptions });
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
      if (title && !(this.options.isSubagent && String(this.options.name || "").trim())) {
        this.sessionName = title;
        this.onEvent({ type: "state_update", sessionName: title });
      }
      return;
    }

    if (kind === "usage_update") {
      if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) {
        this.contextWindow = update.size;
      }
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used > 0) {
        this.contextTokens = update.used;
      }
      const turnUsage = normalizePromptUsage(recordField(recordField(update._meta).antigravity).turnUsage);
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
        const toolName = extractToolName(update);
        const args = extractToolArgs(update);
        const diffs = extractDiffs(update.content);
        const media = extractContentMedia(update.content, this.#mediaCtx());
        const filePath = extractFilePath(update, args, diffs);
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
        const meta = this.toolMeta.get(toolCallId);
        const toolName = extractToolName(update, meta?.toolName ?? null);
        const extractedArgs = extractToolArgs(update);
        const args = Object.keys(extractedArgs).length > 0 ? extractedArgs : (meta?.args ?? {});
        const newDiffs = extractDiffs(update.content);
        const diffs = newDiffs.length > 0 ? newDiffs : (meta?.diffs ?? []);
        const newMedia = extractContentMedia(update.content, this.#mediaCtx());
        const media = mergeMediaLists(meta?.media, newMedia);
        const filePath = extractFilePath(update, args, diffs) ?? meta?.filePath ?? null;
        const output = extractContentText(update.content) ?? extractRawOutputText(update.rawOutput);
        const exitCode = extractExitCode(update.rawOutput);
        const kindValue = stringField(update.kind) ?? meta?.kind ?? null;

        if (update.status === "failed") {
          const rawText = extractRawOutputText(update.rawOutput);
          if (rawText && rawText.includes("approved but never executed")) break;
          this.toolMeta.delete(toolCallId);
          const durationMs = meta ? Math.round(performance.now() - meta.startMs) : null;
          this.onEvent({
            type: "tool_error",
            toolCallId,
            toolName,
            args,
            output: output ?? (exitCode !== null ? `Command exited with code ${exitCode}.` : "tool failed"),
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
    if (targets.size === 0 && filePath && (kindValue === "edit" || FILE_MUTATION_TOOLS.has(toolName))) {
      targets.add(filePath);
    }
    for (const target of targets) {
      this.onFileEdited({ path: target, cwd: this.cwd });
    }
  }

  #sendRequest(method, params = {}, timeoutMs = SESSION_OP_TIMEOUT_MS) {
    if (this.closed || this.exited || !this.proc || this.proc.stdin.destroyed) {
      return Promise.reject(new Error(`Cannot send ${method}: agy ACP process is not running`));
    }
    const id = ++this.rpcSeq;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pendingRpc.delete(id);
              reject(new Error(`ACP request timed out: ${method} (${timeoutMs}ms)`));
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
      throw new Error("agy ACP stdin is closed");
    }
    this.proc.stdin.write(serializeJsonLine(record));
  }

  #rejectAllPending(err) {
    for (const pending of this.pendingRpc.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingRpc.clear();
  }

  #formatStderrSuffix() {
    if (this.stderrChunks.length === 0) return "";
    const text = Buffer.concat(this.stderrChunks).toString("utf8").trim();
    if (!text) return "";
    return ` | stderr: ${text.slice(-500)}`;
  }

  #waitExit(timeoutMs) {
    if (!this.exitPromise || this.exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      this.exitPromise.finally(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}

export function createAgyAcpAdapter(ctx) {
  return new AgyAcpAdapter(ctx);
}
