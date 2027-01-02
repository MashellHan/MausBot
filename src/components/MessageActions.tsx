import { Children, createContext, use, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Copy, Ellipsis, Reply, TextSelect } from "lucide-react";
import { CopyFeedbackIcon } from "./CopyFeedbackIcon";
import { popoverClosesOnKey, usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { cn } from "@/lib/cn";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import type { Message } from "@/state/store";
import { MENU_ITEM, MENU_SHEET } from "./menu-recipe";
import { InlineQuickReactions, ReactAction, ReactionQuickBar } from "./Reactions";
import { StreamingReplyContext } from "@/state/live-reply";

export const ACTION_ICON = { size: 15, strokeWidth: 1.75 } as const;

export const messageActionClass =
  "inline-flex size-7 items-center justify-center rounded-lg text-ink-secondary transition-colors duration-100 hover:bg-control hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent";

export type MessageMenuItem = {
  key: string;
  icon: ReactNode;
  label: string;
  onSelect: () => void;
  title?: string;
  disabled?: boolean;
  /** Offered only while the chat's turn is not running. */
  idleOnly?: boolean;
  /** Greyed out while the chat's turn is running. */
  disabledWhileBusy?: boolean;
};

export type MessageReactionTarget = {
  threadId: string;
  message: Message;
};

/** Whether the chat's turn is running, apart from the row values every message reads: a turn starting or ending
 * re-renders only the few rows that show it, not every message. */
export const ChatBusyContext = createContext(false);

export const MESSAGE_ROW = "data-message-row";
export const SELECTING_TEXT_ATTR = "data-selecting-text";

export const INTERACTIVE = "a, button, input, textarea, select, summary, label, [role=button], [contenteditable=true]";
const OWN_MENU_MEDIA = "img, video, audio";
const LONG_PRESS_MS = 450;
const TOUCH_CONTEXT_GUARD_MS = 800;
const MENU_EDGE_MARGIN = 8;
const MENU_VIEW_MARGIN = 8;

/** Pixel floor a downward menu must stay above: the closest composer dock, else the window. */
export function menuViewFloor(from: Element | null, viewportHeight?: number): number {
  const view = viewportHeight ?? (typeof window !== "undefined" ? window.innerHeight : 0);
  const box = from?.closest("[data-glass-frame]")?.querySelector(".chat-column-dock")?.getBoundingClientRect();
  const floor = box && box.height > 0 ? Math.min(box.top, view) : view;
  return floor - MENU_VIEW_MARGIN;
}

export function menuOpensAbove(downFrom: number, upFrom: number, height: number, floor: number, ceiling = MENU_VIEW_MARGIN): boolean {
  return downFrom + height > floor && upFrom - height > ceiling;
}

function focusVisible(target: EventTarget | null): boolean {
  try {
    return target instanceof Element && target.matches(":focus-visible");
  } catch {
    return false;
  }
}

function triggerTouchHaptic() {
  try {
    navigator.vibrate?.(10);
  } catch {
  }
}

function bubbleTextContainers(row: HTMLElement | null): HTMLElement[] {
  if (!row) return [];
  return [...row.querySelectorAll<HTMLElement>("[data-chat-bubble], [data-reply-segment]")];
}

function rowHasSelectableText(row: HTMLElement | null): boolean {
  return bubbleTextContainers(row).some((bubble) => {
    const content = bubble.querySelector<HTMLElement>("[data-citation-source], .chat-md, .chat-text");
    if (content) return Boolean(content.textContent?.trim());
    const clone = bubble.cloneNode(true) as HTMLElement;
    for (const actions of clone.querySelectorAll('[data-testid="message-actions"]')) actions.remove();
    return Boolean(clone.textContent?.trim());
  });
}

function selectAllRowText(row: HTMLElement | null) {
  const bubbles = bubbleTextContainers(row);
  const selection = window.getSelection?.();
  if (!bubbles.length || !selection) return;
  const targets = bubbles.map((bubble) => bubble.querySelector<HTMLElement>("[data-citation-source], .chat-md, .chat-text") ?? bubble);
  const range = document.createRange();
  if (targets.length === 1) {
    range.selectNodeContents(targets[0]!);
  } else {
    range.setStartBefore(targets[0]!);
    range.setEndAfter(targets[targets.length - 1]!);
  }
  selection.removeAllRanges();
  selection.addRange(range);
}

function clampFixedMenuPoint(
  clientX: number,
  clientY: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): { left: number; top: number } {
  const effectiveWidth = menuWidth > 0 ? menuWidth : 220;
  const effectiveHeight = menuHeight > 0 ? menuHeight : 240;
  const maxLeft = Math.max(MENU_EDGE_MARGIN, viewportWidth - effectiveWidth - MENU_EDGE_MARGIN);
  const maxTop = Math.max(MENU_EDGE_MARGIN, viewportHeight - effectiveHeight - MENU_EDGE_MARGIN);
  const preferredLeft = clientX + effectiveWidth > viewportWidth - MENU_EDGE_MARGIN
    ? clientX - effectiveWidth
    : clientX;
  const preferredTop = clientY + effectiveHeight > viewportHeight - MENU_EDGE_MARGIN && clientY - effectiveHeight >= MENU_EDGE_MARGIN
    ? clientY - effectiveHeight
    : clientY;
  return {
    left: Math.min(Math.max(preferredLeft, MENU_EDGE_MARGIN), maxLeft),
    top: Math.min(Math.max(preferredTop, MENU_EDGE_MARGIN), maxTop),
  };
}

function menuIconForKey(key: string): ReactNode {
  if (key === "reply") return <Reply {...ACTION_ICON} />;
  if (key === "copy") return <Copy {...ACTION_ICON} />;
  return null;
}

/** The left and right edges the menu can be seen between: the window, cut to the nearest ancestor that clips sideways. */
export function menuRoom(from: Element | null): { left: number; right: number } {
  for (let node = from?.parentElement; node; node = node.parentElement) {
    if (!["hidden", "clip", "auto", "scroll"].includes(getComputedStyle(node).overflowX)) continue;
    const box = node.getBoundingClientRect();
    return { left: Math.max(0, box.left), right: Math.min(window.innerWidth, box.right) };
  }
  return { left: 0, right: window.innerWidth };
}

export function MessageActions({
  side,
  forceOpen = false,
  className,
  menu: items = [],
  contextItems = [],
  reactionTarget,
  inlineReactions = side === "bot",
  children,
}: {
  side: "user" | "bot";
  forceOpen?: boolean;
  className?: string;
  menu?: MessageMenuItem[];
  /** Added before `menu` when a right-click or touch long-press on the bubble opens it, for the actions that are inline buttons otherwise. */
  contextItems?: MessageMenuItem[];
  /** When set, the long-press / context menu includes quick emoji reactions at the top. */
  reactionTarget?: MessageReactionTarget;
  /** When true and `reactionTarget` is set, renders inline quick reactions + picker in the floating bottom bar. */
  inlineReactions?: boolean;
  children?: ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLElement | null>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const selectBarRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const [pointAt, setPointAt] = useState<{ x: number; y: number; clientX: number; clientY: number; source: "touch" | "context" } | null>(null);
  const [fixedMenuPos, setFixedMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [selectingText, setSelectingText] = useState(false);
  const selectingTextRef = useRef(false);
  selectingTextRef.current = selectingText;
  const reactionTargetRef = useRef(reactionTarget);
  reactionTargetRef.current = reactionTarget;

  const exitSelectText = useCallback((clearSelection = false) => {
    setSelectingText(false);
    if (clearSelection) {
      try {
        window.getSelection?.()?.removeAllRanges();
      } catch {
      }
    }
  }, []);

  const baseOffered: MessageMenuItem[] = pointAt ? [...contextItems, ...items] : items;
  const selectTextItem: MessageMenuItem = {
    key: "select-text",
    icon: <TextSelect {...ACTION_ICON} />,
    label: t("chat.selectText"),
    onSelect: () => {
      setTapped(false);
      setSelectingText(true);
    },
  };
  const offered: MessageMenuItem[] = pointAt && rowHasSelectableText(rowRef.current)
    ? [...baseOffered, selectTextItem]
    : baseOffered;
  // use() may run conditionally: a closed menu has no reason to follow the turn.
  const busy = menuOpen && offered.some((item) => item.idleOnly || item.disabledWhileBusy) ? use(ChatBusyContext) : false;
  const menu = busy ? offered.filter((item) => !item.idleOnly).map((item) => (item.disabledWhileBusy ? { ...item, disabled: true } : item)) : offered;
  const [hovered, setHovered] = useState(false);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const [tapped, setTapped] = useState(false);
  const [menuAbove, setMenuAbove] = useState(false);
  const [menuFlipped, setMenuFlipped] = useState(false);
  const mirrored = side === "user";
  const streaming = use(StreamingReplyContext);
  const shown = !streaming && (forceOpen || menuOpen || hovered || keyboardFocus || tapped);
  // The buttons mount on the row's first hover, focus, tap or right-click; until then the "more" button is the way in.
  const [armed, setArmed] = useState(false);
  if (!armed && (shown || forceOpen)) setArmed(true);
  const drawn = armed || items.length === 0;
  const armedRef = useRef(drawn);
  armedRef.current = drawn;
  const handOff = useRef(false);
  const canPointRef = useRef(false);
  canPointRef.current = !streaming && (items.length + contextItems.length > 0 || Boolean(reactionTarget) || rowHasSelectableText(rowRef.current));

  useEffect(() => {
    const row = rootRef.current?.closest<HTMLElement>(`[${MESSAGE_ROW}]`) ?? rootRef.current;
    rowRef.current = row;
    if (!row) return;
    if (selectingText) row.setAttribute(SELECTING_TEXT_ATTR, "true");
    else row.removeAttribute(SELECTING_TEXT_ATTR);
    return () => {
      row.removeAttribute(SELECTING_TEXT_ATTR);
    };
  }, [selectingText]);

  useEffect(() => {
    const root = rootRef.current;
    const row = root?.closest<HTMLElement>(`[${MESSAGE_ROW}]`) ?? root;
    rowRef.current = row;
    if (!row) return;
    const bubbleHost = root?.closest<HTMLElement>("[data-chat-bubble]") ?? null;
    const hoverTargets: HTMLElement[] = bubbleHost
      ? [bubbleHost]
      : [...new Set([
          ...row.querySelectorAll<HTMLElement>("[data-chat-bubble]"),
          ...(root ? [root] : []),
        ])];
    if (hoverTargets.length === 0) hoverTargets.push(row);
    let press: { x: number; y: number; at: number; fired: boolean; timer: ReturnType<typeof setTimeout> } | null = null;
    let lastTouchLongPressAt = 0;
    const enter = (event: PointerEvent) => { if (event.pointerType !== "touch") setHovered(true); };
    const leave = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const related = event.relatedTarget;
      if (related instanceof Node && hoverTargets.some((target) => target.contains(related))) return;
      setHovered(false);
    };
    const focusIn = (event: FocusEvent) => {
      if (!armedRef.current) {
        // Tab from above lands on "more" before the buttons ahead of it exist: focus goes on to the first of them.
        const from = event.relatedTarget;
        handOff.current = event.target === moreRef.current && !(from instanceof Node && rootRef.current && rootRef.current.compareDocumentPosition(from) & Node.DOCUMENT_POSITION_FOLLOWING);
        setArmed(true);
      }
      setKeyboardFocus(focusVisible(event.target));
    };
    const focusOut = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return;
      setKeyboardFocus(false);
    };
    const inside = (target: EventTarget | null) => target instanceof Element && Boolean(rootRef.current?.contains(target));
    const eligibleTouchTarget = (target: EventTarget | null) =>
      target instanceof Element && !inside(target) && !target.closest(INTERACTIVE) && !target.closest(OWN_MENU_MEDIA) && !selectBarRef.current?.contains(target);
    const down = (event: PointerEvent) => {
      if (event.pointerType !== "touch" || selectingTextRef.current || !eligibleTouchTarget(event.target)) return;
      if (press) clearTimeout(press.timer);
      const clientX = event.clientX;
      const clientY = event.clientY;
      const canLongPressMenu = !streaming && (canPointRef.current || Boolean(reactionTargetRef.current) || rowHasSelectableText(row));
      const next = {
        x: clientX,
        y: clientY,
        at: Date.now(),
        fired: false,
        timer: setTimeout(() => {
          next.fired = true;
          lastTouchLongPressAt = Date.now();
          if (press === next) press = null;
          if (!canLongPressMenu) {
            setTapped(true);
            return;
          }
          const box = rootRef.current?.getBoundingClientRect();
          triggerTouchHaptic();
          setPointAt({
            x: box ? clientX - box.left : 0,
            y: box ? clientY - box.top : 0,
            clientX,
            clientY,
            source: "touch",
          });
          setFixedMenuPos({ left: clientX, top: clientY });
          setMenuOpen(true);
        }, LONG_PRESS_MS),
      };
      press = next;
    };
    const move = (event: PointerEvent) => {
      if (!press || event.pointerType !== "touch") return;
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) {
        clearTimeout(press.timer);
        press = null;
      }
    };
    const cancel = () => {
      if (press) clearTimeout(press.timer);
      press = null;
    };
    const up = (event: PointerEvent) => {
      if (!press || event.pointerType !== "touch") return;
      clearTimeout(press.timer);
      const fired = press.fired;
      const quick = !fired && Date.now() - press.at < LONG_PRESS_MS;
      press = null;
      if (selectingTextRef.current || fired || !quick || (event.target instanceof Element && event.target.closest(INTERACTIVE))) return;
      if (window.getSelection()?.toString()) return;
      setTapped((value) => !value);
    };
    const context = (event: MouseEvent) => {
      if (selectingTextRef.current) return;
      if ((event as Partial<PointerEvent>).pointerType === "touch" || Date.now() - lastTouchLongPressAt < TOUCH_CONTEXT_GUARD_MS) {
        event.preventDefault();
        return;
      }
      if (!canPointRef.current) return;
      const target = event.target;
      if (!(target instanceof Element) || inside(target) || !target.closest("[data-chat-bubble]") || target.closest(INTERACTIVE) || target.closest(OWN_MENU_MEDIA)) return;
      if (window.getSelection()?.toString().trim()) return;
      const box = rootRef.current?.getBoundingClientRect();
      if (!box) return;
      event.preventDefault();
      setFixedMenuPos(null);
      setPointAt({ x: event.clientX - box.left, y: event.clientY - box.top, clientX: event.clientX, clientY: event.clientY, source: "context" });
      setMenuOpen(true);
    };
    for (const target of hoverTargets) {
      target.addEventListener("pointerenter", enter);
      target.addEventListener("pointerleave", leave);
    }
    row.addEventListener("focusin", focusIn);
    row.addEventListener("focusout", focusOut);
    row.addEventListener("pointerdown", down);
    row.addEventListener("pointermove", move);
    row.addEventListener("pointerup", up);
    row.addEventListener("pointercancel", cancel);
    row.addEventListener("contextmenu", context);
    return () => {
      if (press) clearTimeout(press.timer);
      for (const target of hoverTargets) {
        target.removeEventListener("pointerenter", enter);
        target.removeEventListener("pointerleave", leave);
      }
      row.removeEventListener("focusin", focusIn);
      row.removeEventListener("focusout", focusOut);
      row.removeEventListener("pointerdown", down);
      row.removeEventListener("pointermove", move);
      row.removeEventListener("pointerup", up);
      row.removeEventListener("pointercancel", cancel);
      row.removeEventListener("contextmenu", context);
    };
  }, [streaming]);

  useLayoutEffect(() => {
    if (!drawn || !handOff.current) return;
    handOff.current = false;
    rootRef.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
  }, [drawn]);

  usePopoverDismiss(tapped && !menuOpen && !selectingText, rowRef, () => setTapped(false));
  usePopoverDismiss(menuOpen, menuRef, (target) => {
    const insideMore = Boolean(target instanceof Node && moreRef.current?.contains(target));
    if (insideMore) return;
    setMenuOpen(false);
    if (rootRef.current?.contains(document.activeElement) && pointAt?.source !== "touch") moreRef.current?.focus();
  });
  usePopoverDismiss(selectingText, rowRef, (target) => {
    if (target instanceof Node && selectBarRef.current?.contains(target)) return;
    exitSelectText(true);
  });

  useLayoutEffect(() => {
    if (!menuOpen) return;
    const menuBox = menuRef.current?.getBoundingClientRect();
    if (pointAt?.source === "touch" && menuBox) {
      setFixedMenuPos(clampFixedMenuPoint(pointAt.clientX, pointAt.clientY, menuBox.width, menuBox.height, window.innerWidth, window.innerHeight));
      return;
    }
    const floor = menuViewFloor(rootRef.current, window.innerHeight);
    if (pointAt && menuBox) {
      setMenuAbove(menuOpensAbove(pointAt.clientY, pointAt.clientY, menuBox.height, floor));
      const room = menuRoom(rootRef.current);
      setMenuFlipped(pointAt.clientX + menuBox.width > room.right - MENU_EDGE_MARGIN && pointAt.clientX - menuBox.width >= room.left + MENU_EDGE_MARGIN);
      menuRef.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus();
      return;
    }
    const more = moreRef.current?.getBoundingClientRect();
    if (menuBox && more) setMenuAbove(menuOpensAbove(more.bottom + 4, more.top - 4, menuBox.height, floor));
    const rowBox = rootRef.current?.getBoundingClientRect();
    if (menuBox && rowBox) {
      const rtl = getComputedStyle(rootRef.current!).direction === "rtl";
      const room = menuRoom(rootRef.current);
      const fitsRight = rowBox.left + menuBox.width <= room.right - MENU_EDGE_MARGIN;
      const fitsLeft = rowBox.right - menuBox.width >= room.left + MENU_EDGE_MARGIN;
      const fitsStart = rtl ? fitsLeft : fitsRight;
      const fitsEnd = rtl ? fitsRight : fitsLeft;
      setMenuFlipped(mirrored ? !fitsEnd && fitsStart : !fitsStart && fitsEnd);
    }
    menuRef.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus();
  }, [menuOpen, pointAt, mirrored]);

  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)") ?? [])];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : null;
    if (next === null || !items.length) {
      if (event.key === "Tab") setMenuOpen(false);
      return;
    }
    event.preventDefault();
    items[(next + items.length) % items.length]?.focus();
  };

  const menuStyle: CSSProperties | undefined = pointAt?.source === "touch" && fixedMenuPos
    ? { left: fixedMenuPos.left, top: fixedMenuPos.top }
    : pointAt
      ? { left: pointAt.x, top: pointAt.y, translate: `${menuFlipped ? "-100%" : "0"} ${menuAbove ? "-100%" : "0"}` }
      : undefined;

  const touchPortal = pointAt?.source === "touch";
  const selectTextBar = selectingText ? (
    <div
      ref={selectBarRef}
      role="region"
      aria-label={t("chat.selectText")}
      data-testid="select-text-toolbar"
      className="pointer-events-auto fixed left-[calc(var(--rail-beside,0px)+0.75rem)] right-3 bottom-[max(0.75rem,env(safe-area-inset-bottom,0px))] z-50 mx-auto flex w-fit max-w-[calc(100vw-var(--rail-beside,0px)-1.5rem)] items-center gap-2 rounded-full border border-hairline/50 bg-menu px-3 py-1.5 shadow-xl"
    >
      <span className="truncate text-[12px] text-ink-secondary">{t("chat.selectTextHint")}</span>
      <button
        type="button"
        onClick={() => selectAllRowText(rowRef.current)}
        className="shrink-0 rounded-full px-2.5 py-1 text-[12px] font-medium text-ink hover:bg-menu-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
      >
        {t("chat.selectAll")}
      </button>
      <button
        type="button"
        onClick={() => exitSelectText(true)}
        className="shrink-0 rounded-full bg-ink px-2.5 py-1 text-[12px] font-medium text-app hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
      >
        {t("common.done")}
      </button>
    </div>
  ) : null;

  const menuElement = menuOpen ? (
    <div
      ref={menuRef}
      id={menuId}
      role="menu" data-look="menu"
      aria-label={t("chat.messageActions")}
      onKeyDown={moveFocus}
      style={menuStyle}
      className={cn(
        touchPortal ? "fixed z-50" : "absolute z-40",
        "min-w-52 max-w-[calc(100vw-1rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto", MENU_SHEET,
        !pointAt && (menuAbove ? "bottom-full mb-1" : "top-full mt-1"),
        !pointAt && (mirrored !== menuFlipped ? "end-0" : "start-0"),
      )}
    >
      {pointAt && reactionTarget && (
        <ReactionQuickBar
          threadId={reactionTarget.threadId}
          message={reactionTarget.message}
          onPicked={() => {
            triggerTouchHaptic();
            setMenuOpen(false);
          }}
        />
      )}
      {menu.map((item) => (
        <button
          key={item.key}
          type="button"
          role="menuitem"
          disabled={item.disabled}
          title={item.title}
          onClick={() => {
            item.onSelect();
            setMenuOpen(false);
            if (item.key !== "select-text") moreRef.current?.focus();
          }}
          className={cn(MENU_ITEM, "text-start text-ink hover:bg-menu-hover focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60")}
        >
          <span className="flex size-4 shrink-0 items-center justify-center text-ink-secondary [&>svg]:size-4" aria-hidden="true">{item.icon ?? menuIconForKey(item.key)}</span>
          <span className="min-w-0 flex-1 truncate">{item.label}</span>
        </button>
      ))}
    </div>
  ) : null;

  const childCount = Children.toArray(children).length;
  const hasInlineReactions = Boolean(inlineReactions && reactionTarget);
  const showReactionDivider = hasInlineReactions && childCount > 0;
  const showMoreDivider = hasInlineReactions && childCount === 0 && items.length > 0;
  const preferredAnchor: "start" | "end" = mirrored ? "end" : "start";
  const [panelAnchor, setPanelAnchor] = useState<"start" | "end">(preferredAnchor);

  useLayoutEffect(() => {
    setPanelAnchor(preferredAnchor);
  }, [preferredAnchor]);

  useLayoutEffect(() => {
    if (!shown) return;
    const panel = rootRef.current;
    const hostBox = panel?.offsetParent instanceof HTMLElement
      ? panel.offsetParent.getBoundingClientRect()
      : panel?.parentElement?.getBoundingClientRect();
    if (!panel || !hostBox) return;
    const panelWidth = panel.getBoundingClientRect().width;
    if (panelWidth <= 0) return;
    const room = menuRoom(panel);
    const rtl = getComputedStyle(panel).direction === "rtl";
    const endLeft = rtl ? hostBox.left : hostBox.right - panelWidth;
    const endRight = rtl ? hostBox.left + panelWidth : hostBox.right;
    const startLeft = rtl ? hostBox.right - panelWidth : hostBox.left;
    const startRight = rtl ? hostBox.right : hostBox.left + panelWidth;
    const fitsEnd = endLeft >= room.left + MENU_EDGE_MARGIN && endRight <= room.right - MENU_EDGE_MARGIN;
    const fitsStart = startLeft >= room.left + MENU_EDGE_MARGIN && startRight <= room.right - MENU_EDGE_MARGIN;
    const alternate: "start" | "end" = preferredAnchor === "end" ? "start" : "end";
    const fitsPreferred = preferredAnchor === "end" ? fitsEnd : fitsStart;
    const fitsAlternate = alternate === "end" ? fitsEnd : fitsStart;
    setPanelAnchor(fitsPreferred ? preferredAnchor : fitsAlternate ? alternate : preferredAnchor);
  }, [shown, hasInlineReactions, childCount, preferredAnchor]);

  return (
    <div
      ref={rootRef}
      className={cn(
        "absolute top-full z-20 mt-1 flex max-w-[calc(100vw-1rem)] items-center gap-0.5 rounded-xl border border-hairline/40 bg-card/95 p-0.5 shadow-sm backdrop-blur-sm transition-[opacity,transform] duration-150 motion-reduce:transition-none empty:hidden before:pointer-events-auto before:absolute before:-inset-x-1 before:-top-2.5 before:bottom-full before:content-['']",
        panelAnchor === "end" ? "end-0" : "start-0",
        shown ? "translate-y-0 opacity-100" : "pointer-events-none -translate-y-0.5 opacity-0",
        className,
      )}
      data-testid="message-actions"
      data-panel-position="bottom"
      inert={streaming || undefined}
      data-shown={shown ? "true" : undefined}
      data-force-open={!streaming && forceOpen ? "true" : undefined}
      onKeyDown={(event) => {
        if (menuOpen || forceOpen || !popoverClosesOnKey(event.nativeEvent) || !keyboardFocus) return;
        event.preventDefault();
        (document.activeElement as HTMLElement | null)?.blur();
      }}
    >
      {drawn ? (
        <>
          {children}
          {hasInlineReactions && reactionTarget && (
            <>
              {showReactionDivider && <span aria-hidden="true" data-action-divider="" className="mx-0.5 h-3.5 w-px shrink-0 bg-hairline/50" />}
              <InlineQuickReactions threadId={reactionTarget.threadId} message={reactionTarget.message} />
              <ReactAction threadId={reactionTarget.threadId} message={reactionTarget.message} />
              {showMoreDivider && <span aria-hidden="true" data-action-divider="" className="mx-0.5 h-3.5 w-px shrink-0 bg-hairline/50" />}
            </>
          )}
        </>
      ) : (
        Children.toArray(children).map((_, index) => <span key={index} aria-hidden="true" className="size-7 shrink-0" />)
      )}
      {items.length > 0 && (
        <button
          ref={moreRef}
          type="button"
          onClick={() => {
            setFixedMenuPos(null);
            setPointAt(null);
            setMenuOpen((value) => !value);
          }}
          aria-label={t("chat.messageActions")}
          title={t("chat.messageActions")}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? menuId : undefined}
          className={cn(messageActionClass, menuOpen && "bg-control text-ink")}
        >
          {drawn && <Ellipsis {...ACTION_ICON} aria-hidden="true" />}
        </button>
      )}
      {selectTextBar && (typeof document !== "undefined" ? createPortal(selectTextBar, document.body) : selectTextBar)}
      {menuElement && (touchPortal && typeof document !== "undefined" ? createPortal(menuElement, document.body) : menuElement)}
    </div>
  );
}

export function ReplyAction({ onReply }: { onReply: () => void }) {
  return (
    <button type="button" onClick={onReply} aria-label={t("chat.replyToMessage")} title={t("chat.reply")} className={messageActionClass}>
      <Reply {...ACTION_ICON} aria-hidden="true" />
    </button>
  );
}

export function CopyButton({ text, className }: { text: string; className?: string }) {
  const { state, copy } = useCopyFeedback(text);
  const label = t(state === "copied" ? "chat.copyMessageDone" : state === "failed" ? "chat.copyMessageFailed" : "chat.copyMessage");
  return (
    <button
      onClick={copy}
      aria-label={label}
      title={label}
      className={cn(
        "rounded-md p-1.5 text-ink-secondary opacity-0 transition-opacity hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-100",
        state !== "idle" && "opacity-100",
        className,
      )}
    >
      <CopyFeedbackIcon state={state} {...ACTION_ICON} />
    </button>
  );
}
