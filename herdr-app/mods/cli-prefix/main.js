import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  appHome,
  checking,
  closeOverlay,
  focused,
  nextCommand,
  notify,
  openOverlay,
  panes,
  props,
  readTextFile,
  run,
  setShared,
  shared,
  spaces,
  theme,
  writeTextFile,
} from "herdr";

const RESIZE_PX = 40;
const WHICH_KEY_DELAY_MS = 1000;
const SHARED_DISABLED_KEY = "auto-files.disabledSpaces";
const SHARED_FLIPS_KEY = "unified-agent.flips";
const SHARED_SESSIONS_KEY = "unified-agent.sessions";
const SHARED_PANES_KEY = "unified-agent.panes";
const SHARED_UNIFIED_UI_ENABLED_KEY = "unified-agent.shimEnabled";

function unifiedUiFlagPath() {
  return `${normSlashes(appHome())}/data/agent-daemon/unified-ui-enabled.json`;
}

function parseUnifiedUiEnabled(raw) {
  if (!raw) return true;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.enabled === "boolean") return parsed.enabled;
  } catch {
    // Default to enabled when the persisted file is unreadable or malformed.
  }
  return true;
}

function getCachedUnifiedUiEnabled() {
  const val = shared(SHARED_UNIFIED_UI_ENABLED_KEY);
  return typeof val === "boolean" ? val : true;
}

function normSlashes(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

function getFlipsMap() {
  const raw = shared(SHARED_FLIPS_KEY);
  return raw && typeof raw === "object" ? { ...raw } : {};
}

function findFlipForPane(paneId, terminalId) {
  const flips = getFlipsMap();
  if (paneId) {
    for (const rec of Object.values(flips)) {
      if (rec && typeof rec === "object" && rec.paneId === paneId) return rec;
    }
  }
  if (terminalId && flips[terminalId] && typeof flips[terminalId] === "object") {
    return flips[terminalId];
  }
  return null;
}

function deleteSharedEntry(key, entryKey) {
  if (!entryKey) return;
  const raw = shared(key);
  if (!raw || typeof raw !== "object" || !(entryKey in raw)) return;
  const next = { ...raw };
  delete next[entryKey];
  setShared(key, next);
}

async function killDaemonSession(sessionId) {
  if (!sessionId) return;
  try {
    const stateRaw = await readTextFile(`${normSlashes(appHome())}/data/agent-daemon/state.json`);
    if (!stateRaw) return;
    const state = JSON.parse(stateRaw);
    if (!state?.httpUrl || !state?.token) return;
    await fetch(`${state.httpUrl}/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${state.token}` },
    });
  } catch {
    // Best-effort cleanup when closing a pane.
  }
}

const MODIFIER_KEYS = new Set([
  "shift",
  "control",
  "ctrl",
  "alt",
  "option",
  "platform",
  "command",
  "cmd",
  "super",
  "win",
  "function",
  "fn",
  "capslock",
  "meta",
]);

function isAutoFilesEnabled(spaceId) {
  if (!spaceId) return true;
  const disabled = shared(SHARED_DISABLED_KEY);
  if (!disabled || typeof disabled !== "object") return true;
  return disabled[spaceId] !== true;
}

function buildPrefixGroups(autoFilesOn, unifiedUiOn) {
  return [
    {
      title: "Tabs",
      items: [
        ["c", "New tab"],
        ["T", "Rename tab"],
        ["n / p", "Next / prev tab"],
        ["1–9", "Switch tab"],
        ["X", "Close tab"],
      ],
    },
    {
      title: "Panes",
      items: [
        ["h j k l", "Focus pane"],
        ["Tab / S-Tab", "Cycle pane"],
        ["v / -", "Split right / down"],
        ["P", "Rename pane"],
        ["z", "Zoom pane"],
        ["r", "Resize mode"],
        ["x", "Close pane"],
      ],
    },
    {
      title: "Spaces",
      items: [
        ["w", "Picker"],
        ["g", "Lazygit"],
        ["f", `Auto-files (${autoFilesOn ? "on" : "off"})`],
        ["N", "New space"],
        ["G", "New worktree"],
        ["W", "Rename space"],
        ["D", "Close space"],
        ["b", "Toggle sidebar"],
      ],
    },
    {
      title: "Herdr",
      items: [
        [".", "Voice dictate"],
        ["?", "App help"],
        ["s", "Settings"],
        ["u", `Unified UI [${unifiedUiOn ? "ON" : "OFF"}]`],
        ["R", "Restart window"],
        ["q", "Close window"],
        ["^Space", "Send prefix"],
        ["Esc", "Cancel"],
      ],
    },
  ];
}

const RESIZE_ITEMS = [
  ["h / ←", "Border left"],
  ["j / ↓", "Border down"],
  ["k / ↑", "Border up"],
  ["l / →", "Border right"],
  ["Esc / Enter / q / r", "Exit resize mode"],
];

export default class CliPrefix extends View {
  init(_props, cx) {
    const f = focused();
    this.mode = "prefix";
    this.visible = false;
    this.closed = false;
    this.sourceTerminal = f?.terminal ?? null;
    this.sourceSpace = f?.space ?? null;
    this.sourceTab = f?.tab ?? null;
    this.sourcePane = f?.pane ?? null;
    this.sourceCwd = f?.cwd ?? null;
    this.flipping = false;
    this.unifiedUiEnabled = getCachedUnifiedUiEnabled();
    this.handle = cx.focus_handle();
    this.handle.focus();

    if (checking()) return;
    cx.spawn(async (scx) => {
      try {
        const raw = await readTextFile(unifiedUiFlagPath());
        const enabled = parseUnifiedUiEnabled(raw);
        if (enabled !== this.unifiedUiEnabled || shared(SHARED_UNIFIED_UI_ENABLED_KEY) !== enabled) {
          this.unifiedUiEnabled = enabled;
          setShared(SHARED_UNIFIED_UI_ENABLED_KEY, enabled);
          if (!this.closed) scx.notify();
        }
      } catch {
        // Keep cached/default state if reading the flag file fails.
      }
    });
    cx.timer.after(WHICH_KEY_DELAY_MS, (tcx) => {
      if (!this.closed && !this.visible) {
        this.visible = true;
        tcx.notify();
      }
    });
    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "send-prefix") {
          this.sendPrefix();
          return;
        }
      }
    });
  }

  close() {
    this.closed = true;
    closeOverlay(props().overlay);
  }

  openVoiceDictate() {
    this.close();
    run("mod.open", { name: "voice-stt" });
  }

  sendPrefix() {
    const terminal = this.sourceTerminal ?? focused()?.terminal ?? null;
    this.close();
    run("terminal.send_key", terminal ? { keys: "ctrl-space", terminal } : { keys: "ctrl-space" });
  }

  toggleAutoFiles() {
    this.close();
    run("auto-files.toggle");
  }

  openLazygit() {
    this.close();
    run("auto-files.lazygit");
  }

  async toggleUnifiedUi() {
    if (this.flipping) return;
    this.flipping = true;
    this.visible = false;
    const flagPath = unifiedUiFlagPath();
    try {
      const currentRaw = await readTextFile(flagPath);
      const currentEnabled = currentRaw === null ? this.unifiedUiEnabled : parseUnifiedUiEnabled(currentRaw);
      const nextEnabled = !currentEnabled;
      await writeTextFile(flagPath, `${JSON.stringify({ enabled: nextEnabled }, null, 2)}\n`, currentRaw);
      this.unifiedUiEnabled = nextEnabled;
      setShared(SHARED_UNIFIED_UI_ENABLED_KEY, nextEnabled);
      notify({
        title: nextEnabled ? "Unified UI enabled" : "Unified UI disabled",
        level: "info",
        timeout: 1800,
      });
    } catch (err) {
      notify({
        title: "Failed to toggle Unified UI",
        body: String(err?.message ?? err),
        level: "error",
        timeout: 3000,
      });
    } finally {
      this.flipping = false;
      this.close();
    }
  }

  async closePaneWithCleanup() {
    if (this.flipping) return;
    const f = focused();
    const paneId = this.sourcePane ?? f?.pane ?? null;
    const termId = this.sourceTerminal ?? f?.terminal ?? null;
    const rec = findFlipForPane(paneId, termId);

    if (!rec) {
      this.close();
      run("pane.close");
      return;
    }

    this.flipping = true;
    this.visible = false;
    try {
      const flips = getFlipsMap();
      flips[rec.terminalId] = { ...rec, transition: "closing", transitionAt: Date.now() };
      setShared(SHARED_FLIPS_KEY, flips);

      if (rec.sessionId) {
        await killDaemonSession(rec.sessionId);
      }
      if (rec.mode === "agent" && rec.terminalId) {
        run("terminal.kill", { terminal: rec.terminalId });
      }
      deleteSharedEntry(SHARED_FLIPS_KEY, rec.terminalId);
      deleteSharedEntry(SHARED_SESSIONS_KEY, paneId);
      deleteSharedEntry(SHARED_PANES_KEY, paneId);
    } finally {
      this.flipping = false;
      this.close();
      run("pane.close", paneId ? { pane: paneId } : undefined);
    }
  }

  cyclePane(delta) {
    const tabId = this.sourceTab ?? focused()?.tab;
    if (!tabId) return;
    const list = panes().filter((p) => p.tab === tabId);
    if (list.length < 2) return;
    const idx = list.findIndex((p) => p.focused);
    const base = idx === -1 ? 0 : idx;
    const next = list[(base + delta + list.length) % list.length];
    run("pane.focus", { pane: next.pane });
  }

  handleResizeKey(e) {
    const k = (e.key ?? "").toLowerCase();
    if (MODIFIER_KEYS.has(k)) return false;

    const dirs = {
      h: "left",
      left: "left",
      j: "down",
      down: "down",
      k: "up",
      up: "up",
      l: "right",
      right: "right",
    };
    const dir = dirs[k];
    if (dir && !e.modifiers.control && !e.modifiers.alt && !e.modifiers.platform) {
      run("pane.resize", { direction: dir, px: RESIZE_PX });
      return true;
    }

    if (k === "escape" || k === "enter" || k === "q" || k === "r") {
      this.close();
      return true;
    }

    this.close();
    return true;
  }

  handlePrefixKey(e, cx) {
    const k = (e.key ?? "").toLowerCase();
    if (MODIFIER_KEYS.has(k)) return false;

    const m = e.modifiers;
    if (k === "escape") {
      this.close();
      return true;
    }

    // Fallback in case the mod binding doesn't intercept Ctrl+Space first.
    if (k === "space" && m.control && !m.alt && !m.platform) {
      this.sendPrefix();
      return true;
    }

    if (m.control || m.alt || m.platform) {
      this.close();
      return true;
    }

    const shift = Boolean(m.shift);
    const ch = e.key_char ?? "";

    // Special/shifted punctuation
    if ((k === "." && !shift) || ch === ".") {
      this.openVoiceDictate();
      return true;
    }
    if (ch === "?" || (k === "/" && shift)) {
      this.close();
      run("app.help");
      return true;
    }
    if ((k === "-" && !shift) || ch === "-") {
      this.close();
      run("pane.split", { direction: "down" });
      return true;
    }

    if (k === "tab") {
      this.close();
      this.cyclePane(shift ? -1 : 1);
      return true;
    }

    if (/^[1-9]$/.test(k) && !shift) {
      this.close();
      run("tab.select", { index: Number(k) });
      return true;
    }

    if (shift) {
      switch (k) {
        case "r":
          this.close();
          run("app.restart");
          return true;
        case "n":
          this.close();
          run("space.new");
          return true;
        case "g": {
          const space = this.sourceSpace ?? focused()?.space ?? null;
          const folder = this.sourceCwd ?? focused()?.cwd ?? null;
          this.close();
          if (space) {
            openOverlay({
              mod: "worktree",
              kind: "dialog",
              width: 460,
              height: 280,
              props: { space, folder, action: "new" },
            });
          }
          return true;
        }
        case "w":
          this.close();
          run("space.rename");
          return true;
        case "d":
          this.close();
          run("space.close");
          return true;
        case "t":
          this.close();
          run("tab.rename");
          return true;
        case "x":
          this.close();
          run("tab.close");
          return true;
        case "p":
          this.close();
          run("pane.rename");
          return true;
        default:
          this.close();
          return true;
      }
    }

    switch (k) {
      case "s":
        this.close();
        run("app.settings");
        return true;
      case "u":
        void this.toggleUnifiedUi();
        return true;
      case "q":
        this.close();
        run("window.close");
        return true;
      case "w":
        this.close();
        run("mod.open", { name: "picker" });
        return true;
      case "g":
        this.openLazygit();
        return true;
      case "f":
        this.toggleAutoFiles();
        return true;
      case "c":
        this.close();
        run("tab.new");
        return true;
      case "p":
        this.close();
        run("tab.prev");
        return true;
      case "n":
        this.close();
        run("tab.next");
        return true;
      case "h":
      case "left":
        this.close();
        run("pane.go", { direction: "left" });
        return true;
      case "j":
      case "down":
        this.close();
        run("pane.go", { direction: "down" });
        return true;
      case "k":
      case "up":
        this.close();
        run("pane.go", { direction: "up" });
        return true;
      case "l":
      case "right":
        this.close();
        run("pane.go", { direction: "right" });
        return true;
      case "v":
        this.close();
        run("pane.split", { direction: "right" });
        return true;
      case "x":
        void this.closePaneWithCleanup();
        return true;
      case "z":
        this.close();
        run("pane.zoom");
        return true;
      case "r":
        this.mode = "resize";
        this.visible = true;
        cx.notify();
        return true;
      case "b": {
        const targetPane = focused()?.pane;
        this.close();
        run("layout.toggle", { id: "sidebar" });
        if (targetPane) run("pane.focus", { pane: targetPane });
        return true;
      }
      default:
        this.close();
        return true;
    }
  }

  row(key, label, keyW = 90) {
    const t = theme();
    return h_flex()
      .gap(8)
      .items_center()
      .child(div().w(keyW).flex_none().text_color(t.accent).font_semibold().child(key))
      .child(div().flex_1().truncate().text_color(t.foreground).child(label));
  }

  render() {
    const t = theme();
    const isResize = this.mode === "resize";

    if (!this.visible) {
      return div()
        .id("cli-prefix")
        .track_focus(this.handle)
        .w(1)
        .h(1)
        .on_key_down((e, cx) => {
          const handled = isResize ? this.handleResizeKey(e) : this.handlePrefixKey(e, cx);
          if (handled) cx.stop_propagation();
        });
    }

    const f = focused();
    const activeSpace =
      this.sourceSpace ??
      f?.space ??
      spaces().find((s) => s.active)?.id ??
      null;
    const prefixGroups = buildPrefixGroups(
      isAutoFilesEnabled(activeSpace),
      this.unifiedUiEnabled,
    );

    const header = h_flex()
      .items_center()
      .justify_between()
      .pb(8)
      .border_b_1()
      .border_color(t.border)
      .child(
        div()
          .font_semibold()
          .text_color(t.foreground)
          .child(isResize ? "Resize mode" : "Ctrl+Space · waiting for a key"),
      )
      .child(
        div()
          .text_size(11)
          .text_color(t.dim)
          .child(isResize ? "h/j/k/l or arrows · Esc done" : "Esc cancel · ^Space send"),
      );

    const body = isResize
      ? v_flex()
          .flex_1()
          .gap(6)
          .pt(6)
          .children(RESIZE_ITEMS.map(([key, label]) => this.row(key, label, 136)))
      : h_flex()
          .flex_1()
          .min_h(0)
          .items_start()
          .gap(16)
          .pt(4)
          .child(
            v_flex()
              .flex_1()
              .gap(10)
              .children(
                prefixGroups.slice(0, 2).map((g) =>
                  v_flex()
                    .gap(4)
                    .child(div().text_size(11).text_color(t.dim).child(g.title))
                    .children(g.items.map(([k, l]) => this.row(k, l, 82))),
                ),
              ),
          )
          .child(
            v_flex()
              .flex_1()
              .gap(10)
              .children(
                prefixGroups.slice(2).map((g) =>
                  v_flex()
                    .gap(4)
                    .child(div().text_size(11).text_color(t.dim).child(g.title))
                    .children(g.items.map(([k, l]) => this.row(k, l, 62))),
                ),
              ),
          );

    const footer = div()
      .pt(6)
      .border_t_1()
      .border_color(t.border)
      .text_size(11)
      .text_color(t.dim)
      .child(
        isResize
          ? "Each press moves the border by 40 px."
          : "No herdr-app equivalent: e (edit scrollback), o (notification target).",
      );

    return v_flex()
      .id("cli-prefix")
      .track_focus(this.handle)
      .size_full()
      .p(14)
      .gap(8)
      .rounded(10)
      .border_1()
      .border_color(t.border)
      .bg(t.popover)
      .text_size(12)
      .on_key_down((e, cx) => {
        const handled = isResize ? this.handleResizeKey(e) : this.handlePrefixKey(e, cx);
        if (handled) cx.stop_propagation();
      })
      .child(header)
      .child(body)
      .child(footer);
  }
}
