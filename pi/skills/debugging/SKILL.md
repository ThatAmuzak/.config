---
name: debugging
description: "Instrument a live environment so one run's verdict is diagnosable from the data it already emitted. Invoke AFTER the high-level debugging plan has been discussed and agreed with the user — session flow: init, read the ticket, discuss the plan, then trigger this skill before instrumenting or asking for a rebuild. Use when a live run verdict is ambiguous, a counter is unexplained, or before the first live run of a new code path."
disable-model-invocation: true
---

Goal: one live run should answer the questions you will have after seeing its results — not require a second run to discover what telemetry was missing.

## When to invoke

After the debugging plan is agreed with the user, before writing instrumentation code. Trigger conditions:

- A live run's verdict is ambiguous or "not observable".
- A counter/event is unexplained, arrives late, or collides with another meaning.
- Before asking the user for another rebuild/activation — first ask "what data will the NEXT run emit that this one didn't?"
- Always, before the FIRST live run of a new code path.

## Rules

1. Every silent-skip/degrade path gets a named, counted reason BEFORE first deploy. Silence must never be ambiguous: telemetry says why a unit was skipped or passed through.
2. Emit counters at the moment of degrade/close, not only at finish/teardown.
3. Telemetry drains on the hot path, not only on callback/event paths — late-burst dumps corrupt timing analysis and get misread as live-timing evidence.
4. Throttle, but emit immediately when the reason-set changes — pure time-throttling hides the first occurrence and short transients.
5. Reason strings must be unique and unambiguous across components; one name, one meaning.
6. Validate telemetry at the boundaries: no NaN/garbage sentinels in emitted fields.
7. Pair the signals: input vs output, claimed vs actual, expected vs observed — pairwise signals let one run discriminate two failure paths instead of one.
8. Dump context ON the trigger: state flags, the last-N relevant records, and the deciding inputs at that instant.
9. The first live run carries MORE telemetry than expected; trimming later is cheap, retrospective addition costs another run.
10. Verify the observation channel itself in the pre-flight: publishers, subscriptions, receipt counters, and the environment/container the observer runs in. A working producer is not evidence that the observer receives anything.

## Process

- Before a run: enumerate every branch the new code can take; assign each a counted reason (rule 1); choose pairwise signals (rule 7); pick the drain strategy (rule 3).
- After a run: if the verdict is ambiguous, name the missing datum BEFORE proposing a fix; add it plus everything rules 1–9 imply, in one patch, rather than one datum at a time.

## Constraints

- Nothing ships without the user confirming the sketch of what gets instrumented.
- When instrumentation work is delegated to a subagent, apply this skill while writing the plan, and hand the resulting plan/checklist to the worker in the task — the worker executes the discipline without needing the skill.
- Telemetry naming follows the project's domain vocabulary; reason strings are project-level terms, never references to external notes or trackers.
