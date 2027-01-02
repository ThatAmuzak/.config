import { recordField, stringField } from "./adapters/process-utils.mjs";

function clampPercent(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  const clamped = Math.max(0, Math.min(100, n));
  return Math.round(clamped * 10) / 10;
}

function round1(val) {
  return Math.round(Math.max(0, Math.min(100, val)) * 10) / 10;
}

function slugify(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function toIsoDate(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && asNum > 0 && /^\d+(?:\.\d+)?$/.test(trimmed)) {
      return toIsoDate(asNum);
    }
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return null;
    return new Date(ms).toISOString();
  }
  return null;
}

function windowStatus(remainingPercent, { exhausted = false, overage = false } = {}) {
  if (overage) return "overage";
  if (exhausted || remainingPercent <= 0) return "exhausted";
  if (remainingPercent <= 20) return "warning";
  return "ok";
}

function sortWindows(windows) {
  const kindRank = { session: 0, weekly: 1, monthly: 2, other: 3 };
  return [...windows].sort((a, b) => {
    const da = Number.isFinite(a.windowDurationMins) ? a.windowDurationMins : Infinity;
    const db = Number.isFinite(b.windowDurationMins) ? b.windowDurationMins : Infinity;
    if (da !== db) return da - db;
    const ka = kindRank[a.kind] ?? 3;
    const kb = kindRank[b.kind] ?? 3;
    if (ka !== kb) return ka - kb;
    return String(a.label || "").localeCompare(String(b.label || ""));
  });
}

function classifyDurationWindow(mins) {
  if (!Number.isFinite(mins) || mins <= 0) {
    return { kind: "other", label: "Usage Limit" };
  }
  if (mins >= 40320) {
    return { kind: "monthly", label: "Monthly Limit" };
  }
  if (mins >= 10080) {
    const weeks = Math.round(mins / 10080);
    return { kind: "weekly", label: weeks > 1 ? `${weeks}-Week Limit` : "Weekly Limit" };
  }
  if (mins === 300) {
    return { kind: "session", label: "5-Hour Limit" };
  }
  if (mins >= 1440) {
    const days = Math.round(mins / 1440);
    return { kind: "session", label: `${days}-Day Limit` };
  }
  if (mins >= 60 && mins % 60 === 0) {
    const hrs = Math.round(mins / 60);
    return { kind: "session", label: `${hrs}-Hour Limit` };
  }
  return { kind: "session", label: `${Math.round(mins)}-Min Limit` };
}

function normalizeAgyWindowLabel(rawName, windowKind) {
  const cleaned = String(rawName || "")
    .replace(/\s+remaining$/i, "")
    .replace(/^five\s+hour\b/i, "5-Hour")
    .trim();
  if (cleaned) return cleaned;
  if (windowKind === "5h") return "5-Hour Limit";
  if (windowKind === "weekly") return "Weekly Limit";
  if (windowKind === "monthly") return "Monthly Limit";
  return "Quota Limit";
}

function agyWindowMeta(windowTag, label = "") {
  const w = String(windowTag || "").trim().toLowerCase();
  if (w === "5h" || /5[\s-]?h|five\s+hour/i.test(label)) {
    return { kind: "session", windowDurationMins: 300 };
  }
  if (w === "weekly" || /weekly|7[\s-]?day/i.test(label)) {
    return { kind: "weekly", windowDurationMins: 10080 };
  }
  if (w === "monthly" || /monthly|30[\s-]?day/i.test(label)) {
    return { kind: "monthly", windowDurationMins: 43200 };
  }
  return { kind: "other", windowDurationMins: null };
}

export function normalizeAgyUsagePayload(rawInput, checkedAt = new Date().toISOString()) {
  let parsed = rawInput;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (!trimmed) {
      return {
        harness: "agy",
        checkedAt,
        plan: null,
        account: null,
        description: null,
        groups: [],
        credits: null,
        unavailable: { reason: "probe_failed", message: "agy usage returned empty output." },
      };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = { response: trimmed };
    }
  }

  const root = recordField(parsed);
  const cmdData = recordField(recordField(root.command).data);
  const rawGroups = Array.isArray(cmdData.groups) ? cmdData.groups : null;
  const groups = [];

  if (rawGroups && rawGroups.length > 0) {
    for (const rawGroup of rawGroups) {
      const g = recordField(rawGroup);
      const name = stringField(g.name) || "Quota";
      const description = stringField(g.description) || null;
      const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
      const windows = [];

      for (const rawBucket of rawBuckets) {
        const b = recordField(rawBucket);
        let remainingPercent = null;
        if (typeof b.remaining_fraction === "number" && Number.isFinite(b.remaining_fraction)) {
          remainingPercent = clampPercent(b.remaining_fraction * 100);
        } else if (typeof b.remaining_percent === "number" && Number.isFinite(b.remaining_percent)) {
          remainingPercent = clampPercent(b.remaining_percent);
        }
        if (remainingPercent === null) continue;
        const usedPercent = round1(100 - remainingPercent);
        const label = normalizeAgyWindowLabel(b.name, b.window);
        const meta = agyWindowMeta(b.window, label);
        const resetsAt = toIsoDate(b.reset_time ?? b.resets_at ?? b.resetsAt);
        windows.push({
          id: stringField(b.id) || `${slugify(name)}-${slugify(label)}`,
          kind: meta.kind,
          label,
          remainingPercent,
          usedPercent,
          resetsAt,
          windowDurationMins: meta.windowDurationMins,
          status: windowStatus(remainingPercent),
          detail: null,
        });
      }

      if (windows.length > 0) {
        groups.push({
          id: slugify(name) || `group-${groups.length + 1}`,
          name,
          description,
          windows: sortWindows(windows),
        });
      }
    }
  } else if (typeof root.response === "string" && root.response.trim()) {
    // Fallback: 3- or 4-column TSV (`Group\tLabel\tNN%[\tResetISO]`).
    const lines = root.response
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const byName = new Map();
    for (const line of lines) {
      const parts = line.split("\t");
      if (parts.length < 3 || parts.length > 4) continue;
      const groupName = parts[0].trim();
      const rawLabel = parts[1].trim();
      const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(parts[2].trim());
      if (!groupName || !rawLabel || !pctMatch) continue;
      const remainingPercent = clampPercent(Number(pctMatch[1]));
      if (remainingPercent === null) continue;
      const label = normalizeAgyWindowLabel(rawLabel, null);
      const meta = agyWindowMeta(null, rawLabel);
      const resetsAt = toIsoDate(parts[3] || null);
      let group = byName.get(groupName);
      if (!group) {
        group = { id: slugify(groupName), name: groupName, description: null, windows: [] };
        byName.set(groupName, group);
        groups.push(group);
      }
      group.windows.push({
        id: `${group.id}-${slugify(label)}`,
        kind: meta.kind,
        label,
        remainingPercent,
        usedPercent: round1(100 - remainingPercent),
        resetsAt,
        windowDurationMins: meta.windowDurationMins,
        status: windowStatus(remainingPercent),
        detail: null,
      });
    }
    for (const g of groups) {
      g.windows = sortWindows(g.windows);
    }
  }

  return {
    harness: "agy",
    checkedAt,
    plan: null,
    account: null,
    description: stringField(cmdData.description) || null,
    groups,
    credits: null,
    unavailable:
      groups.length === 0
        ? {
            reason: "unavailable",
            message: stringField(root.error) || "No quota windows reported by agy.",
          }
        : null,
  };
}

function mergeCodexWindow(prev, patch) {
  if (!patch || typeof patch !== "object") return prev ?? null;
  const base = prev && typeof prev === "object" ? { ...prev } : {};
  if (typeof patch.usedPercent === "number" && Number.isFinite(patch.usedPercent)) {
    base.usedPercent = patch.usedPercent;
  }
  if (typeof patch.windowDurationMins === "number" && Number.isFinite(patch.windowDurationMins)) {
    base.windowDurationMins = patch.windowDurationMins;
  }
  if (patch.resetsAt !== undefined && patch.resetsAt !== null) {
    base.resetsAt = patch.resetsAt;
  }
  return Object.keys(base).length > 0 ? base : null;
}

function mergeCodexSnapshot(prev, patch) {
  if (!patch || typeof patch !== "object") return prev ?? null;
  const base = prev && typeof prev === "object" ? { ...prev } : {};
  for (const key of [
    "limitId",
    "limitName",
    "normalModelSlug",
    "planType",
    "rateLimitReachedType",
    "spendControlReached",
  ]) {
    if (patch[key] !== undefined && patch[key] !== null) {
      base[key] = patch[key];
    }
  }
  if (patch.primary !== undefined && patch.primary !== null) {
    base.primary = mergeCodexWindow(base.primary, patch.primary);
  }
  if (patch.secondary !== undefined && patch.secondary !== null) {
    base.secondary = mergeCodexWindow(base.secondary, patch.secondary);
  }
  if (patch.credits && typeof patch.credits === "object") {
    base.credits = { ...(base.credits || {}), ...patch.credits };
  }
  if (patch.individualLimit && typeof patch.individualLimit === "object") {
    base.individualLimit = { ...(base.individualLimit || {}), ...patch.individualLimit };
  }
  return base;
}

/**
 * Merges a sparse `account/rateLimits/updated` notification or fresh `account/rateLimits/read`
 * payload into the previously observed Codex rate-limit state without clearing existing fields.
 */
export function mergeCodexRateLimits(prev, patch) {
  if (!patch || typeof patch !== "object") return prev ?? null;
  const next = prev && typeof prev === "object" ? { ...prev } : {};

  if (patch.accountId) next.accountId = patch.accountId;
  if (typeof patch.ordinaryUsageAllowed === "boolean") {
    next.ordinaryUsageAllowed = patch.ordinaryUsageAllowed;
  }
  if (patch.rateLimitResetCredits && typeof patch.rateLimitResetCredits === "object") {
    next.rateLimitResetCredits = patch.rateLimitResetCredits;
  }

  const prevById =
    next.rateLimitsByLimitId && typeof next.rateLimitsByLimitId === "object"
      ? { ...next.rateLimitsByLimitId }
      : {};

  // Handle single-snapshot notification shape (`{ rateLimits: { limitId, ... } }` or direct snapshot).
  const singlePatch = patch.rateLimits && typeof patch.rateLimits === "object"
    ? patch.rateLimits
    : patch.primary || patch.secondary || patch.limitId
      ? patch
      : null;

  if (singlePatch) {
    const lid = stringField(singlePatch.limitId) || "codex";
    if (lid === "codex" || !next.rateLimits) {
      next.rateLimits = mergeCodexSnapshot(next.rateLimits, singlePatch);
    }
    prevById[lid] = mergeCodexSnapshot(prevById[lid], singlePatch);
  }

  if (patch.rateLimitsByLimitId && typeof patch.rateLimitsByLimitId === "object") {
    for (const [lid, snap] of Object.entries(patch.rateLimitsByLimitId)) {
      if (!snap || typeof snap !== "object") continue;
      prevById[lid] = mergeCodexSnapshot(prevById[lid], snap);
      if (lid === "codex") {
        next.rateLimits = mergeCodexSnapshot(next.rateLimits, snap);
      }
    }
  }

  if (Object.keys(prevById).length > 0) {
    next.rateLimitsByLimitId = prevById;
  }
  return next;
}

function normalizeCodexSnapshotWindows(snapshot, planType) {
  const s = recordField(snapshot);
  const windows = [];
  const lowerPlan = String(planType || s.planType || "").trim().toLowerCase();
  const isFreeOrGo = lowerPlan === "free" || lowerPlan === "go";

  const addPositionalWindow = (posKey, rawWin) => {
    if (!rawWin || typeof rawWin !== "object") return;
    const usedPercent = clampPercent(rawWin.usedPercent);
    if (usedPercent === null) return;
    const remainingPercent = round1(100 - usedPercent);
    const rawMins =
      typeof rawWin.windowDurationMins === "number" &&
      Number.isFinite(rawWin.windowDurationMins) &&
      rawWin.windowDurationMins > 0
        ? rawWin.windowDurationMins
        : isFreeOrGo
          ? 43200
          : posKey === "primary"
            ? 300
            : 10080;
    const { kind, label } = classifyDurationWindow(rawMins);
    const resetsAt = toIsoDate(rawWin.resetsAt);
    windows.push({
      id: posKey,
      kind,
      label,
      remainingPercent,
      usedPercent,
      resetsAt,
      windowDurationMins: rawMins,
      status: windowStatus(remainingPercent),
      detail: null,
    });
  };

  addPositionalWindow("primary", s.primary);
  addPositionalWindow("secondary", s.secondary);

  // Per T3 Code: seat-based plans spend individual credits only when no primary/secondary plan windows exist.
  if (windows.length === 0 && s.individualLimit && typeof s.individualLimit === "object") {
    const ind = s.individualLimit;
    const remainingPercent = clampPercent(ind.remainingPercent);
    if (remainingPercent !== null) {
      const usedPercent = round1(100 - remainingPercent);
      const detail =
        typeof ind.used === "number" && typeof ind.limit === "number" && ind.limit > 0
          ? `${ind.used} / ${ind.limit} credits`
          : null;
      windows.push({
        id: "individual",
        kind: "monthly",
        label: "Monthly Credit Limit",
        remainingPercent,
        usedPercent,
        resetsAt: toIsoDate(ind.resetsAt),
        windowDurationMins: 43200,
        status: windowStatus(remainingPercent),
        detail,
      });
    }
  }

  return sortWindows(windows);
}

export function normalizeCodexRateLimits(
  rateLimitsPayload,
  accountInfo = null,
  checkedAt = new Date().toISOString()
) {
  const root = recordField(rateLimitsPayload);
  const acct = recordField(accountInfo?.account ?? accountInfo);
  const byId = recordField(root.rateLimitsByLimitId);
  const entries = [];

  const keys = Object.keys(byId);
  if (keys.length > 0) {
    keys.sort((a, b) => (a === "codex" ? -1 : b === "codex" ? 1 : a.localeCompare(b)));
    for (const lid of keys) {
      if (byId[lid] && typeof byId[lid] === "object") {
        entries.push({ limitId: lid, snapshot: byId[lid] });
      }
    }
  } else if (root.rateLimits && typeof root.rateLimits === "object") {
    entries.push({
      limitId: stringField(root.rateLimits.limitId) || "codex",
      snapshot: root.rateLimits,
    });
  }

  const primarySnap = recordField(
    byId.codex ?? root.rateLimits ?? entries[0]?.snapshot ?? null
  );
  const plan = stringField(primarySnap.planType) || stringField(acct.planType) || null;
  const account = stringField(acct.email) || null;

  const groups = [];
  for (const { limitId, snapshot } of entries) {
    const windows = normalizeCodexSnapshotWindows(snapshot, plan);
    if (windows.length === 0) continue;
    const isMain = limitId === "codex";
    const name = isMain
      ? stringField(snapshot.limitName) || "Codex"
      : stringField(snapshot.limitName) || stringField(snapshot.normalModelSlug) || limitId;
    groups.push({
      id: slugify(limitId || name) || `codex-${groups.length + 1}`,
      name,
      description: isMain && plan ? `${plan.charAt(0).toUpperCase()}${plan.slice(1)} plan` : null,
      windows,
    });
  }

  const rawCredits = recordField(primarySnap.credits);
  const resetCreditsAvailable = Number(recordField(root.rateLimitResetCredits).availableCount) || 0;
  const hasCreditMeta =
    Boolean(rawCredits.hasCredits) ||
    Boolean(rawCredits.unlimited) ||
    (rawCredits.balance !== null && rawCredits.balance !== undefined) ||
    resetCreditsAvailable > 0;
  const credits = hasCreditMeta
    ? {
        hasCredits: Boolean(rawCredits.hasCredits),
        unlimited: Boolean(rawCredits.unlimited),
        balance: rawCredits.balance ?? null,
        resetCreditsAvailable,
      }
    : null;

  let unavailable = null;
  if (groups.length === 0) {
    if (accountInfo?.requiresOpenaiAuth && !acct.type && !acct.email) {
      unavailable = {
        reason: "unauthenticated",
        message: "Codex CLI is not authenticated. Run `codex login` to view rate limits.",
      };
    } else {
      unavailable = {
        reason: "unavailable",
        message: "No rate-limit windows were reported by Codex.",
      };
    }
  }

  return {
    harness: "codex",
    checkedAt,
    plan,
    account,
    description: null,
    groups,
    credits,
    unavailable,
  };
}

function claudeLiveWindowMeta(rateLimitType) {
  const t = String(rateLimitType || "").trim().toLowerCase();
  if (t === "five_hour") {
    return { id: "five_hour", kind: "session", label: "5-Hour Limit", windowDurationMins: 300 };
  }
  if (t === "seven_day") {
    return { id: "seven_day", kind: "weekly", label: "Weekly Limit", windowDurationMins: 10080 };
  }
  if (t === "seven_day_opus") {
    return { id: "seven_day_opus", kind: "weekly", label: "Opus Weekly Limit", windowDurationMins: 10080 };
  }
  if (t === "seven_day_sonnet") {
    return { id: "seven_day_sonnet", kind: "weekly", label: "Sonnet Weekly Limit", windowDurationMins: 10080 };
  }
  if (t === "seven_day_overage_included") {
    return {
      id: "seven_day_overage_included",
      kind: "weekly",
      label: "Weekly Model Allowance",
      windowDurationMins: 10080,
    };
  }
  if (t === "overage") {
    return { id: "monthly_spend", kind: "monthly", label: "Monthly Extra Spend", windowDurationMins: 43200 };
  }
  if (!t) return null;
  return {
    id: slugify(t),
    kind: t.includes("seven_day") ? "weekly" : "other",
    label: t.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
    windowDurationMins: t.includes("seven_day") ? 10080 : null,
  };
}

/**
 * Merges a live Claude CLI `rate_limit_event` (`rate_limit_info`) into a Map keyed by window id.
 * Note: `rate_limit_event.utilization` is on a 0..1 scale (unlike `get_usage` which uses 0..100).
 */
export function mergeClaudeRateLimitEvent(cacheMap, rawInfo, nowMs = Date.now()) {
  if (!(cacheMap instanceof Map)) return null;
  const info = recordField(rawInfo);
  const meta = claudeLiveWindowMeta(info.rateLimitType ?? info.rate_limit_type);
  if (!meta) return null;

  const rawUtil = info.utilization;
  let usedPercent = null;
  if (typeof rawUtil === "number" && Number.isFinite(rawUtil)) {
    usedPercent = clampPercent(rawUtil <= 1 ? rawUtil * 100 : rawUtil);
  } else if (info.status === "rejected") {
    usedPercent = 100;
  }
  if (usedPercent === null) return null;

  const resetsAt = toIsoDate(info.resetsAt ?? info.resets_at);
  const remainingPercent = round1(100 - usedPercent);
  const overage = Boolean(info.isUsingOverage || info.overageInUse);
  const exhausted = info.status === "rejected" || remainingPercent <= 0;

  const entry = {
    id: meta.id,
    kind: meta.kind,
    label: meta.label,
    remainingPercent,
    usedPercent,
    resetsAt,
    windowDurationMins: resetsAt ? meta.windowDurationMins : null,
    status: windowStatus(remainingPercent, { exhausted, overage }),
    detail: null,
    observedAt: nowMs,
  };
  cacheMap.set(meta.id, entry);
  return entry;
}

function formatMinorCurrency(amountMinor, currency = "USD", exponent = 2) {
  if (typeof amountMinor !== "number" || !Number.isFinite(amountMinor)) return null;
  const divisor = 10 ** (Number.isInteger(exponent) ? exponent : 2);
  const val = amountMinor / divisor;
  const sym = String(currency || "USD").toUpperCase() === "USD" ? "$" : `${currency} `;
  return `${sym}${val.toFixed(2)}`;
}

export function normalizeClaudeUsagePayload(
  getUsageRes,
  cachedLiveMap = null,
  accountInfo = null,
  checkedAt = new Date().toISOString()
) {
  const res = recordField(getUsageRes);
  const acct = recordField(accountInfo);
  const rl = res.rate_limits && typeof res.rate_limits === "object" ? res.rate_limits : null;
  const byId = new Map();

  if (rl) {
    if (rl.five_hour && typeof rl.five_hour === "object") {
      const usedPercent = clampPercent(rl.five_hour.utilization);
      if (usedPercent !== null) {
        const remainingPercent = round1(100 - usedPercent);
        byId.set("five_hour", {
          id: "five_hour",
          kind: "session",
          label: "5-Hour Limit",
          remainingPercent,
          usedPercent,
          resetsAt: toIsoDate(rl.five_hour.resets_at ?? rl.five_hour.resetsAt),
          windowDurationMins: 300,
          status: windowStatus(remainingPercent),
          detail: null,
        });
      }
    }

    if (rl.seven_day && typeof rl.seven_day === "object") {
      const usedPercent = clampPercent(rl.seven_day.utilization);
      if (usedPercent !== null) {
        const remainingPercent = round1(100 - usedPercent);
        byId.set("seven_day", {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly Limit",
          remainingPercent,
          usedPercent,
          resetsAt: toIsoDate(rl.seven_day.resets_at ?? rl.seven_day.resetsAt),
          windowDurationMins: 10080,
          status: windowStatus(remainingPercent),
          detail: null,
        });
      }
    }

    if (Array.isArray(rl.model_scoped)) {
      for (const scoped of rl.model_scoped) {
        const s = recordField(scoped);
        const displayName = stringField(s.display_name) || stringField(s.name);
        const usedPercent = clampPercent(s.utilization);
        if (!displayName || usedPercent === null) continue;
        const remainingPercent = round1(100 - usedPercent);
        const id = `seven_day_${slugify(displayName)}`;
        byId.set(id, {
          id,
          kind: "weekly",
          label: displayName,
          remainingPercent,
          usedPercent,
          resetsAt: toIsoDate(s.resets_at ?? s.resetsAt),
          windowDurationMins: 10080,
          status: windowStatus(remainingPercent),
          detail: null,
        });
      }
    }

    // Monthly spend / extra usage (skip $0 cap since there's no meaningful percentage).
    const spend = recordField(rl.spend);
    const extra = recordField(rl.extra_usage);
    let spendUsedPct = null;
    let spendDetail = null;
    if (spend.enabled && spend.used && spend.limit) {
      const u = recordField(spend.used);
      const l = recordField(spend.limit);
      if (
        typeof u.amount_minor === "number" &&
        typeof l.amount_minor === "number" &&
        l.amount_minor > 0 &&
        u.currency === l.currency &&
        u.exponent === l.exponent
      ) {
        spendUsedPct = clampPercent((u.amount_minor / l.amount_minor) * 100);
        const uFmt = formatMinorCurrency(u.amount_minor, u.currency, u.exponent);
        const lFmt = formatMinorCurrency(l.amount_minor, l.currency, l.exponent);
        if (uFmt && lFmt) spendDetail = `${uFmt} / ${lFmt}`;
      }
    } else if (extra.is_enabled) {
      const monthlyLimit = Number(extra.monthly_limit);
      const usedCredits = Number(extra.used_credits);
      if (Number.isFinite(monthlyLimit) && monthlyLimit > 0 && Number.isFinite(usedCredits)) {
        spendUsedPct = clampPercent((usedCredits / monthlyLimit) * 100);
      } else if (extra.monthly_limit !== 0) {
        spendUsedPct = clampPercent(extra.utilization);
      }
    }
    if (spendUsedPct !== null) {
      const remainingPercent = round1(100 - spendUsedPct);
      byId.set("monthly_spend", {
        id: "monthly_spend",
        kind: "monthly",
        label: "Monthly Extra Spend",
        remainingPercent,
        usedPercent: spendUsedPct,
        resetsAt: toIsoDate(spend.resets_at ?? extra.resets_at),
        windowDurationMins: 43200,
        status: windowStatus(remainingPercent),
        detail: spendDetail,
      });
    }
  }

  // Merge any live rate_limit_event windows that aren't in get_usage (or when get_usage was null).
  if (cachedLiveMap instanceof Map) {
    for (const [id, live] of cachedLiveMap.entries()) {
      if (!byId.has(id)) {
        const { observedAt: _ignored, ...clean } = live;
        byId.set(id, clean);
      }
    }
  }

  // T3 rule: an unstarted 5-hour session (0% used, no reset) while weekly is >=100% borrows weekly reset.
  const fiveHour = byId.get("five_hour");
  const sevenDay = byId.get("seven_day");
  if (
    fiveHour &&
    sevenDay &&
    fiveHour.usedPercent === 0 &&
    !fiveHour.resetsAt &&
    sevenDay.usedPercent >= 100 &&
    sevenDay.resetsAt
  ) {
    fiveHour.resetsAt = sevenDay.resetsAt;
  }

  const windows = sortWindows(Array.from(byId.values()));
  const plan =
    stringField(res.subscription_type) ||
    stringField(acct.subscriptionType) ||
    stringField(acct.subscription_type) ||
    null;
  const account = stringField(acct.emailAddress) || stringField(acct.email) || null;

  const groups =
    windows.length > 0
      ? [
          {
            id: "claude",
            name: "Claude",
            description: plan ? `${plan.charAt(0).toUpperCase()}${plan.slice(1)} plan` : null,
            windows,
          },
        ]
      : [];

  let unavailable = null;
  if (groups.length === 0) {
    const tokenSource = stringField(acct.tokenSource);
    if (tokenSource === "none" && !plan) {
      unavailable = {
        reason: "unauthenticated",
        message: "Claude Code is not signed in. Sign in with `claude` to view plan quota.",
      };
    } else if (res.rate_limits_available === false) {
      unavailable = {
        reason: "unavailable",
        message: "Plan rate limits are not available for this Claude account (API-key or Console billing).",
      };
    } else {
      unavailable = {
        reason: "unavailable",
        message: "Unable to read Claude plan rate limits (check auth or CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).",
      };
    }
  }

  return {
    harness: "claude",
    checkedAt,
    plan,
    account,
    description: null,
    groups,
    credits: null,
    unavailable,
  };
}

export function buildSessionUsageSummary(metaUsage, model = null) {
  const u = recordField(metaUsage);
  const modelLabel =
    typeof model === "string"
      ? model
      : model && typeof model === "object"
        ? stringField(model.name) || stringField(model.id) || stringField(model.ref) || null
        : null;
  return {
    model: modelLabel,
    contextTokens: Number.isFinite(u.contextTokens) ? u.contextTokens : null,
    contextWindow: Number.isFinite(u.contextWindow) ? u.contextWindow : null,
    contextPercent: Number.isFinite(u.contextPercent) ? u.contextPercent : null,
    inputTokens: Number.isFinite(u.inputTokens) ? u.inputTokens : 0,
    outputTokens: Number.isFinite(u.outputTokens) ? u.outputTokens : 0,
    cacheReadTokens: Number.isFinite(u.cacheReadTokens) ? u.cacheReadTokens : 0,
    cacheWriteTokens: Number.isFinite(u.cacheWriteTokens) ? u.cacheWriteTokens : 0,
    totalTokens: Number.isFinite(u.totalTokens) ? u.totalTokens : 0,
    cacheHitRate: Number.isFinite(u.cacheHitRate) ? u.cacheHitRate : null,
    costUsd: Number.isFinite(u.costUsd) ? u.costUsd : null,
    tps: Number.isFinite(u.tps) ? u.tps : null,
  };
}
