// Extracts text, reasoning, and images from ACP streaming chunks, non-chunk turn-end updates,
// and final session/prompt results, then routes them through the shared thought-tag and filter
// pipeline without duplicating content already delivered by streaming chunks.
import { isInternalWaitMarker } from "../../../shared/system-message-guard.ts";
import type { AcpDriverHooks } from "./driver-hooks.ts";
import { receiveText, trackAssistantImage, trackThoughtAfterTool, type AcpTurn } from "./turn-state.ts";

export interface ExtractedTurnOutput {
  text: string;
  reasoning: string;
  images: string[];
}

const MAX_EXTRACT_DEPTH = 4;
const REASONING_BLOCK_TYPES = new Set(["thinking", "reasoning", "thought", "reasoning_text"]);
const TEXT_BLOCK_TYPES = new Set(["text", "output_text", "assistant_text"]);
const IMAGE_BLOCK_TYPES = new Set(["image", "image_url"]);
const ASSISTANT_ROLES = new Set(["assistant", "model", "bot"]);

function emptyOutput(): ExtractedTurnOutput {
  return { text: "", reasoning: "", images: [] };
}

function appendOutput(target: ExtractedTurnOutput, source: ExtractedTurnOutput): void {
  if (source.text) target.text += source.text;
  if (source.reasoning) target.reasoning += source.reasoning;
  if (source.images.length) target.images.push(...source.images);
}

function extractValue(value: unknown, defaultKind: "text" | "reasoning", depth: number): ExtractedTurnOutput {
  const out = emptyOutput();
  if (depth > MAX_EXTRACT_DEPTH || value === null || value === undefined) return out;
  if (typeof value === "string") {
    if (defaultKind === "reasoning") out.reasoning = value;
    else out.text = value;
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) appendOutput(out, extractValue(item, defaultKind, depth + 1));
    return out;
  }
  if (typeof value !== "object") return out;

  const obj = value as Record<string, unknown>;
  if (typeof obj.role === "string" && !ASSISTANT_ROLES.has(obj.role.toLowerCase())) return out;

  const blockType = typeof obj.type === "string" ? obj.type.toLowerCase() : "";
  if (blockType) {
    if (IMAGE_BLOCK_TYPES.has(blockType)) {
      if (typeof obj.data === "string" && obj.data) out.images.push(obj.data);
      return out;
    }
    if (REASONING_BLOCK_TYPES.has(blockType)) {
      const candidate = obj.text ?? obj.thinking ?? obj.reasoning ?? obj.thought ?? obj.content;
      appendOutput(out, extractValue(candidate, "reasoning", depth + 1));
      return out;
    }
    if (TEXT_BLOCK_TYPES.has(blockType)) {
      const candidate = obj.text ?? obj.content;
      appendOutput(out, extractValue(candidate, defaultKind, depth + 1));
      return out;
    }
    // Explicit non-text block (tool_use, tool_call, tool_result, resource, etc.): ignore.
    return out;
  }

  for (const key of ["reasoning", "thought", "thinking"] as const) {
    if (obj[key] !== undefined && !out.reasoning) {
      appendOutput(out, extractValue(obj[key], "reasoning", depth + 1));
    }
  }

  // Prefer structured containers over flat aliases so duplicated fields on the same object do not emit twice.
  for (const key of ["content", "parts", "message", "output", "text"] as const) {
    if (obj[key] === undefined) continue;
    const candidate = extractValue(obj[key], defaultKind, depth + 1);
    if (candidate.reasoning && !out.reasoning) out.reasoning = candidate.reasoning;
    if (candidate.text && !out.text) out.text = candidate.text;
    if (candidate.images.length && !out.images.length) out.images.push(...candidate.images);
    if (out.text && (defaultKind === "text" || out.reasoning)) break;
  }
  return out;
}

/** Extracts visible text, reasoning, and images from an ACP `session/update` payload. */
export function extractUpdateOutput(
  update: Record<string, unknown> | null | undefined,
  defaultKind: "text" | "reasoning",
): ExtractedTurnOutput {
  if (!update || typeof update !== "object") return emptyOutput();
  if (update.content !== undefined) return extractValue(update.content, defaultKind, 0);
  return extractValue(update, defaultKind, 0);
}

/** Extracts visible text, reasoning, and images carried on a terminal `session/prompt` result. */
export function extractPromptResultOutput(result: unknown): ExtractedTurnOutput {
  if (!result || typeof result !== "object") return emptyOutput();
  return extractValue(result, "text", 0);
}

/** Returns true when buffered assistant text should be streamed as visible `assistant_text` deltas. */
export function isVisibleAssistantDelta(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    !trimmed.startsWith("<SYSTEM_MESSAGE") &&
    !trimmed.startsWith("The following is a <SYSTEM_MESSAGE") &&
    !trimmed.startsWith("<SYSTEM_NOTIFICATION") &&
    !isInternalWaitMarker(trimmed)
  );
}

/** Appends an assistant text fragment via `receiveText` and emits a visible `content.delta` when not suppressed. */
export function deliverAssistantDelta(
  state: AcpTurn["state"],
  delta: string,
  replyFailure: AcpDriverHooks["replyFailure"],
  emitDelta: (delta: string) => void,
): void {
  if (!delta) return;
  const heldChunk = state.failedChunk?.chunk;
  receiveText(state, delta, replyFailure);
  if (!state.failedChunk && isVisibleAssistantDelta(state.text)) {
    emitDelta(heldChunk ? heldChunk + delta : delta);
  }
}

export function hasSegmentText(current: AcpTurn): boolean {
  return (
    current.state.segmentStreamedText === true ||
    current.state.text.length > 0 ||
    Boolean(current.thoughtStream?.peekFlush().assistant)
  );
}

export function hasSegmentReasoning(current: AcpTurn): boolean {
  return (
    current.state.segmentStreamedReasoning === true ||
    Boolean(current.thoughtStream?.peekFlush().reasoning)
  );
}

export interface IngestTurnOutputOptions {
  nonChunk: boolean;
  replyFailure?: AcpDriverHooks["replyFailure"];
  emitReasoning: (delta: string) => void;
  emitAssistant: (delta: string) => void;
  emitImage?: (data: string) => void;
}

/** Routes extracted text, reasoning, and images through `thoughtStream` and delta emission while preventing
 *  non-chunk updates or prompt results from duplicating content already delivered in the current segment. */
export function ingestTurnOutput(
  current: AcpTurn,
  output: ExtractedTurnOutput,
  options: IngestTurnOutputOptions,
): void {
  const { state } = current;
  const pushReasoning = (delta: string) => {
    if (!delta) return;
    if (options.nonChunk && hasSegmentReasoning(current)) return;
    state.segmentStreamedReasoning = true;
    trackThoughtAfterTool(state);
    options.emitReasoning(delta);
  };

  if (output.reasoning) pushReasoning(output.reasoning);

  for (const data of output.images) {
    if (options.nonChunk && state.segmentStreamedImage) continue;
    if (state.failedChunk) {
      state.text += state.failedChunk.chunk;
      state.failedChunk = null;
    }
    current.flushAssistantText();
    trackAssistantImage(state);
    state.segmentStreamedImage = true;
    options.emitImage?.(data);
  }

  if (!output.text) return;
  if (options.nonChunk) {
    if (hasSegmentText(current)) return;
    if (state.lastFlushedText && output.text.trim() === state.lastFlushedText.trim()) return;
    // Close any unclosed <thought> block from earlier chunks so turn-end reply text is not swallowed as reasoning.
    if (current.thoughtStream) {
      const pending = current.thoughtStream.flush();
      if (pending.reasoning) {
        state.segmentStreamedReasoning = true;
        trackThoughtAfterTool(state);
        options.emitReasoning(pending.reasoning);
      }
      current.thoughtStream.resetForNextMessage();
    }
  }

  const split = current.thoughtStream?.push(output.text) ?? { assistant: output.text, reasoning: "" };
  if (split.reasoning) pushReasoning(split.reasoning);
  if (split.assistant) {
    state.segmentStreamedText = true;
    deliverAssistantDelta(state, split.assistant, options.replyFailure, options.emitAssistant);
  }
}
