// Shared harness classification sets used across agent-daemon modules.
export const ALL_HARNESSES = Object.freeze(["pi", "agy", "opencode", "codex", "claude"]);

// Harnesses whose provider prefix matches the harness id when omitted.
export const SELF_PROVIDER_HARNESSES = new Set(["agy", "codex", "claude"]);

// Harnesses that accept an effort option and resume via native conversationId.
export const NATIVE_CONVERSATION_HARNESSES = new Set(["agy", "opencode", "codex", "claude"]);

export function isSelfProviderHarness(harness) {
  return SELF_PROVIDER_HARNESSES.has(String(harness || "").trim().toLowerCase());
}

export function isNativeConversationHarness(harness) {
  return NATIVE_CONVERSATION_HARNESSES.has(String(harness || "").trim().toLowerCase());
}
