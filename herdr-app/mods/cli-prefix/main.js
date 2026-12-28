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
const KELPIE_MOD = "kelpie";
const SHARED_DISABLED_KEY = "auto-files.disabledSpaces";
const SHARED_FLIPS_KEY = "kelpie.flips";
const SHARED_SESSIONS_KEY = "kelpie.sessions";
const SHARED_PANES_KEY = "kelpie.panes";
const SHARED_KELPIE_UI_ENABLED_KEY = "kelpie.shimEnabled";

function normSlashes(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

function kelpieUiFlagPath() {
  return `${normSlashes(appHome())}/data/agent-daemon/kelpie-ui-enabled.json`;
}

function legacyUiFlagPath() {
  return `${normSlashes(appHome())}/data/agent-daemon/unified-ui-enabled.json`;
}

function parseKelpieUiEnabled(raw) {
  if (!raw) return true;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.enabled === "boolean") return parsed.enabled;
  } catch {
    // Default to enabled when unreadable or malformed.
  }
  return true;
}

async function readKelpieUiFlag() {
  const current = await readTextFile(kelpieUiFlagPath());
  if (current !== null) return { raw: current, enabled: parseKelpieUiEnabled(current), isLegacy: false };
  const legacy = await readTextFile(legacyUiFlagPath());
  if (legacy !== null) return { raw: legacy, enabled: parseKelpieUiEnabled(legacy), isLegacy: true };
  return { raw: null, enabled: true, isLegacy: false };
}

function getCachedKelpieUiEnabled() {
  const val = shared(SHARED_KELPIE_UI_ENABLED_KEY);
  return typeof val === "boolean" ? val : true;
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
  "shift", "control", "ctrl", "alt", "option", "platform",
  "command", "cmd", "super", "win", "function", "fn", "capslock", "meta",
]);

function isAutoFilesEnabled(spaceId) {
  if (!spaceId) return true;
  const disabled = shared(SHARED_DISABLED_KEY);
  return !disabled || typeof disabled !== "object" || disabled[spaceId] !== true;
}

// Declarative prefix command table driving both the which-key UI and key dispatch.
const PREFIX_BINDINGS = [
  { group: "Tabs", key: "c", shift: false, display: "c", label: () => "New tab", run: (v) => { v.close(); run("tab.new"); } },
  { group: "Tabs", key: "t", shift: true, display: "T", label: () => "Rename tab", run: (v) => { v.close(); run("tab.rename"); } },
  { group: "Tabs", key: "n", shift: false, display: "n / p", label: () => "Next / prev tab", run: (v) => { v.close(); run("tab.next"); } },
  { group: "Tabs", key: "p", shift: false, display: null, run: (v) => { v.close(); run("tab.prev"); } },
  { group: "Tabs", key: null, display: "1–9", label: () => "Switch tab" },
  { group: "Tabs", key: "x", shift: true, display: "X", label: () => "Close tab", run: (v) => { v.close(); run("tab.close"); } },

  { group: "Panes", key: "h", shift: false, aliases: ["left"], display: "h j k l", label: () => "Focus pane", run: (v) => { v.close(); run("pane.go", { direction: "left" }); } },
  { group: "Panes", key: "j", shift: false, aliases: ["down"], display: null, run: (v) => { v.close(); run("pane.go", { direction: "down" }); } },
  { group: "Panes", key: "k", shift: false, aliases: ["up"], display: null, run: (v) => { v.close(); run("pane.go", { direction: "up" }); } },
  { group: "Panes", key: "l", shift: false, aliases: ["right"], display: null, run: (v) => { v.close(); run("pane.go", { direction: "right" }); } },
  { group: "Panes", key: null, display: "Tab / S-Tab", label: () => "Cycle pane" },
  { group: "Panes", key: "v", shift: false, display: "v / -", label: () => "Split right / down", run: (v) => { v.close(); run("pane.split", { direction: "right" }); } },
  { group: "Panes", key: "p", shift: true, display: "P", label: () => "Rename pane", run: (v) => { v.close(); run("pane.rename"); } },
  { group: "Panes", key: "z", shift: false, display: "z", label: () => "Zoom pane", run: (v) => { v.close(); run("pane.zoom"); } },
  { group: "Panes", key: "r", shift: false, display: "r", label: () => "Resize mode", run: (v, cx) => { v.mode = "resize"; v.visible = true; cx.notify(); } },
  { group: "Panes", key: "x", shift: false, display: "x", label: () => "Close pane", run: (v) => { void v.closePaneWithCleanup(); } },

  { group: "Spaces", key: "w", shift: false, display: "w", label: () => "Picker", run: (v) => { v.close(); run("mod.open", { name: "picker" }); } },
  { group: "Spaces", key: "g", shift: false, display: "g", label: () => "Lazygit", run: (v) => v.openLazygit() },
  { group: "Spaces", key: "f", shift: false, display: "f", label: (st) => `Auto-files (${st.autoFilesOn ? "on" : "off"})`, run: (v) => v.toggleAutoFiles() },
  { group: "Spaces", key: "n", shift: true, display: "N", label: () => "New space", run: (v) => { v.close(); run("space.new"); } },
  { group: "Spaces", key: "g", shift: true, display: "G", label: () => "New worktree", run: (v) => v.openWorktreeDialog() },
  { group: "Spaces", key: "w", shift: true, display: "W", label: () => "Rename space", run: (v) => { v.close(); run("space.rename"); } },
  { group: "Spaces", key: "d", shift: true, display: "D", label: () => "Close space", run: (v) => { v.close(); run("space.close"); } },
  { group: "Spaces", key: "b", shift: false, display: "b", label: () => "Toggle sidebar", run: (v) => v.toggleSidebarPreservingFocus() },

  { group: "Herdr", key: null, display: ".", label: () => "Voice dictate" },
  { group: "Herdr", key: null, display: "?", label: () => "App help" },
  { group: "Herdr", key: "s", shift: false, display: "s", label: () => "Settings", run: (v) => { v.close(); run("app.settings"); } },
  { group: "Herdr", key: "u", shift: false, display: "u", label: (st) => `Kelpie UI [${st.kelpieUiOn ? "ON" : "OFF"}]`, run: (v) => { void v.toggleKelpieUi(); } },
  { group: "Herdr", key: "r", shift: true, display: "R", label: () => "Restart window", run: (v) => { v.close(); run("app.restart"); } },
  { group: "Herdr", key: "q", shift: false, display: "q", label: () => "Close window", run: (v) => { v.close(); run("window.close"); } },
  { group: "Herdr", key: null, display: "^Space", label: () => "Send prefix" },
  { group: "Herdr", key: null, display: "Esc", label: () => "Cancel" },
];

const BINDING_BY_KEY = new Map();
for (const b of PREFIX_BINDINGS) {
  if (!b.key || !b.run) continue;
  const shiftFlag = b.shift ? "S:" : ":";
  BINDING_BY_KEY.set(`${shiftFlag}${b.key}`, b);
  for (const alias of b.aliases ?? []) {
    BINDING_BY_KEY.set(`${shiftFlag}${alias}`, b);
  }
}

function buildPrefixGroups(autoFilesOn, kelpieUiOn) {
  const byTitle = new Map();
  const st = { autoFilesOn, kelpieUiOn };
  for (const b of PREFIX_BINDINGS) {
    if (!b.display) continue;
    if (!byTitle.has(b.group)) byTitle.set(b.group, { title: b.group, items: [] });
    byTitle.get(b.group).items.push([b.display, b.label(st)]);
  }
  return [...byTitle.values()];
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
    this.overlayId = props()?.overlay ?? null;
    this.mode = "prefix";
    this.visible = false;
    this.closed = false;
    this.sourceTerminal = f?.terminal ?? null;
    this.sourceSpace = f?.space ?? null;
    this.sourceTab = f?.tab ?? null;
    this.sourcePane = f?.pane ?? null;
    this.sourceCwd = f?.cwd ?? null;
    this.flipping = false;
    this.kelpieUiEnabled = getCachedKelpieUiEnabled();
    this.handle = cx.focus_handle();
    this.handle.focus();

    if (checking()) return;
    cx.spawn(async (scx) => {
      try {
        const { enabled } = await readKelpieUiFlag();
        if (enabled !== this.kelpieUiEnabled || shared(SHARED_KELPIE_UI_ENABLED_KEY) !== enabled) {
          this.kelpieUiEnabled = enabled;
          setShared(SHARED_KELPIE_UI_ENABLED_KEY, enabled);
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
    const id = this.overlayId ?? props()?.overlay;
    if (id !== undefined && id !== null) closeOverlay(id);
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

  openWorktreeDialog() {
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
  }

  toggleSidebarPreservingFocus() {
    const targetPane = this.sourcePane ?? focused()?.pane ?? null;
    const targetObj = targetPane ? panes().find((p) => p.pane === targetPane) : null;
    this.close();
    run("layout.toggle", { id: "sidebar" });
    if (targetPane) run("pane.focus", { pane: targetPane });
    if (targetObj?.mod === KELPIE_MOD) run("kelpie.focus");
  }

  async toggleKelpieUi() {
    if (this.flipping) return;
    this.flipping = true;
    this.visible = false;
    const flagPath = kelpieUiFlagPath();
    try {
      const { raw: currentRaw, enabled: currentEnabled, isLegacy } = await readKelpieUiFlag();
      const nextEnabled = !currentEnabled;
      await writeTextFile(
        flagPath,
        `${JSON.stringify({ enabled: nextEnabled }, null, 2)}\n`,
        isLegacy ? null : currentRaw
      );
      this.kelpieUiEnabled = nextEnabled;
      setShared(SHARED_KELPIE_UI_ENABLED_KEY, nextEnabled);
      notify({
        title: nextEnabled ? "Kelpie UI enabled" : "Kelpie UI disabled",
        level: "info",
        timeout: 1800,
      });
    } catch (err) {
      notify({
        title: "Failed to toggle Kelpie UI",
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

      if (rec.sessionId) await killDaemonSession(rec.sessionId);
      if (rec.mode === "agent" && rec.terminalId) run("terminal.kill", { terminal: rec.terminalId });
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
    const next = list[((idx === -1 ? 0 : idx) + delta + list.length) % list.length];
    run("pane.focus", { pane: next.pane });
    if (next.mod === KELPIE_MOD) run("kelpie.focus");
  }

  handleResizeKey(e) {
    const k = (e.key ?? "").toLowerCase();
    if (MODIFIER_KEYS.has(k)) return false;
    const dirs = { h: "left", left: "left", j: "down", down: "down", k: "up", up: "up", l: "right", right: "right" };
    const dir = dirs[k];
    if (dir && !e.modifiers.control && !e.modifiers.alt && !e.modifiers.platform) {
      run("pane.resize", { direction: dir, px: RESIZE_PX });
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

    const binding = BINDING_BY_KEY.get(`${shift ? "S:" : ":"}${k}`);
    if (binding) {
      binding.run(this, cx);
      return true;
    }
    this.close();
    return true;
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
    const activeSpace = this.sourceSpace ?? f?.space ?? spaces().find((s) => s.active)?.id ?? null;
    const prefixGroups = buildPrefixGroups(isAutoFilesEnabled(activeSpace), this.kelpieUiEnabled);

    const header = h_flex()
      .items_center()
      .justify_between()
      .pb(8)
      .border_b_1()
      .border_color(t.border)
      .child(div().font_semibold().text_color(t.foreground).child(isResize ? "Resize mode" : "Ctrl+Space · waiting for a key"))
      .child(div().text_size(11).text_color(t.dim).child(isResize ? "h/j/k/l or arrows · Esc done" : "Esc cancel · ^Space send"));

    const body = isResize
      ? v_flex().flex_1().gap(6).pt(6).children(RESIZE_ITEMS.map(([key, label]) => this.row(key, label, 136)))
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
                    .children(g.items.map(([k, l]) => this.row(k, l, 82)))
                )
              )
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
                    .children(g.items.map(([k, l]) => this.row(k, l, 62)))
                )
              )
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
          : "No herdr-app equivalent: e (edit scrollback), o (notification target)."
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
