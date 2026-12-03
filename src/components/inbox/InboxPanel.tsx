import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Inbox, Maximize2, Minimize2, Search, X } from "lucide-react";
import type { InboxRow } from "../../../shared/inbox";
import { cn } from "@/lib/cn";
import { useAdvancedMode } from "@/lib/interface-mode";
import { t } from "@/lib/i18n";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { canMarkInboxRead, closeInbox, markAllInboxRead, readInboxLine, readInboxRow, useInboxMarkingAll, useInboxPanel, useInboxView, widenInbox } from "@/state/inbox";
import { sameJson } from "@/state/same-json";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { buildMyWorkQueue, workQueueDepartments } from "@/lib/team-work-queue";
import { attentionJumpAction, botFaces, type AttentionThread, type OpenThread } from "../SidebarBotActivity";
import { InboxActive } from "./InboxActive";
import { InboxReading } from "./InboxReading";
import { InboxRowItem } from "./InboxRow";
import { MyWorkList } from "./MyWorkList";
import { matchesSearch, nextAfter } from "./inbox-answer";
import { listedRows, waitingCount } from "./inbox-view";
import { useInboxActions } from "./use-inbox-actions";
import { INBOX_ADVANCED_DEFAULT_WIDTH, INBOX_DEFAULT_WIDTH, INBOX_WIDE_WIDTH, useSidePanelResize } from "./inbox-panel-resize";
import { roundButtonCls } from "../bot-panel/rows";

function openThreadOf(state: { activeView: string; selectedId: string; bots: readonly { id: string; threadId: string }[]; groups: readonly { id: string; threadId: string }[] }): OpenThread | undefined {
  if (state.activeView !== "chat") return undefined;
  const bot = state.bots.find((one) => one.id === state.selectedId);
  if (bot) return { kind: "bot", botId: bot.id, threadId: bot.threadId };
  const group = state.groups.find((one) => one.id === state.selectedId);
  return group ? { kind: "group", groupId: group.id, threadId: group.threadId } : undefined;
}

export function InboxPanel() {
  const view = useInboxView();
  const panel = useInboxPanel();
  const markingAll = useInboxMarkingAll();
  const phone = useMediaQuery(PHONE_LAYOUT);
  const simple = !useAdvancedMode();
  const dispatch = useStoreDispatch();
  const {
    panelWidth, panelMinWidth, panelMaxWidth, separatorRef, separatorWidth,
    onSeparatorKeyDown, onResizeStart, onResizeMove, onResizeEnd, onDoubleClick, resetToPreset,
  } = useSidePanelResize({
    defaultWidth: simple ? INBOX_DEFAULT_WIDTH : INBOX_ADVANCED_DEFAULT_WIDTH,
    wideWidth: INBOX_WIDE_WIDTH,
    wide: Boolean(panel.wide),
    onWideChange: widenInbox,
  });
  const { run } = useInboxActions(view);
  const [now, setNow] = useState(() => Date.now());
  const [query, setQuery] = useState("");
  const [queueTab, setQueueTab] = useState<"all" | "my-work">("all");
  const [myWorkDept, setMyWorkDept] = useState("all");
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    if (panel.reading) readInboxLine(null);
    else closeInbox();
  };
  const reading = panel.reading ? view?.rows.find((row) => row.id === panel.reading) : undefined;
  const open = (row: InboxRow) => { readInboxRow(row); readInboxLine(row.id); };
  const rows = listedRows(view).filter((row) => matchesSearch(row, query));
  const ids = rows.map((row) => row.id);
  const at = reading ? ids.indexOf(reading.id) : -1;

  const order = useRef<string[]>([]);
  if (at >= 0) order.current = ids;
  const waited = useRef<string | null>(null);
  useEffect(() => {
    if (!reading) { waited.current = null; return; }
    if (reading.tab !== "done") { waited.current = reading.id; return; }
    if (waited.current !== reading.id) return;
    waited.current = null;
    const next = nextAfter(order.current.filter((id) => id === reading.id || ids.includes(id)), reading.id);
    const row = next ? view?.rows.find((one) => one.id === next) : undefined;
    if (row) readInboxRow(row);
    readInboxLine(row ? row.id : null);
  }, [reading, ids, view]);

  const step = (by: -1 | 1) => {
    const row = rows[at + by];
    if (row) open(row);
  };
  const team = useTeamPeople();
  const viewer = useMemo(() => team?.people.find((person) => person.you) ?? null, [team]);
  const faces = useStoreSelector((state) => botFaces(state.bots), sameJson);
  const myWorkAll = useStoreSelector(
    (state) => buildMyWorkQueue({ bots: state.bots, groups: state.groups, pendingQueued: state.pendingQueued, viewer }),
    sameJson,
  );
  const myWork = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return myWorkAll;
    return myWorkAll.filter((item) =>
      item.title.toLowerCase().includes(needle)
      || item.ownerLabel.toLowerCase().includes(needle)
      || (item.department?.toLowerCase().includes(needle) ?? false)
      || (item.preview?.toLowerCase().includes(needle) ?? false),
    );
  }, [myWorkAll, query]);
  const myWorkDepartments = useMemo(() => workQueueDepartments(myWorkAll), [myWorkAll]);
  const activeMyWorkDept = myWorkDept === "all" || myWorkDepartments.includes(myWorkDept) ? myWorkDept : "all";
  const showMyWorkTabs = Boolean(team) || myWorkAll.length > 0;
  const openThread = useStoreSelector((state) => openThreadOf(state), sameJson);
  const jump = (entry: AttentionThread) => {
    dispatch(attentionJumpAction(entry));
    if (phone) closeInbox();
  };
  const count = waitingCount(view);
  const tabs = !reading && showMyWorkTabs;
  const tabCount = (value: number, which: string) => value > 0 && <span data-inbox-view-count={which} className="tabular-nums text-ink-tertiary">{value}</span>;
  const body = (
    <>
      <div className="flex h-[50px] shrink-0 items-start gap-2.5 px-[13px] pt-[13px]">
        <div data-inbox-tab-chip className="flex h-[34px] min-w-0 flex-1 items-center gap-2 ps-1 text-[14px]">
          <Inbox size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
          <span className="min-w-0 truncate font-medium text-ink">{t("inbox.panel.title")}</span>
          {count > 0 && !tabs && <span data-inbox-tab-count className="shrink-0 tabular-nums text-ink-tertiary">{count}</span>}
        </div>
        {view?.rows.some(canMarkInboxRead) && (
          <button type="button" data-inbox-mark-all onClick={markAllInboxRead} disabled={markingAll}
            className="mt-[9px] shrink-0 whitespace-nowrap text-[12px] text-accent hover:underline disabled:opacity-50 disabled:hover:no-underline">
            {t("inbox.markAllRead")}
          </button>
        )}
        {!phone && (
          <button type="button" onClick={() => resetToPreset(!panel.wide)} aria-pressed={Boolean(panel.wide)} aria-label={t(panel.wide ? "inbox.action.narrow" : "inbox.action.widen")}
            title={t(panel.wide ? "inbox.action.narrow" : "inbox.action.widen")} className={roundButtonCls}>
            {panel.wide ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
          </button>
        )}
        <button type="button" onClick={closeInbox} aria-label={t("inbox.action.closePanel")} title={t("inbox.action.closePanel")} className={roundButtonCls}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      {tabs && (
        <div role="tablist" aria-label={t("inbox.myWork.views")} className="mx-[13px] mb-1.5 flex shrink-0 rounded-lg border border-hairline/40 bg-inset/60 p-0.5">
          <button
            type="button"
            role="tab"
            aria-selected={queueTab === "all"}
            data-inbox-view-tab="all"
            onClick={() => setQueueTab("all")}
            className={cn(
              "flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors",
              queueTab === "all" ? "bg-panel text-ink shadow-xs" : "text-ink-secondary hover:text-ink",
            )}
          >
            <span>{t("inbox.myWork.allTab")}</span>
            {tabCount(count, "all")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={queueTab === "my-work"}
            data-inbox-view-tab="my-work"
            onClick={() => setQueueTab("my-work")}
            className={cn(
              "flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors",
              queueTab === "my-work" ? "bg-panel text-ink shadow-xs" : "text-ink-secondary hover:text-ink",
            )}
          >
            <span>{t("inbox.myWork.tab")}</span>
            {tabCount(myWorkAll.length, "my-work")}
          </button>
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {reading && view ? (
          <InboxReading view={view} row={reading} now={now} position={at >= 0 ? { index: at, count: rows.length } : null} onStep={step} />
        ) : queueTab === "my-work" && showMyWorkTabs ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            {myWorkAll.length > 0 && (
              <label className="mx-[13px] my-2 flex h-8 items-center gap-2 rounded-lg bg-ink/[0.045] px-2.5 ring-[0.5px] ring-ink/[0.12] focus-within:ring-ink/30">
                <Search size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
                <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("inbox.search")} aria-label={t("inbox.search")}
                  className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-tertiary [&::-webkit-search-cancel-button]:hidden" />
              </label>
            )}
            <MyWorkList
              items={myWork}
              faces={faces}
              now={now}
              current={openThread}
              departments={myWorkDepartments}
              departmentFilter={activeMyWorkDept}
              onDepartmentChange={setMyWorkDept}
              onOpen={jump}
            />
          </div>
        ) : (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {listedRows(view).length > 0 && <label className="mx-[13px] my-2.5 flex h-8 items-center gap-2 rounded-lg bg-ink/[0.045] px-2.5 ring-[0.5px] ring-ink/[0.12] focus-within:ring-ink/30">
                <Search size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
                <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("inbox.search")} aria-label={t("inbox.search")}
                  className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-tertiary [&::-webkit-search-cancel-button]:hidden" />
              </label>}
              <div role="list" data-inbox-list aria-label={t("inbox.panel.title")} className="space-y-0.5 px-1.5 pb-1.5">
                {rows.length === 0
                  ? query.trim() && listedRows(view).length
                    ? <p className="px-4 py-8 text-center text-[13px] text-ink-secondary">{t("inbox.noMatch")}</p>
                    : (
                      <div data-inbox-empty className="mx-auto flex max-w-[16rem] flex-col items-center px-4 py-10 text-center">
                        <Inbox size={22} strokeWidth={1.5} aria-hidden="true" className="text-ink-tertiary" />
                        <p className="mt-3 text-[14px] font-medium text-ink">{t("inbox.empty")}</p>
                        <p className="mt-1 text-[13px] leading-[18px] text-ink-tertiary">{t("inbox.emptyHint")}</p>
                      </div>
                    )
                  : rows.map((row) => <InboxRowItem key={row.id} row={row} now={now} onOpen={open} onAction={run} />)}
              </div>
              {!query.trim() && <InboxActive view={view} />}
            </div>
          </>
        )}
      </div>
    </>
  );
  if (phone) {
    return createPortal(
      <div className="fixed inset-0 z-50 flex flex-col justify-end bg-black/40" onMouseDown={(event) => { if (event.target === event.currentTarget) closeInbox(); }}>
        <section role="dialog" aria-modal="true" aria-label={t("inbox.panel.title")} data-inbox-panel="sheet" onKeyDown={onKeyDown}
          className="animate-pop-in motion-reduce:animate-none flex max-h-[85dvh] min-h-[50dvh] flex-col overflow-hidden rounded-t-2xl border-t border-hairline/50 bg-panel pb-[env(safe-area-inset-bottom)]">
          {body}
        </section>
      </div>,
      document.body,
    );
  }
  return (
    <aside aria-label={t("inbox.panel.title")} data-inbox-panel="side" data-look="inbox" data-wide={panel.wide ? "" : undefined} onKeyDown={onKeyDown}
      style={{ width: panelWidth, maxWidth: panelMaxWidth }}
      className={cn("animate-panel-in motion-reduce:animate-none relative flex h-full max-w-full shrink-0 flex-col max-md:absolute max-md:inset-y-0 max-md:right-0 max-md:z-30",
        simple ? "border-l-[0.5px] border-ink/[0.06] bg-app" : "border-l border-hairline/40 bg-panel")}>
      <div
        ref={separatorRef}
        role="separator"
        data-inbox-resize
        aria-orientation="vertical"
        aria-label={t("computer.resizeAria")}
        aria-valuemin={panelMinWidth}
        aria-valuemax={panelMaxWidth}
        aria-valuenow={separatorWidth}
        tabIndex={0}
        onKeyDown={onSeparatorKeyDown}
        onPointerDown={onResizeStart}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeEnd}
        onPointerCancel={onResizeEnd}
        onDoubleClick={onDoubleClick}
        className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize hover:bg-accent/40 focus-visible:bg-accent/60 max-md:hidden"
      />
      {body}
    </aside>
  );
}
