#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  fetchDaemonSessions,
  fetchJsonWithTimeout,
  isDaemonSessionId,
  readDaemonState,
  resolveHcTerminalInfo,
} from "./hc-daemon-lib.mjs";

function usage() {
  console.error(
    "Usage: hc-msg [--steer | --follow-up | --next-turn] [--from <id>] [--json] <target> <message>"
  );
  process.exit(2);
}

let parsedCli;
try {
  parsedCli = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      steer: { type: "boolean", default: false },
      "follow-up": { type: "boolean", default: false },
      followup: { type: "boolean", default: false },
      "next-turn": { type: "boolean", default: false },
      from: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  usage();
}

const { values: opts, positionals } = parsedCli;
if (opts.help || positionals.length < 2) usage();

let deliverAs = "followUp";
if (opts.steer) deliverAs = "steer";
else if (opts["next-turn"]) deliverAs = "nextTurn";
else if (opts["follow-up"] || opts.followup) deliverAs = "followUp";

const from = opts.from ?? (process.env.HC_TERMINAL_ID || process.env.AGENT_SESSION_ID || "");
const asJson = Boolean(opts.json);
const target = positionals[0];
const text = positionals.slice(1).join(" ");

const homeDir = os.homedir();
const appHome = process.env.HERDR_APP_HOME?.trim() || path.join(homeDir, ".config", "herdr-app");
const piDir = process.env.PI_CODING_AGENT_DIR || path.join(homeDir, ".config", "pi");
const inboxDir = path.join(piDir, "herdr-agents", "inbox");

function sanitizeId(raw) {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function isLocalHcTerminalId(ref) {
  return typeof ref === "string" && ref.trim().length > 0 && !isDaemonSessionId(ref) && !ref.includes("/");
}

const BLOCKED_REPORT_PREFIX_RE =
  /^\s*(?:(?:\[\s*)?(?:blocked|question|need[_\s-]*input|waiting[_\s-]*(?:for[_\s-]*)?input|clarification(?:[_\s-]*needed)?)(?:\s*\])?\s*(?:[:\-—]|$)|status\s*:\s*blocked\b)/i;
const BLOCKED_REPORT_LINE_RE = /(?:^|\r?\n)\s*(?:\[\s*blocked\s*\]|blocked\s*:)/i;
const TRAILING_QUESTION_RE = /\?\s*["'`)\]]*\s*$/;

function isBlockedReportMessage(message) {
  const clean = typeof message === "string" ? message.trim() : "";
  if (!clean) return false;
  return (
    BLOCKED_REPORT_PREFIX_RE.test(clean) ||
    BLOCKED_REPORT_LINE_RE.test(clean) ||
    TRAILING_QUESTION_RE.test(clean)
  );
}

async function notifyDaemonReportSent(state, senderId, payload) {
  if (!state || !isDaemonSessionId(senderId)) return;
  if (payload?.target && payload.target === senderId) return;
  try {
    await fetchJsonWithTimeout(
      `${state.httpUrl}/sessions/${encodeURIComponent(senderId)}/report-sent`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${state.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      },
      1500
    );
  } catch {
    // Best-effort: never fail message delivery if daemon does not expose report-sent yet.
  }
}

function labelLegacySenderReport(senderId, { target, text: msgText, ts }) {
  if (!isLocalHcTerminalId(senderId)) return;
  if (target && target === senderId) return;
  try {
    const blocked = isBlockedReportMessage(msgText) ? "1" : "0";
    const stamp = Number.isFinite(ts) ? Math.floor(ts) : Date.now();
    spawnSync(
      "hc",
      ["label", senderId, `hc.report_sent_ms=${stamp}`, `hc.report_blocked=${blocked}`],
      { stdio: "ignore", windowsHide: true, timeout: 1500 }
    );
  } catch {
    // Best-effort: never fail message delivery on label errors.
  }
}

function resolveSenderName(senderId, daemonSessions) {
  if (!senderId) return null;
  if (isDaemonSessionId(senderId)) {
    const hit = daemonSessions?.find((s) => s?.id === senderId);
    return hit?.sessionName || null;
  }
  const info = resolveHcTerminalInfo(senderId);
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
    sessions = await fetchDaemonSessions(state, 1500);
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
    if (isLocalHcTerminalId(from)) {
      labelLegacySenderReport(from, { target: sessionId, text, ts: Date.now() });
    }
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

async function fallbackHcSend(state) {
  const hcArgs = ["send"];
  if (asJson) hcArgs.push("--json");
  hcArgs.push(target, text);
  const res = spawnSync("hc", hcArgs, { stdio: "inherit", windowsHide: true });
  if (res.status === 0) {
    const ts = Date.now();
    if (isDaemonSessionId(from)) {
      await notifyDaemonReportSent(state, from, {
        target,
        text,
        via: "hc_send",
        deliverAs,
        ts,
      });
    } else if (isLocalHcTerminalId(from)) {
      labelLegacySenderReport(from, { target, text, ts });
    }
  }
  process.exit(res.status ?? 1);
}

const daemonState = readDaemonState(appHome);

// 1. Direct daemon session ID target (sess_*).
if (isDaemonSessionId(target)) {
  await deliverToDaemonSession(daemonState, target, null);
}

// 2. Fast path for legacy hc terminals with an active inbox socket (e.g., t4c).
let targetId = target;
let metaPath = path.join(inboxDir, `${sanitizeId(targetId)}.json`);

// 3. If no direct inbox file matches, check live daemon sessions by sessionName.
if (!fs.existsSync(metaPath) && daemonState) {
  const daemonSessions = await fetchDaemonSessions(daemonState, 1500);
  const matched = matchDaemonSessionByName(daemonSessions, target);
  if (matched?.id) {
    await deliverToDaemonSession(daemonState, matched.id, daemonSessions);
  }
}

// 4. Legacy hc resolution (handles terminal names like "demo2" -> "t1w").
if (!fs.existsSync(metaPath)) {
  const info = resolveHcTerminalInfo(target);
  if (info?.address) {
    targetId = info.address;
    metaPath = path.join(inboxDir, `${sanitizeId(targetId)}.json`);
  }
}

if (!fs.existsSync(metaPath)) {
  await fallbackHcSend(daemonState);
}

let meta = null;
try {
  meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
} catch {
  await fallbackHcSend(daemonState);
}

if (!meta?.endpoint) {
  await fallbackHcSend(daemonState);
}

let fromName = null;
if (from) {
  if (isDaemonSessionId(from)) {
    const sessions = daemonState ? await fetchDaemonSessions(daemonState, 1500) : null;
    fromName = resolveSenderName(from, sessions);
  } else {
    const info = resolveHcTerminalInfo(from);
    if (info?.name) fromName = info.name;
  }
}

const deliveredAt = Date.now();
const ack = await tryDeliverInbox(meta.endpoint, {
  from,
  fromName,
  text,
  deliverAs,
  ts: deliveredAt,
});

if (ack?.ok) {
  if (isDaemonSessionId(from)) {
    await notifyDaemonReportSent(daemonState, from, {
      target: targetId,
      text,
      via: "report_sent",
      deliverAs,
      ts: deliveredAt,
    });
  } else if (isLocalHcTerminalId(from)) {
    labelLegacySenderReport(from, { target: targetId, text, ts: deliveredAt });
  }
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

await fallbackHcSend(daemonState);
