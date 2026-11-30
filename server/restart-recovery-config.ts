import { z } from "zod";

export const RESTART_RECOVERY_DEFAULTS = {
  enabled: true,
  maxAutoRecoveries: 1,
  maxAgeHours: 4,
} as const;

export interface RestartRecoveryConfig {
  enabled: boolean;
  maxAutoRecoveries: number;
  maxAgeHours: number;
}

export const restartRecoveryConfigSchema = z.object({
  enabled: z.boolean().optional(),
  maxAutoRecoveries: z.number().int().min(0).max(5).optional(),
  maxAgeHours: z.number().finite().min(0.1).max(168).optional(),
}).strict();

export const restartRecoveryPatchSchema = z.object({
  enabled: z.boolean().nullable().optional(),
  maxAutoRecoveries: z.number().int().min(0).max(5).nullable().optional(),
  maxAgeHours: z.number().finite().min(0.1).max(168).nullable().optional(),
}).strict();

export type RestartRecoverySection = z.infer<typeof restartRecoveryConfigSchema>;
export type RestartRecoveryPatch = z.infer<typeof restartRecoveryPatchSchema>;

function parseEnvBoolean(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") return false;
  return undefined;
}

function parseEnvInt(raw: string | undefined, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < min || n > max) return undefined;
  return n;
}

function parseEnvNumber(raw: string | undefined, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < min || n > max) return undefined;
  return n;
}

export function restartRecoveryEnvPatch(env: NodeJS.ProcessEnv = process.env): RestartRecoverySection | undefined {
  const enabled = parseEnvBoolean(env.OMB_RESTART_RECOVERY_ENABLED);
  const maxAutoRecoveries = parseEnvInt(env.OMB_RESTART_RECOVERY_MAX_ATTEMPTS, 0, 5);
  const maxAgeHours = parseEnvNumber(env.OMB_RESTART_RECOVERY_MAX_AGE_HOURS, 0.1, 168);
  if (enabled === undefined && maxAutoRecoveries === undefined && maxAgeHours === undefined) return undefined;
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(maxAutoRecoveries !== undefined ? { maxAutoRecoveries } : {}),
    ...(maxAgeHours !== undefined ? { maxAgeHours } : {}),
  };
}

export function resolveRestartRecoveryConfig(
  cfg?: { restartRecovery?: RestartRecoverySection },
  env?: NodeJS.ProcessEnv,
): RestartRecoveryConfig {
  const envPatch = env ? restartRecoveryEnvPatch(env) : undefined;
  const merged = {
    ...cfg?.restartRecovery,
    ...envPatch,
  };
  return {
    enabled: merged.enabled ?? RESTART_RECOVERY_DEFAULTS.enabled,
    maxAutoRecoveries: merged.maxAutoRecoveries ?? RESTART_RECOVERY_DEFAULTS.maxAutoRecoveries,
    maxAgeHours: merged.maxAgeHours ?? RESTART_RECOVERY_DEFAULTS.maxAgeHours,
  };
}
