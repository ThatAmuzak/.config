import fs from "node:fs";
import path from "node:path";

export function resolveEditedPath(rawPath, cwd) {
  if (typeof rawPath !== "string") return undefined;
  let cleaned = rawPath.trim();
  if (!cleaned) return undefined;
  if (cleaned.startsWith("@")) {
    const withoutAt = cleaned.slice(1);
    if (withoutAt && !fs.existsSync(cleaned)) {
      cleaned = withoutAt;
    }
  }
  const base = cwd && cwd.trim() ? cwd : process.cwd();
  return path.isAbsolute(cleaned) ? path.normalize(cleaned) : path.resolve(base, cleaned);
}

export function emitFileEvent({ fileEventsPath, terminal = "", sessionId = "", space = "", rawPath, cwd, explicit = false, ts = Date.now() }) {
  if (!fileEventsPath) return null;
  const absPath = resolveEditedPath(rawPath, cwd);
  if (!absPath) return null;

  fs.mkdirSync(path.dirname(fileEventsPath), { recursive: true });
  const record = { terminal: typeof terminal === "string" ? terminal.trim() : "", path: absPath, ts };
  if (typeof sessionId === "string" && sessionId.trim()) record.sessionId = sessionId.trim();
  if (typeof space === "string" && space.trim()) record.space = space.trim();
  if (explicit === true) record.explicit = true;
  fs.appendFileSync(fileEventsPath, `${JSON.stringify(record)}\n`, "utf8");
  return record;
}
