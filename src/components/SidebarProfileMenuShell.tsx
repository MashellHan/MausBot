import { useCallback, useEffect, useRef, useState } from "react";
import { UserRound } from "lucide-react";

import { cn } from "@/lib/cn";
import { profileInitials, profileLabel } from "@/lib/profile-name";
import { profileForSession, type SessionState } from "@/lib/session";
import { readSharedSessionState } from "@/lib/shared-session";
import { useStoreSelector } from "@/state/store-select";

import { InitialsAvatar } from "./Avatar";
import type { WorkspacePlace } from "./DesktopWorkspaceSwitcher";
import { lazyScreen } from "./lazy-screen-factory";
import { useAutomationsNeedYou } from "./SidebarFooterNav";

export interface ArchivedBots {
  count: number;
  open: () => void;
}

export interface SimpleAccount {
  place: WorkspacePlace;
  owner: string | null;
  automationsNeedYou: boolean;
  archived?: ArchivedBots;
}

export function useSimpleAccount(place: WorkspacePlace, owner: string | null, archived?: ArchivedBots): SimpleAccount {
  return { place, owner, automationsNeedYou: useAutomationsNeedYou(), archived };
}

const LazySidebarProfileMenuFull = lazyScreen(
  "SidebarProfileMenu",
  async () => (await import("./SidebarProfileMenu")).SidebarProfileMenu,
);

/**
 * Light trigger shell for SidebarProfileMenu: keeps the full 40 KB account/announcements/updater
 * menu tree (and its zod announcement parser) out of the initial App chunk until the user clicks
 * or focuses the account trigger, or idle hydration finishes on desktop.
 */
export function LazySidebarProfileMenu(props: {
  iconOnly?: boolean;
  rail?: boolean;
  circle?: boolean;
  simple?: SimpleAccount;
} = {}) {
  const { iconOnly = false, rail = false, circle = false, simple: account } = props;
  const simple = account !== undefined;
  const [activated, setActivated] = useState(false);
  const autoOpenRef = useRef(false);
  const shellRef = useRef<HTMLButtonElement>(null);
  const configProfile = useStoreSelector((state) => state.config?.profile);
  const [session, setSession] = useState<SessionState | null>(null);

  useEffect(() => {
    let active = true;
    void readSharedSessionState().then((state) => {
      if (active) setSession(state);
    });
    return () => { active = false; };
  }, []);

  const activate = useCallback((openAfterLoad: boolean) => {
    autoOpenRef.current = autoOpenRef.current || openAfterLoad;
    void LazySidebarProfileMenuFull.preload().catch(() => {});
    setActivated(true);
  }, []);

  if (activated) {
    return <ActivatedProfileMenu {...props} openOnMount={autoOpenRef.current} />;
  }

  const profile = profileForSession(configProfile, session);
  const name = profileLabel(profile);
  const initials = profileInitials(profile);
  const namelessIcon = (size: number) => initials === "?"
    ? <UserRound size={size} strokeWidth={1.75} aria-hidden="true" className="text-ink-secondary" />
    : undefined;
  const needsYou = account?.automationsNeedYou === true;

  return (
    <button
      ref={shellRef}
      type="button"
      aria-label={name}
      aria-haspopup="menu"
      aria-expanded={false}
      title={iconOnly || simple ? name : undefined}
      data-tour={account?.place.switchable ? "server-switcher" : undefined}
      onPointerEnter={() => { void LazySidebarProfileMenuFull.preload().catch(() => {}); }}
      onFocus={() => { void LazySidebarProfileMenuFull.preload().catch(() => {}); }}
      onClick={() => activate(true)}
      className={cn(
        "text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
        iconOnly || simple ? cn("shrink-0", circle || simple ? "rounded-full" : "rounded-xl") : "w-full",
      )}
    >
      {simple ? (
        <span
          data-sidebar-account=""
          className="relative flex size-9 items-center justify-center rounded-full ring-2 ring-transparent transition-shadow hover:ring-ink/10"
        >
          <InitialsAvatar initials={initials} avatarUrl={profile?.avatarUrl} size={36} fallback={namelessIcon(18)} fontSize={14} className="ring-1 ring-inset ring-ink/[0.04]" />
          {needsYou && <span aria-hidden data-account-dot="danger" className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full bg-danger ring-2 ring-panel" />}
        </span>
      ) : iconOnly ? (
        <span
          className={cn(
            "relative flex items-center justify-center rounded-xl transition-colors hover:bg-raised/50",
            rail ? "size-10" : "size-[46px]",
            circle && "size-10 rounded-full border border-hairline bg-card",
          )}
        >
          <InitialsAvatar initials={initials} avatarUrl={profile?.avatarUrl} size={rail ? 30 : circle ? 26 : 28} fallback={namelessIcon(circle ? 18 : 16)} className={circle && !profile?.avatarUrl && initials === "?" ? "bg-transparent" : undefined} />
          {needsYou && <span aria-hidden data-account-dot="danger" className="absolute end-1 top-1 size-2.5 rounded-full bg-danger ring-2 ring-app" />}
        </span>
      ) : (
        <span className="flex min-h-[46px] w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors hover:bg-raised/50">
          <span className="relative flex shrink-0">
            <InitialsAvatar initials={initials} avatarUrl={profile?.avatarUrl} size={28} fallback={namelessIcon(16)} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-[14px] font-medium leading-5 text-ink">{name}</span>
          </span>
        </span>
      )}
    </button>
  );
}

function ActivatedProfileMenu({
  openOnMount,
  ...props
}: {
  iconOnly?: boolean;
  rail?: boolean;
  circle?: boolean;
  simple?: SimpleAccount;
  openOnMount: boolean;
}) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const clickedRef = useRef(false);
  useEffect(() => {
    if (!openOnMount || clickedRef.current) return;
    let alive = true;
    void LazySidebarProfileMenuFull.preload().then(() => {
      if (!alive || clickedRef.current) return;
      requestAnimationFrame(() => {
        if (!alive || clickedRef.current) return;
        const btn = hostRef.current?.querySelector<HTMLButtonElement>("button[aria-haspopup]");
        if (btn && btn.getAttribute("aria-expanded") !== "true") {
          clickedRef.current = true;
          btn.click();
        }
      });
    }).catch(() => {});
    return () => { alive = false; };
  }, [openOnMount]);
  return (
    <span ref={hostRef} className="contents">
      <LazySidebarProfileMenuFull {...props} />
    </span>
  );
}
