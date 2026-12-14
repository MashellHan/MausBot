import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Bot as BotIcon, SlidersHorizontal, Wrench } from "lucide-react";

import { t } from "@/lib/i18n";
import { BotEditorStore, type Bot } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector, useStoreSource } from "@/state/store-select";
import { McpCallTimeoutSettings } from "../McpCallTimeoutSettings";
import { McpServersPanel } from "../McpServersPanel";
import { Select } from "../Select";
import { McpServersCard } from "../bot-settings/AccessSection";
import { ToolGroupsCard } from "../bot-settings/ToolGroupsCard";
import { ToolSelectionCard } from "../bot-settings/ToolSelectionCard";

function ScopedStoreBridge({ children }: { children: ReactNode }) {
  const source = useStoreSource();
  const state = useStoreSelector((s) => s);
  const value = useMemo(() => ({
    state,
    dispatch: source.dispatch,
    flushBotPatches: source.flushBotPatches,
    refreshInstances: source.refreshInstances,
    refreshModels: source.refreshModels,
  }), [state, source]);
  return <BotEditorStore value={value}>{children}</BotEditorStore>;
}

export function McpToolsTab({ initialBotId }: { initialBotId?: string | null }) {
  const dispatch = useStoreDispatch();
  const { bots, instances } = useStoreSelector(
    (s) => ({ bots: s.bots, instances: s.instances }),
    sameFields,
  );
  const visibleBots = useMemo(() => (bots ?? []).filter((bot) => !bot.hidden), [bots]);
  const [selectedBotId, setSelectedBotId] = useState<string>(
    () => (initialBotId && visibleBots.some((bot) => bot.id === initialBotId) ? initialBotId : visibleBots[0]?.id ?? ""),
  );

  useEffect(() => {
    if (initialBotId && visibleBots.some((bot) => bot.id === initialBotId)) {
      setSelectedBotId(initialBotId);
    }
  }, [initialBotId, visibleBots]);

  useEffect(() => {
    if (visibleBots.length > 0 && !visibleBots.some((bot) => bot.id === selectedBotId)) {
      setSelectedBotId(visibleBots[0]!.id);
    }
  }, [selectedBotId, visibleBots]);

  const selectedBot: Bot | undefined = visibleBots.find((bot) => bot.id === selectedBotId);
  const engine = selectedBot
    ? (instances ?? []).find((candidate) => candidate.instanceId === selectedBot.modelSelection.instanceId)
    : undefined;
  const mcpUnsupported = Boolean(engine && (engine.capabilities?.customMcp === false || engine.driverKind === "freehandAgent"));

  const patchBot = (patch: Partial<Bot>) => {
    if (!selectedBot) return;
    dispatch({ type: "updateBot", botId: selectedBot.id, patch });
  };

  return (
    <div data-skills-finder-panel="mcp-tools" className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-8">
      <div className="mx-auto flex max-w-[920px] flex-col gap-6 pb-8">
        <div>
          <h2 className="text-[18px] font-semibold tracking-[-0.015em] text-ink">{t("skillsFinder.mcpTools.title")}</h2>
          <p className="mt-1 text-[13px] leading-relaxed text-ink-secondary">{t("skillsFinder.mcpTools.subtitle")}</p>
        </div>

        <McpServersPanel embedded />

        <ScopedStoreBridge>
          <section data-mcp-tools-section="global" className="space-y-3">
            <div className="flex items-center gap-2 text-[14px] font-semibold text-ink">
              <SlidersHorizontal size={15} className="text-ink-secondary" aria-hidden="true" />
              <h3>{t("skillsFinder.mcpTools.globalTools")}</h3>
            </div>
            <div className="rounded-2xl border border-hairline/50 bg-card px-4 py-1 sm:px-5">
              <McpCallTimeoutSettings />
            </div>
          </section>

          <section data-mcp-tools-section="bot" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-[14px] font-semibold text-ink">
                  <Wrench size={15} className="text-ink-secondary" aria-hidden="true" />
                  <h3>{t("skillsFinder.mcpTools.botTools")}</h3>
                </div>
                <p className="mt-0.5 text-[12px] text-ink-secondary">{t("skillsFinder.mcpTools.botToolsHint")}</p>
              </div>
              {visibleBots.length > 0 && (
                <label className="flex items-center gap-2 text-[12px] font-medium text-ink-secondary">
                  <BotIcon size={14} aria-hidden="true" />
                  <Select
                    size="sm"
                    aria-label={t("skillsFinder.mcpTools.selectBot")}
                    value={selectedBotId}
                    onChange={(event) => setSelectedBotId(event.target.value)}
                  >
                    {visibleBots.map((bot) => (
                      <option key={bot.id} value={bot.id}>{bot.name}</option>
                    ))}
                  </Select>
                </label>
              )}
            </div>

            {!selectedBot ? (
              <div className="rounded-xl border border-hairline/50 bg-card px-4 py-3 text-[13px] text-ink-secondary">
                {t("skillsFinder.mcpTools.noBots")}
              </div>
            ) : (
              <div className="space-y-4">
                {mcpUnsupported && (
                  <div role="status" className="rounded-xl bg-warning/10 px-4 py-3 text-[12px] text-warning">
                    {t("botOverview.mcp.unsupportedEngine", { engine: engine?.displayName ?? selectedBot.modelSelection.instanceId })}
                  </div>
                )}
                <McpServersCard key={`mcp:${selectedBot.id}`} bot={selectedBot} patch={(patch) => patchBot(patch)} />
                <ToolGroupsCard key={`groups:${selectedBot.id}`} bot={selectedBot} patch={(patch) => patchBot(patch)} />
                <ToolSelectionCard key={`scope:${selectedBot.id}`} bot={selectedBot} engineKind={engine?.driverKind} />
              </div>
            )}
          </section>
        </ScopedStoreBridge>
      </div>
    </div>
  );
}
