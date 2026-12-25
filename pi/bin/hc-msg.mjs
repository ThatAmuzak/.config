#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

function usage() {
  console.error(
    "Usage: hc-msg [--steer | --follow-up | --next-turn] [--from <id>] [--json] <target> <message>"
  );
  process.exit(2);
}

const args = process.argv.slice(2);
let deliverAs = "followUp";
let from = process.env.HC_TERMINAL_ID || "";
let asJson = false;
const positional = [];

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--") {
    positional.push(...args.slice(i + 1));
    break;
  }
  switch (a) {
    case "--steer":
      deliverAs = "steer";
      break;
    case "--follow-up":
    case "--followup":
      deliverAs = "followUp";
      break;
    case "--next-turn":
      deliverAs = "nextTurn";
      break;
    case "--from":
      from = args[++i] || "";
      break;
    case "--json":
      asJson = true;
      break;
    case "--help":
    case "-h":
      usage();
      break;
    default:
      if (a.startsWith("-")) {
        console.error(`Unknown option: ${a}`);
        usage();
      }
      positional.push(a);
  }
}

if (positional.length < 2) usage();
const target = positional[0];
const text = positional.slice(1).join(" ");

const piDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".config", "pi");
const inboxDir = path.join(piDir, "herdr-agents", "inbox");

function sanitizeId(raw) {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function resolveTerminalInfo(ref) {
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

function tryDeliverInbox(endpoint, payload, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };

    const socket = net.createConnection(endpoint);
    const timer = setTimeout(() => done({ ok: false, reason: "timeout" }), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("error", (err) => done({ ok: false, reason: err.code || err.message }));
    socket.on("connect", () => {
      socket.write(JSON.stringify(payload) + "\n");
    });
    socket.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      try {
        done(JSON.parse(buf.slice(0, nl)));
      } catch {
        done({ ok: false, reason: "bad_ack" });
      }
    });
    socket.on("end", () => done({ ok: false, reason: "closed" }));
  });
}

function fallbackHcSend() {
  const hcArgs = ["send"];
  if (asJson) hcArgs.push("--json");
  hcArgs.push(target, text);
  const res = spawnSync("hc", hcArgs, { stdio: "inherit", windowsHide: true });
  process.exit(res.status ?? 1);
}

// Resolve target ID (handles names like "demo2" -> "t1w")
let targetId = target;
let metaPath = path.join(inboxDir, `${sanitizeId(targetId)}.json`);
if (!fs.existsSync(metaPath)) {
  const info = resolveTerminalInfo(target);
  if (info?.address) {
    targetId = info.address;
    metaPath = path.join(inboxDir, `${sanitizeId(targetId)}.json`);
  }
}

if (!fs.existsSync(metaPath)) {
  fallbackHcSend();
}

let meta = null;
try {
  meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
} catch {
  fallbackHcSend();
}

if (!meta?.endpoint) {
  fallbackHcSend();
}

let fromName = null;
if (from) {
  const info = resolveTerminalInfo(from);
  if (info?.name) fromName = info.name;
}

const ack = await tryDeliverInbox(meta.endpoint, {
  from,
  fromName,
  text,
  deliverAs,
  ts: Date.now(),
});

if (ack?.ok) {
  if (asJson) {
    console.log(JSON.stringify({ ok: true, via: "inbox", terminal: targetId, deliverAs }));
  } else {
    console.log(`sent via inbox to ${targetId} (${deliverAs})`);
  }
  process.exit(0);
}

// Clean up stale metadata on connection failure, then fall back to hc send.
if (ack?.reason === "ENOENT" || ack?.reason === "ECONNREFUSED") {
  try {
    fs.unlinkSync(metaPath);
  } catch {
    // Ignore cleanup errors.
  }
}

fallbackHcSend();
