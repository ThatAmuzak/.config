---
name: wrap-up
description: "Session close for a vault project. Update the tracker and ticket statuses to match what actually happened, refresh AGENTS.md/CONTEXT.md/LESSONS.org only if genuinely new durable facts emerged, write a handoff report if work is unfinished or the next session needs context, and produce a short paste-ready message to start the next session with. Use when the user says 'wrap up', 'end session', 'close out'."
disable-model-invocation: true
---

Session close: make the vault consistent with reality, then leave a clean entry point for the next session.

## Process

### 1. Reconcile what actually happened

Ask (or infer from the session): what was done, what was left unfinished, what blocked. Then update to match:

- **Tracker `.org`**: task statuses, Decisions-so-far (latest state only, no historical narrative), Fog entries — add new open questions, remove ones resolved this session. Never close tickets; the user closes. Mark status changes the user reported ("I merged X") as information.
- **Issue files**: append comments describing outcomes and blockers; prepare resolutions as comments, not closures.
- Respect the project's AGENTS.md rules (additive edits, no hard-wrapped lines, no transient values like test counts/commit hashes/IPs, repo-relative or `~` paths, vault vocabulary never enters code).

### 2. Durable facts only

Refresh `AGENTS.md`/`CONTEXT.md`/`LESSONS.org` **only** if the session produced a genuinely new durable fact: a workflow change, a stable decision, a lesson that bit. Lessons follow the Tier-0 format (symptom / decisive fact / rule / check / provenance) and start *unconfirmed*. Skip anything transient or snapshot-y. If nothing qualifies, change nothing — say so.

### 3. Handoff report

Write a short report to the project's `reports/` (or the project's documented handoff location) **only if** work is unfinished or the next session will need context it can't cheaply reconstruct: what was attempted, current state, exact next steps, open blockers, files/paths to resume from. No dangling references — every ticket number, path, and status in the report must match the board as just updated.

### 4. Next-session message

End with a short message the user can paste to start the next session, e.g.:

> continue <project>: resume ticket <NN-slug> at <step>; blocker <X> resolved/pending — see reports/<file>.org

Then remind the user to commit (git and ticket-closing are user-owned).
