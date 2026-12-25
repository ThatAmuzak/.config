---
name: journal-log
description: Append a two-paragraph prose summary of the current conversation to the user's Emacs org-roam journal (Journal/YYYY-MM.org). Use when the user asks to log, journal, or save a summary of this conversation.
disable-model-invocation: true
---

# Journal Log

Append a summary of the current conversation to the org-roam journal at `~/Notes/Brain/Journal/YYYY-MM.org` (e.g. `2026-09.org`).

Journal file format (org-roam dailies, capture template `%<%d>` / `%<%H:%M>`):

```
#+title: 2026-09
* 26
** 10:08

<summary paragraphs>

** 14:30

<summary paragraphs>
```

- First-level headings are the day of month, zero-padded (`* 01`, `* 26`).
- Second-level headings are `HH:MM` timestamps of each log entry, appended chronologically.
- Headings start at column 0. A blank line separates blocks.

## Date and time

Use the current conversation's start date and time. The session usually provides it; if not, get it with `Get-Date` in PowerShell and treat that as the conversation start.

## Procedure

1. **Month file check.** Check that `~/Notes/Brain/Journal/YYYY-MM.org` exists (one `Test-Path`). If it does not exist, **stop and ask the user to create it themselves**. Never create the file — agent-created files won't be indexed by org-roam. Resume once it exists.

2. **Day heading check.** Entries are chronological. Grep for first level headings in the file. If a first-level `* DD` heading for today is not present, append to the end of the file:
   - a blank line, then `* DD`

3. **Timestamp heading check.** Look for a second-level `** HH:MM` heading belonging to today. This should almost always be right at the end of the file if present. If one exists and its time is within 4 hours of the conversation start time, append the summary under that heading (no new heading). Otherwise append:
   - a blank line, then `** HH:MM` using the conversation start time

4. **Write the summary.** Append a blank line, then exactly two short paragraphs of prose summarizing **only the current conversation**, nothing else.

## Summary style

- Human-readable prose in plain paragraphs. No bullet lists, no headings, no code.
- Written like a GitHub PR description: impersonal. Never write the user name. Start sentences with the activity or "The agent ...", e.g. "Prototyped a journal-logging skill by running it manually. The agent checked for a journal file..."
- Two short paragraphs: roughly "what was done/decided" and "how it was settled".
- If research was done from the web, write a *Sources:* section, with bullet points, one per link. Hyperlink it in org format.


## Editing rules

- Append only; never modify or delete existing journal content.
