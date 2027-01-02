#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  fetchDaemonSessions,
  fetchJsonWithTimeout,
  isDaemonSessionId,
  readDaemonState,
  resolveActiveHerdrSpace,
  resolveHcTerminalInfo,
} from "./hc-daemon-lib.mjs";

function usage() {
  console.error(
    "Usage: hc-spawn [--template <name>] --name <name> [--cwd <dir>] [--harness <pi|agy|opencode|codex|claude>] [--model <provider/id|id>] [--provider <name>] [--thinking <level>] [--parent <id>] [--space <id>] [--no-model-inherit] [--outlive-parent] [--legacy-hc] [--dry-run] <task>"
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

async function findParentDaemonSession(daemonState, parentId) {
  if (!daemonState || !isDaemonSessionId(parentId)) return null;
  const sessions = await fetchDaemonSessions(daemonState, 2000);
  return sessions?.find((s) => s?.id === parentId) || null;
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
    else if (base === "opencode" || base === "opencode.exe" || base === "opencode.cmd") {
      templateHarness = "opencode";
    } else if (base === "codex" || base === "codex.exe") {
      templateHarness = "codex";
    } else if (base === "claude" || base === "claude.exe") {
      templateHarness = "claude";
    } else if (base === "pi" || base === "pi.cmd" || base === "pi.exe") templateHarness = "pi";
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

  return {
    cmdArgs,
    templateBody: body,
    templateHarness,
    templateProvider,
    templateModel,
    templateThinking,
    templateTools,
  };
}

let parsedCli;
try {
  parsedCli = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      template: { type: "string", short: "t" },
      name: { type: "string", short: "n" },
      cwd: { type: "string" },
      harness: { type: "string" },
      model: { type: "string", short: "m" },
      provider: { type: "string", short: "p" },
      thinking: { type: "string" },
      effort: { type: "string" },
      parent: { type: "string" },
      space: { type: "string" },
      "no-model-inherit": { type: "boolean", default: false },
      "outlive-parent": { type: "boolean", default: false },
      "legacy-hc": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  usage();
}

const { values: opts, positionals } = parsedCli;
if (opts.help) usage();

const template = opts.template ?? null;
const name = opts.name ?? null;
const cwd = opts.cwd ?? process.cwd();
let harness = opts.harness ?? null;
const model = opts.model ?? null;
const provider = opts.provider ?? null;
const thinking = opts.thinking ?? opts.effort ?? null;
const parent = opts.parent ?? (process.env.HC_TERMINAL_ID || process.env.AGENT_SESSION_ID || null);
const space = opts.space ?? null;
const noModelInherit = Boolean(opts["no-model-inherit"]);
const outliveParent = Boolean(opts["outlive-parent"]);
const legacyHc = Boolean(opts["legacy-hc"]);
const dryRun = Boolean(opts["dry-run"]);

const task = positionals.join(" ").trim();
if (!name || !task) usage();

if (harness !== null) {
  harness = harness.trim().toLowerCase();
  if (
    harness !== "pi" &&
    harness !== "agy" &&
    harness !== "opencode" &&
    harness !== "codex" &&
    harness !== "claude"
  ) {
    console.error(`Unsupported harness: ${harness} (expected pi, agy, opencode, codex, or claude)`);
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

let explicitProvider = provider ? provider.trim() : null;
let explicitModel = model ? model.trim() : null;
let inferredHarnessFromModel = null;
if (explicitModel && /^opencode:/i.test(explicitModel)) {
  inferredHarnessFromModel = "opencode";
  explicitModel = explicitModel.slice("opencode:".length).trim();
} else if (explicitModel && /^agy:/i.test(explicitModel)) {
  inferredHarnessFromModel = "agy";
  explicitModel = explicitModel.slice("agy:".length).trim();
} else if (explicitModel && /^codex:/i.test(explicitModel)) {
  inferredHarnessFromModel = "codex";
  explicitModel = explicitModel.slice("codex:".length).trim();
} else if (explicitModel && /^claude:/i.test(explicitModel)) {
  inferredHarnessFromModel = "claude";
  explicitModel = explicitModel.slice("claude:".length).trim();
}
if (explicitModel && !explicitProvider && explicitModel.includes("/")) {
  const slash = explicitModel.indexOf("/");
  explicitProvider = explicitModel.slice(0, slash);
  explicitModel = explicitModel.slice(slash + 1);
}
const inferredHarnessFromProvider =
  explicitProvider?.toLowerCase() === "agy"
    ? "agy"
    : explicitProvider?.toLowerCase() === "opencode"
      ? "opencode"
      : explicitProvider?.toLowerCase() === "codex"
        ? "codex"
        : explicitProvider?.toLowerCase() === "claude"
          ? "claude"
          : null;
const explicitInferredHarness = inferredHarnessFromModel || inferredHarnessFromProvider;

const daemonStateHint = readDaemonState(appHome);
const parentDaemonSession =
  !legacyHc && parent && isDaemonSessionId(parent)
    ? await findParentDaemonSession(daemonStateHint, parent)
    : null;
const parentTerminalInfo =
  !legacyHc && parent && !isDaemonSessionId(parent) ? resolveHcTerminalInfo(parent) : null;

let resolvedHarness =
  harness ||
  explicitInferredHarness ||
  (!noModelInherit ? parentDaemonSession?.harness : null) ||
  templateHarness ||
  "pi";

let legacyPiState = null;
if (!noModelInherit && parent && !isDaemonSessionId(parent) && resolvedHarness === "pi") {
  const safeParent = parent.replace(/[^a-zA-Z0-9._-]/g, "_");
  const stateFile = path.join(piDir, "herdr-agents", "session-models", `${safeParent}.json`);
  if (fs.existsSync(stateFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (parsed && typeof parsed === "object") legacyPiState = parsed;
    } catch {
      // Fall back to harness/template defaults if unreadable.
    }
  }
}

const templateMatchesHarness = !templateHarness || templateHarness === resolvedHarness;
const parentMatchesHarness = !parentDaemonSession?.harness || parentDaemonSession.harness === resolvedHarness;

let inheritedProvider = null;
let inheritedModel = null;
if (!noModelInherit && parent) {
  if (parentDaemonSession?.model?.id && parentMatchesHarness) {
    inheritedProvider = parentDaemonSession.model.provider || null;
    inheritedModel = parentDaemonSession.model.id;
  } else if (legacyPiState?.provider && legacyPiState?.model) {
    inheritedProvider = String(legacyPiState.provider);
    inheritedModel = String(legacyPiState.model);
  }
}

const resolvedProvider =
  explicitProvider ||
  (!explicitModel ? inheritedProvider || (templateMatchesHarness ? templateProvider : null) : null);
const resolvedModel =
  explicitModel || inheritedModel || (templateMatchesHarness ? templateModel : null);

let inheritedThinking = null;
if (!noModelInherit && parent) {
  if (parentDaemonSession?.thinkingLevel && parentMatchesHarness) {
    inheritedThinking = String(parentDaemonSession.thinkingLevel).trim() || null;
  } else if (legacyPiState?.thinking) {
    inheritedThinking = String(legacyPiState.thinking).trim() || null;
  }
}
const resolvedThinking = thinking || inheritedThinking || templateThinking;

if (legacyHc) {
  if (!template && resolvedHarness !== "pi") {
    cmdArgs = [resolvedHarness];
  }
  const filtered = [];
  for (let i = 0; i < cmdArgs.length; i++) {
    const tok = cmdArgs[i];
    if (resolvedModel && (tok === "--provider" || tok === "--model")) {
      i++;
      continue;
    }
    if (resolvedThinking && (tok === "--thinking" || tok === "--effort")) {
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
  if (resolvedThinking) {
    insert.push("--thinking", resolvedThinking);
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
  resolveActiveHerdrSpace() ||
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
if (resolvedHarness === "opencode" || resolvedHarness === "codex" || resolvedHarness === "claude") {
  sessionOptions.skipPermissions = true;
}
if (resolvedHarness === "pi" && templateTools.length > 0) {
  sessionOptions.tools = templateTools;
}
const parentCallbackInstruction = parent
  ? `When you finish (or if you are blocked and need input), report back to your parent session by running:\nhc-msg ${parent} "<concise summary>"`
  : "";
const piAppendSystemPrompt = [templateBody, parentCallbackInstruction].filter(Boolean).join("\n\n");
if (
  (resolvedHarness === "pi" || resolvedHarness === "codex" || resolvedHarness === "claude") &&
  piAppendSystemPrompt
) {
  sessionOptions.appendSystemPrompt = piAppendSystemPrompt;
}

// Keep `task` at byte 0 for agy and opencode so leading `/command` or `/skill` triggers natively.
const firstText =
  resolvedHarness === "agy" || resolvedHarness === "opencode"
    ? [task, templateBody, parentCallbackInstruction].filter(Boolean).join("\n\n")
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
