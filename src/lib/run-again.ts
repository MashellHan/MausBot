import { useCallback, useMemo } from "react";

import type { Message } from "@/state/store";
import type { useStoreDispatch } from "@/state/store-select";
import { peerLine } from "./peer-message";

export type RedoStep = { turnId: string; run: () => void };

/** The step Redo reruns: the latest step on the path, only while its own request is the newest user line, a peer's included,
 * as the server checks; a peer line after it would be lost by the rerun. */
export function redoTurn<Line extends Pick<Message, "id" | "role" | "kind" | "text" | "peerAsk" | "turnId" | "requestMessageId">>(messages: readonly Line[]): string | undefined {
  const step = messages.findLast((message) => message.kind === "digest");
  const ask = messages.findLast((message) => message.role === "user" && message.kind === "text");
  return step?.requestMessageId && ask && !peerLine(ask) && step.requestMessageId === ask.id ? step.turnId : undefined;
}

/** Running the person's latest request again: Regenerate with its same words, and Redo this step on the latest step while
 * its request is the latest, which puts that step's files back first (server/routes/put-back-files.ts redoStep). */
export function useRunAgain(messages: readonly Message[], lastUserMessage: Pick<Message, "id" | "text"> | undefined,
  bot: { id: string; threadId: string; busy?: boolean }, dispatch: ReturnType<typeof useStoreDispatch>): { regenerate: () => void; redo?: RedoStep } {
  const { id: botId, threadId, busy } = bot;
  const again = useCallback((redoTurnId?: string) => {
    if (!lastUserMessage?.text || busy || lastUserMessage.id.startsWith("optimistic-")) return;
    dispatch({ type: "editMessage", botId, threadId, messageId: lastUserMessage.id, text: lastUserMessage.text, ...(redoTurnId ? { redoTurnId } : {}) });
  }, [lastUserMessage, busy, botId, threadId, dispatch]);
  const turnId = useMemo(() => redoTurn(messages), [messages]);
  return useMemo(() => ({ regenerate: () => again(), redo: turnId ? { turnId, run: () => again(turnId) } : undefined }), [again, turnId]);
}
