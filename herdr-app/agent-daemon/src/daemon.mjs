import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgyAcpAdapter } from "./adapters/agy-acp.mjs";
import { PiRpcAdapter } from "./adapters/pi-rpc.mjs";
import { computeDaemonCodeMtime, loadConfig } from "./config.mjs";
import { SessionRegistry } from "./registry.mjs";
import { createDaemonServer } from "./server.mjs";

function writeStateFileAtomic(stateFile, payload) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, stateFile);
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

export async function startDaemon(overrides = {}) {
  const {
    embedded,
    token: overrideToken,
    adapterFactory,
    adapterFactories,
    ...configOverrides
  } = overrides;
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
  const config = { ...loadConfig(effectiveEnv), ...configOverrides };
  const token = overrideToken || crypto.randomBytes(24).toString("hex");
  const startedAt = new Date().toISOString();
  const codeMtime = computeDaemonCodeMtime();

  const registry = new SessionRegistry(config);
  registry.registerAdapter("pi", adapterFactories?.pi || adapterFactory || ((ctx) => new PiRpcAdapter(ctx)));
  registry.registerAdapter("agy", adapterFactories?.agy || ((ctx) => new AgyAcpAdapter(ctx)));

  let shuttingDown = false;
  let daemonServer = null;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await registry.closeAll();
    } catch {
      // Continue closing server.
    }
    daemonServer?.closeAllClients();
    daemonServer?.server?.closeAllConnections?.();
    await new Promise((resolve) => {
      if (!daemonServer?.server) return resolve();
      daemonServer.server.close(() => resolve());
      setTimeout(resolve, 1000).unref();
    });
    removeStateFileIfOwned(config.stateFile, process.pid);
    if (!embedded) {
      process.exit(0);
    }
  };

  daemonServer = createDaemonServer({
    config,
    registry,
    startedAt,
    codeMtime,
    token,
    onShutdown: shutdown,
  });

  await new Promise((resolve, reject) => {
    daemonServer.server.once("error", reject);
    daemonServer.server.listen(config.port, config.host, () => {
      daemonServer.server.off("error", reject);
      resolve();
    });
  });

  const addr = daemonServer.server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : config.port;
  const host = config.host;
  const state = {
    pid: process.pid,
    host,
    port: actualPort,
    token,
    httpUrl: `http://${host}:${actualPort}`,
    wsUrl: `ws://${host}:${actualPort}/ws`,
    startedAt,
    codeMtime,
    version: config.daemonVersion,
    protocolVersion: config.protocolVersion,
    harnesses: registry.listHarnesses(),
    fileEventsPath: config.fileEventsPath,
  };

  writeStateFileAtomic(config.stateFile, state);

  if (!embedded) {
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    process.on("SIGHUP", () => void shutdown());
    process.on("exit", () => removeStateFileIfOwned(config.stateFile, process.pid));
  }

  return { config, registry, server: daemonServer.server, state, shutdown };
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
