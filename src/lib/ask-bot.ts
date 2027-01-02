import type { Action } from "@/state/store";

/** Sends `text` as the person's own message in this bot's conversation, visible and editable like any other. */
export function askBot(dispatch: (action: Action) => void, botId: string, threadId: string | undefined, text: string): void {
  dispatch({ type: "select", id: botId });
  dispatch({ type: "send", botId, text, ...(threadId ? { threadId } : {}) });
}
