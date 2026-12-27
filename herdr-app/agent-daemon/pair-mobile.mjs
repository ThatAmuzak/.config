#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, readDataDirConfig } from "./src/config.mjs";
import {
  createMobileToken,
  listMobileTokens,
  revokeMobileToken,
} from "./src/mobile-tokens.mjs";
import { encodeQr, renderQrUnicode } from "./src/qr.mjs";

const DEFAULT_MOBILE_PORT = 19731;
const DEFAULT_SERVE_HTTPS_PORT = 8443;

export function detectTailscaleInfo() {
  try {
    const stdout = execFileSync("tailscale", ["status", "--json"], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(stdout);
    const self = parsed?.Self;
    const rawDns = typeof self?.DNSName === "string" ? self.DNSName.trim() : "";
    const dnsName = rawDns.replace(/\.+$/, "");
    const hostName =
      (typeof self?.HostName === "string" && self.HostName.trim()) ||
      (dnsName ? dnsName.split(".")[0] : "") ||
      os.hostname();
    return { dnsName: dnsName || null, hostName };
  } catch {
    return { dnsName: null, hostName: os.hostname() };
  }
}

export function setDataDirPort(dataDir, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const configFile = path.join(dataDir, "config.json");
  const current = readDataDirConfig(dataDir);
  const next = { ...current, port };
  const tmp = `${configFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, configFile);
  return configFile;
}

export function buildPairingUri({ url, token, hostName }) {
  return `kelpie://pair?url=${encodeURIComponent(url)}&token=${encodeURIComponent(token)}&name=${encodeURIComponent(hostName)}`;
}

export function parsePairArgs(argv) {
  const opts = {
    label: "",
    url: "",
    port: null,
    setPort: null,
    list: false,
    revoke: "",
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--label" && argv[i + 1]) {
      opts.label = argv[++i];
    } else if (a === "--url" && argv[i + 1]) {
      opts.url = argv[++i];
    } else if (a === "--port" && argv[i + 1]) {
      opts.port = Number.parseInt(argv[++i], 10);
    } else if (a === "--set-port" && argv[i + 1]) {
      opts.setPort = Number.parseInt(argv[++i], 10);
    } else if (a === "--list") {
      opts.list = true;
    } else if (a === "--revoke" && argv[i + 1]) {
      opts.revoke = argv[++i];
    } else if (a === "--json") {
      opts.json = true;
    }
  }
  return opts;
}

function main() {
  const args = parsePairArgs(process.argv.slice(2));
  const config = loadConfig();

  if (args.list) {
    const tokens = listMobileTokens(config.mobileTokensFile);
    if (args.json) {
      console.log(JSON.stringify({ ok: true, tokens }, null, 2));
    } else if (tokens.length === 0) {
      console.log("No paired mobile tokens.");
    } else {
      for (const t of tokens) {
        console.log(`${t.id}  ${t.label || "(unlabeled)"}  ${t.createdAt}`);
      }
    }
    return;
  }

  if (args.revoke) {
    const res = revokeMobileToken({ filePath: config.mobileTokensFile, id: args.revoke });
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.revoked) {
      console.log(`Revoked mobile token ${res.id}`);
    } else {
      console.error(`Token not found: ${args.revoke}`);
    }
    process.exit(res.revoked ? 0 : 1);
  }

  let effectivePort =
    Number.isInteger(args.port) && args.port > 0
      ? args.port
      : config.port > 0
        ? config.port
        : DEFAULT_MOBILE_PORT;

  let setPortConfigPath = null;
  if (args.setPort !== null) {
    setPortConfigPath = setDataDirPort(config.dataDir, args.setPort);
    effectivePort = args.setPort;
  }

  const tsInfo = detectTailscaleInfo();
  const hostName = tsInfo.hostName || os.hostname();
  const url =
    args.url.trim() ||
    (tsInfo.dnsName
      ? `https://${tsInfo.dnsName}:${DEFAULT_SERVE_HTTPS_PORT}`
      : `http://127.0.0.1:${effectivePort}`);

  const created = createMobileToken({
    filePath: config.mobileTokensFile,
    label: args.label || `mobile-${hostName}`,
  });

  const pairingUri = buildPairingUri({ url, token: created.token, hostName });
  const payload = { url, token: created.token, hostName };
  const serveCommand = `tailscale serve --bg --https=${DEFAULT_SERVE_HTTPS_PORT} http://127.0.0.1:${effectivePort}`;

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          id: created.id,
          label: created.label,
          createdAt: created.createdAt,
          url,
          token: created.token,
          hostName,
          pairingUri,
          serveCommand,
          port: effectivePort,
          ...(setPortConfigPath
            ? {
                configFile: setPortConfigPath,
                restartNotice:
                  "Saved fixed port to config.json; restart any already-running daemon to bind the new port.",
              }
            : {}),
        },
        null,
        2
      )
    );
    return;
  }

  const qr = encodeQr(pairingUri);
  console.log("");
  console.log(renderQrUnicode(qr));
  console.log("");
  console.log(`Token ID: ${created.id} (${created.label})`);
  console.log(`Pairing URI: ${pairingUri}`);
  console.log(`Payload JSON: ${JSON.stringify(payload)}`);
  if (setPortConfigPath) {
    console.log("");
    console.log(`Saved fixed port ${effectivePort} to ${setPortConfigPath}.`);
    console.log("Note: If the daemon is already running, restart it to bind the new fixed port.");
  }
  console.log("");
  console.log("Expose via Tailscale Serve:");
  console.log(`  ${serveCommand}`);
  console.log("");
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
