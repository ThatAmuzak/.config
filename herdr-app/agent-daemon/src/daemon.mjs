import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_DIR_URL = pathToFileURL(path.resolve(__dirname)).href.replace(/\/?$/, "/");
const RUNTIME_URL = pathToFileURL(path.join(__dirname, "runtime.mjs")).href;
const CHECKPOINT_MAX_AGE_MS = 5 * 60 * 1000;
const DEFAULT_RESTORE_WAIT_MS = 15000;

const HOOK_STATE_KEY = "__KELPIE_DAEMON_RELOAD_STATE__";
const hookState = (globalThis[HOOK_STATE_KEY] ??= {
  installed: false,
  activeGen: 0,
  nextGenSeq: 0,
});

function extractGenFromUrl(url) {
  if (typeof url !== "string") return 0;
  const match = /[?&]gen=(\d+)/.exec(url);
  if (!match) return 0;
  const n = Number.parseInt(match[1], 10);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function installReloadHooksOnce() {
  if (hookState.installed) return;
  hookState.installed = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const gen = hookState.activeGen || extractGenFromUrl(context?.parentURL);
      const resolved = nextResolve(specifier, context);
      if (!gen || !resolved?.url) return resolved;
      const baseUrl = resolved.url.split("?")[0];
      if (
        baseUrl.startsWith(SRC_DIR_URL) &&
        baseUrl.endsWith(".mjs") &&
        !baseUrl.endsWith("/daemon.mjs") &&
        !resolved.url.includes("gen=")
      ) {
        const sep = resolved.url.includes("?") ? "&" : "?";
        return { ...resolved, url: `${resolved.url}${sep}gen=${gen}` };
      }
      return resolved;
    },
  });
}

installReloadHooksOnce();

async function loadRuntime(gen = 0) {
  if (!gen) {
    return import(RUNTIME_URL);
  }
  const prevGen = hookState.activeGen;
  hookState.activeGen = gen;
  try {
    return await import(`${RUNTIME_URL}?gen=${gen}`);
  } finally {
    hookState.activeGen = prevGen;
  }
}

function writeJsonFileAtomic(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function removeStateFileIfOwned(stateFile, pid) {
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

function consumeCheckpointFile(checkpointFile) {
  if (!checkpointFile || !fs.existsSync(checkpointFile)) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(checkpointFile, "utf8"));
  } catch {
    parsed = null;
  }
  try {
    fs.unlinkSync(checkpointFile);
  } catch {
    // Ignore cleanup failure.
  }
  if (!parsed || typeof parsed !== "object") return null;
  const savedAt = Number(parsed.savedAt) || 0;
  if (savedAt > 0 && Date.now() - savedAt > CHECKPOINT_MAX_AGE_MS) {
    return null;
  }
  return parsed;
}

function buildEffectiveEnv(configOverrides = {}) {
  const effectiveEnv = { ...process.env };
  if (configOverrides.dataDir) {
    effectiveEnv.AGENT_DAEMON_DATA_DIR = configOverrides.dataDir;
    if (!configOverrides.mobileTokensFile) delete effectiveEnv.AGENT_DAEMON_MOBILE_TOKENS_FILE;
    if (!configOverrides.totpFile) delete effectiveEnv.AGENT_DAEMON_TOTP_FILE;
    if (!configOverrides.mediaCacheDir) delete effectiveEnv.AGENT_DAEMON_MEDIA_CACHE_DIR;
  }
  if (configOverrides.appHome) {
    effectiveEnv.HERDR_APP_HOME = configOverrides.appHome;
    if (!configOverrides.fileEventsPath) delete effectiveEnv.AGENT_DAEMON_FILE_EVENTS;
  }
  if (configOverrides.piDir) effectiveEnv.PI_CODING_AGENT_DIR = configOverrides.piDir;
  return effectiveEnv;
}

function registerRuntimeAdapters(registry, runtime, { adapterFactory, adapterFactories } = {}) {
  registry.registerAdapter(
    "pi",
    adapterFactories?.pi || adapterFactory || ((ctx) => new runtime.PiRpcAdapter(ctx))
  );
  registry.registerAdapter(
    "agy",
    adapterFactories?.agy || ((ctx) => new runtime.AgyAcpAdapter(ctx))
  );
  registry.registerAdapter(
    "opencode",
    adapterFactories?.opencode || ((ctx) => new runtime.OpencodeAcpAdapter(ctx))
  );
  registry.registerAdapter(
    "codex",
    adapterFactories?.codex || ((ctx) => new runtime.CodexAppServerAdapter(ctx))
  );
  registry.registerAdapter(
    "claude",
    adapterFactories?.claude || ((ctx) => new runtime.ClaudeStreamJsonAdapter(ctx))
  );
}

export async function startDaemon(overrides = {}) {
  const {
    embedded,
    token: overrideToken,
    adapterFactory,
    adapterFactories,
    ...configOverrides
  } = overrides;

  const initialRuntime = await loadRuntime(0);
  let activeConfig = { ...initialRuntime.loadConfig(buildEffectiveEnv(configOverrides)), ...configOverrides };
  const checkpointFile = path.join(activeConfig.dataDir, "sessions-checkpoint.json");
  const checkpoint = consumeCheckpointFile(checkpointFile);

  const token =
    overrideToken ||
    (typeof checkpoint?.token === "string" && checkpoint.token.trim() ? checkpoint.token.trim() : null) ||
    crypto.randomBytes(24).toString("hex");
  const startedAt = new Date().toISOString();
  const hostCodeMtime = initialRuntime.computeHostCodeMtime();
  let currentCodeMtime = initialRuntime.computeDaemonCodeMtime();
  let reloadGeneration = 0;

  let activeRegistry = new initialRuntime.SessionRegistry(activeConfig);
  registerRuntimeAdapters(activeRegistry, initialRuntime, { adapterFactory, adapterFactories });

  // Synchronously register all checkpointed sessions BEFORE binding the HTTP port so
  // reconnecting desktop/mobile clients and auto-agents never see an empty/partial session list.
  const initialRestorePromises = [];
  if (Array.isArray(checkpoint?.sessions) && checkpoint.sessions.length > 0) {
    for (const cp of checkpoint.sessions) {
      const restored = activeRegistry.restoreSessionFromCheckpoint(cp);
      if (restored?.restorePromise) {
        initialRestorePromises.push(restored.restorePromise);
      }
    }
  }

  let shuttingDown = false;
  let reloading = false;
  let activeDaemonServer = null;
  let actualPort = activeConfig.port;
  let currentState = null;

  const buildStatePayload = () => ({
    pid: process.pid,
    host: activeConfig.host,
    port: actualPort,
    token,
    httpUrl: `http://${activeConfig.host}:${actualPort}`,
    wsUrl: `ws://${activeConfig.host}:${actualPort}/ws`,
    startedAt,
    codeMtime: currentCodeMtime,
    hostCodeMtime,
    reloadGeneration,
    version: activeConfig.daemonVersion,
    protocolVersion: activeConfig.protocolVersion,
    harnesses: activeRegistry.listHarnesses(),
    fileEventsPath: activeConfig.fileEventsPath,
  });

  const httpServer = http.createServer((req, res) => {
    if (!activeDaemonServer) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Daemon not ready" }));
      return;
    }
    void activeDaemonServer.handleRequest(req, res);
  });

  httpServer.on("upgrade", (req, socket, head) => {
    if (!activeDaemonServer) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    activeDaemonServer.handleUpgrade(req, socket, head);
  });

  const reload = async (options = {}) => {
    if (shuttingDown) {
      const err = new Error("Daemon is shutting down");
      err.code = "SHUTTING_DOWN";
      throw err;
    }
    if (reloading) {
      const err = new Error("Reload already in progress");
      err.code = "RELOAD_IN_PROGRESS";
      throw err;
    }
    reloading = true;
    try {
      const reopenIdleSessions = options?.reopenIdleSessions !== false;
      const callerSessionId =
        typeof options?.callerSessionId === "string" && options.callerSessionId.trim()
          ? options.callerSessionId.trim()
          : null;
      const waitForRestore = options?.waitForRestore !== false;
      const restoreTimeoutMs =
        Number.isInteger(options?.restoreTimeoutMs) && options.restoreTimeoutMs > 0
          ? options.restoreTimeoutMs
          : DEFAULT_RESTORE_WAIT_MS;

      const moduleGen = ++hookState.nextGenSeq;
      const nextRuntime = await loadRuntime(moduleGen);

      const nextConfig = {
        ...nextRuntime.loadConfig(buildEffectiveEnv(configOverrides)),
        ...configOverrides,
        host: activeConfig.host,
        port: actualPort,
      };
      const nextRegistry = new nextRuntime.SessionRegistry(nextConfig);
      registerRuntimeAdapters(nextRegistry, nextRuntime, { adapterFactory, adapterFactories });

      for (const [harness, models] of activeRegistry.modelsByHarness.entries()) {
        nextRegistry.recordHarnessModels(harness, models);
      }

      const oldRegistry = activeRegistry;
      const oldServer = activeDaemonServer;
      const checkpoints = oldRegistry.exportAllCheckpoints({ includeEventLog: true });
      const adoptedIds = [];
      const reopenedIds = [];
      const restoreTasks = [];

      for (const cp of checkpoints) {
        const oldEntry = oldRegistry.getSession(cp.id);
        if (!oldEntry || oldEntry.closing) continue;

        const isBusy = oldRegistry.isSessionBusy(oldEntry, callerSessionId);
        const isNoSession = oldEntry.options?.noSession === true;

        if (!reopenIdleSessions || isBusy || isNoSession) {
          const scheduleRecycle = reopenIdleSessions && isBusy && !isNoSession;
          nextRegistry.adoptLiveSession(oldEntry, { scheduleRecycleOnIdle: scheduleRecycle });
          adoptedIds.push(cp.id);
        } else {
          // Detach old adapter callbacks before closing so shutdown never leaks events.
          const oldAdapter = oldEntry.adapter;
          const oldHooks = oldEntry.adapterHooks;
          oldEntry.coalescer?.flush?.();
          oldEntry.coalescer?.dispose?.();
          oldEntry.subscribers?.clear?.();
          if (oldHooks) {
            oldHooks.onEvent = () => {};
            oldHooks.onFileEdited = () => {};
          }
          if (oldAdapter) {
            oldAdapter.onEvent = () => {};
            oldAdapter.onFileEdited = () => {};
          }
          const oldRestorePromise = oldEntry.restorePromise;
          const restored = nextRegistry.restoreSessionFromCheckpoint(cp, {
            closeOldAdapter: async () => {
              if (oldRestorePromise) await oldRestorePromise.catch(() => {});
              await (oldEntry.adapter || oldAdapter)?.close?.();
            },
            internal: oldEntry.internal || {},
          });
          reopenedIds.push(cp.id);
          if (restored?.restorePromise) {
            restoreTasks.push(restored.restorePromise);
          }
        }
      }

      // Clear references on superseded registry so it does not hold sessions.
      oldRegistry.sessions.clear();

      const nextGeneration = reloadGeneration + 1;
      const nextCodeMtime = nextRuntime.computeDaemonCodeMtime();
      const nextServer = nextRuntime.createDaemonServer({
        config: nextConfig,
        registry: nextRegistry,
        startedAt,
        codeMtime: nextCodeMtime,
        hostCodeMtime,
        reloadGeneration: nextGeneration,
        getReloadState: () => ({ reloading }),
        token,
        onShutdown: shutdown,
        onReload: reload,
        attachServer: false,
      });

      // Atomically swap live handler before notifying clients to reconnect.
      activeConfig = nextConfig;
      activeRegistry = nextRegistry;
      activeDaemonServer = nextServer;
      currentCodeMtime = nextCodeMtime;
      reloadGeneration = nextGeneration;
      currentState = buildStatePayload();
      writeJsonFileAtomic(activeConfig.stateFile, currentState);

      oldServer?.notifyReloadingAndCloseAll({
        reason: "Daemon reloaded",
        retryAfterMs: 150,
        generation: reloadGeneration,
      });

      const failedIds = [];
      let restorePending = 0;
      if (restoreTasks.length > 0 && waitForRestore) {
        let timedOut = false;
        let timer = null;
        const settled = await Promise.race([
          Promise.allSettled(restoreTasks),
          new Promise((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve(null);
            }, restoreTimeoutMs);
            if (typeof timer.unref === "function") timer.unref();
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (timedOut) {
          for (const id of reopenedIds) {
            if (activeRegistry.getSession(id)?.restorePromise) {
              restorePending += 1;
            }
          }
        } else if (Array.isArray(settled)) {
          for (const item of settled) {
            if (item.status === "rejected") {
              failedIds.push("unknown");
            } else if (item.value && item.value.ok === false && !item.value.cancelled) {
              failedIds.push(item.value.id || "unknown");
            }
          }
        }
      } else {
        restorePending = restoreTasks.length;
      }

      return {
        reloaded: true,
        mode: "hot",
        pid: process.pid,
        generation: reloadGeneration,
        codeMtime: currentCodeMtime,
        hostCodeMtime,
        harnesses: activeRegistry.listHarnesses(),
        sessions: {
          total: checkpoints.length,
          reopened: reopenedIds.length,
          adopted: adoptedIds.length,
          failed: failedIds.length,
          restorePending,
          reopenedIds,
          adoptedIds,
          failedIds,
        },
      };
    } finally {
      reloading = false;
    }
  };

  const shutdown = async (options = {}) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const preserveSessions = options?.preserveSessions === true;
    try {
      if (preserveSessions) {
        const checkpoints = activeRegistry.exportAllCheckpoints({ includeEventLog: false });
        writeJsonFileAtomic(checkpointFile, {
          version: 1,
          savedAt: Date.now(),
          token,
          sessions: checkpoints,
        });
        activeDaemonServer?.notifyReloadingAndCloseAll({
          reason: options?.reason || "Daemon restarting",
          retryAfterMs:
            Number.isInteger(options?.retryAfterMs) && options.retryAfterMs > 0
              ? options.retryAfterMs
              : 500,
          generation: reloadGeneration,
        });
        await activeRegistry.closeAll({ silent: true });
      } else {
        await activeRegistry.closeAll({ silent: false });
        activeDaemonServer?.closeAllClients();
      }
    } catch {
      // Continue closing server.
    }
    httpServer.closeAllConnections?.();
    await new Promise((resolve) => {
      httpServer.close(() => resolve());
      setTimeout(resolve, 1000).unref();
    });
    removeStateFileIfOwned(activeConfig.stateFile, process.pid);
    if (!embedded) {
      process.exit(0);
    }
  };

  activeDaemonServer = initialRuntime.createDaemonServer({
    config: activeConfig,
    registry: activeRegistry,
    startedAt,
    codeMtime: currentCodeMtime,
    hostCodeMtime,
    reloadGeneration,
    getReloadState: () => ({ reloading }),
    token,
    onShutdown: shutdown,
    onReload: reload,
    attachServer: false,
  });

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(activeConfig.port, activeConfig.host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  actualPort = typeof addr === "object" && addr ? addr.port : activeConfig.port;
  currentState = buildStatePayload();
  writeJsonFileAtomic(activeConfig.stateFile, currentState);

  if (!embedded) {
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    process.on("SIGHUP", () => void shutdown());
    process.on("exit", () => removeStateFileIfOwned(activeConfig.stateFile, process.pid));
  }

  return {
    get config() {
      return activeConfig;
    },
    get registry() {
      return activeRegistry;
    },
    server: httpServer,
    get state() {
      return currentState;
    },
    restoredSessionsCount: Array.isArray(checkpoint?.sessions) ? checkpoint.sessions.length : 0,
    initialRestorePromise:
      initialRestorePromises.length > 0 ? Promise.allSettled(initialRestorePromises) : Promise.resolve([]),
    reload,
    shutdown,
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  startDaemon().catch((err) => {
    console.error(err instanceof Error ? err.stack || err.message : String(err));
    process.exit(1);
  });
}
