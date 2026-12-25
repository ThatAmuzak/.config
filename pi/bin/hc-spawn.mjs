#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function usage() {
  console.error(
    "Usage: hc-spawn [--template <name>] --name <name> [--cwd <dir>] [--model <provider/id|id>] [--provider <name>] [--thinking <level>] [--parent <id>] [--no-model-inherit] [--outlive-parent] [--dry-run] <task>"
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

const args = process.argv.slice(2);
let template = null;
let name = null;
let cwd = process.cwd();
let model = null;
let provider = null;
let thinking = null;
let parent = process.env.HC_TERMINAL_ID || null;
let noModelInherit = false;
let outliveParent = false;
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
    case "--model":
    case "-m":
      model = args[++i];
      break;
    case "--provider":
    case "-p":
      provider = args[++i];
      break;
    case "--thinking":
      thinking = args[++i];
      break;
    case "--parent":
      parent = args[++i];
      break;
    case "--no-model-inherit":
      noModelInherit = true;
      break;
    case "--outlive-parent":
      outliveParent = true;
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

const homeDir = os.homedir();
const piDir = process.env.PI_CODING_AGENT_DIR || path.join(homeDir, ".config", "pi");
const templatesDir = path.join(homeDir, ".config", "herdr-core", "templates");

let cmdArgs = ["pi"];
let templateBody = "";

if (template) {
  const tplPath = path.join(templatesDir, `${template}.md`);
  if (!fs.existsSync(tplPath)) {
    console.error(`Template not found: ${tplPath}`);
    process.exit(1);
  }
  const raw = fs.readFileSync(tplPath, "utf8");
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (match) {
    const frontmatter = match[1];
    templateBody = match[2].trim();
    const cmdMatch = frontmatter.match(/^command:\s*(.+?)\s*$/m);
    if (cmdMatch) {
      cmdArgs = splitCommandLine(cmdMatch[1].trim());
    }
  } else {
    templateBody = raw.trim();
  }
}

let resolvedProvider = provider;
let resolvedModel = model;

if (resolvedModel && !resolvedProvider && resolvedModel.includes("/")) {
  const slash = resolvedModel.indexOf("/");
  resolvedProvider = resolvedModel.slice(0, slash);
  resolvedModel = resolvedModel.slice(slash + 1);
}

if (!resolvedModel && !noModelInherit && parent) {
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
      // Fall back to pi defaults if unreadable.
    }
  }
}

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
  console.log(JSON.stringify({ provider: resolvedProvider, model: resolvedModel, thinking, hcArgs }, null, 2));
  process.exit(0);
}

const res = spawnSync("hc", hcArgs, { stdio: "inherit", windowsHide: true });
if (res.error) {
  console.error(res.error.message);
  process.exit(1);
}
process.exit(res.status ?? 1);
