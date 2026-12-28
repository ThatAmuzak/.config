import fs from "node:fs";
import path from "node:path";
import { isTotpEnabled, verifyTotpForFile } from "../totp.mjs";
import { sendJson } from "./http-utils.mjs";

const MANIFEST_FILENAME = "manifest.json";
const SIGNATURE_FILENAME = "manifest.sig";
const ASCII_CONTROL_RE = /[\x00-\x1f\x7f]/;
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_CHANGELOG_CHARS = 2000;

export function buildCanonicalOtaPayload(manifest) {
  return [
    "kelpie-ota-v1",
    `versionCode=${manifest.versionCode}`,
    `versionName=${manifest.versionName}`,
    `sha256=${String(manifest.sha256).toLowerCase()}`,
    `sizeBytes=${manifest.sizeBytes}`,
    `apkFile=${manifest.apkFile}`,
    `builtAt=${manifest.builtAt}`,
  ].join("\n");
}

function isRealPathInside(realTarget, realParent) {
  const rel = path.relative(realParent, realTarget);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith("../") &&
    !path.isAbsolute(rel)
  );
}

export function isSafeApkFilename(apkFile) {
  if (typeof apkFile !== "string") return false;
  if (!apkFile || apkFile !== apkFile.trim()) return false;
  if (ASCII_CONTROL_RE.test(apkFile)) return false;
  if (apkFile.includes("/") || apkFile.includes("\\")) return false;
  if (apkFile.includes("..") || apkFile.includes(":")) return false;
  if (/["<>|?*]/.test(apkFile)) return false;
  if (path.basename(apkFile) !== apkFile) return false;
  if (apkFile.length <= 4 || !apkFile.toLowerCase().endsWith(".apk")) return false;
  return true;
}

function sanitizeChangelog(rawChangelog) {
  if (rawChangelog === undefined || rawChangelog === null) return undefined;
  if (typeof rawChangelog !== "string") return null;
  const cleaned = rawChangelog
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_CHANGELOG_CHARS
    ? cleaned.slice(0, MAX_CHANGELOG_CHARS)
    : cleaned;
}

export function validateOtaManifest(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "OTA manifest must be a JSON object" };
  }
  if (!Number.isInteger(raw.versionCode) || raw.versionCode <= 0) {
    return { ok: false, error: "Invalid OTA manifest: versionCode must be a positive integer" };
  }
  if (
    typeof raw.versionName !== "string" ||
    ASCII_CONTROL_RE.test(raw.versionName) ||
    !raw.versionName.trim()
  ) {
    return {
      ok: false,
      error: "Invalid OTA manifest: versionName must be a non-blank string without control characters",
    };
  }
  if (
    typeof raw.sha256 !== "string" ||
    ASCII_CONTROL_RE.test(raw.sha256) ||
    !/^[0-9a-f]{64}$/i.test(raw.sha256.trim())
  ) {
    return { ok: false, error: "Invalid OTA manifest: sha256 must be 64 hex characters" };
  }
  if (!Number.isInteger(raw.sizeBytes) || raw.sizeBytes <= 0) {
    return { ok: false, error: "Invalid OTA manifest: sizeBytes must be a positive integer" };
  }
  if (typeof raw.apkFile !== "string" || !raw.apkFile.trim()) {
    return { ok: false, error: "Invalid OTA manifest: apkFile is required" };
  }
  if (!isSafeApkFilename(raw.apkFile)) {
    return { ok: false, forbidden: true, error: "Forbidden APK path" };
  }
  if (
    typeof raw.builtAt !== "string" ||
    ASCII_CONTROL_RE.test(raw.builtAt) ||
    !ISO_8601_RE.test(raw.builtAt.trim()) ||
    !Number.isFinite(Date.parse(raw.builtAt.trim()))
  ) {
    return { ok: false, error: "Invalid OTA manifest: builtAt must be a valid ISO-8601 timestamp" };
  }

  const changelog = sanitizeChangelog(raw.changelog);
  if (changelog === null) {
    return { ok: false, error: "Invalid OTA manifest: changelog must be a string" };
  }

  const manifest = {
    versionCode: raw.versionCode,
    versionName: raw.versionName.trim(),
    sha256: raw.sha256.trim().toLowerCase(),
    sizeBytes: raw.sizeBytes,
    apkFile: raw.apkFile,
    builtAt: raw.builtAt.trim(),
  };
  if (changelog !== undefined) {
    manifest.changelog = changelog;
  }

  return { ok: true, manifest };
}

function readOptionalSignatureFile(realOtaDir) {
  const candidate = path.resolve(realOtaDir, SIGNATURE_FILENAME);
  if (!isRealPathInside(candidate, realOtaDir)) return null;
  try {
    const realSig = fs.realpathSync(candidate);
    if (!isRealPathInside(realSig, realOtaDir)) return null;
    if (!fs.statSync(realSig).isFile()) return null;
    const text = fs.readFileSync(realSig, "utf8").trim();
    return text || null;
  } catch {
    return null;
  }
}

function loadRawOtaManifest(otaDir) {
  if (!otaDir || typeof otaDir !== "string") {
    return { status: "missing" };
  }
  const resolvedOtaDir = path.resolve(otaDir);
  let realOtaDir;
  try {
    realOtaDir = fs.realpathSync(resolvedOtaDir);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { status: "missing" };
    }
    return { status: "invalid", error: "Unable to access OTA directory" };
  }

  let dirStat;
  try {
    dirStat = fs.statSync(realOtaDir);
  } catch {
    return { status: "missing" };
  }
  if (!dirStat.isDirectory()) {
    return { status: "missing" };
  }

  const candidateManifest = path.resolve(realOtaDir, MANIFEST_FILENAME);
  if (!isRealPathInside(candidateManifest, realOtaDir)) {
    return { status: "forbidden", error: "Forbidden OTA manifest path" };
  }

  let realManifest;
  try {
    realManifest = fs.realpathSync(candidateManifest);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { status: "missing" };
    }
    return { status: "invalid", error: "Unable to access OTA manifest" };
  }

  if (!isRealPathInside(realManifest, realOtaDir)) {
    return { status: "forbidden", error: "Forbidden OTA manifest path" };
  }

  let manifestStat;
  try {
    manifestStat = fs.statSync(realManifest);
  } catch (err) {
    if (err?.code === "ENOENT") return { status: "missing" };
    return { status: "invalid", error: "Unable to stat OTA manifest" };
  }
  if (!manifestStat.isFile()) {
    return { status: "invalid", error: "OTA manifest is not a regular file" };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(realManifest, "utf8"));
  } catch {
    return { status: "invalid", error: "Malformed OTA manifest JSON" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "invalid", error: "OTA manifest must be a JSON object" };
  }

  const hasNestedManifest =
    parsed.manifest && typeof parsed.manifest === "object" && !Array.isArray(parsed.manifest);
  const rawManifest = hasNestedManifest ? parsed.manifest : parsed;
  const inlineSig =
    typeof parsed.signature === "string" && parsed.signature.trim()
      ? parsed.signature.trim()
      : null;
  const signature = inlineSig || readOptionalSignatureFile(realOtaDir);

  return {
    status: "ok",
    realOtaDir,
    rawManifest,
    signature,
  };
}

export function handleOtaLatestRequest(_req, res, config) {
  let totpRequired;
  try {
    totpRequired = isTotpEnabled(config.totpFile);
  } catch {
    sendJson(res, 503, { ok: false, error: "totp_config_error" });
    return;
  }

  const loaded = loadRawOtaManifest(config.otaDir);

  if (loaded.status === "missing") {
    sendJson(res, 200, { ok: true, available: false, totpRequired });
    return;
  }
  if (loaded.status === "forbidden") {
    sendJson(res, 403, { ok: false, error: loaded.error });
    return;
  }
  if (loaded.status !== "ok") {
    sendJson(res, 500, { ok: false, error: loaded.error });
    return;
  }

  const validation = validateOtaManifest(loaded.rawManifest);
  if (!validation.ok) {
    sendJson(res, validation.forbidden ? 403 : 500, { ok: false, error: validation.error });
    return;
  }

  sendJson(res, 200, {
    ok: true,
    available: true,
    manifest: validation.manifest,
    signature: loaded.signature,
    totpRequired,
  });
}

export function handleOtaApkRequest(req, res, config) {
  const totpCheck = verifyTotpForFile(config.totpFile, req.headers["x-kelpie-totp"]);
  if (!totpCheck.ok) {
    sendJson(res, totpCheck.statusCode || 401, { ok: false, error: totpCheck.error });
    return;
  }

  const loaded = loadRawOtaManifest(config.otaDir);
  if (loaded.status === "missing") {
    sendJson(res, 404, { ok: false, error: "OTA manifest not found" });
    return;
  }
  if (loaded.status === "forbidden") {
    sendJson(res, 403, { ok: false, error: loaded.error });
    return;
  }
  if (loaded.status !== "ok") {
    sendJson(res, 500, { ok: false, error: loaded.error });
    return;
  }

  if (!isSafeApkFilename(loaded.rawManifest?.apkFile)) {
    sendJson(res, 403, { ok: false, error: "Forbidden APK path" });
    return;
  }

  const validation = validateOtaManifest(loaded.rawManifest);
  if (!validation.ok) {
    sendJson(res, validation.forbidden ? 403 : 500, { ok: false, error: validation.error });
    return;
  }

  const { manifest } = validation;
  const candidateApk = path.resolve(loaded.realOtaDir, manifest.apkFile);
  if (!isRealPathInside(candidateApk, loaded.realOtaDir)) {
    sendJson(res, 403, { ok: false, error: "Forbidden APK path" });
    return;
  }

  let realApk;
  try {
    realApk = fs.realpathSync(candidateApk);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      sendJson(res, 404, { ok: false, error: "OTA APK not found" });
      return;
    }
    sendJson(res, 500, { ok: false, error: "Unable to resolve OTA APK" });
    return;
  }

  if (!isRealPathInside(realApk, loaded.realOtaDir)) {
    sendJson(res, 403, { ok: false, error: "Forbidden APK path" });
    return;
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(realApk, openFlags);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      sendJson(res, 404, { ok: false, error: "OTA APK not found" });
      return;
    }
    if (err?.code === "ELOOP") {
      sendJson(res, 403, { ok: false, error: "Forbidden APK path" });
      return;
    }
    sendJson(res, 500, { ok: false, error: "Unable to open OTA APK" });
    return;
  }

  const closeFdQuietly = () => {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors.
    }
  };

  let stat;
  try {
    stat = fs.fstatSync(fd);
  } catch {
    closeFdQuietly();
    sendJson(res, 500, { ok: false, error: "Unable to stat OTA APK" });
    return;
  }

  if (!stat.isFile()) {
    closeFdQuietly();
    sendJson(res, 403, { ok: false, error: "OTA APK is not a regular file" });
    return;
  }

  if (stat.size !== manifest.sizeBytes) {
    closeFdQuietly();
    sendJson(res, 500, { ok: false, error: "OTA APK size mismatch" });
    return;
  }

  let stream;
  try {
    stream = fs.createReadStream(null, { fd, autoClose: true });
  } catch {
    closeFdQuietly();
    sendJson(res, 500, { ok: false, error: "Unable to stream OTA APK" });
    return;
  }

  res.writeHead(200, {
    "Content-Type": "application/vnd.android.package-archive",
    "Content-Length": stat.size,
    "X-Apk-Sha256": manifest.sha256,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });

  res.on("close", () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.on("error", () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  stream.pipe(res);
}
