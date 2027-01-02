import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearMathMemoryCache,
  convertExToPx,
  renderMathBatch,
  renderMathToSvg,
} from "../src/mathjax.mjs";
import { createWsMessageHandler } from "../src/routes/ws-rpc.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "kelpie-mathjax-"));
}

test("convertExToPx deterministically converts ex units based on fontSize", () => {
  assert.equal(convertExToPx(10, 14), Math.round(10 * (14 * 0.52)));
  assert.equal(convertExToPx(5, 10), Math.round(5 * (10 * 0.52)));
  assert.equal(convertExToPx(0, 14), 0);
  assert.equal(convertExToPx(-3, 14), 0);
  assert.ok(convertExToPx(8, 20) > convertExToPx(8, 12));
});

test("renderMathToSvg renders display and inline formulas as standalone colorized SVGs without foreignObject or text tags", () => {
  const tmpDir = makeTempDir();
  clearMathMemoryCache();
  try {
    const formulas = [
      { tex: "\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}", display: true, color: "#c0caf5", fontSize: 14 },
      { tex: "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}", display: true, color: "#1a1b26", fontSize: 16 },
      { tex: "\\left( \\frac{x}{y} \\right)^2 + \\text{cost}", display: false, color: "#7aa2f7", fontSize: 13 },
      { tex: "\\int_0^{\\infty} e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}", display: true, color: "#c0caf5", fontSize: 14 },
    ];

    for (const f of formulas) {
      const res = renderMathToSvg({ ...f, cacheDir: tmpDir });
      assert.equal(res.error, undefined, `unexpected error for ${f.tex}: ${res.error}`);
      assert.ok(res.path && res.path.endsWith(".svg"));
      assert.ok(res.width > 0);
      assert.ok(res.height > 0);
      assert.ok(res.path.includes("/math/"), `expected file under math/ subdir, got ${res.path}`);

      const svg = fs.readFileSync(res.path, "utf8");
      assert.match(svg, /^<svg\b/i);
      assert.match(svg, /<\/svg>$/i);
      assert.equal(/<mjx-container/i.test(svg), false, "must strip <mjx-container>");
      assert.equal(/<foreignObject\b/i.test(svg), false, "must not contain <foreignObject>");
      assert.equal(/<text[\s>/]/i.test(svg), false, "must not contain <text>");
      assert.equal(/\bcurrentColor\b/i.test(svg), false, "must replace currentColor with explicit hex");
      assert.equal(/\bxlink:href\b/i.test(svg), false, "must not emit xlink:href");
      assert.ok(svg.includes(f.color.toLowerCase()), `expected color ${f.color} in SVG`);
      assert.ok(svg.includes(`width="${res.width}"`), "root SVG width should be deterministic px");
      assert.ok(svg.includes(`height="${res.height}"`), "root SVG height should be deterministic px");
    }

    // Larger fontSize yields larger deterministic px dimensions.
    const small = renderMathToSvg({ tex: "\\frac{a}{b}", display: true, color: "#c0caf5", fontSize: 12, cacheDir: tmpDir });
    const large = renderMathToSvg({ tex: "\\frac{a}{b}", display: true, color: "#c0caf5", fontSize: 20, cacheDir: tmpDir });
    assert.ok(large.width > small.width);
    assert.ok(large.height > small.height);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("renderMathToSvg caches on disk and returns appHome-relative path when inside appHome", () => {
  const appHome = makeTempDir();
  const cacheDir = path.join(appHome, "data", "agent-daemon", "media-cache");
  clearMathMemoryCache();
  try {
    const first = renderMathToSvg({
      tex: "\\frac{1}{2}",
      display: true,
      color: "#c0caf5",
      fontSize: 14,
      cacheDir,
      appHome,
    });
    assert.equal(first.error, undefined);
    assert.ok(first.path.startsWith("data/agent-daemon/media-cache/math/"));
    const diskPath = path.join(appHome, first.path);
    assert.ok(fs.existsSync(diskPath));
    const stat1 = fs.statSync(diskPath);

    // Same request hits LRU
    const second = renderMathToSvg({
      tex: "\\frac{1}{2}",
      display: true,
      color: "#c0caf5",
      fontSize: 14,
      cacheDir,
      appHome,
    });
    assert.deepEqual(second, first);

    // Clearing LRU still hits disk cache without rewriting the file
    clearMathMemoryCache();
    const third = renderMathToSvg({
      tex: "\\frac{1}{2}",
      display: true,
      color: "#c0caf5",
      fontSize: 14,
      cacheDir,
      appHome,
    });
    assert.deepEqual(third, first);
    const stat3 = fs.statSync(diskPath);
    assert.equal(stat3.mtimeMs, stat1.mtimeMs);
  } finally {
    fs.rmSync(appHome, { recursive: true, force: true });
  }
});

test("renderMathToSvg handles invalid TeX and empty inputs gracefully", () => {
  const tmpDir = makeTempDir();
  clearMathMemoryCache();
  try {
    const empty = renderMathToSvg({ tex: "   ", cacheDir: tmpDir });
    assert.equal(empty.path, null);
    assert.ok(empty.error);

    const broken = renderMathToSvg({ tex: "\\frac{1}{", display: true, cacheDir: tmpDir });
    assert.equal(broken.path, null);
    assert.equal(broken.width, 0);
    assert.equal(broken.height, 0);
    assert.ok(typeof broken.error === "string" && broken.error.length > 0);

    const unknownCmd = renderMathToSvg({ tex: "\\nonexistentcommandxyz", display: true, cacheDir: tmpDir });
    // Depending on MathJax config this either errors or renders; ensure no crash and valid contract.
    if (unknownCmd.error) {
      assert.equal(unknownCmd.path, null);
    } else {
      assert.ok(unknownCmd.path && unknownCmd.width > 0 && unknownCmd.height > 0);
    }

    // Unsafe color strings fall back cleanly to default hex without XML injection.
    const sanitized = renderMathToSvg({
      tex: "x + y",
      display: false,
      color: '" onclick="alert(1)',
      cacheDir: tmpDir,
    });
    assert.equal(sanitized.error, undefined);
    const svg = fs.readFileSync(sanitized.path, "utf8");
    assert.equal(svg.includes("onclick"), false);
    assert.ok(svg.includes("#c0caf5"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("render_math WS RPC enforces desktop authScope and returns keyed batch results", async () => {
  const appHome = makeTempDir();
  const cacheDir = path.join(appHome, "media-cache");
  clearMathMemoryCache();
  try {
    const handler = createWsMessageHandler({
      config: { mediaCacheDir: cacheDir, appHome },
      registry: {},
      isWsAuthStillValid: () => true,
      closeRevokedWs: () => {},
    });

    const sentDesktop = [];
    const desktopWs = {
      authScope: "desktop",
      closed: false,
      sendJson: (payload) => sentDesktop.push(payload),
    };
    await handler(
      desktopWs,
      JSON.stringify({
        id: "req-1",
        type: "render_math",
        items: [
          { key: "k1", tex: "\\frac{a+b}{c}", display: true, color: "#c0caf5", fontSize: 14 },
          { key: "k2", tex: "\\sum_{k=1}^n k", display: false, color: "#c0caf5", fontSize: 13 },
          { key: "k_bad", tex: "\\frac{1}{", display: true, color: "#c0caf5", fontSize: 14 },
        ],
      })
    );
    assert.equal(sentDesktop.length, 1);
    assert.equal(sentDesktop[0].ok, true);
    assert.equal(sentDesktop[0].id, "req-1");
    assert.ok(sentDesktop[0].data.items.k1.path.startsWith("media-cache/math/"));
    assert.ok(sentDesktop[0].data.items.k2.width > 0);
    assert.ok(sentDesktop[0].data.items.k_bad.error);
    assert.equal(sentDesktop[0].data.items.k_bad.path, null);

    // Direct batch helper sanity check
    const batch = renderMathBatch({
      items: [{ key: "b1", tex: "E = mc^2", display: true, color: "#c0caf5", fontSize: 14 }],
      cacheDir,
      appHome,
    });
    assert.ok(batch.b1.path);

    const sentMobile = [];
    const mobileWs = {
      authScope: "mobile",
      closed: false,
      sendJson: (payload) => sentMobile.push(payload),
    };
    await handler(
      mobileWs,
      JSON.stringify({
        id: "req-2",
        type: "render_math",
        items: [{ key: "k1", tex: "x^2", display: true }],
      })
    );
    assert.equal(sentMobile.length, 1);
    assert.equal(sentMobile[0].ok, false);
    assert.match(sentMobile[0].error, /Forbidden/i);
  } finally {
    fs.rmSync(appHome, { recursive: true, force: true });
  }
});
