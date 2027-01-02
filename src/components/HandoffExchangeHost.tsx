import { createContext, useCallback, useMemo, useState, type ReactNode } from "react";
import type { ConversationSpeaker } from "@/lib/handoff-conversation";
import type { Bot } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { lazyScreen } from "./lazy-screen-factory";

type Named = ConversationSpeaker & { botId: string };

export interface HandoffExchange {
  asker: Named;
  helper: Named;
  /** The helper's work thread the hand-off went to. */
  threadId: string;
}

/** Opens a hand-off's exchange in place of the chat it is in. Null where no chat column hosts one (a room, the side
 * panel): a hand-off line there opens the helper's thread instead. */
export const OpenExchangeContext = createContext<{ askerId: string; threadId: string; open: (exchange: HandoffExchange) => void } | null>(null);

const LazyHandoffExchangeView = lazyScreen(
  "HandoffExchangeView",
  async () => (await import("./HandoffExchange")).HandoffExchangeView,
);

/** The main chat column: the chat, or a hand-off's exchange in its place. Back mounts the chat again, which opens
 * where the person was reading. */
export function HandoffExchangeHost({ bot, children }: { bot: Bot; children: ReactNode }) {
  const chat = `${bot.id}:${bot.threadId}`;
  const [open, setOpen] = useState<{ chat: string; exchange: HandoffExchange } | null>(null);
  const openExchange = useCallback((exchange: HandoffExchange) => setOpen({ chat, exchange }), [chat]);
  const context = useMemo(() => ({ askerId: bot.id, threadId: bot.threadId, open: openExchange }), [bot.id, bot.threadId, openExchange]);
  const exchange = open?.chat === chat ? open.exchange : null;
  const visible = useStoreSelector((state) => Boolean(exchange && state.bots.some((helper) => helper.id === exchange.helper.botId &&
    helper.tasks?.some((task) => task.threadId === exchange.threadId))));
  if (open && !visible) setOpen(null);
  if (exchange && visible) return <LazyHandoffExchangeView key={exchange.threadId} exchange={exchange} onBack={() => setOpen(null)} />;
  return <OpenExchangeContext value={context}>{children}</OpenExchangeContext>;
}
