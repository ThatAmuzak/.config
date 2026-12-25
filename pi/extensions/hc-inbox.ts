import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const INBOX_DIR = path.join(
  process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".config", "pi"),
  "herdr-agents",
  "inbox"
);

type DeliverMode = "steer" | "followUp" | "nextTurn";

interface InboxMessage {
  from?: string;
  fromName?: string;
  text: string;
  deliverAs?: DeliverMode;
  ts?: number;
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function getEndpoint(safeId: string): string {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\pi-hc-inbox-${safeId}-${process.pid}`;
  }
  return path.join(INBOX_DIR, `${safeId}-${process.pid}.sock`);
}

function formatIncoming(msg: InboxMessage): string {
  const from = msg.from?.trim() || "unknown";
  const label = msg.fromName?.trim() ? `${from} ${msg.fromName.trim()}` : from;
  return `<hc from="${label}">${msg.text}</hc>`;
}

export default function (pi: any) {
  const terminalId = process.env.HC_TERMINAL_ID?.trim();
  if (!terminalId) return;

  const safeId = sanitizeId(terminalId);
  const metaFile = path.join(INBOX_DIR, `${safeId}.json`);
  const endpoint = getEndpoint(safeId);

  let server: net.Server | undefined;
  let closed = false;

  const removeMeta = () => {
    try {
      if (fs.existsSync(metaFile)) {
        const cur = JSON.parse(fs.readFileSync(metaFile, "utf8"));
        if (cur?.endpoint === endpoint) {
          fs.unlinkSync(metaFile);
        }
      }
    } catch {
      // Ignore cleanup errors.
    }
    if (process.platform !== "win32") {
      try {
        fs.unlinkSync(endpoint);
      } catch {
        // Ignore missing socket.
      }
    }
  };

  const stopServer = () => {
    if (closed) return;
    closed = true;
    removeMeta();
    try {
      server?.close();
    } catch {
      // Ignore close errors.
    }
    server = undefined;
  };

  const deliver = (msg: InboxMessage) => {
    const mode: DeliverMode =
      msg.deliverAs === "steer" || msg.deliverAs === "nextTurn"
        ? msg.deliverAs
        : "followUp";
    pi.sendMessage(
      {
        customType: "hc-message",
        content: formatIncoming(msg),
        display: true,
        details: {
          from: msg.from ?? null,
          fromName: msg.fromName ?? null,
          deliverAs: mode,
          ts: msg.ts ?? Date.now(),
        },
      },
      { triggerTurn: true, deliverAs: mode }
    );
  };

  const startServer = () => {
    if (server) return;
    closed = false;
    try {
      fs.mkdirSync(INBOX_DIR, { recursive: true });
      if (process.platform !== "win32") {
        try {
          fs.unlinkSync(endpoint);
        } catch {
          // Ignore missing socket.
        }
      }

      const srv = net.createServer((socket) => {
        let buf = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => {
          buf += chunk;
          const nl = buf.indexOf("\n");
          if (nl === -1) return;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          try {
            const parsed = JSON.parse(line) as InboxMessage;
            if (typeof parsed?.text !== "string") {
              socket.end(JSON.stringify({ ok: false, error: "missing text" }) + "\n");
              return;
            }
            deliver(parsed);
            socket.end(JSON.stringify({ ok: true, via: "inbox", terminal: terminalId }) + "\n");
          } catch (err: any) {
            socket.end(
              JSON.stringify({ ok: false, error: String(err?.message ?? err) }) + "\n"
            );
          }
        });
        socket.on("error", () => {});
      });

      srv.on("error", () => {
        // Non-fatal: fall back to hc send if endpoint cannot bind.
      });

      srv.listen(endpoint, () => {
        try {
          const tmp = `${metaFile}.${process.pid}.tmp`;
          fs.writeFileSync(
            tmp,
            JSON.stringify({
              terminal: terminalId,
              endpoint,
              pid: process.pid,
              updatedAt: Date.now(),
            }),
            "utf8"
          );
          fs.renameSync(tmp, metaFile);
        } catch {
          // Non-fatal.
        }
      });

      server = srv;
    } catch {
      // Non-fatal.
    }
  };

  pi.on("session_start", (_event: any, ctx: any) => {
    if (ctx?.mode && ctx.mode !== "tui") return;
    startServer();
  });

  pi.on("session_shutdown", () => {
    stopServer();
  });
}
