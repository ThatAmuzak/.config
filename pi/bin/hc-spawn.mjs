#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

function usage() {
  console.error(
    "Usage: hc-spawn [--template <name>] --name <name> [--cwd <dir>] [--harness <pi|agy>] [--model <provider/id|id>] [--provider <name>] [--thinking <level>] [--parent <id>] [--space <id>] [--no-model-inherit] [--outlive-parent] [--legacy-hc] [--dry-run] <task>"
  );
  process.exit(2);
}

function splitCommandLine(line) {
  const tokens = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasToken = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      buf += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch) && !inSingle && !inDouble) {
      if (hasToken) {
        tokens.push(buf);
        buf = "";
        hasToken = false;
      }
      continue;
    }
    buf += ch;
    hasToken = true;
  }
  if (escaped) buf += "\\";
  if (hasToken) tokens.push(buf);
  return tokens;
}

function isDaemonSessionId(ref) {
  return typeof ref === "string" && /^sess_[a-zA-Z0-9_-]+$/.test(ref.trim());
}

function readDaemonState(appHome) {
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

function resolveHcTerminalInfo(ref) {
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

async function findParentDaemonSession(daemonState, parentId) {
  if (!daemonState || !isDaemonSessionId(parentId)) return null;
  try {
    const res = await fetchJsonWithTimeout(
      `${daemonState.httpUrl}/sessions`,
      { headers: { Authorization: `Bearer ${daemonState.token}` } },
      2000
    );
    if (!res.ok || !Array.isArray(res.data?.sessions)) return null;
    return res.data.sessions.find((s) => s?.id === parentId) || null;
  } catch {
    return null;
  }
}

function parseTemplate(tplPath) {
  const raw = fs.readFileSync(tplPath, "utf8");
  let frontmatter = "";
  let body = raw.trim();
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (match) {
    frontmatter = match[1];
    body = match[2].trim();
  }

  let cmdArgs = ["pi"];
  const cmdMatch = frontmatter.match(/^command:\s*(.+?)\s*$/m);
  if (cmdMatch) {
    cmdArgs = splitCommandLine(cmdMatch[1].trim());
  }

  let templateHarness = null;
  let templateProvider = null;
  let templateModel = null;
  let templateThinking = null;
  let templateTools = [];

  if (cmdArgs[0]) {
    const base = path.basename(cmdArgs[0]).toLowerCase();
    if (base === "agy" || base === "agy.exe") templateHarness = "agy";
    else if (base === "pi" || base === "pi.cmd" || base === "pi.exe") templateHarness = "pi";
  }

  for (let i = 1; i < cmdArgs.length; i++) {
    const tok = cmdArgs[i];
    if (tok === "--provider" && cmdArgs[i + 1]) {
      templateProvider = cmdArgs[++i];
    } else if (tok === "--model" && cmdArgs[i + 1]) {
      templateModel = cmdArgs[++i];
    } else if ((tok === "--thinking" || tok === "--effort") && cmdArgs[i + 1]) {
      templateThinking = cmdArgs[++i];
    } else if (tok === "--tools" && cmdArgs[i + 1]) {
      templateTools = cmdArgs[++i]
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
    }
  }

  return { cmdArgs, templateBody: body, templateHarness, templateProvider, templateModel, templateThinking, templateTools };
}

const args = process.argv.slice(2);
let template = null;
let name = null;
let cwd = process.cwd();
let harness = null;
let model = null;
let provider = null;
let thinking = null;
let parent = process.env.HC_TERMINAL_ID || process.env.AGENT_SESSION_ID || null;
let space = null;
let noModelInherit = false;
let outliveParent = false;
let legacyHc = false;
let dryRun = false;
const positional = [];

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--") {
    positional.push(...args.slice(i + 1));
    break;
  }
  switch (a) {
    case "--template":
    case "-t":
      template = args[++i];
      break;
    case "--name":
    case "-n":
      name = args[++i];
      break;
    case "--cwd":
      cwd = args[++i];
      break;
    case "--harness":
      harness = args[++i];
      break;
    case "--model":
    case "-m":
      model = args[++i];
      break;
    case "--provider":
    case "-p":
      provider = args[++i];
      break;
    case "--thinking":
    case "--effort":
      thinking = args[++i];
      break;
    case "--parent":
      parent = args[++i];
      break;
    case "--space":
      space = args[++i];
      break;
    case "--no-model-inherit":
      noModelInherit = true;
      break;
    case "--outlive-parent":
      outliveParent = true;
      break;
    case "--legacy-hc":
      legacyHc = true;
      break;
    case "--dry-run":
      dryRun = true;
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

const task = positional.join(" ").trim();
if (!name || !task) usage();

if (harness !== null) {
  harness = harness.trim().toLowerCase();
  if (harness !== "pi" && harness !== "agy") {
    console.error(`Unsupported harness: ${harness} (expected pi or agy)`);
    process.exit(2);
  }
}

const homeDir = os.homedir();
const appHome = process.env.HERDR_APP_HOME?.trim() || path.join(homeDir, ".config", "herdr-app");
const piDir = process.env.PI_CODING_AGENT_DIR || path.join(homeDir, ".config", "pi");
const templatesDir = path.join(homeDir, ".config", "herdr-core", "templates");

let cmdArgs = ["pi"];
let templateBody = "";
let templateHarness = null;
let templateProvider = null;
let templateModel = null;
let templateThinking = null;
let templateTools = [];

if (template) {
  const tplPath = path.join(templatesDir, `${template}.md`);
  if (!fs.existsSync(tplPath)) {
    console.error(`Template not found: ${tplPath}`);
    process.exit(1);
  }
  ({
    cmdArgs,
    templateBody,
    templateHarness,
    templateProvider,
    templateModel,
    templateThinking,
    templateTools,
  } = parseTemplate(tplPath));
}

let explicitProvider = provider;
let explicitModel = model;
if (explicitModel && !explicitProvider && explicitModel.includes("/")) {
  const slash = explicitModel.indexOf("/");
  explicitProvider = explicitModel.slice(0, slash);
  explicitModel = explicitModel.slice(slash + 1);
}

const daemonStateHint = readDaemonState(appHome);
const parentDaemonSession =
  !legacyHc && parent && isDaemonSessionId(parent)
    ? await findParentDaemonSession(daemonStateHint, parent)
    : null;
const parentTerminalInfo =
  !legacyHc && parent && !isDaemonSessionId(parent) ? resolveHcTerminalInfo(parent) : null;

let resolvedHarness = harness || templateHarness;
if (!resolvedHarness && explicitProvider === "agy") {
  resolvedHarness = "agy";
}
if (!resolvedHarness && parentDaemonSession?.harness && !explicitModel && !templateModel) {
  resolvedHarness = parentDaemonSession.harness;
}
if (!resolvedHarness) {
  resolvedHarness = "pi";
}

let resolvedProvider = explicitProvider || templateProvider;
let resolvedModel = explicitModel || templateModel;
let resolvedThinking = thinking || templateThinking;

if (!resolvedModel && !noModelInherit && parent) {
  if (parentDaemonSession?.model?.id) {
    const parentHarness = parentDaemonSession.harness || null;
    if (!parentHarness || parentHarness === resolvedHarness) {
      resolvedProvider = parentDaemonSession.model.provider || null;
      resolvedModel = parentDaemonSession.model.id;
    }
  } else if (!isDaemonSessionId(parent) && resolvedHarness === "pi") {
    const safeParent = parent.replace(/[^a-zA-Z0-9._-]/g, "_");
    const stateFile = path.join(piDir, "herdr-agents", "session-models", `${safeParent}.json`);
    if (fs.existsSync(stateFile)) {
      try {
        const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        if (state?.provider && state?.model) {
          resolvedProvider = String(state.provider);
          resolvedModel = String(state.model);
        }
      } catch {
        // Fall back to harness defaults if unreadable.
      }
    }
  }
}

if (legacyHc) {
  const filtered = [];
  for (let i = 0; i < cmdArgs.length; i++) {
    const tok = cmdArgs[i];
    if (resolvedModel && (tok === "--provider" || tok === "--model")) {
      i++;
      continue;
    }
    if (thinking && tok === "--thinking") {
      i++;
      continue;
    }
    filtered.push(tok);
  }

  const insert = [];
  if (resolvedProvider && resolvedModel) {
    insert.push("--provider", resolvedProvider, "--model", resolvedModel);
  } else if (resolvedModel) {
    insert.push("--model", resolvedModel);
  }
  if (thinking) {
    insert.push("--thinking", thinking);
  }

  let finalPiArgs = [filtered[0], ...insert, ...filtered.slice(1)];
  if (process.platform === "win32" && finalPiArgs[0] === "pi") {
    const launcher = path.join(piDir, "bin", "pi-launcher.js");
    if (fs.existsSync(launcher)) {
      finalPiArgs = ["node", launcher, ...finalPiArgs.slice(1)];
    }
  }
  const fullTask = templateBody ? `${templateBody}\n\n${task}` : task;

  const hcArgs = ["run", "--bg", "--name", name, "--cwd", cwd, "--label", "hc.auto_agents=1"];
  if (template) hcArgs.push("--label", `hc.template=${template}`);
  if (parent) hcArgs.push("--parent", parent);
  if (outliveParent) hcArgs.push("--outlive-parent");
  hcArgs.push("--", ...finalPiArgs, fullTask);

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          via: "legacy-hc",
          harness: resolvedHarness,
          provider: resolvedProvider,
          model: resolvedModel,
          thinking: resolvedThinking,
          hcArgs,
        },
        null,
        2
      )
    );
    process.exit(0);
  }

  const res = spawnSync("hc", hcArgs, { stdio: "inherit", windowsHide: true });
  if (res.error) {
    console.error(res.error.message);
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}

const resolvedSpace =
  space ||
  parentDaemonSession?.space ||
  parentTerminalInfo?.labels?.["herdr.space"] ||
  null;
const parentName = parentDaemonSession?.sessionName || parentTerminalInfo?.name || null;

const resolvedCwd = path.resolve(cwd);
const sessionOptions = {
  harness: resolvedHarness,
  cwd: resolvedCwd,
  name,
  isSubagent: true,
};
if (parent) sessionOptions.parent = parent;
if (resolvedSpace) sessionOptions.space = resolvedSpace;
if (template) sessionOptions.template = template;
if (resolvedProvider) sessionOptions.provider = resolvedProvider;
if (resolvedModel) sessionOptions.model = resolvedModel;
if (resolvedThinking) sessionOptions.thinkingLevel = resolvedThinking;
if (resolvedHarness === "pi" && templateTools.length > 0) {
  sessionOptions.tools = templateTools;
}
const parentCallbackInstruction = parent
  ? `When you finish (or if you are blocked and need input), report back to your parent session by running:\nhc-msg ${parent} "<concise summary>"`
  : "";
const piAppendSystemPrompt = [templateBody, parentCallbackInstruction].filter(Boolean).join("\n\n");
if (resolvedHarness === "pi" && piAppendSystemPrompt) {
  sessionOptions.appendSystemPrompt = piAppendSystemPrompt;
}

const firstText =
  resolvedHarness === "agy"
    ? [templateBody, parentCallbackInstruction, task].filter(Boolean).join("\n\n")
    : task;

if (dryRun) {
  console.log(
    JSON.stringify(
      {
        via: "daemon",
        sessionOptions,
        first_message: { text: firstText, from: parent || null, fromName: parentName || null },
      },
      null,
      2
    )
  );
  process.exit(0);
}

const launcherFile = path.join(appHome, "agent-daemon", "launcher.mjs");
if (!fs.existsSync(launcherFile)) {
  console.error(`Agent daemon launcher not found: ${launcherFile}`);
  process.exit(1);
}

let daemonState;
try {
  const { ensureDaemonRunning } = await import(pathToFileURL(launcherFile).href);
  daemonState = await ensureDaemonRunning();
} catch (err) {
  console.error(`Failed to start agent daemon: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const createRes = await fetchJsonWithTimeout(
  `${daemonState.httpUrl}/sessions`,
  {
    method: "POST",
    headers: {
      Authorization: `Bearer ${daemonState.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(sessionOptions),
  },
  60000
);

if (!createRes.ok || !createRes.data?.ok || !createRes.data?.session?.id) {
  const errMsg = createRes.data?.error || `HTTP ${createRes.status}`;
  console.error(JSON.stringify({ ok: false, via: "daemon", error: errMsg }));
  process.exit(1);
}

const session = createRes.data.session;
const sessionId = session.id;

const msgPayload = {
  text: firstText,
  deliverAs: "followUp",
  ts: Date.now(),
};
if (parent) msgPayload.from = parent;
if (parentName) msgPayload.fromName = parentName;

let firstMessage = { sent: false };
try {
  const msgRes = await fetchJsonWithTimeout(
    `${daemonState.httpUrl}/sessions/${encodeURIComponent(sessionId)}/message`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemonState.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(msgPayload),
    },
    30000
  );
  if (msgRes.ok && msgRes.data?.ok) {
    firstMessage = {
      sent: true,
      method: msgRes.data.data?.method || "prompt",
    };
  } else {
    firstMessage = {
      sent: false,
      error: msgRes.data?.error || `HTTP ${msgRes.status}`,
    };
  }
} catch (err) {
  firstMessage = {
    sent: false,
    error: err instanceof Error ? err.message : String(err),
  };
}

if (!firstMessage.sent) {
  try {
    await fetchJsonWithTimeout(
      `${daemonState.httpUrl}/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${daemonState.token}`,
        },
      },
      10000
    );
  } catch {
    // Best-effort cleanup of orphaned session.
  }
}

const out = {
  ok: firstMessage.sent,
  via: "daemon",
  sessionId,
  address: sessionId,
  name,
  harness: session.harness,
  cwd: session.cwd,
  parent: session.parent ?? parent ?? null,
  space: session.space ?? resolvedSpace ?? null,
  template: session.template ?? template ?? null,
  provider: session.model?.provider ?? resolvedProvider ?? null,
  model: session.model?.id ?? resolvedModel ?? null,
  thinking: session.thinkingLevel ?? resolvedThinking ?? null,
  first_message: firstMessage,
};

console.log(JSON.stringify(out, null, 2));
process.exit(firstMessage.sent ? 0 : 1);
