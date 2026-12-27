import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const STORE_VERSION = 1;
const tokenStoreCache = new Map();

export function hashMobileToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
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

function writeStoreAtomic(filePath, store) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // Windows does not enforce POSIX chmod bits.
  }
  fs.renameSync(tmp, filePath);
  tokenStoreCache.delete(path.resolve(filePath));
}

function loadCachedStore(filePath) {
  if (!filePath) return { entries: [], idSet: new Set() };
  const resolved = path.resolve(filePath);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    tokenStoreCache.delete(resolved);
    return { entries: [], idSet: new Set() };
  }
  if (!stat.isFile()) {
    tokenStoreCache.delete(resolved);
    return { entries: [], idSet: new Set() };
  }

  const cached = tokenStoreCache.get(resolved);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.ctimeMs === stat.ctimeMs &&
    cached.ino === stat.ino
  ) {
    return cached;
  }

  const store = readStoreRaw(resolved);
  const entries = store.tokens.map((t) => ({
    id: t.id,
    digest: Buffer.from(t.hash, "hex"),
  }));
  const idSet = new Set(entries.map((e) => e.id));
  const record = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino,
    entries,
    idSet,
  };
  tokenStoreCache.set(resolved, record);
  return record;
}

export function createMobileToken({ filePath, label = "" } = {}) {
  if (!filePath || typeof filePath !== "string") {
    throw new Error("filePath is required");
  }
  const store = readStoreRaw(filePath);
  const id = `tok_${crypto.randomBytes(6).toString("hex")}`;
  const token = `km_${crypto.randomBytes(24).toString("hex")}`;
  const hash = hashMobileToken(token);
  const createdAt = new Date().toISOString();
  const cleanLabel = String(label || "").trim() || "mobile";

  store.tokens.push({ id, label: cleanLabel, hash, createdAt });
  writeStoreAtomic(filePath, store);

  return { id, label: cleanLabel, token, createdAt };
}

export function listMobileTokens(filePath) {
  const store = readStoreRaw(filePath);
  return store.tokens.map(({ id, label, createdAt }) => ({ id, label, createdAt }));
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
  return { ok: true, revoked: true, id: targetId };
}

export function authenticateMobileToken(provided, storePath) {
  if (typeof provided !== "string" || provided.length === 0 || !storePath) {
    return { ok: false, kind: null, tokenId: null };
  }
  const { entries } = loadCachedStore(storePath);
  if (entries.length === 0) {
    return { ok: false, kind: null, tokenId: null };
  }

  const providedDigest = crypto.createHash("sha256").update(provided).digest();
  let matchedId = null;
  for (const entry of entries) {
    if (
      entry.digest.length === providedDigest.length &&
      crypto.timingSafeEqual(entry.digest, providedDigest)
    ) {
      matchedId = entry.id;
    }
  }
  if (matchedId) {
    return { ok: true, kind: "mobile", tokenId: matchedId };
  }
  return { ok: false, kind: null, tokenId: null };
}

export function isMobileTokenIdActive(tokenId, storePath) {
  if (typeof tokenId !== "string" || tokenId.length === 0 || !storePath) return false;
  const { idSet } = loadCachedStore(storePath);
  return idSet.has(tokenId);
}

export function verifyTokenAgainstStore(provided, storePath) {
  return authenticateMobileToken(provided, storePath).ok;
}

export function verifyMobileToken(provided, filePath) {
  return authenticateMobileToken(provided, filePath).ok;
}

export function clearMobileTokenCache() {
  tokenStoreCache.clear();
}
