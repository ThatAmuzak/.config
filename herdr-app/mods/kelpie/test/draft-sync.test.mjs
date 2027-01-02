import assert from "node:assert/strict";
import test from "node:test";
import {
  extractSnapshotDraftState,
  normalizeDraftState,
  reconcileIncomingDraft,
} from "../draft-sync.js";

test("PC types A, phone finishes A+B and sends -> PC clears live even if partially edited or within typing guard", () => {
  // PC synced A at rev 1, then typed a trailing edit 300ms ago (unsynced)
  const decision = reconcileIncomingDraft({
    localText: "Prompt A ",
    lastSyncedText: "Prompt A",
    knownRev: 1,
    lastLocalEditAt: 10_000,
    localClientId: "desktop_1",
    now: 10_300,
    remote: {
      text: "",
      rev: 2,
      reason: "submit",
      updatedAt: 10_250,
      sourceClientId: "mobile_1",
    },
    fromSnapshot: false,
  });

  assert.equal(decision.action, "apply");
  assert.equal(decision.text, "");
  assert.equal(decision.nextRev, 2);
  assert.equal(decision.nextSyncedText, "");
  assert.equal(decision.clearEditTime, true);
});

test("PC reconnects after missing live submit frame -> tombstone clears stale A instead of re-uploading it", () => {
  const snapshot = {
    mode: "delta",
    draft: null,
    draftRev: 2,
    draftState: {
      text: "",
      rev: 2,
      reason: "submit",
      updatedAt: 12_000,
      sourceClientId: "mobile_1",
    },
    session: { id: "sess_1" },
  };
  const extracted = extractSnapshotDraftState(snapshot);
  assert.equal(extracted.reason, "submit");
  assert.equal(extracted.rev, 2);

  const decision = reconcileIncomingDraft({
    localText: "Prompt A",
    lastSyncedText: "Prompt A",
    knownRev: 1,
    lastLocalEditAt: 9_000,
    localClientId: "desktop_1",
    now: 15_000,
    remote: extracted,
    fromSnapshot: true,
    isReconnect: true,
  });

  assert.equal(decision.action, "apply");
  assert.equal(decision.text, "");
  assert.equal(decision.nextRev, 2);
  assert.equal(decision.nextSyncedText, "");
});

test("PC typing brand-new prompt C AFTER remote submit is preserved on duplicate/reconnect snapshot", () => {
  // PC already saw submit rev=2, cleared, then user started typing C
  const decision = reconcileIncomingDraft({
    localText: "Brand new prompt C",
    lastSyncedText: "",
    knownRev: 2,
    lastLocalEditAt: 20_000,
    localClientId: "desktop_1",
    now: 21_000,
    remote: {
      text: "",
      rev: 2,
      reason: "submit",
      updatedAt: 12_000,
      sourceClientId: "mobile_1",
    },
    fromSnapshot: true,
    isReconnect: true,
  });

  assert.equal(decision.action, "push");
  assert.equal(decision.text, "Brand new prompt C");
  assert.equal(decision.nextRev, 2);

  // Duplicate live frame for already-seen rev=2 is a no-op
  const liveDup = reconcileIncomingDraft({
    localText: "Brand new prompt C",
    lastSyncedText: "",
    knownRev: 2,
    lastLocalEditAt: 20_000,
    localClientId: "desktop_1",
    now: 21_000,
    remote: {
      text: "",
      rev: 2,
      reason: "submit",
      updatedAt: 12_000,
      sourceClientId: "mobile_1",
    },
    fromSnapshot: false,
  });
  assert.equal(liveDup.action, "noop");
  assert.equal(liveDup.text, "Brand new prompt C");
});

test("session_reset (/new, /clear, /resume) clears draft unconditionally on live and snapshot", () => {
  const decision = reconcileIncomingDraft({
    localText: "Unsent draft",
    lastSyncedText: "",
    knownRev: 1,
    lastLocalEditAt: 10_000,
    localClientId: "desktop_1",
    now: 10_100,
    remote: {
      text: "",
      rev: 2,
      reason: "reset",
      updatedAt: 10_050,
      sourceClientId: null,
    },
    fromSnapshot: false,
  });

  assert.equal(decision.action, "apply");
  assert.equal(decision.text, "");
  assert.equal(decision.nextRev, 2);
});

test("own submit echo advances knownRev without clobbering brand-new text typed right after send", () => {
  const decision = reconcileIncomingDraft({
    localText: "Immediate next message",
    lastSyncedText: "",
    knownRev: 1,
    lastLocalEditAt: 10_200,
    localClientId: "desktop_1",
    now: 10_250,
    remote: {
      text: "",
      rev: 2,
      reason: "submit",
      updatedAt: 10_100,
      sourceClientId: "desktop_1",
    },
    fromSnapshot: false,
  });

  assert.equal(decision.action, "noop");
  assert.equal(decision.nextRev, 2);
  assert.equal(decision.text, "Immediate next message");
});

test("offline edit on PC is pushed on reconnect when nothing was submitted, and remote live edit respects typing guard", () => {
  // Offline edit while server stayed at rev=1
  const reconnectPush = reconcileIncomingDraft({
    localText: "A + offline PC edit",
    lastSyncedText: "A",
    knownRev: 1,
    lastLocalEditAt: 15_000,
    localClientId: "desktop_1",
    now: 20_000,
    remote: {
      text: "A",
      rev: 1,
      reason: "edit",
      updatedAt: 10_000,
      sourceClientId: "mobile_1",
    },
    fromSnapshot: true,
    isReconnect: true,
  });
  assert.equal(reconnectPush.action, "push");
  assert.equal(reconnectPush.text, "A + offline PC edit");
  assert.equal(reconnectPush.nextRev, 1);

  // Active typing guard protects against live remote edit while advancing rev
  const guarded = reconcileIncomingDraft({
    localText: "Typing locally",
    lastSyncedText: "Old",
    knownRev: 1,
    lastLocalEditAt: 20_000,
    localClientId: "desktop_1",
    now: 20_800,
    remote: {
      text: "Remote edit",
      rev: 2,
      reason: "edit",
      updatedAt: 20_700,
      sourceClientId: "mobile_1",
    },
    fromSnapshot: false,
  });
  assert.equal(guarded.action, "noop");
  assert.equal(guarded.nextRev, 2);

  // Legacy daemon reconnect with draft=null clears previously synced draft instead of resurrecting
  const legacyClear = reconcileIncomingDraft({
    localText: "Old synced A",
    lastSyncedText: "Old synced A",
    knownRev: 0,
    lastLocalEditAt: 5_000,
    localClientId: "desktop_1",
    now: 25_000,
    remote: normalizeDraftState(null),
    fromSnapshot: true,
    isReconnect: true,
  });
  assert.equal(legacyClear.action, "apply");
  assert.equal(legacyClear.text, "");
});
