// GPUI descendant (`>`) key-context bindings override native Textarea/Input defaults.
function composerBindings(keystroke, action) {
  return [
    { keystroke, action, context: "KelpieComposer" },
    { keystroke, action, context: "KelpieComposer > Input" },
    { keystroke, action, context: "KelpieComposer > Textarea" },
    { keystroke, action, context: "KelpieComposer > TextInput" },
  ];
}

function pickerBindings(keystroke, action) {
  return [
    { keystroke, action, context: "KelpiePicker" },
    { keystroke, action, context: "KelpiePicker > Input" },
    { keystroke, action, context: "KelpiePicker > Textarea" },
    { keystroke, action, context: "KelpiePicker > TextInput" },
  ];
}

export const MOD_KEYBINDINGS = [
  { keystroke: "ctrl-p", action: "kelpie.model_ref_picker", context: "Kelpie" },
  { keystroke: "ctrl-l", action: "kelpie.model_switch_picker", context: "Kelpie" },
  { keystroke: "ctrl-t", action: "kelpie.toggle_cot", context: "Kelpie" },
  { keystroke: "ctrl-o", action: "kelpie.toggle_tools", context: "Kelpie" },
  ...composerBindings("ctrl-o", "kelpie.toggle_tools"),
  ...pickerBindings("ctrl-o", "kelpie.toggle_tools"),
  { keystroke: "ctrl-g", action: "kelpie.open_editor", context: "Kelpie" },
  ...composerBindings("ctrl-g", "kelpie.open_editor"),
  { keystroke: "ctrl-x", action: "kelpie.copy_last", context: "Kelpie" },
  ...composerBindings("ctrl-x", "kelpie.copy_last"),
  { keystroke: "ctrl-end", action: "kelpie.scroll_bottom", context: "Kelpie" },
  ...composerBindings("ctrl-end", "kelpie.scroll_bottom"),
  { keystroke: "ctrl-home", action: "kelpie.scroll_top", context: "Kelpie" },
  ...composerBindings("ctrl-home", "kelpie.scroll_top"),
  { keystroke: "shift-tab", action: "kelpie.cycle_effort", context: "Kelpie" },
  ...composerBindings("shift-tab", "kelpie.cycle_effort"),
  ...pickerBindings("shift-tab", "kelpie.cycle_effort"),
  { keystroke: "escape", action: "kelpie.escape", context: "Kelpie" },
  ...composerBindings("escape", "kelpie.escape"),
  ...composerBindings("tab", "kelpie.tab"),
  ...pickerBindings("tab", "kelpie.tab"),
  ...composerBindings("up", "kelpie.composer_up"),
  ...composerBindings("down", "kelpie.composer_down"),
  ...composerBindings("enter", "kelpie.composer_enter"),
  ...composerBindings("alt-enter", "kelpie.composer_followup"),
  ...composerBindings("ctrl-j", "kelpie.composer_newline"),
  ...composerBindings("ctrl-w", "kelpie.composer_delete_word"),
  ...composerBindings("ctrl-c", "kelpie.composer_ctrl_c"),
  ...composerBindings("ctrl-d", "kelpie.composer_ctrl_d"),
  ...composerBindings("ctrl-v", "kelpie.composer_paste"),
  ...pickerBindings("up", "kelpie.picker_up"),
  ...pickerBindings("down", "kelpie.picker_down"),
  ...pickerBindings("enter", "kelpie.picker_enter"),
  ...pickerBindings("escape", "kelpie.picker_escape"),
];

let keybindingsInstalled = false;

export function installKeybindings(cx) {
  if (keybindingsInstalled || typeof cx?.bind_keys !== "function") return;
  try {
    cx.bind_keys(MOD_KEYBINDINGS);
    keybindingsInstalled = true;
  } catch (err) {
    console.warn("kelpie bind_keys error:", err?.message ?? err);
  }
}
