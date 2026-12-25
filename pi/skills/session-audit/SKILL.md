---
name: session-audit
description: "Audit the last 7 days of pi session transcripts under ~/.config/pi/sessions/ and report: work done per project, vault-worthy learnings missing from the Obsidian vault, tooling/config work done outside the vault, repeated routines rediscovered across sessions (skill/note candidates), and stale vault content referenced by transcripts. Writes one markdown report into the vault; changes nothing else. Use when the user says 'audit sessions', 'session audit', 'what did I do this week'."
---

Audit recent sessions against the vault. Read-only except for one report file.

## Transcripts

- Location: `~/.config/pi/sessions/<cwd-slug>/*.jsonl` (all subdirs), plus nested `session.jsonl` files inside subdirs.
- Format: JSON lines; user/assistant turns are `.type=="message"` records — user text at `.message.content` (string, or array of `{type:"text"}` items), assistant text likewise. First line (`type=="session"`) carries `cwd` and `timestamp`.
- Tooling: `jq`/`rg` to extract text; **skip tiny files** (a few KB) and sample aggressively — for long sessions, read the first N user messages and the last few, which carry intent and outcome. Prefer `rg` over `grep`.

## Process

### 1. Collect (last 7 days)

Filter by filename date prefix. Extract per session: cwd → project, user messages (intent), assistant final messages (outcome). Sample; don't read everything.

### 2. Analyze against the vault (`~/Notes/Brain/`)

Produce these five sections:

- **Work per project** — group sessions by cwd/project; one to three lines each: what was done, outcome.
- **Vault-worthy learnings missing from the vault** — hard-won facts, gotchas, decisions in transcripts that aren't in the project's `LESSONS.org`/`CONTEXT.md`/tracker. Cite session + the fact; suggest the target file.
- **Tooling/config work outside the vault** — sessions whose cwd was a dotfile/config/Dev dir; note anything worth a note in `tooling/`.
- **Repeated routines rediscovered** — the same multi-step procedure re-derived in 2+ sessions (debugging recipes, setup sequences, review loops). Each is a candidate for a `skills/` entry or a vault note; state which.
- **Stale vault content** — vault files the transcripts show are wrong or outdated (dead paths, resolved Fog entries still open, superseded decisions).

Make use of a swarm of subagents to execute this task efficiently.

### 3. Save the report

Default: `~/Notes/Brain/Projects/misc/reports/session-audit-<YYYY-MM-DD>.org`. If the user names a location, use it. Write only this file; do not touch vault content otherwise (suggested fixes go in the report as recommendations).

End with the top 3 actions the user should take (e.g. two lessons to record, one routine to turn into a skill).
