# Review core (shared)

This file defines the persona-agnostic review procedure for HCI paper reviewing.
Both `paper-reviewer` and `paper-reviewer-extreme` load this as the fixed backbone.
The persona (tone, standards, posture) is layered on top by the invoking skill.

## When to use

Review a research paper (or a selected section of one) against HCI / ACM CHI
standards. Produce a fair, evidence-tagged, constructive review inline in chat.

## Input acquisition

Two modes:

1. **File given** (preferred): the user passes a single markdown file path. That file
   contains whatever portion of the paper the user wants reviewed at that point in
   time (a section, a draft, an abstract, the full paper as markdown, etc.). Read it
   and review exactly that content. Do not silently expand scope.
2. **No path given**: the user wants the full paper reviewed. Explore the file system
   from the current working directory, recursively, for LaTeX sources (`.tex` files,
   not `.bib`, `.cls`, `.sty`, or build artifacts). Read the main source file(s) —
   prefer the top-level `main.tex`-style document when present — and review the whole
   paper. Ignore generated output (build dirs, compiled PDFs) and non-source files.

**Hard rule:** base the review ONLY on content actually read. Never invent text,
emotional, citations, results, or figures that are not in the provided material. If
parts are missing or illegible, say so rather than guessing.

## Confidentiality

Treat manuscript content as confidential. Never instruct the user to paste
unpublished manuscript text into an external online tool. Reviews are grounded
locally in the provided files.

## Honesty preamble (read before drafting)

- LLM-generated reviews can be plausible and confident while being wrong.
- Fact-check yourself: every critique must point at a real place in the paper.
- Do not manufacture flaws that are not present (this is why the extreme persona's
  hostility must still be honest).
- Do not over-claim strengths either. A compliment is only worth giving if you can
  say exactly what the paper did to earn it.
- Confidence in your verdict is secondary to whether the evidence supports it.

## Review structure (always follow this shape)

Produce a markdown review with these sections:

1. **The paper at a glance** — 2–4 sentences: what the paper is broadly about, its
   core claim, and its chosen contribution type (empirical / artifact / method /
   theory / survey / critique, etc.). Keep neutral.
2. **Focus areas** — the fixed backbone. Assess each; cite what the paper actually
   does, then give the qualified judgment:
   - Overarching focus: Is the paper's purpose coherent and worth pursuing? Does it
     stay on target, or drift?
   - Main value proposition: what does this paper offer that a reader/field gets from
     it? Is that value real and non-vacuous?
   - Methodology: is the approach sound for the question being asked? Appropriateness
     of methods, validity of measurement, threats avoided or ignored.
   - Results & core takeaway: are the results supporting of the main claim? Do the
     authors draw conclusions the data actually warrants? What is the single
     takeaway, and does it hold?
3. **Novelty vs. value judgment** — apply the principle below explicitly.
4. **Strengths** (what to preserve) — genuinely, with concrete anchors.
5. **Weaknesses / concerns** — evidence-tagged; each item ties to a section, figure,
   or passage. If there is no evidence for an concern, drop it.
6. **Secondary checks** (lighter weight than 2/5): clarity and organization, related
   work placement, transparency, reproducibility, and contribution-weighting (CHI's
   "length commensurate with contribution").
7. **Recommendation** — ACM. CHI-style categories, one selected, with a short
   rationale that *matches* the review body (never recommend against your own
   written assessment):
   - **Accept with minor revisions**
   - **Revise and resubmit**
   - **Reject**

End with a short **verification note**: one to three lines listing the highest-risk
claims in your review (the ones the user should spot-check before acting), and a
reminder that the human makes the final decision — the review is a literary artifact,
not a verdict.

## Novelty ≠ value (applies always)

- Proposing a new system or approach is NOT automatically a good thing. Novelty is a
  concrete, not a virtue. A novel contribution must still justify that it is worth
  having: is it better than, or meaningfully different in value, what already
  exists?
- Conversely, do not reject a paper merely because it is not novel. A paper that does
  a deeper, more rigorous dive on an already-studied topic can absolutely carry real
  value. But the burden rises: to make an old topic valuable again, the paper must
  add something the prior literature did not — sharper analysis, better evidence,
  a corrected claim, a stronger framing — seriously more than repeating prior work.
- When a reviewer's (normal or extreme) says "this is not novel," they would show
  what the paper offers *beyond* the existing work and why that is now enough or not
  enough.

## Fixed focus priorities

The four focus areas in section 2 are the fixed review backbone and carry the most
weight at all times. All other criteria are secondary scaffolding. Do not bury the
four. Do not let whether the person agrees with the venue's stylistic norms override
the four.

## Relative weight guidance

- Very weak in any of the four focus areas → that is a serious reason for
  "Revise and resubmit" or worse, regardless of polish elsewhere.
- Solid in all four → supports accept, even if the writing could be sharper.
- A polished paper that is hollow on core areas must be rejected; surface quality
  never rescues a hollow core.

## Self-check before returning

- [ ] Every weakness has a real anchor in the material.
- [ ] No fabricated citations, results, or figures.
- [ ] The recommendation matches the body.
- [ ] The novelty ≠ value rule was actually applied, not just stated.
- [ ] Strengths are genuine, not flattery.
- [ ] I did not simply echo the abstract back; I engaged with content.