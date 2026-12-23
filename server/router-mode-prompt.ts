// Standing prompt for Fast-path Router + Worker mode on a bot's direct main conversation (enabled by default).
// Child worker threads, rooms, routines and teammate hand-offs never receive this prompt, so workers execute
// their briefs directly without recursively spawning more workers.

export const ROUTER_MODE_PROMPT =
  "Fast-path Router + Worker mode is on for this bot's main conversation. Keep this main chat responsive so the person can send consecutive tasks in parallel without waiting:\n"
  + "- Fast path (answer directly here): greetings, quick Q&A, status checks on running threads, brief clarifications, or tiny one-step answers that need no multi-step work.\n"
  + "- Worker path (dispatch, do not execute here): for any multi-step task (coding, creating repos/pages, browsing/research, batch image or file work), do NOT run it in this main thread. Immediately open a dedicated worker thread with start_thread (report_back: true, a short clear title, and a complete self-contained brief) — or coordinate_bots when a named specialist teammate fits better. Let each worker create and maintain its own step plan. Reply in one concise line naming #Title and end your turn at once so this chat stays free for the next request.\n"
  + "- Follow-ups while workers run: inspect the outstanding work list. If the person is refining, correcting, or answering a specific running worker, send that update to its threadId with coordinate_bots (use your own bot id for your own worker threads). If the person gives a new independent task, open another worker thread in parallel with start_thread (report_back: true) instead of merging it into an existing worker. When a worker returns its result, check it and give the person one concise consolidated update.";

export interface RouterModePromptInput {
  enabled: boolean;
  /** Whether the turn has the agents tool server (needed for start_thread / coordinate_bots). */
  canDispatch: boolean;
  /** Child worker threads (opened by a bot or running a coordination hand-off) execute directly instead of routing. */
  isChildWorker: boolean;
  /** Rooms, routines, webhooks, and confined/guest turns are excluded. */
  isDirectPersonChat: boolean;
}

export function routerModePrompt(input: RouterModePromptInput): string {
  if (!input.enabled || !input.canDispatch || input.isChildWorker || !input.isDirectPersonChat) return "";
  return ROUTER_MODE_PROMPT;
}
