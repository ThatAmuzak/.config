import { spawn } from "node:child_process";
import path from "node:path";

const DEFAULT_MAX_STDERR_BYTES = 16 * 1024;

export function buildChildEnv(internal = {}, options = {}, id = "") {
  const env = { ...process.env };
  // Prevent nested harness extensions from emitting duplicate file events or overwriting shell state.
  delete env.HC_TERMINAL_ID;
  // Strip ambient daemon config vars so spawned agents and test subshells never inherit live host paths.
  for (const key of Object.keys(env)) {
    if (key.startsWith("AGENT_DAEMON_")) {
      delete env[key];
    }
  }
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

export function forceKillTree(child) {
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

export function createStderrRingBuffer(maxBytes = DEFAULT_MAX_STDERR_BYTES) {
  const chunks = [];
  let bytes = 0;
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      bytes += buf.length;
      while (bytes > maxBytes && chunks.length > 0) {
        const dropped = chunks.shift();
        bytes -= dropped.length;
      }
    },
    formatSuffix() {
      if (chunks.length === 0) return "";
      const text = Buffer.concat(chunks).toString("utf8").trim();
      return text ? ` | stderr: ${text.slice(-500)}` : "";
    },
  };
}

export function waitForExit(exitPromise, isExited, timeoutMs) {
  if (!exitPromise || isExited) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    exitPromise.finally(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

export function buildMediaCtx(config, cwd) {
  return {
    cacheDir:
      config?.mediaCacheDir ||
      (config?.dataDir ? path.join(config.dataDir, "media-cache") : null),
    appHome: config?.appHome || null,
    cwd,
  };
}

export function zeroUsageTotals(extra = {}) {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    ...extra,
  };
}
