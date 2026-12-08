import type { LocalUsageAgentTokenRow } from "../shared/local-dashboard.ts";
import { redactSecretsInText } from "../shared/redact.ts";
import { validateModelRows, type ModelObservation, type TokenAmounts } from "./local-usage-models.ts";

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
