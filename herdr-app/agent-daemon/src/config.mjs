import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHost(host) {
  if (typeof host !== "string") return false;
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export function resolveAppHome(env = process.env) {
  return env.HERDR_APP_HOME?.trim() || path.join(os.homedir(), ".config", "herdr-app");
}

export function resolvePiDir(env = process.env) {
  return env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".config", "pi");
}

export function readDataDirConfig(dataDir) {
  if (!dataDir) return {};
  const configFile = path.join(dataDir, "config.json");
  try {
    if (!fs.existsSync(configFile)) return {};
    const parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function parseAllowedHosts(raw) {
  if (Array.isArray(raw)) {
    return raw.map((h) => String(h).trim().toLowerCase()).filter(Boolean);
  }
  if (typeof raw !== "string" || !raw.trim()) return [];
  return raw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

export function loadConfig(env = process.env) {
  const appHome = resolveAppHome(env);
  const piDir = resolvePiDir(env);
  const dataDir = env.AGENT_DAEMON_DATA_DIR?.trim() || path.join(appHome, "data", "agent-daemon");
  const mediaCacheDir = env.AGENT_DAEMON_MEDIA_CACHE_DIR?.trim() || path.join(dataDir, "media-cache");
  const stateFile = path.join(dataDir, "state.json");
  const lockFile = path.join(dataDir, "daemon.lock");
  const configFile = path.join(dataDir, "config.json");
  const mobileTokensFile =
    env.AGENT_DAEMON_MOBILE_TOKENS_FILE?.trim() || path.join(dataDir, "mobile-tokens.json");
  const fileEventsPath = env.AGENT_DAEMON_FILE_EVENTS?.trim() || path.join(appHome, "data", "file-events.jsonl");
  const piLauncherPath = env.AGENT_DAEMON_PI_LAUNCHER?.trim() || path.join(piDir, "bin", "pi-launcher.js");
  const agyBinary =
    env.AGENT_DAEMON_AGY_BINARY?.trim() || (process.platform === "win32" ? "agy.exe" : "agy");
  const host = env.AGENT_DAEMON_HOST?.trim() || "127.0.0.1";
  if (!isLoopbackHost(host)) {
    throw new Error(`AGENT_DAEMON_HOST must be a loopback address, got: ${host}`);
  }

  const fileConfig = readDataDirConfig(dataDir);
  const rawPort = env.AGENT_DAEMON_PORT?.trim();
  let port = 0;
  if (rawPort) {
    const parsedPort = Number.parseInt(rawPort, 10);
    port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 0;
  } else if (
    Number.isInteger(fileConfig.port) &&
    fileConfig.port >= 0 &&
    fileConfig.port <= 65535
  ) {
    port = fileConfig.port;
  }

  const rawCoalesce = env.AGENT_DAEMON_COALESCE_MS?.trim();
  const parsedCoalesce = rawCoalesce ? Number.parseInt(rawCoalesce, 10) : 33;
  const coalesceMs = Number.isInteger(parsedCoalesce) && parsedCoalesce >= 0 ? parsedCoalesce : 33;

  const rawWsPing = env.AGENT_DAEMON_WS_PING_MS?.trim();
  const parsedWsPing = rawWsPing ? Number.parseInt(rawWsPing, 10) : 25000;
  const wsPingIntervalMs =
    Number.isInteger(parsedWsPing) && parsedWsPing >= 0 ? parsedWsPing : 25000;

  const allowedHosts = parseAllowedHosts(env.AGENT_DAEMON_ALLOWED_HOSTS);
  const allowTailscale = env.AGENT_DAEMON_ALLOW_TAILSCALE?.trim() !== "0";

  return {
    appHome,
    piDir,
    dataDir,
    mediaCacheDir,
    stateFile,
    lockFile,
    configFile,
    mobileTokensFile,
    fileEventsPath,
    piLauncherPath,
    agyBinary,
    host,
    port,
    coalesceMs,
    wsPingIntervalMs,
    allowedHosts,
    allowTailscale,
    protocolVersion: 1,
    daemonVersion: "0.1.0",
  };
}
