import type { ReactNode } from "react";
import { ArrowUpRight, Search, X } from "lucide-react";
import { t } from "@/lib/i18n";
import { productName } from "@/lib/brand";
import { HELP_CENTER_URL } from "@/lib/app-links";
import { imeComposing } from "@/lib/send-key";
import { SettingsTag } from "../SettingsPrimitives";
import { keySection, type KeyEntry } from "../keys/key-catalog";
import type { SettingsPlace } from "./settings-context";
import { pageById, type SearchHit, type SettingsContext, type SettingsOwner, type SettingsPageId } from "./settings-index";

export function ownerLabel(owner: SettingsOwner, place: SettingsPlace, desktop: boolean, advanced = false): string {
  if (owner === "place") return place.name;
  if (owner === "account") return t("settings.page.account");
  if (desktop) return t("settings.page.app");
  return advanced ? t("settings.page.app") : t("settings.section.general");
}

export function SettingsSearchField({ query, onQuery, onClose, onFirst }: {
  query: string; onQuery: (query: string) => void; onClose: () => void; onFirst: () => void;
}) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 rounded-lg border-[0.5px] border-(--settings-edge) px-2 focus-within:border-ink/25">
      <Search size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
      <input
        data-settings-search
        value={query}
        onChange={(event) => onQuery(event.target.value)}
        onKeyDown={(event) => {
          if (imeComposing(event.nativeEvent)) return;
          if (event.key === "ArrowDown") { event.preventDefault(); onFirst(); return; }
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          if (query) onQuery("");
          else onClose();
        }}
        placeholder={t("settings.searchAria")}
        aria-label={t("settings.searchAria")}
        className="h-full w-full min-w-0 text-ellipsis bg-transparent text-[13px] leading-5 text-ink outline-none placeholder:text-ink-tertiary"
      />
      {query ? (
        <button type="button" aria-label={t("settings.search.clear")} onClick={() => onQuery("")} className="flex size-4 shrink-0 cursor-pointer items-center justify-center text-ink-tertiary hover:text-ink">
          <X size={12} aria-hidden="true" />
        </button>
      ) : (
        <kbd aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center rounded-[4px] border-[0.5px] border-(--settings-edge) font-sans text-[11px] font-medium leading-4 text-ink-tertiary">/</kbd>
      )}
    </div>
  );
}

export function SettingsSearchResults({ ctx, place, hits, keyHits, onKey, query, onHit }: {
  ctx: SettingsContext; place: SettingsPlace; hits: SearchHit[]; keyHits: KeyEntry[]; onKey: (entry: KeyEntry) => void; query: string; onHit: (hit: SearchHit) => void;
}) {
  const here = hits.filter((hit) => !hit.elsewhere).slice(0, 8);
  const elsewhere = hits.filter((hit) => hit.elsewhere).slice(0, 8);
  if (here.length === 0 && elsewhere.length === 0 && keyHits.length === 0) {
    return (
      <div data-settings-no-match="" className="flex flex-col items-center gap-1 px-2 py-6 text-center">
        <p className="text-[13px] leading-[18px] text-ink-secondary">{t("settings.noMatch", { query: query.trim() })}</p>
        <a href={HELP_CENTER_URL} target="_blank" rel="noreferrer" className="text-[12px] leading-4 text-accent-text hover:underline">{t("settings.search.helpCenter")}</a>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-0.5" data-settings-results="">
      {here.map((hit) => <HitRow key={`h:${hit.entry.id}`} ctx={ctx} place={place} hit={hit} query={query} onHit={onHit} />)}
      {keyHits.map((entry) => (
        <button key={`k:${entry.id}`} type="button" data-settings-key-result={entry.id} onClick={() => onKey(entry)}
          className="flex w-full cursor-pointer flex-col rounded-lg px-2 py-1.5 text-left hover:bg-menu-hover focus-visible:bg-menu-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus">
          <span className="truncate text-[13px] leading-5 text-ink">{highlight(t(entry.labelKey), query)}</span>
          <span className="truncate text-[12px] leading-4 text-ink-secondary">{[place.name, t("settings.group.ai"), t(keySection(entry).titleKey)].join(" › ")}</span>
        </button>
      ))}
      {elsewhere.length > 0 && (
        <>
          <div className="px-2 pb-1 pt-3 text-[12px] leading-4 text-ink-secondary">{t("settings.search.otherPlaces")}</div>
          {elsewhere.map((hit) => <HitRow key={`e:${hit.entry.id}`} ctx={ctx} place={place} hit={hit} query={query} onHit={onHit} />)}
        </>
      )}
    </div>
  );
}

function highlight(label: string, query: string): ReactNode {
  const at = label.toLocaleLowerCase().indexOf(query.trim().toLocaleLowerCase());
  if (at < 0 || !query.trim()) return label;
  const end = at + query.trim().length;
  return <>{label.slice(0, at)}<span className="font-medium">{label.slice(at, end)}</span>{label.slice(end)}</>;
}

export function hitLabel(hit: SearchHit, place: SettingsPlace, desktop: boolean, advanced = false): string {
  if (hit.entry.id === "page:overview") return place.name;
  if (hit.entry.id === "page:account") return t("settings.page.account");
  if (hit.entry.id === "page:app") return ownerLabel("app", place, desktop, advanced);
  return t(hit.entry.labelKey, { app: productName(), helper: "" });
}

function HitRow({ ctx, place, hit, query, onHit }: { ctx: SettingsContext; place: SettingsPlace; hit: SearchHit; query: string; onHit: (hit: SearchHit) => void }) {
  const entry = hit.entry;
  const label = hitLabel(hit, place, ctx.desktop, ctx.advanced);
  const where = searchWhere(hit, place, ctx);
  const full = searchLocation(hit, place, ctx);
  const Icon = entry.jump ? null : pageById(entry.page).icon;
  const tag = hit.advanced && !ctx.advanced;
  // The title gets the whole width (up to two lines); the second line is "owner › page", where the owner gives way
  // first so the page name always shows, and the Advanced tag follows it. The full path is the row's tooltip.
  return (
    <button type="button" data-settings-hit={entry.id} onClick={() => onHit(hit)} title={full ? `${label} · ${full}` : label}
      className="flex w-full cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-menu-hover focus-visible:bg-menu-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus">
      <span className="flex h-5 w-6 shrink-0 items-center justify-center text-ink-secondary">{Icon && <Icon size={16} strokeWidth={1.75} aria-hidden="true" />}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span data-settings-hit-title="" className="line-clamp-2 text-[13px] leading-5 text-ink [overflow-wrap:anywhere]">{highlight(label, query)}</span>
        {(where || tag) && (
          <span data-settings-hit-location="" className="flex min-w-0 items-center gap-1.5 text-[12px] leading-4 text-ink-secondary">
            {where && (
              <span className="flex min-w-0 flex-[0_1_auto] overflow-hidden whitespace-nowrap">
                {/* The owner gives way a hundred times faster than the page, so the page name stays whole. */}
                <span className="min-w-[1.5em] shrink-[100] overflow-hidden text-ellipsis">{where.owner}</span>
                {where.page && <span className="min-w-0 shrink overflow-hidden text-ellipsis">{` › ${where.page}`}</span>}
              </span>
            )}
            {tag && <span className="flex flex-none"><SettingsTag>{t("settings.simple.advanced")}</SettingsTag></span>}
          </span>
        )}
      </span>
      {entry.jump && <ArrowUpRight size={12} aria-hidden="true" className="mt-1 shrink-0 text-ink-tertiary" />}
    </button>
  );
}

const PAGE_OWNER: Record<SettingsPageId, SettingsOwner> = {
  overview: "place", phone: "place", ai: "place", bots: "place", desktops: "place", vault: "place", usage: "place", transfer: "place", data: "place",
  people: "place", installations: "place", account: "account", plan: "account", app: "app", general: "app", appearance: "app",
};

const PAGE_KEY: Partial<Record<SettingsPageId, Parameters<typeof t>[0]>> = {
  phone: "settings.section.phoneDevices", ai: "settings.group.ai", bots: "settings.page.bots", desktops: "settings.page.desktops",
  vault: "settings.section.vault", usage: "settings.page.spending", transfer: "settings.page.importExport", data: "settings.page.data", people: "settings.section.people",
  installations: "settings.section.workspaces", plan: "settings.page.plan", general: "settings.section.general", appearance: "settings.section.appearance",
};

/** A result's second line: its owner and its page ("This computer › Phone & devices"), or what a jump opens. */
export function searchWhere(hit: SearchHit, place: SettingsPlace, ctx: SettingsContext): { owner: string; page?: string } | null {
  const entry = hit.entry;
  if (entry.jump) return { owner: searchLocation(hit, place, ctx) };
  if (entry.id.startsWith("page:") && (entry.page === "overview" || entry.page === "account" || entry.page === "app")) return null;
  const owner = PAGE_OWNER[entry.page];
  const ownerName = hit.elsewhere ? t("rail.thisComputer") : owner === "place" ? place.name : ownerLabel(owner, place, ctx.desktop, ctx.advanced);
  const pageKey = PAGE_KEY[entry.page];
  return { owner: ownerName, ...(pageKey && !entry.id.startsWith("page:") ? { page: t(pageKey) } : {}) };
}

/** The full path, owner first ("This computer › Phone & devices › How your phone reaches this computer"): the tooltip. */
export function searchLocation(hit: SearchHit, place: SettingsPlace, ctx: SettingsContext): string {
  const entry = hit.entry;
  if (entry.jump === "apps") return t("settings.search.opensApps");
  if (entry.jump === "bot") return t("settings.search.onEachBot");
  if (entry.jump === "automations") return t("settings.search.opensAutomations");
  if (entry.jump === "shortcuts") return t("settings.search.opensShortcuts");
  const owner = PAGE_OWNER[entry.page];
  // Every location starts with its owner (the place, Your account, This app), so the path reads the same everywhere.
  const ownerName = hit.elsewhere ? t("rail.thisComputer") : owner === "place" ? place.name : ownerLabel(owner, place, ctx.desktop, ctx.advanced);
  const pageKey = PAGE_KEY[entry.page];
  const parts: string[] = [ownerName];
  if (pageKey && !entry.id.startsWith("page:")) parts.push(t(pageKey));
  const label = hitLabel(hit, place, ctx.desktop, ctx.advanced);
  if (entry.sectionKey && t(entry.sectionKey) !== label) parts.push(t(entry.sectionKey));
  if (entry.id.startsWith("page:") && (entry.page === "overview" || entry.page === "account" || entry.page === "app")) return "";
  return parts.join(" › ");
}
