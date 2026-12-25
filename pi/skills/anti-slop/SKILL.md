---
name: anti-slop
description: Whole-repo static-analysis audit for AI-generated code slop in evolving codebases (grounded in slop-code-bench). Finds verbosity/waste, structural erosion, complexity hotspots, defensive anti-patterns, clone bloat, and navigation-hurting organization issues. Read-only audit; does not apply fixes.
disable-model-invocation: true
---

# Anti-Slop Audit

Read-only static-analysis audit of a codebase for the two failure modes that accumulate as an AI-assisted repo evolves across iterations: **verbosity** (bloat, waste, duplication, noise) and **erosion** (complexity concentration, coupling, abstraction rot, obscured errors).

Do not edit any files in the target repo. Write any throwaway AST/graph analysis scripts in `/tmp/` only.

## Step 1: Run static measurements

Before reading files subjectively, measure the codebase directly (using `ruff` with read-only checks and a quick Python AST script in `/tmp/` for Python repos, or equivalent static tools for other languages):

1. **Complexity & erosion mass**: compute per-function SLOC, cyclomatic complexity (CC), max nesting depth, and erosion mass (`CC * sqrt(SLOC)`). Flag functions with `CC > 10` (high) or `CC > 30` (extreme), nesting depth `> 4`, and files/classes that concentrate disproportionate mass ("god functions" / "god modules").
2. **Waste & fragmentation**: find:
   - Single-use functions (`<= 1` call site, excluding real entry points, callbacks, protocol hooks, and tests).
   - Trivial pass-through wrappers (functions/methods whose body only forwards arguments or delegates to one call).
   - Single-method classes (excluding dataclasses/protocols/exceptions) that should be plain functions.
   - Over-fragmented tiny modules (files exporting one small helper or split arbitrarily without a real boundary).
   - Unused or single-use throwaway variables that obscure flow rather than clarify it.
3. **Lint / hygiene signals** (e.g., `ruff check --select ERA,BLE,E722,PGH,C90,PLR,SIM,RET,ARG,F,B --no-fix` where applicable):
   - Commented-out code (`ERA`), blanket `# noqa` / `# type: ignore` (`PGH`), blind/bare `except` (`BLE`, `E722`), unused args/imports (`ARG`, `F`), collapsible branches/returns (`SIM`, `RET`), too-many-branches/args/statements (`PLR`).
4. **Module dependency graph**: build the internal import graph. Flag:
   - Import cycles (size `>= 2`).
   - High fan-out / hub modules that pull in everything and make navigation hard.
   - Split seams where two modules own overlapping responsibilities (e.g., two config loaders, two pose/state types, two clocks or registries).
5. **Clones & parallel drift**: look for duplicated multi-statement blocks across modules, copy-pasted boilerplate that evolved differently, and dead/accepted-and-ignored config keys.

## Step 2: Inspect the flagged hotspots against the rubric

Read the highest-signal files and categorize findings under these tags:

- `erosion:` god function/class (`CC > 10`, deep nesting, `if/else` ladders, tangled state) that should be decomposed along real seams.
- `waste:` single-use helper, trivial wrapper, single-method class, dead/speculative code, unused scaffolding, or commented-out code.
- `clone:` duplicated logic across modules that should have one shared home (or one data-driven table).
- `defensive:` blind `except Exception`, silent fallback hiding real bugs, redundant runtime `isinstance`/`getattr` casts on known types, or unreachable error branches.
- `coupling:` circular imports, leaky boundaries, split seams (same concept owned in two places), or inverted dependencies that hurt human and agent navigation.
- `noise:` docstrings/comments that restate obvious code, stale comments contradicting implementation, blanket suppressions, or inconsistent naming/config sprawl.

## Step 3: Output format

Structure the report concisely so a maintainer can act on it directly:

1. **Scorecard (numbers)**: total files, total SLOC, top 10 functions by erosion mass (`CC * sqrt(SLOC)`), count of `CC > 10` functions, import cycles (if any), and top ruff signal counts.
2. **Ranked findings (highest impact first)**: group by severity (`High`, `Medium`, `Low`). Each item:
   - `<tag> <what is wrong and why it hurts readability/evolution>. <concrete fix>. [path:line]`
3. **Organization & navigation map**: short bullets on where module boundaries are blurry, where data/config schemas are scattered, and what structural consolidation would make the repo easiest for humans and agents to navigate.
4. **Keep / do not touch**: brief note of complex-looking code that is *legitimately* complex (wire protocols, state machines, hardware timing) so a cleanup pass does not break real contracts.

## Boundaries

- Static analysis and code reading only — apply zero edits to the target repo.
- Distinguish real entry points, ROS/framework callbacks, and test fixtures from dead/single-use code; never flag a framework hook as dead without checking its registration.
- Do not recommend adding new abstractions just to reduce line counts — prefer flattening, merging, and deleting over introducing extra indirection.
