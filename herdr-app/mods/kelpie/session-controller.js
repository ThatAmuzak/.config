import { checking, exec, home, notify, panes, run, setShared, shared, spaces, terminals } from "herdr";
import {
  collectCandidateFilePaths,
  collectUnresolvedMathItems,
  collectUnresolvedMediaPaths,
  folderDisplay,
  isMediaFilePath,
  resolvePath,
} from "./format.js";
import { normalizeApprovalMode } from "./overlays.js";
import {
  activeFallbackCwd,
  activeSpaceId,
  detectPlatform,
  SHARED_FLIPS_KEY,
  SHARED_PANES_KEY,
  SHARED_PENDING_CLOSES_KEY,
} from "./protocol.js";
import { extractSnapshotDraftState } from "./draft-sync.js";
import { resetScrollWindowState } from "./scroll-window.js";
import { applyEvent, applySnapshot } from "./timeline-state.js";

const MAX_HISTORY = 100;

const OPEN_TARGET_WIN_SCRIPT =
  'const {spawnSync}=require("child_process");' +
  'const target=process.argv[1];' +
  'const env={...process.env,KELPIE_OPEN_TARGET:target};' +
  'let r=spawnSync("pwsh",["-NoProfile","-NonInteractive","-Command","Start-Process -FilePath $env:KELPIE_OPEN_TARGET"],{env,windowsHide:true,encoding:"utf8"});' +
  'if(r.error&&r.error.code==="ENOENT"){r=spawnSync("powershell",["-NoProfile","-NonInteractive","-Command","Start-Process -FilePath $env:KELPIE_OPEN_TARGET"],{env,windowsHide:true,encoding:"utf8"});}' +
  'if(r.error){console.error(r.error.message);process.exit(1);}' +
  'if(r.stderr)process.stderr.write(r.stderr);' +
  'process.exit(r.status??0);';

const RESTORE_CLOSE_SCRIPT =
  'const {execFileSync}=require("child_process");' +
  'const [paneKey,shellPaneId,termId]=process.argv.slice(1);' +
  'const run=(cmd,args)=>{try{execFileSync("herdr-app",["do",cmd,JSON.stringify(args)],{stdio:"ignore",timeout:5000,windowsHide:true});return true}catch{return false}};' +
  'let closed=false;' +
  'const attempt=(n)=>{' +
  'if(run("pane.close",{pane:paneKey})){closed=true;' +
  'setTimeout(()=>{' +
  'if(shellPaneId)run("pane.focus",{pane:shellPaneId});' +
  'if(termId)run("terminal.send_key",{keys:"ctrl-l",terminal:termId});' +
  '},220);return;}' +
  'if(n<3){setTimeout(()=>attempt(n+1),120);return;}' +
  'process.exit(1);};' +
  'attempt(1);';

async function openExternalTarget(target) {
  const plat = detectPlatform();
  let res;
  if (plat === "windows") {
    res = await exec("node", ["-e", OPEN_TARGET_WIN_SCRIPT, target], { timeout: 5000 });
  } else if (plat === "macos") {
    res = await exec("open", [target], { timeout: 5000 });
  } else {
    res = await exec("xdg-open", [target], { timeout: 5000 });
  }
  if (res && res.code !== 0) {
    throw new Error((res.stderr || res.stdout || `exit ${res.code}`).trim());
  }
}

const SKIP_PANE_META_EVENTS = new Set([
  "text_delta",
  "thinking_delta",
  "tool_update",
  "usage_update",
  "queue_update",
]);

function resolveRemotePaneCloseAction(paneId, allSpaces, allPanes) {
  if (!paneId) return null;
  const paneList = Array.isArray(allPanes) ? allPanes : [];
  const targetPane = paneList.find((p) => p?.pane === paneId);
  if (!targetPane) return null;
  const tabId = targetPane.tab;
  const tabPaneCount = tabId ? paneList.filter((p) => p?.tab === tabId).length : 0;
  if (!tabId || tabPaneCount !== 1) {
    return { cmd: "pane.close", args: { pane: paneId } };
  }
  const spaceList = Array.isArray(allSpaces) ? allSpaces : [];
  const space = spaceList.find((s) => Array.isArray(s?.tabs) && s.tabs.some((tb) => tb?.id === tabId));
  if (space && space.tabs.length === 1) {
    return { cmd: "space.close", args: { id: space.id, confirmed: true } };
  }
  return { cmd: "tab.close", args: { id: tabId, confirmed: true } };
}

export class SessionController {
  constructor(view) {
    this.view = view;
    this.scannedMediaRev = new WeakMap();
    this.scannedFileRev = new WeakMap();
    this.scannedMathRev = new WeakMap();
    this.lastMathStyleKey = "";
  }

  resetViewCachesForSessionReset() {
    const v = this.view;
    v.collapsedCot.clear();
    v.expandedTools.clear();
    v.expandedSkills.clear();
    v.mediaMeta.clear();
    v.mediaPending.clear();
    v.fileExistsCache.clear();
    v.fileCheckPending.clear();
    v.mathCache.clear();
    v.mathPending.clear();
    v.rowCache = new WeakMap();
    v.fileExistsVersion += 1;
    v.mediaVersion += 1;
    v.mathVersion += 1;
    this.scannedMediaRev = new WeakMap();
    this.scannedFileRev = new WeakMap();
    this.scannedMathRev = new WeakMap();
    this.lastMathStyleKey = "";
    if (v.scrollSyncTimer) {
      try {
        v.scrollSyncTimer.cancel?.();
      } catch {
        // Ignore completed timer.
      }
      v.scrollSyncTimer = null;
    }
    if (v.scrollBottomTimer) {
      try {
        v.scrollBottomTimer.cancel?.();
      } catch {
        // Ignore completed timer.
      }
      v.scrollBottomTimer = null;
    }
    v.pointerInScrollbar = false;
    v.pointerInContent = false;
    v.lastRenderedSentinelIndex = 0;
    resetScrollWindowState(v.scrollWin, true);
    v.highlightedRowKey = null;
    v.autoFollow = true;
  }

  async attachSession(taskCx, isReconnect) {
    const v = this.view;
    if (!v.client?.connected || v.closed || v.exiting) return;
    if (v.attachInFlight) {
      v.attachQueuedReconnect = true;
      return;
    }
    v.attachInFlight = true;
    try {
      let paneKey = v.registry.resolvePaneKey();
      if (!paneKey && !v.sessionId && !v.viewProps.sessionId) {
        for (let attempt = 0; attempt < 10 && !paneKey && !v.closed && !v.exiting; attempt++) {
          await taskCx.sleep(80);
          paneKey = v.registry.resolvePaneKey();
        }
      }
      if (v.closed || v.exiting) return;

      const paneSpace = v.viewProps.space || v.registry.resolvePaneSpace(paneKey) || "";
      const paneSpaceName =
        v.viewProps.spaceName || (paneSpace ? v.registry.resolveSpaceName(paneSpace) : "") || "";

      let restoredFromShared = false;
      if (!v.sessionId && !v.viewProps.sessionId) {
        const persisted = paneKey ? v.registry.readPersistedSessionRef(paneKey) : null;
        if (persisted?.sessionId) {
          v.sessionId = persisted.sessionId;
          restoredFromShared = true;
        } else if (paneKey) {
          const metaMap = shared(SHARED_PANES_KEY);
          const metaEntry = metaMap && typeof metaMap === "object" ? metaMap[paneKey] : null;
          if (metaEntry?.sessionId && Boolean(metaEntry.isSubagent) === Boolean(v.viewProps.isSubagent)) {
            v.sessionId = metaEntry.sessionId;
            restoredFromShared = true;
          }
        }
        if (!v.sessionId && !v.viewProps.isSubagent && v.viewProps.terminalId) {
          const flips = shared(SHARED_FLIPS_KEY);
          const flipRec = flips && typeof flips === "object" ? flips[v.viewProps.terminalId] : null;
          const liveIds = new Set(panes().map((p) => p.pane));
          if (
            flipRec?.sessionId &&
            flipRec.paneId &&
            liveIds.has(flipRec.paneId) &&
            (!paneKey || flipRec.paneId === paneKey)
          ) {
            if (!paneKey) paneKey = flipRec.paneId;
            v.sessionId = flipRec.sessionId;
            restoredFromShared = true;
          }
        }
      }

      if (v.sessionId) {
        const sinceSeq = isReconnect && v.timeline.seq > 0 ? v.timeline.seq : null;
        const deltaOnly = Boolean(isReconnect && sinceSeq !== null && v.timeline.items.length > 0);
        let snapshot = null;
        try {
          snapshot = await v.client.request(
            "subscribe",
            { sessionId: v.sessionId, sinceSeq, ...(deltaOnly ? { deltaOnly: true } : {}) },
            { cx: taskCx }
          );
        } catch (subErr) {
          if (v.closed || v.exiting) return;
          const msg = String(subErr?.message ?? subErr);
          if (v.viewProps.fromRemote && msg.includes("Session not found:")) {
            this.closePaneAfterExternalClose(taskCx);
            return;
          }
          if ((restoredFromShared || v.viewProps.fromFlip) && msg.includes("Session not found:")) {
            if (paneKey) v.registry.clearPersistedSessionRef(paneKey);
            v.sessionId = null;
            v.supersededCleaned = true;
          } else {
            throw subErr;
          }
        }
        if (v.closed || v.exiting) return;
        if (snapshot) {
          if (restoredFromShared) v.initialPromptSent = true;
          applySnapshot(v.timeline, snapshot);
          const remoteDraftState = extractSnapshotDraftState(snapshot);
          v.composer.applyRemoteDraft(remoteDraftState, taskCx, {
            fromSnapshot: true,
            isReconnect: Boolean(isReconnect),
          });
          v.rebuildRows();
          this.scheduleMediaResolve(taskCx);
          this.scheduleFileExistsCheck(taskCx);
          this.scheduleMathResolve(taskCx);
          this.syncApprovalState();
          if (v.autoFollow) v.scrollToBottom(taskCx);
          v.registry.persistSessionRef();
          v.registry.publishPaneMeta();
          // Propagate Herdr space & human-readable spaceName onto attached sessions that lack them.
          if (paneSpace && v.sessionId) {
            const missingSpace = !v.timeline.meta.space;
            const missingSpaceName =
              v.timeline.meta.space === paneSpace && !v.timeline.meta.spaceName && Boolean(paneSpaceName);
            if (missingSpace || missingSpaceName) {
              const targetSpace = v.timeline.meta.space || paneSpace;
              const spacePayload = { sessionId: v.sessionId, space: targetSpace };
              if (paneSpaceName) spacePayload.spaceName = paneSpaceName;
              void v.client
                .request("set_space", spacePayload, { cx: taskCx, timeoutMs: 4000 })
                .catch(() => {});
            }
          }
          if (v.timeline.meta.cwd && v.timeline.meta.cwd !== v.gitCwdLoaded) {
            void v.registry.refreshGitStatus(v.timeline.meta.cwd).then(() => {
              if (!v.closed) taskCx.notify();
            });
          }
        }
      }

      if (!v.sessionId && !v.closed && !v.exiting) {
        if (v.viewProps.fromFlip && !v.supersededCleaned && v.viewProps.terminalId) {
          v.supersededCleaned = true;
          const flips = shared(SHARED_FLIPS_KEY);
          const prevRec = flips && typeof flips === "object" ? flips[v.viewProps.terminalId] : null;
          const liveIds = new Set(panes().map((p) => p.pane));
          const isSameOrLivePane =
            Boolean(prevRec?.paneId) && (prevRec.paneId === paneKey || liveIds.has(prevRec.paneId));
          if (prevRec?.sessionId && !isSameOrLivePane) {
            try {
              await v.client.request(
                "close_session",
                { sessionId: prevRec.sessionId },
                { cx: taskCx, timeoutMs: 4000 }
              );
            } catch {
              // Superseded session may already be gone.
            }
          }
        }
        if (v.closed || v.exiting) return;

        const cwd = v.viewProps.cwd || activeFallbackCwd();
        const opts = {
          harness: v.viewProps.harness || "pi",
          cwd,
        };
        if (paneSpace) opts.space = paneSpace;
        if (paneSpaceName) opts.spaceName = paneSpaceName;
        if (paneKey) opts.paneId = paneKey;
        if (v.viewProps.model) opts.model = v.viewProps.model;
        if (v.viewProps.provider) opts.provider = v.viewProps.provider;
        if (v.viewProps.thinkingLevel) opts.thinkingLevel = v.viewProps.thinkingLevel;
        if (v.viewProps.effort) opts.effort = v.viewProps.effort;
        if (v.viewProps.name) opts.name = v.viewProps.name;
        if (v.viewProps.terminalId) opts.terminalId = v.viewProps.terminalId;
        if (v.viewProps.noSession !== undefined) opts.noSession = Boolean(v.viewProps.noSession);
        if (typeof v.viewProps.skipPermissions === "boolean") opts.skipPermissions = v.viewProps.skipPermissions;
        if (v.viewProps.continue === true) opts.continue = true;
        if (v.viewProps.resume !== undefined) opts.resume = v.viewProps.resume;
        if (v.viewProps.conversationId) opts.conversationId = v.viewProps.conversationId;
        if (v.viewProps.sessionPath) opts.sessionPath = v.viewProps.sessionPath;

        v.timeline.meta.harness = opts.harness;
        v.timeline.meta.cwd = cwd;
        v.timeline.meta.status = "starting";
        v.registry.registerFlipRecord(paneKey);
        v.registry.publishPaneMeta();
        taskCx.notify();

        const res = await v.client.request("create_session", { options: opts, subscribe: true }, { cx: taskCx });
        const createdId = res?.session?.id || res?.snapshot?.session?.id || null;
        if (v.closed || v.exiting) {
          if (v.exiting && createdId) void v.registry.killDaemonSessionFast(createdId, taskCx, 2500);
          return;
        }
        v.sessionId = createdId;
        if (res?.snapshot) {
          applySnapshot(v.timeline, res.snapshot);
        } else if (res?.session) {
          applySnapshot(v.timeline, { session: res.session, timeline: [], seq: res.session.seq || 0 });
        }
        v.rebuildRows();
        v.registry.persistSessionRef();
        v.registry.registerFlipRecord(paneKey);
        v.registry.publishPaneMeta();
        void v.registry.refreshGitStatus(v.timeline.meta.cwd || cwd).then(() => {
          if (!v.closed) taskCx.notify();
        });
      } else if (!v.closed && !v.exiting) {
        v.registry.registerFlipRecord(paneKey);
      }

      if (v.viewProps.openResumePicker === true && !v.resumePickerOpened && v.sessionId) {
        v.resumePickerOpened = true;
        v.pickers.openResumePicker(taskCx);
      }

      if (v.viewProps.initialPrompt && !v.initialPromptSent && v.sessionId) {
        v.initialPromptSent = true;
        await v.client.request(
          "prompt",
          { sessionId: v.sessionId, text: String(v.viewProps.initialPrompt) },
          { cx: taskCx }
        );
      }
      taskCx.notify();
    } catch (err) {
      if (v.closed || v.exiting) return;
      v.timeline.items.push({
        id: `local-err-${Date.now()}`,
        role: "error",
        text: String(err?.message ?? err),
        ts: Date.now(),
      });
      v.timeline.meta.status = "error";
      v.rebuildRows();
      v.registry.publishPaneMeta();
      taskCx.notify();
    } finally {
      v.attachInFlight = false;
      if (v.attachQueuedReconnect && !v.closed && !v.exiting && v.client?.connected) {
        v.attachQueuedReconnect = false;
        void this.attachSession(taskCx, true);
      }
    }
  }

  handleDraftUpdated(msg, cx) {
    const v = this.view;
    if (v.closed || !msg) return;
    if (v.sessionId && msg.sessionId && msg.sessionId !== v.sessionId) return;
    v.composer.applyRemoteDraft(msg, cx, { fromSnapshot: false });
  }

  handleDaemonEvent(event, cx) {
    const v = this.view;
    if (v.closed) return;
    if (v.sessionId && event.sessionId && event.sessionId !== v.sessionId) return;
    const res = applyEvent(v.timeline, event);
    if (!res.changed) return;

    if (event.type === "session_closed" && !v.exiting) {
      this.closePaneAfterExternalClose(cx);
      return;
    }

    if (res.sessionReset) {
      this.resetViewCachesForSessionReset();
      if ((v.input?.value?.() ?? "").length > 0 || v.lastSyncedDraftText) {
        v.composer.invalidatePendingDraftSync();
        v.composer.setProgrammaticValue("", 0);
        v.lastSyncedDraftText = "";
        v.lastLocalEditAt = 0;
      }
    }

    v.rebuildRows();

    const shouldProbePaths =
      res.sessionReset ||
      event.type === "session_ready" ||
      event.type === "message_end" ||
      event.type === "tool_done" ||
      event.type === "user_message";
    if (shouldProbePaths) {
      this.scheduleMediaResolve(cx);
      this.scheduleFileExistsCheck(cx);
      this.scheduleMathResolve(cx);
    }

    this.syncApprovalState();
    if (v.autoFollow) v.scrollToBottom();
    if (!SKIP_PANE_META_EVENTS.has(event.type)) {
      v.registry.publishPaneMeta();
    }

    if (res.turnCompleted) {
      void v.registry.refreshGitStatus(v.timeline.meta.cwd).then(() => {
        if (!v.closed) cx.notify();
      });
    }
    cx.notify();
  }

  scheduleMediaResolve(cx) {
    const v = this.view;
    if (checking() || v.closed || !cx || !v.client?.connected) return;
    if (v.mediaResolveInFlight) {
      v.mediaResolveQueued = true;
      return;
    }
    const cwd = v.timeline.meta.cwd || v.viewProps.cwd || "";
    const itemsToScan = [];
    for (let i = 0; i < v.timeline.items.length; i++) {
      const item = v.timeline.items[i];
      if (!item) continue;
      if (Number.isInteger(item._rev) && this.scannedMediaRev.get(item) === item._rev) continue;
      itemsToScan.push(item);
      if (Number.isInteger(item._rev)) this.scannedMediaRev.set(item, item._rev);
    }
    if (itemsToScan.length === 0) return;
    const unresolved = collectUnresolvedMediaPaths(
      itemsToScan,
      cwd,
      home(),
      v.mediaMeta
    ).filter((p) => !v.mediaPending.has(p.toLowerCase()));
    if (unresolved.length === 0) return;

    const batch = unresolved.slice(0, 32);
    for (const p of batch) v.mediaPending.add(p.toLowerCase());
    v.mediaResolveInFlight = true;

    cx.spawn(async (taskCx) => {
      let resolvedItems = null;
      try {
        if (v.client?.connected) {
          const res = await v.client.request("resolve_media", { paths: batch, cwd }, { cx: taskCx });
          if (res && typeof res.items === "object") resolvedItems = res.items;
        }
      } catch (err) {
        console.warn("kelpie resolve_media failed:", err?.message ?? err);
      } finally {
        let changed = false;
        for (const p of batch) {
          const key = p.toLowerCase();
          v.mediaPending.delete(key);
          const entry =
            resolvedItems && Object.prototype.hasOwnProperty.call(resolvedItems, p)
              ? resolvedItems[p]
              : null;
          v.mediaMeta.set(key, entry || null);
          if (entry && entry.exists !== false) changed = true;
        }
        v.mediaResolveInFlight = false;
        if (changed && !v.closed) {
          v.mediaVersion += 1;
          const atBottom = v.isViewportAtBottom();
          v.rebuildRows();
          if (atBottom) {
            v.autoFollow = true;
            v.scrollToBottom(taskCx);
          }
          taskCx.notify();
        }
        if (v.mediaResolveQueued && !v.closed) {
          v.mediaResolveQueued = false;
          this.scheduleMediaResolve(taskCx);
        }
      }
    });
  }

  scheduleFileExistsCheck(cx) {
    const v = this.view;
    if (checking() || v.closed || !cx || !v.client?.connected) return;
    if (v.fileCheckInFlight) {
      v.fileCheckQueued = true;
      return;
    }
    const cwd = v.timeline.meta.cwd || v.viewProps.cwd || "";
    const itemsToScan = [];
    for (let i = 0; i < v.timeline.items.length; i++) {
      const item = v.timeline.items[i];
      if (!item) continue;
      if (Number.isInteger(item._rev) && this.scannedFileRev.get(item) === item._rev) continue;
      itemsToScan.push(item);
      if (Number.isInteger(item._rev)) this.scannedFileRev.set(item, item._rev);
    }
    if (itemsToScan.length === 0) return;
    const unresolved = collectCandidateFilePaths(
      itemsToScan,
      cwd,
      home(),
      v.fileExistsCache
    ).filter((p) => !v.fileCheckPending.has(p.toLowerCase()));
    if (unresolved.length === 0) return;

    const batch = unresolved.slice(0, 64);
    for (const p of batch) v.fileCheckPending.add(p.toLowerCase());
    v.fileCheckInFlight = true;

    cx.spawn(async (taskCx) => {
      let stats = null;
      try {
        if (v.client?.connected) {
          const res = await v.client.request("stat_files", { paths: batch, cwd }, { cx: taskCx, timeoutMs: 5000 });
          if (res && typeof res.results === "object") stats = res.results;
        }
      } catch (err) {
        const msg = String(err?.message ?? err);
        console.warn("kelpie stat_files failed:", msg);
        if (msg.includes("Unknown message type") && !this.staleDaemonWarned) {
          this.staleDaemonWarned = true;
          notify({
            title: "Agent daemon out of date",
            body: "Restart agent-daemon when idle to enable file links and latest fixes.",
            level: "warning",
            timeout: 4500,
          });
        }
      } finally {
        let changed = false;
        for (const p of batch) {
          const key = p.toLowerCase();
          v.fileCheckPending.delete(key);
          if (!stats) continue;
          const entry = Object.prototype.hasOwnProperty.call(stats, p)
            ? stats[p]
            : { exists: false, isFile: false };
          v.fileExistsCache.set(key, entry);
          if (entry && entry.isFile === true) changed = true;
        }
        v.fileCheckInFlight = false;
        if (changed && !v.closed) {
          v.fileExistsVersion += 1;
          const atBottom = v.isViewportAtBottom();
          v.rebuildRows();
          if (atBottom) {
            v.autoFollow = true;
            v.scrollToBottom(taskCx);
          }
          taskCx.notify();
        }
        if (v.fileCheckQueued && !v.closed) {
          v.fileCheckQueued = false;
          this.scheduleFileExistsCheck(taskCx);
        }
      }
    });
  }

  scheduleMathResolve(cx) {
    const v = this.view;
    if (checking() || v.closed || !cx || !v.client?.connected) return;
    if (v.mathResolveInFlight) {
      v.mathResolveQueued = true;
      return;
    }
    const { color, fontSize } = v.currentMathStyle();
    const styleKey = `${color}|${fontSize}`;
    if (styleKey !== this.lastMathStyleKey) {
      this.lastMathStyleKey = styleKey;
      this.scannedMathRev = new WeakMap();
    }
    const itemsToScan = [];
    for (let i = 0; i < v.timeline.items.length; i++) {
      const item = v.timeline.items[i];
      if (!item) continue;
      if (Number.isInteger(item._rev) && this.scannedMathRev.get(item) === item._rev) continue;
      itemsToScan.push(item);
      if (Number.isInteger(item._rev)) this.scannedMathRev.set(item, item._rev);
    }
    if (itemsToScan.length === 0) return;
    const unresolved = collectUnresolvedMathItems(itemsToScan, {
      color,
      fontSize,
      mathCache: v.mathCache,
      expandedSkills: v.expandedSkills,
      sessionStreaming: Boolean(v.timeline.meta?.streaming) && v.connState === "connected",
    }).filter((entry) => !v.mathPending.has(entry.key));
    if (unresolved.length === 0) return;

    const batch = unresolved.slice(0, 32);
    for (const entry of batch) v.mathPending.add(entry.key);
    v.mathResolveInFlight = true;

    cx.spawn(async (taskCx) => {
      let resolvedItems = null;
      try {
        if (v.client?.connected) {
          const res = await v.client.request(
            "render_math",
            { items: batch },
            { cx: taskCx, timeoutMs: 10000 }
          );
          if (res && typeof res.items === "object") resolvedItems = res.items;
        }
      } catch (err) {
        const msg = String(err?.message ?? err);
        console.warn("kelpie render_math failed:", msg);
      } finally {
        let changed = false;
        for (const entry of batch) {
          v.mathPending.delete(entry.key);
          if (!resolvedItems) continue;
          const result = Object.prototype.hasOwnProperty.call(resolvedItems, entry.key)
            ? resolvedItems[entry.key]
            : null;
          if (!result) continue;
          v.mathCache.set(entry.key, result);
          changed = true;
        }
        v.mathResolveInFlight = false;
        if (changed && !v.closed) {
          v.mathVersion += 1;
          const atBottom = v.isViewportAtBottom();
          v.rebuildRows();
          if (atBottom) {
            v.autoFollow = true;
            v.scrollToBottom(taskCx);
          }
          taskCx.notify();
        }
        if (v.mathResolveQueued && !v.closed) {
          v.mathResolveQueued = false;
          this.scheduleMathResolve(taskCx);
        }
      }
    });
  }

  openFileInAutoFiles(filePath, cx) {
    const v = this.view;
    const cwd = v.timeline.meta.cwd || v.viewProps.cwd || activeFallbackCwd();
    const absPath = resolvePath(filePath, cwd, home());
    if (!absPath) return;

    cx.spawn(async (taskCx) => {
      const cacheKey = absPath.toLowerCase();
      let entry = v.fileExistsCache.get(cacheKey);
      let statFailed = false;
      if (!entry && v.client?.connected) {
        try {
          const res = await v.client.request(
            "stat_files",
            { paths: [absPath], cwd },
            { cx: taskCx, timeoutMs: 3000 }
          );
          if (res?.results && Object.prototype.hasOwnProperty.call(res.results, absPath)) {
            entry = res.results[absPath];
            v.fileExistsCache.set(cacheKey, entry);
          }
        } catch {
          entry = null;
          statFailed = true;
        }
      }
      if (!statFailed && (!entry || !entry.exists || !entry.isFile)) {
        notify({ title: "File not found", body: folderDisplay(absPath, home()), level: "warning", timeout: 2200 });
        return;
      }

      if (isMediaFilePath(absPath)) {
        try {
          const target = detectPlatform() === "windows" ? absPath.replace(/\//g, "\\") : absPath;
          await openExternalTarget(target);
          notify({ title: "Opening externally", body: folderDisplay(absPath, home()), level: "info", timeout: 1800 });
        } catch (err) {
          notify({ title: "Failed to open media file", body: String(err?.message ?? err), level: "error", timeout: 3000 });
        }
        return;
      }

      if (!v.client?.connected) {
        v.client?.retryNow?.(taskCx);
        notify({ title: "Not connected", body: "Agent daemon is disconnected; reconnecting…", level: "warning", timeout: 2200 });
        return;
      }
      try {
        await v.client.request(
          "open_file",
          {
            path: absPath,
            cwd,
            terminalId: v.viewProps.terminalId || v.timeline.meta.terminalId || "",
            sessionId: v.sessionId || v.timeline.meta.id || "",
            spaceId: activeSpaceId(),
            explicit: true,
          },
          { cx: taskCx }
        );
        notify({ title: "Opening in Neovim", body: folderDisplay(absPath, home()), level: "info", timeout: 1800 });
      } catch (err) {
        notify({ title: "Failed to open file", body: String(err?.message ?? err), level: "error", timeout: 3000 });
      }
    });
  }

  handleMarkdownLinkClick(url, cx) {
    const raw = String(url || "").trim();
    if (!raw) return;
    if (raw.startsWith("herdr-file://")) {
      let decoded = raw.slice("herdr-file://".length);
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        // Keep raw if malformed.
      }
      if (decoded) this.openFileInAutoFiles(decoded, cx);
      return;
    }
    if (/^file:\/\//i.test(raw)) {
      let decoded = raw.replace(/^file:\/\/\/?/i, "");
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        // Keep raw if malformed.
      }
      if (decoded) this.openFileInAutoFiles(decoded, cx);
      return;
    }
    if (/^https?:\/\//i.test(raw)) {
      void openExternalTarget(raw).catch(() => {});
    }
  }

  activeApproval() {
    const list = this.view.timeline.meta.pendingRequests;
    return Array.isArray(list) && list.length > 0 ? list[0] : null;
  }

  syncApprovalState() {
    const v = this.view;
    const req = this.activeApproval();
    const nextId = req?.requestId || null;
    if (nextId === v.approvalRequestId) return;

    const hadPrev = Boolean(v.approvalRequestId);
    v.approvalRequestId = nextId;
    v.approvalSelectedIndex = 0;
    v.approvalSubmitting = false;

    if (!req) {
      v.approvalFocused = false;
      v.approvalInput?.set_value("");
      v.approvalEditor?.set_value("");
      if (hadPrev && !v.picker) v.input?.focus();
      return;
    }

    const mode = normalizeApprovalMode(req);
    const prefill = typeof req.prefill === "string" ? req.prefill : "";
    if (mode === "editor") {
      v.approvalEditor.set_value(prefill);
      v.approvalFocused = true;
      v.approvalEditor.focus();
    } else if (mode === "input") {
      v.approvalInput.set_value(prefill);
      v.approvalFocused = true;
      v.approvalInput.focus();
    } else {
      v.approvalFocused = true;
      if (!v.picker) v.handle.focus();
    }
  }

  submitApprovalOption(opt, cx) {
    const v = this.view;
    const req = this.activeApproval();
    if (!req || !v.sessionId || !v.client?.connected || v.approvalSubmitting) return;
    v.approvalSubmitting = true;
    const sid = v.sessionId;
    cx.spawn(async (taskCx) => {
      try {
        const payload = { sessionId: sid, requestId: req.requestId };
        if (req.method === "confirm") {
          payload.confirmed = Boolean(opt.confirmed);
        } else if (req.method === "request_permission") {
          if (opt.optionId) payload.optionId = opt.optionId;
          else if (typeof opt.confirmed === "boolean") payload.confirmed = opt.confirmed;
          else payload.value = opt.value ?? opt.label;
        } else if (req.method === "elicitation") {
          payload.action = "accept";
          payload.content = opt.fieldName ? { [opt.fieldName]: opt.value } : { value: opt.value };
        } else {
          payload.value = opt.value ?? opt.label;
        }
        await v.client.request("respond_request", payload, { cx: taskCx });
      } catch (err) {
        notify({ title: "Response failed", body: String(err?.message ?? err), level: "error", timeout: 2500 });
      } finally {
        v.approvalSubmitting = false;
        if (!v.closed) taskCx.notify();
      }
    });
  }

  submitApprovalText(cx) {
    const v = this.view;
    const req = this.activeApproval();
    if (!req || !v.sessionId || !v.client?.connected || v.approvalSubmitting) return;
    const mode = normalizeApprovalMode(req);
    const val = mode === "editor" ? v.approvalEditor.value() : v.approvalInput.value();
    v.approvalSubmitting = true;
    const sid = v.sessionId;
    cx.spawn(async (taskCx) => {
      try {
        const payload = { sessionId: sid, requestId: req.requestId };
        if (req.method === "elicitation") {
          payload.action = "accept";
          const props = req.requestedSchema?.properties;
          const propKeys = props && typeof props === "object" ? Object.keys(props) : [];
          payload.content = propKeys.length === 1 ? { [propKeys[0]]: val } : { value: val };
        } else {
          payload.value = val;
        }
        await v.client.request("respond_request", payload, { cx: taskCx });
      } catch (err) {
        notify({ title: "Response failed", body: String(err?.message ?? err), level: "error", timeout: 2500 });
      } finally {
        v.approvalSubmitting = false;
        if (!v.closed) taskCx.notify();
      }
    });
  }

  cancelApproval(cx) {
    const v = this.view;
    const req = this.activeApproval();
    if (!req || !v.sessionId || !v.client?.connected || v.approvalSubmitting) return;
    v.approvalSubmitting = true;
    const sid = v.sessionId;
    cx.spawn(async (taskCx) => {
      try {
        await v.client.request(
          "respond_request",
          { sessionId: sid, requestId: req.requestId, cancelled: true, action: "cancel" },
          { cx: taskCx }
        );
      } catch (err) {
        notify({ title: "Cancel failed", body: String(err?.message ?? err), level: "error", timeout: 2500 });
      } finally {
        v.approvalSubmitting = false;
        if (!v.closed) taskCx.notify();
      }
    });
  }

  cycleThinkingEffort(cx) {
    const v = this.view;
    if (!v.sessionId || !v.client?.connected) return;
    const levels = v.timeline.meta.availableThinkingLevels || [];
    if (levels.length === 0) {
      notify({
        title: "Effort unavailable",
        body: "This model or session does not expose thinking levels.",
        level: "info",
        timeout: 1800,
      });
      return;
    }
    const sid = v.sessionId;
    cx.spawn(async (taskCx) => {
      try {
        const res = await v.client.request("cycle_thinking_level", { sessionId: sid }, { cx: taskCx });
        if (res?.level) {
          v.timeline.meta.thinkingLevel = res.level;
          v.registry.publishPaneMeta();
        }
      } catch (err) {
        notify({ title: "Effort cycle failed", body: String(err?.message ?? err), level: "error", timeout: 2500 });
      }
      if (!v.closed) taskCx.notify();
    });
  }

  abortTurn(cx) {
    const v = this.view;
    if (!v.sessionId || !v.client?.connected) return;
    const sid = v.sessionId;
    cx.spawn(async (taskCx) => {
      try {
        await v.client.request("abort", { sessionId: sid }, { cx: taskCx });
      } catch (err) {
        notify({ title: "Interrupt failed", body: String(err?.message ?? err), level: "error", timeout: 2500 });
      }
      if (!v.closed) taskCx.notify();
    });
  }

  submitFromComposer(asFollowUp, cx) {
    const v = this.view;
    const now = Date.now();
    if (v.sending || now - v.lastSendAt < 80 || now - v.lastPickerConfirmAt < 150) return;
    const text = v.input.value().replace(/\r\n/g, "\n").trim();
    const attachments = v.pendingAttachments.length > 0 ? [...v.pendingAttachments] : [];
    if (!text && attachments.length === 0) return;

    const searchCmdMatch = attachments.length === 0 ? /^\/search(?:\s+([\s\S]*))?$/i.exec(text) : null;
    if (searchCmdMatch) {
      this.handleBuiltinCommand("search", cx, (searchCmdMatch[1] || "").trim());
      return;
    }

    const builtinMatch =
      attachments.length === 0
        ? /^\/(usage|status|tree|models|model|resume|new|clear|exit|quit|copy)$/i.exec(text)
        : null;
    if (builtinMatch) {
      this.handleBuiltinCommand(builtinMatch[1], cx);
      return;
    }

    if (!v.client?.connected) {
      v.client?.retryNow?.(cx);
      notify({ title: "Not connected", body: "Reconnecting to agent daemon…", level: "warning", timeout: 2500 });
      return;
    }
    if (!v.sessionId) {
      notify({ title: "Not connected", body: "Agent session is not ready yet.", level: "warning", timeout: 2500 });
      return;
    }

    v.sending = true;
    v.lastSendAt = now;
    v.composer.clearCtrlCHint();
    v.composer.invalidatePendingDraftSync();
    v.lastSyncedDraftText = "";
    v.lastLocalEditAt = 0;
    v.pendingAttachments = [];
    v.composer.setProgrammaticValue("", 0);
    if (text) {
      v.promptHistory.push(text);
      if (v.promptHistory.length > MAX_HISTORY) v.promptHistory.shift();
    }
    v.historyIndex = -1;
    v.historyDraft = "";
    v.autoFollow = true;
    cx.notify();

    const sid = v.sessionId;
    const caps = v.timeline.meta.capabilities || {};
    const streaming = v.timeline.meta.streaming;

    cx.spawn(async (taskCx) => {
      try {
        const basePayload = {
          sessionId: sid,
          text,
          clientId: v.clientId,
          ...(attachments.length > 0 ? { attachments } : {}),
        };
        if (streaming && asFollowUp && caps.supportsFollowUp) {
          await v.client.request("follow_up", basePayload, { cx: taskCx });
        } else if (streaming && !asFollowUp && caps.supportsSteer) {
          await v.client.request("steer", basePayload, { cx: taskCx });
        } else if (streaming) {
          await v.client.request("message", { ...basePayload, deliverAs: "followUp" }, { cx: taskCx });
        } else {
          await v.client.request("prompt", basePayload, { cx: taskCx });
        }
        if (v.autoFollow && !v.closed) v.scrollToBottom(taskCx);
      } catch (err) {
        if (!v.closed) {
          v.timeline.items.push({
            id: `send-err-${Date.now()}`,
            role: "error",
            text: String(err?.message ?? err),
            ts: Date.now(),
          });
          v.rebuildRows();
        }
      } finally {
        v.sending = false;
        if (!v.closed) taskCx.notify();
      }
    });
  }

  handleBuiltinCommand(name, cx, arg = "") {
    const v = this.view;
    const cmd = String(name || "").toLowerCase();
    const clearLocalSlashInput = () => {
      const hadSynced = Boolean(v.lastSyncedDraftText);
      v.composer.invalidatePendingDraftSync();
      v.composer.setProgrammaticValue("", 0);
      v.lastLocalEditAt = 0;
      if (hadSynced) {
        v.composer.flushDraftSync(cx);
      }
    };
    if (cmd === "usage" || cmd === "status") {
      clearLocalSlashInput();
      v.picker = null;
      v.openUsagePanel(cx);
      return true;
    }
    if (cmd === "search") {
      clearLocalSlashInput();
      v.picker = null;
      v.pickers.openSearchPicker(cx, arg);
      return true;
    }
    if (cmd === "tree") {
      clearLocalSlashInput();
      v.picker = null;
      v.pickers.openTreePicker(cx);
      return true;
    }
    if (cmd === "models" || cmd === "model") {
      clearLocalSlashInput();
      v.picker = null;
      v.pickers.openModelSwitchPicker(cx);
      return true;
    }
    if (cmd === "copy") {
      clearLocalSlashInput();
      v.picker = null;
      v.copyLastAssistantMessage(cx);
      v.input.focus();
      cx.notify();
      return true;
    }
    if (cmd === "resume") {
      clearLocalSlashInput();
      v.picker = null;
      v.pickers.openResumePicker(cx);
      return true;
    }
    if (cmd === "clear" || cmd === "new") {
      v.composer.invalidatePendingDraftSync();
      v.lastSyncedDraftText = "";
      v.lastLocalEditAt = 0;
      v.composer.setProgrammaticValue("", 0);
      v.picker = null;
      v.usagePanel = null;
      if (v.sessionId && v.client?.connected) {
        const sid = v.sessionId;
        cx.spawn(async (taskCx) => {
          try {
            await v.client.request(
              "new_session",
              { sessionId: sid, clientId: v.clientId },
              { cx: taskCx }
            );
          } catch (err) {
            notify({ title: "New chat failed", body: String(err?.message ?? err), level: "error", timeout: 2500 });
          }
          if (!v.closed) {
            v.input.focus();
            taskCx.notify();
          }
        });
      } else {
        v.input.focus();
        cx.notify();
      }
      return true;
    }
    if (cmd === "exit" || cmd === "quit") {
      if (v.exitInFlight) return true;
      v.exitInFlight = true;
      v.composer.setValue("", 0, true);
      v.picker = null;
      v.usagePanel = null;
      const sid = v.sessionId || v.timeline.meta.id || null;
      const paneKey = v.registry.resolvePaneKey();
      const termId = v.viewProps.terminalId || v.timeline.meta.terminalId || "";
      v.exiting = true;

      // Mark the flip transition and clear pane/session refs BEFORE close_session
      // so auto-agents does not mistake a local exit for an external close and kill the parked shell.
      if (termId) {
        v.registry.markFlipTransition(termId, "exit");
        const pendingRaw = shared(SHARED_PENDING_CLOSES_KEY);
        if (pendingRaw && typeof pendingRaw === "object" && termId in pendingRaw) {
          const nextPending = { ...pendingRaw };
          delete nextPending[termId];
          setShared(SHARED_PENDING_CLOSES_KEY, nextPending);
        }
      }
      if (paneKey) {
        v.registry.clearPersistedSessionRef(paneKey);
        const panesRaw = shared(SHARED_PANES_KEY);
        if (panesRaw && typeof panesRaw === "object" && paneKey in panesRaw) {
          const nextPanes = { ...panesRaw };
          delete nextPanes[paneKey];
          setShared(SHARED_PANES_KEY, nextPanes);
        }
      }

      cx.spawn(async (taskCx) => {
        try {
          if (sid) {
            let closedViaWs = false;
            if (v.client?.connected) {
              try {
                await v.client.request("close_session", { sessionId: sid }, { cx: taskCx, timeoutMs: 5000 });
                closedViaWs = true;
              } catch (err) {
                const msg = String(err?.message ?? err);
                if (!msg.includes("Session not found:")) {
                  notify({ title: "Exit warning", body: msg, level: "warning", timeout: 2500 });
                }
              }
            }
            if (!closedViaWs) {
              await v.registry.killDaemonSessionFast(sid, taskCx, 2500);
            }
          }

          v.sessionId = null;

          const termAlive = Boolean(termId && terminals().some((t) => t.address === termId && t.state === "live"));
          if (termAlive && paneKey) {
            const shellPaneId = await this.#restoreParkedShellPane(taskCx, paneKey, termId);
            if (shellPaneId) {
              let restoreOk = false;
              try {
                const restoreRes = await exec(
                  "node",
                  ["-e", RESTORE_CLOSE_SCRIPT, paneKey, shellPaneId, termId],
                  { timeout: 6000 }
                );
                restoreOk = restoreRes?.code === 0;
              } catch {
                restoreOk = false;
              }
              if (!restoreOk || (!v.closed && panes().some((p) => p.pane === paneKey))) {
                run("pane.close", { pane: paneKey });
                run("pane.focus", { pane: shellPaneId });
              }
              if (termId) v.registry.clearFlipRecord(termId);
              return;
            }
            if (termId) v.registry.clearFlipRecord(termId);
            run("pane.close", { pane: paneKey });
            notify({
              title: "Session closed",
              body: "Agent session ended; shell could not be restored inline.",
              level: "warning",
              timeout: 2500,
            });
            return;
          }

          if (termId) v.registry.clearFlipRecord(termId);
          if (paneKey) {
            run("pane.close", { pane: paneKey });
            return;
          }

          if (termAlive && !panes().some((p) => p.terminal === termId)) {
            run("terminal.keep", { terminal: termId });
          }
          v.exiting = false;
          notify({ title: "Session closed", body: "Agent session ended.", level: "info", timeout: 2000 });
          if (!v.closed) taskCx.notify();
        } finally {
          v.exitInFlight = false;
        }
      });
      return true;
    }
    return false;
  }

  closePaneAfterExternalClose(cx) {
    const v = this.view;
    if (v.exiting || v.exitInFlight) return;
    v.exiting = true;
    v.exitInFlight = true;
    v.picker = null;
    const paneKey = v.registry.resolvePaneKey();
    const termId = v.viewProps.terminalId || v.timeline.meta.terminalId || "";
    v.sessionId = null;

    if (paneKey) {
      v.registry.clearPersistedSessionRef(paneKey);
      const panesRaw = shared(SHARED_PANES_KEY);
      if (panesRaw && typeof panesRaw === "object" && paneKey in panesRaw) {
        const nextPanes = { ...panesRaw };
        delete nextPanes[paneKey];
        setShared(SHARED_PANES_KEY, nextPanes);
      }
    }
    if (termId) {
      v.registry.clearFlipRecord(termId);
      const pendingRaw = shared(SHARED_PENDING_CLOSES_KEY);
      if (pendingRaw && typeof pendingRaw === "object" && termId in pendingRaw) {
        const nextPending = { ...pendingRaw };
        delete nextPending[termId];
        setShared(SHARED_PENDING_CLOSES_KEY, nextPending);
      }
    }

    if (paneKey) {
      const action = resolveRemotePaneCloseAction(paneKey, spaces(), panes());
      if (action) run(action.cmd, action.args);
    }

    const parkedTermAlive = Boolean(
      termId &&
        terminals().some((t) => t.address === termId && t.state === "live") &&
        !panes().some((p) => p.terminal === termId && p.pane !== paneKey)
    );
    if (parkedTermAlive && cx?.spawn) {
      cx.spawn(async () => {
        try {
          run("terminal.kill", { terminal: termId });
          await exec("hc", ["rm", termId], { timeout: 3000 });
        } catch {
          // Best-effort cleanup for parked shell.
        }
      });
    }
  }

  // Verified in-place shell flip sequence: pane.focus -> terminal.keep --place right -> verify pane -> pane.close.
  async #restoreParkedShellPane(taskCx, paneKey, termId) {
    const existing = panes().find((p) => p.terminal === termId && p.pane !== paneKey)?.pane;
    if (existing) return existing;

    try {
      await exec("herdr-app", ["do", "pane.focus", JSON.stringify({ pane: paneKey })], { timeout: 3000 });
    } catch {
      // Best-effort focus before restoring the shell pane.
    }

    const tryKeep = async (args, defaultWaitMs) => {
      let res = null;
      try {
        res = await exec("herdr-app", ["do", "terminal.keep", JSON.stringify(args)], { timeout: 4000 });
      } catch {
        return null;
      }
      if (res?.code !== 0) return null;
      let shellPaneId = null;
      let pending = false;
      try {
        const data = JSON.parse(res.stdout || "{}");
        if (typeof data?.pane === "string" && data.pane) shellPaneId = data.pane;
        pending = Boolean(data?.pending);
      } catch {
        // Poll below.
      }
      if (shellPaneId) return shellPaneId;
      const deadline = Date.now() + (pending ? 2500 : defaultWaitMs);
      while (Date.now() < deadline) {
        const restored = panes().find((p) => p.terminal === termId && p.pane !== paneKey);
        if (restored?.pane) return restored.pane;
        await taskCx.sleep(80);
      }
      return null;
    };

    const placed = await tryKeep({ terminal: termId, place: "right" }, 600);
    if (placed) return placed;
    return tryKeep({ terminal: termId }, 800);
  }
}
