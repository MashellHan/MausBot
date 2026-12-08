import { useId, useRef, useState } from "react";
import type { UsageWindow } from "@/lib/local-usage-view";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { cn } from "@/lib/cn";
import { InfoHint } from "./InfoHint";
import { UsagePeriodSection, shortUsagePeriods } from "./LocalUsageTables";
import { UsageAgentTypeTable, UsageModelTable } from "./LocalUsageModels";
import { UsageTeamTable } from "./LocalUsageTeams";

type ShortPeriod = typeof shortUsagePeriods[number];
export type UsageBreakdownTab = "models" | "agentTypes" | "teams";

const breakdownTabs: { key: UsageBreakdownTab; labelKey: LocaleKey }[] = [
  { key: "models", labelKey: "computer.usage.modelUsage" },
  { key: "agentTypes", labelKey: "computer.usage.agentTypeUsage" },
  { key: "teams", labelKey: "computer.usage.tabAgentTeam" },
];

export function UsageBreakdownPanel({ windows }: { windows: Record<ShortPeriod, UsageWindow> }) {
  const [tab, setTab] = useState<UsageBreakdownTab>("models");
  const [period, setPeriod] = useState<ShortPeriod>("1");
  const [open, setOpen] = useState(true);
  const tabListId = useId();
  const tabRefs = useRef<Partial<Record<UsageBreakdownTab, HTMLButtonElement | null>>>({});
  const window = windows[period];
  const panelId = `${tabListId}-panel`;

  const hint = tab === "teams"
    ? <InfoHint label={t("computer.usage.teamAttributionHelp")}>{t("computer.usage.teamAttributionHint")}</InfoHint>
    : <InfoHint label={t("computer.usage.costHelp")}>{t("computer.usage.costHint")}</InfoHint>;

  return <UsagePeriodSection
    kind="breakdown"
    heading={t("computer.usage.breakdownHeading")}
    periods={shortUsagePeriods}
    period={period}
    onPeriodChange={setPeriod}
    window={window}
    open={open}
    onToggle={() => setOpen((current) => !current)}
    hint={hint}
  >
    <div
      role="tablist"
      aria-label={t("computer.usage.breakdownTabs")}
      data-usage-breakdown-tabs
      className="mb-3 inline-flex max-w-full flex-wrap gap-0.5 rounded-lg border border-hairline/60 bg-inset p-0.5"
    >
      {breakdownTabs.map(({ key, labelKey }, index) => {
        const selected = tab === key;
        return (
          <button
            key={key}
            ref={(element) => { tabRefs.current[key] = element; }}
            id={`${tabListId}-${key}`}
            type="button"
            role="tab"
            aria-controls={panelId}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            data-usage-breakdown-tab={key}
            onClick={() => setTab(key)}
            onKeyDown={(event) => {
              const next = event.key === "ArrowRight"
                ? (index + 1) % breakdownTabs.length
                : event.key === "ArrowLeft"
                  ? (index + breakdownTabs.length - 1) % breakdownTabs.length
                  : event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? breakdownTabs.length - 1
                      : null;
              if (next === null) return;
              event.preventDefault();
              const nextKey = breakdownTabs[next]!.key;
              setTab(nextKey);
              tabRefs.current[nextKey]?.focus();
            }}
            className={cn(
              "min-h-7 rounded-md px-3 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
              selected ? "bg-card font-medium text-ink shadow-xs" : "text-ink-secondary hover:bg-ink/[0.06]",
            )}
          >
            {t(labelKey)}
          </button>
        );
      })}
    </div>
    <div
      role="tabpanel"
      id={panelId}
      aria-labelledby={`${tabListId}-${tab}`}
      tabIndex={0}
      data-usage-breakdown-panel={tab}
      className="rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
    >
      {tab === "models" && <UsageModelTable window={window} />}
      {tab === "agentTypes" && <UsageAgentTypeTable window={window} />}
      {tab === "teams" && <UsageTeamTable window={window} />}
    </div>
  </UsagePeriodSection>;
}
