import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mathjax } from "@mathjax/src/js/mathjax.js";
import { TeX } from "@mathjax/src/js/input/tex.js";
import { SVG } from "@mathjax/src/js/output/svg.js";
import { liteAdaptor } from "@mathjax/src/js/adaptors/liteAdaptor.js";
import { RegisterHTMLHandler } from "@mathjax/src/js/handlers/html.js";
import "@mathjax/src/js/input/tex/base/BaseConfiguration.js";
import "@mathjax/src/js/input/tex/ams/AmsConfiguration.js";
import "@mathjax/src/js/input/tex/boldsymbol/BoldsymbolConfiguration.js";
import "@mathjax/src/js/input/tex/cancel/CancelConfiguration.js";
import "@mathjax/src/js/input/tex/color/ColorConfiguration.js";
import "@mathjax/src/js/input/tex/mathtools/MathtoolsConfiguration.js";
import "@mathjax/src/js/input/tex/textmacros/TextmacrosConfiguration.js";
import { normalizeSlashes, toAppHomeRelative } from "./media.mjs";

const DEFAULT_COLOR = "#c0caf5";
const DEFAULT_FONT_SIZE = 13.5;
const EX_TO_PX_RATIO = 0.52;
const MAX_TEX_LENGTH = 4096;
const MAX_LRU_ENTRIES = 512;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const FOREIGN_OBJECT_RE = /<foreignObject\b/i;
const TEXT_TAG_RE = /<text[\s>/]/i;
const MJX_ERROR_RE = /data-mjx-error="([^"]*)"/i;
const MERROR_NODE_RE = /data-mml-node="merror"/i;
const SVG_EXTRACT_RE = /<svg\b[^>]*>[\s\S]*<\/svg>/i;
const WIDTH_EX_RE = /\bwidth="([+-]?(?:\d+(?:\.\d+)?|\.\d+))ex"/i;
const HEIGHT_EX_RE = /\bheight="([+-]?(?:\d+(?:\.\d+)?|\.\d+))ex"/i;
const VIEWBOX_RE = /\bviewBox="([^"]+)"/i;

const SVG_CACHE_VERSION = 1;

let _mathDoc = null;
let _adaptor = null;
const _memoryLru = new Map();

function getMathDocument() {
  if (_mathDoc && _adaptor) {
    return { doc: _mathDoc, adaptor: _adaptor };
  }
  _adaptor = liteAdaptor();
  RegisterHTMLHandler(_adaptor);
  const texInput = new TeX({
    packages: ["base", "ams", "boldsymbol", "cancel", "color", "mathtools", "textmacros"],
    formatError(_jax, err) {
      throw err;
    },
  });
  const svgOutput = new SVG({
    fontCache: "none",
    useXlink: false,
  });
  _mathDoc = mathjax.document("", {
    InputJax: texInput,
    OutputJax: svgOutput,
  });
  return { doc: _mathDoc, adaptor: _adaptor };
}

function lruGet(key) {
  if (!_memoryLru.has(key)) return undefined;
  const val = _memoryLru.get(key);
  _memoryLru.delete(key);
  _memoryLru.set(key, val);
  return val;
}

function lruSet(key, val) {
  if (_memoryLru.has(key)) _memoryLru.delete(key);
  _memoryLru.set(key, val);
  while (_memoryLru.size > MAX_LRU_ENTRIES) {
    const oldestKey = _memoryLru.keys().next().value;
    _memoryLru.delete(oldestKey);
  }
}

export function sanitizeMathColor(color) {
  const s = String(color || "").trim();
  return HEX_COLOR_RE.test(s) ? s.toLowerCase() : DEFAULT_COLOR;
}

export function sanitizeMathFontSize(fontSize) {
  const n = Number(fontSize);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_FONT_SIZE;
  return Math.max(8, Math.min(48, Math.round(n * 10) / 10));
}

export function convertExToPx(exValue, fontSize = DEFAULT_FONT_SIZE) {
  const ex = Number(exValue);
  const fsPx = sanitizeMathFontSize(fontSize);
  if (!Number.isFinite(ex) || ex <= 0) return 0;
  return Math.max(1, Math.round(ex * (fsPx * EX_TO_PX_RATIO)));
}

function decodeXmlAttr(val) {
  return String(val || "")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function computeCacheHash({ tex, display, color, fontSize }) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([SVG_CACHE_VERSION, tex, Boolean(display), color, fontSize]))
    .digest("hex");
}

function extractDimensionsFromSvg(svgStr, fontSize) {
  const openTagMatch = /<svg\b[^>]*>/i.exec(svgStr);
  const openTag = openTagMatch ? openTagMatch[0] : "";
  const wExMatch = WIDTH_EX_RE.exec(openTag);
  const hExMatch = HEIGHT_EX_RE.exec(openTag);
  if (wExMatch && hExMatch) {
    const width = convertExToPx(Number(wExMatch[1]), fontSize);
    const height = convertExToPx(Number(hExMatch[1]), fontSize);
    if (width > 0 && height > 0) return { width, height, openTag };
  }
  const vbMatch = VIEWBOX_RE.exec(openTag);
  if (vbMatch) {
    const parts = vbMatch[1].trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
      const scale = (sanitizeMathFontSize(fontSize) * EX_TO_PX_RATIO) / 442;
      return {
        width: Math.max(1, Math.round(parts[2] * scale)),
        height: Math.max(1, Math.round(parts[3] * scale)),
        openTag,
      };
    }
  }
  return { width: 0, height: 0, openTag };
}

function rewriteStandaloneSvg(rawHtml, color, fontSize) {
  const errAttrMatch = MJX_ERROR_RE.exec(rawHtml);
  if (errAttrMatch) {
    return { error: decodeXmlAttr(errAttrMatch[1]) || "Invalid TeX expression" };
  }
  if (MERROR_NODE_RE.test(rawHtml)) {
    return { error: "Invalid TeX expression" };
  }

  const svgMatch = SVG_EXTRACT_RE.exec(rawHtml);
  if (!svgMatch) {
    return { error: "MathJax did not emit an <svg> element" };
  }

  let svgStr = svgMatch[0];
  if (FOREIGN_OBJECT_RE.test(svgStr)) {
    return { error: "Unsafe SVG output: <foreignObject> is not allowed" };
  }
  if (TEXT_TAG_RE.test(svgStr)) {
    return { error: "Unsupported SVG output: <text> is not allowed" };
  }

  const { width, height } = extractDimensionsFromSvg(svgStr, fontSize);
  if (width <= 0 || height <= 0) {
    return { error: "Unable to determine rendered math SVG dimensions" };
  }

  // Replace root <svg ...> dimensions with deterministic px and remove CSS vertical-align style.
  svgStr = svgStr.replace(/<svg\b([^>]*)>/i, (_full, attrs) => {
    let next = String(attrs || "")
      .replace(/\s+width="[^"]*"/gi, "")
      .replace(/\s+height="[^"]*"/gi, "")
      .replace(/\s+style="[^"]*"/gi, "")
      .replace(/\s+focusable="[^"]*"/gi, "");
    if (!/\bxmlns\s*=/i.test(next)) {
      next = ` xmlns="http://www.w3.org/2000/svg"${next}`;
    }
    return `<svg${next} width="${width}" height="${height}">`;
  });

  // Apply explicit foreground color so stroke/fill render crisply in GPUI image() without CSS inheritance.
  svgStr = svgStr.replace(/\bcurrentColor\b/g, color);
  // Some MathJax error/color helpers might write black literals; preserve explicit colors from \color{...}.
  if (!/\bstroke="/i.test(svgStr) && !/\bfill="/i.test(svgStr)) {
    svgStr = svgStr.replace(/<g\b/i, `<g stroke="${color}" fill="${color}"`);
  }

  // Final byte-level guard against disallowed tags after rewriting.
  if (FOREIGN_OBJECT_RE.test(svgStr) || TEXT_TAG_RE.test(svgStr)) {
    return { error: "Disallowed SVG element detected" };
  }

  return { svg: svgStr, width, height };
}

function readCachedDimensions(svgPath, fontSize) {
  try {
    const content = fs.readFileSync(svgPath, "utf8");
    const openMatch = /<svg\b[^>]*>/i.exec(content);
    if (!openMatch) return null;
    const tag = openMatch[0];
    const wm = /\bwidth="(\d+(?:\.\d+)?)"/i.exec(tag);
    const hm = /\bheight="(\d+(?:\.\d+)?)"/i.exec(tag);
    if (wm && hm) {
      return {
        width: Math.max(1, Math.round(Number(wm[1]))),
        height: Math.max(1, Math.round(Number(hm[1]))),
      };
    }
    const fallback = extractDimensionsFromSvg(content, fontSize);
    return fallback.width > 0 && fallback.height > 0
      ? { width: fallback.width, height: fallback.height }
      : null;
  } catch {
    return null;
  }
}

export function renderMathToSvg({
  tex,
  display = true,
  color = DEFAULT_COLOR,
  fontSize = DEFAULT_FONT_SIZE,
  cacheDir,
  appHome = null,
} = {}) {
  const trimmedTex = typeof tex === "string" ? tex.trim() : "";
  if (!trimmedTex) {
    return { path: null, width: 0, height: 0, error: "Empty TeX expression" };
  }
  if (trimmedTex.length > MAX_TEX_LENGTH) {
    return { path: null, width: 0, height: 0, error: `TeX expression exceeds ${MAX_TEX_LENGTH} characters` };
  }
  if (!cacheDir || typeof cacheDir !== "string") {
    return { path: null, width: 0, height: 0, error: "Math cache directory is not configured" };
  }

  const safeColor = sanitizeMathColor(color);
  const safeFontSize = sanitizeMathFontSize(fontSize);
  const hash = computeCacheHash({ tex: trimmedTex, display, color: safeColor, fontSize: safeFontSize });
  const mathDir = path.join(cacheDir, "math");
  const fullPath = path.join(mathDir, `${hash}.svg`);
  const relPath = toAppHomeRelative(fullPath, appHome);
  const publicPath = relPath || normalizeSlashes(fullPath);

  const lruKey = `${cacheDir}|${appHome || ""}|${hash}`;
  const cached = lruGet(lruKey);
  if (cached) {
    if (cached.error || fs.existsSync(fullPath)) {
      return { ...cached };
    }
  }

  if (fs.existsSync(fullPath)) {
    const dims = readCachedDimensions(fullPath, safeFontSize);
    if (dims) {
      const result = { path: publicPath, width: dims.width, height: dims.height };
      lruSet(lruKey, result);
      return result;
    }
  }

  let rawHtml;
  try {
    const { doc, adaptor } = getMathDocument();
    const node = doc.convert(trimmedTex, { display: Boolean(display) });
    rawHtml = adaptor.outerHTML(node);
  } catch (err) {
    const result = {
      path: null,
      width: 0,
      height: 0,
      error: err?.message ? String(err.message) : String(err),
    };
    lruSet(lruKey, result);
    return result;
  }

  const processed = rewriteStandaloneSvg(rawHtml, safeColor, safeFontSize);
  if (processed.error) {
    const result = { path: null, width: 0, height: 0, error: processed.error };
    lruSet(lruKey, result);
    return result;
  }

  fs.mkdirSync(mathDir, { recursive: true });
  const tmpPath = `${fullPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, processed.svg, "utf8");
  try {
    fs.renameSync(tmpPath, fullPath);
  } catch {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    if (!fs.existsSync(fullPath)) {
      return { path: null, width: 0, height: 0, error: "Failed to persist rendered math SVG" };
    }
  }

  const result = {
    path: publicPath,
    width: processed.width,
    height: processed.height,
  };
  lruSet(lruKey, result);
  return result;
}

export function renderMathBatch({ items, cacheDir, appHome = null } = {}) {
  const list = Array.isArray(items) ? items.slice(0, 64) : [];
  const out = {};
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const key = typeof entry.key === "string" && entry.key.trim() ? entry.key : "";
    if (!key) continue;
    out[key] = renderMathToSvg({
      tex: entry.tex,
      display: entry.display !== false,
      color: entry.color,
      fontSize: entry.fontSize,
      cacheDir,
      appHome,
    });
  }
  return out;
}

export function clearMathMemoryCache() {
  _memoryLru.clear();
}
