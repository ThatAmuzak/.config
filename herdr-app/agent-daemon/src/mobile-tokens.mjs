import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const STORE_VERSION = 1;
export const LAST_USED_THROTTLE_MS = 5 * 60 * 1000;

const tokenStoreCache = new Map();
const lastUsedWriteCache = new Map();

export function hashMobileToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

export function getMobileTokenUsageFilePath(filePath) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  const ext = path.extname(resolved);
  const base = ext ? path.basename(resolved, ext) : path.basename(resolved);
  return path.join(dir, `${base}-usage${ext || ".json"}`);
}

function normalizeOptionalIso(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : null;
}

function normalizeStore(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.tokens)) {
    return { version: STORE_VERSION, tokens: [] };
  }
  const tokens = raw.tokens
    .filter(
      (t) =>
        t &&
        typeof t === "object" &&
        typeof t.id === "string" &&
        t.id.trim() &&
        typeof t.hash === "string" &&
        /^[0-9a-f]{64}$/i.test(t.hash)
    )
    .map((t) => ({
      id: t.id.trim(),
      label: typeof t.label === "string" ? t.label : "",
      hash: t.hash.toLowerCase(),
      createdAt: typeof t.createdAt === "string" ? t.createdAt : new Date(0).toISOString(),
      expiresAt: normalizeOptionalIso(t.expiresAt),
      lastUsedAt: normalizeOptionalIso(t.lastUsedAt),
    }));
  return { version: STORE_VERSION, tokens };
}

function readStoreRaw(filePath) {
  if (!filePath) return { version: STORE_VERSION, tokens: [] };
  try {
    if (!fs.existsSync(filePath)) return { version: STORE_VERSION, tokens: [] };
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return normalizeStore(parsed);
  } catch {
    return { version: STORE_VERSION, tokens: [] };
  }
}

function readUsageMap(filePath) {
  if (!filePath) return {};
  const usageFile = getMobileTokenUsageFilePath(filePath);
  try {
    if (!fs.existsSync(usageFile)) return {};
    const parsed = JSON.parse(fs.readFileSync(usageFile, "utf8"));
    const rawMap = parsed?.lastUsedById;
    if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return {};
    const out = {};
    for (const [id, iso] of Object.entries(rawMap)) {
      const cleanIso = normalizeOptionalIso(iso);
      if (id.trim() && cleanIso) {
        out[id.trim()] = cleanIso;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeJsonFileAtomic(filePath, payload) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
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
}

function writeStoreAtomic(filePath, store) {
  writeJsonFileAtomic(filePath, store);
  tokenStoreCache.delete(path.resolve(filePath));
}

function mergeLastUsedIso(storeIso, usageIso) {
  const a = storeIso ? Date.parse(storeIso) : NaN;
  const b = usageIso ? Date.parse(usageIso) : NaN;
  if (Number.isFinite(a) && Number.isFinite(b)) {
    return b >= a ? usageIso : storeIso;
  }
  if (Number.isFinite(b)) return usageIso;
  if (Number.isFinite(a)) return storeIso;
  return null;
}

function loadCachedStore(filePath) {
  if (!filePath) return { entries: [], idMap: new Map() };
  const resolved = path.resolve(filePath);
  const cached = tokenStoreCache.get(resolved);

  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    if (err?.code === "ENOENT") {
      tokenStoreCache.delete(resolved);
      return { entries: [], idMap: new Map() };
    }
    if (cached) return cached;
    return { entries: [], idMap: new Map() };
  }

  if (!stat.isFile()) {
    tokenStoreCache.delete(resolved);
    return { entries: [], idMap: new Map() };
  }

  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.ctimeMs === stat.ctimeMs &&
    cached.ino === stat.ino
  ) {
    return cached;
  }

  let rawText;
  try {
    rawText = fs.readFileSync(resolved, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      tokenStoreCache.delete(resolved);
      return { entries: [], idMap: new Map() };
    }
    if (cached) return cached;
    return { entries: [], idMap: new Map() };
  }

  let store;
  try {
    store = normalizeStore(JSON.parse(rawText));
  } catch {
    if (cached) return cached;
    return { entries: [], idMap: new Map() };
  }

  const usageMap = readUsageMap(resolved);
  const entries = store.tokens.map((t) => {
    const mergedLastUsed = mergeLastUsedIso(t.lastUsedAt, usageMap[t.id] || null);
    return {
      id: t.id,
      digest: Buffer.from(t.hash, "hex"),
      expiresAtMs: t.expiresAt ? Date.parse(t.expiresAt) : null,
      lastUsedAtMs: mergedLastUsed ? Date.parse(mergedLastUsed) : null,
    };
  });
  const idMap = new Map(entries.map((e) => [e.id, e]));
  const record = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino,
    entries,
    idMap,
  };
  tokenStoreCache.set(resolved, record);
  return record;
}

function resolveExpiresAt({ expiresAt = null, expiresDays = null } = {}) {
  if (expiresAt !== null && expiresAt !== undefined && expiresAt !== "") {
    const ts = expiresAt instanceof Date ? expiresAt.getTime() : Date.parse(String(expiresAt));
    if (!Number.isFinite(ts)) {
      throw new Error(`Invalid expiresAt timestamp: ${expiresAt}`);
    }
    return new Date(ts).toISOString();
  }
  if (expiresDays !== null && expiresDays !== undefined) {
    const days = Number(expiresDays);
    if (!Number.isFinite(days) || days <= 0) {
      throw new Error(`Invalid expiresDays value: ${expiresDays}`);
    }
    return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
  }
  return null;
}

function recordTokenLastUsed(resolvedStorePath, tokenId, isoString) {
  try {
    const usageFile = getMobileTokenUsageFilePath(resolvedStorePath);
    const usageMap = readUsageMap(resolvedStorePath);
    usageMap[tokenId] = isoString;
    writeJsonFileAtomic(usageFile, {
      version: STORE_VERSION,
      lastUsedById: usageMap,
    });
  } catch {
    // Recording lastUsedAt is best-effort and must never break authentication.
  }
}

export function createMobileToken({
  filePath,
  label = "",
  expiresDays = null,
  expiresAt = null,
} = {}) {
  if (!filePath || typeof filePath !== "string") {
    throw new Error("filePath is required");
  }
  const resolvedExpiresAt = resolveExpiresAt({ expiresAt, expiresDays });
  const store = readStoreRaw(filePath);
  const id = `tok_${crypto.randomBytes(6).toString("hex")}`;
  const token = `km_${crypto.randomBytes(24).toString("hex")}`;
  const hash = hashMobileToken(token);
  const createdAt = new Date().toISOString();
  const cleanLabel = String(label || "").trim() || "mobile";

  store.tokens.push({
    id,
    label: cleanLabel,
    hash,
    createdAt,
    expiresAt: resolvedExpiresAt,
    lastUsedAt: null,
  });
  writeStoreAtomic(filePath, store);

  return {
    id,
    label: cleanLabel,
    token,
    createdAt,
    expiresAt: resolvedExpiresAt,
    lastUsedAt: null,
  };
}

export function listMobileTokens(filePath) {
  const store = readStoreRaw(filePath);
  const usageMap = readUsageMap(filePath);
  return store.tokens.map(({ id, label, createdAt, expiresAt, lastUsedAt }) => ({
    id,
    label,
    createdAt,
    expiresAt,
    lastUsedAt: mergeLastUsedIso(lastUsedAt, usageMap[id] || null),
  }));
}

export function revokeMobileToken({ filePath, id } = {}) {
  if (!filePath || typeof filePath !== "string") {
    throw new Error("filePath is required");
  }
  const targetId = String(id || "").trim();
  if (!targetId) return { ok: false, revoked: false, id: targetId };

  const store = readStoreRaw(filePath);
  const before = store.tokens.length;
  store.tokens = store.tokens.filter((t) => t.id !== targetId);
  if (store.tokens.length === before) {
    return { ok: false, revoked: false, id: targetId };
  }
  writeStoreAtomic(filePath, store);
  lastUsedWriteCache.delete(`${path.resolve(filePath)}\0${targetId}`);

  try {
    const usageFile = getMobileTokenUsageFilePath(filePath);
    if (fs.existsSync(usageFile)) {
      const usageMap = readUsageMap(filePath);
      if (Object.prototype.hasOwnProperty.call(usageMap, targetId)) {
        delete usageMap[targetId];
        writeJsonFileAtomic(usageFile, {
          version: STORE_VERSION,
          lastUsedById: usageMap,
        });
      }
    }
  } catch {
    // Best-effort cleanup of sidecar usage entry.
  }

  return { ok: true, revoked: true, id: targetId };
}

export function authenticateMobileToken(
  provided,
  storePath,
  { nowMs = Date.now(), lastUsedThrottleMs = LAST_USED_THROTTLE_MS } = {}
) {
  if (typeof provided !== "string" || provided.length === 0 || !storePath) {
    return { ok: false, kind: null, tokenId: null };
  }
  const { entries } = loadCachedStore(storePath);
  if (entries.length === 0) {
    return { ok: false, kind: null, tokenId: null };
  }

  const providedDigest = crypto.createHash("sha256").update(provided).digest();
  let matchedEntry = null;
  for (const entry of entries) {
    if (
      entry.digest.length === providedDigest.length &&
      crypto.timingSafeEqual(entry.digest, providedDigest)
    ) {
      matchedEntry = entry;
    }
  }
  if (!matchedEntry) {
    return { ok: false, kind: null, tokenId: null };
  }

  if (matchedEntry.expiresAtMs !== null && nowMs >= matchedEntry.expiresAtMs) {
    return { ok: false, kind: null, tokenId: null, expired: true };
  }

  const resolved = path.resolve(storePath);
  const cacheKey = `${resolved}\0${matchedEntry.id}`;
  const lastRecorded = Math.max(
    matchedEntry.lastUsedAtMs ?? 0,
    lastUsedWriteCache.get(cacheKey) ?? 0
  );
  if (lastRecorded === 0 || nowMs - lastRecorded >= lastUsedThrottleMs) {
    lastUsedWriteCache.set(cacheKey, nowMs);
    matchedEntry.lastUsedAtMs = nowMs;
    recordTokenLastUsed(resolved, matchedEntry.id, new Date(nowMs).toISOString());
  }

  return { ok: true, kind: "mobile", tokenId: matchedEntry.id };
}

export function isMobileTokenIdActive(tokenId, storePath, nowMs = Date.now()) {
  if (typeof tokenId !== "string" || tokenId.length === 0 || !storePath) return false;
  const { idMap } = loadCachedStore(storePath);
  const entry = idMap.get(tokenId);
  if (!entry) return false;
  if (entry.expiresAtMs !== null && nowMs >= entry.expiresAtMs) return false;
  return true;
}
