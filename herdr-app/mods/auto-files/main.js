import { View, div } from "gpui-kit";
import {
  appHome,
  checking,
  exec,
  focused,
  hc,
  home,
  nextCommand,
  notify,
  panes,
  readTextFile,
  run,
  setShared,
  shared,
  spaces,
  terminals,
  watchFolder,
  window,
  writeTextFile,
} from "herdr";

const MAX_SPLITS_PER_HOST = 3;
const TICK_MS = 1000;
const HOST_POLL_MS = 15000;
const ASSIGN_TTL_MS = 10000;
const COMPACT_BYTES = 128 * 1024;
const MAX_EVENT_ATTEMPTS = 40;

const FILES_TAB_PREFIX = "tbfil";
const FILES_TAB_RE = /^Files(?:-(\d+))?$/;
const LAZYGIT_TAB_PREFIX = "tblzg";
const AGENTS_TAB_PREFIX = "tbagt";
const AGENTS_TAB_RE = /^Agents(?: (\d+))?$/;

const SHARED_DISABLED_KEY = "auto-files.disabledSpaces";
const SHARED_HOSTS_KEY = "auto-files.hosts";

const LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "cargo.lock",
  "bun.lockb",
  "bun.lock",
  "poetry.lock",
  "composer.lock",
  "gemfile.lock",
  "pipfile.lock",
  "uv.lock",
  "flake.lock",
]);

const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".icns", ".tif", ".tiff",
  ".pdf", ".zip", ".tar", ".gz", ".bz2", ".xz", ".7z", ".rar",
  ".exe", ".dll", ".so", ".dylib", ".pdb", ".obj", ".o", ".a", ".lib",
  ".class", ".jar", ".pyc", ".pyo", ".wasm",
  ".ttf", ".otf", ".woff", ".woff2", ".eot",
  ".mp3", ".mp4", ".wav", ".flac", ".ogg", ".avi", ".mov", ".mkv", ".webm",
  ".sqlite", ".sqlite3", ".db", ".bin", ".dat", ".iso", ".dmg",
]);

const NVIM_LIST_EXPR =
  'luaeval(\'vim.json.encode(vim.tbl_filter(function(x) return x ~= nil end, vim.tbl_map(function(w) local cfg = vim.api.nvim_win_get_config(w); if cfg.relative ~= "" then return nil end; local b = vim.api.nvim_win_get_buf(w); return { win = w, buf = b, name = vim.api.nvim_buf_get_name(b), bt = vim.bo[b].buftype, mod = vim.bo[b].modified } end, vim.api.nvim_tabpage_list_wins(0))))\')';

const NVIM_RELOAD_EXPR =
  'luaeval(\'(function() vim.schedule(function() pcall(vim.cmd, "silent! checktime") end); return "ok" end)()\')';

function isWin() {
  const plat = window()?.platform;
  if (plat) return plat === "windows";
  return /^[A-Za-z]:[\\/]/.test(home() || "");
}

function normSlashes(p) {
  if (typeof p !== "string") return "";
  let s = p.trim().replace(/\\/g, "/");
  if (s.startsWith("//")) {
    s = "//" + s.slice(2).replace(/\/+/g, "/");
  } else {
    s = s.replace(/\/+/g, "/");
  }
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) {
    s = s.replace(/\/+$/, "");
  }
  return s;
}

function normKey(p) {
  const s = normSlashes(p);
  return isWin() || /^[A-Za-z]:\//.test(s) ? s.toLowerCase() : s;
}

function dataDirPath() {
  return normSlashes(appHome()) + "/data";
}

function queueFilePath() {
  return dataDirPath() + "/file-events.jsonl";
}

function hostSyncScriptPath() {
  return normSlashes(appHome()) + "/mods/auto-files/host-sync.lua";
}

function makeHostStateFile(pipe) {
  const base = String(pipe || "").replace(/^.*[\\/]/, "") || ("herdr-nvim-" + randomHex(8));
  return dataDirPath() + "/hosts/" + base + ".json";
}

function randomHex(len) {
  const chars = "0123456789abcdef";
  let out = "";
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function randomTabId(prefix) {
  return prefix + randomHex(27);
}

function makeNvimPipe() {
  const id = randomHex(10);
  if (isWin()) {
    return `\\\\.\\pipe\\herdr-nvim-${id}`;
  }
  return `/tmp/herdr-nvim-${id}.sock`;
}

function vimSingleQuote(str) {
  return "'" + String(str).replace(/'/g, "''") + "'";
}

function buildNvimOpenExpr(filePath) {
  const luaFn =
    '(function(p) ' +
    'local wins = vim.tbl_filter(function(w) return vim.api.nvim_win_get_config(w).relative == "" end, vim.api.nvim_tabpage_list_wins(0)); ' +
    'local reuse = false; ' +
    'if #wins == 1 then ' +
    'local b = vim.api.nvim_win_get_buf(wins[1]); ' +
    'local name = vim.api.nvim_buf_get_name(b); ' +
    'local bt = vim.bo[b].buftype; ' +
    'local mod = vim.bo[b].modified; ' +
    'local lines = vim.api.nvim_buf_get_lines(b, 0, 2, false); ' +
    'if name == "" and bt == "" and not mod and #lines <= 1 and (lines[1] or "") == "" then reuse = true end ' +
    'end; ' +
    'local function do_open() ' +
    'local cur = vim.api.nvim_get_current_win(); ' +
    'if reuse then vim.cmd("edit " .. vim.fn.fnameescape(p)) ' +
    'else vim.cmd("botright vsplit " .. vim.fn.fnameescape(p)); vim.cmd("wincmd ="); ' +
    'if vim.api.nvim_win_is_valid(cur) then pcall(vim.api.nvim_set_current_win, cur) end end ' +
    'end; ' +
    'local ok = pcall(do_open); ' +
    'if not ok then vim.schedule(function() pcall(do_open) end) end; ' +
    'return "ok" ' +
    'end)(_A)';
  return `luaeval(${vimSingleQuote(luaFn)}, ${vimSingleQuote(filePath)})`;
}

function isAgentsTab(tab) {
  if (!tab) return false;
  if (AGENTS_TAB_RE.test(tab.name ?? "")) return true;
  if (typeof tab.id === "string" && tab.id.startsWith(AGENTS_TAB_PREFIX)) return true;
  return false;
}

function isFilesTab(tab) {
  if (!tab) return false;
  if (FILES_TAB_RE.test(tab.name ?? "")) return true;
  if (typeof tab.id === "string" && tab.id.startsWith(FILES_TAB_PREFIX)) return true;
  return false;
}

function filesTabOrder(name) {
  const m = FILES_TAB_RE.exec(name ?? "");
  if (!m) return 999999;
  return m[1] ? Number(m[1]) : 1;
}

function nextFilesTabName(space, reservedNames) {
  const used = new Set(
    (space?.tabs ?? [])
      .map((t) => t.name)
      .filter((n) => FILES_TAB_RE.test(n ?? ""))
  );
  for (const n of reservedNames ?? []) used.add(n);
  if (!used.has("Files")) return "Files";
  let n = 2;
  while (used.has(`Files-${n}`)) n += 1;
  return `Files-${n}`;
}

function isLocalAddress(addr) {
  return typeof addr === "string" && addr.length > 0 && !addr.includes("/");
}

function isSubagentTerminal(t, pane, tabById) {
  if (!t) return false;
  if (pane) {
    const tab = tabById.get(pane.tab);
    if (isAgentsTab(tab)) return true;
  }
  if (t.parent) {
    if (t.labels?.["hc.auto_agents"] === "1") return true;
    if (t.template) return true;
    if (t.program?.agent) return true;
    if (t.status) return true;
  }
  return false;
}

function isSpaceEnabled(spaceId) {
  const disabled = shared(SHARED_DISABLED_KEY);
  if (!disabled || typeof disabled !== "object") return true;
  return disabled[spaceId] !== true;
}

function isNoisePath(filePath) {
  const norm = normSlashes(filePath);
  if (!norm) return true;
  const lower = norm.toLowerCase();

  // Temp directories
  if (/^c:\/tmp(\/|$)/.test(lower)) return true;
  if (/^c:\/windows\/temp(\/|$)/.test(lower)) return true;
  if (/^\/tmp(\/|$)/.test(lower) || /^\/private\/tmp(\/|$)/.test(lower)) return true;
  if (/^\/var\/folders\//.test(lower)) return true;
  const homeLower = normSlashes(home()).toLowerCase();
  if (homeLower && lower.startsWith(homeLower + "/appdata/local/temp")) {
    const rest = lower.slice((homeLower + "/appdata/local/temp").length);
    if (rest === "" || rest.startsWith("/")) return true;
  }

  const segs = lower.split("/").filter(Boolean);
  for (const seg of segs) {
    if (seg === ".git" || seg === "node_modules") return true;
  }

  const base = segs[segs.length - 1] ?? "";
  if (LOCKFILES.has(base)) return true;

  const dot = base.lastIndexOf(".");
  if (dot > 0) {
    const ext = base.slice(dot);
    if (BINARY_EXTS.has(ext)) return true;
  }

  return false;
}

function dirnameOf(p) {
  const s = normSlashes(p);
  const idx = s.lastIndexOf("/");
  if (idx <= 0) return s;
  if (idx === 2 && /^[A-Za-z]:/.test(s)) return s.slice(0, 3);
  return s.slice(0, idx);
}

function formatPillLabel(filePath, spaceFolder) {
  const normFile = normSlashes(filePath);
  const keyFile = normKey(normFile);
  let rel = normFile;

  if (spaceFolder) {
    const normSpace = normSlashes(spaceFolder);
    const keySpace = normKey(normSpace);
    if (keyFile === keySpace) {
      rel = normFile.split("/").pop() || normFile;
    } else if (keyFile.startsWith(keySpace + "/")) {
      rel = normFile.slice(normSpace.length + 1);
    }
  }

  if (rel === normFile) {
    const normHome = normSlashes(home());
    const keyHome = normKey(normHome);
    if (keyHome && keyFile.startsWith(keyHome + "/")) {
      rel = "~/" + normFile.slice(normHome.length + 1);
    }
  }

  const segs = rel.split("/").filter(Boolean);
  if (segs.length > 3 && rel.length > 34) {
    return "…/" + segs.slice(-2).join("/");
  }
  return rel;
}

function findTermSpaceId(term, pane, tabSpace, termByAddr, spaceById, activeSpaceId) {
  if (pane) {
    const sp = tabSpace.get(pane.tab);
    if (sp && spaceById.has(sp)) return sp;
  }
  if (term?.labels?.["herdr.space"] && spaceById.has(term.labels["herdr.space"])) {
    return term.labels["herdr.space"];
  }
  const visited = new Set();
  let cur = term;
  while (cur?.parent && !visited.has(cur.address)) {
    visited.add(cur.address);
    const parent = termByAddr.get(cur.parent);
    if (!parent) break;
    const sp = parent.labels?.["herdr.space"];
    if (sp && spaceById.has(sp)) return sp;
    cur = parent;
  }
  if (activeSpaceId && spaceById.has(activeSpaceId)) return activeSpaceId;
  for (const [id, sp] of spaceById) {
    if (!sp.machine) return id;
  }
  return null;
}

function resolveUnifiedAgentPane(ev, sourceTerm, paneById, tabById, tabSpace, activeSpaceId) {
  const flips = shared("unified-agent.flips");
  const uaPanes = shared("unified-agent.panes");
  const uaSessions = shared("unified-agent.sessions");

  const buildMatch = (paneId, metaOverride = null) => {
    if (!paneId) return null;
    const pane = paneById.get(paneId);
    if (!pane || pane.mod !== "unified-agent") return null;
    const meta = metaOverride || (uaPanes && typeof uaPanes === "object" ? uaPanes[paneId] : null);
    return { pane, isSubagent: Boolean(meta?.isSubagent) };
  };

  if (ev.terminal && flips && typeof flips === "object") {
    const flip = flips[ev.terminal];
    if (flip && typeof flip === "object" && flip.paneId) {
      const match = buildMatch(flip.paneId);
      if (match) return match;
    }
  }

  if (ev.sessionId) {
    if (uaPanes && typeof uaPanes === "object") {
      for (const [pid, meta] of Object.entries(uaPanes)) {
        if (meta && meta.sessionId === ev.sessionId) {
          const match = buildMatch(pid, meta);
          if (match) return match;
        }
      }
    }
    if (uaSessions && typeof uaSessions === "object") {
      for (const [pid, sess] of Object.entries(uaSessions)) {
        if (sess && sess.sessionId === ev.sessionId) {
          const match = buildMatch(pid);
          if (match) return match;
        }
      }
    }
    if (flips && typeof flips === "object") {
      for (const flip of Object.values(flips)) {
        if (flip && flip.sessionId === ev.sessionId && flip.paneId) {
          const match = buildMatch(flip.paneId);
          if (match) return match;
        }
      }
    }
  }

  // Only fall back to focused/sole unified-agent pane when the event does not
  // belong to a distinct regular terminal or subagent.
  if (sourceTerm && (isSubagentTerminal(sourceTerm, null, tabById) || sourceTerm.labels?.["herdr.tab"])) {
    return null;
  }

  const targetSpace = ev.space || activeSpaceId || "";
  const f = focused();
  if (f?.pane) {
    const match = buildMatch(f.pane);
    if (match && (!targetSpace || tabSpace.get(match.pane.tab) === targetSpace)) {
      return match;
    }
  }

  if (targetSpace) {
    const candidates = [];
    for (const p of paneById.values()) {
      if (p.mod !== "unified-agent") continue;
      if (tabSpace.get(p.tab) !== targetSpace) continue;
      const meta = uaPanes && typeof uaPanes === "object" ? uaPanes[p.pane] : null;
      if (meta?.isSubagent) continue;
      candidates.push(p);
    }
    if (candidates.length === 1) {
      return { pane: candidates[0], isSubagent: false };
    }
  }

  return null;
}

export default class AutoFiles extends View {
  init(_props, cx) {
    this.busy = false;
    this.initializedQueue = false;
    this.queueOffset = 0;
    this.pendingEvents = []; // { terminal, path, ts, attempts }
    this.pendingRename = new Map(); // tabId -> { spaceId, name, at, focus }
    this.promoting = new Map(); // addr -> { spaceId, tabId, tabName, nextFile, pipe, at }
    this.spawning = new Map(); // addr -> { spaceId, tabId, tabName, role, pipe, initialFile, at }
    this.hostCache = new Map(); // addr -> { space, role, pipe, files: [{path, label}], splitCount, checkedAt }
    this.closing = new Set(); // addr
    this.restoreFocus = null; // { pane, tab, space, newTerm, seenAt, until }
    this.lastHostPollAt = 0;
    this.hostsDirty = true;
    this.dataWatch = null;
    this.lastPublishedJson = "";
    this.pendingLazygit = new Map(); // `${spaceId}|${cwdKey}` -> { tabId, at }
    this.timer = null;

    if (checking()) return;

    this.schedule(cx, 120);
    this.startDataWatch(cx);
    this.timer = cx.timer.every(TICK_MS, () => {
      void this.reconcile();
    });

    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "toggle") {
          this.toggleActiveSpace();
        } else if (cmd === "lazygit") {
          await this.openOrFocusLazygit();
        }
      }
    });
  }

  toggleActiveSpace() {
    const f = focused();
    const spaceId = f?.space ?? spaces().find((s) => s.active)?.id ?? null;
    if (!spaceId) return;
    const prev = shared(SHARED_DISABLED_KEY);
    const next = prev && typeof prev === "object" ? { ...prev } : {};
    const wasOff = next[spaceId] === true;
    if (wasOff) {
      delete next[spaceId];
    } else {
      next[spaceId] = true;
    }
    setShared(SHARED_DISABLED_KEY, next);
    const nowOn = wasOff;
    notify({
      title: nowOn ? "Auto-files: ON" : "Auto-files: OFF",
      body: nowOn
        ? "Agent edits will open in Neovim."
        : "Paused for this space (open files stay open).",
      level: "info",
      timeout: 2200,
    });
  }

  async openOrFocusLazygit() {
    const now = Date.now();
    const f = focused();
    const allSpaces = spaces();
    const spaceId = f?.space ?? allSpaces.find((s) => s.active)?.id ?? null;
    const space = allSpaces.find((s) => s.id === spaceId && !s.machine) ?? null;
    if (!space) return;

    const allPanes = panes();
    const paneByTerm = new Map();
    const tabSpace = new Map();
    for (const s of allSpaces) {
      for (const tab of s.tabs ?? []) {
        tabSpace.set(tab.id, s.id);
      }
    }
    for (const p of allPanes) {
      if (p.terminal) paneByTerm.set(p.terminal, p);
    }

    const focusedPane = f?.pane ? allPanes.find((p) => p.pane === f.pane) : null;
    const cwd = f?.cwd || focusedPane?.cwd || space.folder || home();
    await this.handleLazygitRequest(
      { spaceId: space.id, cwd },
      { allSpaces, allTerms: terminals(), paneByTerm, tabSpace, now }
    );
  }

  schedule(cx, delayMs = 100) {
    if (checking()) return;
    cx.timer.after(delayMs, () => {
      void this.reconcile();
    });
  }

  startDataWatch(cx) {
    if (checking()) return;
    const dir = dataDirPath();
    cx.spawn(async () => {
      for (;;) {
        try {
          this.dataWatch = watchFolder(dir);
          const changed = await this.dataWatch;
          if (!Array.isArray(changed) || changed.length === 0) return;
          this.hostsDirty = true;
          void this.reconcile();
        } catch {
          return;
        }
      }
    });
  }

  close() {
    this.dataWatch?.cancel();
    this.dataWatch = null;
  }

  async readHostStateFile(stateFile) {
    if (!stateFile) return null;
    try {
      const raw = await readTextFile(stateFile);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.files)) return null;
      const splitCount = typeof parsed.splitCount === "number" ? parsed.splitCount : parsed.files.length;
      return { splitCount, files: parsed.files };
    } catch {
      return null;
    }
  }

  async isBinaryOrMissing(filePath) {
    try {
      const content = await readTextFile(filePath);
      if (content === null) return true;
      if (content.includes("\0")) return true;
      return false;
    } catch (err) {
      const msg = String(err?.message ?? err);
      if (/too large|limit|1\s*mib|size/i.test(msg)) {
        try {
          const res = await exec(
            "node",
            [
              "-e",
              "const fs=require('fs');const fd=fs.openSync(process.argv[1],'r');const buf=Buffer.alloc(8192);const n=fs.readSync(fd,buf,0,8192,0);fs.closeSync(fd);process.stdout.write(buf.subarray(0,n).includes(0)?'BIN':'TXT');",
              filePath,
            ],
            { timeout: 3000 }
          );
          if (res.code === 0 && res.stdout.trim() === "TXT") return false;
        } catch {
          // Treat unreadable as binary/missing.
        }
      }
      return true;
    }
  }

  async queryNvimHost(pipe) {
    if (!pipe) return null;
    try {
      const res = await exec(
        "nvim",
        ["--headless", "--server", pipe, "--remote-expr", NVIM_LIST_EXPR],
        { timeout: 3000 }
      );
      if (res.code !== 0) return null;
      const raw = (res.stdout || "").trim();
      if (!raw) return null;
      const wins = JSON.parse(raw);
      if (!Array.isArray(wins)) return null;

      const seen = new Set();
      const files = [];
      let fileWinCount = 0;
      for (const w of wins) {
        if (!w || w.bt !== "" || typeof w.name !== "string") continue;
        const name = w.name.trim();
        if (!name) continue;
        fileWinCount += 1;
        const k = normKey(name);
        if (!seen.has(k)) {
          seen.add(k);
          files.push(name);
        }
      }
      return { splitCount: fileWinCount, files };
    } catch {
      return null;
    }
  }

  async openInNvimHost(pipe, filePath) {
    try {
      const expr = buildNvimOpenExpr(filePath);
      const res = await exec(
        "nvim",
        ["--headless", "--server", pipe, "--remote-expr", expr],
        { timeout: 4000 }
      );
      return res.code === 0;
    } catch {
      return false;
    }
  }

  async reloadNvimHost(pipe) {
    try {
      const res = await exec(
        "nvim",
        ["--headless", "--server", pipe, "--remote-expr", NVIM_RELOAD_EXPR],
        { timeout: 3000 }
      );
      return res.code === 0;
    } catch {
      return false;
    }
  }

  async readNewEvents() {
    const qPath = queueFilePath();
    const text = await readTextFile(qPath);
    if (!this.initializedQueue) {
      this.initializedQueue = true;
      this.queueOffset = text ? text.length : 0;
      return;
    }
    if (text === null) {
      this.queueOffset = 0;
      return;
    }
    if (text.length < this.queueOffset) {
      this.queueOffset = 0;
    }
    if (text.length === this.queueOffset) {
      return;
    }

    const chunk = text.slice(this.queueOffset);
    const lastNl = chunk.lastIndexOf("\n");
    if (lastNl === -1) {
      // Partial line still being written; wait for newline.
      return;
    }

    const complete = chunk.slice(0, lastNl + 1);
    this.queueOffset += complete.length;

    for (const rawLine of complete.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const ev = JSON.parse(line);
        if (typeof ev?.path === "string" && ev.path.trim()) {
          this.pendingEvents.push({
            terminal: typeof ev.terminal === "string" ? ev.terminal.trim() : "",
            sessionId: typeof ev.sessionId === "string" ? ev.sessionId.trim() : "",
            space: typeof ev.space === "string" ? ev.space.trim() : "",
            path: ev.path.trim(),
            explicit: ev.explicit === true,
            ts: typeof ev.ts === "number" ? ev.ts : Date.now(),
            attempts: 0,
          });
        }
      } catch {
        // Ignore malformed JSONL lines.
      }
    }

    // Compact queue file once fully consumed and large.
    if (this.queueOffset === text.length && text.length >= COMPACT_BYTES) {
      try {
        await writeTextFile(qPath, "", text);
        this.queueOffset = 0;
      } catch {
        // Concurrent append happened; will read tail on next tick.
      }
    }
  }

  async spawnNvimHost({ spaceId, tabId, tabName, role, filePath, cwd }) {
    const pipe = makeNvimPipe();
    const stateFile = makeHostStateFile(pipe);
    const syncScript = hostSyncScriptPath();
    const args = [
      "run",
      "--bg",
      "--json",
      "--no-parent",
      "--no-notify",
      "--outlive-parent",
      "--rm",
    ];
    if (cwd) args.push("--cwd", cwd);
    args.push(
      "--label", "hc.auto_files=1",
      "--label", `hc.nvim_pipe=${pipe}`,
      "--label", `hc.host_state=${stateFile}`,
      "--label", `hc.file_space=${spaceId}`,
      "--label", `hc.file_role=${role}`,
      "--label", "hc.auto_close_on_exit=1",
      "--label", `herdr.space=${spaceId}`,
      "--label", `herdr.tab=${tabId}`,
      "--",
      "nvim",
      "--listen",
      pipe,
      "--cmd",
      `let g:herdr_host_state=${vimSingleQuote(stateFile)}`,
      "-S",
      syncScript,
      filePath
    );

    const res = await hc(args);
    if (res.code !== 0) {
      setShared("auto-files.error", `hc run nvim failed: ${res.stderr || res.stdout}`);
      return null;
    }

    let addr = null;
    try {
      const parsed = JSON.parse(res.stdout);
      addr = parsed?.address || parsed?.id || null;
    } catch {
      const m = /\b(t\d+)\b/.exec(res.stdout || "");
      if (m) addr = m[1];
    }

    if (addr) {
      const now = Date.now();
      this.spawning.set(addr, {
        spaceId,
        tabId,
        tabName,
        role,
        pipe,
        stateFile,
        initialFile: filePath,
        at: now,
      });
      if (role === "tab" && tabName) {
        this.pendingRename.set(tabId, { spaceId, name: tabName, at: now, focus: false });
      }
    }
    return { addr, pipe };
  }

  async handleLazygitRequest(req, { allSpaces, allTerms, paneByTerm, tabSpace, now }) {
    const space = allSpaces.find((s) => s.id === req.spaceId && !s.machine);
    if (!space) return;
    const cwd = req.cwd || space.folder || home();
    const cwdKey = normKey(cwd);
    const dedupeKey = `${space.id}|${cwdKey}`;

    // Check existing live lazygit tab for same cwd in space.
    for (const t of allTerms) {
      if (t.state !== "live") continue;
      const isLg =
        t.labels?.["hc.lazygit"] === "1" ||
        t.program?.key === "lazygit" ||
        (Array.isArray(t.argv) && String(t.argv[0] ?? "").toLowerCase().includes("lazygit"));
      if (!isLg) continue;
      const p = paneByTerm.get(t.address);
      if (!p || tabSpace.get(p.tab) !== space.id) continue;
      const tCwd = t.labels?.["hc.lazygit_cwd"] || p.cwd || t.cwd || "";
      if (normKey(tCwd) === cwdKey) {
        const cur = focused();
        if (cur?.tab !== p.tab) {
          run("tab.select", { id: p.tab });
        }
        if (cur?.pane !== p.pane) {
          run("pane.focus", { pane: p.pane });
        }
        return;
      }
    }

    const inFlight = this.pendingLazygit.get(dedupeKey);
    if (inFlight && now - inFlight.at < ASSIGN_TTL_MS) {
      return;
    }

    const tabId = randomTabId(LAZYGIT_TAB_PREFIX);
    this.pendingLazygit.set(dedupeKey, { tabId, at: now });
    this.pendingRename.set(tabId, { spaceId: space.id, name: "lazygit", at: now, focus: true });

    const args = [
      "run",
      "--bg",
      "--json",
      "--no-parent",
      "--no-notify",
      "--outlive-parent",
      "--rm",
    ];
    if (cwd) args.push("--cwd", cwd);
    args.push(
      "--label", "hc.auto_close_on_exit=1",
      "--label", "hc.lazygit=1",
      "--label", `hc.lazygit_cwd=${cwd}`,
      "--label", `herdr.space=${space.id}`,
      "--label", `herdr.tab=${tabId}`,
      "--",
      "lazygit"
    );

    const res = await hc(args);
    if (res.code !== 0) {
      this.pendingLazygit.delete(dedupeKey);
      this.pendingRename.delete(tabId);
      setShared("auto-files.error", `hc run lazygit failed: ${res.stderr || res.stdout}`);
    }
  }

  async refreshSpaceHosts(spaceId, space, liveHosts) {
    const results = await Promise.all(
      liveHosts.map(async (h) => {
        const polled = (await this.readHostStateFile(h.stateFile)) ?? (await this.queryNvimHost(h.pipe));
        const spaceFolder = space?.folder ?? "";
        if (polled) {
          const files = polled.files.map((fp) => ({
            path: fp,
            label: formatPillLabel(fp, spaceFolder),
          }));
          const entry = {
            space: spaceId,
            role: h.role,
            pipe: h.pipe,
            files,
            splitCount: polled.splitCount,
            checkedAt: Date.now(),
            rpcReady: true,
          };
          this.hostCache.set(h.address, entry);
          this.spawning.delete(h.address);
          return { host: h, info: entry };
        }
        const cached = this.hostCache.get(h.address);
        if (cached) {
          return { host: h, info: { ...cached, rpcReady: false } };
        }
        const spawnInfo = this.spawning.get(h.address);
        const fallbackFiles = spawnInfo?.initialFile
          ? [{ path: spawnInfo.initialFile, label: formatPillLabel(spawnInfo.initialFile, spaceFolder) }]
          : [];
        const entry = {
          space: spaceId,
          role: h.role,
          pipe: h.pipe,
          files: fallbackFiles,
          splitCount: fallbackFiles.length,
          checkedAt: 0,
          rpcReady: false,
        };
        this.hostCache.set(h.address, entry);
        return { host: h, info: entry };
      })
    );
    return results;
  }

  publishHosts(liveHostAddrs) {
    const out = {};
    for (const addr of liveHostAddrs) {
      const info = this.hostCache.get(addr);
      if (!info) continue;
      out[addr] = {
        space: info.space,
        role: info.role,
        pipe: info.pipe,
        files: info.files,
      };
    }
    const serialized = JSON.stringify(out);
    if (serialized !== this.lastPublishedJson) {
      this.lastPublishedJson = serialized;
      setShared(SHARED_HOSTS_KEY, out);
    }
  }

  async cleanupFinishedTerminal(addr, pane, canClosePane) {
    try {
      if (pane && canClosePane) {
        run("pane.close", { pane: pane.pane });
      }
      await hc(["rm", addr]);
    } catch {
      // Retry on a future tick if still present.
    } finally {
      this.hostCache.delete(addr);
      this.spawning.delete(addr);
      this.promoting.delete(addr);
      this.closing.delete(addr);
    }
  }

  collectLiveHosts(allTerms, paneByTerm, tabById) {
    const list = [];
    for (const t of allTerms) {
      if (t.state !== "live") continue;
      if (!isLocalAddress(t.address)) continue;
      if (t.labels?.["hc.auto_files"] !== "1") continue;
      const pipe = t.labels?.["hc.nvim_pipe"] || this.spawning.get(t.address)?.pipe || "";
      const stateFile = t.labels?.["hc.host_state"] || this.spawning.get(t.address)?.stateFile || "";
      const spaceId =
        t.labels?.["hc.file_space"] ||
        t.labels?.["herdr.space"] ||
        this.spawning.get(t.address)?.spaceId ||
        "";
      if (!pipe || !spaceId) continue;
      const pane = paneByTerm.get(t.address) ?? null;
      const tab = pane ? tabById.get(pane.tab) : null;
      const role =
        this.promoting.has(t.address)
          ? "tab"
          : t.labels?.["hc.file_role"] || (isFilesTab(tab) ? "tab" : "split");
      const tabName =
        this.promoting.get(t.address)?.tabName ||
        tab?.name ||
        this.spawning.get(t.address)?.tabName ||
        "";
      list.push({
        address: t.address,
        term: t,
        pane,
        tab,
        tabName,
        spaceId,
        role,
        pipe,
        stateFile,
      });
    }
    return list;
  }

  async reconcile() {
    if (this.busy) return;
    this.busy = true;

    try {
      const now = Date.now();
      const allSpaces = spaces();
      const allPanes = panes();
      const allTerms = terminals();

      const spaceById = new Map(allSpaces.map((s) => [s.id, s]));
      const tabById = new Map();
      const tabSpace = new Map();
      for (const s of allSpaces) {
        for (const tab of s.tabs ?? []) {
          tabById.set(tab.id, tab);
          tabSpace.set(tab.id, s.id);
        }
      }

      const termByAddr = new Map(allTerms.map((t) => [t.address, t]));
      const paneByTerm = new Map();
      const paneById = new Map();
      const panesByTab = new Map();
      for (const p of allPanes) {
        paneById.set(p.pane, p);
        if (p.terminal) paneByTerm.set(p.terminal, p);
        if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
        panesByTab.get(p.tab).push(p);
      }

      const activeSpaceId = allSpaces.find((s) => s.active && !s.machine)?.id ?? null;

      // 0. Prune expired pending lazygit launches.
      for (const [k, info] of this.pendingLazygit) {
        if (tabById.has(info.tabId) || now - info.at > ASSIGN_TTL_MS) {
          this.pendingLazygit.delete(k);
        }
      }

      // 1. Handle pending tab renames (+ focus for lazygit tabs).
      for (const [tabId, info] of this.pendingRename) {
        const tab = tabById.get(tabId);
        if (tab) {
          if (tab.name !== info.name) {
            run("tab.rename", { id: tabId, name: info.name });
          }
          if (info.focus) {
            if (!tab.active) {
              run("tab.select", { id: tabId });
            }
            const tp = (panesByTab.get(tabId) ?? []).find((p) => p.terminal);
            if (tp && !tp.focused) {
              run("pane.focus", { pane: tp.pane });
            }
          }
          this.pendingRename.delete(tabId);
        } else if (now - info.at > ASSIGN_TTL_MS) {
          this.pendingRename.delete(tabId);
        }
      }

      // Also rename any unnamed tbfil* / tblzg* tabs left across mod reload.
      for (const s of allSpaces) {
        const unnamedFiles = (s.tabs ?? []).filter(
          (tab) =>
            tab.id.startsWith(FILES_TAB_PREFIX) &&
            !FILES_TAB_RE.test(tab.name ?? "") &&
            !this.pendingRename.has(tab.id)
        );
        if (unnamedFiles.length > 0) {
          const reserved = new Set();
          for (const tab of unnamedFiles) {
            const name = nextFilesTabName(s, reserved);
            reserved.add(name);
            run("tab.rename", { id: tab.id, name });
          }
        }
        for (const tab of s.tabs ?? []) {
          if (
            tab.id.startsWith(LAZYGIT_TAB_PREFIX) &&
            tab.name !== "lazygit" &&
            !this.pendingRename.has(tab.id)
          ) {
            run("tab.rename", { id: tab.id, name: "lazygit" });
          }
        }
      }

      // 2. Restore focus if splitting beside an agent ever stole focus.
      if (this.restoreFocus) {
        const rf = this.restoreFocus;
        if (now > rf.until) {
          this.restoreFocus = null;
        } else {
          const newPane = paneByTerm.get(rf.newTerm);
          if (newPane) {
            if (!rf.seenAt) rf.seenAt = now;
            const cur = focused();
            if (rf.tab && cur?.tab !== rf.tab && tabById.has(rf.tab)) {
              run("tab.select", { id: rf.tab });
            }
            if (
              rf.pane &&
              cur?.pane === newPane.pane &&
              allPanes.some((p) => p.pane === rf.pane)
            ) {
              run("pane.focus", { pane: rf.pane });
            } else if (now - rf.seenAt >= 500) {
              this.restoreFocus = null;
            }
          }
        }
      }

      // 3. Auto-close finished hc.auto_close_on_exit=1 and hc.auto_files=1 terminals.
      for (const t of allTerms) {
        if (t.state !== "live") {
          if (
            t.state === "finished" &&
            (t.labels?.["hc.auto_close_on_exit"] === "1" || t.labels?.["hc.auto_files"] === "1") &&
            !this.closing.has(t.address)
          ) {
            this.closing.add(t.address);
            const pane = paneByTerm.get(t.address) ?? null;
            let canClosePane = false;
            if (pane) {
              const sid = tabSpace.get(pane.tab);
              const sp = sid ? spaceById.get(sid) : null;
              const tabCount = sp?.tabs?.length ?? 0;
              const paneCount = (panesByTab.get(pane.tab) ?? []).length;
              canClosePane = tabCount > 1 || paneCount > 1;
            }
            void this.cleanupFinishedTerminal(t.address, pane, canClosePane);
          }
        }
      }

      // 4. Advance any in-flight split -> Files tab promotion.
      for (const [addr, promo] of this.promoting) {
        const term = termByAddr.get(addr);
        if (!term || term.state !== "live" || now - promo.at > ASSIGN_TTL_MS) {
          this.promoting.delete(addr);
          continue;
        }
        const stillHasPane = paneByTerm.has(addr);
        const stillLabeled = Boolean(term.labels?.["herdr.tab"]);
        if (stillHasPane || stillLabeled) {
          continue;
        }
        // Parked cleanly: re-adopt into the new Files tab and open the 2nd file via RPC.
        this.pendingRename.set(promo.tabId, {
          spaceId: promo.spaceId,
          name: promo.tabName,
          at: now,
          focus: false,
        });
        const labelRes = await hc([
          "label",
          addr,
          "hc.file_role=tab",
          `herdr.space=${promo.spaceId}`,
          `herdr.tab=${promo.tabId}`,
        ]);
        if (labelRes.code === 0) {
          if (promo.nextFile) {
            await this.openInNvimHost(promo.pipe, promo.nextFile);
          }
          const polled = await this.queryNvimHost(promo.pipe);
          const sp = spaceById.get(promo.spaceId);
          if (polled) {
            this.hostCache.set(addr, {
              space: promo.spaceId,
              role: "tab",
              pipe: promo.pipe,
              files: polled.files.map((fp) => ({
                path: fp,
                label: formatPillLabel(fp, sp?.folder ?? ""),
              })),
              splitCount: polled.splitCount,
              checkedAt: Date.now(),
              rpcReady: true,
            });
          }
        }
        this.promoting.delete(addr);
      }

      // Prune stale spawning entries.
      for (const [addr, info] of this.spawning) {
        if (now - info.at > ASSIGN_TTL_MS) {
          this.spawning.delete(addr);
        }
      }

      // 5. Read newly appended edit events from JSONL queue.
      await this.readNewEvents();

      // 6. Process pending edit events sequentially (preserving order).
      const liveHostsAll = this.collectLiveHosts(allTerms, paneByTerm, tabById);

      while (this.pendingEvents.length > 0) {
        // Wait for any in-flight promotion to finish before routing the next event.
        if (this.promoting.size > 0) {
          break;
        }

        const ev = this.pendingEvents[0];
        if (!ev.explicit && isNoisePath(ev.path)) {
          this.pendingEvents.shift();
          continue;
        }

        const binOrMissing = await this.isBinaryOrMissing(ev.path);
        if (binOrMissing) {
          this.pendingEvents.shift();
          continue;
        }

        const sourceTerm = ev.terminal ? termByAddr.get(ev.terminal) : null;
        let sourcePane = ev.terminal ? paneByTerm.get(ev.terminal) : null;
        let uaIsSubagent = false;
        if (!sourcePane) {
          const uaMatch = resolveUnifiedAgentPane(
            ev,
            sourceTerm,
            paneById,
            tabById,
            tabSpace,
            activeSpaceId
          );
          if (uaMatch) {
            sourcePane = uaMatch.pane;
            uaIsSubagent = uaMatch.isSubagent;
          }
        }
        const spaceId = findTermSpaceId(
          sourceTerm,
          sourcePane,
          tabSpace,
          termByAddr,
          spaceById,
          ev.space && spaceById.has(ev.space) ? ev.space : activeSpaceId
        );
        if (!spaceId) {
          this.pendingEvents.shift();
          continue;
        }
        const space = spaceById.get(spaceId);
        if (!space || space.machine) {
          this.pendingEvents.shift();
          continue;
        }

        const spaceHosts = this.collectLiveHosts(terminals(), paneByTerm, tabById).filter(
          (h) => h.spaceId === spaceId
        );
        const refreshed = await this.refreshSpaceHosts(spaceId, space, spaceHosts);

        const targetKey = normKey(ev.path);

        // Case A: Already open in any live file host in this space -> safe :checktime reload.
        const existingMatch = refreshed.find(({ info }) =>
          info.files.some((f) => normKey(f.path) === targetKey)
        );
        if (existingMatch) {
          if (existingMatch.info.rpcReady) {
            await this.reloadNvimHost(existingMatch.host.pipe);
          }
          this.pendingEvents.shift();
          continue;
        }

        // Case B: Space has auto-files toggled OFF -> pause opening new files (unless explicitly clicked).
        if (!ev.explicit && !isSpaceEnabled(spaceId)) {
          this.pendingEvents.shift();
          continue;
        }

        // If any host in this space was just spawned and hasn't appeared in terminals() yet,
        // wait briefly so we don't spawn duplicate split/tab hosts on rapid edits.
        const spaceHostAddrs = new Set(spaceHosts.map((h) => h.address));
        const pendingSpawn = [...this.spawning.entries()].find(
          ([addr, s]) => s.spaceId === spaceId && !spaceHostAddrs.has(addr)
        );
        if (pendingSpawn && ev.attempts < MAX_EVENT_ATTEMPTS) {
          ev.attempts += 1;
          break;
        }

        // If any live host in this space was just spawned and its RPC pipe isn't ready yet,
        // wait briefly so we don't duplicate or race promotion.
        const waitingForRpc = refreshed.find(
          ({ host, info }) => !info.rpcReady && this.spawning.has(host.address)
        );
        if (waitingForRpc && ev.attempts < MAX_EVENT_ATTEMPTS) {
          ev.attempts += 1;
          break;
        }

        const isSubagent = uaIsSubagent || isSubagentTerminal(sourceTerm, sourcePane, tabById);
        const sourceTab = sourcePane ? tabById.get(sourcePane.tab) : null;
        const canSplitMainAgent =
          !isSubagent &&
          Boolean(sourcePane) &&
          Boolean(sourceTab) &&
          !isAgentsTab(sourceTab) &&
          !isFilesTab(sourceTab);

        const cwd = space.folder || dirnameOf(ev.path);

        // Case C & D: 0 live file hosts in this space.
        if (refreshed.length === 0) {
          if (canSplitMainAgent) {
            const prevFocus = focused();
            const spawned = await this.spawnNvimHost({
              spaceId,
              tabId: sourceTab.id,
              tabName: null,
              role: "split",
              filePath: ev.path,
              cwd,
            });
            if (spawned?.addr && prevFocus) {
              this.restoreFocus = {
                pane: prevFocus.pane ?? null,
                tab: prevFocus.tab ?? null,
                space: prevFocus.space ?? null,
                newTerm: spawned.addr,
                seenAt: 0,
                until: Date.now() + 2500,
              };
            }
            if (spawned?.addr) {
              this.hostCache.set(spawned.addr, {
                space: spaceId,
                role: "split",
                pipe: spawned.pipe,
                files: [{ path: ev.path, label: formatPillLabel(ev.path, space.folder) }],
                splitCount: 1,
                checkedAt: 0,
                rpcReady: false,
              });
            }
          } else {
            const reserved = new Set(
              [...this.pendingRename.values()]
                .filter((r) => r.spaceId === spaceId)
                .map((r) => r.name)
            );
            const tabId = randomTabId(FILES_TAB_PREFIX);
            const tabName = nextFilesTabName(space, reserved);
            const spawned = await this.spawnNvimHost({
              spaceId,
              tabId,
              tabName,
              role: "tab",
              filePath: ev.path,
              cwd,
            });
            if (spawned?.addr) {
              this.hostCache.set(spawned.addr, {
                space: spaceId,
                role: "tab",
                pipe: spawned.pipe,
                files: [{ path: ev.path, label: formatPillLabel(ev.path, space.folder) }],
                splitCount: 1,
                checkedAt: 0,
                rpcReady: false,
              });
            }
          }
          this.pendingEvents.shift();
          break;
        }

        // Case E: A split-role file host exists beside an agent -> promote to Files tab & open 2nd file.
        const splitHostEntry = refreshed.find(({ host }) => host.role === "split");
        const tabHostEntries = refreshed
          .filter(({ host }) => host.role === "tab")
          .sort((a, b) => filesTabOrder(a.host.tabName) - filesTabOrder(b.host.tabName));

        if (splitHostEntry && tabHostEntries.length === 0) {
          if (!splitHostEntry.info.rpcReady && ev.attempts < MAX_EVENT_ATTEMPTS) {
            ev.attempts += 1;
            break;
          }
          const reserved = new Set(
            [...this.pendingRename.values()]
              .filter((r) => r.spaceId === spaceId)
              .map((r) => r.name)
          );
          const tabId = randomTabId(FILES_TAB_PREFIX);
          const tabName = nextFilesTabName(space, reserved);
          this.promoting.set(splitHostEntry.host.address, {
            spaceId,
            tabId,
            tabName,
            nextFile: ev.path,
            pipe: splitHostEntry.host.pipe,
            at: now,
          });
          run("terminal.park", { terminal: splitHostEntry.host.address });
          this.pendingEvents.shift();
          break;
        }

        // Case F: Existing Files* tab(s) -> choose earliest Files* host with < 3 live splits.
        const availableTabHost = tabHostEntries.find(
          ({ info }) => info.rpcReady && info.splitCount < MAX_SPLITS_PER_HOST
        );
        if (availableTabHost) {
          const ok = await this.openInNvimHost(availableTabHost.host.pipe, ev.path);
          if (ok) {
            const updated = await this.queryNvimHost(availableTabHost.host.pipe);
            if (updated) {
              this.hostCache.set(availableTabHost.host.address, {
                space: spaceId,
                role: "tab",
                pipe: availableTabHost.host.pipe,
                files: updated.files.map((fp) => ({
                  path: fp,
                  label: formatPillLabel(fp, space.folder),
                })),
                splitCount: updated.splitCount,
                checkedAt: Date.now(),
                rpcReady: true,
              });
            }
          }
          this.pendingEvents.shift();
          continue;
        }

        // All existing Files* hosts have >= 3 splits -> create next Files-N tab.
        const reserved = new Set(
          [...this.pendingRename.values()]
            .filter((r) => r.spaceId === spaceId)
            .map((r) => r.name)
        );
        const tabId = randomTabId(FILES_TAB_PREFIX);
        const tabName = nextFilesTabName(space, reserved);
        const spawned = await this.spawnNvimHost({
          spaceId,
          tabId,
          tabName,
          role: "tab",
          filePath: ev.path,
          cwd,
        });
        if (spawned?.addr) {
          this.hostCache.set(spawned.addr, {
            space: spaceId,
            role: "tab",
            pipe: spawned.pipe,
            files: [{ path: ev.path, label: formatPillLabel(ev.path, space.folder) }],
            splitCount: 1,
            checkedAt: 0,
            rpcReady: false,
          });
        }
        this.pendingEvents.shift();
        break;
      }

      // 7. Sync live file hosts from event-driven host-sync.lua state files (zero nvim subprocesses).
      const currentHosts = this.collectLiveHosts(terminals(), paneByTerm, tabById);
      const liveHostAddrs = new Set(currentHosts.map((h) => h.address));
      for (const addr of this.hostCache.keys()) {
        if (!liveHostAddrs.has(addr)) this.hostCache.delete(addr);
      }

      const windowVisible = window()?.visible !== false;
      const dirty = this.hostsDirty;
      this.hostsDirty = false;
      const legacyPollDue = windowVisible && now - this.lastHostPollAt >= HOST_POLL_MS;
      if (legacyPollDue) this.lastHostPollAt = now;

      if (currentHosts.length > 0 && (dirty || legacyPollDue)) {
        await Promise.all(
          currentHosts.map(async (h) => {
            let polled = null;
            if (h.stateFile) {
              if (!dirty && this.hostCache.get(h.address)?.rpcReady) return;
              polled = await this.readHostStateFile(h.stateFile);
            } else if (legacyPollDue) {
              polled = await this.queryNvimHost(h.pipe);
            }
            if (!polled) return;
            const sp = spaceById.get(h.spaceId);
            this.hostCache.set(h.address, {
              space: h.spaceId,
              role: h.role,
              pipe: h.pipe,
              files: polled.files.map((fp) => ({
                path: fp,
                label: formatPillLabel(fp, sp?.folder ?? ""),
              })),
              splitCount: polled.splitCount,
              checkedAt: Date.now(),
              rpcReady: true,
            });
            this.spawning.delete(h.address);
          })
        );
      }

      this.publishHosts(liveHostAddrs);
    } catch (err) {
      setShared("auto-files.error", String(err?.message ?? err));
    } finally {
      this.busy = false;
    }
  }

  render() {
    return div().id("auto-files-watcher").w_full().h_full();
  }
}
