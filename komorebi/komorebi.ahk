#Requires AutoHotkey v2.0
#SingleInstance Force

; ---------------------------------------------------------------
; Komorebi keybinds (AutoHotkey v2)
;   alt + 1..9        -> focus workspace 1..9 (current monitor)
;   alt + shift + 1..9 -> move focused window to workspace 1..9
;   alt + e           -> cycle focus between windows in workspace
;   alt + w           -> switch to next monitor (no-op on 1 monitor)
;   alt + n           -> send focused window to next monitor
; ---------------------------------------------------------------

; komorebic-no-console.exe avoids a console window flashing on every keypress
komorebic(cmd) {
    static exe := EnvGet("USERPROFILE") "\scoop\apps\komorebi\current\komorebic-no-console.exe"
    RunWait(exe " " cmd, , "Hide")
}

monitorCount() {
    return SysGet(80) ; SM_CMONITORS
}

; --- Focus workspaces (alt + number) ---
!1::komorebic("focus-workspace 0")
!2::komorebic("focus-workspace 1")
!3::komorebic("focus-workspace 2")
!4::komorebic("focus-workspace 3")
!5::komorebic("focus-workspace 4")


; --- Move window to workspace (alt + shift + number) ---
!+1::komorebic("move-to-workspace 0")
!+2::komorebic("move-to-workspace 1")
!+3::komorebic("move-to-workspace 2")
!+4::komorebic("move-to-workspace 3")
!+5::komorebic("move-to-workspace 4")


; --- Cycle focus between windows in the current workspace ---
!e::komorebic("cycle-focus next")

; --- Close focused window (alt + shift + w) ---
!+w::komorebic("close")

; --- Switch monitor (only does something with 2+ monitors) ---
!w:: {
    if (monitorCount() > 1)
        komorebic("cycle-monitor next")
}

; --- Move current window to the next monitor (no-op on 1 monitor) ---
!n:: {
    if (monitorCount() > 1)
        komorebic("cycle-move-to-monitor next")
}
