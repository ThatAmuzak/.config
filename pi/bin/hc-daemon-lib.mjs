import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function isDaemonSessionId(ref) {
  return typeof ref === "string" && /^sess_[a-zA-Z0-9_-]+$/.test(ref.trim());
}

export function readDaemonState(appHome) {
  const statePath = path.join(appHome, "data", "agent-daemon", "state.json");
  try {
    if (!fs.existsSync(statePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return parsed?.httpUrl && parsed?.token ? parsed : null;
  } catch {
    return null;
  }
}

export async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 5000) {
  const res = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

export async function fetchDaemonSessions(state, timeoutMs = 2000) {
  if (!state) return null;
  try {
    const res = await fetchJsonWithTimeout(
      `${state.httpUrl}/sessions`,
      { headers: { Authorization: `Bearer ${state.token}` } },
      timeoutMs
    );
    if (!res.ok || !Array.isArray(res.data?.sessions)) return null;
    return res.data.sessions;
  } catch {
    return null;
  }
}

export function resolveHcTerminalInfo(ref) {
  if (!ref || isDaemonSessionId(ref)) return null;
  const res = spawnSync("hc", ["get", ref, "--json"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

export function resolveActiveHerdrSpace() {
  const res = spawnSync("herdr-app", ["status"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 2000,
  });
  if (res.status !== 0 || !res.stdout) return null;
  try {
    const parsed = JSON.parse(res.stdout);
    const space =
      parsed?.focused?.space ??
      parsed?.space ??
      parsed?.activeSpace ??
      null;
    return typeof space === "string" && space.trim() ? space.trim() : null;
  } catch {
    return null;
  }
}
