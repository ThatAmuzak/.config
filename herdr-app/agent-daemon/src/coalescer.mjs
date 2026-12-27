// Event-driven delta coalescer: only arms a timer while buffered deltas exist.
// Zero timers run while idle.

export class DeltaCoalescer {
  constructor(windowMs, emit) {
    this.windowMs = Math.max(0, Number.isFinite(windowMs) ? windowMs : 33);
    this.emit = emit;
    this.timer = null;
    this.buffer = [];
    this.indexByKey = new Map();
  }

  push(event) {
    if (!event) return;
    if (this.windowMs === 0) {
      this.emit(event);
      return;
    }

    const key = coalesceKey(event);
    if (!key) {
      // Preserve strict causal ordering: flush queued deltas before structural events.
      this.flush();
      this.emit(event);
      return;
    }

    const existingIdx = this.indexByKey.get(key);
    if (existingIdx !== undefined) {
      const prev = this.buffer[existingIdx];
      this.buffer[existingIdx] = mergeEvents(prev, event);
    } else {
      this.indexByKey.set(key, this.buffer.length);
      this.buffer.push(event);
    }

    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.windowMs);
      if (typeof this.timer.unref === "function") this.timer.unref();
    }
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.buffer.length === 0) return;
    const events = this.buffer;
    this.buffer = [];
    this.indexByKey.clear();
    for (const ev of events) {
      this.emit(ev);
    }
  }

  dispose() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.buffer = [];
    this.indexByKey.clear();
  }

  hasPending() {
    return this.buffer.length > 0 || this.timer !== null;
  }
}

function coalesceKey(event) {
  switch (event.type) {
    case "text_delta":
      return `text:${event.messageId ?? ""}:${event.contentIndex ?? 0}`;
    case "thinking_delta":
      return `thinking:${event.messageId ?? ""}:${event.contentIndex ?? 0}`;
    case "tool_update":
      return `tool_update:${event.toolCallId ?? ""}`;
    case "usage_update":
      return "usage_update";
    default:
      return null;
  }
}

function mergeEvents(prev, next) {
  if (prev.type === "text_delta" || prev.type === "thinking_delta") {
    return {
      ...next,
      delta: `${prev.delta ?? ""}${next.delta ?? ""}`,
    };
  }
  if (prev.type === "tool_update") {
    return {
      ...prev,
      ...next,
      args: next.args ?? prev.args,
      partialOutput: next.partialOutput ?? prev.partialOutput,
      output: next.output ?? prev.output,
      diffs: next.diffs ?? prev.diffs,
    };
  }
  if (prev.type === "usage_update") {
    return {
      ...prev,
      ...next,
      usage: { ...(prev.usage ?? {}), ...(next.usage ?? {}) },
    };
  }
  return next;
}
