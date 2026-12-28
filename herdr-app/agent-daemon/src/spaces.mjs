import { execFile } from "node:child_process";
import fs from "node:fs";

const DEFAULT_SPACES_CACHE_TTL_MS = 3000;
const DEFAULT_CLI_TIMEOUT_MS = 3000;
const DEFAULT_CREATE_TIMEOUT_MS = 5000;

const spacesCache = new Map();
const inFlightLookups = new Map();
const inFlightCreations = new Map();

function normalizeSpaceEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;
  const name =
    typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
  return {
    id,
    name,
    active: Boolean(raw.active),
  };
}

export function parseHerdrSpacesOutput(rawStdout) {
  if (typeof rawStdout !== "string" || !rawStdout.trim()) return [];
  try {
    const parsed = JSON.parse(rawStdout);
    const list = Array.isArray(parsed?.spaces) ? parsed.spaces : [];
    const out = [];
    const seen = new Set();
    for (const item of list) {
      const normalized = normalizeSpaceEntry(item);
      if (!normalized || seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      out.push(normalized);
    }
    return out;
  } catch {
    return [];
  }
}

function runHerdrAppLs(config = {}) {
  const binary =
    typeof config.herdrAppBinary === "string" && config.herdrAppBinary.trim()
      ? config.herdrAppBinary.trim()
      : "herdr-app";
  const timeoutMs =
    Number.isFinite(config.herdrSpacesTimeoutMs) && config.herdrSpacesTimeoutMs > 0
      ? config.herdrSpacesTimeoutMs
      : DEFAULT_CLI_TIMEOUT_MS;

  const env = { ...process.env };
  if (typeof config.appHome === "string" && config.appHome.trim()) {
    env.HERDR_APP_HOME = config.appHome.trim();
  }

  return new Promise((resolve) => {
    try {
      execFile(
        binary,
        ["ls"],
        {
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          env,
        },
        (err, stdout) => {
          if (err && (!stdout || !String(stdout).trim())) {
            resolve([]);
            return;
          }
          resolve(parseHerdrSpacesOutput(String(stdout || "")));
        }
      );
    } catch {
      resolve([]);
    }
  });
}

function cacheKeyFor(config = {}) {
  const binary =
    typeof config.herdrAppBinary === "string" && config.herdrAppBinary.trim()
      ? config.herdrAppBinary.trim()
      : "herdr-app";
  const appHome =
    typeof config.appHome === "string" && config.appHome.trim()
      ? config.appHome.trim()
      : "";
  return `${binary}|${appHome}`;
}

export function clearSpacesCache() {
  spacesCache.clear();
  inFlightLookups.clear();
  inFlightCreations.clear();
}

export async function listHerdrSpaces(config = {}, { forceRefresh = false } = {}) {
  if (typeof config.listSpaces === "function") {
    try {
      const raw = await config.listSpaces();
      if (!Array.isArray(raw)) return [];
      const out = [];
      const seen = new Set();
      for (const item of raw) {
        const normalized = normalizeSpaceEntry(item);
        if (!normalized || seen.has(normalized.id)) continue;
        seen.add(normalized.id);
        out.push(normalized);
      }
      return out;
    } catch {
      return [];
    }
  }

  const key = cacheKeyFor(config);
  const ttlMs =
    Number.isFinite(config.herdrSpacesCacheTtlMs) && config.herdrSpacesCacheTtlMs >= 0
      ? config.herdrSpacesCacheTtlMs
      : DEFAULT_SPACES_CACHE_TTL_MS;
  const now = Date.now();

  if (!forceRefresh && ttlMs > 0) {
    const cached = spacesCache.get(key);
    if (cached && now - cached.at < ttlMs) {
      return cached.spaces.map((s) => ({ ...s }));
    }
  }

  const existingInFlight = inFlightLookups.get(key);
  if (existingInFlight) {
    const result = await existingInFlight;
    return result.map((s) => ({ ...s }));
  }

  const promise = runHerdrAppLs(config)
    .then((spaces) => {
      if (ttlMs > 0) {
        spacesCache.set(key, { at: Date.now(), spaces });
      }
      return spaces;
    })
    .catch(() => [])
    .finally(() => {
      if (inFlightLookups.get(key) === promise) {
        inFlightLookups.delete(key);
      }
    });

  inFlightLookups.set(key, promise);
  const spaces = await promise;
  return spaces.map((s) => ({ ...s }));
}

export function parseCreateSpaceOutput(rawStdout) {
  if (typeof rawStdout !== "string" || !rawStdout.trim()) return null;
  try {
    const parsed = JSON.parse(rawStdout.trim());
    if (!parsed || typeof parsed !== "object") return null;
    const id =
      (typeof parsed.space === "string" && parsed.space.trim()) ||
      (typeof parsed.id === "string" && parsed.id.trim()) ||
      "";
    return id || null;
  } catch {
    return null;
  }
}

function runHerdrSpaceNew(config = {}, { name, folder } = {}) {
  const binary =
    typeof config.herdrAppBinary === "string" && config.herdrAppBinary.trim()
      ? config.herdrAppBinary.trim()
      : "herdr-app";
  const timeoutMs =
    Number.isFinite(config.herdrSpaceCreateTimeoutMs) && config.herdrSpaceCreateTimeoutMs > 0
      ? config.herdrSpaceCreateTimeoutMs
      : DEFAULT_CREATE_TIMEOUT_MS;

  const env = { ...process.env };
  if (typeof config.appHome === "string" && config.appHome.trim()) {
    env.HERDR_APP_HOME = config.appHome.trim();
  }

  const argsObj = { name, focus: false };
  if (typeof folder === "string" && folder.trim()) {
    try {
      if (fs.existsSync(folder.trim())) {
        argsObj.folder = folder.trim();
      }
    } catch {
      // Omit folder if stat fails.
    }
  }

  return new Promise((resolve) => {
    try {
      execFile(
        binary,
        ["do", "space.new", JSON.stringify(argsObj)],
        {
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          env,
        },
        (err, stdout) => {
          if (err) {
            resolve({ ok: false, id: null });
            return;
          }
          resolve({ ok: true, id: parseCreateSpaceOutput(String(stdout || "")) });
        }
      );
    } catch {
      resolve({ ok: false, id: null });
    }
  });
}

export async function resolveHerdrSpaceName(spaceId, config = {}) {
  const target = typeof spaceId === "string" ? spaceId.trim() : "";
  if (!target) return null;
  const spaces = await listHerdrSpaces(config);
  const match = spaces.find((s) => s.id === target);
  return match?.name ?? null;
}

export async function ensureHerdrSpace({ space, spaceName, folder, config = {} } = {}) {
  const targetId = typeof space === "string" ? space.trim() : "";
  const targetName = typeof spaceName === "string" ? spaceName.trim() : "";

  if (targetId) {
    if (targetName) {
      return { space: targetId, spaceName: targetName, created: false };
    }
    const resolvedName = await resolveHerdrSpaceName(targetId, config);
    return { space: targetId, spaceName: resolvedName, created: false };
  }

  if (!targetName) {
    return { space: null, spaceName: null, created: false };
  }

  const lower = targetName.toLowerCase();
  const createKey = `${cacheKeyFor(config)}|${lower}`;
  const existingInFlight = inFlightCreations.get(createKey);
  if (existingInFlight) {
    const shared = await existingInFlight;
    return { space: shared.space, spaceName: shared.spaceName, created: false };
  }

  const runEnsure = async () => {
    // Check if a space with this name already exists (exact match, then case-insensitive).
    const existingSpaces = await listHerdrSpaces(config);
    const matched =
      existingSpaces.find((s) => s.name === targetName) ||
      existingSpaces.find((s) => s.name.toLowerCase() === lower);
    if (matched) {
      return { space: matched.id, spaceName: matched.name, created: false };
    }

    // Create a new Herdr space cleanly without stealing focus.
    let createdId = null;
    let createdName = targetName;
    let created = false;

    if (typeof config.createSpace === "function") {
      try {
        const res = await config.createSpace({ name: targetName, folder, focus: false });
        const normalized = normalizeSpaceEntry(
          typeof res === "string" ? { id: res, name: targetName } : res
        );
        if (normalized) {
          createdId = normalized.id;
          createdName = normalized.name || targetName;
          created = true;
        }
      } catch {
        // Graceful fallback below.
      }
    } else {
      const res = await runHerdrSpaceNew(config, { name: targetName, folder });
      if (res.ok) {
        spacesCache.delete(cacheKeyFor(config));
        createdId = res.id;
        if (!createdId) {
          const refreshed = await listHerdrSpaces(config, { forceRefresh: true });
          const found =
            refreshed.find((s) => s.name === targetName) ||
            refreshed.find((s) => s.name.toLowerCase() === lower);
          if (found) {
            createdId = found.id;
            createdName = found.name;
          }
        }
        if (createdId) {
          created = true;
        }
      }
    }

    if (createdId) {
      spacesCache.delete(cacheKeyFor(config));
      return { space: createdId, spaceName: createdName, created };
    }

    return { space: null, spaceName: targetName, created: false };
  };

  const promise = runEnsure().finally(() => {
    if (inFlightCreations.get(createKey) === promise) {
      inFlightCreations.delete(createKey);
    }
  });
  inFlightCreations.set(createKey, promise);
  return await promise;
}
