import { Fragment, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { UsageWindow } from "@/lib/local-usage-view";
import { activeLocale, t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { InfoHint } from "./InfoHint";
import { UsagePeriodSection, shortUsagePeriods } from "./LocalUsageTables";
import { compactMetricText, metricText } from "./LocalUsageValues";
import { CostAmount, ShareBar, usableCost } from "./LocalUsageModels";

const tableCell = "px-2 py-2 text-start align-top";
const numericCell = `${tableCell} whitespace-nowrap`;

type ShortPeriod = typeof shortUsagePeriods[number];

function optionalMetric(value: number | null) {
  return value === null ? "—" : metricText(value);
}

function optionalCacheMetric(cacheRead: number | null, input: number | null, percent: Intl.NumberFormat) {
  if (cacheRead === null) return { text: "—", rate: null };
  const denominator = input !== null ? cacheRead + input : 0;
  const rate = denominator > 0 ? percent.format(cacheRead / denominator) : null;
  return { text: compactMetricText(cacheRead), rate };
}

export function UsageTeamTable({ window }: { window: UsageWindow }) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const teams = window.tokenDetails?.teams;
  const rows = teams?.coverage === "unavailable"
    ? []
    : teams?.rows.toSorted((a, b) => b.totalTokens - a.totalTokens || a.teamName.localeCompare(b.teamName, activeLocale())) ?? [];
  const unattributed = teams?.coverage !== "unavailable" && teams?.unattributed && teams.unattributed.totalTokens > 0
    ? teams.unattributed
    : null;
  const percent = new Intl.NumberFormat(activeLocale(), { style: "percent", maximumFractionDigits: 1 });
  const title = t("computer.usage.teamUsage");
  const estimate = window.tokenDetails?.estimatedCost;
  const rawTotal = usableCost(estimate);
  const costEntries = [
    ...rows.map((row) => row.estimatedCost),
    ...(unattributed ? [unattributed.estimatedCost] : []),
  ];
  const teamCostTotal = costEntries.reduce((total, entry) => total + (usableCost(entry) ?? 0), 0);
  const matchingScope = estimate?.coverage === "partial" ||
    (teams?.coverage === "ready" && costEntries.every((entry) => entry.coverage === "ready" && usableCost(entry) !== null));
  const comparableTotal = rawTotal !== null && rawTotal > 0 && matchingScope &&
    Math.abs(rawTotal - teamCostTotal) <= rawTotal * Number.EPSILON * Math.max(1, costEntries.length) ? rawTotal : null;
  const columns = [
    t("computer.usage.teamName"),
    t("computer.usage.modelTotalTokens"),
    t("computer.usage.cachedInput"),
    t("computer.usage.freshInput"),
    t("computer.usage.output"),
    t("computer.usage.estimatedCost"),
  ];

  const renderMetrics = (
    item: {
      totalTokens: number;
      input: number | null;
      output: number | null;
      cacheRead: number | null;
      estimatedCost: NonNullable<UsageWindow["tokenDetails"]>["estimatedCost"];
    },
    { isMember = false }: { isMember?: boolean } = {},
  ) => {
    const total = window.totalTokens;
    const share = window.tokenCoverage !== "unavailable" && total !== null && total > 0 && item.totalTokens <= total
      ? item.totalTokens / total
      : null;
    const usd = usableCost(item.estimatedCost);
    const costShare = comparableTotal !== null && usd !== null ? Math.min(1, usd / comparableTotal) : null;
    const estimatedShare = costShare === null ? null : percent.format(costShare);
    const costShareLabel = estimatedShare === null ? undefined : t(
      estimate?.coverage === "partial" ? "computer.usage.recordedCostShare" : "computer.usage.estimatedCostShare",
      { share: estimatedShare },
    );
    const cache = optionalCacheMetric(item.cacheRead, item.input, percent);

    return <>
      <td className={cn(numericCell, isMember && "text-ink-secondary")}>
        {metricText(item.totalTokens)}
        <div data-usage-team-share className="mt-0.5 text-ink-secondary">
          {share === null ? t("computer.usage.shareUnavailable") : <>
            <span className="sr-only">{t("computer.usage.tokenShare")}{" "}</span>{percent.format(share)}
            {!isMember && <ShareBar share={share} />}
          </>}
        </div>
      </td>
      <td className={cn(numericCell, isMember && "text-ink-secondary")}>
        {cache.text}
        {cache.rate !== null && <span data-usage-cache-rate className="text-ink-secondary"> ({cache.rate})</span>}
      </td>
      <td className={cn(numericCell, isMember && "text-ink-secondary")}>{optionalMetric(item.input)}</td>
      <td className={cn(numericCell, isMember && "text-ink-secondary")}>{optionalMetric(item.output)}</td>
      <td className={numericCell}>
        <CostAmount estimate={item.estimatedCost} />
        {costShare !== null && <div data-usage-cost-share title={costShareLabel} className="mt-0.5 text-ink-secondary">
          <span aria-hidden="true">{estimatedShare}</span><span className="sr-only">{costShareLabel}</span>
          {!isMember && <ShareBar share={costShare} />}
        </div>}
      </td>
    </>;
  };

  if (rows.length === 0 && !unattributed) {
    return <p className="text-[14px] text-ink-secondary">
      {t(teams?.coverage === "ready" && window.totalTokens === 0 ? "computer.usage.teamsEmpty" : "computer.usage.teamsUnavailable")}
    </p>;
  }

  return <div
    role="region"
    aria-label={title}
    tabIndex={0}
    data-usage-team-table-region
    className="overflow-x-auto rounded-lg border border-hairline/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60"
  >
    <table className="w-full text-[13px] tabular-nums" data-usage-team-table>
      <caption className="sr-only">
        {title}
        {teams?.coverage === "partial" && ` · ${t("computer.usage.teamsPartial")}`}
        {window.tokenCoverage === "partial" && ` · ${t("computer.usage.recordedShare")}`}
      </caption>
      <thead className="bg-inset text-ink-secondary"><tr>
        {columns.map((label) => <th key={label} scope="col" className={cn(numericCell, "font-medium")}>{label}</th>)}
      </tr></thead>
      <tbody className="divide-y divide-hairline/60 text-ink">
        {rows.map((row) => {
          const isExpanded = Boolean(expanded[row.teamId]);
          const sortedMembers = row.members.toSorted(
            (a, b) => b.totalTokens - a.totalTokens || a.name.localeCompare(b.name, activeLocale()),
          );
          const hasMembers = sortedMembers.length > 0;
          return <Fragment key={row.teamId}>
            <tr data-usage-team-row={row.teamId}>
              <th scope="row" dir="auto" className={cn(tableCell, "w-[22%] min-w-44 font-medium [overflow-wrap:anywhere]")}>
                {hasMembers ? <button
                  type="button"
                  aria-expanded={isExpanded}
                  data-usage-team-toggle={row.teamId}
                  onClick={() => setExpanded((prev) => ({ ...prev, [row.teamId]: !prev[row.teamId] }))}
                  className="inline-flex min-h-6 items-center gap-1 rounded text-start outline-none hover:text-ink-secondary focus-visible:ring-2 focus-visible:ring-accent/60"
                >
                  <ChevronRight
                    size={14}
                    aria-hidden="true"
                    className={cn("shrink-0 transition-transform motion-reduce:transition-none", isExpanded && "rotate-90")}
                  />
                  <span>{row.teamName}</span>
                </button> : row.teamName}
              </th>
              {renderMetrics(row)}
            </tr>
            {isExpanded && sortedMembers.map((member) => <tr
              key={`${row.teamId}:${member.id}`}
              data-usage-team-member={`${row.teamId}:${member.id}`}
              className="bg-inset/40"
            >
              <th scope="row" dir="auto" className={cn(tableCell, "ps-7 font-normal text-ink-secondary [overflow-wrap:anywhere]")}>
                {member.name}
              </th>
              {renderMetrics(member, { isMember: true })}
            </tr>)}
          </Fragment>;
        })}
        {unattributed && <tr data-usage-team-unattributed className="bg-inset/25">
          <th scope="row" className={cn(tableCell, "w-[22%] min-w-44 font-medium text-ink-secondary")}>
            <div>{t("computer.usage.tokenUnattributed")}</div>
            <div className="mt-0.5 text-[12px] font-normal text-ink-tertiary">{t("computer.usage.teamUnattributedHint")}</div>
          </th>
          {renderMetrics(unattributed)}
        </tr>}
      </tbody>
    </table>
  </div>;
}

export function UsageTeamPanel({ windows }: { windows: Record<ShortPeriod, UsageWindow> }) {
  const [period, setPeriod] = useState<ShortPeriod>("1");
  const [open, setOpen] = useState(true);
  const window = windows[period];
  return <UsagePeriodSection
    kind="teams"
    heading={t("computer.usage.teamUsage")}
    periods={shortUsagePeriods}
    period={period}
    onPeriodChange={setPeriod}
    window={window}
    open={open}
    onToggle={() => setOpen((current) => !current)}
    hint={<InfoHint label={t("computer.usage.teamAttributionHelp")}>{t("computer.usage.teamAttributionHint")}</InfoHint>}
  >
    <UsageTeamTable window={window} />
  </UsagePeriodSection>;
}
