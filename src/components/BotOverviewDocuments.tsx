import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight, FileText, Server, Zap } from "lucide-react";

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

type Document = typeof documents[number];
type Extension = typeof extensions[number];
type OverviewPage =
  | { kind: "document"; entry: Document }
  | { kind: "extension"; entry: Extension };

export function BotOverviewDocuments({ bot, intro, children }: { bot: Bot; intro: ReactNode; children: ReactNode }) {
  const remotePwa = isRemotePwaMode();
  const mine = Boolean(useStore().state.config?.team);
  const [selected, setSelected] = useState<OverviewPage | null>(null);
  const [documentDirty, setDocumentDirty] = useState(false);
  const overview = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const opener = useRef<string | null>(null);
  const prevKind = useRef<OverviewPage["kind"] | null>(null);

  useEffect(() => {
    if (selected) {
      if (prevKind.current === null) {
        page.current?.querySelector<HTMLButtonElement>("[data-panel-back]")?.focus();
      }
      prevKind.current = selected.kind;
    } else {
      prevKind.current = null;
      if (opener.current) {
        overview.current?.querySelector<HTMLButtonElement>(`[data-panel-page="${opener.current}"]`)?.focus();
        opener.current = null;
      }
    }
  }, [selected]);

  const confirmLeaveDirtyDocument = () => !documentDirty || window.confirm(t("memory.discard"));
  const back = () => {
    if (selected?.kind === "document" && !confirmLeaveDirtyDocument()) return;
    setDocumentDirty(false);
    setSelected(null);
  };
  const openPage = (next: OverviewPage) => {
    if (selected?.kind === "document" && next.entry.id !== selected.entry.id && !confirmLeaveDirtyDocument()) return;
    setDocumentDirty(false);
    setSelected(next);
  };
  const forceBack = () => {
    setDocumentDirty(false);
    setSelected(null);
  };

  return <>
    <div ref={overview} hidden={!remotePwa && selected !== null}>
      {intro}
      {!remotePwa && (
        <section data-panel-card="overview-configs" className="mt-5 space-y-4 border-t border-hairline/50 pt-4">
          <div data-panel-card="documents" className="space-y-2">
            <h2 className="px-1 text-[13px] font-semibold text-ink-secondary">{t("botOverview.agentConfigs")}</h2>
            <div className="grid grid-cols-1 gap-2 @min-[24rem]/botoverview:grid-cols-3">
              {documents.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  data-panel-page={entry.id}
                  onClick={() => { opener.current = entry.id; openPage({ kind: "document", entry }); }}
                  className="flex min-w-0 items-center gap-2.5 rounded-lg border border-hairline/50 bg-card px-3 py-2.5 text-start text-[13px] font-medium text-ink transition-colors hover:bg-inset focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <RowIcon icon={FileText} />
                  <span className="min-w-0 flex-1 truncate">{t(entry.label)}</span>
                  <ChevronRight size={14} className="shrink-0 text-ink-tertiary rtl:-scale-x-100" aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>

          <div data-panel-card="extensions" className="space-y-2">
            <h2 className="px-1 text-[13px] font-semibold text-ink-secondary">{t("botOverview.extensions")}</h2>
            <div className="grid grid-cols-1 gap-2 @min-[20rem]/botoverview:grid-cols-2">
              {extensions.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  data-panel-page={entry.id}
                  onClick={() => { opener.current = entry.id; openPage({ kind: "extension", entry }); }}
                  className="flex min-w-0 items-center gap-2.5 rounded-lg border border-hairline/50 bg-card px-3 py-2.5 text-start text-[13px] font-medium text-ink transition-colors hover:bg-inset focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <RowIcon icon={entry.icon} />
                  <span className="min-w-0 flex-1 truncate">{t(entry.label)}</span>
                  <ChevronRight size={14} className="shrink-0 text-ink-tertiary rtl:-scale-x-100" aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>
        </section>
      )}
      {children}
    </div>
    {!remotePwa && selected?.kind === "document" && <div ref={page} className="space-y-3 pt-2" data-bot-document={selected.entry.id}>
      <PageHeader
        back={t("rail.back")}
        title={selected.entry.file}
        onBack={back}
        action={
          <div role="navigation" aria-label={t("botOverview.agentConfigs")} data-subpage-switcher="documents"
            className="inline-flex items-center gap-0.5 rounded-lg border border-hairline/40 bg-inset/70 p-0.5">
            {documents.map((entry) => {
              const active = entry.id === selected.entry.id;
              return (
                <button
                  key={entry.id}
                  type="button"
                  data-subpage-switch={entry.id}
                  aria-current={active ? "page" : undefined}
                  onClick={() => openPage({ kind: "document", entry })}
                  className={cn(
                    "whitespace-nowrap rounded-md px-2 py-1 text-[12px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-accent",
                    active ? "bg-card text-ink shadow-xs" : "text-ink-secondary hover:text-ink",
                  )}
                >
                  {t(entry.label)}
                </button>
              );
            })}
          </div>
        }
      />
      {selected.entry.id === "memory"
        ? bot.memoryEnabled === false
          ? <p className="text-[13px] text-ink-secondary">{t("botPanel.library.memoryOff", { name: bot.name })}</p>
          : <MemoryDocument key={`${bot.id}:${String(mine)}`} bot={bot} mine={mine} onDirtyChange={setDocumentDirty} onSaved={forceBack} />
        : <StandingDocument key={`${bot.id}:${selected.entry.id}`} botId={bot.id} kind={selected.entry.id} file={selected.entry.file} onDirtyChange={setDocumentDirty} onSaved={forceBack} />}
    </div>}
    {!remotePwa && selected?.kind === "extension" && <div ref={page} className="space-y-3 pt-2" data-bot-document={selected.entry.id}>
      <PageHeader
        back={t("rail.back")}
        title={t(selected.entry.label)}
        onBack={back}
        action={
          <div role="navigation" aria-label={t("botOverview.extensions")} data-subpage-switcher="extensions"
            className="inline-flex items-center gap-0.5 rounded-lg border border-hairline/40 bg-inset/70 p-0.5">
            {extensions.map((entry) => {
              const active = entry.id === selected.entry.id;
              return (
                <button
                  key={entry.id}
                  type="button"
                  data-subpage-switch={entry.id}
                  aria-current={active ? "page" : undefined}
                  onClick={() => openPage({ kind: "extension", entry })}
                  className={cn(
                    "whitespace-nowrap rounded-md px-2 py-1 text-[12px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-accent",
                    active ? "bg-card text-ink shadow-xs" : "text-ink-secondary hover:text-ink",
                  )}
                >
                  {t(entry.label)}
                </button>
              );
            })}
          </div>
        }
      />
      {selected.entry.id === "mcp"
        ? <BotOverviewMcpPage bot={bot} />
        : <BotOverviewSkillsPage bot={bot} />}
    </div>}
  </>;
}

function StandingDocument({ botId, kind, file, onDirtyChange, onSaved }: { botId: string; kind: BotDocumentKind; file: string; onDirtyChange: (dirty: boolean) => void; onSaved: () => void }) {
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
  if (kind === "soul") return <SoulDocumentField document={result} onDirtyChange={onDirtyChange} save={save} onSaved={onSaved} />;
  return <MarkdownTextEditor file={file} doc={result} document showConflictCurrent onDirtyChange={onDirtyChange} save={save} onDone={(saved) => { if (saved) onSaved(); }} />;
}

function MemoryDocument({ bot, mine, onDirtyChange, onSaved }: { bot: Bot; mine: boolean; onDirtyChange: (dirty: boolean) => void; onSaved: () => void }) {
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
  return <MemoryTextEditor bot={bot} doc={result} mine={mine} document onDirtyChange={onDirtyChange} onDone={(saved) => { if (saved) onSaved(); }} />;
}

function DocumentLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div className="space-y-2">
    <p role="alert" className="text-[13px] text-danger">{message}</p>
    <button type="button" className={buttonCls} onClick={onRetry}>{t("app.strip.retry")}</button>
  </div>;
}
