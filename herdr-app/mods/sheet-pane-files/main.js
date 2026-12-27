import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { appHome, exec, home, notify, panes, props, readTextFile, run, setShared, settings, shared, theme, window } from "herdr";

const SHARED_HOSTS_KEY = "auto-files.hosts";
const SHARED_UNIFIED_PANES_KEY = "unified-agent.panes";
const SHARED_FLIPS_KEY = "unified-agent.flips";
const SHARED_SESSIONS_KEY = "unified-agent.sessions";
const SHARED_PENDING_CLOSES_KEY = "unified-agent.pendingCloses";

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
    // Best-effort cleanup on pane close.
  }
}

const TOKYO_NIGHT = {
  bgDark: "#16161e",
  surface: "#24283b",
  surfaceBright: "#3b4261",
  fg: "#c0caf5",
  fgMuted: "#565f89",
  blue: "#7aa2f7",
  purple: "#9d7cd8",
  mauve: "#bb9af7",
  cyan: "#7dcfff",
  teal: "#73daca",
  green: "#9ece6a",
  yellow: "#e0af68",
  orange: "#ff9e64",
  red: "#f7768e",
};

function harnessIconPath(harness) {
  const h = String(harness || "").toLowerCase();
  if (h === "pi") return "mods/unified-agent/assets/pi.svg";
  if (h === "agy") return "mods/unified-agent/assets/agy.svg";
  return null;
}

function harnessBadgeColors(harness, t, isDark) {
  const h = String(harness || "").toLowerCase();
  const fg =
    h === "pi"
      ? isDark
        ? TOKYO_NIGHT.blue
        : t.ansi4
      : h === "agy"
        ? isDark
          ? TOKYO_NIGHT.mauve
          : t.ansi5
        : isDark
          ? TOKYO_NIGHT.cyan
          : t.accent;
  return { bg: fg + "1f", border: fg + "4a", fg };
}

function buildGitStatusTokens(unifiedMeta, t, isDark) {
  const red = isDark ? TOKYO_NIGHT.red : t.ansi1;
  const green = isDark ? TOKYO_NIGHT.green : t.ansi2;
  const yellow = isDark ? TOKYO_NIGHT.yellow : t.ansi3;
  const cyan = isDark ? TOKYO_NIGHT.cyan : t.ansi6;
  const mauve = isDark ? TOKYO_NIGHT.mauve : t.ansi5;
  const orange = isDark ? TOKYO_NIGHT.orange : t.ansi3;
  const teal = isDark ? TOKYO_NIGHT.teal : t.done || t.ansi2;

  const gs = unifiedMeta?.gitStatus;
  if (gs && typeof gs === "object") {
    const tokens = [];
    if (gs.conflicted > 0) tokens.push({ key: "conflicted", text: `=${gs.conflicted}`, color: red, bold: true });
    if (gs.stashed > 0) tokens.push({ key: "stashed", glyph: "\uf487", text: `${gs.stashed}`, color: cyan, bold: false });
    if (gs.staged > 0) tokens.push({ key: "staged", text: `+${gs.staged}`, color: green, bold: true });
    if (gs.modified > 0) tokens.push({ key: "modified", text: `!${gs.modified}`, color: yellow, bold: true });
    if (gs.renamed > 0) tokens.push({ key: "renamed", text: `»${gs.renamed}`, color: mauve, bold: false });
    if (gs.deleted > 0) tokens.push({ key: "deleted", text: `✘${gs.deleted}`, color: red, bold: false });
    if (gs.untracked > 0) tokens.push({ key: "untracked", text: `?${gs.untracked}`, color: orange, bold: false });
    if (gs.ahead > 0 && gs.behind > 0) {
      tokens.push({ key: "diverged", text: `⇕⇡${gs.ahead}⇣${gs.behind}`, color: cyan, bold: true });
    } else if (gs.ahead > 0) {
      tokens.push({ key: "ahead", text: `⇡${gs.ahead}`, color: cyan, bold: true });
    } else if (gs.behind > 0) {
      tokens.push({ key: "behind", text: `⇣${gs.behind}`, color: cyan, bold: true });
    }
    if (tokens.length === 0 && gs.upToDate) {
      tokens.push({ key: "clean", text: "✓", color: teal, bold: false });
    }
    return tokens;
  }

  if (unifiedMeta?.gitDirty) {
    const n = Number.isInteger(unifiedMeta.gitChangedCount) && unifiedMeta.gitChangedCount > 0
      ? unifiedMeta.gitChangedCount
      : "";
    return [{ key: "modified", text: `!${n}`, color: yellow, bold: true }];
  }
  return [];
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint
    ? svg(p.icon).size(size).flex_none().text_color(color)
    : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const norm = (s) => String(s).replace(/\\/g, "/").replace(/\/+$/, "");
  const c = norm(cwd);
  const h = norm(home());
  if (h) {
    if (c.toLowerCase() === h.toLowerCase()) return "~";
    if (c.toLowerCase().startsWith(h.toLowerCase() + "/")) return "~" + c.slice(h.length);
  }
  return c;
}

function programInk(baseTheme, background) {
  const rgb = [1, 3, 5].map((i) => parseInt(background.slice(i, i + 2), 16));
  const linear = (channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  const black = (light + 0.05) / 0.05;
  const white = 1.05 / (light + 0.05);
  const ink = black >= white ? 0 : 255;
  const mix = (weight) =>
    "#" +
    rgb
      .map((channel) => Math.round(channel + (ink - channel) * weight).toString(16).padStart(2, "0"))
      .join("");
  const foreground = mix(1);
  return {
    ...baseTheme,
    foreground,
    muted: foreground,
    dim: mix(0.78),
    hover: mix(0.12),
    accent: foreground,
    working: foreground,
    blocked: foreground,
    done: foreground,
  };
}

export default class SheetPaneFiles extends View {
  init() {
    this.hovered = false;
    this.paneKey = props()?.pane || null;
  }

  async close() {
    const paneKey = this.paneKey || props()?.pane || null;
    if (!paneKey) return;
    const rec = findFlipForPane(paneKey, null);
    if (!rec || rec.transition || rec.mode !== "shell" || rec.paneId !== paneKey) return;
    const pendingRaw = shared(SHARED_PENDING_CLOSES_KEY);
    const pending = pendingRaw && typeof pendingRaw === "object" ? { ...pendingRaw } : {};
    pending[rec.terminalId] = {
      terminalId: rec.terminalId,
      paneId: paneKey,
      sessionId: rec.sessionId || null,
      mode: "shell",
      at: Date.now(),
    };
    setShared(SHARED_PENDING_CLOSES_KEY, pending);
  }

  async openInEmacs(filePath) {
    if (!filePath) return;
    try {
      const res = await exec("emacsclientw.exe", ["-q", "-n", "-r", "-a", "", filePath], {
        timeout: 10000,
      });
      if (res.code !== 0) {
        notify({
          title: "Emacs open failed",
          body: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 200),
          level: "error",
          timeout: 4000,
        });
        return;
      }

      // Raise/focus the Emacs GUI frame cleanly.
      void exec(
        "emacsclientw.exe",
        [
          "-q",
          "-n",
          "-e",
          "(let ((f (car (filtered-frame-list #'display-graphic-p)))) (when f (raise-frame f) (select-frame-set-input-focus f)))",
        ],
        { timeout: 5000 }
      ).catch(() => {});

      if (window()?.platform === "windows") {
        const psScript = [
          'Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public class HerdrWinFocus { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h); }\'',
          "$p = Get-Process emacs -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1",
          "if ($p) { if ([HerdrWinFocus]::IsIconic($p.MainWindowHandle)) { [HerdrWinFocus]::ShowWindow($p.MainWindowHandle, 9) | Out-Null }; [HerdrWinFocus]::SetForegroundWindow($p.MainWindowHandle) | Out-Null }",
        ].join("; ");
        void exec(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
          { timeout: 5000 }
        ).catch(() => {});
      }
    } catch (err) {
      notify({
        title: "Emacs open failed",
        body: String(err?.message ?? err),
        level: "error",
        timeout: 4000,
      });
    }
  }

  filePill(t, pane, file, idx, hasProgramBg) {
    return h_flex()
      .id(`ph-file-${pane}-${idx}`)
      .flex_none()
      .h(20)
      .px(7)
      .gap(4)
      .items_center()
      .rounded(6)
      .bg(hasProgramBg ? t.hover : t.accent + "1a")
      .when(!hasProgramBg, (el) => el.border_1().border_color(t.accent + "33"))
      .text_size(11)
      .font_medium()
      .text_color(t.foreground)
      .cursor_pointer()
      .hover((s) => s.bg(hasProgramBg ? t.accent + "28" : t.accent + "30"))
      .tooltip(`Open in Emacs: ${file.path}`)
      .on_mouse_down("left", (_e, cx) => {
        cx.stop_propagation();
      })
      .on_click((_e, cx) => {
        cx.stop_propagation();
        void this.openInEmacs(file.path);
      })
      .child(div().truncate().max_w(200).child(file.label))
      .child(svg("mods/sheet-pane-files/external-open.svg").size(11).flex_none().text_color(t.dim));
  }

  button(t, id, iconName, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (command === "pane.close") {
          void this.closePane(args?.pane);
          return;
        }
        run(command, args);
      })
      .child(svg(`mods/pane/${iconName}.svg`).size(14));
  }

  async closePane(paneId) {
    const targetPane = paneId || props()?.pane || null;
    const p = targetPane ? panes().find((x) => x.pane === targetPane) : null;
    const rec = findFlipForPane(targetPane, p?.terminal || null);
    if (rec) {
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
      deleteSharedEntry(SHARED_SESSIONS_KEY, targetPane);
      deleteSharedEntry(SHARED_UNIFIED_PANES_KEY, targetPane);
    }
    run("pane.close", targetPane ? { pane: targetPane } : undefined);
  }

  render() {
    const pane = props()?.pane;
    const all = panes();
    const p = all.find((x) => x.pane === pane);
    if (!p) return div();
    const base = theme();
    const background = p.program_background;
    const t = background ? programInk(base, background) : base;
    const title =
      p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title) ? p.title : null;
    const name =
      p.name ||
      ((p.program?.agent || p.program?.shell) && p.program.name) ||
      title ||
      p.program?.name ||
      "terminal";
    const pic = icon(p.program, 14, p.focused ? t.foreground : t.dim);
    const st = p.status;

    const hosts = shared(SHARED_HOSTS_KEY);
    const hostInfo =
      p.terminal && hosts && typeof hosts === "object" ? hosts[p.terminal] : null;
    const hostFiles = Array.isArray(hostInfo?.files) ? hostInfo.files : [];

    const unifiedMap = shared(SHARED_UNIFIED_PANES_KEY);
    const unifiedMeta =
      p.mod === "unified-agent" && unifiedMap && typeof unifiedMap === "object"
        ? unifiedMap[p.pane] || null
        : null;
    const s = settings();
    const isDark = s?.dark !== false;
    const monoFamily = s?.font_family || s?.font || "FiraCode Nerd Font";
    const effectiveStatus = unifiedMeta?.status || st;
    const effectiveCwd = unifiedMeta?.cwd || p.cwd;
    const effectiveBranch = unifiedMeta?.branch || p.branch;
    const hIcon = unifiedMeta?.harness ? harnessIconPath(unifiedMeta.harness) : null;
    const badgeColors = unifiedMeta?.harness ? harnessBadgeColors(unifiedMeta.harness, t, isDark) : null;
    const gitTokens = unifiedMeta && effectiveBranch ? buildGitStatusTokens(unifiedMeta, t, isDark) : [];
    const workingColor = unifiedMeta && isDark ? TOKYO_NIGHT.cyan : t.working;
    const blockedColor = unifiedMeta && isDark ? TOKYO_NIGHT.yellow : t.blocked;
    const doneColor = unifiedMeta && isDark ? TOKYO_NIGHT.green : t.done;
    const errorColor = unifiedMeta && isDark ? TOKYO_NIGHT.red : t.ansi1;

    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(14)
      .gap(8)
      .items_center()
      .when(!background, (el) =>
        el.bg(unifiedMeta && isDark ? TOKYO_NIGHT.bgDark : t.background)
      )
      .when(Boolean(unifiedMeta && !background), (el) =>
        el.border_b_1().border_color(isDark ? TOKYO_NIGHT.surfaceBright + "55" : t.border)
      )
      .text_size(12.5)
      .on_hover((hovered, cx) => {
        this.hovered = hovered;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(unifiedMeta?.harness && hIcon), (el) =>
        el.child(
          div()
            .flex_none()
            .size(20)
            .flex()
            .items_center()
            .justify_center()
            .rounded(5)
            .bg(badgeColors.bg)
            .border_1()
            .border_color(badgeColors.border)
            .child(svg(hIcon).size(13).text_color(badgeColors.fg))
        )
      )
      .when(Boolean(unifiedMeta?.harness && !hIcon), (el) =>
        el.child(
          div()
            .flex_none()
            .px(6)
            .h(18)
            .flex()
            .items_center()
            .rounded(4)
            .bg(badgeColors.bg)
            .border_1()
            .border_color(badgeColors.border)
            .text_size(9.5)
            .font_semibold()
            .text_color(badgeColors.fg)
            .child(String(unifiedMeta.harness).toUpperCase())
        )
      )
      .when(!unifiedMeta && Boolean(pic), (el) =>
        el.child(div().flex_none().opacity(p.focused || background ? 1 : 0.6).child(pic))
      )
      .child(
        div()
          .flex_none()
          .truncate()
          .max_w(hostFiles.length > 0 ? 120 : 260)
          .font_medium()
          .text_color(
            unifiedMeta && isDark
              ? p.focused
                ? TOKYO_NIGHT.fg
                : "#a9b1d6"
              : p.focused
                ? t.foreground
                : t.muted
          )
          .child(
            unifiedMeta
              ? unifiedMeta.sessionName || "Unified Agent"
              : hostFiles.length > 0
                ? p.program?.name || "Neovim"
                : name
          )
      )
      .when(p.zoomed, (el) =>
        el.child(
          h_flex()
            .id(`ph-zoomed-${pane}`)
            .flex_none()
            .h(20)
            .px(7)
            .gap(5)
            .items_center()
            .rounded(6)
            .bg(t.accent + "24")
            .text_size(11)
            .font_medium()
            .text_color(t.accent)
            .cursor_pointer()
            .hover((s) => s.bg(t.accent + "38"))
            .tooltip("Show all panes")
            .on_click((_e, cx) => {
              cx.stop_propagation();
              run("pane.zoom", { pane });
            })
            .child(svg("mods/pane/unzoom.svg").size(12))
            .child(`Zoomed · ${all.filter((o) => o.tab === p.tab).length} panes`)
        )
      )
      .when(hostFiles.length > 0, (el) =>
        el.child(
          h_flex()
            .flex_1()
            .min_w(0)
            .gap(6)
            .items_center()
            .overflow_hidden()
            .children(hostFiles.map((file, idx) => this.filePill(t, pane, file, idx, Boolean(background))))
        )
      )
      .when(hostFiles.length === 0, (el) =>
        el.child(
          h_flex()
            .flex_1()
            .min_w(0)
            .gap(6)
            .items_center()
            .overflow_hidden()
            .child(
              div()
                .truncate()
                .text_color(unifiedMeta && isDark ? "#7a84ab" : t.dim)
                .child(folder(effectiveCwd))
            )
            .when(Boolean(effectiveBranch), (el2) =>
              el2
                .child(
                  div()
                    .flex_none()
                    .text_color(unifiedMeta && isDark ? TOKYO_NIGHT.fgMuted : t.dim)
                    .child("·")
                )
                .child(
                  div()
                    .flex_none()
                    .text_size(11.5)
                    .font_medium()
                    .text_color(unifiedMeta && isDark ? TOKYO_NIGHT.mauve : t.dim)
                    .child(effectiveBranch)
                )
            )
            .when(gitTokens.length > 0, (el2) =>
              el2.child(
                h_flex()
                  .flex_none()
                  .gap(4)
                  .items_center()
                  .text_size(11)
                  .children(
                    gitTokens.map((tok) =>
                      h_flex()
                        .flex_none()
                        .gap(2)
                        .items_center()
                        .when(tok.bold, (g) => g.font_semibold())
                        .text_color(tok.color)
                        .when(Boolean(tok.glyph), (g) =>
                          g.child(div().font_family(monoFamily).text_size(10.5).child(tok.glyph))
                        )
                        .child(tok.text)
                    )
                  )
              )
            )
        )
      )
      .when(effectiveStatus === "working", (el) =>
        el.child(
          svg("mods/workspace-chrome/spinner.svg")
            .size(12)
            .flex_none()
            .text_color(workingColor)
            .spin(900)
        )
      )
      .when(effectiveStatus === "blocked", (el) =>
        el.child(
          h_flex()
            .flex_none()
            .px(6)
            .h(18)
            .gap(5)
            .items_center()
            .rounded(5)
            .bg(blockedColor + "24")
            .border_1()
            .border_color(blockedColor + "44")
            .text_size(10.5)
            .font_semibold()
            .text_color(blockedColor)
            .child(
              div()
                .size(5)
                .rounded(3)
                .bg(blockedColor)
                .loop("opacity", { from: 0.35, to: 1, period: 1200, easing: "ease-in-out" })
            )
            .child("Needs you")
        )
      )
      .when(effectiveStatus === "done", (el) =>
        el.child(div().size(7).flex_none().rounded(4).bg(doneColor))
      )
      .when(effectiveStatus === "error", (el) =>
        el.child(div().size(7).flex_none().rounded(4).bg(errorColor))
      )
      .when(this.hovered, (el) =>
        el
          .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
          .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
          .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
          .child(this.button(t, `ph-x-${pane}`, "close", "pane.close", { pane }))
      );
  }
}
