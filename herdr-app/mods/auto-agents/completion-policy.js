export const AUTO_CLOSE_QUIET_MS = 1000;

/**
 * @typedef {{ turnIndex: number, fingerprint: string, quietSince: number }} DaemonQuietRecord
 * @typedef {{ lastStatus: string, turnStartMs: number | null, turn: number, quietSince: number | null, fingerprint: string }} LegacyQuietRecord
 * @typedef {{ daemon: Map<string, DaemonQuietRecord>, legacy: Map<string, LegacyQuietRecord> }} AutoCloseTracker
 * @typedef {{ action: "keep_open" | "wait_quiet" | "close", reason: string, remainingMs?: number, autoCloseAt?: number }} AutoCloseDecision
 */

/** @returns {AutoCloseTracker} */
export function createAutoCloseTracker() {
  return {
    daemon: new Map(),
    legacy: new Map(),
  };
}

/**
 * @param {AutoCloseTracker} tracker
 * @param {Set<string> | null} liveDaemonIds
 * @param {Set<string> | null} liveLegacyAddrs
 */
export function pruneAutoCloseTracker(tracker, liveDaemonIds, liveLegacyAddrs) {
  if (!tracker) return;
  if (liveDaemonIds) {
    for (const sid of tracker.daemon.keys()) {
      if (!liveDaemonIds.has(sid)) tracker.daemon.delete(sid);
    }
  }
  if (liveLegacyAddrs) {
    for (const addr of tracker.legacy.keys()) {
      if (!liveLegacyAddrs.has(addr)) tracker.legacy.delete(addr);
    }
  }
}

/**
 * @param {number} value
 * @param {number} fallback
 */
function normalizeQuietMs(value, fallback = AUTO_CLOSE_QUIET_MS) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Evaluates whether a daemon subagent pane in an Agents tab may be auto-closed.
 * Backward-compatible: if `session.subagentCompletion` is absent (pre-reload daemon),
 * returns `keep_open` safely without throwing.
 *
 * @param {Record<string, any>} session
 * @param {AutoCloseTracker} tracker
 * @param {number} now
 * @param {{ quietMs?: number, keepOpen?: boolean }} [opts]
 * @returns {AutoCloseDecision}
 */
export function evaluateDaemonSubagentAutoClose(session, tracker, now, opts = {}) {
  const sid = typeof session?.id === "string" ? session.id : "";
  const quietMs = normalizeQuietMs(opts.quietMs, AUTO_CLOSE_QUIET_MS);

  if (!sid) {
    return { action: "keep_open", reason: "invalid_session" };
  }

  const hasPendingRequests =
    Array.isArray(session.pendingRequests) && session.pendingRequests.length > 0;
  const hasQueuedMessages =
    (Array.isArray(session.queue?.steering) && session.queue.steering.length > 0) ||
    (Array.isArray(session.queue?.followUp) && session.queue.followUp.length > 0);

  if (
    session.status !== "idle" ||
    session.streaming === true ||
    hasPendingRequests ||
    hasQueuedMessages
  ) {
    tracker?.daemon?.delete(sid);
    const reason = hasPendingRequests
      ? "pending_request"
      : hasQueuedMessages
        ? "queued_messages"
        : session.status || "not_idle";
    return { action: "keep_open", reason };
  }

  if (opts.keepOpen) {
    return { action: "keep_open", reason: "keep_open" };
  }

  const c = session.subagentCompletion;
  if (!c || typeof c !== "object") {
    tracker?.daemon?.delete(sid);
    return { action: "keep_open", reason: "completion_unavailable" };
  }

  if (
    c.readyForAutoClose !== true ||
    c.reportSent !== true ||
    c.reportBlocked === true ||
    c.hasFinalAssistantResponse !== true ||
    c.turnCompletedNormally !== true
  ) {
    tracker?.daemon?.delete(sid);
    const reason =
      typeof c.reason === "string" && c.reason
        ? c.reason
        : c.reportBlocked === true
          ? "blocked_report"
          : c.reportSent !== true
            ? "no_outbound_report"
            : c.hasFinalAssistantResponse !== true
              ? "no_final_response"
              : "not_ready";
    return { action: "keep_open", reason };
  }

  const effectiveQuietMs = Math.max(quietMs, normalizeQuietMs(c.quietMs, quietMs));
  const turnIndex = Number.isInteger(c.turnIndex) ? c.turnIndex : 0;
  const daemonQuietSince =
    typeof c.quietSince === "number" && Number.isFinite(c.quietSince)
      ? c.quietSince
      : typeof c.turnCompletedAt === "number" && Number.isFinite(c.turnCompletedAt)
        ? c.turnCompletedAt
        : now;

  // Fingerprint excludes passive metadata bumps (like usage_update) while catching
  // any new turn, assistant output/preview change, timeline addition, or activity timestamp change.
  const fingerprint = JSON.stringify([
    turnIndex,
    c.quietSince ?? null,
    c.lastActivityAt ?? null,
    c.turnCompletedAt ?? null,
    session.timelineCount ?? null,
    typeof session.lastPreview === "string" ? session.lastPreview : "",
  ]);

  let quietSince = daemonQuietSince;
  if (tracker?.daemon) {
    const prev = tracker.daemon.get(sid);
    if (!prev) {
      tracker.daemon.set(sid, { turnIndex, fingerprint, quietSince });
    } else if (prev.fingerprint !== fingerprint) {
      quietSince = Math.max(daemonQuietSince, now);
      tracker.daemon.set(sid, { turnIndex, fingerprint, quietSince });
    } else {
      quietSince = prev.quietSince;
    }
  }

  const daemonAutoCloseAt =
    typeof c.autoCloseAfterAt === "number" && Number.isFinite(c.autoCloseAfterAt)
      ? c.autoCloseAfterAt
      : quietSince + effectiveQuietMs;
  const autoCloseAt = Math.max(daemonAutoCloseAt, quietSince + effectiveQuietMs);
  const remainingMs = autoCloseAt - now;

  if (remainingMs > 0) {
    return {
      action: "wait_quiet",
      reason: "quiet_window_pending",
      remainingMs,
      autoCloseAt,
    };
  }

  return {
    action: "close",
    reason: "eligible",
    autoCloseAt,
  };
}

/**
 * Evaluates whether a legacy `hc` terminal subagent pane in an Agents tab may be auto-parked.
 * Requires an outbound `hc-msg` label recorded during the current turn (not blocked),
 * normal completion (done/idle, not error/blocked/aborted), and >= 1000ms quiet.
 *
 * @param {Record<string, any>} term
 * @param {AutoCloseTracker} tracker
 * @param {number} now
 * @param {{ quietMs?: number, hasBeenActive?: boolean }} [opts]
 * @returns {AutoCloseDecision}
 */
export function evaluateLegacySubagentAutoClose(term, tracker, now, opts = {}) {
  const addr = typeof term?.address === "string" ? term.address : "";
  const quietMs = normalizeQuietMs(opts.quietMs, AUTO_CLOSE_QUIET_MS);

  if (!addr || term.state !== "live") {
    if (addr) tracker?.legacy?.delete(addr);
    return { action: "keep_open", reason: "not_live" };
  }

  const prev = tracker?.legacy?.get(addr) ?? null;
  const status = typeof term.status === "string" ? term.status : "";
  const turn = typeof term.turn === "number" && Number.isFinite(term.turn) ? term.turn : 0;

  if (status === "working") {
    const turnChanged = !prev || prev.lastStatus !== "working" || prev.turn !== turn;
    const statusMs =
      typeof term.status_ms === "number" && Number.isFinite(term.status_ms) ? term.status_ms : now;
    const turnStartMs = turnChanged ? statusMs : (prev?.turnStartMs ?? statusMs);
    tracker?.legacy?.set(addr, {
      lastStatus: "working",
      turnStartMs,
      turn,
      quietSince: null,
      fingerprint: "",
    });
    return { action: "keep_open", reason: "working" };
  }

  if (status === "blocked" || status === "error") {
    tracker?.legacy?.set(addr, {
      lastStatus: status,
      turnStartMs: prev?.turnStartMs ?? null,
      turn,
      quietSince: null,
      fingerprint: "",
    });
    return { action: "keep_open", reason: status };
  }

  if (status !== "done" && status !== "idle") {
    return { action: "keep_open", reason: status || "not_ready" };
  }

  if (!opts.hasBeenActive) {
    return { action: "keep_open", reason: "never_active" };
  }

  const labels = term.labels && typeof term.labels === "object" ? term.labels : {};
  if (labels["hc.aborted"] === "1") {
    return { action: "keep_open", reason: "turn_aborted" };
  }

  const rawReportMs = labels["hc.report_sent_ms"];
  const reportSentMs =
    typeof rawReportMs === "string" || typeof rawReportMs === "number"
      ? Number(rawReportMs)
      : Number.NaN;
  if (!Number.isFinite(reportSentMs) || reportSentMs <= 0) {
    return { action: "keep_open", reason: "no_outbound_report" };
  }

  if (prev?.turnStartMs !== null && prev?.turnStartMs !== undefined && reportSentMs < prev.turnStartMs) {
    return { action: "keep_open", reason: "stale_outbound_report" };
  }

  if (labels["hc.report_blocked"] === "1") {
    return { action: "keep_open", reason: "blocked_report" };
  }

  const statusMs =
    typeof term.status_ms === "number" && Number.isFinite(term.status_ms) ? term.status_ms : now;
  const lastOutputMs =
    typeof term.last_output_ms === "number" && Number.isFinite(term.last_output_ms)
      ? term.last_output_ms
      : 0;
  const baseQuietSince = Math.max(statusMs, reportSentMs, lastOutputMs);

  const fingerprint = JSON.stringify([
    status,
    turn,
    statusMs,
    reportSentMs,
    lastOutputMs,
    typeof term.report === "string" ? term.report : "",
  ]);

  let quietSince = baseQuietSince;
  if (tracker?.legacy) {
    if (!prev || prev.quietSince === null) {
      tracker.legacy.set(addr, {
        lastStatus: status,
        turnStartMs: prev?.turnStartMs ?? null,
        turn,
        quietSince,
        fingerprint,
      });
    } else if (prev.fingerprint !== fingerprint) {
      quietSince = Math.max(baseQuietSince, now);
      tracker.legacy.set(addr, {
        lastStatus: status,
        turnStartMs: prev.turnStartMs,
        turn,
        quietSince,
        fingerprint,
      });
    } else {
      quietSince = prev.quietSince;
    }
  }

  const autoCloseAt = quietSince + quietMs;
  const remainingMs = autoCloseAt - now;
  if (remainingMs > 0) {
    return {
      action: "wait_quiet",
      reason: "quiet_window_pending",
      remainingMs,
      autoCloseAt,
    };
  }

  return {
    action: "close",
    reason: "eligible",
    autoCloseAt,
  };
}

/**
 * Computes an optional one-shot wake delay when a subagent's quiet window will
 * finish before the next regular reconcile tick.
 *
 * @param {number} earliestRemainingMs
 * @param {number} tickMs
 * @returns {number | null}
 */
export function computeQuietWakeDelayMs(earliestRemainingMs, tickMs) {
  if (!Number.isFinite(earliestRemainingMs) || earliestRemainingMs <= 0) return null;
  if (Number.isFinite(tickMs) && tickMs > 0 && earliestRemainingMs >= tickMs) return null;
  return Math.max(50, Math.ceil(earliestRemainingMs) + 30);
}
