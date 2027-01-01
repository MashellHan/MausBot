import {
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DependencyList,
  type PointerEvent,
  type TouchEvent,
  type WheelEvent,
} from "react";
import { BOTTOM_FOLLOW_THRESHOLD, followBottomGrowth, haltBottomChase, useBottomFollowResize } from "@/lib/bottom-follow";
import { afterPaint } from "@/lib/after-paint";
import { keepsReadingPlace } from "@/lib/drafts";
import { useFocusMessage } from "@/lib/focus-message";
import { settleNearScreen } from "@/lib/on-screen";
import {
  TRANSCRIPT_WINDOW_SIZE,
  capWindowEnd,
  capWindowStart,
  firstFrameRow,
  focusWindowRange,
  followWindowStart,
  holdRows,
  resolveTranscriptWindow,
  tailWindowStart,
  windowAfterPrepend,
  windowEarlier,
  windowLater,
  withRestingCard,
  type RowVisibility,
  type TranscriptWindowBounds,
} from "@/lib/transcript-window";
import { copyText } from "@/lib/copy-text";
import { reducedMotion } from "@/lib/onboarding";
import { copyInTranscriptScope, restoreSelection, selectedRows, setSelectionAside, type SetAsideSelection } from "@/lib/transcript-selection";
import {
  JUMP_TO_LATEST_DELAY_MS,
  initialTranscriptFollow,
  rememberTranscriptPosition,
  rowScrollTop,
  rowsInView,
  settleScroll,
  topRow,
  transitionTranscriptFollow,
  wantsJumpToLatest,
  type TranscriptFollow,
  type TranscriptFollowEvent,
} from "@/lib/transcript-follow";
import { hasLiveReply } from "@/state/live-reply";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import {
  ANCHOR_DRIFT_TOLERANCE_PX,
  AUTO_EXPAND_TOP_THRESHOLD,
  COMPOSITOR_GUARD_DRIFT_PX,
  MOMENTUM_SETTLE_MS,
  MOMENTUM_VELOCITY_PX_PER_MS,
  PREPEND_PENDING_ARM_MS,
  PROGRAMMATIC_SCROLL_TOLERANCE_PX,
  anchorContentShift,
  anchorViewportDrift,
  captureViewportAnchor,
  clampScrollTop,
  isCompactScrollViewport,
  isTouchScrollPlatform,
  maxScrollTopOf,
  planPostCommitAnchorReconcile,
  resetAnchorLocks,
  resolveAnchorTargetScrollTop,
  computeNextWindow,
  startCompositorAnchorGuard,
  stepAheadDistance,
  topObserverRootMargin,
  type AnchorReconcileState,
  type CommitMeta,
  type CompositorGuardHandle,
  type ViewportAnchorSnapshot,
} from "./transcript-viewport-anchor";

export { AUTO_EXPAND_TOP_THRESHOLD };

const TOUCH_MOVE_DEADZONE_PX = 4;
const WIDGETS_WITH_OWN_ARROW_KEYS = '[role="menu"], [role="menubar"], [role="listbox"], [role="tree"], [role="grid"], [role="tablist"], [role="radiogroup"], [role="slider"], select, [contenteditable="true"]';
const gapBelow = (el: HTMLElement) => el.scrollHeight - clampScrollTop(el) - el.clientHeight;
const atEndOf = (el: HTMLElement | null) => !el || gapBelow(el) < BOTTOM_FOLLOW_THRESHOLD;

interface TranscriptVisit {
  key: string;
  follow: TranscriptFollow;
  /** The row to put back at the top, and the window that draws it; absent when the visit opens at the end. */
  restore?: { rowId: string; offsetWithinRow: number } & TranscriptWindowBounds;
}

type HeldWindow = { key: string; first: string | undefined; stepId?: number; deferredPrepend?: boolean } & TranscriptWindowBounds;
const openVisit = (key: string): TranscriptVisit => ({ key, follow: initialTranscriptFollow(true) });
const WINDOW_HELPERS = { windowAfterPrepend, followWindowStart, tailWindowStart, capWindowEnd, capWindowStart, windowSize: TRANSCRIPT_WINDOW_SIZE };

export function useTranscriptViewport<T extends { id: string; role?: string; liveSendNonce?: number; outboxRestored?: boolean }>({
  ownerId,
  threadId,
  messages,
  pinOn,
  transcriptShown = true,
  hasMore = false,
  rests,
  isRowVisible,
}: {
  ownerId: string;
  threadId: string;
  messages: readonly T[];
  pinOn: DependencyList;
  transcriptShown?: boolean;
  hasMore?: boolean;
  rests?: (row: T) => boolean;
  isRowVisible?: RowVisibility<T>;
}) {
  const focusMessage = useStoreSelector((state) => state.focusMessage);
  const olderPending = useStoreSelector((state) => Boolean(state.loadingOlder[threadId]));
  const dispatch = useStoreDispatch();
  const scrollRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const touchY = useRef(0);

  const transcriptKey = `${ownerId}:${threadId}`;
  const tailStart = tailWindowStart(messages, TRANSCRIPT_WINDOW_SIZE, isRowVisible);

  // Committed anchor state machine: mutated only in event handlers and post-commit layout effects, never during render.
  const anchorState = useRef<AnchorReconcileState>({
    committedAnchor: null,
    pendingPrependAnchor: null,
    pendingStepAnchor: null,
    pendingStepId: null,
    expanding: false,
    autoEarlierCooldownUntil: 0,
  });
  const stepSeq = useRef(0);
  const restingCardId = useRef<string | undefined>(undefined);
  const compositorGuard = useRef<CompositorGuardHandle | null>(null);

  const dragging = useRef(false);
  const setAside = useRef<{ key: string; selection: SetAsideSelection } | null>(null);
  const transcriptKeyRef = useRef(transcriptKey);
  transcriptKeyRef.current = transcriptKey;
  const transcriptShownRef = useRef(transcriptShown);
  transcriptShownRef.current = transcriptShown;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const isRowVisibleRef = useRef(isRowVisible);
  isRowVisibleRef.current = isRowVisible;
  if (setAside.current && (!transcriptShown || setAside.current.key !== transcriptKey)) setAside.current = null;

  const lastTop = useRef(0);
  const movingDown = useRef(false);
  const touchActive = useRef(false);
  const touchGestured = useRef(false);
  const momentumActive = useRef(false);
  const momentumTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prependArmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastScrollSample = useRef<{ top: number; time: number } | null>(null);
  const programmaticScrollTop = useRef<number | null>(null);
  const userScrollToken = useRef(0);
  const deferredPrependPending = useRef(false);
  const deferredFirstFramePending = useRef(false);
  const committedScrollable = useRef(true);
  const committedNearBottom = useRef(true);

  const isGestureGated = () =>
    (touchActive.current || momentumActive.current || momentumTimer.current !== null)
    && committedScrollable.current
    && isTouchScrollPlatform();
  const stepAhead = (el: HTMLElement) => stepAheadDistance(el, isCompactScrollViewport());

  const cancelCompositorGuard = useCallback(() => {
    compositorGuard.current?.cancel();
    compositorGuard.current = null;
  }, []);

  const markUserScrolled = useCallback(() => {
    userScrollToken.current += 1;
    cancelCompositorGuard();
  }, [cancelCompositorGuard]);

  const applyProgrammaticScrollTop = useCallback((el: HTMLElement, target: number) => {
    const clamped = Math.max(0, Math.min(target, maxScrollTopOf(el)));
    programmaticScrollTop.current = clamped;
    el.scrollTop = clamped;
    lastTop.current = clampScrollTop(el);
  }, []);

  const armCompositorGuard = useCallback((el: HTMLElement, snap: ViewportAnchorSnapshot) => {
    cancelCompositorGuard();
    const tokenAtStart = userScrollToken.current;
    const keyAtStart = transcriptKeyRef.current;
    compositorGuard.current = startCompositorAnchorGuard(
      el,
      () => transcriptRef.current,
      snap,
      () => followRef.current || touchActive.current || userScrollToken.current !== tokenAtStart || transcriptKeyRef.current !== keyAtStart,
      (target) => applyProgrammaticScrollTop(el, target),
    );
  }, [applyProgrammaticScrollTop, cancelCompositorGuard]);

  const keepSelection = (
    next: TranscriptWindowBounds,
    refused?: TranscriptWindowBounds,
    rows: readonly T[] = messages,
    visible: RowVisibility<T> | undefined = isRowVisible,
  ): TranscriptWindowBounds => {
    const list = transcriptRef.current;
    if (!list || typeof document === "undefined") return next;
    const held = selectedRows(list, (rowId) => rowId.startsWith("live:") ? rows.length - 1 : rows.findIndex((message) => message.id === rowId));
    const kept = held && holdRows(next, rows, held, undefined, visible);
    if (!held || kept) return kept ?? next;
    if (dragging.current && refused) return refused;
    const aside = setSelectionAside(list);
    if (aside) setAside.current = { key: transcriptKey, selection: aside };
    return next;
  };

  const keepOnScreenFromCommitted = (next: TranscriptWindowBounds, rows: readonly T[] = messages, visible: RowVisibility<T> | undefined = isRowVisible) => {
    const snap = anchorState.current.committedAnchor;
    if (!snap || snap.key !== transcriptKey || snap.rows.length === 0) return next;
    const indices = snap.rows.map((row) => rows.findIndex((message) => message.id === row.rowId)).filter((index) => index >= 0);
    return indices.length > 0 ? (holdRows(next, rows, { first: Math.min(...indices), last: Math.max(...indices) }, Infinity, visible) ?? next) : next;
  };

  const keepOnScreenLive = (next: TranscriptWindowBounds, rows: readonly T[] = messages, visible: RowVisibility<T> | undefined = isRowVisible) => {
    const el = scrollRef.current, list = transcriptRef.current;
    if (!el || !list) return next;
    const shown = rowsInView(el, list, restingCardId.current).map((row) => rows.findIndex((message) => message.id === row.rowId)).filter((index) => index >= 0);
    return shown.length === 0 ? next : holdRows(next, rows, { first: Math.min(...shown), last: Math.max(...shown) }, Infinity, visible)!;
  };

  const readingBottom = () => {
    const el = scrollRef.current;
    return el ? gapBelow(el) <= el.clientHeight : committedNearBottom.current;
  };

  const [visit, setVisit] = useState(() => openVisit(transcriptKey));
  const [transcriptWindow, setTranscriptWindow] = useState<HeldWindow>(
    () => ({ key: transcriptKey, first: messages[0]?.id, start: visit.restore?.start ?? tailStart, end: visit.restore?.end ?? null }),
  );
  const followNow = useRef<{ key: string; follow: TranscriptFollow }>({ key: visit.key, follow: visit.follow });
  const followRef = useRef(visit.follow.mode === "following");
  const switched = transcriptWindow.key !== transcriptKey;
  const current = visit.key === transcriptKey ? visit : openVisit(transcriptKey);
  if (current !== visit) setVisit(current);
  if (followNow.current.key !== transcriptKey) {
    followNow.current = { key: transcriptKey, follow: current.follow };
    followRef.current = current.follow.mode === "following";
  }
  const follow = followNow.current.follow;
  const following = follow.mode === "following";
  const first = messages[0]?.id;
  const [trackedVisible, setTrackedVisible] = useState<RowVisibility<T> | undefined>(() => isRowVisible);
  const visibilityChanged = trackedVisible !== isRowVisible;
  if (visibilityChanged) setTrackedVisible(() => isRowVisible);

  const proposed = switched
    ? { start: current.restore?.start ?? tailStart, end: current.restore?.end ?? null, added: -1, deferredPrepend: false }
    : computeNextWindow(transcriptWindow, messages, following, readingBottom, WINDOW_HELPERS, isRowVisible, isGestureGated());
  const adjusted = !switched && visibilityChanged && !following && proposed.end !== null
    ? { ...proposed, ...capWindowEnd(proposed, messages, isRowVisible) }
    : proposed;
  const moves = adjusted.start !== transcriptWindow.start || adjusted.end !== transcriptWindow.end;
  const next = !switched && moves ? { ...adjusted, ...keepSelection(following ? adjusted : keepOnScreenFromCommitted(adjusted)) } : adjusted;
  if (switched || next.start !== transcriptWindow.start || next.end !== transcriptWindow.end || first !== transcriptWindow.first) {
    setTranscriptWindow({
      key: transcriptKey,
      first,
      start: next.start,
      end: next.end,
      stepId: switched ? undefined : transcriptWindow.stepId,
      deferredPrepend: switched ? false : (next.deferredPrepend || transcriptWindow.deferredPrepend),
    });
  }

  const { visible: windowedMessages, hiddenCount, laterCount, startIndex, endIndex } = useMemo(() => {
    const range = resolveTranscriptWindow(messages, transcriptWindow.start, TRANSCRIPT_WINDOW_SIZE, transcriptWindow.end, isRowVisible);
    return { ...range, visible: withRestingCard(messages, range.visible, range.startIndex, rests) };
  }, [messages, transcriptWindow.start, transcriptWindow.end, rests, isRowVisible]);

  const [firstFrame, setFirstFrame] = useState<{ key: string; from: string } | null>(() => {
    if (typeof document === "undefined") return null;
    const jumping = Boolean(focusMessage && !focusMessage.consumed && focusMessage.threadId === threadId);
    if (visit.restore || jumping) return null;
    const from = firstFrameRow(resolveTranscriptWindow(messages, tailStart, TRANSCRIPT_WINDOW_SIZE, null, isRowVisible).visible, isRowVisible);
    return from ? { key: transcriptKey, from } : null;
  });
  if (switched) {
    const jumping = Boolean(focusMessage && !focusMessage.consumed && focusMessage.threadId === threadId);
    const from = current.restore || jumping
      ? undefined
      : firstFrameRow(resolveTranscriptWindow(messages, next.start, TRANSCRIPT_WINDOW_SIZE, next.end, isRowVisible).visible, isRowVisible);
    if (firstFrame?.key !== transcriptKey || firstFrame.from !== from) setFirstFrame(from ? { key: transcriptKey, from } : null);
  }
  const drawFrom = firstFrame?.key === transcriptKey ? firstFrame.from : undefined;
  const drawFromRef = useRef(drawFrom);
  drawFromRef.current = drawFrom;
  const filling = useRef<{ key: string; anchor: ViewportAnchorSnapshot | null } | null>(null);
  const windowRef = useRef(transcriptWindow);
  windowRef.current = transcriptWindow;
  restingCardId.current = windowedMessages[0] && windowedMessages[0] !== messages[startIndex] ? windowedMessages[0].id : undefined;
  const drawnBounds: TranscriptWindowBounds = { start: startIndex, end: laterCount > 0 ? endIndex : null };
  const drawnBoundsRef = useRef(drawnBounds);
  drawnBoundsRef.current = drawnBounds;
  const laterRef = useRef(laterCount);
  laterRef.current = laterCount;

  const refreshCommittedAnchor = useCallback((key: string = transcriptKeyRef.current) => {
    const el = scrollRef.current;
    if (!el) return;
    committedScrollable.current = el.scrollHeight - el.clientHeight >= 1;
    committedNearBottom.current = gapBelow(el) <= el.clientHeight;
    anchorState.current.committedAnchor = captureViewportAnchor(key, el, transcriptRef.current, drawnBoundsRef.current, { skipRowId: restingCardId.current });
  }, []);

  const fillNow = useCallback((key: string = followNow.current.key) => {
    if (followNow.current.key !== key) return;
    if (!followRef.current && isGestureGated()) {
      deferredFirstFramePending.current = true;
      return;
    }
    deferredFirstFramePending.current = false;
    const snap = captureViewportAnchor(key, scrollRef.current, transcriptRef.current, drawnBoundsRef.current, { skipRowId: restingCardId.current })
      ?? anchorState.current.committedAnchor;
    filling.current = { key, anchor: snap };
    setFirstFrame((staged) => staged?.key === key ? null : staged);
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current, filled = filling.current;
    if (!el) return;
    if (drawFrom) {
      if (el.scrollHeight <= el.clientHeight) fillNow(transcriptKey);
      return;
    }
    filling.current = null;
    if (filled?.key !== transcriptKey) return;
    if (followRef.current) {
      applyProgrammaticScrollTop(el, el.scrollHeight);
      refreshCommittedAnchor(transcriptKey);
      return;
    }
    const snap = filled.anchor ?? anchorState.current.committedAnchor;
    if (snap) {
      const resolved = resolveAnchorTargetScrollTop(el, transcriptRef.current, snap, lastTop.current);
      if (resolved) {
        applyProgrammaticScrollTop(el, resolved.target);
        refreshCommittedAnchor(transcriptKey);
        if (anchorState.current.committedAnchor) armCompositorGuard(el, anchorState.current.committedAnchor);
        return;
      }
    }
    refreshCommittedAnchor(transcriptKey);
  }, [drawFrom, fillNow, transcriptKey, applyProgrammaticScrollTop, armCompositorGuard, refreshCommittedAnchor]);

  useEffect(() => drawFrom ? afterPaint(() => startTransition(() => fillNow(transcriptKey))) : undefined, [drawFrom, fillNow, transcriptKey]);

  const atLiveEnd = (el: HTMLElement | null) => laterRef.current === 0 && atEndOf(el);
  const nearWindowBottom = () => {
    const el = scrollRef.current;
    return laterCount > 0 && Boolean(el) && gapBelow(el!) <= stepAhead(el!);
  };

  const [, setFollowShown] = useState(follow);
  const navigationCount = useRef(0);
  const smoothFollow = useCallback(() => hasLiveReply(threadId) && !reducedMotion(), [threadId]);
  const followEvent = useCallback((event: TranscriptFollowEvent) => {
    const before = followNow.current.follow;
    let after = transitionTranscriptFollow(before, event);
    if (event.type === "navigated") navigationCount.current += 1;
    if (after === before) return;
    const el = scrollRef.current;
    if (el && before.mode === "following" && after.mode === "released") {
      haltBottomChase(el);
      if (smoothFollow()) el.scrollTo({ top: el.scrollTop });
      if (!atLiveEnd(el)) after = transitionTranscriptFollow(after, { type: "leftEnd" });
    }
    followNow.current = { key: followNow.current.key, follow: after };
    followRef.current = after.mode === "following";
    if (after.mode === "following") {
      cancelCompositorGuard();
      const s = anchorState.current;
      if (s.pendingStepId !== null) {
        if (s.pendingStepAnchor?.stepId === s.pendingStepId) s.pendingStepAnchor = null;
        s.pendingStepId = null;
      }
      s.pendingPrependAnchor = null;
      s.expanding = false;
      deferredPrependPending.current = false;
      rememberTranscriptPosition(followNow.current.key, { atEnd: true });
    } else {
      refreshCommittedAnchor(followNow.current.key);
    }
    setFollowShown(after);
  }, [smoothFollow, cancelCompositorGuard, refreshCommittedAnchor]);
  const setBottomFollow = useCallback((nextFollow: boolean) => followEvent({ type: nextFollow ? "followEnd" : "navigated" }), [followEvent]);

  const nearEnd = () => atLiveEnd(scrollRef.current);
  const noteEnd = useCallback(() => {
    if (scrollRef.current) followEvent({ type: atLiveEnd(scrollRef.current) ? "reachedEnd" : "leftEnd" });
  }, [followEvent]);

  const recordFrame = useRef(false);
  const recordPosition = () => {
    if (recordFrame.current) return;
    recordFrame.current = true;
    requestAnimationFrame(() => {
      recordFrame.current = false;
      const el = scrollRef.current, list = transcriptRef.current, key = followNow.current.key;
      if (!el || !list || key !== windowRef.current.key) return;
      if (followRef.current || nearEnd()) return rememberTranscriptPosition(key, { atEnd: true });
      const top = topRow(el, list);
      if (top) rememberTranscriptPosition(key, { atEnd: false, ...top, windowStart: windowRef.current.start, windowEnd: windowRef.current.end });
    });
  };

  const noteLeftEnd = useCallback(() => {
    if (!atLiveEnd(scrollRef.current)) followEvent({ type: "leftEnd" });
  }, [followEvent]);

  // Compensate asynchronous height changes above the reading viewport while `[overflow-anchor:none]` is active.
  const onTranscriptResize = useCallback((relaid: boolean) => {
    const el = scrollRef.current;
    if (!el) return;
    const keepEnd = followRef.current || (relaid && !wantsJumpToLatest(followNow.current.follow));
    if (keepEnd) {
      programmaticScrollTop.current = maxScrollTopOf(el);
      followBottomGrowth(el, true, followRef.current && smoothFollow());
      lastTop.current = clampScrollTop(el);
      refreshCommittedAnchor(transcriptKeyRef.current);
      return;
    }
    const snap = anchorState.current.committedAnchor;
    if (!relaid && snap && snap.key === transcriptKeyRef.current && !touchActive.current && !momentumActive.current && !anchorState.current.pendingPrependAnchor) {
      const measured = anchorContentShift(el, transcriptRef.current, snap);
      if (measured && Math.abs(measured.shift) > ANCHOR_DRIFT_TOLERANCE_PX) {
        applyProgrammaticScrollTop(el, measured.target);
        refreshCommittedAnchor(transcriptKeyRef.current);
        noteLeftEnd();
        return;
      }
    }
    refreshCommittedAnchor(transcriptKeyRef.current);
    noteLeftEnd();
  }, [noteLeftEnd, smoothFollow, applyProgrammaticScrollTop, refreshCommittedAnchor]);
  useBottomFollowResize(scrollRef, transcriptRef, transcriptShown ? transcriptKey : null, onTranscriptResize);

  const newest = messages.at(-1);
  const newestId = newest?.id;
  const newestSendNonce = newest?.liveSendNonce;
  const sent = newestId?.startsWith("optimistic-") && (newestSendNonce !== undefined || !newest?.outboxRestored) ? newestId : undefined;
  const keepPlace = sent !== undefined && keepsReadingPlace(sent.slice("optimistic-".length));
  useLayoutEffect(() => {
    if (sent === undefined) return;
    if (!keepPlace) setBottomFollow(true);
    else if (!atLiveEnd(scrollRef.current)) setBottomFollow(false);
  }, [sent, newestSendNonce, keepPlace, setBottomFollow]);

  useLayoutEffect(() => {
    const el = scrollRef.current, list = transcriptRef.current, restore = current.restore;
    if (!el || !list || !restore) return;
    const navigations = navigationCount.current, userToken = userScrollToken.current;
    const target = () => rowScrollTop(el, list, restore.rowId, restore.offsetWithinRow);
    const top = target();
    if (top === undefined) return;
    applyProgrammaticScrollTop(el, top);
    settleScroll(
      el,
      target,
      () => navigationCount.current !== navigations || userScrollToken.current !== userToken || touchActive.current || followNow.current.key !== current.key,
      (offset) => {
        programmaticScrollTop.current = offset;
        lastTop.current = Math.max(0, Math.min(offset, maxScrollTopOf(el)));
      },
    );
  }, [current, applyProgrammaticScrollTop]);

  useLayoutEffect(() => {
    const aside = setAside.current, list = transcriptRef.current;
    if (!aside) return;
    if (!transcriptShown || aside.key !== transcriptKey) {
      setAside.current = null;
      return;
    }
    if (!list) return;
    const active = list.ownerDocument.getSelection();
    if ((active && !active.isCollapsed) || restoreSelection(list, aside.selection) !== "waiting") setAside.current = null;
  });

  const appliedFocus = useRef<number | null>(null);
  useLayoutEffect(() => {
    const focus = focusMessage;
    if (!focus || focus.consumed || focus.threadId !== threadId || appliedFocus.current === focus.nonce) return;
    const targetIndex = messages.findIndex((message) => message.id === focus.messageId);
    if (targetIndex < 0) return;
    appliedFocus.current = focus.nonce;
    const range = focusWindowRange(messages, targetIndex, TRANSCRIPT_WINDOW_SIZE, isRowVisible);
    followEvent({ type: "navigated" });
    followEvent({ type: "leftEnd" });
    if (drawFromRef.current) setFirstFrame(null);
    resetAnchorLocks(anchorState.current);
    deferredPrependPending.current = false;
    deferredFirstFramePending.current = false;
    cancelCompositorGuard();
    setTranscriptWindow({ key: transcriptKey, first: messages[0]?.id, ...keepSelection(range) });
  }, [threadId, messages, followEvent, focusMessage, transcriptKey, isRowVisible, cancelCompositorGuard]);
  useFocusMessage(threadId, messages.length > 0, transcriptRef);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (!followRef.current) return noteLeftEnd();
    const maxTop = maxScrollTopOf(el);
    if (Math.abs(el.scrollTop - maxTop) <= 0.5) {
      lastTop.current = clampScrollTop(el);
      refreshCommittedAnchor(transcriptKey);
      return;
    }
    programmaticScrollTop.current = maxTop;
    haltBottomChase(el);
    el.scrollTo({ top: el.scrollHeight });
    lastTop.current = clampScrollTop(el);
    refreshCommittedAnchor(transcriptKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pinOn is the caller's dependency list
  }, [transcriptKey, messages.length, laterCount > 0, ...pinOn]);

  useLayoutEffect(() => () => {
    resetAnchorLocks(anchorState.current, true);
    deferredPrependPending.current = false;
    deferredFirstFramePending.current = false;
    cancelCompositorGuard();
    if (momentumTimer.current) { clearTimeout(momentumTimer.current); momentumTimer.current = null; }
    if (prependArmTimer.current) { clearTimeout(prependArmTimer.current); prependArmTimer.current = null; }
    momentumActive.current = false;
  }, [transcriptKey, cancelCompositorGuard]);

  const olderPendingRef = useRef(olderPending);
  olderPendingRef.current = olderPending;

  const holdRowForPrepend = useCallback(() => {
    anchorState.current.pendingStepId = null;
    anchorState.current.pendingStepAnchor = null;
    const snap = captureViewportAnchor(transcriptKeyRef.current, scrollRef.current, transcriptRef.current, drawnBoundsRef.current, {
      skipRowId: restingCardId.current,
      awaitingPrepend: true,
    }) ?? anchorState.current.committedAnchor;
    const armed = snap ? { ...snap, awaitingPrepend: true } : null;
    anchorState.current.pendingPrependAnchor = armed;
    if (prependArmTimer.current) clearTimeout(prependArmTimer.current);
    // Safety release if the dispatched load never flips `olderPending` to true (e.g. empty/no-op/sync failure or hydrate reset).
    prependArmTimer.current = setTimeout(() => {
      prependArmTimer.current = null;
      if (!olderPendingRef.current && anchorState.current.pendingPrependAnchor === armed) {
        anchorState.current.pendingPrependAnchor = null;
        if (anchorState.current.pendingStepId === null) anchorState.current.expanding = false;
      }
    }, PREPEND_PENDING_ARM_MS);
    setBottomFollow(false);
  }, [setBottomFollow]);

  const prevRenderMeta = useRef<CommitMeta>({
    key: transcriptKey,
    firstId: first,
    start: transcriptWindow.start,
    end: transcriptWindow.end,
    olderPending,
    length: messages.length,
  });

  useLayoutEffect(() => {
    const el = scrollRef.current, list = transcriptRef.current, prev = prevRenderMeta.current;
    const switchedKey = prev.key !== transcriptKey;
    const firstChanged = prev.firstId !== first;
    const boundsChanged = prev.start !== transcriptWindow.start || prev.end !== transcriptWindow.end;
    const pendingChanged = prev.olderPending !== olderPending;
    const lengthChanged = prev.length !== messages.length;
    prevRenderMeta.current = { key: transcriptKey, firstId: first, start: transcriptWindow.start, end: transcriptWindow.end, olderPending, length: messages.length };

    if (!el) return;
    const s = anchorState.current;
    if (switchedKey) {
      resetAnchorLocks(s);
      deferredPrependPending.current = false;
      cancelCompositorGuard();
      refreshCommittedAnchor(transcriptKey);
      return;
    }
    if (transcriptWindow.deferredPrepend) deferredPrependPending.current = true;
    if (followRef.current) {
      if (s.pendingStepId !== null && transcriptWindow.stepId === s.pendingStepId) {
        s.pendingStepId = null;
        s.pendingStepAnchor = null;
        s.expanding = false;
      }
      refreshCommittedAnchor(transcriptKey);
      return;
    }

    const plan = planPostCommitAnchorReconcile(s, {
      transcriptKey,
      olderPending,
      windowStepId: transcriptWindow.stepId,
      firstChanged,
      boundsChanged,
      pendingChanged,
      lengthChanged,
      now: Date.now(),
    });
    let guardReady = false;
    if (plan.activeAnchor) {
      const resolved = resolveAnchorTargetScrollTop(el, list, plan.activeAnchor, lastTop.current, {
        preserveBottomEdgeOnly: plan.preserveBottomEdgeOnly,
        currentBounds: drawnBoundsRef.current,
      });
      if (resolved && Math.abs(resolved.target - clampScrollTop(el)) > ANCHOR_DRIFT_TOLERANCE_PX) {
        applyProgrammaticScrollTop(el, resolved.target);
        guardReady = plan.shouldArmGuard && !isGestureGated();
      } else {
        lastTop.current = clampScrollTop(el);
      }
    }
    refreshCommittedAnchor(transcriptKey);
    if (guardReady && s.committedAnchor) armCompositorGuard(el, s.committedAnchor);
    if (s.pendingStepId !== null && !plan.settledStep && s.committedAnchor) {
      s.pendingStepAnchor = { ...s.committedAnchor, stepId: s.pendingStepId };
    }
  });

  const asideForCopy = useCallback((target: EventTarget | null): SetAsideSelection | null => {
    const aside = setAside.current, scroller = scrollRef.current, list = transcriptRef.current;
    if (!aside || !transcriptShownRef.current || aside.key !== transcriptKeyRef.current || !scroller || !list) return null;
    const active = list.ownerDocument.getSelection();
    if (active && !active.isCollapsed) {
      setAside.current = null;
      return null;
    }
    return aside.selection.text.length > 0 && copyInTranscriptScope(scroller, list, target) ? aside.selection : null;
  }, []);

  const writeAsideToCopy = useCallback((defaultPrevented: boolean, target: EventTarget | null, clipboardData: DataTransfer | null | undefined, preventDefault: () => void) => {
    if (defaultPrevented) return;
    const aside = asideForCopy(target);
    if (!aside) return;
    if (clipboardData) clipboardData.setData("text/plain", aside.text);
    else void copyText(aside.text, { preserveWhitespace: true });
    preventDefault();
  }, [asideForCopy]);

  useLayoutEffect(() => settleNearScreen());
  useEffect(() => {
    if (typeof document === "undefined") return;
    const pressed = () => { setAside.current = null; };
    const released = () => { dragging.current = false; };
    const onSelectionChange = () => {
      if (!setAside.current) return;
      const active = (transcriptRef.current?.ownerDocument ?? document).getSelection();
      if (active && !active.isCollapsed) setAside.current = null;
    };
    const onCopy = (e: ClipboardEvent) => writeAsideToCopy(e.defaultPrevented, e.target, e.clipboardData, () => e.preventDefault());
    const onCopyKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c" && !e.defaultPrevented) {
        const aside = asideForCopy(e.target);
        if (!aside) return;
        e.preventDefault();
        void copyText(aside.text, { preserveWhitespace: true });
      }
    };
    window.addEventListener("pointerdown", pressed, true);
    window.addEventListener("pointerup", released, true);
    window.addEventListener("pointercancel", released, true);
    window.addEventListener("copy", onCopy);
    window.addEventListener("keydown", onCopyKey);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      window.removeEventListener("pointerdown", pressed, true);
      window.removeEventListener("pointerup", released, true);
      window.removeEventListener("pointercancel", released, true);
      window.removeEventListener("copy", onCopy);
      window.removeEventListener("keydown", onCopyKey);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [asideForCopy, writeAsideToCopy]);

  const stepWindow = (step: (window: TranscriptWindowBounds, rows: readonly T[], visible?: RowVisibility<T>) => TranscriptWindowBounds, transition = false) => {
    const preview = keepSelection(keepOnScreenLive(step(drawnBounds, messages, isRowVisible)), drawnBounds);
    if (preview.start === drawnBounds.start && preview.end === drawnBounds.end) return false;
    const snap = captureViewportAnchor(transcriptKey, scrollRef.current, transcriptRef.current, drawnBounds, { skipRowId: restingCardId.current })
      ?? anchorState.current.committedAnchor;
    if (snap) anchorState.current.committedAnchor = snap;
    if (!transition) {
      Object.assign(anchorState.current, { pendingStepId: null, pendingStepAnchor: null, expanding: false });
      setTranscriptWindow((w) => (w.key === transcriptKey ? { ...w, start: preview.start, end: preview.end, stepId: undefined, deferredPrepend: false } : w));
      return true;
    }
    const id = ++stepSeq.current;
    anchorState.current.pendingStepId = id;
    anchorState.current.pendingStepAnchor = snap ? { ...snap, stepId: id } : null;
    startTransition(() => setTranscriptWindow((w) => {
      if (w.key !== transcriptKey || anchorState.current.pendingStepId !== id) return w;
      const latestMessages = messagesRef.current, latestVisible = isRowVisibleRef.current, latestFirst = latestMessages[0]?.id;
      const added = w.first !== undefined && w.first !== latestFirst ? latestMessages.findIndex((message) => message.id === w.first) : -1;
      const shifted = added > 0 ? windowAfterPrepend(w, added, latestMessages, latestVisible) : { start: w.start, end: w.end };
      const resolved = resolveTranscriptWindow(latestMessages, shifted.start, TRANSCRIPT_WINDOW_SIZE, shifted.end, latestVisible);
      const base: TranscriptWindowBounds = { start: resolved.startIndex, end: resolved.laterCount > 0 ? resolved.endIndex : null };
      const target = keepSelection(keepOnScreenLive(step(base, latestMessages, latestVisible), latestMessages, latestVisible), base, latestMessages, latestVisible);
      if (target.start === base.start && target.end === base.end && added <= 0) {
        return w.stepId === id && !w.deferredPrepend ? w : { ...w, stepId: id, deferredPrepend: false };
      }
      return { ...w, first: latestFirst, start: target.start, end: target.end, stepId: id, deferredPrepend: false };
    }));
    return true;
  };

  const flushDeferredWork = () => {
    if (isGestureGated()) return;
    if (deferredFirstFramePending.current && drawFromRef.current) {
      deferredFirstFramePending.current = false;
      fillNow(transcriptKeyRef.current);
    }
    if (deferredPrependPending.current) {
      deferredPrependPending.current = false;
      if (!followRef.current && !anchorState.current.expanding) {
        const el = scrollRef.current;
        if (el && clampScrollTop(el) <= stepAhead(el)) anchorState.current.expanding = stepWindow(windowEarlier, true);
      }
    }
  };
  const flushDeferredRef = useRef(flushDeferredWork);
  flushDeferredRef.current = flushDeferredWork;

  const showEarlier = () => { movingDown.current = false; setBottomFollow(false); stepWindow(windowEarlier); };
  const showLater = () => { movingDown.current = true; setBottomFollow(false); stepWindow(windowLater); };
  const loadOlder = () => { holdRowForPrepend(); dispatch({ type: "loadOlderMessages", threadId }); };

  useEffect(() => {
    if (olderPending && prependArmTimer.current) {
      clearTimeout(prependArmTimer.current);
      prependArmTimer.current = null;
    }
    if (!olderPending && anchorState.current.pendingStepId === null && anchorState.current.pendingPrependAnchor === null) {
      anchorState.current.expanding = false;
    }
  }, [olderPending]);

  const leaving = useRef<{ threadId: string; keepFromId: string | undefined } | null>(null);
  useEffect(() => () => {
    const left = leaving.current;
    if (left?.threadId === threadId) dispatch({ type: "trimHeldMessages", threadId, keepFromId: left.keepFromId });
  }, [threadId, dispatch]);
  useEffect(() => { leaving.current = { threadId, keepFromId: messages[startIndex]?.id }; });

  const triggerAutoEarlier = useCallback((source: "observer" | "scroll" | "gesture" = "scroll") => {
    if (anchorState.current.expanding || drawFromRef.current) return;
    if (source === "observer" && Date.now() < anchorState.current.autoEarlierCooldownUntil) return;
    if (hiddenCount > 0) {
      if (isGestureGated()) {
        deferredPrependPending.current = true;
        return;
      }
      setBottomFollow(false);
      anchorState.current.expanding = stepWindow(windowEarlier, true);
    } else if (hasMore && !olderPending) {
      anchorState.current.expanding = true;
      holdRowForPrepend();
      dispatch({ type: "loadOlderMessages", threadId });
    }
  }, [hiddenCount, startIndex, laterCount, endIndex, messages, isRowVisible, hasMore, olderPending, threadId, dispatch, transcriptKey, setBottomFollow, holdRowForPrepend]);

  const triggerAutoLater = () => {
    if (drawFromRef.current || laterCount === 0) return;
    if (anchorState.current.expanding) {
      // A stale prepend lock whose request never marked `olderPending` must never block scrolling downward.
      if (!olderPending && anchorState.current.pendingStepId === null) {
        anchorState.current.pendingPrependAnchor = null;
        anchorState.current.expanding = false;
      } else {
        return;
      }
    }
    anchorState.current.expanding = stepWindow(windowLater, true);
  };
  const latestAutoEarlier = useRef(triggerAutoEarlier);
  latestAutoEarlier.current = triggerAutoEarlier;

  useEffect(() => {
    const sentinel = topSentinelRef.current, root = scrollRef.current;
    if (!sentinel || !root || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !followRef.current && !movingDown.current) latestAutoEarlier.current("observer");
      },
      { root, rootMargin: topObserverRootMargin(root, isCompactScrollViewport()) },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [transcriptKey, transcriptShown]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement;
      const ownKeys = typeof (e.target as Element | null)?.closest === "function" && Boolean((e.target as Element).closest(WIDGETS_WITH_OWN_ARROW_KEYS));
      if (ownKeys || !canScroll()) return;
      if (e.key === "PageUp" || ((e.key === "Home" || e.key === "ArrowUp") && !typing)) {
        markUserScrolled();
        setBottomFollow(false);
      } else if (e.key === "PageDown" || ((e.key === "End" || e.key === "ArrowDown") && !typing)) {
        markUserScrolled();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [markUserScrolled, setBottomFollow]);

  const canScroll = () => {
    const el = scrollRef.current;
    return Boolean(el && el.scrollHeight - el.clientHeight >= 1);
  };
  const canScrollUp = () => canScroll() || hiddenCount > 0 || Boolean(hasMore);
  const jumpToLatest = () => {
    resetAnchorLocks(anchorState.current);
    deferredPrependPending.current = false;
    deferredFirstFramePending.current = false;
    cancelCompositorGuard();
    setBottomFollow(true);
    if (drawFromRef.current) setFirstFrame(null);
    setTranscriptWindow({ key: transcriptKey, first: messages[0]?.id, ...keepSelection({ start: tailStart, end: null }) });
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el) return;
      programmaticScrollTop.current = maxScrollTopOf(el);
      el.scrollTo({ top: el.scrollHeight, behavior: reducedMotion() ? "auto" : "smooth" });
    });
  };

  const scheduleMomentumSettle = () => {
    if (momentumTimer.current) clearTimeout(momentumTimer.current);
    momentumTimer.current = setTimeout(() => {
      momentumTimer.current = null;
      momentumActive.current = false;
      touchGestured.current = false;
      flushDeferredRef.current();
    }, MOMENTUM_SETTLE_MS);
  };

  const finishTouch = () => {
    touchActive.current = false;
    const el = scrollRef.current;
    if (el) lastScrollSample.current = { top: clampScrollTop(el), time: Date.now() };
    if (momentumActive.current) return;
    if (touchGestured.current && isTouchScrollPlatform() && committedScrollable.current) {
      // Wait one settle window after touchend so an immediately following momentum flick isn't intercepted by compositorGuard.
      scheduleMomentumSettle();
      return;
    }
    touchGestured.current = false;
    flushDeferredRef.current();
  };

  const scrollHandlers = {
    onCopy: (e: ReactClipboardEvent<HTMLDivElement>) => writeAsideToCopy(e.defaultPrevented, e.target, e.clipboardData, () => e.preventDefault()),
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      const el = scrollRef.current;
      if (el && e.target === el && e.nativeEvent.offsetX >= el.clientWidth) {
        markUserScrolled();
        setBottomFollow(false);
      } else if (e.button === 0) {
        dragging.current = true;
      }
    },
    onWheel: (e: WheelEvent<HTMLDivElement>) => {
      markUserScrolled();
      movingDown.current = e.deltaY > 0;
      if (e.deltaY < 0 && canScrollUp()) {
        setBottomFollow(false);
        const el = scrollRef.current;
        if (el && clampScrollTop(el) <= stepAhead(el)) triggerAutoEarlier("gesture");
      } else if (nearEnd()) {
        setBottomFollow(true);
      } else if (e.deltaY > 0 && nearWindowBottom()) {
        triggerAutoLater();
      }
    },
    onTouchStart: (e: TouchEvent<HTMLDivElement>) => {
      touchActive.current = true;
      touchGestured.current = true;
      markUserScrolled();
      const y = e.touches[0]?.clientY;
      if (y !== undefined) touchY.current = y;
    },
    onTouchMove: (e: TouchEvent<HTMLDivElement>) => {
      touchActive.current = true;
      touchGestured.current = true;
      markUserScrolled();
      const y = e.touches[0]?.clientY;
      if (y === undefined) return;
      const dy = y - touchY.current;
      if (Math.abs(dy) < TOUCH_MOVE_DEADZONE_PX) return;
      touchY.current = y;
      movingDown.current = dy < 0;
      if (dy > 0 && canScrollUp()) {
        setBottomFollow(false);
        const el = scrollRef.current;
        if (el && clampScrollTop(el) <= stepAhead(el)) triggerAutoEarlier("gesture");
      } else if (dy < 0 && nearEnd()) {
        setBottomFollow(true);
      } else if (movingDown.current && nearWindowBottom()) {
        triggerAutoLater();
      }
    },
    onTouchEnd: finishTouch,
    onTouchCancel: finishTouch,
    onScroll: () => {
      const el = scrollRef.current;
      if (!el) return;
      const top = clampScrollTop(el);
      const expected = programmaticScrollTop.current;
      const programmatic = expected !== null && Math.abs(top - expected) <= PROGRAMMATIC_SCROLL_TOLERANCE_PX;
      if (expected !== null) programmaticScrollTop.current = null;
      const guard = compositorGuard.current;
      if (!programmatic && guard?.isActive() && isTouchScrollPlatform() && !touchActive.current && !touchGestured.current) {
        const measured = anchorViewportDrift(el, transcriptRef.current, guard.anchor);
        if (measured && Math.abs(measured.drift) > COMPOSITOR_GUARD_DRIFT_PX) {
          applyProgrammaticScrollTop(el, measured.target);
          return;
        }
      }
      const now = Date.now(), prevSample = lastScrollSample.current;
      lastScrollSample.current = { top, time: now };
      if (!programmatic) {
        markUserScrolled();
        if (touchGestured.current && !touchActive.current && prevSample) {
          const velocity = (prevSample.top - top) / Math.max(1, now - prevSample.time);
          if (velocity >= MOMENTUM_VELOCITY_PX_PER_MS) {
            momentumActive.current = true;
            scheduleMomentumSettle();
          } else if (momentumActive.current) {
            scheduleMomentumSettle();
          }
        }
      }
      const moved = top - lastTop.current;
      lastTop.current = top;
      if (moved !== 0) movingDown.current = moved > 0;
      if (!programmatic) refreshCommittedAnchor(transcriptKey);
      noteEnd();
      recordPosition();
      if (followRef.current || maxScrollTopOf(el) < 1) return;
      if (moved < 0 && top <= stepAhead(el)) triggerAutoEarlier("scroll");
      else if (moved > 0 && nearWindowBottom()) triggerAutoLater();
    },
  };

  const wantsJump = wantsJumpToLatest(follow);
  const [jumpShown, setJumpShown] = useState(false);
  useEffect(() => {
    if (!wantsJump) return setJumpShown(false);
    const timer = setTimeout(() => setJumpShown(true), JUMP_TO_LATEST_DELAY_MS);
    return () => clearTimeout(timer);
  }, [wantsJump, transcriptKey]);

  return {
    scrollRef,
    transcriptRef,
    topSentinelRef,
    transcriptKey,
    following,
    showJumpToLatest: wantsJump && jumpShown,
    atLatest: !wantsJump,
    windowedMessages,
    drawFrom,
    hiddenCount,
    laterCount,
    olderPending,
    hasEarlier: hiddenCount > 0 || Boolean(hasMore),
    showEarlier,
    showLater,
    loadOlder,
    jumpToLatest,
    scrollHandlers,
  };
}
