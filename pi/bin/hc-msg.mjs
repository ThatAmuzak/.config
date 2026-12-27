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
let from = process.env.HC_TERMINAL_ID || process.env.AGENT_SESSION_ID || "";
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

const homeDir = os.homedir();
const appHome = process.env.HERDR_APP_HOME?.trim() || path.join(homeDir, ".config", "herdr-app");
const piDir = process.env.PI_CODING_AGENT_DIR || path.join(homeDir, ".config", "pi");
const inboxDir = path.join(piDir, "herdr-agents", "inbox");

function sanitizeId(raw) {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function isDaemonSessionId(ref) {
  return typeof ref === "string" && /^sess_[a-zA-Z0-9_-]+$/.test(ref.trim());
}

function readDaemonState() {
  const statePath = path.join(appHome, "data", "agent-daemon", "state.json");
  try {
    if (!fs.existsSync(statePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return parsed?.httpUrl && parsed?.token ? parsed : null;
  } catch {
    return null;
  }
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDaemonSessions(state, timeoutMs = 1500) {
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

function resolveTerminalInfo(ref) {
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

function resolveSenderName(senderId, daemonSessions) {
  if (!senderId) return null;
  if (isDaemonSessionId(senderId)) {
    const hit = daemonSessions?.find((s) => s?.id === senderId);
    return hit?.sessionName || null;
  }
  const info = resolveTerminalInfo(senderId);
  return info?.name || null;
}

function matchDaemonSessionByName(sessions, name) {
  if (!Array.isArray(sessions) || !name) return null;
  const candidates = sessions
    .filter((s) => s && s.status !== "closed" && s.sessionName === name)
    .sort((a, b) => {
      const subDiff = Number(Boolean(b.isSubagent)) - Number(Boolean(a.isSubagent));
      if (subDiff !== 0) return subDiff;
      return (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0);
    });
  return candidates[0] || null;
}

async function deliverToDaemonSession(state, sessionId, daemonSessions) {
  if (!state) {
    const err = "Agent daemon is not running";
    if (asJson) console.log(JSON.stringify({ ok: false, via: "daemon", sessionId, error: err }));
    else console.error(err);
    process.exit(1);
  }

  let sessions = daemonSessions;
  if (!sessions && isDaemonSessionId(from)) {
    sessions = await fetchDaemonSessions(state);
  }
  const fromName = resolveSenderName(from, sessions);

  let res;
  try {
    res = await fetchJsonWithTimeout(
      `${state.httpUrl}/sessions/${encodeURIComponent(sessionId)}/message`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${state.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from,
          fromName,
          text,
          deliverAs,
          ts: Date.now(),
        }),
      },
      15000
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (asJson) console.log(JSON.stringify({ ok: false, via: "daemon", sessionId, error: msg }));
    else console.error(`daemon delivery failed for ${sessionId}: ${msg}`);
    process.exit(1);
  }

  if (res.ok && res.data?.ok) {
    const method = res.data.data?.method || deliverAs;
    const queued = Boolean(res.data.data?.queued);
    if (asJson) {
      console.log(
        JSON.stringify({
          ok: true,
          via: "daemon",
          sessionId,
          address: sessionId,
          deliverAs,
          method,
          ...(queued ? { queued: true } : {}),
        })
      );
    } else {
      console.log(
        `sent via daemon to ${sessionId} (${deliverAs}${queued ? ", queued" : ""})`
      );
    }
    process.exit(0);
  }

  const errMsg = res.data?.error || `HTTP ${res.status}`;
  if (asJson) {
    console.log(JSON.stringify({ ok: false, via: "daemon", sessionId, error: errMsg }));
  } else {
    console.error(`daemon delivery failed for ${sessionId}: ${errMsg}`);
  }
  process.exit(1);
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

const daemonState = readDaemonState();

// 1. Direct daemon session ID target (sess_*).
if (isDaemonSessionId(target)) {
  await deliverToDaemonSession(daemonState, target, null);
}

// 2. Fast path for legacy hc terminals with an active inbox socket (e.g., t4c).
let targetId = target;
let metaPath = path.join(inboxDir, `${sanitizeId(targetId)}.json`);

// 3. If no direct inbox file matches, check live daemon sessions by sessionName.
if (!fs.existsSync(metaPath) && daemonState) {
  const daemonSessions = await fetchDaemonSessions(daemonState);
  const matched = matchDaemonSessionByName(daemonSessions, target);
  if (matched?.id) {
    await deliverToDaemonSession(daemonState, matched.id, daemonSessions);
  }
}

// 4. Legacy hc resolution (handles terminal names like "demo2" -> "t1w").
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
  if (isDaemonSessionId(from)) {
    const sessions = daemonState ? await fetchDaemonSessions(daemonState) : null;
    fromName = resolveSenderName(from, sessions);
  } else {
    const info = resolveTerminalInfo(from);
    if (info?.name) fromName = info.name;
  }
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
