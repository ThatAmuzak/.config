import fs from "node:fs";
import path from "node:path";
import { listClaudeSessionFiles } from "../adapters/claude-stream-json.mjs";
import { clampConversationLimit, listPiConversations, listWorkspaceFiles } from "../discovery.mjs";
import { isNativeConversationHarness } from "../harness-meta.mjs";

export function resolveModelsPayload({ registry, sessionId = "", includeStoreFallback = true }) {
  const activeEntry = sessionId ? registry.getSession(sessionId) : null;
  const models = registry.listAllModels({ includeStoreFallback });
  return {
    models,
    activeHarness: activeEntry?.harness ?? null,
    activeModel: activeEntry?.timeline?.meta?.model ?? null,
  };
}

export async function resolveConversationsPayload({
  registry,
  config,
  sessionId = "",
  harness = "",
  cwd = "",
  limit = 50,
}) {
  const activeEntry = sessionId ? registry.getSession(sessionId) : null;
  const resolvedHarness = String(harness || activeEntry?.harness || "pi").trim().toLowerCase();
  const resolvedCwd =
    typeof cwd === "string" && cwd.trim() ? cwd.trim() : activeEntry?.cwd || "";
  const clampedLimit = clampConversationLimit(limit);
  let conversations = [];
  if (isNativeConversationHarness(resolvedHarness)) {
    const target =
      activeEntry?.harness === resolvedHarness
        ? activeEntry
        : Array.from(registry.sessions.values()).find((e) => e.harness === resolvedHarness);
    if (target && typeof target.adapter.listConversations === "function") {
      conversations = await target.adapter.listConversations(
        resolvedCwd || target.cwd,
        clampedLimit
      );
    } else if (resolvedHarness === "claude") {
      conversations = listClaudeSessionFiles({
        claudeDir: config?.claudeDir,
        cwd: resolvedCwd,
        limit: clampedLimit,
      });
    }
  } else if (resolvedHarness === "pi") {
    conversations = listPiConversations({
      piDir: config.piDir,
      cwd: resolvedCwd,
      limit: clampedLimit,
    });
  }
  return { harness: resolvedHarness, cwd: resolvedCwd, conversations };
}

export async function resolveFilesPayload({
  registry,
  sessionId = "",
  cwd = "",
  query = "",
  limit = 200,
}) {
  const activeEntry = sessionId ? registry.getSession(sessionId) : null;
  const resolvedCwd =
    typeof cwd === "string" && cwd.trim() ? cwd.trim() : activeEntry?.cwd || "";
  const resolvedQuery = typeof query === "string" ? query : "";
  const resolvedLimit = Number.isInteger(limit) ? limit : 200;
  return listWorkspaceFiles({ cwd: resolvedCwd, query: resolvedQuery, limit: resolvedLimit });
}

export function statLocalFiles({ paths = [], cwd = "" } = {}) {
  const list = Array.isArray(paths) ? paths.slice(0, 256) : [];
  const baseCwd = typeof cwd === "string" && cwd.trim() ? cwd.trim() : "";
  const results = {};
  for (const raw of list) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    try {
      const candidate =
        !path.isAbsolute(raw) && baseCwd ? path.resolve(baseCwd, raw) : raw;
      const st = fs.statSync(candidate);
      results[raw] = { exists: true, isDir: st.isDirectory(), isFile: st.isFile() };
    } catch {
      results[raw] = { exists: false, isDir: false, isFile: false };
    }
  }
  return results;
}
