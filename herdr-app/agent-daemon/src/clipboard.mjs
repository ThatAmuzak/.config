import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { resolveLocalMediaFile } from "./media.mjs";

const execFileAsync = promisify(execFile);

const IMAGE_MIME_BY_EXT = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
});

const VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".flac"]);
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;

function classifyFileKind(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if (IMAGE_MIME_BY_EXT[ext]) return { kind: "image", mimeType: IMAGE_MIME_BY_EXT[ext] };
  if (VIDEO_EXTS.has(ext)) return { kind: "video", mimeType: `video/${ext.slice(1)}` };
  if (AUDIO_EXTS.has(ext)) return { kind: "audio", mimeType: `audio/${ext.slice(1)}` };
  if (ext === ".pdf") return { kind: "pdf", mimeType: "application/pdf" };
  return { kind: "file", mimeType: "application/octet-stream" };
}

async function maybeGenerateVideoThumb(videoPath, cacheDir) {
  if (!cacheDir || !videoPath) return null;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const hash = crypto.createHash("sha1").update(videoPath).digest("hex").slice(0, 12);
    const thumbPath = path.join(cacheDir, `vthumb-${hash}.jpg`);
    if (fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0) {
      return thumbPath;
    }
    await execFileAsync(
      "ffmpeg",
      ["-y", "-loglevel", "error", "-ss", "00:00:00.5", "-i", videoPath, "-frames:v", "1", "-vf", "scale=320:-1", thumbPath],
      { timeout: 3500, windowsHide: true }
    );
    if (fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0) {
      return thumbPath;
    }
  } catch {
    // ffmpeg unavailable or unreadable video; gracefully fall back to icon card.
  }
  return null;
}

export async function describeAttachmentFile(filePath, { cacheDir = "", appHome = "" } = {}) {
  const cleaned = typeof filePath === "string" ? filePath.trim() : "";
  if (!cleaned) return null;
  let stat;
  try {
    stat = fs.statSync(cleaned);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  const { kind, mimeType } = classifyFileKind(cleaned);
  const name = path.basename(cleaned);
  let previewPath = null;
  let mediaUrl = null;
  let width = null;
  let height = null;

  if (kind === "image" || kind === "video" || kind === "audio") {
    const resolved = resolveLocalMediaFile({
      filePath: cleaned,
      cacheDir,
      appHome,
    });
    if (resolved?.previewPath) previewPath = resolved.previewPath;
    if (resolved?.mediaUrl) mediaUrl = resolved.mediaUrl;
    if (resolved?.width) width = resolved.width;
    if (resolved?.height) height = resolved.height;
  }
  if (kind === "image" && !previewPath) {
    previewPath = cleaned;
  }
  if (kind === "video" && !previewPath && cacheDir) {
    previewPath = await maybeGenerateVideoThumb(cleaned, cacheDir);
  }

  return {
    kind,
    path: cleaned,
    previewPath: previewPath || null,
    mediaUrl,
    mimeType,
    name,
    sizeBytes: stat.size,
    width,
    height,
  };
}

/**
 * Inspect Windows clipboard for images (Snipping Tool / browser copy) or file drop lists
 * (Explorer copy of images, videos, audio, PDFs, or arbitrary files).
 */
export async function readClipboardAttachments({ cacheDir = "", appHome = "" } = {}) {
  if (process.platform !== "win32") {
    return { kind: "empty", items: [] };
  }

  const targetDir = cacheDir || path.join(process.env.TEMP || "C:\\tmp", "herdr-clipboard");
  fs.mkdirSync(targetDir, { recursive: true });
  const outImg = path.join(targetDir, `clip-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.png`);

  // Use Windows PowerShell 5.1 with -STA because System.Windows.Forms.Clipboard requires STA.
  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$outImg = $env:HERDR_CLIP_OUT
if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
  $list = [System.Windows.Forms.Clipboard]::GetFileDropList()
  $arr = @()
  foreach ($f in $list) { $arr += [string]$f }
  @{ kind = "files"; files = $arr } | ConvertTo-Json -Compress
  exit 0
}
if ([System.Windows.Forms.Clipboard]::ContainsImage()) {
  $img = [System.Windows.Forms.Clipboard]::GetImage()
  if ($null -ne $img) {
    $img.Save($outImg, [System.Drawing.Imaging.ImageFormat]::Png)
    $img.Dispose()
    @{ kind = "image"; path = $outImg } | ConvertTo-Json -Compress
    exit 0
  }
}
if ([System.Windows.Forms.Clipboard]::ContainsText()) {
  $txt = [System.Windows.Forms.Clipboard]::GetText()
  @{ kind = "text"; text = $txt } | ConvertTo-Json -Compress
  exit 0
}
@{ kind = "empty" } | ConvertTo-Json -Compress
`;

  let stdout = "";
  try {
    const res = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", psScript],
      {
        timeout: 6000,
        windowsHide: true,
        env: { ...process.env, HERDR_CLIP_OUT: outImg },
        maxBuffer: 4 * 1024 * 1024,
      }
    );
    stdout = String(res.stdout || "").trim();
  } catch (err) {
    return { kind: "error", error: err?.message || "Clipboard read failed", items: [] };
  }

  if (!stdout) return { kind: "empty", items: [] };

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { kind: "empty", items: [] };
  }

  if (parsed.kind === "text") {
    return { kind: "text", text: String(parsed.text || ""), items: [] };
  }

  if (parsed.kind === "image" && typeof parsed.path === "string" && fs.existsSync(parsed.path)) {
    const item = await describeAttachmentFile(parsed.path, { cacheDir: targetDir, appHome });
    return { kind: "attachments", items: item ? [item] : [] };
  }

  if (parsed.kind === "files") {
    const rawFiles = Array.isArray(parsed.files)
      ? parsed.files
      : typeof parsed.files === "string"
        ? [parsed.files]
        : [];
    const items = [];
    for (const f of rawFiles.slice(0, 16)) {
      const desc = await describeAttachmentFile(f, { cacheDir: targetDir, appHome });
      if (desc) items.push(desc);
    }
    return { kind: items.length > 0 ? "attachments" : "empty", items };
  }

  return { kind: "empty", items: [] };
}

/**
 * Expand composer attachments into native `images` (base64 for vision models) and
 * structured `[Attached <kind>: <path>]` suffixes for non-image files.
 */
export function expandAttachmentsForPrompt(text, images = [], attachments = []) {
  const outImages = Array.isArray(images) ? [...images] : [];
  const fileNotes = [];

  if (Array.isArray(attachments)) {
    for (const att of attachments) {
      if (!att || typeof att.path !== "string" || !att.path.trim()) continue;
      const filePath = att.path.trim();
      const { kind, mimeType } = classifyFileKind(filePath);
      const effectiveKind = att.kind || kind;
      const effectiveMime = att.mimeType || mimeType;

      if (effectiveKind === "image") {
        try {
          const stat = fs.statSync(filePath);
          if (stat.isFile() && stat.size > 0 && stat.size <= MAX_INLINE_IMAGE_BYTES) {
            const data = fs.readFileSync(filePath).toString("base64");
            outImages.push({ type: "image", data, mimeType: effectiveMime });
            continue;
          }
        } catch {
          // Fall through to path reference if file vanished or unreadable.
        }
      }

      fileNotes.push(`[Attached ${effectiveKind}: ${filePath}]`);
    }
  }

  const baseText = String(text ?? "");
  let finalText = baseText;
  if (fileNotes.length > 0) {
    finalText = baseText.trim().length > 0
      ? `${baseText}\n\n${fileNotes.join("\n")}`
      : fileNotes.join("\n");
  }

  return { text: finalText, images: outImages };
}
