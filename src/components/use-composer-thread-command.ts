import { useRef } from "react";

import {
  SIDE_QUESTION_ALIASES,
  skillSlashCommands,
  slashCommandMatches,
  threadCommandFromComposer,
  type ComposerSlashCommand,
  type ComposerSlashTrigger,
  type SlashSkill,
} from "@/lib/composer-commands";
import { canCompactConversation } from "@/lib/context-warning";
import { t } from "@/lib/i18n";
import { visibleMessages, type Action, type Bot, type Group, type Task } from "@/state/store";
import { useContextAction } from "./ContextWarning";

export function useComposerThreadCommand({
  bot,
  group,
  composerTask,
  threadId,
  text,
  busy,
  dispatch,
  onClearText,
}: {
  bot: Bot | undefined;
  group: Group | undefined;
  composerTask: Task | undefined;
  threadId: string;
  text: string;
  busy: boolean;
  dispatch: (action: Action) => void;
  onClearText: () => void;
}) {
  const threadCommandAvailable = !group && Boolean(composerTask) && Boolean(bot);
  const threadCommand = threadCommandAvailable ? threadCommandFromComposer(text) : null;
  const contextMenu = useRef<{ open: () => void }>(null);
  const compactAction = useContextAction();

  const runThreadCommand = () => {
    if (!threadCommand || !bot || !composerTask) return;
    if (threadCommand === "context") {
      onClearText();
      contextMenu.current?.open();
      return;
    }
    if (compactAction.pending) return;
    if (busy) {
      dispatch({ type: "error", message: t("contextWarning.busy") });
      return;
    }
    onClearText();
    if (canCompactConversation(bot, visibleMessages(bot))) compactAction.run(`/api/bots/${bot.id}/compact`, { threadId });
    else contextMenu.current?.open();
  };

  return { threadCommandAvailable, threadCommand, contextMenu, runThreadCommand };
}

export function composerSlashCandidates({
  slash,
  dismissedSlashAt,
  group,
  canLearn,
  canAgentCommands,
  canRefine = false,
  sideAvailable = false,
  threadCommandAvailable,
  slashSkills,
}: {
  slash: ComposerSlashTrigger | null;
  dismissedSlashAt: number | null;
  group: Group | undefined;
  canLearn: boolean;
  canAgentCommands: boolean;
  canRefine?: boolean;
  sideAvailable?: boolean;
  threadCommandAvailable: boolean;
  slashSkills: readonly SlashSkill[];
}): ComposerSlashCommand[] {
  if (!slash || slash.start === dismissedSlashAt) return [];
  const available: ComposerSlashCommand[] = [];
  const builtIns = slash.start === 0; // Built-in commands only work at the start of a message; skills can be named anywhere.
  if (builtIns && !group?.dm) {
    available.push({
      kind: "command",
      id: "goal",
      label: "/goal",
      description: t(group ? "composer.command.goalDesc" : "composer.command.goalBotDesc"),
    });
  }
  if (builtIns && group && !group.dm) {
    available.push({ kind: "command", id: "schedule", label: "/schedule", description: t("composer.command.scheduleDesc") });
  }
  if (builtIns && canLearn) {
    available.push({
      kind: "command",
      id: "learn",
      label: "/learn",
      description: t("composer.command.learnDesc"),
    });
  }
  if (builtIns && canAgentCommands) {
    available.push(
      { kind: "command", id: "setup", label: "/setup", description: t("composer.command.setupDesc") },
      { kind: "command", id: "burst", label: "/burst", description: t("composer.command.burstDesc") },
    );
  }
  if (builtIns && sideAvailable) {
    available.push({ kind: "command", id: "btw", label: "/btw", description: t("composer.command.btwDesc"), aliases: SIDE_QUESTION_ALIASES });
  }
  if (builtIns && canRefine) {
    available.push({ kind: "command", id: "refine", label: "/refine", description: t("chat.reviewNow") });
  }
  if (builtIns && threadCommandAvailable) {
    available.push(
      { kind: "command", id: "compact", label: "/compact", description: t("contextMenu.compact") },
      { kind: "command", id: "context", label: "/context", description: t("contextMenu.title") },
    );
  }
  available.push(...skillSlashCommands(slashSkills).filter((command) => !available.some((builtIn) => builtIn.id === command.id)));
  return available
    .filter((command) => slashCommandMatches(command, slash.query))
    .sort((a, b) => Number(b.id === slash.query.toLowerCase()) - Number(a.id === slash.query.toLowerCase()));
}
