import type { InstanceInfo, ModelSelection } from "@/state/store";
import type { ModelVariantOption } from "../../shared/runtime-events";
import type { EffortLevel } from "../../shared/wire";
import type { LocaleKey } from "@/locales";
import { t } from "./i18n";
import { engineDisplayName, SIGN_IN_FAMILY_LABEL, signInFamily } from "./engine-rail";
import { pickerModelEffortLevels } from "./model-choices";
import { displayModelLabel } from "./model-friendly";
import { modelOptionLabel } from "./model-label";

type ModelOption = InstanceInfo["models"]["options"][number];

export const AGENT_TYPE_LABELS: Readonly<Record<string, string>> = {
  antigravityAgent: "Antigravity",
  cerebras: "Cerebras",
  claudeAgent: "Claude",
  clineAgent: "Cline",
  codex: "Codex",
  commandCodeAgent: "Command Code",
  copilotAgent: "GitHub Copilot",
  cursorAgent: "Cursor",
  customAcp: "Custom (ACP)",
  deepseekAgent: "DeepSeek Harness",
  devinAgent: "Devin",
  droidAgent: "Droid",
  freehandAgent: "Freehand",
  geminiAgent: "Gemini",
  greenference: "Greenference",
  grok: "Grok (API)",
  grokAgent: "Grok",
  groq: "Groq",
  hermesAgent: "Hermes",
  kimiAgent: "Kimi",
  kiroAgent: "Kiro",
  meta: "Meta Muse (API)",
  minimax: "MiniMax (API)",
  minimaxCodeAgent: "MiniMax Code",
  mistral: "Mistral (API)",
  mistralVibeAgent: "Mistral (Vibe)",
  modelgo: "ModelGo (API)",
  museCode: "Muse Code",
  ompAgent: "OMP",
  "openai-compat": "OpenAI-compatible",
  opencodeGo: "OpenCode",
  piAgent: "pi",
  qoderAgent: "Qoder",
  qwenAgent: "Qwen",
};

/** Human-readable Agent Type label for a driver kind, or undefined when unknown. */
export function agentTypeLabel(driverKind: string | undefined): string | undefined {
  if (!driverKind) return undefined;
  return Object.hasOwn(AGENT_TYPE_LABELS, driverKind) ? AGENT_TYPE_LABELS[driverKind] : undefined;
}

function startsWithAgentType(text: string, agentType: string): boolean {
  const normalizedText = text.trim().toLowerCase();
  const normalizedType = agentType.trim().toLowerCase();
  if (!normalizedText || !normalizedType || !normalizedText.startsWith(normalizedType)) return false;
  if (normalizedText.length === normalizedType.length) return true;
  return /[\s·/(-]/u.test(normalizedText.charAt(normalizedType.length));
}

const CHAT_ENGINE_VARIANTS: Readonly<Record<string, LocaleKey>> = {
  off: "model.effort.off",
  on: "model.variant.on",
  none: "model.effort.none",
  low: "model.effort.low",
  medium: "model.effort.medium",
  high: "model.effort.high",
  xhigh: "model.effort.xhigh",
  max: "model.effort.max",
};

const GENERIC_ROUTE_LABEL = /^(?:antigravity|freehand|local connection|unknown connection)(?:\s*\([^)]*\))?$/iu;
const LOCAL_SUFFIX = /\s*\(local\)\s*$/iu;
const MIDDLE_DOT_PREFIX = /^([^·]+?)\s*·\s*(.+)$/u;
const VIA_SUFFIX = /^(.+?)\s+via\s+([^()]+?)$/iu;
const PAREN_SUFFIX = /^(.+?)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)\s*$/u;
const NON_ROUTE_PARENS = /^(?:\d+[kmb]|1m|2m|plan|fast|thinking|preview|latest|free|beta|alpha|experimental|carbon|neon|argon|legacy|ollama|omlx|lm studio|exo|unsloth|rapid-mlx)$/iu;

function providerNameOf(instance: InstanceInfo): string {
  const family = signInFamily(instance);
  if (family) return SIGN_IN_FAMILY_LABEL[family];
  if (instance.access !== "api") return engineDisplayName(instance);
  return engineDisplayName(instance).replace(/\s*\((?:API key|API|chave de API)\)$/i, "") || engineDisplayName(instance);
}

export function variantDisplayLabel(option: ModelVariantOption, driverKind?: string): string {
  if (option.id === "default" && driverKind === "opencodeGo") return t("model.variant.openCodeDefault");
  return driverKind === "openai-compat" && Object.hasOwn(CHAT_ENGINE_VARIANTS, option.id)
    ? t(CHAT_ENGINE_VARIANTS[option.id]!)
    : option.label;
}

export function effortDisplayLabel(level: EffortLevel, unavailable = false): string {
  const label = t(`model.effort.${level}` as Parameters<typeof t>[0]);
  return unavailable ? `${label} (${t("model.variant.unavailable")})` : label;
}

function cleanRouteLabel(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.replace(LOCAL_SUFFIX, "").trim();
  if (!normalized || GENERIC_ROUTE_LABEL.test(trimmed) || GENERIC_ROUTE_LABEL.test(normalized)) return undefined;
  if (/^[a-z][a-z0-9]*$/u.test(normalized) && !NON_ROUTE_PARENS.test(normalized)) {
    return normalized.charAt(0).toUpperCase() + normalized.slice(1);
  }
  return normalized;
}

function sameText(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
}

export function stripEmbeddedModelRoute(rawLabel: string, routeHint?: string): { name: string; parsedRoute?: string } {
  const trimmed = rawLabel.trim();
  if (!trimmed) return { name: trimmed };

  const dotMatch = MIDDLE_DOT_PREFIX.exec(trimmed);
  if (dotMatch) {
    const prefix = cleanRouteLabel(dotMatch[1]);
    const rest = dotMatch[2]!.trim();
    if (prefix && rest && (sameText(prefix, routeHint) || !/\d/.test(prefix))) {
      return { name: rest, parsedRoute: prefix };
    }
  }

  const viaMatch = VIA_SUFFIX.exec(trimmed);
  if (viaMatch) {
    const rest = viaMatch[1]!.trim();
    const route = cleanRouteLabel(viaMatch[2]);
    if (rest && route) return { name: rest, parsedRoute: route };
  }

  const parenMatch = PAREN_SUFFIX.exec(trimmed);
  if (parenMatch) {
    const rest = parenMatch[1]!.trim();
    const inside = parenMatch[2]!.trim();
    const cleaned = cleanRouteLabel(inside);
    const localInject = NON_ROUTE_PARENS.test(inside) && !/\(local\)$/iu.test(inside);
    if (
      rest
      && cleaned
      && !localInject
      && (
        sameText(cleaned, routeHint)
        || /\(local\)$/iu.test(inside)
        || Boolean(routeHint && sameText(inside, routeHint))
      )
    ) {
      return { name: rest, parsedRoute: cleaned };
    }
  }

  return { name: trimmed };
}

function routeHintOf(option: Pick<ModelOption, "id" | "providerRoute"> | undefined): string | undefined {
  const route = option?.providerRoute;
  if (route && (route.provenance === "configured" || route.provenance === "local")) {
    return cleanRouteLabel(route.label);
  }
  const codexSep = option?.id.indexOf("::") ?? -1;
  if (codexSep > 0) {
    const slug = option!.id.slice(0, codexSep);
    if (!NON_ROUTE_PARENS.test(slug)) return cleanRouteLabel(slug);
  }
  return undefined;
}

/** Model label with driver-specific route wrappers removed, for menus that already show the route/provider separately. */
export function cleanModelOptionLabel(option: Pick<ModelOption, "id" | "label" | "providerRoute">): string {
  return stripEmbeddedModelRoute(modelOptionLabel(option), routeHintOf(option)).name;
}

function resolveRoute(
  instance: InstanceInfo | undefined,
  option: ModelOption | undefined,
  parsedRoute: string | undefined,
): string | undefined {
  const route = option?.providerRoute;
  const fromRoute = route && (route.provenance === "configured" || route.provenance === "local")
    ? cleanRouteLabel(route.label)
    : undefined;
  const candidate = fromRoute && parsedRoute && sameText(fromRoute, parsedRoute) && /^[a-z0-9._-]+$/u.test(fromRoute) && !/^[a-z0-9._-]+$/u.test(parsedRoute)
    ? parsedRoute
    : fromRoute ?? parsedRoute;
  if (!candidate) return undefined;
  if (instance) {
    const provider = providerNameOf(instance);
    if (sameText(candidate, provider) || sameText(candidate, instance.displayName)) return undefined;
  }
  return candidate;
}

function resolveDefaultVariant(
  instance: InstanceInfo | undefined,
  option: ModelOption | undefined,
): ModelVariantOption | undefined {
  const variants = option?.variants;
  if (!variants?.length) return undefined;
  const medium = variants.find((candidate) => candidate.id.toLowerCase() === "medium");
  if (medium) return medium;
  const explicitDefault = variants.find((candidate) => candidate.id.toLowerCase() === "default");
  if (explicitDefault) return explicitDefault;
  if (instance?.driverKind === "antigravityAgent") return variants[0];
  return undefined;
}

export function resolveModelVariantLabel(
  instance: InstanceInfo | undefined,
  option: ModelOption | undefined,
  variant: string | undefined,
  includeDefault = true,
): string | undefined {
  const variants = option?.variants;
  if (variant !== undefined) {
    const matched = variants?.find((candidate) => candidate.id === variant);
    if (!matched) return undefined;
    return variantDisplayLabel(matched, instance?.driverKind);
  }
  if (!includeDefault) return undefined;
  const fallback = resolveDefaultVariant(instance, option);
  return fallback ? variantDisplayLabel(fallback, instance?.driverKind) : undefined;
}

export interface FormattedModelDisplay {
  /** Agent Type label for `instance.driverKind` (e.g. "Antigravity", "OpenCode", "Codex"), when known. */
  agentType?: string;
  /** Normalized route name for custom/configured routes (e.g. "Raven"), when distinct from the engine's own provider. */
  route?: string;
  /** Clean model display name without driver-specific route wrappers or tier suffixes. */
  model: string;
  /** Combined `[AgentType · ][Route · ]Model` (`AgentType` only when `includeAgentType` is true and non-redundant). */
  base: string;
  /** Active or default variant/effort tier label (e.g. "Medium", "High", "X-High"). */
  tier?: string;
  /** Canonical full display string (`[AgentType · ][Route · ]Model[ · Tier]`). */
  text: string;
}

export interface ModelDisplayOptions {
  /** Prefix the Agent Type label (e.g. "Antigravity · Raven · Gemini 4 Hydrogen") unless already present (default: false). */
  includeAgentType?: boolean;
  /** Include the resolved model/driver default variant when `selection.variant` is omitted (default: true). */
  includeDefaultVariant?: boolean;
  /** Include explicit `selection.effort` as the tier when the model does not use `variants` (default: true). */
  includeEffort?: boolean;
  /** When `selection.effort` is omitted on an effort-capable model, show "Provider default" (default: false). */
  includeDefaultEffort?: boolean;
}

/** Single source of truth for displaying a bot or thread's selected model, route, and reasoning tier. */
export function formatModelDisplay(
  instance: InstanceInfo | undefined,
  selection: Pick<ModelSelection, "model" | "variant" | "effort">,
  options: ModelDisplayOptions = {},
): FormattedModelDisplay {
  const { includeAgentType = false, includeDefaultVariant = true, includeEffort = true, includeDefaultEffort = false } = options;
  const agentType = agentTypeLabel(instance?.driverKind);
  const option = instance?.models?.options?.find((candidate) => candidate.id === selection.model);
  if (!instance || !option) {
    const base = includeAgentType && agentType && !startsWithAgentType(selection.model, agentType)
      ? `${agentType} · ${selection.model}`
      : selection.model;
    return {
      ...(includeAgentType && agentType ? { agentType } : {}),
      model: selection.model,
      base,
      text: base,
    };
  }

  const rawLabel = modelOptionLabel(option);
  const routeHint = routeHintOf(option);
  const { name: stripped, parsedRoute } = stripEmbeddedModelRoute(rawLabel, routeHint);
  const route = resolveRoute(instance, option, parsedRoute);
  const model = displayModelLabel(stripped, providerNameOf(instance), option.custom || Boolean(route));
  const routeAndModel = route ? `${route} · ${model}` : model;
  const showAgentType = Boolean(
    includeAgentType
    && agentType
    && !(route && sameText(route, agentType))
    && !startsWithAgentType(routeAndModel, agentType),
  );
  const base = showAgentType ? `${agentType} · ${routeAndModel}` : routeAndModel;

  const hasVariants = Boolean(option.variants?.length) || Boolean(instance.capabilities?.modelVariants);
  let tier: string | undefined;
  if (hasVariants) {
    tier = resolveModelVariantLabel(instance, option, selection.variant, includeDefaultVariant);
  } else if (includeEffort) {
    const levels = pickerModelEffortLevels(instance, selection.model);
    if (selection.effort) {
      tier = effortDisplayLabel(selection.effort, !levels.includes(selection.effort));
    } else if (includeDefaultEffort && levels.length > 0) {
      tier = t("settings.newBotEffort.default");
    }
  }

  return {
    ...(includeAgentType && agentType ? { agentType } : {}),
    ...(route ? { route } : {}),
    model,
    base,
    ...(tier ? { tier } : {}),
    text: tier ? `${base} · ${tier}` : base,
  };
}
