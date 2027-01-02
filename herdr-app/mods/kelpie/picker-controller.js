import * as fs from "fs/promises";
import { exec, home, notify } from "herdr";
import { resolvePath } from "./format.js";
import {
  buildTimelineSearchIndex,
  commonPrefix,
  createPathPickerState,
  detectComposerTrigger,
  extractPathToken,
  filterCommands,
  filterPathEntries,
  filterTreeNodes,
  fuzzyFilter,
  mergeCommands,
  resolvePathAccept,
  searchTimelineExact,
  TREE_FILTER_MODES,
} from "./pickers.js";
import { activeFallbackCwd } from "./protocol.js";

export class PickerController {
  constructor(view) {
    this.view = view;
  }

  applyFilter() {
    const p = this.view.picker;
    if (!p) return;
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
    } else if (p.kind === "search" || p.kind === "search-inline") {
      p.filtered = searchTimelineExact(p.items, p.query, 80);
    } else if (p.kind === "tree") {
      p.filtered = filterTreeNodes(p.items, p.query, p.filterMode || "default", 250);
    }
    p.selectedIndex = 0;
  }

  close(cx, restoreFocus = true) {
    const v = this.view;
    if (!v.picker) return;
    const savedRange = v.picker.savedRange;
    const wasModal = v.isModalPickerOpen();
    v.picker = null;
    if (wasModal) v.pickerInput.set_value("");
    if (restoreFocus) {
      v.input.focus();
      if (wasModal && savedRange) {
        try {
          v.input.set_selected_range(savedRange);
        } catch {
          // Ignore range bounds drift.
        }
      }
    }
    cx.notify();
  }

  moveSelection(delta, cx) {
    const p = this.view.picker;
    if (!p) return false;
    const count = p.filtered.length;
    if (count > 0) {
      p.selectedIndex = (p.selectedIndex + delta + count) % count;
      cx.notify();
    }
    return true;
  }

  handleAction(action, cx) {
    const v = this.view;
    if (!v.picker) return;
    if (action === "up") {
      this.moveSelection(-1, cx);
    } else if (action === "down") {
      this.moveSelection(1, cx);
    } else if (action === "cycle_tree_filter" || (action === "tab" && v.picker.kind === "tree")) {
      if (v.picker.kind === "tree") {
        const curIdx = TREE_FILTER_MODES.indexOf(v.picker.filterMode || "default");
        v.picker.filterMode = TREE_FILTER_MODES[(curIdx + 1) % TREE_FILTER_MODES.length];
        this.applyFilter();
        if (!v.picker.query && v.picker.leafId) {
          const leafIdx = v.picker.filtered.findIndex((n) => n.id === v.picker.leafId);
          if (leafIdx !== -1) v.picker.selectedIndex = leafIdx;
        }
        cx.notify();
      }
    } else if (action === "enter" || action === "tab") {
      v.lastTabKeyAt = Date.now();
      const item = v.picker.filtered[v.picker.selectedIndex];
      if (item !== undefined) this.confirmPickerItem(item, cx);
    } else if (action === "escape") {
      const isInline =
        v.picker.kind === "command" ||
        v.picker.kind === "file" ||
        v.picker.kind === "path" ||
        v.picker.kind === "search-inline";
      this.close(cx, !isInline);
    } else if (action === "cycle_effort") {
      v.handleShiftTabAction(cx);
    }
  }

  openModelRefPicker(cx) {
    const v = this.view;
    v.usagePanel = null;
    const savedRange = v.input.selected_range();
    const harness = v.timeline.meta.harness || v.viewProps.harness || "pi";
    const localModels = (v.timeline.meta.availableModels || []).map((m) => ({
      ...m,
      harness: m.harness || harness,
      ref: m.ref || (m.provider ? `${m.provider}/${m.id}` : m.id),
    }));

    v.picker = {
      kind: "model-ref",
      query: "",
      items: localModels,
      filtered: localModels,
      selectedIndex: 0,
      savedRange,
      triggerRange: null,
      loading: Boolean(v.client?.connected),
      error: "",
    };
    v.pickerInput.set_value("");
    v.pickerInput.focus();
    cx.notify();

    if (!v.client?.connected) {
      v.picker.loading = false;
      cx.notify();
      return;
    }

    cx.spawn(async (taskCx) => {
      try {
        const res = await v.client.request("list_models", { sessionId: v.sessionId }, { cx: taskCx });
        if (v.closed || v.picker?.kind !== "model-ref") return;
        const models = Array.isArray(res?.models) ? res.models : [];
        if (models.length > 0) {
          v.picker.items = models;
          this.applyFilter();
        }
        v.picker.loading = false;
      } catch (err) {
        if (v.closed || v.picker?.kind !== "model-ref") return;
        v.picker.loading = false;
        if (v.picker.items.length === 0) v.picker.error = String(err?.message ?? err);
      }
      taskCx.notify();
    });
  }

  openModelSwitchPicker(cx) {
    const v = this.view;
    v.usagePanel = null;
    const savedRange = v.input.selected_range();
    const harness = v.timeline.meta.harness || v.viewProps.harness || "pi";
    const sessionModels = (v.timeline.meta.availableModels || []).map((m) => ({
      ...m,
      harness: m.harness || harness,
      ref: m.ref || (m.provider ? `${m.provider}/${m.id}` : m.id),
    }));

    v.picker = {
      kind: "model-switch",
      query: "",
      items: sessionModels,
      filtered: sessionModels,
      selectedIndex: 0,
      savedRange,
      triggerRange: null,
      loading: sessionModels.length === 0 && Boolean(v.client?.connected),
      error: "",
    };
    v.pickerInput.set_value("");
    v.pickerInput.focus();
    cx.notify();

    if (sessionModels.length === 0 && v.client?.connected && v.sessionId) {
      cx.spawn(async (taskCx) => {
        try {
          const res = await v.client.request("get_models", { sessionId: v.sessionId }, { cx: taskCx });
          if (v.closed || v.picker?.kind !== "model-switch") return;
          const models = Array.isArray(res?.models)
            ? res.models.map((m) => ({ ...m, harness, ref: m.ref || (m.provider ? `${m.provider}/${m.id}` : m.id) }))
            : [];
          v.picker.items = models;
          this.applyFilter();
          v.picker.loading = false;
        } catch (err) {
          if (v.closed || v.picker?.kind !== "model-switch") return;
          v.picker.loading = false;
          v.picker.error = String(err?.message ?? err);
        }
        taskCx.notify();
      });
    }
  }

  openResumePicker(cx) {
    const v = this.view;
    v.usagePanel = null;
    const savedRange = v.input.selected_range();
    const harness = v.timeline.meta.harness || v.viewProps.harness || "pi";
    const cwd = v.timeline.meta.cwd || v.viewProps.cwd || activeFallbackCwd();
    v.picker = {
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
    v.pickerInput.set_value("");
    v.pickerInput.focus();
    cx.notify();

    if (!v.client?.connected) {
      v.picker.loading = false;
      v.picker.error = "Agent daemon is disconnected";
      cx.notify();
      return;
    }

    cx.spawn(async (taskCx) => {
      try {
        const res = await v.client.request(
          "list_conversations",
          { sessionId: v.sessionId, harness, cwd, limit: 50 },
          { cx: taskCx }
        );
        if (v.closed || v.picker?.kind !== "resume") return;
        v.picker.items = Array.isArray(res?.conversations) ? res.conversations : [];
        this.applyFilter();
        v.picker.loading = false;
      } catch (err) {
        if (v.closed || v.picker?.kind !== "resume") return;
        v.picker.loading = false;
        v.picker.error = String(err?.message ?? err);
      }
      taskCx.notify();
    });
  }

  openSearchPicker(cx, initialQuery = "") {
    const v = this.view;
    v.usagePanel = null;
    const savedRange = v.input.selected_range();
    const index = buildTimelineSearchIndex(v.rows);
    const query = String(initialQuery || "");
    v.picker = {
      kind: "search",
      query,
      items: index,
      filtered: [],
      selectedIndex: 0,
      savedRange,
      triggerRange: null,
      loading: false,
      error: "",
    };
    this.applyFilter();
    v.pickerInput.set_value(query);
    v.pickerInput.focus();
    cx.notify();
  }

  openTreePicker(cx) {
    const v = this.view;
    v.usagePanel = null;
    const savedRange = v.input.selected_range();
    const caps = v.timeline.meta.capabilities || {};
    const harness = v.timeline.meta.harness || v.viewProps.harness || "pi";
    if (caps.supportsTree === false || (harness !== "pi" && !caps.supportsTree)) {
      notify({
        title: "Tree unavailable",
        body: `Session tree navigation is not supported by the ${harness} harness.`,
        level: "warning",
        timeout: 2800,
      });
      v.input.focus();
      cx.notify();
      return;
    }

    v.picker = {
      kind: "tree",
      query: "",
      filterMode: "default",
      leafId: null,
      items: [],
      filtered: [],
      selectedIndex: 0,
      savedRange,
      triggerRange: null,
      loading: true,
      error: "",
    };
    v.pickerInput.set_value("");
    v.pickerInput.focus();
    cx.notify();

    if (!v.client?.connected || !v.sessionId) {
      v.picker.loading = false;
      v.picker.error = "Agent session is not connected";
      cx.notify();
      return;
    }

    const sid = v.sessionId;
    cx.spawn(async (taskCx) => {
      try {
        const res = await v.client.request("get_tree", { sessionId: sid }, { cx: taskCx });
        if (v.closed || v.picker?.kind !== "tree") return;
        const nodes = Array.isArray(res?.nodes) ? res.nodes : [];
        v.picker.items = nodes;
        v.picker.leafId = res?.leafId ?? null;
        this.applyFilter();
        if (v.picker.leafId) {
          const leafIdx = v.picker.filtered.findIndex((n) => n.id === v.picker.leafId);
          if (leafIdx !== -1) v.picker.selectedIndex = leafIdx;
        }
        v.picker.loading = false;
      } catch (err) {
        if (v.closed || v.picker?.kind !== "tree") return;
        v.picker.loading = false;
        v.picker.error = String(err?.message ?? err);
      }
      taskCx.notify();
    });
  }

  cancelFileQueryTimer() {
    const v = this.view;
    if (v.fileQueryTimer) {
      try {
        v.fileQueryTimer.cancel?.();
      } catch {
        // Ignore already-completed timer.
      }
      v.fileQueryTimer = null;
    }
  }

  fetchWorkspaceFiles(cx, cwd, query) {
    const v = this.view;
    if (!cwd || !v.client?.connected) return;
    const reqSeq = (v.filesCache.reqSeq || 0) + 1;
    const normalizedQuery = String(query || "").trim();
    const prevSameCwd = v.filesCache.cwd === cwd;
    v.filesCache = {
      cwd,
      files: prevSameCwd ? v.filesCache.files : [],
      loaded: prevSameCwd ? v.filesCache.loaded : false,
      truncated: prevSameCwd ? v.filesCache.truncated : false,
      loading: true,
      error: "",
      lastQuery: normalizedQuery,
      reqSeq,
    };
    if (v.picker?.kind === "file") {
      v.picker.loading = true;
      v.picker.error = "";
    }
    cx.spawn(async (taskCx) => {
      try {
        const res = await v.client.request(
          "list_files",
          { sessionId: v.sessionId, cwd, query: normalizedQuery, limit: normalizedQuery ? 200 : 500 },
          { cx: taskCx }
        );
        if (v.closed || v.filesCache.reqSeq !== reqSeq || v.filesCache.cwd !== cwd) return;
        const files = Array.isArray(res?.files) ? res.files : [];
        const truncated = Boolean(res?.truncated) || v.filesCache.truncated;
        v.filesCache = {
          cwd, files, loaded: true, truncated, loading: false, error: "",
          lastQuery: normalizedQuery, reqSeq,
        };
        if (v.picker?.kind === "file") {
          v.picker.items = files;
          v.picker.loading = false;
          v.picker.error = "";
          if (truncated && normalizedQuery) {
            v.picker.filtered = files.slice(0, 80);
            v.picker.selectedIndex = 0;
          } else {
            this.applyFilter();
          }
        }
      } catch (err) {
        if (v.closed || v.filesCache.reqSeq !== reqSeq || v.filesCache.cwd !== cwd) return;
        const msg = String(err?.message ?? err);
        v.filesCache = {
          cwd, files: [], loaded: true, truncated: v.filesCache.truncated,
          loading: false, error: msg, lastQuery: normalizedQuery, reqSeq,
        };
        if (v.picker?.kind === "file") {
          v.picker.loading = false;
          v.picker.error = msg;
        }
      }
      taskCx.notify();
    });
  }

  scheduleWorkspaceFilesQuery(cx, cwd, query) {
    this.cancelFileQueryTimer();
    this.view.fileQueryTimer = cx.timer.after(35, (timerCx) => {
      this.view.fileQueryTimer = null;
      if (this.view.closed || this.view.picker?.kind !== "file") return;
      this.fetchWorkspaceFiles(timerCx, cwd, query);
    });
  }

  updateComposerTrigger(cx) {
    const v = this.view;
    if (v.isModalPickerOpen()) return;
    const text = v.input.value();
    const sel = v.input.selected_range();
    const cursor = sel && Number.isFinite(sel.end) ? sel.end : text.length;

    if (v.picker?.kind === "path") {
      const tok = extractPathToken(text, cursor);
      if (tok && tok.start === v.picker.triggerRange?.start && tok.dirPart === v.picker.dirPart) {
        v.picker.query = tok.basePart;
        v.picker.triggerRange = { start: tok.start, end: tok.end };
        this.applyFilter();
        if (v.picker.filtered.length === 0) v.picker = null;
        return;
      }
      v.picker = null;
    }

    const trigger = detectComposerTrigger(text, cursor);
    if (!trigger) {
      this.cancelFileQueryTimer();
      if (
        v.picker &&
        (v.picker.kind === "command" ||
          v.picker.kind === "file" ||
          v.picker.kind === "search-inline")
      ) {
        v.picker = null;
      }
      return;
    }

    if (trigger.kind === "search-inline") {
      this.cancelFileQueryTimer();
      const index = buildTimelineSearchIndex(v.rows);
      v.picker = {
        kind: "search-inline",
        query: trigger.query,
        items: index,
        filtered: [],
        selectedIndex: 0,
        savedRange: null,
        triggerRange: { start: trigger.start, end: trigger.end },
        loading: false,
        error: "",
      };
      this.applyFilter();
      return;
    }

    if (trigger.kind === "command") {
      this.cancelFileQueryTimer();
      v.picker = {
        kind: "command",
        query: trigger.query,
        items: mergeCommands(v.timeline.meta.commands),
        filtered: [],
        selectedIndex: 0,
        savedRange: null,
        triggerRange: { start: trigger.start, end: trigger.end },
        loading: false,
        error: "",
      };
      this.applyFilter();
      return;
    }

    if (trigger.kind === "file") {
      const cwd = v.timeline.meta.cwd || v.viewProps.cwd || activeFallbackCwd();
      const normalizedQuery = String(trigger.query || "").trim();
      const sameCwd = v.filesCache.cwd === cwd;
      const cacheLoaded = sameCwd && v.filesCache.loaded && !v.filesCache.loading;
      const needRemoteQuery =
        !sameCwd ||
        (!v.filesCache.loaded && !v.filesCache.loading) ||
        (v.filesCache.truncated && normalizedQuery !== v.filesCache.lastQuery);

      v.picker = {
        kind: "file",
        query: trigger.query,
        items: cacheLoaded ? v.filesCache.files : [],
        filtered: [],
        selectedIndex: 0,
        savedRange: null,
        triggerRange: { start: trigger.start, end: trigger.end },
        loading: needRemoteQuery || (sameCwd && v.filesCache.loading),
        error: cacheLoaded ? v.filesCache.error : "",
      };

      if (cacheLoaded && v.filesCache.truncated && normalizedQuery === v.filesCache.lastQuery) {
        v.picker.filtered = v.filesCache.files.slice(0, 80);
      } else {
        this.applyFilter();
      }

      if (!sameCwd || (!v.filesCache.loaded && !v.filesCache.loading)) {
        this.cancelFileQueryTimer();
        this.fetchWorkspaceFiles(cx, cwd, normalizedQuery);
      } else if (v.filesCache.truncated && normalizedQuery !== v.filesCache.lastQuery) {
        this.scheduleWorkspaceFilesQuery(cx, cwd, normalizedQuery);
      }
    }
  }

  confirmPickerItem(item, cx) {
    const v = this.view;
    const p = v.picker;
    if (!p || item === undefined) return;
    v.lastPickerConfirmAt = Date.now();

    if (p.kind === "model-ref") {
      const rawRef = item.ref || (item.provider ? `${item.provider}/${item.id}` : item.id);
      const harness = item.harness || v.timeline.meta.harness || v.viewProps.harness || "";
      let ref = rawRef;
      if (harness && rawRef) {
        if (rawRef.startsWith(`${harness}:`)) ref = rawRef;
        else if (
          (String(harness).toLowerCase() === "agy" ||
            String(harness).toLowerCase() === "codex" ||
            String(harness).toLowerCase() === "claude") &&
          rawRef.startsWith(`${harness}/`)
        ) {
          ref = `${harness}:${rawRef.slice(harness.length + 1)}`;
        } else {
          ref = `${harness}:${rawRef}`;
        }
      }
      const savedRange = p.savedRange;
      this.close(cx, false);
      v.composer.insertAt(ref, savedRange, cx);
      return;
    }

    if (p.kind === "model-switch") {
      this.close(cx, true);
      if (!v.sessionId || !v.client?.connected) return;
      const sid = v.sessionId;
      cx.spawn(async (taskCx) => {
        try {
          await v.client.request(
            "set_model",
            { sessionId: sid, provider: item.provider || undefined, modelId: item.id },
            { cx: taskCx }
          );
        } catch (err) {
          notify({ title: "Model switch failed", body: String(err?.message ?? err), level: "error", timeout: 2800 });
        }
        if (!v.closed) taskCx.notify();
      });
      return;
    }

    if (p.kind === "resume") {
      this.close(cx, true);
      if (!v.sessionId || !v.client?.connected) return;
      const sid = v.sessionId;
      v.composer.invalidatePendingDraftSync();
      v.composer.setProgrammaticValue("", 0);
      v.lastSyncedDraftText = "";
      v.lastLocalEditAt = 0;
      cx.spawn(async (taskCx) => {
        try {
          await v.client.request(
            "switch_session",
            {
              sessionId: sid,
              clientId: v.clientId,
              sessionPath: item.sessionPath || undefined,
              conversationId: item.sessionId || item.id || undefined,
            },
            { cx: taskCx }
          );
          notify({ title: "Session resumed", body: item.title || item.id || "", level: "info", timeout: 1800 });
        } catch (err) {
          notify({ title: "Resume failed", body: String(err?.message ?? err), level: "error", timeout: 2800 });
        }
        if (!v.closed) taskCx.notify();
      });
      return;
    }

    if (p.kind === "search" || p.kind === "search-inline") {
      const wasInline = p.kind === "search-inline";
      this.close(cx, !wasInline);
      if (wasInline) {
        v.composer.setValue("", 0, true);
        v.input.focus();
      }
      if (Number.isInteger(item?.rowIndex)) {
        v.scrollToRowCentered(item.rowIndex, cx);
      }
      return;
    }

    if (p.kind === "tree") {
      this.close(cx, true);
      if (!v.sessionId || !v.client?.connected || !item?.id) return;
      if (v.timeline.meta.streaming) {
        notify({
          title: "Turn in progress",
          body: "Wait for the current response to finish (or press Esc) before switching branches.",
          level: "warning",
          timeout: 2600,
        });
        return;
      }
      const sid = v.sessionId;
      cx.spawn(async (taskCx) => {
        try {
          const res = await v.client.request(
            "navigate_tree",
            { sessionId: sid, targetId: item.id },
            { cx: taskCx, timeoutMs: 30000 }
          );
          if (v.closed) return;
          if (res?.cancelled) {
            notify({ title: "Tree navigation cancelled", body: "", level: "info", timeout: 1800 });
          } else {
            if (typeof res?.editorText === "string" && res.editorText.length > 0) {
              v.composer.setValue(res.editorText, res.editorText.length, true);
              v.lastLocalEditAt = Date.now();
              v.composer.scheduleDraftSync(taskCx, false);
              v.input.focus();
            }
            notify({
              title: "Switched branch",
              body: item.preview ? item.preview.slice(0, 80) : item.id,
              level: "info",
              timeout: 2000,
            });
          }
        } catch (err) {
          notify({
            title: "Tree switch failed",
            body: String(err?.message ?? err),
            level: "error",
            timeout: 3000,
          });
        }
        if (!v.closed) taskCx.notify();
      });
      return;
    }

    if (p.kind === "command") {
      if (item.source === "builtin") {
        v.session.handleBuiltinCommand(item.name, cx);
        return;
      }
      const range = p.triggerRange;
      v.picker = null;
      v.composer.insertAt(`/${item.name} `, range, cx);
      return;
    }

    if (p.kind === "file") {
      const range = p.triggerRange;
      const ref = /\s/.test(item) ? `@"${item}" ` : `@${item} `;
      v.picker = null;
      v.lastPickerBeforeNewline = null;
      v.composer.insertAt(ref, range, cx);
      return;
    }

    if (p.kind === "path") {
      const res = resolvePathAccept(p, item);
      v.lastPickerBeforeNewline = null;
      v.composer.insertAt(res.completed, res.range, cx);
      if (res.keepOpen) {
        this.reopenPathPickerForDir(res.nextDirPart, res.dirTrail, res.quote, res.nextTriggerRange, cx);
      } else {
        v.picker = null;
      }
    }
  }

  reopenPathPickerForDir(dirPart, dirTrail, quote, triggerRange, cx) {
    const v = this.view;
    const seq = ++v.pathCompleteSeq;
    v.picker = createPathPickerState({
      dirPart, dirTrail, quote, query: "", triggerRange, items: [], loading: true,
    });
    v.input.focus();
    cx.spawn(async (taskCx) => {
      const entries = await this.scanPathEntries(dirPart);
      if (v.closed || seq !== v.pathCompleteSeq || v.picker?.kind !== "path" || v.picker.dirPart !== dirPart) {
        return;
      }
      v.picker = createPathPickerState({
        dirPart, dirTrail, quote, query: v.picker.query, triggerRange: v.picker.triggerRange,
        items: entries, loading: false,
      });
      v.input.focus();
      taskCx.notify();
    });
  }

  async scanPathEntries(dirPath) {
    const v = this.view;
    const cwd = v.timeline.meta.cwd || v.viewProps.cwd || activeFallbackCwd();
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
      return normalizeAndSort(dirents.map((d) => ({ name: d.name, isDir: Boolean(d.isDirectory?.()) })));
    } catch {
      // Paths outside mod fs capability fall back to node readdir.
    }

    try {
      const script =
        "const fs=require('fs');const dir=process.argv[1];" +
        "try{console.log(JSON.stringify(fs.readdirSync(dir,{withFileTypes:true}).map(d=>({name:d.name,isDir:d.isDirectory()}))));}catch{console.log('[]');}";
      const res = await exec("node", ["-e", script, resolvedDir], { timeout: 3000 });
      if (res.code !== 0) return [];
      const parsed = JSON.parse((res.stdout || "[]").trim() || "[]");
      return Array.isArray(parsed) ? normalizeAndSort(parsed) : [];
    } catch {
      return [];
    }
  }

  completePathFromComposer(cx) {
    const v = this.view;
    const text = v.input.value();
    const sel = v.input.selected_range();
    const cursor = sel && Number.isFinite(sel.end) ? sel.end : text.length;
    const tok = extractPathToken(text, cursor);
    if (!tok) return false;

    const seq = ++v.pathCompleteSeq;
    cx.spawn(async (taskCx) => {
      const allEntries = await this.scanPathEntries(tok.dirPart);
      if (v.closed || seq !== v.pathCompleteSeq) return;
      const matches = filterPathEntries(allEntries, tok.basePart, 100);
      if (matches.length === 0) return;

      const curText = v.input.value();
      const curSel = v.input.selected_range();
      const curCursor = curSel && Number.isFinite(curSel.end) ? curSel.end : curText.length;
      if (curText !== text || curCursor !== cursor) return;

      if (matches.length === 1) {
        const res = resolvePathAccept(tok, matches[0]);
        v.composer.insertAt(res.completed, res.range, taskCx);
        if (res.keepOpen) {
          this.reopenPathPickerForDir(res.nextDirPart, res.dirTrail, res.quote, res.nextTriggerRange, taskCx);
        } else {
          v.picker = null;
        }
        return;
      }

      const lcp = commonPrefix(matches.map((m) => m.name));
      let nextEnd = tok.end;
      let nextQuery = tok.basePart;
      if (lcp.length > tok.basePart.length) {
        const completed = `${tok.dirPart}${lcp}`;
        v.composer.setValue(curText.slice(0, tok.start) + completed + curText.slice(tok.end), tok.start + completed.length, true);
        nextEnd = tok.start + completed.length;
        nextQuery = lcp;
      }

      v.picker = createPathPickerState({
        dirPart: tok.dirPart,
        dirTrail: tok.dirTrail,
        quote: tok.quote,
        query: nextQuery,
        triggerRange: { start: tok.start, end: nextEnd },
        items: allEntries,
        loading: false,
      });
      v.input.focus();
      taskCx.notify();
    });
    return true;
  }
}
