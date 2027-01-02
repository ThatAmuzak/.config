import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { home } from "herdr";
import {
  buildGitStatusTokens,
  folderDisplay,
  formatCacheHit,
  formatCost,
  formatModelLabel,
  formatTokens,
  formatTps,
  harnessAccentColor,
  harnessDisplayName,
  harnessIconPath,
} from "./format.js";
import { activeFallbackCwd } from "./protocol.js";

export function renderStartupContextSummary(view, t) {
  const meta = view.timeline.meta;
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
      if (sk?.name) addSkill(sk.name, sk.source);
    }
  }
  if (Array.isArray(meta.commands) && meta.commands.length > 0) {
    const harness = String(meta.harness || view.viewProps.harness || "").trim().toLowerCase();
    const isAcpHarness =
      harness === "agy" || harness === "opencode" || harness === "codex" || harness === "claude";
    for (const c of meta.commands) {
      if (c?.name && (c.source === "skill" || (isAcpHarness && c.source === "native"))) {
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

export function renderTopBar(view, t, monoFamily, hasPaneHeader) {
  const meta = view.timeline.meta;
  const rawHarness = String(meta.harness || view.viewProps.harness || "agent").toLowerCase();
  const hIcon = harnessIconPath(rawHarness);
  const hLabel = harnessDisplayName(rawHarness);
  const hColor = harnessAccentColor(rawHarness, t);
  const streaming = Boolean(meta.streaming) && view.connState === "connected";
  const isReconnecting = view.connState === "disconnected" && view.connReconnecting;
  const isActive =
    streaming ||
    (view.connState === "connected" && (meta.status === "working" || meta.status === "starting")) ||
    view.connState === "connecting" ||
    isReconnecting;
  const retrySec =
    view.connNextRetryMs && view.connNextRetryMs > 0
      ? `${Math.max(1, Math.round(view.connNextRetryMs / 1000))}s`
      : "";
  const isReloading = view.connState !== "connected" && view.connPhase === "reloading";
  const statusLabel = isReloading
    ? "reloading daemon…"
    : view.connState === "connecting"
      ? "connecting"
      : isReconnecting
        ? `reconnecting${view.connAttempt ? ` (#${view.connAttempt})` : ""}${retrySec ? ` · ${retrySec}` : ""}`
        : view.connState === "disconnected"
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
    view.connState !== "connected"
      ? view.connState === "connecting" || isReloading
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
    !hasPaneHeader && view.gitBranch && view.gitStatus
      ? buildGitStatusTokens(view.gitStatus, t)
      : [];
  const cotExpanded = !view.cotDefaultCollapsed;
  const toolsExpanded = view.toolsDefaultExpanded;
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
                ic.child(image(hIcon).size(15).rounded(4).flex_none())
              )
              .when(!hIcon, (ic) => ic.child(div().size(7).rounded(4).bg(hColor)))
              .child(div().text_size(11.5).font_semibold().text_color(hColor).child(hLabel))
              .child(div().text_size(10).text_color(t.fgMuted || t.dim).child("·"))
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
                      .text_color(
                        isActive || meta.status === "blocked" || meta.status === "error"
                          ? statusColor
                          : t.dim
                      )
                      .child(statusLabel)
                  )
              )
          )
        )
        .when(hasPaneHeader && view.connState !== "connected", (el) =>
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
              .child(div().text_size(10.5).font_medium().text_color(statusColor).child(statusLabel))
              .when(view.connState === "disconnected", (btn) =>
                btn.child(
                  div()
                    .id("kelpie-topbar-retry")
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
                      view.client?.retryNow?.(cx);
                    })
                    .child("Retry")
                )
              )
          )
        )
        .when(hasPaneHeader && modelLabel !== "—", (el) =>
          el.child(div().max_w(260).truncate().text_size(10.5).text_color(t.dim).child(modelLabel))
        )
        .child(div().flex_1())
        .when(!hasPaneHeader && Boolean(view.gitBranch), (el) =>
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
                  .child(view.gitBranch)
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
            .id("kelpie-topbar-cot")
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
              view.toggleAllCot(cx);
            })
            .child("CoT")
        )
        .child(
          div()
            .id("kelpie-topbar-tools")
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
              view.toggleAllTools(cx);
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

export function renderEmptyState(view, t) {
  const meta = view.timeline.meta;
  const rawHarness = String(meta.harness || view.viewProps.harness || "agent").toLowerCase();
  const hIcon = harnessIconPath(rawHarness);
  const hLabel = harnessDisplayName(rawHarness);
  const hColor = harnessAccentColor(rawHarness, t);
  const cwd = meta.cwd || view.viewProps.cwd || activeFallbackCwd();
  const isBusy = view.connState === "connecting" || meta.status === "starting";
  const stateText =
    view.connState === "connecting"
      ? "Connecting to agent daemon…"
      : view.connState === "disconnected" && view.connReconnecting
        ? `Disconnected — reconnecting${view.connAttempt ? ` (attempt ${view.connAttempt})` : ""}…`
        : view.connState === "disconnected"
          ? `Disconnected${view.connError ? `: ${view.connError}` : ""}`
          : meta.status === "starting"
            ? `Starting ${hLabel} session…`
            : "Ready";
  const startupSummary = renderStartupContextSummary(view, t);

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
        .rounded(11)
        .when(Boolean(hIcon), (el) =>
          el.child(
            image(hIcon)
              .size(44)
              .rounded(11)
              .flex_none()
              .when(isBusy, (ic) =>
                ic.loop("opacity", { from: 0.45, to: 1, period: 1400, easing: "ease-in-out" })
              )
          )
        )
        .when(!hIcon, (el) =>
          el.child(div().text_size(12).font_semibold().text_color(hColor).child(hLabel))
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
            .bg(view.connState === "disconnected" ? t.ansi1 : isBusy ? t.working : t.teal || t.ansi2)
            .when(isBusy, (el) =>
              el.loop("opacity", { from: 0.35, to: 1, period: 1300, easing: "ease-in-out" })
            )
        )
        .child(div().text_size(13.5).font_medium().text_color(t.foreground).child(stateText))
    )
    .child(div().text_size(11.5).text_color(t.dim).child(folderDisplay(cwd, home())))
    .when(Boolean(startupSummary), (el) => el.child(startupSummary));
}

export function renderQueueStrip(view, t) {
  const q = view.timeline.meta.queue || { steering: [], followUp: [] };
  const steering = Array.isArray(q.steering) ? q.steering : [];
  const followUp = Array.isArray(q.followUp) ? q.followUp : [];
  if (!steering.length && !followUp.length) return null;

  const toPreview = (entry) => {
    const raw = typeof entry === "string" ? entry : (entry?.text ?? "");
    return String(raw).replace(/\s+/g, " ").trim() || "(empty)";
  };

  const items = [];
  for (const s of steering) items.push({ badge: "STEER", color: t.ansi3, text: toPreview(s) });
  for (const f of followUp) items.push({ badge: "FOLLOW-UP", color: t.ansi6, text: toPreview(f) });

  const shown = items.slice(0, 4);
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
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(it.text))
      )
    )
    .when(hidden > 0, (el) =>
      el.child(div().px(4).text_size(10.5).text_color(t.dim).child(`+${hidden} more queued`))
    );
}

export function renderAttachmentStrip(view, t, monoFamily) {
  if (!Array.isArray(view.pendingAttachments) || view.pendingAttachments.length === 0) {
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
      view.pendingAttachments.map((att, idx) => {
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
          .id(`kelpie-att-${idx}`)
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
              .id(`kelpie-att-rm-${idx}`)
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
                view.pendingAttachments.splice(idx, 1);
                cx.notify();
              })
              .child("×")
          );
      })
    );
}

export function renderTelemetryBar(view, t) {
  const meta = view.timeline.meta;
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
    ctxPct === null ? t.dim : ctxPct >= 85 ? t.ansi1 : ctxPct >= 65 ? t.ansi3 : t.teal || t.ansi2;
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
    view.connState === "connecting";
  const statusDotColor =
    view.connState !== "connected"
      ? view.connState === "connecting"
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
            .id("kelpie-model-pill")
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
              view.pickers.openModelSwitchPicker(cx);
            })
            .child(modelLabel)
        )
        .when(Boolean(effort), (el) =>
          el.child(
            div()
              .id("kelpie-effort-pill")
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
                view.session.cycleThinkingEffort(cx);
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
        .when(Boolean(ctxRatioText), (el) => el.child(div().text_color(t.muted).child(ctxRatioText)))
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
