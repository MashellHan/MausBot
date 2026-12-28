import { useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { ChevronRight, Laptop, SlidersHorizontal, UserRound, type LucideIcon } from "lucide-react";
import { cloudColor } from "@/lib/cloud-look";
import { placeInitials } from "@/lib/places";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useStore } from "@/state/store";
import { InitialsAvatar } from "../Avatar";
import { PlaceMark } from "../PlaceMark";
import { profileInitials } from "@/lib/profile-name";
import { accountLine, useAccountSummary, useYou } from "./account-summary";
import { usePhonePlaceState } from "./phone-status";
import type { SettingsPlace } from "./settings-context";
import { OWNERS, type SearchHit, type SettingsContext, type SettingsOwner, type SettingsPage, type SettingsPageId } from "./settings-index";
import { useUpdaterState } from "@/lib/updater";
import type { KeyEntry } from "../keys/key-catalog";
import { desktopAppVersion } from "@/lib/app-links";
import { SettingsSearchField, SettingsSearchResults, ownerLabel } from "./SettingsNavSearch";
import { preloadSettingsPage } from "./pages/SettingsPageBody";

export { SettingsSearchField, hitLabel, ownerLabel, searchLocation, searchWhere } from "./SettingsNavSearch";

export const NAV_ITEM = "relative flex h-8 w-full shrink-0 cursor-pointer items-center gap-2 rounded-lg px-[9px] py-[7px] text-left text-[13px] leading-5 text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus";

/** A place's badge as its rail circle draws it; with no colour of its own (This computer, or a Cloud in a browser) it is a
 * quiet filled tile with an edge, so it never vanishes on the sheet. */
export function PlaceBadge({ place, size, icon = false }: { place: Pick<SettingsPlace, "kind" | "name" | "color"> & { named?: boolean }; size: number; icon?: boolean }) {
  if (cloudColor(place.color)) {
    return <PlaceMark place={{ kind: place.kind === "server" ? "cloud" : place.kind, name: place.name, color: place.color, ...(place.named ? { named: true as const } : {}) }} size={size} />;
  }
  const glyph = size <= 14 ? 10 : size <= 20 ? 12 : 14;
  return (
    <span aria-hidden="true" data-place-badge={place.kind}
      className="grid shrink-0 place-items-center bg-ink/[0.06] font-semibold leading-none text-ink-secondary shadow-[inset_0_0_0_0.5px_var(--settings-edge)]"
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.3), fontSize: Math.max(7, Math.round(size * 0.4)) }}>
      {icon || (place.kind === "computer" && !place.named) ? <Laptop size={glyph} strokeWidth={1.75} /> : placeInitials(place.name)}
    </span>
  );
}

export function AppIcon({ size }: { size: number }) {
  // A 0.5 px edge keeps the tile's shape on a dark sheet, where its own black would melt into Midnight's.
  return (
    <span className="relative shrink-0" style={{ width: size, height: size }}>
      <img src="/app-icon-tile-128.png" alt="" width={size} height={size} className="rounded-[6px]" style={{ width: size, height: size }} />
      <span aria-hidden="true" className="absolute inset-0 rounded-[6px] shadow-[inset_0_0_0_0.5px_var(--settings-edge)]" />
    </span>
  );
}

export function YouAvatar({ size }: { size: number }) {
  const { profile } = useYou();
  const { email } = useAccountSummary();
  const initials = profileInitials(profile?.name?.trim() || profile?.email?.trim() ? profile : { email: email ?? undefined });
  const fallback = initials === "?"
    ? <UserRound size={Math.round(size * 0.62)} strokeWidth={1.75} aria-hidden="true" className="text-ink-secondary" />
    : undefined;
  if (!profile?.avatarUrl && fallback) {
    return (
      <span
        aria-hidden="true"
        data-you-avatar-fallback=""
        className="flex shrink-0 items-center justify-center rounded-full bg-ink/[0.08]"
        style={{ width: size, height: size }}
      >
        {fallback}
      </span>
    );
  }
  return <InitialsAvatar initials={initials} avatarUrl={profile?.avatarUrl} size={size} fallback={fallback} fontSize={Math.round(size * 0.42)} className="bg-ink/[0.08]" />;
}

/** The place's one status line under its name: bots on This computer, power on a Cloud. */
export function usePlaceSubLine(place: SettingsPlace): string {
  const { state } = useStore();
  const update = useUpdaterState();
  if (update?.status === "downloaded" && place.kind === "computer") return t("sidebar.update.readyShort");
  if (place.kind === "computer") {
    const count = state.bots.length;
    return count === 0 ? t("settings.place.botsNone") : count === 1 ? t("settings.place.botsOne") : t("settings.place.botsMany", { count });
  }
  return place.kind === "server" ? t("settings.place.running") : t("settings.place.alwaysOn");
}

export function useAppSubLine(desktop: boolean): string {
  const update = useUpdaterState();
  if (!desktop) return "";
  if (update?.status === "downloaded") return t("settings.app.updateReadyLine", { version: desktopAppVersion() });
  if (update?.manualReleaseUrl) return t("settings.app.manualLine", { version: desktopAppVersion() });
  return t("settings.app.upToDateLine", { version: desktopAppVersion() });
}

export function pageLabel(page: SettingsPage, place: SettingsPlace, desktop: boolean, advanced = false): string {
  if (page.id === "overview") return place.name;
  if (page.id === "account" || page.id === "app") return ownerLabel(page.owner, place, desktop, advanced);
  return t(page.labelKey);
}

function IdentityRow({ page, current, badge, name, line, onOpen, narrow }: {
  page: SettingsPageId; current: boolean; badge: ReactNode; name: string; line: string; onOpen: () => void; narrow: boolean;
}) {
  return (
    <button type="button" data-settings-page={page} data-settings-section={page} data-settings-identity="" aria-current={current ? "page" : undefined} onClick={onOpen}
      onMouseEnter={() => void preloadSettingsPage(page)} onFocus={() => void preloadSettingsPage(page)}
      className={cn("flex w-full shrink-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-left", narrow ? "h-12" : "h-11", "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus",
        current ? "bg-menu-active" : "hover:bg-menu-hover")}>
      <span className="flex size-6 shrink-0 items-center justify-center overflow-hidden rounded-[6px]">{badge}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn("truncate font-medium text-ink", narrow ? "text-[14px] leading-5" : "text-[13px] leading-4")}>{name}</span>
        {line && <span className="truncate text-[12px] leading-4 text-ink-secondary">{line}</span>}
      </span>
      {narrow && <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:-scale-x-100" />}
    </button>
  );
}

function PageItem({ page, label, icon: Icon, current, dot, narrow, onOpen }: {
  page: SettingsPageId; label: string; icon?: LucideIcon; current: boolean; dot?: "success" | "warning" | null; narrow: boolean; onOpen: () => void;
}) {
  return (
    <button type="button" data-settings-page={page} data-settings-section={page} aria-current={current ? "page" : undefined} onClick={onOpen}
      onMouseEnter={() => void preloadSettingsPage(page)} onFocus={() => void preloadSettingsPage(page)}
      className={cn(
        NAV_ITEM,
        narrow && "h-11 text-[14px] font-medium",
        current ? "bg-menu-active font-medium" : "hover:bg-menu-hover",
      )}>
      <span className="flex size-6 shrink-0 items-center justify-center">{Icon && <Icon size={16} strokeWidth={1.75} aria-hidden="true" className={current ? "text-ink" : "text-ink-secondary"} />}</span>
      {narrow ? (
        <span className="min-w-0 flex-1 truncate">{label}</span>
      ) : (
        <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] overflow-hidden" title={label}>
          <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap [grid-area:1/1]">{label}</span>
          <span aria-hidden="true" className="invisible h-0 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-medium [grid-area:1/1]">{label}</span>
        </span>
      )}
      {dot && <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", dot === "success" ? "bg-success" : "bg-warning")} />}
      {narrow && <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:-scale-x-100" />}
    </button>
  );
}

export interface NavProps {
  ctx: SettingsContext;
  place: SettingsPlace;
  pages: SettingsPage[];
  current: SettingsPageId | null;
  query: string;
  hits: SearchHit[];
  onQuery: (query: string) => void;
  onOpen: (page: SettingsPageId) => void;
  onHit: (hit: SearchHit) => void;
  /** keys from the key catalog, opened at their own field */
  keyHits: KeyEntry[];
  onKey: (entry: KeyEntry) => void;
  onClose: () => void;
  narrow: boolean;
}

function moveFocus(event: ReactKeyboardEvent<HTMLElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>("button[data-settings-page], button[data-settings-hit]")];
  const at = items.indexOf(document.activeElement as HTMLElement);
  if (at < 0 && event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : event.key === "ArrowDown" ? Math.min(items.length - 1, at + 1) : Math.max(0, at - 1);
  items[next]?.focus();
}

export function SettingsNav({ ctx, place, pages, current, query, hits, keyHits, onKey, onQuery, onOpen, onHit, onClose, narrow }: NavProps) {
  const summary = useAccountSummary();
  const { profile } = useYou();
  // Until main shares the account with a Cloud's page, its email is the one the place knows you by.
  const account = { ...summary, email: summary.email ?? (summary.plan ? profile?.email ?? null : null) };
  const placeLine = usePlaceSubLine(place);
  const appLine = useAppSubLine(ctx.desktop);
  const phone = usePhonePlaceState(!ctx.client);
  const listRef = useRef<HTMLDivElement>(null);
  const openSource = ctx.desktop && !window.ogb?.cloudAccount && !window.ogb?.cloudPlan;
  const lines: Record<SettingsOwner, { badge: ReactNode; name: string; line: string; page: SettingsPageId }> = {
    place: { badge: <PlaceBadge place={place} size={20} icon={ctx.client} />, name: place.name, line: placeLine, page: "overview" },
    account: { badge: <YouAvatar size={20} />, name: t("settings.page.account"), line: accountLine(account, { browser: !ctx.desktop, place: place.name, openSource }), page: "account" },
    app: { badge: <AppIcon size={20} />, name: ownerLabel("app", place, ctx.desktop, ctx.advanced), line: appLine, page: "app" },
  };
  const dot = (page: SettingsPageId) => page === "phone" && phone.kind === "paired" && phone.connected ? "success" as const
    : page === "phone" && phone.kind === "attention" ? "warning" as const : null;
  const searching = query.trim() !== "";
  return (
    <nav aria-label={t("settings.title")} className={cn("flex min-h-0 flex-col", narrow ? "flex-1" : "w-[220px] shrink-0 shadow-[inset_-0.5px_0_0_var(--settings-edge)]")}>
      <div className={cn("shrink-0", narrow ? "px-4 pb-2" : "p-3 pb-0")}>
        <SettingsSearchField query={query} onQuery={onQuery} onClose={onClose}
          onFirst={() => listRef.current?.querySelector<HTMLElement>("button[data-settings-hit], button[data-settings-page]")?.focus()} />
      </div>
      <div ref={listRef} onKeyDown={moveFocus} className={cn("settings-scroll flex min-h-0 flex-1 flex-col overflow-y-auto", narrow ? "px-2 pb-4 pt-1" : "px-3 pb-3 pt-3")}>
        {searching ? <SettingsSearchResults ctx={ctx} place={place} hits={hits} keyHits={keyHits} onKey={onKey} query={query} onHit={onHit} /> : OWNERS.map((owner, index) => {
          const group = pages.filter((page) => page.owner === owner && page.id !== lines[owner].page);
          const identity = lines[owner];
          const browserApp = owner === "app" && !ctx.desktop;
          return (
            <div key={owner} role="group" aria-label={identity.name} data-settings-group={owner} className={cn("flex flex-col gap-0.5", index > 0 && "mt-4")}>
              {browserApp ? (
                <PageItem page={identity.page} label={identity.name} icon={SlidersHorizontal} current={current === identity.page} narrow={narrow} onOpen={() => onOpen(identity.page)} />
              ) : (
                <IdentityRow page={identity.page} current={current === identity.page} badge={identity.badge} name={identity.name} line={identity.line} narrow={narrow} onOpen={() => onOpen(identity.page)} />
              )}
              {group.length > 0 && (
                <div className={cn("flex flex-col gap-0.5", !browserApp && "mt-0.5")}>
                  {group.map((page) => (
                    <PageItem key={page.id} page={page.id} label={t(page.labelKey)} icon={page.icon} current={current === page.id} dot={dot(page.id)} narrow={narrow} onOpen={() => onOpen(page.id)} />
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </nav>
  );
}
