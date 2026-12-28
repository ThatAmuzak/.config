import os from "os";
import { focused, home, spaces, window as herdrWindow } from "herdr";

export const MOD_ID = "kelpie";
export const SHARED_PANES_KEY = "kelpie.panes";
export const SHARED_SESSIONS_KEY = "kelpie.sessions";
export const SHARED_FLIPS_KEY = "kelpie.flips";
export const SHARED_PENDING_CLOSES_KEY = "kelpie.pendingCloses";
export const SHARED_SHIM_ENABLED_KEY = "kelpie.shimEnabled";
export const TOGGLE_FLAG_REL_PATH = "data/agent-daemon/kelpie-ui-enabled.json";
export const LEGACY_TOGGLE_FLAG_REL_PATH = "data/agent-daemon/unified-ui-enabled.json";
export const PANE_CLAIMS_KEY = Symbol.for("herdr.kelpie.paneClaims.v1");

export function detectPlatform() {
  const winPlat = String(
    typeof herdrWindow === "function" ? herdrWindow()?.platform || "" : ""
  ).toLowerCase();
  if (winPlat === "windows" || winPlat === "win32") return "windows";
  if (winPlat === "macos" || winPlat === "darwin") return "macos";
  if (winPlat === "linux") return "linux";
  const osPlat = String(os?.platform?.() || "").toLowerCase();
  if (osPlat === "win32" || osPlat === "windows") return "windows";
  if (osPlat === "darwin" || osPlat === "macos") return "macos";
  return osPlat || "linux";
}

export function activeSpaceId() {
  const f = focused();
  if (f?.space) return f.space;
  return spaces().find((s) => s.active)?.id || "";
}

export function activeFallbackCwd() {
  const f = focused();
  if (f?.cwd) return f.cwd;
  const sp = spaces().find((s) => s.active);
  return sp?.folder || home();
}

export function layoutHasPaneHeader(node) {
  if (!node || typeof node !== "object") return false;
  if (
    node.content?.tab === "active" &&
    typeof node.content?.pane?.header?.content?.mod === "string" &&
    node.content.pane.header.content.mod.length > 0
  ) {
    return true;
  }
  if (Array.isArray(node.children)) {
    return node.children.some((c) => layoutHasPaneHeader(c));
  }
  return false;
}
