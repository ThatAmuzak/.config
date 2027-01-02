import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFlatRows,
  collectUnresolvedMathItems,
} from "../format.js";
import {
  buildMathCacheKey,
  formatInlineMathUnicode,
  isComplexInlineMath,
  parseInlineMathLine,
  parseMathSegments,
} from "../math.js";
import { rowHeightSig } from "../scroll-window.js";

test("parseMathSegments parses single-line and multi-line display math with $$ and \\[...\\]", () => {
  const src = [
    "Intro paragraph.",
    "$$E = mc^2$$",
    "Middle text.",
    "$$",
    "\\sum_{i=1}^n i = \\frac{n(n+1)}{2}",
    "$$ trailing words",
    "\\[",
    "a^2 + b^2 = c^2",
    "\\] done.",
    "Single line \\[x + y = z\\] end.",
  ].join("\n");

  const segs = parseMathSegments(src);
  const blocks = segs.filter((s) => s.type === "math-block");
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0].tex, "E = mc^2");
  assert.equal(blocks[1].tex, "\\sum_{i=1}^n i = \\frac{n(n+1)}{2}");
  assert.equal(blocks[2].tex, "a^2 + b^2 = c^2");
  assert.equal(blocks[3].tex, "x + y = z");

  // Trailing prose after closing delimiter must not leak delimiter tokens.
  const mdText = segs.filter((s) => s.type === "md").map((s) => s.text).join("\n");
  assert.ok(mdText.includes("trailing words"));
  assert.ok(mdText.includes("done."));
  assert.ok(mdText.includes("end."));
  assert.equal(mdText.includes("$$"), false);
  assert.equal(mdText.includes("\\]"), false);
});

test("parseMathSegments excludes fenced code blocks and inline code spans", () => {
  const src = [
    "Inline code `$x^2$`, ``$$a+b$$``, and `\\[y\\]` stay untouched.",
    "```latex",
    "$$\\frac{1}{2}$$",
    "Here is $x + y$ inside fence.",
    "```",
    "~~~md",
    "\\[E = mc^2\\]",
    "~~~",
    "Outside $x$ renders.",
  ].join("\n");

  const segs = parseMathSegments(src);
  assert.equal(segs.filter((s) => s.type === "math-block").length, 0);
  assert.equal(segs.filter((s) => s.type === "math-chip").length, 0);

  const codes = segs.filter((s) => s.type === "code");
  assert.equal(codes.length, 2);
  assert.ok(codes[0].code.includes("$$\\frac{1}{2}$$"));
  assert.ok(codes[1].code.includes("\\[E = mc^2\\]"));

  const mds = segs.filter((s) => s.type === "md");
  assert.ok(mds[0].text.includes("`$x^2$`"));
  assert.ok(mds[0].text.includes("``$$a+b$$``"));
  assert.ok(mds[0].text.includes("`\\[y\\]`"));
  assert.ok(mds[1].text.includes("*x*"));
});

test("parseInlineMathLine does not match currency or escaped dollars", () => {
  const currencyCases = [
    "It costs $5.",
    "Price is $12.50 today.",
    "Total is $12.50 / $10.00 after discount.",
    "Range is $5 or $12.50 depending on tier.",
    "Between $5.00-$10.00 per month.",
    "Paid $5, tax $2, tip $1.",
    "Escaped \\$x\\$ is literal.",
    "Two lines $10\nand $20 should not pair.",
  ];
  for (const line of currencyCases) {
    const parts = parseInlineMathLine(line);
    const mathParts = parts.filter((p) => p.type === "inline-math");
    assert.equal(mathParts.length, 0, `unexpected match in: ${JSON.stringify(line)} -> ${JSON.stringify(mathParts)}`);
  }

  // Real inline math using both $...$ and \(...\) still matches.
  const valid = parseInlineMathLine("Let $x$, $y$, and \\(x^2 + y^2\\) be real.");
  const mathParts = valid.filter((p) => p.type === "inline-math").map((p) => p.tex);
  assert.deepEqual(mathParts, ["x", "y", "x^2 + y^2"]);
});

test("formatInlineMathUnicode formats simple inline math with Unicode symbols and italic variables", () => {
  assert.equal(formatInlineMathUnicode("x"), "*x*");
  assert.equal(formatInlineMathUnicode("y"), "*y*");
  assert.equal(formatInlineMathUnicode("x^2 + y^2"), "*x²* + *y²*");
  assert.equal(formatInlineMathUnicode("\\alpha \\le \\beta"), "α ≤ β");
  assert.equal(formatInlineMathUnicode("2 \\times 3 \\pm 1"), "2 × 3 ± 1");
  assert.equal(formatInlineMathUnicode("a \\to b"), "*a* → *b*");
  assert.equal(formatInlineMathUnicode("x_1 + x_2"), "*x₁* + *x₂*");
  assert.equal(formatInlineMathUnicode("\\mathbb{R}^n"), "ℝⁿ");
  assert.equal(formatInlineMathUnicode("x + \\text{cost}"), "*x* + cost");
});

test("isComplexInlineMath detects complex constructs and parseMathSegments extracts math-chip rows", () => {
  const complex = [
    "\\frac{a}{b}",
    "\\sum_{i=1}^n x_i",
    "\\int_0^1 x\\,dx",
    "\\prod_{k=1}^n k",
    "\\sqrt{x + 1}",
    "\\lim_{x \\to 0} \\frac{\\sin x}{x}",
    "\\begin{pmatrix} 1 & 0 \\\\ 0 & 1 \\end{pmatrix}",
    "\\binom{n}{k}",
    "\\overset{a}{b}",
    "\\underset{a}{b}",
  ];
  for (const tex of complex) {
    assert.equal(isComplexInlineMath(tex), true, `expected complex: ${tex}`);
  }

  const simple = ["x", "y", "x^2 + y^2", "\\alpha + \\beta", "x \\le y", "a \\to b"];
  for (const tex of simple) {
    assert.equal(isComplexInlineMath(tex), false, `expected simple: ${tex}`);
  }

  const segs = parseMathSegments("Value is $\\frac{1}{2}$ and also $x^2$.");
  assert.equal(segs.length, 3);
  assert.equal(segs[0].type, "md");
  assert.equal(segs[1].type, "math-chip");
  assert.equal(segs[1].tex, "\\frac{1}{2}");
  assert.equal(segs[2].type, "md");
  assert.ok(segs[2].text.includes("*x²*"));
});

test("buildFlatRows handles math-block/math-chip rows, scaling, sent user markdown+math+code, STEER badge, and media", () => {
  const mathColor = "#c0caf5";
  const mathFontSize = 13;
  const dispTex = "\\frac{a}{b}";
  const dispKey = buildMathCacheKey(dispTex, true, mathColor, mathFontSize);
  const chipTex = "\\sum_{i=1}^n i";
  const chipKey = buildMathCacheKey(chipTex, false, mathColor, mathFontSize);

  const mathCache = new Map([
    [dispKey, { path: "data/agent-daemon/media-cache/math/disp.svg", width: 800, height: 200 }],
  ]);
  const fileExistsCache = new Map([["c:/repo/src/app.js", { exists: true, isFile: true }]]);
  const mediaMeta = new Map([
    [
      "c:/tmp/pic.png",
      {
        kind: "image",
        path: "C:/tmp/pic.png",
        previewPath: "data/agent-daemon/media-cache/pic.png",
        mimeType: "image/png",
        name: "pic.png",
        sizeBytes: 1024,
        width: 200,
        height: 100,
        exists: true,
      },
    ],
  ]);

  const items = [
    {
      id: "u1",
      role: "user",
      delivery: "steer",
      text: "Check `./src/app.js` with $x^2 + y^2$\n$$\\frac{a}{b}$$\n```js\nconst z = 1;\n```",
      media: [{ kind: "image", path: "C:/tmp/pic.png", name: "pic.png" }],
    },
    {
      id: "a1",
      role: "assistant",
      done: true,
      blocks: [
        { type: "text", text: "Inline $\\sum_{i=1}^n i$ and display:\n$$\\frac{a}{b}$$" },
      ],
    },
  ];

  // Unresolved math items include only the uncached chip.
  const unresolved = collectUnresolvedMathItems(items, {
    color: mathColor,
    fontSize: mathFontSize,
    mathCache,
  });
  assert.equal(unresolved.length, 1);
  assert.equal(unresolved[0].key, chipKey);
  assert.equal(unresolved[0].display, false);

  const rows = buildFlatRows(items, {
    cwd: "C:/repo",
    widthPx: 400,
    mathCache,
    mathColor,
    mathFontSize,
    fileExistsCache,
    mediaMeta,
  });

  const userRow = rows.find((r) => r.kind === "user");
  assert.ok(userRow);
  assert.equal(userRow.item.delivery, "steer");
  assert.equal(userRow.segments.length, 3);
  assert.equal(userRow.segments[0].type, "md");
  assert.ok(userRow.segments[0].text.includes("herdr-file://"));
  assert.ok(userRow.segments[0].text.includes("*x²* + *y²*"));
  assert.equal(userRow.segments[1].type, "math-block");
  assert.equal(userRow.segments[1].svgPath, "data/agent-daemon/media-cache/math/disp.svg");
  assert.ok(userRow.segments[1].svgW < 800, "wide SVG should scale down to bubble width");
  assert.equal(userRow.segments[2].type, "code");
  assert.equal(userRow.segments[2].lang, "js");

  // Sibling media card preserved
  assert.ok(rows.some((r) => r.kind === "media-card"));

  // Assistant math-chip falls back cleanly to raw TeX while unresolved
  const chipRow = rows.find((r) => r.kind === "math-chip");
  assert.ok(chipRow);
  assert.equal(chipRow.svgPath, null);
  assert.equal(chipRow.tex, chipTex);

  // Assistant math-block uses resolved SVG and changes rowHeightSig vs raw fallback
  const blockRow = rows.find((r) => r.kind === "math-block");
  assert.ok(blockRow);
  assert.equal(blockRow.svgPath, "data/agent-daemon/media-cache/math/disp.svg");
  assert.notEqual(rowHeightSig(blockRow), rowHeightSig(chipRow));
});
