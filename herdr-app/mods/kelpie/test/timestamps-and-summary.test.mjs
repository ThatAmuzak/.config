import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFlatRows,
  formatLocalTimestamp,
  formatWorkedDuration,
} from "../format.js";
import { rowHeightSig } from "../scroll-window.js";
import { applyEvent, applySnapshot, createTimelineState } from "../timeline-state.js";

test("formatLocalTimestamp formats same-day as HH:MM, different-day with ordinal date, and rejects invalid input", () => {
  assert.equal(formatLocalTimestamp(0), "");
  assert.equal(formatLocalTimestamp(-100), "");
  assert.equal(formatLocalTimestamp(NaN), "");
  assert.equal(formatLocalTimestamp(null), "");
  assert.equal(formatLocalTimestamp(undefined), "");

  const now = new Date(2027, 0, 2, 18, 0, 0).getTime();
  const sameDayMorning = new Date(2027, 0, 2, 9, 5, 7).getTime();
  const sameDayLate = new Date(2027, 0, 2, 23, 59, 59).getTime();
  assert.equal(formatLocalTimestamp(sameDayMorning, now), "09:05");
  assert.equal(formatLocalTimestamp(sameDayLate, now), "23:59");

  const prevDay = new Date(2027, 0, 1, 17, 28, 45).getTime();
  assert.equal(formatLocalTimestamp(prevDay, now), "1st Jan, 17:28");

  const cases = [
    [new Date(2027, 1, 2, 8, 3, 0).getTime(), "2nd Feb, 08:03"],
    [new Date(2027, 2, 3, 12, 0, 0).getTime(), "3rd Mar, 12:00"],
    [new Date(2027, 3, 4, 0, 5, 0).getTime(), "4th Apr, 00:05"],
    [new Date(2027, 4, 11, 14, 20, 0).getTime(), "11th May, 14:20"],
    [new Date(2027, 5, 12, 14, 20, 0).getTime(), "12th Jun, 14:20"],
    [new Date(2027, 6, 13, 14, 20, 0).getTime(), "13th Jul, 14:20"],
    [new Date(2027, 7, 21, 9, 15, 0).getTime(), "21st Aug, 09:15"],
    [new Date(2027, 8, 22, 9, 15, 0).getTime(), "22nd Sep, 09:15"],
    [new Date(2027, 9, 23, 9, 15, 0).getTime(), "23rd Oct, 09:15"],
    [new Date(2026, 11, 31, 23, 59, 0).getTime(), "31st Dec, 23:59"],
  ];
  for (const [ts, expected] of cases) {
    assert.equal(formatLocalTimestamp(ts, now), expected);
  }
});

test("formatWorkedDuration omits zero units with singular/plural grammar", () => {
  assert.equal(formatWorkedDuration(3735000), "Worked for 1 hour, 2 minutes, 15 seconds");
  assert.equal(formatWorkedDuration(134000), "Worked for 2 minutes, 14 seconds");
  assert.equal(formatWorkedDuration(18000), "Worked for 18 seconds");
  assert.equal(formatWorkedDuration(3600000), "Worked for 1 hour");
  assert.equal(formatWorkedDuration(60000), "Worked for 1 minute");
  assert.equal(formatWorkedDuration(999), "Worked for <1 second");
  assert.equal(formatWorkedDuration(0), "Worked for <1 second");
  assert.equal(formatWorkedDuration(7322000), "Worked for 2 hours, 2 minutes, 2 seconds");
  assert.equal(formatWorkedDuration(-1), "");
  assert.equal(formatWorkedDuration(NaN), "");
});

test("buildFlatRows propagates ts onto user, cot-hdr, tool-hdr, first assistant md/math row, and emits turn-summary", () => {
  const tsUser = new Date(2027, 0, 2, 10, 0, 0).getTime();
  const tsAsst = new Date(2027, 0, 2, 10, 0, 5).getTime();
  const tsTool = new Date(2027, 0, 2, 10, 0, 8).getTime();
  const tsSummary = new Date(2027, 0, 2, 10, 2, 14).getTime();

  const items = [
    { id: "u1", role: "user", text: "Check things", delivery: "prompt", ts: tsUser },
    {
      id: "a1",
      role: "assistant",
      done: true,
      ts: tsAsst,
      blocks: [
        { type: "thinking", text: "Let me inspect" },
        { type: "text", text: "First part.\n```js\nconst x = 1;\n```\nSecond part." },
      ],
    },
    {
      id: "t1",
      role: "tool",
      toolCallId: "t1",
      toolName: "bash",
      args: { command: "echo ok" },
      status: "done",
      output: "ok",
      durationMs: 250,
      ts: tsTool,
    },
    { id: "turn-summary-4", role: "turn_summary", durationMs: 134000, ts: tsSummary },
  ];

  const rows = buildFlatRows(items, { cwd: "C:/repo", widthPx: 720 });
  const userRow = rows.find((r) => r.kind === "user");
  const cotRow = rows.find((r) => r.kind === "cot-hdr");
  const mdRows = rows.filter((r) => r.kind === "md");
  const toolRow = rows.find((r) => r.kind === "tool-hdr");
  const summaryRow = rows.find((r) => r.kind === "turn-summary");

  assert.equal(userRow.ts, tsUser);
  assert.equal(cotRow.ts, tsAsst);
  assert.equal(mdRows.length, 2);
  assert.equal(mdRows[0].ts, tsAsst);
  assert.equal(mdRows[1].ts, undefined);
  assert.equal(toolRow.ts, tsTool);
  assert.ok(summaryRow);
  assert.equal(summaryRow.text, "Worked for 2 minutes, 14 seconds");
  assert.equal(summaryRow.ts, tsSummary);
  assert.equal(rowHeightSig(summaryRow), `134000:${tsSummary}`);
});

test("timeline-state mirrors turn_summary on live turn_completed and avoids duplicates on snapshot hydration", () => {
  const state = createTimelineState();
  applyEvent(state, { seq: 1, type: "user_message", messageId: "u1", text: "Hi", ts: 1000 });
  applyEvent(state, { seq: 2, type: "turn_started", ts: 1010 });
  applyEvent(state, { seq: 3, type: "text_delta", messageId: "a1", delta: "Hello!", ts: 1500 });
  applyEvent(state, { seq: 4, type: "message_end", role: "assistant", messageId: "a1", text: "Hello!", ts: 2000 });
  applyEvent(state, {
    seq: 5,
    type: "turn_completed",
    ts: 19000,
    turnDurationMs: 18000,
    turnSummaryItem: { id: "turn-summary-5", role: "turn_summary", durationMs: 18000, ts: 19000 },
  });

  const summaries = state.items.filter((i) => i.role === "turn_summary");
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].id, "turn-summary-5");
  assert.equal(summaries[0].durationMs, 18000);

  // Hydrating snapshot containing the same turn_summary does not duplicate it.
  applySnapshot(state, {
    seq: 5,
    timeline: [...state.items],
  });
  assert.equal(state.items.filter((i) => i.role === "turn_summary").length, 1);

  // Live fallback without turnSummaryItem computes duration from event.usage.turnDurationMs.
  applyEvent(state, { seq: 6, type: "user_message", messageId: "u2", text: "Again", ts: 30000 });
  applyEvent(state, { seq: 7, type: "turn_started", ts: 30010 });
  applyEvent(state, { seq: 8, type: "message_end", role: "assistant", messageId: "a2", text: "Done", ts: 35000 });
  applyEvent(state, { seq: 9, type: "turn_completed", ts: 36000, usage: { turnDurationMs: 6000 } });
  const summaries2 = state.items.filter((i) => i.role === "turn_summary");
  assert.equal(summaries2.length, 2);
  assert.equal(summaries2[1].durationMs, 6000);
});
