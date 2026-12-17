import { useState } from "react";

import { t } from "@/lib/i18n";
import { useCopyFeedback } from "@/lib/copy-text";
import { useMarkBotRead } from "../use-mark-bot-read";
import { useShowThreads } from "@/lib/thread-preferences";
import { useStore, type Bot } from "@/state/store";
import { announceArchiveNotice, archivableInstead, archiveBotWithNotice } from "../bot-archive";
import { moveBotsToSection } from "../bot-sections";
import { currentArchivableBot, type BotConfirmKind } from "../Sidebar";

export function useBotActions(bot: Bot) {
  const { state, dispatch } = useStore();
  const showThreads = useShowThreads();
  const [confirm, setConfirm] = useState<BotConfirmKind | null>(null);
  const { markAllRead, reading, readError, hasUnread } = useMarkBotRead(bot, dispatch);
  const copy = useCopyFeedback(bot.threadId);

  const visibleBotCount = state.bots.filter((candidate) => !candidate.hidden).length;
  const archiveHint = bot.chiefOfStaff
    ? t("sidebar.bot.archiveBlockedChief")
    : visibleBotCount <= 1
      ? t("sidebar.bot.archiveBlockedLast")
      : undefined;

  const togglePin = () => dispatch({ type: "updateBot", botId: bot.id, patch: { pinned: !bot.pinned } });
  const duplicate = () => dispatch({ type: "duplicateBot", botId: bot.id });

  // The sidebar's own archive path: its corner notice says "Archived" with Undo, or why it failed. The delete dialog's
  // Archive instead may also archive a Chief of Staff, which the menu's Archive never does.
  const archive = async (id: string, archivable = currentArchivableBot) => {
    const current = archivable(state.bots, id);
    if (!current) return;
    await archiveBotWithNotice(current, {
      bots: state.bots,
      selectedId: state.selectedId,
      dispatch,
      showThreads,
      notify: (notice) => {
        // With no sidebar on screen (the calendar), a failure still has to be said somewhere.
        if (!announceArchiveNotice(notice) && notice?.error) dispatch({ type: "error", message: notice.text });
      },
    });
  };

  const requestArchive = () => {
    if (currentArchivableBot(state.bots, bot.id)) setConfirm("archive");
  };

  const confirmed = () => {
    const kind = confirm;
    setConfirm(null);
    if (!kind) return;
    dispatch({ type: "toggleSettings", open: false });
    if (kind === "archive") void archive(bot.id);
    else dispatch({ type: "deleteBot", botId: bot.id });
  };

  const archiveInstead = (other: Pick<Bot, "id">) => {
    setConfirm(null);
    dispatch({ type: "toggleSettings", open: false });
    void archive(other.id, archivableInstead);
  };

  const moveToTeam = (section: string) => {
    if ((bot.section?.trim() ?? "") !== section) moveBotsToSection(dispatch, [bot.id], section);
  };

  return {
    togglePin,
    duplicate,
    copyId: copy.copy,
    copyState: copy.state,
    markAllRead: () => void markAllRead(),
    reading,
    readError,
    hasUnread,
    archiveBlocked: archiveHint !== undefined,
    archiveHint,
    requestArchive,
    requestDelete: () => setConfirm("delete"),
    confirm,
    cancelConfirm: () => setConfirm(null),
    confirmed,
    archiveInstead,
    deleting: state.deletingBots[bot.id] === true,
    moveToTeam,
  };
}
