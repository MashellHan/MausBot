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
import {
  copyInTranscriptScope,
  restoreSelection,
  selectedRows,
  setSelectionAside,
  type SetAsideSelection,
} from "@/lib/transcript-selection";
import {
  JUMP_TO_LATEST_DELAY_MS,
  initialTranscriptFollow,
  rememberTranscriptPosition,
  rowContentTop,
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

export const AUTO_EXPAND_TOP_THRESHOLD = 250;
/** How far from a window edge, in views, the next step is drawn: ahead of the reader, so it lands before they get there. */
const STEP_AHEAD_VIEWS = 1.5;
const stepAhead = (el: HTMLElement) => Math.max(AUTO_EXPAND_TOP_THRESHOLD, el.clientHeight * STEP_AHEAD_VIEWS);
const TOUCH_MOVE_DEADZONE_PX = 4;

const WIDGETS_WITH_OWN_ARROW_KEYS = '[role="menu"], [role="menubar"], [role="listbox"], [role="tree"], [role="grid"], [role="tablist"], [role="radiogroup"], [role="slider"], select, [contenteditable="true"]';

const maxScrollTopOf = (el: HTMLElement) => Math.max(0, el.scrollHeight - el.clientHeight);
const clampScrollTop = (el: HTMLElement) => Math.max(0, Math.min(el.scrollTop, maxScrollTopOf(el)));
const gapBelow = (el: HTMLElement) => el.scrollHeight - clampScrollTop(el) - el.clientHeight;
const atEndOf = (el: HTMLElement | null) => !el || gapBelow(el) < BOTTOM_FOLLOW_THRESHOLD;

interface TranscriptVisit {
  key: string;
  follow: TranscriptFollow;
  /** The row to put back at the top, and the window that draws it; absent when the visit opens at the end. */
  restore?: { rowId: string; offsetWithinRow: number } & TranscriptWindowBounds;
}

type HeldWindow = { key: string; first: string | undefined; stepId?: number } & TranscriptWindowBounds;

function openVisit(key: string): TranscriptVisit {
  return { key, follow: initialTranscriptFollow(true) };
}

/**
 * The window for this render: shifted over older rows put in front, tailed while following, capped while reading.
 * New rows past the cap wait below a reader up the page; under one reading near the bottom, the oldest rows go instead.
 */
function nextWindow<T extends { id: string; role?: string }>(
  window: HeldWindow,
  messages: readonly T[],
  following: boolean,
  readingBottom: () => boolean,
  isRowVisible?: RowVisibility<T>,
): TranscriptWindowBounds & { added: number } {
  const added = window.first !== undefined && window.first !== messages[0]?.id ? messages.findIndex((message) => message.id === window.first) : -1;
  const bounds = added > 0 ? windowAfterPrepend(window, added, messages, isRowVisible) : { start: window.start, end: window.end };
  if (following) {
    const start = bounds.end === null ? followWindowStart(messages, bounds.start, isRowVisible) : tailWindowStart(messages, TRANSCRIPT_WINDOW_SIZE, isRowVisible);
    return { start, end: null, added };
  }
  if (bounds.end !== null) return { ...bounds, added };
  const capped = capWindowEnd(bounds, messages, isRowVisible);
  if (capped.end === null || !readingBottom()) return { ...capped, added };
  return { start: capWindowStart(bounds.start, messages.length, messages, isRowVisible), end: null, added };
}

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
  /** A card work rests on until the person answers it; the newest one stays drawn when the window has left it behind. */
  rests?: (row: T) => boolean;
  /** Whether a row draws visible content; when omitted every row counts as visible. */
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
  /**
   * The rows on screen before a window step, each with its top in the content; the commit after it moves the view by as
   * much as the first one still drawn moved, so a step drawn a few frames later keeps where the reader has scrolled since.
   */
  const anchor = useRef<{ key: string; rows: { rowId: string; contentTop: number }[]; height: number; from: TranscriptWindowBounds | null; stepId?: number } | null>(null);
  const pendingStepId = useRef<number | null>(null);
  const stepSeq = useRef(0);
  const restingCardId = useRef<string | undefined>(undefined);
  const holdRow = (from: TranscriptWindowBounds | null = null, stepId?: number) => {
    const el = scrollRef.current, list = transcriptRef.current;
    const rows = el && list ? rowsInView(el, list, restingCardId.current).map((row) => ({ rowId: row.rowId, contentTop: el.scrollTop - row.offsetWithinRow })) : [];
    anchor.current = el ? { key: transcriptKey, rows, height: el.scrollHeight, from, stepId } : null;
  };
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
  if (setAside.current && (!transcriptShown || setAside.current.key !== transcriptKey)) {
    setAside.current = null;
  }
  /**
   * `next`, widened over the rows a text selection spans so a step never lets them go. Past the hold's cap a drag keeps
   * `refused` (the drawn window), and anything else sets the selection aside until its rows are drawn again.
   */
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
  /**
   * `next`, widened over the rows on screen: rows that draw nothing (folded tool steps) can leave a whole window shorter
   * than the view. Unbounded, since no more rows can be on screen than fit on it.
   */
  const keepOnScreen = (
    next: TranscriptWindowBounds,
    rows: readonly T[] = messages,
    visible: RowVisibility<T> | undefined = isRowVisible,
  ): TranscriptWindowBounds => {
    const el = scrollRef.current, list = transcriptRef.current;
    if (!el || !list) return next;
    const shown = rowsInView(el, list, restingCardId.current)
      .map((row) => rows.findIndex((message) => message.id === row.rowId))
      .filter((index) => index >= 0);
    if (shown.length === 0) return next;
    return holdRows(next, rows, { first: Math.min(...shown), last: Math.max(...shown) }, Infinity, visible)!;
  };
  const readingBottom = () => {
    const el = scrollRef.current;
    return Boolean(el) && gapBelow(el!) <= el!.clientHeight;
  };
  const lastTop = useRef(0);
  const movingDown = useRef(false);
  const touchActive = useRef(false);
  const programmaticScrollTop = useRef<number | null>(null);
  const userScrollToken = useRef(0);
  const markUserScrolled = useCallback(() => {
    userScrollToken.current += 1;
  }, []);
  // Always open a conversation at its latest message so switching bots stays predictable and stable.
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
    ? { start: current.restore?.start ?? tailStart, end: current.restore?.end ?? null, added: -1 }
    : nextWindow(transcriptWindow, messages, following, readingBottom, isRowVisible);
  const adjusted =
    !switched && visibilityChanged && !following && proposed.end !== null
      ? { ...proposed, ...capWindowEnd(proposed, messages, isRowVisible) }
      : proposed;
  const moves = adjusted.start !== transcriptWindow.start || adjusted.end !== transcriptWindow.end;
  const next = !switched && moves ? { ...adjusted, ...keepSelection(following ? adjusted : keepOnScreen(adjusted)) } : adjusted;
  if (switched || next.start !== transcriptWindow.start || next.end !== transcriptWindow.end || first !== transcriptWindow.first) {
    // Rows came in front of the drawn ones or left their top: the DOM is still the last commit's, so it is read now.
    if (!switched && !following && (next.added > 0 || next.start > transcriptWindow.start)) holdRow();
    setTranscriptWindow({
      key: transcriptKey,
      first,
      start: next.start,
      end: next.end,
      stepId: switched ? undefined : transcriptWindow.stepId,
    });
  }
  const {
    visible: windowedMessages,
    hiddenCount,
    laterCount,
    startIndex,
    endIndex,
  } = useMemo(() => {
    const range = resolveTranscriptWindow(messages, transcriptWindow.start, TRANSCRIPT_WINDOW_SIZE, transcriptWindow.end, isRowVisible);
    return { ...range, visible: withRestingCard(messages, range.visible, range.startIndex, rests) };
  }, [messages, transcriptWindow.start, transcriptWindow.end, rests, isRowVisible]);
  // A switch or fresh mount that opens at the end draws the newest rows first; the rows above them follow after that frame is painted.
  // Skip first-frame truncation on a server-side render where no paint callback will ever expand the rest.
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
  const filling = useRef<{ key: string; height: number } | null>(null);
  const fillNow = useCallback((key: string = followNow.current.key) => {
    if (followNow.current.key !== key) return;
    filling.current = { key, height: scrollRef.current?.scrollHeight ?? 0 };
    setFirstFrame((staged) => staged?.key === key ? null : staged);
  }, []);
  useLayoutEffect(() => {
    const el = scrollRef.current, filled = filling.current;
    if (!el) return;
    if (drawFrom) {
      // Newest rows that do not fill the view would show an empty top for a frame: the rest comes before this paint.
      if (el.scrollHeight <= el.clientHeight) fillNow(transcriptKey);
      return;
    }
    filling.current = null;
    if (filled?.key !== transcriptKey) return;
    const target = followRef.current ? el.scrollHeight : el.scrollTop + el.scrollHeight - filled.height;
    programmaticScrollTop.current = Math.max(0, Math.min(target, maxScrollTopOf(el)));
    el.scrollTop = target;
    lastTop.current = clampScrollTop(el);
  }, [drawFrom, fillNow, transcriptKey]);
  useEffect(() => drawFrom ? afterPaint(() => startTransition(() => fillNow(transcriptKey))) : undefined, [drawFrom, fillNow, transcriptKey]);
  const windowRef = useRef(transcriptWindow);
  windowRef.current = transcriptWindow;
  restingCardId.current = windowedMessages[0] && windowedMessages[0] !== messages[startIndex] ? windowedMessages[0].id : undefined;
  const drawnBounds: TranscriptWindowBounds = { start: startIndex, end: laterCount > 0 ? endIndex : null };
  const laterRef = useRef(laterCount);
  laterRef.current = laterCount;
  /** At the newest row: the bottom of a window that stops short of it is not the end. */
  const atLiveEnd = (el: HTMLElement | null) => laterRef.current === 0 && atEndOf(el);
  const nearWindowBottom = () => {
    const el = scrollRef.current;
    return laterCount > 0 && Boolean(el) && gapBelow(el!) <= stepAhead(el!);
  };

  const [, setFollowShown] = useState(follow);
  const navigationCount = useRef(0);
  // A reply streaming in is followed smoothly; anything else (a switch, history loading, a sent message) lands at once.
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
      if (pendingStepId.current !== null) {
        if (anchor.current?.stepId === pendingStepId.current) anchor.current = null;
        pendingStepId.current = null;
        expandingRef.current = false;
      }
      rememberTranscriptPosition(followNow.current.key, { atEnd: true });
    }
    setFollowShown(after);
  }, [smoothFollow]);
  const setBottomFollow = useCallback((next: boolean) => followEvent({ type: next ? "followEnd" : "navigated" }), [followEvent]);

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

  // Content growing under a released reader can only take the end away from them; their own scroll brings it back.
  const noteLeftEnd = useCallback(() => {
    if (!atLiveEnd(scrollRef.current)) followEvent({ type: "leftEnd" });
  }, [followEvent]);
  const onTranscriptResize = useCallback((relaid: boolean) => {
    const el = scrollRef.current;
    if (!el) return;
    const keepEnd = followRef.current || (relaid && !wantsJumpToLatest(followNow.current.follow));
    if (keepEnd) {
      programmaticScrollTop.current = maxScrollTopOf(el);
      followBottomGrowth(el, true, followRef.current && smoothFollow());
      lastTop.current = clampScrollTop(el);
      return;
    }
    noteLeftEnd();
  }, [noteLeftEnd, smoothFollow]);
  useBottomFollowResize(scrollRef, transcriptRef, transcriptShown ? transcriptKey : null, onTranscriptResize);

  // The person sent a message: whatever they were reading, the conversation follows its end again, unless they sent it
  // from the Cite card while reading an older message.
  // Persisted outbox rows restored on boot/rehydrate carry `outboxRestored: true` without `liveSendNonce` so they do not hijack scroll.
  const newest = messages.at(-1);
  const newestId = newest?.id;
  const newestSendNonce = newest?.liveSendNonce;
  const sent = newestId?.startsWith("optimistic-") && (newestSendNonce !== undefined || !newest?.outboxRestored) ? newestId : undefined;
  const keepPlace = sent !== undefined && keepsReadingPlace(sent.slice("optimistic-".length));
  useLayoutEffect(() => {
    if (sent === undefined) return;
    if (!keepPlace) setBottomFollow(true);
    // A reader scrolled off the end can still be following (a selection drag, Shift+Space): let go so they stay put.
    else if (!atLiveEnd(scrollRef.current)) setBottomFollow(false);
  }, [sent, newestSendNonce, keepPlace, setBottomFollow]);

  // A remembered row is put back before the first paint and held while late layout settles; any move of the reader's
  // own stops that.
  useLayoutEffect(() => {
    const el = scrollRef.current, list = transcriptRef.current, restore = current.restore;
    if (!el || !list || !restore) return;
    const navigations = navigationCount.current;
    const userToken = userScrollToken.current;
    const target = () => rowScrollTop(el, list, restore.rowId, restore.offsetWithinRow);
    const top = target();
    if (top === undefined) return;
    programmaticScrollTop.current = top;
    el.scrollTop = top;
    lastTop.current = clampScrollTop(el);
    settleScroll(
      el,
      target,
      () =>
        navigationCount.current !== navigations ||
        userScrollToken.current !== userToken ||
        touchActive.current ||
        followNow.current.key !== current.key,
      (offset) => {
        programmaticScrollTop.current = offset;
        lastTop.current = Math.max(0, Math.min(offset, maxScrollTopOf(el)));
      },
    );
  }, [current]);

  // A selection set aside comes back once both of its rows are drawn again; a click elsewhere or a new selection lets it go.
  useLayoutEffect(() => {
    const aside = setAside.current, list = transcriptRef.current;
    if (!aside) return;
    if (!transcriptShown || aside.key !== transcriptKey) {
      setAside.current = null;
      return;
    }
    if (!list) return;
    const active = list.ownerDocument.getSelection();
    if ((active && !active.isCollapsed) || restoreSelection(list, aside.selection) !== "waiting") {
      setAside.current = null;
    }
  });

  const appliedFocus = useRef<number | null>(null);
  // Before the follow scroll below: a search jump into the conversation just opened wins over its end.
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
    pendingStepId.current = null;
    anchor.current = null;
    expandingRef.current = false;
    setTranscriptWindow({ key: transcriptKey, first: messages[0]?.id, ...keepSelection(range) });
  }, [threadId, messages, followEvent, focusMessage, transcriptKey, isRowVisible]);
  useFocusMessage(threadId, messages.length > 0, transcriptRef);

  // Before paint, so a conversation opens at its end with no frame elsewhere. `follow` is omitted on purpose: re-arming
  // only arms future content and never scrolls.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (!followRef.current) return noteLeftEnd();
    const maxTop = maxScrollTopOf(el);
    if (Math.abs(el.scrollTop - maxTop) <= 0.5) {
      lastTop.current = clampScrollTop(el);
      return;
    }
    programmaticScrollTop.current = maxTop;
    haltBottomChase(el);
    el.scrollTo({ top: el.scrollHeight });
    lastTop.current = clampScrollTop(el);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pinOn is the caller's dependency list
  }, [transcriptKey, messages.length, laterCount > 0, ...pinOn]);

  const expandingRef = useRef(false);
  useLayoutEffect(() => () => {
    pendingStepId.current = null;
    anchor.current = null;
    expandingRef.current = false;
  }, [transcriptKey]);
  const holdRowForPrepend = () => {
    pendingStepId.current = null;
    holdRow();
    setBottomFollow(false);
  };
  // The commit after a window step: the row that was on screen goes back where it was (scroll anchoring is off here),
  // whichever edges gained or lost rows; a switch drops the capture.
  useLayoutEffect(() => {
    const el = scrollRef.current, list = transcriptRef.current, held = anchor.current;
    if (!held || !el) {
      if (pendingStepId.current !== null && transcriptWindow.stepId === pendingStepId.current) {
        pendingStepId.current = null;
        expandingRef.current = false;
      }
      return;
    }
    if (held.key !== transcriptKey) {
      anchor.current = null;
      if (held.stepId !== undefined && pendingStepId.current === held.stepId) pendingStepId.current = null;
      expandingRef.current = false;
      return;
    }
    const pendingId = pendingStepId.current;
    if (held.stepId !== undefined && pendingId === held.stepId && transcriptWindow.stepId !== held.stepId) {
      // An urgent render committed before this transition step landed: keep the step armed and refresh its anchor.
      holdRow(transcriptWindow, held.stepId);
      return;
    }
    if (held.stepId === undefined && held.from?.start === transcriptWindow.start && held.from.end === transcriptWindow.end) return;
    anchor.current = null;
    const settledPendingStep = pendingId !== null && transcriptWindow.stepId === pendingId;
    if (settledPendingStep) pendingStepId.current = null;
    if (pendingStepId.current === null) expandingRef.current = false;
    const unchanged = held.from !== null && held.from.start === transcriptWindow.start && held.from.end === transcriptWindow.end;
    if (!unchanged) {
      let moved: number | undefined;
      for (const row of list ? held.rows : []) {
        const top = rowContentTop(el, list!, row.rowId);
        if (top !== undefined) {
          moved = top - row.contentTop;
          break;
        }
      }
      if (moved === undefined && held.from && held.from.start === transcriptWindow.start) {
        // Only the bottom edge moved (e.g. tail rows trimmed/appended); top content did not shift.
        lastTop.current = clampScrollTop(el);
      } else {
        // Rows let go above the reader can leave the content shorter than where they were, and the browser has already
        // pulled scrollTop back to the new end; the last scroll seen is where they were.
        const maxTop = maxScrollTopOf(el);
        const clamped =
          el.scrollHeight < held.height &&
          el.scrollTop >= maxTop - 1 &&
          lastTop.current > el.scrollTop;
        const rawTarget = (clamped ? lastTop.current : el.scrollTop) + (moved ?? el.scrollHeight - held.height);
        const target = Math.max(0, Math.min(rawTarget, maxTop));
        programmaticScrollTop.current = target;
        el.scrollTop = target;
        lastTop.current = clampScrollTop(el);
      }
    }
    if (pendingStepId.current !== null) {
      holdRow(transcriptWindow, pendingStepId.current);
    }
  });

  const asideForCopy = useCallback((target: EventTarget | null): SetAsideSelection | null => {
    const aside = setAside.current;
    const scroller = scrollRef.current, list = transcriptRef.current;
    if (!aside || !transcriptShownRef.current || aside.key !== transcriptKeyRef.current || !scroller || !list) return null;
    const active = list.ownerDocument.getSelection();
    if (active && !active.isCollapsed) {
      setAside.current = null;
      return null;
    }
    return aside.selection.text.length > 0 && copyInTranscriptScope(scroller, list, target) ? aside.selection : null;
  }, []);

  const writeAsideToCopy = useCallback((
    defaultPrevented: boolean,
    target: EventTarget | null,
    clipboardData: DataTransfer | null | undefined,
    preventDefault: () => void,
  ) => {
    if (defaultPrevented) return;
    const aside = asideForCopy(target);
    if (!aside) return;
    if (clipboardData) clipboardData.setData("text/plain", aside.text);
    else void copyText(aside.text, { preserveWhitespace: true });
    preventDefault();
  }, [asideForCopy]);

  // Last of the layout effects, with the scroll position final: code blocks with a colouring ready learn they are on
  // screen before this paint (lib/on-screen), so a chat opened again shows its code coloured in its first frame.
  useLayoutEffect(() => settleNearScreen());
  useEffect(() => {
    if (typeof document === "undefined") return;
    const pressed = () => {
      setAside.current = null;
    };
    const released = () => {
      dragging.current = false;
    };
    const onSelectionChange = () => {
      if (!setAside.current) return;
      const active = (transcriptRef.current?.ownerDocument ?? document).getSelection();
      if (active && !active.isCollapsed) setAside.current = null;
    };
    const onCopy = (e: ClipboardEvent) => {
      writeAsideToCopy(e.defaultPrevented, e.target, e.clipboardData, () => e.preventDefault());
    };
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

  /** Draws the window `step` gives, optionally in a transition so auto steps mount between frames; false when nothing changes. */
  const stepWindow = (step: (window: TranscriptWindowBounds, rows: readonly T[], visible?: RowVisibility<T>) => TranscriptWindowBounds, transition = false) => {
    const preview = keepSelection(keepOnScreen(step(drawnBounds, messages, isRowVisible)), drawnBounds);
    if (preview.start === drawnBounds.start && preview.end === drawnBounds.end) return false;
    if (!transition) {
      pendingStepId.current = null;
      expandingRef.current = false;
      holdRow(windowRef.current);
      setTranscriptWindow((w) => (w.key === transcriptKey ? { ...w, start: preview.start, end: preview.end, stepId: undefined } : w));
      return true;
    }
    const id = ++stepSeq.current;
    pendingStepId.current = id;
    holdRow(windowRef.current, id);
    startTransition(() => setTranscriptWindow((w) => {
      if (w.key !== transcriptKey || pendingStepId.current !== id) return w;
      const latestMessages = messagesRef.current;
      const latestVisible = isRowVisibleRef.current;
      const latestFirst = latestMessages[0]?.id;
      const added = w.first !== undefined && w.first !== latestFirst
        ? latestMessages.findIndex((message) => message.id === w.first)
        : -1;
      const shifted = added > 0 ? windowAfterPrepend(w, added, latestMessages, latestVisible) : { start: w.start, end: w.end };
      const resolved = resolveTranscriptWindow(latestMessages, shifted.start, TRANSCRIPT_WINDOW_SIZE, shifted.end, latestVisible);
      const base: TranscriptWindowBounds = { start: resolved.startIndex, end: resolved.laterCount > 0 ? resolved.endIndex : null };
      const target = keepSelection(
        keepOnScreen(step(base, latestMessages, latestVisible), latestMessages, latestVisible),
        base,
        latestMessages,
        latestVisible,
      );
      if (target.start === base.start && target.end === base.end && added <= 0) {
        return w.stepId === id ? w : { ...w, stepId: id };
      }
      return { ...w, first: latestFirst, start: target.start, end: target.end, stepId: id };
    }));
    return true;
  };
  const showEarlier = () => {
    movingDown.current = false;
    setBottomFollow(false);
    stepWindow(windowEarlier);
  };
  const showLater = () => {
    movingDown.current = true;
    setBottomFollow(false);
    stepWindow(windowLater);
  };
  const loadOlder = () => {
    holdRowForPrepend();
    dispatch({ type: "loadOlderMessages", threadId });
  };

  useEffect(() => {
    if (!olderPending && pendingStepId.current === null) expandingRef.current = false;
  }, [olderPending]);

  // Leaving a conversation lets go of the rows paged in above the window the reader left.
  const leaving = useRef<{ threadId: string; keepFromId: string | undefined } | null>(null);
  useEffect(() => () => {
    const left = leaving.current;
    if (left?.threadId === threadId) dispatch({ type: "trimHeldMessages", threadId, keepFromId: left.keepFromId });
  }, [threadId, dispatch]);
  useEffect(() => {
    leaving.current = { threadId, keepFromId: messages[startIndex]?.id };
  });

  const triggerAutoEarlier = useCallback(() => {
    if (expandingRef.current || drawFromRef.current) return;
    if (hiddenCount > 0) {
      setBottomFollow(false);
      expandingRef.current = stepWindow(windowEarlier, true);
    } else if (hasMore && !olderPending) {
      expandingRef.current = true;
      holdRowForPrepend();
      dispatch({ type: "loadOlderMessages", threadId });
    }
  }, [hiddenCount, startIndex, laterCount, endIndex, messages, isRowVisible, hasMore, olderPending, threadId, dispatch, transcriptKey]);
  const triggerAutoLater = () => {
    if (expandingRef.current || drawFromRef.current || laterCount === 0) return;
    expandingRef.current = stepWindow(windowLater, true);
  };
  const latestAutoEarlier = useRef(triggerAutoEarlier);
  latestAutoEarlier.current = triggerAutoEarlier;

  useEffect(() => {
    const sentinel = topSentinelRef.current;
    const root = scrollRef.current;
    if (!sentinel || !root || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        // An observer can report between a step's commit and this effect re-running: the step it made would start
        // from the window before, ask for the window already drawn, and hold every later step forever.
        if (entry?.isIntersecting && !followRef.current && !movingDown.current) {
          latestAutoEarlier.current();
        }
      },
      { root, rootMargin: `${STEP_AHEAD_VIEWS * 100}% 0px 0px 0px` },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [triggerAutoEarlier]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement;
      const ownKeys = typeof (e.target as Element | null)?.closest === "function" &&
        Boolean((e.target as Element).closest(WIDGETS_WITH_OWN_ARROW_KEYS));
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
  // Rows that draw nothing (hidden tool steps) can leave a window too short to scroll while earlier ones exist.
  const canScrollUp = () => canScroll() || hiddenCount > 0 || Boolean(hasMore);
  const jumpToLatest = () => {
    pendingStepId.current = null;
    anchor.current = null;
    expandingRef.current = false;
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

  const scrollHandlers = {
    onCopy: (e: ReactClipboardEvent<HTMLDivElement>) => {
      writeAsideToCopy(e.defaultPrevented, e.target, e.clipboardData, () => e.preventDefault());
    },
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      // Grabbing the scrollbar is a scroll gesture: its lane lies past clientWidth.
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
        if (el && clampScrollTop(el) <= stepAhead(el)) {
          triggerAutoEarlier();
        }
      } else if (nearEnd()) {
        setBottomFollow(true);
      } else if (e.deltaY > 0 && nearWindowBottom()) {
        triggerAutoLater();
      }
    },
    onTouchStart: (e: TouchEvent<HTMLDivElement>) => {
      touchActive.current = true;
      markUserScrolled();
      const y = e.touches[0]?.clientY;
      if (y !== undefined) touchY.current = y;
    },
    onTouchMove: (e: TouchEvent<HTMLDivElement>) => {
      touchActive.current = true;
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
        if (el && clampScrollTop(el) <= stepAhead(el)) {
          triggerAutoEarlier();
        }
      } else if (dy < 0 && nearEnd()) {
        setBottomFollow(true);
      } else if (movingDown.current && nearWindowBottom()) {
        triggerAutoLater();
      }
    },
    onTouchEnd: () => {
      touchActive.current = false;
    },
    onTouchCancel: () => {
      touchActive.current = false;
    },
    onScroll: () => {
      const el = scrollRef.current;
      if (!el) return;
      const top = clampScrollTop(el);
      const expected = programmaticScrollTop.current;
      const programmatic = expected !== null && Math.abs(top - expected) <= 1;
      if (expected !== null) programmaticScrollTop.current = null;
      if (!programmatic) markUserScrolled();
      const moved = top - lastTop.current;
      lastTop.current = top;
      if (moved !== 0) movingDown.current = moved > 0;
      noteEnd();
      recordPosition();
      if (followRef.current) return;
      // Each edge steps only on a genuine move toward it (ignoring iOS rubber-band snap-back past 0 or maxScroll)
      // and never runs on a non-scrollable viewport where both edges overlap.
      if (maxScrollTopOf(el) < 1) return;
      if (moved < 0 && top <= stepAhead(el)) triggerAutoEarlier();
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
    /** The reader left the end a moment ago and has not come back: offer the way down. */
    showJumpToLatest: wantsJump && jumpShown,
    /** At the latest message: following, or released without having left the end. */
    atLatest: !wantsJump,
    windowedMessages,
    /** While a switch draws its first frame: the oldest row drawn. */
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
