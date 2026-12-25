---
name: pre-flight
description: "Pre-work environment check for a vault project ticket. Read the project's tracker (.org board) and the named/inferred issue, derive the checklist of state the environment and artifacts should be in, verify each item, and report mismatches with a go/no-go verdict BEFORE the actual work begins. Use when the user says 'pre-flight' (optionally with free-form focus text, e.g. 'pre-flight issue 03 new threshold gate')."
disable-model-invocation: true
---

Pre-flight = verify the world is in the state the ticket assumes, before starting the ticket's work.

Everything the user wrote after the word "pre-flight" is the **focus** of the run: it names the issue (or hints at it) and says what this session is about. It is not a task to perform — only to prepare for.

## Process

### 1. Identify project, board, issue

- Determine the project from the cwd or the focus text; if ambiguous, check `~/Notes/Brain/Projects/` for the matching tracker `.org` (Project Map + Task Board) and ask only if still unclear.
- Read the tracker. Find the issue the focus text names or implies in `issues/`. If no exact match, pick the best-inferred ticket from the board's TODO/frontier items and say which you chose.

### 2. Derive the checklist from the ticket — never from habit

Read the ticket, plus the project's `AGENTS.md`, `CONTEXT.md`, `LESSONS.org`, and any referenced docs. From them, list what must already be true before the ticket's work can start. Typical categories (include only what the project's workflow actually implies):

- **Artifacts**: datasets, images, model weights, assets present and current.
- **Parameters/config**: the values the ticket names, in the files it names.
- **Code state**: correct branch, clean tree, built binaries up to date with the ticket's expectations.
- **Gates**: static analysis, linters, checks the project treats as pass/fail.
- **Smoke/API checks**: quick verifications the ticket or LESSONS.org says to run before trusting the setup.
- **Runtime**: app loaded, devices/engines/servers reachable, game-engine assets imported — whatever the project needs live.

Do not hardcode tooling (docker, ROS, colcon, etc.). Every checklist item must be traceable to something in the ticket, tracker, or project docs — or explicitly marked as a generic sanity check.

### 3. Verify each item

Actually check: file exists/timestamps, config values, `git status`/branch, run the gates and smoke checks the ticket prescribes (read-only checks need no permission; anything heavy or mutating, list it as "needs running" instead of running it).

### 4. Report and verdict

Report per item: OK / MISMATCH (what's wrong, what the ticket expects) / UNVERIFIABLE (needs a live machine, user action, etc.). Then a one-line verdict:

- **GO** — everything checked or acceptable; the focus of the run is unblocked.
- **NO-GO** — list the blocking mismatches and the minimal fix for each; stop there.

End by restating the user's focus text as what this run is for.
