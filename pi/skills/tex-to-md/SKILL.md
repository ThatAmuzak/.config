---
name: tex-to-md
description: Converts LaTeX source to a clean, self-contained Markdown translation for any reader. Strips comments, author remarks, custom macros, commands, and all TeX syntax, keeping only the pure writing plus readable headings/emphasis. Resolves citations against project .bib files into [first author et al.; title (year)] and substitutes them in line; unresolvable citations are dropped. Expects one or more .tex paths. Outputs to the current working directory.
disable-model-invocation: true
---

# TeX to Markdown

Convert LaTeX source into clean, self-contained Markdown that reads like pure prose.
This is a translation task: you read the source, strip everything non-prose, and emit
a markdown file that anyone can read without LaTeX knowledge.

## Invocation

```
/skill:tex-to-md file.tex
/skill:tex-to-md paper.tex appendix.tex
```

One or more `.tex` paths. Output always goes to the current working directory.

## Output naming

- **One input file**: `<basename>.md` (e.g. `paper.tex` → `paper.md`).
- **Multiple inputs**: one merged file named from the sorted basenames joined by
  `_`, plus `_combined.md` (e.g. `a.tex b.tex` → `a_b_combined.md`). Files are
  concatenated in that sorted order (stable sections as given in the filenames).

## What to strip (all silent, no residue)

- Comments: everything after `%` (and `%` at line start), unless it is inside a
  string you are preserving.
- Author remarks and track-changes macros (e.g. `\todo`, `\note`, `\authorcomment`,
  `\TD{...}`, `\XXX{...}`), including their braces.
- Custom commands: anything defined via `\newcommand` / `\renewcommand` /
  `\newenvironment` and the `\newcommand`-block macro names themselves.
- All `\command{...}` / `\command[...]` syntax — replace it with the content the
  command wraps, decoded to readable markdown (see below).
- Preamble and scaffolding: `\documentclass`, `\usepackage`, `\newcommand` blocks,
  `\geometry`, `\hypersetup`, `\floatsetup`, `\graphicspath`, and other config
  lines. These produce no reading content and must not appear.
- `\maketitle`, `\researchers`, and similar boilerplate calls.

## What to keep (converted to readable markdown)

- **Title:** map to a markdown `# Title` line. If a custom title/author macro holds
  the real title and author name, keep those values (see macrotal policy).
- **Authors:** a `by` line or fallback bold `**Authors**` line. Keep the actual
  names, not the macro call.
- **Abstract:** a `## Abstract` (or `> Abstract`) block when present.
- **Section commands:** `\section` → `##`, `\subsection` → `###`,
  `\subsubsection` → `####`. As paragraphs in the article/appendix body.
- **Emphasis:** `\emph`, `\textit` → `_..._`, `\textbf` → `**...**`, `\texttt` →
  `` `...` `` (inline code), `\textsc`/`\textsf`/`\textsl` → plain text.
- **Lists:** `itemize` → bullet list, `enumerate` → numbered list. Preserve nested
  depth.
- **Table of contents / reference listings:** render a `## Table of Contents` with
  clean links if trivially derivable; otherwise omit. Never carry raw syntax.
- **Citations:** see the citations section.
- **Pure prose:** preserve verbatim punctuation and natural writing style.

## Custom macro policy (readable expansion)

Custom `\newcommand` commands that expand to real reading content (words, phrases,
sentence fragments) should have their expanded, human-readable meaning kept —
do not just erase them. Decode them by the expansion's logical intent to the
closest plain-text equivalent. Commands that are pure boilerplate, layout, or
internal authoring (spacing, symbols like `\eg`, `\ie` where they silently
duplicate surrounding text) are dropped if they would not contribute usable
prose. When unsure, resolve back to the plain words the reader should see.

Do not pass through the raw macro name or braces in the output. The final document
must contain zero TeX commands.

## Citations

- Parse `\cite{key}`, `\citealt`, `\citep`, `\citet`, and multi-key citations
  (e.g. `\cite{id1,id2}`).
- Resolve the bib key against any `.bib` files you can find in the project
  (grep/scan for `.bib` under the current working directory). Parse the matching
  `@article`, `@inproceedings`, `@book`, etc. entry for:
  - first author surname,
  - full title,
  - year.
- Substitute in place as: `[First author et al.; title (year)]`
  (e.g. `[Smith et al.; A Study of Input Devices (1987)]`).
- Multiple keys in one `\cite` → produce a comma-separated list of such bracketed
  entries.
- If a key is not found in any project `.bib`, or parsing fails, **drop it silently**
  (do not leave an unresolved `\cite` and do not invent a reference).
- A `.bib` in the project is authoritative; searching the input file's own directory
  is fine if a project search is inconclusive.

## Math

Keep math as Markdown-renderable math using the standard fence style, which most
markdown engines render:

- Inline math `$x_0$` → keep as `$...$` inline.
- Display math easewrap in `$$...$$` on its own lines (remove the surrounding
  `\begin{equation*}` / `\end{equation*}` scaffolding, keep the math body).
- Do not convert math into prose or mangled text; leave the LaTeX math notation
  inside the `$...$`/`$$...$$` delimiters.

## Tables

Do not render table content. Keep a stub reference to note the table exists, e.g.
`[Table 1: caption-as-written (table content not inlined)]` — or a `> ...` note — do
not dump raw `tabular` syntax into the output. The stub signals a table was present
without polluting the prose.

## Figures

Keep a stub reference like `[Figure N: <caption as written>]` so the reader knows a
figure exists, without embedding streams or content. Follow captions but do not
inline reference/processor syntax.

## Images

Same as figures: leave a caption-backed stub, do not attempt to inline the actual
image into the markdown.

## Section ordering and merge

When multiple files are given, keep their relative order and preserve each file's
section hierarchy so the merged markdown reads as one cohesive document (reindex
figure/table/equation numbers sequentially across the merge if the sources use
numbered references).

## Confidentiality & norms

- Do not include unpublished manuscript comments or authoring remarks in the output.
  Strip them, do not paraphrase leak them.
- Never invent paper details (titles, authors, years) — only substitute a citation
  when the `.bib` entry actually provides it.

## Output

Write the final markdown file to disk in the cwd with the name per the output
naming rule. Print the output path and a one-line note of any citations that were
dropped (count) and any tables/figures left as stubs. Do not dump the full document
into chat.

## Self-check before writing

- [ ] Zero TeX commands, preambles, custom macros, or author comments remain.
- [ ] Pure prose reads naturally; emphasis and headings use markdown.
- [ ] Every resolved citation is `[First author et al.; title (year)]`.
- [ ] Unresolvable citations and author remarks silently dropped.
- [ ] Math still markdown-renders as `$/.../` or `$$...$$`, not plain words.
- [ ] Tables/figures are present as clean stub references, not raw syntax.
- [ ] Merged multi-file output is ordered and self-contained.
- [ ] No fabricated paper metadata anywhere.