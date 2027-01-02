import { z } from "zod";

import { credentialIsConfigured, CREDENTIAL_TARGETS, PROVIDER_CREDENTIAL_TARGETS, type CredentialConfig, type CredentialTargetId } from "../../shared/credential-request.ts";
import { WINDOW_PREFS, COMPOSER_BUTTONS, type WindowPrefId, type WindowPrefValue } from "../../shared/app-settings.ts";
import { BOT_PROFILE_LIMITS, fitsOnOneLine } from "../../shared/bot-profile.ts";
import { defaultBotPerson } from "../../shared/default-bot.ts";
import { EFFORT_LEVELS, MAUS_COLOR_NAMES, type EffortLevel, type MausColor } from "../../shared/wire.ts";
import { defaultBotThreads, MAX_CONCURRENT_BOT_THREADS } from "../bot-thread-limits.ts";
import { parseSocks5Proxy } from "../browser/egress/policy.ts";
import { MAX_WINDOW_MINUTES } from "../cache-keepwarm.ts";
import { isClaudeBedrock } from "../claude-bedrock.ts";
import { isClaudeEndpoint } from "../claude-endpoints.ts";
import { isCodexEndpoint } from "../codex-endpoints.ts";
import { cacheKeepWarmSettings, DEFAULT_SKILL_REVIEW_STEPS, MAX_MCP_CALL_TIMEOUT_MINUTES, MAX_ROOM_TURN_TIMEOUT_MINUTES, MAX_THREAD_EVENT_LOG_BYTES, MAX_SKILL_REVIEW_STEPS, mcpCallTimeoutMinutes, MIN_MCP_CALL_TIMEOUT_MINUTES, MIN_ROOM_TURN_TIMEOUT_MINUTES, MIN_THREAD_EVENT_LOG_BYTES, MIN_SKILL_REVIEW_STEPS, persistableInstanceConfigs, roomTurnTimeoutMinutes, showToolCallsEnabled, skillAuthoringEnabled, threadEventLogMaxBytes, skillReviewEnabled, skillReviewSteps, type AppConfig } from "../config.ts";
import type { InstanceConfig, ModelSelection } from "../contracts.ts";
import { BUILT_IN_DRIVERS } from "../drivers/builtIn.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import { defaultModelSelectionSchema } from "../model-selection-schema.ts";
import { endpointBaseUrl, endpointDisplayUrl, isAddedEndpoint, localServerAlreadyAdded } from "../openai-compat-endpoints.ts";
import type { RequestAuth } from "../request-auth.ts";
import { callRoute, type RouteReply } from "../routes/call-route.ts";
import { engineChosen } from "../routes/instances.ts";
import type { RouteHandler } from "../routes/table.ts";
import { savedStepsEnabled } from "../saved-steps/saved-steps.ts";
import { libraryChiefChoices, librarySkillOptOuts, setLibraryChiefChoice, setLibrarySkillOptOut, skillsLibraryEnabled } from "../skill-library.ts";
import { shareLearnedSkillsMode, type ShareLearnedSkillsMode } from "../skill-share.ts";
import type { BotRecord, Store } from "../store.ts";

import { SETTINGS_PLACES, type SettingsPlaceId } from "../../shared/settings-places.ts";
import { placePath } from "./places.ts";
import { botEntries } from "./registry-bots.ts";
import { configEntries } from "./registry-config.ts";
import { pictureEntries } from "./registry-pictures.ts";
import { windowEntries } from "./registry-window.ts";

const LEGACY_ADVANCED_MODE_ID = "appearance.advanced";

export type Where = string;
export const settingLocation = (where: Where) => SETTINGS_PLACES.some((place) => place.id === where) ? placePath(where as SettingsPlaceId) : where;

interface Base {
  id: string;
  label: string;
  help: string;
  where: Where;
  synonyms: string[];
  /** What a person or bot sees. Never a secret: a key reads as set or not set. */
  read(): string;
}
export interface BatchWriteResult {
  refusal?: string;
  change: string;
  before: unknown;
  skipped?: Array<{ botId: string; name: string; reason: string }>;
}
/** `value` checks what the bot sends at the boundary. `current`, read just before the write, is what Undo writes back to
 * put things as they were (typed as `write` takes it); undefined when the earlier state can't be set back. `describe` is
 * for a change that does not read as before → after: the one line its applied card shows, or why a bot may not make it. */
interface Writable {
  tier: "safe" | "confirm";
  value: z.ZodType;
  allowed: string;
  /** The value's `path` names a picture file: `describe` sees the path, then the host stores the file and `current` and
   * `write` get the stored picture's `avatarUrl` in its place. An empty path stays, for taking the picture off. */
  fromFile?: true;
  current(value: unknown): unknown;
  preview?(value: unknown): string;
  write(value: unknown): Promise<string | null>;
  writeBatch?(value: unknown): Promise<BatchWriteResult>;
  describe?(value: unknown): { change: string } | { refusal: string };
  /** Optional snapshot key of targeted live fields for Undo staleness checks when `read()` returns constant text. */
  undoTag?(before: unknown): string;
}
interface Secret {
  tier: "secret";
  credentialId: CredentialTargetId;
}
interface OwnerOnly {
  tier: "owner-only";
}
export type SettingEntry = Base & (Writable | Secret | OwnerOnly);
export type WritableEntry = Base & Writable;

export type AppRoute = "starterAwake" | "skills";
export type ChiefChoice = boolean | "on" | "off";
export interface BotSkillStateSnapshot {
  optOuts: string[];
  chiefChoices: Record<string, ChiefChoice>;
}
export interface RegistryDeps {
  cfg(): AppConfig;
  /** PUT /api/config as Settings does; a refusal comes back as its text. */
  saveConfig(patch: Record<string, unknown>): Promise<string | null>;
  bots(): BotRecord[];
  sections(): string[];
  reorderBots(botIds: string[]): Promise<string | null>;
  /** Moves bots into a sidebar group, making it when new; an empty name ungroups them. */
  groupBots(name: string, botIds: string[]): Promise<string | null>;
  pinBot(botId: string, pinned: boolean): Promise<string | null>;
  /** PATCH /api/bots/:id as the bot's Settings panel does; a refusal comes back as its text. */
  patchBot(botId: string, body: Record<string, unknown>): Promise<string | null>;
  /** Another of the Settings window's routes, called as the window calls it. */
  call(route: AppRoute, method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: Record<string, unknown>): Promise<string | null>;
  /** GET on one of those routes, as the window reads it; null when it answers with an error. */
  read(route: AppRoute, path: string): Promise<Record<string, unknown> | null>;
  /** On a Starter Cloud, the bots paused past the plan's limit now. */
  paused(): string[];
  credentials(): CredentialConfig;
  window: { read(id: WindowPrefId): unknown; write(id: WindowPrefId, value: unknown): string | null };
  /** The engines Settings → AI lists; never a key. */
  engines(): Array<{ instanceId: string; name: string; working: boolean }>;
  /** POST /api/instances/<path> and DELETE /api/instances/<id>, as Settings does; a refusal comes back as its text. */
  renameBot(botId: string, name: string): Promise<string | null>;
  colorBot(botId: string, color: MausColor): Promise<string | null>;
  archiveBot(botId: string, archived: boolean, demoteChief: boolean): Promise<string | null>;
  showHelper(botId: string, shown: boolean): Promise<string | null>;
  savedStepsHere(): boolean;
  engineChosen(instanceId: string): boolean;
  addEngine(path: "openai-compat" | "claude-bedrock", body: Record<string, unknown>): Promise<string | null>;
  removeEngine(instanceId: string): Promise<string | null>;
  /** Reads and restores per-bot library opt-outs and Chief overrides around bots.skills Undo and rollback. */
  botSkillState?: {
    read(botId: string): BotSkillStateSnapshot;
    restore(botId: string, state: BotSkillStateSnapshot): void;
  };
}

/** A setting's value for a person or bot; empty when unset, so each edge can say "not set" in its own words. */
export const display = (value: unknown): string => (value === undefined || value === null || value === "" ? "" : typeof value === "string" ? value : JSON.stringify(value));
const url = z.string().trim().max(2048).refine((text) => text === "" || /^https?:\/\/\S+$/.test(text), "an http(s) address, or empty to clear");

const KEY_WHERE: Partial<Record<CredentialTargetId, Where>> = {
  ttsKey: "Settings → General", geminiTtsKey: "Settings → General", fishAudioKey: "Settings → General",
  onePasswordToken: "Settings → Vault", boxToken: "Settings → Desktops & browser", composioApiKey: "Settings → AI",
};

export type WritableSpec = Omit<Base, "read"> & Omit<Writable, "tier" | "current" | "write" | "describe" | "writeBatch" | "undoTag"> & {
  tier?: Writable["tier"]; read?(): string; current(value: never): unknown; write(value: never): Promise<string | null>; writeBatch?(value: never): Promise<BatchWriteResult>; describe?(value: never): { change: string } | { refusal: string }; undoTag?(before: unknown): string;
};
/** `line` says what the new value does on the applied card; `refusal` names a value only the person sets, in Settings. */
export type WindowPref = (id: WindowPrefId, label: string, help: string, where: Where, synonyms: string[], allowed: string,
  line?: { says(value: never): string; refusal?(value: never): string | null }) => SettingEntry;
/** One plain line for a change only the person makes, in Settings. */
export const personOnly = (what: string, where: Where) => `${what} is changed only by the person, in ${settingLocation(where)}. Tell them where in one line; do not try another way.`;

/** Security: a key never passes through the bot. A value naming a key, token, secret or password field is refused at
 * the boundary; `except` lets through a field that only names a saved key. */
export const withoutKeys = <T extends z.ZodType>(schema: T, except: readonly string[] = []) => z.record(z.string(), z.unknown())
  .refine((fields) => !Object.keys(fields).some((field) => !except.includes(field) && /key|token|secret|password/i.test(field)),
    "Never put a key or token in the value. Save it first with set on keys.<id> (a secure card asks the user), then name that id in keyFrom.")
  // The record check above already holds an object; the schema decides its shape.
  .pipe(schema as unknown as z.ZodType<z.output<T>, Record<string, unknown>>);

const PROVIDER_KEY_SECTION = {
  openaiApiKey: "openai", anthropicApiKey: "anthropic", openrouterApiKey: "openrouter", mistralApiKey: "mistral", minimaxApiKey: "minimax", cerebrasApiKey: "cerebras",
  groqApiKey: "groq", greenferenceApiKey: "greenference", modelgoApiKey: "modelgo", metaApiKey: "meta", deepseekApiKey: "deepseek",
} as const satisfies Record<(typeof PROVIDER_CREDENTIAL_TARGETS)[number], keyof CredentialConfig>;
type ProviderKeyId = keyof typeof PROVIDER_KEY_SECTION;
const LOCAL_SERVER = { ollama: { name: "Ollama", key: "ollama" }, lmstudio: { name: "LM Studio", key: "lm-studio" } } as const;
const engineName = z.string().trim().min(1).max(80);
const engineUrl = z.string().trim().min(1).max(512).refine((value) => endpointBaseUrl(value) !== null, "an http(s) address without credentials or a query string");
const engineChange = z.record(z.string(), z.unknown())
  .refine((fields) => !Object.keys(fields).some((field) => field !== "keyFrom" && /key|token|secret|password/i.test(field)),
    "Never put a key or token in the value. Save it first with set on keys.<id> (a secure card asks the user), then name that id in keyFrom.")
  .pipe(z.discriminatedUnion("kind", [
    z.object({ kind: z.enum(["ollama", "lmstudio"]), name: engineName.optional(), url: engineUrl }).strict(),
    z.object({ kind: z.literal("openai-compat"), name: engineName, url: engineUrl, keyFrom: z.enum(PROVIDER_CREDENTIAL_TARGETS), models: z.array(z.string().trim().min(1).max(200)).max(64).optional() }).strict(),
    z.object({ kind: z.literal("bedrock"), name: engineName, awsProfile: z.string().trim().min(1).max(128), awsRegion: z.string().trim().min(1).max(40), model: z.string().trim().min(1).max(160) }).strict(),
    z.object({ kind: z.literal("remove"), instanceId: z.string().regex(/^[\w.-]{1,120}$/) }).strict(),
  ]));
type EngineChange = z.infer<typeof engineChange>;
const botId = z.string().regex(/^[\w-]{1,120}$/);
const botRename = z.object({
  botId,
  name: z.string().trim().min(1).max(BOT_PROFILE_LIMITS.name).refine(fitsOnOneLine, "one line without control characters"),
}).strict();
type BotRename = z.infer<typeof botRename>;
const botColor = z.object({ botId, color: z.enum(MAUS_COLOR_NAMES) }).strict();
type BotColor = z.infer<typeof botColor>;
const botArchive = z.object({ botId, archived: z.boolean() }).strict();
type BotArchive = z.infer<typeof botArchive>;
const keepWarmChange = z.object({ enabled: z.boolean(), windowMinutes: z.number().int().min(15).max(MAX_WINDOW_MINUTES).optional() }).strict();
type KeepWarmChange = z.infer<typeof keepWarmChange>;
const skillReviewChange = z.object({ enabled: z.boolean(), steps: z.number().int().min(MIN_SKILL_REVIEW_STEPS).max(MAX_SKILL_REVIEW_STEPS).optional() }).strict();
type SkillReviewChange = z.infer<typeof skillReviewChange>;
const removableKind = (instanceId: string, entry: InstanceConfig | undefined) => isAddedEndpoint(instanceId, entry) ? "OpenAI-compatible server"
  : isClaudeBedrock(entry) ? "Claude on Amazon Bedrock" : isClaudeEndpoint(entry) ? "Claude endpoint" : isCodexEndpoint(entry) ? "Codex endpoint" : null;

export function createSettingsRegistry(deps: RegistryDeps): SettingEntry[] {
  const cfg = deps.cfg;
  const placeHelper = () => {
    const helpers = deps.bots().filter((bot) => bot.defaultBot && !defaultBotPerson(bot));
    return helpers.length === 1 ? helpers[0] : undefined;
  };
  const names = (ids: readonly string[]) => ids.map((id) => deps.bots().find((bot) => bot.id === id)?.name ?? id).join(", ");
  const reviewState = () => ({ enabled: skillReviewEnabled(cfg()), steps: skillReviewSteps(cfg()),
    ...(cfg().features?.skillReview === true && !skillAuthoringEnabled(cfg()) ? { pausedUntilAuthoringOn: true } : {}) });
  const savedStepsState = () => {
    const availableHere = deps.savedStepsHere();
    const savedOn = savedStepsEnabled(cfg());
    return { enabled: availableHere && savedOn, availableHere, ...(!availableHere ? { savedOn } : {}) };
  };
  const writable = (spec: WritableSpec): SettingEntry => ({
    ...spec, tier: spec.tier ?? "safe", read: spec.read ?? (() => display((spec.current as () => unknown)())),
    current: spec.current as Writable["current"], write: spec.write as Writable["write"],
    ...(spec.writeBatch ? { writeBatch: spec.writeBatch as Writable["writeBatch"] } : {}),
    ...(spec.describe ? { describe: spec.describe as Writable["describe"] } : {}),
    ...(spec.undoTag ? { undoTag: spec.undoTag } : {}),
  });
  const config = <V,>(patch: (value: V) => Record<string, unknown>) => (value: V) => deps.saveConfig(patch(value));
  const windowPref: WindowPref = (id, label, help, where, synonyms, allowed, line) => writable({
    id, label, help, where, synonyms, value: WINDOW_PREFS[id], allowed,
    current: () => deps.window.read(id), write: async (value: unknown) => deps.window.write(id, value),
    ...(line ? { describe: (value: never) => {
      const refusal = line.refusal?.(value);
      return refusal ? { refusal } : { change: line.says(value) };
    } } : {}),
  });
  const enumOf = (values: readonly string[]) => values.join(", ");
  const pinned = () => deps.bots().filter((bot) => bot.pinned).map((bot) => bot.id);
  const groups = () => Object.fromEntries(deps.sections().map((section) => [section, deps.bots().filter((bot) => bot.section === section).map((bot) => bot.id)]));
  const newBotEffort = () => cfg().newBots?.effort ?? null;
  const effortLabel = (effort: EffortLevel | null) => effort ?? "provider default";
  const describeArchive = ({ botId, archived }: BotArchive): { change: string } | { refusal: string } => {
    const bot = deps.bots().find((candidate) => candidate.id === botId);
    if (!bot) return { refusal: `No bot has the id ${botId}. Use list_bots for the ids.` };
    if (bot.movedTo) return { refusal: `${bot.name} was moved to another computer and cannot be restored or archived here.` };
    if (archived && bot.defaultBot) return { refusal: `${bot.name} is this place's helper. Use sidebar.showHelper to hide its row.` };
    if (Boolean(bot.hidden) === archived) return { refusal: `${bot.name} is already ${archived ? "archived" : "active"}.` };
    if (archived && deps.bots().filter((candidate) => !candidate.hidden).length <= 1) return { refusal: "The last active bot cannot be archived." };
    return { change: archived
      ? `Archive ${JSON.stringify(bot.name)} (${bot.id}), keeping its chats and removing it from the sidebar${bot.chiefOfStaff ? " and ending its Chief of Staff role" : ""}`
      : `Restore ${JSON.stringify(bot.name)} (${bot.id}) to the sidebar, keeping its chats` };
  };

  const isSimpleOrRaw = () => {
    const mode = deps.window.read("appearance.mode");
    return mode === "simple" || mode === "raw" || (mode === undefined && deps.window.read("appearance.advanced") === false);
  };
  const advancedOnlyRefusal = (label: string) => isSimpleOrRaw()
    ? `${label} shows only in Advanced mode and this app is on Simple, so nothing changed. Don't switch modes for it: tell the person in one line that it shows in Advanced mode, which they turn on with the switch at the bottom of Settings, then ask again.`
    : null;

  const safe: SettingEntry[] = [
    windowPref("appearance.skin", "Skin", "The window's look; \"system\" follows the computer's light or dark mode.", "Settings → Appearance", ["theme", "dark mode", "light mode", "colors", "look"], enumOf(WINDOW_PREFS["appearance.skin"].options)),
    windowPref("appearance.mode", "Interface mode", "Raw is the first-use layout; Simple shows everyday controls; Advanced shows every setting and tool. Change it only when the person asks for Raw, Simple or Advanced mode by name, never to reach another setting: those change in either mode.", "Settings → Appearance", ["raw mode", "simple mode", "advanced mode", "interface mode"], enumOf(WINDOW_PREFS["appearance.mode"].options)),
    writable({
      id: LEGACY_ADVANCED_MODE_ID, label: "Advanced mode", help: "Advanced shows every setting and tool; Simple keeps the everyday ones. Change it only when the person asks for Simple or Advanced mode by name, never to reach another setting: those change in either mode.", where: "advanced-mode",
      synonyms: ["advanced mode"], value: WINDOW_PREFS[LEGACY_ADVANCED_MODE_ID], allowed: "true or false",
      current: () => deps.window.read("appearance.mode"),
      read: () => display(deps.window.read("appearance.mode") === "advanced"),
      write: async (value: boolean | WindowPrefValue<"appearance.mode">) => {
        if (typeof value !== "boolean") return deps.window.write("appearance.mode", value);
        if (value) return deps.window.write("appearance.mode", "advanced");
        return deps.window.write("appearance.mode", deps.window.read("appearance.mode") === "simple" ? "simple" : "raw");
      },
    }),
    windowPref("appearance.font", "Font", "The app's typeface.", "Settings → Appearance", ["typeface", "typography"], enumOf(WINDOW_PREFS["appearance.font"].options)),
    windowPref("appearance.chatWidth", "Chat width", "How wide the chat column is.", "Settings → Appearance", ["layout", "column", "wide"], enumOf(WINDOW_PREFS["appearance.chatWidth"].options)),
    windowPref("appearance.usageIndicator", "Usage beside the model", "How a plan's usage shows beside the model: bars, or one ring for the chat's AI.", "Settings → Appearance", ["usage", "ring", "bars", "quota", "limits"], "bars or ring",
      { says: (choice: "bars" | "ring") => (choice === "ring" ? "Show usage beside the model as one ring" : "Show usage beside the model as bars") }),
    windowPref("appearance.composerOrder", "Message box buttons order", "The order of the buttons at the end of the message box. List the ones to put first; the rest keep their order. An empty list is the usual order. There is no row for it in Settings: only a bot changes it, when the person asks.", "Settings → Appearance",
      ["composer", "message box", "buttons", "mic", "send button", "order"], `a list of ${COMPOSER_BUTTONS.map((name) => `"${name}"`).join(", ")}, each once`,
      { says: (order: string[]) => (order.length ? `Put the message box's ${order.join(", ")} button${order.length === 1 ? "" : "s"} first, in that order` : "Put the message box's buttons back in their usual order") }),
    windowPref("general.sendKey", "Send key", "Which key sends a message in the composer.", "Settings → General", ["enter", "typing", "keyboard", "shortcut"], enumOf(WINDOW_PREFS["general.sendKey"].options)),
    windowPref("general.notificationSounds", "Notification sounds", "Play a sound when a bot needs you or finishes.", "Settings → General", ["sound", "sounds", "mute", "alerts", "notifications"], "true or false"),
    writable({
      id: "general.language", label: "Language", help: "The app's language, as a tag such as en, de or pt-br; empty follows the computer.", where: "Settings → General",
      synonyms: ["locale", "translation"], tier: "safe", value: z.string().trim().max(16).regex(/^[a-z]{2,3}(-[a-z0-9]{2,8})*$|^$/i, "a language tag such as en or pt-br"), allowed: "a language tag such as en, de, ja, pt-br, zh-tw; empty to follow the computer",
      current: () => cfg().language ?? "", write: config((language: string) => ({ language })),
    }),
    writable({
      id: "bots.order", label: "Bot order", help: "The order bots are listed in the sidebar and on phones. Send bot ids from list_bots; bots you leave out keep their places.", where: "the sidebar",
      synonyms: ["reorder", "sidebar order", "sort bots", "move bot", "arrange"], tier: "safe", value: z.array(z.string().regex(/^[\w-]+$/)).min(1).max(100), allowed: "an array of bot ids in the wanted order",
      current: () => deps.bots().map((bot) => bot.id), read: () => names(deps.bots().map((bot) => bot.id)), write: (botIds: string[]) => deps.reorderBots(botIds),
    }),
    writable({
      id: "bots.pinned", label: "Pinned bots", help: "Which bots are pinned to the top of the sidebar. Send every bot id that should be pinned, including ones already pinned; the rest are unpinned.", where: "the sidebar",
      synonyms: ["pin", "pinned", "unpin", "favorite", "favourite", "top", "star"], tier: "safe", value: z.array(z.string().regex(/^[\w-]+$/)).max(100), allowed: "an array of the bot ids to pin; an empty array unpins every bot",
      current: pinned, read: () => names(pinned()),
      write: async (botIds: string[]) => {
        const bots = deps.bots();
        const wanted = new Set(botIds);
        const known = new Set(bots.map((bot) => bot.id));
        const unknown = botIds.find((id) => !known.has(id));
        if (unknown) return `No bot has the id ${unknown}. Use list_bots for the ids.`;
        const incomplete = "Pinned bots did not finish. Check the current pins in the sidebar, then retry with the full list if needed.";
        for (const bot of bots) {
          const shouldPin = wanted.has(bot.id);
          if (Boolean(bot.pinned) === shouldPin) continue;
          try {
            const refusal = await deps.pinBot(bot.id, shouldPin);
            if (refusal) return `${incomplete} ${refusal}`;
          } catch {
            return incomplete;
          }
        }
        const actual = pinned();
        return actual.length === wanted.size && actual.every((id) => wanted.has(id)) ? null : incomplete;
      },
    }),
    writable({
      id: "threads.maxConcurrentPerBot", label: "Threads per bot", help: "How many conversations one bot may work on at once.", where: "Settings → You and your bots",
      synonyms: ["concurrent", "parallel", "limit", "limits", "thread limit"], tier: "safe", value: z.number().int().min(1).max(MAX_CONCURRENT_BOT_THREADS), allowed: `1 to ${MAX_CONCURRENT_BOT_THREADS}`,
      current: () => cfg().threads?.maxConcurrentPerBot ?? defaultBotThreads(), write: config((maxConcurrentPerBot: number) => ({ threads: { maxConcurrentPerBot } })),
    }),
    writable({
      id: "threads.eventLogRetentionDays", label: "Thread log retention", help: "Days a closed conversation's event logs are kept; null keeps them forever.", where: "Settings → Data",
      synonyms: ["cleanup", "clean up", "retention", "logs", "delete old", "storage"], tier: "safe", value: z.number().int().min(1).max(3650).nullable(), allowed: "1 to 3650 days, or null to keep forever",
      current: () => cfg().threads?.eventLogRetentionDays ?? null, read: () => display(cfg().threads?.eventLogRetentionDays ?? "forever"),
      write: config((eventLogRetentionDays: number | null) => ({ threads: { eventLogRetentionDays } })),
    }),
    writable({
      id: "rooms.turnTimeoutMinutes", label: "Room turn timeout", help: "Minutes a bot's turn in a room may run before it is stopped.", where: "Settings → You and your bots",
      synonyms: ["room", "channel", "timeout", "turn limit"], tier: "safe", value: z.number().int().min(MIN_ROOM_TURN_TIMEOUT_MINUTES).max(MAX_ROOM_TURN_TIMEOUT_MINUTES), allowed: `${MIN_ROOM_TURN_TIMEOUT_MINUTES} to ${MAX_ROOM_TURN_TIMEOUT_MINUTES} minutes`,
      current: () => roomTurnTimeoutMinutes(cfg()), write: config((turnTimeoutMinutes: number) => ({ rooms: { turnTimeoutMinutes } })),
    }),
    writable({
      id: "mcp.callTimeoutMinutes", label: "MCP call timeout", help: "Minutes one MCP tool call may run.", where: "Settings → AI",
      synonyms: ["mcp", "tool timeout", "call timeout"], tier: "safe", value: z.number().int().min(MIN_MCP_CALL_TIMEOUT_MINUTES).max(MAX_MCP_CALL_TIMEOUT_MINUTES), allowed: `${MIN_MCP_CALL_TIMEOUT_MINUTES} to ${MAX_MCP_CALL_TIMEOUT_MINUTES} minutes`,
      current: () => mcpCallTimeoutMinutes(cfg()), write: config((callTimeoutMinutes: number) => ({ mcp: { callTimeoutMinutes } })),
    }),
    writable({
      id: "bots.defaultModel", label: "Default model for new bots", help: "The engine and model a newly created bot starts on; existing bots keep theirs. Ids come from list_models.", where: "Settings → You and your bots",
      synonyms: ["default model", "new bots", "model", "engine"], tier: "safe", value: defaultModelSelectionSchema, allowed: "{ instanceId, model, variant?, effort?, contextWindowTokens? } from list_models",
      current: () => cfg().defaultModelSelection, read: () => {
        const selection = cfg().defaultModelSelection;
        if (!selection) return "";
        const level = selection.variant ?? selection.effort;
        return level ? `${selection.instanceId} / ${selection.model} (${level})` : `${selection.instanceId} / ${selection.model}`;
      },
      write: config((defaultModelSelection: ModelSelection | undefined) => ({ defaultModelSelection: defaultModelSelection ?? null })),
    }),
    writable({
      id: "desktops.browserProxy", label: "Browser proxy", help: "An unauthenticated SOCKS5 proxy for public websites in the built-in browser. The address stays hidden; empty sends requests directly.", where: "Settings → Desktops & browser",
      synonyms: ["proxy", "socks", "socks5", "browser proxy"], tier: "confirm",
      value: z.string().trim().max(512).refine((text) => text === "" || parseSocks5Proxy(text) !== null, "an unauthenticated socks5://host:port address, or empty"),
      allowed: 'an unauthenticated "socks5://host:port", or "" for no proxy',
      current: () => cfg().browserEngine?.egress?.proxy ?? "", read: () => (cfg().browserEngine?.egress?.proxy ? "set" : ""),
      preview: (value: unknown) => value ? "set" : "",
      write: config((proxy: string) => ({ browserEngine: { egress: { proxy } } })),
    }),
  ];

  const provider = (id: string, label: string, synonyms: string[], current: () => string | undefined, patch: (text: string) => Record<string, unknown>, keySaved?: () => boolean): SettingEntry => writable({
    id, label, help: `${label}: the address MausBot sends requests to. Empty uses the provider's own.`, where: "Settings → AI", synonyms: [...synonyms, "url", "base url", "endpoint", "address", "proxy"],
    tier: "confirm", value: url, allowed: "an http(s) address, or empty to clear", current: () => current() ?? "",
    write: async (text: string) => {
      // Security: this address decides where the saved key is sent, so once one is saved only the person moves it.
      if (text !== "" && text !== (current() ?? "") && keySaved?.() === true) return personOnly(`${label} (it decides where the saved key is sent)`, "Settings → AI");
      return config(patch)(text);
    },
  });
  const logCapText = (bytes: number | null) => bytes === null ? "no limit" : `${bytes} bytes`;
  const rawBubbleNote = "Raw keeps its fixed styling: ordinary bots stay coloured and the main bot stays dark";
  const confirm: SettingEntry[] = [
    writable({
      id: "bots.newBotEffort", label: "Effort for new bots", help: "The reasoning effort a new bot starts with when its model names none; null uses the engine's own.", where: "Settings → You and your bots",
      synonyms: ["effort", "reasoning", "new bots", "thinking"], tier: "confirm", value: z.enum(EFFORT_LEVELS).nullable(),
      allowed: `${EFFORT_LEVELS.join(", ")}, or null for the provider default`,
      current: newBotEffort, read: () => effortLabel(newBotEffort()),
      describe: (effort: EffortLevel | null) => {
        const before = newBotEffort();
        return before === effort ? { refusal: `New bots already use ${effortLabel(effort)} effort.` }
          : { change: `Set new bots' effort to ${effortLabel(effort)} instead of ${effortLabel(before)}; existing bots keep their settings` };
      },
      write: config((effort: EffortLevel | null) => ({ newBots: { effort } })),
    }),
    writable({
      id: "appearance.runCard", label: "This run card", help: "Show the card that follows a bot's run while it works.", where: "Settings → Appearance",
      synonyms: ["this run", "run card", "progress"], tier: "confirm", value: WINDOW_PREFS["appearance.runCard"], allowed: "true or false",
      current: () => deps.window.read("appearance.runCard"),
      read: () => { const current = deps.window.read("appearance.runCard"); return current === undefined ? "" : current ? "shown" : "hidden"; },
      describe: (shown: boolean) => {
        const current = deps.window.read("appearance.runCard");
        return typeof current === "boolean" ? { change: `${shown ? "Show" : "Hide"} the card that follows each run; currently ${current ? "shown" : "hidden"}` }
          : { refusal: "Open MausBot on this computer first; this setting lives in the app window." };
      },
      write: async (shown: boolean) => deps.window.write("appearance.runCard", shown),
    }),
    writable({
      id: "appearance.toolCalls", label: "Show tool calls", help: "Show each tool a bot runs in the conversation.", where: "Settings → Appearance",
      synonyms: ["tool calls", "tools", "show tools"], tier: "confirm", value: z.boolean(), allowed: "true or false",
      current: () => showToolCallsEnabled(cfg()), read: () => showToolCallsEnabled(cfg()) ? "shown" : "hidden",
      describe: (shown: boolean) => ({ change: `${shown ? "Show" : "Hide"} tool calls in conversations; currently ${showToolCallsEnabled(cfg()) ? "shown" : "hidden"}` }),
      write: config((showToolCalls: boolean) => ({ features: { showToolCalls } })),
    }),
    writable({
      id: "bots.skillAuthoring", label: "Bots write their own skills", help: "Bots may draft skills for your review; turning this off also pauses automatic skill review.", where: "Settings → You and your bots",
      synonyms: ["skills", "write skills", "early", "experimental"], tier: "confirm", value: z.boolean(), allowed: "true or false",
      current: () => skillAuthoringEnabled(cfg()), read: () => skillAuthoringEnabled(cfg()) ? "on" : "off",
      describe: (enabled: boolean) => {
        const review = cfg().features?.skillReview === true
          ? enabled ? " and allow automatic skill review again" : " and pause automatic skill review"
          : "";
        return { change: `${enabled ? "Let bots draft skills for your review" : "Stop bots drafting skills"}${review}; currently ${skillAuthoringEnabled(cfg()) ? "on" : "off"}` };
      },
      write: config((skillAuthoring: boolean) => ({ features: { skillAuthoring } })),
    }),
    writable({
      id: "bots.keepWarm", label: "Keep caches warm", help: "The place's on/off setting is the default for bots without an override. All eligible enabled bots, including bots explicitly set to On, use its shared window after a successful turn; each ping spends a few tokens.", where: "Settings → You and your bots",
      synonyms: ["keep warm", "cache", "prompt cache"], tier: "confirm", value: keepWarmChange, allowed: '{"enabled":true|false,"windowMinutes"?:15-1440}',
      current: () => cacheKeepWarmSettings(cfg()), read: () => display(cacheKeepWarmSettings(cfg())),
      describe: (change: KeepWarmChange) => {
        const before = cacheKeepWarmSettings(cfg());
        const after = { ...before, ...change };
        return { change: `Set the prompt-cache keep-warm place default from ${before.enabled ? "on" : "off"} to ${after.enabled ? "on" : "off"} and shared window from ${before.windowMinutes} to ${after.windowMinutes} minutes; all eligible enabled bots, including bots explicitly set to On, use that window after a successful turn. Each ping spends a few tokens; per-bot on/off choices stay unchanged` };
      },
      write: config((change: KeepWarmChange) => ({ cacheKeepWarm: { ...cacheKeepWarmSettings(cfg()), ...change } })),
    }),
    writable({
      id: "threads.eventLogMaxBytes", label: "Thread log size limit", help: "Limit each thread's event and native logs; threads and transcripts stay. Clearing the limit cannot restore trimmed entries.", where: "Settings → Data",
      synonyms: ["log size", "storage", "event log", "cleanup"], tier: "confirm",
      value: z.number().int().min(MIN_THREAD_EVENT_LOG_BYTES).max(MAX_THREAD_EVENT_LOG_BYTES).nullable(),
      allowed: `${MIN_THREAD_EVENT_LOG_BYTES} to ${MAX_THREAD_EVENT_LOG_BYTES} bytes, or null for no limit`,
      current: () => threadEventLogMaxBytes(cfg()), read: () => logCapText(threadEventLogMaxBytes(cfg())),
      describe: (bytes: number | null) => ({ change: `Change each thread's event-log limit from ${logCapText(threadEventLogMaxBytes(cfg()))} to ${logCapText(bytes)}; ${bytes === null
        ? "future writes stop trimming logs, but previously trimmed entries cannot be restored"
        : "future writes may permanently trim older event and native log entries; threads and transcripts stay"}` }),
      write: config((eventLogMaxBytes: number | null) => ({ threads: { eventLogMaxBytes } })),
    }),
    writable({
      id: "appearance.showThreads", label: "Threads in the sidebar", help: "Show each bot's conversations beneath it in the sidebar when Advanced mode is on; Simple mode keeps them hidden without changing this choice.", where: "Settings → Appearance",
      synonyms: ["show threads", "sidebar threads", "conversations", "thread list"], tier: "confirm", value: z.boolean(), allowed: "true or false",
      current: () => deps.window.read("appearance.showThreads"),
      read: () => { const choice = deps.window.read("appearance.showThreads"); return typeof choice === "boolean" ? display(choice) : "unavailable until MausBot is open on this computer"; },
      describe: (shown: boolean) => {
        const advancedRefusal = advancedOnlyRefusal("Threads in the sidebar");
        if (advancedRefusal) return { refusal: advancedRefusal };
        const choice = deps.window.read("appearance.showThreads");
        if (typeof choice !== "boolean") return { refusal: "Open MausBot on this computer before changing sidebar threads." };
        if (choice === shown) return { refusal: `Sidebar threads are already ${shown ? "shown" : "hidden"} when Advanced mode is on.` };
        return { change: `${shown ? "Show" : "Hide"} each bot's conversations in the sidebar when Advanced mode is on; currently ${choice ? "shown" : "hidden"}` };
      },
      write: async (shown: boolean) => deps.window.write("appearance.showThreads", shown),
    }),
    writable({
      id: "appearance.userBubbles", label: "Coloured messages", help: `In Simple and Advanced, on uses each bot's colour for your messages; off uses normal theme bubbles. ${rawBubbleNote}.`, where: "Settings → Appearance",
      synonyms: ["message color", "message colour", "my messages", "user bubbles"], tier: "confirm", value: z.boolean(), allowed: "true or false",
      current: () => deps.window.read("appearance.userBubbles"),
      read: () => { const choice = deps.window.read("appearance.userBubbles"); return typeof choice === "boolean" ? `saved ${choice ? "on" : "off"} for Simple and Advanced; ${rawBubbleNote}` : "unavailable until MausBot is open on this computer"; },
      describe: (coloured: boolean) => {
        const choice = deps.window.read("appearance.userBubbles");
        if (typeof choice !== "boolean") return { refusal: "Open MausBot on this computer before changing message colours." };
        if (choice === coloured) return { refusal: `The saved Simple/Advanced colour choice is already ${coloured ? "on" : "off"}; ${rawBubbleNote}.` };
        return { change: `Save ${coloured ? "bot-coloured" : "normal theme"} message bubbles for Simple and Advanced; ${rawBubbleNote}; currently saved ${choice ? "on" : "off"}` };
      },
      write: async (coloured: boolean) => deps.window.write("appearance.userBubbles", coloured),
    }),
    writable({
      id: "general.notificationFeed", label: "Notification feed", help: "Keep a feed of bot updates in the notifications panel on this device. Remote clients do not display the feed.", where: "Settings → General",
      synonyms: ["notification feed", "updates feed", "notification history", "inbox"], tier: "confirm", value: z.boolean(), allowed: "true or false",
      current: () => deps.window.read("general.notificationFeed"),
      read: () => { const choice = deps.window.read("general.notificationFeed"); return typeof choice === "boolean" ? display(choice) : "unavailable until MausBot is open on this computer"; },
      describe: (enabled: boolean) => {
        const choice = deps.window.read("general.notificationFeed");
        if (typeof choice !== "boolean") return { refusal: "Open MausBot on this computer before changing the notification feed." };
        if (choice === enabled) return { refusal: `The notification feed is already ${enabled ? "on" : "off"}.` };
        return { change: `${enabled ? "Keep a feed of bot updates" : "Turn off the feed of bot updates"}; currently ${choice ? "on" : "off"}` };
      },
      write: async (enabled: boolean) => deps.window.write("general.notificationFeed", enabled),
    }),
    writable({
      id: "appearance.toolsLayout", label: "Sidebar tools layout", help: "Choose rows or toolbar icons for sidebar tools in Advanced mode with the sidebar expanded. Simple, Raw, and icon-only keep their own layout.", where: "Settings → Appearance",
      synonyms: ["tools layout", "toolbar", "sidebar tools", "tool rows"], tier: "confirm", value: z.enum(["rows", "toolbar"]), allowed: "rows or toolbar",
      current: () => deps.window.read("appearance.toolsLayout"),
      read: () => { const layout = deps.window.read("appearance.toolsLayout"); return layout === "rows" || layout === "toolbar" ? `saved ${layout}; applies in Advanced with expanded sidebar; Simple, Raw, and icon-only keep their own layout` : "unavailable until MausBot is open on this computer"; },
      describe: (layout: "rows" | "toolbar") => {
        const advancedRefusal = advancedOnlyRefusal("Sidebar tools layout");
        if (advancedRefusal) return { refusal: advancedRefusal };
        const current = deps.window.read("appearance.toolsLayout");
        if (current !== "rows" && current !== "toolbar") return { refusal: "Open MausBot on this computer before changing sidebar tools layout." };
        if (current === layout) return { refusal: `The saved Advanced sidebar tools layout is already ${layout}; Simple, Raw, and icon-only keep their own layout.` };
        return { change: `Save ${layout === "toolbar" ? "toolbar icons" : "rows"} for sidebar tools in Advanced with expanded sidebar; currently saved ${current}; Simple, Raw, and icon-only keep their own layout` };
      },
      write: async (layout: "rows" | "toolbar") => deps.window.write("appearance.toolsLayout", layout),
    }),
    writable({
      id: "appearance.pinnedCircles", label: "Pinned bots as circles", help: "Show pinned bots as a circle grid where their roster appears in an expanded sidebar. Icons-only layout and Simple desktop tiles keep their own presentation; with no pinned bots there is no visible change.", where: "Settings → Appearance",
      synonyms: ["pinned circles", "pinned bots", "circle grid", "pins"], tier: "confirm", value: z.boolean(), allowed: "true or false",
      current: () => deps.window.read("appearance.pinnedCircles"),
      read: () => { const enabled = deps.window.read("appearance.pinnedCircles"); return typeof enabled === "boolean" ? `saved ${enabled ? "on" : "off"}; pinned bots use ${enabled ? "a circle grid" : "rows"} where their roster appears in an expanded sidebar; icons-only and Simple desktop tiles keep their own presentation` : "unavailable until MausBot is open on this computer"; },
      describe: (enabled: boolean) => {
        const advancedRefusal = advancedOnlyRefusal("Pinned bots as circles");
        if (advancedRefusal) return { refusal: advancedRefusal };
        const current = deps.window.read("appearance.pinnedCircles");
        if (typeof current !== "boolean") return { refusal: "Open MausBot on this computer before changing pinned bot circles." };
        if (current === enabled) return { refusal: `Pinned bot circles are already ${enabled ? "on" : "off"}; icons-only and Simple desktop tiles keep their own presentation.` };
        return { change: `Show pinned bots as ${enabled ? "a circle grid" : "rows"} where their roster appears in an expanded sidebar; currently saved ${current ? "on" : "off"}; icons-only and Simple desktop tiles keep their own presentation` };
      },
      write: async (enabled: boolean) => deps.window.write("appearance.pinnedCircles", enabled),
    }),
    writable({
      id: "appearance.universalPins", label: "Universal pins", help: "Keep visible, already-pinned bots from every group, including a pinned main Chief, in a top sidebar roster above the scrolling list. This changes neither who is pinned nor who can see a bot; Simple desktop tiles keep their own layout.", where: "Settings → Appearance",
      synonyms: ["universal pins", "pins everywhere", "pinned bots", "top sidebar"], tier: "confirm", value: z.boolean(), allowed: "true or false",
      current: () => deps.window.read("appearance.universalPins"),
      read: () => { const enabled = deps.window.read("appearance.universalPins"); return typeof enabled === "boolean" ? `saved ${enabled ? "on" : "off"}; ${enabled ? "visible pinned bots from every group use the fixed top roster" : "pinned bots use their normal sidebar placement"}; no bot's pin or visibility changes, and Simple desktop tiles keep their own layout` : "unavailable until MausBot is open on this computer"; },
      describe: (enabled: boolean) => {
        const current = deps.window.read("appearance.universalPins");
        if (typeof current !== "boolean") return { refusal: "Open MausBot on this computer before changing universal pins." };
        if (current === enabled) return { refusal: `Universal pins are already ${enabled ? "on" : "off"}; no bot's pin or visibility changes, and Simple desktop tiles keep their own layout.` };
        return { change: `${enabled ? "Keep visible pinned bots from every group, including a pinned main Chief, in the fixed top sidebar roster" : "Use the normal sidebar placement for pinned bots"}; currently saved ${current ? "on" : "off"}; no bot's pin or visibility changes, and Simple desktop tiles keep their own layout` };
      },
      write: async (enabled: boolean) => deps.window.write("appearance.universalPins", enabled),
    }),
    writable({
      id: "general.followUp", label: "Follow-up while a bot works", help: "On this device, choose whether a typed follow-up steers a bot's running turn or queues behind it. A turn that cannot be steered always queues; the alternate send key can choose the other action when steering is available.", where: "Settings → General",
      synonyms: ["follow up", "steer", "queue", "while working"], tier: "confirm", value: WINDOW_PREFS["general.followUp"], allowed: "steer or queue",
      current: () => deps.window.read("general.followUp"),
      read: () => { const choice = deps.window.read("general.followUp"); return choice === "steer" || choice === "queue" ? `saved ${choice} on this device; turns that cannot be steered always queue` : "unavailable until MausBot is open on this computer"; },
      describe: (choice: "steer" | "queue") => {
        const current = deps.window.read("general.followUp");
        if (current !== "steer" && current !== "queue") return { refusal: "Open MausBot on this computer before changing follow-ups." };
        if (current === choice) return { refusal: `Follow-ups already ${choice} on this device; turns that cannot be steered still queue.` };
        return { change: `On this device, ${choice === "steer" ? "steer typed follow-ups into a bot's running turn" : "queue typed follow-ups behind a bot's running turn"}; currently ${current}. Turns that cannot be steered always queue, and the alternate send key can choose the other action when steering is available.` };
      },
      write: async (choice: "steer" | "queue") => deps.window.write("general.followUp", choice),
    }),
    writable({
      id: "sidebar.showHelper", label: "Show helper in the sidebar", help: "Show or hide this place's own helper in the sidebar; the helper keeps working either way.", where: "Settings → General",
      synonyms: ["helper", "mausbot", "default bot", "sidebar", "show helper"], tier: "confirm", value: z.boolean(), allowed: "true or false",
      current: () => { const helper = placeHelper(); return helper ? !helper.sidebarHidden : undefined; },
      read: () => { const helper = placeHelper(); return helper ? (helper.sidebarHidden ? "hidden" : "shown") : ""; },
      describe: (shown: boolean) => {
        const helper = placeHelper();
        return helper ? { change: `${shown ? "Show" : "Hide"} ${JSON.stringify(helper.name)} (${helper.id}) in the sidebar; currently ${helper.sidebarHidden ? "hidden" : "shown"}` }
          : { refusal: "This place has no single helper of its own." };
      },
      write: (shown: boolean) => { const helper = placeHelper(); return helper ? deps.showHelper(helper.id, shown) : Promise.resolve("This place has no single helper of its own."); },
    }),
    writable({
      id: "bots.name", label: "Bot name", help: "The name of one bot in the sidebar and conversations. Use list_bots for its id.", where: "a bot's Settings",
      synonyms: ["rename bot", "bot name", "name bot"], tier: "confirm", value: botRename, allowed: '{"botId","name"}',
      current: () => undefined, read: () => deps.bots().map((bot) => `${bot.id}: ${JSON.stringify(bot.name)}`).join("; "),
      describe: ({ botId, name }: BotRename) => {
        const bot = deps.bots().find((candidate) => candidate.id === botId);
        return bot ? { change: `Rename ${JSON.stringify(bot.name)} to ${JSON.stringify(name)}` }
          : { refusal: `No bot has the id ${botId}. Use list_bots for the ids.` };
      },
      write: ({ botId, name }: BotRename) => deps.renameBot(botId, name),
    }),
    writable({
      id: "bots.color", label: "Bot colour", help: "The colour of one bot in the sidebar and conversations. Use list_bots for its id.", where: "a bot's Settings",
      synonyms: ["bot color", "bot colour", "colour bot", "color bot"], tier: "confirm", value: botColor,
      allowed: `{"botId","color"} with color one of ${MAUS_COLOR_NAMES.join(", ")}`,
      current: () => undefined, read: () => deps.bots().map((bot) => `${bot.id}: ${JSON.stringify(bot.name)} (${bot.color})`).join("; "),
      describe: ({ botId, color }: BotColor) => {
        const bot = deps.bots().find((candidate) => candidate.id === botId);
        return bot ? { change: `Change ${JSON.stringify(bot.name)} from ${bot.color} to ${color}` }
          : { refusal: `No bot has the id ${botId}. Use list_bots for the ids.` };
      },
      write: ({ botId, color }: BotColor) => deps.colorBot(botId, color),
    }),
    writable({
      id: "bots.archived", label: "Archived bots", help: "Archive one bot from the sidebar while keeping its chats, or restore it. Use list_bots for its id.", where: "the sidebar",
      synonyms: ["archive bot", "unarchive", "restore bot", "hidden bots"], tier: "confirm", value: botArchive,
      allowed: '{"botId","archived":true|false}', current: () => undefined,
      read: () => deps.bots().filter((bot) => bot.hidden && !bot.movedTo).map((bot) => `${bot.id}: ${JSON.stringify(bot.name)}`).join("; "),
      describe: describeArchive,
      write: (value: BotArchive) => {
        const described = describeArchive(value);
        if ("refusal" in described) return Promise.resolve(described.refusal);
        const bot = deps.bots().find((candidate) => candidate.id === value.botId);
        return deps.archiveBot(value.botId, value.archived, value.archived && Boolean(bot?.chiefOfStaff));
      },
    }),
    writable({
      id: "bots.shareLearnedSkills", label: "Share learned skills", help: "Off disables learned-skill sharing; Ask uses a review receipt; Automatic shares with eligible bots in the same department under visibility checks. Available when the skills library and bot skill authoring are on.", where: "Settings → You and your bots",
      synonyms: ["share skills", "skills library", "learned skills"], tier: "confirm", value: z.enum(["off", "ask", "auto"]), allowed: "off, ask or auto",
      current: () => shareLearnedSkillsMode(cfg()),
      describe: (mode: ShareLearnedSkillsMode) => {
        if (!skillsLibraryEnabled(cfg())) return { refusal: "Turn on the skills library in Settings first." };
        if (!skillAuthoringEnabled(cfg())) return { refusal: "Turn on bot skill authoring in Settings first." };
        const effect = mode === "off" ? "Turn off learned-skill sharing" : mode === "ask" ? "Ask before sharing learned skills" : "Automatically share learned skills with eligible bots in the same department under visibility checks";
        return { change: `${effect}; currently ${shareLearnedSkillsMode(cfg())}` };
      },
      write: config((shareLearnedSkills: ShareLearnedSkillsMode) => ({ features: { shareLearnedSkills } })),
    }),
    writable({
      id: "bots.skillReview", label: "Skill review", help: `On supported engines, review long conversations after ${DEFAULT_SKILL_REVIEW_STEPS} tool steps by default and possibly create or update learned skills. Bot skill authoring must be on to enable it.`, where: "Settings → You and your bots",
      synonyms: ["skill review", "learned skills", "background review"], tier: "confirm", value: skillReviewChange,
      allowed: `{"enabled":true|false,"steps"?:${MIN_SKILL_REVIEW_STEPS}-${MAX_SKILL_REVIEW_STEPS}}`,
      current: reviewState, read: () => display(reviewState()),
      describe: ({ enabled, steps }: SkillReviewChange) => {
        if (enabled && !skillAuthoringEnabled(cfg())) return { refusal: "Turn on bot skill authoring in Settings before enabling skill review." };
        const change = enabled
          ? `Run background skill review after ${steps ?? skillReviewSteps(cfg())} tool steps on supported engines; it may create or update learned skills`
          : `Stop background skill review${steps === undefined ? "" : ` and set ${steps} tool steps as the next threshold`}`;
        return { change: `${change}; currently ${display(reviewState())}` };
      },
      write: config(({ enabled, steps }: SkillReviewChange) => ({ features: { skillReview: enabled, ...(steps === undefined ? {} : { skillReviewSteps: steps }) } })),
    }),
    writable({
      id: "desktops.savedSteps", label: "Saved steps", help: "On a supported Mac, bots can save eligible computer tasks and repeat them without asking AI again. Turning this off stops saving and replay; existing saved steps stay stored.", where: "Settings → Desktops & browser",
      synonyms: ["saved steps", "repeat computer tasks", "without ai"], tier: "confirm", value: z.boolean(), allowed: "true or false",
      current: savedStepsState, read: () => display(savedStepsState()),
      describe: (enabled: boolean) => enabled && !deps.savedStepsHere()
        ? { refusal: "Saved steps cannot run on this computer. Use Settings on a supported Mac to turn them on." }
        : { change: `${enabled ? "Let bots save and repeat eligible computer tasks without asking AI again" : "Stop saving and replaying computer steps; existing saved steps stay stored"}; currently ${display(savedStepsState())}` },
      write: config((savedSteps: boolean) => ({ features: { savedSteps } })),
    }),
    provider("providers.anthropic.url", "Anthropic address", ["anthropic", "claude"], () => cfg().anthropic?.url, (text) => ({ anthropic: { url: text } }), () => Boolean(cfg().anthropic?.key)),
    provider("providers.xai.url", "xAI address", ["xai", "grok"], () => cfg().xai?.url, (text) => ({ xai: { url: text } }), () => Boolean(cfg().xai?.key)),
    provider("providers.groq.url", "Groq address", ["groq"], () => cfg().groq?.url, (text) => ({ groq: { url: text } }), () => Boolean(cfg().groq?.key)),
    provider("providers.meta.url", "Meta address", ["meta", "llama"], () => cfg().meta?.url, (text) => ({ meta: { url: text } }), () => Boolean(cfg().meta?.key)),
    provider("providers.openaiCompat.url", "OpenAI-compatible address", ["openai compatible", "custom provider", "ollama", "lm studio", "openrouter"], () => cfg().openaiCompat?.url, (text) => ({ openaiCompat: { url: text } }), () => Boolean(cfg().openaiCompat?.key)),
    writable({
      id: "providers.openaiCompat.model", label: "OpenAI-compatible model", help: "The model name sent to the OpenAI-compatible provider.", where: "Settings → AI",
      synonyms: ["openai compatible", "custom provider", "model name"], tier: "confirm", value: z.string().trim().max(200), allowed: "a model name, or empty to clear",
      current: () => cfg().openaiCompat?.model ?? "", write: config((model: string) => ({ openaiCompat: { model } })),
    }),
    provider("voice.baseUrl", "Voice server address", ["tts", "voice", "speech", "chatterbox"], () => cfg().tts?.baseUrl, (text) => ({ tts: { baseUrl: text } })),
  ];

  const secret: SettingEntry[] = (Object.keys(CREDENTIAL_TARGETS) as CredentialTargetId[]).map((credentialId) => {
    const target = CREDENTIAL_TARGETS[credentialId];
    return {
      id: `keys.${credentialId}`, label: target.label, help: target.description, synonyms: ["key", "api key", "token", "credential", target.label.split(" ")[0]!.toLowerCase()],
      where: KEY_WHERE[credentialId] ?? ((PROVIDER_CREDENTIAL_TARGETS as readonly string[]).includes(credentialId) ? "keys" : "Settings → AI"),
      tier: "secret", credentialId, read: () => (credentialIsConfigured(deps.credentials(), credentialId) ? "set" : ""),
    };
  });

  const instances = () => persistableInstanceConfigs(cfg());
  const savedKey = (id: ProviderKeyId) => deps.credentials()[PROVIDER_KEY_SECTION[id]]?.key;
  const keyMissing = (id: ProviderKeyId) => `Your ${CREDENTIAL_TARGETS[id].label} is not saved yet. Call set on keys.${id} with no value first (a secure card asks the user for it), then add the engine.`;
  const listEngines = () => deps.engines().map(({ instanceId, name, working }) => {
    const entry = instances()[instanceId];
    const address = isAddedEndpoint(instanceId, entry) ? endpointDisplayUrl(entry.config) : undefined;
    return `${instanceId}: ${name}${address ? ` at ${address}` : ""}${working ? "" : " (not working)"}${removableKind(instanceId, entry) ? "" : " (removed only in Settings)"}`;
  }).join("; ");
  const engines = writable({
    id: "engines", label: "AI engines", help: "The AI engines bots run on. get lists each id; set adds or removes one after an owner's Change/Cancel card.", where: "Settings → AI",
    synonyms: ["engine", "engines", "ai engine", "add engine", "remove engine", "provider", "providers", "ollama", "lm studio", "bedrock", "endpoint", "local model"],
    tier: "confirm", value: engineChange,
    allowed: '{"kind":"ollama" or "lmstudio","url"} for a local server; {"kind":"openai-compat","name","url","keyFrom":"<saved keys.* id>","models"?:[...]}; '
      + '{"kind":"bedrock","name","awsProfile","awsRegion","model"}; {"kind":"remove","instanceId"}. Sign-in accounts are managed by the user in Settings → AI',
    current: () => undefined, read: listEngines,
    describe: (change: EngineChange) => {
      if (change.kind === "remove") {
        const entry = instances()[change.instanceId];
        const listed = deps.engines().find((engine) => engine.instanceId === change.instanceId);
        if (!entry && !listed) return { refusal: `No engine has the id ${change.instanceId}. Use get on engines to list them.` };
        const name = listed?.name ?? entry?.displayName ?? change.instanceId;
        const kind = removableKind(change.instanceId, entry);
        if (!kind) return { refusal: `${name} is removed only by the user, in Settings → AI. Tell them where; do not try another way.` };
        if (deps.engineChosen(change.instanceId)) return { refusal: `Bots or the default model for new bots use ${name}. Move them to another model first, then remove it.` };
        const working = deps.engines().filter((engine) => engine.working);
        const onlyWorking = working.length === 1 && working[0]!.instanceId === change.instanceId;
        const address = isAddedEndpoint(change.instanceId, entry) ? endpointDisplayUrl(entry.config) : undefined;
        return { change: `Remove the engine "${name}" (${kind}${address ? `, ${address}` : ""})${onlyWorking ? ". It is your only working engine" : ""}` };
      }
      if (change.kind === "ollama" || change.kind === "lmstudio") {
        const duplicate = localServerAlreadyAdded(instances(), change.url);
        if (duplicate) return { refusal: duplicate };
      }
      if (change.kind === "openai-compat") {
        if (!savedKey(change.keyFrom)) return { refusal: keyMissing(change.keyFrom) };
        return { change: `Add the engine "${change.name}" (OpenAI-compatible) at ${change.url}, sending it your saved ${CREDENTIAL_TARGETS[change.keyFrom].label}` };
      }
      if (change.kind === "bedrock") return { change: `Add the engine "${change.name}" (Claude on Amazon Bedrock), AWS profile ${change.awsProfile} in ${change.awsRegion}, model ${change.model}` };
      return { change: `Add the engine "${change.name ?? LOCAL_SERVER[change.kind].name}" (${LOCAL_SERVER[change.kind].name} on ${change.url})` };
    },
    write: async (change: EngineChange) => {
      if (change.kind === "remove") return deps.removeEngine(change.instanceId);
      if (change.kind === "bedrock") return deps.addEngine("claude-bedrock", { displayName: change.name, awsProfile: change.awsProfile, awsRegion: change.awsRegion, model: change.model });
      if (change.kind === "openai-compat") {
        const key = savedKey(change.keyFrom);
        return key ? deps.addEngine("openai-compat", { displayName: change.name, url: change.url, key, ...(change.models ? { models: change.models } : {}) }) : keyMissing(change.keyFrom);
      }
      const local = LOCAL_SERVER[change.kind];
      return deps.addEngine("openai-compat", { displayName: change.name ?? local.name, url: change.url, key: local.key, catalog: change.kind });
    },
  });

  const ownerOnly = (id: string, label: string, help: string, where: Where, synonyms: string[], read: () => string): SettingEntry => ({ id, label, help, where, synonyms, tier: "owner-only", read });
  const owner: SettingEntry[] = [
    ownerOnly("bots.groups", "Sidebar groups", "Departments determine bot team context and access for this place's bots. Move bots in the sidebar. When this computer and a cloud show their bots in one list, the other place's bots stay in the department named after that place until the person drags them; this setting does not move them.", "the sidebar",
      ["group", "groups", "department", "departments", "section", "sections", "team", "folder"], () => {
        const grouped = Object.entries(groups()).map(([section, ids]) => `${section}: ${names(ids) || "(empty)"}`);
        const loose = deps.bots().filter((bot) => !bot.section).map((bot) => bot.id);
        return [...grouped, ...(loose.length ? [`ungrouped: ${names(loose)}`] : [])].join("; ");
      }),
    ownerOnly("bots.approvalModes", "Approval modes", "What each bot may do without asking (Ask, Approve for me, Full access).", "a bot's Settings", ["permissions", "full access", "approve", "ask", "approval", "autonomy"],
      () => deps.bots().map((bot) => `${bot.name}: ${bot.approvalMode}`).join("; ")),
    ownerOnly("remote.access", "Remote access", "How phones and other devices reach this computer (local network, tunnel, Tailscale or a public address).", "Settings → Phone & devices", ["remote", "tunnel", "tailscale", "public url", "phone", "pair", "relay"],
      () => display(cfg().cliStartup?.access ?? "local")),
    ownerOnly("cloud.account", "My Cloud account", "The account this app is signed in with, and its plan.", "Settings → Your account", ["account", "sign in", "sign out", "plan", "billing", "subscription"], () => "managed in Settings"),
    ownerOnly("vault.logins", "Vault and logins", "Saved website logins and secrets bots may use.", "Settings → Vault", ["vault", "password", "passwords", "login", "logins", "1password"], () => "managed in Settings"),
    ownerOnly("data.backups", "Backups", "Backing up and restoring this app's data.", "Settings → Data", ["backup", "backups", "restore", "export", "import"], () => "managed in Settings"),
    ownerOnly("computer.sharing", "Computer sharing", "Lending this computer to other places and people.", "Settings → Desktops & browser", ["share computer", "lend", "lending", "shared computers", "desktop"], () => "managed in Settings"),
    ownerOnly("phone.pairing", "Paired devices", "Pairing a phone or computer with a code, removing one, and what each paired device may do.", "pair",
      ["pair", "pairing", "qr", "code", "paired", "revoke", "remove device", "device access"], () => "managed in Settings"),
    ownerOnly("computer.lending", "Lending this computer", "Which folders and apps this computer lends to a Cloud or server; each grant is picked and confirmed in the desktop app's own dialogs.", "your-computers",
      ["lend", "lending", "share computer", "share folders", "pause sharing"], () => "managed in Settings"),
    ownerOnly("data.keepHere", "Keep bots on this computer", "Whether this computer's bots stay here or move to My Cloud; the desktop app takes it only from the person's own click.", "move",
      ["keep here", "move to cloud", "move back", "bring back"], () => "managed in Settings"),
    ownerOnly("appearance.sidebarPicture", "Sidebar picture", "The picture at the top of the sidebar; it is a file the person picks or removes.", "sidebar-picture",
      ["wallpaper", "background", "banner", "sidebar image", "picture"], () => "managed in Settings"),
    ownerOnly("account.organization", "Organization", "Joining or leaving a company's managed MausBot; it signs in through the company's portal.", "organization",
      ["organization", "organisation", "company", "managed"], () => "managed in Settings"),
    ownerOnly("people.signIn", "Who may sign in", "On a self-hosted server, the emails or @domains that may sign in, as admins or members. A change could lock someone out, or hand every setting to someone new.",
      "members", ["people", "members", "invite", "roles", "admins", "sign in access"], () => "managed in Settings"),
    ownerOnly("remote.domain", "Custom domain", "The web address this self-hosted server answers on. Changing it can cut off the address the person is using right now.", "domain",
      ["domain", "custom domain", "dns", "public url"], () => cfg().customDomain ?? ""),
    ownerOnly("remote.httpsAddress", "HTTPS address", "This computer's public HTTPS address for paired devices; turning it off can cut off the device the person is using now.", "tailscale",
      ["https", "public address"], () => "managed in Settings"),
  ];

  const entries = [
    ...botEntries(deps, writable), ...pictureEntries(deps, writable), ...configEntries(deps, writable), ...windowEntries(windowPref, (id) => deps.window.read(id)),
    ...safe, ...confirm, engines, ...secret, ...owner,
  ];
  return [...new Map(entries.map((entry) => [entry.id, entry])).values()];
}

export function findSettings(entries: readonly SettingEntry[], query: string, limit = 8): SettingEntry[] {
  const words = query.toLowerCase().split(/[^a-z0-9.-]+/).filter((word) => word.length > 1);
  if (!words.length) return [];
  const phrase = words.join(" ");
  const scored = entries.filter((entry) => entry.id !== LEGACY_ADVANCED_MODE_ID).map((entry) => {
    const label = entry.label.toLowerCase(), id = entry.id.toLowerCase();
    const synonyms = entry.synonyms.map((synonym) => synonym.toLowerCase());
    const loose = [entry.help, ...synonyms].join(" ").toLowerCase();
    const whole = id === phrase || label === phrase || synonyms.includes(phrase) ? 10 : 0;
    const score = words.reduce((sum, word) => sum + (id === word || label === word ? 6 : label.includes(word) || id.includes(word) ? 3 : loose.includes(word) ? 1 : 0), whole);
    return { entry, score };
  }).filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((hit) => hit.entry);
}

/** The registry over the Settings window's own routes, called as the window calls them. */
export function routeBackedRegistry(deps: {
  cfg(): AppConfig;
  store: Pick<Store, "bots" | "sections" | "tasks">;
  routes: { config: RouteHandler; botOrder: RouteHandler; botPatch: RouteHandler; sections: RouteHandler; instances: RouteHandler } & Record<AppRoute, RouteHandler>;
  providers: Pick<ProviderRegistry, "instances" | "lastSnapshot">;
  credentials(): CredentialConfig;
  window: RegistryDeps["window"];
  paused(): string[];
  savedStepsHere(): boolean;
}): SettingEntry[] {
  const auth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
  const refusal = async (reply: Promise<RouteReply>) => {
    try {
      const { status, body } = await reply;
      return status < 300 ? null : String(body.error ?? `HTTP ${status}`);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  return createSettingsRegistry({
    cfg: deps.cfg, bots: () => deps.store.bots, sections: () => deps.store.sections, credentials: deps.credentials, window: deps.window, paused: deps.paused, savedStepsHere: deps.savedStepsHere,
    saveConfig: (patch) => refusal(callRoute(deps.routes.config, { method: "PUT", path: "/api/config", body: patch, auth })),
    reorderBots: (botIds) => refusal(callRoute(deps.routes.botOrder, { method: "PUT", path: "/api/bots/order", body: { botIds }, auth })),
    pinBot: (botId, pinned) => refusal(callRoute(deps.routes.botPatch, { method: "PATCH", path: `/api/bots/${encodeURIComponent(botId)}`, body: { pinned }, auth })),
    patchBot: (botId, body) => refusal(callRoute(deps.routes.botPatch, { method: "PATCH", path: `/api/bots/${encodeURIComponent(botId)}`, body, auth })),
    call: (route, method, path, body) => refusal(callRoute(deps.routes[route], { method, path, ...(body ? { body } : {}), auth })),
    read: async (route, path) => {
      const reply = await callRoute(deps.routes[route], { method: "GET", path, auth }).catch(() => null);
      return reply && reply.status < 300 ? reply.body : null;
    },
    groupBots: (name, botIds) => refusal(callRoute(deps.routes.sections, { method: "POST", path: "/api/sidebar-sections", body: { name, botIds }, auth })),
    renameBot: (botId, name) => refusal(callRoute(deps.routes.botPatch, { method: "PATCH", path: `/api/bots/${encodeURIComponent(botId)}`, body: { name }, auth })),
    colorBot: (botId, color) => refusal(callRoute(deps.routes.botPatch, { method: "PATCH", path: `/api/bots/${encodeURIComponent(botId)}`, body: { color }, auth })),
    archiveBot: (botId, archived, demoteChief) => refusal(callRoute(deps.routes.botPatch, { method: "PATCH", path: `/api/bots/${encodeURIComponent(botId)}`, body: { hidden: archived, ...(demoteChief ? { chiefOfStaff: false } : {}) }, auth })),
    showHelper: (botId, shown) => refusal(callRoute(deps.routes.botPatch, { method: "PATCH", path: `/api/bots/${encodeURIComponent(botId)}`, body: { sidebarHidden: !shown }, auth })),
    engines: () => deps.providers.instances().filter((instance) => instance.enabled).map((instance) => ({
      instanceId: instance.instanceId, working: deps.providers.lastSnapshot(instance.instanceId)?.state === "available",
      name: instance.displayName ?? BUILT_IN_DRIVERS.find((driver) => driver.driverKind === instance.driverKind)?.metadata.displayName ?? instance.instanceId,
    })),
    engineChosen: (instanceId) => engineChosen(deps.store, deps.cfg(), instanceId),
    addEngine: (path, body) => refusal(callRoute(deps.routes.instances, { method: "POST", path: `/api/instances/${path}`, body, auth })),
    removeEngine: (instanceId) => refusal(callRoute(deps.routes.instances, { method: "DELETE", path: `/api/instances/${encodeURIComponent(instanceId)}`, auth })),
    botSkillState: {
      read: (botId) => ({
        optOuts: [...librarySkillOptOuts(botId)].sort(),
        chiefChoices: Object.fromEntries([...libraryChiefChoices(botId)].sort(([a], [b]) => a.localeCompare(b))),
      }),
      restore: (botId, state) => {
        const currentOptOuts = librarySkillOptOuts(botId);
        const wantedOptOuts = new Set(state.optOuts);
        for (const name of currentOptOuts) if (!wantedOptOuts.has(name)) setLibrarySkillOptOut(botId, name, false);
        for (const name of wantedOptOuts) if (!currentOptOuts.has(name)) setLibrarySkillOptOut(botId, name, true);
        const bot = deps.store.bots.find((candidate) => candidate.id === botId);
        if (!bot) return;
        const currentChief = libraryChiefChoices(botId);
        for (const [name, choice] of Object.entries(state.chiefChoices)) {
          if (typeof choice === "boolean" && currentChief.get(name) !== choice) setLibraryChiefChoice(bot, name, choice);
        }
      },
    },
  });
}
