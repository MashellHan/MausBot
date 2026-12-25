import { localizedTaskTitle } from "@/lib/task-title";
import { ChevronLeft, ChevronRight, CornerDownRight, Lock, UserRound, Users } from "lucide-react";
import { useEffect, type ComponentProps, type MouseEvent, type ReactNode } from "react";

import { isBlockingWait } from "@/lib/blocking-wait";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { resolvePwaHeaderStatus } from "@/lib/pwa-header-status";
import { isRemotePwaMode } from "@/lib/pwa-transport";
import type { Bot } from "@/state/store"; import { useStoreSelector } from "@/state/store-select";
import { awayFromMainThread } from "@/state/thread-navigation";
import { useComposerFocused } from "@/lib/composer-focus";
import { BotSettingsDialog, preloadOverNetwork } from "./lazy-screens";
import { BotAvatar } from "./Avatar";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated";
import { botElsewhereActivityTasks } from "./SidebarBotActivity";
import { COMPUTER_PANEL_ID } from "@/lib/computer-panel-focus";
import { BOT_PANEL_ID } from "./bot-panel/side-panel";
import { sharedChatAudience } from "./TeamPrivateChatsLine";
import { MemoryLimitMark } from "./MemoryLimitMark";

/** The factory title a new conversation starts with. */
const UNTITLED = "New thread";
const CHEVRON_MOTION = "duration-[140ms] ease-[cubic-bezier(.22,1,.36,1)]";
const COMPOSER_GLANCE = { x: 0, y: 0.36 } as const;

export type ChatHeadPrivacy = { kind: "private" } | { kind: "ownHelper" } | { kind: "shared"; team: string; onlyPeopleAdded?: boolean; department?: string; plusPeople?: boolean; sharedWith?: string } | null;

const PRIVACY_ICONS = { private: Lock, ownHelper: UserRound, shared: Users } as const;

function privacyLabelOf(privacy: ChatHeadPrivacy): string | null {
  switch (privacy?.kind) {
    case "private": return t("team.privateHeader");
    case "ownHelper": return t("team.ownHelperHeader");
    case "shared": return sharedChatAudience(privacy.team, privacy.onlyPeopleAdded, privacy.sharedWith, privacy.department, privacy.plusPeople);
    default: return null;
  }
}

/** Simple mode's whole chat header: the bot's face and name in one pill, which opens and closes the bot panel.
 * In a side thread it splits into a breadcrumb pill: tapping the bot on the left returns to the main chat, while
 * tapping the thread label on the right still opens the bot panel.
 * A dot says another of the bot's conversations needs a look; a red mark says its memory is past the limit it loads. */
export function ChatHeadPill({ bot, avatar, privacy, remoteClient = false, onToggle, onBackToMain, memoryAlert = null }: {
  bot: Bot;
  avatar: Pick<ComponentProps<typeof BotAvatar>, "state" | "motion" | "motionKey" | "animated">;
  privacy: ChatHeadPrivacy;
  remoteClient?: boolean;
  onToggle: (event: MouseEvent<HTMLButtonElement>) => void;
  onBackToMain?: () => void;
  memoryAlert?: string | null;
}) {
  const settingsOpen = useStoreSelector((state) => state.settingsOpen), open = useStoreSelector((state) => remoteClient ? state.settingsOpen : state.computerOpen), pendingQueued = useStoreSelector((state) => state.pendingQueued);
  const remotePwa = isRemotePwaMode();
  const offlineCached = useStoreSelector((state) => remotePwa && !state.connected && Boolean(state.cachedHydrated));
  const pwaStatus = resolvePwaHeaderStatus({
    remotePwa,
    connected: !offlineCached,
    cachedHydrated: offlineCached,
    busy: Boolean(bot.busy),
    waitingOnYou: isBlockingWait(bot),
  });
  const composerFocused = useComposerFocused(bot.threadId);
  const glance = composerFocused && !bot.busy ? COMPOSER_GLANCE : undefined;
  const elsewhereTasks = botElsewhereActivityTasks(bot, pendingQueued);
  const elsewhere = elsewhereTasks.length;
  const privacyLabel = privacyLabelOf(privacy);
  const PrivacyIcon = privacy ? PRIVACY_ICONS[privacy.kind] : Users;
  const title = bot.tasks?.find((task) => task.threadId === bot.threadId)?.title;
  const inSideThread = awayFromMainThread(bot, false);
  // Simple mode calls an untitled conversation what it is, never a "thread".
  const conversation = !inSideThread ? (privacy?.kind === "shared" ? t("task.sharedChat") : null)
    : !title || title === UNTITLED ? t("task.untitledChat") : localizedTaskTitle(title);
  const label = t("chat.openProfileAria", { name: bot.name });
  const spoken = [label, conversation, privacyLabel, memoryAlert].filter(Boolean).join(", ");
  const elsewhereReason = elsewhere === 1
    ? `${t("task.otherActivity", { count: elsewhere })} · ${localizedTaskTitle(elsewhereTasks[0]!.title)}`
    : t("task.otherActivity", { count: elsewhere });
  const toggleTitle = memoryAlert ?? (elsewhere > 0 ? `${t("chat.openBotPanel")} · ${elsewhereReason}` : t("chat.openBotPanel"));
  const backLabel = `${t("chat.backToMainThread")} · ${bot.name}`;
  const limitMark = memoryAlert ? <MemoryLimitMark label={memoryAlert} /> : null;
  const statusIndicators = (
    <>
      {limitMark}
      {pwaStatus.tone !== "none" && (
        <span
          role="img"
          data-chathead-pwa-status={pwaStatus.tone}
          aria-label={pwaStatus.labelKey ? t(pwaStatus.labelKey) : pwaStatus.tone}
          className={cn("size-2 shrink-0 rounded-full", pwaStatus.dotClass)}
        />
      )}
    </>
  );
  const trailingMeta = (
    <>
      {privacyLabel && (
        <span data-chathead-privacy={privacy?.kind} title={privacyLabel} className="flex shrink-0 text-ink-tertiary">
          <PrivacyIcon size={13} aria-hidden="true" />
          <span className="sr-only">{privacyLabel}</span>
        </span>
      )}
      {elsewhere > 0 && (
        <span role="img" data-chathead-elsewhere title={elsewhereReason} aria-label={elsewhereReason} className="size-1.5 shrink-0 rounded-full bg-accent" />
      )}
    </>
  );
  // Over a network the idle sweep starts 5 s after load, and a chip tap before it reaches the panel froze while the
  // chunk came. The chip is the panel's main way in, so its chunk comes as soon as the chip shows.
  useEffect(() => preloadOverNetwork(BotSettingsDialog), []);
  if (inSideThread && onBackToMain) {
    return (
      <PanelCovers open={settingsOpen}>
        <div
          data-chathead-pill
          data-chathead-side-thread="true"
          data-tour="bot-pill"
          className={cn("flex min-w-0 max-w-full items-center gap-0.5 rounded-full p-[3.5px] pr-[5.5px] text-ink", ELEVATED_FLOAT)}
        >
          <button
            type="button"
            data-chathead-back
            onClick={onBackToMain}
            title={backLabel}
            aria-label={backLabel}
            className="group/back flex min-w-0 max-w-[160px] shrink items-center gap-1.5 rounded-full py-[2px] pl-[4px] pr-2 text-ink transition-colors hover:bg-ink/[0.06] focus-visible:outline-2 focus-visible:outline-accent"
          >
            <ChevronLeft
              size={14}
              aria-hidden="true"
              className={cn("shrink-0 text-ink-secondary transition-transform group-hover/back:-translate-x-0.5 group-hover/back:text-ink rtl:-scale-x-100 rtl:group-hover/back:translate-x-0.5", CHEVRON_MOTION)}
            />
            <BotAvatar bot={bot} size={28} {...avatar} glance={glance} />
            <span dir="auto" className="min-w-0 truncate text-[14px] font-medium leading-5">{bot.name}</span>
          </button>
          <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:-scale-x-100" />
          <button
            type="button"
            data-chathead-thread-trigger
            onClick={onToggle}
            title={toggleTitle}
            aria-label={spoken}
            aria-expanded={open}
            aria-controls={open ? remoteClient ? BOT_PANEL_ID : COMPUTER_PANEL_ID : undefined}
            className="flex min-w-0 items-center gap-1.5 rounded-full py-[4px] pl-1.5 pr-2 text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
          >
            <span data-chathead-thread-indicator="true" className="flex shrink-0 items-center text-ink-tertiary" aria-hidden="true">
              <CornerDownRight size={12} />
            </span>
            {conversation && (
              <span data-chathead-conversation dir="auto" className="min-w-0 max-w-[180px] truncate text-[14px] font-medium leading-5">{conversation}</span>
            )}
            {statusIndicators}
            {trailingMeta}
          </button>
        </div>
      </PanelCovers>
    );
  }
  return (
    <PanelCovers open={settingsOpen}>
    <button
      type="button"
      data-chathead-pill
      data-tour="bot-pill"
      onClick={onToggle}
      title={toggleTitle}
      aria-label={spoken}
      aria-expanded={open}
      aria-controls={open ? remoteClient ? BOT_PANEL_ID : COMPUTER_PANEL_ID : undefined}
      className={cn("group flex min-w-0 max-w-full items-center gap-2 rounded-full py-[5.5px] pl-[5.5px] pr-[13.5px] text-ink", ELEVATED_FLOAT, ELEVATED_HOVER)}
    >
      <BotAvatar bot={bot} size={28} {...avatar} glance={glance} />
      <span dir="auto" className="min-w-0 truncate text-[14px] font-medium leading-5">{bot.name}</span>
      {statusIndicators}
      {conversation && (
        <>
          <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:-scale-x-100" />
          <span data-chathead-conversation dir="auto" className="min-w-0 max-w-[180px] truncate text-[14px] font-medium leading-5 text-ink-secondary">{conversation}</span>
        </>
      )}
      {trailingMeta}
      {!open && !conversation && (
        // Hidden at rest and folded into the gap, so the pill stays tight; it slides in on hover or keyboard focus.
        <span aria-hidden="true" data-chathead-chevron className={cn("-ml-2 flex w-0 shrink-0 overflow-hidden opacity-0 transition-[width,margin,opacity] group-hover:-ml-0.5 group-hover:w-3 group-hover:opacity-100 group-focus-visible:-ml-0.5 group-focus-visible:w-3 group-focus-visible:opacity-100", CHEVRON_MOTION)}>
          <ChevronRight size={12} className="shrink-0 text-ink-tertiary rtl:-scale-x-100" />
        </span>
      )}
    </button>
    </PanelCovers>
  );
}

function PanelCovers({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div
      data-chathead-pill-slot={open ? "covered" : "shown"}
      inert={open}
      className={cn(
        "flex min-w-0 max-w-full transition-[opacity,scale] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
        open && "pointer-events-none scale-[0.96] opacity-0",
      )}
    >
      {children}
    </div>
  );
}
