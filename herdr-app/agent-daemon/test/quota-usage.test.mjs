import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSessionUsageSummary,
  mergeClaudeRateLimitEvent,
  mergeCodexRateLimits,
  normalizeAgyUsagePayload,
  normalizeClaudeUsagePayload,
  normalizeCodexRateLimits,
} from "../src/quota.mjs";

test("normalizeAgyUsagePayload parses live agy usage --json groups and sorts windows shortest-first", () => {
  const raw = JSON.stringify({
    status: "SUCCESS",
    response:
      "Gemini Models\tWeekly Limit Remaining\t79%\t2027-01-05T08:38:34Z\nGemini Models\tFive Hour Limit Remaining\t19%\t2027-01-02T08:23:39Z\n",
    command: {
      name: "usage",
      data: {
        description: "Shared weekly and 5-hour limits.",
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini Neon, Gemini Carbon",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.7914,
                reset_time: "2027-01-05T08:38:34Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.1921,
                reset_time: "2027-01-02T08:23:39Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 1,
              },
            ],
          },
        ],
      },
    },
  });

  const out = normalizeAgyUsagePayload(raw, "2027-01-02T05:30:00.000Z");
  assert.equal(out.harness, "agy");
  assert.equal(out.unavailable, null);
  assert.equal(out.groups.length, 2);

  const gemini = out.groups[0];
  assert.equal(gemini.name, "Gemini Models");
  assert.equal(gemini.windows.length, 2);
  // 5h window sorted before weekly window
  assert.equal(gemini.windows[0].id, "gemini-5h");
  assert.equal(gemini.windows[0].kind, "session");
  assert.equal(gemini.windows[0].label, "5-Hour Limit");
  assert.equal(gemini.windows[0].remainingPercent, 19.2);
  assert.equal(gemini.windows[0].usedPercent, 80.8);
  assert.equal(gemini.windows[0].windowDurationMins, 300);
  assert.equal(gemini.windows[0].status, "warning");
  assert.equal(gemini.windows[0].resetsAt, "2027-01-02T08:23:39.000Z");

  assert.equal(gemini.windows[1].id, "gemini-weekly");
  assert.equal(gemini.windows[1].kind, "weekly");
  assert.equal(gemini.windows[1].remainingPercent, 79.1);
  assert.equal(gemini.windows[1].windowDurationMins, 10080);
  assert.equal(gemini.windows[1].status, "ok");

  assert.equal(out.groups[1].windows[0].remainingPercent, 100);
  assert.equal(out.groups[1].windows[0].resetsAt, null);
});

test("normalizeAgyUsagePayload falls back cleanly to 4-column TSV output", () => {
  const tsv =
    "Gemini Models\tFive Hour Limit Remaining\t45%\t2027-01-02T09:00:00Z\n" +
    "Gemini Models\tWeekly Limit Remaining\t88%\t2027-01-08T00:00:00Z\n";
  const out = normalizeAgyUsagePayload(tsv, "2027-01-02T05:30:00.000Z");
  assert.equal(out.groups.length, 1);
  assert.equal(out.groups[0].windows[0].remainingPercent, 45);
  assert.equal(out.groups[0].windows[0].windowDurationMins, 300);
  assert.equal(out.groups[0].windows[1].remainingPercent, 88);
  assert.equal(out.groups[0].windows[1].windowDurationMins, 10080);
});

test("normalizeCodexRateLimits classifies positional windows by windowDurationMins and merges sparse updates", () => {
  const initialRead = {
    rateLimits: {
      limitId: "codex",
      limitName: null,
      planType: "plus",
      primary: { usedPercent: 32, windowDurationMins: 300, resetsAt: 1800000000 },
      secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1800500000 },
      credits: { hasCredits: true, unlimited: false, balance: "$12.00" },
    },
    rateLimitsByLimitId: {
      codex: {
        limitId: "codex",
        planType: "plus",
        primary: { usedPercent: 32, windowDurationMins: 300, resetsAt: 1800000000 },
        secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1800500000 },
        credits: { hasCredits: true, unlimited: false, balance: "$12.00" },
      },
    },
    rateLimitResetCredits: { availableCount: 2, credits: [] },
  };

  // Sparse update only modifies primary.usedPercent — secondary & credits must survive intact.
  const merged = mergeCodexRateLimits(initialRead, {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 45 },
      secondary: null,
    },
  });

  const out = normalizeCodexRateLimits(
    merged,
    { account: { email: "dev@example.com", planType: "plus" } },
    "2027-01-02T05:30:00.000Z"
  );
  assert.equal(out.harness, "codex");
  assert.equal(out.plan, "plus");
  assert.equal(out.account, "dev@example.com");
  assert.equal(out.groups.length, 1);
  assert.equal(out.groups[0].name, "Codex");
  assert.equal(out.groups[0].windows.length, 2);
  assert.equal(out.groups[0].windows[0].label, "5-Hour Limit");
  assert.equal(out.groups[0].windows[0].remainingPercent, 55);
  assert.equal(out.groups[0].windows[0].usedPercent, 45);
  assert.equal(out.groups[0].windows[0].resetsAt, new Date(1800000000 * 1000).toISOString());
  assert.equal(out.groups[0].windows[1].label, "Weekly Limit");
  assert.equal(out.groups[0].windows[1].remainingPercent, 40);
  assert.equal(out.credits.resetCreditsAvailable, 2);
  assert.equal(out.credits.balance, "$12.00");
});

test("normalizeCodexRateLimits handles free monthly primary window and individualLimit fallback", () => {
  const freeOut = normalizeCodexRateLimits({
    rateLimits: {
      limitId: "codex",
      planType: "free",
      primary: { usedPercent: 10, windowDurationMins: 43200, resetsAt: 1801451868 },
      secondary: null,
    },
  });
  assert.equal(freeOut.groups[0].windows[0].kind, "monthly");
  assert.equal(freeOut.groups[0].windows[0].label, "Monthly Limit");
  assert.equal(freeOut.groups[0].windows[0].remainingPercent, 90);

  const seatOut = normalizeCodexRateLimits({
    rateLimits: {
      limitId: "codex",
      planType: "team",
      primary: null,
      secondary: null,
      individualLimit: { remainingPercent: 64, used: 36, limit: 100, resetsAt: 1801451868 },
    },
  });
  assert.equal(seatOut.groups[0].windows.length, 1);
  assert.equal(seatOut.groups[0].windows[0].id, "individual");
  assert.equal(seatOut.groups[0].windows[0].remainingPercent, 64);
  assert.equal(seatOut.groups[0].windows[0].detail, "36 / 100 credits");
});

test("normalizeClaudeUsagePayload handles get_usage (0-100) and live rate_limit_event (0-1) scales", () => {
  const liveMap = new Map();
  mergeClaudeRateLimitEvent(liveMap, {
    status: "allowed_warning",
    rateLimitType: "seven_day_opus",
    utilization: 0.85,
    resetsAt: 1800500000,
  });

  const getUsageRes = {
    subscription_type: "max",
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 24, resets_at: "2027-01-02T09:00:00Z" },
      seven_day: { utilization: 62, resets_at: "2027-01-07T00:00:00Z" },
      model_scoped: [
        { display_name: "Sonnet Weekly", utilization: 15, resets_at: "2027-01-07T00:00:00Z" },
      ],
      spend: {
        enabled: true,
        used: { amount_minor: 1250, currency: "USD", exponent: 2 },
        limit: { amount_minor: 5000, currency: "USD", exponent: 2 },
        resets_at: "2027-02-01T00:00:00Z",
      },
    },
  };

  const out = normalizeClaudeUsagePayload(
    getUsageRes,
    liveMap,
    { emailAddress: "alice@example.com", subscriptionType: "max" },
    "2027-01-02T05:30:00.000Z"
  );
  assert.equal(out.harness, "claude");
  assert.equal(out.plan, "max");
  assert.equal(out.account, "alice@example.com");
  assert.equal(out.unavailable, null);
  assert.equal(out.groups.length, 1);

  const byId = new Map(out.groups[0].windows.map((w) => [w.id, w]));
  assert.equal(byId.get("five_hour").remainingPercent, 76);
  assert.equal(byId.get("five_hour").usedPercent, 24);
  assert.equal(byId.get("seven_day").remainingPercent, 38);
  assert.equal(byId.get("seven_day_sonnet-weekly").remainingPercent, 85);
  assert.equal(byId.get("seven_day_opus").remainingPercent, 15);
  assert.equal(byId.get("seven_day_opus").status, "warning");
  assert.equal(byId.get("monthly_spend").remainingPercent, 75);
  assert.equal(byId.get("monthly_spend").detail, "$12.50 / $50.00");
});

test("normalizeClaudeUsagePayload borrows weekly reset when 5h is 0% and weekly is exhausted", () => {
  const out = normalizeClaudeUsagePayload({
    subscription_type: "pro",
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 0, resets_at: null },
      seven_day: { utilization: 100, resets_at: "2027-01-07T00:00:00Z" },
    },
  });
  const byId = new Map(out.groups[0].windows.map((w) => [w.id, w]));
  assert.equal(byId.get("five_hour").resetsAt, "2027-01-07T00:00:00.000Z");
  assert.equal(byId.get("seven_day").status, "exhausted");
});

test("normalizeClaudeUsagePayload reports unauthenticated when signed out", () => {
  const out = normalizeClaudeUsagePayload(
    { subscription_type: null, rate_limits_available: false, rate_limits: null },
    new Map(),
    { tokenSource: "none", apiProvider: "firstParty" }
  );
  assert.equal(out.groups.length, 0);
  assert.equal(out.unavailable.reason, "unauthenticated");
});

test("buildSessionUsageSummary extracts model label and numeric usage fields", () => {
  const summary = buildSessionUsageSummary(
    {
      contextTokens: 12000,
      contextWindow: 200000,
      contextPercent: 6,
      inputTokens: 10000,
      outputTokens: 2000,
      totalTokens: 12000,
      cacheHitRate: 0.5,
      costUsd: 0.12,
    },
    { id: "gpt-5.4", name: "GPT-5.4" }
  );
  assert.equal(summary.model, "GPT-5.4");
  assert.equal(summary.contextPercent, 6);
  assert.equal(summary.costUsd, 0.12);
});
