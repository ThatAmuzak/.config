import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP = new Map(
  Array.from(BASE32_ALPHABET).map((ch, idx) => [ch, idx])
);

const DEFAULT_PERIOD_SECONDS = 30;
const DEFAULT_DIGITS = 6;
const DEFAULT_WINDOW = 1;
const DEFAULT_ISSUER = "Kelpie";

export const TOTP_MAX_FAILURES = 5;
export const TOTP_FAILURE_WINDOW_MS = 5 * 60 * 1000;

const totpConfigCache = new Map();
const replayGuardsByPath = new Map();
const totpFailuresByPath = new Map();

function createTotpConfigError(message, cause = null) {
  const err = new Error(message);
  err.code = "TOTP_CONFIG_ERROR";
  if (cause) err.cause = cause;
  return err;
}

function hashSecret(secretBase32) {
  return crypto.createHash("sha256").update(String(secretBase32)).digest("hex");
}

export function base32Encode(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f];
  }
  return out;
}

export function base32Decode(encoded) {
  if (typeof encoded !== "string") {
    throw new Error("Base32 secret must be a string");
  }
  const cleaned = encoded.replace(/[\s-]+/g, "").replace(/=+$/g, "").toUpperCase();
  if (!cleaned) {
    throw new Error("Base32 secret is empty");
  }
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_LOOKUP.get(cleaned[i]);
    if (idx === undefined) {
      throw new Error(`Invalid Base32 character at index ${i}`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (bytes.length === 0) {
    throw new Error("Decoded Base32 secret is empty");
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(byteLength = 20) {
  if (!Number.isInteger(byteLength) || byteLength < 10 || byteLength > 64) {
    throw new RangeError(`Invalid TOTP secret byte length: ${byteLength}`);
  }
  return base32Encode(crypto.randomBytes(byteLength));
}

function generateHotpForStep(keyBuffer, step, digits = DEFAULT_DIGITS) {
  if (!Number.isSafeInteger(step) || step < 0) {
    throw new RangeError(`Invalid TOTP time step: ${step}`);
  }
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(step), 0);
  const hmac = crypto.createHmac("sha1", keyBuffer).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, "0");
}

export function generateTotpCode(
  secretBase32,
  { nowMs = Date.now(), period = DEFAULT_PERIOD_SECONDS, digits = DEFAULT_DIGITS, stepOffset = 0 } = {}
) {
  const key = base32Decode(secretBase32);
  const step = Math.floor(nowMs / 1000 / period) + stepOffset;
  return generateHotpForStep(key, step, digits);
}

export function createTotpReplayGuard() {
  let lastUsedStep = -1;
  return {
    isUsed(step) {
      return step <= lastUsedStep;
    },
    markUsed(step) {
      if (step > lastUsedStep) {
        lastUsedStep = step;
      }
    },
    getLastUsedStep() {
      return lastUsedStep;
    },
    clear() {
      lastUsedStep = -1;
    },
  };
}

export function verifyTotpCode(
  secretBase32,
  providedCode,
  {
    nowMs = Date.now(),
    period = DEFAULT_PERIOD_SECONDS,
    digits = DEFAULT_DIGITS,
    window = DEFAULT_WINDOW,
    replayGuard = null,
  } = {}
) {
  if (typeof providedCode !== "string") {
    return { ok: false, step: null, replayed: false };
  }
  const cleanCode = providedCode.trim();
  if (cleanCode.length !== digits || !/^\d+$/.test(cleanCode)) {
    return { ok: false, step: null, replayed: false };
  }

  let key;
  try {
    key = base32Decode(secretBase32);
  } catch {
    return { ok: false, step: null, replayed: false };
  }

  const currentStep = Math.floor(nowMs / 1000 / period);
  const providedBuf = Buffer.from(cleanCode, "utf8");
  let matchedStep = null;

  for (let offset = -window; offset <= window; offset++) {
    const step = currentStep + offset;
    if (step < 0) continue;
    const expected = generateHotpForStep(key, step, digits);
    const expectedBuf = Buffer.from(expected, "utf8");
    if (
      expectedBuf.length === providedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
      matchedStep = step;
    }
  }

  if (matchedStep === null) {
    return { ok: false, step: null, replayed: false };
  }

  if (replayGuard) {
    if (replayGuard.isUsed(matchedStep)) {
      return { ok: false, step: matchedStep, replayed: true };
    }
    replayGuard.markUsed(matchedStep);
  }

  return { ok: true, step: matchedStep, replayed: false };
}

export function buildOtpAuthUri({ secretBase32, issuer = DEFAULT_ISSUER, account = "host" }) {
  const cleanIssuer = String(issuer || DEFAULT_ISSUER).trim() || DEFAULT_ISSUER;
  const cleanAccount = String(account || "host").trim() || "host";
  const cleanSecret = String(secretBase32 || "")
    .replace(/[\s-]+/g, "")
    .replace(/=+$/g, "")
    .toUpperCase();
  return `otpauth://totp/${encodeURIComponent(cleanIssuer)}:${encodeURIComponent(cleanAccount)}?secret=${encodeURIComponent(cleanSecret)}&issuer=${encodeURIComponent(cleanIssuer)}`;
}

function emptyTotpConfig() {
  return {
    enabled: false,
    secretBase32: "",
    issuer: DEFAULT_ISSUER,
    account: "",
    createdAt: null,
  };
}

function normalizeTotpConfigStrict(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw createTotpConfigError("TOTP config must be a JSON object");
  }
  if (typeof raw.enabled !== "boolean") {
    throw createTotpConfigError("TOTP config enabled field must be a boolean");
  }
  const secretBase32 =
    typeof raw.secretBase32 === "string"
      ? raw.secretBase32.replace(/[\s-]+/g, "").replace(/=+$/g, "").toUpperCase()
      : "";
  let secretValid = false;
  if (secretBase32) {
    try {
      base32Decode(secretBase32);
      secretValid = true;
    } catch {
      secretValid = false;
    }
  }
  if (raw.enabled === true && !secretValid) {
    throw createTotpConfigError("TOTP is enabled but secretBase32 is missing or invalid");
  }
  return {
    enabled: raw.enabled,
    secretBase32: secretValid ? secretBase32 : "",
    issuer: typeof raw.issuer === "string" && raw.issuer.trim() ? raw.issuer.trim() : DEFAULT_ISSUER,
    account: typeof raw.account === "string" ? raw.account.trim() : "",
    createdAt: typeof raw.createdAt === "string" && raw.createdAt.trim() ? raw.createdAt.trim() : null,
  };
}

function writeTotpFileAtomic(filePath, record) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // Windows does not enforce POSIX chmod bits.
    }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
  const resolved = path.resolve(filePath);
  totpConfigCache.delete(resolved);
  clearTotpReplayCache(resolved);
}

export function clearTotpReplayCache(filePath = null) {
  if (!filePath) {
    replayGuardsByPath.clear();
    totpFailuresByPath.clear();
    return;
  }
  const resolved = path.resolve(filePath);
  replayGuardsByPath.delete(resolved);
  totpFailuresByPath.delete(resolved);
}

export function loadTotpConfig(filePath) {
  if (!filePath || typeof filePath !== "string") {
    return emptyTotpConfig();
  }
  const resolved = path.resolve(filePath);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    if (err?.code === "ENOENT") {
      totpConfigCache.delete(resolved);
      return emptyTotpConfig();
    }
    throw createTotpConfigError("Unable to stat TOTP config", err);
  }
  if (!stat.isFile()) {
    throw createTotpConfigError("TOTP config path is not a regular file");
  }

  const cached = totpConfigCache.get(resolved);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.ctimeMs === stat.ctimeMs &&
    cached.ino === stat.ino
  ) {
    return cached.config;
  }

  let rawText;
  try {
    rawText = fs.readFileSync(resolved, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      totpConfigCache.delete(resolved);
      return emptyTotpConfig();
    }
    throw createTotpConfigError("Unable to read TOTP config", err);
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw createTotpConfigError("Malformed TOTP config JSON", err);
  }

  const config = normalizeTotpConfigStrict(parsed);
  totpConfigCache.set(resolved, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino,
    config,
  });
  return config;
}

export function isTotpEnabled(filePath) {
  return loadTotpConfig(filePath).enabled === true;
}

export function setupTotp({
  filePath,
  issuer = DEFAULT_ISSUER,
  account = "host",
  secretBase32 = null,
} = {}) {
  if (!filePath || typeof filePath !== "string") {
    throw new Error("filePath is required");
  }
  const secret = secretBase32
    ? base32Encode(base32Decode(secretBase32))
    : generateTotpSecret(20);
  const cleanIssuer = String(issuer || DEFAULT_ISSUER).trim() || DEFAULT_ISSUER;
  const cleanAccount = String(account || "host").trim() || "host";
  const createdAt = new Date().toISOString();
  const record = {
    enabled: true,
    secretBase32: secret,
    issuer: cleanIssuer,
    account: cleanAccount,
    createdAt,
  };
  writeTotpFileAtomic(filePath, record);
  const otpauthUri = buildOtpAuthUri({
    secretBase32: secret,
    issuer: cleanIssuer,
    account: cleanAccount,
  });
  return { ...record, otpauthUri };
}

export function disableTotp(filePath) {
  if (!filePath || typeof filePath !== "string") {
    throw new Error("filePath is required");
  }
  let current = emptyTotpConfig();
  try {
    current = loadTotpConfig(filePath);
  } catch {
    current = emptyTotpConfig();
  }
  const next = {
    enabled: false,
    secretBase32: current.secretBase32 || "",
    issuer: current.issuer || DEFAULT_ISSUER,
    account: current.account || "",
    createdAt: current.createdAt || null,
  };
  writeTotpFileAtomic(filePath, next);
  return next;
}

function getActiveFailures(resolvedPath, nowMs, failureWindowMs) {
  const existing = totpFailuresByPath.get(resolvedPath);
  if (!existing || existing.length === 0) return [];
  const cutoff = nowMs - failureWindowMs;
  const recent = existing.filter((ts) => ts > cutoff);
  if (recent.length > 0) totpFailuresByPath.set(resolvedPath, recent);
  else totpFailuresByPath.delete(resolvedPath);
  return recent;
}

function recordTotpFailure(resolvedPath, nowMs, failureWindowMs) {
  const recent = getActiveFailures(resolvedPath, nowMs, failureWindowMs);
  recent.push(nowMs);
  totpFailuresByPath.set(resolvedPath, recent);
}

export function verifyTotpForFile(
  filePath,
  providedCode,
  {
    nowMs = Date.now(),
    period = DEFAULT_PERIOD_SECONDS,
    digits = DEFAULT_DIGITS,
    window = DEFAULT_WINDOW,
    maxFailures = TOTP_MAX_FAILURES,
    failureWindowMs = TOTP_FAILURE_WINDOW_MS,
  } = {}
) {
  let cfg;
  try {
    cfg = loadTotpConfig(filePath);
  } catch {
    return {
      ok: false,
      required: true,
      statusCode: 503,
      error: "totp_config_error",
      replayed: false,
    };
  }

  if (!cfg.enabled || !cfg.secretBase32) {
    return { ok: true, required: false, statusCode: 200, step: null };
  }

  if (providedCode === undefined || providedCode === null) {
    return {
      ok: false,
      required: true,
      statusCode: 401,
      error: "totp_required",
      replayed: false,
    };
  }

  if (typeof providedCode === "string" && !providedCode.trim()) {
    return {
      ok: false,
      required: true,
      statusCode: 401,
      error: "totp_required",
      replayed: false,
    };
  }

  const resolved = path.resolve(filePath);
  const recentFailures = getActiveFailures(resolved, nowMs, failureWindowMs);
  if (recentFailures.length >= maxFailures) {
    return {
      ok: false,
      required: true,
      statusCode: 429,
      error: "totp_rate_limited",
      replayed: false,
    };
  }

  if (typeof providedCode !== "string") {
    recordTotpFailure(resolved, nowMs, failureWindowMs);
    return {
      ok: false,
      required: true,
      statusCode: 401,
      error: "invalid_totp",
      replayed: false,
    };
  }

  const secretHash = hashSecret(cfg.secretBase32);
  let entry = replayGuardsByPath.get(resolved);
  if (!entry || entry.secretHash !== secretHash) {
    entry = { secretHash, guard: createTotpReplayGuard() };
    replayGuardsByPath.set(resolved, entry);
  }

  const result = verifyTotpCode(cfg.secretBase32, providedCode, {
    nowMs,
    period,
    digits,
    window,
    replayGuard: entry.guard,
  });

  if (!result.ok) {
    recordTotpFailure(resolved, nowMs, failureWindowMs);
    return {
      ok: false,
      required: true,
      statusCode: 401,
      error: "invalid_totp",
      replayed: result.replayed,
    };
  }

  totpFailuresByPath.delete(resolved);
  return { ok: true, required: true, statusCode: 200, step: result.step };
}
