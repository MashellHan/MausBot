import { olderPageSize } from "./message-history";
import type { Action, AppState, Message } from "./store";

type OlderPage = { messages: Message[]; hasMore?: boolean };

export function createOlderMessagesLoader(
  state: () => AppState,
  dispatch: (action: Action) => void,
  selectionRevision: () => number,
  loadPage: (threadId: string, before: string, limit: number) => Promise<OlderPage>,
  showError: (error: unknown) => void,
) {
  const inFlight = new Map<string, object>();
  return (action: Extract<Action, { type: "loadOlderMessages" }>) => {
    const { threadId } = action;
    if (inFlight.has(threadId)) return;
    const request = {};
    inFlight.set(threadId, request);
    const current = state();
    const owner = [...current.bots, ...current.groups].find((candidate) => candidate.threadId === threadId);
    const before = owner?.messages[0]?.id;
    const generation = current.transcriptGeneration[threadId] ?? 0;
    const selection = selectionRevision();
    if (!owner || !before) {
      inFlight.delete(threadId);
      dispatch({ type: "olderMessages", threadId, generation, messages: [], hasMore: false });
      return;
    }
    void loadPage(threadId, before, olderPageSize(owner))
      .then((page) => dispatch({ type: "olderMessages", threadId, generation, before,
        messages: page.messages ?? [], hasMore: Boolean(page.hasMore) }))
      .catch((error) => {
        const report = inFlight.get(threadId) === request && selectionRevision() === selection
          && (state().transcriptGeneration[threadId] ?? 0) === generation;
        dispatch({ type: "olderMessages", threadId, generation, before, messages: [], hasMore: true });
        if (report) {
          action.onError?.(error instanceof Error ? error : new Error(String(error)));
          showError(error);
        }
      })
      .finally(() => {
        if (inFlight.get(threadId) === request) inFlight.delete(threadId);
      });
  };
}
