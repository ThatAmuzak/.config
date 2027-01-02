import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startDaemon } from "../src/daemon.mjs";
import { createMobileToken } from "../src/mobile-tokens.mjs";

function createWsClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const responses = new Map();
    let reqSeq = 0;

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === "hello") {
        resolve({
          send(type, payload = {}, timeoutMs = 10000) {
            const id = `r_${++reqSeq}`;
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                responses.delete(id);
                rej(new Error(`WS request timed out: ${type}`));
              }, timeoutMs);
              responses.set(id, { resolve: res, reject: rej, timer });
              ws.send(JSON.stringify({ id, type, ...payload }));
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
        else pending.reject(new Error(msg.error || "WS error"));
      }
    });
    ws.addEventListener("error", (err) => reject(err));
  });
}

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
const TINY_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#00f"/></svg>',
  "utf8"
);
const TINY_MP4 = Buffer.from("00000018667479706d703432", "hex");
const TINY_MP3 = Buffer.from("49443303000000000000", "hex");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeAdapterFactory(capturedOptions = []) {
  return ({ id, options, onEvent }) => {
    capturedOptions.push({ id, options });
    return {
      id,
      onEvent,
      async start() {
        onEvent({
          type: "session_ready",
          model: options.model
            ? { provider: options.provider || "test", id: options.model, ref: options.model }
            : { provider: "test", id: "fake-1", ref: "test/fake-1" },
          thinkingLevel: options.thinkingLevel ?? options.effort ?? options.thinking ?? null,
          capabilities: { supportsFollowUp: true, supportsSteer: true },
        });
      },
      async prompt() {
        return { ok: true };
      },
      async close() {},
    };
  };
}

test("mobile WS resolve_media allows image/svg/video/audio inside session scope and rejects unauthorized paths", async () => {
  const root = makeTempDir("mob-media-");
  const dataDir = path.join(root, "data");
  const sessionDir = path.join(root, "workspace");
  const outsideDir = path.join(root, "outside");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const pngPath = path.join(sessionDir, "shot.png");
  const svgPath = path.join(sessionDir, "diagram.svg");
  const mp4Path = path.join(sessionDir, "clip.mp4");
  const mp3Path = path.join(sessionDir, "audio.mp3");
  const txtPath = path.join(sessionDir, "notes.txt");
  const secretPng = path.join(outsideDir, "secret.png");
  const referencedPng = path.join(outsideDir, "referenced.png");
  const missingOutsidePng = path.join(outsideDir, "does-not-exist.png");

  fs.writeFileSync(pngPath, TINY_PNG);
  fs.writeFileSync(svgPath, TINY_SVG);
  fs.writeFileSync(mp4Path, TINY_MP4);
  fs.writeFileSync(mp3Path, TINY_MP3);
  fs.writeFileSync(txtPath, "hello");
  fs.writeFileSync(secretPng, TINY_PNG);
  fs.writeFileSync(referencedPng, TINY_PNG);

  const symlinkPath = path.join(sessionDir, "escape.png");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(secretPng, symlinkPath, "file");
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode / admin may disallow file symlinks.
  }

  const tokensFile = path.join(dataDir, "mobile-tokens.json");
  const daemon = await startDaemon({
    embedded: true,
    dataDir,
    port: 0,
    wsPingIntervalMs: 0,
    adapterFactory: createFakeAdapterFactory(),
  });

  try {
    const mobile = createMobileToken({ filePath: tokensFile, label: "phone-media" });
    const createRes = await fetch(`${daemon.state.httpUrl}/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mobile.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        harness: "pi",
        cwd: sessionDir,
        name: "media-test",
        thinkingLevel: "high",
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const sessionId = created.session.id;

    // Record referencedPng in the session timeline as a tool read so it is in session scope.
    const entry = daemon.registry.getSession(sessionId);
    entry.onAdapterEvent({
      type: "tool_done",
      toolCallId: "t_ref",
      toolName: "read",
      args: { path: referencedPng },
      filePath: referencedPng,
      output: "ok",
    });
    entry.coalescer.flush();

    const mWs = await createWsClient(
      `${daemon.state.wsUrl}?token=${encodeURIComponent(mobile.token)}`
    );
    try {
      // 1. Valid media types inside session cwd + referenced outside file
      const relTraverse = "../outside/secret.png";
      const paths = [
        "shot.png",
        "diagram.svg",
        "clip.mp4",
        "audio.mp3",
        "notes.txt",
        referencedPng,
        secretPng,
        relTraverse,
        missingOutsidePng,
      ];
      if (symlinkCreated) paths.push("escape.png");

      const res = await mWs.send("resolve_media", {
        sessionId,
        cwd: sessionDir,
        paths,
      });

      const items = res.items;
      assert.equal(items["shot.png"]?.kind, "image");
      assert.equal(items["shot.png"]?.mimeType, "image/png");
      assert.match(items["shot.png"]?.mediaUrl, /^\/media\/.+\.png$/);

      assert.equal(items["diagram.svg"]?.kind, "image");
      assert.equal(items["diagram.svg"]?.mimeType, "image/svg+xml");
      assert.match(items["diagram.svg"]?.mediaUrl, /^\/media\/.+\.svg$/);
      assert.equal(items["diagram.svg"]?.width, 16);
      assert.equal(items["diagram.svg"]?.height, 16);

      assert.equal(items["clip.mp4"]?.kind, "video");
      assert.equal(items["clip.mp4"]?.mimeType, "video/mp4");
      assert.match(items["clip.mp4"]?.mediaUrl, /^\/media\/ref-.+\.mp4$/);

      assert.equal(items["audio.mp3"]?.kind, "audio");
      assert.equal(items["audio.mp3"]?.mimeType, "audio/mpeg");
      assert.match(items["audio.mp3"]?.mediaUrl, /^\/media\/ref-.+\.mp3$/);

      assert.equal(items[referencedPng]?.kind, "image");
      assert.equal(items[referencedPng]?.mimeType, "image/png");
      assert.match(items[referencedPng]?.mediaUrl, /^\/media\/.+\.png$/);

      // Non-media and unauthorized paths all return null (no existence oracle).
      assert.equal(items["notes.txt"], null);
      assert.equal(items[secretPng], null);
      assert.equal(items[relTraverse], null);
      assert.equal(items[missingOutsidePng], null);
      if (symlinkCreated) {
        assert.equal(items["escape.png"], null);
      }

      // 2. Verify returned mediaUrls are actually servable with mobile Bearer token.
      for (const [key, expectedMime] of [
        ["shot.png", "image/png"],
        ["diagram.svg", "image/svg+xml"],
        ["clip.mp4", "video/mp4"],
        ["audio.mp3", "audio/mpeg"],
      ]) {
        const mediaRes = await fetch(`${daemon.state.httpUrl}${items[key].mediaUrl}`, {
          headers: { Authorization: `Bearer ${mobile.token}` },
        });
        assert.equal(mediaRes.status, 200, `GET ${items[key].mediaUrl} failed`);
        assert.equal(mediaRes.headers.get("content-type"), expectedMime);
        if (expectedMime === "image/svg+xml") {
          assert.match(mediaRes.headers.get("content-security-policy") || "", /sandbox/i);
        }
        await mediaRes.arrayBuffer();
      }

      // 3. Forged cwd outside session scope does not grant access.
      const forged = await mWs.send("resolve_media", {
        sessionId,
        cwd: outsideDir,
        paths: ["secret.png", "shot.png"],
      });
      assert.equal(forged.items["secret.png"], null);
      assert.equal(forged.items["shot.png"]?.kind, "image");

      // 4. Without sessionId, files in active session cwd resolve; unauthorized paths remain null.
      const unscopedCall = await mWs.send("resolve_media", {
        cwd: sessionDir,
        paths: ["clip.mp4", secretPng],
      });
      assert.equal(unscopedCall.items["clip.mp4"]?.kind, "video");
      assert.equal(unscopedCall.items[secretPng], null);

      // 5. Without sessionId and with untrusted cwd, relative path is not resolved.
      const untrustedCwd = await mWs.send("resolve_media", {
        cwd: outsideDir,
        paths: ["secret.png"],
      });
      assert.equal(untrustedCwd.items["secret.png"], null);

      // 6. Unknown sessionId fails with Session not found.
      await assert.rejects(
        () => mWs.send("resolve_media", { sessionId: "sess_missing", paths: ["shot.png"] }),
        /Session not found: sess_missing/
      );
    } finally {
      await mWs.close();
    }
  } finally {
    await daemon.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("POST /sessions and GET /sessions expose thinkingLevel on summaries and pass it to adapters", async () => {
  const dir = makeTempDir("sess-thinking-");
  const captured = [];
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 0,
    adapterFactory: createFakeAdapterFactory(captured),
  });

  try {
    const createRes = await fetch(`${daemon.state.httpUrl}/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        harness: "pi",
        cwd: dir,
        thinkingLevel: "medium",
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.session.thinkingLevel, "medium");
    assert.equal(captured[0]?.options?.thinkingLevel, "medium");

    const listRes = await fetch(`${daemon.state.httpUrl}/sessions`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(listRes.status, 200);
    const listed = await listRes.json();
    const found = listed.sessions.find((s) => s.id === created.session.id);
    assert.equal(found?.thinkingLevel, "medium");
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mobile WS resolve_media allows outside-cwd media mentioned in user/assistant text while blocking unmentioned siblings and fenced paths", async () => {
  const root = makeTempDir("mob-media-text-");
  const dataDir = path.join(root, "data");
  const sessionDir = path.join(root, "workspace");
  const outsideDir = path.join(root, "outside-tmp");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const userImg = path.join(outsideDir, "user-shot.png");
  const assistantAudio = path.join(outsideDir, "synthwave.mp3");
  const assistantMdVideo = path.join(outsideDir, "clip (1).mp4");
  const assistantQuotedSvg = path.join(outsideDir, "my logo.svg");
  const fencedImg = path.join(outsideDir, "in-fence.png");
  const siblingSecret = path.join(outsideDir, "unmentioned.mp3");
  const siblingTxt = path.join(outsideDir, "notes.txt");

  fs.writeFileSync(userImg, TINY_PNG);
  fs.writeFileSync(assistantAudio, TINY_MP3);
  fs.writeFileSync(assistantMdVideo, TINY_MP4);
  fs.writeFileSync(assistantQuotedSvg, TINY_SVG);
  fs.writeFileSync(fencedImg, TINY_PNG);
  fs.writeFileSync(siblingSecret, TINY_MP3);
  fs.writeFileSync(siblingTxt, "secret text");

  const tokensFile = path.join(dataDir, "mobile-tokens.json");
  const daemon = await startDaemon({
    embedded: true,
    dataDir,
    port: 0,
    wsPingIntervalMs: 0,
    adapterFactory: createFakeAdapterFactory(),
  });

  try {
    const mobile = createMobileToken({ filePath: tokensFile, label: "phone-text-media" });
    const createRes = await fetch(`${daemon.state.httpUrl}/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mobile.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        harness: "pi",
        cwd: sessionDir,
        name: "text-media-test",
      }),
    });
    assert.equal(createRes.status, 201);
    const { session } = await createRes.json();
    const sessionId = session.id;

    const toPosix = (p) => p.replace(/\\/g, "/");
    const entry = daemon.registry.getSession(sessionId);
    entry.onAdapterEvent({
      type: "user_message",
      messageId: "u_txt_1",
      text: `Please check ${toPosix(userImg)}`,
    });
    entry.onAdapterEvent({
      type: "message_end",
      role: "assistant",
      messageId: "a_txt_1",
      blocks: [
        {
          type: "text",
          text: [
            `Rendered audio: \`${toPosix(assistantAudio)}\``,
            `Video: [clip](file:///${encodeURI(toPosix(assistantMdVideo))})`,
            `Logo: "${assistantQuotedSvg}"`,
            `Notes: ${toPosix(siblingTxt)}`,
            "```text",
            `Do not resolve ${toPosix(fencedImg)}`,
            "```",
          ].join("\n"),
        },
      ],
    });
    entry.coalescer.flush();

    const mWs = await createWsClient(
      `${daemon.state.wsUrl}?token=${encodeURIComponent(mobile.token)}`
    );
    try {
      const res = await mWs.send("resolve_media", {
        sessionId,
        cwd: sessionDir,
        paths: [
          userImg,
          assistantAudio,
          assistantMdVideo,
          assistantQuotedSvg,
          fencedImg,
          siblingSecret,
          siblingTxt,
        ],
      });

      const items = res.items;
      assert.equal(items[userImg]?.kind, "image");
      assert.equal(items[userImg]?.mimeType, "image/png");
      assert.equal(items[assistantAudio]?.kind, "audio");
      assert.equal(items[assistantAudio]?.mimeType, "audio/mpeg");
      assert.match(items[assistantAudio]?.mediaUrl, /^\/media\/ref-.+\.mp3$/);
      assert.equal(items[assistantMdVideo]?.kind, "video");
      assert.equal(items[assistantMdVideo]?.mimeType, "video/mp4");
      assert.equal(items[assistantQuotedSvg]?.kind, "image");
      assert.equal(items[assistantQuotedSvg]?.mimeType, "image/svg+xml");

      // Unmentioned sibling, fenced code path, and non-media .txt must remain blocked.
      assert.equal(items[fencedImg], null);
      assert.equal(items[siblingSecret], null);
      assert.equal(items[siblingTxt], null);

      // Verify GET /file is NOT widened to text-mentioned files.
      const fileRes = await fetch(
        `${daemon.state.httpUrl}/file?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(siblingTxt)}`,
        { headers: { Authorization: `Bearer ${mobile.token}` } }
      );
      assert.equal(fileRes.status, 403);

      // Verify resolved audio mediaUrl is servable via GET /media/...
      const mediaRes = await fetch(`${daemon.state.httpUrl}${items[assistantAudio].mediaUrl}`, {
        headers: { Authorization: `Bearer ${mobile.token}` },
      });
      assert.equal(mediaRes.status, 200);
      assert.equal(mediaRes.headers.get("content-type"), "audio/mpeg");
      await mediaRes.arrayBuffer();
    } finally {
      await mWs.close();
    }
  } finally {
    await daemon.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
