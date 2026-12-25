import { View, div } from "gpui-kit";
import {
  checking,
  hc,
  panes,
  run,
  setShared,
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
    this.busy = false;
    this.timer = null;

    if (checking()) return;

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
      const paneByTerm = new Map();
      const panesByTab = new Map();
      for (const p of allPanes) {
        if (p.terminal) paneByTerm.set(p.terminal, p);
        if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
        panesByTab.get(p.tab).push(p);
      }

      const activeSpaceId = allSpaces.find((s) => s.active && !s.machine)?.id ?? null;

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

      // 1. Track working / idle lifecycle.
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

      // 2. Count current + pending panes per Agents tab.
      const tabOccupancy = new Map();
      for (const tab of tabById.values()) {
        if (isAgentsTab(tab) || this.pendingRename.has(tab.id)) {
          const count = (panesByTab.get(tab.id) ?? []).filter((p) => p.terminal).length;
          tabOccupancy.set(tab.id, count);
        }
      }
      for (const info of this.assigning.values()) {
        tabOccupancy.set(info.tabId, (tabOccupancy.get(info.tabId) ?? 0) + 1);
      }

      // 3. Place active managed subagents into an Agents tab (max 4 per tab, no focus steal).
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

        // First reuse any existing Agents tab in this space with room.
        for (const tab of space.tabs ?? []) {
          if (!isAgentsTab(tab)) continue;
          if ((tabOccupancy.get(tab.id) ?? 0) < MAX_PANES_PER_TAB) {
            targetTabId = tab.id;
            targetTabName = tab.name;
            break;
          }
        }
        // Then reuse any pending Agents tab created earlier in this space.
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

      // 4. Park done/idle panes inside Agents tabs immediately (no grace timer).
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

      // 5. Enforce idle cap of 10: kill + rm oldest idle parked subagents.
      const idleCandidates = managed
        .filter((t) => {
          if (t.state !== "live") return false;
          if (t.status !== "done" && t.status !== "idle") return false;
          if (!hasBeenActive(t, this.seenWorking)) return false;
          if (this.removing.has(t.address)) return false;
          if (paneByTerm.has(t.address) && !this.parking.has(t.address)) return false;
          return true;
        })
        .sort((a, b) => {
          const ta = this.idleSince.get(a.address) ?? a.status_ms ?? a.created_ms ?? 0;
          const tb = this.idleSince.get(b.address) ?? b.status_ms ?? b.created_ms ?? 0;
          return ta - tb;
        });

      while (idleCandidates.length > IDLE_CAP) {
        const victim = idleCandidates.shift();
        this.removing.add(victim.address);
        void this.evict(victim.address);
      }

      // 6. Equalize widths in active Agents tabs with 2+ terminal panes.
      if (this.mainWidth >= 240) {
        const agentsTabs = [...tabById.values()].filter((tab) => isAgentsTab(tab));
        const liveTabIds = new Set(agentsTabs.map((t) => t.id));
        for (const id of this.lastBalanced.keys()) {
          if (!liveTabIds.has(id)) this.lastBalanced.delete(id);
        }

        for (const tab of agentsTabs) {
          const tabPanes = (panesByTab.get(tab.id) ?? []).filter((p) => p.terminal);
          if (tabPanes.length < 2) {
            this.lastBalanced.delete(tab.id);
            continue;
          }
          if (tabPanes.some((p) => p.zoomed)) continue;
          // Wait until the tab is active so herdr-core reports real pane cols instead of headless 200x120.
          if (!tab.active) {
            const prev = this.lastBalanced.get(tab.id);
            if (prev?.active) {
              this.lastBalanced.set(tab.id, { ...prev, active: false });
            }
            continue;
          }

          const prev = this.lastBalanced.get(tab.id);
          const countChanged = !prev || prev.count !== tabPanes.length;
          const becameActive = !prev || !prev.active;
          const widthChanged = !prev || Math.abs(this.mainWidth - prev.width) >= 24;
          const needsPass = prev && prev.passes < MAX_BALANCE_PASSES && prev.dirty;
          if (!countChanged && !becameActive && !widthChanged && !needsPass) continue;

          const colsByAddr = await this.fetchCols(tabPanes.map((p) => p.terminal));
          const cols = tabPanes.map((p) => colsByAddr.get(p.terminal) ?? 0);
          if (cols.some((c) => c <= 0)) continue;
          // If every pane is still at the headless 200-col default, wait for next tick.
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
              // Move the shared border between tabPanes[i] and tabPanes[i + 1]:
              // right grows i (shrinks i+1); left grows i+1 (shrinks i).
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
      }
    } catch (err) {
      setShared("auto-agents.error", String(err?.message ?? err));
    } finally {
      this.busy = false;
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
