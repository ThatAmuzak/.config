import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { exec, home, notify, panes, props, run, shared, theme, window } from "herdr";

const SHARED_HOSTS_KEY = "auto-files.hosts";

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint
    ? svg(p.icon).size(size).flex_none().text_color(color)
    : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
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
        run(command, args);
      })
      .child(svg(`mods/pane/${iconName}.svg`).size(14));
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

    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(14)
      .gap(8)
      .items_center()
      .when(!background, (el) => el.bg(t.background))
      .text_size(12.5)
      .on_hover((hovered, cx) => {
        this.hovered = hovered;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(pic), (el) =>
        el.child(div().flex_none().opacity(p.focused || background ? 1 : 0.6).child(pic))
      )
      .child(
        div()
          .flex_none()
          .truncate()
          .max_w(hostFiles.length > 0 ? 120 : 260)
          .font_medium()
          .text_color(p.focused ? t.foreground : t.muted)
          .child(hostFiles.length > 0 ? (p.program?.name || "Neovim") : name)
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
          div()
            .flex_1()
            .truncate()
            .text_color(t.dim)
            .child(p.branch ? `${folder(p.cwd)} · ${p.branch}` : folder(p.cwd))
        )
      )
      .when(st === "working", (el) =>
        el.child(
          svg("mods/workspace-chrome/spinner.svg")
            .size(12)
            .flex_none()
            .text_color(t.working)
            .spin(900)
        )
      )
      .when(st === "blocked", (el) =>
        el.child(
          div()
            .flex_none()
            .px(6)
            .h(18)
            .flex()
            .items_center()
            .rounded(5)
            .bg(t.blocked + "26")
            .text_size(10.5)
            .font_semibold()
            .text_color(t.blocked)
            .child("Needs you")
        )
      )
      .when(st === "done", (el) =>
        el.child(div().size(7).flex_none().rounded(4).bg(t.done))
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
