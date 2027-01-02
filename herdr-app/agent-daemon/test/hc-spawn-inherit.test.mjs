import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const hcSpawnPath = path.join(os.homedir(), ".config", "pi", "bin", "hc-spawn.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function runHcSpawn(args, env) {
  const { stdout } = await execFileAsync(process.execPath, [hcSpawnPath, ...args], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  return JSON.parse(stdout);
}

async function withMockDaemon(sessions, fn) {
  const root = makeTempDir("hc-spawn-inherit-");
  const appHome = path.join(root, "herdr-app");
  const piDir = path.join(root, "pi");
  const stateDir = path.join(appHome, "data", "agent-daemon");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(piDir, { recursive: true });

  const server = http.createServer((req, res) => {
    if (req.url === "/sessions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, sessions }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    JSON.stringify({ httpUrl: `http://127.0.0.1:${port}`, token: "test-token" }),
    "utf8"
  );

  try {
    await fn({ appHome, piDir, root });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("hc-spawn inherits daemon parent harness, model, provider, and thinkingLevel over template defaults", async () => {
  if (!fs.existsSync(hcSpawnPath)) return;

  const sessions = [
    {
      id: "sess_agy_parent",
      harness: "agy",
      model: { provider: "agy", id: "gemini-2.5-pro" },
      thinkingLevel: "medium",
      space: "sp_agy",
    },
    {
      id: "sess_pi_parent",
      harness: "pi",
      model: { provider: "anthropic", id: "claude-sonnet-4" },
      thinkingLevel: "low",
      space: "sp_pi",
    },
    {
      id: "sess_codex_parent",
      harness: "codex",
      model: { provider: "codex", id: "o3" },
      thinkingLevel: "xhigh",
      space: "sp_codex",
    },
    {
      id: "sess_claude_parent",
      harness: "claude",
      model: { provider: "claude", id: "sonnet" },
      thinkingLevel: "max",
      space: "sp_claude",
    },
    {
      id: "sess_opencode_parent",
      harness: "opencode",
      model: { provider: "opencode", id: "anthropic/claude-opus" },
      thinkingLevel: "medium",
      space: "sp_oc",
    },
    {
      id: "sess_agy_nothink",
      harness: "agy",
      model: { provider: "agy", id: "gemini-2.5-flash" },
      thinkingLevel: null,
      space: "sp_agy2",
    },
  ];

  await withMockDaemon(sessions, async ({ appHome, piDir }) => {
    const env = { HERDR_APP_HOME: appHome, PI_CODING_AGENT_DIR: piDir };

    // 1. Daemon parents across all 5 harnesses override reviewer.md's `pi --thinking high`.
    for (const expected of [
      { id: "sess_agy_parent", harness: "agy", provider: "agy", model: "gemini-2.5-pro", thinking: "medium" },
      { id: "sess_pi_parent", harness: "pi", provider: "anthropic", model: "claude-sonnet-4", thinking: "low" },
      { id: "sess_codex_parent", harness: "codex", provider: "codex", model: "o3", thinking: "xhigh" },
      { id: "sess_claude_parent", harness: "claude", provider: "claude", model: "sonnet", thinking: "max" },
      { id: "sess_opencode_parent", harness: "opencode", provider: "opencode", model: "anthropic/claude-opus", thinking: "medium" },
    ]) {
      const parsed = await runHcSpawn(
        ["--template", "reviewer", "--name", "rev", "--parent", expected.id, "--dry-run", "check diff"],
        env
      );
      assert.equal(parsed.sessionOptions.harness, expected.harness, expected.id);
      assert.equal(parsed.sessionOptions.provider, expected.provider, expected.id);
      assert.equal(parsed.sessionOptions.model, expected.model, expected.id);
      assert.equal(parsed.sessionOptions.thinkingLevel, expected.thinking, expected.id);
    }

    // 2. Falls back to templateThinking when parent has no thinkingLevel set.
    const noThink = await runHcSpawn(
      ["--template", "reviewer", "--name", "rev", "--parent", "sess_agy_nothink", "--dry-run", "check"],
      env
    );
    assert.equal(noThink.sessionOptions.harness, "agy");
    assert.equal(noThink.sessionOptions.model, "gemini-2.5-flash");
    assert.equal(noThink.sessionOptions.thinkingLevel, "high");

    // 3. Explicit --thinking and --model overrides win over parent.
    const overrideSame = await runHcSpawn(
      [
        "--template",
        "reviewer",
        "--name",
        "rev",
        "--parent",
        "sess_agy_parent",
        "--model",
        "gemini-2.5-flash",
        "--thinking",
        "low",
        "--dry-run",
        "check",
      ],
      env
    );
    assert.equal(overrideSame.sessionOptions.harness, "agy");
    assert.equal(overrideSame.sessionOptions.model, "gemini-2.5-flash");
    assert.equal(overrideSame.sessionOptions.provider, undefined);
    assert.equal(overrideSame.sessionOptions.thinkingLevel, "low");

    // 4. Explicit --harness override does not leak incompatible parent model/thinking.
    const overrideHarness = await runHcSpawn(
      [
        "--template",
        "reviewer",
        "--name",
        "rev",
        "--parent",
        "sess_codex_parent",
        "--harness",
        "pi",
        "--dry-run",
        "check",
      ],
      env
    );
    assert.equal(overrideHarness.sessionOptions.harness, "pi");
    assert.equal(overrideHarness.sessionOptions.model, undefined);
    assert.equal(overrideHarness.sessionOptions.provider, undefined);
    assert.equal(overrideHarness.sessionOptions.thinkingLevel, "high");

    // 5. Model prefix overrides parent harness.
    const overridePrefix = await runHcSpawn(
      [
        "--template",
        "reviewer",
        "--name",
        "rev",
        "--parent",
        "sess_agy_parent",
        "--model",
        "opencode:anthropic/claude-haiku",
        "--dry-run",
        "check",
      ],
      env
    );
    assert.equal(overridePrefix.sessionOptions.harness, "opencode");
    assert.equal(overridePrefix.sessionOptions.provider, "anthropic");
    assert.equal(overridePrefix.sessionOptions.model, "claude-haiku");
    assert.equal(overridePrefix.sessionOptions.thinkingLevel, "high");

    // 6. --no-model-inherit ignores parent harness, model, and thinkingLevel and uses template defaults.
    const noInherit = await runHcSpawn(
      [
        "--template",
        "reviewer",
        "--name",
        "rev",
        "--parent",
        "sess_agy_parent",
        "--no-model-inherit",
        "--dry-run",
        "check",
      ],
      env
    );
    assert.equal(noInherit.sessionOptions.harness, "pi");
    assert.equal(noInherit.sessionOptions.provider, undefined);
    assert.equal(noInherit.sessionOptions.model, undefined);
    assert.equal(noInherit.sessionOptions.thinkingLevel, "high");

    // 7. Legacy pi session-models/<safeParent>.json supplies provider, model, and thinking.
    const modelStateDir = path.join(piDir, "herdr-agents", "session-models");
    fs.mkdirSync(modelStateDir, { recursive: true });
    fs.writeFileSync(
      path.join(modelStateDir, "t_legacy_1.json"),
      JSON.stringify({
        terminal: "t_legacy_1",
        provider: "antigravity",
        model: "gemini-helium",
        thinking: "medium",
      }),
      "utf8"
    );

    const legacyParent = await runHcSpawn(
      ["--template", "reviewer", "--name", "rev", "--parent", "t_legacy_1", "--space", "sp_1", "--dry-run", "check"],
      env
    );
    assert.equal(legacyParent.sessionOptions.harness, "pi");
    assert.equal(legacyParent.sessionOptions.provider, "antigravity");
    assert.equal(legacyParent.sessionOptions.model, "gemini-helium");
    assert.equal(legacyParent.sessionOptions.thinkingLevel, "medium");

    const legacyHc = await runHcSpawn(
      [
        "--template",
        "reviewer",
        "--name",
        "rev",
        "--parent",
        "t_legacy_1",
        "--legacy-hc",
        "--dry-run",
        "check",
      ],
      env
    );
    assert.equal(legacyHc.via, "legacy-hc");
    assert.equal(legacyHc.provider, "antigravity");
    assert.equal(legacyHc.model, "gemini-helium");
    assert.equal(legacyHc.thinking, "medium");
    const thinkingFlags = legacyHc.hcArgs.filter((tok) => tok === "--thinking");
    assert.equal(thinkingFlags.length, 1);
    assert.equal(legacyHc.hcArgs[legacyHc.hcArgs.indexOf("--thinking") + 1], "medium");
  });
});
