import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Textarea, TextareaState, ScrollHandle } from "gpui-base";
import {
  checking,
  focused,
  home,
  layout,
  nextCommand,
  notify,
  panes,
  props,
  settings,
  shared,
  spaces,
  theme,
} from "herdr";
import {
  renderAttachmentStrip,
  renderEmptyState,
  renderQueueStrip,
  renderTelemetryBar,
  renderTopBar,
} from "./chrome.js";
import { ComposerController } from "./composer-controller.js";
import { stripInsertedNewline } from "./composer-text.js";
import { DaemonClient } from "./daemon-client.js";
import { buildFlatRows, formatModelLabel, tokyoNightTheme } from "./format.js";
import { installKeybindings } from "./keybindings.js";
import {
  normalizeApprovalMode,
  normalizeApprovalOptions,
  renderApprovalCard,
  renderInlinePicker,
  renderUsagePanel,
} from "./overlays.js";
import { PaneRegistry } from "./pane-registry.js";
import { PickerController } from "./picker-controller.js";
import { layoutHasPaneHeader } from "./protocol.js";
import { createRowRenderContext, renderTimelineRow } from "./rows.js";
import {
  applyRowSizeChange,
  applyScrollSync,
  clearScrollMeasurements,
  computeVisibleWindowBounds,
  createScrollWindowState,
  ensurePrefixHeights,
  findRowIndexAtY,
  getRowHeight,
} from "./scroll-window.js";
import { SessionController } from "./session-controller.js";
import { createTimelineState } from "./timeline-state.js";

let nextInstanceSeq = 1;

export default class KelpieView extends View {
  init(_props, cx) {
    this.viewProps = props() || {};
    this.instanceId = `kelpie-${Date.now()}-${nextInstanceSeq++}`;
    this.clientId = this.instanceId;
    this.draftSyncTimer = null;
    this.draftSyncGen = 0;
    this.draftRev = 0;
    this.lastSyncedDraftText = "";
    this.lastLocalEditAt = 0;
    this.lastDraftPushAt = 0;
    this.applyingRemoteDraft = false;
    this.lastProgrammaticDraftText = null;
    this.lastProgrammaticDraftAt = 0;
    this.timeline = createTimelineState();
    this.rows = [];
    this.rowMap = new Map();
    this.rowIndexMap = new Map();
    this.rowCache = new WeakMap();
    this.fileExistsVersion = 0;
    this.mediaVersion = 0;
    this.mathVersion = 0;
    this._cachedLayoutKey = null;
    this._cachedHasPaneHeader = false;
    this._lastRenderedMathStyle = "";
    this._onRowClick = (key, clickCx) => this.handleRowClick(key, clickCx);
    this._onLinkClick = (url, clickCx) => this.session.handleMarkdownLinkClick(url, clickCx);
    this._onSelectionChange = (sel, selCx) => this.handleSelectionChange(sel, selCx);
    this._onRowSizeChange = (key, size, szCx) => this.handleRowSizeChange(key, size, szCx);
    this._onCopyCode = (code, codeKey, clickCx) => this.copyCodeBlock(code, codeKey, clickCx);
    this.widthPx = 800;
    this.autoFollow = true;
    this.connState = "connecting";
    this.connError = "";
    this.connPhase = "connecting";
    this.connAttempt = 0;
    this.connNextRetryMs = null;
    this.connReconnecting = false;
    this.sessionId = this.viewProps.sessionId || null;
    this.gitBranch = "";
    this.gitDirty = false;
    this.gitChangedCount = 0;
    this.gitStatus = null;
    this.gitCwdLoaded = "";
    this.collapsedCot = new Set();
    this.cotDefaultCollapsed = false;
    this.expandedTools = new Set();
    this.toolsDefaultExpanded = false;
    this.expandedSkills = new Set();
    this.copiedKey = null;
    this.promptHistory = [];
    this.historyIndex = -1;
    this.historyDraft = "";
    this.composerFocused = false;
    this.sending = false;
    this.lastSendAt = 0;
    this.initialPromptSent = false;
    this.paneKey = this.viewProps.pane || null;
    this.paneClaimRetries = 0;
    this.exiting = false;
    this.exitInFlight = false;
    this.attachInFlight = false;
    this.attachQueuedReconnect = false;
    this.supersededCleaned = false;
    this.resumePickerOpened = false;
    this.closed = false;

    this.picker = null;
    this.usagePanel = null;
    this.usageReqSeq = 0;
    this.suppressTrigger = false;
    this.lastPickerConfirmAt = 0;
    this.lastPickerBeforeNewline = null;
    this.prevComposerValue = "";
    this.prevComposerRange = { start: 0, end: 0 };
    this.allowNextNewline = false;
    this.lastTabKeyAt = 0;
    this.ctrlCPendingUntil = 0;
    this.ctrlCTimer = null;
    this.externalEditorActive = false;
    this.externalEditorPaneId = null;
    this.externalEditorTermId = null;
    this.pathCompleteSeq = 0;
    this.fileQueryTimer = null;
    this.filesCache = {
      cwd: "", files: [], loaded: false, truncated: false,
      loading: false, error: "", lastQuery: null, reqSeq: 0,
    };
    this.approvalRequestId = null;
    this.approvalSelectedIndex = 0;
    this.approvalFocused = false;
    this.approvalSubmitting = false;
    this.mediaMeta = new Map();
    this.mediaPending = new Set();
    this.mediaResolveInFlight = false;
    this.mediaResolveQueued = false;
    this.fileExistsCache = new Map();
    this.fileCheckPending = new Set();
    this.fileCheckInFlight = false;
    this.fileCheckQueued = false;
    this.mathCache = new Map();
    this.mathPending = new Set();
    this.mathResolveInFlight = false;
    this.mathResolveQueued = false;
    this.pendingAttachments = [];
    this.lastAutoCopiedText = "";
    this.lastPasteHandledAt = 0;
    this.wasPaneFocused = false;
    this.wasTabActive = false;
    this.composerWindowWidthPx = 0;
    this.composerFontSize = 13;
    this.scrollWin = createScrollWindowState();
    this.scrollSyncTimer = null;
    this.scrollBottomTimer = null;
    this.sizeChangeNotifyQueued = false;
    this.pointerInScrollbar = false;
    this.pointerInContent = false;
    this.lastScrollDragCheckAt = 0;
    this.highlightedRowKey = null;
    this.highlightTimer = null;
    this.lastRenderedSentinelIndex = 0;
    this.lastRenderedChildCount = 0;

    this.registry = new PaneRegistry(this);
    this.composer = new ComposerController(this);
    this.pickers = new PickerController(this);
    this.session = new SessionController(this);
    this.registry.claimInitialPane(this.paneKey);

    this.handle = cx.focus_handle();
    this.scrollHandle = ScrollHandle.new();
    this.#initInputs();
    installKeybindings(cx);
    this.rebuildRows();

    if (checking()) return;

    this.focusComposerDeferred(cx);
    this.registry.resolvePaneKey();
    if (!this.paneKey) this.registry.schedulePaneKeyClaim(cx);

    this.client = new DaemonClient({
      onEvent: (ev) => this.session.handleDaemonEvent(ev, cx),
      onDraftUpdated: (msg) => this.session.handleDraftUpdated(msg, cx),
      onStatus: (status, err, info) => {
        this.connState = status;
        this.connError = err || "";
        this.connPhase = info?.phase || status;
        this.connAttempt = info?.attempt || 0;
        this.connNextRetryMs = info?.nextRetryMs ?? null;
        this.connReconnecting = Boolean(info?.reconnecting);
        this.registry.publishPaneMeta();
        cx.notify();
      },
      onDisconnect: (info) => {
        const isReloading = info?.phase === "reloading";
        this.timeline.meta.streaming = false;
        if (
          !isReloading &&
          (this.timeline.meta.status === "working" || this.timeline.meta.status === "starting")
        ) {
          this.timeline.meta.status = "disconnected";
        }
        this.connState = "disconnected";
        this.connPhase = info?.phase || "reconnecting";
        this.connError = info?.reason || "";
        this.connAttempt = info?.attempt || 0;
        this.connNextRetryMs = info?.nextRetryMs ?? null;
        this.connReconnecting = true;
        if (!isReloading) {
          this.rebuildRows();
        }
        this.registry.publishPaneMeta();
        cx.notify();
      },
      onReconnectScheduled: (info) => {
        this.connAttempt = info?.attempt || 0;
        this.connNextRetryMs = info?.nextRetryMs ?? null;
        this.connPhase = info?.phase === "reloading" ? "reloading" : "reconnecting";
        this.connReconnecting = true;
        cx.notify();
      },
      onReconnect: (_info, reconnectCx) => this.session.attachSession(reconnectCx || cx, true),
    });

    cx.spawn(async (taskCx) => {
      const ok = await this.client.connect(taskCx);
      if (ok && !this.closed) {
        await this.session.attachSession(taskCx, false);
      }
      if (!this.closed) taskCx.notify();
    });

    cx.spawn(async (taskCx) => {
      while (!this.closed) {
        let cmd;
        try {
          cmd = await nextCommand();
        } catch {
          break;
        }
        if (this.closed) break;
        if (cmd === "focus" && this.isTargetPaneActive()) {
          this.focusActiveInput(taskCx, true);
          this.registry.resolvePaneKey();
          this.registry.publishPaneMeta();
          taskCx.notify();
        }
      }
    });
  }

  #initInputs() {
    this.pickerInput = InputState.new({ placeholder: "Type to filter…" });
    this.pickerInput.on("change", (_e, cx) => {
      if (!this.picker) return;
      if (
        this.picker.kind === "command" ||
        this.picker.kind === "file" ||
        this.picker.kind === "search-inline"
      ) {
        return;
      }
      this.picker.query = this.pickerInput.value();
      this.pickers.applyFilter();
      cx.notify();
    });
    this.pickerInput.on("submit", (_e, cx) => {
      if (!this.picker) return;
      const item = this.picker.filtered[this.picker.selectedIndex];
      if (item !== undefined) this.pickers.confirmPickerItem(item, cx);
    });
    this.pickerInput.on("blur", (_e, cx) => {
      if (!this.closed && !this.exiting && this.isModalPickerOpen() && Date.now() - this.lastTabKeyAt < 120) {
        cx.timer.after(0, () => {
          if (!this.closed && !this.exiting && this.isModalPickerOpen()) this.pickerInput?.focus?.();
        });
      }
    });

    this.approvalInput = InputState.new({ placeholder: "Enter response…" });
    this.approvalInput.on("submit", (_e, cx) => this.session.submitApprovalText(cx));

    this.approvalEditor = TextareaState.new({ placeholder: "Enter text…", rows: 4 });
    this.approvalEditor.set_auto_grow(2, 8);
    this.approvalEditor.set_soft_wrap(true);

    this.input = TextareaState.new({ placeholder: "", rows: 1 });
    this.input.set_auto_grow(1, 7);
    this.input.set_soft_wrap(true);
    this.input.on("paste_other", (_e, cx) => this.composer.handlePasteOther(cx));
    this.input.on("focus", (_e, cx) => {
      this.composerFocused = true;
      this.approvalFocused = false;
      this.composer.syncSnapshot();
      this.registry.resolvePaneKey();
      this.registry.publishPaneMeta();
      if (this.client && !this.client.connected && !this.closed) this.client.retryNow(cx);
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.composerFocused = false;
      if (
        !this.closed &&
        !this.exiting &&
        !this.externalEditorActive &&
        !this.approvalFocused &&
        !this.isModalPickerOpen() &&
        Date.now() - this.lastTabKeyAt < 120
      ) {
        this.focusComposerDeferred(cx);
      }
      cx.notify();
    });
    this.input.on("change", (_e, cx) => {
      this.composer.resetStickyCol();
      const prevVal = this.prevComposerValue;
      const prevRange = this.prevComposerRange;
      const val = this.input.value();
      const nlInfo = stripInsertedNewline(prevVal, val, prevRange);
      const hadPicker = Boolean(this.picker);
      const hadCtrlCHint = this.ctrlCPendingUntil > 0;

      if (val.length > 0 && hadCtrlCHint) this.composer.clearCtrlCHint();
      if (this.historyIndex !== -1 && val !== this.promptHistory[this.historyIndex]) {
        this.historyIndex = -1;
      }

      if (!this.suppressTrigger) {
        const hadPickerObj = this.picker;
        if (
          hadPickerObj &&
          (hadPickerObj.kind === "command" ||
            hadPickerObj.kind === "file" ||
            hadPickerObj.kind === "path" ||
            hadPickerObj.kind === "search-inline") &&
          nlInfo.found &&
          !this.allowNextNewline
        ) {
          this.lastPickerBeforeNewline = { picker: hadPickerObj, prevValue: prevVal, prevRange, at: Date.now() };
        } else if (!nlInfo.found) {
          this.lastPickerBeforeNewline = null;
        }
        this.pickers.updateComposerTrigger(cx);
      }
      this.allowNextNewline = false;
      this.composer.syncSnapshot();
      const isProgrammaticEcho =
        this.applyingRemoteDraft ||
        (this.lastProgrammaticDraftText !== null &&
          val === this.lastProgrammaticDraftText &&
          Date.now() - this.lastProgrammaticDraftAt < 250);
      if (isProgrammaticEcho) {
        if (!this.applyingRemoteDraft && val === this.lastProgrammaticDraftText) {
          this.lastProgrammaticDraftText = null;
        }
      } else if (val !== prevVal) {
        this.lastProgrammaticDraftText = null;
        this.lastLocalEditAt = Date.now();
        this.composer.scheduleDraftSync(cx, val.length === 0);
      }
      // Native GPUI Textarea repaints typed characters directly; only notify when JS chrome changed.
      if (hadPicker || Boolean(this.picker) || (val.length > 0 && hadCtrlCHint)) {
        cx.notify();
      }
    });
    this.input.on("submit", (e, cx) => {
      if (e?.shift) {
        this.lastPickerBeforeNewline = null;
        return;
      }
      this.composer.handleEnter(false, cx);
    });
  }

  async close() {
    this.closed = true;
    this.registry.cleanupOnViewClose();
    if (this.highlightTimer) {
      try {
        this.highlightTimer.cancel?.();
      } catch {
        // Ignore completed timer.
      }
      this.highlightTimer = null;
    }
    if (this.scrollSyncTimer) {
      try {
        this.scrollSyncTimer.cancel?.();
      } catch {
        // Ignore completed timer.
      }
      this.scrollSyncTimer = null;
    }
    if (this.scrollBottomTimer) {
      try {
        this.scrollBottomTimer.cancel?.();
      } catch {
        // Ignore completed timer.
      }
      this.scrollBottomTimer = null;
    }
    if (this.client) await this.client.close();
    this.pickers.cancelFileQueryTimer();
    this.composer.cancelDraftSyncTimer();
    this.composer.clearCtrlCHint();
    this.composer.clearExternalEditorState();
    for (const handle of [this.input, this.pickerInput, this.approvalInput, this.approvalEditor, this.scrollHandle, this.handle]) {
      try {
        handle?.release?.();
      } catch {
        // Ignore already-released handles.
      }
    }
  }

  isModalPickerOpen() {
    return Boolean(
      this.picker &&
        (this.picker.kind === "model-ref" ||
          this.picker.kind === "model-switch" ||
          this.picker.kind === "resume" ||
          this.picker.kind === "search" ||
          this.picker.kind === "tree")
    );
  }

  isTargetPaneActive() {
    const resolvedPane = this.registry.resolvePaneKey();
    if (!resolvedPane) return true;
    const allPanes = panes();
    const p = allPanes.find((x) => x.pane === resolvedPane);
    const f = focused();
    const activeTab =
      f?.tab || spaces().find((sp) => sp.active)?.tabs?.find((tb) => tb.active)?.id || "";
    if (!p || (activeTab && p.tab !== activeTab)) return false;
    const onlyPane = activeTab && allPanes.filter((x) => x.tab === activeTab).length === 1;
    return Boolean(p.focused || f?.pane === resolvedPane || onlyPane);
  }

  focusComposerDeferred(cx, retryDelays = [0, 40]) {
    if (this.closed || this.exiting) return;
    const applyFocus = (timerCx, onlyIfBlurred) => {
      if (this.closed || this.exiting || this.externalEditorActive) return;
      if (!this.isTargetPaneActive()) return;
      if (this.isModalPickerOpen()) {
        this.pickerInput?.focus?.();
        return;
      }
      if (this.approvalFocused) return;
      if (onlyIfBlurred && this.composerFocused) return;
      this.input?.focus?.();
      this.composer.syncSnapshot();
      timerCx?.notify?.();
    };
    try {
      this.input?.focus?.();
    } catch {
      // Ignore before first mount.
    }
    if (!cx?.timer?.after) return;
    for (let i = 0; i < retryDelays.length; i++) {
      const delay = retryDelays[i];
      const onlyIfBlurred = i > 0;
      cx.timer.after(delay, (timerCx) => applyFocus(timerCx, onlyIfBlurred));
    }
  }

  focusActiveInput(cx, extendedRetry = false) {
    if (this.closed || this.exiting) return;
    if (this.isModalPickerOpen()) {
      this.pickerInput?.focus?.();
      cx?.timer?.after?.(0, () => {
        if (!this.closed && this.isModalPickerOpen()) this.pickerInput?.focus?.();
      });
      return;
    }
    if (this.approvalFocused) {
      const mode = normalizeApprovalMode(this.session.activeApproval());
      if (mode === "editor") this.approvalEditor?.focus?.();
      else if (mode === "input") this.approvalInput?.focus?.();
      else this.handle?.focus?.();
      return;
    }
    this.focusComposerDeferred(cx, extendedRetry ? [0, 50, 120] : [0, 40]);
  }

  currentMathStyle() {
    const s = settings();
    const t = tokyoNightTheme(theme(), s?.dark !== false);
    const fontSize = Math.max(12.5, Math.min(14.5, Math.round((s?.ui_font_size || 13) * 0.78)));
    return {
      color: String(t?.foreground || "#c0caf5").trim().toLowerCase(),
      fontSize,
    };
  }

  copyCodeBlock(code, codeKey, cx) {
    cx.write_to_clipboard(code || "");
    this.copiedKey = codeKey;
    this.rebuildRows();
    this.preserveFocusAfterToggle(cx);
    cx.notify();
    cx.timer.after(1500, (timerCx) => {
      if (this.copiedKey === codeKey && !this.closed) {
        this.copiedKey = null;
        this.rebuildRows();
        timerCx.notify();
      }
    });
  }

  rebuildRows() {
    const s = settings();
    const fontSize = Math.max(12, Math.min(16, Math.round((s?.ui_font_size || 13) * 0.78)));
    const monoSize = Math.max(11, Math.min(14, Math.round((s?.font_size || 14) * 0.65)));
    const mathStyle = this.currentMathStyle();
    this._lastRenderedMathStyle = `${mathStyle.color}|${mathStyle.fontSize}`;
    this.rows = buildFlatRows(this.timeline.items, {
      cwd: this.timeline.meta.cwd || this.viewProps.cwd || "",
      homeDir: home(),
      widthPx: this.widthPx,
      fontSize: Math.max(12.5, Math.min(14.5, fontSize)),
      monoSize: Math.max(11, Math.min(13, monoSize)),
      collapsedCot: this.collapsedCot,
      cotDefaultCollapsed: this.cotDefaultCollapsed,
      expandedTools: this.expandedTools,
      toolsDefaultExpanded: this.toolsDefaultExpanded,
      expandedSkills: this.expandedSkills,
      copiedKey: this.copiedKey,
      mediaMeta: this.mediaMeta,
      fileExistsCache: this.fileExistsCache,
      mathCache: this.mathCache,
      mathColor: mathStyle.color,
      mathFontSize: mathStyle.fontSize,
      rowCache: this.rowCache,
      fileExistsVersion: this.fileExistsVersion,
      mediaVersion: this.mediaVersion,
      mathVersion: this.mathVersion,
      sessionStreaming: Boolean(this.timeline.meta?.streaming) && this.connState === "connected",
      now: Date.now(),
    });
    this.rowMap.clear();
    this.rowIndexMap.clear();
    for (let i = 0; i < this.rows.length; i++) {
      const r = this.rows[i];
      this.rowMap.set(r.key, r);
      this.rowIndexMap.set(r.key, i);
    }
    this.scrollWin.prefixDirty = true;
  }

  isViewportClearlyAboveBottom(threshold = 12) {
    const vp = this.scrollHandle?.viewport_size?.();
    const content = this.scrollHandle?.content_size?.();
    const offset = this.scrollHandle?.offset?.();
    if (!vp || !content || !offset || vp.height <= 0 || content.height <= vp.height + 1) return false;
    return offset.y + vp.height < content.height - threshold;
  }

  isViewportAtBottom(threshold = 16) {
    const vp = this.scrollHandle?.viewport_size?.();
    const content = this.scrollHandle?.content_size?.();
    const offset = this.scrollHandle?.offset?.();
    if (!vp || !content || !offset || vp.height <= 0 || content.height <= 0) return this.autoFollow;
    return offset.y + vp.height >= content.height - threshold;
  }

  rowTopOffset(index) {
    const arr = ensurePrefixHeights(this.scrollWin, this.rows);
    const clamped = Math.max(0, Math.min(this.rows.length, index));
    return arr[clamped];
  }

  visibleWindowBounds() {
    return computeVisibleWindowBounds(this.scrollWin, this.rows, this.autoFollow);
  }

  visibleRowsSlice() {
    const { start, end } = this.visibleWindowBounds();
    if (start === 0 && end === this.rows.length) return this.rows;
    return this.rows.slice(start, end);
  }

  reconcileAutoFollow(cx) {
    const atBottom = this.scrollWin.winEnd === null && this.isViewportAtBottom(16);
    if (atBottom && !this.autoFollow) {
      this.autoFollow = true;
      cx?.notify?.();
    } else if (!atBottom && this.isViewportClearlyAboveBottom(16) && this.autoFollow) {
      this.autoFollow = false;
      cx?.notify?.();
    }
  }

  syncWindowToScroll(cx, scrollDir = null) {
    if (this.closed || this.rows.length <= this.scrollWin.windowBaseSize) return false;
    const offset = this.scrollHandle?.offset?.();
    const vp = this.scrollHandle?.viewport_size?.();
    const content = this.scrollHandle?.content_size?.();
    const res = applyScrollSync(
      this.scrollWin,
      this.rows,
      { offset, viewport: vp, content },
      { pointerInContent: this.pointerInContent, scrollDir, autoFollow: this.autoFollow }
    );
    if (!res.changed) return false;
    if (typeof res.autoFollow === "boolean") this.autoFollow = res.autoFollow;
    cx?.notify?.();
    return true;
  }

  schedulePostWheelSync(cx) {
    if (this.scrollSyncTimer) {
      try {
        this.scrollSyncTimer.cancel?.();
      } catch {
        // Ignore completed timer.
      }
      this.scrollSyncTimer = null;
    }
    if (!cx?.timer?.after) return;
    this.scrollSyncTimer = cx.timer.after(120, (tCx) => {
      this.scrollSyncTimer = null;
      if (this.closed) return;
      const shifted = this.syncWindowToScroll(tCx);
      if (!shifted) this.reconcileAutoFollow(tCx);
    });
  }

  handleRowSizeChange(rowKey, size, cx) {
    if (this.closed || !size || size.height <= 0) return;
    const zoom = settings()?.zoom || 1;
    const measuredH = size.height / zoom;
    const offset = this.scrollHandle?.offset?.();
    const res = applyRowSizeChange(
      this.scrollWin,
      this.rows,
      this.rowIndexMap,
      rowKey,
      measuredH,
      offset ? offset.y : NaN,
      this.autoFollow
    );
    if (!res.measured) return;
    if (res.tailFollow) {
      this.scrollToBottom(cx);
      return;
    }
    if (res.driftChanged && !this.sizeChangeNotifyQueued && cx?.timer?.after) {
      this.sizeChangeNotifyQueued = true;
      cx.timer.after(0, (tCx) => {
        this.sizeChangeNotifyQueued = false;
        if (!this.closed) tCx.notify();
      });
    }
  }

  captureScrollAnchor(preferredKey = null) {
    if (this.rows.length === 0) return null;
    const { end: offsetEnd } = this.visibleWindowBounds();
    const atEnd = offsetEnd >= this.rows.length;
    if (atEnd && this.isViewportAtBottom()) return { followBottom: true, candidates: [] };
    const offset = this.scrollHandle?.offset?.();
    const vp = this.scrollHandle?.viewport_size?.();
    if (!offset || !vp || vp.height <= 0) return { followBottom: this.autoFollow && atEnd, candidates: [] };

    const scrollY = Math.max(0, (offset.y || 0) - this.scrollWin.topSpacerDrift);
    const topIdx = findRowIndexAtY(this.scrollWin, this.rows, scrollY);

    const candidates = [];
    const pushUnique = (k) => {
      if (k && !candidates.includes(k)) candidates.push(k);
    };
    if (preferredKey) pushUnique(preferredKey);
    const anchorRow = this.rows[topIdx];
    if (anchorRow) {
      pushUnique(anchorRow.key);
      if (anchorRow.toolId) pushUnique(`tool-hdr:${anchorRow.toolId}`);
      if (anchorRow.cotId) pushUnique(`cot-hdr:${anchorRow.cotId}`);
    }
    const isStableRow = (r) =>
      r && !["spacer", "tool-diff", "tool-out", "tool-more", "tool-file", "cot-line"].includes(r.kind);
    for (let i = topIdx - 1; i >= 0; i--) {
      if (isStableRow(this.rows[i])) {
        pushUnique(this.rows[i].key);
        break;
      }
    }
    for (let i = topIdx + 1; i < this.rows.length; i++) {
      if (isStableRow(this.rows[i])) {
        pushUnique(this.rows[i].key);
        break;
      }
    }
    return { followBottom: false, candidates };
  }

  restoreScrollAnchor(anchor, cx = null) {
    if (!anchor || this.rows.length === 0) return;
    this.scrollWin.topSpacerDrift = 0;
    if (anchor.followBottom) {
      this.scrollWin.winEnd = null;
      this.autoFollow = true;
      this.scrollToBottom(cx);
      return;
    }
    const total = this.rows.length;
    const base = this.scrollWin.windowBaseSize;
    for (const key of anchor.candidates || []) {
      const idx = this.rowIndexMap.get(key);
      if (idx === undefined) continue;
      let bounds = this.visibleWindowBounds();
      if (idx < bounds.start || idx >= bounds.end) {
        const maxStart = Math.max(0, total - base);
        const nextStart = Math.max(0, Math.min(maxStart, idx - Math.floor(base * 0.4)));
        const nextEnd = Math.min(total, nextStart + base);
        this.scrollWin.winStart = nextStart;
        this.scrollWin.winEnd = nextEnd >= total ? null : nextEnd;
        bounds = this.visibleWindowBounds();
      }
      // Uniform child index: [0]=topSpacer, [1..W]=rows, [W+1]=bottomSpacer
      const target = idx - bounds.start + 1;
      this.scrollHandle.scroll_to_item(target);
      cx?.timer?.after?.(0, () => {
        if (!this.closed) {
          try {
            const curBounds = this.visibleWindowBounds();
            if (idx >= curBounds.start && idx < curBounds.end) {
              this.scrollHandle.scroll_to_item(idx - curBounds.start + 1);
            }
          } catch {
            // Ignore transient scroll errors.
          }
        }
      });
      return;
    }
  }

  scrollToBottom(cx = null) {
    try {
      const total = this.rows.length;
      this.scrollWin.winEnd = null;
      this.scrollWin.winStart = Math.max(0, total - this.scrollWin.windowBaseSize);
      this.scrollWin.topSpacerDrift = 0;
      const { start, end } = this.visibleWindowBounds();
      const bottomChild = (end - start) + 1;
      this.scrollHandle?.scroll_to_item?.(bottomChild);
      if (cx?.timer?.after) {
        if (this.scrollBottomTimer) {
          try {
            this.scrollBottomTimer.cancel?.();
          } catch {
            // Ignore completed timer.
          }
          this.scrollBottomTimer = null;
        }
        this.scrollBottomTimer = cx.timer.after(24, () => {
          this.scrollBottomTimer = null;
          if (this.closed || !this.autoFollow) return;
          const bounds = this.visibleWindowBounds();
          const retryBottom = (bounds.end - bounds.start) + 1;
          try {
            this.scrollHandle?.scroll_to_item?.(retryBottom);
          } catch {
            // Ignore transient scroll errors.
          }
        });
      }
    } catch {
      // Ignore transient scroll errors.
    }
  }

  scrollToTop(cx = null) {
    try {
      this.autoFollow = false;
      this.scrollWin.winStart = 0;
      this.scrollWin.topSpacerDrift = 0;
      if (this.rows.length > this.scrollWin.windowBaseSize) {
        this.scrollWin.winEnd = this.scrollWin.windowBaseSize;
      } else {
        this.scrollWin.winEnd = null;
      }
      this.scrollHandle?.scroll_to_item?.(0);
      if (cx?.timer?.after) {
        cx.timer.after(24, () => {
          if (this.closed || this.autoFollow) return;
          try {
            this.scrollHandle?.scroll_to_item?.(0);
          } catch {
            // Ignore transient scroll errors.
          }
        });
      }
    } catch {
      // Ignore transient scroll errors.
    }
  }

  flashRowHighlight(rowKey, cx) {
    if (this.highlightTimer) {
      try {
        this.highlightTimer.cancel?.();
      } catch {
        // Ignore completed timer.
      }
      this.highlightTimer = null;
    }
    this.highlightedRowKey = rowKey || null;
    if (rowKey && cx?.timer?.after) {
      this.highlightTimer = cx.timer.after(2400, (timerCx) => {
        if (this.closed) return;
        this.highlightedRowKey = null;
        this.highlightTimer = null;
        timerCx.notify();
      });
    }
  }

  scrollToRowCentered(rowIndex, cx = null) {
    const total = this.rows.length;
    if (total === 0 || !Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= total) return;
    this.autoFollow = false;
    this.scrollWin.topSpacerDrift = 0;

    const base = this.scrollWin.windowBaseSize;
    if (total > base) {
      const half = Math.floor(base / 2);
      const nextStart = Math.max(0, Math.min(total - base, rowIndex - half));
      const nextEnd = Math.min(total, nextStart + base);
      this.scrollWin.winStart = nextStart;
      this.scrollWin.winEnd = nextEnd >= total ? null : nextEnd;
    } else {
      this.scrollWin.winStart = 0;
      this.scrollWin.winEnd = null;
    }

    const row = this.rows[rowIndex];
    if (row?.key) this.flashRowHighlight(row.key, cx);
    cx?.notify?.();

    const applyCenterScroll = () => {
      if (this.closed) return;
      const { start, end } = this.visibleWindowBounds();
      if (rowIndex < start || rowIndex >= end) return;
      const childIdx = rowIndex - start + 1;
      const totalChildren = (end - start) + 2;
      const vpH = Math.max(200, this.scrollHandle?.viewport_size?.()?.height || 600);
      const halfVp = vpH * 0.45;

      let heightAbove = getRowHeight(this.scrollWin, this.rows[rowIndex]) * 0.5;
      let aboveIdx = rowIndex;
      for (let i = rowIndex - 1; i >= start && heightAbove < halfVp; i--) {
        heightAbove += getRowHeight(this.scrollWin, this.rows[i]);
        aboveIdx = i;
      }

      let heightBelow = getRowHeight(this.scrollWin, this.rows[rowIndex]) * 0.5;
      let belowIdx = rowIndex;
      for (let i = rowIndex + 1; i < end && heightBelow < halfVp; i++) {
        heightBelow += getRowHeight(this.scrollWin, this.rows[i]);
        belowIdx = i;
      }

      const childAbove = aboveIdx - start + 1;
      const childBelow = belowIdx - start + 1;
      const fromBottom = childIdx < totalChildren / 2;

      try {
        // Push to the far rendered row first so GPUI's minimal-scroll reveals the centering offset without flashing spacers.
        const farRow = fromBottom ? Math.max(1, totalChildren - 2) : 1;
        this.scrollHandle?.scroll_to_item?.(farRow);
      } catch {
        // Ignore transient scroll errors.
      }
      if (cx?.timer?.after) {
        cx.timer.after(20, () => {
          if (this.closed || this.autoFollow) return;
          try {
            this.scrollHandle?.scroll_to_item?.(fromBottom ? childAbove : childBelow);
          } catch {
            // Ignore transient scroll errors.
          }
        });
      }
    };

    if (cx?.timer?.after) {
      cx.timer.after(0, applyCenterScroll);
    } else {
      applyCenterScroll();
    }
  }

  preserveFocusAfterToggle(cx) {
    if (!this.isModalPickerOpen() && !this.approvalFocused) this.focusComposerDeferred(cx);
  }

  copyLastAssistantMessage(cx) {
    const items = Array.isArray(this.timeline?.items) ? this.timeline.items : [];
    let text = "";
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]?.role === "assistant" && typeof items[i].text === "string" && items[i].text.trim()) {
        text = items[i].text;
        break;
      }
    }
    if (!text) {
      notify({ title: "Nothing to copy", body: "No assistant message yet.", level: "info", timeout: 1600 });
      return false;
    }
    cx.write_to_clipboard(text);
    notify({ title: "Copied last message", body: "", level: "info", timeout: 1400 });
    return true;
  }

  handleSelectionChange(sel, cx) {
    if (sel && typeof sel.text === "string" && sel.text.length > 0 && sel.text !== this.lastAutoCopiedText) {
      this.lastAutoCopiedText = sel.text;
      cx.write_to_clipboard(sel.text);
      notify({ title: "Copied!", body: "", level: "info", timeout: 1200 });
    }
  }

  handleRowClick(key, cx) {
    const row = this.rowMap.get(key);
    if (!row) return;
    if (row.kind === "skill-hdr") {
      const atBottom = this.isViewportAtBottom();
      if (this.expandedSkills.has(row.skillId)) this.expandedSkills.delete(row.skillId);
      else this.expandedSkills.add(row.skillId);
      this.rebuildRows();
      if (atBottom) {
        this.autoFollow = true;
        this.scrollToBottom(cx);
      }
      this.preserveFocusAfterToggle(cx);
      cx.notify();
      return;
    }
    if (row.kind === "cot-hdr") {
      const atBottom = this.isViewportAtBottom();
      if (this.collapsedCot.has(row.cotId)) this.collapsedCot.delete(row.cotId);
      else this.collapsedCot.add(row.cotId);
      this.rebuildRows();
      if (atBottom) {
        this.autoFollow = true;
        this.scrollToBottom(cx);
      }
      this.preserveFocusAfterToggle(cx);
      cx.notify();
      return;
    }
    if (row.kind === "tool-hdr" || row.kind === "tool-more") {
      const atBottom = this.isViewportAtBottom();
      const wasExpanded = this.expandedTools.has(row.toolId)
        ? !this.toolsDefaultExpanded
        : this.toolsDefaultExpanded;
      const hdrKey = `tool-hdr:${row.toolId}`;
      const prevHdrIdx = this.rowIndexMap.get(hdrKey);
      const offsetY = Math.max(0, this.scrollHandle?.offset?.()?.y || 0);
      const hdrAboveViewport =
        !atBottom &&
        wasExpanded &&
        row.kind === "tool-more" &&
        prevHdrIdx !== undefined &&
        this.rowTopOffset(prevHdrIdx) + this.scrollWin.topSpacerDrift + getRowHeight(this.scrollWin, this.rows[prevHdrIdx]) <= offsetY;

      if (this.expandedTools.has(row.toolId)) this.expandedTools.delete(row.toolId);
      else this.expandedTools.add(row.toolId);
      this.rebuildRows();
      if (atBottom) {
        this.autoFollow = true;
        this.scrollToBottom(cx);
      } else if (hdrAboveViewport) {
        const nextHdrIdx = this.rowIndexMap.get(hdrKey);
        const { start: offsetBase, end: offsetEnd } = this.visibleWindowBounds();
        if (nextHdrIdx !== undefined && nextHdrIdx >= offsetBase && nextHdrIdx < offsetEnd) {
          this.scrollHandle.scroll_to_item(nextHdrIdx - offsetBase + 1);
        }
      }
      this.preserveFocusAfterToggle(cx);
      cx.notify();
      return;
    }
    if (row.kind === "code-hdr") {
      this.copyCodeBlock(row.code || "", row.codeKey, cx);
      return;
    }
    if ((row.kind === "media-card" || row.kind === "tool-file") && row.filePath) {
      this.session.openFileInAutoFiles(row.filePath, cx);
    }
  }

  toggleAllCot(cx) {
    const anchor = this.captureScrollAnchor();
    this.cotDefaultCollapsed = !this.cotDefaultCollapsed;
    this.collapsedCot.clear();
    this.scrollWin.topSpacerDrift = 0;
    this.rebuildRows();
    this.restoreScrollAnchor(anchor, cx);
    this.preserveFocusAfterToggle(cx);
    cx.notify();
  }

  toggleAllTools(cx) {
    const anchor = this.captureScrollAnchor();
    this.toolsDefaultExpanded = !this.toolsDefaultExpanded;
    this.expandedTools.clear();
    this.scrollWin.topSpacerDrift = 0;
    this.rebuildRows();
    this.restoreScrollAnchor(anchor, cx);
    this.preserveFocusAfterToggle(cx);
    cx.notify();
  }

  openUsagePanel(cx) {
    this.picker = null;
    this.usagePanel = {
      loading: true,
      error: "",
      data: this.usagePanel?.data || null,
      fetchedAt: Date.now(),
    };
    this.refreshUsagePanel(cx);
  }

  refreshUsagePanel(cx) {
    if (!this.usagePanel) return;
    const reqSeq = ++this.usageReqSeq;
    this.usagePanel = {
      ...this.usagePanel,
      loading: true,
      error: "",
    };
    cx.notify();

    if (!this.client?.connected || !this.sessionId) {
      this.usagePanel = {
        ...this.usagePanel,
        loading: false,
        error: "Agent session is not connected.",
      };
      cx.notify();
      return;
    }

    const sid = this.sessionId;
    cx.spawn(async (taskCx) => {
      try {
        const res = await this.client.request(
          "get_usage",
          { sessionId: sid },
          { cx: taskCx, timeoutMs: 15000 }
        );
        if (this.closed || !this.usagePanel || this.usageReqSeq !== reqSeq) return;
        this.usagePanel = {
          loading: false,
          error: "",
          data: res || null,
          fetchedAt: Date.now(),
        };
      } catch (err) {
        if (this.closed || !this.usagePanel || this.usageReqSeq !== reqSeq) return;
        this.usagePanel = {
          ...this.usagePanel,
          loading: false,
          error: String(err?.message ?? err),
          fetchedAt: Date.now(),
        };
      }
      if (!this.closed) taskCx.notify();
    });
  }

  closeUsagePanel(cx) {
    if (!this.usagePanel) return;
    this.usageReqSeq += 1;
    this.usagePanel = null;
    this.focusComposerDeferred(cx);
    cx.notify();
  }

  handleEscapeAction(cx) {
    if (this.picker) {
      const isInline =
        this.picker.kind === "command" ||
        this.picker.kind === "file" ||
        this.picker.kind === "path" ||
        this.picker.kind === "search-inline";
      this.pickers.close(cx, !isInline);
      return;
    }
    if (this.usagePanel) {
      this.closeUsagePanel(cx);
      return;
    }
    if (this.session.activeApproval()) {
      this.session.cancelApproval(cx);
      return;
    }
    if (this.timeline.meta.streaming) {
      this.session.abortTurn(cx);
    }
  }

  handleTabAction(cx) {
    this.lastTabKeyAt = Date.now();
    if (this.picker) {
      const item = this.picker.filtered[this.picker.selectedIndex];
      if (item !== undefined) this.pickers.confirmPickerItem(item, cx);
      else this.input.focus();
      return;
    }
    this.pickers.completePathFromComposer(cx);
    this.focusComposerDeferred(cx);
  }

  handleShiftTabAction(cx) {
    this.lastTabKeyAt = Date.now();
    this.session.cycleThinkingEffort(cx);
    if (!this.isModalPickerOpen()) this.focusComposerDeferred(cx);
  }

  // Only handles what GPUI key actions cannot express: approval card digits/nav and blurred type-to-focus.
  handleKeyDown(e, cx) {
    const key = e.key;
    const mods = e.modifiers || {};

    if (key === "enter" && mods.shift && !mods.alt && !mods.control) {
      this.allowNextNewline = true;
      this.lastPickerBeforeNewline = null;
      return;
    }

    const approval = this.session.activeApproval();
    if (approval && !this.picker) {
      const mode = normalizeApprovalMode(approval);
      if (mode === "editor" && key === "enter" && mods.control) {
        cx.stop_propagation();
        this.session.submitApprovalText(cx);
        return;
      }
      if (mode === "choice" && (!this.composerFocused || this.approvalFocused)) {
        const opts = normalizeApprovalOptions(approval);
        if (key === "up" && !mods.control && !mods.alt && opts.length > 0) {
          cx.stop_propagation();
          this.approvalSelectedIndex = (this.approvalSelectedIndex - 1 + opts.length) % opts.length;
          cx.notify();
          return;
        }
        if (key === "down" && !mods.control && !mods.alt && opts.length > 0) {
          cx.stop_propagation();
          this.approvalSelectedIndex = (this.approvalSelectedIndex + 1) % opts.length;
          cx.notify();
          return;
        }
        if (key === "enter" && !mods.shift && !mods.control && !mods.alt && opts.length > 0) {
          cx.stop_propagation();
          this.session.submitApprovalOption(opts[this.approvalSelectedIndex] || opts[0], cx);
          return;
        }
        if (!mods.control && !mods.alt && !mods.shift && /^[1-9]$/.test(key)) {
          const idx = Number.parseInt(key, 10) - 1;
          if (idx >= 0 && idx < opts.length) {
            cx.stop_propagation();
            this.session.submitApprovalOption(opts[idx], cx);
            return;
          }
        }
      }
    }

    if (
      !this.composerFocused &&
      !this.approvalFocused &&
      !this.isModalPickerOpen() &&
      !mods.control &&
      !mods.alt &&
      !mods.platform &&
      typeof e.key_char === "string" &&
      e.key_char.length > 0 &&
      e.key_char >= " "
    ) {
      cx.stop_propagation();
      const cur = this.input.value();
      const sel = this.input.selected_range();
      const start = sel && Number.isFinite(sel.start) ? Math.max(0, Math.min(sel.start, cur.length)) : cur.length;
      const end = sel && Number.isFinite(sel.end) ? Math.max(start, Math.min(sel.end, cur.length)) : start;
      this.input.focus();
      this.composer.setValue(cur.slice(0, start) + e.key_char + cur.slice(end), start + e.key_char.length, false);
      cx.notify();
    }
  }

  render(cx) {
    const allPanes = panes();
    let myPane = this.paneKey ? allPanes.find((p) => p.pane === this.paneKey) : null;
    let resolvedPane = myPane ? this.paneKey : this.registry.resolvePaneKey();
    if (!myPane && resolvedPane) {
      myPane = allPanes.find((p) => p.pane === resolvedPane) || null;
    }
    const curFocus = focused();
    const activeTabId =
      curFocus?.tab || spaces().find((sp) => sp.active)?.tabs?.find((tb) => tb.active)?.id || "";
    const isMyTabActive = Boolean(myPane && activeTabId && myPane.tab === activeTabId);
    let isOnlyPaneInTab = false;
    if (isMyTabActive) {
      let tabPaneCount = 0;
      for (let i = 0; i < allPanes.length; i++) {
        if (allPanes[i].tab === activeTabId && ++tabPaneCount > 1) break;
      }
      isOnlyPaneInTab = tabPaneCount === 1;
    }
    const isPaneFocused = Boolean(
      myPane && isMyTabActive && (myPane.focused || curFocus?.pane === resolvedPane || isOnlyPaneInTab)
    );
    const prevTabActive = this.wasTabActive;
    const prevPaneFocused = this.wasPaneFocused;
    this.wasTabActive = isMyTabActive;
    this.wasPaneFocused = isPaneFocused;
    if (
      isMyTabActive &&
      isPaneFocused &&
      (!prevTabActive || !prevPaneFocused) &&
      !this.externalEditorActive &&
      !this.approvalFocused &&
      !this.isModalPickerOpen()
    ) {
      this.focusComposerDeferred(cx);
    }

    const s = settings();
    const t = tokyoNightTheme(theme(), s?.dark !== false);
    const curMathStyleKey = `${String(t?.foreground || "#c0caf5").trim().toLowerCase()}|${Math.max(12.5, Math.min(14.5, Math.round((s?.ui_font_size || 13) * 0.78)))}`;
    if (curMathStyleKey !== this._lastRenderedMathStyle) {
      this.rebuildRows();
      if (!checking() && this.client?.connected) {
        this.session.scheduleMathResolve(cx);
      }
    }
    const layoutKey = shared("layout") ?? "__default__";
    if (layoutKey !== this._cachedLayoutKey) {
      this._cachedLayoutKey = layoutKey;
      this._cachedHasPaneHeader = layoutHasPaneHeader(layout());
    }
    const hasPaneHeader = this._cachedHasPaneHeader;
    const fontSize = Math.max(12.5, Math.min(14.5, Math.round((s?.ui_font_size || 13) * 0.78)));
    this.composerFontSize = fontSize;
    const monoSize = Math.max(11, Math.min(13, Math.round((s?.font_size || 14) * 0.65)));
    const monoFamily = s?.font_family || s?.font || "FiraCode Nerd Font";
    const streaming = Boolean(this.timeline.meta.streaming) && this.connState === "connected";
    const homeDir = home();
    const queueStrip = renderQueueStrip(this, t);
    const approvalReq = this.session.activeApproval();
    const approvalCard = approvalReq
      ? renderApprovalCard(approvalReq, t, {
          pendingCount: (this.timeline.meta.pendingRequests || []).length,
          selectedIndex: this.approvalSelectedIndex,
          approvalInput: this.approvalInput,
          approvalEditor: this.approvalEditor,
          fontSize,
          monoFamily,
          onSelectOption: (opt, idx, clickCx) => {
            this.approvalSelectedIndex = idx;
            this.session.submitApprovalOption(opt, clickCx);
          },
          onSubmitText: (clickCx) => this.session.submitApprovalText(clickCx),
          onCancel: (clickCx) => this.session.cancelApproval(clickCx),
          onFocusCard: (clickCx) => {
            this.approvalFocused = true;
            const mode = normalizeApprovalMode(approvalReq);
            if (mode === "editor") this.approvalEditor.focus();
            else if (mode === "input") this.approvalInput.focus();
            else this.handle.focus();
            clickCx.notify();
          },
        })
      : null;

    const activeModelRef = formatModelLabel(this.timeline.meta.model);
    const pickerCard = this.picker
      ? renderInlinePicker(this.picker, t, {
          pickerInput: this.pickerInput,
          fontSize,
          monoFamily,
          activeModelRef: activeModelRef === "—" ? "" : activeModelRef,
          onPick: (item, idx, clickCx) => {
            if (this.picker) this.picker.selectedIndex = idx;
            this.pickers.confirmPickerItem(item, clickCx);
          },
          onClose: (clickCx) => {
            const isInline =
              this.picker?.kind === "command" ||
              this.picker?.kind === "file" ||
              this.picker?.kind === "path" ||
              this.picker?.kind === "search-inline";
            this.pickers.close(clickCx, !isInline);
          },
          onPickerAction: (action, actCx) => this.pickers.handleAction(action, actCx),
        })
      : null;

    const usageCard = this.usagePanel
      ? renderUsagePanel(this.usagePanel, t, {
          harness: this.timeline.meta.harness || this.viewProps.harness || "",
          monoFamily,
          onRefresh: (clickCx) => this.refreshUsagePanel(clickCx),
          onClose: (clickCx) => this.closeUsagePanel(clickCx),
        })
      : null;

    const showCtrlCHint = this.ctrlCPendingUntil > Date.now();
    const attachmentStrip = renderAttachmentStrip(this, t, monoFamily);
    const { start: winStart, end: winEnd, topSpacerH, bottomSpacerH } = this.visibleWindowBounds();
    this.scrollWin.topSpacerHeight = topSpacerH;
    const hasHiddenAfter = winEnd < this.rows.length;
    const visibleRows =
      winStart === 0 && winEnd === this.rows.length ? this.rows : this.rows.slice(winStart, winEnd);
    const showTopBar = !hasPaneHeader || this.connState !== "connected";
    const rowCtx = createRowRenderContext({
      fontSize,
      monoSize,
      monoFamily,
      homeDir,
      highlightedRowKey: this.highlightedRowKey,
      onRowClick: this._onRowClick,
      onLinkClick: this._onLinkClick,
      onSelectionChange: this._onSelectionChange,
      onRowSizeChange: this._onRowSizeChange,
      onCopyCode: this._onCopyCode,
    });
    const renderedRows = new Array(visibleRows.length);
    for (let i = 0; i < visibleRows.length; i++) {
      renderedRows[i] = renderTimelineRow(visibleRows[i], t, rowCtx);
    }
    const sentinelIndex = renderedRows.length + 1;
    this.lastRenderedChildCount = sentinelIndex + 1;
    const showLatestPill =
      this.rows.length > 0 &&
      (hasHiddenAfter || !this.autoFollow || this.isViewportClearlyAboveBottom(16));
    if (sentinelIndex !== this.lastRenderedSentinelIndex) {
      this.lastRenderedSentinelIndex = sentinelIndex;
      if (this.autoFollow && renderedRows.length > 0) {
        cx.timer.after(0, (timerCx) => {
          if (!this.closed && this.autoFollow) this.scrollToBottom(timerCx);
        });
      }
    }

    return v_flex()
      .id("kelpie-root")
      .size_full()
      .min_h(0)
      .min_w(0)
      .overflow_hidden()
      .bg(t.background)
      .font_family(monoFamily)
      .text_color(t.foreground)
      .track_focus(this.handle)
      .key_context("Kelpie")
      .on_action("kelpie.model_ref_picker", (_e, actCx) => {
        if (this.picker?.kind === "model-ref") this.pickers.close(actCx, true);
        else this.pickers.openModelRefPicker(actCx);
      })
      .on_action("kelpie.model_switch_picker", (_e, actCx) => {
        if (this.picker?.kind === "model-switch") this.pickers.close(actCx, true);
        else this.pickers.openModelSwitchPicker(actCx);
      })
      .on_action("kelpie.toggle_cot", (_e, actCx) => this.toggleAllCot(actCx))
      .on_action("kelpie.toggle_tools", (_e, actCx) => this.toggleAllTools(actCx))
      .on_action("kelpie.open_editor", (_e, actCx) => this.composer.openExternalEditor(actCx))
      .on_action("kelpie.copy_last", (_e, actCx) => this.copyLastAssistantMessage(actCx))
      .on_action("kelpie.scroll_bottom", (_e, actCx) => {
        this.autoFollow = true;
        this.scrollToBottom(actCx);
        actCx.notify();
      })
      .on_action("kelpie.scroll_top", (_e, actCx) => {
        this.scrollToTop(actCx);
        actCx.notify();
      })
      .on_action("kelpie.cycle_effort", (_e, actCx) => this.handleShiftTabAction(actCx))
      .on_action("kelpie.escape", (_e, actCx) => this.handleEscapeAction(actCx))
      .on_mouse_down("left", (_e, clickCx) => {
        if (!this.isModalPickerOpen() && !this.approvalFocused) this.focusComposerDeferred(clickCx);
      })
      .on_size_change((size, szCx) => {
        const zoom = s?.zoom || 1;
        const logicalW = Math.round((size.width || 800) / zoom);
        const clampedW = Math.max(280, logicalW);
        if (Math.abs(clampedW - this.widthPx) > 8) {
          this.widthPx = clampedW;
          clearScrollMeasurements(this.scrollWin);
          this.rebuildRows();
          szCx.notify();
        }
      })
      .on_key_down((e, keyCx) => this.handleKeyDown(e, keyCx))
      .when(showTopBar, (el) => el.child(renderTopBar(this, t, monoFamily, hasPaneHeader)))
      .child(
        div()
          .id("kelpie-timeline-wrap")
          .flex_1()
          .min_h(0)
          .min_w(0)
          .relative()
          .on_mouse_down("left", (e) => {
            const zoom = s?.zoom || 1;
            const localX = e?.local_position?.x;
            const boundsW = e?.bounds?.width;
            if (Number.isFinite(localX) && Number.isFinite(boundsW) && (boundsW - localX) / zoom <= 22) {
              this.pointerInScrollbar = true;
              this.pointerInContent = false;
            } else {
              this.pointerInScrollbar = false;
              this.pointerInContent = true;
            }
          })
          .on_window_mouse_move((e, moveCx) => {
            if (!this.pointerInScrollbar && !this.pointerInContent) return;
            if (e?.pressed_button !== "left") {
              this.pointerInScrollbar = false;
              this.pointerInContent = false;
              return;
            }
            if (!this.pointerInScrollbar) return;
            const now = Date.now();
            if (now - this.lastScrollDragCheckAt < 32) return;
            this.lastScrollDragCheckAt = now;
            const shifted = this.syncWindowToScroll(moveCx);
            if (!shifted) this.reconcileAutoFollow(moveCx);
          })
          .on_window_mouse_up("left", (_e, upCx) => {
            const wasScrollbar = this.pointerInScrollbar;
            const wasActive = wasScrollbar || this.pointerInContent;
            this.pointerInScrollbar = false;
            this.pointerInContent = false;
            if (wasActive) this.syncWindowToScroll(upCx);
            if (wasScrollbar && upCx?.timer?.after) {
              upCx.timer.after(0, (tCx) => {
                if (this.closed) return;
                const shifted = this.syncWindowToScroll(tCx);
                if (!shifted) this.reconcileAutoFollow(tCx);
              });
            }
          })
          .on_scroll_wheel((e, wheelCx) => {
            const dy = e?.delta?.y || 0;
            const scrollDir = dy > 0 ? "up" : dy < 0 ? "down" : null;
            if (dy > 2 && this.autoFollow) {
              this.autoFollow = false;
              wheelCx.notify();
            } else if (dy < -2 && !this.autoFollow && !hasHiddenAfter) {
              const offset = this.scrollHandle.offset();
              const vp = this.scrollHandle.viewport_size();
              const content = this.scrollHandle.content_size();
              if (content.height > 0 && offset.y + vp.height >= content.height - 16) {
                this.autoFollow = true;
                wheelCx.notify();
              }
            }
            this.syncWindowToScroll(wheelCx, scrollDir);
            this.schedulePostWheelSync(wheelCx);
          })
          .when(this.rows.length === 0, (el) => el.child(renderEmptyState(this, t)))
          .when(this.rows.length > 0, (el) =>
            el.child(
              v_flex()
                .id("kelpie-timeline")
                .size_full()
                .min_w(0)
                .overflow_y_scrollbar()
                .track_scroll(this.scrollHandle)
                .child(div().id("kelpie-spacer-top").h(topSpacerH).w_full().flex_none())
                .children(renderedRows)
                .child(div().id("kelpie-spacer-bottom").h(bottomSpacerH).w_full().flex_none())
            )
          )
          .when(showLatestPill, (el) =>
            el.child(
              h_flex()
                .id("kelpie-latest-pill")
                .absolute()
                .bottom(10)
                .right(18)
                .h(26)
                .px(10)
                .gap(5)
                .items_center()
                .rounded(13)
                .bg(t.popover)
                .border_1()
                .border_color(t.accent + "77")
                .shadow_sm()
                .text_size(11.5)
                .font_medium()
                .text_color(t.accent)
                .cursor_pointer()
                .opacity(0.95)
                .transition("opacity", { duration: 160, easing: "ease-out" })
                .hover((st) => st.bg(t.hover).opacity(1))
                .on_click((_e, clickCx) => {
                  this.autoFollow = true;
                  this.scrollToBottom(clickCx);
                  clickCx.notify();
                })
                .child("Latest ↓")
            )
          )
      )
      .when(Boolean(queueStrip), (el) => el.child(queueStrip))
      .when(Boolean(approvalCard), (el) => el.child(approvalCard))
      .when(Boolean(usageCard), (el) => el.child(usageCard))
      .when(Boolean(pickerCard), (el) => el.child(pickerCard))
      .child(
        div()
          .flex_none()
          .px(16)
          .pt(6)
          .pb(8)
          .child(
            div()
              .relative()
              .w_full()
              .rounded(10)
              .bg(t.surface)
              .border_1()
              .border_color(this.composerFocused ? t.accent + "cc" : t.border)
              .shadow_sm()
              .overflow_hidden()
              .when(Boolean(attachmentStrip), (el) => el.child(attachmentStrip))
              .child(
                h_flex()
                  .w_full()
                  .px(10)
                  .py(6)
                  .gap(8)
                  .items_end()
                  .on_mouse_down("left", (_e, clickCx) => {
                    clickCx.stop_propagation();
                    this.input.focus();
                  })
                  .child(
                    div()
                      .id("kelpie-composer-wrap")
                      .flex_1()
                      .min_w(0)
                      .min_h(26)
                      .flex()
                      .items_center()
                      .on_size_change((size) => {
                        const rawW = size?.width || 0;
                        if (rawW > 0 && Math.abs(rawW - this.composerWindowWidthPx) >= 1) {
                          this.composerWindowWidthPx = rawW;
                        }
                      })
                      .key_context("KelpieComposer")
                      .on_action("kelpie.tab", (_e, actCx) => this.handleTabAction(actCx))
                      .on_action("kelpie.cycle_effort", (_e, actCx) => this.handleShiftTabAction(actCx))
                      .on_action("kelpie.composer_up", (_e, actCx) => this.composer.handleArrow("up", actCx))
                      .on_action("kelpie.composer_down", (_e, actCx) => this.composer.handleArrow("down", actCx))
                      .on_action("kelpie.composer_enter", (_e, actCx) => this.composer.handleEnter(false, actCx))
                      .on_action("kelpie.composer_followup", (_e, actCx) => this.composer.handleEnter(true, actCx))
                      .on_action("kelpie.composer_newline", (_e, actCx) => this.composer.handleCtrlJ(actCx))
                      .on_action("kelpie.composer_delete_word", (_e, actCx) => this.composer.handleCtrlW(actCx))
                      .on_action("kelpie.composer_ctrl_c", (_e, actCx) => this.composer.handleCtrlC(actCx))
                      .on_action("kelpie.composer_ctrl_d", (_e, actCx) => this.composer.handleCtrlD(actCx))
                      .on_action("kelpie.composer_paste", (_e, actCx) => this.composer.handlePaste(actCx))
                      .on_action("kelpie.escape", (_e, actCx) => this.handleEscapeAction(actCx))
                      .on_action("kelpie.open_editor", (_e, actCx) => this.composer.openExternalEditor(actCx))
                      .on_action("kelpie.toggle_tools", (_e, actCx) => this.toggleAllTools(actCx))
                      .child(
                        Textarea.new(this.input)
                          .w_full()
                          .font_family(monoFamily)
                          .text_size(fontSize)
                          .text_color(t.foreground)
                      )
                  )
                  .when(streaming, (el) =>
                    el.child(
                      h_flex()
                        .id("kelpie-stop-btn")
                        .tab_stop(false)
                        .flex_none()
                        .h(26)
                        .px(9)
                        .items_center()
                        .rounded(6)
                        .bg(t.ansi1 + "22")
                        .border_1()
                        .border_color(t.ansi1 + "55")
                        .text_size(11)
                        .font_medium()
                        .text_color(t.ansi1)
                        .cursor_pointer()
                        .transition("opacity", { duration: 140, easing: "ease-out" })
                        .hover((st) => st.bg(t.ansi1 + "36"))
                        .on_click((_e, clickCx) => {
                          clickCx.stop_propagation();
                          this.session.abortTurn(clickCx);
                        })
                        .child("Stop")
                    )
                  )
                  .child(
                    h_flex()
                      .id("kelpie-send-btn")
                      .tab_stop(false)
                      .flex_none()
                      .h(26)
                      .px(10)
                      .items_center()
                      .rounded(6)
                      .bg(streaming ? t.ansi6 || t.solid : t.solid)
                      .text_size(11)
                      .font_semibold()
                      .text_color(t.solid_foreground)
                      .cursor_pointer()
                      .opacity(this.composerFocused ? 1 : 0.85)
                      .transition("opacity", { duration: 140, easing: "ease-out" })
                      .hover((st) => st.opacity(0.92))
                      .on_click((_e, clickCx) => {
                        clickCx.stop_propagation();
                        this.session.submitFromComposer(false, clickCx);
                      })
                      .child(
                        streaming
                          ? this.timeline.meta.capabilities?.supportsSteer
                            ? "Steer"
                            : "Queue"
                          : "Send"
                      )
                  )
              )
          )
          .when(showCtrlCHint, (el) =>
            el.child(
              div()
                .pt(3)
                .px(4)
                .text_size(10.5)
                .text_color(t.dim)
                .child("Press Ctrl+C again to exit")
            )
          )
      )
      .child(renderTelemetryBar(this, t));
  }
}
