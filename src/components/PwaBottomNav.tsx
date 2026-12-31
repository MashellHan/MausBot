import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { PwaMiniAppsView } from "./lazy-screens";
import {
  createRestMotionState,
  evaluateBottomNavMotion,
  pillClipPath,
  smoothstep,
  startMotionTransition,
  type BottomNavMotionFrame,
  type BottomNavMotionState,
} from "./pwa-bottom-nav-motion";

export type PwaBottomTab = "home" | "mini-apps" | "notifications" | "profile";

export interface PwaTabShellState {
  remotePwa: boolean;
  phoneLayout: boolean;
  activeView: string;
  requestedMiniAppId?: string | null;
  drawerOpen: boolean;
  notificationsOpen: boolean;
  profileOpen: boolean;
  calendarFocus?: boolean;
}

export function resolvePwaBottomTab(state: PwaTabShellState): {
  visible: boolean;
  activeTab: PwaBottomTab;
} {
  if (!state.remotePwa || !state.phoneLayout || state.calendarFocus) {
    return { visible: false, activeTab: "home" };
  }
  if (state.activeView === "mini-apps" && Boolean(state.requestedMiniAppId)) {
    return { visible: false, activeTab: "mini-apps" };
  }
  if (state.profileOpen) {
    return { visible: true, activeTab: "profile" };
  }
  if (state.notificationsOpen) {
    return { visible: true, activeTab: "notifications" };
  }
  if (state.activeView === "mini-apps") {
    return { visible: true, activeTab: state.drawerOpen ? "home" : "mini-apps" };
  }
  return { visible: state.drawerOpen, activeTab: "home" };
}

export function unreadNotificationCount(notifications: ReadonlyArray<{ read?: boolean }>): number {
  let count = 0;
  for (const entry of notifications) {
    if (!entry.read) count += 1;
  }
  return count;
}

interface NavTabItem {
  id: PwaBottomTab;
  label: () => string;
}

const TABS: readonly NavTabItem[] = [
  { id: "home", label: () => t("pwa.nav.home") },
  { id: "mini-apps", label: () => t("sidebar.nav.miniApps") },
  { id: "notifications", label: () => t("notifications.title") },
  { id: "profile", label: () => t("pwa.nav.profile") },
];

const MOTION_CONFIG = {
  count: TABS.length,
  baseUnit: 1,
  expandUnit: 1.05,
  travelDurationSec: 0.28,
  settleDurationSec: 0.52,
} as const;

function tabIndexOf(tab: PwaBottomTab): number {
  const index = TABS.findIndex((item) => item.id === tab);
  return index >= 0 ? index : 0;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function NavGlyph({
  id,
  weight,
  hit,
  ring,
}: {
  id: PwaBottomTab;
  weight: number;
  hit: number;
  ring: number;
}) {
  const strokeWidth = (1.75 + 0.35 * weight).toFixed(2);
  const pressScale = (1 - 0.06 * hit + 0.03 * ring).toFixed(3);
  const iconTransform = `scale(${pressScale})`;

  if (id === "home") {
    const roofLift = (-0.85 * weight - 0.7 * ring).toFixed(2);
    const doorOpacity = (0.35 + 0.65 * weight).toFixed(2);
    return (
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="shrink-0"
        style={{ transform: iconTransform }}
      >
        <path
          d="M3 10.5 12 3l9 7.5"
          style={{ transform: `translateY(${roofLift}px)` }}
        />
        <path d="M5.5 9.8V19a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V9.8" />
        <path d="M9.75 21v-5.75a1.25 1.25 0 0 1 1.25-1.25h2a1.25 1.25 0 0 1 1.25 1.25V21" opacity={doorOpacity} />
      </svg>
    );
  }

  if (id === "mini-apps") {
    const tileLift = (-0.65 * weight - 0.5 * ring).toFixed(2);
    const tileScale = (1 + 0.06 * weight).toFixed(3);
    return (
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="shrink-0"
        style={{ transform: iconTransform }}
      >
        <rect x="3.5" y="3.5" width="7" height="7" rx="1.8" />
        <rect
          x="13.5"
          y="3.5"
          width="7"
          height="7"
          rx="1.8"
          style={{
            transformOrigin: "17px 7px",
            transform: `translateY(${tileLift}px) scale(${tileScale})`,
          }}
        />
        <rect x="3.5" y="13.5" width="7" height="7" rx="1.8" />
        <rect x="13.5" y="13.5" width="7" height="7" rx="1.8" />
      </svg>
    );
  }

  if (id === "notifications") {
    const swingDeg = (ring * 14).toFixed(2);
    const clapperShift = (ring * 1.4).toFixed(2);
    return (
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="shrink-0"
        style={{
          transformOrigin: "12px 4px",
          transform: `${iconTransform} rotate(${swingDeg}deg)`,
        }}
      >
        <path d="M6.2 15.2c1.1-1.2 1.6-2.8 1.6-5.2a4.2 4.2 0 1 1 8.4 0c0 2.4.5 4 1.6 5.2.5.5.2 1.3-.5 1.3H6.7c-.7 0-1-.8-.5-1.3Z" />
        <path
          d="M10.1 19.6a2.1 2.1 0 0 0 3.8 0"
          style={{ transform: `translateX(${clapperShift}px)` }}
        />
      </svg>
    );
  }

  const headNod = (-0.75 * weight - 0.55 * ring).toFixed(2);
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
      style={{ transform: iconTransform }}
    >
      <circle
        cx="12"
        cy="8"
        r="3.75"
        style={{ transform: `translateY(${headNod}px)` }}
      />
      <path d="M4.75 20a7.25 7.25 0 0 1 14.5 0" />
    </svg>
  );
}

function renderBadge(unreadNotifications: number, inverted: boolean) {
  if (unreadNotifications <= 0) return null;
  return (
    <span
      data-pwa-tab-badge={inverted ? undefined : ""}
      aria-hidden="true"
      className={cn(
        "absolute -end-2.5 -top-1.5 z-20 flex h-[15px] min-w-[15px] items-center justify-center rounded-full bg-danger px-1 text-[10px] font-semibold leading-none tabular-nums text-[var(--color-danger-ink)] ring-[1.5px]",
        inverted ? "ring-accent" : "ring-raised",
      )}
    >
      {unreadNotifications > 99 ? "99+" : unreadNotifications}
    </span>
  );
}

function isVisibleScrollCandidate(el: HTMLElement): boolean {
  if (el.closest("[inert], [hidden], [aria-hidden='true']")) return false;
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") return true;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const style = window.getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

/**
 * Scrolls the currently visible primary scroll container back to the top when
 * the user taps the already-active bottom navigation tab.
 */
export function scrollActivePwaTabToTop(): void {
  if (typeof document === "undefined") return;
  const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
  const selectors = ["[data-pwa-scroll-container]", "main, aside, [role='main']"] as const;
  for (const selector of selectors) {
    const candidates = document.querySelectorAll<HTMLElement>(selector);
    for (const el of candidates) {
      if (el.scrollTop > 0 && typeof el.scrollTo === "function" && isVisibleScrollCandidate(el)) {
        el.scrollTo({ top: 0, behavior });
        return;
      }
    }
  }
  const scrolling = document.scrollingElement;
  if (scrolling && scrolling.scrollTop > 0 && typeof scrolling.scrollTo === "function") {
    scrolling.scrollTo({ top: 0, behavior });
  }
}

export function PwaBottomNav({
  activeTab,
  unreadNotifications,
  onSelectTab,
  onReselectTab,
}: {
  activeTab: PwaBottomTab;
  unreadNotifications: number;
  onSelectTab: (tab: PwaBottomTab) => void;
  onReselectTab?: (tab: PwaBottomTab) => void;
}) {
  const initialIndex = tabIndexOf(activeTab);
  const motionRef = useRef<BottomNavMotionState>(createRestMotionState(TABS.length, initialIndex));
  const frameRef = useRef<BottomNavMotionFrame>(
    evaluateBottomNavMotion(motionRef.current, nowMs(), MOTION_CONFIG, true),
  );
  const rafRef = useRef<number | null>(null);
  const [frame, setFrame] = useState<BottomNavMotionFrame>(() => frameRef.current);

  const stopLoop = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const settleImmediately = useCallback(
    (targetIndex: number) => {
      stopLoop();
      const rest = createRestMotionState(TABS.length, targetIndex);
      motionRef.current = rest;
      const nextFrame = evaluateBottomNavMotion(rest, nowMs(), MOTION_CONFIG, true);
      frameRef.current = nextFrame;
      setFrame(nextFrame);
    },
    [stopLoop],
  );

  const startTransitionTo = useCallback(
    (targetIndex: number) => {
      const reduced = prefersReducedMotion() || (typeof document !== "undefined" && document.visibilityState === "hidden");
      if (reduced) {
        settleImmediately(targetIndex);
        return;
      }
      const startedAt = nowMs();
      const nextState = startMotionTransition(frameRef.current, targetIndex, startedAt, false, TABS.length);
      motionRef.current = nextState;
      const initialFrame = evaluateBottomNavMotion(nextState, startedAt, MOTION_CONFIG, false);
      frameRef.current = initialFrame;
      setFrame(initialFrame);

      stopLoop();
      const tick = () => {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") {
          settleImmediately(motionRef.current.toIndex);
          return;
        }
        const evaluated = evaluateBottomNavMotion(motionRef.current, nowMs(), MOTION_CONFIG, false);
        frameRef.current = evaluated;
        setFrame(evaluated);
        if (evaluated.running) {
          rafRef.current = requestAnimationFrame(tick);
        } else {
          rafRef.current = null;
          motionRef.current = createRestMotionState(TABS.length, motionRef.current.toIndex);
        }
      };
      if (initialFrame.running) {
        rafRef.current = requestAnimationFrame(tick);
      }
    },
    [settleImmediately, stopLoop],
  );

  useEffect(() => {
    const targetIndex = tabIndexOf(activeTab);
    if (motionRef.current.toIndex === targetIndex) return;
    startTransitionTo(targetIndex);
  }, [activeTab, startTransitionTo]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden" && rafRef.current !== null) {
        settleImmediately(motionRef.current.toIndex);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      stopLoop();
    };
  }, [settleImmediately, stopLoop]);

  const handleTabClick = (id: PwaBottomTab) => {
    if (id === activeTab) {
      if (onReselectTab) onReselectTab(id);
      else scrollActivePwaTabToTop();
      return;
    }
    onSelectTab(id);
  };

  const pill = frame.pill;
  const pillTrackRef = useRef<HTMLDivElement | null>(null);
  const [trackWidth, setTrackWidth] = useState(0);

  useEffect(() => {
    const el = pillTrackRef.current;
    if (!el) return;
    const measure = () => setTrackWidth(el.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  const renderInvertedSlot = (tab: NavTabItem, index: number) => {
    const weight = frame.weights[index] ?? 0;
    const isTarget = index === motionRef.current.toIndex;
    const text = tab.label();
    const showBadge = tab.id === "notifications" && unreadNotifications > 0;
    const labelOpacity = smoothstep(0.45, 0.92, weight);
    const showLabel = weight > 0.35;
    const slot = frame.slots[index]!;

    return (
      <span
        key={tab.id}
        className="pointer-events-none absolute inset-y-0 left-0 flex items-center justify-center gap-2 overflow-hidden px-2.5 font-medium text-[var(--color-accent-ink)]"
        style={
          trackWidth > 0
            ? {
                width: `${(slot.width * trackWidth).toFixed(2)}px`,
                transform: `translate3d(${(slot.left * trackWidth).toFixed(2)}px, 0, 0)`,
              }
            : {
                left: `${(slot.left * 100).toFixed(3)}%`,
                width: `${(slot.width * 100).toFixed(3)}%`,
              }
        }
      >
        <span className="relative flex size-5 shrink-0 items-center justify-center">
          <NavGlyph
            id={tab.id}
            weight={weight}
            hit={isTarget ? frame.hit : 0}
            ring={isTarget ? frame.ring : 0}
          />
          {showBadge && renderBadge(unreadNotifications, true)}
        </span>
        {showLabel && (
          <span
            className="truncate whitespace-nowrap text-[12px] leading-none tracking-[-0.01em]"
            style={{
              opacity: labelOpacity,
              transform: `translate3d(${((1 - labelOpacity) * 4).toFixed(2)}px, 0, 0)`,
            }}
          >
            {text}
          </span>
        )}
      </span>
    );
  };

  const trackLayoutStyle = {
    gridTemplateColumns: frame.slots.map((slot) => `${(slot.width * 100).toFixed(3)}%`).join(" "),
  };

  const pillClip = pillClipPath(
    {
      left: pill.left,
      right: pill.right,
    },
    9999,
  );
  const pillOriginPct = `${(((pill.left + pill.right) / 2) * 100).toFixed(2)}% 50%`;

  return (
    <nav
      aria-label={t("pwa.nav.aria")}
      data-pwa-bottom-nav=""
      data-pwa-nav-style="expanding-pill-label"
      className="relative z-30 shrink-0 border-t border-hairline/70 bg-app/95 touch-pan-y px-2 pt-1.5 pb-[max(12px,var(--omb-safe-bottom,env(safe-area-inset-bottom,0px)))]"
    >
      <div
        ref={pillTrackRef}
        className="relative mx-auto h-12 max-w-md rounded-full bg-raised/75 ring-1 ring-hairline/60"
      >
        <div className="relative z-10 grid h-full w-full items-stretch" style={trackLayoutStyle}>
          {TABS.map((tab, index) => {
            const active = activeTab === tab.id;
            const text = tab.label();
            const showBadge = tab.id === "notifications" && unreadNotifications > 0;
            const ariaLabel = showBadge
              ? t("notifications.railUnread", { count: unreadNotifications })
              : text;
            const weight = frame.weights[index] ?? 0;
            const isTarget = index === motionRef.current.toIndex;
            const labelOpacity = smoothstep(0.45, 0.92, weight);
            const showLabel = weight > 0.35;
            return (
              <button
                key={tab.id}
                type="button"
                data-pwa-tab={tab.id}
                aria-current={active ? "page" : undefined}
                aria-label={ariaLabel}
                title={ariaLabel}
                onPointerDown={tab.id === "mini-apps" ? () => { void PwaMiniAppsView.preload().catch(() => {}); } : undefined}
                onTouchStart={tab.id === "mini-apps" ? () => { void PwaMiniAppsView.preload().catch(() => {}); } : undefined}
                onClick={() => handleTabClick(tab.id)}
                className="relative flex min-h-12 min-w-12 cursor-pointer items-center justify-center gap-2 overflow-hidden rounded-full bg-transparent px-2.5 text-ink-secondary touch-pan-y focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
              >
                <span className="relative flex size-5 shrink-0 items-center justify-center">
                  <NavGlyph
                    id={tab.id}
                    weight={weight}
                    hit={isTarget ? frame.hit : 0}
                    ring={isTarget ? frame.ring : 0}
                  />
                  {showBadge && renderBadge(unreadNotifications, false)}
                </span>
                {showLabel && (
                  <span
                    aria-hidden="true"
                    data-pwa-tab-label={tab.id}
                    className="truncate whitespace-nowrap text-[12px] leading-none tracking-[-0.01em]"
                    style={{
                      opacity: labelOpacity,
                      transform: `translate3d(${((1 - labelOpacity) * 4).toFixed(2)}px, 0, 0)`,
                    }}
                  >
                    {text}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Same-path clipped opaque accent pill + inverted foreground layer */}
        <div
          aria-hidden="true"
          data-pwa-nav-pill=""
          data-pwa-nav-inverted-layer=""
          className="pointer-events-none absolute inset-x-0 inset-y-1 z-20 bg-accent text-[var(--color-accent-ink)] will-change-transform"
          style={{
            clipPath: pillClip,
            transformOrigin: pillOriginPct,
            transform: `scale3d(${pill.scaleX.toFixed(4)}, ${pill.scaleY.toFixed(4)}, 1)`,
          }}
        >
          {TABS.map((tab, index) => renderInvertedSlot(tab, index))}
        </div>
      </div>
    </nav>
  );
}
