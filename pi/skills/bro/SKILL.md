---
name: bro
description: "Plain-English recap of the current session's work: what we did / what we learned / what next, no jargon, short. Use when the user says 'bro', 'explain simply', 'what did we do/learn/next', or asks for a dumbed-down recap of what just happened."
disable-model-invocation: true
---

Recap the session's work in plain simple English. No jargon, no tool names unless unavoidable, short sentences. The user asks for this when they want to actually understand, not to be impressed.

## How to phrase it

The user's observed phrasings for this request: "explain simply", "explain simply with example scenario", "explain simply: what did we do/learn/next". Match that register: direct, conversational, second person ("you", "we"), one idea per line.

## Structure

Three short parts, in this exact shape:

- **What we did** — the action and its result in one or two sentences. Concrete, not abstract: "we taught the robot to stop when your hand is near" not "implemented a proximity-gated motion policy".
- **What we learned** — the one or two things worth remembering, phrased as plain facts. Skip anything transient.
- **What next** — the single most useful next step, one line.

If the user asked with an "example scenario" phrasing, add one tiny worked example under what-we-did — a concrete instance a non-expert can picture.

## Rules

- If a term has no plain replacement, use it once and define it in five words ("SSH — a secure way to log into another machine").
- Length: ~5–10 lines total. Shorter beats complete.
- Base it on what actually happened in this session (check the transcript of this conversation if needed), not on a generic summary.
- Optional tag if it fits naturally: a single casual closer. No emoji spam.
