#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./src/config.mjs";
import { startDaemon } from "./src/daemon.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const daemonEntry = path.join(__dirname, "src", "daemon.mjs");

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readState(stateFile) {
  try {
    if (!fs.existsSync(stateFile)) return null;
    const data = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

function removeStateIfOwned(stateFile, pid) {
  try {
    if (!fs.existsSync(stateFile)) return;
    const current = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (current?.pid === pid) {
      fs.unlinkSync(stateFile);
    }
  } catch {
    // Ignore cleanup errors.
  }
}

function forceKillPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Ignore already-dead process.
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function probeHealth(state, timeoutMs = 1000) {
  if (!state?.httpUrl || !Number.isInteger(state.pid) || !state.token) return null;
  if (!isPidAlive(state.pid)) return null;
  try {
    const res = await fetchWithTimeout(
      `${state.httpUrl}/health`,
      { headers: { Authorization: `Bearer ${state.token}` } },
      timeoutMs
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.ok || data.pid !== state.pid) return null;
    return state;
  } catch {
    return null;
  }
}

function acquireLock(lockFile) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
      return fd;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const info = JSON.parse(fs.readFileSync(lockFile, "utf8"));
        const stale = !isPidAlive(info?.pid) || Date.now() - (info?.ts ?? 0) > 15000;
        if (stale) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {
        try {
          fs.unlinkSync(lockFile);
          continue;
        } catch {
          // Another process raced us; let caller wait for state.
        }
      }
      return null;
    }
  }
  return null;
}

function releaseLock(lockFile, fd) {
  if (fd !== null && fd !== undefined) {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error.
    }
    try {
      fs.unlinkSync(lockFile);
    } catch {
      // Ignore unlink error.
    }
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDaemon(stateFile, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = readState(stateFile);
    if (state) {
      const healthy = await probeHealth(state, 500);
      if (healthy) return healthy;
    }
    await delay(50);
  }
  throw new Error(`Timed out waiting for agent daemon state at ${stateFile}`);
}

export async function ensureDaemonRunning(options = {}) {
  const effectiveEnv = { ...process.env };
  if (options.dataDir) effectiveEnv.AGENT_DAEMON_DATA_DIR = options.dataDir;
  if (options.appHome) effectiveEnv.HERDR_APP_HOME = options.appHome;
  if (options.piDir) effectiveEnv.PI_CODING_AGENT_DIR = options.piDir;
  if (options.mediaCacheDir) effectiveEnv.AGENT_DAEMON_MEDIA_CACHE_DIR = options.mediaCacheDir;
  if (options.mobileTokensFile) effectiveEnv.AGENT_DAEMON_MOBILE_TOKENS_FILE = options.mobileTokensFile;
  const config = { ...loadConfig(effectiveEnv), ...options };
  fs.mkdirSync(config.dataDir, { recursive: true });

  const existing = await probeHealth(readState(config.stateFile));
  if (existing) return existing;

  const lockFd = acquireLock(config.lockFile);
  if (lockFd === null) {
    return waitForDaemon(config.stateFile, 8000);
  }

  try {
    const rechecked = await probeHealth(readState(config.stateFile));
    if (rechecked) return rechecked;

    try {
      if (fs.existsSync(config.stateFile)) fs.unlinkSync(config.stateFile);
    } catch {
      // Ignore stale cleanup failure.
    }

    const child = spawn(process.execPath, [daemonEntry], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        HERDR_APP_HOME: config.appHome,
        PI_CODING_AGENT_DIR: config.piDir,
        AGENT_DAEMON_DATA_DIR: config.dataDir,
        ...(config.mediaCacheDir ? { AGENT_DAEMON_MEDIA_CACHE_DIR: config.mediaCacheDir } : {}),
        ...(config.mobileTokensFile
          ? { AGENT_DAEMON_MOBILE_TOKENS_FILE: config.mobileTokensFile }
          : {}),
        AGENT_DAEMON_FILE_EVENTS: config.fileEventsPath,
        AGENT_DAEMON_PI_LAUNCHER: config.piLauncherPath,
        AGENT_DAEMON_HOST: config.host,
        AGENT_DAEMON_PORT: String(config.port),
        AGENT_DAEMON_COALESCE_MS: String(config.coalesceMs),
        AGENT_DAEMON_WS_PING_MS: String(config.wsPingIntervalMs ?? 25000),
        AGENT_DAEMON_ALLOWED_HOSTS: Array.isArray(config.allowedHosts)
          ? config.allowedHosts.join(",")
          : "",
        AGENT_DAEMON_ALLOW_TAILSCALE: config.allowTailscale === false ? "0" : "1",
      },
    });
    child.unref();

    return await waitForDaemon(config.stateFile, 8000);
  } finally {
    releaseLock(config.lockFile, lockFd);
  }
}

async function stopDaemon(config) {
  const state = await probeHealth(readState(config.stateFile));
  if (!state) return { ok: true, stopped: false, reason: "not_running" };

  let shutdownRequested = false;
  try {
    const res = await fetchWithTimeout(
      `${state.httpUrl}/shutdown`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${state.token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
      2000
    );
    shutdownRequested = res.ok;
  } catch {
    // Fall through to PID check and force kill if needed.
  }

  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (!isPidAlive(state.pid)) {
      removeStateIfOwned(config.stateFile, state.pid);
      return { ok: true, stopped: true, pid: state.pid, forced: false };
    }
    await delay(50);
  }

  forceKillPid(state.pid);
  const killDeadline = Date.now() + 2000;
  while (Date.now() < killDeadline) {
    if (!isPidAlive(state.pid)) {
      removeStateIfOwned(config.stateFile, state.pid);
      return { ok: true, stopped: true, pid: state.pid, forced: true, shutdownRequested };
    }
    await delay(50);
  }

  return { ok: false, stopped: false, pid: state.pid, reason: "timeout" };
}

function parseArgs(argv) {
  const opts = { mode: "ensure", port: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--status") opts.mode = "status";
    else if (a === "--stop") opts.mode = "stop";
    else if (a === "--foreground") opts.mode = "foreground";
    else if (a === "--port" && argv[i + 1]) {
      opts.port = Number.parseInt(argv[++i], 10);
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const overrides = args.port !== undefined && Number.isInteger(args.port) ? { port: args.port } : {};
  const config = { ...loadConfig(), ...overrides };

  if (args.mode === "foreground") {
    startDaemon(overrides).catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
  } else if (args.mode === "status") {
    const state = await probeHealth(readState(config.stateFile));
    if (!state) {
      console.log(JSON.stringify({ running: false }));
      process.exit(1);
    }
    console.log(JSON.stringify({ running: true, ...state }));
  } else if (args.mode === "stop") {
    const res = await stopDaemon(config);
    console.log(JSON.stringify(res));
    process.exit(res.ok ? 0 : 1);
  } else {
    ensureDaemonRunning(overrides)
      .then((state) => {
        console.log(JSON.stringify(state));
      })
      .catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      });
  }
}
