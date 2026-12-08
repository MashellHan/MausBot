import type {
  LocalUsageAgentTokenRow, LocalUsageCoverage, LocalUsageTeamBreakdown,
  LocalUsageTeamMemberRow, LocalUsageTeamRow, LocalUsageTeamUnattributed,
  LocalUsageTrendDay, LocalUsageWindow,
} from "../shared/local-dashboard.ts";
import { redactSecretsInText } from "../shared/redact.ts";
import {
  createLocalTokenProjector, sameTokenAmounts, validateModelRows,
  type DailyTokenObservation, type ModelObservation, type TokenAmounts,
} from "./local-usage-models.ts";

const MAX_DAILY_AGENTS = 64;
const MAX_LABEL_LENGTH = 120;
const FIELDS = ["input", "output", "cacheRead"] as const;

export interface RetainedAgentTokenRow extends LocalUsageAgentTokenRow {
  models?: ModelObservation[];
}

function cleanLabel(value: unknown): string | null {
  if (typeof value !== "string" || !value.length || value.length > MAX_LABEL_LENGTH) return null;
  if (value.trim() !== value) return null;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return null;
  }
  return redactSecretsInText(value) === value ? value : null;
}

export function retainedAgentTokens(
  raw: unknown,
  dayTotalTokens: number,
  dayTotals?: TokenAmounts,
): RetainedAgentTokenRow[] | undefined {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_DAILY_AGENTS) return undefined;
  if (!Number.isSafeInteger(dayTotalTokens) || dayTotalTokens < 0) return undefined;
  const seen = new Set<string>();
  const result: RetainedAgentTokenRow[] = [];
  let sum = 0;
  const splitSums = { input: 0, output: 0, cacheRead: 0 };
  for (const candidate of raw) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
    const row = candidate as Record<string, unknown>;
    const id = cleanLabel(row.id);
    const name = cleanLabel(row.name);
    const teamId = cleanLabel(row.teamId);
    const teamName = cleanLabel(row.teamName);
    const totalTokens = row.totalTokens;
    if (!id || !name || !teamId || !teamName || !Number.isSafeInteger(totalTokens) || (totalTokens as number) < 0) {
      return undefined;
    }
    const key = JSON.stringify([teamId, id, name]);
    if (seen.has(key)) return undefined;
    seen.add(key);
    sum += totalTokens as number;
    if (!Number.isSafeInteger(sum) || sum > dayTotalTokens) return undefined;

    const hasSplit = FIELDS.some((field) => row[field] !== undefined);
    const clean: RetainedAgentTokenRow = { id, name, teamId, teamName, totalTokens: totalTokens as number };
    if (hasSplit) {
      if (!FIELDS.every((field) => Number.isSafeInteger(row[field]) && (row[field] as number) >= 0)) return undefined;
      const input = row.input as number;
      const output = row.output as number;
      const cacheRead = row.cacheRead as number;
      if (input + output + cacheRead !== totalTokens) return undefined;
      splitSums.input += input;
      splitSums.output += output;
      splitSums.cacheRead += cacheRead;
      if (dayTotals && (splitSums.input > dayTotals.input || splitSums.output > dayTotals.output || splitSums.cacheRead > dayTotals.cacheRead)) {
        return undefined;
      }
      clean.input = input;
      clean.output = output;
      clean.cacheRead = cacheRead;
      if (row.models !== undefined) {
        const models = validateModelRows(row.models, { input, output, cacheRead });
        if (!models || models.length === 0) return undefined;
        clean.models = models;
      }
    } else if (row.models !== undefined) {
      return undefined;
    }
    result.push(clean);
  }
  return result;
}

export function publicAgentTokens(rows: RetainedAgentTokenRow[]): LocalUsageAgentTokenRow[] {
  return rows.map(({ models: _models, ...rest }) => rest);
}

function sumModelAmounts(models: ModelObservation[]): TokenAmounts {
  return models.reduce(
    (acc, row) => ({
      input: acc.input + row.input,
      output: acc.output + row.output,
      cacheRead: acc.cacheRead + row.cacheRead,
    }),
    { input: 0, output: 0, cacheRead: 0 },
  );
}

export function buildTeamBreakdown(
  window: LocalUsageWindow,
  windowDays: LocalUsageTrendDay[],
  recentObservations: Map<string, DailyTokenObservation>,
  recentAgentRows: Map<string, RetainedAgentTokenRow[]>,
  projectTokens: ReturnType<typeof createLocalTokenProjector>,
): LocalUsageTeamBreakdown {
  if (window.tokenCoverage === "unavailable") {
    return { coverage: "unavailable", rows: [] };
  }

  interface MemberAcc {
    id: string;
    name: string;
    totalTokens: number;
    input: number;
    output: number;
    cacheRead: number;
    splitComplete: boolean;
    models: ModelObservation[];
    modelsComplete: boolean;
  }

  interface TeamAcc {
    teamId: string;
    teamName: string;
    totalTokens: number;
    input: number;
    output: number;
    cacheRead: number;
    splitComplete: boolean;
    models: ModelObservation[];
    modelsComplete: boolean;
    members: Map<string, MemberAcc>;
  }

  const teamsMap = new Map<string, TeamAcc>();
  let allAttributedHaveSplits = true;
  let allDaysWithTokensQualified = true;
  let attributedTotal = 0;
  let attributedInput = 0;
  let attributedOutput = 0;
  let attributedCacheRead = 0;
  const unattributedModels: ModelObservation[] = [];
  let unattributedModelsComplete = true;
  let windowObsInput = 0;
  let windowObsOutput = 0;
  let windowObsCacheRead = 0;
  let windowSplitsComplete = true;

  for (const dayRow of windowDays) {
    if (dayRow.tokenStatus === "unavailable" || dayRow.totalTokens === null) continue;
    const dayObs = recentObservations.get(dayRow.day);
    if (dayObs) {
      windowObsInput += dayObs.input;
      windowObsOutput += dayObs.output;
      windowObsCacheRead += dayObs.cacheRead;
    } else {
      windowSplitsComplete = false;
    }

    const agentRows = recentAgentRows.get(dayRow.day);
    if (!agentRows || agentRows.length === 0) {
      if (dayRow.totalTokens > 0) {
        if (dayObs && sameTokenAmounts(sumModelAmounts(dayObs.models), dayObs)) {
          unattributedModels.push(...dayObs.models);
        } else {
          unattributedModelsComplete = false;
          allDaysWithTokensQualified = false;
        }
      }
      continue;
    }

    let dayAttributedTotal = 0;
    const dayAttributedModelMap = new Map<string, ModelObservation>();
    let dayModelsComplete = Boolean(dayObs && sameTokenAmounts(sumModelAmounts(dayObs.models), dayObs));

    for (const row of agentRows) {
      dayAttributedTotal += row.totalTokens;
      attributedTotal += row.totalTokens;
      const hasSplit = row.input !== undefined && row.output !== undefined && row.cacheRead !== undefined;
      if (hasSplit) {
        attributedInput += row.input!;
        attributedOutput += row.output!;
        attributedCacheRead += row.cacheRead!;
      } else {
        allAttributedHaveSplits = false;
        allDaysWithTokensQualified = false;
      }

      const rowModels = row.models ?? [];
      const rowModelsComplete =
        row.totalTokens === 0 ||
        (hasSplit &&
          rowModels.length > 0 &&
          sameTokenAmounts(sumModelAmounts(rowModels), {
            input: row.input!,
            output: row.output!,
            cacheRead: row.cacheRead!,
          }));
      if (!rowModelsComplete) dayModelsComplete = false;

      if (rowModels.length > 0) {
        for (const m of rowModels) {
          const key = `${m.provider}\0${m.model}`;
          const prev = dayAttributedModelMap.get(key);
          if (prev) {
            prev.input += m.input;
            prev.output += m.output;
            prev.cacheRead += m.cacheRead;
          } else {
            dayAttributedModelMap.set(key, { ...m });
          }
        }
      }

      let team = teamsMap.get(row.teamId);
      if (!team) {
        team = {
          teamId: row.teamId,
          teamName: row.teamName,
          totalTokens: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          splitComplete: true,
          models: [],
          modelsComplete: true,
          members: new Map(),
        };
        teamsMap.set(row.teamId, team);
      } else {
        team.teamName = row.teamName;
      }

      team.totalTokens += row.totalTokens;
      if (hasSplit) {
        team.input += row.input!;
        team.output += row.output!;
        team.cacheRead += row.cacheRead!;
      } else {
        team.splitComplete = false;
      }
      if (!rowModelsComplete) team.modelsComplete = false;
      team.models.push(...rowModels);

      const memberKey = `${row.id}\0${row.name}`;
      let member = team.members.get(memberKey);
      if (!member) {
        member = {
          id: row.id,
          name: row.name,
          totalTokens: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          splitComplete: true,
          models: [],
          modelsComplete: true,
        };
        team.members.set(memberKey, member);
      }
      member.totalTokens += row.totalTokens;
      if (hasSplit) {
        member.input += row.input!;
        member.output += row.output!;
        member.cacheRead += row.cacheRead!;
      } else {
        member.splitComplete = false;
      }
      if (!rowModelsComplete) member.modelsComplete = false;
      member.models.push(...rowModels);
    }

    const dayUnattributed = dayRow.totalTokens - dayAttributedTotal;
    if (dayUnattributed > 0) {
      if (dayModelsComplete && dayObs) {
        const dayModelMap = new Map<string, ModelObservation>();
        for (const m of dayObs.models) {
          const key = `${m.provider}\0${m.model}`;
          const prev = dayModelMap.get(key);
          if (prev) {
            prev.input += m.input;
            prev.output += m.output;
            prev.cacheRead += m.cacheRead;
          } else {
            dayModelMap.set(key, { ...m });
          }
        }
        let covered = true;
        for (const [key, attr] of dayAttributedModelMap) {
          const total = dayModelMap.get(key);
          if (!total || total.input < attr.input || total.output < attr.output || total.cacheRead < attr.cacheRead) {
            covered = false;
            break;
          }
          total.input -= attr.input;
          total.output -= attr.output;
          total.cacheRead -= attr.cacheRead;
        }
        if (covered) {
          for (const rem of dayModelMap.values()) {
            if (rem.input + rem.output + rem.cacheRead > 0) unattributedModels.push(rem);
          }
        } else {
          unattributedModelsComplete = false;
        }
      } else {
        unattributedModelsComplete = false;
      }
    }
  }

  const windowReady = window.tokenCoverage === "ready";
  const rows: LocalUsageTeamRow[] = [...teamsMap.values()]
    .map((team) => {
      const members: LocalUsageTeamMemberRow[] = [...team.members.values()]
        .map((member) => ({
          id: member.id,
          name: member.name,
          totalTokens: member.totalTokens,
          input: member.splitComplete ? member.input : null,
          output: member.splitComplete ? member.output : null,
          cacheRead: member.splitComplete ? member.cacheRead : null,
          estimatedCost: projectTokens.estimateModels(member.models, windowReady && member.modelsComplete),
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      return {
        teamId: team.teamId,
        teamName: team.teamName,
        totalTokens: team.totalTokens,
        input: team.splitComplete ? team.input : null,
        output: team.splitComplete ? team.output : null,
        cacheRead: team.splitComplete ? team.cacheRead : null,
        estimatedCost: projectTokens.estimateModels(team.models, windowReady && team.modelsComplete),
        members,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || a.teamName.localeCompare(b.teamName) || a.teamId.localeCompare(b.teamId));

  let unattributed: LocalUsageTeamUnattributed | undefined;
  let unattributedComplete = true;
  const windowTotal = window.totalTokens ?? 0;
  if (window.totalTokens !== null && windowTotal > attributedTotal) {
    const unattributedTotal = windowTotal - attributedTotal;
    const resInput = windowObsInput - attributedInput;
    const resOutput = windowObsOutput - attributedOutput;
    const resCacheRead = windowObsCacheRead - attributedCacheRead;
    const canComputeResidualSplit =
      windowSplitsComplete &&
      allAttributedHaveSplits &&
      resInput >= 0 &&
      resOutput >= 0 &&
      resCacheRead >= 0 &&
      resInput + resOutput + resCacheRead === unattributedTotal;
    const unattributedModelSum = sumModelAmounts(unattributedModels);
    const unattributedModelsSumTokens =
      unattributedModelSum.input + unattributedModelSum.output + unattributedModelSum.cacheRead;
    unattributedComplete =
      unattributedModelsComplete &&
      unattributedModels.length > 0 &&
      unattributedModelsSumTokens === unattributedTotal &&
      (!canComputeResidualSplit ||
        sameTokenAmounts(unattributedModelSum, {
          input: resInput,
          output: resOutput,
          cacheRead: resCacheRead,
        }));
    unattributed = {
      totalTokens: unattributedTotal,
      input: canComputeResidualSplit ? resInput : null,
      output: canComputeResidualSplit ? resOutput : null,
      cacheRead: canComputeResidualSplit ? resCacheRead : null,
      estimatedCost: projectTokens.estimateModels(unattributedModels, windowReady && unattributedComplete),
    };
  }

  const coverage: LocalUsageCoverage =
    windowReady &&
    (windowTotal === 0 ||
      (windowSplitsComplete &&
        allDaysWithTokensQualified &&
        (unattributed === undefined || (unattributedComplete && unattributed.input !== null))))
      ? "ready"
      : rows.length > 0 || unattributed !== undefined
        ? "partial"
        : "unavailable";

  return {
    coverage,
    rows,
    ...(unattributed !== undefined ? { unattributed } : {}),
  };
}
