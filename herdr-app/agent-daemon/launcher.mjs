#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs as parseCliArgs } from "node:util";
import { computeDaemonCodeMtime, computeHostCodeMtime, loadConfig } from "./src/config.mjs";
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

function syntaxCheckDaemonFiles(rootDir = __dirname) {
  const files = [];
  const scan = (target) => {
    let entries;
    try {
      entries = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(target, ent.name);
      if (ent.isDirectory()) scan(full);
      else if (ent.isFile() && ent.name.endsWith(".mjs")) files.push(full);
    }
  };
  scan(path.join(rootDir, "src"));
  for (const file of files) {
    const res = spawnSync(process.execPath, ["--check", file], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || `Syntax check failed for ${file}`).trim();
      return { ok: false, file, error: detail };
    }
  }
  return { ok: true };
}

async function probeHealth(state, timeoutMs = 1000) {
  if (!state?.httpUrl || !Number.isInteger(state.pid) || !state.token) return null;
  if (!isPidAlive(state.pid)) return null;
  try {
    const res = await fetch(`${state.httpUrl}/health`, {
      headers: { Authorization: `Bearer ${state.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.ok || data.pid !== state.pid) return null;
    const codeMtime = Number.isFinite(data.codeMtime) ? data.codeMtime : state.codeMtime || 0;
    const hostCodeMtime = Number.isFinite(data.hostCodeMtime)
      ? data.hostCodeMtime
      : state.hostCodeMtime || 0;
    const sessionCount = Number.isInteger(data.sessionCount) ? data.sessionCount : 0;
    const busySessionCount = Number.isInteger(data.busySessionCount) ? data.busySessionCount : 0;
    const reloadGeneration = Number.isInteger(data.reloadGeneration)
      ? data.reloadGeneration
      : state.reloadGeneration || 0;
    const supportsHotReload = Boolean(data.supportsHotReload);
    const stale = !codeMtime || computeDaemonCodeMtime() > codeMtime;
    const hostStale = !hostCodeMtime || computeHostCodeMtime() > hostCodeMtime;
    return {
      ...state,
      codeMtime,
      hostCodeMtime,
      reloadGeneration,
      supportsHotReload,
      sessionCount,
      busySessionCount,
      stale,
      hostStale,
    };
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

async function waitForDaemon(stateFile, timeoutMs = 8000, excludePid = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = readState(stateFile);
    if (state && (!excludePid || state.pid !== excludePid)) {
      const healthy = await probeHealth(state, 500);
      if (healthy) return healthy;
    }
    await delay(50);
  }
  throw new Error(`Timed out waiting for agent daemon state at ${stateFile}`);
}

function buildEffectiveConfig(options = {}) {
  const effectiveEnv = { ...process.env };
  if (options.dataDir) {
    effectiveEnv.AGENT_DAEMON_DATA_DIR = options.dataDir;
    if (!options.mobileTokensFile) delete effectiveEnv.AGENT_DAEMON_MOBILE_TOKENS_FILE;
    if (!options.mediaCacheDir) delete effectiveEnv.AGENT_DAEMON_MEDIA_CACHE_DIR;
  }
  if (options.appHome) {
    effectiveEnv.HERDR_APP_HOME = options.appHome;
    if (!options.fileEventsPath) delete effectiveEnv.AGENT_DAEMON_FILE_EVENTS;
  }
  if (options.piDir) effectiveEnv.PI_CODING_AGENT_DIR = options.piDir;
  if (options.mediaCacheDir) effectiveEnv.AGENT_DAEMON_MEDIA_CACHE_DIR = options.mediaCacheDir;
  if (options.mobileTokensFile) effectiveEnv.AGENT_DAEMON_MOBILE_TOKENS_FILE = options.mobileTokensFile;
  return { ...loadConfig(effectiveEnv), ...options };
}

function spawnDetachedDaemon(config) {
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
      ...(config.agyBinary ? { AGENT_DAEMON_AGY_BINARY: config.agyBinary } : {}),
      ...(config.opencodeBinary ? { AGENT_DAEMON_OPENCODE_BINARY: config.opencodeBinary } : {}),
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
  return child;
}

export async function ensureDaemonRunning(options = {}) {
  const config = buildEffectiveConfig(options);
  fs.mkdirSync(config.dataDir, { recursive: true });

  const existing = await probeHealth(readState(config.stateFile));
  if (existing && (!existing.stale || existing.sessionCount > 0 || options.autoRestartIfStale === false)) {
    return existing;
  }

  const lockFd = acquireLock(config.lockFile);
  if (lockFd === null) {
    return waitForDaemon(config.stateFile, 8000);
  }

  try {
    const rechecked = await probeHealth(readState(config.stateFile));
    if (rechecked) {
      if (!rechecked.stale || rechecked.sessionCount > 0 || options.autoRestartIfStale === false) {
        return rechecked;
      }
      await stopDaemon(config);
    }

    try {
      if (fs.existsSync(config.stateFile)) fs.unlinkSync(config.stateFile);
    } catch {
      // Ignore stale cleanup failure.
    }

    spawnDetachedDaemon(config);
    return await waitForDaemon(config.stateFile, 8000);
  } finally {
    releaseLock(config.lockFile, lockFd);
  }
}

async function stopDaemon(config, { preserveSessions = false, reason = undefined } = {}) {
  const state = await probeHealth(readState(config.stateFile));
  if (!state) return { ok: true, stopped: false, reason: "not_running" };

  let shutdownRequested = false;
  let preserved = false;
  try {
    const body = preserveSessions
      ? { preserveSessions: true, ...(reason ? { reason } : {}) }
      : {};
    const res = await fetch(`${state.httpUrl}/shutdown`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(preserveSessions ? 8000 : 2000),
    });
    shutdownRequested = res.ok;
    if (res.ok) {
      const data = await res.json().catch(() => null);
      preserved = Boolean(data?.preserveSessions);
    }
  } catch {
    // Fall through to PID check and force kill if needed.
  }

  const waitBudgetMs = preserveSessions ? 10000 : 4000;
  const deadline = Date.now() + waitBudgetMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(state.pid)) {
      removeStateIfOwned(config.stateFile, state.pid);
      return { ok: true, stopped: true, pid: state.pid, forced: false, preserved };
    }
    await delay(50);
  }

  forceKillPid(state.pid);
  const killDeadline = Date.now() + 2000;
  while (Date.now() < killDeadline) {
    if (!isPidAlive(state.pid)) {
      removeStateIfOwned(config.stateFile, state.pid);
      return {
        ok: true,
        stopped: true,
        pid: state.pid,
        forced: true,
        preserved,
        shutdownRequested,
      };
    }
    await delay(50);
  }

  return { ok: false, stopped: false, pid: state.pid, reason: "timeout" };
}

export async function reloadDaemon(options = {}) {
  const config = buildEffectiveConfig(options);
  fs.mkdirSync(config.dataDir, { recursive: true });

  const syntax = syntaxCheckDaemonFiles(__dirname);
  if (!syntax.ok) {
    return { ok: false, reloaded: false, reason: "syntax_error", file: syntax.file, error: syntax.error };
  }

  const callerSessionId =
    typeof options.callerSessionId === "string" && options.callerSessionId.trim()
      ? options.callerSessionId.trim()
      : typeof process.env.AGENT_SESSION_ID === "string" && process.env.AGENT_SESSION_ID.trim()
        ? process.env.AGENT_SESSION_ID.trim()
        : null;
  const fullRestartRequested = options.full === true || options.restart === true;
  const reopenIdleSessions = options.reopenIdleSessions !== false;
  const waitForRestore = options.waitForRestore !== false;
  const force = options.force === true;

  const existing = await probeHealth(readState(config.stateFile), 2000);
  if (!existing) {
    const started = await ensureDaemonRunning(options);
    return { ok: true, reloaded: true, mode: "started", ...started };
  }

  const needFullRestart =
    fullRestartRequested || !existing.supportsHotReload || existing.hostStale;

  if (!needFullRestart) {
    try {
      const res = await fetch(`${existing.httpUrl}/reload`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${existing.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          reopenIdleSessions,
          waitForRestore,
          ...(callerSessionId ? { callerSessionId } : {}),
        }),
        signal: AbortSignal.timeout(30000),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) {
        return data;
      }
      return {
        ok: false,
        reloaded: false,
        mode: "hot",
        status: res.status,
        error: data?.error || `HTTP ${res.status}`,
      };
    } catch (err) {
      return {
        ok: false,
        reloaded: false,
        mode: "hot",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Full checkpoint-and-restart path: guard against killing an active caller session inside this daemon.
  if (callerSessionId && !force) {
    try {
      const sessRes = await fetch(`${existing.httpUrl}/sessions`, {
        headers: { Authorization: `Bearer ${existing.token}` },
        signal: AbortSignal.timeout(2000),
      });
      if (sessRes.ok) {
        const sessData = await sessRes.json().catch(() => null);
        const sessions = Array.isArray(sessData?.sessions) ? sessData.sessions : [];
        if (sessions.some((s) => s && s.id === callerSessionId)) {
          return {
            ok: false,
            reloaded: false,
            mode: "restart",
            reason: "caller_session_active",
            error:
              "Full process restart would terminate the active caller session running inside agent-daemon. " +
              "Run restart from an external terminal or pass --force.",
          };
        }
      }
    } catch {
      // Proceed if session probe failed.
    }
  }

  const lockFd = acquireLock(config.lockFile);
  if (lockFd === null) {
    const fresh = await waitForDaemon(config.stateFile, 10000);
    return { ok: true, reloaded: true, mode: "waited", ...fresh };
  }

  try {
    const oldPid = existing.pid;
    const stopRes = await stopDaemon(config, {
      preserveSessions: true,
      reason: "Daemon restarting",
    });
    if (!stopRes.ok) {
      return {
        ok: false,
        reloaded: false,
        mode: "restart",
        error: `Failed to stop previous daemon (pid=${oldPid})`,
      };
    }

    try {
      if (fs.existsSync(config.stateFile)) fs.unlinkSync(config.stateFile);
    } catch {
      // Ignore cleanup failure.
    }

    spawnDetachedDaemon(config);
    const fresh = await waitForDaemon(config.stateFile, 10000, oldPid);
    return {
      ok: true,
      reloaded: true,
      mode: "restart",
      previousPid: oldPid,
      preservedSessions: Boolean(stopRes.preserved),
      ...fresh,
    };
  } finally {
    releaseLock(config.lockFile, lockFd);
  }
}

function parseArgs(argv) {
  const { values } = parseCliArgs({
    args: argv,
    strict: false,
    options: {
      status: { type: "boolean" },
      stop: { type: "boolean" },
      reload: { type: "boolean" },
      restart: { type: "boolean" },
      full: { type: "boolean" },
      force: { type: "boolean" },
      "no-reopen": { type: "boolean" },
      "no-wait": { type: "boolean" },
      foreground: { type: "boolean" },
      port: { type: "string" },
    },
  });
  let mode = "ensure";
  if (values.status) mode = "status";
  else if (values.stop) mode = "stop";
  else if (values.reload || values.restart) mode = "reload";
  else if (values.foreground) mode = "foreground";
  const port = typeof values.port === "string" ? Number.parseInt(values.port, 10) : undefined;
  return {
    mode,
    port,
    restart: Boolean(values.restart),
    full: Boolean(values.full),
    force: Boolean(values.force),
    reopenIdleSessions: !values["no-reopen"],
    waitForRestore: !values["no-wait"],
  };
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
  } else if (args.mode === "reload") {
    const res = await reloadDaemon({
      ...overrides,
      restart: args.restart,
      full: args.full,
      force: args.force,
      reopenIdleSessions: args.reopenIdleSessions,
      waitForRestore: args.waitForRestore,
    });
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
