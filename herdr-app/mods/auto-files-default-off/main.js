// Companion to the shipped `auto-files` mod: makes auto file opening OFF by default.
// Seeds every space (current + future) into `auto-files.disabledSpaces` exactly once,
// tracked via `auto-files.seenSpaces`. The shipped per-space toggle (auto-files toggle)
// always wins after first sight: it deletes the flag and this mod never re-adds it.
import { View, div } from "gpui-kit";
import { checking, setShared, shared, spaces } from "herdr";

const DISABLED_KEY = "auto-files.disabledSpaces";
const SEEN_KEY = "auto-files.seenSpaces";
const ERROR_KEY = "auto-files-default-off.error";
const TICK_MS = 2000;

export default class AutoFilesDefaultOff extends View {
  init(cx) {
    this.timer = null;
    if (checking()) return;
    this.seed(cx);
    this.timer = cx.timer.every(TICK_MS, (tcx) => this.seed(tcx));
  }

  seed(cx) {
    if (checking()) return;
    try {
      const all = spaces() || [];
      if (!all.length) return;
      const seen = shared(SEEN_KEY);
      const seenMap = seen && typeof seen === "object" ? { ...seen } : {};
      const disabled = shared(DISABLED_KEY);
      const disabledMap =
        disabled && typeof disabled === "object" ? { ...disabled } : {};
      let changed = false;
      for (const s of all) {
        const id = s?.id;
        if (!id || seenMap[id]) continue;
        seenMap[id] = true;
        if (disabledMap[id] !== true) {
          disabledMap[id] = true;
          changed = true;
        } else {
          changed = true;
        }
      }
      if (!changed) return;
      setShared(DISABLED_KEY, disabledMap);
      setShared(SEEN_KEY, seenMap);
      cx.notify();
    } catch (err) {
      setShared(ERROR_KEY, String(err?.message ?? err));
    }
  }

  close() {
    try {
      this.timer?.cancel?.();
    } catch {
      // Ignore already-cancelled timer.
    }
    this.timer = null;
  }

  render() {
    return div().id("auto-files-default-off").w_full().h_full();
  }
}
