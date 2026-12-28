import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseTailscaleStatusJson } from "../pair-mobile.mjs";
import { loadConfig, resolveDefaultOtaDir } from "../src/config.mjs";
import { startDaemon } from "../src/daemon.mjs";
import {
  authenticateMobileToken,
  createMobileToken,
  getMobileTokenUsageFilePath,
  isMobileTokenIdActive,
  LAST_USED_THROTTLE_MS,
  listMobileTokens,
  revokeMobileToken,
} from "../src/mobile-tokens.mjs";
import { buildCanonicalOtaPayload, validateOtaManifest } from "../src/routes/ota-http.mjs";
import {
  base32Decode,
  base32Encode,
  buildOtpAuthUri,
  clearTotpReplayCache,
  createTotpReplayGuard,
  disableTotp,
  generateTotpCode,
  generateTotpSecret,
  isTotpEnabled,
  loadTotpConfig,
  setupTotp,
  TOTP_FAILURE_WINDOW_MS,
  TOTP_MAX_FAILURES,
  verifyTotpCode,
  verifyTotpForFile,
} from "../src/totp.mjs";
import { isAllowedTailscaleUser } from "../src/ws.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pairCliPath = path.resolve(__dirname, "..", "pair-mobile.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanCliEnv(dataDir) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("AGENT_DAEMON_"))
  );
  env.AGENT_DAEMON_DATA_DIR = dataDir;
  return env;
}

function sendRawHttp(host, port, requestText) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, host, () => {
      sock.write(requestText);
    });
    const chunks = [];
    sock.on("data", (chunk) => chunks.push(chunk));
    sock.on("end", () => {
      const buf = Buffer.concat(chunks);
      const raw = buf.toString("utf8");
      const firstLine = raw.split("\r\n")[0] || "";
      const statusCode = Number.parseInt(firstLine.split(" ")[1], 10);
      const bodyIdx = raw.indexOf("\r\n\r\n");
      const body = bodyIdx !== -1 ? raw.slice(bodyIdx + 4) : "";
      resolve({ statusCode, raw, body });
    });
    sock.on("error", reject);
  });
}

function rawWsUpgrade(host, port, rawPath, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host, () => {
      const headers = {
        Host: `${host}:${port}`,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
        "Sec-WebSocket-Version": "13",
        ...extraHeaders,
      };
      const lines = [`GET ${rawPath} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
      lines.push("", "");
      socket.write(lines.join("\r\n"));
    });
    let headBuf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      headBuf = Buffer.concat([headBuf, chunk]);
      const idx = headBuf.indexOf("\r\n\r\n");
      if (idx !== -1) {
        const statusLine = headBuf.subarray(0, idx).toString("utf8").split("\r\n")[0];
        const statusCode = Number.parseInt(statusLine.split(" ")[1], 10);
        const rest = headBuf.subarray(idx + 4);
        socket.removeAllListeners("data");
        resolve({ statusCode, socket, rest });
      }
    });
    socket.on("error", reject);
  });
}

test("config resolves allowedTailscaleUsers, totpFile, and default otaDir outside ~/.config", () => {
  const dir = makeTempDir("sec-cfg-");
  try {
    const winDefault = resolveDefaultOtaDir({ LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" }, "win32");
    assert.equal(winDefault, path.join("C:\\Users\\demo\\AppData\\Local", "kelpie-mobile", "ota"));
    assert.equal(winDefault.includes(".config"), false);

    const unixDefault = resolveDefaultOtaDir({}, "linux");
    assert.equal(unixDefault, path.join(os.homedir(), ".local", "share", "kelpie-mobile", "ota"));
    assert.equal(unixDefault.includes(".config"), false);

    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        allowedTailscaleUsers: ["Alice@Example", "  bob@example  "],
        otaDir: path.join(dir, "custom-ota"),
      }),
      "utf8"
    );

    const fromFile = loadConfig({ AGENT_DAEMON_DATA_DIR: dir });
    assert.deepEqual(fromFile.allowedTailscaleUsers, ["alice@example", "bob@example"]);
    assert.equal(fromFile.otaDir, path.join(dir, "custom-ota"));
    assert.equal(fromFile.totpFile, path.join(dir, "totp.json"));

    const fromEnv = loadConfig({
      AGENT_DAEMON_DATA_DIR: dir,
      AGENT_DAEMON_ALLOWED_TAILSCALE_USERS: "Carol@Example, alice@example, carol@example",
      AGENT_DAEMON_OTA_DIR: path.join(dir, "env-ota"),
    });
    assert.deepEqual(fromEnv.allowedTailscaleUsers, ["carol@example", "alice@example"]);
    assert.equal(fromEnv.otaDir, path.join(dir, "env-ota"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Tailscale-User-Login allowlist enforces HTTP and WS upgrades on non-loopback hosts while bypassing loopback", async () => {
  // Unit checks
  assert.equal(isAllowedTailscaleUser("box.tail1234.ts.net:8443", undefined, []), true);
  assert.equal(
    isAllowedTailscaleUser("box.tail1234.ts.net:8443", "  Alice@Example  ", ["alice@example"]),
    true
  );
  assert.equal(
    isAllowedTailscaleUser("box.tail1234.ts.net:8443", "bob@example", ["alice@example"]),
    false
  );
  assert.equal(
    isAllowedTailscaleUser("box.tail1234.ts.net:8443", undefined, ["alice@example"]),
    false
  );
  assert.equal(isAllowedTailscaleUser("127.0.0.1:19731", undefined, ["alice@example"]), true);
  assert.equal(isAllowedTailscaleUser("localhost:19731", undefined, ["alice@example"]), true);
  assert.equal(isAllowedTailscaleUser("[::1]:19731", undefined, ["alice@example"]), true);

  // parseTailscaleStatusJson synthetic LoginName extraction
  const parsedTs = parseTailscaleStatusJson(
    JSON.stringify({
      Self: {
        HostName: "devbox",
        DNSName: "devbox.tail1234.ts.net.",
        UserID: 4242,
      },
      User: {
        4242: {
          ID: 4242,
          LoginName: "alice@example",
        },
      },
    })
  );
  assert.equal(parsedTs.hostName, "devbox");
  assert.equal(parsedTs.dnsName, "devbox.tail1234.ts.net");
  assert.equal(parsedTs.loginName, "alice@example");

  const dir = makeTempDir("sec-ts-user-");
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 0,
    allowedTailscaleUsers: ["alice@example"],
  });

  try {
    const authHdr = `Authorization: Bearer ${daemon.state.token}`;

    // Allowed Tailscale user passes on *.ts.net, 100.64/10, and fd7a:115c:a1e0::/48
    for (const hostHdr of [
      "devbox.tail1234.ts.net:8443",
      "100.88.12.34:8443",
      "[fd7a:115c:a1e0::1]:8443",
    ]) {
      const okRes = await sendRawHttp(
        daemon.state.host,
        daemon.state.port,
        `GET /sessions HTTP/1.1\r\nHost: ${hostHdr}\r\nTailscale-User-Login:  Alice@Example \r\n${authHdr}\r\nConnection: close\r\n\r\n`
      );
      assert.equal(okRes.statusCode, 200, `Expected 200 for allowed user on ${hostHdr}`);

      const missingRes = await sendRawHttp(
        daemon.state.host,
        daemon.state.port,
        `GET /sessions HTTP/1.1\r\nHost: ${hostHdr}\r\n${authHdr}\r\nConnection: close\r\n\r\n`
      );
      assert.equal(missingRes.statusCode, 403, `Expected 403 for missing login on ${hostHdr}`);

      const wrongRes = await sendRawHttp(
        daemon.state.host,
        daemon.state.port,
        `GET /sessions HTTP/1.1\r\nHost: ${hostHdr}\r\nTailscale-User-Login: bob@example\r\n${authHdr}\r\nConnection: close\r\n\r\n`
      );
      assert.equal(wrongRes.statusCode, 403, `Expected 403 for wrong user on ${hostHdr}`);
    }

    // Loopback hosts bypass Tailscale-User-Login without header
    for (const loopbackHost of [
      `127.0.0.1:${daemon.state.port}`,
      `localhost:${daemon.state.port}`,
      `[::1]:${daemon.state.port}`,
    ]) {
      const okLoop = await sendRawHttp(
        daemon.state.host,
        daemon.state.port,
        `GET /sessions HTTP/1.1\r\nHost: ${loopbackHost}\r\n${authHdr}\r\nConnection: close\r\n\r\n`
      );
      assert.equal(okLoop.statusCode, 200, `Expected loopback bypass for ${loopbackHost}`);
    }

    // WebSocket upgrade: allowed user passes, missing/wrong user gets 403, loopback bypasses
    const wsOk = await rawWsUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${daemon.state.token}`,
      {
        Host: "devbox.tail1234.ts.net:8443",
        "Tailscale-User-Login": "ALICE@EXAMPLE",
      }
    );
    assert.equal(wsOk.statusCode, 101);
    wsOk.socket.destroy();

    const wsMissing = await rawWsUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${daemon.state.token}`,
      {
        Host: "devbox.tail1234.ts.net:8443",
      }
    );
    assert.equal(wsMissing.statusCode, 403);
    wsMissing.socket.destroy();

    const wsWrong = await rawWsUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${daemon.state.token}`,
      {
        Host: "100.88.12.34:8443",
        "Tailscale-User-Login": "bob@example",
      }
    );
    assert.equal(wsWrong.statusCode, 403);
    wsWrong.socket.destroy();

    const wsLoopback = await rawWsUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${daemon.state.token}`,
      {
        Host: `localhost:${daemon.state.port}`,
      }
    );
    assert.equal(wsLoopback.statusCode, 101);
    wsLoopback.socket.destroy();

    // CLI --lock-tailscale-user & --unlock-tailscale-user
    const env = cleanCliEnv(dir);
    const lockOut = spawnSync(
      process.execPath,
      [pairCliPath, "--lock-tailscale-user", "Alice@Example", "--json"],
      { env, encoding: "utf8" }
    );
    assert.equal(lockOut.status, 0, lockOut.stderr);
    const locked = JSON.parse(lockOut.stdout);
    assert.equal(locked.ok, true);
    assert.deepEqual(locked.allowedTailscaleUsers, ["alice@example"]);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).allowedTailscaleUsers,
      ["alice@example"]
    );

    const unlockOut = spawnSync(
      process.execPath,
      [pairCliPath, "--unlock-tailscale-user", "--json"],
      { env, encoding: "utf8" }
    );
    assert.equal(unlockOut.status, 0, unlockOut.stderr);
    assert.deepEqual(JSON.parse(unlockOut.stdout).allowedTailscaleUsers, []);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).allowedTailscaleUsers,
      []
    );
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("RFC 6238 TOTP generation, ±1 skew window, wrong code rejection, replay guard, and CLI helpers", () => {
  // Base32 round-trip
  const rawBytes = Buffer.from("12345678901234567890", "ascii");
  const rfcSecretBase32 = base32Encode(rawBytes);
  assert.equal(rfcSecretBase32, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.deepEqual(base32Decode(rfcSecretBase32), rawBytes);

  // RFC 6238 Appendix B SHA1 test vectors (6-digit suffix of 8-digit vectors)
  assert.equal(generateTotpCode(rfcSecretBase32, { nowMs: 59 * 1000 }), "287082");
  assert.equal(generateTotpCode(rfcSecretBase32, { nowMs: 1111111109 * 1000 }), "081804");
  assert.equal(generateTotpCode(rfcSecretBase32, { nowMs: 1234567890 * 1000 }), "005924");

  // Random 20-byte secret produces 32 Base32 chars
  const secret = generateTotpSecret(20);
  assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.equal(base32Decode(secret).length, 20);

  // otpauth URI format
  const uri = buildOtpAuthUri({ secretBase32: secret, issuer: "Kelpie", account: "devbox" });
  assert.equal(uri, `otpauth://totp/Kelpie:devbox?secret=${secret}&issuer=Kelpie`);

  // ±1 step skew tolerance and ±2 rejection
  const baseMs = 1_700_000_100_000;
  const codePrev2 = generateTotpCode(secret, { nowMs: baseMs, stepOffset: -2 });
  const codePrev1 = generateTotpCode(secret, { nowMs: baseMs, stepOffset: -1 });
  const codeCurr = generateTotpCode(secret, { nowMs: baseMs, stepOffset: 0 });
  const codeNext1 = generateTotpCode(secret, { nowMs: baseMs, stepOffset: 1 });
  const codeNext2 = generateTotpCode(secret, { nowMs: baseMs, stepOffset: 2 });

  assert.equal(verifyTotpCode(secret, codePrev1, { nowMs: baseMs }).ok, true);
  assert.equal(verifyTotpCode(secret, codeCurr, { nowMs: baseMs }).ok, true);
  assert.equal(verifyTotpCode(secret, codeNext1, { nowMs: baseMs }).ok, true);
  assert.equal(verifyTotpCode(secret, codePrev2, { nowMs: baseMs }).ok, false);
  assert.equal(verifyTotpCode(secret, codeNext2, { nowMs: baseMs }).ok, false);

  // Wrong code and malformed code rejection
  const wrongCode = codeCurr === "000000" ? "000001" : "000000";
  assert.equal(verifyTotpCode(secret, wrongCode, { nowMs: baseMs }).ok, false);
  assert.equal(verifyTotpCode(secret, "12345", { nowMs: baseMs }).ok, false);
  assert.equal(verifyTotpCode(secret, "abcdef", { nowMs: baseMs }).ok, false);

  // Replay guard: same step rejected on second attempt, next step succeeds
  const guard = createTotpReplayGuard();
  const first = verifyTotpCode(secret, codeCurr, { nowMs: baseMs, replayGuard: guard });
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);

  const replay = verifyTotpCode(secret, codeCurr, { nowMs: baseMs, replayGuard: guard });
  assert.equal(replay.ok, false);
  assert.equal(replay.replayed, true);

  const nextStep = verifyTotpCode(secret, codeNext1, {
    nowMs: baseMs + 30_000,
    replayGuard: guard,
  });
  assert.equal(nextStep.ok, true);

  // CLI --setup-totp, --totp-status, --disable-totp
  const dir = makeTempDir("sec-totp-cli-");
  try {
    const env = cleanCliEnv(dir);
    const setupOut = spawnSync(process.execPath, [pairCliPath, "--setup-totp", "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(setupOut.status, 0, setupOut.stderr);
    const setupJson = JSON.parse(setupOut.stdout);
    assert.equal(setupJson.ok, true);
    assert.equal(setupJson.enabled, true);
    assert.match(setupJson.secretBase32, /^[A-Z2-7]{32}$/);
    assert.ok(setupJson.otpauthUri.startsWith("otpauth://totp/Kelpie:"));
    assert.equal(isTotpEnabled(path.join(dir, "totp.json")), true);

    const statusOut = spawnSync(process.execPath, [pairCliPath, "--totp-status", "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(statusOut.status, 0, statusOut.stderr);
    const statusJson = JSON.parse(statusOut.stdout);
    assert.equal(statusJson.enabled, true);
    assert.equal("secretBase32" in statusJson, false);

    const disableOut = spawnSync(process.execPath, [pairCliPath, "--disable-totp", "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(disableOut.status, 0, disableOut.stderr);
    assert.equal(JSON.parse(disableOut.stdout).enabled, false);
    assert.equal(isTotpEnabled(path.join(dir, "totp.json")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OTA endpoints GET /app/latest and GET /app/apk enforce auth, TOTP step-up, canonical format, and path confinement", async () => {
  const dir = makeTempDir("sec-ota-");
  const otaDir = path.join(dir, "ota");
  fs.mkdirSync(otaDir, { recursive: true });
  const tokensFile = path.join(dir, "mobile-tokens.json");
  const totpFile = path.join(dir, "totp.json");

  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    otaDir,
    port: 0,
    wsPingIntervalMs: 0,
  });

  try {
    const mobile = createMobileToken({ filePath: tokensFile, label: "test-phone" });

    // Canonical OTA payload exact format check
    const sampleManifest = {
      versionCode: 42,
      versionName: "1.2.3",
      sha256: "ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789",
      sizeBytes: 1024,
      apkFile: "kelpie-1.2.3.apk",
      builtAt: "2026-01-15T10:20:30Z",
    };
    assert.equal(
      buildCanonicalOtaPayload(sampleManifest),
      [
        "kelpie-ota-v1",
        "versionCode=42",
        "versionName=1.2.3",
        "sha256=abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        "sizeBytes=1024",
        "apkFile=kelpie-1.2.3.apk",
        "builtAt=2026-01-15T10:20:30Z",
      ].join("\n")
    );

    // Unauthenticated requests rejected with 401
    const unauthLatest = await fetch(`${daemon.state.httpUrl}/app/latest`);
    assert.equal(unauthLatest.status, 401);
    const unauthApk = await fetch(`${daemon.state.httpUrl}/app/apk`);
    assert.equal(unauthApk.status, 401);

    // Missing manifest -> 200 available: false
    const missingRes = await fetch(`${daemon.state.httpUrl}/app/latest`, {
      headers: { Authorization: `Bearer ${mobile.token}` },
    });
    assert.equal(missingRes.status, 200);
    assert.equal(missingRes.headers.get("cache-control"), "no-store");
    assert.deepEqual(await missingRes.json(), {
      ok: true,
      available: false,
      totpRequired: false,
    });

    // Write valid APK and manifest.json
    const apkBytes = Buffer.from("PK\x03\x04fake-android-apk-payload-for-test");
    const apkSha256 = crypto.createHash("sha256").update(apkBytes).digest("hex");
    const apkFile = "kelpie-0.9.0.apk";
    fs.writeFileSync(path.join(otaDir, apkFile), apkBytes);
    const manifestObj = {
      versionCode: 9,
      versionName: "0.9.0",
      sha256: apkSha256,
      sizeBytes: apkBytes.length,
      apkFile,
      builtAt: "2026-06-01T12:00:00Z",
      signature: "dGVzdC1zaWduYXR1cmU=",
    };
    fs.writeFileSync(path.join(otaDir, "manifest.json"), JSON.stringify(manifestObj, null, 2), "utf8");

    // GET /app/latest works for both mobile and local (desktop) tokens
    for (const bearer of [mobile.token, daemon.state.token]) {
      const latestRes = await fetch(`${daemon.state.httpUrl}/app/latest`, {
        headers: { Authorization: `Bearer ${bearer}` },
      });
      assert.equal(latestRes.status, 200);
      assert.equal(latestRes.headers.get("cache-control"), "no-store");
      const latestBody = await latestRes.json();
      assert.equal(latestBody.ok, true);
      assert.equal(latestBody.available, true);
      assert.equal(latestBody.totpRequired, false);
      assert.equal(latestBody.signature, "dGVzdC1zaWduYXR1cmU=");
      assert.deepEqual(latestBody.manifest, {
        versionCode: 9,
        versionName: "0.9.0",
        sha256: apkSha256,
        sizeBytes: apkBytes.length,
        apkFile,
        builtAt: "2026-06-01T12:00:00Z",
      });
    }

    // GET /app/apk streams APK when TOTP is disabled
    const apkRes = await fetch(`${daemon.state.httpUrl}/app/apk`, {
      headers: { Authorization: `Bearer ${mobile.token}` },
    });
    assert.equal(apkRes.status, 200);
    assert.equal(apkRes.headers.get("content-type"), "application/vnd.android.package-archive");
    assert.equal(apkRes.headers.get("content-length"), String(apkBytes.length));
    assert.equal(apkRes.headers.get("x-apk-sha256"), apkSha256);
    assert.equal(apkRes.headers.get("cache-control"), "no-store");
    assert.deepEqual(Buffer.from(await apkRes.arrayBuffer()), apkBytes);

    // Enable TOTP live (no daemon restart) -> /app/latest reports totpRequired: true
    const totpSetup = setupTotp({ filePath: totpFile, issuer: "Kelpie", account: "devbox" });
    const latestWithTotp = await fetch(`${daemon.state.httpUrl}/app/latest`, {
      headers: { Authorization: `Bearer ${mobile.token}` },
    });
    assert.equal((await latestWithTotp.json()).totpRequired, true);

    // Missing X-Kelpie-Totp -> 401 totp_required
    const apkMissingTotp = await fetch(`${daemon.state.httpUrl}/app/apk`, {
      headers: { Authorization: `Bearer ${mobile.token}` },
    });
    assert.equal(apkMissingTotp.status, 401);
    assert.deepEqual(await apkMissingTotp.json(), { ok: false, error: "totp_required" });

    // Wrong X-Kelpie-Totp -> 401 invalid_totp
    const validCode = generateTotpCode(totpSetup.secretBase32);
    const wrongCode = validCode === "123456" ? "654321" : "123456";
    const apkWrongTotp = await fetch(`${daemon.state.httpUrl}/app/apk`, {
      headers: {
        Authorization: `Bearer ${mobile.token}`,
        "X-Kelpie-Totp": wrongCode,
      },
    });
    assert.equal(apkWrongTotp.status, 401);
    assert.deepEqual(await apkWrongTotp.json(), { ok: false, error: "invalid_totp" });

    // Valid X-Kelpie-Totp -> 200 APK download
    const apkValidTotp = await fetch(`${daemon.state.httpUrl}/app/apk`, {
      headers: {
        Authorization: `Bearer ${mobile.token}`,
        "X-Kelpie-Totp": validCode,
      },
    });
    assert.equal(apkValidTotp.status, 200);
    assert.deepEqual(Buffer.from(await apkValidTotp.arrayBuffer()), apkBytes);

    // Replaying same TOTP code in same step -> 401 invalid_totp
    const apkReplayedTotp = await fetch(`${daemon.state.httpUrl}/app/apk`, {
      headers: {
        Authorization: `Bearer ${mobile.token}`,
        "X-Kelpie-Totp": validCode,
      },
    });
    assert.equal(apkReplayedTotp.status, 401);
    assert.deepEqual(await apkReplayedTotp.json(), { ok: false, error: "invalid_totp" });

    // Disable TOTP live and test path traversal rejection (../secret.apk)
    disableTotp(totpFile);
    const outsideSecret = path.join(dir, "secret.apk");
    fs.writeFileSync(outsideSecret, apkBytes);
    fs.writeFileSync(
      path.join(otaDir, "manifest.json"),
      JSON.stringify({ ...manifestObj, apkFile: "../secret.apk" }, null, 2),
      "utf8"
    );

    const traversalApk = await fetch(`${daemon.state.httpUrl}/app/apk`, {
      headers: { Authorization: `Bearer ${mobile.token}` },
    });
    assert.equal(traversalApk.status, 403);

    const traversalLatest = await fetch(`${daemon.state.httpUrl}/app/latest`, {
      headers: { Authorization: `Bearer ${mobile.token}` },
    });
    assert.equal(traversalLatest.status, 403);

    // Non-.apk filename also rejected with 403
    fs.writeFileSync(path.join(otaDir, "notes.txt"), apkBytes);
    fs.writeFileSync(
      path.join(otaDir, "manifest.json"),
      JSON.stringify({ ...manifestObj, apkFile: "notes.txt" }, null, 2),
      "utf8"
    );
    const nonApk = await fetch(`${daemon.state.httpUrl}/app/apk`, {
      headers: { Authorization: `Bearer ${mobile.token}` },
    });
    assert.equal(nonApk.status, 403);
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mobile tokens enforce expiresAt, record throttled lastUsedAt, and pair-mobile CLI exposes metadata", async () => {
  const dir = makeTempDir("sec-tok-meta-");
  const tokensFile = path.join(dir, "mobile-tokens.json");

  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 0,
  });

  try {
    // Expired token rejected in auth helper, active check, and live HTTP
    const expired = createMobileToken({
      filePath: tokensFile,
      label: "expired-phone",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const authExpired = authenticateMobileToken(expired.token, tokensFile);
    assert.equal(authExpired.ok, false);
    assert.equal(authExpired.expired, true);
    assert.equal(isMobileTokenIdActive(expired.id, tokensFile), false);

    const httpExpired = await fetch(`${daemon.state.httpUrl}/sessions`, {
      headers: { Authorization: `Bearer ${expired.token}` },
    });
    assert.equal(httpExpired.status, 401);

    // Active token records lastUsedAt on first auth, throttles within 5 min, updates after 5 min
    const active = createMobileToken({
      filePath: tokensFile,
      label: "active-phone",
      expiresDays: 7,
    });
    assert.ok(active.expiresAt);
    assert.equal(active.lastUsedAt, null);
    assert.equal(isMobileTokenIdActive(active.id, tokensFile), true);

    const t0 = Date.now();
    const auth1 = authenticateMobileToken(active.token, tokensFile, { nowMs: t0 });
    assert.equal(auth1.ok, true);
    const listed1 = listMobileTokens(tokensFile).find((t) => t.id === active.id);
    assert.equal(listed1.lastUsedAt, new Date(t0).toISOString());

    // Within 5-minute throttle window -> disk lastUsedAt is not churned
    const t1 = t0 + 10_000;
    const auth2 = authenticateMobileToken(active.token, tokensFile, { nowMs: t1 });
    assert.equal(auth2.ok, true);
    const listed2 = listMobileTokens(tokensFile).find((t) => t.id === active.id);
    assert.equal(listed2.lastUsedAt, new Date(t0).toISOString());

    // After 5-minute throttle window -> lastUsedAt updates on disk
    const t2 = t0 + LAST_USED_THROTTLE_MS + 1000;
    const auth3 = authenticateMobileToken(active.token, tokensFile, { nowMs: t2 });
    assert.equal(auth3.ok, true);
    const listed3 = listMobileTokens(tokensFile).find((t) => t.id === active.id);
    assert.equal(listed3.lastUsedAt, new Date(t2).toISOString());

    // CLI --expires-days and --list display expiresAt and lastUsedAt
    const env = cleanCliEnv(dir);
    const pairOut = spawnSync(
      process.execPath,
      [pairCliPath, "--label", "temp-tablet", "--expires-days", "14", "--json"],
      { env, encoding: "utf8" }
    );
    assert.equal(pairOut.status, 0, pairOut.stderr);
    const paired = JSON.parse(pairOut.stdout);
    assert.equal(paired.ok, true);
    assert.ok(typeof paired.expiresAt === "string" && Number.isFinite(Date.parse(paired.expiresAt)));

    // Use the CLI token via live HTTP so lastUsedAt is recorded
    const httpCli = await fetch(`${daemon.state.httpUrl}/sessions`, {
      headers: { Authorization: `Bearer ${paired.token}` },
    });
    assert.equal(httpCli.status, 200);

    const listText = spawnSync(process.execPath, [pairCliPath, "--list"], {
      env,
      encoding: "utf8",
    });
    assert.equal(listText.status, 0, listText.stderr);
    assert.ok(listText.stdout.includes(paired.id));
    assert.ok(listText.stdout.includes(`expires=${paired.expiresAt}`));
    assert.ok(listText.stdout.includes("lastUsed="));

    const listJson = spawnSync(process.execPath, [pairCliPath, "--list", "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(listJson.status, 0, listJson.stderr);
    const cliEntry = JSON.parse(listJson.stdout).tokens.find((t) => t.id === paired.id);
    assert.equal(cliEntry.expiresAt, paired.expiresAt);
    assert.ok(typeof cliEntry.lastUsedAt === "string" && Number.isFinite(Date.parse(cliEntry.lastUsedAt)));
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("H2 adversarial: Tailscale-User-Login cannot be bypassed by spoofing loopback Host, proxy headers, tagged nodes, or mobile tokens", async () => {
  const dir = makeTempDir("sec-h2-adv-");
  const tokensFile = path.join(dir, "mobile-tokens.json");
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 0,
    allowedTailscaleUsers: ["alice@example"],
  });

  try {
    const mobile = createMobileToken({ filePath: tokensFile, label: "phone-h2" });
    const desktopAuth = `Authorization: Bearer ${daemon.state.token}`;
    const mobileAuth = `Authorization: Bearer ${mobile.token}`;
    const loopbackHost = `127.0.0.1:${daemon.state.port}`;

    // 1. Mobile token + Host: 127.0.0.1 + missing Tailscale-User-Login => 403 (HTTP & WS)
    const mobNoHeader = await sendRawHttp(
      daemon.state.host,
      daemon.state.port,
      `GET /sessions HTTP/1.1\r\nHost: ${loopbackHost}\r\n${mobileAuth}\r\nConnection: close\r\n\r\n`
    );
    assert.equal(mobNoHeader.statusCode, 403);

    const wsMobNoHeader = await rawWsUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${encodeURIComponent(mobile.token)}`,
      { Host: loopbackHost }
    );
    assert.equal(wsMobNoHeader.statusCode, 403);
    wsMobNoHeader.socket.destroy();

    // 2. Mobile token + Host: 127.0.0.1 + wrong Tailscale-User-Login => 403 (HTTP & WS)
    const mobWrongHeader = await sendRawHttp(
      daemon.state.host,
      daemon.state.port,
      `GET /sessions HTTP/1.1\r\nHost: ${loopbackHost}\r\nTailscale-User-Login: attacker@example\r\n${mobileAuth}\r\nConnection: close\r\n\r\n`
    );
    assert.equal(mobWrongHeader.statusCode, 403);

    const wsMobWrongHeader = await rawWsUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${encodeURIComponent(mobile.token)}`,
      { Host: loopbackHost, "Tailscale-User-Login": "attacker@example" }
    );
    assert.equal(wsMobWrongHeader.statusCode, 403);
    wsMobWrongHeader.socket.destroy();

    // 3. Proxy headers (X-Forwarded-For, X-Forwarded-Host, X-Forwarded-Proto, Tailscale-*) + Host: 127.0.0.1 + missing/wrong login => 403 (even with desktop token!)
    for (const proxyHdr of [
      "X-Forwarded-For: 100.64.0.12",
      "X-Forwarded-Host: devbox.tail1234.ts.net",
      "X-Forwarded-Proto: https",
      "Tailscale-Node-Name: tagged-runner",
    ]) {
      const resMissing = await sendRawHttp(
        daemon.state.host,
        daemon.state.port,
        `GET /sessions HTTP/1.1\r\nHost: ${loopbackHost}\r\n${proxyHdr}\r\n${desktopAuth}\r\nConnection: close\r\n\r\n`
      );
      assert.equal(resMissing.statusCode, 403, `Expected 403 for ${proxyHdr} without login`);

      const resWrong = await sendRawHttp(
        daemon.state.host,
        daemon.state.port,
        `GET /sessions HTTP/1.1\r\nHost: ${loopbackHost}\r\n${proxyHdr}\r\nTailscale-User-Login: attacker@example\r\n${desktopAuth}\r\nConnection: close\r\n\r\n`
      );
      assert.equal(resWrong.statusCode, 403, `Expected 403 for ${proxyHdr} with wrong login`);
    }

    const wsProxyMissing = await rawWsUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${encodeURIComponent(daemon.state.token)}`,
      { Host: loopbackHost, "X-Forwarded-For": "100.64.0.12" }
    );
    assert.equal(wsProxyMissing.statusCode, 403);
    wsProxyMissing.socket.destroy();

    // 4. Tailscale-User-Login: attacker@example + Host: 127.0.0.1 => 403 (even with desktop token)
    const spoofedLogin = await sendRawHttp(
      daemon.state.host,
      daemon.state.port,
      `GET /sessions HTTP/1.1\r\nHost: ${loopbackHost}\r\nTailscale-User-Login: attacker@example\r\n${desktopAuth}\r\nConnection: close\r\n\r\n`
    );
    assert.equal(spoofedLogin.statusCode, 403);

    // 5. Valid Tailscale-User-Login + Host: 127.0.0.1 + X-Forwarded-For (simulating tailscale serve) => 200 & WS 101
    const serveOk = await sendRawHttp(
      daemon.state.host,
      daemon.state.port,
      `GET /sessions HTTP/1.1\r\nHost: ${loopbackHost}\r\nX-Forwarded-For: 100.64.0.12\r\nTailscale-User-Login: alice@example\r\n${mobileAuth}\r\nConnection: close\r\n\r\n`
    );
    assert.equal(serveOk.statusCode, 200);

    const wsServeOk = await rawWsUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${encodeURIComponent(mobile.token)}`,
      {
        Host: loopbackHost,
        "X-Forwarded-For": "100.64.0.12",
        "Tailscale-User-Login": "Alice@Example",
      }
    );
    assert.equal(wsServeOk.statusCode, 101);
    wsServeOk.socket.destroy();

    // 6. Direct desktop token + loopback + no proxy headers => 200 & WS 101
    const desktopDirect = await sendRawHttp(
      daemon.state.host,
      daemon.state.port,
      `GET /sessions HTTP/1.1\r\nHost: ${loopbackHost}\r\n${desktopAuth}\r\nConnection: close\r\n\r\n`
    );
    assert.equal(desktopDirect.statusCode, 200);

    const wsDesktopDirect = await rawWsUpgrade(
      daemon.state.host,
      daemon.state.port,
      `/ws?token=${encodeURIComponent(daemon.state.token)}`,
      { Host: loopbackHost }
    );
    assert.equal(wsDesktopDirect.statusCode, 101);
    wsDesktopDirect.socket.destroy();
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M1 & L2 adversarial: TOTP fails closed (503), rate limits brute force (429), enforces monotonic RFC 6238 §5.2 replay, and rejects array headers", async () => {
  const dir = makeTempDir("sec-m1-totp-");
  const otaDir = path.join(dir, "ota");
  fs.mkdirSync(otaDir, { recursive: true });
  const totpFile = path.join(dir, "totp.json");

  const apkBytes = Buffer.from("PK\x03\x04totp-adversarial-apk");
  const apkSha256 = crypto.createHash("sha256").update(apkBytes).digest("hex");
  fs.writeFileSync(path.join(otaDir, "kelpie-1.0.0.apk"), apkBytes);
  fs.writeFileSync(
    path.join(otaDir, "manifest.json"),
    JSON.stringify({
      versionCode: 10,
      versionName: "1.0.0",
      sha256: apkSha256,
      sizeBytes: apkBytes.length,
      apkFile: "kelpie-1.0.0.apk",
      builtAt: "2026-06-01T12:00:00Z",
    }),
    "utf8"
  );

  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    otaDir,
    port: 0,
    wsPingIntervalMs: 0,
  });

  try {
    // 1. Fail-closed on corrupt JSON -> loadTotpConfig throws & HTTP returns 503 totp_config_error
    fs.writeFileSync(totpFile, "{not-valid-json", "utf8");
    assert.throws(() => loadTotpConfig(totpFile), { code: "TOTP_CONFIG_ERROR" });

    const latestCorrupt = await fetch(`${daemon.state.httpUrl}/app/latest`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(latestCorrupt.status, 503);
    assert.deepEqual(await latestCorrupt.json(), { ok: false, error: "totp_config_error" });

    const apkCorrupt = await fetch(`${daemon.state.httpUrl}/app/apk`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(apkCorrupt.status, 503);
    assert.deepEqual(await apkCorrupt.json(), { ok: false, error: "totp_config_error" });

    // 2. Fail-closed on enabled: true with invalid secret
    fs.writeFileSync(
      totpFile,
      JSON.stringify({ enabled: true, secretBase32: "NOT!BASE32!!!" }),
      "utf8"
    );
    assert.throws(() => loadTotpConfig(totpFile), { code: "TOTP_CONFIG_ERROR" });
    const apkBadSecret = await fetch(`${daemon.state.httpUrl}/app/apk`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(apkBadSecret.status, 503);
    assert.deepEqual(await apkBadSecret.json(), { ok: false, error: "totp_config_error" });

    // 3. Fail-closed on non-file path (directory at totp.json)
    fs.unlinkSync(totpFile);
    fs.mkdirSync(totpFile);
    assert.throws(() => loadTotpConfig(totpFile), { code: "TOTP_CONFIG_ERROR" });
    fs.rmdirSync(totpFile);

    // 4. Monotonic RFC 6238 §5.2 replay protection: after step S succeeds, step S-1 and step S are both rejected
    const setup1 = setupTotp({ filePath: totpFile, issuer: "Kelpie", account: "devbox" });
    const baseMs = 1_700_000_200_000;
    const codePrev = generateTotpCode(setup1.secretBase32, { nowMs: baseMs, stepOffset: -1 });
    const codeCurr = generateTotpCode(setup1.secretBase32, { nowMs: baseMs, stepOffset: 0 });
    const codeNext = generateTotpCode(setup1.secretBase32, { nowMs: baseMs, stepOffset: 1 });

    assert.equal(verifyTotpForFile(totpFile, codeCurr, { nowMs: baseMs }).ok, true);
    const prevAfterCurr = verifyTotpForFile(totpFile, codePrev, { nowMs: baseMs });
    assert.equal(prevAfterCurr.ok, false);
    assert.equal(prevAfterCurr.replayed, true);
    assert.equal(prevAfterCurr.error, "invalid_totp");

    const sameAfterCurr = verifyTotpForFile(totpFile, codeCurr, { nowMs: baseMs });
    assert.equal(sameAfterCurr.ok, false);
    assert.equal(sameAfterCurr.replayed, true);

    assert.equal(verifyTotpForFile(totpFile, codeNext, { nowMs: baseMs }).ok, true);

    // Rotating secret resets monotonic step without leaking old secret
    const setup2 = setupTotp({ filePath: totpFile, issuer: "Kelpie", account: "devbox" });
    const rotatedCode = generateTotpCode(setup2.secretBase32, { nowMs: baseMs });
    assert.equal(verifyTotpForFile(totpFile, rotatedCode, { nowMs: baseMs }).ok, true);

    // 5. Reject non-string / array X-Kelpie-Totp cleanly
    clearTotpReplayCache(totpFile);
    const arrRes = verifyTotpForFile(totpFile, [rotatedCode], { nowMs: baseMs });
    assert.equal(arrRes.ok, false);
    assert.equal(arrRes.statusCode, 401);
    assert.equal(arrRes.error, "invalid_totp");

    // 6. Sliding-window brute-force rate limiting: 5 failures -> 6th returns 429 even with valid code
    clearTotpReplayCache(totpFile);
    const liveValid = generateTotpCode(setup2.secretBase32);
    const liveWrong = liveValid === "111111" ? "222222" : "111111";
    for (let i = 0; i < TOTP_MAX_FAILURES; i++) {
      const failRes = await fetch(`${daemon.state.httpUrl}/app/apk`, {
        headers: {
          Authorization: `Bearer ${daemon.state.token}`,
          "X-Kelpie-Totp": liveWrong,
        },
      });
      assert.equal(failRes.status, 401);
      assert.deepEqual(await failRes.json(), { ok: false, error: "invalid_totp" });
    }

    const rateLimitedRes = await fetch(`${daemon.state.httpUrl}/app/apk`, {
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        "X-Kelpie-Totp": liveValid,
      },
    });
    assert.equal(rateLimitedRes.status, 429);
    assert.deepEqual(await rateLimitedRes.json(), { ok: false, error: "totp_rate_limited" });

    // After sliding window expires, verification succeeds again
    const afterWindowMs = Date.now() + TOTP_FAILURE_WINDOW_MS + 1000;
    const futureValid = generateTotpCode(setup2.secretBase32, { nowMs: afterWindowMs });
    assert.equal(verifyTotpForFile(totpFile, futureValid, { nowMs: afterWindowMs }).ok, true);
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M2 adversarial: OTA rejects control chars in manifest fields, preserves sanitized changelog outside canonical payload, and streams via single fd", async () => {
  const validSha = "a".repeat(64);
  const baseManifest = {
    versionCode: 11,
    versionName: "1.1.0",
    sha256: validSha,
    sizeBytes: 128,
    apkFile: "kelpie-1.1.0.apk",
    builtAt: "2026-06-01T12:00:00Z",
  };

  // Control characters rejected in versionName, apkFile, builtAt
  assert.equal(validateOtaManifest({ ...baseManifest, versionName: "1.1.0\napkFile=evil.apk" }).ok, false);
  assert.equal(validateOtaManifest({ ...baseManifest, versionName: "1.1.0\r" }).ok, false);
  assert.equal(validateOtaManifest({ ...baseManifest, versionName: "   " }).ok, false);
  assert.equal(validateOtaManifest({ ...baseManifest, apkFile: "kelpie\n.apk" }).ok, false);
  assert.equal(validateOtaManifest({ ...baseManifest, builtAt: "2026-06-01T12:00:00Z\n" }).ok, false);
  assert.equal(validateOtaManifest({ ...baseManifest, builtAt: "not-an-iso-date" }).ok, false);

  // Optional changelog sanitized (strips control chars except \n, caps at 2000 chars) & excluded from canonical payload
  const longNotes = `Line 1\r\nLine\x07 2\x00\n${"x".repeat(2500)}`;
  const validated = validateOtaManifest({ ...baseManifest, changelog: longNotes });
  assert.equal(validated.ok, true);
  assert.equal(validated.manifest.changelog.length, 2000);
  assert.equal(validated.manifest.changelog.includes("\r"), false);
  assert.equal(validated.manifest.changelog.includes("\x07"), false);
  assert.equal(validated.manifest.changelog.includes("\x00"), false);
  assert.ok(validated.manifest.changelog.startsWith("Line 1\nLine 2\n"));
  assert.equal(buildCanonicalOtaPayload(validated.manifest).includes("changelog"), false);

  // Live endpoint returns changelog on /app/latest and rejects size mismatch on /app/apk via fstat(fd)
  const dir = makeTempDir("sec-m2-ota-");
  const otaDir = path.join(dir, "ota");
  fs.mkdirSync(otaDir, { recursive: true });
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    otaDir,
    port: 0,
    wsPingIntervalMs: 0,
  });

  try {
    const apkBytes = Buffer.from("PK\x03\x04single-fd-stream-payload");
    const sha256 = crypto.createHash("sha256").update(apkBytes).digest("hex");
    fs.writeFileSync(path.join(otaDir, "kelpie-1.1.0.apk"), apkBytes);
    fs.writeFileSync(
      path.join(otaDir, "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        sha256,
        sizeBytes: apkBytes.length,
        changelog: "Added OTA hardening\r\nFixed security issues\x07",
      }),
      "utf8"
    );

    const latestRes = await fetch(`${daemon.state.httpUrl}/app/latest`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(latestRes.status, 200);
    const latestJson = await latestRes.json();
    assert.equal(latestJson.manifest.changelog, "Added OTA hardening\nFixed security issues");

    const apkRes = await fetch(`${daemon.state.httpUrl}/app/apk`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(apkRes.status, 200);
    assert.deepEqual(Buffer.from(await apkRes.arrayBuffer()), apkBytes);

    // Mutate APK size without updating manifest -> fstat(fd) detects mismatch -> 500
    fs.writeFileSync(path.join(otaDir, "kelpie-1.1.0.apk"), Buffer.concat([apkBytes, Buffer.from("extra")]));
    const mismatchRes = await fetch(`${daemon.state.httpUrl}/app/apk`, {
      headers: { Authorization: `Bearer ${daemon.state.token}` },
    });
    assert.equal(mismatchRes.status, 500);
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M3 & L4 adversarial: daemon never rewrites mobile-tokens.json, retains cache on transient corrupt read, and closes passive WS on revocation when wsPingIntervalMs=0", async () => {
  const dir = makeTempDir("sec-m3-l4-");
  const tokensFile = path.join(dir, "mobile-tokens.json");
  const usageFile = getMobileTokenUsageFilePath(tokensFile);

  const t1 = createMobileToken({ filePath: tokensFile, label: "phone-1" });
  const t2 = createMobileToken({ filePath: tokensFile, label: "phone-2" });
  const rawBefore = fs.readFileSync(tokensFile, "utf8");
  const statBefore = fs.statSync(tokensFile);

  // Authenticating t1 writes to sidecar usage file and NEVER modifies mobile-tokens.json
  const authRes = authenticateMobileToken(t1.token, tokensFile);
  assert.equal(authRes.ok, true);
  assert.equal(fs.existsSync(usageFile), true);
  assert.equal(fs.readFileSync(tokensFile, "utf8"), rawBefore);
  assert.equal(fs.statSync(tokensFile).mtimeMs, statBefore.mtimeMs);

  // Revoking t2 while t1 authenticates never resurrects t2
  assert.equal(revokeMobileToken({ filePath: tokensFile, id: t2.id }).revoked, true);
  assert.equal(
    authenticateMobileToken(t1.token, tokensFile, {
      nowMs: Date.now() + LAST_USED_THROTTLE_MS + 5000,
    }).ok,
    true
  );
  assert.equal(authenticateMobileToken(t2.token, tokensFile).ok, false);
  assert.equal(listMobileTokens(tokensFile).some((t) => t.id === t2.id), false);

  // Transient partial/invalid JSON read retains previous valid cache (no spurious 4001 drop)
  const savedGood = fs.readFileSync(tokensFile, "utf8");
  fs.writeFileSync(tokensFile, "{truncated", "utf8");
  assert.equal(isMobileTokenIdActive(t1.id, tokensFile), true);

  // Real ENOENT clears cache and rejects token
  fs.unlinkSync(tokensFile);
  assert.equal(isMobileTokenIdActive(t1.id, tokensFile), false);

  // Restore token file and test L4: passive WS client closes with 4001 when wsPingIntervalMs === 0
  fs.writeFileSync(tokensFile, savedGood, "utf8");
  const daemon = await startDaemon({
    embedded: true,
    dataDir: dir,
    port: 0,
    wsPingIntervalMs: 0,
    wsAuthCheckIntervalMs: 40,
  });

  try {
    const ws = new WebSocket(`${daemon.state.wsUrl}?token=${encodeURIComponent(t1.token)}`);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", (err) => reject(err), { once: true });
    });

    const closeEventPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for passive WS 4001 close")), 3000);
      ws.addEventListener(
        "close",
        (ev) => {
          clearTimeout(timer);
          resolve(ev);
        },
        { once: true }
      );
    });

    // Revoke token without sending any WS messages from client
    assert.equal(revokeMobileToken({ filePath: tokensFile, id: t1.id }).revoked, true);
    const closeEv = await closeEventPromise;
    assert.equal(closeEv.code, 4001);
  } finally {
    await daemon.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
