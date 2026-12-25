---
name: explore-codebase
description: Explores a software repository and explains its architecture, key components, conventions, data flow, and development workflow. Use when onboarding to an unfamiliar codebase, preparing to implement a feature, or building a reliable mental model before making changes.
disable-model-invocation: true
---

# Explore Codebase

Build a practical, evidence-based mental model of the repository without changing project files.

This workflow is for understanding how a codebase is designed, not for implementing or refactoring anything.

## Input

When invoked as:

```text
/skill:explore-codebase <area or question>
```

treat the text after the command as the exploration focus. Examples:

```text
/skill:explore-codebase
/skill:explore-codebase How is authentication implemented?
/skill:explore-codebase Focus on the billing and webhook flows
```

If no focus is given, explore the repository at a high level and identify the most important architectural areas.

## Exploration rules

- Read applicable project instructions first, including repository-level agent instructions, contribution guides, and relevant README files.
- Start with a shallow structural scan, then follow the most relevant code paths. Do not read every file indiscriminately.
- Use repository evidence rather than guessing. Distinguish observed facts from inferences.
- Prefer established patterns in the codebase over generic framework assumptions.
- Trace representative execution paths from entry points through core logic to persistence, external services, and user-facing effects.
- Inspect tests alongside implementation; tests often define the real contract.
- Check configuration, dependency manifests, schemas, migrations, generated-code boundaries, and build scripts when they affect the design.
- Use version-control history only when it helps explain an otherwise unclear design decision or convention.
- Use web research only when repository evidence is insufficient or an external library, protocol, framework, or standard needs current documentation. When using `web_search`, prefer `workflow: "none"` to avoid interactive review, and state which external claims were researched.
- Do not edit project files, create files, install dependencies, run migrations, or make state-changing operations.
- Do not confuse files found in dependencies, build output, caches, or generated artifacts with primary source unless they are relevant to the question.

## Suggested investigation sequence

Adapt this sequence to the repository and requested focus:

1. Identify the repository type, languages, frameworks, package managers, and major top-level directories.
2. Read the main README and project instructions.
3. Inspect manifests, entry points, application bootstrap, and build/test configuration.
4. Map the major layers or packages and their responsibilities.
5. Follow the focused area through its main callers, dependencies, state transitions, and outputs.
6. Inspect relevant tests, fixtures, schemas, migrations, and examples.
7. Note conventions for naming, errors, logging, configuration, dependency injection, API design, and testing.
8. Look for boundaries and risks: authentication, authorization, validation, concurrency, transactions, caching, retries, external calls, and backward compatibility.
9. Stop when the design can be explained accurately enough to guide feature work. Avoid exploration for its own sake.

## Response format

Present the result using this structure. Omit sections that genuinely do not apply.

# Codebase Context: <repository or focus>

## Executive summary

Give a concise explanation of what the system does and how its major pieces fit together.

## Architecture

Explain the main layers, modules, or services and how they depend on one another. Include a simple text diagram when useful:

```text
entry point → application/service layer → domain logic → persistence/external systems
```

## Tests and development workflow

Explain how to run the relevant tests, checks, builds, and local development commands. Identify which tests provide the strongest contract for the focused area.

## Evidence

Include the most important paths and symbols consulted. Keep this concise so the summary remains useful as session context.

## Context handoff

End with a compact 5–10 bullet summary of the facts the agent should retain for the rest of the session. Do not claim that the entire repository was understood; state the explored scope.
