import { useEffect, useMemo, useRef, useState, type RefObject } from "react";

import { splitTranscriptCitations } from "@/lib/citations";
import { appendDraftAttachments, prependComposerDraft, rememberFailedComposerSend } from "@/lib/drafts";
import { pointedElements, tryPrependPointedChips } from "@/lib/pointed-chips";
import { randomUuid } from "@/lib/random-uuid";
import type { Action, AppState, Bot, Group } from "@/state/store";
import {
  composerCanSteerQueuedMessages,
  doubleEnterSteerWindowExpiresAt,
  filterVisibleQueuedMessages,
  queuedImageNeedsStop,
  roomSteersQueued,
  steerableQueued,
  STOP_AFTER_STEER_MS,
} from "./ComposerQueuedMessages";

export type ComposerQueuedItem = AppState["pendingQueued"][string][number];

export function useComposerQueuedMessages({
  bot,
  group,
  threadId,
  draftId,
  draftIdRef,
  inputRef,
  queued,
  sharedChat,
  busy,
  locked,
  blocking,
  canSteer,
  steerSupport,
  steerImages,
  agentsMcp,
  groupBusyBotId,
  dispatch,
}: {
  bot: Bot | undefined;
  group: Group | undefined;
  threadId: string;
  draftId: string;
  draftIdRef: RefObject<string>;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  queued: readonly ComposerQueuedItem[] | undefined;
  sharedChat: boolean;
  busy: boolean;
  locked: boolean;
  blocking: boolean;
  canSteer: boolean;
  steerSupport: "yes" | "no" | "unknown";
  steerImages?: boolean;
  agentsMcp?: boolean;
  groupBusyBotId: string | null | undefined;
  dispatch: (action: Action) => void;
}) {
  const queuedMessages = useMemo(
    () => (sharedChat ? [] : filterVisibleQueuedMessages(queued, group?.messages ?? bot?.messages)),
    [sharedChat, queued, group?.messages, bot?.messages],
  );
  const pendingCount = queuedMessages.length;
  const steerable = steerableQueued(queuedMessages, !group && agentsMcp === true);
  const commandQueued = steerable.length < pendingCount;
  const queuedNeedStop = (commandQueued && steerable.length === 0) || queuedImageNeedsStop(steerable[0]?.text, steerImages, Boolean(group));
  const canSteerQueued = composerCanSteerQueuedMessages(
    busy,
    locked,
    pendingCount,
    blocking,
  );
  const roomSteers = Boolean(group) && roomSteersQueued(canSteer, groupBusyBotId);
  const [steering, setSteering] = useState(false);

  const interruptTurn = () => {
    if (group) dispatch({ type: "interruptGroup", groupId: group.id, threadId });
    else if (bot) dispatch({ type: "interrupt", botId: bot.id, threadId });
  };

  const sendStops = !group && !(steerable[0] ?? queuedMessages[0])?.modification && (steerSupport === "no" || (canSteer && queuedNeedStop)), offered = canSteerQueued ? (sendStops ? "stop" : canSteer ? "steer" : null) : null;
  // Steer turns into "Stop and send" under the pointer once the messages it took are gone: the second click of a double click stops nothing.
  const offer = useRef({ kind: offered, stopSince: 0 });
  useEffect(() => { offer.current = { kind: offered, stopSince: offered === "stop" && offer.current.kind === "steer" ? Date.now() : 0 }; }, [offered]);
  const queueHeadId = (steerable[0] ?? queuedMessages[0])?.queueId;
  const steerQueued = () => {
    if (!queueHeadId || (sendStops && Date.now() - offer.current.stopSince < STOP_AFTER_STEER_MS)) return;
    setSteering(true);
    const settle = () => setSteering(false);
    if (group) {
      if (roomSteers) dispatch({ type: "steerGroupQueued", groupId: group.id, threadId, queueId: queueHeadId, force: true, onError: settle, onSettled: settle });
      else settle();
    } else if (bot && canSteer && !queuedNeedStop) {
      dispatch({ type: "steerQueued", botId: bot.id, threadId, queueId: queueHeadId, onError: settle, onSettled: settle });
    } else if (bot && sendStops) {
      dispatch({ type: "interrupt", botId: bot.id, threadId, sendQueued: true, onError: settle });
    } else {
      settle();
    }
  };
  useEffect(() => setSteering(false), [threadId, queueHeadId]);

  // Only a confirmed removal hands the words back, so a message that already drained into a turn is never resent.
  const editQueued = (queueId: string) => {
    const queuedItem = queuedMessages.find((item) => item.queueId === queueId);
    if (!queuedItem) return;
    const targetDraftId = draftId;
    const onCancelled = () => {
      if (group && queuedItem.pointedChips && !tryPrependPointedChips(threadId, queuedItem.pointedChips)) {
        rememberFailedComposerSend(targetDraftId, {
          sendId: randomUuid(),
          text: queuedItem.text,
          requestText: queuedItem.text,
          threadId,
          channelMode: queuedItem.channelMode ?? "chat",
          replyToId: queuedItem.replyToId,
          mentions: queuedItem.mentions,
          pointed: queuedItem.pointed ?? pointedElements(queuedItem.pointedChips),
          pointedChips: queuedItem.pointedChips,
        });
        return;
      }
      const cited = splitTranscriptCitations(queuedItem.text);
      if (cited.display) prependComposerDraft(targetDraftId, cited.display);
      appendDraftAttachments(targetDraftId, cited.citations);
      if (targetDraftId !== draftIdRef.current) return;
      requestAnimationFrame(() => {
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(cited.display.length, cited.display.length);
      });
    };
    if (group) dispatch({ type: "cancelGroupQueued", groupId: group.id, threadId, queueId, onCancelled });
    else if (bot) dispatch({ type: "cancelQueued", botId: bot.id, threadId, queueId, onCancelled });
  };

  const cancelQueued = (queueId: string) => {
    if (group) dispatch({ type: "cancelGroupQueued", groupId: group.id, threadId, queueId });
    else if (bot) dispatch({ type: "cancelQueued", botId: bot.id, threadId, queueId });
  };

  const steerAgainUntilRef = useRef(0);
  const prevPendingCountRef = useRef(pendingCount);
  useEffect(() => {
    const expiresAt = doubleEnterSteerWindowExpiresAt(
      prevPendingCountRef.current,
      pendingCount,
      busy,
      group ? roomSteers : canSteer,
    );
    if (expiresAt !== null) steerAgainUntilRef.current = expiresAt;
    prevPendingCountRef.current = pendingCount;
  }, [pendingCount, busy, canSteer, group, roomSteers]);

  useEffect(() => {
    if (!busy || pendingCount === 0) {
      setSteering(false);
      return;
    }
    if (!steering) return;
    const timeout = window.setTimeout(() => setSteering(false), 20_000);
    return () => window.clearTimeout(timeout);
  }, [busy, pendingCount, steering]);

  return {
    queuedMessages,
    pendingCount,
    steerable,
    commandQueued,
    queuedNeedStop,
    queuedImagesNeedStop: queuedNeedStop,
    sendStops,
    canSteerQueued,
    roomSteers,
    steering,
    steerAgainUntilRef,
    interruptTurn,
    steerQueued,
    editQueued,
    cancelQueued,
  };
}
