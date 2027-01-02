import { use } from "react";
import { ChevronRight, MessagesSquare } from "lucide-react";
import { openThread, type Message } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { useShowThreads } from "@/lib/thread-preferences";
import { t } from "@/lib/i18n";
import { activityText } from "@/lib/activity-text";
import { cn } from "@/lib/cn";
import { BotAvatar } from "./Avatar";
import { OpenExchangeContext } from "./HandoffExchangeHost";
import { HandoffReply } from "./HandoffReply";
import { HandoffStatusChip } from "./HandoffStatusChip";

const HINT_BUTTON = "group/hint inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md px-1 py-0.5 text-[12px] leading-5 text-ink-tertiary transition-colors motion-reduce:transition-none hover:bg-ink/[0.04] hover:text-ink-secondary focus-visible:outline-2 focus-visible:outline-focus";

export function ThreadChip({ message, threadId }: { message: Message; threadId?: string }) {
  const store = useStoreRef();
  const showThreads = useShowThreads();
  const openExchange = use(OpenExchangeContext);
  const ref = message.threadRef;
  const tool = message.tool;
  const askedById = message.askedBy?.botId;
  const { bot, pictured } = useStoreSelector((state) => {
    const target = ref ? state.bots.find((candidate) => candidate.id === ref.botId) : undefined;
    return { bot: target, pictured: askedById ? state.bots.find((candidate) => candidate.id === askedById) : target };
  }, sameFields);
  if (!ref || !tool) return null;
  const direct = message.sentDirectly;
  const label = !direct ? activityText(tool, tool.name)
    : direct.room ? t("chat.sentDirectlyNotInRoom", { name: direct.name, room: direct.room }) : t("chat.sentDirectly", { name: direct.name });
  const asker = message.from;
  // The helper's main chat is its talk with the person, not with the asker: that still opens there.
  const workThread = bot && ref.threadId !== (bot.mainThreadId ?? bot.threadId) && (bot.tasks ?? []).some((task) => task.threadId === ref.threadId);
  const exchange = openExchange && threadId === openExchange.threadId && !direct && tool.ok === true &&
    asker && asker.botId === openExchange.askerId && bot && asker.botId !== bot.id && workThread
    ? { asker, helper: { botId: bot.id, name: bot.name, color: bot.color }, threadId: ref.threadId }
    : null;
  const exchangeLabel = bot ? t("chat.handoffExchange.open", { name: bot.name }) : "";
  const chip = (
    <span className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-0.5">
    {exchange ? (
      <button
        type="button"
        data-thread-chip={ref.threadId}
        data-exchange-chip
        onClick={() => openExchange?.open(exchange)}
        aria-label={exchangeLabel}
        title={exchangeLabel}
        className={cn(HINT_BUTTON, tool.ok === false && "text-danger hover:text-danger")}
      >
        {bot && <BotAvatar bot={bot} state="happy" size={14} animated={false} />}
        <span dir="auto" className="max-w-[240px] truncate">{exchange.helper.name}</span>
        <ChevronRight size={12} aria-hidden="true" className="shrink-0 opacity-60 transition-opacity motion-reduce:transition-none group-hover/hint:opacity-100 group-focus-within/hint:opacity-100 touch:opacity-100" />
      </button>
    ) : (
      <button
        type="button"
        data-thread-chip={ref.threadId}
        onClick={() => openThread(store.dispatch, ref, store.state(), showThreads)}
        title={t("chat.openThread", { title: ref.title })}
        className={cn(HINT_BUTTON, tool.ok === false && "text-danger hover:text-danger")}
      >
        {pictured ? <BotAvatar bot={pictured} state="happy" size={14} animated={false} /> : <MessagesSquare size={12} aria-hidden="true" className="shrink-0" />}
        <span className="max-w-[480px] truncate">{label}</span>
        <ChevronRight size={12} aria-hidden="true" className="shrink-0 opacity-60 transition-opacity motion-reduce:transition-none group-hover/hint:opacity-100 group-focus-within/hint:opacity-100 touch:opacity-100" />
      </button>
    )}
    {message.handoff && <HandoffStatusChip line={message.handoff} />}
    </span>
  );
  return (
    <HandoffReply message={message} threadId={threadId}>
      {message.checkChanges ? (
        <div className="flex min-w-0 max-w-full flex-col items-start gap-1">
          {chip}
          <details data-check-changes className="group/changes w-fit max-w-full rounded-xl border border-hairline/40 bg-panel text-[13px] open:w-[min(38rem,100%)]">
            <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl px-3 py-1.5 text-ink-secondary hover:bg-raised touch:min-h-10">
              {t("activity.tool.team.whatChanged")}
              <ChevronRight size={13} className="ml-auto shrink-0 group-open/changes:rotate-90" aria-hidden="true" />
            </summary>
            <p dir="auto" className="max-h-80 overflow-auto border-t border-hairline/40 px-3 py-2 whitespace-pre-wrap break-words text-ink">{message.checkChanges}</p>
          </details>
        </div>
      ) : chip}
    </HandoffReply>
  );
}
