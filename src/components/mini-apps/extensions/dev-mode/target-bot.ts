import type { MiniAppSummary } from "../../../../../shared/mini-apps";
import type { Bot } from "@/state/store";

export type DevModeBotCandidate = Pick<Bot, "id" | "name" | "hidden">;

/** Resolves the default target Bot for Mini App Dev Mode:
 * `responsibleBotId` -> first `publisherBotIds` -> active chat bot -> first visible bot. */
export function resolveDevModeTargetBot<T extends DevModeBotCandidate>(
  app: Pick<MiniAppSummary, "responsibleBotId" | "publisherBotIds"> | null | undefined,
  bots: readonly T[],
  activeBotId?: string | null,
): T | null {
  const visible = bots.filter((bot) => !bot.hidden);
  if (visible.length === 0) return null;
  if (app?.responsibleBotId) {
    const responsible = visible.find((bot) => bot.id === app.responsibleBotId);
    if (responsible) return responsible;
  }
  if (app?.publisherBotIds?.length) {
    for (const publisherId of app.publisherBotIds) {
      const publisher = visible.find((bot) => bot.id === publisherId);
      if (publisher) return publisher;
    }
  }
  if (activeBotId) {
    const active = visible.find((bot) => bot.id === activeBotId);
    if (active) return active;
  }
  return visible[0] ?? null;
}
