import { groupDisplayName } from "@/lib/group-name";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { useActiveLocale } from "@/lib/use-active-locale";
import { useShowThreads } from "@/lib/thread-preferences";
import { Square } from "lucide-react";
import {
  formatTime,
  openThread,
  type Bot,
  type Group,
  type Message,
} from "@/state/store";
import { sameFields, sameItems, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useStoreRef } from "@/state/store-ref"; import { localSystemVoiceActive } from "@/lib/local-voice";
import { RoomTextMessage } from "./RoomTextMessage";
import { BotAvatar } from "./Avatar";
import { ScreenFrame } from "./ScreenFrame";
import { TranscriptImageQueueProvider } from "./TranscriptImageQueue";
import { RoomHoldsBanner } from "./RoomHoldsBanner";
import { TurnPresence } from "./TurnPresence";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { CompactionChip, DigestChip } from "./DigestChip";
import { roomActivityVisible } from "@/lib/room-activity";
import { StatusActivityRow } from "@/components/StatusActivityRow";
import { botTextShowsSpeaker, laterTextOwns, runShowsSpeaker } from "@/lib/room-speaker"; import { roomAddressees } from "@/lib/room-addressees";
import { defaultResponderName, groupResponseHint, jevRoomRoutingOn } from "@/lib/group-routing";
import { MessageBoundary } from "./ChatView";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useCanReact } from "./Reactions";
import { ClusterLabel } from "./RoomClusterLabel";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { CancelledTurnRow } from "./CancelledTurnRow";
import { isCancelledTranscriptRow } from "../../shared/client-cancel";
import { roomRetryRequest } from "@/lib/room-retry";
import { CitationSelectionToolbar } from "./CitationUI";
import { RoomComposer } from "./bot-access/RoomComposer";
import { ChatErrorBanner, ChatNotice } from "./ChatErrorBanner";
import { RoomContextWarnings } from "./ContextWarning"; import { RoomChiefAbsent } from "./RoomChiefAbsent";
import { ChatFindBar } from "./ChatFindBar";
import { isPureLeakedSystemHarnessMessage } from "../../shared/system-message-guard.ts";
import { isPureThoughtMessage } from "../../shared/thought-tags.ts";
import { ConnectorCard } from "./ConnectorCard";
import { SecretRequestCard } from "./SecretRequestCard";
import { SignInRequestCard } from "./SignInRequestCard";
import { hasRoutineExecutionTask, RoutineRunCard } from "./RoutineRunCard";
import { GoalRunCard } from "./GoalRunCard";
import { ThreadGoals } from "./ThreadGoals";
import { OptionCard } from "./OptionCard";
import { GroupCallOverlay } from "./GroupCallView";

import { ApprovalCard } from "./ApprovalCard";
import { isQuestionCard, QuestionCard } from "./QuestionCard";
import { ManageMembersPanel } from "./ManageMembersPanel";
import { groupActivityRuns, isStatusActivity, roomTurnFolds } from "@/lib/activity-runs";
import { TurnNarrationRun } from "./TurnNarrationRun";
import { ActivityRun } from "./ActivityRun";
import { useLiveToolIds } from "@/hooks/use-live-tool-ids";
import { roomNeedsSetup } from "@/lib/room-setup";
import { useComposerDockPad } from "@/lib/composer-dock";
import { GlassBar, GlassScrollFrame } from "./GlassScrollFrame";
import { awaitedMemberId, showWorkingDots } from "@/lib/turn-tail";
import { turnNowPhrases } from "@/lib/live-activity"; import { activePlanSummary, hasPriorityLiveStatus } from "@/lib/chat-live-status"; import { runningStep } from "@/lib/now-steps"; import { useTurnLive } from "@/state/turn-status"; import { isLiveReply, roomLiveSpeaker, StreamingReplyContext, useLiveRow, useLiveTranscriptLayout } from "@/state/live-reply";
import { useTranscriptViewport } from "@/hooks/use-transcript-viewport"; import { staysInView } from "../../shared/person-wait";
import { useUnreadDivider } from "@/hooks/use-unread-divider";
import { unreadMessageIds } from "@/lib/unread-divider";
import { NewMessagesDivider } from "./NewMessagesDivider";
import { addCitationToDraft, replyDraft, useReplyDraft } from "@/lib/drafts";
import { canReplyToMessage } from "@/lib/replies";
import { type CitationAttachment } from "@/lib/citations";
import { highlightCitationSource } from "@/lib/citations-dom";
import { latestFailure, latestReply, type TranscriptSnapshot } from "@/lib/transcript-announcer";
import { pendingApprovals } from "./PendingApproval";
import { DataResultChip } from "./DataResultChip"; import { PublishedPageCard } from "./PublishedPageCard"; import { LazyTemplateChatCard } from "./lazy-overlays"; import { RoomRichRow } from "./RichMessageRow";
import { TranscriptAnnouncer } from "./TranscriptAnnouncer";
import { dayLabel, localDay } from "@/lib/transcript-derivations";
import { roomThreadAttention, roomThreadRunningIds, roomThreadSpeakerId, roomThreadWorking } from "@/lib/room-threads";
import { RoomQueueList } from "./RoomQueueList";
import { JumpToLatestButton } from "./JumpToLatestButton";
import { isRoomRowVisible } from "./chat-bubble";
import { activeWaitingTarget, WaitingJumpBar } from "./WaitingJumpBar";
import { useTeammates } from "@/state/team-people";
import { RoomWorkingFolder } from "./RoomWorkingFolder";
import { RoomBulletin } from "./RoomBulletin";
import { RoomHeader } from "./RoomHeader";
import { RoomSetup } from "./RoomSetup";
import { useChatFindRequests, useChatFindShortcut } from "@/lib/chat-find";
import { simpleRoomHeader } from "@/lib/room-panel"; import { isRemoteClientSession, isRemotePwaMode } from "@/lib/pwa-transport";
import { transcriptRowKeys } from "@/lib/transcript-row-keys";
import { RoomToolChip } from "./RoomToolChip";
export { RoomToolChip } from "./RoomToolChip";

// One shared empty list: a fresh [] makes every memoized chip redraw on each transcript change.
const NO_SUBAGENTS: readonly import("../../shared/subagents").SubagentRecord[] = [];
const subagentsOf = (messages: readonly Message[], step: Message) => {
  const matches = messages.filter((candidate) =>
    candidate.kind === "subagent" && candidate.turnId === step.turnId && candidate.subagent?.parentItemId === step.tool?.itemId);
  return matches.length ? matches.map((candidate) => candidate.subagent!) : NO_SUBAGENTS;
};

/** A text message's speaker; one still streaming names whom it @-mentions as its words arrive. */
function TextSpeakerLabel({ threadId, message, bot, members, transcript, teammates, locale }: { threadId: string; message: Message; bot?: Bot; members: Bot[]; transcript: Message[]; teammates: Parameters<typeof roomAddressees>[3]; locale: string }) {
  const m = useLiveRow(threadId, message);
  return m.from ? <ClusterLabel bot={bot} name={m.from.name} color={m.from.color} to={roomAddressees(m, members, transcript, teammates)} locale={locale} /> : null;
}

export const Transcript = memo(function Transcript({
  group,
  members,
  locale, localVoice = false,
  messages: saved,
  transcript,
  emergingId,
  unreadDividerId = null,
  unreadDividerFading = false,
  compact = false,
  timestampBelow = false,
  onReply,
}: {
  group: Group;
  members: Bot[];
  locale: string; localVoice?: boolean;
  messages: Message[];
  transcript: Message[];
  emergingId?: string | null;
  unreadDividerId?: string | null;
  unreadDividerFading?: boolean;
  compact?: boolean;
  timestampBelow?: boolean;
  onReply: (message: Message) => void;
}) {
  const dispatch = useStoreDispatch(), store = useStoreRef(), config = useStoreSelector((s) => s.config), focus = useStoreSelector((s) => s.focusMessage);
  const phone = useMediaQuery(PHONE_LAYOUT);
  const showThreads = useShowThreads();
  const showToolCalls = showToolCallsEnabled(config);
  const canReact = useCanReact(group.threadId); const teammatePeers = useTeammates().peers;
  const memberOf = (id?: string) => members.find((b) => b.id === id), speakingNow = roomThreadSpeakerId(group, group.threadId);
  const messages = useLiveTranscriptLayout(group.threadId, saved, transcript, useMemo(() => roomLiveSpeaker(members, speakingNow), [members, speakingNow]));
  const folds = useMemo(() => roomTurnFolds(messages), [messages, locale]);
  const items = useMemo(() => groupActivityRuns(messages.filter(message =>
    !folds.hiddenIds.has(message.id) &&
    (message.kind !== "activity" || roomActivityVisible(message, showToolCalls)))), [messages, showToolCalls, folds]);
  let newestMessageId: string | undefined;
  let newestUserMessageId: string | undefined;
  for (let i = messages.length - 1; i >= 0 && (!newestMessageId || !newestUserMessageId); i--) {
    const candidate = messages[i]!;
    if (!newestMessageId && candidate.kind === "text") newestMessageId = candidate.id;
    if (!newestUserMessageId && candidate.role === "user") newestUserMessageId = candidate.id;
  }
  const roomBusy = roomThreadWorking(group, group.threadId);
  let retryableId: string | undefined;
  let retryableIndex = -1;
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const candidate = transcript[index];
    if (candidate && candidate.kind !== "digest" && candidate.kind !== "compaction") {
      retryableId = candidate.id;
      retryableIndex = index;
      break;
    }
  }
  const retryRequest = useMemo(() => {
    const newest = transcript[retryableIndex];
    return newest && isCancelledTranscriptRow(newest) ? roomRetryRequest(transcript, retryableIndex) : null;
  }, [transcript, retryableIndex]);
  const liveTools = useLiveToolIds(transcript, { busy: roomBusy, turnStartedAt: group.turnStartedAt });
  const retryRoom = useCallback(() => {
    if (!retryRequest || roomBusy) return;
    dispatch({
      type: "sendGroup",
      groupId: group.id,
      text: retryRequest.text,
      threadId: group.threadId,
      mode: retryRequest.mode,
      ...(retryRequest.replyToId ? { replyToId: retryRequest.replyToId } : {}),
    });
  }, [dispatch, group.id, group.threadId, retryRequest, roomBusy]);
  const focusedId = focus && !focus.consumed && focus.threadId === group.threadId ? focus.messageId : null;
  const byId = useMemo(() => new Map(transcript.map((message) => [message.id, message])), [transcript]);
  const transcriptById = useRef(byId);
  useLayoutEffect(() => { transcriptById.current = byId; }, [byId]);
  const navigateCitation = useCallback(async (citation: CitationAttachment) => {
    const { ownerType, messageId } = citation.source;
    if (ownerType !== "group" || !transcriptById.current.has(messageId)) return false;
    dispatch({ type: "focusMessage", threadId: group.threadId, messageId });
    return highlightCitationSource(citation, group.threadId);
  }, [dispatch, group.threadId]);
  const textRow = (message: Message, emerging: boolean, eager: boolean) => (
    <RoomTextMessage groupId={group.id} threadId={group.threadId} dm={Boolean(group.dm)} pinned={group.pinnedMessageId === message.id} working={roomBusy} timestampBelow={timestampBelow}
      message={message} members={members} replyTarget={message.replyToId ? byId.get(message.replyToId) : undefined}
      emerging={emerging} eager={eager} onReply={onReply} onNavigateCitation={navigateCitation} canReact={canReact} phone={phone} locale={locale} localVoice={localVoice} />
  );
  const unreadIds = useMemo(() => unreadMessageIds(messages, unreadDividerId), [messages, unreadDividerId]);
  // A send keeps one row from its optimistic stand-in to the server's copy (lib/transcript-row-keys).
  const rowKeys = useMemo(() => transcriptRowKeys(messages), [messages]);
  let dividerPlaced = false;
  const dividerAbove = (rows: readonly Message[]) => {
    if (!unreadIds || dividerPlaced || !rows.some((row) => unreadIds.has(row.id))) return null;
    dividerPlaced = true;
    return <NewMessagesDivider fading={unreadDividerFading} />;
  };
  return (
    <>
      {items.map((item, i) => {
        const previous = items[i - 1];
        const prev = previous && (previous.kind === "run" ? previous.messages.at(-1) : previous.message);
        const first = item.kind === "run" ? item.messages[0] : item.message;
        const newDay = !prev || localDay(prev.at) !== localDay(first.at);
        const divider = dividerAbove(item.kind === "run" ? item.messages : [item.message]);
        if (item.kind === "run") {
          if (!showToolCalls) return divider && <div key={item.id} className="contents">{divider}</div>;
          const cluster = runShowsSpeaker(items, i, showToolCalls);
          return (
            <div key={item.id} className="contents">
              {newDay && (
                <div className="py-3 text-center text-[13px] text-ink-secondary">
                  {dayLabel(first.at)} {formatTime(first.at)}
                </div>
              )}
              {divider}
              {first.from && cluster && (
                <ClusterLabel bot={memberOf(first.from.botId)} name={first.from.name} color={first.from.color} locale={locale} />
              )}
              <ActivityRun messages={item.messages} forceOpen={item.messages.some((step) => step.id === focusedId)}>
                {item.messages.map((step) => (
                  <div key={step.id} className="contents" data-mid={step.id}>
                    <RoomToolChip message={step} threadId={group.threadId} live={liveTools.has(step.id)} locale={locale} subagents={subagentsOf(messages, step)} />
                  </div>
                ))}
              </ActivityRun>
            </div>
          );
        }
        const m = item.message;
        const user = m.role === "user";
        const newCluster = !prev || prev.role !== m.role || prev.from?.botId !== m.from?.botId || Boolean(prev.comm) || newDay;
        const routineOwner = m.kind === "routine.run" ? memberOf(m.from?.botId) : undefined;
        const routineExecutionThreadId = m.routineRun?.executionThreadId;
        const routineTarget = routineOwner && hasRoutineExecutionTask(routineOwner.tasks, routineExecutionThreadId)
          ? { botId: routineOwner.id, threadId: routineExecutionThreadId }
          : undefined;
        const canRetryRoom = m.id === retryableId && retryRequest !== null && !roomBusy;
        const row = isCancelledTranscriptRow(m) ? (
          <CancelledTurnRow onRetry={canRetryRoom ? retryRoom : undefined} />
        ) :
          m.kind === "secret" && m.secret && m.from?.botId ? (
            <SecretRequestCard botId={m.from.botId} color={m.from.color} threadId={group.threadId} message={m} />
          ) : m.kind === "signin" && m.signIn && m.from?.botId ? (
            <SignInRequestCard botId={m.from.botId} botName={m.from.name} color={m.from.color} threadId={group.threadId} message={m} />
          ) : m.kind === "connector" && m.connector && m.from?.botId ? (
            <ConnectorCard botId={m.from.botId} color={m.from.color} threadId={group.threadId} message={m} />
          ) : m.kind === "options" && isQuestionCard(m.card) ? (
            <div className="flex justify-start">
              <MessageBoundary fallbackText={m.card?.subtitle || m.card?.title || ""}>
                <QuestionCard threadId={group.threadId} asker={memberOf(m.from?.botId)} message={m} />
              </MessageBoundary>
            </div>
          ) : m.kind === "options" && m.card?.requestId && m.card.tool ? (
            <div className="flex justify-start">
              <MessageBoundary fallbackText={m.card.subtitle || m.card.title || ""}>
                <ApprovalCard bot={memberOf(m.from?.botId)} message={m} threadId={group.threadId} compact={compact} />
              </MessageBoundary>
            </div>
          ) : m.kind === "options" && m.card && m.from?.botId ? (
            <div className="flex justify-start">
              <MessageBoundary fallbackText={m.card.subtitle || m.card.title || ""}>
                <OptionCard botId={m.from.botId} threadId={group.threadId} groupId={group.id} message={m} />
              </MessageBoundary>
            </div>
          ) : m.kind === "goal.run" ? (
            <div className="flex justify-start">
              <GoalRunCard message={m} />
            </div>
          ) : m.kind === "routine.run" ? (
            <div className="flex justify-start">
              <RoutineRunCard
                message={m}
                onOpen={routineTarget
                  ? () => openThread(dispatch, routineTarget, store.state(), showThreads)
                  : undefined}
              />
            </div>
          ) : m.kind === "activity" && m.tool ? (
            roomActivityVisible(m, showToolCalls) ? (
              m.dataResult ? <DataResultChip message={m} /> : isStatusActivity(m) ? <StatusActivityRow message={m} /> : <RoomToolChip message={m} roomId={group.id} threadId={group.threadId} live={liveTools.has(m.id)} locale={locale} subagents={subagentsOf(messages, m)} />
            ) : null
          ) : m.kind === "screen" ? (
            <ScreenFrame threadId={group.threadId} message={m} />
          ) : m.kind === "compaction" ? (
            <CompactionChip message={m} />
          ) : m.kind === "digest" ? (
            showToolCalls ? <DigestChip message={m} /> : null
          ) : (m.kind === "app" || m.kind === "widget") && m.from ? <RoomRichRow message={m} from={m.from} threadId={group.threadId} groupId={group.id} /> : m.template ? <LazyTemplateChatCard message={m} /> : m.publishedPage ? <PublishedPageCard message={m} /> : m.kind === "text" && (m.text || m.attachments?.length || isLiveReply(m)) ? (
            !user && (isPureLeakedSystemHarnessMessage(m.text) || isPureThoughtMessage(m.text)) && !m.attachments?.length ? null : (
              textRow(m, m.id === emergingId, m.id === newestMessageId || m.id === newestUserMessageId)
            )
          ) : null;
        if (!row) return divider && <div key={rowKeys.get(m.id) ?? m.id} className="contents">{divider}</div>;
        const fold = folds.byTerminalId.get(m.id);
        return (
          <div key={rowKeys.get(m.id) ?? m.id} className="contents" data-mid={m.id}>
            {newDay && (
              <div className="py-3 text-center text-[13px] text-ink-secondary">
                {dayLabel(m.at)} {formatTime(m.at)}
              </div>
            )}
            {divider}
            {m.from && m.kind === "text" && botTextShowsSpeaker(items, i) ? (
              <TextSpeakerLabel threadId={group.threadId} message={m} bot={memberOf(m.from.botId)} members={members} transcript={transcript} teammates={teammatePeers} locale={locale} />
            ) : m.from && !user && m.kind !== "text" && newCluster && !(m.kind === "activity" && m.comm) && !laterTextOwns(items, i, m.from.botId, m.at) && (
              <ClusterLabel bot={memberOf(m.from.botId)} name={m.from.name} color={m.from.color} locale={locale} />
            )}
            {fold && (
              <TurnNarrationRun
                label={fold.label}
                forceOpen={fold.messages.some((note) => note.id === focusedId)}
              >
                {fold.messages.map((note) => (
                  <div key={note.id} className="contents" data-mid={note.id}>{textRow(note, false, false)}</div>
                ))}
              </TurnNarrationRun>
            )}
            <StreamingReplyContext value={isLiveReply(m)}>{row}</StreamingReplyContext>
          </div>
        );
      })}
    </>
  );
});

export function GroupView({ group, inForkPanel = false }: { group: Group; inForkPanel?: boolean }) {
  const state = useStoreSelector(
    (s) => ({ hasForkPanel: Boolean(s.forkPanel), error: s.error, notice: s.notice, config: s.config }),
    sameFields,
  );
  const locale = useActiveLocale();
  const members = useStoreSelector(
    (s) => group.memberIds.map((id) => s.bots.find((b) => b.id === id)).filter((b): b is Bot => Boolean(b)),
    sameItems,
  );
  const dispatch = useStoreDispatch();
  const remoteClient = isRemoteClientSession();
  const remotePwa = isRemotePwaMode();
  const phone = useMediaQuery(PHONE_LAYOUT);
  const composerDockRef = useRef<HTMLDivElement>(null);
  const composerDock = useComposerDockPad(composerDockRef);
  const [folderOpen, setFolderOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const { selectReply, clearReply, consumeReply, restoreReply } = useReplyDraft(
    group.threadId,
    `group:${group.id}:${group.threadId}`,
    group.messages,
  );
  const replyId = replyDraft(group.threadId) ?? null;
  const replyTo = replyId ? group.messages.find((message) => message.id === replyId && canReplyToMessage(message)) ?? null : null;
  const membersTriggerRef = useRef<HTMLButtonElement>(null);
  const closeMembers = useCallback(() => setMembersOpen(false), []);
  useEffect(() => setFindOpen(false), [group.threadId]);
  useChatFindRequests(group.threadId, findOpen, setFindOpen);
  useChatFindShortcut(inForkPanel, state.hasForkPanel, setFindOpen);

  const speaker = members.find((b) => b.id === group.busyBotId);
  const threadWorking = roomThreadWorking(group, group.threadId);
  const threadSpeakerId = roomThreadSpeakerId(group, group.threadId);
  const runningSpeakers = useMemo(() => {
    const ids = roomThreadRunningIds(group, group.threadId);
    const ordered = threadSpeakerId ? [threadSpeakerId, ...ids.filter((id) => id !== threadSpeakerId)] : ids;
    return ordered.map((id) => members.find((member) => member.id === id)).filter((member): member is Bot => Boolean(member));
  }, [group, members, threadSpeakerId]);
  const setupPending = !remoteClient && roomNeedsSetup(group);
  const advancedMode = useAdvancedMode();
  const simpleHeader = simpleRoomHeader({ advanced: advancedMode, remoteClient, group, setupPending });

  const lastGroupMessage = group.messages.at(-1);
  const toolInFlight = lastGroupMessage?.kind === "activity" && lastGroupMessage.tool?.ok === undefined;
  const live = useTurnLive(group.threadId), activity = turnNowPhrases(live.status, lastGroupMessage);
  const planSummary = hasPriorityLiveStatus(live) ? null : activePlanSummary(live.ended ? undefined : live.plan);
  const awaited = members.find(
    (b) => b.id === awaitedMemberId(threadWorking, group.busyBotId, lastGroupMessage),
  );
  const waiting =
    Boolean(speaker && showWorkingDots(true, group.messages.at(-1), speaker.id, live.ended)) || awaited !== undefined;
  const waitsOnPerson = roomThreadAttention(group, group.tasks?.find((task) => task.threadId === group.threadId) ?? group, members).waiting;
  const wasWaiting = useRef(false);
  const [popping, setPopping] = useState<{ id: string; botId?: string } | null>(null);
  const poppingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (poppingTimer.current) clearTimeout(poppingTimer.current);
  }, []);
  useLayoutEffect(() => {
    if (poppingTimer.current) clearTimeout(poppingTimer.current);
    poppingTimer.current = null;
    wasWaiting.current = false;
    setPopping(null);
  }, [group.id, group.threadId]);
  useEffect(() => {
    wasWaiting.current = waiting;
  }, [waiting]);
  useLayoutEffect(() => {
    if (lastGroupMessage?.role !== "bot" || lastGroupMessage.kind !== "text" || !wasWaiting.current) return;
    setPopping({
      id: lastGroupMessage.id,
      botId: lastGroupMessage.from?.botId,
    });
    const messageId = lastGroupMessage.id;
    if (poppingTimer.current) clearTimeout(poppingTimer.current);
    poppingTimer.current = setTimeout(() => {
      poppingTimer.current = null;
      setPopping((current) => current?.id === messageId ? null : current);
    }, 520);
  }, [
    lastGroupMessage?.id,
    lastGroupMessage?.role,
    lastGroupMessage?.kind,
    lastGroupMessage?.from?.botId,
  ]);
  const presenceVisible = waiting || popping !== null;
  const announcement = useMemo((): TranscriptSnapshot => {
    const approval = pendingApprovals(group.messages)[0];
    return {
      busy: threadWorking,
      reply: latestReply(group.messages, (m) => m.from?.name ?? groupDisplayName(group)),
      failure: latestFailure(group.messages, (m) => m.from?.name ?? groupDisplayName(group)),
      approval: approval
        ? { id: approval.requestId, name: approval.message.from?.name ?? speaker?.name ?? groupDisplayName(group) }
        : undefined,
    };
  }, [group.messages, threadWorking, group.name, speaker?.name]);
  const presenceSpeaker =
    speaker ?? awaited ?? members.find((member) => member.id === popping?.botId) ?? members[0];

  const showToolCalls = showToolCallsEnabled(state.config);
  const roomFoldHiddenIds = useMemo(() => roomTurnFolds(group.messages).hiddenIds, [group.messages]);
  const isRowVisible = useCallback(
    (message: Message) => isRoomRowVisible(message, showToolCalls, roomFoldHiddenIds),
    [showToolCalls, roomFoldHiddenIds],
  );

  const {
    scrollRef,
    transcriptRef,
    topSentinelRef,
    transcriptKey,
    following, showJumpToLatest,
    windowedMessages,
    hiddenCount,
    laterCount,
    olderPending,
    showLater,
    jumpToLatest,
    scrollHandlers,
  } = useTranscriptViewport({
    ownerId: group.id,
    threadId: group.threadId,
    messages: group.messages,
    pinOn: [group.busyBotId, group.working, composerDock.pad],
    transcriptShown: !setupPending,
    hasMore: group.hasMore, rests: staysInView, isRowVisible,
  });
  const waitingTarget = useMemo(() => activeWaitingTarget(group.messages, { busy: threadWorking, room: true }), [group.messages, threadWorking]);
  const waitingTargetDrawn = Boolean(waitingTarget && windowedMessages.some((message) => message.id === waitingTarget.messageId));
  const unreadDivider = useUnreadDivider({ threadId: group.threadId, messages: group.messages, following });

  useEffect(() => setFolderOpen(false), [group.id]);
  useEffect(() => setMembersOpen(false), [group.id]);

  return (
    <main data-look="chat" className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      {membersOpen && !remoteClient && !group.dm && (
        <ManageMembersPanel group={group} onClose={closeMembers} triggerRef={membersTriggerRef} />
      )}
      <GlassScrollFrame className="flex-1 [--glass-tint:var(--color-app)]">
      <GlassBar edge="top" fade={(!advancedMode && !remoteClient) || phone || remotePwa} className="z-[25]">
      <RoomHeader
        group={group}
        members={members}
        simple={simpleHeader}
        setupPending={setupPending}
        remoteClient={remoteClient}
        findOpen={findOpen}
        onToggleFind={() => setFindOpen((open) => !open)}
        onToggleFolder={() => setFolderOpen((open) => !open)}
        onOpenMembers={() => setMembersOpen(true)}
        membersTriggerRef={membersTriggerRef}
      />

      {findOpen && <ChatFindBar threadId={group.threadId} inForkPanel={inForkPanel} onClose={() => setFindOpen(false)} />}
      <ChatErrorBanner message={state.error} onDismiss={() => dispatch({ type: "error", message: null })} />
      <ChatNotice notice={state.notice} threadId={group.threadId} />
      {!setupPending && <RoomContextWarnings group={group} members={members} />}{!setupPending && !remoteClient && <RoomChiefAbsent group={group} />}

      {!setupPending && !group.dm && !remoteClient && state.config && group.defaultResponder.kind === "auto" && !jevRoomRoutingOn(state.config) && (
        <div className="w-full px-5">
          <p data-testid="room-jev-off" className="mb-1 px-2 text-[12px] text-ink-secondary">
            {t("room.responder.jevOffHint", { name: defaultResponderName(group, members) ?? t("room.responder.leadFallback") })}{" "}
            <button
              type="button"
              onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "decisionModel" })}
              className="cursor-pointer text-accent hover:underline"
            >
              {t("room.responder.jevOffOpen")}
            </button>
          </p>
        </div>
      )}

      {!setupPending && !group.dm && <RoomHoldsBanner group={group} members={members} />}

      {!setupPending && !simpleHeader && <RoomBulletin group={group} remoteClient={remoteClient} />}

      {!setupPending && folderOpen && !group.dm && (
        <div className="w-full px-5">
          <div className="mb-1">
            <RoomWorkingFolder group={group} />
          </div>
        </div>
      )}
      {advancedMode && <ThreadGoals key={group.threadId} thread={group} inForkPanel={inForkPanel} />}

      </GlassBar>

      <div
        ref={scrollRef}
        className="glass-scroller h-full overflow-x-hidden overflow-y-auto overscroll-y-contain px-5 max-md:px-3 [overflow-anchor:none]"
        {...composerDock.cut({ scrollPaddingBottom: composerDock.pad })}
        {...scrollHandlers}
      >
        {setupPending ? (
          <div className="flex min-h-full w-full items-center pb-8" style={{ paddingTop: "calc(var(--glass-top, 0px) + 2rem)" }}>
            <RoomSetup group={group} members={members} />
          </div>
        ) : (
        <div
          ref={transcriptRef}
          className="glass-scroller-content chat-column relative flex w-full flex-col gap-3"
          style={{ paddingBottom: composerDock.pad }}
          role="log"
          aria-live="off"
          aria-label={t("room.aria", { name: groupDisplayName(group) })}
        >
          {group.messages.length === 0 && (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 py-24 text-center">
              <div className="flex -space-x-2">
                {members.slice(0, 3).map((b) => (
                  <BotAvatar
                    key={b.id}
                    bot={b}
                    state="happy"
                    size={44}
                    motion="none"
                    motionKey={0}
                    animated={false}
                  />
                ))}
              </div>
              <div className="text-[17px] font-semibold text-ink">{groupDisplayName(group)}</div>
              <div className="max-w-[380px] text-[14px] text-ink-secondary">
                {groupResponseHint(group, members, { jevOn: jevRoomRoutingOn(state.config) })}
              </div>
            </div>
          )}
          <div
            ref={topSentinelRef}
            data-transcript-top-sentinel=""
            className={`flex w-full items-center justify-center gap-2 text-xs text-ink-secondary ${
              olderPending
                ? "py-3"
                : hiddenCount > 0 || group.hasMore
                  ? "h-2 pointer-events-none"
                  : "pointer-events-none absolute top-0 left-0 h-0 overflow-hidden"
            }`}
            aria-hidden={!olderPending}
          >
            {olderPending && (
              <>
                <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-accent border-t-transparent" />
                <span>{t("chat.loadingEarlier")}</span>
              </>
            )}
          </div>
          <TranscriptImageQueueProvider threadId={group.threadId} messages={group.messages}>
            <Transcript
              group={group}
              members={members}
              locale={locale} localVoice={localSystemVoiceActive()}
              messages={windowedMessages}
              transcript={group.messages}
              emergingId={popping?.id}
              unreadDividerId={unreadDivider.messageId}
              unreadDividerFading={unreadDivider.fading}
              compact={!advancedMode}
              timestampBelow={inForkPanel}
              onReply={selectReply}
            />
          </TranscriptImageQueueProvider>
          {laterCount > 0 && (
            <div className="flex justify-center pb-14" data-show-later-row="">
              <button
                onClick={showLater}
                className="rounded-full border border-hairline/40 bg-panel px-3 py-1 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink"
              >
                {t("chat.showLater", { count: laterCount })}
              </button>
            </div>
          )}
          {(speaker || presenceVisible) && (
            <TurnPresence
              avatar={
                runningSpeakers.length > 1 ? (
                  <div className="flex -space-x-2">
                    {runningSpeakers.slice(0, 4).map((member) => (
                      <BotAvatar
                        key={member.id}
                        bot={member}
                        state={toolInFlight && !awaited ? "working" : "thinking"}
                        size={32}
                        forward={false}
                        lookAround={1}
                        trackPointer={false}
                      />
                    ))}
                  </div>
                ) : (
                  <BotAvatar
                    bot={presenceSpeaker ?? { color: "green" }}
                    state={toolInFlight && !awaited ? "working" : "thinking"}
                    size={36}
                    forward={false}
                    lookAround={1}
                    trackPointer={false}
                  />
                )
              }
              visible={presenceVisible} threadId={waitsOnPerson ? undefined : group.threadId}
              stepCount={advancedMode ? live.toolSteps : undefined}
              phrases={planSummary ? [planSummary.text] : activity?.phrases}
              phase={planSummary?.phase ?? activity?.phase}
              size={activity?.size} hover={activity?.hover} quiet={live.status && "quiet" in live.status ? live.status.quiet : undefined} step={runningStep(group.messages, live)}
              seed={`${group.id}:${group.turnStartedAt ?? ""}:${speaker?.id ?? ""}`}
              answering={popping !== null}
              since={speaker ? group.turnStartedAt ?? null : null}
            />
          )}
          <RoomQueueList group={group} members={members} />
          {!group.dm && members.length > 1 && runningSpeakers.some((member) => !group.holds?.[member.id]) && (
            <div className="flex flex-wrap justify-start gap-1.5 pl-12">
              {runningSpeakers
                .filter((member) => !group.holds?.[member.id])
                .map((member) => (
                  <button
                    key={member.id}
                    type="button"
                    data-testid="room-stop-member"
                    onClick={() => dispatch({ type: "setGroupHold", groupId: group.id, botId: member.id, held: true })}
                    title={t("room.holds.stopTitle", { name: member.name })}
                    className="ui-pill"
                  >
                    <Square size={11} aria-hidden="true" />
                    <span>{t("room.holds.stop", { name: member.name })}</span>
                  </button>
                ))}
            </div>
          )}
        </div>
        )}
      </div>

      <TranscriptAnnouncer threadKey={transcriptKey} snapshot={announcement} />

      {showJumpToLatest && (
        <JumpToLatestButton onClick={jumpToLatest} style={{ bottom: composerDock.height + 8 }} />
      )}

      <div ref={composerDockRef} className="absolute inset-x-0 bottom-0 z-[2] chat-column-dock">
      <WaitingJumpBar target={waitingTarget} drawn={waitingTargetDrawn} scrollRef={scrollRef} transcriptRef={transcriptRef} onJump={() => { if (waitingTarget) dispatch({ type: "focusMessage", threadId: group.threadId, messageId: waitingTarget.messageId }); }} />
      <GroupCallOverlay group={group} members={members} />
      <RoomComposer
        key={group.threadId}
        group={group}
        members={members}
        locked={setupPending}
        replyTo={replyTo}
        replyDraftId={replyId}
        onClearReply={clearReply}
        onConsumeReply={consumeReply}
        onRestoreReply={restoreReply}
      />
      <CitationSelectionToolbar
        key={`${group.id}:${group.threadId}`}
        viewportRef={scrollRef}
        onAdd={(citation, send) => addCitationToDraft(`group:${citation.source.ownerId}:${citation.source.threadId}`, citation, send)}
      />
      </div>
      </GlassScrollFrame>
    </main>
  );
}
