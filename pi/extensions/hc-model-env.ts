import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STATE_DIR = path.join(
  process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".config", "pi"),
  "herdr-agents",
  "session-models"
);

function getStateFile(): string | undefined {
  const raw = process.env.HC_TERMINAL_ID?.trim();
  if (!raw) return undefined;
  const safe = raw.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(STATE_DIR, `${safe}.json`);
}

function writeModelState(
  file: string,
  model: { provider?: string; id?: string } | undefined,
  thinking: string | undefined
): void {
  if (!model?.provider || !model?.id) return;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        terminal: process.env.HC_TERMINAL_ID,
        provider: model.provider,
        model: model.id,
        thinking: thinking || undefined,
        updatedAt: Date.now(),
      }),
      "utf8"
    );
    fs.renameSync(tmp, file);
  } catch {
    // Non-fatal: never block pi startup or model switches.
  }
}

export default function (pi: any) {
  const stateFile = getStateFile();
  if (!stateFile) return;

  let lastModel: { provider?: string; id?: string } | undefined;

  const sync = (ctx?: any, overrideModel?: any, overrideThinking?: string) => {
    const model = overrideModel ?? ctx?.model ?? lastModel;
    if (model?.provider && model?.id) lastModel = model;
    const thinking = overrideThinking ?? pi.getThinkingLevel?.();
    writeModelState(stateFile, model, thinking);
  };

  pi.on("session_start", (_event: any, ctx: any) => {
    sync(ctx);
  });

  pi.on("model_select", (event: any, ctx: any) => {
    sync(ctx, event?.model);
  });

  pi.on("thinking_level_select", (event: any, ctx: any) => {
    sync(ctx, undefined, event?.level);
  });

  pi.on("session_shutdown", () => {
    try {
      fs.unlinkSync(stateFile);
    } catch {
      // Ignore missing file.
    }
  });
}
