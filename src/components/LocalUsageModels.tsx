import { useState } from "react";
import type { LocalUsageCoverage, LocalUsageEstimatedCost } from "../../shared/local-dashboard";
import type { UsageWindow } from "@/lib/local-usage-view";
import { formatAgentTypeLabel } from "@/lib/local-usage-trends";
import { activeLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { cn } from "@/lib/cn";
import { formatUsd, usdText } from "@/lib/usage";
import { InfoHint } from "./InfoHint";
import { UsagePeriodSection, shortUsagePeriods } from "./LocalUsageTables";
import { compactMetricText, metricText } from "./LocalUsageValues";

type Cost = NonNullable<UsageWindow["tokenDetails"]>["estimatedCost"];

function costText(estimate?: Cost) {
  if (!estimate || estimate.usd === null || estimate.coverage === "unavailable") return t("computer.usage.unavailable");
  const { usd, coverage } = estimate;
  if (usd === 0) return coverage === "ready" ? usdText(0, 2) : t("computer.usage.costPartial", { cost: usdText(0, 2) });
  if (usd < 0.001) {
    const cost = t("computer.usage.costBelow", { cost: formatUsd(0.001) });
    return coverage === "ready" ? cost : t("computer.usage.costPartial", { cost });
  }
  if (coverage === "ready") return formatUsd(usd);
  const digits = usd < 0.01 ? 3 : 2;
  const units = 10 ** digits;
  const rounded = Number(usd.toFixed(digits));
  const bound = rounded <= usd ? rounded : (Math.round(rounded * units) - 1) / units;
  return formatUsd(bound);
}

export function CostAmount({ estimate, className }: { estimate?: Cost; className?: string }) {
  const coverage = estimate?.coverage === "partial" && estimate.usd !== null
    ? t("computer.usage.coverage.partial") : undefined;
  const priced = usableCost(estimate) !== null;
  return <span data-usage-cost-amount className={cn(priced ? "font-medium text-warning" : "text-ink-secondary", className)} title={coverage} aria-description={coverage}>{costText(estimate)}</span>;
}

export function usableCost(estimate?: Cost): number | null {
  const usd = estimate?.usd;
  return estimate?.coverage !== "unavailable" && typeof usd === "number" && Number.isFinite(usd) && usd >= 0 ? usd : null;
}

export function ShareBar({ share }: { share: number }) {
  return <div aria-hidden="true" className="mt-1 h-1 min-w-16 overflow-hidden rounded-sm bg-inset">
    <div className="h-full bg-accent/75" style={{ width: `${share * 100}%` }} />
  </div>;
}

const tableCell = "px-2 py-2 text-start align-top";
const numericCell = `${tableCell} whitespace-nowrap`;

type ShortPeriod = typeof shortUsagePeriods[number];

type BreakdownTableRow = {
  key: string;
  label: string;
  totalTokens: number;
  input: number;
  output: number;
  cacheRead: number;
  estimatedCost: LocalUsageEstimatedCost;
};

function TokenBreakdownTable({
  window,
  coverage,
  rows,
  title,
  firstColumnLabel,
  emptyKey,
  unavailableKey,
  partialKey,
  regionAttr,
  tableAttr,
  shareAttr,
}: {
  window: UsageWindow;
  coverage?: LocalUsageCoverage;
  rows: BreakdownTableRow[];
  title: string;
  firstColumnLabel: string;
  emptyKey: LocaleKey;
  unavailableKey: LocaleKey;
  partialKey: LocaleKey;
  regionAttr: "model" | "agentType";
  tableAttr: "model" | "agentType";
  shareAttr: "model" | "agentType";
}) {
  const percent = new Intl.NumberFormat(activeLocale(), { style: "percent", maximumFractionDigits: 1 });
  const estimate = window.tokenDetails?.estimatedCost;
  const rawTotal = usableCost(estimate);
  const rowCostTotal = rows.reduce((total, row) => total + (usableCost(row.estimatedCost) ?? 0), 0);
  const matchingScope = estimate?.coverage === "partial" ||
    (coverage === "ready" && rows.every((row) => row.estimatedCost.coverage === "ready" && usableCost(row.estimatedCost) !== null));
  const comparableTotal = rawTotal !== null && rawTotal > 0 && matchingScope &&
    Math.abs(rawTotal - rowCostTotal) <= rawTotal * Number.EPSILON * Math.max(1, rows.length) ? rawTotal : null;
  const columns = [
    firstColumnLabel,
    t("computer.usage.modelTotalTokens"),
    t("computer.usage.cachedInput"),
    t("computer.usage.freshInput"),
    t("computer.usage.output"),
    t("computer.usage.estimatedCost"),
  ];

  if (rows.length === 0) {
    return <p className="text-[14px] text-ink-secondary">
      {t(coverage === "ready" && window.totalTokens === 0 ? emptyKey : unavailableKey)}
    </p>;
  }

  return <div
    role="region"
    aria-label={title}
    tabIndex={0}
    data-usage-model-table-region={regionAttr === "model" ? "" : undefined}
    data-usage-agent-type-table-region={regionAttr === "agentType" ? "" : undefined}
    className="overflow-x-auto rounded-lg border border-hairline/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60"
  >
    <table
      className="w-full text-[13px] tabular-nums"
      data-usage-model-table={tableAttr === "model" ? "" : undefined}
      data-usage-agent-type-table={tableAttr === "agentType" ? "" : undefined}
    >
      <caption className="sr-only">
        {title}
        {coverage === "partial" && ` · ${t(partialKey)}`}
        {window.tokenCoverage === "partial" && ` · ${t("computer.usage.recordedShare")}`}
      </caption>
      <thead className="bg-inset text-ink-secondary"><tr>
        {columns.map((label) => <th key={label} scope="col" className={cn(numericCell, "font-medium")}>{label}</th>)}
      </tr></thead>
      <tbody className="divide-y divide-hairline/60 text-ink">
        {rows.map((row) => {
          const total = window.totalTokens;
          const share = window.tokenCoverage !== "unavailable" && total !== null && total > 0 && row.totalTokens <= total ? row.totalTokens / total : null;
          const usd = usableCost(row.estimatedCost);
          const costShare = comparableTotal !== null && usd !== null ? Math.min(1, usd / comparableTotal) : null;
          const estimatedShare = costShare === null ? null : percent.format(costShare);
          const costShareLabel = estimatedShare === null ? undefined : t(estimate?.coverage === "partial"
            ? "computer.usage.recordedCostShare" : "computer.usage.estimatedCostShare", { share: estimatedShare });
          const cacheDenominator = row.cacheRead + row.input;
          const cacheRate = cacheDenominator > 0 ? percent.format(row.cacheRead / cacheDenominator) : null;
          return <tr key={row.key}>
            <th scope="row" dir="auto" className={cn(tableCell, "w-[22%] min-w-40 font-medium [overflow-wrap:anywhere]")}>{row.label}</th>
            <td className={numericCell}>
              {metricText(row.totalTokens)}
              <div
                data-usage-model-share={shareAttr === "model" ? "" : undefined}
                data-usage-agent-type-share={shareAttr === "agentType" ? "" : undefined}
                className="mt-0.5 text-ink-secondary"
              >
                {share === null ? t("computer.usage.shareUnavailable") : <>
                  <span className="sr-only">{t("computer.usage.tokenShare")}{" "}</span>{percent.format(share)}
                  <ShareBar share={share} />
                </>}
              </div>
            </td>
            <td className={numericCell}>{compactMetricText(row.cacheRead)}{cacheRate === null ? null : <span data-usage-cache-rate className="text-ink-secondary"> ({cacheRate})</span>}</td>
            <td className={numericCell}>{metricText(row.input)}</td>
            <td className={numericCell}>{metricText(row.output)}</td>
            <td className={numericCell}>
              <CostAmount estimate={row.estimatedCost} />
              {costShare !== null && <div data-usage-cost-share title={costShareLabel} className="mt-0.5 text-ink-secondary">
                <span aria-hidden="true">{estimatedShare}</span><span className="sr-only">{costShareLabel}</span>
                <ShareBar share={costShare} />
              </div>}
            </td>
          </tr>;
        })}
      </tbody>
    </table>
  </div>;
}

export function UsageModelTable({ window }: { window: UsageWindow }) {
  const models = window.tokenDetails?.models;
  const rows: BreakdownTableRow[] = models?.coverage === "unavailable"
    ? []
    : models?.rows
      .toSorted((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model, activeLocale()))
      .map((row) => ({
        key: row.model,
        label: row.model,
        totalTokens: row.totalTokens,
        input: row.input,
        output: row.output,
        cacheRead: row.cacheRead,
        estimatedCost: row.estimatedCost,
      })) ?? [];
  return <TokenBreakdownTable
    window={window}
    coverage={models?.coverage}
    rows={rows}
    title={t("computer.usage.modelUsage")}
    firstColumnLabel={t("usage.history.byModel")}
    emptyKey="computer.usage.modelsEmpty"
    unavailableKey="computer.usage.modelsUnavailable"
    partialKey="computer.usage.modelsPartial"
    regionAttr="model"
    tableAttr="model"
    shareAttr="model"
  />;
}

export function UsageAgentTypeTable({ window }: { window: UsageWindow }) {
  const agentTypes = window.tokenDetails?.agentTypes;
  const rows: BreakdownTableRow[] = agentTypes?.coverage === "unavailable"
    ? []
    : agentTypes?.rows
      .map((row) => ({
        key: row.agentType,
        label: formatAgentTypeLabel(row.agentType),
        totalTokens: row.totalTokens,
        input: row.input,
        output: row.output,
        cacheRead: row.cacheRead,
        estimatedCost: row.estimatedCost,
      }))
      .toSorted((a, b) => b.totalTokens - a.totalTokens || a.label.localeCompare(b.label, activeLocale())) ?? [];
  return <TokenBreakdownTable
    window={window}
    coverage={agentTypes?.coverage}
    rows={rows}
    title={t("computer.usage.agentTypeUsage")}
    firstColumnLabel={t("computer.usage.agentType")}
    emptyKey="computer.usage.agentTypesEmpty"
    unavailableKey="computer.usage.agentTypesUnavailable"
    partialKey="computer.usage.agentTypesPartial"
    regionAttr="agentType"
    tableAttr="agentType"
    shareAttr="agentType"
  />;
}

export function UsageModelPanel({ windows }: { windows: Record<ShortPeriod, UsageWindow> }) {
  const [period, setPeriod] = useState<ShortPeriod>("1");
  const [open, setOpen] = useState(true);
  const window = windows[period];
  return <UsagePeriodSection kind="models" heading={t("computer.usage.modelUsage")} periods={shortUsagePeriods} period={period} onPeriodChange={setPeriod} window={window}
    open={open} onToggle={() => setOpen((current) => !current)}
    hint={<InfoHint label={t("computer.usage.costHelp")}>{t("computer.usage.costHint")}</InfoHint>}>
    <UsageModelTable window={window} />
  </UsagePeriodSection>;
}
