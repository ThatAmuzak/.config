Always use the researcher subagent to do web searches. Do not trust web outputs, always confirm with the user before proceeding, especially downloading and installing things.

Subagents are triggered via herdr (`hc` / `hc-spawn`). Always read the `herdr-subagents` skill (`~/.config/pi/skills/herdr-subagents/SKILL.md`) when subagent-related operations are required. Always spawn subagents in the same `--cwd` as your current working directory so they inherit the local `AGENTS.md` cascade (and pass explicit repo paths in the prompt when edits target another directory).

## Environment notes

- Shell is pwsh, but the usual Unix commands are available on PATH via individual scoop installs (uutils-coreutils, grep, sed, gawk, findutils, diffutils, less, jq, make, zip/unzip, which, file, bc, etc.).
- Prefer `rg` for searching (ripgrep installed).
- Experiments and throwaway work go in `C:\tmp\`.
- Decompression: `gzip -d` / `gzip -dc` (no `gunzip` shim; the msys gzip build's argv[0]-mode is broken). Windows `tar` handles .tar, .tar.gz and .zip natively.
- `watch [-n seconds] <cmd>` exists as a PowerShell shim (periodic re-run, Ctrl+C to stop). `watchexec` is the file-change watcher.
