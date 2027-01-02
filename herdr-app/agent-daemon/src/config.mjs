import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DAEMON_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function computeDaemonCodeMtime(rootDir = DAEMON_ROOT_DIR) {
  let maxMtime = 0;
  const scan = (target) => {
    let entries;
    try {
      entries = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(target, ent.name);
      if (ent.isDirectory()) {
        scan(full);
      } else if (ent.isFile() && ent.name.endsWith(".mjs")) {
        try {
          const m = Math.floor(fs.statSync(full).mtimeMs);
          if (m > maxMtime) maxMtime = m;
        } catch {
          // Ignore transient stat error.
        }
      }
    }
  };
  scan(path.join(rootDir, "src"));
  try {
    const m = Math.floor(fs.statSync(path.join(rootDir, "launcher.mjs")).mtimeMs);
    if (m > maxMtime) maxMtime = m;
  } catch {
    // Ignore missing launcher.
  }
  return maxMtime;
}

export function computeHostCodeMtime(rootDir = DAEMON_ROOT_DIR) {
  try {
    return Math.floor(fs.statSync(path.join(rootDir, "src", "daemon.mjs")).mtimeMs);
  } catch {
    return 0;
  }
}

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

export function parseAllowedTailscaleUsers(raw) {
  const items = Array.isArray(raw)
    ? raw.map((u) => String(u).trim().toLowerCase()).filter(Boolean)
    : typeof raw === "string" && raw.trim()
      ? raw
          .split(",")
          .map((u) => u.trim().toLowerCase())
          .filter(Boolean)
      : [];
  return Array.from(new Set(items));
}

export function resolveDefaultOtaDir(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "kelpie-mobile", "ota");
  }
  return path.join(os.homedir(), ".local", "share", "kelpie-mobile", "ota");
}

export function resolveOpencodeBinary(
  configured,
  env = process.env,
  platform = process.platform
) {
  const isFile = (p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const findSiblingExe = (cmdPath) => {
    const candidate = path.join(
      path.dirname(cmdPath),
      "node_modules",
      "@opencode",
      "cli",
      "bin",
      "opencode.exe"
    );
    return isFile(candidate) ? candidate : null;
  };
  const getPathDirs = () => {
    const rawPath = env.PATH ?? env.Path ?? "";
    if (typeof rawPath !== "string" || !rawPath) return [];
    const sep = platform === "win32" ? ";" : ":";
    return rawPath
      .split(sep)
      .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
      .filter(Boolean);
  };

  const trimmed = typeof configured === "string" ? configured.trim() : "";
  if (trimmed) {
    if (platform === "win32" && /\.(?:cmd|bat)$/i.test(trimmed)) {
      if (path.isAbsolute(trimmed)) {
        const sibling = findSiblingExe(trimmed);
        if (sibling) return sibling;
      } else {
        for (const dir of getPathDirs()) {
          const full = path.join(dir, trimmed);
          if (isFile(full)) {
            const sibling = findSiblingExe(full);
            if (sibling) return sibling;
            return full;
          }
        }
      }
    }
    return trimmed;
  }

  if (platform !== "win32") {
    return "opencode";
  }

  const dirs = getPathDirs();
  for (const dir of dirs) {
    const exePath = path.join(dir, "opencode.exe");
    if (isFile(exePath)) return exePath;
  }
  let firstCmd = null;
  for (const dir of dirs) {
    const cmdPath = path.join(dir, "opencode.cmd");
    if (isFile(cmdPath)) {
      const sibling = findSiblingExe(cmdPath);
      if (sibling) return sibling;
      if (!firstCmd) firstCmd = cmdPath;
    }
  }
  if (firstCmd) return firstCmd;
  return "opencode.exe";
}

export function resolveCodexBinary(
  configured,
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir()
) {
  const isFile = (p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const getPathDirs = () => {
    const rawPath = env.PATH ?? env.Path ?? "";
    if (typeof rawPath !== "string" || !rawPath) return [];
    const sep = platform === "win32" ? ";" : ":";
    return rawPath
      .split(sep)
      .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
      .filter(Boolean);
  };

  const trimmed = typeof configured === "string" ? configured.trim() : "";
  if (trimmed) {
    return trimmed;
  }

  const exeName = platform === "win32" ? "codex.exe" : "codex";
  for (const dir of getPathDirs()) {
    const full = path.join(dir, exeName);
    if (isFile(full)) return full;
  }

  if (platform === "win32") {
    const standalone = path.join(
      homeDir,
      ".codex",
      "packages",
      "standalone",
      "current",
      "bin",
      "codex.exe"
    );
    if (isFile(standalone)) return standalone;
    return "codex.exe";
  }

  const standalonePosix = path.join(
    homeDir,
    ".codex",
    "packages",
    "standalone",
    "current",
    "bin",
    "codex"
  );
  if (isFile(standalonePosix)) return standalonePosix;
  return "codex";
}

export function resolveClaudeBinary(
  configured,
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir()
) {
  const isFile = (p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const getPathDirs = () => {
    const rawPath = env.PATH ?? env.Path ?? "";
    if (typeof rawPath !== "string" || !rawPath) return [];
    const sep = platform === "win32" ? ";" : ":";
    return rawPath
      .split(sep)
      .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
      .filter(Boolean);
  };

  const trimmed = typeof configured === "string" ? configured.trim() : "";
  if (trimmed) {
    return trimmed;
  }

  const names = platform === "win32" ? ["claude.exe", "claude.cmd", "claude"] : ["claude"];
  for (const dir of getPathDirs()) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (isFile(full)) return full;
    }
  }

  const localBin = path.join(
    homeDir,
    ".local",
    "bin",
    platform === "win32" ? "claude.exe" : "claude"
  );
  if (isFile(localBin)) return localBin;
  return platform === "win32" ? "claude.exe" : "claude";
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
  const totpFile =
    env.AGENT_DAEMON_TOTP_FILE?.trim() || path.join(dataDir, "totp.json");
  const fileEventsPath = env.AGENT_DAEMON_FILE_EVENTS?.trim() || path.join(appHome, "data", "file-events.jsonl");
  const piLauncherPath = env.AGENT_DAEMON_PI_LAUNCHER?.trim() || path.join(piDir, "bin", "pi-launcher.js");
  const agyBinary =
    env.AGENT_DAEMON_AGY_BINARY?.trim() || (process.platform === "win32" ? "agy.exe" : "agy");
  const herdrAppBinary = env.AGENT_DAEMON_HERDR_APP_BINARY?.trim() || "herdr-app";
  const host = env.AGENT_DAEMON_HOST?.trim() || "127.0.0.1";
  if (!isLoopbackHost(host)) {
    throw new Error(`AGENT_DAEMON_HOST must be a loopback address, got: ${host}`);
  }

  const fileConfig = readDataDirConfig(dataDir);
  const configuredOpencodeBinary =
    env.AGENT_DAEMON_OPENCODE_BINARY?.trim() ||
    (typeof fileConfig.opencodeBinary === "string" && fileConfig.opencodeBinary.trim()) ||
    "";
  const opencodeBinary = resolveOpencodeBinary(configuredOpencodeBinary, env, process.platform);
  const configuredCodexBinary =
    env.AGENT_DAEMON_CODEX_BINARY?.trim() ||
    (typeof fileConfig.codexBinary === "string" && fileConfig.codexBinary.trim()) ||
    "";
  const codexBinary = resolveCodexBinary(configuredCodexBinary, env, process.platform);
  const configuredClaudeBinary =
    env.AGENT_DAEMON_CLAUDE_BINARY?.trim() ||
    (typeof fileConfig.claudeBinary === "string" && fileConfig.claudeBinary.trim()) ||
    "";
  const claudeBinary = resolveClaudeBinary(configuredClaudeBinary, env, process.platform);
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
  let coalesceMs = 16;
  if (rawCoalesce) {
    const parsedCoalesce = Number.parseInt(rawCoalesce, 10);
    coalesceMs = Number.isInteger(parsedCoalesce) && parsedCoalesce >= 0 ? parsedCoalesce : 16;
  } else if (Number.isInteger(fileConfig.coalesceMs) && fileConfig.coalesceMs >= 0) {
    coalesceMs = fileConfig.coalesceMs;
  }

  const rawWsPing = env.AGENT_DAEMON_WS_PING_MS?.trim();
  let wsPingIntervalMs = 25000;
  if (rawWsPing) {
    const parsedWsPing = Number.parseInt(rawWsPing, 10);
    wsPingIntervalMs = Number.isInteger(parsedWsPing) && parsedWsPing >= 0 ? parsedWsPing : 25000;
  } else if (Number.isInteger(fileConfig.wsPingIntervalMs) && fileConfig.wsPingIntervalMs >= 0) {
    wsPingIntervalMs = fileConfig.wsPingIntervalMs;
  }

  const allowedHosts =
    env.AGENT_DAEMON_ALLOWED_HOSTS !== undefined
      ? parseAllowedHosts(env.AGENT_DAEMON_ALLOWED_HOSTS)
      : parseAllowedHosts(fileConfig.allowedHosts);

  const allowedTailscaleUsers =
    env.AGENT_DAEMON_ALLOWED_TAILSCALE_USERS !== undefined
      ? parseAllowedTailscaleUsers(env.AGENT_DAEMON_ALLOWED_TAILSCALE_USERS)
      : parseAllowedTailscaleUsers(fileConfig.allowedTailscaleUsers);

  const otaDir =
    env.AGENT_DAEMON_OTA_DIR?.trim() ||
    (typeof fileConfig.otaDir === "string" && fileConfig.otaDir.trim()) ||
    resolveDefaultOtaDir(env);

  const rawAllowTailscale = env.AGENT_DAEMON_ALLOW_TAILSCALE?.trim();
  let allowTailscale = true;
  if (rawAllowTailscale) {
    allowTailscale = rawAllowTailscale !== "0";
  } else if (typeof fileConfig.allowTailscale === "boolean") {
    allowTailscale = fileConfig.allowTailscale;
  }

  return {
    appHome,
    piDir,
    dataDir,
    mediaCacheDir,
    stateFile,
    lockFile,
    configFile,
    mobileTokensFile,
    totpFile,
    otaDir,
    fileEventsPath,
    piLauncherPath,
    agyBinary,
    opencodeBinary,
    codexBinary,
    claudeBinary,
    herdrAppBinary,
    host,
    port,
    coalesceMs,
    wsPingIntervalMs,
    allowedHosts,
    allowedTailscaleUsers,
    allowTailscale,
    protocolVersion: 1,
    daemonVersion: "0.1.0",
  };
}
