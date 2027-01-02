import { directMessageSent, roomMessageSent } from "@/lib/product-events"; import { groupDisplayName } from "@/lib/group-name";
import { FollowConversationSide } from "./TeamSideSwitch";
import { useComposerDictation } from "@/lib/use-composer-dictation"; import { DismissWarning } from "./DismissWarning"; import { composerOrderStyle, useComposerLayout } from "@/lib/composer-layout"; import { SideQuestionDrawer, useComposerSideQuestion } from "./SideQuestionDrawer";
import { useSideQuestion } from "@/state/side-question";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { Mic, Paperclip, Square, X } from "lucide-react";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select"; import { useStoreRef } from "@/state/store-ref"; import { sameDrawnBots } from "@/lib/drawn-bots";
import { visibleMessages, currentTaskBot, type Bot, type Group, type Message } from "@/state/store";
import { cn } from "@/lib/cn"; import { useComposerFocusHandlers } from "@/lib/composer-focus"; import { tapHaptic } from "@/lib/haptics";
import { composerActionSizeClass, composerDockClass } from "@/lib/pwa-composer-dock";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { useMenuMotion } from "./MenuMotion";
import { ELEVATED_CARD, ELEVATED_FLOAT } from "./elevated";
import { cancelDraftImageUpload, uploadDraftImage } from "@/lib/composer-uploads";
import { intakeFilesWithNotice } from "@/lib/attach-notice";
import { activeLocale, t } from "@/lib/i18n";
import { useReactor } from "@/lib/cloud-guest";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useRawPresentation } from "@/lib/raw-presentation";
import { isDictationToggle, isMacPlatform } from "@/lib/keyboard-shortcuts";
import { applyComposerListKey } from "@/lib/composer-list";
import { imeComposing, sendKeyLabel, sendsMessage, useSendKey } from "@/lib/send-key";
import { alternateSend, alternateSendLabel, useFollowUpDefault } from "@/lib/follow-up"; import { followUpChoices, resolveFollowUp, type FollowUp } from "../../shared/follow-up";
import {
  draftRevision,
  appendDraftAttachments,
  changeDraftAttachmentPending,
  forgetFailedComposerSend,
  holdUnsentSend,
  markDraftEdited,
  saveDrafts,
  recoverFailedComposerSend,
  rememberFailedComposerSend,
  restoredSendId,
  restoredRequestText,
  useComposerDraft,
  useComposerChannelMode,
  useDraftAttachmentPending, useSendOnRequest, keepReadingPlaceFor,
  type ComposerSendSnapshot,
  type FailedComposerSend,
} from "@/lib/drafts";
import { inMentionSections, MentionMenu, teammateChoices, typedSpaceAgain, unmatchedMention, type MentionChoice } from "./MentionMenu"; import { useMentionApps } from "./use-mention-apps"; import { appsField } from "@/lib/app-mentions"; import { useTeammates } from "@/state/team-people"; import { hiddenFromSidebar, useViewerEmail } from "@/lib/default-bot"; import { useMayAct } from "./SharedQueueLine";
import { SlashCommandMenu } from "./SlashCommandMenu";
import { MentionTextarea, revealCaret } from "./MentionTextarea";
import { useUnsentSends } from "./use-unsent-sends";
import { ComposerAttachments, localPathForFile, pathForFile } from "./ComposerAttachments";
import { PointedChips } from "./app/PointedChips"; import { SetupRequestChip, setupRequestPlaceholder } from "./SetupOffer";
import { takePointedChips } from "@/lib/pointed-chips";
import { picturesForSend, takeAllPointed, usePickPictureIntake } from "@/lib/browser-picks";
import { openPageFor } from "@/lib/open-page";
import type { CitationAttachment } from "@/lib/citations";
import { PlaceChip } from "./PlaceChip";
import { ApprovalModeSelector } from "./ApprovalModeSelector";
import { approvalModeFor } from "../../shared/approval-mode";
import { useOnCall } from "@/lib/call";
import { isLiveCallRunning, useLiveMedia } from "@/lib/live-call-media";
import {
  appendPastedText,
  dataContextFor,
  discardUnplacedAttachments, discardUnsentUpload,
  composerShouldRefocus,
  composerTakesFocusOnOpen,
  imageBytesLeft,
  imageSlotsLeft,
  instanceTakesImages,
  replyTargetTakesFocus,
  releaseAttachmentImagePreview,
  type Attachment,
  type PasteAttachment,
} from "@/lib/composer-attachments";
import { goalCoordinatorForComposer, jevRoomRoutingOn, openTaskWorking, roomRouteForComposer, sameNameNotice, sideQuestionBotForComposer } from "@/lib/group-routing";
import { composerPlaceholder, sendLabels, SIMPLE_COMPOSER, SIMPLE_CONTROL, slotColors } from "./composer-simple"; import { ComposerSendButton } from "./ComposerSendButton"; import { ComposerContextMenu } from "./ComposerContextMenu"; import { useDevsEmailAsk } from "./DevsEmailDialog";
import { PendingApprovalActions, PendingApprovalPanel, pendingApprovals } from "./PendingApproval";
import { LazyCallButton, LazyGroupCallButton } from "./lazy-overlays";
import { ApprovalChip, ComposerFileInputs, ComposerPlusMenu, GoalToggle, TeachTaskButton } from "./ComposerPlusMenu";
import { PhonePlus } from "./PhonePlus";
import { useThreadApproval } from "./thread-approval";
import { useStackedField, useTallPill } from "./composer-wrap";
import { ComposerReplyStrip } from "./ReplyQuote";
import { escapeCancelsReply } from "@/lib/replies";
import { useThreadRefs } from "./ThreadRefs";
import { QueuedComposerMessages, composerSteerSupport, doubleEnterSteersQueue } from "./ComposerQueuedMessages";
import { useComposerQueuedMessages } from "./use-composer-queued-messages";
import { handleComposerPaste } from "./composer-paste";
import { skillAuthoringEnabled, skillReviewEnabled, supportsAgents } from "@/lib/feature-flags";
import { departmentChoices, mentionChoicesForQuery, mentionQueryAt, teamDepartmentChoices } from "@/lib/mentions"; import { mentionPicksFor, restoreMentionPicks } from "@/lib/mention-picks";
import { serializeThreadRefs } from "@/lib/thread-refs";
import {
  assembleComposerSlashCommands,
  composerSlashTrigger,
  goalTextFromComposer,
  initialSlashCommandIndex,
  builtInCommandText, scheduleTextFromComposer, sideQuestionFromComposer,
  replaceComposerSlashTrigger,
  type ComposerSlashCommand,
} from "@/lib/composer-commands";
import { useComposerThreadCommand } from "./use-composer-thread-command";
import { useSlashSkills } from "@/lib/use-slash-skills"; import { useSessionCommands } from "@/state/session-commands";
import { randomUuid } from "@/lib/random-uuid"; import { botSupportsImagesInComposer, isComposerLocked, isPwaOfflineDraftBlocked, prepareComposerSendPayload } from "@/lib/pwa-composer";
import { isRemotePwaMode } from "@/lib/pwa-transport";
import { RoomMessageSchedule } from "./RoomMessageSchedule";

type ComposerDraftSnapshot = ComposerSendSnapshot & { reply: Message | null };

export function Composer({
  bot: profile,
  group,
  members,
  onEditLast,
  replyTo,
  replyDraftId,
  onClearReply,
  onConsumeReply,
  inPanel,
  onRestoreReply,
  locked: setupLocked = false,
  needsInputStop = false,
}: {
  bot?: Bot;
  group?: Group;
  members?: Bot[];
  onEditLast?: () => void;
  replyTo?: Message | null;
  replyDraftId?: string | null;
  onClearReply?: () => void;
  onConsumeReply?: () => void;
  inPanel?: boolean;
  onRestoreReply?: (message: Message, threadId: string) => void;
  locked?: boolean;
  needsInputStop?: boolean;
}) {
  const bot = profile ? currentTaskBot(profile) : undefined;
  const state = useStoreSelector((s) => ({ instances: s.instances, config: s.config, departmentMeta: s.departmentMeta, offlineCached: Boolean(s.cachedHydrated && !s.connected && !isRemotePwaMode()), cachedHydrated: s.cachedHydrated, queued: s.pendingQueued[group?.threadId ?? bot?.threadId ?? ""] }), sameFields), dispatch = useStoreDispatch(), store = useStoreRef(), bots = useStoreSelector((s) => s.bots, sameDrawnBots);
  const locked = isComposerLocked({ setupLocked, awaitingThreadSnapshot: bot?.awaitingThreadSnapshot, cachedHydrated: state.cachedHydrated });
  const { threads, currentBotId } = useThreadRefs();
  const advanced = useAdvancedMode();
  const raw = useRawPresentation();
  const singleRow = useMediaQuery(PHONE_LAYOUT);
  const remotePwa = isRemotePwaMode();
  const simpleDock = !advanced && !singleRow;
  const sendKey = useSendKey(); const followUpDefault = useFollowUpDefault();
  const sendLabel = sendKeyLabel(sendKey); const devsEmail = useDevsEmailAsk();
  const remoteClient = window.ogb?.remoteClient?.active === true;
  const threadId = group?.threadId ?? bot?.threadId ?? "";
  const currentGroupTask = group?.tasks?.find((task) => task.threadId === threadId);
  const groupBusyBotId = currentGroupTask?.busyBotId ?? (currentGroupTask?.working ? group?.busyBotId : (group?.threadId === threadId ? group?.busyBotId : null));
  const groupWorking = group ? openTaskWorking(group) : false;
  const busy = group ? Boolean(groupWorking || groupBusyBotId) : Boolean(bot?.busy);
  const steerInstanceId = group
    ? members?.find((member) => member.id === groupBusyBotId)?.modelSelection.instanceId
    : bot?.modelSelection.instanceId;
  const steerCapabilities = state.instances.find((i) => i.instanceId === steerInstanceId)?.capabilities;
  const steerSupport = composerSteerSupport(state.instances, steerInstanceId), canSteer = steerSupport === "yes";
  const composerTask = profile?.tasks?.find((task) => task.threadId === threadId);
  // Visible branch only: an approval left on an abandoned branch must not block the composer.
  const approvals = pendingApprovals(group ? group.messages : bot ? visibleMessages(bot) : []);
  const approval = approvals[0];
  const blocking = Boolean(approval && !approval.message.card?.computerAsk);
  const asker = useStoreSelector((s) => s.bots.find((one) => one.id === approval?.message.inbox?.from.botId)), approvalBot = group
    ? members?.find((member) => member.id === approval?.message.from?.botId) ??
      members?.find((member) => member.id === groupBusyBotId)
    : asker ?? bot;
  const busyName = group
    ? (members?.find((b) => b.id === groupBusyBotId)?.name ??
      (groupWorking ? t("composer.busy.team") : t("composer.busy.aBot")))
    : (bot?.name ?? t("composer.busy.theBot"));
  const draftId = group
    ? `group:${group.id}:${group.threadId}`
    : `bot:${bot?.id ?? ""}:${bot?.threadId ?? ""}`;
  const [text, setText, attachments, setAttachments] = useComposerDraft(
    draftId,
    !group && bot && !state.config?.team ? `bot:${bot.id}` : undefined,
  );
  const attachmentPending = useDraftAttachmentPending(draftId);
  const failedSends = useUnsentSends(draftId, group?.messages ?? bot?.messages); const picks = mentionPicksFor(draftId);
  const [channelMode, setChannelMode] = useComposerChannelMode(draftId);
  const editText = useCallback(
    (next: string) => {
      markDraftEdited(draftId);
      setText(next);
    },
    [draftId, setText],
  );
  const editAttachments = useCallback(
    (next: SetStateAction<Attachment[]>) => {
      markDraftEdited(draftId);
      setAttachments(next);
    },
    [draftId, setAttachments],
  );
  const restoreDraft = useCallback(
    /** `keepBeside`: its blank chat is off screen or its pointed parts no longer fit back into the message box, so it waits beside it. */
    (sent: ComposerDraftSnapshot, keepBeside = false) => {
      const restored = recoverFailedComposerSend(sent, keepBeside) === "restored";
      if (restored) {
        restoreMentionPicks(sent.draftId, sent.mentions); if (sent.reply) onRestoreReply?.(sent.reply, sent.threadId);
      }
      return restored;
    },
    [onRestoreReply],
  );
  const addAttachments = useCallback(
    (next: Attachment[]) => appendDraftAttachments(draftId, next),
    [draftId],
  );
  const removeAttachment = useCallback(
    (id: string) => {
      cancelDraftImageUpload(id);
      const removed = attachments.find((attachment) => attachment.id === id);
      if (removed?.kind === "image") releaseAttachmentImagePreview(removed);
      if (removed) discardUnsentUpload(removed);
      editAttachments((prev) => prev.filter((attachment) => attachment.id !== id));
    },
    [attachments, editAttachments],
  );
  const displayPasteInChatBox = useCallback(
    function displayPasteInChatBox(attachment: PasteAttachment) {
      const nextText = appendPastedText(text, attachment.text);
      editText(nextText);
      editAttachments((prev) => prev.filter((a) => a.id !== attachment.id));
      setCaret(nextText.length);
      setDismissedAt(null);
      requestAnimationFrame(() => {
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(nextText.length, nextText.length);
      });
    },
    [text, editText, editAttachments],
  );
  const composerLayout = useComposerLayout(), { recording, ready: micReady, speechError, dismissSpeechError, toggle: toggleMic, stop: stopDictation } = useComposerDictation({ draftId, text, onText: editText });
  const openSide = useSideQuestion(), sideRoute = group ? sideQuestionBotForComposer(sideQuestionFromComposer(text) ?? "", members ?? [], group, picks.ids(text), openSide?.threadId === threadId ? openSide.botId : undefined) : null, sideBot = group ? sideRoute?.bot : bot;
  const side = useComposerSideQuestion({ target: !group?.dm && sideBot && threadId ? { botId: sideBot.id, threadId } : undefined, text, editText: (next) => { editText(next); picks.clear(); }, stopDictation, focusComposer: () => inputRef.current?.focus() });
  const micShown = !locked && !busy && micReady;
  const [caret, setCaret] = useState(0);
  const shellRef = useRef<HTMLDivElement>(null); const composerFocus = useComposerFocusHandlers(threadId);
  const tall = useTallPill(shellRef, simpleDock);
  const multiline = simpleDock && (tall || text.includes("\n"));
  const [manualHighlight, setManualHighlight] = useState<{ token: string; key: string } | null>(null);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [dismissedSlashAt, setDismissedSlashAt] = useState<number | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const stacked = useStackedField(inputRef, advanced && !singleRow, text);
  const draftIdRef = useRef(draftId);
  draftIdRef.current = draftId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const caretRef = useRef(0);
  caretRef.current = caret;
  const escapeBlurs = useRef(0);
  const isCoarseTouch = () => Boolean(window.matchMedia?.("(hover: none) and (pointer: coarse)").matches);
  const refocusInput = useCallback((escapesBefore: number) => {
    // iOS WebKit refuses to raise the main keyboard from async rAF focus after a file picker closes,
    // leaving the native inputAccessoryView (^ v ✓) orphaned at the bottom covering the composer.
    if (isCoarseTouch()) return;
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (escapeBlurs.current !== escapesBefore || !input || input.disabled || !composerShouldRefocus(document.activeElement, input)) return;
      const at = Math.min(caretRef.current, input.value.length);
      input.focus();
      input.setSelectionRange(at, at);
    });
  }, []);
  // Touch screens are skipped: focusing there pops the on-screen keyboard over the conversation.
  useEffect(() => {
    if (isCoarseTouch()) return;
    const frame = requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input || input.disabled || document.activeElement === input || !composerTakesFocusOnOpen(document.activeElement, input)) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  const replyToId = replyDraftId !== undefined ? replyDraftId : replyTo?.id ?? null;
  const availableReply = replyTo && replyTo.id === replyToId ? replyTo : null;
  const unresolvedReply = Boolean(replyToId && !availableReply);
  const focusedReplyRef = useRef(replyToId);
  useEffect(() => {
    const previous = focusedReplyRef.current;
    focusedReplyRef.current = replyToId;
    if (!replyTargetTakesFocus(previous, replyToId)) return;
    if (isCoarseTouch()) return;
    const frame = requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input || input.disabled || document.activeElement === input || !composerTakesFocusOnOpen(document.activeElement, input)) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [replyToId]);
  const mentionListRef = useRef<HTMLDivElement>(null); const spaceAfterPick = useRef<number | null>(null);
  const commandListRef = useRef<HTMLDivElement>(null);

  const botSupportsImages = (candidate?: Bot) =>
    botSupportsImagesInComposer({ instances: state.instances, cachedHydrated: state.offlineCached, connected: !state.offlineCached }, candidate)
    && Boolean(candidate && instanceTakesImages(state.instances, candidate.modelSelection.instanceId));
  const imageTargetsSupport = (message: string, mode: "chat" | "goal") => {
    if (!group) return botSupportsImages(bot);
    if (mode === "goal") {
      return botSupportsImages(goalCoordinatorForComposer(message, members ?? [], group, picks.ids(message)) ?? undefined);
    }
    const route = roomRouteForComposer(message, members ?? [], group, picks.ids(message));
    return route.ambiguous || (route.responders.length > 0 && route.responders.every(botSupportsImages));
  };
  const typedGoalText = !group?.dm ? goalTextFromComposer(text) : null; const typedScheduleText = group && !group.dm ? scheduleTextFromComposer(text) : null; const [scheduleOpen, setScheduleOpen] = useState(false);
  const effectiveText = typedGoalText ?? text;
  const effectiveChannelMode = typedGoalText !== null ? "goal" : channelMode;
  const engineSupportsImages = imageTargetsSupport(effectiveText, effectiveChannelMode);

  const slash = composerSlashTrigger(text, caret);
  const locale = activeLocale();
  const botInstanceId = !group ? bot?.modelSelection.instanceId : undefined;
  const slashSkills = useSlashSkills((group ? members ?? [] : bot ? [bot] : []).map((member) => member.id), threadId, Boolean(slash) && slash?.start !== dismissedSlashAt, botInstanceId);
  const sessionCommands = useSessionCommands(!group ? threadId : undefined, botInstanceId);
  const clearSlashCommandText = () => { stopDictation(); editText(""); picks.clear(); setCaret(0); };
  const { threadCommandAvailable, threadCommand, contextMenu, runThreadCommand } = useComposerThreadCommand({
    bot, group, composerTask, threadId, text, busy, dispatch, onClearText: clearSlashCommandText,
  });
  const canLearn = skillAuthoringEnabled(state.config) &&
    (group ? (members ?? []).some((member) => supportsAgents(state.instances, member)) : supportsAgents(state.instances, bot));
  const canRefine = !group && skillReviewEnabled(state.config);
  const commandCandidates = useMemo(() => {
    if (!slash || slash.start === dismissedSlashAt) return [];
    const threadCommands: ComposerSlashCommand[] = threadCommandAvailable
      ? [
          { kind: "command", id: "compact", label: "/compact", description: t("contextMenu.compact") },
          { kind: "command", id: "context", label: "/context", description: t("contextMenu.title") },
        ]
      : [];
    return assembleComposerSlashCommands({
      query: slash.query, atStart: slash.start === 0, inGroup: Boolean(group), isDm: Boolean(group?.dm),
      supportsAgents: supportsAgents(state.instances, bot), canLearn, canSide: side.available, canRefine,
      threadCommands, skills: slashSkills, sessionCommands,
    });
  }, [slash, dismissedSlashAt, group, bot, canLearn, threadCommandAvailable, state.instances, locale, slashSkills, sessionCommands, side.available, canRefine]);
  const commandPickerOpen = commandCandidates.length > 0;

  const mention = mentionQueryAt(text, caret); const teammates = useTeammates(); const viewer = useViewerEmail(); const appChoices = useMentionApps(bot, Boolean(bot && !group && !/^(?:cloud|s[0-9a-f]{8}):(?=.)/.test(bot.id)), text, bots, teammates.people);
  const candidates = useMemo(() => {
    if (!mention || mention.start === dismissedAt) return [];
    const pool: MentionChoice[] = group
      ? [
          ...(!group.dm ? [{ id: "__everyone__", name: "everyone" }, ...departmentChoices(members ?? []), ...teamDepartmentChoices(bots, state.departmentMeta.members, departmentChoices(members ?? []))] : []),
          ...(members ?? []).map((member) => ({ id: member.id, name: member.name, bot: member })),
        ]
      : [...(!bot?.defaultBot?.person ? teamDepartmentChoices(bots, state.departmentMeta.members) : []), ...bots.filter((member) => member.id !== bot?.id && !member.hidden && !hiddenFromSidebar(member, viewer)).map((member) => ({ id: member.id, name: member.name, bot: member })), ...appChoices];
    return inMentionSections(mentionChoicesForQuery([...pool, ...teammateChoices(teammates.people)], mention.query));
  }, [mention, dismissedAt, bots, bot?.id, bot?.defaultBot?.person, group, members, teammates, viewer, state.departmentMeta.members, appChoices]);
  const mentionPickerOpen = candidates.length > 0;
  const unmatched = mention && mention.start !== dismissedAt ? unmatchedMention(mention.query, candidates) : null;
  const commandMotion = useMenuMotion(commandPickerOpen);
  const mentionMotion = useMenuMotion(mentionPickerOpen || unmatched !== null);

  const pickerToken = commandPickerOpen ? `slash:${slash?.start ?? -1}:${slash?.query ?? ""}` : mentionPickerOpen ? `mention:${mention?.start ?? -1}:${mention?.query ?? ""}` : "";
  const activeKeys = commandPickerOpen ? commandCandidates.map((command) => `${command.kind}:${command.id}`) : candidates.map((choice) => choice.id);
  const defaultHighlight = commandPickerOpen ? initialSlashCommandIndex(commandCandidates, slash?.query ?? "") : 0;
  const manualIndex = manualHighlight?.token === pickerToken ? activeKeys.indexOf(manualHighlight.key) : -1;
  const highlight = activeKeys.length > 0 ? (manualIndex >= 0 ? manualIndex : Math.min(defaultHighlight, activeKeys.length - 1)) : 0;
  const moveHighlight = (index: number) => {
    const key = activeKeys[index];
    if (key !== undefined) setManualHighlight({ token: pickerToken, key });
  };
  const stepHighlight = (delta: number, count: number) => setManualHighlight((current) => {
    if (count <= 0) return null;
    const currentIndex = current?.token === pickerToken ? activeKeys.indexOf(current.key) : -1;
    const base = currentIndex >= 0 ? currentIndex : Math.min(defaultHighlight, count - 1);
    const key = activeKeys[(base + delta + count) % count];
    return key !== undefined ? { token: pickerToken, key } : null;
  });
  useEffect(() => setManualHighlight(null), [pickerToken]);

  useEffect(() => {
    if (!commandPickerOpen) return;
    commandListRef.current
      ?.querySelector<HTMLElement>(`[data-command-index="${highlight}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [highlight, commandPickerOpen]);

  useEffect(() => {
    if (!mentionPickerOpen) return;
    mentionListRef.current
      ?.querySelector<HTMLElement>(`[data-mention-index="${highlight}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [highlight, mentionPickerOpen]);

  const pickMention = (peer: MentionChoice) => {
    if (!mention) return;
    const after = text.slice(caret);
    const next = `${text.slice(0, mention.start)}@${peer.name}${/^\s/.test(after) ? "" : " "}${after}`;
    picks.pick(peer); editText(next);
    const newCaret = mention.start + peer.name.length + 2; spaceAfterPick.current = after ? null : newCaret;
    setCaret(newCaret);
    setDismissedAt(mention.start);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(newCaret, newCaret);
    });
  };

  const pickCommand = (command: ComposerSlashCommand | undefined) => {
    if (!slash || !command) return;
    const spaceAfter = /^\s/.test(text.slice(slash.end)) ? "" : " ";
    const replacement = command.kind === "skill" || command.kind === "session" ? `${command.label}${spaceAfter}`
      : builtInCommandText(command.id);
    const next = replaceComposerSlashTrigger(text, slash, replacement);
    editText(next.text);
    setCaret(next.caret);
    setDismissedSlashAt(slash.start);
    setChannelMode(command.kind === "command" && command.id === "goal" ? "goal" : "chat");
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(next.caret, next.caret);
    });
  };
  const teachTask = () => {
    const learn = "/learn ";
    editText(learn + text.replace(/^\/learn\s*/, "").trimStart());
    setCaret(learn.length);
    setChannelMode("chat");
    requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.setSelectionRange(learn.length, learn.length); });
  };

  const sharedChat = Boolean(state.config?.team && !group && profile?.tasks?.some((task) => task.threadId === threadId && !task.private));
  const {
    queuedMessages,
    pendingCount,
    steerable,
    commandQueued,
    queuedNeedStop,
    sendStops,
    canSteerQueued,
    roomSteers,
    steering,
    steerAgainUntilRef,
    interruptTurn,
    steerQueued,
    editQueued,
    cancelQueued,
  } = useComposerQueuedMessages({
    bot,
    group,
    threadId,
    draftId,
    draftIdRef,
    inputRef,
    queued: state.queued,
    sharedChat,
    busy,
    locked,
    blocking,
    canSteer,
    steerSupport,
    steerImages: steerCapabilities?.steerImages,
    agentsMcp: steerCapabilities?.agentsMcp,
    groupBusyBotId,
    dispatch,
  });
  const fileInput = useRef<HTMLInputElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  useEffect(() => {
    setAttachmentNotice(null);
  }, [draftId]);
  const modeBot = group ? undefined : bot;
  const { choice: approvalChoice, dialogs: approvalDialogs } = useThreadApproval(modeBot);
  const uploadImage = useCallback((file: File) => uploadDraftImage(draftId, file, { offline: !store.state().connected }), [draftId, store]);
  const pickFiles = async (picked: FileList | readonly File[] | null, keep?: (attachment: Attachment) => boolean): Promise<Attachment[]> => {
    if (!picked?.length) return [];
    const targetDraftId = draftId;
    const escapesBefore = escapeBlurs.current;
    changeDraftAttachmentPending(targetDraftId, true);
    const intakePromise = intakeFilesWithNotice(Array.from(picked), {
      allowImages: engineSupportsImages,
      getPath: pathForFile,
      localPath: localPathForFile,
      uploadImage,
      imageSlots: imageSlotsLeft(attachments),
      imageBytes: imageBytesLeft(attachments),
    });
    // Refocus immediately once optimistic placeholders are queued so typing is never blocked by compression/upload.
    refocusInput(escapesBefore);
    let added: Attachment[] = [];
    try {
      const { attachments: taken, notice } = await intakePromise;
      added = keep ? taken.filter(keep) : taken;
      discardUnplacedAttachments(taken.filter((each) => !added.includes(each)));
      if (added.length) addAttachments(added);
      if (notice && mountedRef.current && draftIdRef.current === targetDraftId) setAttachmentNotice(notice);
    } finally {
      changeDraftAttachmentPending(targetDraftId, false);
    }
    return added;
  };
  usePickPictureIntake(draftId, threadId, pickFiles);
  const hasContent = Boolean(effectiveText.trim()) || attachments.length > 0;
  const onCall = useOnCall();
  const media = useLiveMedia();
  const callTarget = group?.id ?? bot?.id;
  const calling = callTarget !== undefined && (onCall === callTarget || (isLiveCallRunning(media.phase) && media.botId === callTarget));
  const mayAct = useMayAct(), mayStop = !sharedChat || mayAct(profile?.tasks?.find((task) => task.threadId === threadId)?.askedBy);
  const reactor = useReactor(), mayModify = !sharedChat || profile?.tasks?.find((task) => task.threadId === threadId)?.askedBy?.id === reactor;
  const stoppable = (busy || Boolean(!group && bot?.waitingForTeammates) || needsInputStop) && mayStop;
  const stopInSlot = simpleDock && stoppable && !locked && !hasContent && !calling;
  const stopShown = (simpleDock || remotePwa ? stoppable : (busy || needsInputStop) && mayStop) && !locked;
  const callShown = (!remotePwa && !(singleRow && hasContent) && (!simpleDock || busy || Boolean(!group && bot?.waitingForTeammates) || (!hasContent && !stopInSlot))) || calling;
  const contextMenuShown = !locked && !((remotePwa && singleRow) && hasContent);
  const effectiveMicShown = micShown && (!(singleRow && hasContent) || recording);
  const slot = raw && bot?.defaultBot && !group
    ? { fill: "#1c1c1c", ink: "#ffffff", button: { className: "hover:brightness-110 disabled:opacity-40", style: { backgroundColor: "#1c1c1c", color: "#ffffff" } } }
    : slotColors(bot?.color, Boolean(group));
  const followUpFor = (alternate: boolean) => resolveFollowUp({ running: busy && (group ? roomSteers : Boolean(bot) && mayModify), alternate, preferred: followUpDefault, canSteer }) ?? undefined;
  const steersNow = followUpFor(false) === "steer";
  const sendNames = side.command ? { label: t("composer.command.btwSend"), title: t("composer.command.btwSend") } : sendLabels({ simple: !advanced, busy, canSteer: steersNow, landsMidTurn: canSteer, name: busyName, sendLabel });
  const retryFailedSend = (failed: FailedComposerSend) => {
    const failedMode = failed.channelMode ?? "chat";
    if (failed.requestText.includes("<attached-image ") && !imageTargetsSupport(failed.requestText, failedMode)) {
      dispatch({ type: "error", message: t("composer.error.noImages") });
      return;
    }
    forgetFailedComposerSend(draftId, failed.id);
    holdUnsentSend(draftId, failed);
    const retry = {
      sendId: failed.sendId,
      text: failed.requestText,
      replyToId: failed.replyToId,
      threadId: failed.threadId, mentions: failed.mentions,
      onError: () => { rememberFailedComposerSend(draftId, failed); },
    };
    if (group) {
      dispatch({ type: "sendGroup", groupId: group.id, mode: failedMode, pointed: failed.pointed, pointedChips: failed.pointedChips, ...retry });
    } else if (bot) {
      dispatch({ type: "send", botId: bot.id, ...(inPanel ? { inPanel } : {}), mode: failedMode, followUp: failed.followUp, newChat: failed.newChat, ...(failed.pointed ? { pointed: failed.pointed } : {}), ...appsField(failed.requestText, appChoices, bots), ...retry });
    }
  };
  const send = (followUp: FollowUp | undefined = followUpFor(false), fromCiteCard = false, emailAsked = false) => {
    if (locked || attachmentPending || isPwaOfflineDraftBlocked({ connected: store.state().connected, cachedHydrated: state.cachedHydrated, attachments })) return;
    if (side.command && sideRoute?.sameName) return void dispatch({ type: "error", message: sameNameNotice(sideRoute.sameName) });
    if (side.command) { setDismissedSlashAt(slash?.start ?? 0); side.submit(); return; }
    if (unresolvedReply) {
      dispatch({ type: "error", message: t("chat.reply.cancelToSend") });
      return;
    }
    if (typedScheduleText !== null) {
      if (attachments.length > 0) dispatch({ type: "error", message: t("routines.editor.roomMessageAttachments") });
      else { stopDictation(); setScheduleOpen(true); }
      return;
    }
    if (
      attachments.some((attachment) => attachment.kind === "image") &&
      !imageTargetsSupport(effectiveText, effectiveChannelMode)
    ) {
      dispatch({ type: "error", message: t("composer.error.noImages") });
      return;
    }
    const { sent: sentAttachments, left: leftPictures } = picturesForSend(threadId, attachments, !bot || Boolean(group) || effectiveChannelMode !== "goal");
    const prepared = prepareComposerSendPayload(serializeThreadRefs(effectiveText, threads, currentBotId), sentAttachments);
    if (!prepared) return;
    if (!emailAsked && devsEmail.asks(effectiveText, [...bots.map((one) => one.name), ...(store.state().sections ?? [])], () => send(followUp, fromCiteCard, true))) return;
    stopDictation();
    const body = restoredRequestText(draftId) ?? prepared.rawText;
    const outboxAttachments = prepared.outboxAttachments;
    const dataContext = dataContextFor(body, store.state().computerOpen ? store.state().dataView : null, !group && bot ? { botId: bot.id, threadId } : undefined);
    const sentDraft: ComposerDraftSnapshot = {
      draftId,
      revision: draftRevision(draftId),
      sendId: restoredSendId(draftId) ?? randomUuid(),
      text,
      requestText: body,
      attachments: [...attachments],
      reply: availableReply,
      replyToId: replyToId ?? undefined,
      threadId,
      channelMode: effectiveChannelMode, mentions: picks.ids(body), followUp,
    };
    if (group) {
      const points = effectiveChannelMode === "goal" ? null : takePointedChips(threadId);
      const roomSentDraft = { ...sentDraft, pointed: points?.pointed, pointedChips: points?.chips }; if (fromCiteCard) keepReadingPlaceFor(sentDraft.sendId);
      holdUnsentSend(draftId, roomSentDraft);
      dispatch({
        type: "sendGroup",
        groupId: group.id,
        text: body,
        ...(outboxAttachments.length ? { outboxAttachments } : {}),
        sendId: sentDraft.sendId,
        replyToId: replyToId ?? undefined,
        threadId,
        mode: effectiveChannelMode, mentions: sentDraft.mentions,
        ...(points ? { pointed: points.pointed } : {}),
        ...(points ? { pointedChips: points.chips } : {}),
        onError: () => { if (restoreDraft(roomSentDraft)) points?.restore(); },
      });
      roomMessageSent(effectiveChannelMode, busy);
    } else if (bot) {
      const points = effectiveChannelMode === "goal" ? null : takeAllPointed(threadId, attachments); const page = effectiveChannelMode === "goal" ? undefined : openPageFor(threadId);
      const pointed = points?.pointed;
      const sending: ComposerDraftSnapshot = { ...sentDraft, ...(pointed ? { pointed } : {}) };
      if (fromCiteCard) keepReadingPlaceFor(sending.sendId);
      holdUnsentSend(draftId, sending);
      dispatch({
        type: "send", botId: bot.id, ...(inPanel ? { inPanel } : {}), text: body, ...(outboxAttachments.length ? { outboxAttachments } : {}), sendId: sending.sendId, replyToId: replyToId ?? undefined, threadId, dataContext, mode: effectiveChannelMode, mentions: sentDraft.mentions,
        ...(pointed ? { pointed } : {}), ...(page ? { openPage: page } : {}), ...(followUp ? { followUp } : {}), ...appsField(body, appChoices, bots),
        onError: (left) => { if (restoreDraft(sending, left || (points ? !points.fits() : false))) points?.restore(); },
      });
      directMessageSent(state.instances, bot.modelSelection?.instanceId, busy && followUp !== "steer");
    }
    setText("");
    saveDrafts();
    setAttachments(leftPictures); picks.clear();
    onConsumeReply?.();
    setChannelMode("chat");
  };

  useSendOnRequest(draftId, () => send(followUpFor(false), true), !locked && !attachmentPending);
  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) =>
    handleComposerPaste(e, {
      draftId,
      text,
      attachments,
      engineSupportsImages,
      threads,
      currentBotId,
      inputRef,
      pickFiles,
      uploadImage,
      editText,
      editAttachments,
      setCaret,
      setAttachmentNotice,
      dispatch,
    });

  const toggleGoal = () => {
    markDraftEdited(draftId);
    if (typedGoalText !== null) {
      const nextCaret = Math.max(0, caret - (text.length - typedGoalText.length));
      editText(typedGoalText);
      setCaret(nextCaret);
      setChannelMode("chat");
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.setSelectionRange(nextCaret, nextCaret);
      });
      return;
    }
    setChannelMode((current) => current === "goal" ? "chat" : "goal");
  };
  const goal = !group?.dm ? { on: effectiveChannelMode === "goal", onToggle: toggleGoal, solo: !group } : undefined;
  const inlineAttachments = remotePwa;
  const attachmentProps = {
    draftId,
    items: attachments,
    onAdd: addAttachments,
    onRemove: removeAttachment,
    onChangeCitation: (citation: CitationAttachment) => editAttachments((current) => current.map((attachment) => attachment.id === citation.id ? citation : attachment)),
    onDisplayInChatBox: displayPasteInChatBox,
    allowImages: engineSupportsImages,
    notice: attachmentNotice,
    onNotice: setAttachmentNotice,
    onPendingChange: (pending: boolean) => changeDraftAttachmentPending(draftId, pending),
    uploadImage,
  };

  return (
    <div data-raw-composer={raw ? "" : undefined} className={composerDockClass({ simpleDock })}>
      {speechError && <div className="pointer-events-auto mb-2 flex w-full items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
        <span role="status" className="min-w-0 flex-1 break-words">{speechError}</span><DismissWarning onDismiss={() => { dismissSpeechError(); inputRef.current?.focus(); }} /></div>}
      <div className="pointer-events-auto relative w-full">
        {side.target && <SideQuestionDrawer target={side.target} onClosed={side.focusComposer} forkable={!group} answerer={group ? members?.find((member) => member.id === side.target?.botId)?.name : undefined} />}
        {failedSends.map((failed) => (
          <div
            key={failed.id}
            className="mb-2 flex items-center gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[13px] text-danger"
          >
            <span className="min-w-0 flex-1 truncate">
              {t("composer.failed.notSent", {
                text: failed.text.trim() || t("composer.failed.attachment"),
              })}
            </span>
            <button
              type="button"
              onClick={() => retryFailedSend(failed)}
              className="shrink-0 rounded px-2 py-1 font-medium hover:bg-danger/10"
            >
              {t("chat.retry")}
            </button>
            <button
              type="button"
              onClick={() => forgetFailedComposerSend(draftId, failed.id)}
              aria-label={t("composer.failed.dismissAria")}
              title={t("composer.failed.dismiss")}
              className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-danger/10"
            >
              <X size={13} strokeWidth={2.5} />
            </button>
          </div>
        ))}
        <SlashCommandMenu listRef={commandListRef} motion={commandMotion} commands={commandCandidates} highlight={highlight}
          sessionLabel={state.instances.find((instance) => instance.instanceId === botInstanceId)?.displayName}
          onPick={pickCommand} onHighlight={moveHighlight} />
        <MentionMenu listRef={mentionListRef} motion={mentionMotion} choices={candidates} highlight={highlight} unmatched={unmatched} onPick={pickMention} onHighlight={moveHighlight} />
        {approval && (
          <div className={cn("mb-2 overflow-hidden rounded-[18px]", ELEVATED_CARD)}>
            <PendingApprovalPanel
              key={approval.requestId}
              pending={approval}
              botName={approvalBot?.name} asker={approvalBot}
              count={approvals.length}
              index={0}
              locale={activeLocale()} threadId={threadId}
              actions={<PendingApprovalActions part="primary" pending={approval} threadId={threadId} bot={approvalBot} onCancelTurn={interruptTurn} />}
              more={approval.message.inbox ? undefined : <PendingApprovalActions part="more" pending={approval} threadId={threadId} bot={approvalBot} onCancelTurn={interruptTurn} />}
            />
          </div>
        )}
        <PointedChips threadId={threadId} onPictureRemoved={(name) => { const picture = attachments.find((attachment) => "name" in attachment && attachment.name === name); if (picture) removeAttachment(picture.id); }} />{!group && bot && <SetupRequestChip bot={bot} threadId={threadId} />}
        <ComposerAttachments {...attachmentProps} showItems={!inlineAttachments} />
        <QueuedComposerMessages
          items={queuedMessages} steerable={steerable}
          oneThreadPerBot={state.config?.cloudStarter === true}
          onSeePlans={() => dispatch({ type: "toggleAppSettings", open: true, section: "cloudAccount" })}
          onSteer={canSteerQueued && (group ? roomSteers : (canSteer && !queuedNeedStop) || sendStops) ? steerQueued : undefined}
          steerInterrupts={sendStops}
          held={Boolean(group) && busy && !roomSteers}
          steerMode={group ? "next" : "all"}
          steering={steering}
          onCancel={cancelQueued}
          onEdit={locked ? undefined : editQueued}
        /><FollowConversationSide bot={bot} group={group} />
        <div className="relative">
          {/* Plain canvas from the composer's middle down, so the transcript wraps the corners of its top half. The
              phone row starts it at the top in both modes: its + stands apart from the pill. */}
          <div
            aria-hidden
            data-composer-backdrop
            className={cn("pointer-events-none absolute bg-app", raw ? "-left-4 -right-4" : "-left-5 -right-5", singleRow ? "top-0" : "top-1/2", simpleDock ? "-bottom-4" : "-bottom-3")}
          />
        <div ref={shellRef} data-tour="composer" data-look="composer" data-multiline={multiline ? "" : undefined} className={cn("@container/composer relative z-[1]", singleRow ? "flex items-end gap-2" : simpleDock ? cn(SIMPLE_COMPOSER, multiline ? "rounded-[18px]" : "rounded-[22px]") : cn("rounded-2xl px-2 py-1.5", ELEVATED_FLOAT))}>
        {singleRow && !locked && (
          <div className="flex shrink-0 items-center">
            <PhonePlus
              onAttach={() => fileInput.current?.click()}
              onAttachPhoto={engineSupportsImages ? () => photoInput.current?.click() : undefined}
              onTakePhoto={remotePwa && engineSupportsImages ? () => cameraInput.current?.click() : undefined}
              goal={remotePwa ? undefined : goal}
              teach={!remotePwa && canLearn ? teachTask : undefined}
              approval={!remotePwa && approvalChoice && modeBot ? { name: modeBot.name, choice: approvalChoice } : undefined}
              callBotId={bot && !group && !remotePwa ? bot.id : undefined}
              place={!remotePwa && modeBot && !remoteClient && advanced ? {
                bot: modeBot,
                task: composerTask,
                disabled: Boolean(modeBot.busy),
                onPin: (surface) => dispatch({ type: "updateTask", botId: modeBot.id, threadId: modeBot.threadId, patch: { surface } }),
              } : undefined}
            />
          </div>
        )}
        <div
          data-mobile-composer-pill={singleRow ? "" : undefined}
          className={singleRow ? cn("min-w-0 flex-1 px-3 py-1.5", inlineAttachments && attachments.length > 0 ? "rounded-[22px]" : "rounded-[26px]", ELEVATED_FLOAT) : "contents"}
        >
        {replyToId && <ComposerReplyStrip message={availableReply} fallbackName={bot?.name} onClear={onClearReply} />}
        {inlineAttachments && attachments.length > 0 && <ComposerAttachments {...attachmentProps} compact showNotice={false} listenDrop={false} />}
        <div data-composer-row className={cn("flex items-end", simpleDock ? "gap-1.5" : "gap-1", !singleRow && !simpleDock && "@max-[30rem]/composer:flex-wrap", stacked && "flex-wrap")}>
          <ComposerFileInputs fileInput={fileInput} photoInput={engineSupportsImages ? photoInput : undefined} cameraInput={remotePwa && engineSupportsImages ? cameraInput : undefined} onFiles={(files) => { void pickFiles(files); }} />
          {!locked && !singleRow && (
            <div className={cn("flex items-center gap-1", simpleDock ? "shrink-0" : "flex-wrap")}>
              {simpleDock && <ComposerPlusMenu onAttach={() => fileInput.current?.click()} onAttachPhoto={engineSupportsImages ? () => photoInput.current?.click() : undefined} onTakePhoto={remotePwa && engineSupportsImages ? () => cameraInput.current?.click() : undefined} goal={remotePwa ? undefined : goal} teach={!remotePwa && canLearn ? teachTask : undefined} />}
              {advanced && <button
                type="button"
                onClick={() => fileInput.current?.click()}
                aria-label={t("composer.attach")}
                title={t("composer.attach")}
                className="flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-control hover:text-ink"
              >
                <Paperclip size={16} strokeWidth={1.75} absoluteStrokeWidth />
              </button>}
              {advanced && canLearn && <TeachTaskButton onClick={teachTask} />}
              {/* Simple mode shows a mode's chip only while it is on, so a choice made in the + menu or the bot panel stays in view. */}
              {goal && (advanced || goal.on) && <GoalToggle {...goal} compact={simpleDock} />}
              {advanced && approvalChoice && <ApprovalModeSelector {...approvalChoice} />}
              {simpleDock && approvalChoice && profile && bot && approvalModeFor(bot) !== approvalModeFor(profile) && <ApprovalChip choice={approvalChoice} />}
              {modeBot && !remoteClient && advanced && (
                <PlaceChip
                  bot={modeBot}
                  task={composerTask}
                  live={Boolean(modeBot.busy)}
                  disabled={Boolean(modeBot.busy)}
                  onPin={(surface) => dispatch({ type: "updateTask", botId: modeBot.id, threadId: modeBot.threadId, patch: { surface } })}
                />
              )}
            </div>
          )}
          <MentionTextarea
          wrapperClassName={singleRow || simpleDock ? undefined : cn("@max-[30rem]/composer:order-first @max-[30rem]/composer:basis-full", stacked && "order-first basis-full")}
          inputRef={inputRef} {...composerFocus}
          peers={[...(group ? [...(members ?? []), ...(group.dm ? [] : [...departmentChoices(members ?? []), ...teamDepartmentChoices(bots, state.departmentMeta.members, departmentChoices(members ?? []))])] : [...bots.filter((member) => member.id !== bot?.id), ...teamDepartmentChoices(bots, state.departmentMeta.members), ...appChoices]), ...teammates.peers]}
          everyone={Boolean(group && !group.dm)}
          dir="auto"
          rows={1}
          value={text}
          onChange={(e) => {
            if (recording) stopDictation();
            if (typedSpaceAgain(text, e.target.value, spaceAfterPick.current)) return; spaceAfterPick.current = null;
            editText(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
            setDismissedAt(null);
            setDismissedSlashAt(null);
          }}
          onPaste={handlePaste}
          onKeyUp={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onClick={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onKeyDown={(e) => {
            // An input method's confirming Enter and arrows pick its own candidates, not a mention or command.
            if (imeComposing(e.nativeEvent)) return;
            const submitsSide = side.command && commandCandidates[highlight]?.id === "btw" && sendsMessage(e.nativeEvent, sendKey);
            const submitsThreadCommand = Boolean(threadCommand) && commandCandidates[highlight]?.id === threadCommand && sendsMessage(e.nativeEvent, sendKey);
            if (commandPickerOpen && !submitsSide && !submitsThreadCommand) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                stepHighlight(e.key === "ArrowDown" ? 1 : -1, commandCandidates.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                pickCommand(commandCandidates[highlight] ?? commandCandidates[0]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissedSlashAt(slash?.start ?? null);
                return;
              }
            }
            if (mentionPickerOpen) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                stepHighlight(e.key === "ArrowDown" ? 1 : -1, candidates.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                pickMention(candidates[highlight]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissedAt(mention?.start ?? null);
                return;
              }
            }
            if (onClearReply && escapeCancelsReply(e.nativeEvent, { replying: Boolean(replyToId), recording })) {
              e.preventDefault();
              onClearReply();
              return;
            }
            if (effectiveMicShown && isDictationToggle(e.nativeEvent)) {
              e.preventDefault();
              if (!e.nativeEvent.repeat) toggleMic();
              return;
            }
            if (e.key === "ArrowUp" && !hasContent && onEditLast) {
              e.preventDefault();
              onEditLast();
              return;
            }
            if (sendsMessage(e.nativeEvent, sendKey)) {
              e.preventDefault();
              if (threadCommand) {
                runThreadCommand();
                return;
              }
              if (
                (group ? roomSteers : canSteer && !(commandQueued && queuedNeedStop)) &&
                doubleEnterSteersQueue(steerAgainUntilRef.current, Date.now(), pendingCount, hasContent)
              ) {
                steerAgainUntilRef.current = 0;
                steerQueued();
                return;
              }
              send(followUpFor(alternateSend(e.nativeEvent, sendKey)));
            } else if (applyComposerListKey(e, text, caret, (n) => { if (recording) stopDictation(); editText(n.text); setCaret(n.caret); requestAnimationFrame(() => { const input = inputRef.current; if (!input) return; input.focus(); input.setSelectionRange(n.caret, n.caret); revealCaret(input); }); })) return;
            if (e.key !== "Escape") return;
            if (recording) stopDictation();
            else if (!e.defaultPrevented) {
              escapeBlurs.current += 1;
              e.currentTarget.blur();
            }
          }}
          // Not disabled during an upload: a disabled element drops keyboard focus for good. send() refuses while one
          // is pending.
          disabled={blocking || locked}
          aria-busy={bot?.awaitingThreadSnapshot || undefined}
          placeholder={unresolvedReply ? t("chat.reply.cancelToSend") : composerPlaceholder({
            simple: !advanced, locked: setupLocked, approval: blocking, attaching: attachmentPending, listening: recording,
            replying: Boolean(replyToId), busy, canSteer: steersNow, landsMidTurn: canSteer, queued: pendingCount > 0, busyName, sendLabel, group, members: members ?? [],
            jevOn: jevRoomRoutingOn(state.config), goal: channelMode === "goal", botName: bot?.name ?? "",
            setupHint: group ? null : setupRequestPlaceholder(bot, threadId),
          })}
          aria-label={t("composer.placeholder.bot", { name: group ? groupDisplayName(group) : (bot?.name ?? "") })}
            className={cn(
              "block max-h-[9rem] w-full resize-none overflow-y-auto bg-transparent placeholder:text-ink-tertiary focus:outline-none",
              !simpleDock && "px-1 text-[15px]",
              simpleDock ? "min-h-7 px-0.5 py-1 text-[14px] leading-5" : "min-h-6 py-1 leading-6",
            )}
          />
          <div data-composer-actions style={composerOrderStyle(composerLayout.order)} className={cn("flex items-center", simpleDock ? "gap-2" : "gap-1", !singleRow && !simpleDock && "@max-[30rem]/composer:ml-auto", stacked && "ms-auto")}>
          {stopShown && (
          <button
            onClick={() => { tapHaptic(); interruptTurn(); }} data-composer-end="stop"
            aria-label={t("chat.stopTurn")}
            data-composer-stop={simpleDock ? (stopInSlot ? "slot" : "beside") : undefined}
            className={cn(
              "flex shrink-0 items-center justify-center rounded-full",
              !simpleDock ? "size-8 touch:size-10 text-ink-secondary hover:bg-raised hover:text-ink"
                : stopInSlot ? cn("size-7 touch:size-10", slot.button.className)
                : SIMPLE_CONTROL,
            )}
            style={stopInSlot ? slot.button.style : undefined}
            title={t("chat.stop")}
          >
            <Square size={simpleDock ? 10 : 14} className="fill-current" />
          </button>
        )}
        {contextMenuShown && <ComposerContextMenu bot={bot} group={group} members={members} handle={contextMenu} className={cn(composerActionSizeClass(simpleDock || (remotePwa && singleRow)), advanced || singleRow ? "text-ink-secondary hover:bg-raised hover:text-ink" : SIMPLE_CONTROL)} />}
        {effectiveMicShown && (
          <button
            onClick={toggleMic} data-composer-end="mic"
            aria-label={recording ? t("composer.dictation.stop") : t("composer.dictation.start")}
            className={cn(
              "flex shrink-0 items-center justify-center rounded-full",
              composerActionSizeClass(simpleDock),
              recording
                ? "animate-pulse bg-danger/20 text-danger"
                : advanced || singleRow ? "text-ink-secondary hover:bg-raised hover:text-ink" : SIMPLE_CONTROL,
            )}
            title={recording ? t("composer.dictation.stopHint") : `${t("composer.dictation.hint")} (${isMacPlatform() ? "⌘D" : "Ctrl+D"})`}
          >
            <Mic size={16} strokeWidth={1.75} absoluteStrokeWidth className="[&_rect]:fill-current" />
          </button>
        )}
        {callShown && bot && !group && <LazyCallButton bot={bot} placement="composer" fill={advanced || singleRow ? undefined : slot.fill} ink={slot.ink} inverse={singleRow} />}
        {callShown && group && !advanced && <LazyGroupCallButton group={group} members={members ?? []} placement="composer" fill={slot.fill} ink={slot.ink} />}
        {hasContent && !locked && (
          <ComposerSendButton compact={simpleDock || (remotePwa && singleRow)} waits={false}
            label={unresolvedReply ? t("chat.reply.cancelToSend") : sendNames.label}
            title={unresolvedReply ? t("chat.reply.cancelToSend") : sendNames.title} look={slot.button}
            disabled={attachmentPending || unresolvedReply} onSend={(alternate) => send(followUpFor(alternate))} onChoose={send}
            menu={side.command || unresolvedReply || (remotePwa && singleRow) || group ? undefined : followUpFor(false) && { choices: followUpChoices(followUpDefault, canSteer), name: busyName, sendKey: sendLabel, alternateKey: alternateSendLabel(sendKey), landsMidTurn: canSteer }} />
          )}
          </div>
        </div>
        </div>
        </div>
        </div>
      </div>
      <div className="pointer-events-auto">
      {approvalDialogs}
      </div>
      {scheduleOpen && group && createPortal(<Suspense fallback={null}><RoomMessageSchedule group={group} members={members ?? []} bots={bots} description={typedScheduleText ?? ""} mentions={picks.ids(typedScheduleText ?? "")} onClose={() => setScheduleOpen(false)} onSaved={() => { editText(""); picks.clear(); setScheduleOpen(false); }} /></Suspense>, document.body)}
      {devsEmail.dialog}
    </div>
  );
}
