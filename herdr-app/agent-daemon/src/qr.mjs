// Pure-JS ISO/IEC 18004 QR Code encoder (Versions 1-10, Byte mode, ECC Level L/M)
// with Reed-Solomon error correction and UTF-8 half-block terminal renderer.

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

export function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

export function rsComputeRemainder(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// Alignment pattern center coordinates for Versions 1-10 (ISO/IEC 18004 Table E.1).
const ALIGNMENT_CENTERS = Object.freeze({
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
});

// RS block specs for Versions 1-10 (ISO/IEC 18004 Table 9).
// Each entry: { totalDataCw, ecPerBlock, blocks: [[count, dataCw], ...] }
const VERSION_SPECS = Object.freeze({
  L: {
    ecFormatBits: 0b01,
    versions: {
      1: { totalDataCw: 19, ecPerBlock: 7, blocks: [[1, 19]] },
      2: { totalDataCw: 34, ecPerBlock: 10, blocks: [[1, 34]] },
      3: { totalDataCw: 55, ecPerBlock: 15, blocks: [[1, 55]] },
      4: { totalDataCw: 80, ecPerBlock: 20, blocks: [[1, 80]] },
      5: { totalDataCw: 108, ecPerBlock: 26, blocks: [[1, 108]] },
      6: { totalDataCw: 136, ecPerBlock: 18, blocks: [[2, 68]] },
      7: { totalDataCw: 156, ecPerBlock: 20, blocks: [[2, 78]] },
      8: { totalDataCw: 194, ecPerBlock: 24, blocks: [[2, 97]] },
      9: { totalDataCw: 232, ecPerBlock: 30, blocks: [[2, 116]] },
      10: { totalDataCw: 274, ecPerBlock: 18, blocks: [[2, 68], [2, 69]] },
    },
  },
  M: {
    ecFormatBits: 0b00,
    versions: {
      1: { totalDataCw: 16, ecPerBlock: 10, blocks: [[1, 16]] },
      2: { totalDataCw: 28, ecPerBlock: 16, blocks: [[1, 28]] },
      3: { totalDataCw: 44, ecPerBlock: 26, blocks: [[1, 44]] },
      4: { totalDataCw: 64, ecPerBlock: 18, blocks: [[2, 32]] },
      5: { totalDataCw: 86, ecPerBlock: 24, blocks: [[2, 43]] },
      6: { totalDataCw: 108, ecPerBlock: 16, blocks: [[4, 27]] },
      7: { totalDataCw: 124, ecPerBlock: 18, blocks: [[4, 31]] },
      8: { totalDataCw: 154, ecPerBlock: 22, blocks: [[2, 38], [2, 39]] },
      9: { totalDataCw: 182, ecPerBlock: 22, blocks: [[3, 36], [2, 37]] },
      10: { totalDataCw: 216, ecPerBlock: 26, blocks: [[4, 43], [1, 44]] },
    },
  },
});

function selectVersion(byteLen, ecLevel) {
  const table = VERSION_SPECS[ecLevel];
  if (!table) throw new Error(`Unsupported ECC level: ${ecLevel}`);
  for (let ver = 1; ver <= 10; ver++) {
    const spec = table.versions[ver];
    const countBits = ver >= 10 ? 16 : 8;
    const capacityBits = spec.totalDataCw * 8;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= capacityBits) {
      return { version: ver, spec };
    }
  }
  throw new RangeError(`QR payload too large (${byteLen} bytes exceeds Version 10 ECC ${ecLevel} capacity)`);
}

function buildDataCodewords(bytes, version, totalDataCw) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator: 0100
  pushBits(0b0100, 4);
  const countBits = version >= 10 ? 16 : 8;
  pushBits(bytes.length, countBits);
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bytes[i], 8);
  }

  const capacityBits = totalDataCw * 8;
  const terminatorLen = Math.min(4, capacityBits - bits.length);
  pushBits(0, terminatorLen);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(totalDataCw);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i + b];
    codewords[idx++] = byte;
  }

  // Alternating pad bytes 0xEC, 0x11
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (idx < totalDataCw) {
    codewords[idx++] = padBytes[padIdx];
    padIdx ^= 1;
  }
  return codewords;
}

function interleaveBlocks(dataCodewords, spec) {
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;

  for (const [count, dataLen] of spec.blocks) {
    for (let b = 0; b < count; b++) {
      const slice = dataCodewords.subarray(offset, offset + dataLen);
      offset += dataLen;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeRemainder(slice, spec.ecPerBlock));
    }
  }

  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  const out = [];
  for (let col = 0; col < maxDataLen; col++) {
    for (const block of dataBlocks) {
      if (col < block.length) out.push(block[col]);
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (const block of ecBlocks) {
      out.push(block[col]);
    }
  }
  return Uint8Array.from(out);
}

function computeFormatBits(ecFormatBits, mask) {
  const data = (ecFormatBits << 3) | (mask & 0x7);
  let rem = data;
  for (let i = 0; i < 10; i++) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version;
  for (let i = 0; i < 12; i++) {
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  }
  return (version << 12) | rem;
}

function createEmptyMatrix(size) {
  return Array.from({ length: size }, () => new Array(size).fill(false));
}

function drawFunctionPatterns(version, size) {
  const modules = createEmptyMatrix(size);
  const isFunction = createEmptyMatrix(size);

  const setFn = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r][c] = dark;
    isFunction[r][c] = true;
  };

  // Finder patterns + 1-module white separator
  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = dist !== 2 && dist !== 4;
        setFn(r, c, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version] || [];
  for (const rCenter of centers) {
    for (const cCenter of centers) {
      // Skip corners overlapping the 3 finder patterns
      if (
        (rCenter === 6 && cCenter === 6) ||
        (rCenter === 6 && cCenter === size - 7) ||
        (rCenter === size - 7 && cCenter === 6)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(rCenter + dr, cCenter + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info cells (drawn properly after mask selection)
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i++) {
    setFn(8, i, false);
  }
  for (let i = size - 7; i < size; i++) {
    setFn(i, 8, false);
  }
  // Fixed dark module
  setFn(size - 8, 8, true);

  // Version information (Versions 7-10)
  if (version >= 7) {
    const vbits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vbits >>> i) & 1) !== 0;
      const a = Math.floor(i / 3);
      const b = i % 3;
      setFn(size - 11 + b, a, bit);
      setFn(a, size - 11 + b, bit);
    }
  }

  return { modules, isFunction };
}

function drawFormatBits(modules, size, ecFormatBits, mask) {
  const bits = computeFormatBits(ecFormatBits, mask);
  const bitAt = (k) => ((bits >>> k) & 1) !== 0;

  // Top-left horizontal: bits 14..9 at cols 0..5, bit 8 at col 7, bit 7 at col 8
  for (let i = 0; i <= 5; i++) modules[8][i] = bitAt(14 - i);
  modules[8][7] = bitAt(8);
  modules[8][8] = bitAt(7);
  // Top-left vertical: bit 6 at row 7, bits 5..0 at rows 5..0
  modules[7][8] = bitAt(6);
  for (let i = 0; i <= 5; i++) modules[5 - i][8] = bitAt(5 - i);

  // Bottom-left vertical: bits 14..8 at rows size-1 .. size-7
  for (let i = 0; i < 7; i++) modules[size - 1 - i][8] = bitAt(14 - i);
  modules[size - 8][8] = true;

  // Top-right horizontal: bits 7..0 at cols size-8 .. size-1
  for (let i = 0; i < 8; i++) modules[8][size - 8 + i] = bitAt(7 - i);
}

function placeDataCodewords(modules, isFunction, codewords, size) {
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // Skip vertical timing column
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = right - dc;
        if (isFunction[r][c]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          dark = ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) !== 0;
          bitIndex += 1;
        }
        modules[r][c] = dark;
      }
    }
    upward = !upward;
  }
}

function maskPredicate(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function applyMask(baseModules, isFunction, size, mask) {
  const out = baseModules.map((row) => row.slice());
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunction[r][c] && maskPredicate(mask, r, c)) {
        out[r][c] = !out[r][c];
      }
    }
  }
  return out;
}

function evaluatePenalty(modules, size) {
  let penalty = 0;

  // Rule 1: adjacent modules in row/col of same color (5+ -> 3 + (run - 5))
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = modules[r][c];
        runLen = 1;
      }
    }
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = modules[r][c];
        runLen = 1;
      }
    }
  }

  // Rule 2: 2x2 blocks of same color (+3 each)
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (modules[r][c + 1] === v && modules[r + 1][c] === v && modules[r + 1][c + 1] === v) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 with 4 light modules on either side (+40 each)
  const p1 = [true, false, true, true, true, false, true, false, false, false, false];
  const p2 = [false, false, false, false, true, false, true, true, true, false, true];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      let m1 = true;
      let m2 = true;
      for (let k = 0; k < 11; k++) {
        const v = modules[r][c + k];
        if (v !== p1[k]) m1 = false;
        if (v !== p2[k]) m2 = false;
      }
      if (m1 || m2) penalty += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r <= size - 11; r++) {
      let m1 = true;
      let m2 = true;
      for (let k = 0; k < 11; k++) {
        const v = modules[r + k][c];
        if (v !== p1[k]) m1 = false;
        if (v !== p2[k]) m2 = false;
      }
      if (m1 || m2) penalty += 40;
    }
  }

  // Rule 4: balance of dark/light modules
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) darkCount += 1;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

export function encodeQr(text, { ecLevel = "L" } = {}) {
  const bytes = Buffer.from(String(text ?? ""), "utf8");
  const { version, spec } = selectVersion(bytes.length, ecLevel);
  const size = 17 + 4 * version;

  const dataCw = buildDataCodewords(bytes, version, spec.totalDataCw);
  const finalCw = interleaveBlocks(dataCw, spec);
  const { modules: baseModules, isFunction } = drawFunctionPatterns(version, size);
  placeDataCodewords(baseModules, isFunction, finalCw, size);

  const ecFormatBits = VERSION_SPECS[ecLevel].ecFormatBits;
  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestModules = null;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = applyMask(baseModules, isFunction, size, mask);
    drawFormatBits(candidate, size, ecFormatBits, mask);
    const penalty = evaluatePenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version,
    size,
    ecLevel,
    mask: bestMask,
    modules: bestModules,
  };
}

export function renderQrUnicode(qr, { quietZone = 2, invert = true } = {}) {
  const { size, modules } = qr;
  const total = size + quietZone * 2;
  const isLit = (r, c) => {
    const mr = r - quietZone;
    const mc = c - quietZone;
    const dark = mr >= 0 && mc >= 0 && mr < size && mc < size ? modules[mr][mc] : false;
    return invert ? !dark : dark;
  };

  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = "";
    for (let c = 0; c < total; c++) {
      const top = isLit(r, c);
      const bottom = r + 1 < total ? isLit(r + 1, c) : invert;
      if (top && bottom) line += "█";
      else if (top && !bottom) line += "▀";
      else if (!top && bottom) line += "▄";
      else line += " ";
    }
    lines.push(line);
  }
  return lines.join("\n");
}
