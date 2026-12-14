import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import { reducedMotion } from "@/lib/onboarding";

export const MINI_APP_LONG_PRESS_MS = 220;
export const MINI_APP_PRESS_CANCEL_PX = 8;
export const MINI_APP_MOUSE_DRAG_PX = 6;
const EDGE_SCROLL_ZONE_PX = 36;
const EDGE_SCROLL_MAX_PX = 14;
const ITEM_SELECTOR = "[data-mini-app-item]";

export interface MiniAppDropTarget {
  id: string;
  place: "before" | "after";
}

export interface MiniAppDragPreview {
  appId: string;
  clientX: number;
  clientY: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

export function horizontalEdgeScrollDelta(
  clientX: number,
  bounds: { left: number; right: number },
  scrollLeft: number,
  scrollWidth: number,
  clientWidth: number,
): number {
  if (scrollWidth <= clientWidth) return 0;
  const maxScroll = scrollWidth - clientWidth;
  const distLeft = clientX - bounds.left;
  if (distLeft >= 0 && distLeft < EDGE_SCROLL_ZONE_PX && scrollLeft > 0) {
    const ratio = 1 - distLeft / EDGE_SCROLL_ZONE_PX;
    return -Math.max(1, Math.round(ratio * EDGE_SCROLL_MAX_PX));
  }
  const distRight = bounds.right - clientX;
  if (distRight >= 0 && distRight < EDGE_SCROLL_ZONE_PX && scrollLeft < maxScroll) {
    const ratio = 1 - distRight / EDGE_SCROLL_ZONE_PX;
    return Math.max(1, Math.round(ratio * EDGE_SCROLL_MAX_PX));
  }
  return 0;
}

function nameMiniAppItems(names: Map<string, string>) {
  const taken = new Set<string>();
  for (const item of document.querySelectorAll<HTMLElement>(ITEM_SELECTOR)) {
    const id = item.dataset.miniAppItem ?? "";
    if (!id) continue;
    let name = names.get(id);
    if (!name) {
      const base = `mini-app-${id.replace(/[^\w-]/g, "-")}`;
      const used = new Set(names.values());
      name = base;
      for (let n = 2; used.has(name); n++) name = `${base}-${n}`;
      names.set(id, name);
    }
    const first = !taken.has(name);
    taken.add(name);
    item.style.viewTransitionName = first ? name : "";
    item.style.setProperty("view-transition-class", first ? "mini-app-item" : "");
  }
}

function clearMiniAppItems() {
  for (const item of document.querySelectorAll<HTMLElement>(ITEM_SELECTOR)) {
    item.style.viewTransitionName = "";
    item.style.removeProperty("view-transition-class");
  }
}

let latestMoveRun = 0;
let moveInFlight = false;

export function withMiniAppMove(update: () => void): void {
  if (moveInFlight || reducedMotion() || typeof document === "undefined" || typeof document.startViewTransition !== "function") {
    update();
    return;
  }
  const run = ++latestMoveRun;
  const names = new Map<string, string>();
  nameMiniAppItems(names);
  moveInFlight = true;
  try {
    const transition = document.startViewTransition(() => {
      try {
        flushSync(update);
        nameMiniAppItems(names);
      } finally {
        moveInFlight = false;
      }
    });
    transition.ready.catch(() => {});
    void transition.finished.catch(() => {}).finally(() => { if (run === latestMoveRun) clearMiniAppItems(); });
  } catch {
    moveInFlight = false;
    update();
  }
}

function getItemRects(
  container: HTMLElement,
): Array<{ id: string; left: number; right: number; top: number; bottom: number }> {
  return [...container.querySelectorAll<HTMLElement>(ITEM_SELECTOR)].map((node) => {
    const rect = node.getBoundingClientRect();
    return {
      id: node.dataset.miniAppItem ?? "",
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
    };
  }).filter((entry) => entry.id.length > 0 && entry.right > entry.left);
}

export function miniAppDropTargetAtPoint2D(
  clientX: number,
  clientY: number,
  movedId: string,
  items: ReadonlyArray<{ id: string; left: number; right: number; top: number; bottom: number }>,
  rtl = false,
): MiniAppDropTarget | null {
  const candidates = items.filter((item) => item.id !== movedId);
  if (!candidates.length) return null;
  let best = candidates[0]!;
  let bestDistance = Infinity;
  for (const item of candidates) {
    const midX = (item.left + item.right) / 2;
    const midY = (item.top + item.bottom) / 2;
    const distance = Math.hypot(clientX - midX, (clientY - midY) * 1.4);
    if (distance < bestDistance) {
      best = item;
      bestDistance = distance;
    }
  }
  const midX = (best.left + best.right) / 2;
  const before = rtl ? clientX >= midX : clientX < midX;
  return { id: best.id, place: before ? "before" : "after" };
}

export function reorderMiniAppIds(
  ids: readonly string[],
  movedId: string,
  targetId: string,
  place: "before" | "after",
): string[] | null {
  if (movedId === targetId) return null;
  const from = ids.indexOf(movedId);
  const target = ids.indexOf(targetId);
  if (from < 0 || target < 0) return null;
  const next = ids.filter((id) => id !== movedId);
  const insertAt = next.indexOf(targetId) + (place === "after" ? 1 : 0);
  next.splice(insertAt, 0, movedId);
  if (next.every((id, index) => id === ids[index])) return null;
  return next;
}

export function applyMiniAppOrder<T extends { id: string }>(list: readonly T[], orderedIds: readonly string[]): T[] {
  const rank = new Map(orderedIds.map((id, index) => [id, index]));
  return [...list].sort((a, b) => (rank.get(a.id) ?? 9999) - (rank.get(b.id) ?? 9999));
}

export function reorderMiniAppByOffset(
  ids: readonly string[],
  movedId: string,
  delta: -1 | 1,
): string[] | null {
  const from = ids.indexOf(movedId);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= ids.length) return null;
  const next = [...ids];
  [next[from], next[to]] = [next[to]!, next[from]!];
  return next;
}

export function miniAppDropTargetAtPoint(
  clientX: number,
  movedId: string,
  items: ReadonlyArray<{ id: string; left: number; right: number }>,
  rtl = false,
): MiniAppDropTarget | null {
  const candidates = items.filter((item) => item.id !== movedId);
  if (!candidates.length) return null;
  let best = candidates[0]!;
  let bestDistance = Infinity;
  for (const item of candidates) {
    const mid = (item.left + item.right) / 2;
    const distance = Math.abs(clientX - mid);
    if (distance < bestDistance) {
      best = item;
      bestDistance = distance;
    }
  }
  const mid = (best.left + best.right) / 2;
  const before = rtl ? clientX >= mid : clientX < mid;
  return { id: best.id, place: before ? "before" : "after" };
}

export function useMiniAppLongPressReorder({
  appIds,
  enabled,
  tabListRef,
  onReorder,
}: {
  appIds: readonly string[];
  enabled: boolean;
  tabListRef: RefObject<HTMLDivElement | null>;
  onReorder?: (orderedIds: string[]) => void;
}) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<MiniAppDropTarget | null>(null);
  const [dragPreview, setDragPreview] = useState<MiniAppDragPreview | null>(null);
  const appIdsRef = useRef(appIds);
  const onReorderRef = useRef(onReorder);
  const suppressClickRef = useRef(false);
  const stateRef = useRef<{
    appId: string;
    pointerId: number;
    pointerType: string;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    offsetX: number;
    offsetY: number;
    width: number;
    height: number;
    active: boolean;
    drop: MiniAppDropTarget | null;
    timer: ReturnType<typeof setTimeout> | null;
    scrollRaf: number | null;
  } | null>(null);
  appIdsRef.current = appIds;
  onReorderRef.current = onReorder;

  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { cleanupRef.current?.(); }, []);

  const startPress = (appId: string, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!enabled || !onReorderRef.current || appIdsRef.current.length < 2) return;
    if (event.button !== 0 && event.pointerType !== "touch") return;
    cleanupRef.current?.();

    const itemEl = event.currentTarget.closest<HTMLElement>(ITEM_SELECTOR) ?? event.currentTarget;
    const rect = itemEl.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : 96;
    const height = rect.height > 0 ? rect.height : 72;
    const offsetX = rect.width > 0 ? event.clientX - rect.left : width / 2;
    const offsetY = rect.height > 0 ? event.clientY - rect.top : height / 2;

    const current = {
      appId,
      pointerId: event.pointerId,
      pointerType: event.pointerType || "mouse",
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      offsetX,
      offsetY,
      width,
      height,
      active: false,
      drop: null as MiniAppDropTarget | null,
      timer: null as ReturnType<typeof setTimeout> | null,
      scrollRaf: null as number | null,
    };
    stateRef.current = current;

    const stopEdgeScroll = () => {
      if (current.scrollRaf !== null) {
        cancelAnimationFrame(current.scrollRaf);
        current.scrollRaf = null;
      }
    };

    const updateDrop = (clientX: number, clientY?: number) => {
      const container = tabListRef.current;
      if (!container) return;
      const rects = getItemRects(container);
      const rtl = document.documentElement.dir === "rtl";
      const hasMultiRow = rects.length > 1 && rects.some((r) => Math.abs(r.top - rects[0]!.top) > 12);
      const next = hasMultiRow && clientY !== undefined
        ? miniAppDropTargetAtPoint2D(clientX, clientY, current.appId, rects, rtl)
        : miniAppDropTargetAtPoint(clientX, current.appId, rects, rtl);
      current.drop = next;
      setDropTarget(next);
    };

    const tickEdgeScroll = () => {
      current.scrollRaf = null;
      if (!current.active || stateRef.current !== current) return;
      const container = tabListRef.current;
      if (!container) return;
      const delta = horizontalEdgeScrollDelta(
        current.lastX,
        container.getBoundingClientRect(),
        container.scrollLeft,
        container.scrollWidth,
        container.clientWidth,
      );
      if (delta === 0) return;
      container.scrollLeft += delta;
      updateDrop(current.lastX, current.lastY);
      current.scrollRaf = requestAnimationFrame(tickEdgeScroll);
    };

    const ensureEdgeScroll = () => {
      if (current.scrollRaf !== null || !current.active) return;
      const container = tabListRef.current;
      if (!container) return;
      const delta = horizontalEdgeScrollDelta(
        current.lastX,
        container.getBoundingClientRect(),
        container.scrollLeft,
        container.scrollWidth,
        container.clientWidth,
      );
      if (delta !== 0) {
        current.scrollRaf = requestAnimationFrame(tickEdgeScroll);
      }
    };

    const activateDrag = (clientX: number, clientY: number) => {
      if (current.active) return;
      if (current.timer !== null) {
        clearTimeout(current.timer);
        current.timer = null;
      }
      current.active = true;
      current.lastX = clientX;
      current.lastY = clientY;
      setDraggingId(current.appId);
      setDragPreview({
        appId: current.appId,
        clientX,
        clientY,
        offsetX: current.offsetX,
        offsetY: current.offsetY,
        width: current.width,
        height: current.height,
      });
      updateDrop(clientX, clientY);
      ensureEdgeScroll();
    };

    const finish = (commit: boolean) => {
      if (current.timer !== null) {
        clearTimeout(current.timer);
        current.timer = null;
      }
      stopEdgeScroll();
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
      if (stateRef.current === current) stateRef.current = null;
      cleanupRef.current = null;
      const wasActive = current.active;
      const target = current.drop;
      setDraggingId(null);
      setDropTarget(null);
      setDragPreview(null);
      if (wasActive) {
        suppressClickRef.current = true;
        setTimeout(() => { suppressClickRef.current = false; }, 0);
        if (commit && target) {
          const next = reorderMiniAppIds(appIdsRef.current, current.appId, target.id, target.place);
          if (next) onReorderRef.current?.(next);
        }
      }
    };

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== current.pointerId) return;
      current.lastX = moveEvent.clientX;
      current.lastY = moveEvent.clientY;
      if (!current.active) {
        const dx = moveEvent.clientX - current.startX;
        const dy = moveEvent.clientY - current.startY;
        const distance = Math.hypot(dx, dy);
        if (current.pointerType === "touch") {
          if (distance > MINI_APP_PRESS_CANCEL_PX) finish(false);
          return;
        }
        if (distance >= MINI_APP_MOUSE_DRAG_PX) {
          moveEvent.preventDefault();
          activateDrag(moveEvent.clientX, moveEvent.clientY);
        }
        return;
      }
      moveEvent.preventDefault();
      setDragPreview({
        appId: current.appId,
        clientX: moveEvent.clientX,
        clientY: moveEvent.clientY,
        offsetX: current.offsetX,
        offsetY: current.offsetY,
        width: current.width,
        height: current.height,
      });
      updateDrop(moveEvent.clientX, moveEvent.clientY);
      ensureEdgeScroll();
    };

    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== current.pointerId) return;
      if (current.active) updateDrop(upEvent.clientX, upEvent.clientY);
      finish(true);
    };

    const onCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== current.pointerId) return;
      finish(false);
    };

    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === "Escape") finish(false);
    };

    const onBlur = () => finish(false);

    cleanupRef.current = () => finish(false);
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);

    current.timer = setTimeout(() => {
      current.timer = null;
      if (stateRef.current !== current) return;
      activateDrag(current.startX, current.startY);
    }, MINI_APP_LONG_PRESS_MS);
  };

  const consumeSuppressedClick = () => {
    if (!suppressClickRef.current) return false;
    suppressClickRef.current = false;
    return true;
  };

  return { draggingId, dropTarget, dragPreview, startPress, consumeSuppressedClick };
}
