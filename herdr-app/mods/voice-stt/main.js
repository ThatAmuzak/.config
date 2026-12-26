import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  appHome,
  checking,
  closeOverlay,
  exec,
  focused,
  home,
  props,
  readTextFile,
  run,
  watchFolder,
  window,
  writeTextFile,
} from "herdr";

// Tokyo Night palette (matching ~/.config/starship/starship.toml)
const TN = {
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

const PULSE_TICK_MS = 50;

function isWin() {
  const plat = window()?.platform;
  if (plat) return plat === "windows";
  return /^[A-Za-z]:[\\/]/.test(home() || "");
}

function normSlashes(p) {
  if (typeof p !== "string") return "";
  return p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

function joinPath(...parts) {
  const joined = parts.map(normSlashes).filter(Boolean).join("/");
  return isWin() ? joined.replace(/\//g, "\\") : joined;
}

function parseHex(hex) {
  const h = hex.replace(/^#/, "");
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function toHexByte(n) {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
}

function lerpColor(hexA, hexB, t, alpha = 1) {
  const [r1, g1, b1] = parseHex(hexA);
  const [r2, g2, b2] = parseHex(hexB);
  const k = Math.max(0, Math.min(1, t));
  const r = r1 + (r2 - r1) * k;
  const g = g1 + (g2 - g1) * k;
  const b = b1 + (b2 - b1) * k;
  if (alpha >= 0.999) {
    return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
  }
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}${toHexByte(alpha * 255)}`;
}

function withAlpha(hex, alpha) {
  const [r, g, b] = parseHex(hex);
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}${toHexByte(alpha * 255)}`;
}

function finalizeSentenceJs(text) {
  let cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  cleaned = cleaned.replace(/^([^A-Za-z]*)([a-z])/, (_m, pre, ch) => pre + ch.toUpperCase());
  if (!/[.?!:;…]["')\]]*$/.test(cleaned)) {
    cleaned += ".";
  }
  return cleaned;
}

export default class VoiceStt extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();

    this.sourceTerminal = focused()?.terminal ?? null;
    this.sessionId = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    this.status = "loading";
    this.warm = false;
    this.lines = [];
    this.interim = "";
    this.text = "";
    this.error = null;
    this.closed = false;
    this.finishing = false;
    this.stopSent = false;
    this.watch = null;
    this.finishResolve = null;
    this.pulsePhase = 0;

    this.dataDir = joinPath(appHome(), "data", "voice-stt");
    this.statePath = joinPath(this.dataDir, "state.json");
    this.cmdPath = joinPath(this.dataDir, "cmd.json");
    this.daemonPath = joinPath(this.dataDir, "daemon.json");
    this.startDaemonPs1 = joinPath(appHome(), "mods", "voice-stt", "start-daemon.ps1");
    this.modelDir = joinPath(home(), ".models", "asr");

    if (checking()) return;

    // Smooth 20fps pulse animation while overlay is open.
    cx.timer.every(PULSE_TICK_MS, (tcx) => {
      if (this.closed) return;
      this.pulsePhase = (this.pulsePhase + 0.16) % (Math.PI * 200);
      tcx.notify();
    });

    this.startSession(cx);
  }

  async writeCommand(action) {
    const payload = JSON.stringify({
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      action,
      session: this.sessionId,
      ts: Date.now() / 1000,
    });
    for (let i = 0; i < 4; i += 1) {
      try {
        const prev = await readTextFile(this.cmdPath);
        await writeTextFile(this.cmdPath, payload, prev);
        return;
      } catch (_) {
        // Retry if concurrent write changed expected snapshot.
      }
    }
  }

  async isDaemonAlive() {
    try {
      const raw = await readTextFile(this.daemonPath);
      if (!raw) return false;
      const info = JSON.parse(raw);
      const ageSec = Date.now() / 1000 - Number(info?.ts || 0);
      return Number(info?.pid) > 0 && ageSec >= -2 && ageSec < 6;
    } catch (_) {
      return false;
    }
  }

  startSession(cx) {
    cx.spawn(async (cx) => {
      try {
        await writeTextFile(joinPath(this.dataDir, ".ready"), "1", null);
      } catch (_) {
        // Already exists.
      }
      if (this.closed) return;

      this.startWatcher(cx);

      const alive = await this.isDaemonAlive();
      if (alive) {
        this.warm = true;
        cx.notify();
      }

      // Send start command first so a warm daemon reacts in ~25ms, or a newly booted daemon picks it up right away.
      await this.writeCommand("start");

      if (!alive) {
        try {
          await exec("powershell.exe", [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
            this.startDaemonPs1,
            "-DataDir",
            this.dataDir,
            "-ModelDir",
            this.modelDir,
          ]);
        } catch (err) {
          if (!this.closed) {
            this.status = "error";
            this.error = `Failed to launch voice daemon: ${String(err?.message ?? err)}`;
            cx.notify();
          }
        }
      }
    });
  }

  startWatcher(cx) {
    cx.spawn(async (cx) => {
      while (!this.closed) {
        const w = watchFolder(this.dataDir);
        this.watch = w;
        const changed = await w;
        if (this.closed) break;
        if (changed && changed.length > 0) {
          await this.readState(cx);
        }
      }
    });
  }

  async readState(cx) {
    try {
      const raw = await readTextFile(this.statePath);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (!data || data.session !== this.sessionId) return;

      this.status = data.status || this.status;
      this.warm = Boolean(data.warm);
      this.lines = Array.isArray(data.lines) ? data.lines : [];
      this.interim = typeof data.interim === "string" ? data.interim : "";
      this.text = typeof data.text === "string" ? data.text : "";
      this.error = data.error || null;
      cx.notify();

      if ((this.status === "done" || this.status === "error") && this.finishResolve) {
        const r = this.finishResolve;
        this.finishResolve = null;
        r();
      }
    } catch (_) {
      // Transient partial write; ignore until next change.
    }
  }

  currentText() {
    if (this.text && this.text.trim()) {
      return finalizeSentenceJs(this.text.trim());
    }
    const parts = this.lines.map((s) => finalizeSentenceJs(s)).filter(Boolean);
    if (this.interim && this.interim.trim()) {
      const fin = finalizeSentenceJs(this.interim);
      if (fin && (!parts.length || parts[parts.length - 1] !== fin)) {
        parts.push(fin);
      }
    }
    return parts.join(" ").trim();
  }

  cancel() {
    if (this.closed) return;
    this.closed = true;
    this.stopSent = true;
    this.watch?.cancel();
    this.writeCommand("cancel");
    closeOverlay(props().overlay);
  }

  finish(cx) {
    if (this.closed || this.finishing) return;
    this.finishing = true;
    this.stopSent = true;
    this.status = "finalizing";
    cx.notify();

    cx.spawn(async (cx) => {
      await this.writeCommand("finish");

      if (this.status !== "done" && this.status !== "error") {
        await new Promise((resolve) => {
          this.finishResolve = resolve;
          cx.timer.after(2500, () => {
            if (this.finishResolve === resolve) {
              this.finishResolve = null;
              resolve();
            }
          });
        });
      }

      await this.readState(cx);
      if (this.closed) return;

      const finalText = this.currentText();
      this.closed = true;
      this.watch?.cancel();

      if (finalText) {
        cx.write_to_clipboard(finalText);
        closeOverlay(props().overlay);
        run("terminal.paste");
      } else {
        closeOverlay(props().overlay);
      }
    });
  }

  async close() {
    this.closed = true;
    this.watch?.cancel();
    if (!this.stopSent) {
      this.stopSent = true;
      await this.writeCommand("cancel");
    }
  }

  renderWaveBars(isListening, isLoading, barColor) {
    const offsets = [0.0, 0.9, 1.8, 2.7, 3.6];
    return h_flex()
      .items_center()
      .gap(2)
      .h(14)
      .children(
        offsets.map((off, idx) => {
          const s = 0.5 + 0.5 * Math.sin(this.pulsePhase * 1.45 + off);
          const height = isListening
            ? Math.round(4 + s * (idx === 2 ? 10 : idx === 1 || idx === 3 ? 8 : 6))
            : isLoading
              ? Math.round(3 + s * 5)
              : 4;
          return div()
            .w(2)
            .h(height)
            .rounded(1)
            .bg(barColor);
        }),
      );
  }

  render() {
    const isLoading = this.status === "loading";
    const isFinalizing = this.status === "finalizing" || this.finishing;
    const isError = this.status === "error";
    const isListening = !isLoading && !isFinalizing && !isError;

    // Smooth breathing wave 0..1
    const wave = 0.5 + 0.5 * Math.sin(this.pulsePhase);
    const colorShift = 0.5 + 0.5 * Math.sin(this.pulsePhase * 0.55);

    const accentColor = isError
      ? TN.red
      : isLoading || isFinalizing
        ? lerpColor(TN.teal, TN.cyan, colorShift)
        : lerpColor(TN.blue, TN.mauve, colorShift);

    const outerGlow = withAlpha(accentColor, isError ? 0.16 : 0.07 + 0.17 * wave);
    const midGlow = withAlpha(accentColor, isError ? 0.28 : 0.14 + 0.26 * wave);
    const borderColor = lerpColor(TN.surfaceBright, accentColor, isError ? 0.95 : 0.48 + 0.52 * wave);

    const badgeBg = isError
      ? TN.red
      : isLoading || isFinalizing
        ? TN.teal
        : lerpColor(TN.blue, TN.purple, colorShift);

    const statusLabel = isError
      ? "ERROR"
      : isLoading
        ? "LOADING"
        : isFinalizing
          ? "PASTING"
          : "LISTENING";

    const committed = this.lines.join(" ").trim();
    const interim = this.interim.trim();
    const hasText = Boolean(committed || interim);
    const caretColor = withAlpha(TN.cyan, 0.35 + 0.65 * wave);

    // Starship-inspired segmented header pills
    const leftPills = h_flex()
      .items_center()
      .gap(6)
      .child(
        h_flex()
          .items_center()
          .gap(7)
          .px(10)
          .py(4)
          .rounded(999)
          .bg(badgeBg)
          .child(this.renderWaveBars(isListening, isLoading || isFinalizing, TN.bgDark))
          .child(
            div()
              .font_semibold()
              .text_size(11)
              .text_color(TN.bgDark)
              .child(statusLabel),
          ),
      );

    const rightControls = h_flex()
      .items_center()
      .gap(8)
      .child(
        h_flex()
          .id("voice-stt-done")
          .items_center()
          .gap(5)
          .px(7)
          .py(3)
          .rounded(999)
          .bg(TN.surface)
          .cursor_pointer()
          .hover((s) => s.bg(TN.surfaceBright))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.finish(cx);
          })
          .child(
            div()
              .px(5)
              .py(1)
              .rounded(4)
              .bg(TN.teal)
              .text_size(10)
              .font_semibold()
              .text_color(TN.bgDark)
              .child("↵"),
          )
          .child(div().text_size(11).text_color(TN.fg).child("paste")),
      )
      .child(
        h_flex()
          .id("voice-stt-cancel")
          .items_center()
          .gap(5)
          .px(7)
          .py(3)
          .rounded(999)
          .bg(TN.surface)
          .cursor_pointer()
          .hover((s) => s.bg(TN.surfaceBright))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.cancel();
          })
          .child(
            div()
              .px(5)
              .py(1)
              .rounded(4)
              .bg(TN.surfaceBright)
              .text_size(10)
              .font_semibold()
              .text_color(TN.fg)
              .child("Esc"),
          )
          .child(div().text_size(11).text_color(TN.fgMuted).child("cancel")),
      );

    const header = h_flex()
      .items_center()
      .justify_between()
      .gap(10)
      .child(leftPills)
      .child(rightControls);

    const card = v_flex()
      .w_full()
      .max_h(400)
      .p(12)
      .gap(10)
      .rounded(13)
      .bg(TN.bgDark)
      .border_2()
      .border_color(borderColor)
      .child(header)
      .when(isError && Boolean(this.error), (el) =>
        el.child(
          div()
            .pt(8)
            .border_t_1()
            .border_color(TN.surfaceBright)
            .text_size(12)
            .text_color(TN.red)
            .child(this.error),
        ),
      )
      .when(!isError && hasText, (el) =>
        el.child(
          v_flex()
            .pt(8)
            .border_t_1()
            .border_color(TN.surface)
            .gap(4)
            .text_size(13)
            .when(Boolean(committed), (inner) =>
              inner.child(div().text_color(TN.fg).child(committed)),
            )
            .when(Boolean(interim), (inner) =>
              inner.child(
                h_flex()
                  .items_center()
                  .gap(3)
                  .child(div().flex_1().text_color(TN.mauve).child(interim))
                  .child(div().w(2).h(14).rounded(1).flex_none().bg(caretColor)),
              ),
            ),
        ),
      )
      .when(!isError && !hasText && isListening, (el) =>
        el.child(
          h_flex()
            .pt(6)
            .border_t_1()
            .border_color(TN.surface)
            .items_center()
            .gap(6)
            .child(div().size(6).rounded(3).bg(withAlpha(TN.blue, 0.4 + 0.6 * wave)))
            .child(
              div()
                .text_size(12)
                .text_color(TN.fgMuted)
                .child("Speak now"),
            ),
        ),
      );

    // 2-layer soft pulsing halo around the Tokyo Night card
    const pulsingFrame = div()
      .w_full()
      .p(3)
      .rounded(18)
      .bg(outerGlow)
      .child(
        div()
          .w_full()
          .p(2)
          .rounded(15)
          .bg(midGlow)
          .child(card),
      );

    return v_flex()
      .id("voice-stt")
      .track_focus(this.handle)
      .w_full()
      .items_start()
      .on_key_down((e, cx) => {
        const k = (e.key ?? "").toLowerCase();
        if (k === "enter" || k === "return") {
          cx.stop_propagation();
          this.finish(cx);
          return;
        }
        if (k === "escape") {
          cx.stop_propagation();
          this.cancel();
          return;
        }
      })
      .child(pulsingFrame);
  }
}
