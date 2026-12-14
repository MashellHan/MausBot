import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronRight, FileText, Server, SlidersHorizontal, Wrench, Zap } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { readBotDocument, writeBotDocument, type BotDocument, type BotDocumentKind } from "@/lib/bot-documents";
import { MEMORY_INDEX, SOUL_PATH, fetchMemoryDoc, type MemoryDoc } from "@/lib/memory";
import { isRemotePwaMode } from "@/lib/pwa-transport";
import { useStore, type Bot } from "@/state/store";
import { SoulDocumentField } from "./SoulField";
import { MarkdownTextEditor, MemoryTextEditor } from "./bot-panel/MemoryTextEditor";
import { buttonCls, PageHeader, RowIcon } from "./bot-panel/rows";
import { BotOverviewMcpPage, BotOverviewSkillsPage } from "./BotOverviewMcpSkills";

const documents = [
  { id: "soul", label: "botSettings.sections.soul", file: SOUL_PATH },
  { id: "memory", label: "botSettings.sections.memory", file: MEMORY_INDEX },
  { id: "agents", label: "botDocuments.agents", file: "AGENTS.md" },
] as const;

const extensions = [
  { id: "mcp", label: "connectors.tab.mcp", icon: Server },
  { id: "skills", label: "botSettings.simple.skills", icon: Zap },
] as const;

const OVERVIEW_TABS = [
  { id: "documents", label: "botOverview.agentConfigs", icon: SlidersHorizontal },
  { id: "extensions", label: "botOverview.extensions", icon: Wrench },
] as const;

type OverviewTabId = typeof OVERVIEW_TABS[number]["id"];
type Document = typeof documents[number];
type Extension = typeof extensions[number];
type OverviewPage =
  | { kind: "document"; entry: Document }
  | { kind: "extension"; entry: Extension };

export function BotOverviewDocuments({ bot, intro, children }: { bot: Bot; intro: ReactNode; children: ReactNode }) {
  const remotePwa = isRemotePwaMode();
  const mine = Boolean(useStore().state.config?.team);
  const [activeTab, setActiveTab] = useState<OverviewTabId>("documents");
  const [selected, setSelected] = useState<OverviewPage | null>(null);
  const overview = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const opener = useRef<string | null>(null);
  const tabsId = useId();

  useEffect(() => {
    if (selected) page.current?.querySelector<HTMLButtonElement>("[data-panel-back]")?.focus();
    else if (opener.current) {
      overview.current?.querySelector<HTMLButtonElement>(`[data-panel-page="${opener.current}"]`)?.focus();
      opener.current = null;
    }
  }, [selected]);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = event.key === "ArrowRight" ? (index + 1) % OVERVIEW_TABS.length
      : event.key === "ArrowLeft" ? (index + OVERVIEW_TABS.length - 1) % OVERVIEW_TABS.length
        : event.key === "Home" ? 0
          : event.key === "End" ? OVERVIEW_TABS.length - 1
            : null;
    if (next === null) return;
    event.preventDefault();
    const target = OVERVIEW_TABS[next]!;
    setActiveTab(target.id);
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };

  const back = () => setSelected(null);
  const activeTabButtonId = `${tabsId}-tab-${activeTab}`;
  const activePanelId = `${tabsId}-panel-${activeTab}`;

  return <>
    <div ref={overview} hidden={!remotePwa && selected !== null}>
      {intro}
      {!remotePwa && (
        <section data-panel-card="overview-tabs" className="mt-5 space-y-2.5">
          <div
            role="tablist"
            data-overview-config-tabs
            aria-label={`${t("botOverview.agentConfigs")} · ${t("botOverview.extensions")}`}
            className="inline-flex max-w-full items-center gap-1 rounded-lg border border-hairline/40 bg-inset/70 p-0.5"
          >
            {OVERVIEW_TABS.map((tab, index) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  id={`${tabsId}-tab-${tab.id}`}
                  type="button"
                  role="tab"
                  data-overview-config-tab={tab.id}
                  aria-selected={isActive}
                  aria-controls={`${tabsId}-panel-${tab.id}`}
                  tabIndex={isActive ? 0 : -1}
                  onClick={() => setActiveTab(tab.id)}
                  onKeyDown={(event) => handleTabKeyDown(event, index)}
                  className={cn(
                    "inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-[12px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-accent",
                    isActive
                      ? "bg-card text-ink shadow-xs"
                      : "text-ink-secondary hover:text-ink",
                  )}
                >
                  <Icon size={13} aria-hidden="true" />
                  <span>{t(tab.label)}</span>
                </button>
              );
            })}
          </div>

          <div
            id={activePanelId}
            role="tabpanel"
            aria-labelledby={activeTabButtonId}
            data-panel-card={activeTab}
            className={cn(
              "grid gap-2",
              activeTab === "documents"
                ? "grid-cols-1 @min-[24rem]/botoverview:grid-cols-3"
                : "grid-cols-1 @min-[20rem]/botoverview:grid-cols-2",
            )}
          >
            {activeTab === "documents"
              ? documents.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  data-panel-page={entry.id}
                  onClick={() => { opener.current = entry.id; setSelected({ kind: "document", entry }); }}
                  className="flex min-w-0 items-center gap-2.5 rounded-lg border border-hairline/50 bg-card px-3 py-2.5 text-start text-[13px] font-medium text-ink transition-colors hover:bg-inset focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <RowIcon icon={FileText} />
                  <span className="min-w-0 flex-1 truncate">{t(entry.label)}</span>
                  <ChevronRight size={14} className="shrink-0 text-ink-tertiary rtl:-scale-x-100" aria-hidden="true" />
                </button>
              ))
              : extensions.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  data-panel-page={entry.id}
                  onClick={() => { opener.current = entry.id; setSelected({ kind: "extension", entry }); }}
                  className="flex min-w-0 items-center gap-2.5 rounded-lg border border-hairline/50 bg-card px-3 py-2.5 text-start text-[13px] font-medium text-ink transition-colors hover:bg-inset focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <RowIcon icon={entry.icon} />
                  <span className="min-w-0 flex-1 truncate">{t(entry.label)}</span>
                  <ChevronRight size={14} className="shrink-0 text-ink-tertiary rtl:-scale-x-100" aria-hidden="true" />
                </button>
              ))}
          </div>
        </section>
      )}
      {children}
    </div>
    {!remotePwa && selected?.kind === "document" && <div ref={page} className="space-y-3 pt-2" data-bot-document={selected.entry.id}>
      <PageHeader back={t("rail.back")} title={selected.entry.file} onBack={back} />
      {selected.entry.id === "memory"
        ? bot.memoryEnabled === false
          ? <p className="text-[13px] text-ink-secondary">{t("botPanel.library.memoryOff", { name: bot.name })}</p>
          : <MemoryDocument key={String(mine)} bot={bot} mine={mine} onSaved={back} />
        : <StandingDocument botId={bot.id} kind={selected.entry.id} file={selected.entry.file} onSaved={back} />}
    </div>}
    {!remotePwa && selected?.kind === "extension" && <div ref={page} className="space-y-3 pt-2" data-bot-document={selected.entry.id}>
      <PageHeader back={t("rail.back")} title={t(selected.entry.label)} onBack={back} />
      {selected.entry.id === "mcp"
        ? <BotOverviewMcpPage bot={bot} />
        : <BotOverviewSkillsPage bot={bot} />}
    </div>}
  </>;
}

function StandingDocument({ botId, kind, file, onSaved }: { botId: string; kind: BotDocumentKind; file: string; onSaved: () => void }) {
  const { flushBotPatches } = useStore();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<BotDocument | string | null>(null);
  useEffect(() => {
    const request = new AbortController();
    const load = async () => {
      try {
        if (kind === "soul") await flushBotPatches(botId);
        if (request.signal.aborted) return;
        const doc = await readBotDocument(botId, kind, request.signal);
        if (!request.signal.aborted) setResult(doc);
      } catch (error) {
        if (!request.signal.aborted) setResult(error instanceof Error && error.message ? error.message : t("botDocuments.loadFailed"));
      }
    };
    void load();
    return () => request.abort();
  }, [attempt, botId, kind, flushBotPatches]);

  if (result === null) return <p role="status" className="text-[13px] text-ink-secondary">{t("memory.loading")}</p>;
  if (typeof result === "string") return <DocumentLoadError message={result} onRetry={() => { setResult(null); setAttempt((value) => value + 1); }} />;
  const save = (text: string, expectedHash: string) => writeBotDocument(botId, kind, text, expectedHash);
  if (kind === "soul") return <SoulDocumentField document={result} save={save} onSaved={onSaved} />;
  return <MarkdownTextEditor file={file} doc={result} document showConflictCurrent save={save} onDone={(saved) => { if (saved) onSaved(); }} />;
}

function MemoryDocument({ bot, mine, onSaved }: { bot: Bot; mine: boolean; onSaved: () => void }) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<MemoryDoc | "error" | null>(null);
  useEffect(() => {
    let active = true;
    void fetchMemoryDoc(bot.id, MEMORY_INDEX, mine).then(
      (doc) => { if (active) setResult(doc); },
      () => { if (active) setResult("error"); },
    );
    return () => { active = false; };
  }, [attempt, bot.id, mine]);

  if (result === null) return <p role="status" className="text-[13px] text-ink-secondary">{t("memory.loading")}</p>;
  if (result === "error") return <DocumentLoadError message={t("botPanel.library.memoryError")} onRetry={() => { setResult(null); setAttempt((value) => value + 1); }} />;
  return <MemoryTextEditor bot={bot} doc={result} mine={mine} document onDone={(saved) => { if (saved) onSaved(); }} />;
}

function DocumentLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div className="space-y-2">
    <p role="alert" className="text-[13px] text-danger">{message}</p>
    <button type="button" className={buttonCls} onClick={onRetry}>{t("app.strip.retry")}</button>
  </div>;
}
