import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex, TextView } from "gpui-base";
import { folderDisplay, formatUsageInt, isMediaFilePath, linkifyLocalFileMarkdown } from "./format.js";

function escapeHtml(raw) {
  const s = String(raw ?? "");
  if (!s) return " ";
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\n/g, "<br>");
}

function selectablePlainText(id, text, onSelectionChange) {
  let tv = TextView.html(id, escapeHtml(text))
    .selectable(true)
    .w_full()
    .min_w(0);
  if (typeof onSelectionChange === "function") {
    tv = tv.on_selection_change((sel, cx) => onSelectionChange(sel, cx));
  }
  return tv;
}

function waveformBarHeights(seed, count = 28) {
  const s = String(seed || "audio");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const bars = [];
  for (let i = 0; i < count; i++) {
    h ^= (i + 1) * 0x9e3779b1;
    h = Math.imul(h, 0x85ebca6b);
    const norm = ((h >>> 0) % 1000) / 1000;
    const envelope = 0.45 + 0.55 * Math.sin(((i + 0.5) / count) * Math.PI);
    bars.push(Math.max(4, Math.min(20, Math.round((4 + norm * 16) * envelope))));
  }
  return bars;
}

function renderMediaCard(row, t) {
  if (row.mediaKind === "image") {
    const metaParts = [row.dimsText, row.sizeText].filter(Boolean).join(" · ");
    return div()
      .w_full()
      .px(16)
      .py(3)
      .h(row.height)
      .cursor_pointer()
      .child(
        v_flex()
          .w(row.cardW)
          .h(row.cardH)
          .rounded(10)
          .border_1()
          .border_color(t.border)
          .bg(t.surface)
          .overflow_hidden()
          .child(
            div()
              .w_full()
              .h(row.imgH)
              .bg(t.chrome)
              .flex()
              .items_center()
              .justify_center()
              .overflow_hidden()
              .when(Boolean(row.previewPath), (el) =>
                el.child(image(row.previewPath).w(row.imgW).h(row.imgH).flex_none())
              )
              .when(!row.previewPath, (el) =>
                el.child(
                  v_flex()
                    .items_center()
                    .justify_center()
                    .gap(4)
                    .child(
                      div()
                        .px(7)
                        .h(20)
                        .flex()
                        .items_center()
                        .rounded(4)
                        .bg(t.raised)
                        .border_1()
                        .border_color(t.border)
                        .text_size(10)
                        .font_semibold()
                        .text_color(t.muted)
                        .child(row.extBadge || "IMG")
                    )
                    .child(div().text_size(10.5).text_color(t.dim).child("Preview unavailable"))
                )
              )
          )
          .child(
            h_flex()
              .w_full()
              .h(34)
              .px(10)
              .gap(6)
              .items_center()
              .bg(t.surface)
              .border_t_1()
              .border_color(t.border)
              .child(
                div()
                  .flex_none()
                  .px(5)
                  .h(16)
                  .flex()
                  .items_center()
                  .rounded(4)
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.border)
                  .text_size(9.5)
                  .font_semibold()
                  .text_color(t.muted)
                  .child(row.extBadge || "IMG")
              )
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(11.5)
                  .font_medium()
                  .text_color(t.foreground)
                  .child(row.name || "image")
              )
              .when(Boolean(metaParts), (el) =>
                el.child(div().flex_none().text_size(10).text_color(t.dim).child(metaParts))
              )
              .child(div().flex_none().text_size(10).text_color(t.accent).child("Click to open"))
          )
      );
  }

  if (row.mediaKind === "video") {
    return div()
      .w_full()
      .px(16)
      .py(3)
      .h(row.height)
      .cursor_pointer()
      .child(
        v_flex()
          .w(row.cardW)
          .h(row.cardH)
          .rounded(10)
          .border_1()
          .border_color(t.border)
          .bg("#0f1419")
          .overflow_hidden()
          .child(
            div()
              .w_full()
              .h(row.imgH)
              .relative()
              .bg("#0f1419")
              .overflow_hidden()
              .flex()
              .items_center()
              .justify_center()
              .when(Boolean(row.posterPath), (el) =>
                el.child(image(row.posterPath).w(row.imgW).h(row.imgH).flex_none())
              )
              .child(
                div()
                  .absolute()
                  .top(8)
                  .left(8)
                  .px(6)
                  .h(18)
                  .flex()
                  .items_center()
                  .rounded(4)
                  .bg("#000000a6")
                  .border_1()
                  .border_color("#ffffff24")
                  .text_size(9.5)
                  .font_semibold()
                  .text_color("#f1f5f9")
                  .child(row.extBadge || "VIDEO")
              )
              .when(Boolean(row.sizeText), (el) =>
                el.child(
                  div()
                    .absolute()
                    .top(8)
                    .right(8)
                    .px(6)
                    .h(18)
                    .flex()
                    .items_center()
                    .rounded(4)
                    .bg("#000000a6")
                    .text_size(9.5)
                    .text_color("#cbd5e1")
                    .child(row.sizeText)
                )
              )
              .child(
                div()
                  .size(48)
                  .rounded(24)
                  .bg("#00000099")
                  .border_1()
                  .border_color("#ffffff52")
                  .flex()
                  .items_center()
                  .justify_center()
                  .pl(2)
                  .text_size(18)
                  .text_color("#f8fafc")
                  .child("▶")
              )
          )
          .child(
            h_flex()
              .w_full()
              .h(36)
              .px(10)
              .gap(7)
              .items_center()
              .bg("#161d24")
              .border_t_1()
              .border_color("#ffffff18")
              .child(div().flex_none().size(6).rounded(3).bg(t.accent))
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(11.5)
                  .font_medium()
                  .text_color("#f1f5f9")
                  .child(row.name || "video")
              )
              .when(Boolean(row.sizeText), (el) =>
                el.child(div().flex_none().text_size(10).text_color("#94a3b8").child(row.sizeText))
              )
              .child(div().flex_none().text_size(10).text_color("#93c5fd").child("Click to play"))
          )
      );
  }

  // Audio card (WhatsApp-style compact bubble)
  const bars = waveformBarHeights(row.filePath || row.name, 28);
  const accentFg = t.accent_foreground || "#ffffff";
  return div()
    .w_full()
    .px(16)
    .py(3)
    .h(row.height)
    .cursor_pointer()
    .child(
      h_flex()
        .w(row.cardW)
        .h(row.cardH)
        .px(10)
        .gap(10)
        .items_center()
        .rounded(12)
        .border_1()
        .border_color(t.border)
        .bg(t.raised)
        .child(
          div()
            .flex_none()
            .size(36)
            .rounded(18)
            .bg(t.accent)
            .flex()
            .items_center()
            .justify_center()
            .pl(2)
            .text_size(13)
            .text_color(accentFg)
            .child("▶")
        )
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(5)
            .child(
              h_flex()
                .w_full()
                .h(22)
                .gap(2)
                .items_center()
                .children(
                  bars.map((barH, idx) =>
                    div()
                      .flex_none()
                      .w(3)
                      .h(barH)
                      .rounded(2)
                      .bg(idx < 9 ? t.accent + "cc" : t.dim + "66")
                  )
                )
            )
            .child(
              h_flex()
                .w_full()
                .gap(6)
                .items_center()
                .child(
                  div()
                    .flex_none()
                    .px(4)
                    .h(14)
                    .flex()
                    .items_center()
                    .rounded(3)
                    .bg(t.surface)
                    .border_1()
                    .border_color(t.border)
                    .text_size(9)
                    .font_semibold()
                    .text_color(t.muted)
                    .child(row.extBadge || "AUDIO")
                )
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(11)
                    .font_medium()
                    .text_color(t.foreground)
                    .child(row.name || "audio")
                )
                .when(Boolean(row.sizeText), (el) =>
                  el.child(div().flex_none().text_size(9.5).text_color(t.dim).child(row.sizeText))
                )
                .child(div().flex_none().text_size(9.5).text_color(t.accent).child("Click to play"))
            )
        )
    );
}

function statusTone(status, t) {
  if (status === "error") {
    return {
      bg: t.ansi1 + "18",
      border: t.ansi1 + "55",
      dot: t.ansi1,
      label: t.ansi1,
    };
  }
  if (status === "done") {
    return {
      bg: t.ansi2 + "10",
      border: t.ansi2 + "3a",
      dot: t.ansi2,
      label: t.ansi2,
    };
  }
  const runColor = t.working || t.ansi6 || t.accent;
  return {
    bg: runColor + "12",
    border: runColor + "4d",
    dot: runColor,
    label: runColor,
  };
}

function quotaRemainingColor(pct, t) {
  if (pct >= 80) return t.teal || t.ansi2;
  if (pct >= 50) return t.ansi2;
  if (pct >= 20) return t.ansi3;
  return t.ansi1;
}

function usageContextColor(pct, t) {
  if (pct >= 85) return t.ansi1;
  if (pct >= 65) return t.ansi3;
  return t.teal || t.ansi2;
}

function usageGroupAccent(name, t) {
  const s = String(name || "");
  if (/gemini/i.test(s)) return t.ansi4 || t.accent;
  if (/claude|gpt|3p/i.test(s)) return t.mauve || t.ansi5 || t.accent;
  return t.ansi6 || t.accent;
}

function renderUsageCard(row, t, monoFamily) {
  const usage = row.usage || { session: null, groups: [] };
  const badgeColor = t.ansi6 || t.accent;
  const agyColor = t.mauve || t.ansi5 || t.accent;
  const session = usage.session;
  const groups = Array.isArray(usage.groups) ? usage.groups : [];
  const subtitle = session ? "SESSION & QUOTA" : "QUOTA";

  return div()
    .w_full()
    .px(16)
    .py(4)
    .h(row.height)
    .child(
      v_flex()
        .w_full()
        .rounded(10)
        .border_1()
        .border_color(t.border)
        .bg(t.surface)
        .overflow_hidden()
        .child(
          h_flex()
            .flex_none()
            .w_full()
            .h(32)
            .px(12)
            .gap(8)
            .items_center()
            .bg(t.topbar || t.chrome)
            .border_b_1()
            .border_color(t.border)
            .child(
              div()
                .flex_none()
                .size(19)
                .flex()
                .items_center()
                .justify_center()
                .rounded(5)
                .bg(agyColor + "20")
                .border_1()
                .border_color(agyColor + "48")
                .child(svg("mods/unified-agent/assets/agy.svg").size(12).text_color(agyColor))
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(12.5)
                .font_semibold()
                .text_color(t.foreground)
                .child("Usage")
            )
            .child(
              div()
                .flex_none()
                .px(6)
                .h(17)
                .flex()
                .items_center()
                .rounded(4)
                .bg(badgeColor + "18")
                .border_1()
                .border_color(badgeColor + "40")
                .text_size(9.5)
                .font_semibold()
                .text_color(badgeColor)
                .child(subtitle)
            )
        )
        .child(
          v_flex()
            .w_full()
            .px(14)
            .py(10)
            .gap(10)
            .when(Boolean(session), (el) => {
              const ctxPct = Number.isFinite(session.contextPercent) ? session.contextPercent : 0;
              const ctxColor = usageContextColor(ctxPct, t);
              const ctxUsedText = Number.isFinite(session.contextUsed) ? formatUsageInt(session.contextUsed) : "—";
              const ctxLimitText = Number.isFinite(session.contextLimit) ? formatUsageInt(session.contextLimit) : "—";
              const ctxPctText = Number.isFinite(session.contextPercent) ? `${Math.round(session.contextPercent)}%` : "—";
              const totalText = Number.isFinite(session.totalTokens) ? formatUsageInt(session.totalTokens) : "—";
              return el.child(
                v_flex()
                  .w_full()
                  .pb(10)
                  .gap(6)
                  .border_b_1()
                  .border_color(t.border)
                  .child(
                    div()
                      .h(14)
                      .flex()
                      .items_center()
                      .text_size(10)
                      .font_semibold()
                      .text_color(t.ansi4 || t.accent)
                      .child("SESSION")
                  )
                  .child(
                    v_flex()
                      .w_full()
                      .h(30)
                      .gap(5)
                      .child(
                        h_flex()
                          .w_full()
                          .h(18)
                          .gap(8)
                          .items_center()
                          .child(
                            div()
                              .flex_1()
                              .min_w(0)
                              .text_size(11.5)
                              .text_color(t.muted)
                              .child("Context")
                          )
                          .child(
                            div()
                              .flex_none()
                              .font_family(monoFamily)
                              .text_size(11)
                              .text_color(t.dim)
                              .child(`${ctxUsedText} / ${ctxLimitText}`)
                          )
                          .child(
                            div()
                              .flex_none()
                              .px(5)
                              .h(16)
                              .flex()
                              .items_center()
                              .rounded(4)
                              .bg(ctxColor + "1c")
                              .text_size(10)
                              .font_semibold()
                              .text_color(ctxColor)
                              .child(ctxPctText)
                          )
                      )
                      .child(
                        div()
                          .w_full()
                          .h(6)
                          .rounded(3)
                          .bg(t.chrome)
                          .overflow_hidden()
                          .when(ctxPct > 0, (bar) =>
                            bar.child(
                              div()
                                .h_full()
                                .w(`${Math.max(1, Math.min(100, ctxPct))}%`)
                                .rounded(3)
                                .bg(ctxColor)
                            )
                          )
                      )
                  )
                  .child(
                    h_flex()
                      .w_full()
                      .h(18)
                      .items_center()
                      .child(
                        div()
                          .flex_1()
                          .text_size(11.5)
                          .text_color(t.muted)
                          .child("Total tokens")
                      )
                      .child(
                        div()
                          .flex_none()
                          .font_family(monoFamily)
                          .text_size(11.5)
                          .font_medium()
                          .text_color(t.foreground)
                          .child(totalText)
                      )
                  )
              );
            })
            .when(groups.length > 0, (el) =>
              el.child(
                v_flex()
                  .w_full()
                  .gap(8)
                  .child(
                    div()
                      .h(14)
                      .flex()
                      .items_center()
                      .text_size(10)
                      .font_semibold()
                      .text_color(agyColor)
                      .child("QUOTA")
                  )
                  .children(
                    groups.map((group) => {
                      const gColor = usageGroupAccent(group.name, t);
                      return v_flex()
                        .w_full()
                        .px(12)
                        .py(9)
                        .gap(8)
                        .rounded(7)
                        .bg(t.chrome)
                        .border_1()
                        .border_color(t.border)
                        .child(
                          h_flex()
                            .w_full()
                            .h(18)
                            .gap(7)
                            .items_center()
                            .child(div().flex_none().size(6).rounded(3).bg(gColor))
                            .child(
                              div()
                                .flex_1()
                                .min_w(0)
                                .truncate()
                                .text_size(12)
                                .font_semibold()
                                .text_color(t.foreground)
                                .child(group.name)
                            )
                        )
                        .children(
                          (group.buckets || []).map((bucket) => {
                            const pct = Math.max(0, Math.min(100, bucket.remainingPct));
                            const bColor = quotaRemainingColor(pct, t);
                            const pctLabel = `${Math.round(pct)}%`;
                            return v_flex()
                              .w_full()
                              .h(bucket.resetRaw ? 46 : 28)
                              .gap(4)
                              .child(
                                h_flex()
                                  .w_full()
                                  .h(18)
                                  .gap(8)
                                  .items_center()
                                  .child(
                                    div()
                                      .flex_1()
                                      .min_w(0)
                                      .truncate()
                                      .text_size(11.5)
                                      .text_color(t.muted)
                                      .child(bucket.label)
                                  )
                                  .child(
                                    div()
                                      .flex_none()
                                      .px(5)
                                      .h(16)
                                      .flex()
                                      .items_center()
                                      .rounded(4)
                                      .bg(bColor + "1e")
                                      .border_1()
                                      .border_color(bColor + "40")
                                      .font_family(monoFamily)
                                      .text_size(10)
                                      .font_semibold()
                                      .text_color(bColor)
                                      .child(pctLabel)
                                  )
                              )
                              .child(
                                div()
                                  .w_full()
                                  .h(6)
                                  .rounded(3)
                                  .bg(t.surface)
                                  .overflow_hidden()
                                  .when(pct > 0, (bar) =>
                                    bar.child(
                                      div()
                                        .h_full()
                                        .w(`${Math.max(1, Math.min(100, pct))}%`)
                                        .rounded(3)
                                        .bg(bColor)
                                    )
                                  )
                              )
                              .when(Boolean(bucket.resetRaw), (r) =>
                                r.child(
                                  h_flex()
                                    .w_full()
                                    .h(14)
                                    .gap(4)
                                    .items_center()
                                    .text_size(10)
                                    .text_color(t.dim)
                                    .child(div().flex_none().child("↻"))
                                    .child(
                                      div()
                                        .flex_1()
                                        .min_w(0)
                                        .truncate()
                                        .font_family(monoFamily)
                                        .child(`resets ${bucket.resetRaw}`)
                                    )
                                )
                              );
                          })
                        );
                    })
                  )
              )
            )
        )
    );
}

export function renderTimelineRow(row, t, opts = {}) {
  const fontSize = opts.fontSize || 13;
  const monoSize = opts.monoSize || 12;
  const monoFamily = opts.monoFamily || "FiraCode Nerd Font";
  const homeDir = opts.homeDir || "";
  const cwd = opts.cwd || "";
  const fileExistsCache = opts.fileExistsCache || null;
  const onRowClick = typeof opts.onRowClick === "function" ? opts.onRowClick : null;
  const onLinkClick = typeof opts.onLinkClick === "function" ? opts.onLinkClick : null;
  const onSelectionChange = typeof opts.onSelectionChange === "function" ? opts.onSelectionChange : null;
  const inlineFileLinks = Boolean(opts.inlineFileLinks);

  const attachRowClick = (el) =>
    onRowClick ? el.on_click((_e, cx) => onRowClick(row.key, cx)) : el;

  switch (row.kind) {
    case "spacer":
      return div().h(row.height).w_full();

    case "user": {
      const delivery = row.item?.delivery;
      const userAccent =
        delivery === "steer"
          ? t.ansi3
          : delivery === "followUp"
            ? t.ansi6
            : t.ansi4 || t.accent;
      const userBg =
        delivery === "steer"
          ? t.ansi3 + "14"
          : delivery === "followUp"
            ? t.ansi6 + "14"
            : t.surface;
      return div()
        .w_full()
        .min_w(0)
        .pl(16)
        .pr(22)
        .py(3)
        .child(
          v_flex()
            .w_full()
            .min_w(0)
            .px(12)
            .py(8)
            .gap(4)
            .rounded(7)
            .bg(userBg)
            .border_l_2()
            .border_color(userAccent)
            .when(Boolean(delivery && delivery !== "prompt"), (el) =>
              el.child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .child(
                    div()
                      .px(5)
                      .h(16)
                      .flex()
                      .items_center()
                      .rounded(4)
                      .bg(delivery === "steer" ? t.ansi3 + "24" : t.ansi6 + "24")
                      .text_size(9.5)
                      .font_semibold()
                      .text_color(delivery === "steer" ? t.ansi3 : t.ansi6)
                      .child(delivery === "steer" ? "STEER" : "FOLLOW-UP")
                  )
              )
            )
            .child(
              div()
                .w_full()
                .min_w(0)
                .font_family(monoFamily)
                .text_size(fontSize)
                .text_color(t.foreground)
                .child(selectablePlainText(`${row.key}:u`, row.item?.text || "", onSelectionChange))
            )
        );
    }

    case "skill-hdr": {
      const skillColor = t.cyan || t.ansi6 || t.accent;
      return attachRowClick(
        div()
          .id(`row-${row.key}`)
          .w_full()
          .min_w(0)
          .pl(16)
          .pr(22)
          .min_h(row.height)
          .flex()
          .items_center()
          .cursor_pointer()
          .child(
            h_flex()
              .w_full()
              .min_w(0)
              .min_h(24)
              .px(10)
              .py(3)
              .gap(7)
              .items_center()
              .rounded(6)
              .bg(skillColor + "12")
              .border_l_2()
              .border_color(skillColor + "88")
              .text_size(11.5)
              .child(div().flex_none().w(10).text_size(10.5).text_color(skillColor).child(row.expanded ? "▾" : "▸"))
              .child(
                div()
                  .flex_none()
                  .px(5)
                  .h(16)
                  .flex()
                  .items_center()
                  .rounded(4)
                  .bg(skillColor + "20")
                  .text_size(9.5)
                  .font_semibold()
                  .text_color(skillColor)
                  .child("skill")
              )
              .child(
                div()
                  .flex_none()
                  .font_semibold()
                  .text_color(t.foreground)
                  .child(row.name || "")
              )
              .when(Boolean(row.locationDisplay), (el) =>
                el.child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .font_family(monoFamily)
                    .text_size(11)
                    .text_color(t.dim)
                    .child(row.locationDisplay)
                )
              )
              .when(!row.locationDisplay, (el) => el.child(div().flex_1()))
          )
      );
    }

    case "cot-hdr": {
      const cotColor = t.purple || t.ansi5 || t.accent;
      return attachRowClick(
        div()
          .id(`row-${row.key}`)
          .w_full()
          .min_w(0)
          .pl(16)
          .pr(22)
          .h(row.height)
          .flex()
          .items_center()
          .cursor_pointer()
          .child(
            h_flex()
              .w_full()
              .min_w(0)
              .h(22)
              .px(10)
              .gap(6)
              .items_center()
              .rounded_t(5)
              .when(row.collapsed, (el) => el.rounded_b(5))
              .bg(cotColor + "10")
              .border_l_2()
              .border_color(cotColor + (row.streaming ? "cc" : "77"))
              .text_size(11.5)
              .text_color(t.dim)
              .child(div().flex_none().w(10).text_color(cotColor).child(row.collapsed ? "▸" : "▾"))
              .child(
                div()
                  .flex_none()
                  .italic()
                  .font_medium()
                  .text_color(cotColor)
                  .when(Boolean(row.streaming), (el) =>
                    el.loop("opacity", { from: 0.45, to: 1, period: 1400, easing: "ease-in-out" })
                  )
                  .child(row.streaming ? "Thinking…" : "Thinking")
              )
              .when(row.collapsed && Boolean(row.preview), (el) =>
                el.child(div().flex_1().min_w(0).truncate().italic().text_color(t.dim).child(row.preview))
              )
              .when(!row.collapsed, (el) => el.child(div().flex_1()))
              .child(div().flex_none().text_size(10).text_color(t.fgMuted || t.dim).child("Ctrl+T"))
          )
      );
    }

    case "cot-line": {
      const cotColor = t.purple || t.ansi5 || t.accent;
      return div()
        .w_full()
        .min_w(0)
        .pl(16)
        .pr(22)
        .child(
          div()
            .w_full()
            .min_w(0)
            .pl(12)
            .pr(10)
            .py(1)
            .when(row.isLast, (el) => el.pb(6))
            .bg(cotColor + "08")
            .border_l_2()
            .border_color(cotColor + "55")
            .font_family(monoFamily)
            .italic()
            .text_size(fontSize - 1)
            .text_color(t.dim)
            .child(selectablePlainText(`${row.key}:c`, row.text || " ", onSelectionChange))
        );
    }

    case "md": {
      const mdContent = inlineFileLinks
        ? linkifyLocalFileMarkdown(row.rawText || row.text, fileExistsCache, { cwd, homeDir })
        : row.text;
      let tv = TextView.markdown(row.key, mdContent)
        .selectable(true)
        .raw_html(false)
        .w_full()
        .min_w(0);
      if (onSelectionChange) {
        tv = tv.on_selection_change((sel, cx) => onSelectionChange(sel, cx));
      }
      if (onLinkClick) {
        tv = tv.on_link_click((url, cx) => onLinkClick(url, cx));
      }
      return div()
        .w_full()
        .min_w(0)
        .pl(16)
        .pr(22)
        .py(2)
        .font_family(monoFamily)
        .text_size(fontSize)
        .text_color(t.foreground)
        .child(tv);
    }

    case "code-hdr": {
      return attachRowClick(
        div()
          .id(`row-${row.key}`)
          .w_full()
          .min_w(0)
          .pl(16)
          .pr(22)
          .h(row.height)
          .flex()
          .items_center()
          .cursor_pointer()
          .child(
            h_flex()
              .w_full()
              .min_w(0)
              .h(26)
              .px(10)
              .gap(8)
              .items_center()
              .rounded_t(6)
              .bg(t.surface)
              .border_t_1()
              .border_x_1()
              .border_color(t.border)
              .text_size(11)
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .font_family(monoFamily)
                  .text_color(t.ansi6 || t.dim)
                  .child(row.lang || "text")
              )
              .child(
                div()
                  .flex_none()
                  .px(7)
                  .h(18)
                  .flex()
                  .items_center()
                  .rounded(4)
                  .bg(row.copied ? t.ansi2 + "28" : t.raised)
                  .border_1()
                  .border_color(row.copied ? t.ansi2 + "55" : t.border)
                  .text_size(10)
                  .font_medium()
                  .text_color(row.copied ? t.ansi2 : t.muted)
                  .child(row.copied ? "Copied" : "Copy")
              )
          )
      );
    }

    case "code-line": {
      return div()
        .w_full()
        .min_w(0)
        .pl(16)
        .pr(22)
        .child(
          div()
            .w_full()
            .min_w(0)
            .px(12)
            .py(0.5)
            .when(row.isFirst, (el) => el.pt(7))
            .when(row.isLast, (el) => el.pb(8).rounded_b(6).border_b_1())
            .border_x_1()
            .border_color(t.border)
            .bg(t.chrome)
            .font_family(monoFamily)
            .text_size(monoSize)
            .text_color(row.dim ? t.dim : t.foreground)
            .child(selectablePlainText(`${row.key}:cl`, row.text || " ", onSelectionChange))
        );
    }

    case "file-link": {
      if (inlineFileLinks) return null;
      const link = row.link;
      return attachRowClick(
        div()
          .id(`row-${row.key}`)
          .w_full()
          .min_w(0)
          .pl(16)
          .pr(22)
          .py(1)
          .when(row.isLast, (el) => el.pb(5))
          .h(row.height)
          .flex()
          .items_center()
          .cursor_pointer()
          .child(
            h_flex()
              .max_w_full()
              .h(20)
              .px(8)
              .gap(5)
              .items_center()
              .rounded(10)
              .bg(t.accent + "14")
              .border_1()
              .border_color(t.accent + "33")
              .text_size(11)
              .child(div().flex_none().text_size(10).text_color(t.accent).child("↗"))
              .child(div().min_w(0).truncate().font_medium().text_color(t.accent).child(link.label))
          )
      );
    }

    case "file-strip": {
      if (inlineFileLinks) return null;
      const links = Array.isArray(row.links) ? row.links : [];
      return attachRowClick(
        div()
          .id(`row-${row.key}`)
          .w_full()
          .min_w(0)
          .pl(16)
          .pr(22)
          .py(3)
          .h(row.height)
          .overflow_hidden()
          .flex()
          .items_center()
          .cursor_pointer()
          .child(
            h_flex()
              .w_full()
              .flex_wrap()
              .gap(4)
              .items_center()
              .child(
                div()
                  .flex_none()
                  .w(12)
                  .text_size(10)
                  .text_color(t.dim)
                  .child(row.expanded ? "▾" : "▸")
              )
              .children(
                links.map((link) =>
                  h_flex()
                    .max_w_full()
                    .h(20)
                    .px(7)
                    .items_center()
                    .rounded(10)
                    .bg(row.expanded ? t.raised : t.accent + "14")
                    .border_1()
                    .border_color(row.expanded ? t.border : t.accent + "33")
                    .text_size(11)
                    .child(
                      div()
                        .min_w(0)
                        .truncate()
                        .font_medium()
                        .text_color(row.expanded ? t.muted : t.accent)
                        .child(link.label)
                    )
                )
              )
          )
      );
    }

    case "tool-hdr": {
      const tone = statusTone(row.status, t);
      return attachRowClick(
        div()
          .id(`row-${row.key}`)
          .w_full()
          .min_w(0)
          .pl(16)
          .pr(22)
          .min_h(row.height)
          .flex()
          .items_center()
          .cursor_pointer()
          .child(
            h_flex()
              .w_full()
              .min_w(0)
              .min_h(28)
              .px(10)
              .py(5)
              .gap(7)
              .items_start()
              .rounded_t(6)
              .when(row.isLast, (el) => el.rounded_b(6).border_b_1())
              .bg(tone.bg)
              .border_t_1()
              .border_x_1()
              .border_color(tone.border)
              .text_size(12)
              .child(div().flex_none().w(10).pt(2).text_size(10.5).text_color(t.dim).child(row.expanded ? "▾" : "▸"))
              .when(row.status === "running", (el) =>
                el.child(
                  div()
                    .flex_none()
                    .pt(3)
                    .child(
                      svg("mods/workspace-chrome/spinner.svg")
                        .size(11)
                        .flex_none()
                        .text_color(tone.dot)
                        .spin(900)
                    )
                )
              )
              .when(row.status !== "running", (el) =>
                el.child(
                  div()
                    .flex_none()
                    .pt(6)
                    .child(div().size(6).rounded(3).bg(tone.dot))
                )
              )
              .child(
                div()
                  .flex_none()
                  .font_semibold()
                  .text_color(row.status === "error" ? tone.label : row.status === "running" ? tone.label : t.foreground)
                  .child(row.toolName)
              )
              .when(Boolean(row.summary), (el) =>
                el.child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .font_family(monoFamily)
                    .text_size(11.5)
                    .text_color(t.muted)
                    .when(!row.expanded, (s) => s.overflow_hidden().whitespace_nowrap().text_ellipsis())
                    .child(selectablePlainText(`${row.key}:sum`, row.summary, onSelectionChange))
                )
              )
              .when(!row.summary, (el) => el.child(div().flex_1()))
              .when(Number.isInteger(row.exitCode) && row.exitCode !== 0, (el) =>
                el.child(
                  div()
                    .flex_none()
                    .pt(1)
                    .px(5)
                    .h(16)
                    .flex()
                    .items_center()
                    .rounded(4)
                    .bg(t.ansi1 + "28")
                    .text_size(10)
                    .font_semibold()
                    .text_color(t.ansi1)
                    .child(`exit ${row.exitCode}`)
                )
              )
              .when(Boolean(row.durationText), (el) =>
                el.child(
                  div()
                    .flex_none()
                    .pt(1)
                    .text_size(10.5)
                    .text_color(t.dim)
                    .child(row.durationText)
                )
              )
          )
      );
    }

    case "tool-file": {
      const tone = statusTone(row.status, t);
      return attachRowClick(
        div()
          .id(`row-${row.key}`)
          .w_full()
          .min_w(0)
          .pl(16)
          .pr(22)
          .h(row.height)
          .cursor_pointer()
          .child(
            h_flex()
              .w_full()
              .min_w(0)
              .h_full()
              .px(10)
              .gap(6)
              .items_center()
              .when(row.isLast, (el) => el.rounded_b(6).border_b_1())
              .bg(tone.bg)
              .border_x_1()
              .border_color(tone.border)
              .text_size(11)
              .child(div().flex_none().text_color(t.accent).child("↗"))
              .child(div().flex_1().min_w(0).truncate().font_family(monoFamily).text_color(t.accent).child(folderDisplay(row.filePath, homeDir)))
              .child(
                div()
                  .flex_none()
                  .text_size(10)
                  .text_color(t.dim)
                  .child(isMediaFilePath(row.filePath) ? "open externally" : "open in nvim")
              )
          )
      );
    }

    case "tool-diff": {
      const tone = statusTone(row.status, t);
      const d = row.diff || { kind: " ", num: "", text: "" };
      const isAdd = d.kind === "+";
      const isDel = d.kind === "-";
      const isHunk = d.kind === "@";
      const rowBg = isAdd ? t.ansi2 + "1f" : isDel ? t.ansi1 + "22" : isHunk ? t.surface : tone.bg;
      const textColor = isAdd ? t.ansi2 : isDel ? t.ansi1 : isHunk ? t.ansi6 || t.accent : t.muted;
      const marker = isAdd ? "+" : isDel ? "-" : isHunk ? " " : " ";
      return div()
        .w_full()
        .min_w(0)
        .pl(16)
        .pr(22)
        .child(
          h_flex()
            .w_full()
            .min_w(0)
            .px(8)
            .py(1)
            .gap(6)
            .items_start()
            .when(row.isLast, (el) => el.rounded_b(6).border_b_1())
            .bg(rowBg)
            .border_x_1()
            .border_color(tone.border)
            .font_family(monoFamily)
            .text_size(monoSize - 0.5)
            .child(div().w(34).flex_none().text_right().text_color(t.fgMuted || t.dim).child(d.num || ""))
            .child(div().w(10).flex_none().font_semibold().text_color(textColor).child(marker))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .text_color(isHunk ? t.ansi6 || t.accent : isAdd || isDel ? t.foreground : t.muted)
                .child(selectablePlainText(`${row.key}:td`, d.text || " ", onSelectionChange))
            )
        );
    }

    case "tool-out": {
      const tone = statusTone(row.status, t);
      return div()
        .w_full()
        .min_w(0)
        .pl(16)
        .pr(22)
        .child(
          div()
            .w_full()
            .min_w(0)
            .px(12)
            .py(2)
            .when(row.isFirst, (el) => el.pt(5))
            .when(row.isLast, (el) => el.pb(5).rounded_b(6).border_b_1())
            .bg(tone.bg)
            .border_x_1()
            .border_color(tone.border)
            .font_family(monoFamily)
            .text_size(monoSize - 0.5)
            .text_color(row.status === "error" ? t.ansi1 : t.muted)
            .child(selectablePlainText(`${row.key}:to`, row.text || " ", onSelectionChange))
        );
    }

    case "tool-more": {
      const tone = statusTone(row.status, t);
      return attachRowClick(
        div()
          .id(`row-${row.key}`)
          .w_full()
          .min_w(0)
          .pl(16)
          .pr(22)
          .h(row.height)
          .cursor_pointer()
          .child(
            div()
              .w_full()
              .h_full()
              .px(12)
              .flex()
              .items_center()
              .when(row.isLast, (el) => el.rounded_b(6).border_b_1())
              .bg(tone.bg)
              .border_x_1()
              .border_color(tone.border)
              .text_size(10.5)
              .italic()
              .text_color(t.dim)
              .child(row.text)
          )
      );
    }

    case "media-card":
      return attachRowClick(div().id(`row-${row.key}`).w_full().min_w(0).child(renderMediaCard(row, t)));

    case "usage-card":
      return renderUsageCard(row, t, monoFamily);

    case "notice": {
      const color = row.level === "warning" ? t.ansi3 : row.level === "error" ? t.ansi1 : t.muted;
      return div()
        .w_full()
        .min_w(0)
        .pl(16)
        .pr(22)
        .py(2)
        .child(
          div()
            .w_full()
            .min_w(0)
            .px(10)
            .py(4)
            .rounded(5)
            .bg(color + "14")
            .border_1()
            .border_color(color + "33")
            .font_family(monoFamily)
            .text_size(11.5)
            .text_color(color)
            .child(selectablePlainText(`${row.key}:nt`, row.text || "", onSelectionChange))
        );
    }

    case "error": {
      return div()
        .w_full()
        .min_w(0)
        .pl(16)
        .pr(22)
        .py(2)
        .child(
          div()
            .w_full()
            .min_w(0)
            .px(10)
            .py(5)
            .rounded(6)
            .bg(t.ansi1 + "1a")
            .border_1()
            .border_color(t.ansi1 + "4d")
            .font_family(monoFamily)
            .text_size(12)
            .text_color(t.ansi1)
            .child(selectablePlainText(`${row.key}:er`, row.text || "", onSelectionChange))
        );
    }

    default:
      return div().h(row.height);
  }
}
