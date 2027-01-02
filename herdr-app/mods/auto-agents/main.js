import { View, div } from "gpui-kit";
import {
  appHome,
  checking,
  exec,
  focused,
  hc,
  panes,
  readTextFile,
  run,
  setShared,
  shared,
  spaces,
  terminals,
  window,
} from "herdr";
import {
  AUTO_CLOSE_QUIET_MS,
  computeQuietWakeDelayMs,
  createAutoCloseTracker,
  evaluateDaemonSubagentAutoClose,
  evaluateLegacySubagentAutoClose,
  pruneAutoCloseTracker,
} from "./completion-policy.js";
import { planRemoteCloseActions } from "./remote-close.js";

const MAX_PANES_PER_TAB = 4;
const IDLE_CAP = 10;
const RESIZE_DEADBAND_PX = 14;
const MAX_BALANCE_PASSES = 6;
const TICK_MS = 600;
const HIDDEN_POLL_INTERVAL_MS = 3000;
const ASSIGN_TTL_MS = 8000;
const AGENTS_TAB_RE = /^Agents(?: (\d+))?$/;
const AGENTS_TAB_PREFIX = "tbagt";
const KELPIE_MOD = "kelpie";
const SHARED_FLIPS_KEY = "kelpie.flips";
const SHARED_SESSIONS_KEY = "kelpie.sessions";
const SHARED_PANES_KEY = "kelpie.panes";
const SHARED_PENDING_CLOSES_KEY = "kelpie.pendingCloses";
const SHARED_BALANCED_KEY = "auto-agents.balancedTabs";
const SHARED_SURFACED_REMOTE_KEY = "auto-agents.surfacedRemoteSessions";
const SHARED_DAEMON_SUBAGENTS_KEY = "auto-agents.daemonSubagents";
const SHARED_KEEP_OPEN_KEY = "auto-agents.keepOpenSessions";
const HEADLESS_DESKTOP_GRACE_MS = 1500;
const NEW_SPACE_SETTLE_GRACE_MS = 3000;
const MAX_REMOTE_SURFACE_ATTEMPTS = 3;
const MIN_MOD_PANE_PX = 160;
const MIN_PURE_MOD_BALANCE_WIDTH_PX = 480;

function normSlashes(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

async function readDaemonState() {
  try {
    const raw = await readTextFile(`${normSlashes(appHome())}/data/agent-daemon/state.json`);
    if (!raw) return null;
    const st = JSON.parse(raw);
    return st?.httpUrl && st?.token ? st : null;
  } catch {
    return null;
  }
}

async function fetchDaemonSessions(state) {
  if (!state) return { ok: false, sessions: [] };
  try {
    const res = await fetch(`${state.httpUrl}/sessions`, {
      headers: { Authorization: `Bearer ${state.token}` },
    });
    if (!res.ok) return { ok: false, sessions: [] };
    const data = await res.json();
    return { ok: true, sessions: Array.isArray(data?.sessions) ? data.sessions : [] };
  } catch {
    return { ok: false, sessions: [] };
  }
}

async function deleteDaemonSession(state, sessionId) {
  if (!state || !sessionId) return false;
  try {
    const res = await fetch(`${state.httpUrl}/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${state.token}` },
    });
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}

function isAgentsTab(tab) {
  if (!tab) return false;
  if (AGENTS_TAB_RE.test(tab.name ?? "")) return true;
  return typeof tab.id === "string" && tab.id.startsWith(AGENTS_TAB_PREFIX);
}

function nextAgentsTabName(space, reservedNames) {
  const used = new Set(
    (space?.tabs ?? [])
      .map((t) => t.name)
      .filter((n) => AGENTS_TAB_RE.test(n ?? ""))
  );
  for (const n of reservedNames ?? []) used.add(n);
  if (!used.has("Agents")) return "Agents";
  let n = 2;
  while (used.has(`Agents ${n}`)) n += 1;
  return `Agents ${n}`;
}

function randomTabId() {
  const chars = "0123456789abcdef";
  let out = AGENTS_TAB_PREFIX;
  for (let i = 0; i < 27; i += 1) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function isLocalAddress(addr) {
  return typeof addr === "string" && addr.length > 0 && !addr.includes("/");
}

function isManagedSubagent(t) {
  if (!t || !t.parent || !isLocalAddress(t.address)) return false;
  return Boolean(t.labels?.["hc.auto_agents"] === "1" || t.template || t.status || t.program?.agent);
}

function hasBeenActive(t, seenWorking) {
  return seenWorking.has(t.address) || (t.turn ?? 0) > 0 || t.status === "done";
}

function shouldShowPane(t, seenWorking) {
  if (t.state !== "live") return false;
  if (t.status === "working" || t.status === "blocked" || t.status === "error") return true;
  return Boolean(t.labels?.["hc.auto_agents"] === "1" && !hasBeenActive(t, seenWorking) && t.status == null);
}

function isManagedDaemonSubagent(s) {
  return Boolean(s && s.id && s.isSubagent && s.status !== "closed");
}

function daemonHasBeenActive(s, seenWorking) {
  return seenWorking.has(s.id) || (s.turnCount ?? 0) > 0 || s.lastTurnCompletedAt != null;
}

function daemonShouldShowPane(s, seenWorking) {
  if (!isManagedDaemonSubagent(s)) return false;
  if (s.status === "working" || s.status === "blocked" || s.status === "error" || s.status === "starting") {
    return true;
  }
  return !daemonHasBeenActive(s, seenWorking) && s.status === "idle";
}

function formatModelLabel(model) {
  if (!model) return "";
  if (typeof model === "string") return model;
  return model.ref || (model.provider && model.id ? `${model.provider}/${model.id}` : model.id || "");
}

function truncateTabLabel(raw, maxLen = 28) {
  const clean = String(raw || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(4, maxLen - 1)).trim()}…`;
}

function formatRemoteTabName(s) {
  if (typeof s?.sessionName === "string" && s.sessionName.trim()) {
    return truncateTabLabel(s.sessionName, 28);
  }
  const norm = normSlashes(s?.cwd || "");
  const parts = norm.split("/").filter(Boolean);
  const folder = parts.length > 0 ? parts[parts.length - 1] : "";
  const harness = typeof s?.harness === "string" && s.harness.trim() ? s.harness.trim() : "agent";
  if (folder) return truncateTabLabel(`${harness} · ${folder}`, 28);
  return truncateTabLabel(harness, 28) || "Kelpie";
}

function findParentSpaceId(t, termByAddr, spaceById, activeSpaceId) {
  const visited = new Set();
  let cur = t;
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

function findLocalSpaceByName(spaceName, allSpaces) {
  const target = typeof spaceName === "string" ? spaceName.trim() : "";
  if (!target) return null;
  const lower = target.toLowerCase();
  const exact = allSpaces.find((sp) => !sp.machine && typeof sp.name === "string" && sp.name.trim() === target);
  if (exact) return exact.id;
  const ci = allSpaces.find(
    (sp) => !sp.machine && typeof sp.name === "string" && sp.name.trim().toLowerCase() === lower
  );
  return ci?.id ?? null;
}

function findDaemonSessionSpaceId(s, daemonById, termByAddr, spaceById, activeSpaceId, allSpaces = null) {
  if (s.space && spaceById.has(s.space)) return s.space;
  if (s.spaceName && Array.isArray(allSpaces)) {
    const byName = findLocalSpaceByName(s.spaceName, allSpaces);
    if (byName) return byName;
  }
  const visited = new Set();
  let cur = s;
  while (cur?.parent && !visited.has(cur.id)) {
    visited.add(cur.id);
    const parentSess = daemonById.get(cur.parent);
    if (parentSess) {
      if (parentSess.space && spaceById.has(parentSess.space)) return parentSess.space;
      cur = parentSess;
      continue;
    }
    const parentTerm = termByAddr.get(cur.parent);
    if (parentTerm) {
      const sp = parentTerm.labels?.["herdr.space"];
      if (sp && spaceById.has(sp)) return sp;
      return findParentSpaceId(parentTerm, termByAddr, spaceById, activeSpaceId);
    }
    break;
  }
  if (activeSpaceId && spaceById.has(activeSpaceId)) return activeSpaceId;
  for (const [id, sp] of spaceById) {
    if (!sp.machine) return id;
  }
  return null;
}

function parseJsonOutput(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    return JSON.parse(raw.trim());
  } catch {
    return null;
  }
}

export default class AutoAgents extends View {
  init(_props, cx) {
    this.mainWidth = 0;
    this.seenWorking = new Set();
    this.idleSince = new Map();
    this.assigning = new Map();
    this.pendingRename = new Map();
    this.parking = new Set();
    this.removing = new Set();
    this.lastBalanced = new Map();

    this.daemonStateCache = null;
    this.lastDaemonPollAt = 0;
    this.daemonPaneBySession = new Map();
    this.daemonSeenWorking = new Set();
    this.daemonIdleSince = new Map();
    this.daemonParking = new Set();
    this.daemonRemoving = new Set();
    this.remoteSurfacedSessions = new Set();
    this.remoteSurfaceFailures = new Map();
    this.lastDaemonSubagentsJson = "";
    this.lastActiveFocusKey = "";
    this.autoCloseTracker = createAutoCloseTracker();

    this.busy = false;
    this.timer = null;
    this.quietRetryTimer = null;
    this.quietRetryAt = 0;

    if (checking()) return;

    // Discard any pending close records left over from a prior app session/restart.
    const stalePending = shared(SHARED_PENDING_CLOSES_KEY);
    if (stalePending && typeof stalePending === "object" && Object.keys(stalePending).length > 0) {
      setShared(SHARED_PENDING_CLOSES_KEY, {});
    }

    this.schedule(cx, 120);
    this.timer = cx.timer.every(TICK_MS, (tcx) => {
      void this.reconcile(tcx);
    });
  }

  close() {
    try {
      this.timer?.cancel?.();
    } catch {
      // Ignore already-cancelled timer.
    }
    this.timer = null;
    try {
      this.quietRetryTimer?.cancel?.();
    } catch {
      // Ignore already-cancelled timer.
    }
    this.quietRetryTimer = null;
    this.quietRetryAt = 0;
  }

  schedule(cx, delayMs = 100) {
    if (checking()) return;
    cx.timer.after(delayMs, (tcx) => {
      void this.reconcile(tcx);
    });
  }

  scheduleQuietWake(cx, earliestRemainingMs, now) {
    if (checking() || !cx?.timer?.after) return;
    const delayMs = computeQuietWakeDelayMs(earliestRemainingMs, TICK_MS);
    if (delayMs === null) return;
    const targetAt = now + delayMs;
    if (this.quietRetryTimer && this.quietRetryAt > now && this.quietRetryAt <= targetAt + 25) {
      return;
    }
    try {
      this.quietRetryTimer?.cancel?.();
    } catch {
      // Ignore already-cancelled timer.
    }
    this.quietRetryAt = targetAt;
    try {
      this.quietRetryTimer = cx.timer.after(delayMs, (tcx) => {
        this.quietRetryTimer = null;
        this.quietRetryAt = 0;
        void this.reconcile(tcx);
      });
    } catch {
      this.quietRetryTimer = null;
      this.quietRetryAt = 0;
    }
  }

  async getDaemonState(forceRefresh = false) {
    if (!forceRefresh && this.daemonStateCache) return this.daemonStateCache;
    this.daemonStateCache = await readDaemonState();
    return this.daemonStateCache;
  }

  async killDaemonSession(sessionId) {
    if (!sessionId) return;
    let st = await this.getDaemonState(false);
    if (st && (await deleteDaemonSession(st, sessionId))) return;
    st = await this.getDaemonState(true);
    if (st) await deleteDaemonSession(st, sessionId);
  }

  buildWorldIndex() {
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
    const livePaneIds = new Set(allPanes.map((p) => p.pane));
    const paneById = new Map(allPanes.map((p) => [p.pane, p]));
    const paneByTerm = new Map();
    const panesByTab = new Map();
    for (const p of allPanes) {
      if (p.terminal) paneByTerm.set(p.terminal, p);
      if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
      panesByTab.get(p.tab).push(p);
    }
    const activeSpaceId = allSpaces.find((s) => s.active && !s.machine)?.id ?? null;
    return {
      allSpaces, allPanes, allTerms, spaceById, tabById, tabSpace,
      termByAddr, livePaneIds, paneById, paneByTerm, panesByTab, activeSpaceId,
    };
  }

  // Always-mounted focus coordinator: dispatch `kelpie.focus` whenever active (space, tab, pane) lands on a kelpie pane.
  syncKelpieFocus(world) {
    const f = focused();
    const activeSpace = f?.space || world.activeSpaceId || "";
    const activeTab =
      f?.tab ||
      world.allSpaces.find((sp) => sp.active)?.tabs?.find((tb) => tb.active)?.id ||
      "";
    const tabPanes = activeTab ? world.panesByTab.get(activeTab) ?? [] : [];
    const activePane =
      (f?.pane ? world.paneById.get(f.pane) : null) ||
      tabPanes.find((p) => p.focused) ||
      (tabPanes.length === 1 ? tabPanes[0] : null);
    const key = `${activeSpace}|${activeTab}|${activePane?.pane || ""}`;
    if (key === this.lastActiveFocusKey) return;
    this.lastActiveFocusKey = key;
    if (activePane?.mod === KELPIE_MOD) {
      run("kelpie.focus");
    }
  }

  syncTrackedDaemonPanes(world, now) {
    const sharedPaneMeta = shared(SHARED_PANES_KEY) || {};
    const sharedSessions = shared(SHARED_SESSIONS_KEY) || {};
    const sharedFlips = shared(SHARED_FLIPS_KEY) || {};
    const sharedSurfaced = shared(SHARED_SURFACED_REMOTE_KEY) || {};
    for (const source of [sharedPaneMeta, sharedSessions]) {
      if (!source || typeof source !== "object") continue;
      for (const [paneId, meta] of Object.entries(source)) {
        if (!world.livePaneIds.has(paneId)) continue;
        if (meta?.sessionId && !this.daemonPaneBySession.has(meta.sessionId)) {
          const p = world.paneById.get(paneId);
          if (p) {
            this.daemonPaneBySession.set(meta.sessionId, {
              paneId,
              tabId: p.tab,
              spaceId: world.tabSpace.get(p.tab) || "",
            });
          }
        }
      }
    }
    if (sharedFlips && typeof sharedFlips === "object") {
      for (const rec of Object.values(sharedFlips)) {
        if (!rec || typeof rec !== "object" || !rec.sessionId || !rec.paneId) continue;
        if (!world.livePaneIds.has(rec.paneId)) continue;
        if (!this.daemonPaneBySession.has(rec.sessionId)) {
          const p = world.paneById.get(rec.paneId);
          if (p) {
            this.daemonPaneBySession.set(rec.sessionId, {
              paneId: rec.paneId,
              tabId: p.tab,
              spaceId: world.tabSpace.get(p.tab) || "",
            });
          }
        }
      }
    }
    if (sharedSurfaced && typeof sharedSurfaced === "object") {
      for (const [sid, rec] of Object.entries(sharedSurfaced)) {
        if (!sid || !rec || typeof rec !== "object") continue;
        this.remoteSurfacedSessions.add(sid);
        if (rec.paneId && world.livePaneIds.has(rec.paneId) && !this.daemonPaneBySession.has(sid)) {
          const p = world.paneById.get(rec.paneId);
          if (p) {
            this.daemonPaneBySession.set(sid, {
              paneId: rec.paneId,
              tabId: p.tab,
              spaceId: world.tabSpace.get(p.tab) || "",
            });
          }
        }
      }
    }
    const closedPaneSessions = [];
    for (const [sid, info] of this.daemonPaneBySession) {
      if (!world.livePaneIds.has(info.paneId)) {
        this.daemonPaneBySession.delete(sid);
        this.daemonParking.delete(sid);
        closedPaneSessions.push(sid);
      }
    }
    if (closedPaneSessions.length > 0) {
      const keepRaw = shared(SHARED_KEEP_OPEN_KEY);
      if (keepRaw && typeof keepRaw === "object" && !Array.isArray(keepRaw)) {
        let keepChanged = false;
        const nextKeep = { ...keepRaw };
        for (const sid of closedPaneSessions) {
          if (sid in nextKeep) {
            delete nextKeep[sid];
            keepChanged = true;
          }
        }
        if (keepChanged) setShared(SHARED_KEEP_OPEN_KEY, nextKeep);
      }
    }
    for (const [addr, info] of this.assigning) {
      if (world.paneByTerm.get(addr)?.tab === info.tabId || now - info.at > ASSIGN_TTL_MS) {
        this.assigning.delete(addr);
      }
    }
  }

  reconcileTabRenames(world, now) {
    for (const [tabId, info] of this.pendingRename) {
      const tab = world.tabById.get(tabId);
      if (tab) {
        if (tab.name !== info.name) run("tab.rename", { id: tabId, name: info.name });
        this.pendingRename.delete(tabId);
      } else if (now - info.at > ASSIGN_TTL_MS) {
        this.pendingRename.delete(tabId);
      }
    }
    for (const s of world.allSpaces) {
      const unnamedAgents = (s.tabs ?? []).filter(
        (tab) =>
          tab.id.startsWith(AGENTS_TAB_PREFIX) &&
          !AGENTS_TAB_RE.test(tab.name ?? "") &&
          !this.pendingRename.has(tab.id)
      );
      if (unnamedAgents.length > 0) {
        const reserved = new Set();
        for (const tab of unnamedAgents) {
          const name = nextAgentsTabName(s, reserved);
          reserved.add(name);
          run("tab.rename", { id: tab.id, name });
        }
      }
    }
  }

  async reconcileLegacySubagents(world, tabOccupancy, now) {
    const managed = world.allTerms.filter((t) => isManagedSubagent(t));
    const liveAddrs = new Set(world.allTerms.map((t) => t.address));

    for (const addr of this.seenWorking) if (!liveAddrs.has(addr)) this.seenWorking.delete(addr);
    for (const addr of this.idleSince.keys()) if (!liveAddrs.has(addr)) this.idleSince.delete(addr);
    for (const addr of this.parking) {
      if (!world.paneByTerm.has(addr) || !liveAddrs.has(addr)) this.parking.delete(addr);
    }
    pruneAutoCloseTracker(this.autoCloseTracker, null, liveAddrs);

    for (const t of managed) {
      if (t.state !== "live") {
        this.idleSince.delete(t.address);
      } else if (t.status === "working") {
        this.seenWorking.add(t.address);
        this.idleSince.delete(t.address);
      } else if (t.status === "done" || t.status === "idle") {
        if (hasBeenActive(t, this.seenWorking) && !this.idleSince.has(t.address)) {
          this.idleSince.set(t.address, typeof t.status_ms === "number" ? t.status_ms : now);
        }
      } else {
        this.idleSince.delete(t.address);
      }
    }

    for (const t of managed) {
      if (!shouldShowPane(t, this.seenWorking) || world.paneByTerm.has(t.address) || this.assigning.has(t.address)) {
        continue;
      }
      const spaceId = findParentSpaceId(t, world.termByAddr, world.spaceById, world.activeSpaceId);
      const space = spaceId ? world.spaceById.get(spaceId) : null;
      if (!space || space.machine) continue;

      let targetTabId = null;
      let targetTabName = null;

      for (const tab of space.tabs ?? []) {
        if (isAgentsTab(tab) && (tabOccupancy.get(tab.id) ?? 0) < MAX_PANES_PER_TAB) {
          targetTabId = tab.id;
          targetTabName = tab.name;
          break;
        }
      }
      if (!targetTabId) {
        for (const [tabId, info] of this.pendingRename) {
          if (info.spaceId === spaceId && (tabOccupancy.get(tabId) ?? 0) < MAX_PANES_PER_TAB) {
            targetTabId = tabId;
            targetTabName = info.name;
            break;
          }
        }
      }
      if (!targetTabId) {
        for (const info of this.assigning.values()) {
          if (info.spaceId === spaceId && (tabOccupancy.get(info.tabId) ?? 0) < MAX_PANES_PER_TAB) {
            targetTabId = info.tabId;
            targetTabName = info.tabName;
            break;
          }
        }
      }
      if (!targetTabId) {
        const reserved = new Set(
          [...this.pendingRename.values()].filter((r) => r.spaceId === spaceId).map((r) => r.name)
        );
        targetTabId = randomTabId();
        targetTabName = nextAgentsTabName(space, reserved);
        this.pendingRename.set(targetTabId, { spaceId, name: targetTabName, at: now });
      }

      this.assigning.set(t.address, { spaceId, tabId: targetTabId, tabName: targetTabName, at: now });
      tabOccupancy.set(targetTabId, (tabOccupancy.get(targetTabId) ?? 0) + 1);

      const res = await hc(["label", t.address, `herdr.space=${spaceId}`, `herdr.tab=${targetTabId}`]);
      if (res.code !== 0) {
        this.assigning.delete(t.address);
        this.pendingRename.delete(targetTabId);
      }
    }

    let earliestRemainingMs = Infinity;
    for (const t of managed) {
      const decision = evaluateLegacySubagentAutoClose(t, this.autoCloseTracker, now, {
        quietMs: AUTO_CLOSE_QUIET_MS,
        hasBeenActive: hasBeenActive(t, this.seenWorking),
      });
      if (this.parking.has(t.address)) continue;
      const pane = world.paneByTerm.get(t.address);
      if (!pane) continue;
      const tab = world.tabById.get(pane.tab);
      if (!tab || !isAgentsTab(tab)) continue;
      if (decision.action === "wait_quiet" && typeof decision.remainingMs === "number") {
        earliestRemainingMs = Math.min(earliestRemainingMs, decision.remainingMs);
        continue;
      }
      if (decision.action !== "close") continue;
      this.parking.add(t.address);
      run("terminal.park", { terminal: t.address });
    }

    const idleLegacy = managed.filter(
      (t) =>
        t.state === "live" &&
        (t.status === "done" || t.status === "idle") &&
        hasBeenActive(t, this.seenWorking) &&
        !this.removing.has(t.address) &&
        (!world.paneByTerm.has(t.address) || this.parking.has(t.address))
    );
    return { idleLegacy, earliestRemainingMs };
  }

  enforceIdleCap(idleLegacy, idleDaemon, daemonState) {
    const combinedIdle = [
      ...idleLegacy.map((t) => ({
        kind: "legacy",
        id: t.address,
        idleAt: this.idleSince.get(t.address) ?? t.status_ms ?? t.created_ms ?? 0,
      })),
      ...idleDaemon.map((s) => ({
        kind: "daemon",
        id: s.id,
        idleAt: this.daemonIdleSince.get(s.id) ?? s.idleSince ?? s.lastTurnCompletedAt ?? s.createdAt ?? 0,
      })),
    ].sort((a, b) => a.idleAt - b.idleAt);

    while (combinedIdle.length > IDLE_CAP) {
      const victim = combinedIdle.shift();
      if (victim.kind === "legacy") {
        this.removing.add(victim.id);
        void this.evict(victim.id);
      } else if (daemonState) {
        this.daemonRemoving.add(victim.id);
        void this.evictDaemonSession(daemonState, victim.id);
      }
    }
  }

  async equalizeAgentsTabs(world) {
    if (this.mainWidth < 240) return;
    const agentsTabs = [...world.tabById.values()].filter((tab) => isAgentsTab(tab));
    const liveTabIds = new Set(agentsTabs.map((t) => t.id));
    for (const id of this.lastBalanced.keys()) {
      if (!liveTabIds.has(id)) this.lastBalanced.delete(id);
    }

    const balancedRaw = shared(SHARED_BALANCED_KEY);
    const balancedTabs = balancedRaw && typeof balancedRaw === "object" ? { ...balancedRaw } : {};
    let balancedChanged = false;
    for (const id of Object.keys(balancedTabs)) {
      if (!liveTabIds.has(id)) {
        delete balancedTabs[id];
        balancedChanged = true;
      }
    }

    for (const tab of agentsTabs) {
      const allTabPanes = world.panesByTab.get(tab.id) ?? [];
      if (allTabPanes.length < 2) {
        this.lastBalanced.delete(tab.id);
        if (tab.id in balancedTabs) {
          delete balancedTabs[tab.id];
          balancedChanged = true;
        }
        continue;
      }
      if (allTabPanes.some((p) => p.zoomed)) continue;
      if (!tab.active) {
        const prev = this.lastBalanced.get(tab.id);
        if (prev?.active) this.lastBalanced.set(tab.id, { ...prev, active: false });
        continue;
      }

      const hasModPane = allTabPanes.some((p) => !p.terminal);
      if (hasModPane) {
        // Never run unmeasured open-loop resize on mixed legacy+mod tabs.
        const isPureMod = allTabPanes.every((p) => !p.terminal);
        if (
          isPureMod &&
          allTabPanes.length === 3 &&
          this.mainWidth >= MIN_PURE_MOD_BALANCE_WIDTH_PX &&
          !balancedTabs[tab.id]
        ) {
          const estPane0 = this.mainWidth / 2;
          const maxDelta = Math.max(0, Math.round(estPane0 - MIN_MOD_PANE_PX));
          const delta = Math.min(Math.round(this.mainWidth / 6), maxDelta);
          balancedTabs[tab.id] = allTabPanes.map((p) => p.pane).join(",");
          balancedChanged = true;
          setShared(SHARED_BALANCED_KEY, balancedTabs);
          if (delta >= RESIZE_DEADBAND_PX) {
            run("pane.resize", { pane: allTabPanes[0].pane, direction: "left", px: delta });
          }
        }
        continue;
      }

      const tabPanes = allTabPanes.filter((p) => p.terminal);
      const prev = this.lastBalanced.get(tab.id);
      const countChanged = !prev || prev.count !== tabPanes.length;
      const becameActive = !prev || !prev.active;
      const widthChanged = !prev || Math.abs(this.mainWidth - prev.width) >= 24;
      const needsPass = prev && prev.passes < MAX_BALANCE_PASSES && prev.dirty;
      if (!countChanged && !becameActive && !widthChanged && !needsPass) continue;

      const colsByAddr = await this.fetchCols(tabPanes.map((p) => p.terminal));
      const cols = tabPanes.map((p) => colsByAddr.get(p.terminal) ?? 0);
      if (cols.some((c) => c <= 0) || cols.every((c) => c === 200)) continue;

      const totalCols = cols.reduce((a, b) => a + b, 0);
      if (totalCols <= 0) continue;

      const target = this.mainWidth / tabPanes.length;
      let cumActual = 0;
      let adjusted = false;
      for (let i = 0; i < tabPanes.length - 1; i += 1) {
        cumActual += (this.mainWidth * cols[i]) / totalCols;
        const delta = Math.round(target * (i + 1) - cumActual);
        if (Math.abs(delta) >= RESIZE_DEADBAND_PX) {
          adjusted = true;
          if (delta > 0) {
            run("pane.resize", { pane: tabPanes[i].pane, direction: "right", px: delta });
          } else {
            run("pane.resize", { pane: tabPanes[i + 1].pane, direction: "left", px: -delta });
          }
          break;
        }
      }

      const reset = countChanged || becameActive || widthChanged;
      this.lastBalanced.set(tab.id, {
        count: tabPanes.length,
        width: this.mainWidth,
        active: true,
        passes: reset ? 1 : (prev?.passes ?? 0) + 1,
        dirty: adjusted,
      });
    }
    if (balancedChanged) setShared(SHARED_BALANCED_KEY, balancedTabs);
  }

  async reconcile(_cx) {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = Date.now();
      const world = this.buildWorldIndex();

      this.syncKelpieFocus(world);
      await this.processPendingFlipCloses(world.allPanes, now);
      this.syncTrackedDaemonPanes(world, now);
      this.reconcileTabRenames(world, now);

      const tabOccupancy = new Map();
      const tabPaneList = new Map();
      for (const tab of world.tabById.values()) {
        if (isAgentsTab(tab) || this.pendingRename.has(tab.id)) {
          const list = [...(world.panesByTab.get(tab.id) ?? [])];
          tabPaneList.set(tab.id, list);
          tabOccupancy.set(tab.id, list.length);
        }
      }
      for (const info of this.assigning.values()) {
        tabOccupancy.set(info.tabId, (tabOccupancy.get(info.tabId) ?? 0) + 1);
      }

      const legacyRes = await this.reconcileLegacySubagents(world, tabOccupancy, now);
      const idleLegacy = legacyRes.idleLegacy;

      // Back off daemon HTTP polling when the window is hidden and no subagents are active.
      const windowVisible = window()?.visible !== false;
      const hasActiveDaemonSubagents = this.daemonPaneBySession.size > 0 || this.daemonSeenWorking.size > 0;
      const shouldPollDaemon =
        windowVisible || hasActiveDaemonSubagents || now - this.lastDaemonPollAt >= HIDDEN_POLL_INTERVAL_MS;

      let daemonState = null;
      let idleDaemon = [];
      let earliestRemainingMs = legacyRes.earliestRemainingMs;
      if (shouldPollDaemon) {
        this.lastDaemonPollAt = now;
        daemonState = await this.getDaemonState(false);
        if (daemonState) {
          const daemonRes = await this.reconcileDaemonSubagents({
            daemonState,
            world,
            tabOccupancy,
            tabPaneList,
            now,
          });
          idleDaemon = daemonRes.idleDaemon;
          earliestRemainingMs = Math.min(earliestRemainingMs, daemonRes.earliestRemainingMs);
        }
      }

      if (Number.isFinite(earliestRemainingMs)) {
        this.scheduleQuietWake(_cx, earliestRemainingMs, now);
      }

      this.enforceIdleCap(idleLegacy, idleDaemon, daemonState);
      await this.equalizeAgentsTabs(world);
    } catch (err) {
      setShared("auto-agents.error", String(err?.message ?? err));
    } finally {
      this.busy = false;
    }
  }

  async reconcileDaemonSubagents({ daemonState, world, tabOccupancy, tabPaneList, now }) {
    const pollStartedAt = Date.now();
    let fetched = await fetchDaemonSessions(daemonState);
    if (!fetched.ok) {
      const refreshedState = await this.getDaemonState(true);
      if (!refreshedState) return { idleDaemon: [], earliestRemainingMs: Infinity };
      daemonState = refreshedState;
      fetched = await fetchDaemonSessions(daemonState);
      if (!fetched.ok) return { idleDaemon: [], earliestRemainingMs: Infinity };
    }
    const allSessions = fetched.sessions;
    const daemonById = new Map(allSessions.map((s) => [s.id, s]));

    await this.reconcileRemoteDaemonSessions({ daemonState, allSessions, daemonById, world, now, pollStartedAt });

    const subagents = allSessions.filter((s) => isManagedDaemonSubagent(s));
    const liveIds = new Set(subagents.map((s) => s.id));

    for (const sid of this.daemonSeenWorking) if (!liveIds.has(sid)) this.daemonSeenWorking.delete(sid);
    for (const sid of this.daemonIdleSince.keys()) if (!liveIds.has(sid)) this.daemonIdleSince.delete(sid);
    for (const sid of this.daemonParking) if (!liveIds.has(sid)) this.daemonParking.delete(sid);
    for (const sid of this.daemonRemoving) if (!liveIds.has(sid)) this.daemonRemoving.delete(sid);
    pruneAutoCloseTracker(this.autoCloseTracker, liveIds, null);

    const metaUpdates = [];
    for (const s of subagents) {
      if (s.status === "working" || s.status === "blocked" || s.status === "starting") {
        if (s.status === "working") this.daemonSeenWorking.add(s.id);
        this.daemonIdleSince.delete(s.id);
      } else if (s.status === "idle") {
        if (daemonHasBeenActive(s, this.daemonSeenWorking) && !this.daemonIdleSince.has(s.id)) {
          const ts =
            typeof s.idleSince === "number"
              ? s.idleSince
              : typeof s.lastTurnCompletedAt === "number"
                ? s.lastTurnCompletedAt
                : typeof s.statusChangedAt === "number"
                  ? s.statusChangedAt
                  : now;
          this.daemonIdleSince.set(s.id, ts);
        }
      } else {
        this.daemonIdleSince.delete(s.id);
      }
      const mapped = this.daemonPaneBySession.get(s.id);
      if (mapped?.paneId) metaUpdates.push({ paneId: mapped.paneId, s });
    }

    if (metaUpdates.length > 0) {
      const curRaw = shared(SHARED_PANES_KEY);
      const cur = curRaw && typeof curRaw === "object" ? { ...curRaw } : {};
      let changed = false;
      for (const { paneId, s } of metaUpdates) {
        const prev = cur[paneId];
        const modelLabel = formatModelLabel(s.model);
        const nextEntry = {
          ...(prev && typeof prev === "object" ? prev : {}),
          pane: paneId,
          sessionId: s.id,
          isSubagent: true,
          parent: s.parent || prev?.parent || null,
          harness: s.harness || prev?.harness || "",
          model: modelLabel || prev?.model || "",
          thinkingLevel: s.thinkingLevel ?? prev?.thinkingLevel ?? null,
          cwd: s.cwd || prev?.cwd || "",
          status: s.status || prev?.status || "idle",
          sessionName: s.sessionName || prev?.sessionName || null,
          updatedAt: now,
        };
        if (
          !prev ||
          prev.sessionId !== nextEntry.sessionId ||
          prev.isSubagent !== true ||
          prev.parent !== nextEntry.parent ||
          prev.harness !== nextEntry.harness ||
          prev.model !== nextEntry.model ||
          prev.thinkingLevel !== nextEntry.thinkingLevel ||
          prev.cwd !== nextEntry.cwd ||
          prev.status !== nextEntry.status ||
          prev.sessionName !== nextEntry.sessionName
        ) {
          cur[paneId] = nextEntry;
          changed = true;
        }
      }
      if (changed) setShared(SHARED_PANES_KEY, cur);
    }

    const nextSubagentsMap = {};
    for (const s of subagents) {
      nextSubagentsMap[s.id] = {
        id: s.id,
        parent: s.parent || null,
        harness: s.harness || "",
        cwd: s.cwd || "",
        status: s.status || "idle",
        sessionName: s.sessionName || s.template || s.id,
        template: s.template || null,
        space:
          findDaemonSessionSpaceId(
            s, daemonById, world.termByAddr, world.spaceById, world.activeSpaceId, world.allSpaces
          ) || "",
        updatedAt: Number(s.idleSince ?? s.lastTurnCompletedAt ?? s.statusChangedAt ?? s.updatedAt ?? 0),
        paneId: this.daemonPaneBySession.get(s.id)?.paneId || null,
      };
    }
    const nextSubagentsJson = JSON.stringify(nextSubagentsMap);
    if (nextSubagentsJson !== this.lastDaemonSubagentsJson) {
      this.lastDaemonSubagentsJson = nextSubagentsJson;
      setShared(SHARED_DAEMON_SUBAGENTS_KEY, nextSubagentsMap);
    }

    const keepOpenRaw = shared(SHARED_KEEP_OPEN_KEY);
    const keepOpen =
      keepOpenRaw && typeof keepOpenRaw === "object" && !Array.isArray(keepOpenRaw)
        ? { ...keepOpenRaw }
        : {};
    let keepOpenChanged = false;
    for (const sid of Object.keys(keepOpen)) {
      if (!liveIds.has(sid)) {
        delete keepOpen[sid];
        keepOpenChanged = true;
      }
    }
    if (keepOpenChanged) setShared(SHARED_KEEP_OPEN_KEY, keepOpen);

    const prevFocused = focused();
    let createdInBgSplit = false;
    const createdTabNames = new Set();

    for (const s of subagents) {
      if (!daemonShouldShowPane(s, this.daemonSeenWorking) || this.daemonPaneBySession.has(s.id)) continue;

      const spaceId = findDaemonSessionSpaceId(
        s, daemonById, world.termByAddr, world.spaceById, world.activeSpaceId
      );
      const space = spaceId ? world.spaceById.get(spaceId) : null;
      if (!space || space.machine) continue;

      let targetTabId = null;
      let anchorPaneId = null;

      for (const tab of space.tabs ?? []) {
        if (!isAgentsTab(tab) || (tabOccupancy.get(tab.id) ?? 0) >= MAX_PANES_PER_TAB) continue;
        const list = tabPaneList.get(tab.id) ?? [];
        if (list.length > 0) {
          targetTabId = tab.id;
          anchorPaneId = list.length === 3 ? list[0].pane : list[list.length - 1].pane;
          break;
        }
      }
      if (!targetTabId) {
        for (const [tid, list] of tabPaneList) {
          if ((tabOccupancy.get(tid) ?? list.length) >= MAX_PANES_PER_TAB || list.length === 0) continue;
          if (list[0]?.spaceId !== spaceId) continue;
          targetTabId = tid;
          anchorPaneId = list.length === 3 ? list[0].pane : list[list.length - 1].pane;
          break;
        }
      }

      const modProps = {
        sessionId: s.id,
        harness: s.harness || "pi",
        cwd: s.cwd || "",
        name: s.sessionName || s.id,
        space: spaceId,
        isSubagent: true,
      };

      let result = null;
      if (!targetTabId) {
        const reserved = new Set([
          ...createdTabNames,
          ...[...this.pendingRename.values()].filter((r) => r.spaceId === spaceId).map((r) => r.name),
        ]);
        const tabName = nextAgentsTabName(space, reserved);
        createdTabNames.add(tabName);
        const execRes = await exec(
          "herdr-app",
          [
            "do",
            "tab.new",
            JSON.stringify({ name: tabName, space: spaceId, mod: KELPIE_MOD, props: modProps, focus: false }),
          ],
          { timeout: 5000 }
        );
        if (execRes.code !== 0) continue;
        result = parseJsonOutput(execRes.stdout);
        targetTabId = result?.tab || null;
      } else {
        const execRes = await exec(
          "herdr-app",
          [
            "do",
            "pane.split",
            JSON.stringify({ direction: "right", pane: anchorPaneId, mod: KELPIE_MOD, props: modProps }),
          ],
          { timeout: 5000 }
        );
        if (execRes.code !== 0) continue;
        result = parseJsonOutput(execRes.stdout);
        if (prevFocused?.tab && prevFocused.tab !== targetTabId) createdInBgSplit = true;
      }

      const paneId = result?.pane || null;
      if (!paneId || !targetTabId) continue;

      this.daemonPaneBySession.set(s.id, { paneId, tabId: targetTabId, spaceId });
      tabOccupancy.set(targetTabId, (tabOccupancy.get(targetTabId) ?? 0) + 1);
      if (!tabPaneList.has(targetTabId)) tabPaneList.set(targetTabId, []);
      tabPaneList.get(targetTabId).push({ pane: paneId, spaceId });

      const curRaw = shared(SHARED_PANES_KEY);
      const cur = curRaw && typeof curRaw === "object" ? { ...curRaw } : {};
      cur[paneId] = {
        pane: paneId,
        sessionId: s.id,
        isSubagent: true,
        harness: s.harness || "pi",
        model: formatModelLabel(s.model),
        thinkingLevel: s.thinkingLevel || null,
        cwd: s.cwd || "",
        status: s.status || "starting",
        sessionName: s.sessionName || s.id,
        updatedAt: now,
      };
      setShared(SHARED_PANES_KEY, cur);
    }

    if (createdInBgSplit && prevFocused?.tab && focused()?.tab !== prevFocused.tab) {
      run("tab.select", { id: prevFocused.tab });
      if (prevFocused.pane) {
        const prevPaneObj = world.paneById.get(prevFocused.pane);
        if (prevPaneObj?.mod === KELPIE_MOD) run("kelpie.focus");
      }
    }

    let earliestRemainingMs = Infinity;
    for (const s of subagents) {
      const decision = evaluateDaemonSubagentAutoClose(s, this.autoCloseTracker, now, {
        quietMs: AUTO_CLOSE_QUIET_MS,
        keepOpen: Boolean(keepOpen[s.id]),
      });
      if (this.daemonParking.has(s.id)) continue;
      const mapped = this.daemonPaneBySession.get(s.id);
      if (!mapped) continue;
      const tab = world.tabById.get(mapped.tabId);
      if (tab && !isAgentsTab(tab)) continue;
      if (decision.action === "wait_quiet" && typeof decision.remainingMs === "number") {
        earliestRemainingMs = Math.min(earliestRemainingMs, decision.remainingMs);
        continue;
      }
      if (decision.action !== "close") continue;
      this.daemonParking.add(s.id);
      run("pane.close", { pane: mapped.paneId });
    }

    const idleDaemon = subagents.filter(
      (s) =>
        s.status === "idle" &&
        daemonHasBeenActive(s, this.daemonSeenWorking) &&
        !this.daemonRemoving.has(s.id) &&
        (!this.daemonPaneBySession.has(s.id) || this.daemonParking.has(s.id))
    );
    return { idleDaemon, earliestRemainingMs };
  }

  async reconcileRemoteDaemonSessions({ daemonState, allSessions, daemonById, world, now, pollStartedAt = now }) {
    const rawSurfaced = shared(SHARED_SURFACED_REMOTE_KEY);
    const surfaced = rawSurfaced && typeof rawSurfaced === "object" ? { ...rawSurfaced } : {};
    let surfacedChanged = false;

    const sessRaw = shared(SHARED_SESSIONS_KEY);
    const sessionsMap = sessRaw && typeof sessRaw === "object" ? { ...sessRaw } : {};
    let sessionsChanged = false;

    const panesRaw = shared(SHARED_PANES_KEY);
    const panesMap = panesRaw && typeof panesRaw === "object" ? { ...panesRaw } : {};
    let panesChanged = false;

    const flipsRaw = shared(SHARED_FLIPS_KEY);
    const flipsMap = flipsRaw && typeof flipsRaw === "object" ? { ...flipsRaw } : {};
    let flipsChanged = false;

    const closedPaneIds = new Set();
    const deadPaneIds = [];
    const parkedTermsToKill = [];

    const closeDeadKelpiePane = (paneId, sid) => {
      if (paneId && world.livePaneIds.has(paneId) && !closedPaneIds.has(paneId)) {
        closedPaneIds.add(paneId);
        deadPaneIds.push(paneId);
      }
      if (sid) {
        this.daemonPaneBySession.delete(sid);
        this.daemonParking.delete(sid);
      }
      if (paneId && paneId in sessionsMap) {
        delete sessionsMap[paneId];
        sessionsChanged = true;
      }
      if (paneId && paneId in panesMap) {
        delete panesMap[paneId];
        panesChanged = true;
      }
      if (paneId) {
        for (const [tid, rec] of Object.entries(flipsMap)) {
          if (rec && typeof rec === "object" && rec.paneId === paneId && !rec.transition) {
            delete flipsMap[tid];
            flipsChanged = true;
            const liveTerm = world.termByAddr.get(tid);
            const shownElsewhere = world.allPanes.some((p) => p.terminal === tid && p.pane !== paneId);
            if (liveTerm?.state === "live" && !shownElsewhere) {
              parkedTermsToKill.push(tid);
            }
          }
        }
      }
    };

    for (const sid of Object.keys(surfaced)) {
      if (!daemonById.has(sid)) {
        const rec = surfaced[sid];
        closeDeadKelpiePane(rec?.paneId || null, sid);
        delete surfaced[sid];
        this.remoteSurfacedSessions.delete(sid);
        this.remoteSurfaceFailures.delete(sid);
        surfacedChanged = true;
      } else {
        this.remoteSurfacedSessions.add(sid);
      }
    }
    for (const sid of [...this.remoteSurfacedSessions]) {
      if (!daemonById.has(sid)) {
        this.remoteSurfacedSessions.delete(sid);
        this.remoteSurfaceFailures.delete(sid);
      }
    }

    // Reconcile any live desktop kelpie pane whose tracked daemon session has been closed externally.
    const orphanGraceCutoff = pollStartedAt - 2000;
    const activeFlipTransitionsByPane = new Set();
    for (const rec of Object.values(flipsMap)) {
      if (rec && typeof rec === "object" && rec.paneId && rec.transition) {
        activeFlipTransitionsByPane.add(rec.paneId);
      }
    }

    const liveKelpiePaneIds = new Set(
      world.allPanes.filter((p) => p.mod === KELPIE_MOD).map((p) => p.pane)
    );
    for (const paneId of liveKelpiePaneIds) {
      if (closedPaneIds.has(paneId) || activeFlipTransitionsByPane.has(paneId)) continue;
      const meta = panesMap[paneId];
      const sess = sessionsMap[paneId];
      const sid = (meta?.sessionId || sess?.sessionId || "").trim();
      if (!sid || daemonById.has(sid)) continue;
      const updatedAt = Math.max(Number(meta?.updatedAt) || 0, Number(sess?.updatedAt) || 0);
      if (updatedAt > orphanGraceCutoff) continue;
      closeDeadKelpiePane(paneId, sid);
    }

    if (deadPaneIds.length > 0) {
      for (const action of planRemoteCloseActions(world, deadPaneIds)) {
        run(action.cmd, action.args);
      }
    }

    if (sessionsChanged) setShared(SHARED_SESSIONS_KEY, sessionsMap);
    if (panesChanged) setShared(SHARED_PANES_KEY, panesMap);
    if (flipsChanged) setShared(SHARED_FLIPS_KEY, flipsMap);
    if (parkedTermsToKill.length > 0) {
      await Promise.allSettled(
        parkedTermsToKill.map(async (tid) => {
          run("terminal.kill", { terminal: tid });
          await hc(["rm", tid]).catch(() => {});
        })
      );
    }

    const createdSpacesByName = new Map();

    for (const s of allSessions) {
      if (!s || !s.id || s.isSubagent || s.status === "closed") continue;

      const existingSurf = surfaced[s.id];
      if (existingSurf && existingSurf.autoTabName && s.sessionName && existingSurf.tabId) {
        const tab = world.tabById.get(existingSurf.tabId);
        if (tab && tab.name === existingSurf.autoTabName) {
          const nextName = truncateTabLabel(s.sessionName, 28);
          if (nextName && nextName !== tab.name) {
            run("tab.rename", { id: tab.id, name: nextName });
          }
          surfaced[s.id] = { ...existingSurf, autoTabName: null };
          surfacedChanged = true;
        }
      }

      if (this.daemonPaneBySession.has(s.id)) continue;
      if (s.paneId && world.livePaneIds.has(s.paneId)) continue;
      if (s.terminalId) continue;
      if (this.remoteSurfacedSessions.has(s.id) || s.id in surfaced) continue;
      if ((this.remoteSurfaceFailures.get(s.id) ?? 0) >= MAX_REMOTE_SURFACE_ATTEMPTS) continue;

      const createdAt = Number(s.createdAt) || 0;
      if (s.origin !== "mobile") {
        if (s.paneId) continue;
        if (createdAt > 0 && now - createdAt < HEADLESS_DESKTOP_GRACE_MS) continue;
      }

      // If a brand-new space ID was just created by the daemon (or a spaceName creation is still in flight),
      // wait briefly for spaces() / daemon state to settle instead of duplicating spaces or falling back prematurely.
      if (
        createdAt > 0 &&
        now - createdAt < NEW_SPACE_SETTLE_GRACE_MS &&
        ((s.space && !world.spaceById.has(s.space)) ||
          (!s.space &&
            s.spaceName &&
            !findLocalSpaceByName(s.spaceName, world.allSpaces) &&
            !createdSpacesByName.has(String(s.spaceName).trim().toLowerCase())))
      ) {
        continue;
      }

      let spaceId = findDaemonSessionSpaceId(
        s,
        daemonById,
        world.termByAddr,
        world.spaceById,
        world.activeSpaceId,
        world.allSpaces
      );

      // If no space ID was bound yet but a new spaceName was requested and doesn't exist locally,
      // reuse any space already created in this tick or create it cleanly without stealing focus.
      if (!s.space && s.spaceName && !findLocalSpaceByName(s.spaceName, world.allSpaces)) {
        const trimmedName = String(s.spaceName).trim();
        const lowerName = trimmedName.toLowerCase();
        const syncDaemonSpace = (boundId, boundName) => {
          if (daemonState?.httpUrl && daemonState?.token) {
            void fetch(`${daemonState.httpUrl}/sessions/${encodeURIComponent(s.id)}/set_space`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${daemonState.token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ space: boundId, spaceName: boundName }),
            }).catch(() => {});
          }
        };

        const reuse = createdSpacesByName.get(lowerName);
        if (reuse) {
          spaceId = reuse.id;
          syncDaemonSpace(reuse.id, reuse.name);
        } else if (trimmedName) {
          const createArgs = { name: trimmedName, focus: false };
          if (s.cwd) createArgs.folder = s.cwd;
          let spRes = await exec(
            "herdr-app",
            ["do", "space.new", JSON.stringify(createArgs)],
            { timeout: 5000 }
          );
          if (spRes.code !== 0 && createArgs.folder) {
            spRes = await exec(
              "herdr-app",
              ["do", "space.new", JSON.stringify({ name: createArgs.name, focus: false })],
              { timeout: 5000 }
            );
          }
          if (spRes.code === 0) {
            const parsedSp = parseJsonOutput(spRes.stdout);
            const createdSpaceId = parsedSp?.space || parsedSp?.id || null;
            if (createdSpaceId) {
              spaceId = createdSpaceId;
              createdSpacesByName.set(lowerName, { id: createdSpaceId, name: createArgs.name });
              syncDaemonSpace(createdSpaceId, createArgs.name);
            }
          }
        }
      }

      const space = spaceId ? world.spaceById.get(spaceId) : null;
      if (space?.machine) continue;
      if (!spaceId) continue;
      const resolvedSpaceName = space?.name || s.spaceName || "";

      this.remoteSurfacedSessions.add(s.id);
      const initialTabName = formatRemoteTabName(s);
      const modProps = {
        sessionId: s.id,
        harness: s.harness || "pi",
        cwd: s.cwd || "",
        ...(s.sessionName ? { name: s.sessionName } : {}),
        space: spaceId,
        ...(resolvedSpaceName ? { spaceName: resolvedSpaceName } : {}),
        fromRemote: true,
      };

      const execRes = await exec(
        "herdr-app",
        [
          "do",
          "tab.new",
          JSON.stringify({
            name: initialTabName,
            space: spaceId,
            mod: KELPIE_MOD,
            props: modProps,
            focus: false,
          }),
        ],
        { timeout: 5000 }
      );
      if (execRes.code !== 0) {
        this.remoteSurfacedSessions.delete(s.id);
        this.remoteSurfaceFailures.set(s.id, (this.remoteSurfaceFailures.get(s.id) ?? 0) + 1);
        continue;
      }

      const result = parseJsonOutput(execRes.stdout);
      const paneId = result?.pane || null;
      const tabId = result?.tab || null;
      if (!paneId || !tabId) {
        this.remoteSurfacedSessions.delete(s.id);
        this.remoteSurfaceFailures.set(s.id, (this.remoteSurfaceFailures.get(s.id) ?? 0) + 1);
        continue;
      }

      this.remoteSurfaceFailures.delete(s.id);
      this.daemonPaneBySession.set(s.id, { paneId, tabId, spaceId });
      surfaced[s.id] = {
        paneId,
        tabId,
        spaceId,
        autoTabName: s.sessionName ? null : initialTabName,
        at: now,
      };
      surfacedChanged = true;

      const curSessionsRaw = shared(SHARED_SESSIONS_KEY);
      const curSessions = curSessionsRaw && typeof curSessionsRaw === "object" ? { ...curSessionsRaw } : {};
      curSessions[paneId] = {
        sessionId: s.id,
        harness: s.harness || "pi",
        cwd: s.cwd || "",
        updatedAt: now,
      };
      setShared(SHARED_SESSIONS_KEY, curSessions);

      const curPanesRaw = shared(SHARED_PANES_KEY);
      const curPanes = curPanesRaw && typeof curPanesRaw === "object" ? { ...curPanesRaw } : {};
      curPanes[paneId] = {
        pane: paneId,
        sessionId: s.id,
        isSubagent: false,
        harness: s.harness || "pi",
        model: formatModelLabel(s.model),
        thinkingLevel: s.thinkingLevel || null,
        cwd: s.cwd || "",
        status: s.status || "idle",
        sessionName: s.sessionName || null,
        updatedAt: now,
      };
      setShared(SHARED_PANES_KEY, curPanes);
    }

    if (surfacedChanged) {
      setShared(SHARED_SURFACED_REMOTE_KEY, surfaced);
    }
  }

  async evictDaemonSession(daemonState, sessionId) {
    try {
      const ok = await deleteDaemonSession(daemonState, sessionId);
      if (ok) {
        this.daemonIdleSince.delete(sessionId);
        this.daemonSeenWorking.delete(sessionId);
        this.daemonPaneBySession.delete(sessionId);
        this.daemonParking.delete(sessionId);
      }
    } finally {
      this.daemonRemoving.delete(sessionId);
    }
  }

  async fetchCols(addresses) {
    const map = new Map();
    await Promise.all(
      addresses.map(async (addr) => {
        const res = await hc(["get", addr, "--json"]);
        if (res.code !== 0) return;
        try {
          const t = JSON.parse(res.stdout);
          if (typeof t?.cols === "number") map.set(addr, t.cols);
        } catch {
          // Ignore parse errors.
        }
      })
    );
    return map;
  }

  async processPendingFlipCloses(allPanes, now) {
    const raw = shared(SHARED_PENDING_CLOSES_KEY);
    if (!raw || typeof raw !== "object") return;
    const keys = Object.keys(raw);
    if (keys.length === 0) return;

    const livePaneIds = new Set(allPanes.map((p) => p.pane));
    const nextPending = { ...raw };
    let pendingChanged = false;

    const flipsRaw = shared(SHARED_FLIPS_KEY);
    const flips = flipsRaw && typeof flipsRaw === "object" ? { ...flipsRaw } : {};
    let flipsChanged = false;

    const sessRaw = shared(SHARED_SESSIONS_KEY);
    const sessions = sessRaw && typeof sessRaw === "object" ? { ...sessRaw } : {};
    let sessChanged = false;

    const panesRaw = shared(SHARED_PANES_KEY);
    const paneMeta = panesRaw && typeof panesRaw === "object" ? { ...panesRaw } : {};
    let panesChanged = false;

    const toKillSessions = [];
    const toKillTerms = [];

    for (const termId of keys) {
      const entry = raw[termId];
      if (!entry || typeof entry !== "object") {
        delete nextPending[termId];
        pendingChanged = true;
        continue;
      }
      const age = now - (Number(entry.at) || 0);
      if (livePaneIds.has(entry.paneId)) {
        if (age >= 150) {
          delete nextPending[termId];
          pendingChanged = true;
        }
        continue;
      }
      if (age < 120) continue;

      const rec = flips[termId];
      if (rec && rec.paneId === entry.paneId && !rec.transition) {
        const sid = entry.sessionId || rec.sessionId || null;
        if (sid) toKillSessions.push(sid);
        if (entry.mode === "agent" && termId) toKillTerms.push(termId);
        delete flips[termId];
        flipsChanged = true;
      }
      if (entry.paneId && entry.paneId in sessions) {
        delete sessions[entry.paneId];
        sessChanged = true;
      }
      if (entry.paneId && entry.paneId in paneMeta) {
        delete paneMeta[entry.paneId];
        panesChanged = true;
      }
      delete nextPending[termId];
      pendingChanged = true;
    }

    if (pendingChanged) setShared(SHARED_PENDING_CLOSES_KEY, nextPending);
    if (flipsChanged) setShared(SHARED_FLIPS_KEY, flips);
    if (sessChanged) setShared(SHARED_SESSIONS_KEY, sessions);
    if (panesChanged) setShared(SHARED_PANES_KEY, paneMeta);

    await Promise.allSettled([
      ...toKillSessions.map((sid) => this.killDaemonSession(sid)),
      ...toKillTerms.map(async (tid) => {
        run("terminal.kill", { terminal: tid });
        await hc(["rm", tid]).catch(() => {});
      }),
    ]);
  }

  async evict(addr) {
    try {
      await hc(["kill", addr]);
      await hc(["rm", addr]);
      this.idleSince.delete(addr);
      this.seenWorking.delete(addr);
    } catch {
      // Retry on a future tick if still live/idle.
    } finally {
      this.removing.delete(addr);
    }
  }

  render() {
    if (!checking()) {
      const f = focused();
      const paneId = f?.pane || "";
      const key = `${f?.space || ""}|${f?.tab || ""}|${paneId}`;
      if (paneId && key !== this.lastActiveFocusKey) {
        const p = panes().find((x) => x.pane === paneId);
        if (p?.mod === KELPIE_MOD) {
          this.lastActiveFocusKey = key;
          run("kelpie.focus");
        }
      }
    }
    return div()
      .id("auto-agents-watcher")
      .w_full()
      .h_full()
      .on_size_change((size, cx) => {
        const w = Math.round(size?.width ?? 0);
        if (w > 0 && Math.abs(w - this.mainWidth) >= 2) {
          this.mainWidth = w;
          this.schedule(cx, 120);
        }
      });
  }
}
