import { Inbox } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { closeInbox, openInbox, useInboxPanel, useInboxSupport, useInboxView } from "@/state/inbox";
import { useTeamPeople } from "@/state/team-people";
import { PHONE_TOP_BUTTON, SIMPLE_CORNER_BUTTON } from "./SidebarSimpleTop";
import { inboxFixes, waitingCount } from "./inbox/inbox-view";

export function SidebarInboxMenuItem({ className, onOpened }: { className: string; onOpened: () => void }) {
  return <button role="menuitem" className={className} onClick={() => { onOpened(); openInbox(); }}>
    <Inbox size={16} className="text-ink-secondary" />{t("inbox.panel.title")}
  </button>;
}

export function SidebarInboxRow({ corner = false, icons, large, running, hideEmpty = false, compactIcon = false, onOpened }: {
  /** A button in the top corner of Simple's sidebar in a framed window, beside Search and New, in place of the row. */
  corner?: boolean;
  icons: boolean;
  /** Simple's row, sized as its bots' rows are. */
  large: boolean;
  running: boolean;
  hideEmpty?: boolean;
  compactIcon?: boolean;
  onOpened?: () => void;
}) {
  const support = useInboxSupport();
  const view = useInboxView();
  const team = useTeamPeople();
  const { open } = useInboxPanel();
  if (support === "no") return null;
  const needsYouCount = (view?.rows ?? []).filter((row) => row.tab === "needs-you").length + inboxFixes(team?.needsYou, view).length;
  const hasUnreadInfo = (view?.rows ?? []).some((row) => row.tab === "info" && row.unread);
  const count = corner ? needsYouCount : waitingCount(view) + inboxFixes(team?.needsYou, view).length;
  const activity = corner && count === 0 && hasUnreadInfo;
  if (hideEmpty && count === 0 && !running && !activity) return null;
  const shown = count > 9 ? "9+" : String(count);
  const label = count > 0 ? t("inbox.row.count", { count }) : t("inbox.panel.title");
  const toggle = () => {
    if (open) closeInbox();
    else { openInbox(); onOpened?.(); }
  };
  const dot = running
    ? <span data-inbox-running="" aria-hidden="true" className={cn("absolute -bottom-0.5 -end-0.5 rounded-full border-2 bg-success", compactIcon ? "size-2.5 border-app" : icons ? "size-3 border-panel" : "size-2.5 border-panel")} />
    : activity
      ? <span aria-hidden="true" className="absolute -bottom-0.5 -end-0.5 size-2.5 rounded-full border-2 border-panel bg-accent" />
      : null;
  if (compactIcon) {
    return (
      <button type="button" data-sidebar-inbox={count} aria-label={label} title={label} aria-pressed={open} onClick={toggle}
        className={cn("relative", PHONE_TOP_BUTTON, open && "bg-raised")}>
        <Inbox size={18} strokeWidth={1.75} aria-hidden="true" />
        {count > 0 && <span aria-hidden="true" data-inbox-count className="absolute -end-1 -top-1 flex min-w-4 items-center justify-center rounded-full bg-warning px-1 text-[11px] font-semibold leading-4 tabular-nums text-panel ring-2 ring-app">{shown}</span>}
        {dot}
      </button>
    );
  }
  if (icons || corner) {
    return (
      <button type="button" data-sidebar-inbox={count} {...(activity ? { "data-inbox-activity": "" } : {})} aria-label={label} title={label} aria-pressed={open} onClick={toggle}
        className={corner ? cn(SIMPLE_CORNER_BUTTON, "relative", open && "bg-ink/[0.06] text-ink") : cn("relative mx-auto mb-1 flex size-[46px] shrink-0 items-center justify-center rounded-xl text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus", open && "bg-raised text-ink")}>
        <Inbox size={corner ? 18 : 20} strokeWidth={1.5} aria-hidden="true" />
        {count > 0 && <span aria-hidden="true" data-inbox-count className="absolute -end-0.5 -top-0.5 flex min-w-4 items-center justify-center rounded-full bg-warning px-0.5 text-[11px] font-semibold leading-4 text-panel">{shown}</span>}
        {dot}
      </button>
    );
  }
  return (
    <div className="px-3 pb-1">
      <button type="button" data-sidebar-inbox={count} aria-label={label} title={label} aria-pressed={open} onClick={toggle}
        className={cn("flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-start outline-none hover:bg-raised/60 focus-visible:ring-2 focus-visible:ring-focus")}>
        <span className={cn("relative grid shrink-0 place-items-center rounded-full", open ? "bg-ink/[0.16] text-ink" : "bg-raised text-ink-secondary", large ? "size-9" : "size-8")}>
          <Inbox size={large ? 18 : 16} strokeWidth={1.75} aria-hidden="true" />
          {dot}
        </span>
        <span className={cn("min-w-0 flex-1 truncate text-ink", large ? "text-[14px] font-medium leading-5" : "text-[15px] font-semibold leading-5")}>{t("inbox.panel.title")}</span>
        {count > 0 && <span aria-hidden="true" data-inbox-count className="shrink-0 rounded-full bg-warning px-1.5 text-[11px] font-semibold tabular-nums text-panel">{shown}</span>}
      </button>
    </div>
  );
}

export function SidebarInboxButton({ running }: { className: string; iconSize: number; running: boolean }) {
  return <SidebarInboxRow corner icons={false} large={false} running={running} />;
}
