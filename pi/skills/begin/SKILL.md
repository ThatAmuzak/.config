---
name: begin
description: "Session start for a vault project. Read the project board (.org tracker) and open issues, identify the active/frontier ticket, read the latest handoff or report if one is referenced, then summarize the current state in a few lines and propose what this session should do. Use when the user says 'begin', 'start session', or starts a session against a project in ~/Notes/Brain/Projects."
disable-model-invocation: true
---

Session bootstrap: reconstruct where the project actually is, then propose the session's target. Read-only; change nothing.

## Process

### 1. Find the project

From the cwd or the user's message, locate the project under `~/Notes/Brain/Projects/` and its tracker `.org`. If ambiguous, list candidates and ask once.

### 2. Read the state

In order:

1. The project's `AGENTS.md` (and the area/Tier-0 cascade it inherits from) — rules bind this session.
2. The tracker `.org`: Project Map, Task Board, Decisions-so-far, Fog.
3. Open issues in `issues/` — statuses, blockers, recent comments. Verify actual file state; the user sometimes adjusts statuses without saying so, so trust the files over any remembered state.
4. The latest `reports/` handoff if the board or an issue references one.

### 3. Summarize (few lines)

- Where the project stands: current frontier ticket and its status, anything in Fog, any blockers.
- Anything stale or inconsistent spotted on the way (issue marked TODO but commented as done, Fog entry already resolved, etc.).

### 4. Propose the session

One concrete proposal: which ticket to work, what the first concrete step is, and any NO-GO-style precondition the ticket needs (see the `pre-flight` skill if the user wants that checked first). If several tickets are plausible, present the top 2 with a one-line recommendation each.

Do not start executing the proposal — state it and let the user pick.
