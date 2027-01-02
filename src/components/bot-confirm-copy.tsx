import { Archive, Trash2 } from "lucide-react";

import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { archivableInstead } from "./bot-archive";

export type BotConfirmKind = "archive" | "delete";

/** `chief`: deleting a Chief of Staff, whose chats hold the team's whole setup, which archiving it would keep. */
export function botConfirmCopy(kind: BotConfirmKind, name: string, chief = false) {
  return kind === "archive"
    ? {
        title: t("sidebar.confirm.archiveTitle", { name }),
        body: t("sidebar.confirm.archiveBody", { name }),
        confirmLabel: t("sidebar.bot.archive"),
        tone: "neutral" as const,
      }
    : {
        title: t("sidebar.confirm.deleteTitle", { name }),
        body: t(chief ? "sidebar.confirm.deleteChiefBody" : "sidebar.confirm.deleteBody", { name }),
        // Says "bot", as the thread and group chat dialogs say theirs, so it never reads like deleting one chat.
        confirmLabel: t("sidebar.bot.delete"),
        tone: "danger" as const,
      };
}

/** The dialog that asks before a bot is archived or deleted; deleting a bot that can be archived offers that instead, unless
 * the person may not archive (a team member deleting their own bot: their menu has no Archive either). */
export function botConfirmProps(confirm: { kind: BotConfirmKind; bot: Bot } | null, bots: readonly Bot[], act: {
  archive: (bot: Bot) => void;
  remove: (bot: Bot) => void;
  archiveInstead?: (bot: Bot) => void;
}) {
  const instead = confirm?.kind === "delete" ? archivableInstead(bots, confirm.bot.id) : undefined;
  const archiveInstead = act.archiveInstead;
  return {
    open: confirm !== null,
    ...(confirm ? botConfirmCopy(confirm.kind, confirm.bot.name, Boolean(instead?.chiefOfStaff)) : botConfirmCopy("archive", "")),
    icon: confirm?.kind === "delete" ? <Trash2 size={18} /> : <Archive size={18} />,
    alternative: instead && archiveInstead ? { label: t("sidebar.confirm.archiveInstead"), onClick: () => archiveInstead(instead) } : undefined,
    onConfirm: () => {
      if (!confirm) return;
      if (confirm.kind === "archive") act.archive(confirm.bot);
      else act.remove(confirm.bot);
    },
  };
}

export function archivedDeleteAllCopy() {
  return {
    title: t("sidebar.archived.deleteAllTitle"),
    body: t("sidebar.archived.deleteAllBody"),
    confirmLabel: t("sidebar.archived.deleteAll"),
    tone: "danger" as const,
  };
}
