import { useEffect, useRef, useState, type Dispatch } from "react";

import { botUnreadThreadIds, markBotRead } from "@/lib/folder-read";
import { t } from "@/lib/i18n";
import { api, type Action, type Bot } from "@/state/store";

type ReadableBot = Pick<Bot, "id" | "threadId" | "tasks"> & { unread?: boolean };

export function useMarkBotRead(bot: ReadableBot, dispatch?: Dispatch<Action>) {
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const readInFlight = useRef(false);
  const target = { ...bot, unread: Boolean(bot.unread) };

  useEffect(() => {
    setReadError(null);
  }, [bot.id]);

  const markAllRead = async (): Promise<boolean> => {
    if (readInFlight.current) return false;
    readInFlight.current = true;
    setReading(true);
    setReadError(null);
    try {
      await markBotRead(target, api, (updated) => dispatch?.({ type: "botPatched", bot: updated }));
      return true;
    } catch (error) {
      const guidance = t("sidebar.bot.markAllReadFailed");
      setReadError(error instanceof Error ? `${guidance} ${error.message}` : guidance);
      return false;
    } finally {
      readInFlight.current = false;
      setReading(false);
    }
  };

  return {
    markAllRead,
    reading,
    readError,
    hasUnread: botUnreadThreadIds(target).length > 0,
  };
}
