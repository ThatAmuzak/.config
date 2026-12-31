import { checking, exec, focused, panes, setShared, shared, spaces, terminals } from "herdr";
import { formatModelLabel, parseGitStatusPorcelain } from "./format.js";
import {
  MOD_ID,
  PANE_CLAIMS_KEY,
  SHARED_FLIPS_KEY,
  SHARED_PANES_KEY,
  SHARED_PENDING_CLOSES_KEY,
  SHARED_SESSIONS_KEY,
} from "./protocol.js";

const MODULE_GEN = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export function paneClaimsMap() {
  return (globalThis[PANE_CLAIMS_KEY] ??= new Map());
}

export class PaneRegistry {
  constructor(view) {
    this.view = view;
    this.gitRefreshInFlight = false;
    this.gitRefreshQueuedCwd = null;
  }

  claimInitialPane(paneKey) {
    if (!paneKey) return;
    paneClaimsMap().set(paneKey, {
      id: this.view.instanceId,
      gen: MODULE_GEN,
      alive: () => !this.view.closed,
    });
  }

  schedulePaneKeyClaim(cx) {
    const v = this.view;
    if (v.closed || v.exiting || v.paneKey || v.paneClaimRetries >= 8) return;
    v.paneClaimRetries += 1;
    cx.timer.after(80, (timerCx) => {
      if (v.closed || v.exiting || v.paneKey) return;
      if (this.resolvePaneKey()) {
        this.persistSessionRef();
        this.registerFlipRecord();
        this.publishPaneMeta();
        timerCx.notify();
      } else {
        this.schedulePaneKeyClaim(timerCx);
      }
    });
  }

  resolvePaneKey() {
    const v = this.view;
    const claims = paneClaimsMap();
    const isClaimAlive = (c) => {
      if (!c) return false;
      try {
        return typeof c.alive === "function" ? Boolean(c.alive()) : true;
      } catch {
        return false;
      }
    };
    const isSameGenClaimHeldByOther = (pid) => {
      const c = claims.get(pid);
      return Boolean(c && c.id !== v.instanceId && c.gen === MODULE_GEN && isClaimAlive(c));
    };
    const isAnyClaimHeldByOther = (pid) => {
      const c = claims.get(pid);
      return Boolean(c && c.id !== v.instanceId && isClaimAlive(c));
    };
    const claimPane = (pid) => {
      v.paneKey = pid;
      claims.set(pid, { id: v.instanceId, gen: MODULE_GEN, alive: () => !v.closed });
      return pid;
    };

    const all = panes();
    const liveIds = new Set(all.map((p) => p.pane));

    if (v.paneKey) {
      if (liveIds.has(v.paneKey)) return v.paneKey;
      if (claims.get(v.paneKey)?.id === v.instanceId) claims.delete(v.paneKey);
      v.paneKey = null;
    }

    for (const [pid, c] of claims.entries()) {
      if (!liveIds.has(pid) || !isClaimAlive(c)) claims.delete(pid);
    }

    if (v.viewProps.pane && liveIds.has(v.viewProps.pane)) {
      return claimPane(v.viewProps.pane);
    }

    const modPanes = all.filter((p) => p.mod === MOD_ID);
    if (modPanes.length === 0) return null;
    const modPaneIds = new Set(modPanes.map((p) => p.pane));

    const flips = shared(SHARED_FLIPS_KEY) || {};
    const sessMap = shared(SHARED_SESSIONS_KEY) || {};
    const metaMap = shared(SHARED_PANES_KEY) || {};

    const flipOwnerOfPane = (pid) => {
      for (const [tid, rec] of Object.entries(flips)) {
        if (rec && typeof rec === "object" && rec.paneId === pid) return tid;
      }
      return null;
    };

    const targetTermId = !v.viewProps.isSubagent ? v.viewProps.terminalId || "" : "";
    const targetSid = v.sessionId || v.viewProps.sessionId || null;

    if (targetTermId) {
      const flipRec = flips[targetTermId];
      if (
        flipRec &&
        typeof flipRec === "object" &&
        flipRec.paneId &&
        modPaneIds.has(flipRec.paneId) &&
        !isSameGenClaimHeldByOther(flipRec.paneId)
      ) {
        return claimPane(flipRec.paneId);
      }
    }

    if (targetSid) {
      for (const map of [metaMap, sessMap]) {
        for (const [pid, entry] of Object.entries(map)) {
          if (!entry || typeof entry !== "object" || entry.sessionId !== targetSid) continue;
          if (!modPaneIds.has(pid) || isSameGenClaimHeldByOther(pid)) continue;
          if (v.viewProps.isSubagent && flipOwnerOfPane(pid)) continue;
          if (targetTermId) {
            const owner = flipOwnerOfPane(pid);
            if (owner && owner !== targetTermId) continue;
          }
          return claimPane(pid);
        }
      }
    }

    const isOwnedByAnother = (pid) => {
      const flipOwner = flipOwnerOfPane(pid);
      if (v.viewProps.isSubagent && flipOwner) return true;
      if (targetTermId && flipOwner && flipOwner !== targetTermId) return true;
      const meta = metaMap[pid];
      const sess = sessMap[pid];
      if (targetSid) {
        if (meta?.sessionId && meta.sessionId !== targetSid) return true;
        if (sess?.sessionId && sess.sessionId !== targetSid) return true;
      }
      if (v.viewProps.isSubagent && meta?.isSubagent === false) return true;
      if (!v.viewProps.isSubagent && meta?.isSubagent === true) return true;
      return false;
    };

    const pickFrom = (candidates) => {
      if (candidates.length === 0) return null;
      const f = focused();
      const focusedMatch = f?.pane ? candidates.find((p) => p.pane === f.pane) : null;
      if (focusedMatch) return claimPane(focusedMatch.pane);
      if (candidates.length === 1) return claimPane(candidates[0].pane);
      return null;
    };

    const unclaimed = modPanes.filter(
      (p) => !isAnyClaimHeldByOther(p.pane) && !isOwnedByAnother(p.pane)
    );
    const picked = pickFrom(unclaimed);
    if (picked) return picked;

    const staleEligible = modPanes.filter(
      (p) => !isSameGenClaimHeldByOther(p.pane) && !isOwnedByAnother(p.pane)
    );
    return pickFrom(staleEligible);
  }

  resolvePaneSpace(paneKey = null) {
    const pid = paneKey || this.resolvePaneKey();
    if (pid) {
      const p = panes().find((x) => x.pane === pid);
      if (p?.space) return p.space;
      if (p?.tab) {
        for (const sp of spaces()) {
          if (sp.tabs?.some((tb) => tb.id === p.tab)) return sp.id;
        }
      }
    }
    const f = focused();
    if (f?.space) return f.space;
    return spaces().find((s) => s.active)?.id || "";
  }

  resolveSpaceName(spaceId) {
    if (!spaceId) return "";
    const match = spaces().find((s) => s.id === spaceId);
    return typeof match?.name === "string" ? match.name.trim() : "";
  }

  readPersistedSessionRef(paneId) {
    if (!paneId) return null;
    const map = shared(SHARED_SESSIONS_KEY);
    if (!map || typeof map !== "object") return null;
    const entry = map[paneId];
    return entry && typeof entry === "object" && entry.sessionId ? entry : null;
  }

  persistSessionRef() {
    const v = this.view;
    if (v.exiting) return;
    const key = this.resolvePaneKey();
    const sid = v.sessionId || v.timeline.meta.id;
    const liveIds = new Set(panes().map((p) => p.pane));
    const cur = shared(SHARED_SESSIONS_KEY);
    const next = {};
    let changed = false;

    if (cur && typeof cur === "object") {
      for (const [pid, entry] of Object.entries(cur)) {
        if (liveIds.has(pid)) next[pid] = entry;
        else changed = true;
      }
    }

    if (key && sid && liveIds.has(key)) {
      const entry = {
        sessionId: sid,
        harness: v.timeline.meta.harness || v.viewProps.harness || "",
        cwd: v.timeline.meta.cwd || v.viewProps.cwd || "",
        updatedAt: Date.now(),
      };
      const prev = next[key];
      if (!prev || prev.sessionId !== entry.sessionId || prev.harness !== entry.harness || prev.cwd !== entry.cwd) {
        next[key] = entry;
        changed = true;
      }
    }

    if (changed) setShared(SHARED_SESSIONS_KEY, next);
  }

  clearPersistedSessionRef(paneId) {
    if (!paneId) return;
    const cur = shared(SHARED_SESSIONS_KEY);
    if (!cur || typeof cur !== "object" || !(paneId in cur)) return;
    const next = { ...cur };
    delete next[paneId];
    setShared(SHARED_SESSIONS_KEY, next);
  }

  registerFlipRecord(paneIdOverride = null) {
    const v = this.view;
    if (v.exiting || v.viewProps.isSubagent) return;
    const termId = v.viewProps.terminalId || v.timeline.meta.terminalId || "";
    if (!termId) return;
    const paneKey = paneIdOverride || this.resolvePaneKey();
    if (!paneKey) return;

    const livePaneIds = new Set(panes().map((p) => p.pane));
    const liveTermIds = new Set(terminals().filter((t) => t.state === "live").map((t) => t.address));
    const cur = shared(SHARED_FLIPS_KEY);
    const next = {};
    let pruned = false;

    if (cur && typeof cur === "object") {
      for (const [tid, rec] of Object.entries(cur)) {
        if (!rec || typeof rec !== "object") {
          pruned = true;
          continue;
        }
        if (tid === termId || liveTermIds.has(tid) || (rec.paneId && livePaneIds.has(rec.paneId))) {
          next[tid] = rec;
        } else {
          pruned = true;
        }
      }
    }

    const prev = next[termId] && typeof next[termId] === "object" ? next[termId] : {};
    const entry = {
      terminalId: termId,
      paneId: paneKey,
      sessionId: v.sessionId || v.timeline.meta.id || prev.sessionId || null,
      harness: v.timeline.meta.harness || v.viewProps.harness || prev.harness || "pi",
      cwd: v.timeline.meta.cwd || v.viewProps.cwd || prev.cwd || "",
      mode: "agent",
      transition: null,
      updatedAt: Date.now(),
    };
    const unchanged =
      !pruned &&
      prev.paneId === entry.paneId &&
      prev.sessionId === entry.sessionId &&
      prev.harness === entry.harness &&
      prev.cwd === entry.cwd &&
      prev.mode === entry.mode &&
      prev.transition === entry.transition;
    if (unchanged) return;

    next[termId] = entry;
    setShared(SHARED_FLIPS_KEY, next);
    const pendingRaw = shared(SHARED_PENDING_CLOSES_KEY);
    if (pendingRaw && typeof pendingRaw === "object" && termId in pendingRaw) {
      const pending = { ...pendingRaw };
      delete pending[termId];
      setShared(SHARED_PENDING_CLOSES_KEY, pending);
    }
  }

  markFlipTransition(termId, transition) {
    if (!termId) return;
    const cur = shared(SHARED_FLIPS_KEY);
    if (!cur || typeof cur !== "object" || !(termId in cur)) return;
    const prev = cur[termId];
    if (!prev || typeof prev !== "object") return;
    if (prev.transition === transition) return;
    const next = { ...cur, [termId]: { ...prev, transition, updatedAt: Date.now() } };
    setShared(SHARED_FLIPS_KEY, next);
  }

  clearFlipRecord(termId) {
    if (!termId) return;
    const cur = shared(SHARED_FLIPS_KEY);
    if (!cur || typeof cur !== "object" || !(termId in cur)) return;
    const next = { ...cur };
    delete next[termId];
    setShared(SHARED_FLIPS_KEY, next);
  }

  publishPaneMeta() {
    const v = this.view;
    if (v.exiting) return;
    const allPanes = panes();
    const liveIds = new Set(allPanes.map((p) => p.pane));
    const key = v.paneKey && liveIds.has(v.paneKey) ? v.paneKey : this.resolvePaneKey();
    if (!key) return;
    const cur = shared(SHARED_PANES_KEY);
    const nextMap = {};
    let pruned = false;

    if (cur && typeof cur === "object") {
      for (const [pid, rec] of Object.entries(cur)) {
        if (liveIds.has(pid) || pid === key) nextMap[pid] = rec;
        else pruned = true;
      }
    }

    const meta = v.timeline.meta;
    const prev = nextMap[key];
    const gs = v.gitStatus;
    const gitStatusKey = gs
      ? [
          gs.branch, gs.conflicted, gs.stashed, gs.staged, gs.modified,
          gs.renamed, gs.deleted, gs.untracked, gs.ahead, gs.behind,
          gs.upToDate ? 1 : 0,
        ].join("|")
      : "";
    const entry = {
      pane: key,
      sessionId:
        v.sessionId ||
        meta.id ||
        ((v.connState === "connecting" || v.connPhase === "reconnecting") && !v.exiting
          ? prev?.sessionId || null
          : null),
      isSubagent: Boolean(v.viewProps.isSubagent || prev?.isSubagent),
      parent: meta.parent || v.viewProps.parent || prev?.parent || null,
      harness: meta.harness || v.viewProps.harness || "",
      model: formatModelLabel(meta.model),
      thinkingLevel: meta.thinkingLevel || null,
      cwd: meta.cwd || v.viewProps.cwd || "",
      branch: v.gitBranch || "",
      gitDirty: v.gitDirty,
      gitChangedCount: v.gitChangedCount,
      gitStatus: gs,
      gitStatusKey,
      status:
        v.connState !== "connected"
          ? v.connReconnecting
            ? "reconnecting"
            : v.connState
          : meta.status || "idle",
      sessionName: meta.sessionName || v.viewProps.name || null,
      updatedAt: Date.now(),
    };
    if (
      !pruned &&
      prev &&
      prev.sessionId === entry.sessionId &&
      prev.isSubagent === entry.isSubagent &&
      prev.parent === entry.parent &&
      prev.harness === entry.harness &&
      prev.cwd === entry.cwd &&
      prev.branch === entry.branch &&
      prev.gitDirty === entry.gitDirty &&
      prev.gitChangedCount === entry.gitChangedCount &&
      prev.gitStatusKey === entry.gitStatusKey &&
      prev.status === entry.status &&
      prev.sessionName === entry.sessionName &&
      prev.model === entry.model &&
      prev.thinkingLevel === entry.thinkingLevel
    ) {
      return;
    }
    nextMap[key] = entry;
    setShared(SHARED_PANES_KEY, nextMap);
  }

  async refreshGitStatus(cwd) {
    const v = this.view;
    const target = cwd || v.timeline.meta.cwd || v.viewProps.cwd;
    if (!target || checking()) return;
    if (this.gitRefreshInFlight) {
      this.gitRefreshQueuedCwd = target;
      return;
    }
    this.gitRefreshInFlight = true;
    try {
      const [statusRes, stashRes] = await Promise.all([
        exec(
          "git",
          ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "--branch"],
          { cwd: target, timeout: 5000 }
        ),
        exec(
          "git",
          ["--no-optional-locks", "stash", "list", "--format=%gd"],
          { cwd: target, timeout: 3000 }
        ).catch(() => ({ code: 1, stdout: "" })),
      ]);
      if (statusRes.code !== 0) {
        v.gitBranch = "";
        v.gitDirty = false;
        v.gitChangedCount = 0;
        v.gitStatus = null;
        v.gitCwdLoaded = target;
        this.publishPaneMeta();
        return;
      }
      const stashedCount =
        stashRes.code === 0 && stashRes.stdout
          ? stashRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0).length
          : 0;
      const parsed = parseGitStatusPorcelain(statusRes.stdout || "", stashedCount);
      v.gitBranch = parsed.branch;
      v.gitDirty = parsed.dirty;
      v.gitChangedCount = parsed.changedCount;
      v.gitStatus = parsed;
      v.gitCwdLoaded = target;
      this.publishPaneMeta();
    } catch {
      v.gitBranch = "";
      v.gitDirty = false;
      v.gitChangedCount = 0;
      v.gitStatus = null;
      this.publishPaneMeta();
    } finally {
      this.gitRefreshInFlight = false;
      const queued = this.gitRefreshQueuedCwd;
      if (queued && !v.closed) {
        this.gitRefreshQueuedCwd = null;
        void this.refreshGitStatus(queued);
      }
    }
  }

  async killDaemonSessionFast(sessionId, cx = null, timeoutMs = 2500) {
    if (!sessionId) return;
    const st = this.view.client?.daemonState;
    if (!st?.httpUrl || !st?.token) return;
    try {
      const fetchPromise = fetch(`${st.httpUrl}/sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${st.token}` },
      }).catch(() => {});
      if (cx?.timer?.after && timeoutMs > 0) {
        let timer = null;
        await Promise.race([
          fetchPromise.finally(() => {
            try {
              timer?.cancel?.();
            } catch {
              // Ignore already-completed timer.
            }
          }),
          new Promise((resolve) => {
            timer = cx.timer.after(timeoutMs, resolve);
          }),
        ]);
      } else {
        await fetchPromise;
      }
    } catch {
      // Best-effort cleanup on pane close.
    }
  }

  cleanupOnViewClose() {
    const v = this.view;
    const oldPaneKey = v.paneKey;
    const termId = v.viewProps.terminalId || v.timeline.meta.terminalId || "";
    const flips = shared(SHARED_FLIPS_KEY);
    const flipRec = termId && flips && typeof flips === "object" ? flips[termId] : null;
    const isTransition =
      v.exiting ||
      flipRec?.transition === "to-shell" ||
      flipRec?.transition === "exit" ||
      flipRec?.transition === "closing";

    const claims = oldPaneKey ? paneClaimsMap() : null;
    if (oldPaneKey && claims.get(oldPaneKey)?.id === v.instanceId) {
      claims.delete(oldPaneKey);
    }
    const heldByReplacement = Boolean(oldPaneKey && claims.has(oldPaneKey));

    // Deferred close reconciliation: View.close() fires before panes() removes the closed pane.
    if (
      !isTransition &&
      !heldByReplacement &&
      !v.viewProps.isSubagent &&
      oldPaneKey &&
      termId &&
      flipRec &&
      flipRec.paneId === oldPaneKey
    ) {
      const pendingRaw = shared(SHARED_PENDING_CLOSES_KEY);
      const pending = pendingRaw && typeof pendingRaw === "object" ? { ...pendingRaw } : {};
      pending[termId] = {
        terminalId: termId,
        paneId: oldPaneKey,
        sessionId: v.sessionId || flipRec.sessionId || null,
        mode: flipRec.mode || "agent",
        at: Date.now(),
      };
      setShared(SHARED_PENDING_CLOSES_KEY, pending);
    }

    if (oldPaneKey && !heldByReplacement) {
      const cur = shared(SHARED_PANES_KEY);
      if (cur && typeof cur === "object" && oldPaneKey in cur) {
        const next = { ...cur };
        delete next[oldPaneKey];
        setShared(SHARED_PANES_KEY, next);
      }
    }

    if (v.exiting && flipRec?.transition === "exit" && termId && !heldByReplacement) {
      this.clearFlipRecord(termId);
    }
  }
}
