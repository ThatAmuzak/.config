import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Textarea, TextareaState, ScrollHandle } from "gpui-base";
import * as fs from "fs/promises";
import os from "os";
import {
  appHome,
  checking,
  exec,
  focused,
  home,
  layout,
  nextCommand,
  notify,
  panes,
  props,
  readTextFile,
  run,
  setShared,
  settings,
  shared,
  spaces,
  terminals,
  theme,
  window as herdrWindow,
  writeTextFile,
} from "herdr";
import { DaemonClient } from "./daemon-client.js";
import {
  buildFlatRows,
  buildGitStatusTokens,
  collectCandidateFilePaths,
  collectUnresolvedMediaPaths,
  folderDisplay,
  formatCacheHit,
  formatCost,
  formatModelLabel,
  formatTokens,
  formatTps,
  harnessAccentColor,
  harnessIconPath,
  isMediaFilePath,
  normSlashes,
  parseGitStatusPorcelain,
  resolvePath,
  tokyoNightTheme,
} from "./format.js";
import { renderApprovalCard, renderInlinePicker } from "./overlays.js";
import {
  commonPrefix,
  computeComposerWrapCols,
  createPathPickerState,
  deletePrevWord,
  detectComposerTrigger,
  extractPathToken,
  filterCommands,
  filterPathEntries,
  fuzzyFilter,
  mergeCommands,
  moveCursorVertically,
  normalizeApprovalMode,
  normalizeApprovalOptions,
  parseCommandArgv,
  resolvePathAccept,
  stripInsertedNewline,
} from "./pickers.js";
import { renderTimelineRow } from "./rows.js";
import { applyEvent, applySnapshot, createTimelineState } from "./timeline-state.js";

const SHARED_PANES_KEY = "unified-agent.panes";
const SHARED_SESSIONS_KEY = "unified-agent.sessions";
const SHARED_FLIPS_KEY = "unified-agent.flips";
const SHARED_PENDING_CLOSES_KEY = "unified-agent.pendingCloses";
const PANE_CLAIMS_KEY = Symbol.for("herdr.unifiedAgent.paneClaims.v1");
const MAX_HISTORY = 100;
const CTRL_C_EXIT_WINDOW_MS = 2000;
const OPEN_MEDIA_WIN_SCRIPT =
  'const {spawnSync}=require("child_process");' +
  'const target=process.argv[1];' +
  'const env={...process.env,UA_OPEN_PATH:target};' +
  'let r=spawnSync("pwsh",["-NoProfile","-NonInteractive","-Command","Start-Process -FilePath $env:UA_OPEN_PATH"],{env,windowsHide:true,encoding:"utf8"});' +
  'if(r.error&&r.error.code==="ENOENT"){r=spawnSync("powershell",["-NoProfile","-NonInteractive","-Command","Start-Process -FilePath $env:UA_OPEN_PATH"],{env,windowsHide:true,encoding:"utf8"});}' +
  'if(r.error){console.error(r.error.message);process.exit(1);}' +
  'if(r.stderr)process.stderr.write(r.stderr);' +
  'process.exit(r.status??0);';
const RESOLVE_MEDIA_FALLBACK_SCRIPT =
  'import(require("url").pathToFileURL(process.argv[1]).href).then(({resolveLocalMediaFile})=>{' +
  'const req=JSON.parse(process.argv[2]);const items={};' +
  'for(const p of req.paths||[]){items[p]=resolveLocalMediaFile({filePath:p,cwd:req.cwd||"",cacheDir:req.cacheDir,appHome:req.appHome});}' +
  'console.log(JSON.stringify({items}));' +
  '}).catch(err=>{console.error(err.message||String(err));process.exit(1);});';
const CHECK_FILES_EXISTS_SCRIPT =
  'const fs=require("fs");' +
  'const paths=JSON.parse(process.argv[1]||"[]");' +
  'const out={};' +
  'for(const p of paths){' +
  'try{const st=fs.statSync(p);out[p]={exists:true,isFile:st.isFile()};}' +
  'catch{out[p]={exists:false,isFile:false};}' +
  '}' +
  'console.log(JSON.stringify(out));';
const RESTORE_CLOSE_SCRIPT =
  'const {execFileSync}=require("child_process");' +
  'const [paneKey,shellPaneId,termId]=process.argv.slice(1);' +
  'const run=(cmd,args)=>{try{execFileSync("herdr-app",["do",cmd,JSON.stringify(args)],{stdio:"ignore",timeout:5000,windowsHide:true});return true}catch{return false}};' +
  'if(run("pane.close",{pane:paneKey})){' +
  'setTimeout(()=>{' +
  'if(shellPaneId)run("pane.focus",{pane:shellPaneId});' +
  'if(termId)run("terminal.send_key",{keys:"ctrl-l",terminal:termId});' +
  '},220);}';

function composerBindings(keystroke, action) {
  return [
    { keystroke, action, context: "UnifiedAgentComposer" },
    { keystroke, action, context: "UnifiedAgentComposer > Input" },
    { keystroke, action, context: "UnifiedAgentComposer > Textarea" },
    { keystroke, action, context: "UnifiedAgentComposer > TextInput" },
    { keystroke, action, context: "UnifiedAgentComposer && Input" },
    { keystroke, action, context: "UnifiedAgentComposer && Textarea" },
    { keystroke, action, context: "UnifiedAgentComposer && TextInput" },
  ];
}

function pickerBindings(keystroke, action) {
  return [
    { keystroke, action, context: "UnifiedAgentPicker" },
    { keystroke, action, context: "UnifiedAgentPicker > Input" },
    { keystroke, action, context: "UnifiedAgentPicker > Textarea" },
    { keystroke, action, context: "UnifiedAgentPicker > TextInput" },
    { keystroke, action, context: "UnifiedAgentPicker && Input" },
    { keystroke, action, context: "UnifiedAgentPicker && Textarea" },
    { keystroke, action, context: "UnifiedAgentPicker && TextInput" },
  ];
}

function detectPlatform() {
  const winPlat = String(
    typeof herdrWindow === "function" ? herdrWindow()?.platform || "" : ""
  ).toLowerCase();
  if (winPlat === "windows" || winPlat === "win32") return "windows";
  if (winPlat === "macos" || winPlat === "darwin") return "macos";
  if (winPlat === "linux") return "linux";
  const osPlat = String(os?.platform?.() || "").toLowerCase();
  if (osPlat === "win32" || osPlat === "windows") return "windows";
  if (osPlat === "darwin" || osPlat === "macos") return "macos";
  return osPlat || "linux";
}

const MOD_KEYBINDINGS = [
  { keystroke: "ctrl-p", action: "ua.model_ref_picker", context: "UnifiedAgent" },
  { keystroke: "ctrl-l", action: "ua.model_switch_picker", context: "UnifiedAgent" },
  { keystroke: "ctrl-t", action: "ua.toggle_cot", context: "UnifiedAgent" },
  { keystroke: "ctrl-o", action: "ua.toggle_tools", context: "UnifiedAgent" },
  ...composerBindings("ctrl-o", "ua.toggle_tools"),
  ...pickerBindings("ctrl-o", "ua.toggle_tools"),
  { keystroke: "ctrl-g", action: "ua.open_editor", context: "UnifiedAgent" },
  ...composerBindings("ctrl-g", "ua.open_editor"),
  { keystroke: "ctrl-x", action: "ua.copy_last", context: "UnifiedAgent" },
  ...composerBindings("ctrl-x", "ua.copy_last"),
  { keystroke: "ctrl-end", action: "ua.scroll_bottom", context: "UnifiedAgent" },
  ...composerBindings("ctrl-end", "ua.scroll_bottom"),
  { keystroke: "ctrl-home", action: "ua.scroll_top", context: "UnifiedAgent" },
  ...composerBindings("ctrl-home", "ua.scroll_top"),
  { keystroke: "shift-tab", action: "ua.cycle_effort", context: "UnifiedAgent" },
  ...composerBindings("shift-tab", "ua.cycle_effort"),
  ...pickerBindings("shift-tab", "ua.cycle_effort"),
  { keystroke: "escape", action: "ua.escape", context: "UnifiedAgent" },
  ...composerBindings("escape", "ua.escape"),
  ...composerBindings("tab", "ua.tab"),
  ...pickerBindings("tab", "ua.tab"),
  ...composerBindings("up", "ua.composer_up"),
  ...composerBindings("down", "ua.composer_down"),
  ...composerBindings("enter", "ua.composer_enter"),
  ...composerBindings("alt-enter", "ua.composer_followup"),
  ...composerBindings("ctrl-j", "ua.composer_newline"),
  ...composerBindings("ctrl-w", "ua.composer_delete_word"),
  ...composerBindings("ctrl-c", "ua.composer_ctrl_c"),
  ...composerBindings("ctrl-d", "ua.composer_ctrl_d"),
  ...composerBindings("ctrl-v", "ua.composer_paste"),
  ...pickerBindings("up", "ua.picker_up"),
  ...pickerBindings("down", "ua.picker_down"),
  ...pickerBindings("enter", "ua.picker_enter"),
  ...pickerBindings("escape", "ua.picker_escape"),
];

let keybindingsInstalled = false;

const MODULE_GEN = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

function paneClaimsMap() {
  return (globalThis[PANE_CLAIMS_KEY] ??= new Map());
}

let nextInstanceSeq = 1;

function activeSpaceId() {
  const f = focused();
  if (f?.space) return f.space;
  return spaces().find((s) => s.active)?.id || "";
}

function activeFallbackCwd() {
  const f = focused();
  if (f?.cwd) return f.cwd;
  const sp = spaces().find((s) => s.active);
  return sp?.folder || home();
}

function layoutHasPaneHeader(node) {
  if (!node || typeof node !== "object") return false;
  if (
    node.content?.tab === "active" &&
    node.content?.pane?.header?.content?.mod === "sheet-pane-files"
  ) {
    return true;
  }
  if (Array.isArray(node.children)) {
    return node.children.some((c) => layoutHasPaneHeader(c));
  }
  return false;
}

export default class UnifiedAgent extends View {
  init(_props, cx) {
    this.viewProps = props() || {};
    this.instanceId = `ua-${Date.now()}-${nextInstanceSeq++}`;
    this.timeline = createTimelineState();
    this.rows = [];
    this.rowMap = new Map();
    this.rowIndexMap = new Map();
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
    this.expandedFileGroups = new Set();
    this.copiedKey = null;
    this.promptHistory = [];
    this.historyIndex = -1;
    this.historyDraft = "";
    this.composerFocused = true;
    this.sending = false;
    this.lastSendAt = 0;
    this.initialPromptSent = false;
    this.paneKey = this.viewProps.pane || null;
    if (this.paneKey) {
      paneClaimsMap().set(this.paneKey, {
        id: this.instanceId,
        gen: MODULE_GEN,
        alive: () => !this.closed,
      });
    }
    this.paneClaimRetries = 0;
    this.exiting = false;
    this.exitInFlight = false;
    this.attachInFlight = false;
    this.attachQueuedReconnect = false;
    this.supersededCleaned = false;
    this.resumePickerOpened = false;
    this.closed = false;

    this.picker = null;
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
    this.externalEditorTimer = null;
    this.pathCompleteSeq = 0;
    this.fileQueryTimer = null;
    this.filesCache = {
      cwd: "",
      files: [],
      loaded: false,
      truncated: false,
      loading: false,
      error: "",
      lastQuery: null,
      reqSeq: 0,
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
    this.pendingAttachments = [];
    this.lastAutoCopiedText = "";
    this.lastPasteHandledAt = 0;
    this.wasPaneFocused = false;
    this.wasTabActive = false;
    this.composerWidthPx = 0;
    this.composerWindowWidthPx = 0;
    this.composerFontSize = 13;
    this.visibleRowLimit = 350;
    this.lastRenderedSentinelIndex = 0;
    this.lastRenderedChildCount = 0;

    this.handle = cx.focus_handle();
    this.scrollHandle = ScrollHandle.new();
    this.pickerInput = InputState.new({ placeholder: "Type to filter…" });
    this.pickerInput.on("change", (_e, cx) => {
      if (!this.picker) return;
      if (this.picker.kind === "command" || this.picker.kind === "file") return;
      this.picker.query = this.pickerInput.value();
      this.applyPickerFilter();
      cx.notify();
    });
    this.pickerInput.on("submit", (_e, cx) => {
      if (!this.picker) return;
      const item = this.picker.filtered[this.picker.selectedIndex];
      if (item !== undefined) {
        void this.confirmPickerItem(item, cx);
      }
    });
    this.pickerInput.on("blur", (_e, cx) => {
      if (
        !this.closed &&
        !this.exiting &&
        this.isModalPickerOpen() &&
        Date.now() - this.lastTabKeyAt < 120
      ) {
        cx.timer.after(0, () => {
          if (!this.closed && !this.exiting && this.isModalPickerOpen()) {
            this.pickerInput?.focus?.();
          }
        });
      }
    });

    this.approvalInput = InputState.new({ placeholder: "Enter response…" });
    this.approvalInput.on("submit", (_e, cx) => {
      void this.submitApprovalText(cx);
    });

    this.approvalEditor = TextareaState.new({ placeholder: "Enter text…", rows: 4 });
    this.approvalEditor.set_auto_grow(2, 8);
    this.approvalEditor.set_soft_wrap(true);

    this.input = TextareaState.new({
      placeholder: "",
      rows: 1,
    });
    this.input.set_auto_grow(1, 7);
    this.input.set_soft_wrap(true);
    this.input.on("paste_other", (_e, cx) => {
      this.handlePasteOther(cx);
    });
    this.input.on("focus", (_e, cx) => {
      this.composerFocused = true;
      this.approvalFocused = false;
      this.syncComposerSnapshot();
      this.resolvePaneKey();
      this.publishPaneMeta();
      if (this.client && !this.client.connected && !this.closed) {
        this.client.retryNow(cx);
      }
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.composerFocused = false;
      // Guard against accidental focus loss caused by Tab/Shift+Tab traversal.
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
      const prevVal = this.prevComposerValue;
      const prevRange = this.prevComposerRange;
      const val = this.input.value();
      const nlInfo = stripInsertedNewline(prevVal, val, prevRange);

      if (val.length > 0 && this.ctrlCPendingUntil > 0) {
        this.clearCtrlCHint();
      }
      if (this.historyIndex !== -1 && val !== this.promptHistory[this.historyIndex]) {
        this.historyIndex = -1;
      }

      if (!this.suppressTrigger) {
        const hadPicker = this.picker;
        if (hadPicker && (hadPicker.kind === "command" || hadPicker.kind === "file" || hadPicker.kind === "path") && nlInfo.found && !this.allowNextNewline) {
          this.lastPickerBeforeNewline = {
            picker: hadPicker,
            prevValue: prevVal,
            prevRange,
            at: Date.now(),
          };
        } else if (!nlInfo.found) {
          this.lastPickerBeforeNewline = null;
        }
        this.updateComposerTrigger(cx);
      }
      this.allowNextNewline = false;
      this.syncComposerSnapshot();
      cx.notify();
    });
    this.input.on("submit", (e, cx) => {
      if (e?.shift) {
        this.lastPickerBeforeNewline = null;
        return;
      }
      this.handleEnterAction(false, cx);
    });

    if (!keybindingsInstalled && typeof cx.bind_keys === "function") {
      try {
        cx.bind_keys(MOD_KEYBINDINGS);
        keybindingsInstalled = true;
      } catch (err) {
        console.log("unified-agent bind_keys error:", err?.message ?? err);
      }
    }

    this.rebuildRows();

    if (checking()) return;

    this.focusComposerDeferred(cx);
    this.resolvePaneKey();
    if (!this.paneKey) {
      this.schedulePaneKeyClaim(cx);
    }

    this.client = new DaemonClient({
      onEvent: (ev) => this.handleDaemonEvent(ev, cx),
      onStatus: (status, err, info) => {
        this.connState = status;
        this.connError = err || "";
        this.connPhase = info?.phase || status;
        this.connAttempt = info?.attempt || 0;
        this.connNextRetryMs = info?.nextRetryMs ?? null;
        this.connReconnecting = Boolean(info?.reconnecting);
        this.publishPaneMeta();
        cx.notify();
      },
      onDisconnect: (info) => {
        this.timeline.meta.streaming = false;
        if (
          this.timeline.meta.status === "working" ||
          this.timeline.meta.status === "starting"
        ) {
          this.timeline.meta.status = "disconnected";
        }
        this.connState = "disconnected";
        this.connPhase = info?.phase || "reconnecting";
        this.connError = info?.reason || "";
        this.connAttempt = info?.attempt || 0;
        this.connNextRetryMs = info?.nextRetryMs ?? null;
        this.connReconnecting = true;
        this.rebuildRows();
        this.publishPaneMeta();
        cx.notify();
      },
      onReconnectScheduled: (info) => {
        this.connAttempt = info?.attempt || 0;
        this.connNextRetryMs = info?.nextRetryMs ?? null;
        this.connPhase = "reconnecting";
        this.connReconnecting = true;
        cx.notify();
      },
      onReconnect: () => this.attachSession(cx, true),
    });

    cx.spawn(async (taskCx) => {
      const ok = await this.client.connect(taskCx);
      if (ok && !this.closed) {
        await this.attachSession(taskCx, false);
      }
      taskCx.notify();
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
        if (cmd === "focus") {
          this.focusActiveInput(taskCx);
          this.resolvePaneKey();
          this.publishPaneMeta();
          taskCx.notify();
        }
      }
    });
  }

  async close() {
    this.closed = true;
    const oldPaneKey = this.paneKey;
    const termId = this.viewProps.terminalId || this.timeline.meta.terminalId || "";
    const flips = shared(SHARED_FLIPS_KEY);
    const flipRec = termId && flips && typeof flips === "object" ? flips[termId] : null;
    const isTransition =
      this.exiting ||
      flipRec?.transition === "to-shell" ||
      flipRec?.transition === "exit" ||
      flipRec?.transition === "closing";

    const claims = oldPaneKey ? paneClaimsMap() : null;
    if (oldPaneKey && claims.get(oldPaneKey)?.id === this.instanceId) {
      claims.delete(oldPaneKey);
    }
    const heldByReplacement = Boolean(oldPaneKey && claims.has(oldPaneKey));

    if (
      !isTransition &&
      !heldByReplacement &&
      !this.viewProps.isSubagent &&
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
        sessionId: this.sessionId || flipRec.sessionId || null,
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
    if (this.client) {
      await this.client.close();
    }
    try {
      this.input?.release?.();
    } catch {
      // Ignore already-released state.
    }
    try {
      this.pickerInput?.release?.();
    } catch {
      // Ignore already-released state.
    }
    try {
      this.approvalInput?.release?.();
    } catch {
      // Ignore already-released state.
    }
    try {
      this.approvalEditor?.release?.();
    } catch {
      // Ignore already-released state.
    }
    if (this.fileQueryTimer) {
      try {
        this.fileQueryTimer.cancel?.();
      } catch {
        // Ignore already-completed timer.
      }
      this.fileQueryTimer = null;
    }
    this.clearCtrlCHint();
    this.clearExternalEditorWatcher();
    try {
      this.scrollHandle?.release?.();
    } catch {
      // Ignore already-released handle.
    }
    try {
      this.handle?.release?.();
    } catch {
      // Ignore already-released handle.
    }
  }

  isModalPickerOpen() {
    return Boolean(
      this.picker &&
        (this.picker.kind === "model-ref" ||
          this.picker.kind === "model-switch" ||
          this.picker.kind === "resume")
    );
  }

  syncComposerSnapshot() {
    try {
      this.prevComposerValue = this.input?.value?.() ?? "";
      const sel = this.input?.selected_range?.();
      this.prevComposerRange =
        sel && Number.isFinite(sel.start) && Number.isFinite(sel.end)
          ? { start: sel.start, end: sel.end }
          : { start: this.prevComposerValue.length, end: this.prevComposerValue.length };
    } catch {
      // Ignore released state during teardown.
    }
  }

  setComposerValue(text, cursor = null, suppress = true) {
    const prevSuppress = this.suppressTrigger;
    if (suppress) this.suppressTrigger = true;
    try {
      this.input.set_value(text);
      const pos =
        cursor === null
          ? text.length
          : Math.max(0, Math.min(cursor, text.length));
      try {
        this.input.set_selected_range({ start: pos, end: pos });
      } catch {
        // Ignore range bounds drift.
      }
    } finally {
      this.suppressTrigger = prevSuppress;
    }
    this.syncComposerSnapshot();
  }

  focusComposerDeferred(cx) {
    if (this.closed || this.exiting) return;
    const isTargetPaneActive = () => {
      const resolvedPane = this.resolvePaneKey();
      if (!resolvedPane) return true;
      const allPanes = panes();
      const p = allPanes.find((x) => x.pane === resolvedPane);
      const f = focused();
      const activeTab =
        f?.tab || spaces().find((sp) => sp.active)?.tabs?.find((tb) => tb.active)?.id || "";
      if (!p || (activeTab && p.tab !== activeTab)) return false;
      const onlyPane = activeTab && allPanes.filter((x) => x.tab === activeTab).length === 1;
      return Boolean(p.focused || f?.pane === resolvedPane || onlyPane);
    };
    const applyFocus = (timerCx, onlyIfBlurred) => {
      if (this.closed || this.exiting || this.externalEditorActive) return;
      if (!isTargetPaneActive()) return;
      if (this.isModalPickerOpen()) {
        this.pickerInput?.focus?.();
        return;
      }
      if (this.approvalFocused) return;
      if (onlyIfBlurred && this.composerFocused) return;
      this.input?.focus?.();
      this.syncComposerSnapshot();
      timerCx?.notify?.();
    };
    try {
      this.input?.focus?.();
    } catch {
      // Ignore before first mount.
    }
    cx.timer.after(0, (timerCx) => applyFocus(timerCx, false));
    cx.timer.after(40, (timerCx) => applyFocus(timerCx, true));
  }

  focusActiveInput(cx) {
    if (this.closed || this.exiting) return;
    if (this.isModalPickerOpen()) {
      this.pickerInput?.focus?.();
      cx.timer.after(0, () => {
        if (!this.closed && this.isModalPickerOpen()) this.pickerInput?.focus?.();
      });
      return;
    }
    if (this.approvalFocused) {
      const approval = this.activeApproval();
      const mode = normalizeApprovalMode(approval);
      if (mode === "editor") this.approvalEditor?.focus?.();
      else if (mode === "input") this.approvalInput?.focus?.();
      else this.handle?.focus?.();
      return;
    }
    this.focusComposerDeferred(cx);
  }

  clearCtrlCHint() {
    this.ctrlCPendingUntil = 0;
    if (this.ctrlCTimer) {
      try {
        this.ctrlCTimer.cancel?.();
      } catch {
        // Ignore already-completed timer.
      }
      this.ctrlCTimer = null;
    }
  }

  clearExternalEditorWatcher() {
    if (this.externalEditorTimer) {
      try {
        this.externalEditorTimer.cancel?.();
      } catch {
        // Ignore already-completed timer.
      }
      this.externalEditorTimer = null;
    }
    this.externalEditorActive = false;
    this.externalEditorPaneId = null;
    this.externalEditorTermId = null;
  }

  readPersistedSessionRef(paneId) {
    if (!paneId) return null;
    const map = shared(SHARED_SESSIONS_KEY);
    if (!map || typeof map !== "object") return null;
    const entry = map[paneId];
    return entry && typeof entry === "object" && entry.sessionId ? entry : null;
  }

  persistSessionRef() {
    if (this.exiting) return;
    const key = this.resolvePaneKey();
    const sid = this.sessionId || this.timeline.meta.id;
    const all = panes();
    const liveIds = new Set(all.map((p) => p.pane));
    const cur = shared(SHARED_SESSIONS_KEY);
    const next = {};
    let changed = false;

    if (cur && typeof cur === "object") {
      for (const [pid, entry] of Object.entries(cur)) {
        if (liveIds.has(pid)) {
          next[pid] = entry;
        } else {
          changed = true;
        }
      }
    }

    if (key && sid && liveIds.has(key)) {
      const entry = {
        sessionId: sid,
        harness: this.timeline.meta.harness || this.viewProps.harness || "",
        cwd: this.timeline.meta.cwd || this.viewProps.cwd || "",
        updatedAt: Date.now(),
      };
      const prev = next[key];
      if (!prev || prev.sessionId !== entry.sessionId || prev.harness !== entry.harness || prev.cwd !== entry.cwd) {
        next[key] = entry;
        changed = true;
      }
    }

    if (changed) {
      setShared(SHARED_SESSIONS_KEY, next);
    }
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
    if (this.exiting || this.viewProps.isSubagent) return;
    const termId = this.viewProps.terminalId || this.timeline.meta.terminalId || "";
    if (!termId) return;
    const paneKey = paneIdOverride || this.resolvePaneKey();
    if (!paneKey) return;
    const cur = shared(SHARED_FLIPS_KEY);
    const next = cur && typeof cur === "object" ? { ...cur } : {};
    const prev = next[termId] && typeof next[termId] === "object" ? next[termId] : {};
    const entry = {
      terminalId: termId,
      paneId: paneKey,
      sessionId: this.sessionId || this.timeline.meta.id || prev.sessionId || null,
      harness: this.timeline.meta.harness || this.viewProps.harness || prev.harness || "pi",
      cwd: this.timeline.meta.cwd || this.viewProps.cwd || prev.cwd || "",
      mode: "agent",
      transition: null,
      updatedAt: Date.now(),
    };
    if (
      prev.paneId === entry.paneId &&
      prev.sessionId === entry.sessionId &&
      prev.harness === entry.harness &&
      prev.cwd === entry.cwd &&
      prev.mode === entry.mode &&
      prev.transition === entry.transition
    ) {
      return;
    }
    next[termId] = entry;
    setShared(SHARED_FLIPS_KEY, next);
    const pendingRaw = shared(SHARED_PENDING_CLOSES_KEY);
    if (pendingRaw && typeof pendingRaw === "object" && termId in pendingRaw) {
      const pending = { ...pendingRaw };
      delete pending[termId];
      setShared(SHARED_PENDING_CLOSES_KEY, pending);
    }
  }

  clearFlipRecord(termId) {
    if (!termId) return;
    const cur = shared(SHARED_FLIPS_KEY);
    if (!cur || typeof cur !== "object" || !(termId in cur)) return;
    const next = { ...cur };
    delete next[termId];
    setShared(SHARED_FLIPS_KEY, next);
  }

  requestWithTimeout(type, payload, cx, timeoutMs = 5000) {
    if (!this.client?.connected) {
      return Promise.reject(new Error("Not connected to agent daemon"));
    }
    const reqPromise = this.client.request(type, payload);
    if (!cx?.timer?.after || !timeoutMs || timeoutMs <= 0) {
      return reqPromise;
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = cx.timer.after(timeoutMs, () => {
        if (settled) return;
        settled = true;
        reject(new Error(`Request '${type}' timed out after ${timeoutMs}ms`));
      });
      reqPromise.then(
        (res) => {
          if (settled) return;
          settled = true;
          try {
            timer?.cancel?.();
          } catch {
            // Ignore already-completed timer.
          }
          resolve(res);
        },
        (err) => {
          if (settled) return;
          settled = true;
          try {
            timer?.cancel?.();
          } catch {
            // Ignore already-completed timer.
          }
          reject(err);
        }
      );
    });
  }

  async killDaemonSessionFast(sessionId, cx = null, timeoutMs = 2500) {
    if (!sessionId) return;
    const st = this.client?.daemonState;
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

  schedulePaneKeyClaim(cx) {
    if (this.closed || this.exiting || this.paneKey || this.paneClaimRetries >= 8) return;
    this.paneClaimRetries += 1;
    cx.timer.after(80, () => {
      if (this.closed || this.exiting || this.paneKey) return;
      if (this.resolvePaneKey()) {
        this.persistSessionRef();
        this.registerFlipRecord();
        this.publishPaneMeta();
        cx.notify();
      } else {
        this.schedulePaneKeyClaim(cx);
      }
    });
  }

  resolvePaneKey() {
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
      if (!c || c.id === this.instanceId) return false;
      if (c.gen !== MODULE_GEN) return false;
      return isClaimAlive(c);
    };
    const isAnyClaimHeldByOther = (pid) => {
      const c = claims.get(pid);
      if (!c || c.id === this.instanceId) return false;
      return isClaimAlive(c);
    };
    const claimPane = (pid) => {
      this.paneKey = pid;
      claims.set(pid, { id: this.instanceId, gen: MODULE_GEN, alive: () => !this.closed });
      return pid;
    };

    const all = panes();
    const liveIds = new Set(all.map((p) => p.pane));

    if (this.paneKey) {
      if (liveIds.has(this.paneKey)) {
        return this.paneKey;
      }
      if (claims.get(this.paneKey)?.id === this.instanceId) claims.delete(this.paneKey);
      this.paneKey = null;
    }

    // Prune stale claims for panes that no longer exist or closed instances.
    for (const [pid, c] of claims.entries()) {
      if (!liveIds.has(pid) || !isClaimAlive(c)) claims.delete(pid);
    }

    if (this.viewProps.pane && liveIds.has(this.viewProps.pane)) {
      return claimPane(this.viewProps.pane);
    }

    const uaPanes = all.filter((p) => p.mod === "unified-agent");
    if (uaPanes.length === 0) return null;
    const uaPaneIds = new Set(uaPanes.map((p) => p.pane));

    const flipsRaw = shared(SHARED_FLIPS_KEY);
    const flips = flipsRaw && typeof flipsRaw === "object" ? flipsRaw : {};
    const sessRaw = shared(SHARED_SESSIONS_KEY);
    const sessMap = sessRaw && typeof sessRaw === "object" ? sessRaw : {};
    const metaRaw = shared(SHARED_PANES_KEY);
    const metaMap = metaRaw && typeof metaRaw === "object" ? metaRaw : {};

    const flipOwnerOfPane = (pid) => {
      for (const [tid, rec] of Object.entries(flips)) {
        if (rec && typeof rec === "object" && rec.paneId === pid) return tid;
      }
      return null;
    };

    const targetTermId = !this.viewProps.isSubagent ? this.viewProps.terminalId || "" : "";
    const targetSid = this.sessionId || this.viewProps.sessionId || null;

    // 1. Exact terminal flip match (reclaims stale old-gen claims on hot-reload).
    if (targetTermId) {
      const flipRec = flips[targetTermId];
      if (
        flipRec &&
        typeof flipRec === "object" &&
        flipRec.paneId &&
        uaPaneIds.has(flipRec.paneId) &&
        !isSameGenClaimHeldByOther(flipRec.paneId)
      ) {
        return claimPane(flipRec.paneId);
      }
    }

    // 2. Exact sessionId match against shared pane meta or persisted session refs.
    if (targetSid) {
      for (const map of [metaMap, sessMap]) {
        for (const [pid, entry] of Object.entries(map)) {
          if (!entry || typeof entry !== "object" || entry.sessionId !== targetSid) continue;
          if (!uaPaneIds.has(pid) || isSameGenClaimHeldByOther(pid)) continue;
          if (this.viewProps.isSubagent && flipOwnerOfPane(pid)) continue;
          if (targetTermId) {
            const owner = flipOwnerOfPane(pid);
            if (owner && owner !== targetTermId) continue;
          }
          return claimPane(pid);
        }
      }
    }

    // 3. Fallback to unclaimed compatible panes (never steal panes owned by another session/flip).
    const isOwnedByAnother = (pid) => {
      const flipOwner = flipOwnerOfPane(pid);
      if (this.viewProps.isSubagent && flipOwner) return true;
      if (targetTermId && flipOwner && flipOwner !== targetTermId) return true;
      const meta = metaMap[pid];
      const sess = sessMap[pid];
      if (targetSid) {
        if (meta?.sessionId && meta.sessionId !== targetSid) return true;
        if (sess?.sessionId && sess.sessionId !== targetSid) return true;
      }
      if (this.viewProps.isSubagent && meta?.isSubagent === false) return true;
      if (!this.viewProps.isSubagent && meta?.isSubagent === true) return true;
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

    const unclaimed = uaPanes.filter(
      (p) => !isAnyClaimHeldByOther(p.pane) && !isOwnedByAnother(p.pane)
    );
    const picked = pickFrom(unclaimed);
    if (picked) return picked;

    const staleEligible = uaPanes.filter(
      (p) => !isSameGenClaimHeldByOther(p.pane) && !isOwnedByAnother(p.pane)
    );
    return pickFrom(staleEligible);
  }

  publishPaneMeta() {
    if (this.exiting) return;
    const key = this.resolvePaneKey();
    if (!key) return;
    const meta = this.timeline.meta;
    const cur = shared(SHARED_PANES_KEY);
    const nextMap = cur && typeof cur === "object" ? { ...cur } : {};
    const prev = nextMap[key];
    const gs = this.gitStatus;
    const gitStatusKey = gs
      ? [
          gs.branch,
          gs.conflicted,
          gs.stashed,
          gs.staged,
          gs.modified,
          gs.renamed,
          gs.deleted,
          gs.untracked,
          gs.ahead,
          gs.behind,
          gs.upToDate ? 1 : 0,
        ].join("|")
      : "";
    const entry = {
      pane: key,
      sessionId:
        this.sessionId ||
        meta.id ||
        ((this.connState === "connecting" || this.connPhase === "reconnecting") && !this.exiting
          ? prev?.sessionId || null
          : null),
      isSubagent: Boolean(this.viewProps.isSubagent || prev?.isSubagent),
      harness: meta.harness || this.viewProps.harness || "",
      model: formatModelLabel(meta.model),
      thinkingLevel: meta.thinkingLevel || null,
      cwd: meta.cwd || this.viewProps.cwd || "",
      branch: this.gitBranch || "",
      gitDirty: this.gitDirty,
      gitChangedCount: this.gitChangedCount,
      gitStatus: gs,
      gitStatusKey,
      status:
        this.connState !== "connected"
          ? this.connReconnecting
            ? "reconnecting"
            : this.connState
          : meta.status || "idle",
      sessionName: meta.sessionName || this.viewProps.name || null,
      updatedAt: Date.now(),
    };
    if (
      prev &&
      prev.sessionId === entry.sessionId &&
      prev.isSubagent === entry.isSubagent &&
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
    const target = cwd || this.timeline.meta.cwd || this.viewProps.cwd;
    if (!target || checking()) return;
    try {
      const statusRes = await exec(
        "git",
        ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "--branch"],
        { cwd: target, timeout: 5000 }
      );
      if (statusRes.code !== 0) {
        this.gitBranch = "";
        this.gitDirty = false;
        this.gitChangedCount = 0;
        this.gitStatus = null;
        this.gitCwdLoaded = target;
        this.publishPaneMeta();
        return;
      }
      let stashedCount = 0;
      try {
        const stashRes = await exec(
          "git",
          ["--no-optional-locks", "stash", "list", "--format=%gd"],
          { cwd: target, timeout: 3000 }
        );
        if (stashRes.code === 0 && stashRes.stdout) {
          stashedCount = stashRes.stdout
            .split(/\r?\n/)
            .filter((l) => l.trim().length > 0).length;
        }
      } catch {
        stashedCount = 0;
      }
      const parsed = parseGitStatusPorcelain(statusRes.stdout || "", stashedCount);
      this.gitBranch = parsed.branch;
      this.gitDirty = parsed.dirty;
      this.gitChangedCount = parsed.changedCount;
      this.gitStatus = parsed;
      this.gitCwdLoaded = target;
      this.publishPaneMeta();
    } catch {
      this.gitBranch = "";
      this.gitDirty = false;
      this.gitChangedCount = 0;
      this.gitStatus = null;
      this.publishPaneMeta();
    }
  }

  async attachSession(cx, isReconnect) {
    if (!this.client?.connected || this.closed || this.exiting) return;
    if (this.attachInFlight) {
      this.attachQueuedReconnect = true;
      return;
    }
    this.attachInFlight = true;
    try {
      let paneKey = this.resolvePaneKey();
      if (!paneKey && !this.sessionId && !this.viewProps.sessionId) {
        for (let attempt = 0; attempt < 10 && !paneKey && !this.closed && !this.exiting; attempt++) {
          await cx.sleep(80);
          paneKey = this.resolvePaneKey();
        }
      }
      if (this.closed || this.exiting) return;

      let restoredFromShared = false;
      if (!this.sessionId && !this.viewProps.sessionId) {
        const persisted = paneKey ? this.readPersistedSessionRef(paneKey) : null;
        if (persisted?.sessionId) {
          this.sessionId = persisted.sessionId;
          restoredFromShared = true;
        } else if (paneKey) {
          const metaMap = shared(SHARED_PANES_KEY);
          const metaEntry = metaMap && typeof metaMap === "object" ? metaMap[paneKey] : null;
          if (
            metaEntry?.sessionId &&
            Boolean(metaEntry.isSubagent) === Boolean(this.viewProps.isSubagent)
          ) {
            this.sessionId = metaEntry.sessionId;
            restoredFromShared = true;
          }
        }
        if (!this.sessionId && !this.viewProps.isSubagent && this.viewProps.terminalId) {
          const flips = shared(SHARED_FLIPS_KEY);
          const flipRec = flips && typeof flips === "object" ? flips[this.viewProps.terminalId] : null;
          const liveIds = new Set(panes().map((p) => p.pane));
          if (
            flipRec?.sessionId &&
            flipRec.paneId &&
            liveIds.has(flipRec.paneId) &&
            (!paneKey || flipRec.paneId === paneKey)
          ) {
            if (!paneKey) paneKey = flipRec.paneId;
            this.sessionId = flipRec.sessionId;
            restoredFromShared = true;
          }
        }
      }

      if (this.sessionId) {
        const sinceSeq = isReconnect && this.timeline.seq > 0 ? this.timeline.seq : null;
        let snapshot = null;
        try {
          snapshot = await this.client.request("subscribe", {
            sessionId: this.sessionId,
            sinceSeq,
          });
        } catch (subErr) {
          if (this.closed || this.exiting) return;
          const msg = String(subErr?.message ?? subErr);
          if ((restoredFromShared || this.viewProps.fromFlip) && msg.includes("Session not found:")) {
            if (paneKey) this.clearPersistedSessionRef(paneKey);
            this.sessionId = null;
            this.supersededCleaned = true;
          } else {
            throw subErr;
          }
        }
        if (this.closed || this.exiting) return;
        if (snapshot) {
          if (restoredFromShared) {
            this.initialPromptSent = true;
          }
          applySnapshot(this.timeline, snapshot);
          this.rebuildRows();
          this.scheduleMediaResolve(cx);
          this.scheduleFileExistsCheck(cx);
          this.syncApprovalState();
          if (this.autoFollow) this.scrollToBottom();
          this.persistSessionRef();
          this.publishPaneMeta();
          if (this.timeline.meta.cwd && this.timeline.meta.cwd !== this.gitCwdLoaded) {
            void this.refreshGitStatus(this.timeline.meta.cwd).then(() => cx.notify());
          }
        }
      }

      if (!this.sessionId && !this.closed && !this.exiting) {
        if (this.viewProps.fromFlip && !this.supersededCleaned && this.viewProps.terminalId) {
          this.supersededCleaned = true;
          const flips = shared(SHARED_FLIPS_KEY);
          const prevRec = flips && typeof flips === "object" ? flips[this.viewProps.terminalId] : null;
          const liveIds = new Set(panes().map((p) => p.pane));
          const isSameOrLivePane =
            Boolean(prevRec?.paneId) &&
            (prevRec.paneId === paneKey || liveIds.has(prevRec.paneId));
          if (prevRec?.sessionId && !isSameOrLivePane) {
            try {
              await this.requestWithTimeout("close_session", { sessionId: prevRec.sessionId }, cx, 4000);
            } catch {
              // Superseded session may already be gone.
            }
          }
        }
        if (this.closed || this.exiting) return;
        const cwd = this.viewProps.cwd || activeFallbackCwd();
        const opts = {
          harness: this.viewProps.harness || "pi",
          cwd,
        };
        if (this.viewProps.model) opts.model = this.viewProps.model;
        if (this.viewProps.provider) opts.provider = this.viewProps.provider;
        if (this.viewProps.thinkingLevel) opts.thinkingLevel = this.viewProps.thinkingLevel;
        if (this.viewProps.effort) opts.effort = this.viewProps.effort;
        if (this.viewProps.name) opts.name = this.viewProps.name;
        if (this.viewProps.terminalId) opts.terminalId = this.viewProps.terminalId;
        if (this.viewProps.noSession !== undefined) opts.noSession = Boolean(this.viewProps.noSession);
        if (typeof this.viewProps.skipPermissions === "boolean") {
          opts.skipPermissions = this.viewProps.skipPermissions;
        }
        if (this.viewProps.continue === true) opts.continue = true;
        if (this.viewProps.resume !== undefined) opts.resume = this.viewProps.resume;
        if (this.viewProps.conversationId) opts.conversationId = this.viewProps.conversationId;
        if (this.viewProps.sessionPath) opts.sessionPath = this.viewProps.sessionPath;

        this.timeline.meta.harness = opts.harness;
        this.timeline.meta.cwd = cwd;
        this.timeline.meta.status = "starting";
        this.registerFlipRecord(paneKey);
        this.publishPaneMeta();
        cx.notify();

        const res = await this.client.request("create_session", { options: opts, subscribe: true });
        const createdId = res?.session?.id || res?.snapshot?.session?.id || null;
        if (this.closed || this.exiting) {
          if (this.exiting && createdId) {
            void this.killDaemonSessionFast(createdId, cx, 2500);
          }
          return;
        }
        this.sessionId = createdId;
        if (res?.snapshot) {
          applySnapshot(this.timeline, res.snapshot);
        } else if (res?.session) {
          applySnapshot(this.timeline, { session: res.session, timeline: [], seq: res.session.seq || 0 });
        }
        this.rebuildRows();
        this.persistSessionRef();
        this.registerFlipRecord(paneKey);
        this.publishPaneMeta();
        void this.refreshGitStatus(this.timeline.meta.cwd || cwd).then(() => cx.notify());
      } else if (!this.closed && !this.exiting) {
        this.registerFlipRecord(paneKey);
      }

      if (this.viewProps.openResumePicker === true && !this.resumePickerOpened && this.sessionId) {
        this.resumePickerOpened = true;
        this.openResumePicker(cx);
      }

      if (this.viewProps.initialPrompt && !this.initialPromptSent && this.sessionId) {
        this.initialPromptSent = true;
        await this.client.request("prompt", {
          sessionId: this.sessionId,
          text: String(this.viewProps.initialPrompt),
        });
      }
      cx.notify();
    } catch (err) {
      if (this.closed || this.exiting) return;
      this.timeline.items.push({
        id: `local-err-${Date.now()}`,
        role: "error",
        text: String(err?.message ?? err),
        ts: Date.now(),
      });
      this.timeline.meta.status = "error";
      this.rebuildRows();
      this.publishPaneMeta();
      cx.notify();
    } finally {
      this.attachInFlight = false;
      if (this.attachQueuedReconnect && !this.closed && !this.exiting && this.client?.connected) {
        this.attachQueuedReconnect = false;
        void this.attachSession(cx, true);
      }
    }
  }

  handleDaemonEvent(event, cx) {
    if (this.closed) return;
    if (this.sessionId && event.sessionId && event.sessionId !== this.sessionId) return;
    const res = applyEvent(this.timeline, event);
    if (!res.changed) return;

    this.rebuildRows();
    this.scheduleMediaResolve(cx);
    this.scheduleFileExistsCheck(cx);
    this.syncApprovalState();
    if (this.autoFollow) {
      this.scrollToBottom();
    }
    this.publishPaneMeta();

    if (res.turnCompleted) {
      void this.refreshGitStatus(this.timeline.meta.cwd).then(() => cx.notify());
    }
    cx.notify();
  }

  rebuildRows() {
    const s = settings();
    const fontSize = Math.max(12, Math.min(16, Math.round((s?.ui_font_size || 13) * 0.78)));
    const monoSize = Math.max(11, Math.min(14, Math.round((s?.font_size || 14) * 0.65)));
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
      expandedFileGroups: this.expandedFileGroups,
      copiedKey: this.copiedKey,
      mediaMeta: this.mediaMeta,
      fileExistsCache: this.fileExistsCache,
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
  }

  isViewportClearlyAboveBottom(threshold = 12) {
    const vp = this.scrollHandle?.viewport_size?.();
    const content = this.scrollHandle?.content_size?.();
    const offset = this.scrollHandle?.offset?.();
    if (!vp || !content || !offset || vp.height <= 0 || content.height <= vp.height + 1) {
      return false;
    }
    return offset.y + vp.height < content.height - threshold;
  }

  isViewportAtBottom(threshold = 16) {
    const vp = this.scrollHandle?.viewport_size?.();
    const content = this.scrollHandle?.content_size?.();
    const offset = this.scrollHandle?.offset?.();
    if (!vp || !content || !offset || vp.height <= 0 || content.height <= 0) {
      return this.autoFollow;
    }
    return offset.y + vp.height >= content.height - threshold;
  }

  rowTopOffset(index) {
    let y = 0;
    for (let i = 0; i < index && i < this.rows.length; i++) {
      y += this.rows[i]?.height || 0;
    }
    return y;
  }

  captureScrollAnchor(preferredKey = null) {
    if (this.rows.length === 0) return null;
    if (this.isViewportAtBottom()) {
      return { followBottom: true, candidates: [], strategy: "top" };
    }

    const offset = this.scrollHandle?.offset?.();
    const vp = this.scrollHandle?.viewport_size?.();
    if (!offset || !vp || vp.height <= 0) {
      return { followBottom: this.autoFollow, candidates: [], strategy: "top" };
    }

    const scrollY = Math.max(0, offset.y || 0);
    const offsetBase = Math.max(0, this.rows.length - this.visibleRowLimit);
    let topIdx = offsetBase;
    let y = 0;
    for (let i = offsetBase; i < this.rows.length; i++) {
      const h = this.rows[i]?.height || 0;
      if (y + h > scrollY + 2) {
        topIdx = i;
        break;
      }
      y += h;
      topIdx = i;
    }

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
      r &&
      r.kind !== "spacer" &&
      r.kind !== "tool-diff" &&
      r.kind !== "tool-out" &&
      r.kind !== "tool-more" &&
      r.kind !== "tool-file" &&
      r.kind !== "cot-line";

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

    return { followBottom: false, candidates, strategy: "top" };
  }

  visibleRowsSlice() {
    if (this.rows.length <= this.visibleRowLimit) return this.rows;
    return this.rows.slice(this.rows.length - this.visibleRowLimit);
  }

  scrollToBottom(cx = null) {
    try {
      const hidden = this.rows.length > this.visibleRowLimit ? 1 : 0;
      const computedCount = this.visibleRowsSlice().length + hidden + 1;
      const childCount = this.lastRenderedChildCount > 0 ? this.lastRenderedChildCount : computedCount;
      const targetIdx = Math.max(0, childCount - 1);
      this.scrollHandle?.scroll_to_item?.(targetIdx);
      if (cx?.timer?.after) {
        cx.timer.after(24, () => {
          if (this.closed || !this.autoFollow) return;
          if (!this.isViewportClearlyAboveBottom(8)) return;
          const retryCount =
            this.lastRenderedChildCount > 0
              ? this.lastRenderedChildCount
              : this.visibleRowsSlice().length + (this.rows.length > this.visibleRowLimit ? 1 : 0) + 1;
          try {
            this.scrollHandle?.scroll_to_item?.(Math.max(0, retryCount - 1));
          } catch {
            // Ignore transient scroll handle errors.
          }
        });
      }
    } catch {
      // Ignore transient scroll handle errors.
    }
  }

  scrollToTop(cx = null) {
    try {
      this.autoFollow = false;
      if (this.rows.length > this.visibleRowLimit) {
        this.visibleRowLimit = this.rows.length;
      }
      this.scrollHandle?.scroll_to_item?.(0);
      if (cx?.timer?.after) {
        cx.timer.after(24, () => {
          if (this.closed || this.autoFollow) return;
          try {
            this.scrollHandle?.scroll_to_item?.(0);
          } catch {
            // Ignore transient scroll handle errors.
          }
        });
      }
    } catch {
      // Ignore transient scroll handle errors.
    }
  }

  copyLastAssistantMessage(cx) {
    const items = Array.isArray(this.timeline?.items) ? this.timeline.items : [];
    let text = "";
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (!it || it.role !== "assistant") continue;
      if (typeof it.text === "string" && it.text.trim()) {
        text = it.text;
        break;
      }
    }
    if (!text) {
      notify({
        title: "Nothing to copy",
        body: "No assistant message yet.",
        level: "info",
        timeout: 1600,
      });
      return false;
    }
    cx.write_to_clipboard(text);
    notify({
      title: "Copied last message",
      body: "",
      level: "info",
      timeout: 1400,
    });
    return true;
  }

  handleSelectionChange(sel, cx) {
    if (sel && typeof sel.text === "string" && sel.text.length > 0 && sel.text !== this.lastAutoCopiedText) {
      this.lastAutoCopiedText = sel.text;
      cx.write_to_clipboard(sel.text);
      notify({
        title: "Copied!",
        body: "",
        level: "info",
        timeout: 1200,
      });
    }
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
      if (decoded) void this.openFileInAutoFiles(decoded, cx);
      return;
    }
    if (/^file:\/\//i.test(raw)) {
      let decoded = raw.replace(/^file:\/\/\/?/i, "");
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        // Keep raw if malformed.
      }
      if (decoded) void this.openFileInAutoFiles(decoded, cx);
      return;
    }
    if (/^https?:\/\//i.test(raw)) {
      const plat = detectPlatform();
      if (plat === "windows") {
        void exec("cmd", ["/c", "start", "", raw], { timeout: 5000 }).catch(() => {});
      } else if (plat === "macos") {
        void exec("open", [raw], { timeout: 5000 }).catch(() => {});
      } else {
        void exec("xdg-open", [raw], { timeout: 5000 }).catch(() => {});
      }
    }
  }

  handleComposerPaste(cx) {
    this.lastPasteHandledAt = Date.now();
    const clipText = cx.read_from_clipboard?.();
    if (typeof clipText === "string" && clipText.length > 0) {
      const cur = this.input.value();
      const sel = this.input.selected_range();
      const start = sel && Number.isFinite(sel.start) ? Math.max(0, Math.min(sel.start, cur.length)) : cur.length;
      const end = sel && Number.isFinite(sel.end) ? Math.max(start, Math.min(sel.end, cur.length)) : start;
      const normalized = clipText.replace(/\r\n/g, "\n");
      const next = cur.slice(0, start) + normalized + cur.slice(end);
      this.setComposerValue(next, start + normalized.length, true);
      this.updateComposerTrigger(cx);
      cx.notify();
      return;
    }
    this.fetchClipboardAttachments(cx);
  }

  handlePasteOther(cx) {
    if (Date.now() - this.lastPasteHandledAt < 250) return;
    this.lastPasteHandledAt = Date.now();
    this.fetchClipboardAttachments(cx);
  }

  fetchClipboardAttachments(cx) {
    if (!this.client?.connected) return;
    cx.spawn(async (taskCx) => {
      try {
        const res = await this.client.request("read_clipboard", {});
        if (this.closed) return;
        if (res?.kind === "text" && typeof res.text === "string" && res.text.length > 0) {
          const cur = this.input.value();
          const sel = this.input.selected_range();
          const start = sel && Number.isFinite(sel.start) ? Math.max(0, Math.min(sel.start, cur.length)) : cur.length;
          const end = sel && Number.isFinite(sel.end) ? Math.max(start, Math.min(sel.end, cur.length)) : start;
          const normalized = res.text.replace(/\r\n/g, "\n");
          const next = cur.slice(0, start) + normalized + cur.slice(end);
          this.setComposerValue(next, start + normalized.length, true);
          taskCx.notify();
          return;
        }
        if (res?.kind === "attachments" && Array.isArray(res.items) && res.items.length > 0) {
          const existing = new Set(this.pendingAttachments.map((a) => String(a.path || "").toLowerCase()));
          let added = 0;
          for (const item of res.items) {
            const key = String(item?.path || "").toLowerCase();
            if (!key || existing.has(key)) continue;
            existing.add(key);
            this.pendingAttachments.push(item);
            added += 1;
          }
          if (added > 0) taskCx.notify();
        }
      } catch (err) {
        notify({ title: "Clipboard paste failed", body: String(err?.message ?? err), level: "warning", timeout: 2200 });
      }
    });
  }

  renderAttachmentStrip(t, monoFamily) {
    if (!Array.isArray(this.pendingAttachments) || this.pendingAttachments.length === 0) {
      return null;
    }
    return h_flex()
      .w_full()
      .flex_wrap()
      .px(10)
      .pt(8)
      .pb(2)
      .gap(8)
      .items_center()
      .children(
        this.pendingAttachments.map((att, idx) => {
          const hasThumb = Boolean(att.previewPath && (att.kind === "image" || att.kind === "video"));
          const badgeColor =
            att.kind === "image"
              ? t.ansi2
              : att.kind === "video"
                ? t.ansi5 || t.accent
                : att.kind === "audio"
                  ? t.ansi6 || t.accent
                  : att.kind === "pdf"
                    ? t.ansi1
                    : t.accent;
          const kindLabel = (att.kind || "file").toUpperCase();
          return h_flex()
            .id(`ua-att-${idx}`)
            .relative()
            .h(hasThumb ? 48 : 30)
            .max_w(220)
            .px(hasThumb ? 6 : 8)
            .gap(7)
            .items_center()
            .rounded(7)
            .bg(t.raised || t.chrome)
            .border_1()
            .border_color(t.border)
            .when(hasThumb, (el) =>
              el.child(
                div()
                  .size(36)
                  .flex_none()
                  .rounded(5)
                  .overflow_hidden()
                  .bg(t.background)
                  .child(image(att.previewPath).size(36))
              )
            )
            .when(!hasThumb, (el) =>
              el.child(
                div()
                  .flex_none()
                  .px(5)
                  .h(18)
                  .flex()
                  .items_center()
                  .rounded(4)
                  .bg(badgeColor + "24")
                  .text_size(9.5)
                  .font_semibold()
                  .text_color(badgeColor)
                  .child(kindLabel)
              )
            )
            .child(
              v_flex()
                .flex_1()
                .min_w(0)
                .gap(1)
                .child(
                  div()
                    .w_full()
                    .truncate()
                    .font_family(monoFamily)
                    .text_size(11)
                    .text_color(t.foreground)
                    .child(att.name || "attachment")
                )
                .when(hasThumb, (el) =>
                  el.child(
                    div()
                      .text_size(9.5)
                      .text_color(t.dim)
                      .child(att.kind === "video" ? "VIDEO" : "IMAGE")
                  )
                )
            )
            .child(
              div()
                .id(`ua-att-rm-${idx}`)
                .flex_none()
                .size(18)
                .flex()
                .items_center()
                .justify_center()
                .rounded(9)
                .bg(t.surface)
                .text_size(11)
                .text_color(t.dim)
                .cursor_pointer()
                .hover((st) => st.bg(t.ansi1 + "30").text_color(t.ansi1))
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.pendingAttachments.splice(idx, 1);
                  cx.notify();
                })
                .child("×")
            );
        })
      );
  }

  restoreScrollAnchor(anchor, cx = null) {
    if (!anchor || this.rows.length === 0) return;
    if (anchor.followBottom) {
      this.autoFollow = true;
      this.scrollToBottom();
      cx?.timer?.after?.(0, () => {
        if (!this.closed && this.autoFollow) this.scrollToBottom();
      });
      return;
    }
    const offsetBase = Math.max(0, this.rows.length - this.visibleRowLimit);
    const hasMoreBanner = offsetBase > 0 ? 1 : 0;
    for (const key of anchor.candidates || []) {
      const idx = this.rowIndexMap.get(key);
      if (idx !== undefined && idx >= offsetBase) {
        const target = idx - offsetBase + hasMoreBanner;
        this.scrollHandle.scroll_to_item(target);
        cx?.timer?.after?.(0, () => {
          if (!this.closed) {
            try {
              this.scrollHandle.scroll_to_item(target);
            } catch {
              // Ignore transient scroll handle errors.
            }
          }
        });
        return;
      }
    }
  }

  preserveFocusAfterToggle(cx) {
    if (!this.isModalPickerOpen() && !this.approvalFocused) {
      this.focusComposerDeferred(cx);
    }
  }

  scheduleMediaResolve(cx) {
    if (checking() || this.closed || !cx) return;
    if (this.mediaResolveInFlight) {
      this.mediaResolveQueued = true;
      return;
    }
    const cwd = this.timeline.meta.cwd || this.viewProps.cwd || "";
    const unresolved = collectUnresolvedMediaPaths(
      this.timeline.items,
      cwd,
      home(),
      this.mediaMeta
    ).filter((p) => !this.mediaPending.has(p.toLowerCase()));
    if (unresolved.length === 0) return;

    const batch = unresolved.slice(0, 32);
    for (const p of batch) this.mediaPending.add(p.toLowerCase());
    this.mediaResolveInFlight = true;

    cx.spawn(async (taskCx) => {
      let resolvedItems = null;
      try {
        if (this.client?.connected) {
          try {
            const res = await this.client.request("resolve_media", { paths: batch, cwd });
            if (res && typeof res.items === "object") resolvedItems = res.items;
          } catch (err) {
            const msg = String(err?.message ?? err);
            if (!/Unknown message type/i.test(msg)) {
              // Fall through to local helper script.
            }
          }
        }
        if (!resolvedItems) {
          const ah = normSlashes(appHome());
          const mediaModPath = `${ah}/agent-daemon/src/media.mjs`;
          const cacheDir = `${ah}/data/agent-daemon/media-cache`;
          const payload = JSON.stringify({ paths: batch, cwd, cacheDir, appHome: ah });
          const res = await exec("node", ["-e", RESOLVE_MEDIA_FALLBACK_SCRIPT, mediaModPath, payload], {
            timeout: 10000,
          });
          if (res && res.code === 0 && res.stdout) {
            const parsed = JSON.parse(res.stdout);
            if (parsed && typeof parsed.items === "object") resolvedItems = parsed.items;
          }
        }
      } catch {
        // Non-fatal: leave unresolved entries marked null to avoid tight retries.
      } finally {
        let changed = false;
        for (const p of batch) {
          const key = p.toLowerCase();
          this.mediaPending.delete(key);
          const entry = resolvedItems && Object.prototype.hasOwnProperty.call(resolvedItems, p)
            ? resolvedItems[p]
            : null;
          this.mediaMeta.set(key, entry || null);
          if (entry && entry.exists !== false) changed = true;
        }
        this.mediaResolveInFlight = false;
        if (changed && !this.closed) {
          const atBottom = this.isViewportAtBottom();
          this.rebuildRows();
          if (atBottom) {
            this.autoFollow = true;
            this.scrollToBottom();
          }
          taskCx.notify();
        }
        if (this.mediaResolveQueued && !this.closed) {
          this.mediaResolveQueued = false;
          this.scheduleMediaResolve(taskCx);
        }
      }
    });
  }

  scheduleFileExistsCheck(cx) {
    if (checking() || this.closed || !cx) return;
    if (this.fileCheckInFlight) {
      this.fileCheckQueued = true;
      return;
    }
    const cwd = this.timeline.meta.cwd || this.viewProps.cwd || "";
    const unresolved = collectCandidateFilePaths(
      this.timeline.items,
      cwd,
      home(),
      this.fileExistsCache
    ).filter((p) => !this.fileCheckPending.has(p.toLowerCase()));
    if (unresolved.length === 0) return;

    const batch = unresolved.slice(0, 64);
    for (const p of batch) this.fileCheckPending.add(p.toLowerCase());
    this.fileCheckInFlight = true;

    cx.spawn(async (taskCx) => {
      let stats = null;
      try {
        const res = await exec("node", ["-e", CHECK_FILES_EXISTS_SCRIPT, JSON.stringify(batch)], {
          timeout: 6000,
        });
        if (res && res.code === 0 && res.stdout) {
          const parsed = JSON.parse(res.stdout);
          if (parsed && typeof parsed === "object") stats = parsed;
        }
      } catch {
        // Non-fatal: leave unverified paths marked missing to avoid tight retries.
      } finally {
        let changed = false;
        for (const p of batch) {
          const key = p.toLowerCase();
          this.fileCheckPending.delete(key);
          const entry = stats && Object.prototype.hasOwnProperty.call(stats, p)
            ? stats[p]
            : { exists: false, isFile: false };
          this.fileExistsCache.set(key, entry);
          if (entry && entry.isFile === true) changed = true;
        }
        this.fileCheckInFlight = false;
        if (changed && !this.closed) {
          const atBottom = this.isViewportAtBottom();
          this.rebuildRows();
          if (atBottom) {
            this.autoFollow = true;
            this.scrollToBottom();
          }
          taskCx.notify();
        }
        if (this.fileCheckQueued && !this.closed) {
          this.fileCheckQueued = false;
          this.scheduleFileExistsCheck(taskCx);
        }
      }
    });
  }

  async openFileInAutoFiles(filePath, cx) {
    const cwd = this.timeline.meta.cwd || this.viewProps.cwd || activeFallbackCwd();
    const absPath = resolvePath(filePath, cwd, home());
    if (!absPath) return;

    const cacheKey = absPath.toLowerCase();
    let entry = this.fileExistsCache.get(cacheKey);
    if (!entry) {
      try {
        const res = await exec("node", ["-e", CHECK_FILES_EXISTS_SCRIPT, JSON.stringify([absPath])], {
          timeout: 3000,
        });
        if (res && res.code === 0 && res.stdout) {
          const parsed = JSON.parse(res.stdout);
          if (parsed && Object.prototype.hasOwnProperty.call(parsed, absPath)) {
            entry = parsed[absPath];
            this.fileExistsCache.set(cacheKey, entry);
          }
        }
      } catch {
        entry = null;
      }
    }
    if (!entry || !entry.exists || !entry.isFile) {
      notify({
        title: "File not found",
        body: folderDisplay(absPath, home()),
        level: "warning",
        timeout: 2200,
      });
      return;
    }

    if (isMediaFilePath(absPath)) {
      try {
        const plat = detectPlatform();
        let res;
        if (plat === "windows") {
          const winPath = absPath.replace(/\//g, "\\");
          res = await exec("node", ["-e", OPEN_MEDIA_WIN_SCRIPT, winPath], { timeout: 5000 });
        } else if (plat === "macos") {
          res = await exec("open", [absPath], { timeout: 5000 });
        } else {
          res = await exec("xdg-open", [absPath], { timeout: 5000 });
        }
        if (res && res.code !== 0) {
          throw new Error((res.stderr || res.stdout || `exit ${res.code}`).trim());
        }
        notify({
          title: "Opening externally",
          body: folderDisplay(absPath, home()),
          level: "info",
          timeout: 1800,
        });
      } catch (err) {
        notify({
          title: "Failed to open media file",
          body: String(err?.message ?? err),
          level: "error",
          timeout: 3000,
        });
      }
      return;
    }

    if (!this.client?.connected) {
      if (cx) this.client?.retryNow?.(cx);
      notify({
        title: "Not connected",
        body: "Agent daemon is disconnected; reconnecting…",
        level: "warning",
        timeout: 2200,
      });
      return;
    }
    try {
      await this.client.request("open_file", {
        path: absPath,
        cwd,
        terminalId: this.viewProps.terminalId || this.timeline.meta.terminalId || "",
        sessionId: this.sessionId || this.timeline.meta.id || "",
        spaceId: activeSpaceId(),
        explicit: true,
      });
      notify({
        title: "Opening in Neovim",
        body: folderDisplay(absPath, home()),
        level: "info",
        timeout: 1800,
      });
    } catch (err) {
      notify({
        title: "Failed to open file",
        body: String(err?.message ?? err),
        level: "error",
        timeout: 3000,
      });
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
        this.scrollToBottom();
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
        this.scrollToBottom();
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
        this.rowTopOffset(prevHdrIdx) + (this.rows[prevHdrIdx]?.height || 0) <= offsetY;

      if (this.expandedTools.has(row.toolId)) this.expandedTools.delete(row.toolId);
      else this.expandedTools.add(row.toolId);
      this.rebuildRows();
      if (atBottom) {
        this.autoFollow = true;
        this.scrollToBottom();
      } else if (hdrAboveViewport) {
        const nextHdrIdx = this.rowIndexMap.get(hdrKey);
        const offsetBase = Math.max(0, this.rows.length - this.visibleRowLimit);
        const hasMoreBanner = offsetBase > 0 ? 1 : 0;
        if (nextHdrIdx !== undefined && nextHdrIdx >= offsetBase) {
          this.scrollHandle.scroll_to_item(nextHdrIdx - offsetBase + hasMoreBanner);
        }
      }
      this.preserveFocusAfterToggle(cx);
      cx.notify();
      return;
    }
    if (row.kind === "code-hdr") {
      cx.write_to_clipboard(row.code || "");
      this.copiedKey = row.codeKey;
      this.rebuildRows();
      this.preserveFocusAfterToggle(cx);
      cx.notify();
      cx.timer.after(1500, () => {
        if (this.copiedKey === row.codeKey && !this.closed) {
          this.copiedKey = null;
          this.rebuildRows();
          cx.notify();
        }
      });
      return;
    }
    if (row.kind === "file-strip" && row.groupId) {
      const atBottom = this.isViewportAtBottom();
      if (this.expandedFileGroups.has(row.groupId)) this.expandedFileGroups.delete(row.groupId);
      else this.expandedFileGroups.add(row.groupId);
      this.rebuildRows();
      if (atBottom) {
        this.autoFollow = true;
        this.scrollToBottom();
      }
      this.preserveFocusAfterToggle(cx);
      cx.notify();
      return;
    }
    if (row.kind === "file-link" && row.link?.path) {
      void this.openFileInAutoFiles(row.link.path, cx);
      return;
    }
    if (row.kind === "media-card" && row.filePath) {
      void this.openFileInAutoFiles(row.filePath, cx);
      return;
    }
    if (row.kind === "tool-file" && row.filePath) {
      void this.openFileInAutoFiles(row.filePath, cx);
    }
  }

  toggleAllCot(cx) {
    const anchor = this.captureScrollAnchor();
    this.cotDefaultCollapsed = !this.cotDefaultCollapsed;
    this.collapsedCot.clear();
    this.rebuildRows();
    this.restoreScrollAnchor(anchor, cx);
    this.preserveFocusAfterToggle(cx);
    cx.notify();
  }

  toggleAllTools(cx) {
    const anchor = this.captureScrollAnchor();
    this.toolsDefaultExpanded = !this.toolsDefaultExpanded;
    this.expandedTools.clear();
    this.rebuildRows();
    this.restoreScrollAnchor(anchor, cx);
    this.preserveFocusAfterToggle(cx);
    cx.notify();
  }

  activeApproval() {
    const list = this.timeline.meta.pendingRequests;
    return Array.isArray(list) && list.length > 0 ? list[0] : null;
  }

  syncApprovalState() {
    const req = this.activeApproval();
    const nextId = req?.requestId || null;
    if (nextId === this.approvalRequestId) return;

    const hadPrev = Boolean(this.approvalRequestId);
    this.approvalRequestId = nextId;
    this.approvalSelectedIndex = 0;
    this.approvalSubmitting = false;

    if (!req) {
      this.approvalFocused = false;
      this.approvalInput?.set_value("");
      this.approvalEditor?.set_value("");
      if (hadPrev && !this.picker) {
        this.input?.focus();
      }
      return;
    }

    const mode = normalizeApprovalMode(req);
    const prefill = typeof req.prefill === "string" ? req.prefill : "";
    if (mode === "editor") {
      this.approvalEditor.set_value(prefill);
      this.approvalFocused = true;
      this.approvalEditor.focus();
    } else if (mode === "input") {
      this.approvalInput.set_value(prefill);
      this.approvalFocused = true;
      this.approvalInput.focus();
    } else {
      this.approvalFocused = true;
      if (!this.picker) {
        this.handle.focus();
      }
    }
  }

  async submitApprovalOption(opt, cx) {
    const req = this.activeApproval();
    if (!req || !this.sessionId || !this.client?.connected || this.approvalSubmitting) return;
    this.approvalSubmitting = true;
    try {
      const payload = { sessionId: this.sessionId, requestId: req.requestId };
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
      await this.client.request("respond_request", payload);
    } catch (err) {
      notify({ title: "Response failed", body: String(err?.message ?? err), level: "error", timeout: 2500 });
    } finally {
      this.approvalSubmitting = false;
      cx.notify();
    }
  }

  async submitApprovalText(cx) {
    const req = this.activeApproval();
    if (!req || !this.sessionId || !this.client?.connected || this.approvalSubmitting) return;
    const mode = normalizeApprovalMode(req);
    const val = mode === "editor" ? this.approvalEditor.value() : this.approvalInput.value();
    this.approvalSubmitting = true;
    try {
      const payload = { sessionId: this.sessionId, requestId: req.requestId };
      if (req.method === "elicitation") {
        payload.action = "accept";
        const props = req.requestedSchema?.properties;
        const propKeys = props && typeof props === "object" ? Object.keys(props) : [];
        payload.content = propKeys.length === 1 ? { [propKeys[0]]: val } : { value: val };
      } else {
        payload.value = val;
      }
      await this.client.request("respond_request", payload);
    } catch (err) {
      notify({ title: "Response failed", body: String(err?.message ?? err), level: "error", timeout: 2500 });
    } finally {
      this.approvalSubmitting = false;
      cx.notify();
    }
  }

  async cancelApproval(cx) {
    const req = this.activeApproval();
    if (!req || !this.sessionId || !this.client?.connected || this.approvalSubmitting) return;
    this.approvalSubmitting = true;
    try {
      await this.client.request("respond_request", {
        sessionId: this.sessionId,
        requestId: req.requestId,
        cancelled: true,
        action: "cancel",
      });
    } catch (err) {
      notify({ title: "Cancel failed", body: String(err?.message ?? err), level: "error", timeout: 2500 });
    } finally {
      this.approvalSubmitting = false;
      cx.notify();
    }
  }

  applyPickerFilter() {
    if (!this.picker) return;
    const p = this.picker;
    if (p.kind === "model-ref" || p.kind === "model-switch") {
      p.filtered = fuzzyFilter(
        p.items,
        p.query,
        (m) => `${m.ref || ""} ${m.provider || ""} ${m.id || ""} ${m.name || ""} ${m.harness || ""}`,
        100
      );
    } else if (p.kind === "command") {
      p.filtered = filterCommands(p.items, p.query, 60);
    } else if (p.kind === "file") {
      p.filtered = fuzzyFilter(p.items, p.query, (f) => f, 80, { allowFlex: false });
    } else if (p.kind === "resume") {
      p.filtered = fuzzyFilter(
        p.items,
        p.query,
        (c) => `${c.title || ""} ${c.id || ""} ${c.sessionId || ""}`,
        80
      );
    } else if (p.kind === "path") {
      p.filtered = filterPathEntries(p.items, p.query, 100);
    }
    p.selectedIndex = 0;
  }

  closePicker(cx, restoreFocus = true) {
    if (!this.picker) return;
    const savedRange = this.picker.savedRange;
    const wasModal = this.picker.kind === "model-ref" || this.picker.kind === "model-switch" || this.picker.kind === "resume";
    this.picker = null;
    if (wasModal) {
      this.pickerInput.set_value("");
    }
    if (restoreFocus) {
      this.input.focus();
      if (wasModal && savedRange) {
        try {
          this.input.set_selected_range(savedRange);
        } catch {
          // Ignore range bounds drift.
        }
      }
    }
    cx.notify();
  }

  insertAtComposer(text, range, cx) {
    this.suppressTrigger = true;
    try {
      this.input.focus();
      if (range && Number.isFinite(range.start) && Number.isFinite(range.end)) {
        try {
          this.input.set_selected_range(range);
          this.input.replace(text);
        } catch {
          const cur = this.input.value();
          const start = Math.max(0, Math.min(range.start, cur.length));
          const end = Math.max(start, Math.min(range.end, cur.length));
          this.input.set_value(cur.slice(0, start) + text + cur.slice(end));
          this.input.set_selected_range({ start: start + text.length, end: start + text.length });
        }
      } else {
        this.input.replace(text);
      }
    } finally {
      this.suppressTrigger = false;
    }
    this.syncComposerSnapshot();
    cx.notify();
  }

  openModelRefPicker(cx) {
    const savedRange = this.input.selected_range();
    const harness = this.timeline.meta.harness || this.viewProps.harness || "pi";
    const localModels = (this.timeline.meta.availableModels || []).map((m) => ({
      ...m,
      harness: m.harness || harness,
      ref: m.ref || (m.provider ? `${m.provider}/${m.id}` : m.id),
    }));

    this.picker = {
      kind: "model-ref",
      query: "",
      items: localModels,
      filtered: localModels,
      selectedIndex: 0,
      savedRange,
      triggerRange: null,
      loading: Boolean(this.client?.connected),
      error: "",
    };
    this.pickerInput.set_value("");
    this.pickerInput.focus();
    cx.notify();

    if (!this.client?.connected) {
      this.picker.loading = false;
      cx.notify();
      return;
    }

    cx.spawn(async (taskCx) => {
      try {
        const res = await this.client.request("list_models", { sessionId: this.sessionId });
        if (this.closed || this.picker?.kind !== "model-ref") return;
        const models = Array.isArray(res?.models) ? res.models : [];
        if (models.length > 0) {
          this.picker.items = models;
          this.applyPickerFilter();
        }
        this.picker.loading = false;
      } catch (err) {
        if (this.closed || this.picker?.kind !== "model-ref") return;
        this.picker.loading = false;
        if (this.picker.items.length === 0) {
          this.picker.error = String(err?.message ?? err);
        }
      }
      taskCx.notify();
    });
  }

  openModelSwitchPicker(cx) {
    const savedRange = this.input.selected_range();
    const harness = this.timeline.meta.harness || this.viewProps.harness || "pi";
    const sessionModels = (this.timeline.meta.availableModels || []).map((m) => ({
      ...m,
      harness: m.harness || harness,
      ref: m.ref || (m.provider ? `${m.provider}/${m.id}` : m.id),
    }));

    this.picker = {
      kind: "model-switch",
      query: "",
      items: sessionModels,
      filtered: sessionModels,
      selectedIndex: 0,
      savedRange,
      triggerRange: null,
      loading: sessionModels.length === 0 && Boolean(this.client?.connected),
      error: "",
    };
    this.pickerInput.set_value("");
    this.pickerInput.focus();
    cx.notify();

    if (sessionModels.length === 0 && this.client?.connected && this.sessionId) {
      cx.spawn(async (taskCx) => {
        try {
          const res = await this.client.request("get_models", { sessionId: this.sessionId });
          if (this.closed || this.picker?.kind !== "model-switch") return;
          const models = Array.isArray(res?.models)
            ? res.models.map((m) => ({ ...m, harness, ref: m.ref || (m.provider ? `${m.provider}/${m.id}` : m.id) }))
            : [];
          this.picker.items = models;
          this.applyPickerFilter();
          this.picker.loading = false;
        } catch (err) {
          if (this.closed || this.picker?.kind !== "model-switch") return;
          this.picker.loading = false;
          this.picker.error = String(err?.message ?? err);
        }
        taskCx.notify();
      });
    }
  }

  openResumePicker(cx) {
    const savedRange = this.input.selected_range();
    const harness = this.timeline.meta.harness || this.viewProps.harness || "pi";
    const cwd = this.timeline.meta.cwd || this.viewProps.cwd || activeFallbackCwd();
    this.picker = {
      kind: "resume",
      query: "",
      items: [],
      filtered: [],
      selectedIndex: 0,
      savedRange,
      triggerRange: null,
      loading: true,
      error: "",
    };
    this.pickerInput.set_value("");
    this.pickerInput.focus();
    cx.notify();

    if (!this.client?.connected) {
      this.picker.loading = false;
      this.picker.error = "Agent daemon is disconnected";
      cx.notify();
      return;
    }

    cx.spawn(async (taskCx) => {
      try {
        const res = await this.client.request("list_conversations", {
          sessionId: this.sessionId,
          harness,
          cwd,
          limit: 50,
        });
        if (this.closed || this.picker?.kind !== "resume") return;
        this.picker.items = Array.isArray(res?.conversations) ? res.conversations : [];
        this.applyPickerFilter();
        this.picker.loading = false;
      } catch (err) {
        if (this.closed || this.picker?.kind !== "resume") return;
        this.picker.loading = false;
        this.picker.error = String(err?.message ?? err);
      }
      taskCx.notify();
    });
  }

  cancelFileQueryTimer() {
    if (this.fileQueryTimer) {
      try {
        this.fileQueryTimer.cancel?.();
      } catch {
        // Ignore already-completed timer.
      }
      this.fileQueryTimer = null;
    }
  }

  fetchWorkspaceFiles(cx, cwd, query) {
    if (!cwd || !this.client?.connected) return;
    const reqSeq = (this.filesCache.reqSeq || 0) + 1;
    const normalizedQuery = String(query || "").trim();
    const prevSameCwd = this.filesCache.cwd === cwd;
    this.filesCache = {
      cwd,
      files: prevSameCwd ? this.filesCache.files : [],
      loaded: prevSameCwd ? this.filesCache.loaded : false,
      truncated: prevSameCwd ? this.filesCache.truncated : false,
      loading: true,
      error: "",
      lastQuery: normalizedQuery,
      reqSeq,
    };
    if (this.picker?.kind === "file") {
      this.picker.loading = true;
      this.picker.error = "";
    }
    cx.spawn(async (taskCx) => {
      try {
        const res = await this.client.request("list_files", {
          sessionId: this.sessionId,
          cwd,
          query: normalizedQuery,
          limit: normalizedQuery ? 200 : 500,
        });
        if (this.closed || this.filesCache.reqSeq !== reqSeq || this.filesCache.cwd !== cwd) return;
        const files = Array.isArray(res?.files) ? res.files : [];
        const truncated = Boolean(res?.truncated) || this.filesCache.truncated;
        this.filesCache = {
          cwd,
          files,
          loaded: true,
          truncated,
          loading: false,
          error: "",
          lastQuery: normalizedQuery,
          reqSeq,
        };
        if (this.picker?.kind === "file") {
          this.picker.items = files;
          this.picker.loading = false;
          this.picker.error = "";
          if (truncated && normalizedQuery) {
            this.picker.filtered = files.slice(0, 80);
            this.picker.selectedIndex = 0;
          } else {
            this.applyPickerFilter();
          }
        }
      } catch (err) {
        if (this.closed || this.filesCache.reqSeq !== reqSeq || this.filesCache.cwd !== cwd) return;
        const msg = String(err?.message ?? err);
        this.filesCache = {
          cwd,
          files: [],
          loaded: true,
          truncated: this.filesCache.truncated,
          loading: false,
          error: msg,
          lastQuery: normalizedQuery,
          reqSeq,
        };
        if (this.picker?.kind === "file") {
          this.picker.loading = false;
          this.picker.error = msg;
        }
      }
      taskCx.notify();
    });
  }

  scheduleWorkspaceFilesQuery(cx, cwd, query) {
    this.cancelFileQueryTimer();
    this.fileQueryTimer = cx.timer.after(80, (timerCx) => {
      this.fileQueryTimer = null;
      if (this.closed || this.picker?.kind !== "file") return;
      this.fetchWorkspaceFiles(timerCx, cwd, query);
    });
  }

  updateComposerTrigger(cx) {
    if (this.isModalPickerOpen()) {
      return;
    }
    const text = this.input.value();
    const sel = this.input.selected_range();
    const cursor = sel && Number.isFinite(sel.end) ? sel.end : text.length;

    // Keep inline path picker in sync as the user refines or leaves the token.
    if (this.picker?.kind === "path") {
      const tok = extractPathToken(text, cursor);
      if (tok && tok.start === this.picker.triggerRange?.start && tok.dirPart === this.picker.dirPart) {
        this.picker.query = tok.basePart;
        this.picker.triggerRange = { start: tok.start, end: tok.end };
        this.applyPickerFilter();
        if (this.picker.filtered.length === 0) {
          this.picker = null;
        }
        return;
      }
      this.picker = null;
    }

    const trigger = detectComposerTrigger(text, cursor);

    if (!trigger) {
      this.cancelFileQueryTimer();
      if (this.picker && (this.picker.kind === "command" || this.picker.kind === "file")) {
        this.picker = null;
      }
      return;
    }

    if (trigger.kind === "command") {
      this.cancelFileQueryTimer();
      const items = mergeCommands(this.timeline.meta.commands);
      this.picker = {
        kind: "command",
        query: trigger.query,
        items,
        filtered: [],
        selectedIndex: 0,
        savedRange: null,
        triggerRange: { start: trigger.start, end: trigger.end },
        loading: false,
        error: "",
      };
      this.applyPickerFilter();
      return;
    }

    if (trigger.kind === "file") {
      const cwd = this.timeline.meta.cwd || this.viewProps.cwd || activeFallbackCwd();
      const normalizedQuery = String(trigger.query || "").trim();
      const sameCwd = this.filesCache.cwd === cwd;
      const cacheLoaded = sameCwd && this.filesCache.loaded && !this.filesCache.loading;
      const needRemoteQuery =
        !sameCwd ||
        (!this.filesCache.loaded && !this.filesCache.loading) ||
        (this.filesCache.truncated && normalizedQuery !== this.filesCache.lastQuery);

      this.picker = {
        kind: "file",
        query: trigger.query,
        items: cacheLoaded ? this.filesCache.files : [],
        filtered: [],
        selectedIndex: 0,
        savedRange: null,
        triggerRange: { start: trigger.start, end: trigger.end },
        loading: needRemoteQuery || (sameCwd && this.filesCache.loading),
        error: cacheLoaded ? this.filesCache.error : "",
      };

      if (cacheLoaded && this.filesCache.truncated && normalizedQuery === this.filesCache.lastQuery) {
        this.picker.filtered = this.filesCache.files.slice(0, 80);
      } else {
        this.applyPickerFilter();
      }

      if (!sameCwd || (!this.filesCache.loaded && !this.filesCache.loading)) {
        this.cancelFileQueryTimer();
        this.fetchWorkspaceFiles(cx, cwd, normalizedQuery);
      } else if (this.filesCache.truncated && normalizedQuery !== this.filesCache.lastQuery) {
        this.scheduleWorkspaceFilesQuery(cx, cwd, normalizedQuery);
      }
    }
  }

  async handleBuiltinCommand(name, cx) {
    const cmd = String(name || "").toLowerCase();
    if (cmd === "copy") {
      this.suppressTrigger = true;
      this.input.set_value("");
      this.suppressTrigger = false;
      this.picker = null;
      this.copyLastAssistantMessage(cx);
      this.input.focus();
      cx.notify();
      return true;
    }
    if (cmd === "resume") {
      this.suppressTrigger = true;
      this.input.set_value("");
      this.suppressTrigger = false;
      this.picker = null;
      this.openResumePicker(cx);
      return true;
    }
    if (cmd === "clear") {
      this.suppressTrigger = true;
      this.input.set_value("");
      this.suppressTrigger = false;
      this.picker = null;
      if (this.sessionId && this.client?.connected) {
        try {
          await this.client.request("new_session", { sessionId: this.sessionId });
        } catch (err) {
          notify({ title: "Clear failed", body: String(err?.message ?? err), level: "error", timeout: 2500 });
        }
      }
      this.input.focus();
      cx.notify();
      return true;
    }
    if (cmd === "exit" || cmd === "quit") {
      if (this.exitInFlight) return true;
      this.exitInFlight = true;
      try {
        this.suppressTrigger = true;
        this.input.set_value("");
        this.suppressTrigger = false;
        this.picker = null;
        const sid = this.sessionId || this.timeline.meta.id || null;
        const paneKey = this.resolvePaneKey();
        const termId = this.viewProps.terminalId || this.timeline.meta.terminalId || "";
        this.exiting = true;

        if (sid) {
          let closedViaWs = false;
          if (this.client?.connected) {
            try {
              await this.requestWithTimeout("close_session", { sessionId: sid }, cx, 5000);
              closedViaWs = true;
            } catch (err) {
              const msg = String(err?.message ?? err);
              if (!msg.includes("Session not found:")) {
                notify({ title: "Exit warning", body: msg, level: "warning", timeout: 2500 });
              }
            }
          }
          if (!closedViaWs) {
            await this.killDaemonSessionFast(sid, cx, 2500);
          }
        }

        this.sessionId = null;
        if (paneKey) {
          this.clearPersistedSessionRef(paneKey);
          const panesRaw = shared(SHARED_PANES_KEY);
          if (panesRaw && typeof panesRaw === "object" && paneKey in panesRaw) {
            const nextPanes = { ...panesRaw };
            delete nextPanes[paneKey];
            setShared(SHARED_PANES_KEY, nextPanes);
          }
        }
        if (termId) {
          this.clearFlipRecord(termId);
          const pendingRaw = shared(SHARED_PENDING_CLOSES_KEY);
          if (pendingRaw && typeof pendingRaw === "object" && termId in pendingRaw) {
            const nextPending = { ...pendingRaw };
            delete nextPending[termId];
            setShared(SHARED_PENDING_CLOSES_KEY, nextPending);
          }
        }

        const termAlive = Boolean(
          termId && terminals().some((t) => t.address === termId && t.state === "live")
        );

        if (termAlive && paneKey) {
          let shellPaneId =
            panes().find((p) => p.terminal === termId && p.pane !== paneKey)?.pane || null;

          if (!shellPaneId) {
            try {
              await exec(
                "herdr-app",
                ["do", "pane.focus", JSON.stringify({ pane: paneKey })],
                { timeout: 3000 }
              );
            } catch {
              // Best-effort focus before restoring the shell pane.
            }
            let keepRes = null;
            try {
              keepRes = await exec(
                "herdr-app",
                ["do", "terminal.keep", JSON.stringify({ terminal: termId, place: "right" })],
                { timeout: 4000 }
              );
            } catch {
              keepRes = null;
            }
            let keepPending = false;
            if (keepRes?.code === 0) {
              try {
                const keepData = JSON.parse(keepRes.stdout || "{}");
                shellPaneId = typeof keepData?.pane === "string" && keepData.pane ? keepData.pane : null;
                keepPending = Boolean(keepData?.pending);
              } catch {
                shellPaneId = null;
              }
            }
            if (!shellPaneId && keepRes?.code === 0) {
              const deadline = Date.now() + (keepPending ? 2500 : 600);
              while (!shellPaneId && Date.now() < deadline) {
                const restored = panes().find((p) => p.terminal === termId && p.pane !== paneKey);
                if (restored?.pane) {
                  shellPaneId = restored.pane;
                  break;
                }
                await cx.sleep(80);
              }
            }
            if (!shellPaneId) {
              let fallbackRes = null;
              try {
                fallbackRes = await exec(
                  "herdr-app",
                  ["do", "terminal.keep", JSON.stringify({ terminal: termId })],
                  { timeout: 4000 }
                );
              } catch {
                fallbackRes = null;
              }
              if (fallbackRes?.code === 0) {
                try {
                  const fbData = JSON.parse(fallbackRes.stdout || "{}");
                  shellPaneId = typeof fbData?.pane === "string" && fbData.pane ? fbData.pane : null;
                } catch {
                  shellPaneId = null;
                }
                if (!shellPaneId) {
                  const deadline = Date.now() + 800;
                  while (!shellPaneId && Date.now() < deadline) {
                    const restored = panes().find((p) => p.terminal === termId && p.pane !== paneKey);
                    if (restored?.pane) {
                      shellPaneId = restored.pane;
                      break;
                    }
                    await cx.sleep(80);
                  }
                }
              }
            }
          }

          if (shellPaneId) {
            let restoreOk = false;
            try {
              const restoreRes = await exec(
                "node",
                ["-e", RESTORE_CLOSE_SCRIPT, paneKey, shellPaneId, termId],
                { timeout: 5000 }
              );
              restoreOk = restoreRes?.code === 0;
            } catch {
              restoreOk = false;
            }
            if (!restoreOk) {
              run("pane.close", { pane: paneKey });
              run("pane.focus", { pane: shellPaneId });
            }
            return true;
          }

          run("pane.close", { pane: paneKey });
          notify({
            title: "Session closed",
            body: "Agent session ended; shell could not be restored inline.",
            level: "warning",
            timeout: 2500,
          });
          return true;
        }

        if (paneKey) {
          run("pane.close", { pane: paneKey });
          return true;
        }

        if (termAlive && !panes().some((p) => p.terminal === termId)) {
          run("terminal.keep", { terminal: termId });
        }
        this.exiting = false;
        notify({ title: "Session closed", body: "Agent session ended.", level: "info", timeout: 2000 });
        cx.notify();
        return true;
      } finally {
        this.exitInFlight = false;
      }
    }
    return false;
  }

  async confirmPickerItem(item, cx) {
    const p = this.picker;
    if (!p || item === undefined) return;
    this.lastPickerConfirmAt = Date.now();

    if (p.kind === "model-ref") {
      const rawRef = item.ref || (item.provider ? `${item.provider}/${item.id}` : item.id);
      const harness = item.harness || this.timeline.meta.harness || this.viewProps.harness || "";
      let ref = rawRef;
      if (harness && rawRef) {
        if (rawRef.startsWith(`${harness}:`)) {
          ref = rawRef;
        } else if (rawRef.startsWith(`${harness}/`)) {
          ref = `${harness}:${rawRef.slice(harness.length + 1)}`;
        } else {
          ref = `${harness}:${rawRef}`;
        }
      }
      const savedRange = p.savedRange;
      this.closePicker(cx, false);
      this.insertAtComposer(ref, savedRange, cx);
      return;
    }

    if (p.kind === "model-switch") {
      this.closePicker(cx, true);
      if (!this.sessionId || !this.client?.connected) return;
      try {
        await this.client.request("set_model", {
          sessionId: this.sessionId,
          provider: item.provider || undefined,
          modelId: item.id,
        });
      } catch (err) {
        notify({ title: "Model switch failed", body: String(err?.message ?? err), level: "error", timeout: 2800 });
      }
      cx.notify();
      return;
    }

    if (p.kind === "resume") {
      this.closePicker(cx, true);
      if (!this.sessionId || !this.client?.connected) return;
      try {
        await this.client.request("switch_session", {
          sessionId: this.sessionId,
          sessionPath: item.sessionPath || undefined,
          conversationId: item.sessionId || item.id || undefined,
        });
        notify({
          title: "Session resumed",
          body: item.title || item.id || "",
          level: "info",
          timeout: 1800,
        });
      } catch (err) {
        notify({ title: "Resume failed", body: String(err?.message ?? err), level: "error", timeout: 2800 });
      }
      cx.notify();
      return;
    }

    if (p.kind === "command") {
      if (item.source === "builtin") {
        await this.handleBuiltinCommand(item.name, cx);
        return;
      }
      const range = p.triggerRange;
      this.picker = null;
      this.insertAtComposer(`/${item.name} `, range, cx);
      return;
    }

    if (p.kind === "file") {
      const range = p.triggerRange;
      const ref = /\s/.test(item) ? `@"${item}" ` : `@${item} `;
      this.picker = null;
      this.lastPickerBeforeNewline = null;
      this.insertAtComposer(ref, range, cx);
      return;
    }

    if (p.kind === "path") {
      const res = resolvePathAccept(p, item);
      this.lastPickerBeforeNewline = null;
      this.insertAtComposer(res.completed, res.range, cx);
      if (res.keepOpen) {
        this.reopenPathPickerForDir(
          res.nextDirPart,
          res.dirTrail,
          res.quote,
          res.nextTriggerRange,
          cx
        );
      } else {
        this.picker = null;
      }
      return;
    }
  }

  reopenPathPickerForDir(dirPart, dirTrail, quote, triggerRange, cx) {
    const seq = ++this.pathCompleteSeq;
    this.picker = createPathPickerState({
      dirPart,
      dirTrail,
      quote,
      query: "",
      triggerRange,
      items: [],
      loading: true,
    });
    this.input.focus();
    cx.spawn(async (taskCx) => {
      const entries = await this.scanPathEntries(dirPart, "");
      if (
        this.closed ||
        seq !== this.pathCompleteSeq ||
        this.picker?.kind !== "path" ||
        this.picker.dirPart !== dirPart
      ) {
        return;
      }
      this.picker = createPathPickerState({
        dirPart,
        dirTrail,
        quote,
        query: this.picker.query,
        triggerRange: this.picker.triggerRange,
        items: entries,
        loading: false,
      });
      this.input.focus();
      taskCx.notify();
    });
  }

  async scanPathEntries(dirPath, _basePart) {
    const cwd = this.timeline.meta.cwd || this.viewProps.cwd || activeFallbackCwd();
    const resolvedDir = resolvePath(dirPath, cwd, home());
    if (!resolvedDir) return [];

    const normalizeAndSort = (rawEntries) => {
      const out = [];
      for (const entry of rawEntries) {
        const name = typeof entry?.name === "string" ? entry.name : "";
        if (!name) continue;
        out.push({ name, isDir: Boolean(entry.isDir) });
      }
      out.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
      return out;
    };

    try {
      const dirents = await fs.readdir(resolvedDir, { withFileTypes: true });
      return normalizeAndSort(
        dirents.map((d) => ({ name: d.name, isDir: Boolean(d.isDirectory?.()) }))
      );
    } catch {
      // Paths outside the mod's fs capability use exec with the user environment.
    }

    try {
      const script = [
        "const fs=require('fs');",
        "const dir=process.argv[1];",
        "try{",
        "const out=fs.readdirSync(dir,{withFileTypes:true}).map(d=>({name:d.name,isDir:d.isDirectory()}));",
        "console.log(JSON.stringify(out));",
        "}catch{console.log('[]');}",
      ].join("");
      const res = await exec("node", ["-e", script, resolvedDir], { timeout: 3000 });
      if (res.code !== 0) return [];
      const parsed = JSON.parse((res.stdout || "[]").trim() || "[]");
      return Array.isArray(parsed) ? normalizeAndSort(parsed) : [];
    } catch {
      return [];
    }
  }

  completePathFromComposer(cx) {
    const text = this.input.value();
    const sel = this.input.selected_range();
    const cursor = sel && Number.isFinite(sel.end) ? sel.end : text.length;
    const tok = extractPathToken(text, cursor);
    if (!tok) return false;

    const seq = ++this.pathCompleteSeq;
    cx.spawn(async (taskCx) => {
      const allEntries = await this.scanPathEntries(tok.dirPart, "");
      if (this.closed || seq !== this.pathCompleteSeq) return;
      const matches = filterPathEntries(allEntries, tok.basePart, 100);
      if (matches.length === 0) return;

      const curText = this.input.value();
      const curSel = this.input.selected_range();
      const curCursor = curSel && Number.isFinite(curSel.end) ? curSel.end : curText.length;
      if (curText !== text || curCursor !== cursor) return;

      if (matches.length === 1) {
        const res = resolvePathAccept(tok, matches[0]);
        this.insertAtComposer(res.completed, res.range, taskCx);
        if (res.keepOpen) {
          this.reopenPathPickerForDir(
            res.nextDirPart,
            res.dirTrail,
            res.quote,
            res.nextTriggerRange,
            taskCx
          );
        } else {
          this.picker = null;
        }
        return;
      }

      const lcp = commonPrefix(matches.map((m) => m.name));
      let nextEnd = tok.end;
      let nextQuery = tok.basePart;
      if (lcp.length > tok.basePart.length) {
        const completed = `${tok.dirPart}${lcp}`;
        this.suppressTrigger = true;
        try {
          const updated = curText.slice(0, tok.start) + completed + curText.slice(tok.end);
          this.setComposerValue(updated, tok.start + completed.length, true);
          nextEnd = tok.start + completed.length;
          nextQuery = lcp;
        } finally {
          this.suppressTrigger = false;
        }
      }

      this.picker = createPathPickerState({
        dirPart: tok.dirPart,
        dirTrail: tok.dirTrail,
        quote: tok.quote,
        query: nextQuery,
        triggerRange: { start: tok.start, end: nextEnd },
        items: allEntries,
        loading: false,
      });
      this.input.focus();
      taskCx.notify();
    });
    return true;
  }

  openExternalEditor(cx) {
    if (this.externalEditorActive) {
      const liveTerm = this.externalEditorTermId
        ? terminals().find((t) => t.address === this.externalEditorTermId && t.state === "live")
        : null;
      const livePane = this.externalEditorPaneId
        ? panes().some((p) => p.pane === this.externalEditorPaneId)
        : false;
      if (liveTerm && livePane) {
        run("pane.focus", { pane: this.externalEditorPaneId });
        notify({ title: "External editor open", body: "Close the active editor pane to apply changes.", level: "info", timeout: 2000 });
        return;
      }
      // Recover from any stale lock if the tracked editor already exited.
      this.clearExternalEditorWatcher();
    }

    const initialDraft = this.input.value();
    const initialPaneKey = this.resolvePaneKey();
    const focusedPaneAtLaunch = focused()?.pane || null;
    this.externalEditorActive = true;

    // Wrap entire async workflow in cx.spawn so AsyncContext stays valid across awaits.
    try {
      cx.spawn(async (taskCx) => {
        let tmpDir = "";
        let editorCmd = "";
        let tmpFile = "";
        let editorPaneId = null;
        let editorTermId = null;

        try {
          const isWin = detectPlatform() === "windows";
          try {
            const envRes = await exec(
              "node",
              [
                "-e",
                "const os=require('os');console.log(JSON.stringify({tmp:os.tmpdir(),visual:process.env.VISUAL||'',editor:process.env.EDITOR||''}))",
              ],
              { timeout: 5000 }
            );
            if (envRes.code === 0) {
              const info = JSON.parse((envRes.stdout || "{}").trim() || "{}");
              tmpDir = typeof info.tmp === "string" ? info.tmp : "";
              editorCmd = (info.visual || info.editor || "").trim();
            }
          } catch {
            // Fall back to app data dir and nvim below.
          }

          const editorArgv = parseCommandArgv(editorCmd);
          if (editorArgv.length === 0) editorArgv.push("nvim");

          const fileName = `herdr-composer-${Date.now()}-${Math.floor(Math.random() * 1e6)}.md`;
          tmpFile = tmpDir
            ? `${normSlashes(tmpDir)}/${fileName}`
            : `${normSlashes(appHome())}/data/unified-agent/${fileName}`;
          if (isWin) tmpFile = tmpFile.replace(/\//g, "\\");

          try {
            await writeTextFile(tmpFile, initialDraft, null);
          } catch {
            const fallbackDir = `${normSlashes(appHome())}/data/unified-agent`;
            try {
              await fs.mkdir(fallbackDir, { recursive: true });
            } catch {
              // Ignore if directory already exists.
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

          this.externalEditorPaneId = editorPaneId;
          this.externalEditorTermId = editorTermId;

          // Auto-zoom (fullscreen) and focus the Neovim pane once it mounts in panes().
          if (editorPaneId) {
            for (let attempt = 0; attempt < 15 && !this.closed; attempt += 1) {
              const p = panes().find((x) => x.pane === editorPaneId);
              if (p) {
                if (!p.zoomed) {
                  run("pane.zoom", { pane: editorPaneId });
                }
                run("pane.focus", { pane: editorPaneId });
                break;
              }
              await taskCx.sleep(35);
            }
          }

          const resolveReturnPane = () => {
            const allPanes = panes();
            if (initialPaneKey && allPanes.some((p) => p.pane === initialPaneKey)) {
              return initialPaneKey;
            }
            const resolved = this.resolvePaneKey();
            if (resolved && allPanes.some((p) => p.pane === resolved)) {
              return resolved;
            }
            if (
              focusedPaneAtLaunch &&
              allPanes.some((p) => p.pane === focusedPaneAtLaunch && p.mod === "unified-agent")
            ) {
              return focusedPaneAtLaunch;
            }
            const uaPanes = allPanes.filter(
              (p) => p.mod === "unified-agent" && p.pane !== editorPaneId
            );
            return uaPanes.length === 1 ? uaPanes[0].pane : null;
          };

          const returnPaneKey = resolveReturnPane();
          const startedAt = Date.now();
          let seenLive = false;

          while (!this.closed) {
            await taskCx.sleep(250);
            if (this.closed) break;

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

          if (!this.closed && tmpFile) {
            try {
              const edited = await readTextFile(tmpFile);
              if (edited !== null) {
                const normalized = edited.replace(/\r\n/g, "\n");
                const cleaned =
                  !initialDraft.endsWith("\n") && normalized.endsWith("\n")
                    ? normalized.slice(0, -1)
                    : normalized;
                this.setComposerValue(cleaned, cleaned.length, true);
              }
            } catch {
              // Ignore missing/unreadable temp file.
            }
          }

          // Unzoom (if still zoomed) and close the finished editor pane, then remove finished hc terminal.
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

          if (!this.closed) {
            await taskCx.sleep(40);
            const targetPane =
              (returnPaneKey && panes().some((p) => p.pane === returnPaneKey) ? returnPaneKey : null) ||
              resolveReturnPane();
            if (targetPane) run("pane.focus", { pane: targetPane });
            this.focusComposerDeferred(taskCx);
            taskCx.notify();
          }
        } catch (err) {
          notify({
            title: "External editor failed",
            body: String(err?.message ?? err),
            level: "warning",
            timeout: 4000,
          });
        } finally {
          this.clearExternalEditorWatcher();
          if (tmpFile) {
            void exec("node", ["-e", "try{require('fs').unlinkSync(process.argv[1])}catch{}", tmpFile], { timeout: 3000 }).catch(() => {});
          }
          if (!this.closed) taskCx.notify();
        }
      });
    } catch (err) {
      this.clearExternalEditorWatcher();
      notify({
        title: "External editor failed",
        body: String(err?.message ?? err),
        level: "warning",
        timeout: 4000,
      });
    }
  }

  handleEscapeAction(cx) {
    if (this.picker) {
      const isInline =
        this.picker.kind === "command" ||
        this.picker.kind === "file" ||
        this.picker.kind === "path";
      this.closePicker(cx, !isInline);
      return;
    }
    if (this.activeApproval()) {
      void this.cancelApproval(cx);
      return;
    }
    if (this.timeline.meta.streaming) {
      void this.abortTurn(cx);
    }
  }

  handleTabAction(cx) {
    this.lastTabKeyAt = Date.now();
    if (this.picker) {
      const item = this.picker.filtered[this.picker.selectedIndex];
      if (item !== undefined) {
        void this.confirmPickerItem(item, cx);
      } else {
        this.input.focus();
      }
      return;
    }
    this.completePathFromComposer(cx);
    // Keep focus firmly inside the composer.
    this.focusComposerDeferred(cx);
  }

  handleShiftTabAction(cx) {
    this.lastTabKeyAt = Date.now();
    void this.cycleThinkingEffort(cx);
    if (!this.isModalPickerOpen()) {
      this.focusComposerDeferred(cx);
    }
  }

  movePickerSelection(delta, cx) {
    if (!this.picker) return false;
    const count = this.picker.filtered.length;
    if (count > 0) {
      this.picker.selectedIndex = (this.picker.selectedIndex + delta + count) % count;
      cx.notify();
    }
    return true;
  }

  handleEnterAction(asFollowUp, cx) {
    // 1. If any picker is open (or was just dismissed by a newline inserted by Textarea), confirm it.
    const recent = this.lastPickerBeforeNewline;
    if (this.picker) {
      const item = this.picker.filtered[this.picker.selectedIndex];
      this.lastPickerBeforeNewline = null;
      const nlInfo = stripInsertedNewline(this.prevComposerValue, this.input.value(), this.prevComposerRange);
      if (nlInfo.found) {
        this.setComposerValue(nlInfo.text, nlInfo.index, true);
      }
      if (item !== undefined) {
        void this.confirmPickerItem(item, cx);
      }
      return;
    }
    if (recent && Date.now() - recent.at < 150) {
      this.lastPickerBeforeNewline = null;
      this.picker = recent.picker;
      this.setComposerValue(recent.prevValue, recent.prevRange?.end ?? recent.prevValue.length, true);
      const item = this.picker.filtered[this.picker.selectedIndex];
      if (item !== undefined) {
        void this.confirmPickerItem(item, cx);
      }
      return;
    }

    if (Date.now() - this.lastPickerConfirmAt < 150) return;

    // 2. Strip any newline that Textarea may have inserted mid-text on Enter.
    const curVal = this.input.value();
    const nlInfo = stripInsertedNewline(this.prevComposerValue, curVal, this.prevComposerRange);
    if (nlInfo.found) {
      this.setComposerValue(nlInfo.text, nlInfo.index, true);
    }
    if (!this.input.value().trim()) {
      this.setComposerValue("", 0, true);
      cx.notify();
      return;
    }
    void this.submitFromComposer(asFollowUp, cx);
  }

  composerWrapCols() {
    const zoom = settings()?.zoom || 1;
    const fontSize = this.composerFontSize || 13;
    const measuredW =
      this.composerWindowWidthPx > 0
        ? this.composerWindowWidthPx / zoom
        : this.composerWidthPx > 0
          ? this.composerWidthPx
          : Math.max(200, this.widthPx - 140);
    return computeComposerWrapCols(measuredW, fontSize, {
      horizontalPaddingPx: 8,
      borderPx: 2,
      scrollbarPx: 0,
    });
  }

  handleComposerArrow(direction, cx) {
    if (this.picker) {
      return this.movePickerSelection(direction === "up" ? -1 : 1, cx);
    }
    const cur = this.input.value();
    const sel = this.input.selected_range();
    const cursor = sel && Number.isFinite(sel.end) ? sel.end : cur.length;
    const wrapCols = this.composerWrapCols();

    if (direction === "up") {
      const res = moveCursorVertically(cur, cursor, "up", wrapCols);
      if (!res.boundary) {
        try {
          this.input.set_selected_range({ start: res.cursor, end: res.cursor });
        } catch {
          // Ignore range bounds drift.
        }
        this.syncComposerSnapshot();
        cx.notify();
        return true;
      }
      if (this.promptHistory.length > 0 && (cur === "" || this.historyIndex !== -1)) {
        if (this.historyIndex === -1) {
          this.historyDraft = cur;
          this.historyIndex = this.promptHistory.length - 1;
        } else if (this.historyIndex > 0) {
          this.historyIndex -= 1;
        }
        const nextText = this.promptHistory[this.historyIndex];
        this.setComposerValue(nextText, nextText.length, true);
        cx.notify();
        return true;
      }
      try {
        this.input.set_selected_range({ start: res.cursor, end: res.cursor });
      } catch {
        // Ignore range bounds drift.
      }
      this.syncComposerSnapshot();
      cx.notify();
      return true;
    }

    const res = moveCursorVertically(cur, cursor, "down", wrapCols);
    if (!res.boundary) {
      try {
        this.input.set_selected_range({ start: res.cursor, end: res.cursor });
      } catch {
        // Ignore range bounds drift.
      }
      this.syncComposerSnapshot();
      cx.notify();
      return true;
    }

    if (this.historyIndex !== -1) {
      if (this.historyIndex < this.promptHistory.length - 1) {
        this.historyIndex += 1;
        const nextText = this.promptHistory[this.historyIndex];
        this.setComposerValue(nextText, nextText.length, true);
      } else {
        this.historyIndex = -1;
        this.setComposerValue(this.historyDraft, this.historyDraft.length, true);
      }
      cx.notify();
      return true;
    }

    try {
      this.input.set_selected_range({ start: res.cursor, end: res.cursor });
    } catch {
      // Ignore range bounds drift.
    }
    this.syncComposerSnapshot();
    cx.notify();
    return true;
  }

  handleCtrlW(cx) {
    const cur = this.input.value();
    const sel = this.input.selected_range();
    const selEnd = sel && Number.isFinite(sel.end) ? Math.max(0, Math.min(sel.end, cur.length)) : cur.length;
    const next = deletePrevWord(cur, sel);
    if (next.text !== cur || next.cursor !== selEnd) {
      const prevSuppress = this.suppressTrigger;
      this.suppressTrigger = true;
      try {
        if (typeof this.input.replace === "function" && next.cursor <= selEnd) {
          this.input.set_selected_range({ start: next.cursor, end: selEnd });
          this.input.replace("");
        } else {
          this.setComposerValue(next.text, next.cursor, true);
        }
      } catch {
        this.setComposerValue(next.text, next.cursor, true);
      } finally {
        this.suppressTrigger = prevSuppress;
      }
      this.syncComposerSnapshot();
      this.updateComposerTrigger(cx);
      cx.notify();
    }
  }

  handleCtrlJ(cx) {
    const cur = this.input.value();
    const sel = this.input.selected_range();
    const start = sel && Number.isFinite(sel.start) ? Math.max(0, Math.min(sel.start, cur.length)) : cur.length;
    const end = sel && Number.isFinite(sel.end) ? Math.max(start, Math.min(sel.end, cur.length)) : start;
    const next = cur.slice(0, start) + "\n" + cur.slice(end);
    this.allowNextNewline = true;
    this.lastPickerBeforeNewline = null;
    try {
      if (typeof this.input.replace === "function") {
        this.input.set_selected_range({ start, end });
        this.input.replace("\n");
      } else {
        this.setComposerValue(next, start + 1, false);
      }
    } catch {
      this.setComposerValue(next, start + 1, false);
    } finally {
      this.allowNextNewline = false;
    }
    this.syncComposerSnapshot();
    this.picker = this.picker && this.isModalPickerOpen() ? this.picker : null;
    cx.notify();
  }

  handleCtrlC(cx) {
    const cur = this.input.value();
    const sel = this.input.selected_range();
    if (sel && Number.isFinite(sel.start) && Number.isFinite(sel.end) && sel.end > sel.start) {
      cx.write_to_clipboard(cur.slice(sel.start, sel.end));
      return;
    }
    if (cur.length > 0) {
      this.clearCtrlCHint();
      this.picker = this.picker && this.isModalPickerOpen() ? this.picker : null;
      this.historyIndex = -1;
      this.setComposerValue("", 0, true);
      cx.notify();
      return;
    }
    const now = Date.now();
    if (this.ctrlCPendingUntil > now) {
      this.clearCtrlCHint();
      void this.handleBuiltinCommand("exit", cx);
      return;
    }
    this.clearCtrlCHint();
    this.ctrlCPendingUntil = now + CTRL_C_EXIT_WINDOW_MS;
    this.ctrlCTimer = cx.timer.after(CTRL_C_EXIT_WINDOW_MS + 50, (timerCx) => {
      this.ctrlCPendingUntil = 0;
      this.ctrlCTimer = null;
      timerCx.notify();
    });
    cx.notify();
  }

  handleCtrlD(cx) {
    if (this.input.value().length === 0) {
      this.clearCtrlCHint();
      void this.handleBuiltinCommand("exit", cx);
    }
  }

  handlePickerAction(action, cx) {
    if (!this.picker) return;
    if (action === "up") {
      this.movePickerSelection(-1, cx);
    } else if (action === "down") {
      this.movePickerSelection(1, cx);
    } else if (action === "enter" || action === "tab") {
      this.lastTabKeyAt = Date.now();
      const item = this.picker.filtered[this.picker.selectedIndex];
      if (item !== undefined) {
        void this.confirmPickerItem(item, cx);
      }
    } else if (action === "escape") {
      const isInline = this.picker.kind === "command" || this.picker.kind === "file" || this.picker.kind === "path";
      this.closePicker(cx, !isInline);
    } else if (action === "cycle_effort") {
      this.handleShiftTabAction(cx);
    }
  }

  async cycleThinkingEffort(cx) {
    if (!this.sessionId || !this.client?.connected) return;
    const levels = this.timeline.meta.availableThinkingLevels || [];
    if (levels.length === 0) {
      notify({
        title: "Effort unavailable",
        body: "This model or session does not expose thinking levels.",
        level: "info",
        timeout: 1800,
      });
      return;
    }
    try {
      const res = await this.client.request("cycle_thinking_level", { sessionId: this.sessionId });
      if (res?.level) {
        this.timeline.meta.thinkingLevel = res.level;
        this.publishPaneMeta();
      }
    } catch (err) {
      notify({ title: "Effort cycle failed", body: String(err?.message ?? err), level: "error", timeout: 2500 });
    }
    cx.notify();
  }

  async submitFromComposer(asFollowUp, cx) {
    const now = Date.now();
    if (this.sending || now - this.lastSendAt < 80 || now - this.lastPickerConfirmAt < 150) return;
    const raw = this.input.value();
    const text = raw.replace(/\r\n/g, "\n").trim();
    const attachments = this.pendingAttachments.length > 0 ? [...this.pendingAttachments] : [];
    if (!text && attachments.length === 0) return;

    const builtinMatch = attachments.length === 0 ? /^\/(resume|clear|exit|quit|copy)$/i.exec(text) : null;
    if (builtinMatch) {
      await this.handleBuiltinCommand(builtinMatch[1], cx);
      return;
    }

    if (!this.client?.connected) {
      this.client?.retryNow?.(cx);
      notify({ title: "Not connected", body: "Reconnecting to agent daemon…", level: "warning", timeout: 2500 });
      return;
    }
    if (!this.sessionId) {
      notify({ title: "Not connected", body: "Agent session is not ready yet.", level: "warning", timeout: 2500 });
      return;
    }

    this.sending = true;
    this.lastSendAt = now;
    this.clearCtrlCHint();
    this.pendingAttachments = [];
    this.setComposerValue("", 0, true);
    if (text) {
      this.promptHistory.push(text);
      if (this.promptHistory.length > MAX_HISTORY) this.promptHistory.shift();
    }
    this.historyIndex = -1;
    this.historyDraft = "";
    this.autoFollow = true;
    cx.notify();

    try {
      const caps = this.timeline.meta.capabilities || {};
      const streaming = this.timeline.meta.streaming;
      const basePayload = {
        sessionId: this.sessionId,
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
      };
      if (streaming && asFollowUp && caps.supportsFollowUp) {
        await this.client.request("follow_up", basePayload);
      } else if (streaming && !asFollowUp && caps.supportsSteer) {
        await this.client.request("steer", basePayload);
      } else if (streaming) {
        await this.client.request("message", {
          ...basePayload,
          deliverAs: "followUp",
        });
      } else {
        await this.client.request("prompt", basePayload);
      }
      if (this.autoFollow) this.scrollToBottom(cx);
    } catch (err) {
      this.timeline.items.push({
        id: `send-err-${Date.now()}`,
        role: "error",
        text: String(err?.message ?? err),
        ts: Date.now(),
      });
      this.rebuildRows();
    } finally {
      this.sending = false;
      cx.notify();
    }
  }

  async abortTurn(cx) {
    if (!this.sessionId || !this.client?.connected) return;
    try {
      await this.client.request("abort", { sessionId: this.sessionId });
    } catch (err) {
      notify({ title: "Interrupt failed", body: String(err?.message ?? err), level: "error", timeout: 2500 });
    }
    cx.notify();
  }

  handleKeyDown(e, cx) {
    const key = e.key;
    const mods = e.modifiers || {};

    // Global shortcuts work across composer, pickers, and approval cards.
    if (mods.control && !mods.alt && (key === "p" || key === "P")) {
      cx.stop_propagation();
      if (this.picker?.kind === "model-ref") this.closePicker(cx, true);
      else this.openModelRefPicker(cx);
      return;
    }
    if (mods.control && !mods.alt && (key === "l" || key === "L")) {
      cx.stop_propagation();
      if (this.picker?.kind === "model-switch") this.closePicker(cx, true);
      else this.openModelSwitchPicker(cx);
      return;
    }
    if (mods.control && !mods.alt && (key === "t" || key === "T")) {
      cx.stop_propagation();
      this.toggleAllCot(cx);
      return;
    }
    if (mods.control && !mods.alt && (key === "o" || key === "O")) {
      cx.stop_propagation();
      this.toggleAllTools(cx);
      return;
    }
    if (mods.control && !mods.alt && !mods.shift && (key === "g" || key === "G")) {
      cx.stop_propagation();
      void this.openExternalEditor(cx);
      return;
    }

    // Effort cycle works everywhere inside the pane without stealing composer focus.
    if ((key === "tab" && mods.shift && !mods.control && !mods.alt) || e.keystroke === "shift-tab") {
      cx.stop_propagation();
      this.handleShiftTabAction(cx);
      return;
    }

    // Active picker navigation.
    if (this.picker) {
      const isInline = this.picker.kind === "command" || this.picker.kind === "file" || this.picker.kind === "path";
      if (key === "escape") {
        cx.stop_propagation();
        this.closePicker(cx, !isInline);
        return;
      }
      if (key === "up" && !mods.control && !mods.alt) {
        cx.stop_propagation();
        this.movePickerSelection(-1, cx);
        return;
      }
      if (key === "down" && !mods.control && !mods.alt) {
        cx.stop_propagation();
        this.movePickerSelection(1, cx);
        return;
      }
      if (key === "tab" && !mods.shift && !mods.control && !mods.alt) {
        cx.stop_propagation();
        this.handleTabAction(cx);
        return;
      }
      if (key === "enter" && mods.shift && !mods.alt && !mods.control) {
        this.allowNextNewline = true;
        this.lastPickerBeforeNewline = null;
        return;
      }
      if (key === "enter" && !mods.shift && !mods.alt && !mods.control) {
        cx.stop_propagation();
        this.handleEnterAction(false, cx);
        return;
      }
      return;
    }

    // Active inline approval or structured question card.
    const approval = this.activeApproval();
    if (approval) {
      const mode = normalizeApprovalMode(approval);
      if (key === "escape") {
        cx.stop_propagation();
        void this.cancelApproval(cx);
        return;
      }
      if (mode === "editor" && key === "enter" && mods.control) {
        cx.stop_propagation();
        void this.submitApprovalText(cx);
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
          const chosen = opts[this.approvalSelectedIndex] || opts[0];
          void this.submitApprovalOption(chosen, cx);
          return;
        }
        if (!mods.control && !mods.alt && !mods.shift && /^[1-9]$/.test(key)) {
          const idx = Number.parseInt(key, 10) - 1;
          if (idx >= 0 && idx < opts.length) {
            cx.stop_propagation();
            void this.submitApprovalOption(opts[idx], cx);
            return;
          }
        }
      }
    }

    if (key === "tab" && !mods.shift && !mods.control && !mods.alt) {
      cx.stop_propagation();
      this.handleTabAction(cx);
      return;
    }
    if (mods.control && !mods.alt && !mods.shift && (key === "w" || key === "W")) {
      cx.stop_propagation();
      this.handleCtrlW(cx);
      return;
    }
    if (mods.control && !mods.alt && !mods.shift && (key === "j" || key === "J")) {
      cx.stop_propagation();
      this.handleCtrlJ(cx);
      return;
    }
    if (mods.control && !mods.alt && !mods.shift && (key === "c" || key === "C")) {
      cx.stop_propagation();
      this.handleCtrlC(cx);
      return;
    }
    if (mods.control && !mods.alt && !mods.shift && (key === "d" || key === "D")) {
      cx.stop_propagation();
      this.handleCtrlD(cx);
      return;
    }
    if (key === "escape" && this.timeline.meta.streaming) {
      cx.stop_propagation();
      void this.abortTurn(cx);
      return;
    }
    if (key === "enter" && mods.shift && !mods.alt && !mods.control) {
      this.allowNextNewline = true;
      this.lastPickerBeforeNewline = null;
      return;
    }
    if (key === "enter" && mods.alt && !mods.control) {
      cx.stop_propagation();
      this.handleEnterAction(true, cx);
      return;
    }
    if (key === "enter" && !mods.shift && !mods.alt && !mods.control) {
      cx.stop_propagation();
      this.handleEnterAction(false, cx);
      return;
    }
    if (key === "up" && !mods.shift && !mods.control && !mods.alt) {
      cx.stop_propagation();
      this.handleComposerArrow("up", cx);
      return;
    }
    if (key === "down" && !mods.shift && !mods.control && !mods.alt) {
      cx.stop_propagation();
      this.handleComposerArrow("down", cx);
      return;
    }
    // Typing anywhere in the pane focuses the composer and preserves the character.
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
      this.setComposerValue(
        cur.slice(0, start) + e.key_char + cur.slice(end),
        start + e.key_char.length,
        false
      );
      cx.notify();
    }
  }

  renderStartupContextSummary(t) {
    const meta = this.timeline.meta;
    const sc = meta.startupContext;
    const contextFiles = Array.isArray(sc?.contextFiles) ? sc.contextFiles : [];
    const seenSkills = new Set();
    const skills = [];
    const addSkill = (name, source) => {
      const clean = String(name ?? "").replace(/^skill:/i, "").trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (seenSkills.has(key)) return;
      seenSkills.add(key);
      skills.push({ name: clean, source });
    };
    if (Array.isArray(sc?.skills)) {
      for (const sk of sc.skills) {
        if (sk && sk.name) addSkill(sk.name, sk.source);
      }
    }
    if (Array.isArray(meta.commands) && meta.commands.length > 0) {
      const isAgy = (meta.harness || this.viewProps.harness) === "agy";
      for (const c of meta.commands) {
        if (c && c.name && (c.source === "skill" || (isAgy && c.source === "native"))) {
          addSkill(c.name, c.source);
        }
      }
    }
    skills.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    const extensions = Array.isArray(sc?.extensions) ? sc.extensions : [];

    if (contextFiles.length === 0 && skills.length === 0 && extensions.length === 0) {
      return null;
    }

    const formatListPreview = (entries, maxShown, getter) => {
      const names = entries.map(getter).filter(Boolean);
      if (names.length <= maxShown) return names.join(", ");
      return `${names.slice(0, maxShown).join(", ")} +${names.length - maxShown} more`;
    };

    const renderSection = (label, countText, bodyText, accentColor) =>
      h_flex()
        .w_full()
        .gap(8)
        .items_start()
        .child(
          div()
            .flex_none()
            .w(78)
            .text_size(10.5)
            .font_semibold()
            .text_color(accentColor || t.muted)
            .child(countText ? `${label} (${countText})` : label)
        )
        .child(
          div()
            .flex_1()
            .min_w(0)
            .whitespace_normal()
            .text_size(10.5)
            .text_color(t.dim)
            .child(bodyText)
        );

    return v_flex()
      .w_full()
      .max_w(620)
      .mt(4)
      .px(12)
      .py(9)
      .gap(6)
      .rounded(8)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .when(contextFiles.length > 0, (el) =>
        el.child(
          renderSection(
            "Context",
            String(contextFiles.length),
            formatListPreview(contextFiles, 6, (f) => f.label || f.path),
            t.accent
          )
        )
      )
      .when(skills.length > 0, (el) =>
        el.child(
          renderSection(
            "Skills",
            String(skills.length),
            formatListPreview(skills, 14, (sk) => sk.name),
            t.ansi6
          )
        )
      )
      .when(extensions.length > 0, (el) =>
        el.child(
          renderSection(
            "Extensions",
            String(extensions.length),
            formatListPreview(extensions, 12, (ext) => ext.name),
            t.mauve || t.ansi5 || t.ansi4
          )
        )
      );
  }

  renderTopBar(t, monoFamily, hasPaneHeader) {
    const meta = this.timeline.meta;
    const rawHarness = String(meta.harness || this.viewProps.harness || "agent").toLowerCase();
    const hIcon = harnessIconPath(rawHarness);
    const hColor = harnessAccentColor(rawHarness, t);
    const streaming = Boolean(meta.streaming) && this.connState === "connected";
    const isReconnecting = this.connState === "disconnected" && this.connReconnecting;
    const isActive =
      streaming ||
      (this.connState === "connected" && (meta.status === "working" || meta.status === "starting")) ||
      this.connState === "connecting" ||
      isReconnecting;
    const retrySec =
      this.connNextRetryMs && this.connNextRetryMs > 0
        ? `${Math.max(1, Math.round(this.connNextRetryMs / 1000))}s`
        : "";
    const statusLabel =
      this.connState === "connecting"
        ? "connecting"
        : isReconnecting
          ? `reconnecting${this.connAttempt ? ` (#${this.connAttempt})` : ""}${retrySec ? ` · ${retrySec}` : ""}`
          : this.connState === "disconnected"
            ? "disconnected"
            : meta.status === "starting"
              ? "starting"
              : meta.status === "blocked"
                ? "needs input"
                : meta.status === "error"
                  ? "error"
                  : streaming || meta.status === "working"
                    ? "streaming"
                    : "ready";
    const statusColor =
      this.connState !== "connected"
        ? this.connState === "connecting"
          ? t.ansi3
          : t.ansi1
        : meta.status === "working" || streaming
          ? t.working
          : meta.status === "blocked"
            ? t.blocked
            : meta.status === "error"
              ? t.ansi1
              : t.teal || t.ansi2;
    const gitTokens =
      !hasPaneHeader && this.gitBranch && this.gitStatus
        ? buildGitStatusTokens(this.gitStatus, t)
        : [];
    const cotExpanded = !this.cotDefaultCollapsed;
    const toolsExpanded = this.toolsDefaultExpanded;
    const cotColor = t.purple || t.ansi5 || t.accent;
    const toolsColor = t.ansi6 || t.accent;
    const modelLabel = formatModelLabel(meta.model);

    return div()
      .flex_none()
      .relative()
      .h(28)
      .w_full()
      .bg(t.topbar || t.chrome)
      .border_b_1()
      .border_color(t.border)
      .child(
        h_flex()
          .size_full()
          .px(14)
          .gap(8)
          .items_center()
          .when(!hasPaneHeader, (el) =>
            el.child(
              h_flex()
                .flex_none()
                .gap(6)
                .items_center()
                .when(Boolean(hIcon), (ic) =>
                  ic.child(svg(hIcon).size(13).flex_none().text_color(hColor))
                )
                .when(!hIcon, (ic) =>
                  ic.child(div().size(7).rounded(4).bg(hColor))
                )
                .child(
                  div()
                    .text_size(11.5)
                    .font_semibold()
                    .text_color(hColor)
                    .child(rawHarness)
                )
                .child(
                  div()
                    .text_size(10)
                    .text_color(t.fgMuted || t.dim)
                    .child("·")
                )
                .child(
                  h_flex()
                    .gap(5)
                    .items_center()
                    .child(
                      div()
                        .size(6)
                        .rounded(3)
                        .bg(statusColor)
                        .when(isActive, (dot) =>
                          dot.loop("opacity", { from: 0.3, to: 1, period: 1400, easing: "ease-in-out" })
                        )
                    )
                    .child(
                      div()
                        .text_size(10.5)
                        .text_color(isActive || meta.status === "blocked" || meta.status === "error" ? statusColor : t.dim)
                        .child(statusLabel)
                    )
                )
            )
          )
          .when(hasPaneHeader && this.connState !== "connected", (el) =>
            el.child(
              h_flex()
                .flex_none()
                .gap(6)
                .items_center()
                .child(
                  div()
                    .size(6)
                    .rounded(3)
                    .bg(statusColor)
                    .when(isActive, (dot) =>
                      dot.loop("opacity", { from: 0.3, to: 1, period: 1400, easing: "ease-in-out" })
                    )
                )
                .child(
                  div()
                    .text_size(10.5)
                    .font_medium()
                    .text_color(statusColor)
                    .child(statusLabel)
                )
                .when(this.connState === "disconnected", (btn) =>
                  btn.child(
                    div()
                      .id("ua-topbar-retry")
                      .tab_stop(false)
                      .px(6)
                      .h(18)
                      .flex()
                      .items_center()
                      .rounded(4)
                      .bg(t.surface)
                      .border_1()
                      .border_color(t.border)
                      .text_size(10)
                      .font_medium()
                      .text_color(t.foreground)
                      .cursor_pointer()
                      .hover((st) => st.bg(t.border))
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        this.client?.retryNow?.(cx);
                      })
                      .child("Retry")
                  )
                )
            )
          )
          .when(hasPaneHeader && modelLabel !== "—", (el) =>
            el.child(
              div()
                .max_w(260)
                .truncate()
                .text_size(10.5)
                .text_color(t.dim)
                .child(modelLabel)
            )
          )
          .child(div().flex_1())
          .when(!hasPaneHeader && Boolean(this.gitBranch), (el) =>
            el.child(
              h_flex()
                .flex_none()
                .gap(5)
                .items_center()
                .pr(4)
                .child(
                  div()
                    .text_size(10.5)
                    .font_medium()
                    .text_color(t.mauve || t.ansi5)
                    .child(this.gitBranch)
                )
                .children(
                  gitTokens.map((tok) =>
                    h_flex()
                      .flex_none()
                      .gap(2)
                      .items_center()
                      .text_size(10.5)
                      .when(tok.bold, (g) => g.font_semibold())
                      .text_color(tok.color)
                      .when(Boolean(tok.glyph), (g) =>
                        g.child(div().font_family(monoFamily).text_size(10).child(tok.glyph))
                      )
                      .child(tok.text)
                  )
                )
            )
          )
          .child(
            div()
              .id("ua-topbar-cot")
              .tab_stop(false)
              .flex_none()
              .h(18)
              .px(6)
              .flex()
              .items_center()
              .rounded(4)
              .bg(cotExpanded ? cotColor + "1c" : t.surface + "80")
              .border_1()
              .border_color(cotExpanded ? cotColor + "55" : t.border)
              .text_size(10)
              .font_medium()
              .text_color(cotExpanded ? cotColor : t.dim)
              .cursor_pointer()
              .opacity(cotExpanded ? 1 : 0.78)
              .transition("opacity", { duration: 120, easing: "ease-out" })
              .hover((st) => st.opacity(1).bg(cotColor + "26"))
              .tooltip("Toggle thinking (Ctrl+T)")
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.toggleAllCot(cx);
              })
              .child("CoT")
          )
          .child(
            div()
              .id("ua-topbar-tools")
              .tab_stop(false)
              .flex_none()
              .h(18)
              .px(6)
              .flex()
              .items_center()
              .rounded(4)
              .bg(toolsExpanded ? toolsColor + "1c" : t.surface + "80")
              .border_1()
              .border_color(toolsExpanded ? toolsColor + "55" : t.border)
              .text_size(10)
              .font_medium()
              .text_color(toolsExpanded ? toolsColor : t.dim)
              .cursor_pointer()
              .opacity(toolsExpanded ? 1 : 0.78)
              .transition("opacity", { duration: 120, easing: "ease-out" })
              .hover((st) => st.opacity(1).bg(toolsColor + "26"))
              .tooltip("Toggle tool details (Ctrl+O)")
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.toggleAllTools(cx);
              })
              .child("Tools")
          )
      )
      .child(
        div()
          .absolute()
          .bottom(0)
          .left(0)
          .right(0)
          .h(1)
          .opacity(streaming ? 1 : 0)
          .transition("opacity", { duration: 220, easing: "ease-out" })
          .when(streaming, (el) =>
            el.child(
              div()
                .size_full()
                .bg(t.working || t.accent)
                .loop("opacity", { from: 0.25, to: 0.95, period: 1600, easing: "ease-in-out" })
            )
          )
      );
  }

  renderEmptyState(t) {
    const meta = this.timeline.meta;
    const rawHarness = String(meta.harness || this.viewProps.harness || "agent").toLowerCase();
    const hIcon = harnessIconPath(rawHarness);
    const hColor = harnessAccentColor(rawHarness, t);
    const cwd = meta.cwd || this.viewProps.cwd || activeFallbackCwd();
    const isBusy =
      this.connState === "connecting" || meta.status === "starting";
    const stateText =
      this.connState === "connecting"
        ? "Connecting to agent daemon…"
        : this.connState === "disconnected" && this.connReconnecting
          ? `Disconnected — reconnecting${this.connAttempt ? ` (attempt ${this.connAttempt})` : ""}…`
          : this.connState === "disconnected"
            ? `Disconnected${this.connError ? `: ${this.connError}` : ""}`
            : meta.status === "starting"
              ? `Starting ${rawHarness} session…`
              : "Ready";
    const startupSummary = this.renderStartupContextSummary(t);

    return v_flex()
      .size_full()
      .items_center()
      .justify_center()
      .gap(10)
      .px(24)
      .child(
        div()
          .size(44)
          .flex()
          .items_center()
          .justify_center()
          .rounded(12)
          .bg(hColor + "18")
          .border_1()
          .border_color(hColor + "44")
          .when(Boolean(hIcon), (el) =>
            el.child(
              svg(hIcon)
                .size(24)
                .text_color(hColor)
                .when(isBusy, (ic) =>
                  ic.loop("opacity", { from: 0.45, to: 1, period: 1400, easing: "ease-in-out" })
                )
            )
          )
          .when(!hIcon, (el) =>
            el.child(
              div()
                .text_size(12)
                .font_semibold()
                .text_color(hColor)
                .child(rawHarness.toUpperCase())
            )
          )
      )
      .child(
        h_flex()
          .gap(7)
          .items_center()
          .child(
            div()
              .size(6)
              .rounded(3)
              .bg(
                this.connState === "disconnected"
                  ? t.ansi1
                  : isBusy
                    ? t.working
                    : t.teal || t.ansi2
              )
              .when(isBusy, (el) =>
                el.loop("opacity", { from: 0.35, to: 1, period: 1300, easing: "ease-in-out" })
              )
          )
          .child(div().text_size(13.5).font_medium().text_color(t.foreground).child(stateText))
      )
      .child(
        div()
          .text_size(11.5)
          .text_color(t.dim)
          .child(folderDisplay(cwd, home()))
      )
      .when(Boolean(startupSummary), (el) => el.child(startupSummary));
  }

  renderQueueStrip(t) {
    const q = this.timeline.meta.queue || { steering: [], followUp: [] };
    const steering = Array.isArray(q.steering) ? q.steering : [];
    const followUp = Array.isArray(q.followUp) ? q.followUp : [];
    if (!steering.length && !followUp.length) return null;

    const toPreview = (entry) => {
      const raw = typeof entry === "string" ? entry : (entry?.text ?? "");
      const oneLine = String(raw).replace(/\s+/g, " ").trim();
      return oneLine || "(empty)";
    };

    const items = [];
    for (const s of steering) {
      items.push({ kind: "steer", badge: "STEER", color: t.ansi3, text: toPreview(s) });
    }
    for (const f of followUp) {
      items.push({ kind: "followUp", badge: "FOLLOW-UP", color: t.ansi6, text: toPreview(f) });
    }

    const maxShown = 4;
    const shown = items.slice(0, maxShown);
    const hidden = items.length - shown.length;

    return v_flex()
      .flex_none()
      .px(16)
      .pt(4)
      .pb(2)
      .gap(4)
      .children(
        shown.map((it) =>
          h_flex()
            .w_full()
            .px(9)
            .py(4)
            .gap(8)
            .items_center()
            .rounded(6)
            .bg(t.raised)
            .border_l_2()
            .border_color(it.color)
            .overflow_hidden()
            .child(
              div()
                .flex_none()
                .px(5)
                .h(16)
                .flex()
                .items_center()
                .rounded(4)
                .bg(it.color + "24")
                .border_1()
                .border_color(it.color + "44")
                .text_size(9.5)
                .font_semibold()
                .text_color(it.color)
                .child(it.badge)
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(11.5)
                .text_color(t.foreground)
                .child(it.text)
            )
        )
      )
      .when(hidden > 0, (el) =>
        el.child(
          div()
            .px(4)
            .text_size(10.5)
            .text_color(t.dim)
            .child(`+${hidden} more queued`)
        )
      );
  }

  renderTelemetryBar(t) {
    const meta = this.timeline.meta;
    const caps = meta.capabilities || {};
    const usage = meta.usage || {};
    const modelLabel = formatModelLabel(meta.model);
    const effort = meta.thinkingLevel || "";
    const hasCtx = caps.reportsContextWindow && Number.isFinite(usage.contextPercent);
    const ctxPct = hasCtx ? Math.round(usage.contextPercent) : null;
    const ctxRatioText =
      caps.reportsContextWindow &&
      Number.isFinite(usage.contextTokens) &&
      usage.contextTokens >= 0 &&
      Number.isFinite(usage.contextWindow) &&
      usage.contextWindow > 0
        ? `${formatTokens(usage.contextTokens)}/${formatTokens(usage.contextWindow)}`
        : "";
    const ctxColor =
      ctxPct === null
        ? t.dim
        : ctxPct >= 85
          ? t.ansi1
          : ctxPct >= 65
            ? t.ansi3
            : t.teal || t.ansi2;
    const tokensText =
      usage.inputTokens > 0 || usage.outputTokens > 0
        ? `↑${formatTokens(usage.inputTokens)} ↓${formatTokens(usage.outputTokens)}`
        : "—";
    const cacheText = formatCacheHit(usage.cacheHitRate, caps.reportsCacheHit);
    const tpsText = formatTps(usage.tps, caps.reportsTps);
    const costText = formatCost(usage.costUsd, caps.reportsCost);

    const isActive =
      Boolean(meta.streaming) ||
      meta.status === "working" ||
      meta.status === "starting" ||
      this.connState === "connecting";
    const statusDotColor =
      this.connState !== "connected"
        ? this.connState === "connecting"
          ? t.ansi3
          : t.ansi1
        : meta.status === "working" || meta.streaming
          ? t.working
          : meta.status === "blocked"
            ? t.blocked
            : meta.status === "error"
              ? t.ansi1
              : t.teal || t.ansi2;
    const modelColor = t.ansi4 || t.accent;
    const effortColor = t.mauve || t.ansi5 || t.accent;
    const cacheColor = t.ansi6 || t.accent;
    const tpsColor = t.teal || t.ansi2;
    const costColor = t.ansi3 || t.muted;

    return h_flex()
      .flex_none()
      .h(28)
      .px(14)
      .gap(8)
      .items_center()
      .border_t_1()
      .border_color(t.border)
      .bg(t.chrome)
      .text_size(10.5)
      .text_color(t.dim)
      .child(
        h_flex()
          .flex_none()
          .gap(6)
          .items_center()
          .child(
            div()
              .size(6)
              .rounded(3)
              .bg(statusDotColor)
              .when(isActive, (el) =>
                el.loop("opacity", { from: 0.3, to: 1, period: 1400, easing: "ease-in-out" })
              )
          )
          .child(
            div()
              .id("ua-model-pill")
              .tab_stop(false)
              .max_w(240)
              .px(6)
              .h(18)
              .flex()
              .items_center()
              .rounded(4)
              .bg(modelColor + "16")
              .border_1()
              .border_color(modelColor + "3d")
              .truncate()
              .font_medium()
              .text_color(modelColor)
              .cursor_pointer()
              .transition("opacity", { duration: 120, easing: "ease-out" })
              .hover((st) => st.bg(modelColor + "28").opacity(1))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.openModelSwitchPicker(cx);
              })
              .child(modelLabel)
          )
          .when(Boolean(effort), (el) =>
            el.child(
              div()
                .id("ua-effort-pill")
                .tab_stop(false)
                .px(6)
                .h(18)
                .flex()
                .items_center()
                .rounded(4)
                .bg(effortColor + "16")
                .border_1()
                .border_color(effortColor + "3d")
                .text_size(10)
                .font_medium()
                .text_color(effortColor)
                .cursor_pointer()
                .transition("opacity", { duration: 120, easing: "ease-out" })
                .hover((st) => st.bg(effortColor + "28").opacity(1))
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  void this.cycleThinkingEffort(cx);
                })
                .child(effort)
            )
          )
      )
      .child(div().flex_1())
      .child(
        h_flex()
          .flex_none()
          .gap(5)
          .items_center()
          .child(
            div()
              .w(48)
              .h(5)
              .rounded(3)
              .bg(t.surface)
              .overflow_hidden()
              .when(ctxPct !== null, (el) =>
                el.child(
                  div()
                    .h_full()
                    .w(Math.max(2, Math.round((Math.min(100, ctxPct) / 100) * 48)))
                    .rounded(3)
                    .bg(ctxColor)
                    .transition("width", { duration: 240, easing: "ease-out" })
                )
              )
          )
          .child(
            div()
              .font_medium()
              .text_color(ctxPct === null ? t.dim : ctxColor)
              .child(ctxPct === null ? "—" : `${ctxPct}%`)
          )
          .when(Boolean(ctxRatioText), (el) =>
            el.child(
              div()
                .text_color(t.muted)
                .child(ctxRatioText)
            )
          )
      )
      .child(
        div()
          .flex_none()
          .px(5)
          .h(17)
          .flex()
          .items_center()
          .rounded(4)
          .bg(t.surface + "99")
          .text_color(tokensText === "—" ? t.dim : t.muted)
          .child(tokensText)
      )
      .child(
        div()
          .flex_none()
          .px(5)
          .h(17)
          .flex()
          .items_center()
          .rounded(4)
          .bg(cacheText !== "—" ? cacheColor + "14" : t.surface + "55")
          .text_color(cacheText !== "—" ? cacheColor : t.dim)
          .child(`cache ${cacheText}`)
      )
      .child(
        div()
          .flex_none()
          .px(5)
          .h(17)
          .flex()
          .items_center()
          .rounded(4)
          .bg(tpsText !== "—" ? tpsColor + "14" : t.surface + "55")
          .text_color(tpsText !== "—" ? tpsColor : t.dim)
          .child(tpsText)
      )
      .child(
        div()
          .flex_none()
          .px(5)
          .h(17)
          .flex()
          .items_center()
          .rounded(4)
          .bg(caps.reportsCost && costText !== "—" ? costColor + "14" : t.surface + "55")
          .text_color(caps.reportsCost && costText !== "—" ? costColor : t.dim)
          .child(costText)
      );
  }

  render(cx) {
    const resolvedPane = this.resolvePaneKey();
    const allPanes = panes();
    const myPane = resolvedPane ? allPanes.find((p) => p.pane === resolvedPane) : null;
    const curFocus = focused();
    const activeTabId =
      curFocus?.tab || spaces().find((sp) => sp.active)?.tabs?.find((tb) => tb.active)?.id || "";
    const isMyTabActive = Boolean(myPane && activeTabId && myPane.tab === activeTabId);
    const isOnlyPaneInTab =
      isMyTabActive && allPanes.filter((p) => p.tab === activeTabId).length === 1;
    const isPaneFocused = Boolean(
      myPane &&
        isMyTabActive &&
        (myPane.focused || curFocus?.pane === resolvedPane || isOnlyPaneInTab)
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

    const baseTheme = theme();
    const s = settings();
    const isDark = s?.dark !== false;
    const t = tokyoNightTheme(baseTheme, isDark);
    const hasPaneHeader = layoutHasPaneHeader(layout());
    const fontSize = Math.max(12.5, Math.min(14.5, Math.round((s?.ui_font_size || 13) * 0.78)));
    this.composerFontSize = fontSize;
    const monoSize = Math.max(11, Math.min(13, Math.round((s?.font_size || 14) * 0.65)));
    const monoFamily = s?.font_family || s?.font || "FiraCode Nerd Font";
    const streaming = Boolean(this.timeline.meta.streaming) && this.connState === "connected";
    const itemSizes = this.rows.map((r) => r.height);
    const homeDir = home();
    const queueStrip = this.renderQueueStrip(t);
    const approvalReq = this.activeApproval();
    const approvalCard = approvalReq
      ? renderApprovalCard(approvalReq, this.timeline, t, {
          pendingCount: (this.timeline.meta.pendingRequests || []).length,
          selectedIndex: this.approvalSelectedIndex,
          approvalInput: this.approvalInput,
          approvalEditor: this.approvalEditor,
          fontSize,
          monoFamily,
          onSelectOption: (opt, idx, cx) => {
            this.approvalSelectedIndex = idx;
            void this.submitApprovalOption(opt, cx);
          },
          onSubmitText: (cx) => void this.submitApprovalText(cx),
          onCancel: (cx) => void this.cancelApproval(cx),
          onFocusCard: (cx) => {
            this.approvalFocused = true;
            const mode = normalizeApprovalMode(approvalReq);
            if (mode === "editor") this.approvalEditor.focus();
            else if (mode === "input") this.approvalInput.focus();
            else this.handle.focus();
            cx.notify();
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
          onPick: (item, idx, cx) => {
            if (this.picker) this.picker.selectedIndex = idx;
            void this.confirmPickerItem(item, cx);
          },
          onClose: (cx) => {
            const isInline =
              this.picker?.kind === "command" ||
              this.picker?.kind === "file" ||
              this.picker?.kind === "path";
            this.closePicker(cx, !isInline);
          },
          onPickerAction: (action, cx) => this.handlePickerAction(action, cx),
        })
      : null;

    const showCtrlCHint = this.ctrlCPendingUntil > Date.now();
    const attachmentStrip = this.renderAttachmentStrip(t, monoFamily);
    const visibleRows = this.visibleRowsSlice();
    const hiddenRowCount = Math.max(0, this.rows.length - visibleRows.length);
    const showTopBar = !hasPaneHeader || this.connState !== "connected";
    const renderedRows = visibleRows
      .map((row) =>
        renderTimelineRow(row, t, {
          fontSize,
          monoSize,
          monoFamily,
          homeDir,
          cwd: this.timeline.meta.cwd || this.viewProps.cwd || "",
          fileExistsCache: this.fileExistsCache,
          inlineFileLinks: true,
          onRowClick: (key, cx) => this.handleRowClick(key, cx),
          onLinkClick: (url, cx) => this.handleMarkdownLinkClick(url, cx),
          onSelectionChange: (sel, cx) => this.handleSelectionChange(sel, cx),
        })
      )
      .filter(Boolean);
    const sentinelIndex = renderedRows.length + (hiddenRowCount > 0 ? 1 : 0);
    this.lastRenderedChildCount = sentinelIndex + 1;
    const showLatestPill =
      this.rows.length > 0 && (!this.autoFollow || this.isViewportClearlyAboveBottom(16));
    if (sentinelIndex !== this.lastRenderedSentinelIndex) {
      this.lastRenderedSentinelIndex = sentinelIndex;
      if (this.autoFollow && renderedRows.length > 0) {
        cx.timer.after(0, () => {
          if (!this.closed && this.autoFollow) this.scrollToBottom(cx);
        });
      }
    }

    return v_flex()
      .id("unified-agent-root")
      .size_full()
      .min_h(0)
      .min_w(0)
      .overflow_hidden()
      .bg(t.background)
      .font_family(monoFamily)
      .text_color(t.foreground)
      .track_focus(this.handle)
      .key_context("UnifiedAgent")
      .on_action("ua.model_ref_picker", (_e, cx) => {
        if (this.picker?.kind === "model-ref") this.closePicker(cx, true);
        else this.openModelRefPicker(cx);
      })
      .on_action("ua.model_switch_picker", (_e, cx) => {
        if (this.picker?.kind === "model-switch") this.closePicker(cx, true);
        else this.openModelSwitchPicker(cx);
      })
      .on_action("ua.toggle_cot", (_e, cx) => this.toggleAllCot(cx))
      .on_action("ua.toggle_tools", (_e, cx) => this.toggleAllTools(cx))
      .on_action("ua.open_editor", (_e, cx) => this.openExternalEditor(cx))
      .on_action("ua.copy_last", (_e, cx) => this.copyLastAssistantMessage(cx))
      .on_action("ua.scroll_bottom", (_e, cx) => {
        this.autoFollow = true;
        this.scrollToBottom(cx);
        cx.notify();
      })
      .on_action("ua.scroll_top", (_e, cx) => {
        this.scrollToTop(cx);
        cx.notify();
      })
      .on_action("ua.cycle_effort", (_e, cx) => this.handleShiftTabAction(cx))
      .on_action("ua.escape", (_e, cx) => this.handleEscapeAction(cx))
      .on_mouse_down("left", (_e, cx) => {
        if (!this.isModalPickerOpen() && !this.approvalFocused) {
          this.focusComposerDeferred(cx);
        }
      })
      .on_size_change((size, cx) => {
        const zoom = s?.zoom || 1;
        const logicalW = Math.round((size.width || 800) / zoom);
        if (Math.abs(logicalW - this.widthPx) > 8) {
          this.widthPx = Math.max(280, logicalW);
          this.rebuildRows();
          cx.notify();
        }
      })
      .on_key_down((e, cx) => this.handleKeyDown(e, cx))
      .when(showTopBar, (el) => el.child(this.renderTopBar(t, monoFamily, hasPaneHeader)))
      .child(
        div()
          .id("ua-timeline-wrap")
          .flex_1()
          .min_h(0)
          .min_w(0)
          .relative()
          .on_scroll_wheel((e, cx) => {
            if (e?.delta?.y > 2 && this.autoFollow) {
              this.autoFollow = false;
              cx.notify();
            } else if (e?.delta?.y < -2 && !this.autoFollow) {
              const offset = this.scrollHandle.offset();
              const vp = this.scrollHandle.viewport_size();
              const content = this.scrollHandle.content_size();
              if (content.height > 0 && offset.y + vp.height >= content.height - 16) {
                this.autoFollow = true;
                cx.notify();
              }
            }
          })
          .when(this.rows.length === 0, (el) => el.child(this.renderEmptyState(t)))
          .when(this.rows.length > 0, (el) =>
            el.child(
              v_flex()
                .id("ua-timeline")
                .size_full()
                .min_w(0)
                .overflow_y_scrollbar()
                .track_scroll(this.scrollHandle)
                .when(hiddenRowCount > 0, (tl) =>
                  tl.child(
                    h_flex()
                      .id("ua-load-earlier")
                      .w_full()
                      .py(6)
                      .justify_center()
                      .cursor_pointer()
                      .on_click((_e, cx) => {
                        this.visibleRowLimit += 300;
                        cx.notify();
                      })
                      .child(
                        div()
                          .px(10)
                          .py(3)
                          .rounded(10)
                          .bg(t.surface)
                          .border_1()
                          .border_color(t.border)
                          .text_size(11)
                          .text_color(t.accent)
                          .child(`Show earlier (${hiddenRowCount} hidden rows)`)
                      )
                  )
                )
                .children(renderedRows)
                .child(div().h(8).w_full().flex_none())
            )
          )
          .when(showLatestPill, (el) =>
            el.child(
              h_flex()
                .id("ua-latest-pill")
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
                .on_click((_e, cx) => {
                  this.autoFollow = true;
                  this.scrollToBottom(cx);
                  cx.notify();
                })
                .child("Latest ↓")
            )
          )
      )
      .when(Boolean(queueStrip), (el) => el.child(queueStrip))
      .when(Boolean(approvalCard), (el) => el.child(approvalCard))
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
                  .on_mouse_down("left", (_e, cx) => {
                    cx.stop_propagation();
                    this.input.focus();
                  })
                  .child(
                    div()
                      .id("ua-composer-wrap")
                      .flex_1()
                      .min_w(0)
                      .min_h(26)
                      .flex()
                      .items_center()
                      .on_size_change((size) => {
                        const rawW = size?.width || 0;
                        if (rawW > 0 && Math.abs(rawW - this.composerWindowWidthPx) >= 1) {
                          this.composerWindowWidthPx = rawW;
                          const zoom = settings()?.zoom || 1;
                          this.composerWidthPx = rawW / zoom;
                        }
                      })
                      .key_context("UnifiedAgentComposer")
                      .on_action("ua.tab", (_e, cx) => this.handleTabAction(cx))
                      .on_action("ua.cycle_effort", (_e, cx) => this.handleShiftTabAction(cx))
                      .on_action("ua.composer_up", (_e, cx) => this.handleComposerArrow("up", cx))
                      .on_action("ua.composer_down", (_e, cx) => this.handleComposerArrow("down", cx))
                      .on_action("ua.composer_enter", (_e, cx) => this.handleEnterAction(false, cx))
                      .on_action("ua.composer_followup", (_e, cx) => this.handleEnterAction(true, cx))
                      .on_action("ua.composer_newline", (_e, cx) => this.handleCtrlJ(cx))
                      .on_action("ua.composer_delete_word", (_e, cx) => this.handleCtrlW(cx))
                      .on_action("ua.composer_ctrl_c", (_e, cx) => this.handleCtrlC(cx))
                      .on_action("ua.composer_ctrl_d", (_e, cx) => this.handleCtrlD(cx))
                      .on_action("ua.composer_paste", (_e, cx) => this.handleComposerPaste(cx))
                      .on_action("ua.escape", (_e, cx) => this.handleEscapeAction(cx))
                      .on_action("ua.open_editor", (_e, cx) => this.openExternalEditor(cx))
                      .on_action("ua.toggle_tools", (_e, cx) => this.toggleAllTools(cx))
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
                        .id("ua-stop-btn")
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
                        .on_click((_e, cx) => {
                          cx.stop_propagation();
                          void this.abortTurn(cx);
                        })
                        .child("Stop")
                    )
                  )
                  .child(
                    h_flex()
                      .id("ua-send-btn")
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
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        void this.submitFromComposer(false, cx);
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
      .child(this.renderTelemetryBar(t));
  }
}
