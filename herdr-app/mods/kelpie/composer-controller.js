import * as fs from "fs/promises";
import os from "os";
import { appHome, exec, focused, notify, panes, readTextFile, run, settings, terminals, writeTextFile } from "herdr";
import {
  computeComposerWrapCols,
  deletePrevWord,
  moveCursorVertically,
  parseCommandArgv,
  stripInsertedNewline,
} from "./composer-text.js";
import { DRAFT_ACTIVE_TYPING_GUARD_MS, reconcileIncomingDraft } from "./draft-sync.js";
import { normSlashes } from "./format.js";
import { detectPlatform, MOD_ID } from "./protocol.js";

const CTRL_C_EXIT_WINDOW_MS = 2000;
const DRAFT_SYNC_INTERVAL_MS = 1600;
let cachedEditorEnv = null;

export class ComposerController {
  constructor(view) {
    this.view = view;
    this.desiredVisualCol = null;
    this.lastArrowCursor = null;
  }

  cancelDraftSyncTimer() {
    const v = this.view;
    if (v.draftSyncTimer) {
      try {
        v.draftSyncTimer.cancel?.();
      } catch {
        // Ignore already-completed timer.
      }
      v.draftSyncTimer = null;
    }
  }

  invalidatePendingDraftSync() {
    this.cancelDraftSyncTimer();
    this.view.draftSyncGen = (this.view.draftSyncGen || 0) + 1;
  }

  setProgrammaticValue(text, cursor = null) {
    const v = this.view;
    v.applyingRemoteDraft = true;
    v.lastProgrammaticDraftText = text;
    v.lastProgrammaticDraftAt = Date.now();
    try {
      this.setValue(text, cursor === null ? text.length : cursor, true);
    } finally {
      v.applyingRemoteDraft = false;
    }
  }

  scheduleDraftSync(cx, immediate = false) {
    const v = this.view;
    if (v.applyingRemoteDraft || v.closed || v.exiting || !v.sessionId) return;
    const text = v.input?.value?.() ?? "";
    if (text === v.lastSyncedDraftText) {
      this.cancelDraftSyncTimer();
      return;
    }
    if (immediate) {
      this.cancelDraftSyncTimer();
      this.flushDraftSync(cx);
      return;
    }
    if (!cx?.timer?.after) return;
    this.cancelDraftSyncTimer();
    const elapsed = Date.now() - (v.lastDraftPushAt || 0);
    const delayMs =
      elapsed >= DRAFT_SYNC_INTERVAL_MS ? 400 : Math.max(400, DRAFT_SYNC_INTERVAL_MS - elapsed);
    v.draftSyncTimer = cx.timer.after(delayMs, (timerCx) => {
      v.draftSyncTimer = null;
      this.flushDraftSync(timerCx);
    });
  }

  flushDraftSync(cx, { force = false } = {}) {
    const v = this.view;
    if (v.closed || v.exiting || v.applyingRemoteDraft || !v.sessionId || !v.client?.connected) return;
    const text = v.input?.value?.() ?? "";
    if (!force && text === v.lastSyncedDraftText) return;
    const sid = v.sessionId;
    const updatedAt = Date.now();
    const baseRev = Number.isInteger(v.draftRev) && v.draftRev >= 0 ? v.draftRev : 0;
    const pushGen = (v.draftSyncGen || 0) + 1;
    v.draftSyncGen = pushGen;
    v.lastSyncedDraftText = text;
    v.lastDraftPushAt = updatedAt;
    cx?.spawn?.(async (taskCx) => {
      try {
        const res = await v.client.request(
          "set_draft",
          {
            sessionId: sid,
            text,
            clientId: v.clientId,
            updatedAt,
            baseRev,
            ...(force ? { force: true } : {}),
          },
          { cx: taskCx, timeoutMs: 4000 }
        );
        if (v.closed || v.exiting || v.sessionId !== sid) return;
        const resRev = Number.isInteger(res?.draftRev)
          ? res.draftRev
          : Number.isInteger(res?.draftState?.rev)
            ? res.draftState.rev
            : Number.isInteger(res?.draft?.rev)
              ? res.draft.rev
              : 0;
        if (resRev > (v.draftRev || 0)) {
          v.draftRev = resRev;
        }
        if (pushGen !== v.draftSyncGen) return;
        if (res?.ignored && res?.draftState) {
          if (v.lastSyncedDraftText === text) {
            v.lastSyncedDraftText = res.draftState.text || "";
          }
          if (res.draftState.sourceClientId === v.clientId) {
            // Our own earlier submit/clear bumped rev; re-push any brand-new text cleanly.
            const cur = v.input?.value?.() ?? "";
            if (cur.length > 0 && cur !== (res.draftState.text || "")) {
              this.flushDraftSync(taskCx);
            }
          } else {
            this.applyRemoteDraft(res.draftState, taskCx, { fromSnapshot: false });
          }
        }
      } catch {
        // Reset lastSyncedDraftText so the next edit or reconnect retries cleanly.
        if (pushGen === v.draftSyncGen && v.lastSyncedDraftText === text) {
          v.lastSyncedDraftText = "";
        }
      }
    });
  }

  applyRemoteDraft(draft, cx, { fromSnapshot = false, isReconnect = false } = {}) {
    const v = this.view;
    if (v.closed || v.exiting || v.externalEditorActive) return;
    const localText = v.input?.value?.() ?? "";
    const decision = reconcileIncomingDraft({
      localText,
      lastSyncedText: v.lastSyncedDraftText || "",
      knownRev: v.draftRev || 0,
      lastLocalEditAt: v.lastLocalEditAt || 0,
      localClientId: v.clientId,
      now: Date.now(),
      remote: draft,
      fromSnapshot,
      isReconnect,
      activeTypingGuardMs: DRAFT_ACTIVE_TYPING_GUARD_MS,
    });

    v.draftRev = decision.nextRev;
    if (decision.clearEditTime) {
      v.lastLocalEditAt = 0;
    }

    if (decision.action === "apply") {
      this.invalidatePendingDraftSync();
      this.setProgrammaticValue(decision.text, decision.text.length);
      v.lastSyncedDraftText = decision.nextSyncedText;
      cx?.notify?.();
      return;
    }

    v.lastSyncedDraftText = decision.nextSyncedText;
    if (decision.action === "push") {
      this.flushDraftSync(cx, { force: decision.forcePush });
    }
  }

  resetStickyCol() {
    this.desiredVisualCol = null;
    this.lastArrowCursor = null;
  }

  syncSnapshot() {
    const v = this.view;
    try {
      v.prevComposerValue = v.input?.value?.() ?? "";
      const sel = v.input?.selected_range?.();
      v.prevComposerRange =
        sel && Number.isFinite(sel.start) && Number.isFinite(sel.end)
          ? { start: sel.start, end: sel.end }
          : { start: v.prevComposerValue.length, end: v.prevComposerValue.length };
    } catch {
      // Ignore released state during teardown.
    }
  }

  setValue(text, cursor = null, suppress = true) {
    const v = this.view;
    this.resetStickyCol();
    const prevSuppress = v.suppressTrigger;
    if (suppress) v.suppressTrigger = true;
    try {
      v.input.set_value(text);
      const pos = cursor === null ? text.length : Math.max(0, Math.min(cursor, text.length));
      try {
        v.input.set_selected_range({ start: pos, end: pos });
      } catch {
        // Ignore range bounds drift.
      }
    } finally {
      v.suppressTrigger = prevSuppress;
    }
    this.syncSnapshot();
  }

  insertAt(text, range, cx) {
    const v = this.view;
    this.resetStickyCol();
    v.suppressTrigger = true;
    try {
      v.input.focus();
      if (range && Number.isFinite(range.start) && Number.isFinite(range.end)) {
        try {
          v.input.set_selected_range(range);
          v.input.replace(text);
        } catch {
          const cur = v.input.value();
          const start = Math.max(0, Math.min(range.start, cur.length));
          const end = Math.max(start, Math.min(range.end, cur.length));
          v.input.set_value(cur.slice(0, start) + text + cur.slice(end));
          v.input.set_selected_range({ start: start + text.length, end: start + text.length });
        }
      } else {
        v.input.replace(text);
      }
    } finally {
      v.suppressTrigger = false;
    }
    this.syncSnapshot();
    cx.notify();
  }

  wrapCols() {
    const v = this.view;
    const zoom = settings()?.zoom || 1;
    const fontSize = v.composerFontSize || 13;
    const measuredW =
      v.composerWindowWidthPx > 0
        ? v.composerWindowWidthPx / zoom
        : Math.max(200, v.widthPx - 140);
    return computeComposerWrapCols(measuredW, fontSize, {
      horizontalPaddingPx: 8,
      borderPx: 2,
      scrollbarPx: 0,
    });
  }

  handleArrow(direction, cx) {
    const v = this.view;
    if (v.picker) {
      return v.pickers.moveSelection(direction === "up" ? -1 : 1, cx);
    }
    const cur = v.input.value();
    const sel = v.input.selected_range();
    const cursor = sel && Number.isFinite(sel.end) ? sel.end : cur.length;
    const wrapCols = this.wrapCols();

    if (this.lastArrowCursor !== cursor) {
      this.desiredVisualCol = null;
    }
    const moveOpts = this.desiredVisualCol !== null ? { desiredCol: this.desiredVisualCol } : {};

    if (direction === "up") {
      const res = moveCursorVertically(cur, cursor, "up", wrapCols, moveOpts);
      if (!res.boundary) {
        this.desiredVisualCol = res.visualCol;
        this.lastArrowCursor = res.cursor;
        try {
          v.input.set_selected_range({ start: res.cursor, end: res.cursor });
        } catch {
          // Ignore range bounds drift.
        }
        this.syncSnapshot();
        return true;
      }
      if (v.promptHistory.length > 0 && (cur === "" || v.historyIndex !== -1)) {
        if (v.historyIndex === -1) {
          v.historyDraft = cur;
          v.historyIndex = v.promptHistory.length - 1;
        } else if (v.historyIndex > 0) {
          v.historyIndex -= 1;
        }
        const nextText = v.promptHistory[v.historyIndex];
        this.setValue(nextText, nextText.length, true);
        cx.notify();
        return true;
      }
      this.resetStickyCol();
      try {
        v.input.set_selected_range({ start: res.cursor, end: res.cursor });
      } catch {
        // Ignore range bounds drift.
      }
      this.syncSnapshot();
      return true;
    }

    const res = moveCursorVertically(cur, cursor, "down", wrapCols, moveOpts);
    if (!res.boundary) {
      this.desiredVisualCol = res.visualCol;
      this.lastArrowCursor = res.cursor;
      try {
        v.input.set_selected_range({ start: res.cursor, end: res.cursor });
      } catch {
        // Ignore range bounds drift.
      }
      this.syncSnapshot();
      return true;
    }

    if (v.historyIndex !== -1) {
      if (v.historyIndex < v.promptHistory.length - 1) {
        v.historyIndex += 1;
        const nextText = v.promptHistory[v.historyIndex];
        this.setValue(nextText, nextText.length, true);
      } else {
        v.historyIndex = -1;
        this.setValue(v.historyDraft, v.historyDraft.length, true);
      }
      cx.notify();
      return true;
    }

    this.resetStickyCol();
    try {
      v.input.set_selected_range({ start: res.cursor, end: res.cursor });
    } catch {
      // Ignore range bounds drift.
    }
    this.syncSnapshot();
    return true;
  }

  handleCtrlW(cx) {
    const v = this.view;
    this.resetStickyCol();
    const cur = v.input.value();
    const sel = v.input.selected_range();
    const selEnd = sel && Number.isFinite(sel.end) ? Math.max(0, Math.min(sel.end, cur.length)) : cur.length;
    const next = deletePrevWord(cur, sel);
    if (next.text !== cur || next.cursor !== selEnd) {
      const prevSuppress = v.suppressTrigger;
      v.suppressTrigger = true;
      try {
        if (typeof v.input.replace === "function" && next.cursor <= selEnd) {
          v.input.set_selected_range({ start: next.cursor, end: selEnd });
          v.input.replace("");
        } else {
          this.setValue(next.text, next.cursor, true);
        }
      } catch {
        this.setValue(next.text, next.cursor, true);
      } finally {
        v.suppressTrigger = prevSuppress;
      }
      this.syncSnapshot();
      v.lastLocalEditAt = Date.now();
      this.scheduleDraftSync(cx, (v.input.value() || "").length === 0);
      const hadPicker = Boolean(v.picker);
      v.pickers.updateComposerTrigger(cx);
      if (hadPicker || Boolean(v.picker)) cx.notify();
    }
  }

  handleCtrlJ(cx) {
    const v = this.view;
    this.resetStickyCol();
    const cur = v.input.value();
    const sel = v.input.selected_range();
    const start = sel && Number.isFinite(sel.start) ? Math.max(0, Math.min(sel.start, cur.length)) : cur.length;
    const end = sel && Number.isFinite(sel.end) ? Math.max(start, Math.min(sel.end, cur.length)) : start;
    const next = cur.slice(0, start) + "\n" + cur.slice(end);
    v.allowNextNewline = true;
    v.lastPickerBeforeNewline = null;
    try {
      if (typeof v.input.replace === "function") {
        v.input.set_selected_range({ start, end });
        v.input.replace("\n");
      } else {
        this.setValue(next, start + 1, false);
      }
    } catch {
      this.setValue(next, start + 1, false);
    } finally {
      v.allowNextNewline = false;
    }
    this.syncSnapshot();
    const hadInlinePicker = Boolean(v.picker && !v.isModalPickerOpen());
    if (hadInlinePicker) {
      v.picker = null;
      cx.notify();
    }
  }

  handleCtrlC(cx) {
    const v = this.view;
    const cur = v.input.value();
    const sel = v.input.selected_range();
    if (sel && Number.isFinite(sel.start) && Number.isFinite(sel.end) && sel.end > sel.start) {
      cx.write_to_clipboard(cur.slice(sel.start, sel.end));
      return;
    }
    if (cur.length > 0) {
      this.clearCtrlCHint();
      v.picker = v.picker && v.isModalPickerOpen() ? v.picker : null;
      v.historyIndex = -1;
      this.setValue("", 0, true);
      v.lastLocalEditAt = Date.now();
      this.scheduleDraftSync(cx, true);
      cx.notify();
      return;
    }
    const now = Date.now();
    if (v.ctrlCPendingUntil > now) {
      this.clearCtrlCHint();
      v.session.handleBuiltinCommand("exit", cx);
      return;
    }
    this.clearCtrlCHint();
    v.ctrlCPendingUntil = now + CTRL_C_EXIT_WINDOW_MS;
    v.ctrlCTimer = cx.timer.after(CTRL_C_EXIT_WINDOW_MS + 50, (timerCx) => {
      v.ctrlCPendingUntil = 0;
      v.ctrlCTimer = null;
      timerCx.notify();
    });
    cx.notify();
  }

  handleCtrlD(cx) {
    if (this.view.input.value().length === 0) {
      this.clearCtrlCHint();
      this.view.session.handleBuiltinCommand("exit", cx);
    }
  }

  clearCtrlCHint() {
    const v = this.view;
    v.ctrlCPendingUntil = 0;
    if (v.ctrlCTimer) {
      try {
        v.ctrlCTimer.cancel?.();
      } catch {
        // Ignore already-completed timer.
      }
      v.ctrlCTimer = null;
    }
  }

  handleEnter(asFollowUp, cx) {
    const v = this.view;
    const recent = v.lastPickerBeforeNewline;
    if (v.picker) {
      const item = v.picker.filtered[v.picker.selectedIndex];
      v.lastPickerBeforeNewline = null;
      const nlInfo = stripInsertedNewline(v.prevComposerValue, v.input.value(), v.prevComposerRange);
      if (nlInfo.found) this.setValue(nlInfo.text, nlInfo.index, true);
      if (item !== undefined) v.pickers.confirmPickerItem(item, cx);
      return;
    }
    if (recent && Date.now() - recent.at < 150) {
      v.lastPickerBeforeNewline = null;
      v.picker = recent.picker;
      this.setValue(recent.prevValue, recent.prevRange?.end ?? recent.prevValue.length, true);
      const item = v.picker.filtered[v.picker.selectedIndex];
      if (item !== undefined) v.pickers.confirmPickerItem(item, cx);
      return;
    }

    if (Date.now() - v.lastPickerConfirmAt < 150) return;

    const curVal = v.input.value();
    const nlInfo = stripInsertedNewline(v.prevComposerValue, curVal, v.prevComposerRange);
    if (nlInfo.found) this.setValue(nlInfo.text, nlInfo.index, true);
    if (!v.input.value().trim() && v.pendingAttachments.length === 0) {
      this.setValue("", 0, true);
      cx.notify();
      return;
    }
    v.session.submitFromComposer(asFollowUp, cx);
  }

  handlePaste(cx) {
    const v = this.view;
    v.lastPasteHandledAt = Date.now();
    const clipText = cx.read_from_clipboard?.();
    if (typeof clipText === "string" && clipText.length > 0) {
      const cur = v.input.value();
      const sel = v.input.selected_range();
      const start = sel && Number.isFinite(sel.start) ? Math.max(0, Math.min(sel.start, cur.length)) : cur.length;
      const end = sel && Number.isFinite(sel.end) ? Math.max(start, Math.min(sel.end, cur.length)) : start;
      const normalized = clipText.replace(/\r\n/g, "\n");
      const hadPicker = Boolean(v.picker);
      this.setValue(cur.slice(0, start) + normalized + cur.slice(end), start + normalized.length, true);
      v.lastLocalEditAt = Date.now();
      this.scheduleDraftSync(cx, false);
      v.pickers.updateComposerTrigger(cx);
      if (hadPicker || Boolean(v.picker)) cx.notify();
      return;
    }
    this.fetchClipboardAttachments(cx);
  }

  handlePasteOther(cx) {
    if (Date.now() - this.view.lastPasteHandledAt < 250) return;
    this.view.lastPasteHandledAt = Date.now();
    this.fetchClipboardAttachments(cx);
  }

  fetchClipboardAttachments(cx) {
    const v = this.view;
    if (!v.client?.connected) return;
    cx.spawn(async (taskCx) => {
      try {
        const res = await v.client.request("read_clipboard", {}, { cx: taskCx });
        if (v.closed) return;
        if (res?.kind === "text" && typeof res.text === "string" && res.text.length > 0) {
          const cur = v.input.value();
          const sel = v.input.selected_range();
          const start = sel && Number.isFinite(sel.start) ? Math.max(0, Math.min(sel.start, cur.length)) : cur.length;
          const end = sel && Number.isFinite(sel.end) ? Math.max(start, Math.min(sel.end, cur.length)) : start;
          const normalized = res.text.replace(/\r\n/g, "\n");
          this.setValue(cur.slice(0, start) + normalized + cur.slice(end), start + normalized.length, true);
          taskCx.notify();
          return;
        }
        if (res?.kind === "attachments" && Array.isArray(res.items) && res.items.length > 0) {
          const existing = new Set(v.pendingAttachments.map((a) => String(a.path || "").toLowerCase()));
          let added = 0;
          for (const item of res.items) {
            const key = String(item?.path || "").toLowerCase();
            if (!key || existing.has(key)) continue;
            existing.add(key);
            v.pendingAttachments.push(item);
            added += 1;
          }
          if (added > 0) taskCx.notify();
        }
      } catch (err) {
        notify({ title: "Clipboard paste failed", body: String(err?.message ?? err), level: "warning", timeout: 2200 });
      }
    });
  }

  clearExternalEditorState() {
    const v = this.view;
    v.externalEditorActive = false;
    v.externalEditorPaneId = null;
    v.externalEditorTermId = null;
  }

  openExternalEditor(cx) {
    const v = this.view;
    if (v.externalEditorActive) {
      const liveTerm = v.externalEditorTermId
        ? terminals().find((t) => t.address === v.externalEditorTermId && t.state === "live")
        : null;
      const livePane = v.externalEditorPaneId
        ? panes().some((p) => p.pane === v.externalEditorPaneId)
        : false;
      if (liveTerm && livePane) {
        run("pane.focus", { pane: v.externalEditorPaneId });
        notify({ title: "External editor open", body: "Close the active editor pane to apply changes.", level: "info", timeout: 2000 });
        return;
      }
      this.clearExternalEditorState();
    }

    const initialDraft = v.input.value();
    const initialPaneKey = v.registry.resolvePaneKey();
    const focusedPaneAtLaunch = focused()?.pane || null;
    v.externalEditorActive = true;

    try {
      cx.spawn(async (taskCx) => {
        let tmpDir = "";
        let editorCmd = "";
        let tmpFile = "";
        let editorPaneId = null;
        let editorTermId = null;

        try {
          const isWin = detectPlatform() === "windows";
          if (cachedEditorEnv) {
            tmpDir = cachedEditorEnv.tmpDir;
            editorCmd = cachedEditorEnv.editorCmd;
          } else {
            try {
              if (typeof os?.tmpdir === "function") tmpDir = os.tmpdir() || "";
            } catch {
              // Fall back below.
            }
            try {
              const envRes = await exec(
                "node",
                ["-e", "const os=require('os');console.log(JSON.stringify({tmp:os.tmpdir(),visual:process.env.VISUAL||'',editor:process.env.EDITOR||''}))"],
                { timeout: 4000 }
              );
              if (envRes.code === 0) {
                const info = JSON.parse((envRes.stdout || "{}").trim() || "{}");
                if (!tmpDir && typeof info.tmp === "string") tmpDir = info.tmp;
                editorCmd = (info.visual || info.editor || "").trim();
              }
            } catch {
              // Default to nvim below.
            }
            cachedEditorEnv = { tmpDir, editorCmd };
          }

          const editorArgv = parseCommandArgv(editorCmd);
          if (editorArgv.length === 0) editorArgv.push("nvim");

          const fileName = `kelpie-composer-${Date.now()}-${Math.floor(Math.random() * 1e6)}.md`;
          tmpFile = tmpDir
            ? `${normSlashes(tmpDir)}/${fileName}`
            : `${normSlashes(appHome())}/data/kelpie/${fileName}`;
          if (isWin) tmpFile = tmpFile.replace(/\//g, "\\");

          try {
            await writeTextFile(tmpFile, initialDraft, null);
          } catch {
            const fallbackDir = `${normSlashes(appHome())}/data/kelpie`;
            try {
              await fs.mkdir(fallbackDir, { recursive: true });
            } catch {
              // Ignore existing directory.
            }
            tmpFile = `${fallbackDir}/${fileName}`;
            if (isWin) tmpFile = tmpFile.replace(/\//g, "\\");
            await writeTextFile(tmpFile, initialDraft, null);
          }

          const splitArgs = initialPaneKey
            ? { direction: "down", pane: initialPaneKey, argv: [...editorArgv, tmpFile] }
            : { direction: "down", argv: [...editorArgv, tmpFile] };

          const splitRes = await exec("herdr-app", ["do", "pane.split", JSON.stringify(splitArgs)], { timeout: 8000 });
          if (splitRes.code !== 0) {
            throw new Error((splitRes.stderr || splitRes.stdout || `exit ${splitRes.code}`).trim());
          }
          const data = JSON.parse((splitRes.stdout || "{}").trim() || "{}");
          editorPaneId = typeof data?.pane === "string" ? data.pane : null;
          editorTermId = typeof data?.terminal === "string" ? data.terminal : null;
          if (!editorPaneId && !editorTermId) {
            throw new Error("pane.split did not return an editor pane or terminal id.");
          }

          v.externalEditorPaneId = editorPaneId;
          v.externalEditorTermId = editorTermId;

          if (editorPaneId) {
            for (let attempt = 0; attempt < 15 && !v.closed; attempt += 1) {
              const p = panes().find((x) => x.pane === editorPaneId);
              if (p) {
                if (!p.zoomed) run("pane.zoom", { pane: editorPaneId });
                run("pane.focus", { pane: editorPaneId });
                break;
              }
              await taskCx.sleep(35);
            }
          }

          const resolveReturnPane = () => {
            const allPanes = panes();
            if (initialPaneKey && allPanes.some((p) => p.pane === initialPaneKey)) return initialPaneKey;
            const resolved = v.registry.resolvePaneKey();
            if (resolved && allPanes.some((p) => p.pane === resolved)) return resolved;
            if (focusedPaneAtLaunch && allPanes.some((p) => p.pane === focusedPaneAtLaunch && p.mod === MOD_ID)) {
              return focusedPaneAtLaunch;
            }
            const modPanes = allPanes.filter((p) => p.mod === MOD_ID && p.pane !== editorPaneId);
            return modPanes.length === 1 ? modPanes[0].pane : null;
          };

          const returnPaneKey = resolveReturnPane();
          const startedAt = Date.now();
          let seenLive = false;

          while (!v.closed) {
            await taskCx.sleep(250);
            if (v.closed) break;

            const term = editorTermId ? terminals().find((t) => t.address === editorTermId) : null;
            const paneAlive = editorPaneId ? panes().some((p) => p.pane === editorPaneId) : false;

            if (term && term.state === "live") {
              seenLive = true;
              continue;
            }

            const exitedTerminal = Boolean(
              term &&
                (term.state === "finished" ||
                  term.state === "exited" ||
                  (term.state !== "live" && Date.now() - startedAt > 500))
            );
            const exitedAfterLive = seenLive && (!term || term.state !== "live");
            const exitedQuickly = !seenLive && !term && !paneAlive && Date.now() - startedAt > 1200;
            if (!exitedTerminal && !exitedAfterLive && !exitedQuickly) continue;
            break;
          }

          if (!v.closed && tmpFile) {
            try {
              const edited = await readTextFile(tmpFile);
              if (edited !== null) {
                const normalized = edited.replace(/\r\n/g, "\n");
                const cleaned =
                  !initialDraft.endsWith("\n") && normalized.endsWith("\n")
                    ? normalized.slice(0, -1)
                    : normalized;
                this.setValue(cleaned, cleaned.length, true);
                v.lastLocalEditAt = Date.now();
                this.scheduleDraftSync(taskCx, cleaned.length === 0);
              }
            } catch {
              // Ignore missing/unreadable temp file.
            }
          }

          if (editorPaneId) {
            const ep = panes().find((p) => p.pane === editorPaneId);
            if (ep) {
              if (ep.zoomed) {
                run("pane.zoom", { pane: editorPaneId });
                await taskCx.sleep(30);
              }
              run("pane.close", { pane: editorPaneId });
            }
          }
          if (editorTermId) {
            void exec("hc", ["rm", editorTermId], { timeout: 3000 }).catch(() => {});
          }

          if (!v.closed) {
            await taskCx.sleep(40);
            const targetPane =
              (returnPaneKey && panes().some((p) => p.pane === returnPaneKey) ? returnPaneKey : null) ||
              resolveReturnPane();
            if (targetPane) run("pane.focus", { pane: targetPane });
            v.focusComposerDeferred(taskCx);
            taskCx.notify();
          }
        } catch (err) {
          notify({ title: "External editor failed", body: String(err?.message ?? err), level: "warning", timeout: 4000 });
        } finally {
          this.clearExternalEditorState();
          if (tmpFile) {
            try {
              await fs.unlink(tmpFile);
            } catch {
              void exec("node", ["-e", "try{require('fs').unlinkSync(process.argv[1])}catch{}", tmpFile], { timeout: 3000 }).catch(() => {});
            }
          }
          if (!v.closed) taskCx.notify();
        }
      });
    } catch (err) {
      this.clearExternalEditorState();
      notify({ title: "External editor failed", body: String(err?.message ?? err), level: "warning", timeout: 4000 });
    }
  }
}
