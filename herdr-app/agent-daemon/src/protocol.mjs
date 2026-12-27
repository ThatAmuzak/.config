export const PROTOCOL_VERSION = 1;

export const DEFAULT_CAPABILITIES = Object.freeze({
  streamsThinking: false,
  supportsSteer: false,
  supportsFollowUp: false,
  reportsCost: false,
  reportsCacheHit: false,
  reportsTps: false,
  reportsContextWindow: false,
  nativeDiffs: false,
  supportsModelSwitch: false,
  supportsEffortCycle: false,
});

export function normalizeCapabilities(partial = {}) {
  const caps = { ...DEFAULT_CAPABILITIES };
  for (const key of Object.keys(DEFAULT_CAPABILITIES)) {
    if (typeof partial[key] === "boolean") caps[key] = partial[key];
  }
  return caps;
}

export function createEmptyUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: null,
    totalTokens: 0,
    cacheHitRate: null,
    costUsd: null,
    contextTokens: null,
    contextWindow: null,
    contextPercent: null,
    tps: null,
    turnDurationMs: null,
  };
}

export function computeCacheHitRate(inputTokens, cacheReadTokens, cacheWriteTokens) {
  const input = Number.isFinite(inputTokens) ? Math.max(0, inputTokens) : 0;
  const cacheRead = Number.isFinite(cacheReadTokens) ? Math.max(0, cacheReadTokens) : 0;
  const cacheWrite = Number.isFinite(cacheWriteTokens) ? Math.max(0, cacheWriteTokens) : 0;
  const denom = input + cacheRead + cacheWrite;
  if (denom <= 0) return null;
  return cacheRead / denom;
}

export function computeContextPercent(contextTokens, contextWindow) {
  if (!Number.isFinite(contextTokens) || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return null;
  }
  return Math.max(0, Math.min(100, (contextTokens / contextWindow) * 100));
}

export function formatError(err) {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function makeEvent(sessionId, type, payload = {}) {
  return {
    sessionId,
    type,
    ts: Date.now(),
    ...payload,
  };
}
