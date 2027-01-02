import assert from "node:assert/strict";
import test from "node:test";
import { computeQuotaPace, formatQuotaReset } from "../format.js";
import { BUILTIN_COMMANDS, mergeCommands } from "../pickers.js";

test("BUILTIN_COMMANDS exposes /usage and /status and deduplicates harness commands", () => {
  const names = BUILTIN_COMMANDS.map((c) => c.name);
  assert.ok(names.includes("usage"));
  assert.ok(names.includes("status"));

  const merged = mergeCommands([
    { name: "usage", description: "Harness usage", source: "extension" },
    { name: "status", description: "Harness status", source: "extension" },
    { name: "custom", description: "Custom skill", source: "skill" },
  ]);
  assert.equal(merged.filter((c) => c.name === "usage").length, 1);
  assert.equal(merged.filter((c) => c.name === "status").length, 1);
  assert.equal(merged.find((c) => c.name === "usage").source, "builtin");
  assert.ok(merged.some((c) => c.name === "custom"));
});

test("computeQuotaPace classifies under, on, and ahead of pace around +-5% band", () => {
  const nowMs = Date.parse("2027-01-02T05:00:00Z");
  const resetIso = "2027-01-02T07:30:00Z"; // 2.5h left of 5h -> 50% time remaining

  const under = computeQuotaPace(
    { remainingPercent: 80, resetsAt: resetIso, windowDurationMins: 300 },
    nowMs
  );
  assert.equal(under.state, "under");
  assert.equal(under.label, "Under pace");
  assert.ok(Math.abs(under.timeRemainingPct - 50) < 0.5);

  const on = computeQuotaPace(
    { remainingPercent: 52, resetsAt: resetIso, windowDurationMins: 300 },
    nowMs
  );
  assert.equal(on.state, "on");
  assert.equal(on.label, "On pace");

  const ahead = computeQuotaPace(
    { remainingPercent: 20, resetsAt: resetIso, windowDurationMins: 300 },
    nowMs
  );
  assert.equal(ahead.state, "ahead");
  assert.equal(ahead.label, "Ahead of pace");
});

test("formatQuotaReset handles future countdowns and past timestamps", () => {
  const nowMs = Date.parse("2027-01-02T05:00:00Z");
  const soon = formatQuotaReset("2027-01-02T04:59:00Z", nowMs);
  assert.equal(soon, "resets soon");

  const later = formatQuotaReset("2027-01-02T07:35:00Z", nowMs);
  assert.ok(later.startsWith("resets in 2h 35m ("));
});
