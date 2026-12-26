import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function getQueueFile(): string {
  const appHome =
    process.env.HERDR_APP_HOME?.trim() ||
    path.join(os.homedir(), ".config", "herdr-app");
  return path.join(appHome, "data", "file-events.jsonl");
}

function resolveEditedPath(rawPath: unknown, cwd?: string): string | undefined {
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
  const abs = path.isAbsolute(cleaned)
    ? path.normalize(cleaned)
    : path.resolve(base, cleaned);
  return abs;
}

export default function (pi: any) {
  const terminal = process.env.HC_TERMINAL_ID?.trim();
  if (!terminal) return;

  const queueFile = getQueueFile();

  pi.on("tool_result", (event: any, ctx: any) => {
    try {
      if (!event || event.isError) return;
      if (event.toolName !== "edit" && event.toolName !== "write") return;

      const absPath = resolveEditedPath(event.input?.path, ctx?.cwd);
      if (!absPath) return;

      fs.mkdirSync(path.dirname(queueFile), { recursive: true });
      const line = `${JSON.stringify({ terminal, path: absPath, ts: Date.now() })}\n`;
      fs.appendFileSync(queueFile, line, "utf8");
    } catch {
      // Non-fatal: never interfere with tool execution or pi turns.
    }
  });
}
