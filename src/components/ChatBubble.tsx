import { createContext, memo, use, useContext, useEffect, useMemo, useState, type Dispatch } from "react";
import { ChevronLeft, ChevronRight, Webhook } from "lucide-react";

import { ChatBusyContext, CopyButton, MESSAGE_ROW, MessageActions, messageActionClass, ReplyAction } from "@/components/MessageActions";
import { ReactionChips } from "@/components/Reactions";
import { bubbleReplyMenus, useBotMessageMenu, userMessageMenu } from "@/components/message-menu";
import { forkMessageItem, ForkLinks } from "@/components/ForkMessage";
import { TEAM_MEMORY_ITEM } from "@/components/conversation-share/conversation-share";
import { workedLabel } from "@/lib/activity-runs";
import { splitTranscriptCitations, type CitationAttachment } from "@/lib/citations";
import { highlightCitationSource } from "@/lib/citations-dom";
import { cn } from "@/lib/cn";
import { formattedReplyWidth, isFormattedReply, splitReplyBlocks } from "@/lib/formatted-reply";
import { intlLocale, t } from "@/lib/i18n";
import type { MentionPeer } from "@/lib/mentions";
import { otherSpeaker } from "@/lib/own-profile";
import { flatPreview, peerLine, peerPreview, peerRequest } from "@/lib/peer-message";
import { isRemoteClientSession } from "@/lib/pwa-transport";
import { canReplyToMessage } from "@/lib/replies";
import { botLineText } from "@/lib/transcript-derivations";
import { useSpeech } from "@/lib/tts/useSpeech";
import { userBubbleStyle } from "@/lib/user-bubble-tone";
import { webhookMessageView } from "@/lib/webhook-message";
import { isLiveReply, streamedReply, useLiveRow } from "@/state/live-reply";
import { formatTime, type Action, type AppState, type Bot, type ConfigStatus, type Message } from "@/state/store";
import { stripLeakedSystemHarnessMessages } from "../../shared/system-message-guard.ts"; import { splitChangeList } from "../../shared/check-work.ts";
import { stripThoughtTags } from "../../shared/thought-tags.ts";
import { AttachedFilesCard, AttachmentGallery, collectMessageFiles, replyAttachmentGroup, splitMessageAttachments, useUserMessageAttachments } from "./AttachmentGallery"; import { pickPictures } from "./browser/annotation-target";
import { BubbleEditor } from "./BubbleEditor";
import { SteerNote } from "./SteerNote";
import {
  joinedCorners,
  shouldCollapseUserMessage,
  SIMPLE_BOT_BUBBLE,
  SIMPLE_BUBBLE_MAX,
  SIMPLE_BUBBLE_TEXT,
  SIMPLE_STACKED,
  SIMPLE_USER_BUBBLE,
  type BubbleJoin,
} from "./chat-bubble";
import { ChatMarkdown } from "./ChatMarkdown";
import { SentCitations } from "./CitationUI";
import { ConversationalReply, QuickModelNote, useReplySegments } from "./ConversationalReply";
import { RelayLabel } from "./InboxLine";
import { MessageBoundary } from "./MessageBoundary";
import { PeerCompactRow, PeerLabel, PeerOpenedActions } from "./PeerExchange";
import { ConcurrentWorkerNote } from "./ProgressiveIntakeNote";
import { RawMarkdownView, RawToggleAction } from "./RawMarkdownToggle";
import { ReplyBlocks } from "./ReplyBlocks";
import { ReplyQuote } from "./ReplyQuote";
import { UserLineNote } from "./RichMessageRow";
import { SpeakButton, speakReady } from "./SpeakButton";
import { ThreadRefText } from "./ThreadRefs";
import { VoiceNoteBubble, type VoiceNoteAttachment } from "./VoiceNoteBubble";

export interface ChatRows {
  botId: string; threadId: string; botName: string; botColor: Bot["color"]; voiceId?: string;
  tts: ConfigStatus["tts"]; localVoice: boolean; playbackRate: number;
  hasMore: boolean; bots: readonly Bot[];
  mentionPeers: readonly MentionPeer[]; mentionPerson: { profileName?: string };
  speakerViewer?: string | null;
  focus: AppState["focusMessage"];
  showToolCalls: boolean;
  locale: string;
  bubbleStyle?: ReturnType<typeof userBubbleStyle>;
  dispatch: Dispatch<Action>;
  onBranch: (messageId: string) => boolean;
  conversational: boolean; simple?: boolean; raw?: boolean; canReact: boolean;
  openedAt: number;
  phone: boolean;
}

export const ChatRowsContext = createContext<ChatRows | null>(null);

export function useChatRows(): ChatRows {
  const rows = useContext(ChatRowsContext);
  if (!rows) throw new Error("a chat row outside ChatView");
  return rows;
}

function VersionSwitch({ versions, index, onSwitch }: { versions: readonly Message[]; index: number; onSwitch: (version: Message) => void }) {
  const busy = use(ChatBusyContext);
  const go = (version: Message | undefined) => { if (version && !busy) onSwitch(version); };
  return (
    <div className="mt-1 flex items-center gap-0.5 pr-1 text-[12px] text-ink-secondary">
      <button onClick={() => go(versions[index - 1])} disabled={index <= 0 || busy}
        className="rounded p-0.5 hover:bg-raised hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent" title={t("chat.previousVersion")}>
        <ChevronLeft size={14} />
      </button>
      <span className="tabular-nums">{index + 1}/{versions.length}</span>
      <button onClick={() => go(versions[index + 1])} disabled={index >= versions.length - 1 || busy}
        className="rounded p-0.5 hover:bg-raised hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent" title={t("chat.nextVersion")}>
        <ChevronRight size={14} />
      </button>
    </div>
  );
}

export const Bubble = memo(function Bubble({
  message: row,
  emerging = false,
  eagerAttachments = false,
  joinAbove = false,
  joinBelow = false,
  timeBelow = false,
  workedFor,
  editing,
  pinned,
  versions,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onRegenerate,
  replyTarget,
  onReply,
  forked = false, earlierRound, fixListOpen, fileGroup, replyFiles, steerContinued = false,
}: {
  message: Message;
  /** A conversation was forked from this message. */
  forked?: boolean; /** Check before done sent this answer back for fixing in this round: it shows as one line until opened. */ earlierRound?: number; /** Set on a line of that fix, whose list of changes is hidden: whether an earlier line left the list open. */ fixListOpen?: boolean; /** The files-only lines this one draws as one card, itself first. */ fileGroup?: readonly Message[]; /** Same-turn files-only messages merged inside this text reply bubble. */ replyFiles?: readonly Message[]; steerContinued?: boolean;
  emerging?: boolean;
  eagerAttachments?: boolean;
  /** Simple mode: this bubble meets the one above (or below) in its sender's group. */
  joinAbove?: boolean;
  joinBelow?: boolean;
  timeBelow?: boolean;
  /** Simple mode: how long the turn this answer ends took, for its tooltip. */
  workedFor?: number;
  editing: boolean;
  pinned: boolean;
  versions?: readonly Message[];
  onStartEdit: (messageId: string) => void;
  onCancelEdit: () => void;
  onSubmitEdit: (messageId: string, text: string) => void;
  onRegenerate?: () => void;
  replyTarget?: Message;
  onReply: (message: Message) => void;
}) {
  const { botId, threadId, botName, voiceId, tts, localVoice, playbackRate, bots, mentionPeers, mentionPerson, focus, dispatch, onBranch, bubbleStyle, conversational, simple, raw, canReact, openedAt, speakerViewer, phone } = useChatRows();
  const message = useLiveRow(threadId, row);
  const forkAction = !phone && message.kind === "text" && !message.id.startsWith("optimistic-")
    ? [{ ...forkMessageItem({ kind: "bot", ownerId: botId, threadId, messageId: message.id }, dispatch, false), disabledWhileBusy: true }] : [];
  const remoteClient = isRemoteClientSession();
  const peer = peerLine(message) ?? peerRequest(message, botId);
  const user = message.role === "user" && !peer;
  const speaker = user ? otherSpeaker(message, speakerViewer ?? null) : null;
  const ownBubbleStyle = speaker ? undefined : bubbleStyle;
  // Only a message that arrives while the chat is open plays the entrance; decided once, so the server's copy of a send cannot replay it.
  const [expanded, setExpanded] = useState(false), [folded, setFolded] = useState(false), [entering] = useState(() => message.at >= openedAt);
  const focusedHere = focus?.messageId === message.id, focusedSearch = focusedHere && Boolean(focus.matchText);
  const [viewRaw, setViewRaw] = useState(false);
  const speech = useSpeech();
  const speaking = speech.messageId === message.id && speech.status !== "idle";
  const rawText = peer ? peer.body : botLineText(message);
  const cleanText = user ? rawText : stripThoughtTags(stripLeakedSystemHarnessMessages(rawText)), text = fixListOpen === undefined ? cleanText : splitChangeList(cleanText, fixListOpen).answer;
  const botMenu = useBotMessageMenu({
    text,
    botId, threadId,
    messageId: message.id,
    voiceId, playbackRate,
    tts,
    localVoice,
    canSpeak: message.kind === "text" && !peer,
    viewRaw,
    onToggleRaw: () => setViewRaw((raw) => !raw),
    onRegenerate, reply: user ? undefined : { author: peer?.name ?? message.from?.name ?? botName, at: message.at, text: fixListOpen === undefined ? stripThoughtTags(stripLeakedSystemHarnessMessages(rawText, { preserveIndentation: true })) : splitChangeList(stripThoughtTags(stripLeakedSystemHarnessMessages(rawText, { preserveIndentation: true })), fixListOpen, { preserveIndentation: true }).answer },
    pin: remoteClient ? undefined : {
      pinned,
      onToggle: () => dispatch({ type: "updateTask", botId, threadId, patch: { pinnedMessageId: pinned ? "" : message.id } }),
    },
  });
  const attached = useMemo(() => splitMessageAttachments(message.attachments), [message.attachments]);
  const generatedPaths = attached.images;
  const linkedFiles = useMemo(
    () => user || isLiveReply(message) ? [] : [...attached.files, ...collectMessageFiles(text, [...attached.images, ...attached.files.map((file) => file.path)])],
    [user, text, attached],
  );
  const group = useMemo(
    () => !user && !isLiveReply(message) && text.trim() ? replyAttachmentGroup(text, message.attachments) : null,
    [user, text, message.attachments],
  );
  const voiceNotes = useMemo(
    () => message.attachments?.filter((attachment): attachment is VoiceNoteAttachment => attachment.kind === "audio") ?? [],
    [message.attachments],
  );
  const join: BubbleJoin = { above: joinAbove, below: joinBelow };
  const fullTime = new Date(message.at).toLocaleString(intlLocale()), stampTitle = workedFor === undefined ? fullTime : `${workedLabel(workedFor)} · ${fullTime}`;
  const reply = useReplySegments(conversational && !user && !peer && !viewRaw && !replyTarget && message.kind === "text", text, message.at, openedAt, message.id);
  const split = reply.segments.length > 1;
  // Simple mode draws each table of a reply as its own card between the reply's prose bubbles.
  const blocks = useMemo(() => simple && !user && !peer && !viewRaw && !split && text ? splitReplyBlocks(text) : null, [simple, user, peer, viewRaw, split, text]);
  const tabled = Boolean(blocks?.some((block) => block.kind === "table"));
  const formatted = !simple && !user && !split && isFormattedReply(text);
  const webhookView = user ? webhookMessageView(text) : null;
  const cited = user && !webhookView ? splitTranscriptCitations(text) : null;
  const attachments = useUserMessageAttachments(cited?.display ?? text, message.sendId, user && !webhookView);
  const visibleText = webhookView?.task ?? attachments?.display ?? text;
  const hasAttachments = Boolean(cited?.citations.length || (attachments && (attachments.images.length || attachments.files.length)));
  const attachmentsOnly = !webhookView && !replyTarget && !visibleText.trim() &&
    (user ? hasAttachments : generatedPaths.length + linkedFiles.length > 0);
  const collapsible =
    user && !webhookView && shouldCollapseUserMessage(visibleText, expanded);
  useEffect(() => {
    setFolded(false);
    if ((focusedSearch && (collapsible || peer)) || (focusedHere && earlierRound !== undefined)) setExpanded(true);
  }, [focusedSearch, focusedHere, collapsible, Boolean(peer), earlierRound, focus?.nonce]);

  if (user && editing && !webhookView && !hasAttachments) {
    return (
      <div className="flex w-full justify-end">
        <BubbleEditor initial={text} bubbleStyle={bubbleStyle} onCancel={onCancelEdit} onSubmit={(edited) => onSubmitEdit(message.id, edited)} />
      </div>
    );
  }

  // A long request from another bot is one line until opened.
  const peerLong = peer ? peerPreview(text) : null;
  if (peer && peerLong && !expanded && (!focusedSearch || folded)) return <div {...{ [MESSAGE_ROW]: "" }} className="group flex w-full flex-col items-start"><PeerLabel peer={peer} bots={bots} /><PeerCompactRow preview={peerLong} onOpen={() => setExpanded(true)} /></div>; if (earlierRound && !expanded) return <div {...{ [MESSAGE_ROW]: "" }} className="group flex w-full flex-col items-start"><PeerCompactRow label={t("chat.checkWork.earlierAnswer", { round: earlierRound })} preview={flatPreview(text)} testId="earlier-answer" onOpen={() => setExpanded(true)} /></div>;
  const forks = user && versions ? versions : [message];
  const versionIndex = forks.findIndex((v) => v.id === message.id);
  const switchTo = (v: Message) => {
    if (!v.id.startsWith("optimistic-")) dispatch({ type: "switchBranch", botId, threadId, messageId: v.id });
  };
  const togglePin = () =>
    dispatch({ type: "updateTask", botId, threadId, patch: { pinnedMessageId: pinned ? "" : message.id } });
  const replyAllowed = canReplyToMessage(message);
  const { contextItems, moreItems } = bubbleReplyMenus(() => onReply(message), user ? visibleText : text, { simple, replyAllowed });
  const canReactToMessage = canReact && !peer && !message.id.startsWith("optimistic-") ? { threadId, message } : undefined;
  const botActions = !user && (
    <MessageActions side="bot" forceOpen={viewRaw || speaking} menu={[...moreItems, ...botMenu, ...forkAction]} contextItems={contextItems} reactionTarget={canReactToMessage}>
      {replyAllowed && <ReplyAction onReply={() => onReply(message)} />}
      {!simple && text && <CopyButton text={text} className={messageActionClass} />}
      {text && viewRaw && <RawToggleAction active onToggle={() => setViewRaw(false)} className={messageActionClass} />}
      {text && (speaking || (message.kind === "text" && !peer && speakReady(tts, voiceId, localVoice))) && <SpeakButton text={text} botId={botId} messageId={message.id} voiceId={voiceId} playbackRate={playbackRate} tts={tts} localVoice={localVoice} className={cn(messageActionClass, speaking && "text-accent")} />}
    </MessageActions>
  );
  const userActions = user && (
    <MessageActions
      side="user" contextItems={contextItems}
      reactionTarget={canReact && !message.id.startsWith("optimistic-") ? { threadId, message } : undefined}
      menu={[
        ...moreItems,
        ...userMessageMenu({
          messageId: message.id, save: botMenu.filter((item) => item.key === TEAM_MEMORY_ITEM),
          onEdit: !speaker && message.kind === "text" && !webhookView && !hasAttachments && !message.id.startsWith("optimistic-")
            ? () => onStartEdit(message.id) : undefined,
          pin: remoteClient ? undefined : { pinned, onToggle: togglePin },
        }),
        ...forkAction,
      ]}
    >
      {replyAllowed && <ReplyAction onReply={() => onReply(message)} />}
      {!simple && Boolean(visibleText.trim()) && <CopyButton text={visibleText} className={messageActionClass} />}
    </MessageActions>
  );

  return (
    <div {...{ [MESSAGE_ROW]: "" }} data-look={user ? "message-user" : "message-bot"} className={cn("group flex w-full flex-col has-[[data-shown=true]]:relative has-[[data-shown=true]]:z-20", user ? cn(entering && "animate-msg-in", "items-end") : "items-start", simple && join?.above && SIMPLE_STACKED)}>
      {!user && message.concurrentWorker && <ConcurrentWorkerNote worker={message.concurrentWorker} />}
      {message.relay ? <RelayLabel message={message} /> : peer && <PeerLabel peer={peer} bots={bots} />}
      {speaker && <div className="mb-0.5 px-1 text-right text-[13px] [overflow-wrap:anywhere] font-semibold text-ink-secondary">{speaker}</div>}
      <div data-bubble-row className={cn("relative flex w-full items-center gap-1.5 has-[[data-force-open]]:pb-10", user ? "justify-end" : "justify-start")}>
        <div
          data-chat-bubble={simple ? "simple" : ""} data-look={user ? "user-bubble" : "bot-bubble"}
          data-raw-bubble={raw ? "" : undefined}
          className={cn(
            "relative",
            tabled ? "w-full min-w-0" : "w-fit min-w-0",
            simple ? !tabled && SIMPLE_BUBBLE_MAX : "max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] rounded-2xl text-[15px] leading-relaxed",
            emerging && !streamedReply(message.id) && "turn-answer",
            user && webhookView
              ? cn("border border-accent/25 bg-card text-ink", simple ? cn("rounded-[18px]", SIMPLE_BUBBLE_TEXT) : "shadow-[0_10px_30px_rgba(0,0,0,0.18)]")
              : attachmentsOnly || split || tabled
                ? cn("text-ink", simple && SIMPLE_BUBBLE_TEXT)
                : user
                  ? cn("whitespace-pre-wrap [overflow-wrap:anywhere] text-ink", simple ? SIMPLE_USER_BUBBLE : "bg-bubble-user px-4 py-2.5", ownBubbleStyle && "user-bubble-colored", simple && ownBubbleStyle && "antialiased")
                  : formatted
                    ? cn(formattedReplyWidth(text), "px-1 text-ink")
                    : simple ? cn(SIMPLE_BOT_BUBBLE, raw && "bg-[#f0f0f0]") : "bg-card px-4 py-2.5 text-ink",
            simple && join && !split && !attachmentsOnly && !tabled && joinedCorners(user ? "end" : "start", join),
          )}
          style={user && !webhookView && !attachmentsOnly ? ownBubbleStyle : undefined}
          title={stampTitle}
        >
          {user ? userActions : !tabled && botActions}
          {message.replyToId && (
            <div className="mb-2">
              <ReplyQuote
                message={replyTarget && (replyTarget.waitContinuation || canReplyToMessage(replyTarget)) ? replyTarget : null}
                fallbackName={botName}
                compact
                onJump={replyTarget && !replyTarget.waitContinuation ? () =>
                  dispatch({ type: "focusMessage", threadId, messageId: replyTarget.id })
                : undefined}
              />
            </div>
          )}
          {user && webhookView ? (
            <div className="min-w-[300px] max-w-[520px] overflow-hidden rounded-[inherit]">
              <div className="flex items-center gap-2 border-b border-accent/15 bg-accent/[0.055] px-4 py-2.5 text-[12px] font-medium text-accent">
                <Webhook size={13} />
                <span>{webhookView.app ? t("chat.appTask", { source: webhookView.app }) : t("chat.webhookTask")}</span>
              </div>
              <div className="chat-text px-4 py-3 whitespace-pre-wrap">{webhookView.task}</div>
              {webhookView.payload && (
                <details className="border-t border-hairline/30 bg-inset/25 px-4 py-2.5 text-[12px] text-ink-secondary">
                  <summary className="cursor-pointer select-none hover:text-ink">{t("chat.viewPayload")}</summary>
                  <pre className="mt-2 max-h-48 overflow-auto rounded-lg border border-hairline/25 bg-black/25 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink-secondary">{webhookView.payload}</pre>
                </details>
              )}
            </div>
          ) : user ? (
            <>
              {attachments && attachments.images.length + attachments.files.length > 0 && <AttachmentGallery images={attachments.images} files={attachments.files} message={{ threadId, messageId: message.id }} wholePictures={pickPictures(message.pointed)} eager={eagerAttachments} align="end" className={!visibleText ? "mb-0" : undefined} />}
              {visibleText && (
                <div
                  className={cn("chat-text", collapsible && "max-h-40 overflow-hidden [mask-image:linear-gradient(to_bottom,black_60%,transparent)]")}
                  data-citation-source={message.id}
                  data-citation-owner-type="bot"
                  data-citation-owner={botId}
                  data-citation-thread={threadId}
                >
                  <ThreadRefText text={visibleText} peers={mentionPeers} />
                </div>
              )}
              {cited && <SentCitations
                citations={cited.citations}
                onNavigate={async (citation: CitationAttachment) => {
                  if (citation.source.ownerType !== "bot" || !onBranch(citation.source.messageId)) return false;
                  dispatch({ type: "focusMessage", threadId, messageId: citation.source.messageId });
                  return highlightCitationSource(citation);
                }}
              />}
              {(message.steerUnconfirmed || (!message.intake && message.steered)) && <SteerNote message={message} continued={steerContinued} />}
              {(message.quickModel || message.taskRoute) && <QuickModelNote model={message.quickModel} route={message.taskRoute} />}
              <UserLineNote message={message} />
              {collapsible && (
                <button onClick={() => setExpanded(true)} className="mt-1 text-[13px] text-ink-secondary hover:text-ink">
                  {t("chat.showFull")}
                </button>
              )}
              {expanded && (
                <button onClick={() => setExpanded(false)} className="mt-1 text-[13px] text-ink-secondary hover:text-ink">
                  {t("chat.showLess")}
                </button>
              )}
            </>
          ) : (
            <MessageBoundary key={viewRaw ? "raw" : "rendered"} fallbackText={text || t("chat.generatedImage")}>
              {voiceNotes.length > 0 && (
                <div className={cn("flex flex-col", (text || generatedPaths.length > 0 || linkedFiles.length > 0) && "mb-2")}>
                  {voiceNotes.map((note) => (
                    <VoiceNoteBubble key={note.path} attachment={note} playbackRate={playbackRate} />
                  ))}
                </div>
              )}
              {fileGroup ? <AttachedFilesCard threadId={threadId} messages={fileGroup} eager={eagerAttachments} /> : !group && generatedPaths.length + linkedFiles.length > 0 && <AttachmentGallery images={generatedPaths} files={linkedFiles} originals={attached.originals} message={{ threadId, messageId: message.id }} className={text ? undefined : "mb-0"} eager={eagerAttachments} />}
              {split ? (
                <ConversationalReply simple={simple} join={join} segments={reply.segments} firstNew={reply.firstNew} citation={{ messageId: message.id, botId, threadId }}
                  renderSegment={(segment, start) => <ChatMarkdown text={segment} sourceStart={start} mentionPeers={mentionPeers} mentionPerson={mentionPerson} message={{ threadId, messageId: message.id }} delivered={group?.delivered} originals={group?.originals} />} />
              ) : tabled && blocks ? (
                <ReplyBlocks blocks={blocks} join={join} tray={botActions} citation={{ messageId: message.id, ownerType: "bot", ownerId: botId, threadId }}
                  render={(block, start) => <ChatMarkdown text={block} sourceStart={start} mentionPeers={mentionPeers} mentionPerson={mentionPerson} message={{ threadId, messageId: message.id }} delivered={group?.delivered} originals={group?.originals} />} />
              ) : viewRaw && text ? (
                <div data-citation-source={message.id} data-citation-owner-type="bot" data-citation-owner={botId} data-citation-thread={threadId}><RawMarkdownView text={text} /></div>
              ) : text ? (
                <div data-citation-source={message.id} data-citation-owner-type="bot" data-citation-owner={botId} data-citation-thread={threadId}><ChatMarkdown text={text} mentionPeers={mentionPeers} mentionPerson={mentionPerson} message={{ threadId, messageId: message.id }} delivered={group?.delivered} originals={group?.originals} /></div>
              ) : null}
              {group && group.images.length + group.files.length > 0 && <AttachmentGallery images={group.images} files={group.files} originals={group.originals} message={{ threadId, messageId: message.id }} eager={eagerAttachments} beneath />}
              {replyFiles && replyFiles.length > 0 && <AttachedFilesCard threadId={threadId} messages={replyFiles} eager={eagerAttachments} inline />}
            </MessageBoundary>
          )}
        </div>
        {!timeBelow && <span
          data-message-time="hover"
          className={cn(
            "self-end pb-1 text-[12px] font-medium leading-4 tabular-nums whitespace-nowrap text-ink-tertiary opacity-0 transition-opacity motion-reduce:transition-none group-hover:opacity-100 touch:hidden",
            user ? "order-first me-2" : "ms-2",
          )}
        >
          {formatTime(message.at)}
        </span>}
      </div>
      {Boolean(message.reactions?.length) && <ReactionChips threadId={threadId} message={message} bots={bots} align={user ? "end" : "start"} canReact={canReact} />}
      {timeBelow && <span data-message-time="" title={stampTitle} className="mt-0.5 px-1 text-[12px] font-medium leading-4 tabular-nums whitespace-nowrap text-ink-tertiary">{formatTime(message.at)}</span>}
      {peer && expanded && peerLong && <PeerOpenedActions peer={peer} bots={bots} botId={botId} botName={botName} onFold={() => { setExpanded(false); setFolded(true); }} />}{earlierRound !== undefined && expanded && <button type="button" onClick={() => setExpanded(false)} className="mt-1 pl-0.5 text-[13px] text-ink-secondary hover:text-ink">{t("chat.showLess")}</button>}
      {forked && <ForkLinks kind="bot" ownerId={botId} threadId={threadId} messageId={message.id} phone={phone} />}
      {forks.length > 1 && <VersionSwitch versions={forks} index={versionIndex} onSwitch={switchTo} />}
    </div>
  );
});
