export const DRAFT_ACTIVE_TYPING_GUARD_MS = 2000;

const VALID_DRAFT_REASONS = new Set(["none", "edit", "clear", "submit", "reset"]);

export function normalizeDraftState(raw) {
  if (!raw || typeof raw !== "object") {
    return {
      text: "",
      rev: 0,
      reason: "none",
      updatedAt: 0,
      sourceClientId: null,
    };
  }
  const text = typeof raw.text === "string" ? raw.text : "";
  const rev = Number.isInteger(raw.rev) && raw.rev >= 0 ? raw.rev : 0;
  const updatedAt = Number.isFinite(raw.updatedAt) && raw.updatedAt > 0 ? Math.floor(raw.updatedAt) : 0;
  const sourceClientId =
    typeof raw.sourceClientId === "string" && raw.sourceClientId.trim()
      ? raw.sourceClientId.trim()
      : null;
  let reason = VALID_DRAFT_REASONS.has(raw.reason) ? raw.reason : "";
  if (!reason) {
    if (text.length > 0) reason = "edit";
    else if (rev > 0 || updatedAt > 0 || sourceClientId) reason = "clear";
    else reason = "none";
  }
  return { text, rev, reason, updatedAt, sourceClientId };
}

export function extractSnapshotDraftState(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return normalizeDraftState(null);
  const raw =
    snapshot.draftState ??
    snapshot.session?.draftState ??
    snapshot.draft ??
    snapshot.session?.draft ??
    null;
  const state = normalizeDraftState(raw);
  if (state.rev === 0) {
    const fallbackRev =
      Number.isInteger(snapshot.draftRev) && snapshot.draftRev > 0
        ? snapshot.draftRev
        : Number.isInteger(snapshot.session?.draftRev) && snapshot.session.draftRev > 0
          ? snapshot.session.draftRev
          : 0;
    if (fallbackRev > 0) {
      state.rev = fallbackRev;
      if (state.reason === "none") state.reason = state.text ? "edit" : "clear";
    }
  }
  return state;
}

export function reconcileIncomingDraft({
  localText = "",
  lastSyncedText = "",
  knownRev = 0,
  lastLocalEditAt = 0,
  localClientId = null,
  now = Date.now(),
  remote = null,
  fromSnapshot = false,
  isReconnect = false,
  activeTypingGuardMs = DRAFT_ACTIVE_TYPING_GUARD_MS,
} = {}) {
  const r = normalizeDraftState(remote);
  const prevRev = Number.isInteger(knownRev) && knownRev >= 0 ? knownRev : 0;
  const nextRev = Math.max(prevRev, r.rev);
  const isOwnSource = Boolean(r.sourceClientId && localClientId && r.sourceClientId === localClientId);
  const recentlyEdited = lastLocalEditAt > 0 && now - lastLocalEditAt < activeTypingGuardMs;
  const localDirty = localText !== lastSyncedText;

  // 1. Server revision has not advanced past what we already observed.
  if (r.rev > 0 && r.rev <= prevRev) {
    if (fromSnapshot && localText.length > 0 && localText !== r.text) {
      return {
        action: "push",
        text: localText,
        nextRev: prevRev,
        nextSyncedText: lastSyncedText,
        clearEditTime: false,
        forcePush: false,
      };
    }
    return {
      action: "noop",
      text: localText,
      nextRev: prevRev,
      nextSyncedText: localText === r.text ? r.text : lastSyncedText,
      clearEditTime: false,
      forcePush: false,
    };
  }

  // 2. Session reset clears all clients regardless of sourceClientId.
  if (r.reason === "reset") {
    return {
      action: localText.length > 0 ? "apply" : "noop",
      text: "",
      nextRev,
      nextSyncedText: "",
      clearEditTime: true,
      forcePush: false,
    };
  }

  // 3. Own client echo: always advance rev; never clobber subsequent local typing.
  if (isOwnSource) {
    if (fromSnapshot) {
      if (r.reason === "submit" || r.reason === "clear") {
        if (r.rev > prevRev && localText.length > 0 && !localDirty) {
          return {
            action: "apply",
            text: "",
            nextRev,
            nextSyncedText: "",
            clearEditTime: true,
            forcePush: false,
          };
        }
        if (localText.length > 0 && localDirty) {
          return {
            action: "push",
            text: localText,
            nextRev,
            nextSyncedText: lastSyncedText,
            clearEditTime: false,
            forcePush: false,
          };
        }
        return {
          action: "noop",
          text: localText,
          nextRev,
          nextSyncedText: "",
          clearEditTime: false,
          forcePush: false,
        };
      }
      if (r.text.length > 0) {
        if (localText.length === 0) {
          return {
            action: "apply",
            text: r.text,
            nextRev,
            nextSyncedText: r.text,
            clearEditTime: true,
            forcePush: false,
          };
        }
        if (localText !== r.text) {
          return {
            action: "push",
            text: localText,
            nextRev,
            nextSyncedText: lastSyncedText,
            clearEditTime: false,
            forcePush: false,
          };
        }
        return {
          action: "noop",
          text: localText,
          nextRev,
          nextSyncedText: r.text,
          clearEditTime: false,
          forcePush: false,
        };
      }
    }
    return {
      action: "noop",
      text: localText,
      nextRev,
      nextSyncedText: localText === r.text ? r.text : lastSyncedText,
      clearEditTime: false,
      forcePush: false,
    };
  }

  // 4. Remote submit at a newer revision unconditionally clears stale pre-submit draft.
  if (r.reason === "submit") {
    return {
      action: localText.length > 0 ? "apply" : "noop",
      text: "",
      nextRev,
      nextSyncedText: "",
      clearEditTime: true,
      forcePush: false,
    };
  }

  // 5. Remote explicit clear.
  if (r.reason === "clear" || (!fromSnapshot && r.text.length === 0)) {
    if (localText.length === 0) {
      return {
        action: "noop",
        text: "",
        nextRev,
        nextSyncedText: "",
        clearEditTime: true,
        forcePush: false,
      };
    }
    if (fromSnapshot) {
      return {
        action: "apply",
        text: "",
        nextRev,
        nextSyncedText: "",
        clearEditTime: true,
        forcePush: false,
      };
    }
    if (!recentlyEdited || !localDirty) {
      return {
        action: "apply",
        text: "",
        nextRev,
        nextSyncedText: "",
        clearEditTime: true,
        forcePush: false,
      };
    }
    return {
      action: "noop",
      text: localText,
      nextRev,
      nextSyncedText: lastSyncedText,
      clearEditTime: false,
      forcePush: false,
    };
  }

  // 6. Snapshot with no draft and no tombstone (rev=0, reason="none").
  if (fromSnapshot && r.text.length === 0) {
    if (localText.length > 0) {
      if (isReconnect && !localDirty) {
        return {
          action: "apply",
          text: "",
          nextRev,
          nextSyncedText: "",
          clearEditTime: true,
          forcePush: false,
        };
      }
      return {
        action: "push",
        text: localText,
        nextRev,
        nextSyncedText: lastSyncedText,
        clearEditTime: false,
        forcePush: false,
      };
    }
    return {
      action: "noop",
      text: "",
      nextRev,
      nextSyncedText: "",
      clearEditTime: false,
      forcePush: false,
    };
  }

  // 7. Remote non-empty edit.
  if (localText === r.text) {
    return {
      action: "noop",
      text: localText,
      nextRev,
      nextSyncedText: r.text,
      clearEditTime: false,
      forcePush: false,
    };
  }
  if (fromSnapshot) {
    if (localText.length === 0 || !localDirty) {
      return {
        action: "apply",
        text: r.text,
        nextRev,
        nextSyncedText: r.text,
        clearEditTime: true,
        forcePush: false,
      };
    }
    if (!recentlyEdited && r.updatedAt > lastLocalEditAt) {
      return {
        action: "apply",
        text: r.text,
        nextRev,
        nextSyncedText: r.text,
        clearEditTime: true,
        forcePush: false,
      };
    }
    return {
      action: "push",
      text: localText,
      nextRev,
      nextSyncedText: lastSyncedText,
      clearEditTime: false,
      forcePush: true,
    };
  }
  if (recentlyEdited) {
    return {
      action: "noop",
      text: localText,
      nextRev,
      nextSyncedText: lastSyncedText,
      clearEditTime: false,
      forcePush: false,
    };
  }
  return {
    action: "apply",
    text: r.text,
    nextRev,
    nextSyncedText: r.text,
    clearEditTime: true,
    forcePush: false,
  };
}
