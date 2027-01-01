import { ListFilter, X } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

import { SidebarSectionHeader } from "./SidebarSectionHeader";
import type { UnreadFilterRow } from "./unread-notice";

/** Compact single-row Unread filter toggle placed beside Everyone in the mobile home top bar. */
export function SidebarUnreadFilterPill({ count, open, onToggle }: { count: number; open: boolean; onToggle: () => void }) {
  const quiet = count === 0 && !open;
  const label = open ? t("sidebar.unreadFilter.close") : count > 0 ? t("sidebar.unreadFilter.count", { count }) : t("sidebar.unreadFilter.label");
  return (
    <button
      type="button"
      data-sidebar-unread-filter={count}
      aria-pressed={open}
      aria-label={label}
      title={label}
      onClick={onToggle}
      className={cn(
        "inline-flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-[13px] font-medium leading-5 transition-[transform,background-color,color] duration-100 motion-reduce:transition-none active:scale-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
        open
          ? "bg-accent/14 text-accent-text hover:bg-accent/18"
          : count > 0
            ? "bg-ink/[0.05] text-ink hover:bg-raised/80"
            : "bg-transparent text-ink-tertiary hover:bg-raised/60 hover:text-ink-secondary",
      )}
    >
      <ListFilter size={14} aria-hidden="true" className={cn("shrink-0", open ? "text-accent-text" : quiet ? "text-ink-tertiary" : "text-ink-secondary")} />
      <span>{t("sidebar.unreadFilter.label")}</span>
      {(count > 0 || open) && (
        <span
          data-sidebar-unread-count=""
          className={cn(
            "inline-flex min-w-[18px] items-center justify-center rounded-full px-1.5 text-[11px] font-semibold leading-4 tabular-nums",
            open ? "bg-accent/20 text-accent-text" : "bg-ink/[0.08] text-ink-secondary",
          )}
        >
          {count}
        </span>
      )}
      {open && <X size={13} aria-hidden="true" className="shrink-0 text-accent-text/80" />}
    </button>
  );
}

/** The row under the pinned bots that opens the Unread filter, shaped like the Inbox row, with the bots it would list
 * as its count. It stays quiet with nothing to read. `inList`: it sits in the scrolling list, under a Pinned section. */
export function SidebarUnreadFilterRow({ count, open, large, inList, onToggle }: { count: number; open: boolean; large: boolean; inList: boolean; onToggle: () => void }) {
  const quiet = count === 0 && !open;
  const label = open ? t("sidebar.unreadFilter.close") : count > 0 ? t("sidebar.unreadFilter.count", { count }) : t("sidebar.unreadFilter.label");
  return (
    <div className={inList ? "pt-1" : "px-3 pb-1"}>
      <button type="button" data-sidebar-unread-filter={count} aria-pressed={open} aria-label={label} title={label} onClick={onToggle}
        className={cn("flex w-full min-w-0 items-center gap-2.5 rounded-xl px-2 py-1.5 text-start outline-none transition-colors duration-[120ms] hover:bg-ink/[0.06] focus-visible:ring-2 focus-visible:ring-focus motion-reduce:transition-none",
          open && "bg-raised hover:bg-raised-hover")}>
        <span className={cn("grid shrink-0 place-items-center rounded-full", open ? "bg-ink/[0.16] text-ink" : "bg-raised", quiet ? "text-ink-tertiary" : "text-ink-secondary", large ? "size-9" : "size-8")}>
          <ListFilter size={16} aria-hidden="true" />
        </span>
        <span className={cn("min-w-0 flex-1 truncate text-[14px] font-medium leading-5", quiet ? "text-ink-tertiary" : "text-ink")}>{t("sidebar.unreadFilter.label")}</span>
        {open ? <X size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
          : null}
      </button>
    </div>
  );
}

/** What the sidebar lists while the Unread filter is open: its bots, then its rooms, each under a title when it has any,
 * or one line once everything is read. `line`: the titles take the Simple section line. */
export function SidebarUnreadFilterList({ rows, line, item }: { rows: readonly UnreadFilterRow[]; line: boolean; item: (row: UnreadFilterRow) => ReactNode }) {
  if (rows.length === 0) return <div className="px-3 py-6 text-center text-[13px] leading-[18px] text-ink-secondary">{t("sidebar.unreadFilter.empty")}</div>;
  const bots = rows.filter((row) => row.bot || row.placed), rooms = rows.filter((row) => row.group);
  return (
    <>
      {[[t("sidebar.unreadFilter.bots"), bots] as const, [t("sidebar.unreadFilter.rooms"), rooms] as const].map(([name, part]) => part.length > 0 && (
        <div key={name} data-unread-filter-block={name} className="flex flex-col gap-0.5">
          <SidebarSectionHeader name={name} line={line} collapsed={false} reorderable={false} dragging={false} />
          {part.map(item)}
        </div>
      ))}
    </>
  );
}
