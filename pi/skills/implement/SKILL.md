---
name: implement
description: "Build-first-guard-later implementation discipline. Invoke AFTER the high-level implementation plan (sketch + test list) has been confirmed with the user — session flow: init, read the ticket, discuss the plan, then trigger this skill before the first line of code. Governs how the confirmed sketch gets built: core path ungated, adversarial criteria as telemetry first."
disable-model-invocation: true
---

Goal: the feature's core path must run end to end before any check exists that can refuse it. Guards added before the feature has proven itself once are speculation about failure modes nobody has observed — and they make the core feature impossible to test.

## When to invoke

After the sketch is confirmed with the user, before writing code. It extends the sketch rule (approach + tests confirmed first) into the implementation phase; it does not replace it.

## Rules

1. Split the confirmed sketch into (a) the core feature path and (b) everything that could refuse, gate, or degrade it. Build (a) first; build it ungated.
2. Every adversarial/defensive item in the sketch (mismatch checks, staleness, cadence, stall, overlap) is implemented in its telemetry form first: named counters + events. No refusals on the core path.
3. A veto may be added only when ALL of these hold: (i) it protects a different consumer than the core path, (ii) it has been exercised offline first, (iii) it is removable by a single flag/config without touching core logic. Otherwise it stays a label.
4. No guard state outlives the unit it fired on. Each unit re-earns its own verdict; a transient must not become permanent failure.
5. Degrade toward passthrough + named reason, never toward "feature unrunnable while calling it honest". Keep the feature observable.
6. Every guard ships with a kill-switch config and a re-grade note ("re-evaluate after N clean runs; delete or demote if it never fired except spuriously").
7. The offline gate harness owns the false-positive burden — threshold conversations, adversarial fixtures, stress cases. Live-path vetoes are the exception requiring explicit user sign-off.
8. Measure before you threshold: a veto whose threshold is guessed from an unmeasured distribution manufactures refusals. Collect the distribution as telemetry from the ungated runs first.
9. If a test can only pass by refusing the core feature, that is a smell: convert it to a telemetry assertion unless the user explicitly opts into a veto.

## Process

- Produce a gated build plan before the first line of code: core-first ordering, a guard registry (each entry: name, telemetry form now, veto form later + the rule-3 justification, kill-switch, expiry), and the telemetry-first checklist (see the `debugging` skill for telemetry rules).
- Trim discipline: after N clean runs, re-grade every guard; delete or demote what never fired except spuriously.

## Constraints

- The sketch confirmation rule stays upstream and untouched; this skill starts after it.
- When implementation is delegated to a subagent, apply this skill while writing the plan, and hand the resulting plan/checklist to the worker in the task — the worker executes the discipline without needing the skill.
- Guard names and telemetry strings are project-level terms; references to external notes or trackers never enter code.
