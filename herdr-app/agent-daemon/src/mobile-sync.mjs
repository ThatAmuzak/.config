import {
  countLines,
  isCollapsedByDefaultTool,
  projectDiffsPreview,
  projectItemForMobile,
  projectOutputPreview,
  projectOutputTail,
  projectSlimArgs,
} from "./timeline.mjs";

const FOCUSED_FLUSH_MS = 60;
const UNFOCUSED_FLUSH_MS = 500;
const DEFAULT_SYNC_LIMIT = 20;
const DEFAULT_TAIL_LIMIT = 30;
const MAX_MOBILE_THINKING_CHARS = 300;
const MAX_MOBILE_OUTPUT_BYTES = 1024;
const MAX_MOBILE_DIFF_LINES = 12;

const IMMEDIATE_OPS = new Set(["tc", "req", "req_res", "sc", "sx", "err", "reset"]);
const LOBBY_CRITICAL_OPS = new Set(["req", "req_res", "tc", "err", "sc", "sx"]);
const SUMMARY_TRIGGER_EVENTS = new Set([
  "state_update",
  "session_ready",
  "session_reset",
  "turn_started",
  "turn_completed",
  "approval_request",
  "user_input_request",
  "request_resolved",
  "error",
  "message_end",
  "user_message",
]);
const CHECKPOINT_ALLOWED_OPS = new Set([
  "um",
  "tdone",
  "me",
  "tc",
  "req",
  "req_res",
  "sp",
  "sc",
  "sx",
  "err",
  "notice",
  "reset",
  "queue",
  "usage",
]);

function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  const aIsArr = Array.isArray(a);
  if (aIsArr !== Array.isArray(b)) return false;
  if (aIsArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) {
      return false;
    }
  }
  return true;
}

function modelLabel(model) {
  if (!model) return null;
  if (typeof model === "string") return model;
  return model.id || model.ref || model.name || null;
}

export function compactSummary(summary) {
  if (!summary || typeof summary !== "object") return null;
  const out = {
    id: summary.id,
    h: summary.harness || "pi",
    cwd: summary.cwd || "",
    st: summary.status || "idle",
    str: Boolean(summary.streaming),
    seq: summary.seq ?? 0,
    cnt: summary.timelineCount ?? 0,
  };
  const name = summary.sessionName || summary.name || "";
  if (name) out.name = name;
  if (summary.space) out.sp = summary.space;
  if (summary.spaceName) out.spN = summary.spaceName;
  if (summary.compacting) out.cmp = true;
  if (summary.isSubagent) out.sub = true;
  if (summary.parent) out.par = summary.parent;
  const m = modelLabel(summary.model);
  if (m) out.m = m;
  if (summary.model && typeof summary.model === "object") {
    if (summary.model.provider) out.mp = summary.model.provider;
    if (typeof summary.model.name === "string" && summary.model.name.trim() && summary.model.name !== m) {
      out.mn = summary.model.name.trim();
    }
  }
  if (summary.thinkingLevel) out.tl = summary.thinkingLevel;
  if (summary.draft && typeof summary.draft === "object" && typeof summary.draft.text === "string" && summary.draft.text.length > 0) {
    out.dr = {
      text: summary.draft.text,
      rev: Number.isInteger(summary.draft.rev) ? summary.draft.rev : (summary.draftRev ?? 0),
      reason: typeof summary.draft.reason === "string" && summary.draft.reason ? summary.draft.reason : "edit",
      updatedAt: Number.isFinite(summary.draft.updatedAt) ? summary.draft.updatedAt : 0,
      sourceClientId: summary.draft.sourceClientId || null,
    };
  }
  const ds = summary.draftState;
  const dsRev = Number.isInteger(ds?.rev)
    ? ds.rev
    : Number.isInteger(summary.draftRev)
      ? summary.draftRev
      : 0;
  if (dsRev > 0) {
    out.ds = {
      text: typeof ds?.text === "string" ? ds.text : (summary.draft?.text || ""),
      rev: dsRev,
      reason:
        typeof ds?.reason === "string" && ds.reason
          ? ds.reason
          : summary.draft?.text
            ? "edit"
            : "clear",
      updatedAt: Number.isFinite(ds?.updatedAt) ? ds.updatedAt : (summary.draft?.updatedAt || 0),
      sourceClientId: ds?.sourceClientId ?? summary.draft?.sourceClientId ?? null,
    };
  }
  if (summary.capabilities && typeof summary.capabilities === "object") {
    out.cap = summary.capabilities;
  }
  if (summary.queue && (summary.queue.steering?.length > 0 || summary.queue.followUp?.length > 0)) {
    out.q = {
      steering: Array.isArray(summary.queue.steering) ? summary.queue.steering : [],
      followUp: Array.isArray(summary.queue.followUp) ? summary.queue.followUp : [],
    };
  }
  if (summary.usage && typeof summary.usage === "object") {
    const u = summary.usage;
    if (
      u.totalTokens > 0 ||
      u.inputTokens > 0 ||
      u.outputTokens > 0 ||
      u.contextPercent != null ||
      u.costUsd != null
    ) {
      out.u = u;
    }
  }
  if (summary.lastPreview) out.prev = summary.lastPreview;
  if (summary.timelineEpoch) out.ep = summary.timelineEpoch;
  if (Array.isArray(summary.pendingRequests) && summary.pendingRequests.length > 0) {
    out.pr = summary.pendingRequests.map((r) => ({
      requestId: r.requestId,
      kind: r.kind,
      method: r.method,
      title: r.title || "",
      message: r.message || "",
      options: r.options,
      placeholder: r.placeholder,
      prefill: r.prefill,
      timeout: r.timeout,
      requestedSchema: r.requestedSchema,
      ts: r.ts || 0,
    }));
  }
  return out;
}

export function diffCompactSummary(prev, next) {
  if (!next || !next.id) return null;
  if (!prev) {
    return { t: "sp", s: next.id, ...next };
  }
  const patch = {};
  let changed = false;
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const k of keys) {
    if (k === "id" || k === "seq" || k === "dr" || k === "ds") continue;
    const pv = prev[k];
    const nv = next[k];
    if (!deepEqual(pv, nv)) {
      patch[k] = nv === undefined ? null : nv;
      changed = true;
    }
  }
  if (!changed) return null;
  return { t: "sp", s: next.id, ...patch };
}

export function projectEventToMobileOp(event, timeline, { checkpoint = false } = {}) {
  if (!event || !event.type) return null;
  const s = event.sessionId;
  const q = event.seq ?? 0;

  switch (event.type) {
    case "text_delta":
      if (checkpoint) return null;
      return {
        t: "td",
        s,
        q,
        id: event.messageId || timeline?.activeAssistantId || `assistant-${q}`,
        d: event.delta ?? "",
      };

    case "thinking_delta":
      if (checkpoint) return null;
      return {
        t: "kd",
        s,
        q,
        id: event.messageId || timeline?.activeAssistantId || `assistant-${q}`,
        d: event.delta ?? "",
      };

    case "message_end": {
      if (event.role && event.role !== "assistant") return null;
      const msgId = event.messageId || timeline?.activeAssistantId || `assistant-${q}`;
      const op = { t: "me", s, q, id: msgId };
      if (event.stopReason) op.sr = event.stopReason;
      if (event.errorMessage) op.err = event.errorMessage;
      if (Array.isArray(event.media) && event.media.length > 0) op.med = event.media;
      if (event.ts) op.ts = event.ts;
      if (checkpoint) {
        const item = timeline?.assistantById?.get(msgId);
        const rawText = typeof event.text === "string" ? event.text : (item?.text ?? "");
        const rawThinking = typeof event.thinking === "string" ? event.thinking : (item?.thinking ?? "");
        if (rawText) op.tx = rawText;
        if (rawThinking) {
          if (rawThinking.length > MAX_MOBILE_THINKING_CHARS) {
            op.th = rawThinking.slice(0, MAX_MOBILE_THINKING_CHARS);
            op.thT = true;
            op.thB = Buffer.byteLength(rawThinking, "utf8");
          } else {
            op.th = rawThinking;
          }
        }
      }
      return op;
    }

    case "user_message": {
      const op = {
        t: "um",
        s,
        q,
        id: event.messageId || `user-${q}`,
        tx: event.text ?? "",
      };
      if (event.delivery && event.delivery !== "prompt") op.del = event.delivery;
      if (Array.isArray(event.media) && event.media.length > 0) op.med = event.media;
      if (event.ts) op.ts = event.ts;
      return op;
    }

    case "tool_start": {
      const { args, argsTruncated } = projectSlimArgs(event.args);
      const op = {
        t: "ts",
        s,
        q,
        id: event.toolCallId || `tool-${q}`,
        n: event.toolName || "tool",
      };
      if (args) op.arg = args;
      if (argsTruncated) op.argT = true;
      if (event.filePath) op.fp = event.filePath;
      if (event.ts) op.ts = event.ts;
      return op;
    }

    case "tool_update": {
      if (checkpoint) return null;
      const rawOut =
        typeof event.partialOutput === "string"
          ? event.partialOutput
          : typeof event.output === "string"
            ? event.output
            : "";
      const op = {
        t: "tu",
        s,
        q,
        id: event.toolCallId || `tool-${q}`,
      };
      if (rawOut) op.tail = projectOutputTail(rawOut, 12, MAX_MOBILE_OUTPUT_BYTES);
      if (event.filePath) op.fp = event.filePath;
      if (Array.isArray(event.media) && event.media.length > 0) op.med = event.media;
      return op;
    }

    case "tool_done":
    case "tool_error": {
      const isErr = event.type === "tool_error";
      const id = event.toolCallId || `tool-${q}`;
      const existing = timeline?.toolById?.get(id);
      const toolName = event.toolName || existing?.toolName || "tool";
      const rawOut = typeof event.output === "string" ? event.output : (existing?.output ?? "");
      const outBytes = Buffer.byteLength(rawOut, "utf8");
      const outLines = countLines(rawOut);
      const stripOutput = !isErr && isCollapsedByDefaultTool(toolName);

      const op = { t: "tdone", s, q, id };
      if (isErr) op.err = true;
      if (Number.isInteger(event.exitCode)) op.ec = event.exitCode;
      if (Number.isFinite(event.durationMs)) op.ms = event.durationMs;
      if (event.filePath) op.fp = event.filePath;
      if (toolName && toolName !== "tool") op.n = toolName;
      if (event.ts) op.ts = event.ts;
      if (checkpoint) {
        const { args, argsTruncated } = projectSlimArgs(event.args ?? existing?.args);
        if (args) op.arg = args;
        if (argsTruncated) op.argT = true;
      }
      if (Array.isArray(event.media) && event.media.length > 0) op.med = event.media;

      if (stripOutput) {
        if (outBytes > 0) {
          op.outT = true;
          op.outB = outBytes;
          op.outL = outLines;
        }
      } else if (rawOut) {
        const preview = projectOutputPreview(rawOut, MAX_MOBILE_OUTPUT_BYTES);
        op.out = preview.output;
        if (preview.outputTruncated) {
          op.outT = true;
          op.outB = preview.outputBytes;
          op.outL = preview.outputLines;
        }
      }

      const rawDiffs = Array.isArray(event.diffs) ? event.diffs : existing?.diffs;
      if (Array.isArray(rawDiffs) && rawDiffs.length > 0) {
        const diffProj = projectDiffsPreview(rawDiffs, MAX_MOBILE_DIFF_LINES);
        if (diffProj.diffs.length > 0) op.diff = diffProj.diffs;
        if (diffProj.diffTruncated) op.diffT = true;
        if (diffProj.diffAdded > 0) op.dAdd = diffProj.diffAdded;
        if (diffProj.diffRemoved > 0) op.dRem = diffProj.diffRemoved;
      }
      return op;
    }

    case "turn_completed": {
      const op = { t: "tc", s, q };
      if (event.aborted) op.ab = true;
      if (event.error) op.err = typeof event.error === "string" ? event.error : String(event.error);
      if (event.usage) op.u = event.usage;
      const dur = Number.isFinite(event.turnDurationMs)
        ? event.turnDurationMs
        : Number.isFinite(event.usage?.turnDurationMs)
          ? event.usage.turnDurationMs
          : null;
      if (dur !== null) op.dur = dur;
      if (event.ts) op.ts = event.ts;
      return op;
    }

    case "approval_request":
    case "user_input_request":
      return {
        t: "req",
        s,
        q,
        req: {
          requestId: event.requestId,
          kind: event.type,
          method: event.method,
          title: event.title || "",
          message: event.message || "",
          options: event.options,
          placeholder: event.placeholder,
          prefill: event.prefill,
          timeout: event.timeout,
          requestedSchema: event.requestedSchema,
          ts: event.ts || 0,
        },
      };

    case "request_resolved":
      return {
        t: "req_res",
        s,
        q,
        rid: event.requestId,
      };

    case "notice":
      return {
        t: "notice",
        s,
        q,
        id: `notice-${q}`,
        lvl: event.level || "info",
        tx: event.message || event.text || "",
        src: event.source || null,
      };

    case "error": {
      const op = {
        t: "err",
        s,
        q,
        id: `error-${q}`,
        tx: event.message || event.error || "Unknown error",
      };
      if (event.fatal) op.fatal = true;
      if (event.source) op.src = event.source;
      return op;
    }

    case "usage_update":
      if (!event.usage) return null;
      return { t: "usage", s, q, u: event.usage };

    case "queue_update":
      return {
        t: "queue",
        s,
        q,
        steering: Array.isArray(event.steering) ? event.steering : [],
        followUp: Array.isArray(event.followUp) ? event.followUp : [],
      };

    case "session_reset":
    case "session_ready": {
      const shouldEmitReset =
        event.type === "session_reset" ||
        event.replace === true ||
        event.historyHydrated === true ||
        (Array.isArray(event.history) && event.history.length > 0);
      if (!shouldEmitReset) return null;
      const tailData = timeline
        ? timeline.getTimelineTail(DEFAULT_TAIL_LIMIT, { mobile: true })
        : { items: [], hasOlder: false, oldestId: null, total: 0, timelineEpoch: null };
      const op = {
        t: "reset",
        s,
        q,
        hasOlder: tailData.hasOlder,
        oldestId: tailData.oldestId,
        total: tailData.total,
        items: tailData.items,
      };
      if (tailData.timelineEpoch) op.ep = tailData.timelineEpoch;
      return op;
    }

    default:
      return null;
  }
}

export class MobileSyncBuffer {
  constructor(ws, registry) {
    this.ws = ws;
    this.registry = registry;
    this.initialized = false;
    this.mode = "foreground";
    this.focused = null;
    this.syncLimit = DEFAULT_SYNC_LIMIT;
    this.trackedSessions = new Set();
    this.lastSummaries = new Map();
    this.needsCatchup = new Set();
    this.pendingFocusedOps = [];
    this.pendingUnfocusedOps = [];
    this.focusedTimer = null;
    this.unfocusedTimer = null;
    this.disposed = false;
  }

  #selectTopSessions(limit) {
    const entries = Array.from(this.registry.sessions.values()).filter((e) => !e.closing);
    const priority = (e) => {
      if (e.id === this.focused) return 4;
      if (e.timeline.meta.status === "blocked") return 3;
      if (e.timeline.meta.streaming || e.timeline.meta.status === "working") return 2;
      return e.timeline.meta.isSubagent ? 0 : 1;
    };
    entries.sort((a, b) => {
      const pa = priority(a);
      const pb = priority(b);
      if (pa !== pb) return pb - pa;
      return (b.timeline.meta.updatedAt ?? 0) - (a.timeline.meta.updatedAt ?? 0);
    });
    const selected = entries.slice(0, limit);
    if (this.focused && !selected.some((e) => e.id === this.focused)) {
      const focusedEntry = this.registry.sessions.get(this.focused);
      if (focusedEntry && !focusedEntry.closing) {
        selected.unshift(focusedEntry);
      }
    }
    return selected;
  }

  #parseCursor(rawCursor) {
    if (Number.isInteger(rawCursor) && rawCursor >= 0) {
      return { seq: rawCursor, rich: false };
    }
    if (rawCursor && typeof rawCursor === "object") {
      const seq = Number.isInteger(rawCursor.seq) && rawCursor.seq >= 0 ? rawCursor.seq : null;
      const ep = typeof rawCursor.ep === "string" && rawCursor.ep.trim() ? rawCursor.ep.trim() : null;
      const total = Number.isInteger(rawCursor.total) && rawCursor.total >= 0 ? rawCursor.total : null;
      const count = Number.isInteger(rawCursor.count) && rawCursor.count >= 0 ? rawCursor.count : null;
      const oldestId =
        typeof rawCursor.oldestId === "string" && rawCursor.oldestId.trim()
          ? rawCursor.oldestId.trim()
          : null;
      const latestId =
        typeof rawCursor.latestId === "string" && rawCursor.latestId.trim()
          ? rawCursor.latestId.trim()
          : null;
      return { seq, ep, total, count, oldestId, latestId, rich: true };
    }
    return null;
  }

  #buildSyncSlice(entry, rawCursor, tailLimit, { forceTail = false } = {}) {
    entry.coalescer.flush();
    const tl = entry.timeline;
    const currentEp = tl.timelineEpoch || null;
    const buildTail = () => {
      const tailData = tl.getTimelineTail(tailLimit, { mobile: true });
      const slice = {
        mode: "tail",
        seq: tl.seq,
        hasOlder: tailData.hasOlder,
        oldestId: tailData.oldestId,
        total: tailData.total,
        items: tailData.items,
      };
      if (currentEp) slice.ep = currentEp;
      return slice;
    };

    if (forceTail) return buildTail();

    const cursor = this.#parseCursor(rawCursor);
    if (!cursor || cursor.seq === null) return buildTail();

    if (cursor.rich) {
      if (currentEp && cursor.ep !== currentEp) return buildTail();
      if (tl.items.length > 0 && cursor.count === 0) return buildTail();
      if (cursor.latestId && !tl.items.some((it) => it && it.id === cursor.latestId)) {
        return buildTail();
      }
      if (cursor.oldestId && !tl.items.some((it) => it && it.id === cursor.oldestId)) {
        return buildTail();
      }
    }

    if (cursor.seq === tl.seq) {
      if (cursor.rich) {
        if (cursor.total !== null && cursor.total !== tl.items.length) return buildTail();
        if (tl.items.length > 0) {
          const actualLastId = tl.items[tl.items.length - 1]?.id ?? null;
          if (cursor.latestId !== null && cursor.latestId !== actualLastId) return buildTail();
          if (
            cursor.count !== null &&
            cursor.count >= tl.items.length &&
            cursor.oldestId !== null &&
            cursor.oldestId !== tl.items[0]?.id
          ) {
            return buildTail();
          }
          if (cursor.count !== null && cursor.count < Math.min(tl.items.length, tailLimit)) {
            return buildTail();
          }
        }
      }
      const slice = { mode: "up_to_date", seq: tl.seq };
      if (currentEp) slice.ep = currentEp;
      return slice;
    }

    if (cursor.seq > 0 && tl.canDeltaFrom(cursor.seq)) {
      const events = tl.getDeltaEvents(cursor.seq);
      const hasHistoryReset = events.some(
        (ev) =>
          ev &&
          (ev.type === "session_reset" ||
            (ev.type === "session_ready" &&
              (ev.replace === true ||
                ev.historyHydrated === true ||
                (Array.isArray(ev.history) && ev.history.length > 0))))
      );
      if (hasHistoryReset) return buildTail();
      const ops = [];
      for (const ev of events) {
        const op = projectEventToMobileOp(ev, tl, {
          checkpoint: this.mode === "background",
        });
        if (op) ops.push(op);
      }
      const slice = { mode: "delta", seq: tl.seq, ops };
      if (currentEp) slice.ep = currentEp;
      return slice;
    }

    return buildTail();
  }

  syncInit({ mode, focused, tail, syncLimit, cursors, forceFull } = {}) {
    this.mode = mode === "background" ? "background" : "foreground";
    this.focused = typeof focused === "string" && focused.trim() ? focused.trim() : null;
    this.syncLimit = Math.max(1, Math.min(50, Number.isInteger(syncLimit) ? syncLimit : DEFAULT_SYNC_LIMIT));
    const tailLimit = Math.max(1, Math.min(200, Number.isInteger(tail) ? tail : DEFAULT_TAIL_LIMIT));
    const cursorMap = cursors && typeof cursors === "object" ? cursors : {};
    const forceTail = forceFull === true;

    const selected = this.#selectTopSessions(this.syncLimit);
    this.trackedSessions = new Set(selected.map((e) => e.id));
    this.lastSummaries.clear();

    const sessions = [];
    const sync = {};

    for (const entry of selected) {
      entry.coalescer.flush();
      const summary = entry.timeline.getSummary();
      const compact = compactSummary(summary);
      sessions.push(compact);
      this.lastSummaries.set(entry.id, compact);
      sync[entry.id] = this.#buildSyncSlice(entry, cursorMap[entry.id], tailLimit, { forceTail });
    }

    // Always include ALL remaining live sessions (both parents and active/idle subagents)
    // in the inbox summary list so top-N timeline prefetch caps never drop live sessions.
    for (const entry of this.registry.sessions.values()) {
      if (entry.closing || this.trackedSessions.has(entry.id)) continue;
      entry.coalescer.flush();
      const compact = compactSummary(entry.timeline.getSummary());
      sessions.push(compact);
      this.lastSummaries.set(entry.id, compact);
    }

    this.initialized = true;
    this.needsCatchup.clear();
    return {
      harnesses: this.registry.listHarnesses(),
      sessions,
      sync,
    };
  }

  #buildSessionCatchup(sessionId) {
    const entry = this.registry.getSession(sessionId);
    if (!entry || entry.closing) return null;
    entry.coalescer.flush();
    const items = [];
    const activeId = entry.timeline.activeAssistantId;
    if (activeId) {
      const ast = entry.timeline.assistantById.get(activeId);
      if (ast && !ast.done) items.push(projectItemForMobile(ast));
    }
    for (const tool of entry.timeline.toolById.values()) {
      if (tool && tool.status === "running") {
        items.push(projectItemForMobile(tool));
      }
    }
    if (items.length === 0) return null;
    return {
      sessionId: entry.id,
      seq: entry.timeline.seq,
      item: items.find((it) => it.role === "assistant") || items[0],
      items,
    };
  }

  setSyncMode({ mode, focused, cursor, forceTail, tail } = {}) {
    const prevMode = this.mode;
    const nextMode = mode === "background" ? "background" : "foreground";
    const nextFocused = typeof focused === "string" && focused.trim() ? focused.trim() : null;
    const wasTracked = Boolean(nextFocused && this.trackedSessions.has(nextFocused));

    this.mode = nextMode;
    this.focused = nextFocused;

    if (nextFocused) {
      this.trackedSessions.add(nextFocused);
    }

    if (nextMode === "background") {
      this.#flushQueue(this.pendingFocusedOps);
      this.#flushQueue(this.pendingUnfocusedOps);
      this.#clearTimers();
      return { mode: this.mode, focused: this.focused };
    }

    const result = { mode: this.mode, focused: this.focused };
    const hadCatchupNeeded = Boolean(
      nextFocused && (prevMode === "background" || this.needsCatchup.has(nextFocused))
    );

    if (nextFocused) {
      const entry = this.registry.getSession(nextFocused);
      if (entry && !entry.closing) {
        entry.coalescer.flush();
        const compact = compactSummary(entry.timeline.getSummary());
        this.lastSummaries.set(nextFocused, compact);
        result.session = compact;

        const wantsSlice = forceTail === true || cursor !== undefined || !wasTracked;
        if (wantsSlice) {
          const tailLimit = Math.max(1, Math.min(200, Number.isInteger(tail) ? tail : DEFAULT_TAIL_LIMIT));
          const slice = this.#buildSyncSlice(entry, cursor, tailLimit, {
            forceTail: forceTail === true || (!wasTracked && cursor === undefined),
          });
          result.slice = slice;
          if (hadCatchupNeeded && slice.mode !== "tail") {
            const catchup = this.#buildSessionCatchup(nextFocused);
            if (catchup) result.catchup = catchup;
          }
          this.needsCatchup.delete(nextFocused);
        } else if (hadCatchupNeeded) {
          const catchup = this.#buildSessionCatchup(nextFocused);
          if (catchup) result.catchup = catchup;
          this.needsCatchup.delete(nextFocused);
        }
      } else {
        this.needsCatchup.delete(nextFocused);
      }
    }

    return result;
  }

  pushEvent(sessionId, event, timeline) {
    if (!this.initialized || this.disposed || this.ws.closed) return;
    const isTracked = this.trackedSessions.has(sessionId) || sessionId === this.focused;
    const isCheckpoint = this.mode === "background";
    const op = projectEventToMobileOp(event, timeline, {
      checkpoint: isCheckpoint && !this.needsCatchup.has(sessionId)
        ? true
        : isCheckpoint,
    });

    if (!isTracked) {
      // Deliver lobby-critical ops and summary diffs for ALL untracked live sessions
      // (including active/idle subagents and sessions beyond syncLimit).
      if (op && LOBBY_CRITICAL_OPS.has(op.t)) {
        if (op.t !== "err" || op.fatal) {
          this.#sendBatch([op]);
        }
      }
      if (SUMMARY_TRIGGER_EVENTS.has(event.type)) {
        const nextSummary = compactSummary(timeline.getSummary());
        const prevSummary = this.lastSummaries.get(sessionId);
        const patch = diffCompactSummary(prevSummary, nextSummary);
        if (patch) {
          this.lastSummaries.set(sessionId, nextSummary);
          this.#sendBatch([patch]);
        }
      }
      return;
    }

    if (
      isCheckpoint &&
      (event.type === "text_delta" ||
        event.type === "thinking_delta" ||
        event.type === "tool_start" ||
        event.type === "tool_update")
    ) {
      this.needsCatchup.add(sessionId);
    }

    // If a message finishes while the session still has suppressed background deltas,
    // include final text/thinking so foreground me never leaves a truncated message.
    const emitOp =
      !isCheckpoint &&
      event.type === "message_end" &&
      this.needsCatchup.has(sessionId)
        ? projectEventToMobileOp(event, timeline, { checkpoint: true })
        : op;

    if (emitOp) {
      if (isCheckpoint) {
        if (CHECKPOINT_ALLOWED_OPS.has(emitOp.t)) {
          this.#sendBatch([emitOp]);
        }
      } else {
        this.#enqueue(sessionId, emitOp);
      }
    }

    if (event.type === "turn_completed" || event.type === "session_reset") {
      this.needsCatchup.delete(sessionId);
    }

    // Emit diff-only session patch if summary changed.
    if (SUMMARY_TRIGGER_EVENTS.has(event.type)) {
      const nextSummary = compactSummary(timeline.getSummary());
      const prevSummary = this.lastSummaries.get(sessionId);
      const patch = diffCompactSummary(prevSummary, nextSummary);
      if (patch) {
        this.lastSummaries.set(sessionId, nextSummary);
        if (isCheckpoint) {
          this.#sendBatch([patch]);
        } else {
          this.#enqueue(sessionId, patch);
        }
      }
    }
  }

  pushLobbyEvent(kind, summary) {
    if (!this.initialized || this.disposed || this.ws.closed || !summary?.id) return;
    const compact = compactSummary(summary);
    if (kind === "session_created") {
      if (this.trackedSessions.size < this.syncLimit) {
        this.trackedSessions.add(summary.id);
      }
      this.lastSummaries.set(summary.id, compact);
      this.#sendBatch([{ t: "sc", s: summary.id, session: compact }]);
    } else if (kind === "session_closed") {
      this.trackedSessions.delete(summary.id);
      this.lastSummaries.delete(summary.id);
      this.needsCatchup.delete(summary.id);
      this.#sendBatch([{ t: "sx", s: summary.id }]);
    }
  }

  #enqueue(sessionId, op) {
    if (IMMEDIATE_OPS.has(op.t)) {
      this.#flushQueue(this.pendingFocusedOps);
      this.#flushQueue(this.pendingUnfocusedOps);
      this.#sendBatch([op]);
      return;
    }

    const isFocused = sessionId === this.focused;
    const queue = isFocused ? this.pendingFocusedOps : this.pendingUnfocusedOps;
    this.#pushCoalesced(queue, op);

    if (isFocused) {
      if (this.focusedTimer === null) {
        this.focusedTimer = setTimeout(() => {
          this.focusedTimer = null;
          this.#flushQueue(this.pendingFocusedOps);
        }, FOCUSED_FLUSH_MS);
        if (typeof this.focusedTimer.unref === "function") this.focusedTimer.unref();
      }
    } else {
      if (this.unfocusedTimer === null) {
        this.unfocusedTimer = setTimeout(() => {
          this.unfocusedTimer = null;
          this.#flushQueue(this.pendingUnfocusedOps);
        }, UNFOCUSED_FLUSH_MS);
        if (typeof this.unfocusedTimer.unref === "function") this.unfocusedTimer.unref();
      }
    }
  }

  #pushCoalesced(queue, op) {
    const last = queue.length > 0 ? queue[queue.length - 1] : null;
    if (
      last &&
      (op.t === "td" || op.t === "kd") &&
      last.t === op.t &&
      last.s === op.s &&
      last.id === op.id
    ) {
      last.d = `${last.d ?? ""}${op.d ?? ""}`;
      last.q = op.q;
      return;
    }
    if (op.t === "tu") {
      for (let i = queue.length - 1; i >= 0; i--) {
        const prev = queue[i];
        if (prev.t === "tu" && prev.s === op.s && prev.id === op.id) {
          queue[i] = op;
          return;
        }
      }
    }
    if (op.t === "sp") {
      for (let i = queue.length - 1; i >= 0; i--) {
        const prev = queue[i];
        if (prev.t === "sp" && prev.s === op.s) {
          queue[i] = { ...prev, ...op };
          return;
        }
      }
    }
    queue.push(op);
  }

  #flushQueue(queue) {
    if (queue.length === 0) return;
    const ops = queue.splice(0, queue.length);
    this.#sendBatch(ops);
  }

  #sendBatch(ops) {
    if (this.disposed || this.ws.closed || ops.length === 0) return;
    this.ws.sendJson({ type: "sync_batch", ops });
  }

  #clearTimers() {
    if (this.focusedTimer !== null) {
      clearTimeout(this.focusedTimer);
      this.focusedTimer = null;
    }
    if (this.unfocusedTimer !== null) {
      clearTimeout(this.unfocusedTimer);
      this.unfocusedTimer = null;
    }
  }

  dispose() {
    this.disposed = true;
    this.#clearTimers();
    this.pendingFocusedOps.length = 0;
    this.pendingUnfocusedOps.length = 0;
    this.trackedSessions.clear();
    this.lastSummaries.clear();
    this.needsCatchup.clear();
  }
}
