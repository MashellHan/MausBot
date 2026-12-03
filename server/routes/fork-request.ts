import { isSideId } from "../../shared/side-question.ts";

export function forkMessageId(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
    Object.keys(body).some((key) => key !== "messageId") ||
    typeof (body as { messageId?: unknown }).messageId !== "string") return null;
  return (body as { messageId: string }).messageId;
}

/** `side`: a /btw side conversation to keep, forked at its anchor with its turns after it. Bot conversations only. */
export function parseBotForkRequest(body: unknown): { messageId?: string; side?: string } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length === 1 && "messageId" in body && typeof body.messageId === "string") return { messageId: body.messageId };
  if (keys.length === 1 && "side" in body && isSideId(body.side)) return { side: body.side };
  return null;
}
