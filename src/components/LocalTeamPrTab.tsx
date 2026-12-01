import { useId, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type {
  LocalTeamPrCohort,
  LocalTeamPrSnapshot,
  LocalTeamPrWindowKey,
  LocalTeamPrWindowSummary,
} from "../../shared/local-dashboard";
import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { Select } from "./Select";

const WINDOW_ORDER: readonly LocalTeamPrWindowKey[] = ["7d", "14d", "30d", "60d", "90d", "mtd"];

function formatAsOf(value: number, timeZone = "Asia/Shanghai"): string {
  return new Date(value).toLocaleString(activeLocale(), {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat(activeLocale()).format(value);
}

function formatDecimal(value: number): string {
  return new Intl.NumberFormat(activeLocale(), { maximumFractionDigits: 1 }).format(value);
}

function windowLabel(key: LocalTeamPrWindowKey): string {
  return key === "mtd" ? t("computer.usage.teamPr.windowMtd") : t("computer.usage.teamPr.windowDays", { days: key.slice(0, -1) });
}

export function LocalTeamPrTab({
  snapshot,
  loading,
  refreshing,
  refreshError,
  onRefresh,
}: {
  snapshot: LocalTeamPrSnapshot | null;
  loading?: boolean;
  refreshing?: boolean;
  refreshError?: string | null;
  onRefresh?: () => void;
}) {
  const [selectedScopeId, setSelectedScopeId] = useState<string>("");
  const [selectedCohort, setSelectedCohort] = useState<LocalTeamPrCohort | null>(null);
  const [selectedWindow, setSelectedWindow] = useState<LocalTeamPrWindowKey>("30d");
  const [activeDay, setActiveDay] = useState<string | null>(null);
  const [focusDay, setFocusDay] = useState<string | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const tooltipId = useId();

  const scopes = snapshot?.scopes ?? [];
  const activeScope = useMemo(() => {
    if (!scopes.length) return null;
    return (
      scopes.find((scope) => scope.id === selectedScopeId)
      ?? (snapshot?.defaultScopeId ? scopes.find((scope) => scope.id === snapshot.defaultScopeId) : undefined)
      ?? scopes[0]!
    );
  }, [scopes, selectedScopeId, snapshot?.defaultScopeId]);

  const cohortKey: LocalTeamPrCohort = selectedCohort ?? snapshot?.defaultCohort ?? "fte";
  const cohortData = activeScope?.cohorts[cohortKey] ?? null;

  const activeWindow: LocalTeamPrWindowSummary | null = useMemo(() => {
    if (!cohortData?.windows.length) return null;
    return (
      cohortData.windows.find((win) => win.key === selectedWindow)
      ?? cohortData.windows.find((win) => win.key === "30d")
      ?? cohortData.windows[0]!
    );
  }, [cohortData, selectedWindow]);

  const dailyPoints = useMemo(() => {
    if (!cohortData || !activeWindow) return [];
    const slice = cohortData.daily.filter((point) => point.day >= activeWindow.startDay && point.day <= activeWindow.endDay);
    return slice;
  }, [cohortData, activeWindow]);

  const chartMax = useMemo(
    () => Math.max(1, ...dailyPoints.map((point) => Math.max(point.selfPrs, point.max, point.mean, point.median))),
    [dailyPoints],
  );

  const weekdayFormat = useMemo(
    () => new Intl.DateTimeFormat(activeLocale(), { weekday: "short", timeZone: "UTC" }),
    [],
  );

  const activePoint = dailyPoints.find((point) => point.day === activeDay) ?? null;
  const rovingDay = dailyPoints.some((point) => point.day === focusDay) ? focusDay : dailyPoints[0]?.day;

  const effectiveError = refreshError
    || (snapshot?.error && snapshot.error !== "not_configured" ? snapshot.error : null)
    || (snapshot?.unavailableReason && snapshot.unavailableReason !== "not_configured" ? snapshot.unavailableReason : null);

  return (
    <div data-team-pr-panel className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline/60 bg-card px-3 py-2.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[15px] font-semibold text-ink">{t("computer.usage.teamPr.title")}</h3>
            {snapshot?.status === "stale" && (
              <span className="rounded-md bg-warning/15 px-1.5 py-0.5 text-[11px] font-medium text-warning">
                {t("computer.usage.coverage.partial")}
              </span>
            )}
          </div>
          <p className="text-[12px] text-ink-secondary tabular-nums">
            {snapshot?.asOf != null
              ? t("computer.usage.latestUpdate", { time: formatAsOf(snapshot.asOf, snapshot.timeZone) })
              : t("computer.usage.latestUpdate", { time: "—" })}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {scopes.length > 0 && activeScope && (
            <Select
              size="md"
              aria-label={t("computer.usage.teamPr.scope")}
              value={activeScope.id}
              onChange={(event) => setSelectedScopeId(event.target.value)}
              className="w-40 max-w-full"
            >
              {scopes.map((scope) => (
                <option key={scope.id} value={scope.id}>
                  {scope.label}
                </option>
              ))}
            </Select>
          )}

          <div
            role="group"
            aria-label={t("computer.usage.teamPr.cohort")}
            className="inline-flex rounded-lg border border-hairline/60 bg-inset p-0.5"
          >
            {(["fte", "all"] as const).map((key) => (
              <button
                key={key}
                type="button"
                aria-pressed={cohortKey === key}
                onClick={() => setSelectedCohort(key)}
                className={cn(
                  "min-h-7 rounded-md px-2.5 text-[12px] outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
                  cohortKey === key ? "bg-card font-medium text-ink shadow-xs" : "text-ink-secondary hover:bg-ink/[0.06]",
                )}
              >
                {t(`computer.usage.teamPr.cohort.${key}`)}
              </button>
            ))}
          </div>

          <Select
            size="md"
            aria-label={t("computer.usage.teamPr.timeframe")}
            value={activeWindow?.key ?? selectedWindow}
            onChange={(event) => setSelectedWindow(event.target.value as LocalTeamPrWindowKey)}
            className="w-28 max-w-full"
          >
            {WINDOW_ORDER.map((key) => (
              <option key={key} value={key}>
                {windowLabel(key)}
              </option>
            ))}
          </Select>

          {onRefresh && (
            <button
              type="button"
              data-team-pr-refresh
              disabled={refreshing}
              onClick={onRefresh}
              className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-hairline/70 bg-inset px-2.5 text-[12px] font-medium text-ink hover:bg-raised disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-accent"
            >
              <RefreshCw size={13} className={refreshing ? "animate-spin" : undefined} aria-hidden="true" />
              <span>{t(refreshing ? "computer.usage.teamPr.refreshing" : "activity.refresh")}</span>
            </button>
          )}
        </div>
      </div>

      {effectiveError && (
        <p role="alert" data-team-pr-error className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-[13px] text-ink">
          {t("computer.usage.teamPr.refreshFailed", { message: effectiveError })}
        </p>
      )}

      {loading && !snapshot ? (
        <p role="status" className="text-[14px] text-ink-secondary">
          {t("computer.usage.loading")}
        </p>
      ) : !snapshot || snapshot.status === "unavailable" || !activeWindow ? (
        <div role="status" data-team-pr-unavailable className="rounded-xl border border-hairline/60 bg-card px-4 py-4 text-[14px] text-ink-secondary">
          <p className="font-medium text-ink">{t("computer.usage.teamPr.unavailableTitle")}</p>
          <p className="mt-1 text-[13px] text-ink-secondary">{t("computer.usage.teamPr.unavailableHint")}</p>
        </div>
      ) : (
        <>
          <div data-team-pr-summary className="grid grid-cols-2 gap-2 @min-[42rem]/usage:grid-cols-4">
            <div className="rounded-xl border border-hairline/60 bg-card p-3">
              <div className="text-[12px] text-ink-secondary">{t("computer.usage.teamPr.myPrs")}</div>
              <div className="mt-1 text-[20px] font-semibold tabular-nums text-ink">{formatNumber(activeWindow.self.prs)}</div>
              <div className="mt-0.5 truncate text-[12px] text-ink-secondary" title={activeWindow.self.displayName}>
                {activeWindow.self.alias}
              </div>
            </div>

            <div className="rounded-xl border border-hairline/60 bg-card p-3">
              <div className="text-[12px] text-ink-secondary">{t("computer.usage.teamPr.rank")}</div>
              <div className="mt-1 text-[20px] font-semibold tabular-nums text-ink">
                {activeWindow.self.rank !== null
                  ? t("computer.usage.teamPr.rankValue", {
                    rank: activeWindow.self.rank,
                    total: activeWindow.distribution.memberCount,
                  })
                  : "—"}
              </div>
              <div className="mt-0.5 text-[12px] tabular-nums text-ink-secondary">
                {activeWindow.self.percentile !== null
                  ? t("computer.usage.teamPr.percentileValue", { value: formatDecimal(activeWindow.self.percentile) })
                  : t("computer.usage.teamPr.notInCohort")}
              </div>
            </div>

            <div className="rounded-xl border border-hairline/60 bg-card p-3">
              <div className="text-[12px] text-ink-secondary">{t("computer.usage.teamPr.teamTotal")}</div>
              <div className="mt-1 text-[20px] font-semibold tabular-nums text-ink">
                {formatNumber(activeWindow.distribution.totalPrs)}
              </div>
              <div className="mt-0.5 text-[12px] tabular-nums text-ink-secondary">
                {t("computer.usage.teamPr.activeMembersValue", {
                  active: activeWindow.distribution.activeMemberCount,
                  total: activeWindow.distribution.memberCount,
                })}
              </div>
            </div>

            <div className="rounded-xl border border-hairline/60 bg-card p-3">
              <div className="text-[12px] text-ink-secondary">{t("computer.usage.teamPr.medianMean")}</div>
              <div className="mt-1 text-[20px] font-semibold tabular-nums text-ink">
                {formatDecimal(activeWindow.distribution.median)} / {formatDecimal(activeWindow.distribution.mean)}
              </div>
              <div className="mt-0.5 text-[12px] tabular-nums text-ink-secondary">
                {t("computer.usage.teamPr.maxMinValue", {
                  max: formatNumber(activeWindow.distribution.max),
                  min: formatNumber(activeWindow.distribution.min),
                })}
              </div>
            </div>
          </div>

          <section data-team-pr-trend className="relative rounded-xl border border-hairline/60 bg-card p-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h4 className="text-[14px] font-semibold text-ink">{t("computer.usage.teamPr.dailyTrend")}</h4>
              <span className="text-[12px] tabular-nums text-ink-secondary">
                {activeWindow.startDay} – {activeWindow.endDay}
              </span>
            </div>

            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-ink-secondary">
              <span className="inline-flex items-center gap-1">
                <span aria-hidden="true" className="size-2 rounded-sm bg-accent" />
                {t("computer.usage.teamPr.myPrs")}
              </span>
              <span className="inline-flex items-center gap-1">
                <span aria-hidden="true" className="size-2 rounded-sm bg-ink-secondary/45" />
                {t("computer.usage.teamPr.teamMaxBand")}
              </span>
              <span className="inline-flex items-center gap-1">
                <span aria-hidden="true" className="h-0.5 w-3 bg-success" />
                {t("computer.usage.teamPr.teamMedian")}
              </span>
            </div>

            <div className="relative mt-3 flex h-24 items-end gap-[2px]">
              {dailyPoints.map((point, index) => {
                const maxPct = point.max === 0 ? 0 : Math.max(4, (point.max / chartMax) * 100);
                const selfPct = point.selfPrs === 0 ? 0 : Math.max(5, (point.selfPrs / chartMax) * 100);
                const medianPct = point.median === 0 ? 0 : Math.min(100, (point.median / chartMax) * 100);
                const dateLabel = `${point.day} ${weekdayFormat.format(new Date(`${point.day}T00:00:00Z`))}`;
                return (
                  <button
                    key={point.day}
                    type="button"
                    data-team-pr-day={point.day}
                    ref={(element) => {
                      if (element) buttons.current.set(point.day, element);
                      else buttons.current.delete(point.day);
                    }}
                    tabIndex={point.day === rovingDay ? 0 : -1}
                    aria-label={`${dateLabel}: ${t("computer.usage.teamPr.myPrs")} ${point.selfPrs}, ${t("computer.usage.teamPr.teamMedian")} ${point.median}, ${t("computer.usage.teamPr.teamMax")} ${point.max}`}
                    aria-describedby={activeDay === point.day ? tooltipId : undefined}
                    onMouseEnter={() => setActiveDay(point.day)}
                    onMouseLeave={(event) => {
                      if (document.activeElement !== event.currentTarget) setActiveDay(null);
                    }}
                    onFocus={() => {
                      setFocusDay(point.day);
                      setActiveDay(point.day);
                    }}
                    onBlur={() => setActiveDay(null)}
                    onClick={() => setActiveDay(point.day)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        setActiveDay(null);
                        return;
                      }
                      const next =
                        event.key === "ArrowRight"
                          ? (index + 1) % dailyPoints.length
                          : event.key === "ArrowLeft"
                            ? (index + dailyPoints.length - 1) % dailyPoints.length
                            : event.key === "Home"
                              ? 0
                              : event.key === "End"
                                ? dailyPoints.length - 1
                                : null;
                      if (next === null) return;
                      event.preventDefault();
                      buttons.current.get(dailyPoints[next]!.day)?.focus();
                    }}
                    className="relative flex h-full min-w-0 flex-1 items-end rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                  >
                    <span
                      aria-hidden="true"
                      className="w-full rounded-t-sm bg-ink-secondary/20"
                      style={{ height: `${maxPct}%` }}
                    />
                    {selfPct > 0 && (
                      <span
                        aria-hidden="true"
                        className="absolute inset-x-0 bottom-0 rounded-t-sm bg-accent/85"
                        style={{ height: `${selfPct}%` }}
                      />
                    )}
                    {point.median > 0 && (
                      <span
                        aria-hidden="true"
                        className="absolute inset-x-0 h-[2px] bg-success"
                        style={{ bottom: `${medianPct}%` }}
                      />
                    )}
                  </button>
                );
              })}
            </div>

            {activePoint && (
              <div
                id={tooltipId}
                role="tooltip"
                className="pointer-events-none mt-2 rounded-lg border border-hairline/70 bg-panel px-2.5 py-2 text-[12px] tabular-nums text-ink shadow-sm"
              >
                <div className="font-medium">
                  {activePoint.day} · {weekdayFormat.format(new Date(`${activePoint.day}T00:00:00Z`))}
                </div>
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-ink-secondary">
                  <span>{t("computer.usage.teamPr.myPrs")}: <strong className="text-ink">{activePoint.selfPrs}</strong></span>
                  <span>{t("computer.usage.teamPr.teamTotal")}: <strong className="text-ink">{activePoint.totalPrs}</strong></span>
                  <span>{t("computer.usage.teamPr.teamMedian")}: <strong className="text-ink">{formatDecimal(activePoint.median)}</strong></span>
                  <span>{t("computer.usage.teamPr.teamMean")}: <strong className="text-ink">{formatDecimal(activePoint.mean)}</strong></span>
                  <span>{t("computer.usage.teamPr.teamMax")}: <strong className="text-ink">{activePoint.max}</strong></span>
                  <span>{t("computer.usage.teamPr.teamMin")}: <strong className="text-ink">{activePoint.min}</strong></span>
                </div>
              </div>
            )}
          </section>

          <section data-team-pr-leaderboard className="rounded-xl border border-hairline/60 bg-card p-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h4 className="text-[14px] font-semibold text-ink">{t("computer.usage.teamPr.leaderboard")}</h4>
              <span className="text-[12px] tabular-nums text-ink-secondary">
                {t("computer.usage.teamPr.memberCount", { count: activeWindow.members.length })}
              </span>
            </div>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[460px] text-[13px] tabular-nums">
                <thead className="border-b border-hairline/60 text-ink-secondary">
                  <tr>
                    <th scope="col" className="pb-1.5 pe-2 text-start font-medium">#</th>
                    <th scope="col" className="pb-1.5 pe-3 text-start font-medium">{t("computer.usage.teamPr.colMember")}</th>
                    <th scope="col" className="pb-1.5 pe-3 text-start font-medium">{t("computer.usage.teamPr.colTitle")}</th>
                    <th scope="col" className="pb-1.5 pe-3 text-right font-medium">{t("computer.usage.metric.prs")}</th>
                    <th scope="col" className="pb-1.5 text-right font-medium">{t("computer.usage.teamPr.colActiveDays")}</th>
                  </tr>
                </thead>
                <tbody>
                  {activeWindow.members.map((member, index) => {
                    const isSelf = member.alias.toLowerCase() === activeWindow.self.alias.toLowerCase();
                    return (
                      <tr
                        key={member.alias}
                        data-team-pr-member={member.alias}
                        data-team-pr-self={isSelf ? "true" : undefined}
                        className={cn("border-b border-hairline/30 last:border-b-0", isSelf && "bg-accent/10 font-medium")}
                      >
                        <td className="py-1.5 pe-2 text-start text-ink-secondary">{index + 1}</td>
                        <td className="py-1.5 pe-3 text-start text-ink">
                          <span dir="auto">{member.displayName}</span>
                          <span className="ms-1.5 text-[12px] text-ink-secondary">({member.alias})</span>
                          {member.isVendor && (
                            <span className="ms-1.5 rounded bg-ink-secondary/15 px-1 py-0.5 text-[11px] text-ink-secondary">
                              {t("computer.usage.teamPr.vendorBadge")}
                            </span>
                          )}
                        </td>
                        <td dir="auto" className="py-1.5 pe-3 text-start text-ink-secondary">
                          {member.jobTitle ?? "—"}
                        </td>
                        <td className="py-1.5 pe-3 text-right font-medium text-ink">{formatNumber(member.prs)}</td>
                        <td className="py-1.5 text-right text-ink-secondary">{formatNumber(member.activeDays)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <details data-team-pr-daily className="rounded-xl border border-hairline/60 bg-card p-3">
            <summary className="cursor-pointer select-none text-[14px] font-semibold text-ink">
              {t("computer.usage.teamPr.dailyTable")}
              <span className="ms-2 text-[12px] font-normal tabular-nums text-ink-secondary">
                {activeWindow.startDay} – {activeWindow.endDay}
              </span>
            </summary>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[520px] text-[13px] tabular-nums">
                <thead className="border-b border-hairline/60 text-ink-secondary">
                  <tr>
                    <th scope="col" className="pb-1.5 pe-3 text-start font-medium">{t("computer.usage.day")}</th>
                    <th scope="col" className="pb-1.5 pe-3 text-right font-medium">{t("computer.usage.teamPr.myPrs")}</th>
                    <th scope="col" className="pb-1.5 pe-3 text-right font-medium">{t("computer.usage.teamPr.teamTotal")}</th>
                    <th scope="col" className="pb-1.5 pe-3 text-right font-medium">{t("computer.usage.teamPr.colActive")}</th>
                    <th scope="col" className="pb-1.5 pe-3 text-right font-medium">{t("computer.usage.teamPr.teamMedian")}</th>
                    <th scope="col" className="pb-1.5 pe-3 text-right font-medium">{t("computer.usage.teamPr.teamMean")}</th>
                    <th scope="col" className="pb-1.5 text-right font-medium">{t("computer.usage.teamPr.colMaxMin")}</th>
                  </tr>
                </thead>
                <tbody>
                  {[...dailyPoints].reverse().map((point) => (
                    <tr key={point.day} className="border-b border-hairline/30 last:border-b-0">
                      <td className="py-1.5 pe-3 text-start text-ink">{point.day}</td>
                      <td className="py-1.5 pe-3 text-right font-medium text-ink">{formatNumber(point.selfPrs)}</td>
                      <td className="py-1.5 pe-3 text-right text-ink">{formatNumber(point.totalPrs)}</td>
                      <td className="py-1.5 pe-3 text-right text-ink-secondary">{formatNumber(point.activeMemberCount)}</td>
                      <td className="py-1.5 pe-3 text-right text-ink">{formatDecimal(point.median)}</td>
                      <td className="py-1.5 pe-3 text-right text-ink-secondary">{formatDecimal(point.mean)}</td>
                      <td className="py-1.5 text-right text-ink-secondary">{point.max} / {point.min}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </div>
  );
}
