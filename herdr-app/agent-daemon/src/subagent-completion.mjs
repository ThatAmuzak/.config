export const DEFAULT_AUTO_CLOSE_QUIET_MS = 1000;

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "sh",
  "zsh",
  "shell",
  "powershell",
  "pwsh",
  "cmd",
  "terminal",
  "exec",
  "exec_command",
  "execute_command",
  "run_command",
  "run_shell_command",
  "commandexecution",
  "command_execution",
  "local_shell",
]);

const ABORT_STOP_REASONS = new Set(["aborted", "cancelled", "canceled", "interrupted"]);
const ERROR_STOP_REASONS = new Set([
  "error",
  "failed",
  "max_tokens",
  "length",
  "refusal",
  "content_filter",
  "rate_limit",
  "quota_exceeded",
]);

const BLOCKED_PREFIX_RE =
  /^\s*(?:(?:\[\s*)?(?:blocked|question|need[_\s-]*input|waiting[_\s-]*(?:for[_\s-]*)?input|clarification(?:[_\s-]*needed)?)(?:\s*\])?\s*(?:[:\-—]|$)|status\s*:\s*blocked\b)/i;
const BLOCKED_LINE_RE = /(?:^|\r?\n)\s*(?:\[\s*blocked\s*\]|blocked\s*:)/i;
const TRAILING_QUESTION_RE = /\?\s*["'`)\]]*\s*$/;

const HC_MSG_BIN_RE = /(?:^|[\\/])hc-msg(?:\.(?:mjs|js|ps1|cmd|bat|exe))?$/i;
const HC_BIN_RE = /(?:^|[\\/])hc(?:\.(?:exe|cmd|bat|ps1))?$/i;
const NODE_BIN_RE = /(?:^|[\\/])node(?:\.exe)?$/i;
const SHELL_WRAPPER_BIN_RE = /(?:^|[\\/])(?:pwsh|powershell|cmd|bash|sh|zsh)(?:\.exe)?$/i;
const ENV_ASSIGN_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=.*|\$env:[A-Za-z_][A-Za-z0-9_]*=.*)$/;

function toTimestamp(value, fallback) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return fallback;
}

function normalizeQuietMs(quietMs, fallback = DEFAULT_AUTO_CLOSE_QUIET_MS) {
  if (typeof quietMs === "number" && Number.isFinite(quietMs) && quietMs >= 0) {
    return Math.floor(quietMs);
  }
  return fallback;
}

function trimString(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function isBlockedReportText(text) {
  const clean = trimString(text);
  if (!clean) return false;
  if (BLOCKED_PREFIX_RE.test(clean)) return true;
  if (BLOCKED_LINE_RE.test(clean)) return true;
  if (TRAILING_QUESTION_RE.test(clean)) return true;
  return false;
}

export function isShellToolName(toolName) {
  const clean = trimString(toolName).toLowerCase();
  if (!clean) return false;
  if (SHELL_TOOL_NAMES.has(clean)) return true;
  return clean.endsWith(":bash") || clean.endsWith("_shell") || clean.endsWith("_command");
}

function splitShellSegments(command) {
  const segments = [];
  let cur = "";
  let quote = null;
  let escaped = false;

  const push = () => {
    const trimmed = cur.trim();
    if (trimmed) segments.push(trimmed);
    cur = "";
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === "\\" || ch === "`") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === ";") {
      push();
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      push();
      i += 1;
      continue;
    }
    if (ch === "|") {
      push();
      if (command[i + 1] === "|") i += 1;
      continue;
    }
    cur += ch;
  }
  push();
  return segments;
}

function tokenizeShellSegment(segment) {
  const tokens = [];
  let cur = "";
  let quote = null;
  let escaped = false;
  let hasToken = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        cur += ch;
        hasToken = true;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" || ch === "`") {
        const next = segment[i + 1];
        if (next === '"' || next === "\\" || next === "`" || next === "$") {
          escaped = true;
        } else {
          cur += ch;
        }
        hasToken = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
        hasToken = true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

function parseHcMsgTokens(args) {
  const positionals = [];
  let from = null;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok === "-h" || tok === "--help") return null;
    if (tok === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (tok === "--from") {
      if (i + 1 < args.length) {
        from = args[i + 1];
        i += 1;
      }
      continue;
    }
    if (tok.startsWith("--from=")) {
      from = tok.slice("--from=".length);
      continue;
    }
    if (
      tok === "--steer" ||
      tok === "--follow-up" ||
      tok === "--followup" ||
      tok === "--next-turn" ||
      tok === "--json"
    ) {
      continue;
    }
    if (tok.startsWith("-")) continue;
    positionals.push(tok);
  }
  if (positionals.length < 2) return null;
  const target = trimString(positionals[0]);
  const text = positionals.slice(1).join(" ").trim();
  if (!target || !text) return null;
  return { command: "hc-msg", target, text, from };
}

function parseHcSendTokens(args) {
  if (args.length < 3) return null;
  let subIdx = 0;
  while (subIdx < args.length && args[subIdx].startsWith("-")) {
    if (args[subIdx] === "-h" || args[subIdx] === "--help") return null;
    subIdx += 1;
  }
  if (args[subIdx]?.toLowerCase() !== "send") return null;

  const rest = args.slice(subIdx + 1);
  const positionals = [];
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (tok === "-h" || tok === "--help") return null;
    if (tok === "--") {
      positionals.push(...rest.slice(i + 1));
      break;
    }
    if (tok.startsWith("-")) continue;
    positionals.push(tok);
  }
  if (positionals.length < 2) return null;
  const target = trimString(positionals[0]);
  const text = positionals.slice(1).join(" ").trim();
  if (!target || !text) return null;
  return { command: "hc send", target, text, from: null };
}

function inspectTokensForOutboundReport(tokens, depth = 0) {
  if (!Array.isArray(tokens) || tokens.length === 0 || depth > 3) return null;

  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (t === "&" || t === "." || t === "env" || ENV_ASSIGN_RE.test(t)) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return null;

  const bin = tokens[idx];
  const rest = tokens.slice(idx + 1);

  if (HC_MSG_BIN_RE.test(bin)) {
    return parseHcMsgTokens(rest);
  }
  if (HC_BIN_RE.test(bin)) {
    return parseHcSendTokens(rest);
  }
  if (NODE_BIN_RE.test(bin) && rest.length >= 1) {
    let scriptIdx = 0;
    while (scriptIdx < rest.length && rest[scriptIdx].startsWith("-")) {
      scriptIdx += 1;
    }
    if (scriptIdx < rest.length && HC_MSG_BIN_RE.test(rest[scriptIdx])) {
      return parseHcMsgTokens(rest.slice(scriptIdx + 1));
    }
  }
  if (SHELL_WRAPPER_BIN_RE.test(bin) && rest.length >= 2) {
    for (let i = 0; i < rest.length - 1; i += 1) {
      const flag = rest[i].toLowerCase();
      if (flag === "-c" || flag === "/c" || flag === "-command") {
        const inner = rest.slice(i + 1).join(" ");
        return inspectOutboundReportCommand(inner, depth + 1);
      }
    }
  }

  return null;
}

export function inspectOutboundReportCommand(command, depth = 0) {
  if (depth > 3) return null;
  if (Array.isArray(command)) {
    const joined = command.map((c) => String(c ?? "")).join(" ");
    const direct = inspectTokensForOutboundReport(command.map((c) => String(c ?? "")), depth);
    if (direct) return direct;
    return inspectOutboundReportCommand(joined, depth + 1);
  }
  if (typeof command !== "string" || !command.trim()) return null;

  let match = null;
  const segments = splitShellSegments(command);
  for (const seg of segments) {
    const tokens = tokenizeShellSegment(seg);
    const parsed = inspectTokensForOutboundReport(tokens, depth);
    if (parsed) match = parsed;
  }
  return match;
}

function extractCommandFromArgs(args) {
  if (!args || typeof args !== "object") return null;
  for (const key of ["command", "CommandLine", "cmd", "script", "input"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val;
    if (Array.isArray(val) && val.length > 0) return val;
  }
  return null;
}

function extractAssistantTextFromEvent(event) {
  if (typeof event?.text === "string" && event.text.trim()) {
    return event.text.trim();
  }
  if (Array.isArray(event?.blocks)) {
    const joined = event.blocks
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("")
      .trim();
    if (joined) return joined;
  }
  return "";
}

function isAbortStopReason(stopReason) {
  return ABORT_STOP_REASONS.has(trimString(stopReason).toLowerCase());
}

function isErrorStopReason(stopReason) {
  return ERROR_STOP_REASONS.has(trimString(stopReason).toLowerCase());
}

function createInitialState(quietMs, sessionId) {
  return {
    sessionId: trimString(sessionId) || null,
    quietMs: normalizeQuietMs(quietMs, DEFAULT_AUTO_CLOSE_QUIET_MS),
    sessionStatus: "starting",
    turnIndex: 0,
    inTurn: false,
    awaitingNewTurn: false,
    turnStartedAt: null,
    turnCompletedAt: null,
    turnOutcome: "idle",
    reportSent: false,
    reportSentAt: null,
    reportSource: null,
    reportTarget: null,
    reportBlocked: false,
    hasFinalAssistantResponse: false,
    finalAssistantTextAt: null,
    currentAssistantTextAfterReport: "",
    lastActivityAt: null,
    sawErrorInTurn: false,
    sawAbortedInTurn: false,
    hasQueuedMessages: false,
    pendingRequestIds: new Set(),
    runningTools: new Map(),
  };
}

function resetForNewTurn(state, ts, incrementTurn = true) {
  if (incrementTurn) state.turnIndex += 1;
  state.inTurn = true;
  state.awaitingNewTurn = false;
  state.sessionStatus = "working";
  state.turnStartedAt = ts;
  state.turnCompletedAt = null;
  state.turnOutcome = "running";
  state.reportSent = false;
  state.reportSentAt = null;
  state.reportSource = null;
  state.reportTarget = null;
  state.reportBlocked = false;
  state.hasFinalAssistantResponse = false;
  state.finalAssistantTextAt = null;
  state.currentAssistantTextAfterReport = "";
  state.lastActivityAt = ts;
  state.sawErrorInTurn = false;
  state.sawAbortedInTurn = false;
  state.runningTools.clear();
}

function touchActivity(state, ts) {
  if (state.lastActivityAt === null || ts >= state.lastActivityAt) {
    state.lastActivityAt = ts;
  }
}

function computeSnapshot(state, nowTs) {
  const quietMs = normalizeQuietMs(state.quietMs, DEFAULT_AUTO_CLOSE_QUIET_MS);
  const now = toTimestamp(nowTs, Date.now());
  const pendingRequests = state.pendingRequestIds.size;
  const runningTools = state.runningTools.size;

  const turnCompletedNormally =
    !state.inTurn &&
    !state.awaitingNewTurn &&
    state.turnOutcome === "completed" &&
    state.turnCompletedAt !== null &&
    !state.sawAbortedInTurn &&
    !state.sawErrorInTurn;

  let reason = "idle";
  let uiState = "idle";
  let readyForAutoClose = false;

  if (state.sessionStatus === "closed") {
    reason = "session_closed";
    uiState = "idle";
  } else if (state.sessionStatus === "error" || state.turnOutcome === "error" || state.sawErrorInTurn) {
    reason = "turn_error";
    uiState = "error";
  } else if (state.turnOutcome === "aborted" || state.sawAbortedInTurn) {
    reason = "turn_aborted";
    uiState = "aborted";
  } else if (pendingRequests > 0 || state.sessionStatus === "blocked") {
    reason = "pending_request";
    uiState = "blocked";
  } else if (state.inTurn || state.awaitingNewTurn || state.sessionStatus === "working" || runningTools > 0) {
    reason = "in_progress";
    uiState = "working";
  } else if (state.hasQueuedMessages) {
    reason = "queued_messages";
    uiState = "working";
  } else if (state.turnIndex === 0 || state.sessionStatus === "starting") {
    reason = "no_completed_turn";
    uiState = "idle";
  } else if (!state.reportSent) {
    reason = "no_outbound_report";
    uiState = "idle";
  } else if (state.reportBlocked) {
    reason = "blocked_report";
    uiState = "blocked";
  } else if (!state.hasFinalAssistantResponse) {
    reason = "no_final_response";
    uiState = "idle";
  } else if (!turnCompletedNormally || state.sessionStatus !== "idle") {
    reason = "turn_not_completed_normally";
    uiState = "idle";
  } else {
    readyForAutoClose = true;
  }

  let quietSince = null;
  let autoCloseAfterAt = null;
  let autoCloseEligible = false;

  if (readyForAutoClose) {
    quietSince = Math.max(
      state.turnCompletedAt ?? 0,
      state.finalAssistantTextAt ?? 0,
      state.reportSentAt ?? 0,
      state.lastActivityAt ?? 0
    );
    autoCloseAfterAt = quietSince + quietMs;
    if (now >= autoCloseAfterAt) {
      autoCloseEligible = true;
      reason = "eligible";
      uiState = "eligible";
    } else {
      reason = "quiet_window_pending";
      uiState = "awaiting_quiet";
    }
  }

  return {
    turnIndex: state.turnIndex,
    state: uiState,
    reportSent: state.reportSent,
    reportSentAt: state.reportSentAt,
    reportSource: state.reportSource,
    reportTarget: state.reportTarget,
    reportBlocked: state.reportBlocked,
    hasFinalAssistantResponse: state.hasFinalAssistantResponse,
    finalAssistantTextAt: state.finalAssistantTextAt,
    turnCompletedNormally,
    turnCompletedAt: state.turnCompletedAt,
    lastActivityAt: state.lastActivityAt,
    quietSince,
    quietMs,
    autoCloseAfterAt,
    readyForAutoClose,
    autoCloseEligible,
    reason,
  };
}

export function recordOutboundReport(tracker, info = {}, nowOverride = null) {
  const state = tracker?._state;
  if (!state) return false;

  const opts = typeof info === "string" ? { text: info } : info || {};
  const target = trimString(opts.target);
  if (state.sessionId && target && target === state.sessionId) {
    return false;
  }

  const ts = toTimestamp(opts.ts ?? nowOverride, tracker._now());
  const source = trimString(opts.via || opts.source) || "daemon_message";
  const text = typeof opts.text === "string" ? opts.text : "";
  const explicitBlocked =
    opts.blocked === true ||
    trimString(opts.kind).toLowerCase() === "blocked" ||
    trimString(opts.kind).toLowerCase() === "question";
  const blocked = explicitBlocked || isBlockedReportText(text);

  // If a report arrives outside an active turn (rare), only count it if the session is actively in a turn
  // or just started; never retroactively turn an old idle/aborted/errored turn into eligible.
  if (!state.inTurn && state.turnOutcome !== "running") {
    touchActivity(state, ts);
    return false;
  }

  state.reportSent = true;
  state.reportSentAt = state.reportSentAt !== null ? Math.max(state.reportSentAt, ts) : ts;
  state.reportSource = source;
  state.reportTarget = target || state.reportTarget;
  state.reportBlocked = blocked;
  // Final assistant response MUST come after the outbound report.
  state.hasFinalAssistantResponse = false;
  state.finalAssistantTextAt = null;
  state.currentAssistantTextAfterReport = "";
  touchActivity(state, ts);
  return true;
}

export function recordEvent(tracker, event, nowOverride = null) {
  const state = tracker?._state;
  if (!state || !event || typeof event !== "object") return;
  if (event._restoring === true) return;

  const ts = toTimestamp(event.ts ?? nowOverride, tracker._now());
  const type = event.type;

  switch (type) {
    case "session_ready": {
      if (event.replace === true) {
        const fresh = createInitialState(state.quietMs, state.sessionId);
        Object.assign(state, fresh);
      }
      state.sessionStatus = state.pendingRequestIds.size > 0 ? "blocked" : "idle";
      break;
    }

    case "session_reset": {
      const fresh = createInitialState(state.quietMs, state.sessionId);
      fresh.sessionStatus = "idle";
      Object.assign(state, fresh);
      break;
    }

    case "session_closed": {
      state.sessionStatus = "closed";
      state.inTurn = false;
      state.awaitingNewTurn = false;
      state.pendingRequestIds.clear();
      state.runningTools.clear();
      state.hasQueuedMessages = false;
      break;
    }

    case "state_update": {
      if (typeof event.status === "string" && event.status) {
        state.sessionStatus = event.status;
        if (event.status === "error") {
          state.sawErrorInTurn = true;
          state.hasFinalAssistantResponse = false;
          if (!state.inTurn) state.turnOutcome = "error";
        } else if (event.status === "working") {
          touchActivity(state, ts);
        }
      }
      if (event.streaming === true) {
        touchActivity(state, ts);
      }
      break;
    }

    case "queue_update": {
      const steeringLen = Array.isArray(event.steering) ? event.steering.length : 0;
      const followUpLen = Array.isArray(event.followUp) ? event.followUp.length : 0;
      state.hasQueuedMessages = steeringLen > 0 || followUpLen > 0;
      break;
    }

    case "user_message": {
      // A new user/parent message immediately invalidates any prior turn's auto-close readiness
      // even before turn_started arrives.
      if (!state.inTurn) {
        state.awaitingNewTurn = true;
        state.hasFinalAssistantResponse = false;
        state.turnCompletedAt = null;
      }
      touchActivity(state, ts);
      break;
    }

    case "turn_started": {
      resetForNewTurn(state, ts, true);
      break;
    }

    case "turn_aborted": {
      state.sawAbortedInTurn = true;
      state.hasFinalAssistantResponse = false;
      state.currentAssistantTextAfterReport = "";
      if (!state.inTurn) {
        state.turnOutcome = "aborted";
      }
      touchActivity(state, ts);
      break;
    }

    case "message_start": {
      if (event.role === "assistant") {
        state.currentAssistantTextAfterReport = "";
        touchActivity(state, ts);
      } else if (event.role === "user") {
        if (!state.inTurn) {
          state.awaitingNewTurn = true;
          state.hasFinalAssistantResponse = false;
        }
        touchActivity(state, ts);
      }
      break;
    }

    case "text_delta": {
      const delta = typeof event.delta === "string" ? event.delta : "";
      if (delta.length > 0) {
        touchActivity(state, ts);
        if (state.inTurn && state.reportSent && state.runningTools.size === 0) {
          state.currentAssistantTextAfterReport += delta;
        }
      }
      break;
    }

    case "thinking_delta": {
      if (typeof event.delta === "string" && event.delta.length > 0) {
        touchActivity(state, ts);
      }
      break;
    }

    case "message_end": {
      if (event.role !== "assistant") break;
      touchActivity(state, ts);

      const stopReason = event.stopReason;
      if (isAbortStopReason(stopReason)) {
        state.sawAbortedInTurn = true;
        state.hasFinalAssistantResponse = false;
        state.currentAssistantTextAfterReport = "";
        break;
      }
      if (isErrorStopReason(stopReason) || trimString(event.errorMessage)) {
        state.sawErrorInTurn = true;
        state.hasFinalAssistantResponse = false;
        state.currentAssistantTextAfterReport = "";
        break;
      }

      const finalText =
        extractAssistantTextFromEvent(event) || trimString(state.currentAssistantTextAfterReport);
      if (
        state.inTurn &&
        state.reportSent &&
        state.runningTools.size === 0 &&
        !state.sawErrorInTurn &&
        !state.sawAbortedInTurn &&
        finalText.length > 0
      ) {
        state.hasFinalAssistantResponse = true;
        state.finalAssistantTextAt = ts;
      }
      state.currentAssistantTextAfterReport = "";
      break;
    }

    case "tool_start": {
      const toolId = trimString(event.toolCallId) || `tool-${ts}-${state.runningTools.size}`;
      state.runningTools.set(toolId, {
        toolName: trimString(event.toolName),
        args: event.args ?? null,
        startedAt: ts,
      });
      // Any tool call after prior text means that prior text was NOT the final assistant response.
      state.hasFinalAssistantResponse = false;
      state.finalAssistantTextAt = null;
      state.currentAssistantTextAfterReport = "";
      touchActivity(state, ts);
      break;
    }

    case "tool_update": {
      const toolId = trimString(event.toolCallId);
      if (toolId && state.runningTools.has(toolId)) {
        const prev = state.runningTools.get(toolId);
        if (event.toolName) prev.toolName = trimString(event.toolName);
        if (event.args !== undefined) prev.args = event.args;
      }
      touchActivity(state, ts);
      break;
    }

    case "tool_error": {
      const toolId = trimString(event.toolCallId);
      if (toolId) state.runningTools.delete(toolId);
      touchActivity(state, ts);
      break;
    }

    case "tool_done": {
      const toolId = trimString(event.toolCallId);
      const tracked = toolId ? state.runningTools.get(toolId) : null;
      if (toolId) state.runningTools.delete(toolId);
      touchActivity(state, ts);

      const exitCode = event.exitCode;
      const failedExit = Number.isInteger(exitCode) && exitCode !== 0;
      if (!state.inTurn || failedExit) break;

      const toolName = trimString(event.toolName) || tracked?.toolName || "";
      const args = event.args !== undefined ? event.args : tracked?.args;
      if (!isShellToolName(toolName)) break;

      const command = extractCommandFromArgs(args);
      const parsed = inspectOutboundReportCommand(command);
      if (!parsed) break;
      if (state.sessionId && parsed.target === state.sessionId) break;

      // If daemon_message / report_sent already recorded this exact tool's outbound report
      // while the tool was running, preserve its authoritative metadata (e.g. reportBlocked)
      // while ensuring reportSentAt is at least tool completion time.
      const toolStartedAt = tracked?.startedAt ?? ts;
      const alreadyAuthoritativelyRecorded =
        state.reportSent &&
        (state.reportSource === "daemon_message" || state.reportSource === "report_sent") &&
        state.reportSentAt !== null &&
        state.reportSentAt >= toolStartedAt;

      if (alreadyAuthoritativelyRecorded) {
        state.reportSentAt = Math.max(state.reportSentAt, ts);
        if (isBlockedReportText(parsed.text)) {
          state.reportBlocked = true;
        }
        state.hasFinalAssistantResponse = false;
        state.finalAssistantTextAt = null;
        state.currentAssistantTextAfterReport = "";
      } else {
        state.reportSent = true;
        state.reportSentAt = state.reportSentAt !== null ? Math.max(state.reportSentAt, ts) : ts;
        state.reportSource = "tool_call";
        state.reportTarget = parsed.target;
        state.reportBlocked = isBlockedReportText(parsed.text);
        state.hasFinalAssistantResponse = false;
        state.finalAssistantTextAt = null;
        state.currentAssistantTextAfterReport = "";
      }
      break;
    }

    case "approval_request":
    case "user_input_request": {
      const reqId = trimString(event.requestId) || `req-${ts}`;
      state.pendingRequestIds.add(reqId);
      state.sessionStatus = "blocked";
      touchActivity(state, ts);
      break;
    }

    case "request_resolved": {
      const reqId = trimString(event.requestId);
      if (reqId) state.pendingRequestIds.delete(reqId);
      if (state.pendingRequestIds.size === 0 && state.sessionStatus === "blocked") {
        state.sessionStatus = state.inTurn ? "working" : "idle";
      }
      touchActivity(state, ts);
      break;
    }

    case "error": {
      const isNonFatalExtensionPreReport =
        !event.fatal &&
        trimString(event.source).toLowerCase() === "extension" &&
        state.inTurn &&
        !state.reportSent;
      if (!isNonFatalExtensionPreReport) {
        state.sawErrorInTurn = true;
        state.hasFinalAssistantResponse = false;
        state.currentAssistantTextAfterReport = "";
      }
      touchActivity(state, ts);
      if (event.fatal) {
        state.inTurn = false;
        state.awaitingNewTurn = false;
        state.sessionStatus = "error";
        state.turnOutcome = "error";
        state.runningTools.clear();
        state.hasQueuedMessages = false;
      }
      break;
    }

    case "turn_completed": {
      touchActivity(state, ts);
      const aborted = Boolean(event.aborted) || state.sawAbortedInTurn;
      const hasError = Boolean(event.error) || state.sawErrorInTurn;

      // Support adapters that emit text_delta + turn_completed without an explicit message_end.
      if (
        !aborted &&
        !hasError &&
        state.inTurn &&
        state.reportSent &&
        !state.hasFinalAssistantResponse &&
        state.runningTools.size === 0 &&
        trimString(state.currentAssistantTextAfterReport).length > 0
      ) {
        state.hasFinalAssistantResponse = true;
        state.finalAssistantTextAt = ts;
      }

      state.inTurn = false;
      state.awaitingNewTurn = false;
      state.currentAssistantTextAfterReport = "";
      state.turnCompletedAt = ts;

      if (aborted) {
        state.sawAbortedInTurn = true;
        state.turnOutcome = "aborted";
        state.sessionStatus = "idle";
        state.hasFinalAssistantResponse = false;
      } else if (hasError) {
        state.sawErrorInTurn = true;
        state.turnOutcome = "error";
        state.sessionStatus = event.error ? "error" : "idle";
        state.hasFinalAssistantResponse = false;
      } else {
        state.turnOutcome = "completed";
        state.sessionStatus = state.pendingRequestIds.size > 0 ? "blocked" : "idle";
      }
      break;
    }

    default:
      break;
  }
}

export function getCompletionSnapshot(tracker, now = null) {
  if (!tracker?._state) return null;
  const nowTs = toTimestamp(now, tracker._now());
  return computeSnapshot(tracker._state, nowTs);
}

export function isAutoCloseEligible(trackerOrSnapshot, now = Date.now(), quietMsOverride = null) {
  if (!trackerOrSnapshot || typeof trackerOrSnapshot !== "object") return false;
  const snapshot = trackerOrSnapshot._state
    ? getCompletionSnapshot(trackerOrSnapshot, now)
    : trackerOrSnapshot;
  if (!snapshot || snapshot.readyForAutoClose !== true) return false;
  if (
    snapshot.reportSent !== true ||
    snapshot.reportBlocked === true ||
    snapshot.hasFinalAssistantResponse !== true ||
    snapshot.turnCompletedNormally !== true
  ) {
    return false;
  }
  const quietMs = normalizeQuietMs(
    quietMsOverride ?? snapshot.quietMs,
    DEFAULT_AUTO_CLOSE_QUIET_MS
  );
  const quietSince = snapshot.quietSince;
  if (typeof quietSince !== "number" || !Number.isFinite(quietSince)) return false;
  const nowTs = toTimestamp(now, Date.now());
  return nowTs - quietSince >= quietMs;
}

export function createSubagentCompletionTracker({
  sessionId = null,
  quietMs = DEFAULT_AUTO_CLOSE_QUIET_MS,
  now = () => Date.now(),
} = {}) {
  const state = createInitialState(quietMs, sessionId);
  const tracker = {
    _state: state,
    _now: typeof now === "function" ? now : () => Date.now(),
    recordOutboundReport(info, nowOverride) {
      return recordOutboundReport(tracker, info, nowOverride);
    },
    recordEvent(event, nowOverride) {
      return recordEvent(tracker, event, nowOverride);
    },
    getSnapshot(nowOverride) {
      return getCompletionSnapshot(tracker, nowOverride);
    },
    isAutoCloseEligible(nowOverride, quietMsOverride) {
      return isAutoCloseEligible(tracker, nowOverride ?? tracker._now(), quietMsOverride);
    },
    exportState() {
      return {
        sessionId: state.sessionId,
        quietMs: state.quietMs,
        sessionStatus: state.sessionStatus,
        turnIndex: state.turnIndex,
        inTurn: state.inTurn,
        awaitingNewTurn: state.awaitingNewTurn,
        turnStartedAt: state.turnStartedAt,
        turnCompletedAt: state.turnCompletedAt,
        turnOutcome: state.turnOutcome,
        reportSent: state.reportSent,
        reportSentAt: state.reportSentAt,
        reportSource: state.reportSource,
        reportTarget: state.reportTarget,
        reportBlocked: state.reportBlocked,
        hasFinalAssistantResponse: state.hasFinalAssistantResponse,
        finalAssistantTextAt: state.finalAssistantTextAt,
        currentAssistantTextAfterReport: state.currentAssistantTextAfterReport,
        lastActivityAt: state.lastActivityAt,
        sawErrorInTurn: state.sawErrorInTurn,
        sawAbortedInTurn: state.sawAbortedInTurn,
        hasQueuedMessages: state.hasQueuedMessages,
        pendingRequestIds: Array.from(state.pendingRequestIds),
        runningTools: Array.from(state.runningTools.entries()),
      };
    },
    restoreState(saved) {
      if (!saved || typeof saved !== "object") return;
      state.sessionId = trimString(saved.sessionId) || state.sessionId;
      state.quietMs = normalizeQuietMs(saved.quietMs, state.quietMs);
      state.sessionStatus = typeof saved.sessionStatus === "string" ? saved.sessionStatus : "idle";
      state.turnIndex = Number.isInteger(saved.turnIndex) && saved.turnIndex >= 0 ? saved.turnIndex : 0;
      state.inTurn = Boolean(saved.inTurn);
      state.awaitingNewTurn = Boolean(saved.awaitingNewTurn);
      state.turnStartedAt = typeof saved.turnStartedAt === "number" ? saved.turnStartedAt : null;
      state.turnCompletedAt = typeof saved.turnCompletedAt === "number" ? saved.turnCompletedAt : null;
      state.turnOutcome = typeof saved.turnOutcome === "string" ? saved.turnOutcome : "idle";
      state.reportSent = Boolean(saved.reportSent);
      state.reportSentAt = typeof saved.reportSentAt === "number" ? saved.reportSentAt : null;
      state.reportSource = typeof saved.reportSource === "string" ? saved.reportSource : null;
      state.reportTarget = typeof saved.reportTarget === "string" ? saved.reportTarget : null;
      state.reportBlocked = Boolean(saved.reportBlocked);
      state.hasFinalAssistantResponse = Boolean(saved.hasFinalAssistantResponse);
      state.finalAssistantTextAt =
        typeof saved.finalAssistantTextAt === "number" ? saved.finalAssistantTextAt : null;
      state.currentAssistantTextAfterReport =
        typeof saved.currentAssistantTextAfterReport === "string"
          ? saved.currentAssistantTextAfterReport
          : "";
      state.lastActivityAt = typeof saved.lastActivityAt === "number" ? saved.lastActivityAt : null;
      state.sawErrorInTurn = Boolean(saved.sawErrorInTurn);
      state.sawAbortedInTurn = Boolean(saved.sawAbortedInTurn);
      state.hasQueuedMessages = Boolean(saved.hasQueuedMessages);
      state.pendingRequestIds = new Set(
        Array.isArray(saved.pendingRequestIds) ? saved.pendingRequestIds.filter(Boolean) : []
      );
      state.runningTools = new Map(
        Array.isArray(saved.runningTools)
          ? saved.runningTools.filter((pair) => Array.isArray(pair) && pair.length === 2)
          : []
      );
    },
  };
  return tracker;
}
