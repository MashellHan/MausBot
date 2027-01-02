import { memo, use, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Dispatch, type MouseEvent, type ReactNode } from "react";
import { useAdvancedMode } from "@/lib/interface-mode";
import { rawUserBubbleStyle, useRawPresentation } from "@/lib/raw-presentation";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { MOBILE_DRAWER_HEADER_PADDING_CLASS } from "@/lib/pwa-header-status";
import { ThreadLinkContext } from "@/components/ThreadLinkMenu";
import { useShowThreads } from "@/lib/thread-preferences";
import { AlertTriangle, ChevronRight, RefreshCw } from "lucide-react";
import { WorkingDots } from "@/components/WorkingIndicator";
import { ChatBusyContext } from "@/components/MessageActions";
import { useForkedMessages } from "@/components/ForkMessage";
import { savesToTeamMemory, TeamMemorySavesContext } from "@/components/conversation-share/conversation-share";
import { localSystemVoiceActive } from "@/lib/local-voice";
import { useOnCall } from "@/lib/call";
import { isLiveCallRunning, useLiveMedia } from "@/lib/live-call-media";
import { computerStartLine, useScreensWhile } from "@/lib/computer-start";
import { rememberComputerPanelOpen } from "@/lib/computer-panel-focus";
import { requestComputerPanelView } from "@/lib/computer-panel-view";
import { useCaptionChrome, useDesktopCapabilities } from "@/components/DesktopCapabilities";
import {
  api,
  currentTaskBot,
  openRoomThread,
  openThread,
  visibleMessages,
  type Action,
  type Bot,
  type InstanceInfo,
  type Message,
  awayFromMainThread,
  openBot,
} from "@/state/store";
import { CHATGPT_USAGE_URL, ManageUsageLink } from "./ChatGptPlanStatus";
import { CODEX_USAGE_URL, codexUsageLimitReached } from "../../shared/codex-usage-limit";
import { macCuaPermissionMessage, missingMacCuaPermissions } from "@/lib/mac-cua-permissions";
import { detectMissingPermissions } from "../../shared/permissions";
import { openSystemPermissionsModal } from "@/lib/system-permissions-modal";
import { claudeUpdateTarget, connectionFailureText, failedTurnCause, failedTurnNotice, signedOutEngine } from "@/lib/failed-turn";
import { plainErrorLine } from "@/lib/plain-error";
import { localComputerName, openPlaceAction, placeRowViewFor, usePlaceSeat, worksOnSimpleLabel } from "@/lib/place-view";
import type { PlaceRow } from "../../shared/place-view";
import { trialCreditKind, type TrialCreditRefusal } from "../../shared/trial-credit";
import { PartlyDoneRow } from "./PartlyDoneRow";
import { isPureLeakedSystemHarnessMessage } from "../../shared/system-message-guard.ts"; import { isPureThoughtMessage } from "../../shared/thought-tags.ts";
import { isConversational, useThreadOpenedAt } from "./ConversationalReply";
import type { LocaleKey } from "@/locales";
import { isProviderSafetyBlock, PROVIDER_SAFETY_HELP_URL } from "../../shared/provider-safety";
import { isCancelledTranscriptRow, PERSON_STOPPED_TURN_NAME } from "../../shared/client-cancel";
import { stopNoticeDue, useStoppedAt } from "@/lib/stop-turn";
import { THIS_COMPUTER_NOT_READY } from "../../shared/your-computer";
import { BotAvatar } from "./Avatar";
import { TurnPresence } from "./TurnPresence";
import { ActiveWorkersStrip, selectActiveWorkers } from "./ActiveWorkersStrip";
import { showToolCallsEnabled, skillAuthoringEnabled } from "@/lib/feature-flags";
import { stateForBot } from "@/lib/mascot";
import { peerLine, peerRequest } from "@/lib/peer-message"; import { PeerMessagesContext } from "./PeerExchange"; import { earlierAnswers, fixLines } from "@/lib/check-rounds";
import { teammateNamed } from "./RoomClusterLabel";
import { useRunAgain, type RedoStep } from "@/lib/run-again";
import { regenerateTarget, showWorkingDots } from "@/lib/turn-tail";
import { lastNonReceipt } from "@/lib/receipts";
import { useTurnLive } from "@/state/turn-status"; import { isLiveReply, StreamingReplyContext, useHasLiveReply, useLiveTranscriptLayout } from "@/state/live-reply"; import { useTurnNow } from "./NowCard"; import { useThreadRoutineRun } from "@/state/older-routine-runs";
import { laterBotText } from "@/lib/steer-caption";
import { LiveToolsContext, useLiveToolIds } from "@/hooks/use-live-tool-ids";
import { ThreadChip } from "./ThreadChip"; import { CheckBackLine } from "./CheckBackLine";
import { HandoffChip } from "./HandoffReply"; import { TeammateChip } from "./TeammateChip"; import { useTeammates } from "@/state/team-people";
import { NewConversationInstead } from "./NewConversationInstead";
import { VerifyCard } from "./VerifyCard";
import { askText, runSkill, runSteps, runSummary, showRun, skillPrompt } from "@/lib/verify-steps";
import { useShowRunCard } from "@/lib/run-card-preferences";
import { useColorUserBubbles } from "@/lib/user-bubble-preference";
import { userBubbleStyle } from "@/lib/user-bubble-tone";
import { ToolActivity } from "./ToolActivity";
import { DataResultChip } from "./DataResultChip"; import { PublishedPageCard } from "./PublishedPageCard"; import { PublishedSiteCards } from "./published-apps/PublishedSiteCards"; import { isRemoteClientSession, isRemotePwaMode } from "@/lib/pwa-transport";
import {
  LazyCallOverlay,
  LazyCallRecordRow,
  LazyChatFindBar,
  LazyCitationSelectionToolbar,
  LazyClaudeUpdatePrompt,
  LazyConnectorCard,
  LazyEngineSetup,
  LazyLiveCallBar,
  LazyMacCuaRecoveryActions,
  LazyModelPicker,
  LazySecretRequestCard,
  LazySignInRequestCard,
  LazyTemplateChatCard,
  LazyTrialCreditNotice,
} from "./lazy-overlays";
import { useMotionBeat } from "./mascot-beat";
import { WatchScreenButton } from "./WatchScreenButton";
import { optionsCardRow } from "./OptionsCardRow";
import { MessageBoundary } from "./MessageBoundary";
import { RichMessageRow, richRowKind } from "./RichMessageRow"; import { SetupOffer } from "./SetupOffer"; import { SavedStepsChip } from "./SavedStepsChip";
import { Composer } from "./Composer";
import { ChatErrorBanner, ChatNotice } from "./ChatErrorBanner";
import { ThreadContextWarning } from "./ContextWarning";
import { UsageAlert, useLimitResetContinue, usePastLimitNotice } from "./EngineUsage";
import { NoAiLine } from "./NoAiLine";
import { AutomationCaption, RoutineRunRow } from "./RoutineRunCard"; import { InboxAnswers, InboxCaption } from "./InboxLine"; import { InboxCardSlot } from "./inbox/InboxCard";
import { ScreenFrame } from "./ScreenFrame";
import { CompactionChip, DigestChip } from "./DigestChip";
import { RenameTitle } from "./RenameTitle"; import { ChatHeadRole, chiefOfStaffBadge } from "./BotRole"; import { MemoryLimitMark, useMemoryLimitLabel } from "./MemoryLimitMark";
import { BotActivityPicker } from "./TaskPicker"; import { ChatHeadPill } from "./ChatHeadPill"; import { HeaderShare } from "./bot-access/HeaderShare"; import { ThreadPresenceFaces } from "./TeamPresence"; import { useStoreRef } from "@/state/store-ref"; import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select"; import { sameDrawnBots } from "@/lib/drawn-bots"; import { useSubagentsFor } from "@/lib/subagent-rows";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated";
import { ChatComputerButton } from "./ChatComputerButton"; import { HeaderMiniAppsButton } from "./HeaderMiniAppsButton"; import { NewThreadHeaderButton } from "./NewThreadHeaderButton";
import { ChatStopButton } from "./ChatStopButton";
import { useFailedTurnFix } from "./FailedTurnFix";
import { ChatHeaderMenu, ChatMoreMenu } from "./ChatMoreMenu"; import type { SidebarMenuItem } from "./SidebarPopoverMenu"; import { sharedDepartmentName, TeamOwnHelperHeader, TeamPrivateFirstLine, TeamPrivateHeader, TeamSharedHeader } from "./TeamPrivateChatsLine"; import { ownChatStarted } from "@/state/team-chats"; import { isNewChatThread } from "@/state/new-chat";
import { NewChatUnsent } from "./NewChatUnsent";
import { useChatFindRequests, useChatFindShortcut } from "@/lib/chat-find";
import { useThreadNeedsInputStop } from "@/lib/thread-needs-input";
import { LiveCallChip } from "./LiveCallPill";
import { effectivePlace, isComputerPlace, liveScreenTool, toolPlace, type EffectivePlace } from "@/lib/place";
import { toolStepLabel } from "@/lib/tool-step-label";
import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { compactRawHandoffItems, groupTranscript, isStatusActivity, mergeTurnReplyFiles, turnDurations } from "@/lib/activity-runs";
import { StatusActivityRow } from "@/components/StatusActivityRow";
import { CancelledTurnRow } from "./CancelledTurnRow";
import { ActivityRun } from "./ActivityRun";
import { TurnNarrationRun } from "./TurnNarrationRun";
import { splitTranscriptAttachments } from "@/lib/composer-attachments";
import { useComposerDockPad } from "@/lib/composer-dock";
import { GlassBar, GlassScrollFrame } from "./GlassScrollFrame";
import { PagePaneContext } from "./app/page-pane-context";
import { useTranscriptViewport } from "@/hooks/use-transcript-viewport"; import { useAwaitingTurn } from "@/hooks/use-awaiting-turn"; import { staysInView } from "../../shared/person-wait";
import { useUnreadDivider } from "@/hooks/use-unread-divider";
import { NewMessagesDivider } from "./NewMessagesDivider";
import { unreadMessageIds } from "@/lib/unread-divider";
import { appendComposerDraft, addCitationToDraft, replyDraft, useReplyDraft } from "@/lib/drafts";
import { canReplyToMessage } from "@/lib/replies";
import { localDay, transcriptLookups, type TranscriptLookups } from "@/lib/transcript-derivations"; import { DaySeparator } from "./DaySeparator"; import { MediaRow } from "./MediaCard"; import { workingFileStrips } from "@/lib/media-card"; import { TranscriptImageQueueProvider } from "./TranscriptImageQueue";
import { splitTranscriptCitations } from "@/lib/citations";
import { EmptyChat } from "./ChatEmptyState";
import { PinnedMessagesMenu, pinnedPreview } from "./PinnedMessagesMenu";
import { useCanWriteIn, useSpeakerViewer } from "@/lib/cloud-guest";
import { useMayAct, useSharedRun } from "./SharedQueueLine";
import { latestFailure, latestReply, type TranscriptSnapshot } from "@/lib/transcript-announcer"; import { transcriptRowKeys } from "@/lib/transcript-row-keys";
import { pendingApprovals } from "./PendingApproval";
import { OneHandedApprovalBar, isOneHandedApprovalEligible } from "./OneHandedApprovalBar";
import { TranscriptAnnouncer } from "./TranscriptAnnouncer";
import { isBlockingWait } from "@/lib/blocking-wait";
import { JumpToLatestButton } from "./JumpToLatestButton";
import { activeWaitingTarget, WaitingJumpBar } from "./WaitingJumpBar";
import { isBotTextRow, isChatRowVisible, needsStamp, quietRow, simpleRowLayout, SIMPLE_STACKED } from "./chat-bubble";
import { shouldDeferRowPaint, transcriptRowPerfStyle } from "@/lib/transcript-perf";
import { Bubble, ChatRowsContext, useChatRows, type ChatRows } from "./ChatBubble";
export { ChatRowsContext };

export function ErrorRow({
  message,
  headline: plainHeadline,
  onRetry,
  action, control,
  setupInstance,
  claudeUpdateInstance,
}: {
  message: string;
  headline?: string;
  onRetry?: () => void;
  action?: { label: string; onClick: () => void } | null; /** a setting's own control that fixes this failure, below the row's action */ control?: ReactNode;
  setupInstance?: InstanceInfo;
  claudeUpdateInstance?: InstanceInfo;
}) {
  const { capabilities, ready } = useDesktopCapabilities();
  const failedPermissions = missingMacCuaPermissions(message);
  const currentPermissions = missingMacCuaPermissions(capabilities.localComputer.message);
  const macCuaReason = ready && capabilities.host.platform === "darwin" &&
    capabilities.localComputer.available === false && capabilities.localComputer.reasonCode !== "remote-server" &&
    message.startsWith(THIS_COMPUTER_NOT_READY) &&
    failedPermissions.length > 0 && failedPermissions.join(",") === currentPermissions.join(",")
    ? macCuaPermissionMessage(currentPermissions)
    : null;
  const headline = macCuaReason ?? plainHeadline ?? message;
  const detectedMissing = detectMissingPermissions({
    platform: capabilities.host.platform,
    remote: isRemoteClientSession() || capabilities.localComputer?.reasonCode === "remote-server",
    message,
    localComputer: capabilities.localComputer,
  });
  const usageUrl = action ? null : message.includes("subscription_sharing_usage_limit_exceeded") ? CHATGPT_USAGE_URL : codexUsageLimitReached(message) ? CODEX_USAGE_URL : null;
  return (
    <div className="flex justify-start">
      <div className="w-fit max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-[14px] text-danger">
        <div className="flex items-start gap-2">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{headline}</span>
        </div>
        {headline !== message && <details className="mt-2 text-[12px] text-ink-secondary"><summary className="cursor-pointer">{macCuaReason ? t("computer.mac.permission.driverDetail") : t("chat.error.details")}</summary><p className="mt-1 break-words">{message}</p></details>}
        {macCuaReason &&
          <LazyMacCuaRecoveryActions reason={message} />}
        {detectedMissing.length > 0 && (
          <div className="mt-2"><button type="button" data-review-permissions="" onClick={() => openSystemPermissionsModal({ focusPermissions: detectedMissing, reason: headline })} className="ui-button ui-button-md rounded-full border-danger/30 bg-transparent text-danger hover:bg-danger/15">{t("systemPermissions.settings.manage")}</button></div>
        )}
        {usageUrl ? (
          <ManageUsageLink href={usageUrl} className="ui-button ui-button-md mt-2 border-transparent bg-ink text-app hover:brightness-110" />
        ) : claudeUpdateInstance ? (
          <LazyClaudeUpdatePrompt instance={claudeUpdateInstance} onRetry={onRetry} />
        ) : isProviderSafetyBlock(message) ? (
          <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">
            {t("chat.providerSafety.guidance")}{" "}
            <a href={PROVIDER_SAFETY_HELP_URL} target="_blank" rel="noreferrer" className="underline">{t("chat.providerSafety.about")}</a>
          </p>
        ) : setupInstance &&
        !(setupInstance.snapshot.state === "available" && setupInstance.snapshot.authenticated !== false) ? (
          <LazyEngineSetup instance={setupInstance} className="mt-2 text-ink-secondary" />
        ) : action !== undefined ? (
          action && (
            <button
              type="button"
              onClick={action.onClick}
              className="ui-button ui-button-md mt-1.5 rounded-full border-danger/30 bg-transparent text-danger hover:bg-danger/15"
            >
              {action.label}
            </button>
          )
        ) : (
          onRetry && (
            <button
              onClick={onRetry}
              className="ui-button ui-button-md mt-1.5 rounded-full border-danger/30 bg-transparent text-danger hover:bg-danger/15"
            >
              <RefreshCw size={12} /> {t("chat.retry")}
            </button>
          )
        )}{control}
      </div>
    </div>
  );
}

function PlaceFailedRow({ place, botId, threadId, onRetry }: {
  place: PlaceRow;
  botId: string;
  threadId?: string;
  onRetry?: () => void;
}) {
  const dispatch = useStoreDispatch(), config = useStoreSelector((state) => state.config);
  const { capabilities } = useDesktopCapabilities();
  const seat = usePlaceSeat(config, capabilities);
  const computer = useStoreSelector((state) => state.bots.find((candidate) => candidate.id === botId)?.computer);
  const view = placeRowViewFor(place, seat, worksOnSimpleLabel(computer, capabilities.host.platform, localComputerName(config)));
  const id = view.action?.id;
  const onClick = !id ? undefined
    : id === "try-again" ? onRetry
    : () => { openPlaceAction(id, { botId, threadId }, dispatch); };
  return <ErrorRow message={view.line} action={view.action && onClick ? { label: view.action.label, onClick } : null} />;
}

const TRIAL_CREDIT_LINE: Record<"paused" | "too_low", LocaleKey> = { paused: "engines.trialCreditPaused", too_low: "engines.trialCreditTooLow" };
/** `words`: what a plan's refusal says itself, with its renewal date. */
function TrialCreditFailedRow({ kind, words, onRetry }: { kind: TrialCreditRefusal; words?: string; onRetry?: () => void }) {
  const dispatch = useStoreDispatch();
  if (kind === "used_up" || kind === "ended") return <LazyTrialCreditNotice kind={kind} words={words} />;
  if (kind === "paused") return <ErrorRow message={t(TRIAL_CREDIT_LINE[kind])} onRetry={onRetry} />;
  return <ErrorRow message={words ?? t(TRIAL_CREDIT_LINE[kind])} action={{ label: t("chat.error.connectOwnAi"), onClick: () => dispatch({ type: "toggleAppSettings", open: true, section: "engines" }) }} />;
}

export function FailedTurnRow({ tool, engine, onRetry, botId, threadId, messageAt }: { tool: NonNullable<Message["tool"]>; engine: InstanceInfo | undefined; onRetry?: () => void; botId?: string; threadId?: string; messageAt?: number }) {
  const resume = useLimitResetContinue(botId, threadId, tool.limitResetsAt), fix = useFailedTurnFix(tool, botId, threadId);
  const past = usePastLimitNotice(tool, messageAt);
  if (tool.place && botId) return <PlaceFailedRow place={tool.place} botId={botId} threadId={threadId} onRetry={onRetry} />;
  const words = failedTurnCause(tool.name) ?? "", trial = trialCreditKind(words), credit = trial ?? tool.trialCredit;
  if (credit) return <TrialCreditFailedRow kind={credit} words={trial ? undefined : words} onRetry={onRetry} />;
  const { cause, notice } = failedTurnNotice(tool);
  const connectionFailure = connectionFailureText(cause); if (connectionFailure) return <ErrorRow message={connectionFailure} />;
  if (tool.partial) return <PartlyDoneRow cause={notice ?? cause} onRetry={onRetry} />;
  if (past) return past;
  const signedOut = signedOutEngine(tool, engine);
  return (
    <ErrorRow
      message={notice ?? cause}
      headline={signedOut ? t("chat.error.signedOut", { name: signedOut.displayName }) : notice ?? plainErrorLine(cause)}
      onRetry={onRetry}
      action={resume ?? fix.action} control={fix.control}
      setupInstance={tool.setup ? engine : undefined}
      claudeUpdateInstance={tool.claudeUpdate ? claudeUpdateTarget(engine) : undefined}
    />
  );
}

export { MessageBoundary };

const ActivityChip = memo(function ActivityChip({ message, place = "auto", subagents }: { message: Message; place?: EffectivePlace; subagents?: readonly import("../../shared/subagents").SubagentRecord[] }) {
  const { bots, dispatch, threadId } = useChatRows(), liveTools = use(LiveToolsContext);
  const tool = message.tool;
  if (!tool) return null;
  if (message.threadRef) return <ThreadChip message={message} threadId={threadId} />; if (message.relay) return <TeammateChip message={message} />; if (message.checkBack) return <CheckBackLine line={message.checkBack} />;
  const comm = message.comm;
  if (comm) return <RoomHandoffChip message={message} comm={comm} bots={bots} dispatch={dispatch} threadId={threadId} />;
  return <ToolActivity tool={tool} live={liveTools.has(message.id)} place={toolPlace(tool.name, place)} source={{ threadId, messageId: message.id }} subagents={subagents} />;
});

const RoomHandoffChip = ({ message, comm, bots, dispatch, threadId }: { message: Message; comm: NonNullable<Message["comm"]>; bots: readonly Bot[]; dispatch: Dispatch<Action>; threadId: string }) => { const store = useStoreRef(); return <HandoffChip message={message} bots={bots} threadId={threadId} title={t("chat.openConversationWith", { name: comm.withName })} onClick={() => openRoomThread(dispatch, comm, store.state().groups)} />; };
const RawHandoffGroup = memo(function RawHandoffGroup({
  messages,
  forceOpen,
  renderRow,
}: {
  messages: readonly Message[];
  forceOpen: boolean;
  renderRow: (message: Message) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(forceOpen);
  const olderId = useId();
  useEffect(() => {
    if (forceOpen) setExpanded(true);
  }, [forceOpen]);
  const latest = messages.at(-1)!;
  const older = messages.slice(0, -1);
  return (
    <div data-raw-handoff-group={latest.id} className="flex max-w-full flex-col items-start gap-1">
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1">
        {renderRow(latest)}
        <button
          type="button"
          data-raw-handoff-group-toggle
          aria-expanded={expanded}
          aria-controls={olderId}
          onClick={() => setExpanded((open) => !open)}
          className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium text-ink-tertiary transition-colors motion-reduce:transition-none hover:bg-ink/[0.05] hover:text-ink-secondary focus-visible:outline-2 focus-visible:outline-focus"
        >
          <span>{t("chat.handoffGroup.more", { count: older.length })}</span>
          <ChevronRight size={11} className={cn("shrink-0 transition-transform motion-reduce:transition-none", expanded && "rotate-90")} aria-hidden="true" />
        </button>
      </div>
      <div id={olderId} hidden={!expanded} className="flex max-w-full flex-col items-start gap-1 pl-2">
        {expanded && older.map((step) => renderRow(step))}
      </div>
    </div>
  );
});

const MessagesList = memo(function MessagesList({
  messages: saved, drawFrom,
  transcript,
  lookups,
  place,
  pinnedMessageId,
  today,
  editingId,
  lastBotTextId,
  emergingId,
  canRetryLast, redo,
  engine,
  unreadDividerId,
  unreadDividerFading,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onRegenerate,
  onReply,
}: {
  messages: Message[]; drawFrom?: string;
  transcript: Message[];
  lookups: TranscriptLookups;
  place: EffectivePlace;
  pinnedMessageId?: string;
  today: number;
  editingId: string | null;
  lastBotTextId: string | undefined;
  emergingId?: string | null;
  canRetryLast: boolean; redo: RedoStep | undefined;
  engine: InstanceInfo | undefined;
  unreadDividerId: string | null;
  unreadDividerFading: boolean;
  onStartEdit: (id: string) => void;
  onCancelEdit: () => void;
  onSubmitEdit: (id: string, text: string) => void;
  onRegenerate: () => void;
  onReply: (message: Message) => void;
}) {
  const { botId, threadId, botName, botColor, bots, hasMore, focus, showToolCalls, locale, dispatch, canReact, simple = false, raw = false } = useChatRows(), busy = use(ChatBusyContext);
  const messages = useLiveTranscriptLayout(threadId, saved, transcript), forked = useForkedMessages("bot", botId, threadId), subagentsFor = useSubagentsFor(transcript);
  // A finished turn keeps the bot's progress lines and folds only its tool steps under "Worked for", in both modes.
  const baseItems = useMemo(() => groupTranscript(messages), [messages, locale]);
  const items = useMemo(() => {
    const merged = mergeTurnReplyFiles(baseItems, showToolCalls);
    return raw ? compactRawHandoffItems(merged, showToolCalls) : merged;
  }, [baseItems, raw, showToolCalls]);
  const earlier = useMemo(() => earlierAnswers(messages), [messages]), fixes = useMemo(() => fixLines(messages), [messages]), drawnFrom = useMemo(() => drawFrom ? Math.max(0, items.findIndex((item) => item.kind === "message" ? item.message.id === drawFrom : item.messages.some((row) => row.id === drawFrom))) : 0, [items, drawFrom]);
  const newestMessageId = messages.at(-1)?.id, rowKeys = useMemo(() => transcriptRowKeys(messages), [messages]), strips = useMemo(() => workingFileStrips(messages), [messages]);
  let newestUserMessageId: string | undefined;
  for (let i = messages.length - 1; i >= 0 && !newestUserMessageId; i--) {
    if (messages[i]!.role === "user" && !messages[i]!.waitContinuation) newestUserMessageId = messages[i]!.id;
  }
  const focusedId = focus && !focus.consumed ? focus.messageId : null;
  const unreadIds = useMemo(() => unreadMessageIds(messages, unreadDividerId), [messages, unreadDividerId]);
  let dividerPlaced = false;
  const rowLayout = useMemo(() => simpleRowLayout(items, { botId, showToolCalls, unreadIds }), [items, unreadIds, showToolCalls, botId]), layout = simple ? rowLayout : null;
  const durations = useMemo(() => simple ? turnDurations(messages) : null, [messages, simple]);
  const stepChip = useCallback((step: Message) => <div key={step.id} className="contents" data-mid={step.id}><ActivityChip message={step} place={place} subagents={subagentsFor(step)} /></div>, [place, subagentsFor]);
  const dividerAbove = (rows: readonly Message[]) => {
    if (!unreadIds || dividerPlaced || !rows.some((row) => unreadIds.has(row.id))) return null;
    dividerPlaced = true;
    return <NewMessagesDivider fading={unreadDividerFading} />;
  };
  return (
    <PeerMessagesContext value={transcript}>
      {items.map((item, i) => {
        if (i < drawnFrom) return null;
        const previous = items[i - 1], prev = previous && (previous.kind === "message" ? previous.message : previous.messages.at(-1));
        const first = item.kind === "message" ? item.message : item.messages[0];
        const newDay = needsStamp(prev, first, simple), divider = dividerAbove(item.kind === "message" ? [item.message] : item.messages);
        if (item.kind === "turn" || item.kind === "run") {
          if (!showToolCalls) return divider && <div key={item.id} className="contents">{divider}</div>;
          const forceOpen = item.messages.some((step) => step.id === focusedId);
          return (
            <div key={item.id} className="contents">
              {newDay && <DaySeparator at={first.at} today={today} simple={simple} />}
              {divider}
              {item.kind === "turn"
                ? <TurnNarrationRun label={item.label} title={t("chat.run.showSteps")} forceOpen={forceOpen} steps={item.messages} step={stepChip} />
                : <ActivityRun messages={item.messages} forceOpen={forceOpen}>{item.messages.map(stepChip)}</ActivityRun>}
            </div>
          );
        }
        if (item.kind === "handoffs") {
          const forceOpen = item.messages.some((step) => step.id === focusedId);
          return (
            <div key={item.id} className={cn("contents", layout?.tucks[i] && "-mt-1")}>
              {newDay && <DaySeparator at={first.at} today={today} simple={simple} />}
              {divider}
              <RawHandoffGroup messages={item.messages} forceOpen={forceOpen} renderRow={stepChip} />
            </div>
          );
        }
        const m = item.kind === "files" ? item.messages[0]! : item.message;
        const row = (() => {
          if (isCancelledTranscriptRow(m)) {
            return (
              <CancelledTurnRow
                onRetry={m.id === lookups.retryableId && canRetryLast ? onRegenerate : undefined} name={m.tool?.name} stoppedBy={m.stoppedBy}
              />
            );
          }
          switch (richRowKind(m)) {
            case "secret":
              return m.secret ? <LazySecretRequestCard botId={botId} botName={botName} color={botColor} threadId={threadId} message={m} /> : null;
            case "signin":
              return m.signIn ? <LazySignInRequestCard botId={botId} botName={botName} color={botColor} threadId={threadId} message={m} /> : null;
            case "connector":
              return m.connector ? <LazyConnectorCard botId={botId} color={botColor} threadId={threadId} message={m} /> : null;
            case "options":
              return optionsCardRow({ message: m, transcript, botId, botName, botColor: bots.find((one) => one.id === m.inbox?.from.botId)?.color ?? botColor, threadId, asker: bots.find((one) => one.id === (m.inbox?.from.botId ?? botId)), compact: simple });
            case "widget":
            case "app":
              return <RichMessageRow botId={botId} botName={botName} threadId={threadId} message={m} />;
            case "routine.run":
              return <RoutineRunRow message={m} botId={botId} />;
            case "call":
              return m.call ? <LazyCallRecordRow message={m} transcript={transcript} botName={botName} threadId={threadId} busy={busy} hasMore={hasMore} /> : null;
            case "activity": {
              if (m.dataResult) return <DataResultChip message={m} />;
              if (isStatusActivity(m)) return <StatusActivityRow message={m} />;
              if (m.tool && failedTurnCause(m.tool.name) !== null) {
                return (
                  <FailedTurnRow
                    tool={m.tool} messageAt={m.at}
                    engine={engine}
                    botId={botId}
                    threadId={threadId}
                    onRetry={m.id === lookups.retryableId && canRetryLast ? onRegenerate : undefined}
                  />
                );
              }
              if (!showToolCalls && !m.comm && !m.threadRef && !m.relay && !m.checkBack && !m.dataResult) return null;
              return <ActivityChip message={m} place={place} subagents={subagentsFor(m)} />;
            }
            case "digest": case "subagent":
              return showToolCalls && m.kind === "digest" ? <DigestChip message={m} canPutBack={canReact} onRedo={canRetryLast && redo && m.turnId === redo.turnId ? redo.run : undefined} /> : null;
            case "compaction":
              return <CompactionChip message={m} onNewChat={m.id === lookups.newChatHintId && canReact ? () => dispatch({ type: "newTask", botId }) : undefined} />;
            case "screen":
              return <ScreenFrame threadId={threadId} message={m} />;
            default: {
              if (m.media) return <MediaRow message={m} strips={strips} threadId={threadId} />; if (m.publishedPage || m.template) return m.template ? <LazyTemplateChatCard message={m} botId={botId} threadId={threadId} /> : <PublishedPageCard message={m} />;
              const peer = peerLine(m) ?? peerRequest(m, botId);
              const user = m.role === "user" && !peer;
              if (!user && (isPureLeakedSystemHarnessMessage(m.text) || isPureThoughtMessage(m.text)) && !m.attachments?.length) return null;
              return teammateNamed(m, botId, bots, (
                <Bubble
                  message={m}
                  emerging={m.id === emergingId}
                  eagerAttachments={m.id === newestMessageId || m.id === newestUserMessageId}
                  joinAbove={layout?.joins[i]?.above}
                  joinBelow={layout?.joins[i]?.below}
                  timeBelow={rowLayout.timeBelow[i]}
                  workedFor={durations?.get(m.id)}
                  editing={editingId === m.id}
                  pinned={m.id === pinnedMessageId}
                  versions={lookups.editVersions(m)}
                  onStartEdit={onStartEdit}
                  onCancelEdit={onCancelEdit}
                  onSubmitEdit={onSubmitEdit}
                  onRegenerate={m.id === lastBotTextId && !m.automation && canRetryLast ? onRegenerate : undefined}
                  replyTarget={lookups.replyTarget(m)}
                  onReply={onReply} forked={forked.has(m.id)} earlierRound={earlier.get(m.id)} fixListOpen={fixes.get(m.id)} fileGroup={item.kind === "files" ? item.messages : undefined} replyFiles={item.kind === "bundle" ? item.fileMessages : undefined}
                  steerContinued={m.steered ? laterBotText(transcript, m.id) : false}
                />
              ));
            }
          }
        })();
        if (!row) return divider && <div key={rowKeys.get(m.id) ?? m.id} className="contents">{divider}</div>;
        const deferPaint = shouldDeferRowPaint({ index: i, total: items.length, messageId: m.id, focusedId: focus?.messageId, editingId, emergingId, live: isLiveReply(m) });
        return (
          <div key={rowKeys.get(m.id) ?? m.id} className={deferPaint ? "chat-row-cv flex flex-col gap-3" : "contents"} style={transcriptRowPerfStyle(m, deferPaint)} data-mid={m.id} data-tuck={layout?.tucks[i] ? "" : undefined}>
            {newDay && <DaySeparator at={m.at} today={today} simple={simple} />}
            {divider}
            {m.automation && !(m.kind === "widget" && m.automation.copyOf && prev?.automation?.runId === m.automation.runId) && <AutomationCaption message={m} line={m.automation} botId={botId} />}{m.inbox && <InboxCaption message={m} />}
            <StreamingReplyContext value={isLiveReply(m)}>{row}</StreamingReplyContext>{!isRemotePwaMode() && m.role === "bot" && m.kind === "text" && <PublishedSiteCards message={m} />}{m.inbox?.answers && <InboxAnswers message={m} />}{m.inbox && <InboxCardSlot threadId={threadId} messageId={m.id} />}{m.setupOffer && <SetupOffer botId={botId} threadId={threadId} message={m} transcript={transcript} />}{m.savedSteps && <SavedStepsChip botId={botId} message={m} />}
          </div>
        );
      })}
    </PeerMessagesContext>
  );
});

const CHATHEAD_PILL = `flex min-w-0 items-center gap-2 rounded-full py-0.5 pl-1.5 text-ink ${ELEVATED_FLOAT}`;

export const ChatView = memo(function ChatView({ bot: profile, inForkPanel = false, extraMoreItems }: { bot: Bot; inForkPanel?: boolean; extraMoreItems?: SidebarMenuItem[] }) {
  const bot = useMemo(() => currentTaskBot(profile), [profile]);
  const state = useStoreSelector((s) => ({ computerStart: s.computerStarts[profile.id], mascotMotion: s.mascotMotion?.botId === profile.id ? s.mascotMotion : null, instances: s.instances, config: s.config, focusMessage: s.focusMessage, forkPanelOpen: s.forkPanel !== null, settingsOpen: s.settingsOpen, computerOpen: s.computerOpen, error: s.error, notice: s.notice, liveCall: s.liveCall }), sameFields), dispatch = useStoreDispatch(), store = useStoreRef();
  const onCallBotId = useOnCall();
  const liveMedia = useLiveMedia();
  const hasLiveMediaForBot = liveMedia.botId === bot.id && liveMedia.threadId === bot.threadId && (isLiveCallRunning(liveMedia.phase) || Boolean(liveMedia.notice));
  const hasServerLiveCallForBot = Boolean(
    state.liveCall &&
    state.liveCall.status !== "ending" &&
    state.liveCall.status !== "ended" &&
    state.liveCall.botId === bot.id &&
    state.liveCall.threadId === bot.threadId &&
    state.liveCall.callId !== liveMedia.callId,
  );
  const showLiveCallBar = hasLiveMediaForBot || hasServerLiveCallForBot;
  const showCallOverlay = onCallBotId === bot.id && !(liveMedia.botId === bot.id && isLiveCallRunning(liveMedia.phase));
  const showThreads = useShowThreads();
  const remoteClient = isRemoteClientSession();
  const remotePwa = isRemotePwaMode();
  const { dragProps: headerDragProps, noDragStyle: headerNoDragStyle } = useCaptionChrome();
  const composerDockRef = useRef<HTMLDivElement>(null);
  const composerDock = useComposerDockPad(composerDockRef);
  // An opened page fills the messages area, between the header and the message box, which stays usable.
  const [pagePane, setPagePane] = useState<HTMLDivElement | null>(null);
  const advanced = useAdvancedMode(), raw = useRawPresentation(), phone = useMediaQuery(PHONE_LAYOUT);
  const phoneMenu = phone && !remoteClient;
  const simpleHead = (!advanced && !remoteClient) || remotePwa;
  const memoryAlert = useMemoryLimitLabel(bot.id, Boolean(bot.busy), state.settingsOpen);
  const canWrite = useCanWriteIn(bot.threadId, bot.yourAccess), mayWrite = canWrite !== false;

  const computerStarting = computerStartLine(state.computerStart, bot.name); useScreensWhile(Boolean(computerStarting));
  const mascotMotion = state.mascotMotion;
  const [findOpen, setFindOpen] = useState(false);
  const { selectReply, clearReply, consumeReply, restoreReply } = useReplyDraft(
    bot.threadId,
    `bot:${bot.id}:${bot.threadId}`,
    bot.messages,
  );
  useEffect(() => setFindOpen(false), [bot.id, bot.threadId]);
  useChatFindRequests(bot.threadId, findOpen, setFindOpen);
  useChatFindShortcut(inForkPanel, state.forkPanelOpen, setFindOpen);

  const { messages: allMessages, activeLeafId } = bot;
  const replyId = replyDraft(bot.threadId) ?? null;
  const replyTo = replyId ? allMessages.find((message) => message.id === replyId && canReplyToMessage(message)) ?? null : null;
  const messages = useMemo(() => visibleMessages({ messages: allMessages, activeLeafId }), [allMessages, activeLeafId]);
  const lookups = useMemo(() => transcriptLookups(allMessages, messages), [allMessages, messages]);
  const liveTools = useLiveToolIds(messages, bot);
  const recordedRun = useMemo(() => runSteps(messages, liveTools), [messages, liveTools]);
  const recordedRunCounts = runSummary(recordedRun);
  const engineSupportsAgents = Boolean(
    state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId)?.capabilities?.agentsMcp,
  );
  const canSaveRun =
    skillAuthoringEnabled(state.config) && engineSupportsAgents && recordedRunCounts.passed > 0 && recordedRunCounts.running === 0 && recordedRunCounts.unverified === 0 && !bot.busy;
  const [runDismissed, setRunDismissed] = useState<ReadonlyMap<string, string>>(() => new Map());
  const lastRunStep = recordedRun.at(-1);
  const showRunCard = useShowRunCard();

  const showToolCalls = showToolCallsEnabled(state.config);
  const isRowVisible = useCallback(
    (message: Message) => isChatRowVisible(message, showToolCalls, bot.id),
    [showToolCalls, bot.id],
  );

  const {
    scrollRef,
    transcriptRef,
    topSentinelRef,
    transcriptKey,
    following, showJumpToLatest,
    windowedMessages, drawFrom,
    hiddenCount,
    laterCount,
    olderPending,
    showLater,
    jumpToLatest,
    scrollHandlers,
  } = useTranscriptViewport({
    ownerId: bot.id,
    threadId: bot.threadId,
    messages,
    pinOn: [bot.busy, composerDock.pad],
    hasMore: bot.hasMore, rests: staysInView, isRowVisible,
  });

  const waitingTarget = useMemo(() => activeWaitingTarget(messages, { busy: Boolean(bot.busy) }), [messages, bot.busy]);
  const openApprovals = useMemo(() => pendingApprovals(messages), [messages]);
  const oneHandedApproval = (phone || remotePwa) && canWrite !== false && isOneHandedApprovalEligible(openApprovals[0])
    ? openApprovals[0]
    : null;
  const suppressWaitingJump = Boolean(oneHandedApproval && waitingTarget?.messageId === oneHandedApproval.message.id);
  const waitingTargetDrawn = Boolean(waitingTarget && windowedMessages.some((message) => message.id === waitingTarget.messageId));
  const waitingFallback = isBlockingWait(bot) && !waitingTarget && bot.hasMore === true;
  const jumpToWaiting = useCallback(() => {
    if (waitingTarget) dispatch({ type: "focusMessage", threadId: bot.threadId, messageId: waitingTarget.messageId });
    else if (waitingFallback) dispatch({ type: "switchTask", botId: bot.id, threadId: bot.threadId, whole: true, focusWait: true });
  }, [waitingTarget, waitingFallback, dispatch, bot.id, bot.threadId]);

  const lastBotTextId = useMemo(
    () => regenerateTarget(messages, bot.id),
    [messages, bot.id],
  ); const unreadDivider = useUnreadDivider({ threadId: bot.threadId, messages, following });

  const bots = useStoreSelector((s) => s.bots, sameDrawnBots);
  const teammates = useTeammates(); const mentionPeers = useMemo(() => [...bots.filter((peer) => peer.id !== bot.id), ...teammates.peers], [bots, bot.id, teammates]);
  const focus = state.focusMessage?.threadId === bot.threadId ? state.focusMessage : null;
  const tts = state.config?.tts;
  const localVoice = localSystemVoiceActive();
  const locale = activeLocale();
  const busy = Boolean(bot.busy);
  const stoppedAt = useStoppedAt(bot.threadId);
  const openedAt = useThreadOpenedAt(bot.threadId);
  const headerBeat = useMotionBeat(mascotMotion?.kind, mascotMotion?.nonce ?? 0), headerMotion = (headerBeat && mascotMotion?.kind) || "none";
  const headerAnimated = headerBeat || busy;
  const branch = useRef(messages); branch.current = messages;
  const onBranch = useCallback((messageId: string) => branch.current.some((m) => m.id === messageId), []);
  const colorMine = useColorUserBubbles();
  const bubbleStyle = useMemo(() => raw ? rawUserBubbleStyle(bot.color, Boolean(bot.defaultBot)) : colorMine ? userBubbleStyle(bot.color, { flat: !advanced }) : undefined, [colorMine, bot.color, bot.defaultBot, advanced, raw]);
  const hasMore = Boolean(bot.hasMore);
  const speakerViewer = useSpeakerViewer();
  const rows = useMemo<ChatRows>(
    () => ({ botId: bot.id, threadId: bot.threadId, botName: bot.name, botColor: bot.color, voiceId: bot.voice, tts, localVoice, playbackRate: bot.voicePlaybackRate ?? tts?.playbackRate ?? 1, hasMore, bots, mentionPeers, mentionPerson: { profileName: state.config?.profile?.name }, focus, showToolCalls, locale, dispatch, onBranch, bubbleStyle, conversational: isConversational(bot.replyStyle), simple: !advanced, raw, canReact: mayWrite, openedAt, speakerViewer, phone }),
    [bot.id, bot.threadId, bot.name, bot.color, bot.voice, bot.voicePlaybackRate, tts, localVoice, hasMore, bots, mentionPeers, state.config?.profile?.name, focus, showToolCalls, locale, dispatch, onBranch, bubbleStyle, bot.replyStyle, advanced, raw, mayWrite, openedAt, speakerViewer, phone],
  );
  const currentTask = bot.tasks?.find((task) => task.threadId === bot.threadId), place = effectivePlace(bot, currentTask), team = state.config?.team, privateChat = Boolean(team) && (currentTask?.private === true || isNewChatThread(bot.threadId) || (ownChatStarted(bot.threadId) && !currentTask?.shared)), ownHelper = Boolean(team) && !privateChat && Boolean(bot.defaultBot?.person), sharedChat = Boolean(team) && !privateChat && !ownHelper;
  const mayAct = useMayAct();
  const needsInputStop = useThreadNeedsInputStop(bot.id, bot.threadId, bot.activity,
    !bot.busy && !bot.waitingForTeammates && canWrite !== false && (!sharedChat || mayAct(currentTask?.askedBy)), stoppedAt);

  const [editingId, setEditingId] = useState<string | null>(null);
  useEffect(() => setEditingId(null), [bot.id, bot.threadId]);
  const startEdit = useCallback((id: string) => setEditingId(id), []);
  const cancelEdit = useCallback(() => setEditingId(null), []);
  const submitEdit = useCallback(
    (messageId: string, text: string) => {
      setEditingId(null); // closes the editor first — a double Enter can't fork twice
      dispatch({ type: "editMessage", botId: bot.id, threadId: bot.threadId, messageId, text });
    },
    [bot.id, bot.threadId, dispatch],
  );
  const [lastUserMessage, lastTypedMessage] = useMemo(() => {
    const said = messages.filter((m) => m.role === "user" && m.kind === "text" && !peerLine(m));
    return [said.at(-1), said.findLast((m) => !m.reaction && !m.waitContinuation)];
  }, [messages]);
  const lastTypedMessageHasAttachments = useMemo(() => {
    if (!lastTypedMessage?.text) return false;
    const cited = splitTranscriptCitations(lastTypedMessage.text);
    const attached = splitTranscriptAttachments(cited.display);
    return cited.citations.length > 0 || attached.images.length > 0 || attached.files.length > 0;
  }, [lastTypedMessage]);

  const lastMessage = lastNonReceipt(messages);
  const live = useTurnLive(bot.threadId), now = useTurnNow(bot, messages, lastMessage, live), awaiting = useAwaitingTurn(bot.threadId, lastMessage, Boolean(bot.busy));
  const toolInFlight = (lastMessage?.kind === "activity" && lastMessage.tool?.ok === undefined) || Boolean(live.status && live.status.activity !== "thinking" && live.status.activity !== "reply");
  // The mascot and its status line show from the send and stay for the whole turn; only its end hides them, never a timer.
  const waiting = bot.busy ? bot.activity !== "waiting-on-you" && showWorkingDots(bot.busy, lastMessage, undefined, live.ended) : awaiting;
  const wasWaiting = useRef(false);
  const [popping, setPopping] = useState<string | null>(null);
  const poppingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (poppingTimer.current) clearTimeout(poppingTimer.current);
  }, []);
  useLayoutEffect(() => {
    if (poppingTimer.current) clearTimeout(poppingTimer.current);
    poppingTimer.current = null;
    wasWaiting.current = false;
    setPopping(null);
  }, [bot.id]);
  useEffect(() => {
    wasWaiting.current = waiting;
  }, [waiting]);
  useLayoutEffect(() => {
    if (lastMessage?.role !== "bot" || lastMessage.kind !== "text" || !wasWaiting.current) return;
    const messageId = lastMessage.id;
    if (poppingTimer.current) clearTimeout(poppingTimer.current);
    setPopping(messageId);
    poppingTimer.current = setTimeout(() => {
      poppingTimer.current = null;
      setPopping((current) => current === messageId ? null : current);
    }, 520);
  }, [lastMessage?.id, lastMessage?.role, lastMessage?.kind]);
  const hasDirectWorkers = useStoreSelector((s) => selectActiveWorkers(s.bots, bot.id, bot.threadId).some((w) => !w.elsewhere));
  const teammatesWorking = !advanced && !bot.busy && Boolean(bot.waitingForTeammates) && !hasDirectWorkers;
  const presenceVisible = waiting || popping !== null || teammatesWorking, sharedRun = useSharedRun(bot, advanced, now.pack);
  const lastShownRow = windowedMessages.findLast((message) => !quietRow(message, showToolCalls));
  const presenceUnderBubble = useHasLiveReply(bot.threadId) || Boolean(lastShownRow && isBotTextRow(lastShownRow, bot.id));
  const announcement = useMemo((): TranscriptSnapshot => {
    const approval = pendingApprovals(messages)[0];
    return {
      busy: Boolean(bot.busy),
      reply: latestReply(messages, () => bot.name),
      failure: latestFailure(messages, () => bot.name),
      approval: approval ? { id: approval.requestId, name: bot.name } : undefined,
    };
  }, [messages, bot.busy, bot.name]);
  const [busySince, setBusySince] = useState<number | null>(null);
  useEffect(() => {
    setBusySince(bot.busy ? bot.turnStartedAt ?? Date.now() : null);
  }, [bot.busy, bot.id, bot.threadId, bot.turnStartedAt]);

  const { regenerate, redo } = useRunAgain(messages, lastUserMessage, bot, dispatch);

  const currentLink = profile.tasks?.find((task) => task.threadId === bot.threadId)?.link;
  const threadLink = useMemo(() => mayWrite
    ? { link: currentLink, assign: (link: string | null) => dispatch({ type: "updateTask", botId: bot.id, threadId: bot.threadId, patch: { link } }) }
    : null, [mayWrite, currentLink, bot.id, bot.threadId, dispatch]);

  const routineRun = useThreadRoutineRun(bot.id, bot.threadId);
  // A run inside its own results conversation (a wait finishing in this chat) is no execution thread: no banner.
  const routineExecution = routineRun && (routineRun.resultsThreadId ?? routineRun.sourceThreadId) !== bot.threadId ? routineRun : undefined;
  const resultsThreadId = routineExecution?.resultsThreadId ?? routineExecution?.sourceThreadId;
  const canOpenResults = useStoreSelector((s) => Boolean(resultsThreadId) && [...s.bots, ...s.groups].some((owner) => owner.threadId === resultsThreadId || owner.tasks?.some((task) => task.threadId === resultsThreadId)));
  const rawComputerDirect = raw && !remoteClient;
  const openBotOverview = (event?: MouseEvent<HTMLButtonElement>) => {
    if (remoteClient) { dispatch({ type: "toggleSettings", open: true }); return; }
    if (!state.computerOpen) rememberComputerPanelOpen({ botId: bot.id, opener: event?.currentTarget ?? null, tabs: event?.detail === 0 });
    requestComputerPanelView(bot.id, "computer", state.computerOpen && event?.detail === 0);
    dispatch({ type: "toggleComputer", open: true });
  };
  const signInHelp = useStoreSelector((s) => s.computerControl?.[bot.id]?.help ?? null);
  const activeScreen = liveScreenTool(messages, liveTools, place);
  const activeScreenPlace = activeScreen?.place ?? (signInHelp?.place === "browser" ? "browser" : signInHelp && isComputerPlace(place) ? place : null);
  const activeScreenReason = activeScreen
    ? toolStepLabel(activeScreen.tool)
    : signInHelp ? t("signIn.title") : null;
  const computerButton = !isRemotePwaMode() && (!phoneMenu || rawComputerDirect) && <ChatComputerButton
    rawDirect={rawComputerDirect}
    open={state.computerOpen}
    live={activeScreenPlace !== null}
    liveReason={activeScreenReason}
    onClick={(event) => {
      if (!state.computerOpen) {
        const openBrowser = activeScreenPlace === "browser";
        rememberComputerPanelOpen({ botId: bot.id, opener: event.currentTarget, tabs: event.detail === 0, browser: openBrowser });
        if (openBrowser) requestComputerPanelView(bot.id, "browser", false);
      }
      dispatch({ type: "toggleComputer" });
    }}
  />;

  return (
    <ThreadLinkContext value={threadLink}>
    <main data-look="chat" data-direct-chat="" data-raw-chat={raw ? "" : undefined} className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      <GlassScrollFrame className="flex-1 [--glass-tint:var(--color-app)]">
      {/* z-[25]: above the room set-up card (z-20). */}
      <GlassBar edge="top" fade={!remoteClient || phone || remotePwa} data-chathead-float={simpleHead ? "" : undefined} className="z-[25]">
      <div
        {...headerDragProps} data-look="chat-header"
        className={cn(
          // A container query never matches the container itself, so the row that wraps is the child below.
          "@container/chathead",
          simpleHead ? "px-5 pt-2.5 pb-2.5" : "px-5 py-3 pl-11 md:pl-5",
          MOBILE_DRAWER_HEADER_PADDING_CLASS,
        )}
      >
        <div data-chathead-row className={cn("flex items-center justify-between", phone || remotePwa ? "gap-2" : "@max-[30rem]/chathead:flex-wrap @max-[30rem]/chathead:gap-y-1 @min-[30rem]/chathead:grid @min-[30rem]/chathead:grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(max-content,1fr)]")}>
        <div data-chathead-identity className={cn("flex min-w-0 items-center gap-2", phone || remotePwa ? "flex-1" : "@max-[30rem]/chathead:basis-full @min-[30rem]/chathead:col-start-2 @min-[30rem]/chathead:justify-self-center", simpleHead && phone && !remotePwa && "justify-center")} style={headerNoDragStyle}>
          {simpleHead ? (
            <ChatHeadPill
              bot={bot}
              memoryAlert={memoryAlert}
              avatar={{ state: stateForBot({ ...bot, messages }), motion: headerMotion, motionKey: mascotMotion?.nonce ?? 0, animated: headerAnimated }}
              privacy={privateChat ? { kind: "private" } : ownHelper ? { kind: "ownHelper" } : sharedChat && team ? { kind: "shared", team: team.name, onlyPeopleAdded: bot.onlyPeopleAdded, department: sharedDepartmentName(bot), sharedWith: currentTask?.sharedWith?.name } : null}
              remoteClient={remoteClient}
              onBackToMain={() => openBot(dispatch, profile, false)}
              onToggle={remoteClient ? () => dispatch({ type: "toggleSettings", open: !state.settingsOpen, section: !state.settingsOpen && memoryAlert ? "memory" : undefined }) : openBotOverview}
            />
          ) : advanced ? (
            <div data-chathead-pill className={cn(CHATHEAD_PILL, "pr-1")}>
              <button
                type="button"
                onClick={openBotOverview}
                className="flex shrink-0 items-center justify-center rounded-full"
                title={t("chat.openProfile")}
                aria-label={t("chat.openProfileAria", { name: bot.name })}
              >
                <BotAvatar
                  bot={bot}
                  state={stateForBot({ ...bot, messages })}
                  size={24}
                  motion={headerMotion}
                  motionKey={mascotMotion?.nonce ?? 0}
                  animated={headerAnimated}
                />
              </button>
              <RenameTitle
                key={bot.id}
                value={bot.name}
                onCommit={(name) => {
                  if (remoteClient) {
                    void api(`/api/bots/${bot.id}/profile`, { method: "PATCH", body: JSON.stringify({ name }) })
                      .then(({ bot: updated }) => dispatch({ type: "botPatched", bot: updated }))
                      .catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }));
                  } else {
                    dispatch({ type: "updateBot", botId: bot.id, patch: { name } });
                  }
                }}
                onActivate={openBotOverview}
                showEditButton
                className="truncate text-[14px] font-semibold text-ink"
                editButtonClassName="size-6 rounded-full"
                inputClassName="max-w-[220px] rounded-full bg-inset px-2 py-0.5 text-[14px] font-semibold"
              />
              {memoryAlert && <MemoryLimitMark label={memoryAlert} onOpen={() => dispatch({ type: "toggleSettings", open: true, section: "memory" })} />}{chiefOfStaffBadge(bot)}
            </div>
          ) : (
            <button
              type="button"
              data-chathead-pill data-tour="bot-pill"
              onClick={openBotOverview}
              title={t("chat.openProfile")}
              aria-label={t("chat.openProfileAria", { name: bot.name })}
              className={cn("group flex h-9 min-w-0 items-center gap-2.5 rounded-full py-0.5 pl-2 pr-3.5 text-ink", ELEVATED_FLOAT, ELEVATED_HOVER)}
            >
              <BotAvatar bot={bot} state={stateForBot({ ...bot, messages })} size={24}
                motion={headerMotion} motionKey={mascotMotion?.nonce ?? 0} animated={headerAnimated} />
              <span className="min-w-0 truncate whitespace-nowrap text-[14px] font-medium text-ink">{bot.name}</span>
              {memoryAlert && <MemoryLimitMark label={memoryAlert} />}{chiefOfStaffBadge(bot)}
              <ChevronRight size={14} aria-hidden="true" className="-ml-2.5 w-0 shrink-0 text-ink-secondary opacity-0 transition-[width,margin,opacity] duration-150 group-hover:ml-0 group-hover:w-3.5 group-hover:opacity-100 group-focus-visible:ml-0 group-focus-visible:w-3.5 group-focus-visible:opacity-100" />
            </button>
          )}
          {!remotePwa && !phone && !simpleHead && <ChatHeadRole bot={bot} />}<span role="status" className="sr-only" data-chathead-status>{bot.busy ? t("sidebar.preview.working") : ""}</span>{!remotePwa && !simpleHead && privateChat && <TeamPrivateHeader />}{!remotePwa && !simpleHead && ownHelper && <TeamOwnHelperHeader />}{!remotePwa && !simpleHead && sharedChat && team && <TeamSharedHeader team={team} onlyPeopleAdded={bot.onlyPeopleAdded} department={sharedDepartmentName(bot)} sharedWith={currentTask?.sharedWith?.name} />}
          {!remotePwa && !simpleHead && !bot.busy && bot.waitingForTeammates && <span className="truncate text-[12px] text-ink-secondary" role="status">{t("chat.teammatesWorking")}</span>}
          {!remotePwa && (advanced || remoteClient) && awayFromMainThread(profile, showThreads) && (
            <button
              type="button"
              data-chathead-back
              onClick={() => openBot(dispatch, profile, false)}
              className="shrink-0 whitespace-nowrap rounded-full bg-raised px-2.5 py-0.5 text-[12px] font-medium text-ink-secondary hover:bg-raised-hover hover:text-ink"
            >
              {t("chat.backToMainThread")}
            </button>
          )}
        </div>
        <div
          data-chathead-controls
          className={cn("flex shrink-0 items-center gap-2", !phone && !remotePwa && "@max-[30rem]/chathead:ml-auto @max-[30rem]/chathead:justify-end @min-[30rem]/chathead:col-start-3 @min-[30rem]/chathead:justify-self-end", !phone && !remotePwa && !rawComputerDirect && "@max-[30rem]/chathead:flex-wrap")}
        >{sharedChat && <ThreadPresenceFaces threadId={bot.threadId} />}
          {!remotePwa && !simpleHead && (bot.busy || bot.waitingForTeammates || needsInputStop) && (
            <ChatStopButton onClick={() => dispatch({ type: "interrupt", botId: bot.id, threadId: bot.threadId })} />
          )}
          <ThreadContextWarning key={`context:${bot.id}:${bot.threadId}`} bot={bot} messages={messages} />
          {phone && !remotePwa && <UsageAlert engine={bot.modelSelection?.instanceId} model={bot.modelSelection?.model} />}
          {!remotePwa && (!phone || remoteClient) && (!raw || remoteClient) && <LazyModelPicker key={bot.threadId} bot={bot} threadId={bot.threadId} folded={state.settingsOpen || state.computerOpen} />}
          {!remotePwa && <LiveCallChip currentBotId={bot.id} onOpen={(botId, threadId) => openThread(dispatch, { botId, threadId }, store.state(), showThreads)} />}{!phoneMenu && !remotePwa && <WatchScreenButton botId={bot.id} messages={messages} liveTools={liveTools} place={place} />}
          {!remotePwa && <PinnedMessagesMenu
            key={`pinned:${bot.threadId}`}
            pins={pinnedPreview(messages, bot.pinnedMessageId, bot.name)}
            triggerClassName={cn(ELEVATED_FLOAT, ELEVATED_HOVER)}
            onJump={(messageId) => dispatch({ type: "focusMessage", threadId: bot.threadId, messageId })}
            onUnpin={remoteClient ? undefined : () => dispatch({ type: "updateTask", botId: bot.id, threadId: bot.threadId, patch: { pinnedMessageId: "" } })}
          />}
          {computerButton}
          <HeaderMiniAppsButton />
          {!remotePwa && <HeaderShare key={`share:${bot.id}`} bot={bot} />}{!remotePwa && !inForkPanel && (!raw || remoteClient) && bot.yourAccess !== "view" && <NewThreadHeaderButton botId={bot.id} />}{phoneMenu || remotePwa ? <ChatMoreMenu key={`more:${bot.threadId}`} bot={bot} phoneHeader extraItems={extraMoreItems} /> : (advanced || remoteClient) && <ChatHeaderMenu key={`menu:${bot.threadId}`} bot={bot} />}
        </div>
        </div>
      </div>

      {(advanced || remoteClient) && !remotePwa && <BotActivityPicker bot={bot} />}{privateChat && team && <TeamPrivateFirstLine key={team.id} team={team} />}
      {routineExecution && <div className="mx-5 mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[12px] text-ink-secondary">
        <span className="min-w-0 flex-1 truncate">{t("routines.executionDetails", { name: routineExecution.routineName })}</span>
        {canOpenResults && resultsThreadId && <button type="button" onClick={() => openThread(dispatch, { botId: bot.id, threadId: resultsThreadId }, store.state(), showThreads)} className="rounded px-2 py-1 text-accent hover:bg-raised">{t("routines.results.back")}</button>}
        <button type="button" onClick={() => dispatch({ type: "showRoutines", section: "logs", routineId: routineExecution.routineId, botId: bot.id })} className="rounded px-2 py-1 hover:bg-raised hover:text-ink">{t("routines.logs")}</button>
      </div>}
      {findOpen && <LazyChatFindBar key={`find:${bot.threadId}`} threadId={bot.threadId} inForkPanel={inForkPanel} onClose={() => setFindOpen(false)} />}

      <ChatErrorBanner message={state.error} onDismiss={() => dispatch({ type: "error", message: null })} />
      <ChatNotice notice={state.notice} threadId={bot.threadId} />
      </GlassBar>

      <div
        ref={scrollRef}
        data-chat-transcript-scroll=""
        className="glass-scroller h-full overflow-x-hidden overflow-y-auto overscroll-y-contain px-5 max-md:px-3 [overflow-anchor:none]" data-top-fade={simpleHead ? "" : undefined}
        {...composerDock.cut({ scrollPaddingBottom: composerDock.pad })}
        {...scrollHandlers}
      >
        <div
          ref={transcriptRef}
          // Simple mode spaces groups 16px apart, Advanced 12px.
          data-simple-rows={advanced ? undefined : ""}
          className="glass-scroller-content chat-column relative flex w-full flex-col gap-3 data-[simple-rows]:gap-4"
          style={{ paddingBottom: composerDock.pad }}
          role="log"
          // off: a polite log re-reads every tick and chip while the bot works; TranscriptAnnouncer speaks once when
          // done.
          aria-live="off"
          aria-label={t("chat.conversationWith", { name: bot.name })}
        >
          <div
            ref={topSentinelRef}
            data-transcript-top-sentinel=""
            className={cn(
              "flex w-full items-center justify-center gap-2 text-xs text-ink-tertiary",
              olderPending
                ? "py-3"
                : hiddenCount > 0 || bot.hasMore
                  ? "h-2 pointer-events-none"
                  : "pointer-events-none absolute top-0 left-0 h-0 overflow-hidden",
            )}
            aria-hidden={!olderPending}
          >
            {olderPending && (
              <>
                <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-accent border-t-transparent" />
                <span>{t("chat.loadingEarlier")}</span>
              </>
            )}
          </div>
          {windowedMessages.length === 0 && !bot.busy && <EmptyChat key={`empty:${bot.id}`} bot={bot} />}
          <ChatRowsContext.Provider value={rows}><TeamMemorySavesContext value={savesToTeamMemory(bot, Boolean(team))}><LiveToolsContext value={liveTools}><ChatBusyContext value={busy}><PagePaneContext value={pagePane}><TranscriptImageQueueProvider threadId={bot.threadId} messages={messages}>
            <MessagesList
              messages={windowedMessages} drawFrom={drawFrom}
              transcript={messages}
              lookups={lookups}
              place={place}
              pinnedMessageId={bot.pinnedMessageId}
              today={localDay(Date.now())}
              editingId={editingId}
              lastBotTextId={lastBotTextId}
              emergingId={popping}
              canRetryLast={!bot.busy && Boolean(lastUserMessage && !lastUserMessage.waitContinuation) && sharedRun.mayAct(lastUserMessage?.sender)}
              redo={redo}
              engine={state.instances.find((i) => i.instanceId === bot.modelSelection.instanceId)}
              unreadDividerId={unreadDivider.messageId}
              unreadDividerFading={unreadDivider.fading}
              onStartEdit={startEdit}
              onCancelEdit={cancelEdit}
              onSubmitEdit={submitEdit}
              onRegenerate={regenerate}
              onReply={selectReply}
            />
          </TranscriptImageQueueProvider></PagePaneContext></ChatBusyContext></LiveToolsContext></TeamMemorySavesContext></ChatRowsContext.Provider>
          {stopNoticeDue(messages, stoppedAt, busy) && <CancelledTurnRow name={PERSON_STOPPED_TURN_NAME} />}
          {laterCount > 0 && (
            <div className="flex justify-center pb-14" data-show-later-row="">
              <button
                onClick={showLater}
                className="ui-pill"
              >
                {t("chat.showLater", { count: laterCount })}
              </button>
            </div>
          )}
          {computerStarting && (
            <div className="flex justify-start">
              <div className="ui-pill">
                <WorkingDots size={3.5} />
                {computerStarting}
              </div>
            </div>
          )}
          <TurnPresence
            avatar={
              <BotAvatar
                bot={bot}
                state={toolInFlight ? "working" : "thinking"}
                size={advanced ? 36 : 28}
                forward={false}
                lookAround={1}
                trackPointer={false}
              />
            }
            simple={!advanced}
            className={cn(!advanced && presenceUnderBubble && SIMPLE_STACKED)}
            label={teammatesWorking ? t("chat.teammatesWorking", undefined, now.pack) : sharedRun.label}
            visible={presenceVisible} strictStatus threadId={bot.threadId}
            {...now}
            phrases={teammatesWorking ? undefined : now.phrases}
            seed={`${bot.id}:${bot.threadId ?? ""}:${busySince ?? ""}`}
            answering={popping !== null}
            since={busySince} reserve={windowedMessages.length > 0}
          />{presenceVisible && sharedRun.line}{isNewChatThread(bot.threadId) && <NewChatUnsent botId={bot.id} />}
        </div>
      </div>

      <TranscriptAnnouncer threadKey={transcriptKey} snapshot={announcement} />
      <div ref={setPagePane} data-page-pane-slot className="contents" style={{ "--page-pane-bottom": `${composerDock.box}px` } as CSSProperties} />

      <div ref={composerDockRef} className="pointer-events-none absolute inset-x-0 bottom-0 z-[2] chat-column-dock">
      {advanced && lastRunStep && showRun(recordedRun) && showRunCard && runDismissed.get(transcriptKey) !== lastRunStep.id && (
        <div className="flex justify-end px-5 pb-2">
          <VerifyCard
            key={transcriptKey}
            steps={recordedRun}
            canSave={canSaveRun}
            skill={runSkill(messages, recordedRun)}
            onDismiss={() => setRunDismissed((current) => new Map(current).set(transcriptKey, lastRunStep.id))}
            onSave={() => {
              appendComposerDraft(`bot:${bot.id}:${bot.threadId}`, skillPrompt(recordedRun, askText(messages)));
              composerDockRef.current?.querySelector("textarea")?.focus();
            }}
          />
        </div>
      )}
      {showJumpToLatest && (
        <div className="relative">
          <JumpToLatestButton onClick={jumpToLatest} className="pointer-events-auto bottom-2" />
        </div>
      )}
      {!suppressWaitingJump && (
        <WaitingJumpBar target={waitingTarget} fallbackWaiting={waitingFallback} drawn={waitingTargetDrawn} scrollRef={scrollRef} transcriptRef={transcriptRef} onJump={jumpToWaiting} />
      )}
      {oneHandedApproval && (
        <OneHandedApprovalBar
          key={`one-hand:${oneHandedApproval.requestId}`}
          pending={oneHandedApproval}
          count={openApprovals.length}
          threadId={bot.threadId}
          bot={profile}
          onJumpToCard={() => dispatch({ type: "focusMessage", threadId: bot.threadId, messageId: oneHandedApproval.message.id })}
        />
      )}
      <ActiveWorkersStrip key={`workers:${bot.threadId}`} botId={bot.id} threadId={bot.threadId} canStop={canWrite !== false} />
      {canWrite !== false && <NoAiLine bot={bot} messages={messages} />}
      {showLiveCallBar && <LazyLiveCallBar bot={bot} />}
      {showCallOverlay && <LazyCallOverlay bot={bot} />}
      {canWrite === false ? (
        <NewConversationInstead key={`no-write:${bot.id}`} bot={bot} onNew={() => dispatch({ type: "newTask", botId: bot.id })} />
      ) : (
      <Composer
        inPanel={inForkPanel}
        key={bot.threadId}
        bot={profile}
        needsInputStop={needsInputStop}
        replyTo={replyTo}
        replyDraftId={replyId}
        onClearReply={clearReply}
        onConsumeReply={consumeReply}
        onRestoreReply={restoreReply}
        onEditLast={lastTypedMessage && !lastTypedMessageHasAttachments && !bot.busy && !lastTypedMessage.id.startsWith("optimistic-")
          ? () => setEditingId(lastTypedMessage.id)
          : undefined}
      />
      )}
      {canWrite !== false && !remotePwa && (
      <LazyCitationSelectionToolbar
        key={`${bot.id}:${bot.threadId}`}
        viewportRef={scrollRef}
        onAdd={(citation, send) => addCitationToDraft(`bot:${citation.source.ownerId}:${citation.source.threadId}`, citation, send)}
      />
      )}
      </div>
      </GlassScrollFrame>

    </main>
    </ThreadLinkContext>
  );
});
