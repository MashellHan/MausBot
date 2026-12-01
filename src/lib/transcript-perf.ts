import type { CSSProperties } from "react";
import type { Message } from "@/state/store";

export const TRANSCRIPT_EAGER_TAIL_COUNT = 8;

export interface RowPaintDeferInput {
  index: number;
  total: number;
  messageId: string;
  focusedId?: string | null;
  editingId?: string | null;
  emergingId?: string | null;
  live?: boolean;
}

/**
 * Content-visibility deferral is disabled when `[overflow-anchor:none]` is active on the transcript scroller
 * because collapsing offscreen historical messages back to `contain-intrinsic-size` mid-scroll shifts `scrollTop`
 * on both desktop Chromium/Electron and mobile Safari/WebKit.
 */
export function shouldDeferRowPaint(_input: RowPaintDeferInput): boolean {
  return false;
}

export function estimateRowIntrinsicBlockSize(message: Pick<Message, "kind" | "text" | "attachments">): number {
  if (message.attachments && message.attachments.length > 0) return 220;
  const text = message.text ?? "";
  if (text.includes("```")) return 240;
  if (/^\s*\|.+\|\s*$/m.test(text)) return 260;
  if (text.length > 500) return 180;
  return 88;
}

export function transcriptRowPerfStyle(
  message: Pick<Message, "kind" | "text" | "attachments">,
  defer: boolean,
): CSSProperties | undefined {
  if (!defer) return undefined;
  return {
    containIntrinsicSize: `auto ${estimateRowIntrinsicBlockSize(message)}px`,
  };
}
