import { div, image } from "gpui-kit";
import { h_flex, v_flex, Input, Textarea } from "gpui-base";
import {
  computeQuotaPace,
  formatCacheHit,
  formatCost,
  formatQuotaReset,
  formatTokens,
  formatUsageInt,
  harnessAccentColor,
} from "./format.js";
import {
  formatContextWindowShort,
  formatRelativeAge,
  splitRelPath,
} from "./pickers.js";

const MAX_VISIBLE_PICKER_ROWS = 8;

function extractElicitationOptions(req) {
  if (Array.isArray(req?.options) && req.options.length > 0) {
    return req.options.map((o, i) => {
      if (typeof o === "string") return { key: String(i + 1), label: o, value: o, kind: "" };
      return {
        key: String(i + 1),
        label: o.label || o.name || o.title || o.value || o.id || `Option ${i + 1}`,
        value: o.value ?? o.optionId ?? o.id ?? o.label ?? o.name ?? "",
        optionId: o.optionId || o.id || undefined,
        kind: o.kind || "",
      };
    });
  }
  const props = req?.requestedSchema?.properties;
  if (props && typeof props === "object") {
    const keys = Object.keys(props);
    if (keys.length === 1) {
      const prop = props[keys[0]];
      if (Array.isArray(prop?.enum) && prop.enum.length > 0) {
        return prop.enum.map((v, i) => ({
          key: String(i + 1),
          label: String(v),
          value: String(v),
          fieldName: keys[0],
          kind: "",
        }));
      }
    }
  }
  return [];
}

export function normalizeApprovalMode(req) {
  if (!req) return "choice";
  if (req.method === "input") return "input";
  if (req.method === "editor") return "editor";
  if (req.method === "elicitation") {
    return extractElicitationOptions(req).length > 0 ? "choice" : "input";
  }
  return "choice";
}

export function normalizeApprovalOptions(req) {
  if (!req) return [];
  if (req.method === "confirm") {
    return [
      { key: "1", label: "Allow", confirmed: true, kind: "allow" },
      { key: "2", label: "Deny", confirmed: false, kind: "reject" },
    ];
  }
  if (req.method === "request_permission") {
    const raw = Array.isArray(req.options) ? req.options : [];
    if (raw.length === 0) {
      return [
        { key: "1", label: "Allow", confirmed: true, kind: "allow" },
        { key: "2", label: "Deny", confirmed: false, kind: "reject" },
      ];
    }
    return raw.map((o, i) => ({
      key: String(i + 1),
      label: o.label || o.name || o.optionId || `Option ${i + 1}`,
      optionId: o.optionId || o.id || "",
      value: o.optionId || o.id || o.label || "",
      kind: o.kind || "",
    }));
  }
  if (req.method === "select") {
    const raw = Array.isArray(req.options) ? req.options : [];
    return raw.map((o, i) => {
      if (typeof o === "string") return { key: String(i + 1), label: o, value: o, kind: "" };
      return {
        key: String(i + 1),
        label: o.label || o.name || o.value || `Option ${i + 1}`,
        value: o.value ?? o.label ?? o.name ?? "",
        kind: o.kind || "",
      };
    });
  }
  if (req.method === "elicitation") {
    return extractElicitationOptions(req);
  }
  return [];
}

function kindBadgeLabel(req) {
  switch (req?.method) {
    case "request_permission":
      return "PERMISSION";
    case "confirm":
      return "CONFIRM";
    case "select":
      return "SELECT";
    case "input":
      return "INPUT";
    case "editor":
      return "EDITOR";
    case "elicitation":
      return "QUESTION";
    default:
      return "ACTION";
  }
}

function optionTone(kind, selected, t) {
  const isAllow = typeof kind === "string" && kind.startsWith("allow");
  const isReject = typeof kind === "string" && kind.startsWith("reject");
  if (selected) {
    if (isAllow) return { bg: t.ansi2 + "28", border: t.ansi2 + "88", fg: t.ansi2 };
    if (isReject) return { bg: t.ansi1 + "28", border: t.ansi1 + "88", fg: t.ansi1 };
    return { bg: t.accent + "24", border: t.accent + "88", fg: t.accent };
  }
  if (isAllow) return { bg: t.ansi2 + "10", border: t.ansi2 + "33", fg: t.foreground };
  if (isReject) return { bg: t.ansi1 + "10", border: t.ansi1 + "33", fg: t.foreground };
  return { bg: t.surface, border: t.border, fg: t.foreground };
}

export function renderApprovalCard(req, t, opts = {}) {
  if (!req) return null;
  const {
    pendingCount = 1,
    selectedIndex = 0,
    approvalInput,
    approvalEditor,
    fontSize = 13,
    monoFamily = "FiraCode Nerd Font",
    onSelectOption,
    onSubmitText,
    onCancel,
    onFocusCard,
  } = opts;

  const mode = normalizeApprovalMode(req);
  const options = mode === "choice" ? normalizeApprovalOptions(req) : [];
  const badge = kindBadgeLabel(req);
  const badgeColor = req.method === "request_permission" || req.method === "confirm" ? t.ansi3 : t.accent;
  const title = req.title || (mode === "choice" ? "Approval required" : "Input requested");
  const message = req.message ? String(req.message).trim() : "";

  return div()
    .flex_none()
    .px(16)
    .pt(6)
    .child(
      v_flex()
        .id("kelpie-approval-card")
        .w_full()
        .p(10)
        .gap(8)
        .rounded(9)
        .bg(t.popover)
        .border_1()
        .border_color(badgeColor + "77")
        .on_mouse_down("left", (_e, cx) => {
          cx.stop_propagation();
          onFocusCard?.(cx);
        })
        .child(
          h_flex()
            .w_full()
            .gap(8)
            .items_center()
            .child(
              div()
                .flex_none()
                .px(6)
                .h(17)
                .flex()
                .items_center()
                .rounded(4)
                .bg(badgeColor + "22")
                .border_1()
                .border_color(badgeColor + "55")
                .text_size(9.5)
                .font_semibold()
                .text_color(badgeColor)
                .child(badge)
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(fontSize - 0.5)
                .font_semibold()
                .text_color(t.foreground)
                .child(title)
            )
            .when(pendingCount > 1, (el) =>
              el.child(
                div()
                  .flex_none()
                  .px(5)
                  .h(17)
                  .flex()
                  .items_center()
                  .rounded(4)
                  .bg(t.raised)
                  .text_size(10)
                  .text_color(t.muted)
                  .child(`+${pendingCount - 1} more`)
              )
            )
            .child(
              div()
                .id("kelpie-approval-esc")
                .tab_stop(false)
                .flex_none()
                .px(5)
                .h(17)
                .flex()
                .items_center()
                .rounded(4)
                .text_size(10)
                .text_color(t.dim)
                .cursor_pointer()
                .hover((st) => st.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  onCancel?.(cx);
                })
                .child("Esc")
            )
        )
        .when(Boolean(message), (el) =>
          el.child(
            div()
              .w_full()
              .max_h(110)
              .overflow_y_scroll()
              .px(8)
              .py(6)
              .rounded(6)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .whitespace_normal()
              .font_family(monoFamily)
              .text_size(Math.max(10.5, fontSize - 2))
              .text_color(t.muted)
              .child(message)
          )
        )
        .when(mode === "choice", (el) =>
          el.child(
            v_flex()
              .w_full()
              .gap(4)
              .children(
                options.map((opt, idx) => {
                  const selected = idx === selectedIndex;
                  const tone = optionTone(opt.kind, selected, t);
                  return h_flex()
                    .id(`kelpie-approval-opt-${idx}`)
                    .tab_stop(false)
                    .w_full()
                    .min_h(28)
                    .px(9)
                    .py(4)
                    .gap(8)
                    .items_center()
                    .rounded(6)
                    .bg(tone.bg)
                    .border_1()
                    .border_color(tone.border)
                    .cursor_pointer()
                    .hover((st) => st.bg(t.hover))
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      onSelectOption?.(opt, idx, cx);
                    })
                    .child(
                      div()
                        .flex_none()
                        .w(18)
                        .h(18)
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(4)
                        .bg(selected ? badgeColor + "33" : t.raised)
                        .text_size(10.5)
                        .font_semibold()
                        .text_color(selected ? badgeColor : t.dim)
                        .child(idx < 9 ? String(idx + 1) : "·")
                    )
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .truncate()
                        .text_size(fontSize - 0.5)
                        .font_medium()
                        .text_color(tone.fg)
                        .child(opt.label)
                    )
                    .when(selected, (el2) =>
                      el2.child(
                        div()
                          .flex_none()
                          .text_size(10)
                          .text_color(t.dim)
                          .child("↵")
                      )
                    );
                })
              )
          )
        )
        .when(mode === "input" && Boolean(approvalInput), (el) =>
          el.child(
            h_flex()
              .w_full()
              .gap(8)
              .items_center()
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .px(8)
                  .py(5)
                  .rounded(6)
                  .bg(t.surface)
                  .border_1()
                  .border_color(t.accent + "88")
                  .child(
                    Input.new(approvalInput)
                      .w_full()
                      .text_size(fontSize - 0.5)
                      .text_color(t.foreground)
                  )
              )
              .child(
                div()
                  .id("kelpie-approval-submit")
                  .tab_stop(false)
                  .flex_none()
                  .h(28)
                  .px(10)
                  .flex()
                  .items_center()
                  .rounded(6)
                  .bg(t.solid)
                  .text_size(11)
                  .font_medium()
                  .text_color(t.solid_foreground)
                  .cursor_pointer()
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    onSubmitText?.(cx);
                  })
                  .child("Submit")
              )
              .child(
                div()
                  .id("kelpie-approval-cancel")
                  .tab_stop(false)
                  .flex_none()
                  .h(28)
                  .px(9)
                  .flex()
                  .items_center()
                  .rounded(6)
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.border)
                  .text_size(11)
                  .text_color(t.muted)
                  .cursor_pointer()
                  .hover((st) => st.bg(t.hover))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    onCancel?.(cx);
                  })
                  .child("Cancel")
              )
          )
        )
        .when(mode === "editor" && Boolean(approvalEditor), (el) =>
          el.child(
            v_flex()
              .w_full()
              .gap(6)
              .child(
                div()
                  .w_full()
                  .px(8)
                  .py(6)
                  .rounded(6)
                  .bg(t.surface)
                  .border_1()
                  .border_color(t.accent + "88")
                  .child(
                    Textarea.new(approvalEditor)
                      .w_full()
                      .text_size(fontSize - 0.5)
                      .text_color(t.foreground)
                  )
              )
              .child(
                h_flex()
                  .w_full()
                  .justify_end()
                  .gap(6)
                  .child(
                    div()
                      .id("kelpie-approval-ed-cancel")
                      .tab_stop(false)
                      .h(26)
                      .px(9)
                      .flex()
                      .items_center()
                      .rounded(6)
                      .bg(t.raised)
                      .border_1()
                      .border_color(t.border)
                      .text_size(11)
                      .text_color(t.muted)
                      .cursor_pointer()
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        onCancel?.(cx);
                      })
                      .child("Cancel")
                  )
                  .child(
                    div()
                      .id("kelpie-approval-ed-submit")
                      .tab_stop(false)
                      .h(26)
                      .px(10)
                      .flex()
                      .items_center()
                      .rounded(6)
                      .bg(t.solid)
                      .text_size(11)
                      .font_medium()
                      .text_color(t.solid_foreground)
                      .cursor_pointer()
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        onSubmitText?.(cx);
                      })
                      .child("Submit")
                  )
              )
          )
        )
        .child(
          div()
            .text_size(10)
            .text_color(t.dim)
            .child(
              mode === "choice"
                ? "1–9 select · ↑/↓ move · Enter confirm · Esc cancel · click composer to keep typing"
                : mode === "editor"
                  ? "Ctrl+Enter submit · Esc cancel"
                  : "Enter submit · Esc cancel"
            )
        )
    );
}

function pickerMeta(kind) {
  switch (kind) {
    case "model-ref":
      return {
        title: "Insert model reference",
        hint: "type to filter · ↑/↓ move · Enter insert · Esc cancel",
        hasSearch: true,
        emptyText: "No matching models",
      };
    case "model-switch":
      return {
        title: "Switch session model",
        hint: "type to filter · ↑/↓ move · Enter switch · Esc cancel",
        hasSearch: true,
        emptyText: "No matching models",
      };
    case "resume":
      return {
        title: "Resume past conversation",
        hint: "type to filter · ↑/↓ move · Enter resume · Esc cancel",
        hasSearch: true,
        emptyText: "No past conversations found for this directory",
      };
    case "search":
      return {
        title: "Search conversation (exact)",
        hint: "type exact text (smart-case) · ↑/↓ move · Enter jump · Esc cancel",
        hasSearch: true,
        emptyText: "No exact matches in this conversation",
      };
    case "search-inline":
      return {
        title: "Search conversation (exact)",
        hint: "exact match · ↑/↓ move · Enter jump & center · Esc close",
        hasSearch: false,
        emptyText: "No exact matches in this conversation",
      };
    case "tree":
      return {
        title: "Session tree",
        hint: "type to search · Tab filter mode · ↑/↓ move · Enter switch branch · Esc cancel",
        hasSearch: true,
        emptyText: "No matching tree entries",
      };
    case "command":
      return {
        title: "Commands & skills",
        hint: "↑/↓ move · Enter/Tab choose · Esc close",
        hasSearch: false,
        emptyText: "No matching commands",
      };
    case "file":
      return {
        title: "Workspace files",
        hint: "↑/↓ move · Enter/Tab insert · Esc close",
        hasSearch: false,
        emptyText: "No matching files",
      };
    case "path":
      return {
        title: "Path completion",
        hint: "↑/↓ move · Enter/Tab complete · Esc close",
        hasSearch: false,
        emptyText: "No matching entries",
      };
    default:
      return {
        title: "Select",
        hint: "↑/↓ move · Enter select · Esc cancel",
        hasSearch: false,
        emptyText: "No matches",
      };
  }
}

function renderPickerRow(picker, item, absoluteIdx, selected, t, opts) {
  const { monoFamily, fontSize, activeModelRef, onPick } = opts;
  const rowBase = h_flex()
    .id(`kelpie-picker-row-${absoluteIdx}`)
    .tab_stop(false)
    .w_full()
    .min_h(26)
    .px(9)
    .py(3)
    .gap(8)
    .items_center()
    .rounded(5)
    .bg(selected ? t.accent + "22" : t.popover)
    .when(selected, (el) => el.border_l_2().border_color(t.accent))
    .cursor_pointer()
    .hover((st) => st.bg(selected ? t.accent + "2a" : t.hover))
    .on_click((_e, cx) => {
      cx.stop_propagation();
      onPick?.(item, absoluteIdx, cx);
    });

  if (picker.kind === "model-ref" || picker.kind === "model-switch") {
    const ref = item.ref || (item.provider ? `${item.provider}/${item.id}` : item.id);
    const displayName = item.name && item.name !== item.id ? item.name : "";
    const ctxText = formatContextWindowShort(item.contextWindow);
    const isActive = picker.kind === "model-switch" && activeModelRef && ref === activeModelRef;
    const itemHarness = String(item.harness || "").trim().toLowerCase();
    const harnessColor = harnessAccentColor(itemHarness, t);
    return rowBase
      .child(
        div()
          .flex_none()
          .w(10)
          .text_size(11)
          .text_color(selected ? t.accent : t.dim)
          .child(isActive ? "●" : selected ? "▸" : " ")
      )
      .child(
        div()
          .flex_none()
          .max_w(320)
          .truncate()
          .font_family(monoFamily)
          .text_size(Math.max(11, fontSize - 1.5))
          .font_medium()
          .text_color(selected ? t.accent : t.foreground)
          .child(ref)
      )
      .when(Boolean(displayName), (el) =>
        el.child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(11)
            .text_color(t.muted)
            .child(displayName)
        )
      )
      .when(!displayName, (el) => el.child(div().flex_1()))
      .when(Boolean(ctxText), (el) =>
        el.child(div().flex_none().text_size(10).text_color(t.dim).child(ctxText))
      )
      .when(Boolean(item.harness), (el) =>
        el.child(
          div()
            .flex_none()
            .px(5)
            .h(15)
            .flex()
            .items_center()
            .rounded(4)
            .bg(harnessColor + "1e")
            .border_1()
            .border_color(harnessColor + "44")
            .text_size(9.5)
            .font_semibold()
            .text_color(harnessColor)
            .child(item.harness)
        )
      );
  }

  if (picker.kind === "command") {
    const srcColor =
      item.source === "builtin" ? t.ansi3 : item.source === "skill" ? t.ansi6 : t.muted;
    return rowBase
      .child(
        div()
          .flex_none()
          .font_family(monoFamily)
          .text_size(Math.max(11, fontSize - 1.5))
          .font_medium()
          .text_color(selected ? t.accent : t.foreground)
          .child(`/${item.name}`)
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(11)
          .text_color(t.muted)
          .child(item.description || "")
      )
      .child(
        div()
          .flex_none()
          .px(5)
          .h(15)
          .flex()
          .items_center()
          .rounded(4)
          .bg(srcColor + "1a")
          .text_size(9.5)
          .text_color(srcColor)
          .child(item.source || "cmd")
      );
  }

  if (picker.kind === "path") {
    const label = item.display || `${item.name || ""}${item.isDir ? item.dirTrail || "/" : ""}`;
    return rowBase
      .child(
        div()
          .flex_none()
          .text_size(10.5)
          .text_color(selected ? t.accent : t.dim)
          .child(selected ? "▸" : " ")
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .font_family(monoFamily)
          .text_size(Math.max(11, fontSize - 1.5))
          .font_medium()
          .text_color(selected ? t.accent : item.isDir ? t.ansi4 : t.foreground)
          .child(label)
      )
      .when(Boolean(item.isDir), (el) =>
        el.child(
          div()
            .flex_none()
            .px(5)
            .h(15)
            .flex()
            .items_center()
            .rounded(4)
            .bg(t.ansi4 + "1a")
            .text_size(9.5)
            .text_color(t.ansi4)
            .child("dir")
        )
      );
  }

  if (picker.kind === "file") {
    const { dir, name } = splitRelPath(item);
    return rowBase
      .child(
        div()
          .flex_none()
          .text_size(10.5)
          .text_color(selected ? t.accent : t.dim)
          .child(selected ? "▸" : " ")
      )
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(0)
          .overflow_hidden()
          .font_family(monoFamily)
          .text_size(Math.max(11, fontSize - 1.5))
          .when(Boolean(dir), (el) => el.child(div().flex_none().text_color(t.dim).child(dir)))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .font_medium()
              .text_color(selected ? t.accent : t.foreground)
              .child(name)
          )
      );
  }

  if (picker.kind === "search" || picker.kind === "search-inline") {
    const roleColor =
      item.role === "you"
        ? t.ansi4
        : item.role === "asst"
          ? t.ansi2
          : item.role === "err"
            ? t.ansi1
            : item.role === "cot"
              ? t.purple || t.ansi5
              : t.ansi6 || t.muted;
    return rowBase
      .child(
        div()
          .flex_none()
          .text_size(10.5)
          .text_color(selected ? t.accent : t.dim)
          .child(selected ? "▸" : " ")
      )
      .child(
        div()
          .flex_none()
          .px(5)
          .h(16)
          .flex()
          .items_center()
          .rounded(4)
          .bg(roleColor + "1e")
          .text_size(9.5)
          .font_semibold()
          .text_color(roleColor)
          .child(item.role || "msg")
      )
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(0)
          .overflow_hidden()
          .font_family(monoFamily)
          .text_size(Math.max(11, fontSize - 1.5))
          .when(Boolean(item.before), (el) =>
            el.child(div().flex_none().text_color(t.muted).child(item.before))
          )
          .when(Boolean(item.match), (el) =>
            el.child(
              div()
                .flex_none()
                .px(2)
                .rounded(3)
                .bg(t.accent + "33")
                .font_semibold()
                .text_color(t.accent)
                .child(item.match)
            )
          )
          .when(Boolean(item.after), (el) =>
            el.child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(item.after))
          )
      );
  }

  if (picker.kind === "tree") {
    const roleColor =
      item.role === "user"
        ? t.ansi4
        : item.role === "assistant"
          ? t.ansi2
          : item.role === "branch_summary"
            ? t.ansi5 || t.accent
            : item.role === "compaction"
              ? t.ansi3
              : t.muted;
    const roleLabel =
      item.role === "user"
        ? "you"
        : item.role === "assistant"
          ? "asst"
          : item.role === "branch_summary"
            ? "summary"
            : item.role === "compaction"
              ? "compact"
              : item.role || "entry";
    const showPrefix = !picker.query && Boolean(item.prefix);
    return rowBase
      .child(
        div()
          .flex_none()
          .w(10)
          .text_size(10.5)
          .text_color(item.isLeaf ? t.ansi2 : item.isActivePath ? t.accent : t.dim)
          .child(item.isLeaf ? "●" : selected ? "▸" : item.isActivePath ? "·" : " ")
      )
      .when(showPrefix, (el) =>
        el.child(
          div()
            .flex_none()
            .font_family(monoFamily)
            .text_size(Math.max(11, fontSize - 1.5))
            .text_color(item.isActivePath ? t.accent + "bb" : t.dim)
            .child(item.prefix)
        )
      )
      .child(
        div()
          .flex_none()
          .px(5)
          .h(16)
          .flex()
          .items_center()
          .rounded(4)
          .bg(roleColor + "1e")
          .text_size(9.5)
          .font_semibold()
          .text_color(roleColor)
          .child(roleLabel)
      )
      .when(Boolean(item.label), (el) =>
        el.child(
          div()
            .flex_none()
            .px(5)
            .h(16)
            .flex()
            .items_center()
            .rounded(4)
            .bg(t.ansi3 + "22")
            .border_1()
            .border_color(t.ansi3 + "55")
            .text_size(9.5)
            .font_semibold()
            .text_color(t.ansi3)
            .child(item.label)
        )
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .font_family(monoFamily)
          .text_size(Math.max(11, fontSize - 1.5))
          .text_color(selected ? t.accent : item.isActivePath ? t.foreground : t.muted)
          .child(item.preview || "(empty)")
      )
      .when(Boolean(item.isLeaf), (el) =>
        el.child(
          div()
            .flex_none()
            .px(5)
            .h(15)
            .flex()
            .items_center()
            .rounded(4)
            .bg(t.ansi2 + "22")
            .border_1()
            .border_color(t.ansi2 + "55")
            .text_size(9)
            .font_semibold()
            .text_color(t.ansi2)
            .child("HEAD")
        )
      );
  }

  const age = formatRelativeAge(item.updatedAt);
  const idTail = String(item.id || item.sessionId || "").slice(0, 8);
  return rowBase
    .child(
      div()
        .flex_none()
        .text_size(10.5)
        .text_color(selected ? t.accent : t.dim)
        .child(selected ? "▸" : " ")
    )
    .child(
      div()
        .flex_1()
        .min_w(0)
        .truncate()
        .text_size(fontSize - 1)
        .font_medium()
        .text_color(selected ? t.accent : t.foreground)
        .child(item.title || idTail || "Conversation")
    )
    .when(Boolean(idTail), (el) =>
      el.child(
        div()
          .flex_none()
          .font_family(monoFamily)
          .text_size(10)
          .text_color(t.dim)
          .child(idTail)
      )
    )
    .when(Boolean(age), (el) =>
      el.child(div().flex_none().text_size(10.5).text_color(t.muted).child(age))
    );
}

export function renderInlinePicker(picker, t, opts = {}) {
  if (!picker) return null;
  const {
    pickerInput,
    fontSize = 13,
    monoFamily = "FiraCode Nerd Font",
    activeModelRef = "",
    onPick,
    onClose,
    onPickerAction,
  } = opts;

  const meta = pickerMeta(picker.kind);
  const filtered = Array.isArray(picker.filtered) ? picker.filtered : [];
  const total = filtered.length;
  const selectedIdx = total > 0 ? Math.max(0, Math.min(picker.selectedIndex || 0, total - 1)) : 0;
  const start = Math.max(
    0,
    Math.min(selectedIdx - Math.floor(MAX_VISIBLE_PICKER_ROWS / 2), total - MAX_VISIBLE_PICKER_ROWS)
  );
  const end = Math.min(start + MAX_VISIBLE_PICKER_ROWS, total);
  const visible = filtered.slice(start, end);

  return div()
    .flex_none()
    .px(16)
    .pt(6)
    .child(
      v_flex()
        .id("kelpie-inline-picker")
        .w_full()
        .p(8)
        .gap(6)
        .rounded(9)
        .bg(t.popover)
        .border_1()
        .border_color(t.accent + "66")
        .child(
          h_flex()
            .w_full()
            .gap(8)
            .items_center()
            .child(
              div()
                .flex_none()
                .text_size(11)
                .font_semibold()
                .text_color(t.foreground)
                .child(picker.title || meta.title)
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(10)
                .text_color(t.dim)
                .child(meta.hint)
            )
            .when(picker.kind === "tree", (el) =>
              el.child(
                div()
                  .flex_none()
                  .px(6)
                  .h(16)
                  .flex()
                  .items_center()
                  .rounded(4)
                  .bg(t.accent + "1e")
                  .border_1()
                  .border_color(t.accent + "44")
                  .text_size(9.5)
                  .font_semibold()
                  .text_color(t.accent)
                  .cursor_pointer()
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    onPickerAction?.("cycle_tree_filter", cx);
                  })
                  .child(`filter: ${picker.filterMode || "default"}`)
              )
            )
            .when(total > MAX_VISIBLE_PICKER_ROWS, (el) =>
              el.child(
                div()
                  .flex_none()
                  .text_size(10)
                  .text_color(t.dim)
                  .child(`${selectedIdx + 1}/${total}`)
              )
            )
            .child(
              div()
                .id("kelpie-picker-close")
                .tab_stop(false)
                .flex_none()
                .px(5)
                .h(16)
                .flex()
                .items_center()
                .rounded(4)
                .text_size(10)
                .text_color(t.dim)
                .cursor_pointer()
                .hover((st) => st.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  onClose?.(cx);
                })
                .child("Esc")
            )
        )
        .when(meta.hasSearch && Boolean(pickerInput), (el) =>
          el.child(
            h_flex()
              .w_full()
              .px(8)
              .py(4)
              .gap(6)
              .items_center()
              .rounded(6)
              .bg(t.surface)
              .border_1()
              .border_color(t.accent + "88")
              .child(div().flex_none().text_size(12).text_color(t.accent).child(">"))
              .child(
                div()
                  .id("kelpie-picker-input-wrap")
                  .flex_1()
                  .min_w(0)
                  .key_context("KelpiePicker")
                  .when(Boolean(onPickerAction), (el2) =>
                    el2
                      .on_action("kelpie.picker_up", (_e, cx) => onPickerAction("up", cx))
                      .on_action("kelpie.picker_down", (_e, cx) => onPickerAction("down", cx))
                      .on_action("kelpie.picker_enter", (_e, cx) => onPickerAction("enter", cx))
                      .on_action("kelpie.picker_escape", (_e, cx) => onPickerAction("escape", cx))
                      .on_action("kelpie.tab", (_e, cx) => onPickerAction("tab", cx))
                      .on_action("kelpie.cycle_effort", (_e, cx) => onPickerAction("cycle_effort", cx))
                  )
                  .child(
                    Input.new(pickerInput)
                      .w_full()
                      .text_size(fontSize - 1)
                      .text_color(t.foreground)
                  )
              )
          )
        )
        .when(picker.loading, (el) =>
          el.child(div().px(8).py(6).text_size(11.5).text_color(t.dim).child("Loading…"))
        )
        .when(!picker.loading && Boolean(picker.error), (el) =>
          el.child(div().px(8).py(6).text_size(11.5).text_color(t.ansi1).child(picker.error))
        )
        .when(!picker.loading && !picker.error && total === 0, (el) =>
          el.child(div().px(8).py(6).text_size(11.5).text_color(t.dim).child(meta.emptyText))
        )
        .when(!picker.loading && !picker.error && total > 0, (el) =>
          el.child(
            v_flex()
              .w_full()
              .gap(2)
              .children(
                visible.map((item, offsetIdx) => {
                  const absoluteIdx = start + offsetIdx;
                  return renderPickerRow(
                    picker,
                    item,
                    absoluteIdx,
                    absoluteIdx === selectedIdx,
                    t,
                    { monoFamily, fontSize, activeModelRef, onPick }
                  );
                })
              )
          )
        )
    );
}

function quotaBarColor(remainingPct, status, t) {
  if (status === "exhausted" || remainingPct <= 0) return t.ansi1;
  if (status === "overage") return t.ansi3;
  if (remainingPct >= 80) return t.teal || t.ansi2;
  if (remainingPct >= 50) return t.ansi2;
  if (remainingPct >= 20) return t.ansi3;
  return t.ansi1;
}

function quotaPaceColor(paceState, t) {
  if (paceState === "ahead") return t.ansi3;
  if (paceState === "under") return t.teal || t.ansi2;
  return t.ansi6 || t.muted;
}

function quotaGroupColor(name, harness, t) {
  const s = String(name || "");
  if (/gemini/i.test(s)) return t.ansi4 || t.accent;
  if (/claude|gpt|3p/i.test(s)) return t.mauve || t.ansi5 || t.accent;
  return harnessAccentColor(harness, t);
}

export function renderUsagePanel(panel, t, opts = {}) {
  if (!panel) return null;
  const {
    harness = "",
    monoFamily = "FiraCode Nerd Font",
    onRefresh,
    onClose,
  } = opts;

  const data = panel.data || null;
  const effectiveHarness = String(data?.harness || harness || "").trim().toLowerCase();
  const hColor = harnessAccentColor(effectiveHarness, t);
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  const session = data?.session || null;
  const credits = data?.credits || null;
  const unavailable = data?.unavailable || null;
  const plan = data?.plan ? String(data.plan).trim().toUpperCase() : "";
  const account = data?.account ? String(data.account).trim() : "";
  const nowMs = panel.fetchedAt || Date.now();
  const hasSessionStats =
    session &&
    (Number.isFinite(session.contextPercent) ||
      session.totalTokens > 0 ||
      session.inputTokens > 0 ||
      session.outputTokens > 0 ||
      Number.isFinite(session.costUsd));

  return div()
    .flex_none()
    .px(16)
    .pt(6)
    .child(
      v_flex()
        .id("kelpie-usage-panel")
        .w_full()
        .gap(6)
        .child(
          v_flex()
            .w_full()
            .rounded(9)
            .bg(t.popover)
            .border_1()
            .border_color(hColor + "66")
            .overflow_hidden()
            .child(
              h_flex()
                .flex_none()
                .w_full()
                .h(34)
                .px(12)
                .gap(8)
                .items_center()
                .bg(t.topbar || t.chrome)
                .border_b_1()
                .border_color(t.border)
                .child(image("mods/kelpie/assets/kelpie.png").size(18).rounded(4).flex_none())
                .child(
                  div()
                    .flex_none()
                    .text_size(12)
                    .font_semibold()
                    .text_color(t.foreground)
                    .child("Quota & Usage")
                )
                .when(Boolean(effectiveHarness), (el) =>
                  el.child(
                    div()
                      .flex_none()
                      .px(6)
                      .h(17)
                      .flex()
                      .items_center()
                      .rounded(4)
                      .bg(hColor + "20")
                      .border_1()
                      .border_color(hColor + "55")
                      .text_size(9.5)
                      .font_semibold()
                      .text_color(hColor)
                      .child(effectiveHarness.toUpperCase())
                  )
                )
                .when(Boolean(plan), (el) =>
                  el.child(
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
                      .text_size(9)
                      .font_semibold()
                      .text_color(t.muted)
                      .child(plan)
                  )
                )
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(10)
                    .text_color(t.dim)
                    .child(account)
                )
                .child(
                  div()
                    .id("kelpie-usage-refresh")
                    .tab_stop(false)
                    .flex_none()
                    .px(7)
                    .h(19)
                    .flex()
                    .items_center()
                    .rounded(4)
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.border)
                    .text_size(10)
                    .text_color(panel.loading ? t.dim : t.muted)
                    .cursor_pointer()
                    .hover((st) => st.bg(t.hover).text_color(t.foreground))
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      if (!panel.loading) onRefresh?.(cx);
                    })
                    .child(panel.loading ? "Refreshing…" : "↻ Refresh")
                )
                .child(
                  div()
                    .id("kelpie-usage-esc")
                    .tab_stop(false)
                    .flex_none()
                    .px(5)
                    .h(19)
                    .flex()
                    .items_center()
                    .rounded(4)
                    .text_size(10)
                    .text_color(t.dim)
                    .cursor_pointer()
                    .hover((st) => st.bg(t.hover).text_color(t.foreground))
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      onClose?.(cx);
                    })
                    .child("Esc")
                )
            )
            .child(
              v_flex()
                .w_full()
                .max_h(340)
                .overflow_y_scroll()
                .px(12)
                .py(10)
                .gap(10)
                .when(panel.loading && !data, (el) =>
                  el.child(
                    div()
                      .py(8)
                      .text_size(11.5)
                      .text_color(t.dim)
                      .child("Fetching quota & usage…")
                  )
                )
                .when(Boolean(panel.error), (el) =>
                  el.child(
                    div()
                      .w_full()
                      .px(10)
                      .py(8)
                      .rounded(6)
                      .bg(t.ansi1 + "18")
                      .border_1()
                      .border_color(t.ansi1 + "4d")
                      .text_size(11)
                      .text_color(t.ansi1)
                      .child(panel.error)
                  )
                )
                .when(!panel.error && groups.length > 0, (el) =>
                  el.child(
                    v_flex()
                      .w_full()
                      .gap(8)
                      .children(
                        groups.map((group) => {
                          const gColor = quotaGroupColor(group.name, effectiveHarness, t);
                          const windows = Array.isArray(group.windows) ? group.windows : [];
                          return v_flex()
                            .w_full()
                            .px(11)
                            .py(9)
                            .gap(8)
                            .rounded(7)
                            .bg(t.surface)
                            .border_1()
                            .border_color(t.border)
                            .child(
                              h_flex()
                                .w_full()
                                .gap(7)
                                .items_center()
                                .child(div().flex_none().size(6).rounded(3).bg(gColor))
                                .child(
                                  div()
                                    .flex_none()
                                    .text_size(11.5)
                                    .font_semibold()
                                    .text_color(t.foreground)
                                    .child(group.name || "Quota")
                                )
                                .when(Boolean(group.description), (descEl) =>
                                  descEl.child(
                                    div()
                                      .flex_1()
                                      .min_w(0)
                                      .truncate()
                                      .text_size(10)
                                      .text_color(t.dim)
                                      .child(group.description)
                                  )
                                )
                            )
                            .children(
                              windows.map((win) => {
                                const remPct = Math.max(
                                  0,
                                  Math.min(100, Number(win.remainingPercent) || 0)
                                );
                                const bColor = quotaBarColor(remPct, win.status, t);
                                const resetText = formatQuotaReset(win.resetsAt, nowMs);
                                const pace = computeQuotaPace(win, nowMs);
                                const showTick =
                                  pace && pace.timeRemainingPct > 1 && pace.timeRemainingPct < 99;
                                const pctDisplay = `${Math.round(remPct)}% left`;
                                return v_flex()
                                  .w_full()
                                  .gap(4)
                                  .child(
                                    h_flex()
                                      .w_full()
                                      .gap(8)
                                      .items_center()
                                      .child(
                                        div()
                                          .flex_1()
                                          .min_w(0)
                                          .truncate()
                                          .text_size(11.5)
                                          .text_color(t.muted)
                                          .child(win.label || "Limit")
                                      )
                                      .when(Boolean(win.detail), (dEl) =>
                                        dEl.child(
                                          div()
                                            .flex_none()
                                            .font_family(monoFamily)
                                            .text_size(10)
                                            .text_color(t.dim)
                                            .child(win.detail)
                                        )
                                      )
                                      .child(
                                        div()
                                          .flex_none()
                                          .px(6)
                                          .h(17)
                                          .flex()
                                          .items_center()
                                          .rounded(4)
                                          .bg(bColor + "1e")
                                          .border_1()
                                          .border_color(bColor + "48")
                                          .font_family(monoFamily)
                                          .text_size(10)
                                          .font_semibold()
                                          .text_color(bColor)
                                          .child(pctDisplay)
                                      )
                                  )
                                  .child(
                                    div()
                                      .relative()
                                      .w_full()
                                      .h(7)
                                      .rounded(4)
                                      .bg(t.chrome)
                                      .overflow_hidden()
                                      .when(remPct > 0, (bar) =>
                                        bar.child(
                                          div()
                                            .h_full()
                                            .w(`${Math.max(1, remPct)}%`)
                                            .rounded(4)
                                            .bg(bColor)
                                        )
                                      )
                                      .when(Boolean(showTick), (bar) =>
                                        bar.child(
                                          h_flex()
                                            .absolute()
                                            .top(0)
                                            .left(0)
                                            .w_full()
                                            .h_full()
                                            .items_center()
                                            .child(
                                              div()
                                                .w(`${Math.round(pace.timeRemainingPct * 10) / 10}%`)
                                                .h_full()
                                                .flex_none()
                                            )
                                            .child(
                                              div()
                                                .w(2)
                                                .h_full()
                                                .flex_none()
                                                .bg(t.foreground)
                                            )
                                        )
                                      )
                                  )
                                  .when(Boolean(resetText) || Boolean(pace), (metaRow) =>
                                    metaRow.child(
                                      h_flex()
                                        .w_full()
                                        .gap(8)
                                        .items_center()
                                        .child(
                                          div()
                                            .flex_1()
                                            .min_w(0)
                                            .truncate()
                                            .font_family(monoFamily)
                                            .text_size(10)
                                            .text_color(t.dim)
                                            .child(resetText ? `↻ ${resetText}` : "")
                                        )
                                        .when(Boolean(pace), (pEl) =>
                                          pEl.child(
                                            div()
                                              .flex_none()
                                              .text_size(10)
                                              .font_medium()
                                              .text_color(quotaPaceColor(pace.state, t))
                                              .child(pace.label)
                                          )
                                        )
                                    )
                                  );
                              })
                            );
                        })
                      )
                  )
                )
                .when(!panel.error && groups.length === 0 && Boolean(unavailable?.message), (el) =>
                  el.child(
                    div()
                      .w_full()
                      .px(10)
                      .py(8)
                      .rounded(6)
                      .bg(t.ansi3 + "16")
                      .border_1()
                      .border_color(t.ansi3 + "44")
                      .text_size(11)
                      .text_color(t.ansi3)
                      .child(unavailable.message)
                  )
                )
                .when(Boolean(credits), (el) => {
                  const parts = [];
                  if (credits.unlimited) parts.push("Unlimited credits");
                  else if (credits.balance !== null && credits.balance !== undefined) {
                    parts.push(`Credits balance: ${credits.balance}`);
                  }
                  if (credits.resetCreditsAvailable > 0) {
                    parts.push(`${credits.resetCreditsAvailable} reset credit${credits.resetCreditsAvailable === 1 ? "" : "s"} available`);
                  }
                  if (parts.length === 0) return el;
                  return el.child(
                    div()
                      .w_full()
                      .px(10)
                      .py(6)
                      .rounded(6)
                      .bg(t.surface)
                      .border_1()
                      .border_color(t.border)
                      .font_family(monoFamily)
                      .text_size(10.5)
                      .text_color(t.muted)
                      .child(parts.join(" · "))
                  );
                })
                .when(Boolean(hasSessionStats), (el) => {
                  const ctxPct = Number.isFinite(session.contextPercent) ? session.contextPercent : null;
                  const ctxColor =
                    ctxPct === null
                      ? t.ansi4 || t.accent
                      : ctxPct >= 85
                        ? t.ansi1
                        : ctxPct >= 65
                          ? t.ansi3
                          : t.teal || t.ansi2;
                  const metaItems = [];
                  if (session.inputTokens > 0 || session.outputTokens > 0) {
                    metaItems.push(`↑${formatTokens(session.inputTokens)} ↓${formatTokens(session.outputTokens)}`);
                  }
                  if (session.totalTokens > 0) {
                    metaItems.push(`${formatUsageInt(session.totalTokens)} tok`);
                  }
                  const cacheStr = formatCacheHit(session.cacheHitRate, true);
                  if (cacheStr) metaItems.push(`cache ${cacheStr}`);
                  const costStr = formatCost(session.costUsd, true);
                  if (costStr) metaItems.push(costStr);
                  return el.child(
                    v_flex()
                      .w_full()
                      .px(11)
                      .py(8)
                      .gap(6)
                      .rounded(7)
                      .bg(t.surface)
                      .border_1()
                      .border_color(t.border)
                      .child(
                        h_flex()
                          .w_full()
                          .gap(8)
                          .items_center()
                          .child(
                            div()
                              .flex_none()
                              .text_size(10)
                              .font_semibold()
                              .text_color(t.ansi4 || t.accent)
                              .child("SESSION")
                          )
                          .when(Boolean(session.model), (mEl) =>
                            mEl.child(
                              div()
                                .flex_1()
                                .min_w(0)
                                .truncate()
                                .font_family(monoFamily)
                                .text_size(10.5)
                                .text_color(t.dim)
                                .child(session.model)
                            )
                          )
                          .when(ctxPct !== null, (cEl) =>
                            cEl.child(
                              div()
                                .flex_none()
                                .font_family(monoFamily)
                                .text_size(10)
                                .text_color(ctxColor)
                                .child(
                                  `ctx ${Math.round(ctxPct)}%` +
                                    (Number.isFinite(session.contextTokens) &&
                                    Number.isFinite(session.contextWindow)
                                      ? ` (${formatTokens(session.contextTokens)}/${formatTokens(session.contextWindow)})`
                                      : "")
                                )
                            )
                          )
                      )
                      .when(ctxPct !== null, (cBar) =>
                        cBar.child(
                          div()
                            .w_full()
                            .h(5)
                            .rounded(3)
                            .bg(t.chrome)
                            .overflow_hidden()
                            .when(ctxPct > 0, (fill) =>
                              fill.child(
                                div()
                                  .h_full()
                                  .w(`${Math.max(1, Math.min(100, ctxPct))}%`)
                                  .rounded(3)
                                  .bg(ctxColor)
                              )
                            )
                        )
                      )
                      .when(metaItems.length > 0, (mRow) =>
                        mRow.child(
                          div()
                            .w_full()
                            .font_family(monoFamily)
                            .text_size(10.5)
                            .text_color(t.muted)
                            .child(metaItems.join(" · "))
                        )
                      )
                  );
                })
            )
        )
        .child(
          h_flex()
            .id("kelpie-usage-dismiss")
            .tab_stop(false)
            .w_full()
            .h(30)
            .px(12)
            .gap(6)
            .items_center()
            .justify_center()
            .rounded(8)
            .bg(t.raised)
            .border_1()
            .border_color(t.border)
            .text_size(11.5)
            .font_medium()
            .text_color(t.foreground)
            .cursor_pointer()
            .hover((st) => st.bg(t.hover).border_color(t.accent + "66"))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              onClose?.(cx);
            })
            .child("Dismiss")
            .child(div().text_size(10).text_color(t.dim).child("(Esc)"))
        )
    );
}
