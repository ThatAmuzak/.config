const SUPERSCRIPT_MAP = {
  "0": "⁰",
  "1": "¹",
  "2": "²",
  "3": "³",
  "4": "⁴",
  "5": "⁵",
  "6": "⁶",
  "7": "⁷",
  "8": "⁸",
  "9": "⁹",
  "+": "⁺",
  "-": "⁻",
  "−": "⁻",
  "=": "⁼",
  "(": "⁽",
  ")": "⁾",
  a: "ᵃ",
  b: "ᵇ",
  c: "ᶜ",
  d: "ᵈ",
  e: "ᵉ",
  f: "ᶠ",
  g: "ᵍ",
  h: "ʰ",
  i: "ⁱ",
  j: "ʲ",
  k: "ᵏ",
  l: "ˡ",
  m: "ᵐ",
  n: "ⁿ",
  o: "ᵒ",
  p: "ᵖ",
  r: "ʳ",
  s: "ˢ",
  t: "ᵗ",
  u: "ᵘ",
  v: "ᵛ",
  w: "ʷ",
  x: "ˣ",
  y: "ʸ",
  z: "ᶻ",
  A: "ᴬ",
  B: "ᴮ",
  D: "ᴰ",
  E: "ᴱ",
  G: "ᴳ",
  H: "ᴴ",
  I: "ᴵ",
  J: "ᴶ",
  K: "ᴷ",
  L: "ᴸ",
  M: "ᴹ",
  N: "ᴺ",
  O: "ᴼ",
  P: "ᴾ",
  R: "ᴿ",
  T: "ᵀ",
  U: "ᵁ",
  V: "ⱽ",
  W: "ᵂ",
  "′": "′",
};

const SUBSCRIPT_MAP = {
  "0": "₀",
  "1": "₁",
  "2": "₂",
  "3": "₃",
  "4": "₄",
  "5": "₅",
  "6": "₆",
  "7": "₇",
  "8": "₈",
  "9": "₉",
  "+": "₊",
  "-": "₋",
  "−": "₋",
  "=": "₌",
  "(": "₍",
  ")": "₎",
  a: "ₐ",
  e: "ₑ",
  h: "ₕ",
  i: "ᵢ",
  j: "ⱼ",
  k: "ₖ",
  l: "ₗ",
  m: "ₘ",
  n: "ₙ",
  o: "ₒ",
  p: "ₚ",
  r: "ᵣ",
  s: "ₛ",
  t: "ₜ",
  u: "ᵤ",
  v: "ᵥ",
  x: "ₓ",
};

const BLACKBOARD_MAP = {
  C: "ℂ",
  E: "𝔼",
  F: "𝔽",
  H: "ℍ",
  N: "ℕ",
  P: "ℙ",
  Q: "ℚ",
  R: "ℝ",
  Z: "ℤ",
};

const TEX_COMMANDS = {
  // Lowercase Greek
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ϵ",
  varepsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  vartheta: "ϑ",
  iota: "ι",
  kappa: "κ",
  varkappa: "ϰ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  pi: "π",
  varpi: "ϖ",
  rho: "ρ",
  varrho: "ϱ",
  sigma: "σ",
  varsigma: "ς",
  tau: "τ",
  upsilon: "υ",
  phi: "ϕ",
  varphi: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  // Uppercase Greek
  Gamma: "Γ",
  Delta: "Δ",
  Theta: "Θ",
  Lambda: "Λ",
  Xi: "Ξ",
  Pi: "Π",
  Sigma: "Σ",
  Upsilon: "Υ",
  Phi: "Φ",
  Psi: "Ψ",
  Omega: "Ω",
  // Operators & arithmetic
  times: "×",
  div: "÷",
  cdot: "·",
  pm: "±",
  mp: "∓",
  ast: "∗",
  star: "⋆",
  circ: "∘",
  bullet: "•",
  oplus: "⊕",
  ominus: "⊖",
  otimes: "⊗",
  oslash: "⊘",
  odot: "⊙",
  setminus: "∖",
  // Relations
  le: "≤",
  leq: "≤",
  ge: "≥",
  geq: "≥",
  ne: "≠",
  neq: "≠",
  lt: "<",
  gt: ">",
  ll: "≪",
  gg: "≫",
  approx: "≈",
  equiv: "≡",
  sim: "∼",
  simeq: "≃",
  cong: "≅",
  propto: "∝",
  doteq: "≐",
  perp: "⊥",
  parallel: "∥",
  mid: "∣",
  nmid: "∤",
  // Sets & logic
  in: "∈",
  notin: "∉",
  ni: "∋",
  subset: "⊂",
  subseteq: "⊆",
  subsetneq: "⊊",
  supset: "⊃",
  supseteq: "⊇",
  supsetneq: "⊋",
  cup: "∪",
  cap: "∩",
  emptyset: "∅",
  varnothing: "∅",
  forall: "∀",
  exists: "∃",
  nexists: "∄",
  land: "∧",
  wedge: "∧",
  lor: "∨",
  vee: "∨",
  neg: "¬",
  lnot: "¬",
  top: "⊤",
  bot: "⊥",
  therefore: "∴",
  because: "∵",
  // Arrows
  to: "→",
  rightarrow: "→",
  leftarrow: "←",
  gets: "←",
  leftrightarrow: "↔",
  Rightarrow: "⇒",
  implies: "⇒",
  Leftarrow: "⇐",
  Leftrightarrow: "⇔",
  iff: "⇔",
  mapsto: "↦",
  uparrow: "↑",
  downarrow: "↓",
  updownarrow: "↕",
  nearrow: "↗",
  searrow: "↘",
  swarrow: "↙",
  nwarrow: "↖",
  // Misc symbols
  infty: "∞",
  partial: "∂",
  nabla: "∇",
  degree: "°",
  prime: "′",
  angle: "∠",
  triangle: "△",
  square: "□",
  dots: "…",
  ldots: "…",
  cdots: "⋯",
  vdots: "⋮",
  ddots: "⋱",
  ell: "ℓ",
  hbar: "ℏ",
  Re: "ℜ",
  Im: "ℑ",
  aleph: "ℵ",
  langle: "⟨",
  rangle: "⟩",
  lceil: "⌈",
  rceil: "⌉",
  lfloor: "⌊",
  rfloor: "⌋",
  lbrace: "{",
  rbrace: "}",
  Vert: "‖",
  quad: "  ",
  qquad: "    ",
  // Well-known upright functions
  sin: "sin",
  cos: "cos",
  tan: "tan",
  cot: "cot",
  sec: "sec",
  csc: "csc",
  arcsin: "arcsin",
  arccos: "arccos",
  arctan: "arctan",
  sinh: "sinh",
  cosh: "cosh",
  tanh: "tanh",
  log: "log",
  ln: "ln",
  exp: "exp",
  min: "min",
  max: "max",
  sup: "sup",
  inf: "inf",
  arg: "arg",
  det: "det",
  dim: "dim",
  ker: "ker",
  deg: "deg",
  gcd: "gcd",
  lcm: "lcm",
  mod: "mod",
  bmod: "mod",
  Pr: "Pr",
};

const UPRIGHT_WORDS = new Set([
  "sin", "cos", "tan", "cot", "sec", "csc",
  "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh",
  "log", "ln", "exp", "min", "max", "sup", "inf",
  "arg", "det", "dim", "ker", "deg", "gcd", "lcm", "mod", "Pr",
]);

const COMPLEX_INLINE_RE =
  /\\(?:frac|dfrac|tfrac|cfrac|sum|int|iint|iiint|oint|prod|coprod|sqrt|lim|limsup|liminf|binom|dbinom|tbinom|overset|underset|stackrel|underbrace|overbrace|bigcup|bigcap|bigoplus|bigotimes|bigsqcup|bigvee|bigwedge|begin)(?![A-Za-z])/;

const STRIP_SIZING_RE = /\\(?:left|right|big|Big|bigg|Bigg|bigl|bigr|Bigl|Bigr|biggl|biggr|Biggl|Biggr|bigm|Bigm|displaystyle|textstyle|scriptstyle|scriptscriptstyle)\b/g;

export function isComplexInlineMath(tex) {
  return COMPLEX_INLINE_RE.test(String(tex || ""));
}

function readBraceGroup(str, startIdx) {
  if (str[startIdx] !== "{") return null;
  let depth = 0;
  for (let i = startIdx; i < str.length; i++) {
    const ch = str[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return { content: str.slice(startIdx + 1, i), end: i + 1 };
      }
    }
  }
  return null;
}

function mapChars(text, map) {
  let out = "";
  for (const ch of String(text || "")) {
    if (Object.prototype.hasOwnProperty.call(map, ch)) {
      out += map[ch];
    } else {
      return null;
    }
  }
  return out;
}

function replaceTexTokens(raw, opts = {}) {
  let s = String(raw || "");
  s = s.replace(STRIP_SIZING_RE, "");
  // Handle common braced commands first (supports simple nesting inside).
  s = s.replace(/\\mathbb\s*\{([A-Za-z]+)\}/g, (_m, inner) =>
    inner
      .split("")
      .map((c) => BLACKBOARD_MAP[c] || c)
      .join("")
  );
  s = s.replace(/\\(?:text|mathrm|textrm|operatorname|mathbf|mathit|mathsf|mathtt|mathcal)\s*/g, (m) => {
    const kind = m.trim().slice(1);
    return `\u0001${kind}\u0002`;
  });

  // Parse character by character to preserve upright \text{...} segments and handle scripts cleanly.
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\u0001") {
      const endKind = s.indexOf("\u0002", i + 1);
      if (endKind !== -1 && s[endKind + 1] === "{") {
        const kind = s.slice(i + 1, endKind);
        const grp = readBraceGroup(s, endKind + 1);
        if (grp) {
          const inner = grp.content
            .replace(/\\([{}_%&#$])/g, "$1")
            .replace(/\\[,;:! ]/g, " ");
          if (kind === "mathit") {
            tokens.push({ kind: "text", text: inner, italic: true });
          } else {
            tokens.push({ kind: "upright", text: inner });
          }
          i = grp.end;
          continue;
        }
      }
      i += 1;
      continue;
    }

    const ch = s[i];
    if (ch === "\\") {
      const next = s[i + 1];
      if (next === undefined) {
        i += 1;
        continue;
      }
      if (next === "," || next === ";" || next === ":" || next === " ") {
        tokens.push({ kind: "other", text: " " });
        i += 2;
        continue;
      }
      if (next === "!") {
        i += 2;
        continue;
      }
      if (next === "{" || next === "}" || next === "%" || next === "$" || next === "&" || next === "#" || next === "_") {
        tokens.push({ kind: "other", text: next });
        i += 2;
        continue;
      }
      if (next === "\\") {
        tokens.push({ kind: "other", text: " " });
        i += 2;
        continue;
      }
      const cmdMatch = /^\\([A-Za-z]+)/.exec(s.slice(i));
      if (cmdMatch) {
        const cmd = cmdMatch[1];
        if (Object.prototype.hasOwnProperty.call(TEX_COMMANDS, cmd)) {
          const mapped = TEX_COMMANDS[cmd];
          tokens.push({
            kind: UPRIGHT_WORDS.has(cmd) ? "upright" : "other",
            text: mapped,
          });
        } else {
          tokens.push({ kind: "other", text: cmd });
        }
        i += cmdMatch[0].length;
        // Swallow single space after control word only if next is letter? Actually keep space for readability
        continue;
      }
      tokens.push({ kind: "other", text: next });
      i += 2;
      continue;
    }

    if (ch === "^" || ch === "_") {
      const isSup = ch === "^";
      const map = isSup ? SUPERSCRIPT_MAP : SUBSCRIPT_MAP;
      let rawArg = "";
      let endIdx = i + 1;
      // Skip whitespace between ^/_ and argument
      while (endIdx < s.length && (s[endIdx] === " " || s[endIdx] === "\t")) endIdx += 1;
      if (s[endIdx] === "{") {
        const grp = readBraceGroup(s, endIdx);
        if (grp) {
          rawArg = replaceTexTokens(grp.content, { plain: true });
          endIdx = grp.end;
        }
      } else if (s[endIdx] === "\\") {
        const cmdMatch = /^\\([A-Za-z]+)/.exec(s.slice(endIdx));
        if (cmdMatch) {
          const cmd = cmdMatch[1];
          rawArg = Object.prototype.hasOwnProperty.call(TEX_COMMANDS, cmd) ? TEX_COMMANDS[cmd] : cmd;
          endIdx += cmdMatch[0].length;
        } else if (endIdx + 1 < s.length) {
          rawArg = s[endIdx + 1];
          endIdx += 2;
        }
      } else if (endIdx < s.length) {
        rawArg = s[endIdx];
        endIdx += 1;
      }

      const trimmedArg = rawArg.replace(/\s+/g, "");
      if (trimmedArg === "°" || rawArg.trim() === "°") {
        tokens.push({ kind: "script", text: "°" });
      } else {
        const mapped = trimmedArg ? mapChars(trimmedArg, map) : null;
        if (mapped !== null) {
          tokens.push({ kind: "script", text: mapped });
        } else if (trimmedArg) {
          const fallback = isSup
            ? trimmedArg.length > 1
              ? `^(${trimmedArg})`
              : `^${trimmedArg}`
            : trimmedArg.length > 1
              ? `_${trimmedArg}`
              : `_${trimmedArg}`;
          tokens.push({ kind: "other", text: fallback });
        }
      }
      i = endIdx;
      continue;
    }

    if (ch === "{" || ch === "}") {
      i += 1;
      continue;
    }

    if (ch === "*") {
      tokens.push({ kind: "other", text: opts.plain ? "*" : "∗" });
      i += 1;
      continue;
    }

    if (ch === "-" && !opts.plain) {
      tokens.push({ kind: "other", text: "−" });
      i += 1;
      continue;
    }

    tokens.push({ kind: "raw", text: ch });
    i += 1;
  }

  // Merge raw/script tokens so simple italic formatting wraps variable runs cleanly.
  if (opts.plain) {
    return tokens.map((t) => t.text).join("").replace(/\s+/g, " ").trim();
  }

  let out = "";
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok.kind === "raw" && /[A-Za-z]/.test(tok.text)) {
      let varRun = "";
      while (idx < tokens.length && tokens[idx].kind === "raw" && /[A-Za-z]/.test(tokens[idx].text)) {
        varRun += tokens[idx].text;
        idx += 1;
      }
      // Attach trailing unicode super/subscripts inside the same italic span for clean CommonMark output.
      let scriptTail = "";
      while (idx < tokens.length && tokens[idx].kind === "script") {
        scriptTail += tokens[idx].text;
        idx += 1;
      }
      const wrapped = UPRIGHT_WORDS.has(varRun) ? varRun : `*${varRun}${scriptTail}*`;
      out += UPRIGHT_WORDS.has(varRun) ? `${varRun}${scriptTail}` : wrapped;
      continue;
    }
    if (tok.kind === "text" && tok.italic) {
      out += `*${tok.text}*`;
      idx += 1;
      continue;
    }
    out += tok.text;
    idx += 1;
  }

  return out
    .replace(/[ \t]+/g, " ")
    .replace(/\s+([,.;:?!])/g, "$1")
    .trim();
}

export function formatInlineMathUnicode(tex, opts = {}) {
  const plain = opts.italic === false || opts.plain === true;
  const formatted = replaceTexTokens(tex, { plain });
  if (!formatted) return String(tex || "").trim();
  return formatted;
}

function isDigitChar(ch) {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isSpaceChar(ch) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function findInlineBacktickEnd(line, startIdx) {
  let tickLen = 0;
  while (startIdx + tickLen < line.length && line[startIdx + tickLen] === "`") tickLen += 1;
  if (tickLen === 0) return -1;
  let i = startIdx + tickLen;
  while (i < line.length) {
    if (line[i] === "`") {
      let run = 0;
      while (i + run < line.length && line[i + run] === "`") run += 1;
      if (run === tickLen) return i + run;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findSingleDollarEnd(line, openIdx) {
  // Opening '$' cannot be followed by whitespace or another '$'
  const next = line[openIdx + 1];
  if (!next || isSpaceChar(next) || next === "$") return -1;

  for (let i = openIdx + 1; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "\n") {
      return -1;
    }
    if (ch === "$") {
      // Closing '$' cannot be preceded by whitespace and cannot be followed by a digit (currency rule).
      const prev = line[i - 1];
      const after = line[i + 1];
      if (isSpaceChar(prev)) return -1;
      if (isDigitChar(after)) return -1;
      // Avoid matching $$ as closing delimiter for single-$
      if (after === "$") return -1;
      const inner = line.slice(openIdx + 1, i);
      if (!inner.trim()) return -1;
      return i;
    }
  }
  return -1;
}

export function parseInlineMathLine(line) {
  const src = String(line || "");
  if (!src) return [];
  const parts = [];
  let buf = "";
  let i = 0;

  const flushText = () => {
    if (buf) {
      parts.push({ type: "text", text: buf });
      buf = "";
    }
  };

  while (i < src.length) {
    const ch = src[i];

    // Inline code spans: pass through untouched.
    if (ch === "`") {
      const end = findInlineBacktickEnd(src, i);
      if (end !== -1) {
        buf += src.slice(i, end);
        i = end;
        continue;
      }
      buf += ch;
      i += 1;
      continue;
    }

    // Escaped chars (especially \$ and \\)
    if (ch === "\\") {
      const next = src[i + 1];
      if (next === "(") {
        // Find matching \) outside inline code
        const close = src.indexOf("\\)", i + 2);
        if (close !== -1) {
          const inner = src.slice(i + 2, close);
          if (inner.trim()) {
            flushText();
            parts.push({
              type: "inline-math",
              tex: inner.trim(),
              complex: isComplexInlineMath(inner),
            });
            i = close + 2;
            continue;
          }
        }
      }
      if (next === "$") {
        buf += "\\$";
        i += 2;
        continue;
      }
      if (next !== undefined) {
        buf += ch + next;
        i += 2;
        continue;
      }
      buf += ch;
      i += 1;
      continue;
    }

    // Single-$ inline math (skip $$ here; display math is handled at block level).
    if (ch === "$") {
      if (src[i + 1] === "$") {
        buf += "$$";
        i += 2;
        continue;
      }
      const prev = i > 0 ? src[i - 1] : "";
      if (prev === "$") {
        buf += ch;
        i += 1;
        continue;
      }
      const end = findSingleDollarEnd(src, i);
      if (end !== -1) {
        const inner = src.slice(i + 1, end);
        flushText();
        parts.push({
          type: "inline-math",
          tex: inner.trim(),
          complex: isComplexInlineMath(inner),
        });
        i = end + 1;
        continue;
      }
      buf += ch;
      i += 1;
      continue;
    }

    buf += ch;
    i += 1;
  }

  flushText();
  return parts;
}

function splitLineDisplayMath(line) {
  // Finds single-line $$...$$ or \[...\] outside backtick inline code spans.
  const src = String(line || "");
  const out = [];
  let buf = "";
  let i = 0;

  const flush = () => {
    if (buf) {
      out.push({ type: "text", text: buf });
      buf = "";
    }
  };

  while (i < src.length) {
    const ch = src[i];
    if (ch === "`") {
      const end = findInlineBacktickEnd(src, i);
      if (end !== -1) {
        buf += src.slice(i, end);
        i = end;
        continue;
      }
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === "\\" && src[i + 1] === "$") {
      buf += "\\$";
      i += 2;
      continue;
    }
    if (ch === "$" && src[i + 1] === "$") {
      const close = src.indexOf("$$", i + 2);
      if (close !== -1) {
        const inner = src.slice(i + 2, close);
        if (inner.trim()) {
          flush();
          out.push({ type: "math-block", tex: inner.trim() });
          i = close + 2;
          continue;
        }
      }
    }
    if (ch === "\\" && src[i + 1] === "[") {
      const close = src.indexOf("\\]", i + 2);
      if (close !== -1) {
        const inner = src.slice(i + 2, close);
        if (inner.trim()) {
          flush();
          out.push({ type: "math-block", tex: inner.trim() });
          i = close + 2;
          continue;
        }
      }
    }
    buf += ch;
    i += 1;
  }
  flush();
  return out;
}

/**
 * Splits markdown prose (may contain fenced code blocks) into segments:
 *   { type: "md", text }
 *   { type: "code", lang, code, streaming }
 *   { type: "math-block", tex, display: true }
 *   { type: "math-chip", tex, display: false }
 * Simple inline math inside md segments is formatted cleanly to Unicode/italic inline text,
 * while complex inline math (\frac, \sum, \int, \sqrt, etc.) is extracted as math-chip rows
 * so it renders crisply via MathJax SVG.
 */
export function parseMathSegments(text, opts = {}) {
  const source = String(text || "").replace(/\r\n/g, "\n");
  if (!source) return [];
  const extractComplexChips = opts.extractComplexChips !== false;
  const lines = source.split("\n");
  const segments = [];
  let mdLines = [];

  const flushMd = () => {
    if (mdLines.length === 0) return;
    const joined = mdLines.join("\n").replace(/^\n+|\n+$/g, "");
    if (joined.trim()) segments.push({ type: "md", text: joined });
    mdLines = [];
  };

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceLang = "";
  let codeLines = [];

  let inMathBlock = false;
  let mathEndDelim = "";
  let mathLines = [];

  const pushProseLine = (line) => {
    const pieces = splitLineDisplayMath(line);
    if (pieces.length === 1 && pieces[0].type === "text") {
      // Check inline math on this prose line.
      const inlineParts = parseInlineMathLine(line);
      let lineBuf = "";
      let hasChip = false;
      for (const part of inlineParts) {
        if (part.type === "text") {
          lineBuf += part.text;
        } else if (part.complex && extractComplexChips) {
          hasChip = true;
          if (lineBuf.trim()) {
            mdLines.push(lineBuf.trimEnd());
            flushMd();
          }
          lineBuf = "";
          segments.push({ type: "math-chip", tex: part.tex, display: false });
        } else {
          lineBuf += formatInlineMathUnicode(part.tex, opts);
        }
      }
      if (hasChip) {
        const tail = lineBuf.trim();
        if (tail) mdLines.push(tail);
      } else {
        mdLines.push(lineBuf);
      }
      return;
    }

    for (const piece of pieces) {
      if (piece.type === "math-block") {
        flushMd();
        segments.push({ type: "math-block", tex: piece.tex, display: true });
      } else if (piece.text.trim()) {
        pushProseLine(piece.text.trim());
      }
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (inFence) {
      const closeMatch = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        segments.push({ type: "code", lang: fenceLang, code: codeLines.join("\n"), streaming: false });
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        fenceLang = "";
        codeLines = [];
      } else {
        codeLines.push(line);
      }
      continue;
    }

    if (inMathBlock) {
      const trimmed = line.trim();
      const endIdx = trimmed.indexOf(mathEndDelim);
      if (endIdx !== -1) {
        const delimLen = mathEndDelim.length;
        const before = trimmed.slice(0, endIdx).trim();
        if (before) mathLines.push(before);
        const tex = mathLines.join("\n").trim();
        if (tex) segments.push({ type: "math-block", tex, display: true });
        inMathBlock = false;
        mathEndDelim = "";
        mathLines = [];
        const after = trimmed.slice(endIdx + delimLen).trim();
        if (after) pushProseLine(after);
      } else {
        mathLines.push(line);
      }
      continue;
    }

    // Fenced code opener
    const fenceOpen = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceOpen) {
      const marker = fenceOpen[1];
      const info = fenceOpen[2] || "";
      if (marker[0] !== "`" || !info.includes("`")) {
        flushMd();
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        fenceLang = info.trim();
        codeLines = [];
        continue;
      }
    }

    // Multi-line display math opener: line starts with $$ or \[ and has no closing delimiter on the same line
    const trimmed = line.trim();
    if (trimmed.startsWith("$$")) {
      const closeIdx = trimmed.indexOf("$$", 2);
      if (closeIdx === -1) {
        flushMd();
        inMathBlock = true;
        mathEndDelim = "$$";
        const first = trimmed.slice(2).trim();
        mathLines = first ? [first] : [];
        continue;
      }
    } else if (trimmed.startsWith("\\[")) {
      const closeIdx = trimmed.indexOf("\\]", 2);
      if (closeIdx === -1) {
        flushMd();
        inMathBlock = true;
        mathEndDelim = "\\]";
        const first = trimmed.slice(2).trim();
        mathLines = first ? [first] : [];
        continue;
      }
    }

    pushProseLine(line);
  }

  if (inFence) {
    segments.push({ type: "code", lang: fenceLang, code: codeLines.join("\n"), streaming: true });
  } else if (inMathBlock) {
    // Unclosed display math (e.g. during streaming): emit as prose/fallback rather than dropping text.
    const openDelim = mathEndDelim === "\\]" ? "\\[" : "$$";
    mdLines.push(`${openDelim}\n${mathLines.join("\n")}`);
    flushMd();
  } else {
    flushMd();
  }

  return segments;
}

/**
 * Computes a deterministic cache key for a MathJax render request.
 */
export function buildMathCacheKey(tex, display, color, fontSize) {
  const normColor = String(color || "#c0caf5").trim().toLowerCase();
  const normSize = Number.isFinite(fontSize) ? Math.round(fontSize * 10) / 10 : 13;
  const d = display ? "1" : "0";
  return `${d}|${normColor}|${normSize}|${String(tex || "").trim()}`;
}

/**
 * Formats markdown prose for inline math ONLY (keeps display blocks untouched).
 * Useful for converting simple inline math in user/assistant markdown while leaving code spans intact.
 */
export function formatInlineMathInMarkdown(text, opts = {}) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  const out = [];
  for (const line of lines) {
    if (!inFence) {
      const open = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
      if (open && (open[1][0] !== "`" || !(open[2] || "").includes("`"))) {
        inFence = true;
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        out.push(line);
        continue;
      }
      const inlineParts = parseInlineMathLine(line);
      out.push(
        inlineParts
          .map((p) => (p.type === "text" ? p.text : formatInlineMathUnicode(p.tex, opts)))
          .join("")
      );
    } else {
      const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      out.push(line);
    }
  }
  return out.join("\n");
}
