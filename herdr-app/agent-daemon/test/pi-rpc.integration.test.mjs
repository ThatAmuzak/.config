import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const launcherPath = path.resolve(__dirname, "..", "launcher.mjs");

function createWsClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const events = [];
    const responses = new Map();
    const waiters = [];
    let seq = 0;

    const flushWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        const hit = events.find(w.pred);
        if (hit) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(hit);
        }
      }
    };

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === "hello") {
        resolve({
          hello: msg,
          events,
          send(type, payload = {}, timeoutMs = 45000) {
            const id = `req_${++seq}`;
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                responses.delete(id);
                rej(new Error(`WS request timed out: ${type} (${timeoutMs}ms)`));
              }, timeoutMs);
              responses.set(id, { resolve: res, reject: rej, timer });
              ws.send(JSON.stringify({ id, type, ...payload }));
            });
          },
          waitForEvent(pred, timeoutMs = 90000) {
            const existing = events.find(pred);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                const idx = waiters.findIndex((w) => w.timer === timer);
                if (idx !== -1) waiters.splice(idx, 1);
                rej(
                  new Error(
                    `Timed out waiting for event (${timeoutMs}ms). Seen: ${events.map((e) => e.type).join(",")}`
                  )
                );
              }, timeoutMs);
              waiters.push({ pred, resolve: res, timer });
            });
          },
          close() {
            return new Promise((res) => {
              if (ws.readyState === WebSocket.CLOSED) return res();
              ws.addEventListener("close", () => res(), { once: true });
              ws.close();
            });
          },
        });
        return;
      }
      if (msg.type === "response" && msg.id) {
        const pending = responses.get(msg.id);
        if (!pending) return;
        responses.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) pending.resolve(msg.data);
        else pending.reject(new Error(msg.error || "WS command failed"));
        return;
      }
      if (msg.type === "event" && msg.event) {
        events.push(msg.event);
        flushWaiters();
      }
    });
    ws.addEventListener("error", (err) => reject(err));
  });
}

test(
  "real pi --model opencode-go/glm-5.3-flash over daemon WebSocket API",
  { timeout: 180000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-daemon-pi-int-"));
    const dataDir = path.join(tempRoot, "data");
    const workDir = path.join(tempRoot, "work");
    const fileEventsPath = path.join(tempRoot, "file-events.jsonl");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, "note.txt"), "hello before\n", "utf8");

    const env = {
      ...process.env,
      AGENT_DAEMON_DATA_DIR: dataDir,
      AGENT_DAEMON_FILE_EVENTS: fileEventsPath,
      AGENT_DAEMON_PORT: "0",
    };

    try {
      const launched = spawnSync(process.execPath, [launcherPath], { env, encoding: "utf8" });
      assert.equal(launched.status, 0, launched.stderr);
      const daemonState = JSON.parse(launched.stdout.trim());
      assert.ok(daemonState.wsUrl.startsWith("ws://127.0.0.1:"));
      assert.ok(typeof daemonState.token === "string" && daemonState.token.length >= 32);

      const authWsUrl = `${daemonState.wsUrl}?token=${encodeURIComponent(daemonState.token)}`;
      const c1 = await createWsClient(authWsUrl);
      const created = await c1.send("create_session", {
        harness: "pi",
        cwd: workDir,
        model: "opencode-go/glm-5.3-flash",
        thinkingLevel: "high",
        noSession: true,
        terminalId: "t_int_test",
      });

      const session = created.session;
      const sessionId = session.id;
      assert.equal(session.harness, "pi");
      assert.equal(session.status, "idle");
      assert.equal(session.capabilities.streamsThinking, true);
      assert.equal(session.capabilities.supportsSteer, true);
      assert.equal(session.capabilities.supportsFollowUp, true);
      assert.equal(session.capabilities.reportsContextWindow, true);
      assert.equal(session.capabilities.nativeDiffs, true);
      assert.ok(Array.isArray(session.commands));

      await c1.send("prompt", {
        sessionId,
        text: "Think step by step first. Read note.txt, then compute 17 * 23 in your head, use edit to replace 'hello before' with 'hello after 391' in note.txt, and finally respond with one short sentence confirming the edit.",
      });

      const settled = await c1.waitForEvent((e) => e.type === "turn_completed", 120000);
      assert.equal(settled.aborted, false);

      const textDeltas = c1.events.filter((e) => e.type === "text_delta" && e.delta.length > 0);
      const thinkingDeltas = c1.events.filter((e) => e.type === "thinking_delta" && e.delta.length > 0);
      const toolStarts = c1.events.filter((e) => e.type === "tool_start");
      const toolDones = c1.events.filter((e) => e.type === "tool_done");
      const usageEvents = c1.events.filter((e) => e.type === "usage_update");

      assert.ok(textDeltas.length > 0, "Expected streaming text_delta events");
      assert.ok(thinkingDeltas.length > 0, "Expected streaming thinking_delta events");
      assert.ok(toolStarts.length > 0, "Expected at least one tool_start event");
      assert.ok(toolDones.length > 0, "Expected at least one tool_done event");
      assert.ok(
        toolDones.some((t) => typeof t.output === "string" && t.output.length > 0),
        "Expected tool output"
      );
      assert.ok(toolDones.some((t) => Number.isFinite(t.durationMs)), "Expected tool durationMs");
      assert.ok(usageEvents.length > 0, "Expected usage_update events");

      const editDone = toolDones.find((t) => t.toolName === "edit");
      assert.ok(editDone, `Expected edit tool_done, saw: ${toolDones.map((t) => t.toolName).join(", ")}`);
      assert.ok(Array.isArray(editDone.diffs) && editDone.diffs.length > 0, "Expected native diff on edit");

      assert.equal(fs.readFileSync(path.join(workDir, "note.txt"), "utf8"), "hello after 391\n");
      assert.ok(fs.existsSync(fileEventsPath), "Expected file-events.jsonl to be written");
      const fileEvLines = fs
        .readFileSync(fileEventsPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      assert.ok(
        fileEvLines.some(
          (ev) =>
            ev.terminal === "t_int_test" &&
            path.resolve(ev.path) === path.resolve(workDir, "note.txt")
        ),
        `Expected matching file-events entry, got: ${JSON.stringify(fileEvLines)}`
      );

      // Reconnect replay check with a fresh authenticated WebSocket client.
      await c1.close();
      const c2 = await createWsClient(authWsUrl);
      const replay = await c2.send("subscribe", { sessionId });
      assert.equal(replay.session.id, sessionId);
      assert.ok(replay.timeline.some((it) => it.role === "assistant" && it.text.length > 0));
      assert.ok(
        replay.timeline.some((it) => it.role === "tool" && it.toolName === "edit" && it.diffs.length > 0)
      );

      const usage = replay.session.usage;
      assert.ok(usage.totalTokens > 0, `Expected totalTokens > 0, got ${JSON.stringify(usage)}`);
      assert.ok(usage.contextWindow > 0, `Expected contextWindow > 0, got ${JSON.stringify(usage)}`);
      assert.ok(usage.contextTokens > 0, `Expected contextTokens > 0, got ${JSON.stringify(usage)}`);
      assert.ok(usage.cacheHitRate === null || (usage.cacheHitRate >= 0 && usage.cacheHitRate <= 1));

      const prevLevel = replay.session.thinkingLevel;
      const nextLevel = prevLevel === "low" ? "high" : "low";
      await c2.send("set_thinking_level", { sessionId, level: nextLevel });
      const snapAfter = await c2.send("get_snapshot", { sessionId });
      assert.equal(snapAfter.session.thinkingLevel, nextLevel);

      console.log(
        JSON.stringify({
          model: replay.session.model?.ref,
          textDeltas: textDeltas.length,
          thinkingDeltas: thinkingDeltas.length,
          tools: toolDones.map((t) => `${t.toolName}(${t.durationMs}ms)`),
          commands: replay.session.commands.length,
          usage,
        })
      );

      await c2.send("close_session", { sessionId });
      const afterClose = await c2.send("list_sessions");
      assert.equal(afterClose.sessions.length, 0);
      await c2.close();
    } finally {
      spawnSync(process.execPath, [launcherPath, "--stop"], { env, encoding: "utf8" });
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
);
