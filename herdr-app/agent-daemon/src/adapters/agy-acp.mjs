import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { discoverStartupContext } from "../discovery.mjs";
import { attachJsonlLineReader } from "../jsonl.mjs";
import {
  extractMediaForToolRead,
  extractMediaFromPromptImages,
  mergeMediaLists,
} from "../media.mjs";
import {
  computeCacheHitRate,
  computeContextPercent,
  formatError,
} from "../protocol.mjs";
import { normalizeAgyUsagePayload } from "../quota.mjs";
import {
  buildElicitationResponse,
  buildPermissionMessage,
  buildPermissionResponse,
  buildPromptBlocks,
  createReplayCollector,
  extractChunkText,
  extractContentMedia,
  extractContentText,
  extractDiffs,
  extractExitCode,
  extractFilePath,
  extractRawOutputText,
  extractToolArgs,
  mapStopReason,
  normalizeAcpCommand as normalizeCommand,
} from "./acp-utils.mjs";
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

export const normalizeAcpPath = normalizeWindowsDrivePath;

const AGY_CAPABILITIES = Object.freeze({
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
});

const INIT_TIMEOUT_MS = 30000;
const SESSION_OP_TIMEOUT_MS = 20000;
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

function stripProviderPrefix(modelId) {
  if (typeof modelId !== "string") return "";
  const trimmed = modelId.trim();
  if (!trimmed) return "";
  return trimmed.replace(/^(?:agy|antigravity)[:/]/i, "").trim();
}

const EFFORT_LEVEL_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_ID_SUFFIX_RE = /^(.*?)[-_](off|minimal|low|medium|high|xhigh|max)$/i;
const EFFORT_NAME_SUFFIX_RE = /^(.*?)\s*\((off|minimal|low|medium|high|xhigh|max)\)\s*$/i;

function compareEffortLevels(a, b) {
  const ai = EFFORT_LEVEL_ORDER.indexOf(a);
  const bi = EFFORT_LEVEL_ORDER.indexOf(b);
  if (ai !== -1 && bi !== -1) return ai - bi;
  if (ai !== -1) return -1;
  if (bi !== -1) return 1;
  return a.localeCompare(b);
}

function slugifyModelName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function parseAgyModelEffort(model) {
  const id = stringField(model?.id);
  const name = stringField(model?.name);
  const idMatch = id ? EFFORT_ID_SUFFIX_RE.exec(id) : null;
  const nameMatch = name ? EFFORT_NAME_SUFFIX_RE.exec(name) : null;

  const hasIdEffort = Boolean(idMatch && idMatch[1]);
  const hasNameEffort = Boolean(nameMatch && nameMatch[1].trim());
  if (!hasIdEffort && !hasNameEffort) return null;

  const level = (hasIdEffort ? idMatch[2] : nameMatch[2]).toLowerCase();
  const baseId = hasIdEffort ? idMatch[1] : slugifyModelName(nameMatch[1]) || id;
  const baseName = hasNameEffort ? nameMatch[1].trim() : name || baseId;
  return {
    baseId,
    baseKey: baseId.toLowerCase(),
    baseName,
    level,
    hasIdEffort,
    hasNameEffort,
  };
}

/**
 * Groups raw agy model entries (which often bake effort into modelId/name such as
 * `gemini-4-neon-high` / `Gemini Neon (High)`) into clean base model families with
 * separate sorted effort levels and internal sibling wire-ID lookup maps.
 */
export function groupAgyModelFamilies(rawModels, { hasNativeThoughtLevel = false } = {}) {
  const entries = Array.isArray(rawModels) ? rawModels : [];
  if (entries.length === 0) {
    return { families: [], byBaseKey: new Map(), byRawId: new Map() };
  }

  // First pass: collect candidate groups by parsed baseKey so we know which families have >=2 levels.
  const parsedEntries = entries.map((raw) => ({
    raw,
    parsed: parseAgyModelEffort(raw),
  }));
  const candidateCounts = new Map();
  for (const { parsed } of parsedEntries) {
    if (!parsed) continue;
    let set = candidateCounts.get(parsed.baseKey);
    if (!set) {
      set = new Set();
      candidateCounts.set(parsed.baseKey, set);
    }
    set.add(parsed.level);
  }

  const families = [];
  const byBaseKey = new Map();
  const byRawId = new Map();

  for (const { raw, parsed } of parsedEntries) {
    const rawId = stringField(raw?.id);
    if (!rawId) continue;
    const rawName = stringField(raw?.name) || rawId;

    const distinctLevels = parsed ? candidateCounts.get(parsed.baseKey)?.size || 0 : 0;
    const treatAsEffortVariant = Boolean(
      parsed && (distinctLevels >= 2 || hasNativeThoughtLevel || parsed.hasNameEffort)
    );

    const familyId = treatAsEffortVariant ? parsed.baseId : rawId;
    const familyKey = familyId.toLowerCase();
    const familyName = treatAsEffortVariant ? parsed.baseName : rawName;

    let family = byBaseKey.get(familyKey);
    if (!family) {
      family = {
        id: familyId,
        key: familyKey,
        name: familyName,
        siblings: new Map(),
        levels: [],
        rawIds: new Set(),
      };
      byBaseKey.set(familyKey, family);
      families.push(family);
    } else if (family.name === family.id && familyName !== familyId) {
      family.name = familyName;
    }

    family.rawIds.add(rawId);
    if (treatAsEffortVariant) {
      if (!family.siblings.has(parsed.level)) {
        family.siblings.set(parsed.level, rawId);
      }
      byRawId.set(rawId.toLowerCase(), { family, level: parsed.level, rawId });
    } else {
      byRawId.set(rawId.toLowerCase(), { family, level: null, rawId });
    }
  }

  for (const family of families) {
    family.levels = Array.from(family.siblings.keys()).sort(compareEffortLevels);
  }

  return { families, byBaseKey, byRawId };
}

function chooseDefaultEffort(levels, preferred = null) {
  if (!Array.isArray(levels) || levels.length === 0) return null;
  if (preferred) {
    const hit = levels.find((l) => l.toLowerCase() === String(preferred).toLowerCase());
    if (hit) return hit;
  }
  for (const candidate of ["medium", "high", "low"]) {
    const hit = levels.find((l) => l === candidate);
    if (hit) return hit;
  }
  return levels[0];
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

function translateRpcError(method, err) {
  if (err && typeof err.code === "number" && err.code === -32000) {
    const detail = stringField(recordField(err.data).message) ?? err.message;
    return new Error(
      `ACP authentication required for ${method}: ${detail}. Run agy in a terminal and complete sign-in.`
    );
  }
  return err instanceof Error ? err : new Error(`ACP ${method} failed: ${String(err)}`);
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
    this.inFlightPrompts = 0;
    this.activeTurnPromises = new Set();
    this.turnStartMs = null;
    this.turnAborted = false;
    this.turnLastStopReason = null;
    this.turnLastError = null;

    this.nativeSessionId = null;
    this.sessionName = options.name ? String(options.name).trim() : null;
    this.currentModel = null;
    this.baseModelId = null;
    this.activeWireModelId = null;
    this.thinkingLevel = null;
    this.currentMode = null;
    this.rawAvailableModels = [];
    this.modelFamilies = [];
    this.modelFamilyByBaseKey = new Map();
    this.modelFamilyByRawId = new Map();
    this.availableModels = [];
    this.availableThinkingLevels = [];
    this.hasNativeThoughtLevel = false;
    this.syntheticEffortMap = new Map();
    this.commands = [];
    this.contextWindow = null;
    this.contextTokens = null;
    this.baseTotals = zeroUsageTotals({ reasoningTokens: null });

    this.toolMeta = new Map();
    this.pendingSteers = [];
    this.currentAssistant = null;
    this.currentStepId = null;
    this.replayCollector = null;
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
            `agy ACP exited (code=${code ?? "null"}, signal=${signal ?? "null"})${this.stderrBuf.formatSuffix()}`
          )
        );
        if (!this.closed && !this.closing) {
          this.onEvent({
            type: "error",
            source: "agy-acp",
            fatal: true,
            message: `agy process exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${this.stderrBuf.formatSuffix()}`,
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
    this.inFlightPrompts = 0;
    this.turnAborted = false;
    this.turnLastStopReason = null;
    this.turnLastError = null;
    this.turnStartMs = performance.now();
    this.#clearPendingSteers({ emitUpdate: true });

    this.onEvent({
      type: "user_message",
      messageId: `user-${this.msgIdPrefix}-${++this.messageSeq}`,
      text: messageText,
      ...(media.length > 0 ? { media } : {}),
      delivery: "prompt",
    });
    this.onEvent({ type: "turn_started" });

    this.#launchPromptRpc(blocks, epoch, { isSteer: false });
    return { started: true, sessionId: this.nativeSessionId };
  }

  async steer(text, opts = {}) {
    if (this.closed || this.exited) {
      throw new Error("Cannot steer: agy ACP process is not running");
    }
    if (!this.nativeSessionId || !this.streaming) {
      throw new Error("Cannot steer: no active agy turn in progress");
    }
    if (this.pendingPrompts.size > 0) {
      throw new Error(
        "Cannot steer while waiting on a pending permission or question prompt; answer it first"
      );
    }

    const messageText = String(text ?? "");
    const blocks = buildPromptBlocks(messageText, opts.images);
    const media = extractMediaFromPromptImages(opts.images, this.#mediaCtx());
    const epoch = this.turnEpoch;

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

    this.#launchPromptRpc(blocks, epoch, { isSteer: true, steerEntry });
    return { steered: true, sessionId: this.nativeSessionId };
  }

  async followUp() {
    throw new Error("agy ACP does not support follow-up queues");
  }

  async abort() {
    if (this.closed || this.exited || !this.nativeSessionId) {
      return { aborted: false };
    }
    this.turnAborted = true;
    this.#clearPendingSteers({ emitUpdate: true });
    this.#sendNotify("session/cancel", { sessionId: this.nativeSessionId });
    this.#cancelPendingPrompts();
    return { aborted: true };
  }

  async clearQueue() {
    return { cleared: true, steering: 0, followUp: 0 };
  }

  #resolveModelTarget(rawModelId, explicitEffort = null) {
    const cleaned = stripProviderPrefix(String(rawModelId ?? ""));
    if (!cleaned) return null;
    const lower = cleaned.toLowerCase();

    const exactRaw = this.modelFamilyByRawId.get(lower);
    const baseHit = this.modelFamilyByBaseKey.get(lower);

    if (this.hasNativeThoughtLevel) {
      if (baseHit) {
        const desiredEffort = explicitEffort ?? null;
        return {
          wireModelId: baseHit.id,
          desiredEffort,
          fallbackBaseId: baseHit.id,
        };
      }
      if (exactRaw) {
        const desiredEffort = explicitEffort ?? exactRaw.level ?? null;
        return {
          wireModelId: exactRaw.family.id,
          desiredEffort,
          fallbackBaseId: exactRaw.family.id,
        };
      }
      const parsed = parseAgyModelEffort({ id: cleaned, name: cleaned });
      if (parsed && this.modelFamilyByBaseKey.has(parsed.baseKey)) {
        const fam = this.modelFamilyByBaseKey.get(parsed.baseKey);
        return {
          wireModelId: fam.id,
          desiredEffort: explicitEffort ?? parsed.level,
          fallbackBaseId: fam.id,
        };
      }
      return {
        wireModelId: cleaned,
        desiredEffort: explicitEffort,
        fallbackBaseId: cleaned,
      };
    }

    // Synthetic effort families (no native thought_level configOption):
    if (baseHit) {
      if (baseHit.siblings.size > 0) {
        const targetEffort = chooseDefaultEffort(baseHit.levels, explicitEffort ?? this.thinkingLevel);
        const wireId = (targetEffort && baseHit.siblings.get(targetEffort)) || baseHit.id;
        return { wireModelId: wireId, desiredEffort: null, fallbackBaseId: baseHit.id };
      }
      return { wireModelId: baseHit.id, desiredEffort: null, fallbackBaseId: baseHit.id };
    }

    if (exactRaw) {
      if (explicitEffort && exactRaw.family.siblings.has(explicitEffort.toLowerCase())) {
        return {
          wireModelId: exactRaw.family.siblings.get(explicitEffort.toLowerCase()),
          desiredEffort: null,
          fallbackBaseId: exactRaw.family.id,
        };
      }
      return { wireModelId: exactRaw.rawId, desiredEffort: null, fallbackBaseId: exactRaw.family.id };
    }

    return { wireModelId: cleaned, desiredEffort: explicitEffort, fallbackBaseId: cleaned };
  }

  async setModel(provider, modelId) {
    const raw = modelId ?? provider;
    const resolved = this.#resolveModelTarget(raw);
    if (!resolved) throw new Error("modelId is required");

    const prevModelId = this.currentModel?.id ?? null;
    const result = await this.#sendRequest(
      "session/set_config_option",
      { sessionId: this.nativeSessionId, configId: "model", value: resolved.wireModelId },
      SESSION_OP_TIMEOUT_MS
    );
    this.#applySessionMeta(result, { fallbackModelId: resolved.wireModelId });

    if (
      resolved.desiredEffort &&
      this.hasNativeThoughtLevel &&
      resolved.desiredEffort.toLowerCase() !== String(this.thinkingLevel || "").toLowerCase()
    ) {
      const effortRes = await this.#sendRequest(
        "session/set_config_option",
        {
          sessionId: this.nativeSessionId,
          configId: "thought_level",
          value: resolved.desiredEffort,
        },
        SESSION_OP_TIMEOUT_MS
      );
      this.#applySessionMeta(effortRes, { fallbackThinkingLevel: resolved.desiredEffort });
    }

    if (this.currentModel?.id !== prevModelId) {
      this.contextWindow = Number.isFinite(this.currentModel?.contextWindow)
        ? this.currentModel.contextWindow
        : null;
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
    return this.setModel("agy", next.id);
  }

  async getModels() {
    return { models: this.availableModels };
  }

  async setThinkingLevel(level) {
    const rawTarget = String(level ?? "").trim();
    if (!rawTarget) throw new Error("thinking level is required");
    if (!this.hasNativeThoughtLevel) {
      const normalized = rawTarget.toLowerCase();
      const siblingId = this.syntheticEffortMap.get(normalized);
      if (!siblingId) {
        throw new Error(
          `Thinking level "${rawTarget}" is not available for model ${this.currentModel?.id || "unknown"}`
        );
      }
      if (siblingId !== this.activeWireModelId) {
        const result = await this.#sendRequest(
          "session/set_config_option",
          { sessionId: this.nativeSessionId, configId: "model", value: siblingId },
          SESSION_OP_TIMEOUT_MS
        );
        this.#applySessionMeta(result, { fallbackModelId: siblingId });
        this.onEvent({
          type: "state_update",
          model: this.currentModel,
          thinkingLevel: this.thinkingLevel,
          availableModels: this.availableModels,
          availableThinkingLevels: this.availableThinkingLevels,
        });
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
      hasTitle: Boolean(s.title),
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

  async getUsage() {
    const checkedAt = new Date().toISOString();
    if (typeof this.internal?.fetchUsage === "function") {
      const raw = await this.internal.fetchUsage();
      return normalizeAgyUsagePayload(raw, checkedAt);
    }
    const command =
      this.internal?.usageCommand ||
      this.config?.agyBinary ||
      (process.platform === "win32" ? "agy.exe" : "agy");
    const args = Array.isArray(this.internal?.usageArgs)
      ? this.internal.usageArgs
      : ["usage", "--json"];
    try {
      const stdout = await new Promise((resolve, reject) => {
        execFile(
          command,
          args,
          {
            cwd: path.resolve(this.cwd),
            env: buildChildEnv(this.internal, this.options, this.id),
            timeout: 12000,
            maxBuffer: 2 * 1024 * 1024,
            windowsHide: true,
          },
          (err, out, stderr) => {
            if (err) {
              const detail = String(stderr || out || err.message || err).trim();
              reject(new Error(detail || formatError(err)));
              return;
            }
            resolve(String(out || ""));
          }
        );
      });
      return normalizeAgyUsagePayload(stdout, checkedAt);
    } catch (err) {
      return {
        harness: "agy",
        checkedAt,
        plan: null,
        account: null,
        description: null,
        groups: [],
        credits: null,
        unavailable: {
          reason: "probe_failed",
          message: `Failed to fetch agy usage: ${formatError(err)}`,
        },
      };
    }
  }

  async respondToRequest(requestId, payload = {}) {
    if (!requestId) throw new Error("requestId is required");
    const pending = this.pendingPrompts.get(requestId);
    if (!pending) {
      throw new Error(`Unknown or expired requestId: ${requestId}`);
    }

    if (pending.kind === "permission") {
      const response = buildPermissionResponse(pending.options, payload);
      this.pendingPrompts.delete(requestId);
      this.#sendResponse(pending.rpcId, response);
      this.onEvent({ type: "request_resolved", requestId });
      return { resolved: true, requestId };
    }

    if (pending.kind === "elicitation") {
      const response = buildElicitationResponse(payload);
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
    if (this.activeTurnPromises.size > 0) {
      let timer = null;
      await Promise.race([
        Promise.allSettled(Array.from(this.activeTurnPromises)),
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
    this.#clearPendingSteers({ emitUpdate: false });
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

    await terminateChildProcess(child, this.exitPromise, () => this.exited);
  }

  #launchPromptRpc(blocks, epoch, { isSteer = false, steerEntry = null } = {}) {
    this.inFlightPrompts += 1;
    const p = this.#runPromptRpc(blocks, epoch, { isSteer, steerEntry });
    this.activeTurnPromises.add(p);
    p.finally(() => {
      this.activeTurnPromises.delete(p);
    });
    return p;
  }

  async #runPromptRpc(blocks, epoch, { isSteer = false, steerEntry = null } = {}) {
    try {
      const result = await this.#sendRequest(
        "session/prompt",
        { sessionId: this.nativeSessionId, prompt: blocks },
        0
      );
      if (this.closed || this.closing || epoch !== this.turnEpoch) return;

      this.inFlightPrompts = Math.max(0, this.inFlightPrompts - 1);

      const mapped = mapStopReason(result?.stopReason);
      this.turnLastStopReason = result?.stopReason ?? this.turnLastStopReason;
      if (mapped.error) this.turnLastError = mapped.error;

      const turnUsage = normalizePromptUsage(result?.usage);
      if (turnUsage) {
        this.#commitUsage(turnUsage);
      }

      if (this.inFlightPrompts > 0) {
        // Earlier overlapping prompt finished while steered prompt is still running.
        if (turnUsage) {
          this.onEvent({ type: "usage_update", usage: this.#buildUsageSnapshot() });
        }
        return;
      }

      this.#flushAssistant(this.turnLastStopReason);
      this.#flushPendingSteers({ requireNoTools: false });
      const turnDurationMs =
        this.turnStartMs !== null ? Math.round(performance.now() - this.turnStartMs) : null;
      this.turnStartMs = null;
      this.streaming = false;

      const finalError = this.turnLastError;
      const finalAborted = mapped.aborted || this.turnAborted;
      this.turnLastStopReason = null;
      this.turnLastError = null;

      const usage = this.#buildUsageSnapshot(turnDurationMs);
      this.onEvent({ type: "usage_update", usage });
      if (finalError) {
        this.onEvent({ type: "error", source: "agy-acp", message: finalError });
      }
      this.onEvent({
        type: "turn_completed",
        aborted: finalAborted,
        error: finalError || undefined,
        usage: turnDurationMs !== null ? { ...usage, turnDurationMs } : usage,
      });
    } catch (err) {
      if (this.closed || this.closing || epoch !== this.turnEpoch) return;

      this.inFlightPrompts = Math.max(0, this.inFlightPrompts - 1);

      // Defensive -32603 handling for steered prompts (e.g., race with a pending permission/question).
      if (isSteer && this.inFlightPrompts > 0) {
        if (steerEntry) {
          const idx = this.pendingSteers.indexOf(steerEntry);
          if (idx !== -1) {
            this.pendingSteers.splice(idx, 1);
            this.onEvent({
              type: "queue_update",
              steering: this.pendingSteers.map((s) => s.text),
              followUp: [],
            });
          }
        }
        const msg =
          err && err.code === -32603
            ? "Steer could not be injected while the agent is waiting on an interaction."
            : `Steer failed: ${formatError(err)}`;
        this.onEvent({ type: "error", source: "agy-acp", fatal: false, message: msg });
        return;
      }

      this.#flushAssistant(this.turnAborted && !this.exited ? "cancelled" : "error");
      if (this.turnAborted) {
        this.#clearPendingSteers({ emitUpdate: true });
      } else {
        this.#flushPendingSteers({ requireNoTools: false });
      }
      const turnDurationMs =
        this.turnStartMs !== null ? Math.round(performance.now() - this.turnStartMs) : null;
      this.turnStartMs = null;
      this.streaming = false;
      this.inFlightPrompts = 0;
      this.turnLastStopReason = null;
      this.turnLastError = null;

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
    return buildMediaCtx(this.config, this.cwd);
  }

  async #openExistingSession(sessionId, cwd) {
    this.replayCollector = createReplayCollector(this.#mediaCtx(), {
      extractToolName,
      suppressApprovedEcho: true,
    });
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
    const explicitEffort = stringField(options.effort ?? options.thinkingLevel ?? options.thinking);
    const rawModel = stripProviderPrefix(options.model || "");
    if (rawModel) {
      const resolved = this.#resolveModelTarget(rawModel, explicitEffort);
      if (resolved) {
        const res = await this.#sendRequest(
          "session/set_config_option",
          { sessionId: this.nativeSessionId, configId: "model", value: resolved.wireModelId },
          SESSION_OP_TIMEOUT_MS
        );
        this.#applySessionMeta(res, { fallbackModelId: resolved.wireModelId });
        if (
          resolved.desiredEffort &&
          this.hasNativeThoughtLevel &&
          resolved.desiredEffort.toLowerCase() !== String(this.thinkingLevel || "").toLowerCase()
        ) {
          await this.setThinkingLevel(resolved.desiredEffort);
        }
      }
    }

    if (
      explicitEffort &&
      explicitEffort.toLowerCase() !== String(this.thinkingLevel || "").toLowerCase()
    ) {
      await this.setThinkingLevel(explicitEffort);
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
    const metaTitle =
      stringField(rec.title) || stringField(recordField(rec.sessionInfo).title);
    if (metaTitle && !(this.options.isSubagent && String(this.options.name || "").trim())) {
      this.sessionName = metaTitle;
    }

    const modelsBlock = recordField(rec.models);
    const modelsFromBlock =
      Array.isArray(modelsBlock.availableModels) && modelsBlock.availableModels.length > 0
        ? modelsBlock.availableModels
            .filter((m) => m && typeof m.modelId === "string" && m.modelId.length > 0)
            .map((m) => ({ id: m.modelId, name: m.name || m.modelId }))
        : [];

    const configOptions = Array.isArray(rec.configOptions) ? rec.configOptions : null;
    let sawModelOption = false;
    let sawThoughtLevel = false;
    let modelsFromConfig = [];
    if (configOptions) {
      for (const opt of configOptions) {
        const o = recordField(opt);
        if (o.id === "model") {
          if (typeof o.currentValue === "string" && o.currentValue.length > 0) {
            this.baseModelId = o.currentValue;
            sawModelOption = true;
          }
          if (Array.isArray(o.options)) {
            modelsFromConfig = o.options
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
      }
    }

    // Prefer clean configOptions models when native thought_level is present, otherwise merge both.
    if (modelsFromBlock.length > 0 || modelsFromConfig.length > 0) {
      const mergedRaw = [];
      const seenRawIds = new Set();
      const sourceOrder = this.hasNativeThoughtLevel
        ? [...modelsFromConfig, ...modelsFromBlock]
        : [...modelsFromBlock, ...modelsFromConfig];
      for (const m of sourceOrder) {
        const key = m.id.toLowerCase();
        if (seenRawIds.has(key)) continue;
        seenRawIds.add(key);
        mergedRaw.push(m);
      }
      this.rawAvailableModels = mergedRaw;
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

    const grouped = groupAgyModelFamilies(this.rawAvailableModels, {
      hasNativeThoughtLevel: this.hasNativeThoughtLevel,
    });
    this.modelFamilies = grouped.families;
    this.modelFamilyByBaseKey = grouped.byBaseKey;
    this.modelFamilyByRawId = grouped.byRawId;

    const activeWireId =
      this.#resolveActiveWireModelId(explicitModelId) ??
      stringField(fallbacks.fallbackModelId) ??
      this.activeWireModelId ??
      this.currentModel?.id ??
      null;
    this.activeWireModelId = activeWireId;

    // Resolve active family and effort cleanly without baking effort into model id/name.
    let activeFamily = null;
    let activeEffortFromWire = null;
    if (activeWireId) {
      const wireLower = activeWireId.toLowerCase();
      const rawHit = this.modelFamilyByRawId.get(wireLower);
      const baseHit = this.modelFamilyByBaseKey.get(wireLower);
      if (rawHit) {
        activeFamily = rawHit.family;
        activeEffortFromWire = rawHit.level;
      } else if (baseHit) {
        activeFamily = baseHit;
      } else {
        const parsed = parseAgyModelEffort({ id: activeWireId, name: activeWireId });
        if (parsed && this.modelFamilyByBaseKey.has(parsed.baseKey)) {
          activeFamily = this.modelFamilyByBaseKey.get(parsed.baseKey);
          activeEffortFromWire = parsed.level;
        }
      }
    }

    if (!this.hasNativeThoughtLevel) {
      if (activeFamily && activeFamily.levels.length >= 2) {
        this.syntheticEffortMap = new Map(activeFamily.siblings);
        this.availableThinkingLevels = [...activeFamily.levels];
        this.thinkingLevel = activeEffortFromWire ?? chooseDefaultEffort(activeFamily.levels, this.thinkingLevel);
      } else if (activeFamily && activeFamily.levels.length === 1) {
        this.syntheticEffortMap = new Map(activeFamily.siblings);
        this.availableThinkingLevels = [...activeFamily.levels];
        this.thinkingLevel = activeEffortFromWire ?? activeFamily.levels[0];
      } else {
        this.syntheticEffortMap.clear();
        this.availableThinkingLevels = [];
        this.thinkingLevel = null;
      }
    }

    this.availableModels = this.modelFamilies.map((fam) => ({
      id: fam.id,
      name: fam.name,
      provider: "agy",
      ref: `agy/${fam.id}`,
      reasoning: this.hasNativeThoughtLevel || fam.levels.length >= 1,
      ...(fam.levels.length > 0 ? { supportedEfforts: [...fam.levels] } : {}),
      contextWindow: this.contextWindow,
      maxTokens: null,
      input: ["text", "image"],
      cost: null,
    }));

    if (activeFamily) {
      this.currentModel =
        this.availableModels.find((m) => m.id === activeFamily.id) ?? {
          id: activeFamily.id,
          name: activeFamily.name,
          provider: "agy",
          ref: `agy/${activeFamily.id}`,
          reasoning: this.availableThinkingLevels.length > 0,
          contextWindow: this.contextWindow,
          maxTokens: null,
          input: ["text", "image"],
          cost: null,
        };
    } else if (activeWireId) {
      const parsedFallback = parseAgyModelEffort({ id: activeWireId, name: activeWireId });
      const cleanId =
        this.hasNativeThoughtLevel && parsedFallback ? parsedFallback.baseId : activeWireId;
      const cleanName =
        this.hasNativeThoughtLevel && parsedFallback ? parsedFallback.baseName : cleanId;
      this.currentModel = {
        id: cleanId,
        name: cleanName,
        provider: "agy",
        ref: `agy/${cleanId}`,
        reasoning: this.availableThinkingLevels.length > 0,
        contextWindow: this.contextWindow,
        maxTokens: null,
        input: ["text", "image"],
        cost: null,
      };
    }
  }

  #resolveActiveWireModelId(explicitCurrentId) {
    if (this.baseModelId) {
      const baseLower = this.baseModelId.toLowerCase();
      if (this.modelFamilyByRawId.has(baseLower) || this.modelFamilyByBaseKey.has(baseLower)) {
        return this.baseModelId;
      }
    }
    if (explicitCurrentId) return explicitCurrentId;
    return this.baseModelId;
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
    this.#clearPendingSteers({ emitUpdate: true });
    this.#cancelPendingPrompts();
    this.toolMeta.clear();
    this.currentAssistant = null;
    this.currentStepId = null;
    this.turnStartMs = null;
    this.turnAborted = false;
    this.streaming = false;
    this.inFlightPrompts = 0;
    this.turnLastStopReason = null;
    this.turnLastError = null;
    this.contextTokens = null;
    this.sessionName = null;
    this.commands = [];
    this.hasNativeThoughtLevel = false;
    this.syntheticEffortMap.clear();
    this.baseTotals = zeroUsageTotals({ reasoningTokens: null });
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

  #ensureAssistantBlock(stepId, blockType) {
    if (
      !this.currentAssistant ||
      (stepId && this.currentStepId && stepId !== this.currentStepId)
    ) {
      this.#flushAssistant(null);
      const messageId = `asst-${this.msgIdPrefix}-${++this.messageSeq}`;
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
      case "user_message_chunk": {
        if (this.pendingSteers.length > 0) {
          this.#flushPendingSteers({ requireNoTools: false });
        }
        break;
      }

      case "agent_thought_chunk": {
        const delta = extractChunkText(update.content);
        if (!delta) break;
        this.#flushPendingSteers({ requireNoTools: true });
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
        this.#flushPendingSteers({ requireNoTools: true });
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
