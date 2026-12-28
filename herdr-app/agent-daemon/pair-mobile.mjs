#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  loadConfig,
  parseAllowedTailscaleUsers,
  readDataDirConfig,
} from "./src/config.mjs";
import {
  createMobileToken,
  listMobileTokens,
  revokeMobileToken,
} from "./src/mobile-tokens.mjs";
import { encodeQr, renderQrUnicode } from "./src/qr.mjs";
import { disableTotp, loadTotpConfig, setupTotp } from "./src/totp.mjs";

const DEFAULT_MOBILE_PORT = 19731;
const DEFAULT_SERVE_HTTPS_PORT = 8443;

export function parseTailscaleStatusJson(stdout) {
  const parsed = JSON.parse(stdout);
  const self = parsed?.Self;
  const rawDns = typeof self?.DNSName === "string" ? self.DNSName.trim() : "";
  const dnsName = rawDns.replace(/\.+$/, "");
  const hostName =
    (typeof self?.HostName === "string" && self.HostName.trim()) ||
    (dnsName ? dnsName.split(".")[0] : "") ||
    os.hostname();
  const selfUserId =
    self?.UserID !== undefined && self?.UserID !== null ? String(self.UserID) : "";
  const userProfile =
    selfUserId && parsed?.User && typeof parsed.User === "object"
      ? parsed.User[selfUserId]
      : null;
  const loginName =
    (typeof userProfile?.LoginName === "string" && userProfile.LoginName.trim()) ||
    (typeof self?.LoginName === "string" && self.LoginName.trim()) ||
    null;
  return { dnsName: dnsName || null, hostName, loginName };
}

export function detectTailscaleInfo() {
  try {
    const stdout = execFileSync("tailscale", ["status", "--json"], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseTailscaleStatusJson(stdout);
  } catch {
    return { dnsName: null, hostName: os.hostname(), loginName: null };
  }
}

export function setDataDirConfigFields(dataDir, patch) {
  fs.mkdirSync(dataDir, { recursive: true });
  const configFile = path.join(dataDir, "config.json");
  const current = readDataDirConfig(dataDir);
  const next = { ...current, ...patch };
  const tmp = `${configFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // Windows does not enforce POSIX chmod bits.
    }
    fs.renameSync(tmp, configFile);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
  return configFile;
}

export function setDataDirPort(dataDir, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }
  return setDataDirConfigFields(dataDir, { port });
}

export function setDataDirAllowedTailscaleUsers(dataDir, users) {
  const normalized = parseAllowedTailscaleUsers(users);
  return setDataDirConfigFields(dataDir, { allowedTailscaleUsers: normalized });
}

export function buildPairingUri({ url, token, hostName }) {
  return `kelpie://pair?url=${encodeURIComponent(url)}&token=${encodeURIComponent(token)}&name=${encodeURIComponent(hostName)}`;
}

export function parsePairArgs(argv) {
  let lockTailscaleUser = false;
  let lockTailscaleUserValue = "";
  const filteredArgv = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--lock-tailscale-user") {
      lockTailscaleUser = true;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        lockTailscaleUserValue = next;
        i += 1;
      }
    } else if (arg.startsWith("--lock-tailscale-user=")) {
      lockTailscaleUser = true;
      lockTailscaleUserValue = arg.slice("--lock-tailscale-user=".length);
    } else {
      filteredArgv.push(arg);
    }
  }

  const { values } = parseArgs({
    args: filteredArgv,
    strict: false,
    options: {
      label: { type: "string" },
      url: { type: "string" },
      port: { type: "string" },
      "set-port": { type: "string" },
      "expires-days": { type: "string" },
      "unlock-tailscale-user": { type: "boolean", default: false },
      "setup-totp": { type: "boolean", default: false },
      "disable-totp": { type: "boolean", default: false },
      "totp-status": { type: "boolean", default: false },
      list: { type: "boolean", default: false },
      revoke: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  let expiresDays = null;
  if (typeof values["expires-days"] === "string") {
    expiresDays = Number(values["expires-days"]);
    if (!Number.isFinite(expiresDays) || expiresDays <= 0) {
      throw new Error(`Invalid --expires-days value: ${values["expires-days"]}`);
    }
  }

  return {
    label: typeof values.label === "string" ? values.label : "",
    url: typeof values.url === "string" ? values.url : "",
    port: typeof values.port === "string" ? Number.parseInt(values.port, 10) : null,
    setPort: typeof values["set-port"] === "string" ? Number.parseInt(values["set-port"], 10) : null,
    expiresDays,
    lockTailscaleUser,
    lockTailscaleUserValue,
    unlockTailscaleUser: Boolean(values["unlock-tailscale-user"]),
    setupTotp: Boolean(values["setup-totp"]),
    disableTotp: Boolean(values["disable-totp"]),
    totpStatus: Boolean(values["totp-status"]),
    list: Boolean(values.list),
    revoke: typeof values.revoke === "string" ? values.revoke : "",
    json: Boolean(values.json),
  };
}

function main() {
  const args = parsePairArgs(process.argv.slice(2));
  const config = loadConfig();

  if (args.lockTailscaleUser) {
    let users = parseAllowedTailscaleUsers(args.lockTailscaleUserValue);
    if (users.length === 0) {
      const tsInfo = detectTailscaleInfo();
      if (tsInfo.loginName) {
        users = parseAllowedTailscaleUsers([tsInfo.loginName]);
      }
    }
    if (users.length === 0) {
      const msg =
        "Could not detect Tailscale LoginName from `tailscale status --json`; pass an explicit login to --lock-tailscale-user <login>.";
      if (args.json) {
        console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
      } else {
        console.error(msg);
      }
      process.exit(1);
    }
    const configFile = setDataDirAllowedTailscaleUsers(config.dataDir, users);
    const restartNotice =
      "Saved allowedTailscaleUsers to config.json; restart any already-running daemon to apply.";
    if (args.json) {
      console.log(
        JSON.stringify(
          { ok: true, allowedTailscaleUsers: users, configFile, restartNotice },
          null,
          2
        )
      );
    } else {
      console.log(`Locked Tailscale user allowlist to: ${users.join(", ")}`);
      console.log(`Saved to ${configFile}.`);
      console.log(`Note: ${restartNotice}`);
    }
    return;
  }

  if (args.unlockTailscaleUser) {
    const configFile = setDataDirAllowedTailscaleUsers(config.dataDir, []);
    const restartNotice =
      "Cleared allowedTailscaleUsers in config.json; restart any already-running daemon to apply.";
    if (args.json) {
      console.log(
        JSON.stringify(
          { ok: true, allowedTailscaleUsers: [], configFile, restartNotice },
          null,
          2
        )
      );
    } else {
      console.log("Cleared Tailscale user allowlist.");
      console.log(`Saved to ${configFile}.`);
      console.log(`Note: ${restartNotice}`);
    }
    return;
  }

  if (args.setupTotp) {
    const tsInfo = detectTailscaleInfo();
    const account = tsInfo.hostName || os.hostname();
    const result = setupTotp({
      filePath: config.totpFile,
      issuer: "Kelpie",
      account,
    });
    if (args.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            enabled: result.enabled,
            issuer: result.issuer,
            account: result.account,
            secretBase32: result.secretBase32,
            createdAt: result.createdAt,
            otpauthUri: result.otpauthUri,
            totpFile: config.totpFile,
          },
          null,
          2
        )
      );
      return;
    }
    const qr = encodeQr(result.otpauthUri);
    console.log("");
    console.log(renderQrUnicode(qr));
    console.log("");
    console.log(`TOTP enabled (${result.issuer}:${result.account})`);
    console.log(`Secret (Base32): ${result.secretBase32}`);
    console.log(`otpauth URI: ${result.otpauthUri}`);
    console.log(`Saved to: ${config.totpFile}`);
    console.log("");
    return;
  }

  if (args.disableTotp) {
    disableTotp(config.totpFile);
    if (args.json) {
      console.log(
        JSON.stringify({ ok: true, enabled: false, totpFile: config.totpFile }, null, 2)
      );
    } else {
      console.log(`TOTP disabled (${config.totpFile}).`);
    }
    return;
  }

  if (args.totpStatus) {
    let status;
    try {
      status = loadTotpConfig(config.totpFile);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (args.json) {
        console.log(
          JSON.stringify(
            { ok: false, error: "totp_config_error", detail: msg, totpFile: config.totpFile },
            null,
            2
          )
        );
      } else {
        console.error(`TOTP config error: ${msg}`);
      }
      process.exit(1);
    }
    if (args.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            enabled: status.enabled,
            issuer: status.issuer,
            account: status.account,
            createdAt: status.createdAt,
            totpFile: config.totpFile,
          },
          null,
          2
        )
      );
    } else if (status.enabled) {
      console.log(
        `TOTP: enabled (${status.issuer}:${status.account || "host"}, created=${status.createdAt || "unknown"})`
      );
    } else {
      console.log("TOTP: disabled");
    }
    return;
  }

  if (args.list) {
    const tokens = listMobileTokens(config.mobileTokensFile);
    if (args.json) {
      console.log(JSON.stringify({ ok: true, tokens }, null, 2));
    } else if (tokens.length === 0) {
      console.log("No paired mobile tokens.");
    } else {
      for (const t of tokens) {
        const expPart = t.expiresAt ? `expires=${t.expiresAt}` : "expires=never";
        const usedPart = t.lastUsedAt ? `lastUsed=${t.lastUsedAt}` : "lastUsed=never";
        console.log(
          `${t.id}  ${t.label || "(unlabeled)"}  created=${t.createdAt}  ${expPart}  ${usedPart}`
        );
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
    expiresDays: args.expiresDays,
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
          expiresAt: created.expiresAt,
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
  if (created.expiresAt) {
    console.log(`Expires At: ${created.expiresAt}`);
  }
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
