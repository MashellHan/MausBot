import { Laptop, Sparkles } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useTailnetAutoSync } from "@/lib/tailnet-auto-sync";
import { currentTaskBot, type Bot } from "@/state/store";
import { EffortRow, ModelPicker } from "../ModelPicker";
import type { useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import { ComputerCard } from "./ComputerTab";
import { BotConversations } from "./Conversations";
import type { SimplePageId } from "./page-registry";
import { RoutinesCard } from "./Routines";
import { TryAsking } from "./TryAsking";
import { panelTabStackCls, RowIcon, rowCls, RowText } from "./rows";
import { useStoreSelector } from "@/state/store-select";
import { newChatBot } from "@/state/new-chat";

type Derived = ReturnType<typeof useBotSettingsDerived>;

export function ModelRows({ bot }: { bot: Bot }) {
  // While a blank chat is open the chat shows it, not the conversation it covers: the Model and Reasoning rows show and
  // set the blank chat's choices, which the first send applies to the conversation it makes.
  const newChat = useStoreSelector((state) => state.newChat);
  const hostLabel = useStoreSelector((state) => state.config?.hostLabel || state.config?.computerName || "");
  const tailnetSync = useTailnetAutoSync();
  const thread = currentTaskBot(newChatBot(bot, newChat));
  const runningMachine = hostLabel.trim() || tailnetSync?.here?.name?.trim() || "";
  const isCurrentComputer = tailnetSync ? tailnetSync.here.local : true;
  return (
    <>
      {runningMachine && (
        <div data-panel-row="running-machine" className={cn(rowCls, "rounded-lg")}>
          <RowIcon icon={Laptop} />
          <RowText title={t("botPanel.runningOn")} />
          <span
            data-panel-running-machine=""
            className="min-w-0 truncate text-end text-[13px] text-ink-secondary"
            title={runningMachine}
          >
            {isCurrentComputer ? t("botPanel.runningOnThisComputer", { name: runningMachine }) : runningMachine}
          </span>
        </div>
      )}
      <div data-panel-row="model" className={rowCls}>
        <ModelPicker
          key={thread.threadId}
          bot={thread}
          onChange={() => {}}
          className="h-auto w-full justify-between px-0 py-0 text-[14px] hover:bg-transparent"
          chevron="right"
          label={<span className="flex shrink-0 items-center gap-2.5"><RowIcon icon={Sparkles} /><RowText title={t("model.simple.model")} /></span>}
        />
      </div>
      <EffortRow
        bot={thread}
        threadId={thread.threadId}
        compact
        className={cn(rowCls, "min-w-0 flex-1")}
        label={<span className="flex shrink-0 items-center gap-2.5"><RowIcon icon={Sparkles} /><RowText title={t("model.simple.reasoning")} /></span>}
      />
    </>
  );
}

export function DetailsTab({ bot, derived, onOpen }: {
  bot: Bot;
  derived: Derived;
  onOpen: (page: SimplePageId) => void;
}) {
  return (
    <div data-panel-tabpanel="details" className={panelTabStackCls}>
      <BotConversations bot={bot} onOpen={onOpen} />
      <RoutinesCard bot={bot} routines={derived.botRoutines} onOpen={onOpen} />
      <ComputerCard bot={bot} />
      <TryAsking bot={bot} />
    </div>
  );
}
