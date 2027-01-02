import {
  extractMediaForToolRead,
  extractMediaFromContent,
  mergeMediaLists,
} from "../media.mjs";
import {
  normalizeWindowsDrivePath,
  recordField,
  stringField,
} from "./process-utils.mjs";

export { normalizeWindowsDrivePath as normalizeAcpPath };

export function extractChunkText(content) {
  if (typeof content === "string") return content;
  const rec = recordField(content);
  return typeof rec.text === "string" ? rec.text : "";
}

export function extractToolArgs(update) {
  if (stringField(update.name) === "call_mcp_tool") {
    const wrapped = recordField(update.rawInput).Arguments;
    if (wrapped && typeof wrapped === "object" && !Array.isArray(wrapped)) {
      return wrapped;
    }
  }
  if (update.args && typeof update.args === "object" && !Array.isArray(update.args)) {
    return update.args;
  }
  const rawInput = recordField(update.rawInput);
  if (
    rawInput.arguments &&
    typeof rawInput.arguments === "object" &&
    !Array.isArray(rawInput.arguments)
  ) {
    return rawInput.arguments;
  }
  return rawInput;
}

export function extractDiffs(content) {
  if (!Array.isArray(content)) return [];
  const diffs = [];
  for (const entry of content) {
    const rec = recordField(entry);
    if (rec.type !== "diff") continue;
    const diffPath = normalizeWindowsDrivePath(rec.path);
    const newText = typeof rec.newText === "string" ? rec.newText : undefined;
    if (!diffPath || newText === undefined) continue;
    const diff = { path: diffPath, newText };
    if (typeof rec.oldText === "string") diff.oldText = rec.oldText;
    diffs.push(diff);
  }
  return diffs;
}

export function extractContentText(content) {
  if (!Array.isArray(content)) return undefined;
  const parts = [];
  for (const entry of content) {
    const rec = recordField(entry);
    if (rec.type === "diff") continue;
    const inner = recordField(rec.content ?? rec);
    if (typeof inner.text === "string" && inner.text.length > 0) {
      parts.push(inner.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export function extractRawOutputText(rawOutput) {
  if (typeof rawOutput === "string" && rawOutput.length > 0) return rawOutput;
  const rec = recordField(rawOutput);
  return stringField(rec.output) ?? stringField(rec.text);
}

export function extractExitCode(rawOutput) {
  const rec = recordField(rawOutput);
  const code = rec.exit_code ?? rec.exitCode;
  return typeof code === "number" && Number.isInteger(code) ? code : null;
}

export function extractFilePath(update, args, diffs) {
  if (Array.isArray(update.locations) && update.locations.length > 0) {
    const locPath = normalizeWindowsDrivePath(recordField(update.locations[0]).path);
    if (locPath) return locPath;
  }
  const argObj = recordField(args);
  for (const key of ["path", "Path", "filePath", "file_path", "TargetFile", "file"]) {
    const candidate = normalizeWindowsDrivePath(argObj[key]);
    if (candidate) return candidate;
  }
  if (Array.isArray(diffs) && diffs.length > 0 && diffs[0].path) {
    return diffs[0].path;
  }
  return null;
}

export function normalizeAcpCommand(cmd) {
  const rec = recordField(cmd);
  const name = stringField(rec.name);
  if (!name) return null;
  return {
    name,
    description: typeof rec.description === "string" ? rec.description : "",
    source: "native",
    scope: null,
    path: null,
  };
}

export function buildPermissionMessage(toolCall) {
  const tc = recordField(toolCall);
  const parts = [];
  if (typeof tc.kind === "string" && tc.kind) parts.push(`Kind: ${tc.kind}`);
  const filePath = extractFilePath(tc, tc.rawInput, []);
  if (filePath) parts.push(`Path: ${filePath}`);
  if (tc.rawInput && typeof tc.rawInput === "object") {
    const cmd = tc.rawInput.CommandLine ?? tc.rawInput.command;
    if (typeof cmd === "string" && cmd.trim()) {
      parts.push(`Command: ${cmd.trim()}`);
    }
  }
  return parts.join("\n");
}

export function buildPermissionResponse(options, payload) {
  if (payload.cancelled === true || payload.action === "cancel") {
    return { outcome: { outcome: "cancelled" } };
  }
  if (typeof payload.optionId === "string" && payload.optionId.length > 0) {
    if (!options.some((o) => o.optionId === payload.optionId)) {
      throw new Error(`Invalid permission optionId: ${payload.optionId}`);
    }
    return { outcome: { outcome: "selected", optionId: payload.optionId } };
  }
  if (typeof payload.value === "string" && payload.value.length > 0) {
    const match = options.find((o) => o.optionId === payload.value || o.name === payload.value);
    if (match && match.optionId) {
      return { outcome: { outcome: "selected", optionId: match.optionId } };
    }
    throw new Error(`Invalid permission option: ${payload.value}`);
  }
  const decision =
    typeof payload.confirmed === "boolean"
      ? payload.confirmed
      : typeof payload.allow === "boolean"
        ? payload.allow
        : null;
  if (decision !== null) {
    const prefix = decision ? "allow" : "reject";
    const match = options.find((o) => typeof o.kind === "string" && o.kind.startsWith(prefix));
    if (match && match.optionId) {
      return { outcome: { outcome: "selected", optionId: match.optionId } };
    }
    return { outcome: { outcome: "cancelled" } };
  }
  return { outcome: { outcome: "cancelled" } };
}

export function buildElicitationResponse(payload) {
  if (
    payload.action !== undefined &&
    payload.action !== "accept" &&
    payload.action !== "decline" &&
    payload.action !== "cancel"
  ) {
    throw new Error(`Invalid elicitation action: ${String(payload.action)}`);
  }
  if (payload.cancelled === true || payload.action === "cancel") {
    return { action: "cancel" };
  }
  if (payload.action === "decline" || payload.confirmed === false) {
    return { action: "decline" };
  }
  let content;
  if (payload.content !== undefined) {
    if (!payload.content || typeof payload.content !== "object" || Array.isArray(payload.content)) {
      throw new Error("Elicitation content must be a plain object");
    }
    content = payload.content;
  } else if (payload.value !== undefined) {
    content = { value: payload.value };
  } else {
    content = {};
  }
  return { action: "accept", content };
}

export function mapStopReason(stopReason) {
  switch (stopReason) {
    case "end_turn":
      return { aborted: false, error: null };
    case "cancelled":
      return { aborted: true, error: null };
    case "max_tokens":
      return { aborted: false, error: "Response hit the token cap" };
    case "refusal":
      return { aborted: false, error: "Model refused the request" };
    case "max_turn_requests":
      return { aborted: false, error: "Turn exceeded the request limit" };
    default:
      return { aborted: false, error: null };
  }
}

export function buildPromptBlocks(text, images = []) {
  const blocks = [];
  if (typeof text === "string" && text.length > 0) {
    blocks.push({ type: "text", text });
  }
  if (Array.isArray(images)) {
    for (const img of images) {
      if (img && typeof img.data === "string" && typeof img.mimeType === "string") {
        blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
      }
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "" });
  }
  return blocks;
}

export function extractContentMedia(content, mediaCtx = {}) {
  if (!content) return [];
  return extractMediaFromContent(content, mediaCtx);
}

export function createReplayCollector(
  mediaCtx = {},
  { extractToolName, suppressApprovedEcho = false } = {}
) {
  const resolveToolName =
    typeof extractToolName === "function"
      ? extractToolName
      : (u, fallback = null) => stringField(u.name) ?? fallback ?? stringField(u.kind) ?? "tool";
  const items = [];
  const toolsById = new Map();
  let currentAssistant = null;
  let currentStepId = null;

  const flushAssistant = () => {
    if (!currentAssistant) return;
    currentAssistant.done = true;
    currentAssistant.thinking = currentAssistant.blocks
      .filter((b) => b.type === "thinking")
      .map((b) => b.text)
      .join("\n");
    currentAssistant.text = currentAssistant.blocks
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    currentAssistant = null;
    currentStepId = null;
  };

  const ensureAssistant = (stepId, blockType) => {
    if (!currentAssistant || (stepId && currentStepId && stepId !== currentStepId)) {
      flushAssistant();
      currentAssistant = {
        id: `hist-asst-${items.length}`,
        role: "assistant",
        blocks: [{ type: blockType, text: "" }],
        text: "",
        thinking: "",
        done: true,
        stopReason: null,
        ts: Date.now(),
      };
      currentStepId = stepId || null;
      items.push(currentAssistant);
    }
    const blocks = currentAssistant.blocks;
    const last = blocks[blocks.length - 1];
    if (!last || last.type !== blockType) {
      blocks.push({ type: blockType, text: "" });
    }
    return blocks[blocks.length - 1];
  };

  return {
    push(update) {
      const u = recordField(update);
      const kind = u.sessionUpdate;
      if (kind === "user_message_chunk") {
        flushAssistant();
        const text = extractChunkText(u.content);
        const media = extractContentMedia(u.content, mediaCtx);
        const prev = items[items.length - 1];
        if (prev && prev.role === "user" && prev.replay) {
          prev.text += text;
          if (media.length > 0) prev.media = mergeMediaLists(prev.media, media);
        } else {
          const userItem = {
            id: `hist-user-${items.length}`,
            role: "user",
            text,
            replay: true,
            ts: Date.now(),
          };
          if (media.length > 0) userItem.media = media;
          items.push(userItem);
        }
        return;
      }
      if (kind === "agent_message_chunk") {
        const delta = extractChunkText(u.content);
        const media = extractContentMedia(u.content, mediaCtx);
        if (!delta && media.length === 0) return;
        if (delta) {
          const block = ensureAssistant(stringField(u.messageId), "text");
          block.text += delta;
        }
        if (media.length > 0) {
          if (!currentAssistant) {
            ensureAssistant(stringField(u.messageId), "text");
            currentAssistant.blocks = currentAssistant.blocks.filter(
              (b) => b.type !== "text" || b.text
            );
          }
          for (const m of media) {
            currentAssistant.blocks.push({ type: m.kind, media: m });
          }
          currentAssistant.media = mergeMediaLists(currentAssistant.media, media);
        }
        return;
      }
      if (kind === "agent_thought_chunk") {
        const delta = extractChunkText(u.content);
        if (!delta) return;
        const block = ensureAssistant(stringField(u.messageId), "thinking");
        block.text += delta;
        return;
      }
      if (kind === "tool_call") {
        flushAssistant();
        const toolCallId = stringField(u.toolCallId);
        if (!toolCallId) return;
        const toolName = resolveToolName(u);
        const args = extractToolArgs(u);
        const diffs = extractDiffs(u.content);
        const filePath = extractFilePath(u, args, diffs);
        const isError = u.status === "failed";
        const media = mergeMediaLists(
          extractContentMedia(u.content, mediaCtx),
          extractMediaForToolRead({ toolName, filePath, args, isError, mediaCtx })
        );
        const item = {
          id: toolCallId,
          role: "tool",
          toolCallId,
          toolName,
          args,
          status: u.status === "completed" ? "done" : isError ? "error" : "running",
          output: extractContentText(u.content) ?? extractRawOutputText(u.rawOutput) ?? "",
          diffs,
          isError,
          exitCode: extractExitCode(u.rawOutput),
          durationMs: null,
          filePath,
          ts: Date.now(),
        };
        if (media.length > 0) item.media = media;
        toolsById.set(toolCallId, item);
        items.push(item);
        return;
      }
      if (kind === "tool_call_update") {
        const toolCallId = stringField(u.toolCallId);
        if (!toolCallId) return;
        let item = toolsById.get(toolCallId);
        if (!item) {
          const args = extractToolArgs(u);
          const diffs = extractDiffs(u.content);
          item = {
            id: toolCallId,
            role: "tool",
            toolCallId,
            toolName: resolveToolName(u),
            args,
            status: "running",
            output: "",
            diffs,
            isError: false,
            exitCode: null,
            durationMs: null,
            filePath: extractFilePath(u, args, diffs),
            ts: Date.now(),
          };
          toolsById.set(toolCallId, item);
          items.push(item);
        }
        const extractedArgs = extractToolArgs(u);
        if (Object.keys(extractedArgs).length > 0) {
          item.args = extractedArgs;
        }
        const nextName = resolveToolName(u, item.toolName);
        if (nextName) item.toolName = nextName;
        const diffs = extractDiffs(u.content);
        if (diffs.length > 0) item.diffs = diffs;
        const nextPath = extractFilePath(u, item.args, item.diffs);
        if (nextPath) item.filePath = nextPath;
        const isUpdateError = u.status === "failed";
        const contentMedia = extractContentMedia(u.content, mediaCtx);
        const readMedia = extractMediaForToolRead({
          toolName: item.toolName,
          filePath: item.filePath,
          args: item.args,
          isError: isUpdateError,
          mediaCtx,
        });
        const mergedMedia = mergeMediaLists(item.media, mergeMediaLists(contentMedia, readMedia));
        if (mergedMedia.length > 0) item.media = mergedMedia;
        const output = extractContentText(u.content) ?? extractRawOutputText(u.rawOutput);
        if (output !== undefined) item.output = output;
        const exitCode = extractExitCode(u.rawOutput);
        if (exitCode !== null) item.exitCode = exitCode;
        if (u.status === "completed") {
          item.status = "done";
          item.isError = false;
        } else if (u.status === "failed") {
          if (suppressApprovedEcho) {
            const rawText = extractRawOutputText(u.rawOutput);
            if (rawText && rawText.includes("approved but never executed")) return;
          }
          item.status = "error";
          item.isError = true;
        }
      }
    },
    finish() {
      flushAssistant();
      return items.map((it) => {
        if (it.replay) {
          const { replay: _replay, ...clean } = it;
          return clean;
        }
        return it;
      });
    },
  };
}
