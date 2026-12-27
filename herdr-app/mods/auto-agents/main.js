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
} from "herdr";

const MAX_PANES_PER_TAB = 4;
const IDLE_CAP = 10;
const RESIZE_DEADBAND_PX = 14;
const MAX_BALANCE_PASSES = 6;
const TICK_MS = 600;
const ASSIGN_TTL_MS = 8000;
const AGENTS_TAB_RE = /^Agents(?: (\d+))?$/;
const AGENTS_TAB_PREFIX = "tbagt";
const SHARED_FLIPS_KEY = "unified-agent.flips";
const SHARED_SESSIONS_KEY = "unified-agent.sessions";
const SHARED_PANES_KEY = "unified-agent.panes";
const SHARED_PENDING_CLOSES_KEY = "unified-agent.pendingCloses";
const SHARED_BALANCED_KEY = "auto-agents.balancedTabs";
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
  if (!state) return [];
  try {
    const res = await fetch(`${state.httpUrl}/sessions`, {
      headers: { Authorization: `Bearer ${state.token}` },
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.sessions) ? data.sessions : [];
  } catch {
    return [];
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

async function killDaemonSession(sessionId) {
  if (!sessionId) return;
  const st = await readDaemonState();
  await deleteDaemonSession(st, sessionId);
}

function isAgentsTab(tab) {
  if (!tab) return false;
  if (AGENTS_TAB_RE.test(tab.name ?? "")) return true;
  if (typeof tab.id === "string" && tab.id.startsWith(AGENTS_TAB_PREFIX)) return true;
  return false;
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
  if (t.labels?.["hc.auto_agents"] === "1") return true;
  if (t.template) return true;
  if (t.status) return true;
  if (t.program?.agent) return true;
  return false;
}

function hasBeenActive(t, seenWorking) {
  if (seenWorking.has(t.address)) return true;
  if ((t.turn ?? 0) > 0) return true;
  if (t.status === "done") return true;
  return false;
}

function shouldShowPane(t, seenWorking) {
  if (t.state !== "live") return false;
  if (t.status === "working" || t.status === "blocked" || t.status === "error") {
    return true;
  }
  if (
    t.labels?.["hc.auto_agents"] === "1" &&
    !hasBeenActive(t, seenWorking) &&
    t.status == null
  ) {
    return true;
  }
  return false;
}

function isManagedDaemonSubagent(s) {
  return Boolean(s && s.id && s.isSubagent && s.status !== "closed");
}

function daemonHasBeenActive(s, seenWorking) {
  if (seenWorking.has(s.id)) return true;
  if ((s.turnCount ?? 0) > 0) return true;
  if (s.lastTurnCompletedAt != null) return true;
  return false;
}

function daemonShouldShowPane(s, seenWorking) {
  if (!isManagedDaemonSubagent(s)) return false;
  if (
    s.status === "working" ||
    s.status === "blocked" ||
    s.status === "error" ||
    s.status === "starting"
  ) {
    return true;
  }
  if (!daemonHasBeenActive(s, seenWorking) && s.status === "idle") {
    return true;
  }
  return false;
}

function formatModelLabel(model) {
  if (!model) return "";
  if (typeof model === "string") return model;
  return model.ref || (model.provider && model.id ? `${model.provider}/${model.id}` : model.id || "");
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

function findDaemonSessionSpaceId(s, daemonById, termByAddr, spaceById, activeSpaceId) {
  if (s.space && spaceById.has(s.space)) return s.space;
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
    this.assigning = new Map(); // addr -> { spaceId, tabId, tabName, at }
    this.pendingRename = new Map(); // tabId -> { spaceId, name, at }
    this.parking = new Set();
    this.removing = new Set();
    this.lastBalanced = new Map(); // tabId -> { count, width, active, passes, dirty }

    // Daemon-backed subagent tracking.
    this.daemonPaneBySession = new Map(); // sessionId -> { paneId, tabId, spaceId }
    this.daemonSeenWorking = new Set();
    this.daemonIdleSince = new Map(); // sessionId -> ts
    this.daemonParking = new Set();
    this.daemonRemoving = new Set();

    this.busy = false;
    this.timer = null;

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

  schedule(cx, delayMs = 100) {
    if (checking()) return;
    cx.timer.after(delayMs, (tcx) => {
      void this.reconcile(tcx);
    });
  }

  async reconcile(_cx) {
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

      await this.processPendingFlipCloses(allPanes, now);

      // Recover daemon session pane mappings across mod hot-reloads.
      // Dedupe by sessionId across ALL live entries in both panes and sessions maps
      // regardless of isSubagent flag so a daemon session never spawns duplicate panes.
      const sharedPaneMetaRaw = shared(SHARED_PANES_KEY);
      const sharedPaneMeta =
        sharedPaneMetaRaw && typeof sharedPaneMetaRaw === "object" ? sharedPaneMetaRaw : {};
      const sharedSessionsRaw = shared(SHARED_SESSIONS_KEY);
      const sharedSessions =
        sharedSessionsRaw && typeof sharedSessionsRaw === "object" ? sharedSessionsRaw : {};
      for (const source of [sharedPaneMeta, sharedSessions]) {
        for (const [paneId, meta] of Object.entries(source)) {
          if (!livePaneIds.has(paneId)) continue;
          if (meta?.sessionId && !this.daemonPaneBySession.has(meta.sessionId)) {
            const p = paneById.get(paneId);
            if (p) {
              this.daemonPaneBySession.set(meta.sessionId, {
                paneId,
                tabId: p.tab,
                spaceId: tabSpace.get(p.tab) || "",
              });
            }
          }
        }
      }

      // Drop stale daemon pane tracking when a pane has closed/parked.
      for (const [sid, info] of this.daemonPaneBySession) {
        if (!livePaneIds.has(info.paneId)) {
          this.daemonPaneBySession.delete(sid);
          this.daemonParking.delete(sid);
        }
      }

      // Clear finished assignment trackers.
      for (const [addr, info] of this.assigning) {
        if (paneByTerm.get(addr)?.tab === info.tabId || now - info.at > ASSIGN_TTL_MS) {
          this.assigning.delete(addr);
        }
      }

      // Rename newly created tbagt* tabs once Herdr adopts them.
      for (const [tabId, info] of this.pendingRename) {
        const tab = tabById.get(tabId);
        if (tab) {
          if (tab.name !== info.name) {
            run("tab.rename", { id: tabId, name: info.name });
          }
          this.pendingRename.delete(tabId);
        } else if (now - info.at > ASSIGN_TTL_MS) {
          this.pendingRename.delete(tabId);
        }
      }
      // Also rename any tbagt* tab left unnamed across a mod reload.
      for (const s of allSpaces) {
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

      // Shared occupancy across both legacy hc terminal panes and daemon mod panes.
      const tabOccupancy = new Map();
      const tabPaneList = new Map();
      for (const tab of tabById.values()) {
        if (isAgentsTab(tab) || this.pendingRename.has(tab.id)) {
          const list = [...(panesByTab.get(tab.id) ?? [])];
          tabPaneList.set(tab.id, list);
          tabOccupancy.set(tab.id, list.length);
        }
      }
      for (const info of this.assigning.values()) {
        tabOccupancy.set(info.tabId, (tabOccupancy.get(info.tabId) ?? 0) + 1);
      }

      // --- Legacy hc subagent management ---
      const managed = allTerms.filter((t) => isManagedSubagent(t));
      const liveAddrs = new Set(allTerms.map((t) => t.address));

      for (const addr of this.seenWorking) {
        if (!liveAddrs.has(addr)) this.seenWorking.delete(addr);
      }
      for (const addr of this.idleSince.keys()) {
        if (!liveAddrs.has(addr)) this.idleSince.delete(addr);
      }
      for (const addr of this.parking) {
        if (!paneByTerm.has(addr) || !liveAddrs.has(addr)) this.parking.delete(addr);
      }

      for (const t of managed) {
        if (t.state !== "live") {
          this.idleSince.delete(t.address);
          continue;
        }
        if (t.status === "working") {
          this.seenWorking.add(t.address);
          this.idleSince.delete(t.address);
        } else if (t.status === "done" || t.status === "idle") {
          if (hasBeenActive(t, this.seenWorking) && !this.idleSince.has(t.address)) {
            const ts = typeof t.status_ms === "number" ? t.status_ms : now;
            this.idleSince.set(t.address, ts);
          }
        } else {
          this.idleSince.delete(t.address);
        }
      }

      for (const t of managed) {
        if (!shouldShowPane(t, this.seenWorking)) continue;
        if (paneByTerm.has(t.address)) continue;
        if (this.assigning.has(t.address)) continue;

        const spaceId = findParentSpaceId(t, termByAddr, spaceById, activeSpaceId);
        if (!spaceId) continue;
        const space = spaceById.get(spaceId);
        if (!space || space.machine) continue;

        let targetTabId = null;
        let targetTabName = null;

        for (const tab of space.tabs ?? []) {
          if (!isAgentsTab(tab)) continue;
          if ((tabOccupancy.get(tab.id) ?? 0) < MAX_PANES_PER_TAB) {
            targetTabId = tab.id;
            targetTabName = tab.name;
            break;
          }
        }
        if (!targetTabId) {
          for (const [tabId, info] of this.pendingRename) {
            if (info.spaceId !== spaceId) continue;
            if ((tabOccupancy.get(tabId) ?? 0) < MAX_PANES_PER_TAB) {
              targetTabId = tabId;
              targetTabName = info.name;
              break;
            }
          }
        }
        if (!targetTabId) {
          for (const info of this.assigning.values()) {
            if (info.spaceId !== spaceId) continue;
            if ((tabOccupancy.get(info.tabId) ?? 0) < MAX_PANES_PER_TAB) {
              targetTabId = info.tabId;
              targetTabName = info.tabName;
              break;
            }
          }
        }

        if (!targetTabId) {
          const reserved = new Set(
            [...this.pendingRename.values()]
              .filter((r) => r.spaceId === spaceId)
              .map((r) => r.name)
          );
          targetTabId = randomTabId();
          targetTabName = nextAgentsTabName(space, reserved);
          this.pendingRename.set(targetTabId, {
            spaceId,
            name: targetTabName,
            at: now,
          });
        }

        this.assigning.set(t.address, {
          spaceId,
          tabId: targetTabId,
          tabName: targetTabName,
          at: now,
        });
        tabOccupancy.set(targetTabId, (tabOccupancy.get(targetTabId) ?? 0) + 1);

        const res = await hc([
          "label",
          t.address,
          `herdr.space=${spaceId}`,
          `herdr.tab=${targetTabId}`,
        ]);
        if (res.code !== 0) {
          this.assigning.delete(t.address);
          this.pendingRename.delete(targetTabId);
        }
      }

      for (const t of managed) {
        if (t.state !== "live") continue;
        if (t.status !== "done" && t.status !== "idle") continue;
        if (!hasBeenActive(t, this.seenWorking)) continue;
        if (this.parking.has(t.address)) continue;

        const pane = paneByTerm.get(t.address);
        if (!pane) continue;
        const tab = tabById.get(pane.tab);
        if (!tab || !isAgentsTab(tab)) continue;

        this.parking.add(t.address);
        run("terminal.park", { terminal: t.address });
      }

      const idleLegacy = managed.filter((t) => {
        if (t.state !== "live") return false;
        if (t.status !== "done" && t.status !== "idle") return false;
        if (!hasBeenActive(t, this.seenWorking)) return false;
        if (this.removing.has(t.address)) return false;
        if (paneByTerm.has(t.address) && !this.parking.has(t.address)) return false;
        return true;
      });

      // --- Daemon-backed subagent management ---
      const daemonState = await readDaemonState();
      let idleDaemon = [];
      if (daemonState) {
        idleDaemon = await this.reconcileDaemonSubagents({
          daemonState,
          allSpaces,
          spaceById,
          tabById,
          termByAddr,
          activeSpaceId,
          tabOccupancy,
          tabPaneList,
          now,
        });
      }

      // Enforce a single combined idle cap across legacy and daemon subagents (oldest evicted first).
      const combinedIdle = [
        ...idleLegacy.map((t) => ({
          kind: "legacy",
          id: t.address,
          idleAt: this.idleSince.get(t.address) ?? t.status_ms ?? t.created_ms ?? 0,
        })),
        ...idleDaemon.map((s) => ({
          kind: "daemon",
          id: s.id,
          idleAt:
            this.daemonIdleSince.get(s.id) ??
            s.idleSince ??
            s.lastTurnCompletedAt ??
            s.createdAt ??
            0,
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

      // --- Equalize widths in active Agents tabs ---
      if (this.mainWidth >= 240) {
        const agentsTabs = [...tabById.values()].filter((tab) => isAgentsTab(tab));
        const liveTabIds = new Set(agentsTabs.map((t) => t.id));
        for (const id of this.lastBalanced.keys()) {
          if (!liveTabIds.has(id)) this.lastBalanced.delete(id);
        }

        const balancedRaw = shared(SHARED_BALANCED_KEY);
        const balancedTabs =
          balancedRaw && typeof balancedRaw === "object" ? { ...balancedRaw } : {};
        let balancedChanged = false;
        for (const id of Object.keys(balancedTabs)) {
          if (!liveTabIds.has(id)) {
            delete balancedTabs[id];
            balancedChanged = true;
          }
        }

        for (const tab of agentsTabs) {
          const allTabPanes = panesByTab.get(tab.id) ?? [];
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
            if (prev?.active) {
              this.lastBalanced.set(tab.id, { ...prev, active: false });
            }
            continue;
          }

          const hasModPane = allTabPanes.some((p) => !p.terminal);
          if (hasModPane) {
            // Skip open-loop resize on mixed legacy+mod tabs.
            // For pure-mod 3-pane tabs (default 1/2, 1/4, 1/4), shrink pane 0 strictly once
            // and persist the guard in shared() so reloads/resizes never re-apply it.
            const isPureMod = allTabPanes.every((p) => !p.terminal);
            if (
              isPureMod &&
              allTabPanes.length === 3 &&
              this.mainWidth >= MIN_PURE_MOD_BALANCE_WIDTH_PX &&
              !balancedTabs[tab.id]
            ) {
              const key = allTabPanes.map((p) => p.pane).join(",");
              const estPane0 = this.mainWidth / 2;
              const maxDelta = Math.max(0, Math.round(estPane0 - MIN_MOD_PANE_PX));
              const delta = Math.min(Math.round(this.mainWidth / 6), maxDelta);
              balancedTabs[tab.id] = key;
              balancedChanged = true;
              setShared(SHARED_BALANCED_KEY, balancedTabs);
              if (delta >= RESIZE_DEADBAND_PX) {
                run("pane.resize", {
                  pane: allTabPanes[0].pane,
                  direction: "left",
                  px: delta,
                });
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
          if (cols.some((c) => c <= 0)) continue;
          if (cols.every((c) => c === 200)) continue;

          const totalCols = cols.reduce((a, b) => a + b, 0);
          if (totalCols <= 0) continue;

          const target = this.mainWidth / tabPanes.length;
          let cumActual = 0;
          let adjusted = false;
          for (let i = 0; i < tabPanes.length - 1; i += 1) {
            cumActual += (this.mainWidth * cols[i]) / totalCols;
            const cumTarget = target * (i + 1);
            const delta = Math.round(cumTarget - cumActual);
            if (Math.abs(delta) >= RESIZE_DEADBAND_PX) {
              adjusted = true;
              if (delta > 0) {
                run("pane.resize", {
                  pane: tabPanes[i].pane,
                  direction: "right",
                  px: delta,
                });
              } else {
                run("pane.resize", {
                  pane: tabPanes[i + 1].pane,
                  direction: "left",
                  px: -delta,
                });
              }
              break;
            }
          }

          const reset = countChanged || becameActive || widthChanged;
          const passes = reset ? 1 : (prev?.passes ?? 0) + 1;
          this.lastBalanced.set(tab.id, {
            count: tabPanes.length,
            width: this.mainWidth,
            active: true,
            passes,
            dirty: adjusted,
          });
        }
        if (balancedChanged) setShared(SHARED_BALANCED_KEY, balancedTabs);
      }
    } catch (err) {
      setShared("auto-agents.error", String(err?.message ?? err));
    } finally {
      this.busy = false;
    }
  }

  async reconcileDaemonSubagents({
    daemonState,
    spaceById,
    tabById,
    termByAddr,
    activeSpaceId,
    tabOccupancy,
    tabPaneList,
    now,
  }) {
    const allSessions = await fetchDaemonSessions(daemonState);
    const daemonById = new Map(allSessions.map((s) => [s.id, s]));
    const subagents = allSessions.filter((s) => isManagedDaemonSubagent(s));
    const liveIds = new Set(subagents.map((s) => s.id));

    for (const sid of this.daemonSeenWorking) {
      if (!liveIds.has(sid)) this.daemonSeenWorking.delete(sid);
    }
    for (const sid of this.daemonIdleSince.keys()) {
      if (!liveIds.has(sid)) this.daemonIdleSince.delete(sid);
    }
    for (const sid of this.daemonParking) {
      if (!liveIds.has(sid)) this.daemonParking.delete(sid);
    }
    for (const sid of this.daemonRemoving) {
      if (!liveIds.has(sid)) this.daemonRemoving.delete(sid);
    }

    // 1. Track daemon subagent working / idle lifecycle and refresh shared pane header metadata.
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
      if (mapped?.paneId) {
        metaUpdates.push({ paneId: mapped.paneId, s });
      }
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

    // 2. Place active (or newly resumed) daemon subagents into background Agents tabs as unified-agent panes.
    const prevFocused = focused();
    let createdInBgSplit = false;
    const createdTabNames = new Set();

    for (const s of subagents) {
      if (!daemonShouldShowPane(s, this.daemonSeenWorking)) continue;
      if (this.daemonPaneBySession.has(s.id)) continue;

      const spaceId = findDaemonSessionSpaceId(s, daemonById, termByAddr, spaceById, activeSpaceId);
      if (!spaceId) continue;
      const space = spaceById.get(spaceId);
      if (!space || space.machine) continue;

      let targetTabId = null;
      let anchorPaneId = null;

      for (const tab of space.tabs ?? []) {
        if (!isAgentsTab(tab)) continue;
        const occ = tabOccupancy.get(tab.id) ?? 0;
        if (occ >= MAX_PANES_PER_TAB) continue;
        const list = tabPaneList.get(tab.id) ?? [];
        if (list.length > 0) {
          targetTabId = tab.id;
          // Choose split anchor so 2 panes = 50/50 and 4 panes = exact quarters.
          anchorPaneId =
            list.length === 3 ? list[0].pane : list[list.length - 1].pane;
          break;
        }
      }

      // Also reuse any tab just created earlier in this same reconcile pass.
      if (!targetTabId) {
        for (const [tid, list] of tabPaneList) {
          const occ = tabOccupancy.get(tid) ?? list.length;
          if (occ >= MAX_PANES_PER_TAB || list.length === 0) continue;
          const tabSpaceId = list[0]?.spaceId;
          if (tabSpaceId !== spaceId) continue;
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
        isSubagent: true,
      };

      let result = null;
      if (!targetTabId) {
        const reserved = new Set([
          ...createdTabNames,
          ...[...this.pendingRename.values()]
            .filter((r) => r.spaceId === spaceId)
            .map((r) => r.name),
        ]);
        const tabName = nextAgentsTabName(space, reserved);
        createdTabNames.add(tabName);
        const execRes = await exec(
          "herdr-app",
          [
            "do",
            "tab.new",
            JSON.stringify({
              name: tabName,
              space: spaceId,
              mod: "unified-agent",
              props: modProps,
              focus: false,
            }),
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
            JSON.stringify({
              direction: "right",
              pane: anchorPaneId,
              mod: "unified-agent",
              props: modProps,
            }),
          ],
          { timeout: 5000 }
        );
        if (execRes.code !== 0) continue;
        result = parseJsonOutput(execRes.stdout);
        if (prevFocused?.tab && prevFocused.tab !== targetTabId) {
          createdInBgSplit = true;
        }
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

    // Ensure background pane splits never leave focus on the Agents tab.
    if (createdInBgSplit && prevFocused?.tab && focused()?.tab !== prevFocused.tab) {
      run("tab.select", { id: prevFocused.tab });
    }

    // 3. Park done/idle daemon subagent panes immediately (keeps daemon session live & reusable).
    for (const s of subagents) {
      if (s.status !== "idle") continue;
      if (!daemonHasBeenActive(s, this.daemonSeenWorking)) continue;
      if (this.daemonParking.has(s.id)) continue;

      const mapped = this.daemonPaneBySession.get(s.id);
      if (!mapped) continue;
      const tab = tabById.get(mapped.tabId);
      if (tab && !isAgentsTab(tab)) continue;

      this.daemonParking.add(s.id);
      run("pane.close", { pane: mapped.paneId });
    }

    // 4. Return idle daemon subagents for combined idle-cap eviction in reconcile().
    return subagents.filter((s) => {
      if (s.status !== "idle") return false;
      if (!daemonHasBeenActive(s, this.daemonSeenWorking)) return false;
      if (this.daemonRemoving.has(s.id)) return false;
      if (this.daemonPaneBySession.has(s.id) && !this.daemonParking.has(s.id)) return false;
      return true;
    });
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
          if (typeof t?.cols === "number") {
            map.set(addr, t.cols);
          }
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
        // Pane is still alive (mod hot-reload or restart): clear safely.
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
      ...toKillSessions.map((sid) => killDaemonSession(sid)),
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
