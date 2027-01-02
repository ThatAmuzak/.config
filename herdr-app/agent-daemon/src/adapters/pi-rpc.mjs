import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { attachJsonlLineReader } from "../jsonl.mjs";
import { discoverStartupContext } from "../discovery.mjs";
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
  createMessageIdPrefix,
  createStderrRingBuffer,
  terminateChildProcess,
  zeroUsageTotals,
} from "./process-utils.mjs";

const PI_CAPABILITIES = Object.freeze({
  streamsThinking: true,
  supportsSteer: true,
  supportsFollowUp: true,
  reportsCost: true,
  reportsCacheHit: true,
  reportsTps: true,
  reportsContextWindow: true,
  nativeDiffs: true,
  supportsModelSwitch: true,
  supportsEffortCycle: true,
  supportsTree: true,
});

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const FILE_MUTATION_TOOLS = new Set(["edit", "write"]);
const PENDING_USER_TTL_MS = 10000;
const SKILL_INVOCATION_RE = /^\/skill:([^\s]+)(?:\s+([\s\S]*))?$/;
const EXPANDED_SKILL_RE = /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/;

export function parseSkillInvocation(text) {
  const m = SKILL_INVOCATION_RE.exec(String(text || "").replace(/\r\n/g, "\n").trim());
  if (!m) return null;
  return { name: m[1], userMessage: (m[2] || "").trim() };
}

export function parseExpandedSkill(text) {
  const m = EXPANDED_SKILL_RE.exec(String(text || "").replace(/\r\n/g, "\n"));
  if (!m) return null;
  return { name: m[1].trim(), userMessage: (m[2] || "").trim() };
}

export function pendingUserMatchesText(entryText, incomingText) {
  if (entryText === incomingText) return true;
  const inv = parseSkillInvocation(entryText);
  const exp = parseExpandedSkill(incomingText);
  if (!inv || !exp) return false;
  return inv.name === exp.name && inv.userMessage === exp.userMessage;
}

function extractContentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function extractThinkingText(content) {
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block?.type === "thinking" && typeof block.thinking === "string") {
      parts.push(block.thinking);
    }
  }
  return parts.join("\n");
}

function extractAssistantBlocks(content, mediaCtx = {}) {
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const block of content) {
    if (!block) continue;
    if (block.type === "thinking" && typeof block.thinking === "string") {
      blocks.push({ type: "thinking", text: block.thinking });
    } else if (block.type === "text" && typeof block.text === "string") {
      blocks.push({ type: "text", text: block.text });
    } else {
      const media = extractMediaFromContent([block], mediaCtx);
      for (const item of media) {
        blocks.push({ type: item.kind, media: item });
      }
    }
  }
  return blocks;
}

function extractDiffs(details, filePath) {
  if (!details || typeof details !== "object") return [];
  const hasDiff = typeof details.diff === "string" && details.diff.length > 0;
  const hasPatch = typeof details.patch === "string" && details.patch.length > 0;
  if (!hasDiff && !hasPatch) return [];
  return [
    {
      path: filePath || null,
      diff: hasDiff ? details.diff : null,
      patch: hasPatch ? details.patch : null,
      firstChangedLine: Number.isInteger(details.firstChangedLine)
        ? details.firstChangedLine
        : null,
    },
  ];
}

function extractFilePath(toolName, args) {
  if (!args || typeof args !== "object") return null;
  if (typeof args.path === "string" && args.path.trim()) {
    return args.path.trim();
  }
  if (
    (toolName === "edit" || toolName === "write" || toolName === "read") &&
    typeof args.file === "string" &&
    args.file.trim()
  ) {
    return args.file.trim();
  }
  return null;
}

function normalizeModelRef(model) {
  if (!model || typeof model !== "object") return null;
  return {
    id: model.id,
    name: model.name || model.id,
    provider: model.provider || null,
    ref: model.provider && model.id ? `${model.provider}/${model.id}` : model.id,
    reasoning: Boolean(model.reasoning),
    contextWindow: Number.isFinite(model.contextWindow) ? model.contextWindow : null,
    maxTokens: Number.isFinite(model.maxTokens) ? model.maxTokens : null,
    input: Array.isArray(model.input) ? model.input : ["text"],
    cost: model.cost ?? null,
  };
}

function normalizeCommand(cmd) {
  if (!cmd || typeof cmd !== "object") return null;
  if (cmd.name === "kelpie-navigate-tree") return null;
  return {
    name: cmd.name,
    description: cmd.description || "",
    source: cmd.source || "extension",
    scope: cmd.sourceInfo?.scope || null,
    path: cmd.sourceInfo?.path || null,
  };
}

function summarizeTreeEntry(entry) {
  if (!entry || typeof entry !== "object") {
    return { role: "entry", preview: "", fullText: "", editorText: null, defaultHidden: true };
  }
  if (entry.type === "message" && entry.message) {
    const msg = entry.message;
    const role = msg.role || "message";
    if (role === "user") {
      const text = extractContentText(msg.content).trim();
      const single = text.replace(/\s+/g, " ").trim();
      return {
        role: "user",
        preview: single.slice(0, 140),
        fullText: text.slice(0, 800),
        editorText: text,
        defaultHidden: false,
      };
    }
    if (role === "assistant") {
      const text = extractContentText(msg.content).trim();
      const single = text.replace(/\s+/g, " ").trim();
      const hasError = msg.stopReason === "error" || msg.stopReason === "aborted";
      const toolCalls = Array.isArray(msg.content)
        ? msg.content.filter((b) => b?.type === "toolCall").map((b) => b.name).filter(Boolean)
        : [];
      const preview = single
        ? single.slice(0, 140)
        : hasError
          ? `[${msg.stopReason}: ${msg.errorMessage || "stopped"}]`
          : toolCalls.length > 0
            ? `[tools: ${toolCalls.slice(0, 4).join(", ")}]`
            : "(assistant)";
      const defaultHidden = !single && !hasError;
      return {
        role: "assistant",
        preview,
        fullText: (text || preview).slice(0, 800),
        editorText: null,
        defaultHidden,
      };
    }
    if (role === "toolResult") {
      const label = msg.toolName || "tool";
      const text = extractContentText(msg.content).replace(/\s+/g, " ").trim();
      return {
        role: "tool",
        preview: `${label}: ${text.slice(0, 100)}`.trim(),
        fullText: `${label} ${text.slice(0, 400)}`,
        editorText: null,
        defaultHidden: true,
      };
    }
    const text = extractContentText(msg.content).trim();
    return {
      role,
      preview: text.replace(/\s+/g, " ").slice(0, 140),
      fullText: text.slice(0, 600),
      editorText: null,
      defaultHidden: role !== "bashExecution",
    };
  }
  if (entry.type === "branch_summary") {
    const text = String(entry.summary || "").trim();
    return {
      role: "branch_summary",
      preview: text.replace(/\s+/g, " ").slice(0, 140) || "(branch summary)",
      fullText: text.slice(0, 800),
      editorText: null,
      defaultHidden: false,
    };
  }
  if (entry.type === "compaction") {
    const text = String(entry.summary || "").trim();
    return {
      role: "compaction",
      preview: text.replace(/\s+/g, " ").slice(0, 140) || "(compaction)",
      fullText: text.slice(0, 800),
      editorText: null,
      defaultHidden: false,
    };
  }
  if (entry.type === "custom_message") {
    const text = extractContentText(entry.content).trim();
    return {
      role: "custom",
      preview: `[${entry.customType || "custom"}] ${text.replace(/\s+/g, " ").slice(0, 120)}`,
      fullText: text.slice(0, 600),
      editorText: text || null,
      defaultHidden: false,
    };
  }
  if (entry.type === "model_change") {
    const label = entry.provider ? `${entry.provider}/${entry.modelId}` : entry.modelId || "";
    return {
      role: "model",
      preview: `model → ${label}`,
      fullText: label,
      editorText: null,
      defaultHidden: true,
    };
  }
  if (entry.type === "thinking_level_change") {
    return {
      role: "thinking",
      preview: `thinking → ${entry.thinkingLevel || ""}`,
      fullText: String(entry.thinkingLevel || ""),
      editorText: null,
      defaultHidden: true,
    };
  }
  return {
    role: entry.type || "entry",
    preview: String(entry.name || entry.label || entry.type || "").slice(0, 120),
    fullText: "",
    editorText: null,
    defaultHidden: true,
  };
}

export function flattenPiTree(roots, currentLeafId = null) {
  if (!Array.isArray(roots) || roots.length === 0) return [];
  const allNodes = [];
  const preStack = [...roots];
  while (preStack.length > 0) {
    const node = preStack.pop();
    if (!node?.entry) continue;
    allNodes.push(node);
    const children = Array.isArray(node.children) ? node.children : [];
    for (let i = children.length - 1; i >= 0; i--) preStack.push(children[i]);
  }

  const containsActive = new Map();
  const entryById = new Map();
  for (let i = allNodes.length - 1; i >= 0; i--) {
    const node = allNodes[i];
    entryById.set(node.entry.id, node.entry);
    let has = Boolean(currentLeafId && node.entry.id === currentLeafId);
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) {
      if (containsActive.get(child)) has = true;
    }
    containsActive.set(node, has);
  }

  const activePathIds = new Set();
  let cur = currentLeafId;
  while (cur) {
    activePathIds.add(cur);
    const e = entryById.get(cur);
    if (!e) break;
    cur = e.parentId ?? null;
  }

  const multipleRoots = roots.length > 1;
  const orderedRoots = [...roots].sort(
    (a, b) => Number(Boolean(containsActive.get(b))) - Number(Boolean(containsActive.get(a)))
  );
  const stack = [];
  for (let i = orderedRoots.length - 1; i >= 0; i--) {
    stack.push([orderedRoots[i], multipleRoots ? 1 : 0, multipleRoots, multipleRoots, i === orderedRoots.length - 1, [], multipleRoots]);
  }

  const out = [];
  while (stack.length > 0) {
    const [node, indent, justBranched, showConnector, isLast, gutters, isVirtualRootChild] = stack.pop();
    const entry = node?.entry;
    if (!entry || entry.type === "usage") continue;

    const displayIndent = multipleRoots ? Math.max(0, indent - 1) : indent;
    const connectorDisplayed = showConnector && !isVirtualRootChild;
    const connectorPos = Math.max(0, displayIndent - 1);

    let prefix = "";
    if (displayIndent > 0) {
      const cols = new Array(displayIndent).fill("   ");
      for (const g of gutters) {
        if (g.position >= 0 && g.position < displayIndent) {
          cols[g.position] = g.show ? "│  " : "   ";
        }
      }
      if (connectorDisplayed && connectorPos < displayIndent) {
        cols[connectorPos] = isLast ? "└─ " : "├─ ";
      }
      prefix = cols.join("");
    }

    const summary = summarizeTreeEntry(entry);
    out.push({
      id: entry.id,
      parentId: entry.parentId ?? null,
      type: entry.type,
      role: summary.role,
      preview: summary.preview,
      fullText: summary.fullText,
      editorText: summary.editorText,
      label: node.label || "",
      timestamp: entry.timestamp || null,
      isLeaf: Boolean(currentLeafId && entry.id === currentLeafId),
      isActivePath: activePathIds.has(entry.id),
      defaultHidden: summary.defaultHidden,
      prefix,
      indent: displayIndent,
    });

    const children = Array.isArray(node.children) ? node.children : [];
    const multipleChildren = children.length > 1;
    const prioritized = [];
    const rest = [];
    for (const child of children) {
      if (containsActive.get(child)) prioritized.push(child);
      else rest.push(child);
    }
    const orderedChildren = [...prioritized, ...rest];
    const childIndent = multipleChildren
      ? indent + 1
      : justBranched && indent > 0
        ? indent + 1
        : indent;
    const childGutters = connectorDisplayed
      ? [...gutters, { position: connectorPos, show: !isLast }]
      : gutters;
    for (let i = orderedChildren.length - 1; i >= 0; i--) {
      stack.push([
        orderedChildren[i],
        childIndent,
        multipleChildren,
        multipleChildren,
        i === orderedChildren.length - 1,
        childGutters,
        false,
      ]);
    }
  }
  return out;
}

export function normalizeHistory(messages, mediaCtx = {}) {
  if (!Array.isArray(messages)) return [];
  const toolCallsById = new Map();
  for (const msg of messages) {
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block?.type === "toolCall" && block.id) {
        toolCallsById.set(block.id, {
          name: block.name || "tool",
          args: block.arguments && typeof block.arguments === "object" ? block.arguments : {},
        });
      }
    }
  }

  const items = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    const ts = Number.isFinite(msg.timestamp) ? msg.timestamp : Date.now();
    if (msg.role === "user") {
      const media = extractMediaFromContent(msg.content, mediaCtx);
      const userItem = {
        id: `hist-user-${i}`,
        role: "user",
        text: extractContentText(msg.content),
        ts,
      };
      if (media.length > 0) userItem.media = media;
      items.push(userItem);
    } else if (msg.role === "assistant") {
      const blocks = extractAssistantBlocks(msg.content, mediaCtx);
      const text = extractContentText(msg.content);
      const thinking = extractThinkingText(msg.content);
      const media = blocks.filter((b) => b.media).map((b) => b.media);
      const asstItem = {
        id: `hist-assistant-${i}`,
        role: "assistant",
        blocks,
        text,
        thinking,
        done: true,
        stopReason: msg.stopReason ?? null,
        ts,
      };
      if (media.length > 0) asstItem.media = media;
      items.push(asstItem);
    } else if (msg.role === "toolResult") {
      const toolCallId = msg.toolCallId || `hist-tool-${i}`;
      const callMeta = toolCallsById.get(toolCallId);
      const toolName = msg.toolName || callMeta?.name || "tool";
      const args = callMeta?.args ?? {};
      const filePath = extractFilePath(toolName, args);
      const isError = Boolean(msg.isError);
      const media = mergeMediaLists(
        extractMediaFromContent(msg.content, mediaCtx),
        extractMediaForToolRead({ toolName, filePath, args, isError, mediaCtx })
      );
      const toolItem = {
        id: toolCallId,
        role: "tool",
        toolCallId,
        toolName,
        args,
        status: isError ? "error" : "done",
        output: extractContentText(msg.content),
        diffs: extractDiffs(msg.details, filePath),
        isError,
        durationMs: Number.isFinite(msg.durationMs) ? Math.round(msg.durationMs) : null,
        filePath,
        ts,
      };
      if (media.length > 0) toolItem.media = media;
      items.push(toolItem);
    }
  }
  return items;
}

function parseSpawnArgs(options, config, internal = {}) {
  if (typeof internal.spawnCommand === "string" && internal.spawnCommand.trim()) {
    return {
      command: internal.spawnCommand.trim(),
      args: Array.isArray(internal.spawnArgs) ? [...internal.spawnArgs] : [],
    };
  }

  const launcherPath = internal.piLauncherPath || config.piLauncherPath;
  if (!fs.existsSync(launcherPath)) {
    throw new Error(`Pi launcher not found: ${launcherPath}`);
  }

  // Spawn node + pi-launcher.js directly so Windows never routes arguments through pi.cmd.
  const args = [launcherPath, "--mode", "rpc"];

  if (options.provider && options.model) {
    args.push("--provider", String(options.provider), "--model", String(options.model));
  } else if (typeof options.model === "string" && options.model.trim()) {
    const modelStr = options.model.trim();
    const slashIdx = modelStr.indexOf("/");
    if (slashIdx > 0 && slashIdx < modelStr.length - 1) {
      args.push("--provider", modelStr.slice(0, slashIdx), "--model", modelStr.slice(slashIdx + 1));
    } else {
      args.push("--model", modelStr);
    }
  }

  const thinking = options.thinkingLevel ?? options.thinking;
  if (typeof thinking === "string" && thinking.trim()) {
    args.push("--thinking", thinking.trim());
  }

  const sessionPath = options.sessionPath ?? options.sessionFile ?? options.resume;
  if (typeof sessionPath === "string" && sessionPath.trim()) {
    args.push("--session", sessionPath.trim());
  } else if (options.continue === true) {
    args.push("--continue");
  } else if (options.noSession === true) {
    args.push("--no-session");
  }

  if (typeof options.name === "string" && options.name.trim()) {
    args.push("--name", options.name.trim());
  }

  if (Array.isArray(options.tools) && options.tools.length > 0) {
    args.push("--tools", options.tools.join(","));
  }

  if (typeof options.systemPrompt === "string" && options.systemPrompt.trim()) {
    args.push("--system-prompt", options.systemPrompt);
  }

  if (typeof options.appendSystemPrompt === "string" && options.appendSystemPrompt.trim()) {
    args.push("--append-system-prompt", options.appendSystemPrompt);
  }

  return { command: process.execPath, args };
}

export class PiRpcAdapter {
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
    this.pendingCommands = new Map();
    this.pendingUiRequests = new Map();
    this.stderrBuf = createStderrRingBuffer();
    this.closed = false;
    this.exited = false;
    this.exitPromise = null;
    this.streaming = false;
    this.commandSeq = 0;
    this.msgIdPrefix = createMessageIdPrefix();
    this.messageSeq = 0;
    this.turnEpoch = 0;
    this.currentAssistantId = null;
    this.firstOutputTokenMs = null;
    this.turnStartMs = null;
    this.currentModel = null;
    this.sessionName = null;
    this.toolMeta = new Map();
    this.pendingUserTexts = [];
    this.queuedDeliveries = [];
    this.baseTotals = zeroUsageTotals({ costUsd: 0 });
  }

  async start() {
    const { command, args } = parseSpawnArgs(this.options, this.config, this.internal);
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
        this.#rejectAllPending(
          new Error(
            `pi RPC exited (code=${code ?? "null"}, signal=${signal ?? "null"})${this.stderrBuf.formatSuffix()}`
          )
        );
        if (!this.closed) {
          this.onEvent({
            type: "error",
            source: "pi-rpc",
            fatal: true,
            message: `pi process exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${this.stderrBuf.formatSuffix()}`,
          });
        }
        resolve({ code, signal });
      });
      child.once("error", (err) => {
        this.exited = true;
        this.#rejectAllPending(err);
        if (!this.closed) {
          this.onEvent({
            type: "error",
            source: "pi-rpc",
            fatal: true,
            message: `Failed to spawn pi RPC: ${formatError(err)}`,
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

    const state = await this.#sendCommand("get_state", {}, 30000);
    this.currentModel = normalizeModelRef(state?.model);
    this.sessionName = state?.sessionName ?? null;
    this.streaming = Boolean(state?.isStreaming);

    const [commandsRes, modelsRes, levelsRes, statsRes, messagesRes] = await Promise.allSettled([
      this.#sendCommand("get_commands", {}, 15000),
      this.#sendCommand("get_available_models", {}, 15000),
      this.#sendCommand("get_available_thinking_levels", {}, 15000),
      this.#sendCommand("get_session_stats", {}, 15000),
      state?.messageCount > 0
        ? this.#sendCommand("get_messages", {}, 15000)
        : Promise.resolve({ messages: [] }),
    ]);

    const commands =
      commandsRes.status === "fulfilled" && Array.isArray(commandsRes.value?.commands)
        ? commandsRes.value.commands.map(normalizeCommand).filter(Boolean)
        : [];
    const availableModels =
      modelsRes.status === "fulfilled" && Array.isArray(modelsRes.value?.models)
        ? modelsRes.value.models.map(normalizeModelRef).filter(Boolean)
        : [];
    const availableThinkingLevels =
      levelsRes.status === "fulfilled" && Array.isArray(levelsRes.value?.levels)
        ? levelsRes.value.levels
        : [];
    const stats = statsRes.status === "fulfilled" ? statsRes.value : null;
    const usage = this.#applySessionStats(stats);
    const history =
      messagesRes.status === "fulfilled"
        ? normalizeHistory(messagesRes.value?.messages, this.#mediaCtx())
        : [];

    this.onEvent({
      type: "session_ready",
      capabilities: { ...PI_CAPABILITIES },
      nativeSessionId: state?.sessionId ?? null,
      sessionFile: state?.sessionFile ?? null,
      sessionName: state?.sessionName ?? null,
      model: this.currentModel,
      thinkingLevel: state?.thinkingLevel ?? null,
      availableModels,
      availableThinkingLevels,
      commands,
      startupContext: discoverStartupContext({
        harness: "pi",
        cwd: this.cwd,
        piDir: this.config?.piDir,
        commands,
      }),
      usage,
      history,
    });
  }

  async prompt(text, opts = {}) {
    const payload = { message: String(text ?? "") };
    if (Array.isArray(opts.images) && opts.images.length > 0) payload.images = opts.images;
    if (opts.streamingBehavior === "steer" || opts.streamingBehavior === "followUp") {
      payload.streamingBehavior = opts.streamingBehavior;
    }
    return this.#sendUserCommand("prompt", payload, opts.streamingBehavior || "prompt", 30000);
  }

  async steer(text, opts = {}) {
    const payload = { message: String(text ?? "") };
    if (Array.isArray(opts.images) && opts.images.length > 0) payload.images = opts.images;
    return this.#sendUserCommand("steer", payload, "steer", 15000);
  }

  async followUp(text, opts = {}) {
    const payload = { message: String(text ?? "") };
    if (Array.isArray(opts.images) && opts.images.length > 0) payload.images = opts.images;
    return this.#sendUserCommand("follow_up", payload, "followUp", 15000);
  }

  async abort() {
    return this.#sendCommand("abort", {}, 20000);
  }

  async clearQueue() {
    const res = await this.#sendCommand("clear_queue", {}, 10000);
    this.queuedDeliveries = [];
    this.onEvent({ type: "queue_update", steering: [], followUp: [] });
    return res;
  }

  async setModel(provider, modelId) {
    let p = provider;
    let m = modelId;
    if (!p && typeof m === "string" && m.includes("/")) {
      const idx = m.indexOf("/");
      p = m.slice(0, idx);
      m = m.slice(idx + 1);
    }
    const raw = await this.#sendCommand("set_model", { provider: p, modelId: m }, 15000);
    this.currentModel = normalizeModelRef(raw);
    const levelsRes = await this.#sendCommand("get_available_thinking_levels", {}, 5000).catch(() => null);
    const availableThinkingLevels = Array.isArray(levelsRes?.levels) ? levelsRes.levels : undefined;
    this.onEvent({
      type: "state_update",
      model: this.currentModel,
      ...(availableThinkingLevels !== undefined ? { availableThinkingLevels } : {}),
    });
    return this.currentModel;
  }

  async cycleModel() {
    const res = await this.#sendCommand("cycle_model", {}, 15000);
    if (res?.model) {
      this.currentModel = normalizeModelRef(res.model);
      const levelsRes = await this.#sendCommand("get_available_thinking_levels", {}, 5000).catch(() => null);
      const availableThinkingLevels = Array.isArray(levelsRes?.levels) ? levelsRes.levels : undefined;
      this.onEvent({
        type: "state_update",
        model: this.currentModel,
        thinkingLevel: res.thinkingLevel,
        ...(availableThinkingLevels !== undefined ? { availableThinkingLevels } : {}),
      });
    }
    return res;
  }

  async getModels() {
    const res = await this.#sendCommand("get_available_models", {}, 15000);
    const models = Array.isArray(res?.models)
      ? res.models.map(normalizeModelRef).filter(Boolean)
      : [];
    this.onEvent({ type: "state_update", availableModels: models });
    return { models };
  }

  async setThinkingLevel(level) {
    await this.#sendCommand("set_thinking_level", { level }, 15000);
    this.onEvent({ type: "state_update", thinkingLevel: level });
    return { level };
  }

  async cycleThinkingLevel() {
    const res = await this.#sendCommand("cycle_thinking_level", {}, 15000);
    if (res?.level) {
      this.onEvent({ type: "state_update", thinkingLevel: res.level });
    }
    return res;
  }

  async getCommands() {
    const res = await this.#sendCommand("get_commands", {}, 15000);
    const commands = Array.isArray(res?.commands)
      ? res.commands.map(normalizeCommand).filter(Boolean)
      : [];
    this.onEvent({ type: "commands_update", commands });
    return { commands };
  }

  async getState() {
    const state = await this.#sendCommand("get_state", {}, 15000);
    this.currentModel = normalizeModelRef(state?.model);
    if (state?.sessionName !== undefined) {
      this.sessionName = state.sessionName ?? null;
    }
    this.streaming = Boolean(state?.isStreaming);
    return {
      ...state,
      model: this.currentModel,
    };
  }

  async getStats() {
    const stats = await this.#sendCommand("get_session_stats", {}, 15000);
    const usage = this.#applySessionStats(stats);
    this.onEvent({ type: "usage_update", usage });
    return { stats, usage };
  }

  async respondToRequest(requestId, payload = {}) {
    if (!requestId) throw new Error("requestId is required");
    const req = this.pendingUiRequests.get(requestId);
    if (!req) {
      throw new Error(`Unknown or expired requestId: ${requestId}`);
    }
    let response;
    if (payload.cancelled === true) {
      response = { type: "extension_ui_response", id: requestId, cancelled: true };
    } else if (typeof payload.confirmed === "boolean" || req.method === "confirm") {
      response = {
        type: "extension_ui_response",
        id: requestId,
        confirmed: Boolean(payload.confirmed),
      };
    } else {
      response = {
        type: "extension_ui_response",
        id: requestId,
        value: payload.value === undefined ? "" : String(payload.value),
      };
    }
    this.#writeRaw(response);
    this.pendingUiRequests.delete(requestId);
    this.onEvent({ type: "request_resolved", requestId });
    return { resolved: true, requestId };
  }

  async switchSession(sessionPath) {
    const res = await this.#sendCommand("switch_session", { sessionPath }, 20000);
    if (!res?.cancelled) {
      await this.#resetAfterSessionChange();
    }
    return res;
  }

  async newSession() {
    const res = await this.#sendCommand("new_session", {}, 20000);
    if (!res?.cancelled) {
      await this.#resetAfterSessionChange();
    }
    return res;
  }

  async getTree() {
    const res = await this.#sendCommand("get_tree", {}, 15000);
    const leafId = res?.leafId ?? null;
    const nodes = flattenPiTree(res?.tree, leafId);
    return { leafId, nodes };
  }

  async navigateTree(targetId, options = {}) {
    const id = typeof targetId === "string" ? targetId.trim() : "";
    if (!id) throw new Error("targetId is required");

    let editorText = null;
    try {
      const treeRes = await this.getTree();
      const targetNode = treeRes.nodes.find((n) => n.id === id);
      if (targetNode?.editorText) editorText = targetNode.editorText;
    } catch {
      // Proceed even if pre-lookup fails.
    }

    const payload = {
      targetId: id,
      summarize: Boolean(options?.summarize),
      ...(typeof options?.customInstructions === "string" && options.customInstructions
        ? { customInstructions: options.customInstructions }
        : {}),
      ...(typeof options?.label === "string" && options.label.trim()
        ? { label: options.label.trim() }
        : {}),
    };
    const promptRes = await this.#sendCommand(
      "prompt",
      { message: `/kelpie-navigate-tree ${JSON.stringify(payload)}` },
      options?.summarize ? 120000 : 20000
    );
    if (promptRes?.disposition !== "handled") {
      throw new Error(
        "Tree navigation extension (kelpie-tree.ts) is not loaded in this pi session; start a new session or run /reload."
      );
    }
    await this.#resetAfterSessionChange();
    const afterTree = await this.#sendCommand("get_tree", {}, 15000).catch(() => null);
    return {
      cancelled: false,
      leafId: afterTree?.leafId ?? null,
      editorText,
    };
  }

  async setSessionName(name) {
    const trimmed = String(name || "").trim();
    const res = await this.#sendCommand("set_session_name", { name: trimmed }, 10000);
    this.sessionName = trimmed || null;
    this.onEvent({ type: "state_update", sessionName: this.sessionName });
    return res;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.#rejectAllPending(new Error("Session closed"));
    if (this.detachStdout) {
      this.detachStdout();
      this.detachStdout = null;
    }

    const child = this.proc;
    await terminateChildProcess(child, this.exitPromise, () => this.exited, {
      gracefulTimeoutMs: 2000,
    });
  }

  #mediaCtx() {
    return buildMediaCtx(this.config, this.cwd);
  }

  async #sendUserCommand(type, payload, delivery, timeoutMs) {
    const text = payload.message;
    const media = extractMediaFromPromptImages(payload.images, this.#mediaCtx());
    const hasContent = Boolean(text) || media.length > 0;
    const isSkill = Boolean(parseSkillInvocation(text));
    const isQueuedDelivery = delivery === "steer" || delivery === "followUp";
    if (isQueuedDelivery) {
      const token = hasContent ? { text, delivery, media, deferred: isSkill } : null;
      if (token) this.queuedDeliveries.push(token);
      let res;
      try {
        res = await this.#sendCommand(type, payload, timeoutMs);
      } catch (err) {
        if (token) {
          const idx = this.queuedDeliveries.indexOf(token);
          if (idx !== -1) this.queuedDeliveries.splice(idx, 1);
        }
        throw err;
      }
      if (res?.disposition === "started" && token) {
        const idx = this.queuedDeliveries.indexOf(token);
        if (idx !== -1) {
          if (isSkill) {
            // Defer emit to message_start so pi's expanded <skill> block renders once.
            token.deferred = true;
          } else {
            this.queuedDeliveries.splice(idx, 1);
            this.onEvent({
              type: "user_message",
              messageId: `user-${this.msgIdPrefix}-${++this.messageSeq}`,
              text,
              ...(media.length > 0 ? { media } : {}),
              delivery,
            });
          }
        }
      }
      return res;
    }

    const token = hasContent ? { text, media, delivery, deferred: isSkill, ts: Date.now() } : null;
    // Register before sending so fast message_start events arriving before the response do not duplicate.
    if (token) this.pendingUserTexts.push(token);
    let res;
    try {
      res = await this.#sendCommand(type, payload, timeoutMs);
    } catch (err) {
      if (token) {
        const idx = this.pendingUserTexts.indexOf(token);
        if (idx !== -1) this.pendingUserTexts.splice(idx, 1);
      }
      throw err;
    }
    if (res?.disposition === "queued") {
      if (token) {
        const idx = this.pendingUserTexts.indexOf(token);
        if (idx !== -1) this.pendingUserTexts.splice(idx, 1);
        this.queuedDeliveries.push({ text, delivery, media, deferred: isSkill });
      }
      return res;
    }
    if (hasContent && !isSkill) {
      this.onEvent({
        type: "user_message",
        messageId: `user-${this.msgIdPrefix}-${++this.messageSeq}`,
        text,
        ...(media.length > 0 ? { media } : {}),
        delivery,
      });
    }
    return res;
  }

  #clearTransientState() {
    this.turnEpoch += 1;
    this.pendingUiRequests.clear();
    this.toolMeta.clear();
    this.pendingUserTexts = [];
    this.queuedDeliveries = [];
    this.currentAssistantId = null;
    this.firstOutputTokenMs = null;
    this.turnStartMs = null;
    this.streaming = false;
    this.baseTotals = zeroUsageTotals({ costUsd: 0 });
  }

  async #resetAfterSessionChange() {
    this.#clearTransientState();
    const [stateRes, statsRes, commandsRes, messagesRes] = await Promise.allSettled([
      this.#sendCommand("get_state", {}, 15000),
      this.#sendCommand("get_session_stats", {}, 15000),
      this.#sendCommand("get_commands", {}, 15000),
      this.#sendCommand("get_messages", {}, 15000),
    ]);

    const state = stateRes.status === "fulfilled" ? stateRes.value : null;
    if (state) {
      this.currentModel = normalizeModelRef(state.model);
      this.sessionName = state.sessionName ?? null;
      this.streaming = Boolean(state.isStreaming);
    }

    const usage =
      statsRes.status === "fulfilled" ? this.#applySessionStats(statsRes.value) : undefined;
    const commands =
      commandsRes.status === "fulfilled" && Array.isArray(commandsRes.value?.commands)
        ? commandsRes.value.commands.map(normalizeCommand).filter(Boolean)
        : [];
    const history =
      messagesRes.status === "fulfilled"
        ? normalizeHistory(messagesRes.value?.messages, this.#mediaCtx())
        : [];

    this.onEvent({
      type: "session_reset",
      nativeSessionId: state?.sessionId ?? null,
      sessionFile: state?.sessionFile ?? null,
      sessionName: state?.sessionName ?? null,
      model: this.currentModel,
      thinkingLevel: state?.thinkingLevel ?? null,
      commands,
      startupContext: discoverStartupContext({
        harness: "pi",
        cwd: this.cwd,
        piDir: this.config?.piDir,
        commands,
      }),
      usage,
      history,
    });
  }

  #sendCommand(type, payload = {}, timeoutMs = 20000) {
    if (this.closed || this.exited || !this.proc || this.proc.stdin.destroyed) {
      return Promise.reject(new Error(`Cannot send ${type}: pi RPC process is not running`));
    }
    const id = `cmd_${++this.commandSeq}_${crypto.randomBytes(3).toString("hex")}`;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pendingCommands.delete(id);
              reject(new Error(`RPC command timed out: ${type} (${timeoutMs}ms)`));
            }, timeoutMs)
          : null;
      if (timer && typeof timer.unref === "function") timer.unref();

      this.pendingCommands.set(id, { type, resolve, reject, timer });
      try {
        this.#writeRaw({ id, type, ...payload });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pendingCommands.delete(id);
        reject(err);
      }
    });
  }

  #writeRaw(record) {
    if (!this.proc || this.proc.stdin.destroyed) {
      throw new Error("pi RPC stdin is closed");
    }
    this.proc.stdin.write(`${JSON.stringify(record)}\n`);
  }

  #handleStdoutLine(line) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      return;
    }
    if (!record || typeof record !== "object") return;

    if (record.type === "response") {
      this.#handleResponse(record);
      return;
    }

    if (record.type === "extension_ui_request") {
      this.#handleExtensionUiRequest(record);
      return;
    }

    this.#handleSessionEvent(record);
  }

  #handleResponse(record) {
    const id = record.id;
    if (!id) {
      if (record.success === false) {
        this.onEvent({
          type: "error",
          source: "pi-rpc",
          message: record.error || `RPC command failed: ${record.command}`,
        });
      }
      return;
    }
    const pending = this.pendingCommands.get(id);
    if (!pending) return;
    this.pendingCommands.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    if (record.success === false) {
      pending.reject(new Error(record.error || `RPC command failed: ${record.command}`));
    } else {
      pending.resolve(record.data);
    }
  }

  #handleExtensionUiRequest(record) {
    const method = record.method;
    if (DIALOG_METHODS.has(method)) {
      this.pendingUiRequests.set(record.id, record);
      this.onEvent({
        type: "user_input_request",
        requestId: record.id,
        method,
        title: record.title || "",
        message: record.message || "",
        options: Array.isArray(record.options) ? record.options : undefined,
        placeholder: record.placeholder,
        prefill: record.prefill,
        timeout: record.timeout,
      });
      return;
    }

    if (method === "notify") {
      this.onEvent({
        type: "notice",
        level: record.notifyType || "info",
        message: record.message || "",
        source: "extension",
      });
    } else if (method === "setStatus" && record.statusKey) {
      this.onEvent({
        type: "ui_status",
        key: record.statusKey,
        text: record.statusText ?? null,
      });
    } else if (method === "setWidget" && record.widgetKey) {
      this.onEvent({
        type: "ui_widget",
        key: record.widgetKey,
        lines: Array.isArray(record.widgetLines) ? record.widgetLines : null,
        placement: record.widgetPlacement || "aboveEditor",
      });
    } else if (method === "setTitle") {
      this.onEvent({
        type: "ui_title",
        title: record.title || "",
      });
    } else if (method === "set_editor_text") {
      this.onEvent({
        type: "ui_editor_text",
        text: record.text || "",
      });
    }
  }

  #handleSessionEvent(record) {
    switch (record.type) {
      case "agent_start": {
        this.turnEpoch += 1;
        this.streaming = true;
        this.turnStartMs = performance.now();
        this.onEvent({ type: "turn_started" });
        break;
      }

      case "agent_settled": {
        this.turnEpoch += 1;
        const settledEpoch = this.turnEpoch;
        this.streaming = false;
        const turnDurationMs =
          this.turnStartMs !== null ? Math.round(performance.now() - this.turnStartMs) : null;
        this.turnStartMs = null;
        this.currentAssistantId = null;
        this.firstOutputTokenMs = null;
        this.pendingUserTexts = [];
        if (record.aborted || this.queuedDeliveries.length > 0) {
          this.queuedDeliveries = [];
          this.onEvent({ type: "queue_update", steering: [], followUp: [] });
        }
        this.onEvent({
          type: "turn_completed",
          aborted: Boolean(record.aborted),
          usage: turnDurationMs !== null ? { turnDurationMs } : undefined,
        });
        void this.#refreshStatsQuietly(settledEpoch);
        break;
      }

      case "message_start": {
        const msg = record.message;
        if (!msg) break;
        if (msg.role === "assistant") {
          this.currentAssistantId = `asst-${this.msgIdPrefix}-${++this.messageSeq}`;
          this.firstOutputTokenMs = null;
          this.onEvent({
            type: "message_start",
            role: "assistant",
            messageId: this.currentAssistantId,
            model: msg.model || this.currentModel?.id || null,
          });
        } else if (msg.role === "user") {
          const now = Date.now();
          if (this.pendingUserTexts.length > 0) {
            this.pendingUserTexts = this.pendingUserTexts.filter(
              (entry) => now - (entry.ts || 0) <= PENDING_USER_TTL_MS
            );
          }
          const text = extractContentText(msg.content);
          const msgMedia = extractMediaFromContent(msg.content, this.#mediaCtx());
          const idx = this.pendingUserTexts.findIndex((entry) => pendingUserMatchesText(entry.text, text));
          if (idx !== -1) {
            const [pending] = this.pendingUserTexts.splice(idx, 1);
            if (pending.deferred) {
              const media = pending.media?.length ? pending.media : msgMedia;
              this.onEvent({
                type: "user_message",
                messageId: `user-${this.msgIdPrefix}-${++this.messageSeq}`,
                text,
                ...(media.length > 0 ? { media } : {}),
                ...(pending.delivery ? { delivery: pending.delivery } : {}),
              });
            }
          } else {
            const qIdx = this.queuedDeliveries.findIndex((entry) => pendingUserMatchesText(entry.text, text));
            if (qIdx !== -1) {
              const [queued] = this.queuedDeliveries.splice(qIdx, 1);
              const media = queued.media?.length ? queued.media : msgMedia;
              this.onEvent({
                type: "user_message",
                messageId: `user-${this.msgIdPrefix}-${++this.messageSeq}`,
                text,
                ...(media.length > 0 ? { media } : {}),
                delivery: queued.delivery,
              });
            } else {
              this.onEvent({
                type: "message_start",
                role: "user",
                messageId: `user-${this.msgIdPrefix}-${++this.messageSeq}`,
                text,
                ...(msgMedia.length > 0 ? { media: msgMedia } : {}),
              });
            }
          }
        }
        break;
      }

      case "message_update": {
        const sub = record.assistantMessageEvent;
        if (
          sub &&
          (sub.type === "text_delta" || sub.type === "thinking_delta") &&
          typeof sub.delta === "string" &&
          sub.delta.length > 0 &&
          this.firstOutputTokenMs === null
        ) {
          this.firstOutputTokenMs = performance.now();
        }
        if (record.usage) {
          if (Number.isFinite(record.usage.output) && record.usage.output > 0 && this.firstOutputTokenMs === null) {
            this.firstOutputTokenMs = performance.now();
          }
          const liveUsage = this.#buildLiveUsage(record.usage);
          this.onEvent({ type: "usage_update", usage: liveUsage });
        }
        if (!sub || typeof sub !== "object") break;
        if (!this.currentAssistantId) {
          this.currentAssistantId = `asst-${this.msgIdPrefix}-${++this.messageSeq}`;
        }
        if (sub.type === "text_delta" && typeof sub.delta === "string") {
          this.onEvent({
            type: "text_delta",
            messageId: this.currentAssistantId,
            contentIndex: Number.isInteger(sub.contentIndex) ? sub.contentIndex : 0,
            delta: sub.delta,
          });
        } else if (sub.type === "thinking_delta" && typeof sub.delta === "string") {
          this.onEvent({
            type: "thinking_delta",
            messageId: this.currentAssistantId,
            contentIndex: Number.isInteger(sub.contentIndex) ? sub.contentIndex : 0,
            delta: sub.delta,
          });
        } else if (sub.type === "error" && sub.error) {
          this.onEvent({
            type: "error",
            source: "model",
            message: sub.error.errorMessage || String(sub.reason || "Stream error"),
          });
        }
        break;
      }

      case "message_end": {
        const msg = record.message;
        if (!msg) break;
        if (msg.role === "assistant") {
          const messageId = this.currentAssistantId || `asst-${this.msgIdPrefix}-${++this.messageSeq}`;
          let usagePatch;
          if (msg.usage) {
            usagePatch = this.#buildLiveUsage(msg.usage);
            this.#commitUsage(msg.usage);
          }
          const blocks = extractAssistantBlocks(msg.content, this.#mediaCtx());
          const text = extractContentText(msg.content);
          const thinking = extractThinkingText(msg.content);
          const media = blocks.filter((b) => b.media).map((b) => b.media);
          this.onEvent({
            type: "message_end",
            role: "assistant",
            messageId,
            blocks,
            text,
            thinking,
            ...(media.length > 0 ? { media } : {}),
            stopReason: msg.stopReason ?? null,
            errorMessage: msg.errorMessage,
            usage: usagePatch,
          });
          if (msg.stopReason === "error" && msg.errorMessage) {
            this.onEvent({
              type: "error",
              source: "model",
              message: msg.errorMessage,
            });
          }
          this.currentAssistantId = null;
          this.firstOutputTokenMs = null;
          this.lastAssistantUsage = null;
        }
        break;
      }

      case "tool_execution_start": {
        const toolCallId = record.toolCallId;
        const toolName = record.toolName || "tool";
        const args = record.args ?? {};
        const filePath = extractFilePath(toolName, args);
        const media = extractMediaForToolRead({
          toolName,
          filePath,
          args,
          isError: false,
          mediaCtx: this.#mediaCtx(),
        });
        this.toolMeta.set(toolCallId, {
          startMs: performance.now(),
          toolName,
          args,
          filePath,
          media,
        });
        this.onEvent({
          type: "tool_start",
          toolCallId,
          toolName,
          args,
          filePath,
          ...(media.length > 0 ? { media } : {}),
        });
        break;
      }

      case "tool_execution_update": {
        const toolCallId = record.toolCallId;
        const mediaCtx = this.#mediaCtx();
        const meta = this.toolMeta.get(toolCallId);
        const toolName = record.toolName || meta?.toolName || "tool";
        const args = record.args ?? meta?.args;
        const filePath = meta?.filePath ?? extractFilePath(toolName, args);
        const partialOutput = extractContentText(record.partialResult?.content);
        const media = mergeMediaLists(
          meta?.media,
          mergeMediaLists(
            extractMediaFromContent(record.partialResult?.content, mediaCtx),
            extractMediaForToolRead({ toolName, filePath, args, isError: false, mediaCtx })
          )
        );
        if (meta) meta.media = media;
        const diffs = extractDiffs(record.partialResult?.details, filePath);
        this.onEvent({
          type: "tool_update",
          toolCallId,
          toolName,
          args,
          partialOutput,
          ...(media.length > 0 ? { media } : {}),
          diffs: diffs.length > 0 ? diffs : undefined,
          filePath,
        });
        break;
      }

      case "tool_execution_end": {
        const toolCallId = record.toolCallId;
        const mediaCtx = this.#mediaCtx();
        const meta = this.toolMeta.get(toolCallId);
        this.toolMeta.delete(toolCallId);
        const toolName = record.toolName || meta?.toolName || "tool";
        const args = meta?.args;
        const filePath = meta?.filePath ?? extractFilePath(toolName, args);
        const output = extractContentText(record.result?.content);
        const isError = Boolean(record.isError);
        const media = mergeMediaLists(
          meta?.media,
          mergeMediaLists(
            extractMediaFromContent(record.result?.content, mediaCtx),
            extractMediaForToolRead({ toolName, filePath, args, isError, mediaCtx })
          )
        );
        const diffs = extractDiffs(record.result?.details, filePath);
        const durationMs = Number.isFinite(record.durationMs)
          ? Math.round(record.durationMs)
          : meta
            ? Math.round(performance.now() - meta.startMs)
            : null;

        if (!isError && FILE_MUTATION_TOOLS.has(toolName) && filePath && this.onFileEdited) {
          this.onFileEdited({ path: filePath, cwd: this.cwd });
        }

        this.onEvent({
          type: isError ? "tool_error" : "tool_done",
          toolCallId,
          toolName,
          args,
          output,
          ...(media.length > 0 ? { media } : {}),
          diffs,
          durationMs,
          filePath,
        });
        break;
      }

      case "queue_update": {
        this.onEvent({
          type: "queue_update",
          steering: Array.isArray(record.steering) ? record.steering : [],
          followUp: Array.isArray(record.followUp) ? record.followUp : [],
        });
        break;
      }

      case "thinking_level_changed": {
        this.onEvent({
          type: "state_update",
          thinkingLevel: record.level,
        });
        break;
      }

      case "session_info_changed": {
        this.sessionName = record.name ?? null;
        this.onEvent({
          type: "state_update",
          sessionName: this.sessionName,
        });
        break;
      }

      case "compaction_start": {
        this.onEvent({
          type: "state_update",
          compacting: true,
        });
        this.onEvent({
          type: "notice",
          level: "info",
          source: "compaction",
          message: `Compacting context (${record.reason || "auto"})...`,
        });
        break;
      }

      case "compaction_end": {
        this.onEvent({
          type: "state_update",
          compacting: false,
        });
        if (record.errorMessage) {
          this.onEvent({
            type: "error",
            source: "compaction",
            message: record.errorMessage,
          });
        }
        break;
      }

      case "auto_retry_start": {
        this.onEvent({
          type: "notice",
          level: "warning",
          source: "retry",
          message: `Retry ${record.attempt}/${record.maxAttempts}: ${record.errorMessage || "retrying"}`,
        });
        break;
      }

      case "auto_retry_end": {
        if (!record.success && record.finalError) {
          this.onEvent({
            type: "error",
            source: "retry",
            message: record.finalError,
          });
        }
        break;
      }

      case "extension_error": {
        this.onEvent({
          type: "error",
          source: "extension",
          message: record.error || "Extension error",
        });
        break;
      }

      default:
        break;
    }
  }

  #buildLiveUsage(msgUsage) {
    const input = Number.isFinite(msgUsage.input) ? msgUsage.input : 0;
    const output = Number.isFinite(msgUsage.output) ? msgUsage.output : 0;
    const cacheRead = Number.isFinite(msgUsage.cacheRead) ? msgUsage.cacheRead : 0;
    const cacheWrite = Number.isFinite(msgUsage.cacheWrite) ? msgUsage.cacheWrite : 0;
    const messageTokens = input + output + cacheRead + cacheWrite;
    const total = Number.isFinite(msgUsage.totalTokens) ? msgUsage.totalTokens : messageTokens;
    const cost = Number.isFinite(msgUsage.cost?.total) ? msgUsage.cost.total : 0;

    const totalInput = this.baseTotals.inputTokens + input;
    const totalOutput = this.baseTotals.outputTokens + output;
    const totalCacheRead = this.baseTotals.cacheReadTokens + cacheRead;
    const totalCacheWrite = this.baseTotals.cacheWriteTokens + cacheWrite;
    const totalTokens = this.baseTotals.totalTokens + total;
    const totalCost = this.baseTotals.costUsd + cost;

    const contextWindow = this.currentModel?.contextWindow ?? null;
    const patch = {
      inputTokens: totalInput,
      outputTokens: totalOutput,
      cacheReadTokens: totalCacheRead,
      cacheWriteTokens: totalCacheWrite,
      totalTokens,
      cacheHitRate: computeCacheHitRate(totalInput, totalCacheRead, totalCacheWrite),
      costUsd: totalCost,
      contextWindow,
    };

    if (Number.isFinite(msgUsage.reasoning)) {
      patch.reasoningTokens = msgUsage.reasoning;
    }

    if (messageTokens > 0) {
      patch.contextTokens = messageTokens;
      const pct = computeContextPercent(messageTokens, contextWindow);
      if (pct !== null) patch.contextPercent = pct;
    }

    if (this.firstOutputTokenMs !== null && output > 0) {
      const elapsedSec = (performance.now() - this.firstOutputTokenMs) / 1000;
      if (elapsedSec > 0.05) {
        patch.tps = Math.round((output / elapsedSec) * 10) / 10;
      }
    }

    return patch;
  }

  #commitUsage(msgUsage) {
    const input = Number.isFinite(msgUsage.input) ? msgUsage.input : 0;
    const output = Number.isFinite(msgUsage.output) ? msgUsage.output : 0;
    const cacheRead = Number.isFinite(msgUsage.cacheRead) ? msgUsage.cacheRead : 0;
    const cacheWrite = Number.isFinite(msgUsage.cacheWrite) ? msgUsage.cacheWrite : 0;
    const total = Number.isFinite(msgUsage.totalTokens)
      ? msgUsage.totalTokens
      : input + output + cacheRead + cacheWrite;
    const cost = Number.isFinite(msgUsage.cost?.total) ? msgUsage.cost.total : 0;

    this.baseTotals = {
      inputTokens: this.baseTotals.inputTokens + input,
      outputTokens: this.baseTotals.outputTokens + output,
      cacheReadTokens: this.baseTotals.cacheReadTokens + cacheRead,
      cacheWriteTokens: this.baseTotals.cacheWriteTokens + cacheWrite,
      totalTokens: this.baseTotals.totalTokens + total,
      costUsd: this.baseTotals.costUsd + cost,
    };
  }

  #applySessionStats(stats) {
    if (!stats || typeof stats !== "object") return undefined;
    const tokens = stats.tokens ?? {};
    const inputTokens = Number.isFinite(tokens.input) ? tokens.input : 0;
    const outputTokens = Number.isFinite(tokens.output) ? tokens.output : 0;
    const cacheReadTokens = Number.isFinite(tokens.cacheRead) ? tokens.cacheRead : 0;
    const cacheWriteTokens = Number.isFinite(tokens.cacheWrite) ? tokens.cacheWrite : 0;
    const totalTokens = Number.isFinite(tokens.total)
      ? tokens.total
      : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
    const costUsd = Number.isFinite(stats.cost) ? stats.cost : null;

    this.baseTotals = {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      costUsd: costUsd ?? 0,
    };

    const ctx = stats.contextUsage;
    const contextWindow = Number.isFinite(ctx?.contextWindow)
      ? ctx.contextWindow
      : (this.currentModel?.contextWindow ?? null);
    const contextTokens = Number.isFinite(ctx?.tokens) ? ctx.tokens : null;
    const contextPercent = Number.isFinite(ctx?.percent)
      ? ctx.percent
      : computeContextPercent(contextTokens, contextWindow);

    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      cacheHitRate: computeCacheHitRate(inputTokens, cacheReadTokens, cacheWriteTokens),
      costUsd,
      contextTokens,
      contextWindow,
      contextPercent,
    };
  }

  async #refreshStatsQuietly(expectedEpoch) {
    if (this.closed || this.exited) return;
    try {
      const stats = await this.#sendCommand("get_session_stats", {}, 10000);
      if (this.closed || this.exited || this.streaming || this.turnEpoch !== expectedEpoch) {
        return;
      }
      const usage = this.#applySessionStats(stats);
      if (usage) {
        this.onEvent({ type: "usage_update", usage });
      }
    } catch {
      // Non-fatal: ignore transient stats refresh failure during shutdown.
    }
  }

  #rejectAllPending(err) {
    for (const pending of this.pendingCommands.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingCommands.clear();
  }
}
