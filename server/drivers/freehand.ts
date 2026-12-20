import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { EFFORT_LEVELS, type EffortLevel } from "../../shared/wire.ts";
import { instanceEnvNames } from "../bot-box/env.ts";
import { PROVIDER_CREDENTIAL_ENV, stripCredentialEnv, stripWorkspaceCredentialEnv } from "../config.ts";
import type {
  DriverCreateInput,
  ModelCatalog,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
} from "../contracts.ts";
import { newEventId, newId } from "../contracts.ts";
import { augmentedPath, userHome } from "../env-path.ts";
import { configuredLoopbackOriginRoute, configuredProviderRoute, loopbackOriginTag } from "../model-provider-routes.ts";
import { describeSpawnFailure, execCliBoxed, killCliTree, spawnCli } from "../procs.ts";
import { openStartupModelCatalog, startupRefreshNow, unconfirmedModelCatalog, writeStartupModelCache } from "../startup-model-catalog.ts";
import { commandSummary, toolDetailPreview } from "../tool-summary.ts";
import { appendNative } from "./native.ts";
import { promptHalves, readPromptSplitReceipt, splitSessionPrompt, writePromptSplitReceipt, type PromptSplitReceipt } from "./prompt-split.ts";

const DRIVER_KIND = "freehandAgent";
const EMPTY: ModelCatalog = { default: "", options: [] };
const MODELS_TIMEOUT_MS = 15_000;
const STATUS_TIMEOUT_MS = 8_000;
const VERSION_TIMEOUT_MS = 8_000;
const PROMPT_RE_ANCHOR_TURNS = 24;

export interface FreehandConfig {
  cli: string;
}

function decodeConfig(raw: unknown): FreehandConfig {
  if (raw === null || raw === undefined) return { cli: "freehand" };
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("freehand config must be an object");
  const obj = raw as { cli?: unknown };
  if (obj.cli !== undefined && typeof obj.cli !== "string") throw new Error("freehand config `cli` must be a string");
  return { cli: obj.cli && obj.cli.trim() ? obj.cli.trim() : "freehand" };
}

export function freehandHomeDir(env: Record<string, string | undefined> = process.env): string {
  const named = env.FREEHAND_HOME?.trim();
  return named || join(userHome(env), ".freehand");
}

function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface FreehandLocalMeta {
  defaultModel: string;
  apiBase?: string;
  hasGateway: boolean;
  models: Map<string, { label?: string; contextWindow?: number }>;
}

export function readFreehandLocalMeta(env: Record<string, string | undefined> = process.env): FreehandLocalMeta {
  const home = freehandHomeDir(env);
  const cfg = readJsonObject(join(home, "config.json")) ?? {};
  const cache = readJsonObject(join(home, "models.json")) ?? {};

  const gateway = cfg.gateway && typeof cfg.gateway === "object" && !Array.isArray(cfg.gateway)
    ? (cfg.gateway as Record<string, unknown>)
    : null;
  const gatewayBase = typeof gateway?.api_base === "string" && gateway.api_base.trim() ? gateway.api_base.trim() : undefined;
  const directBase = typeof cfg.api_base === "string" && cfg.api_base.trim() ? cfg.api_base.trim() : undefined;
  const defaultModel = typeof cfg.model === "string" ? cfg.model.trim() : "";

  const models = new Map<string, { label?: string; contextWindow?: number }>();
  const rawModels = cache.models;
  if (rawModels && typeof rawModels === "object" && !Array.isArray(rawModels)) {
    for (const [id, entry] of Object.entries(rawModels as Record<string, unknown>)) {
      if (!id.trim() || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const label = typeof rec.display_name === "string" && rec.display_name.trim() ? rec.display_name.trim() : undefined;
      const cw = typeof rec.context_window === "number" && Number.isFinite(rec.context_window) && rec.context_window > 0
        ? Math.floor(rec.context_window)
        : undefined;
      models.set(id, { ...(label ? { label } : {}), ...(cw ? { contextWindow: cw } : {}) });
    }
  }

  return {
    defaultModel,
    apiBase: gatewayBase ?? directBase,
    hasGateway: Boolean(gatewayBase),
    models,
  };
}

export interface FreehandSettingsSnapshot {
  apiBase: string;
  apiKeyEnv: string;
  model: string;
  hasSavedKey: boolean;
  hasGateway: boolean;
}

export interface FreehandSettingsPatch {
  apiBase?: string;
  apiKeyEnv?: string;
  apiKey?: string;
  model?: string;
}

const FREEHAND_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const DEFAULT_FREEHAND_KEY_ENV = "FREEHAND_API_KEY";

function writePrivateJsonAtomic(filePath: string, data: Record<string, unknown>, mode?: number): void {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", ...(mode !== undefined ? { mode } : {}) });
  if (mode !== undefined) {
    try { chmodSync(tmp, mode); } catch {}
  }
  renameSync(tmp, filePath);
}

export function readFreehandSettings(env: Record<string, string | undefined> = process.env): FreehandSettingsSnapshot {
  const home = freehandHomeDir(env);
  const cfg = readJsonObject(join(home, "config.json")) ?? {};
  const auth = readJsonObject(join(home, "auth.json")) ?? {};
  const gateway = cfg.gateway && typeof cfg.gateway === "object" && !Array.isArray(cfg.gateway)
    ? (cfg.gateway as Record<string, unknown>)
    : null;
  const gatewayBase = typeof gateway?.api_base === "string" ? gateway.api_base.trim() : "";
  const directBase = typeof cfg.api_base === "string" ? cfg.api_base.trim() : "";
  const apiBase = gatewayBase || directBase;
  const gatewayKeyEnv = typeof gateway?.api_key_env === "string" ? gateway.api_key_env.trim() : "";
  const directKeyEnv = typeof cfg.api_key_env === "string" ? cfg.api_key_env.trim() : "";
  const apiKeyEnv = gatewayKeyEnv || directKeyEnv || DEFAULT_FREEHAND_KEY_ENV;
  const model = typeof cfg.model === "string" ? cfg.model.trim() : "";
  const apiKeys = auth.api_keys && typeof auth.api_keys === "object" && !Array.isArray(auth.api_keys)
    ? (auth.api_keys as Record<string, unknown>)
    : null;
  const savedInAuth = Boolean(apiKeys && typeof apiKeys[apiKeyEnv] === "string" && (apiKeys[apiKeyEnv] as string).trim());
  const savedInEnv = Boolean(typeof env[apiKeyEnv] === "string" && env[apiKeyEnv]?.trim());
  return {
    apiBase,
    apiKeyEnv,
    model,
    hasSavedKey: savedInAuth || savedInEnv,
    hasGateway: Boolean(gatewayBase),
  };
}

export function saveFreehandSettings(
  patch: FreehandSettingsPatch,
  env: Record<string, string | undefined> = process.env,
): FreehandSettingsSnapshot {
  const home = freehandHomeDir(env);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const configPath = join(home, "config.json");
  const authPath = join(home, "auth.json");
  const cfg: Record<string, unknown> = { ...readJsonObject(configPath) };
  const existingGateway = cfg.gateway && typeof cfg.gateway === "object" && !Array.isArray(cfg.gateway)
    ? { ...(cfg.gateway as Record<string, unknown>) }
    : {};

  const current = readFreehandSettings(env);
  const nextApiBase = patch.apiBase !== undefined ? patch.apiBase.trim() : current.apiBase;
  if (nextApiBase) {
    let parsed: URL;
    try { parsed = new URL(nextApiBase); } catch {
      throw Object.assign(new Error("Enter a valid http:// or https:// base URL."), { status: 400 });
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw Object.assign(new Error("Base URL must start with http:// or https://."), { status: 400 });
    }
  }

  const nextKeyEnv = patch.apiKeyEnv !== undefined
    ? (patch.apiKeyEnv.trim() || DEFAULT_FREEHAND_KEY_ENV)
    : current.apiKeyEnv;
  if (!FREEHAND_ENV_NAME_RE.test(nextKeyEnv)) {
    throw Object.assign(new Error("API key variable name must use uppercase letters, digits, and underscores."), { status: 400 });
  }

  const nextModel = patch.model !== undefined ? patch.model.trim() : current.model;
  if (nextModel.length > 200) {
    throw Object.assign(new Error("Model name must be 200 characters or fewer."), { status: 400 });
  }

  if (nextApiBase) {
    cfg.gateway = { ...existingGateway, api_base: nextApiBase, api_key_env: nextKeyEnv };
  } else if (patch.apiBase !== undefined) {
    delete cfg.gateway;
    delete cfg.api_base;
  }

  if (patch.model !== undefined) {
    if (nextModel) cfg.model = nextModel;
    else delete cfg.model;
  }

  writePrivateJsonAtomic(configPath, cfg);

  if (patch.apiKey !== undefined && patch.apiKey.trim()) {
    const auth: Record<string, unknown> = { ...readJsonObject(authPath) };
    const apiKeys = auth.api_keys && typeof auth.api_keys === "object" && !Array.isArray(auth.api_keys)
      ? { ...(auth.api_keys as Record<string, unknown>) }
      : {};
    apiKeys[nextKeyEnv] = patch.apiKey.trim();
    auth.api_keys = apiKeys;
    writePrivateJsonAtomic(authPath, auth, 0o600);
  }

  return readFreehandSettings(env);
}

function freehandRouteFields(apiBase?: string): Pick<ModelCatalog["options"][number], "providerRoute" | "loopbackOrigin"> {
  if (!apiBase) return {};
  if (URL.canParse(apiBase)) {
    const parsed = new URL(apiBase);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    if (pathname === "" || pathname === "/v1") {
      const originRoute = configuredLoopbackOriginRoute("Freehand (Local)", parsed.origin);
      const originTag = loopbackOriginTag(parsed.origin, true);
      if (originRoute && originTag) return { providerRoute: originRoute, loopbackOrigin: originTag };
    }
  }
  const providerRoute = configuredProviderRoute("freehand", "Freehand", apiBase);
  const loopbackOrigin = loopbackOriginTag(apiBase);
  return { providerRoute, ...(loopbackOrigin ? { loopbackOrigin } : {}) };
}

export function parseFreehandModels(stdout: string, meta: FreehandLocalMeta): ModelCatalog {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const id = rawLine.trim();
    if (!id || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (!ids.length && meta.models.size > 0) {
    for (const id of meta.models.keys()) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  const route = freehandRouteFields(meta.apiBase);
  const options: ModelCatalog["options"] = ids.map((id) => {
    const info = meta.models.get(id);
    return {
      id,
      label: info?.label ?? id,
      custom: true,
      effortLevels: EFFORT_LEVELS,
      ...route,
      ...(info?.contextWindow ? { contextWindow: info.contextWindow } : {}),
    };
  });
  const def = meta.defaultModel && seen.has(meta.defaultModel) ? meta.defaultModel : (options[0]?.id ?? "");
  return { default: def, options };
}

function freehandEnvironment(source: Record<string, string | undefined>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...source, PATH: augmentedPath() };
  stripWorkspaceCredentialEnv(env);
  stripCredentialEnv(env, PROVIDER_CREDENTIAL_ENV);
  return env;
}

export async function fetchFreehandModels(
  cli: string,
  env: Record<string, string | undefined>,
  allowEnv: readonly string[] = [],
): Promise<{ catalog: ModelCatalog; live: boolean }> {
  const meta = readFreehandLocalMeta(env);
  const home = freehandHomeDir(env);
  const stdout = await new Promise<string | null>((resolve) => {
    execCliBoxed(
      cli,
      ["models"],
      { env, timeout: MODELS_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, box: { allowEnv, engine: DRIVER_KIND, rw: [home] } },
      (error, out) => resolve(error ? null : out),
    );
  });
  if (stdout !== null) {
    const catalog = parseFreehandModels(stdout, meta);
    if (catalog.options.length > 0) return { catalog, live: true };
  }
  const fallback = parseFreehandModels("", meta);
  return { catalog: fallback, live: false };
}

export function buildFreehandArgs(turn: Pick<SendTurnInput, "model" | "effort" | "resumeCursor" | "sessionReset">): string[] {
  const args = ["-p", "-", "--json"];
  if (typeof turn.model === "string" && turn.model.trim()) {
    args.push("--model", turn.model.trim());
  }
  if (turn.effort && (EFFORT_LEVELS as readonly string[]).includes(turn.effort)) {
    args.push("--effort", turn.effort as EffortLevel);
  }
  const resumeId = !turn.sessionReset && typeof turn.resumeCursor === "string" && turn.resumeCursor.trim()
    ? turn.resumeCursor.trim()
    : null;
  if (resumeId) {
    args.push("--resume", resumeId);
  }
  return args;
}

interface FreehandJsonEvent {
  type: string;
  id?: string;
  delta?: string;
  name?: string;
  args?: unknown;
  result?: unknown;
  status?: string;
  summary?: string | null;
  model?: string | null;
  usage?: {
    input_tokens?: number;
    cached_tokens?: number;
    cache_write_tokens?: number;
    output_tokens?: number;
    cost_usd?: number;
  };
}

function asFiniteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function freehandUsageFromEvent(usage: FreehandJsonEvent["usage"]) {
  if (!usage || typeof usage !== "object") return undefined;
  const rawInput = asFiniteNonNegative(usage.input_tokens);
  const cachedInput = asFiniteNonNegative(usage.cached_tokens);
  const output = asFiniteNonNegative(usage.output_tokens);
  const costUsd = asFiniteNonNegative(usage.cost_usd);
  if (rawInput === undefined && output === undefined) return undefined;
  const input = rawInput !== undefined && cachedInput !== undefined ? Math.max(0, rawInput - cachedInput) : (rawInput ?? 0);
  return {
    input,
    output: output ?? 0,
    ...(cachedInput !== undefined ? { cachedInput } : {}),
    ...(rawInput !== undefined ? { contextTokens: rawInput } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

export const FreehandDriver: ProviderDriver<FreehandConfig> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Freehand",
    supportsMultipleInstances: true,
    access: "custom",
    cliVersion: /^freehand\b/i,
  },
  install: {
    command: {
      darwin: "curl -LsSf https://raw.githubusercontent.com/microsoft/FreeHand/main/install.sh | sh",
      linux: "curl -LsSf https://raw.githubusercontent.com/microsoft/FreeHand/main/install.sh | sh",
    },
    signInCommand: "freehand login",
    docsUrl: "https://github.com/microsoft/FreeHand",
  },
  models: EMPTY,
  decodeConfig,
  defaultConfig: () => decodeConfig({}),

  async create(input: DriverCreateInput<FreehandConfig>): Promise<ProviderInstance> {
    const { instanceId, config } = input;
    const sourceEnvironment = () => ({ ...process.env, ...input.environment });
    let models = EMPTY;

    const readModels = async () => {
      const env = freehandEnvironment(sourceEnvironment());
      const { catalog, live } = await fetchFreehandModels(config.cli, env, instanceEnvNames(input.environment, env));
      if (catalog.options.length > 0) models = catalog;
      try {
        if (!live) unconfirmedModelCatalog(models);
        writeStartupModelCache(instanceId, models);
      } catch {}
    };

    const startupModelRefresh = (await openStartupModelCatalog({
      instanceId,
      use: (catalog) => { models = catalog; },
      current: () => models,
      refresh: readModels,
    }))?.pending ?? null;

    const listeners = new Set<RuntimeEventListener>();
    const active = new Map<string, { stop: () => Promise<void>; turnId: string }>();

    const emit = (event: RuntimeEvent) => {
      for (const listener of Array.from(listeners)) listener(event);
    };

    const base = (threadId: string, turnId: string) => ({
      eventId: newEventId(),
      provider: DRIVER_KIND,
      providerInstanceId: instanceId,
      threadId,
      turnId,
      createdAt: new Date().toISOString(),
    });

    const stopAll = async () => {
      const results = await Promise.allSettled([...active.values()].map(({ stop }) => Promise.resolve().then(stop)));
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    };

    const sendTurn = async (turn: SendTurnInput) => {
      if (startupModelRefresh) await startupRefreshNow(startupModelRefresh);
      const { threadId } = turn;
      if (active.has(threadId)) throw new Error("a turn is already running on this thread");
      const turnId = newId();
      const env = freehandEnvironment(sourceEnvironment());
      const home = freehandHomeDir(env);
      const args = buildFreehandArgs(turn);
      const resumeId = !turn.sessionReset && typeof turn.resumeCursor === "string" && turn.resumeCursor.trim()
        ? turn.resumeCursor.trim()
        : null;

      let pendingReceipt: { key: string; receipt: PromptSplitReceipt } | null = null;
      const halves = promptHalves(turn);
      let promptText = turn.text;
      if (resumeId && halves.stable !== null) {
        const key = JSON.stringify([threadId, resumeId]);
        const split = splitSessionPrompt(
          halves.stable,
          halves.volatile,
          readPromptSplitReceipt("freehand", key),
          turn.system,
          turn.text,
          Boolean(turn.mentionTurn),
          PROMPT_RE_ANCHOR_TURNS, { volatileSections: turn.systemVolatileSections },
        );
        promptText = split.text;
        pendingReceipt = { key, receipt: split.receipt };
      } else if (!resumeId) {
        const prefix = (turn.system ?? [halves.stable, halves.volatile].filter(Boolean).join("\n\n")).trim();
        promptText = prefix ? `${prefix}\n\n${turn.text}` : turn.text;
      }

      const child = spawnCli(config.cli, args, {
        stdio: ["pipe", "pipe", "pipe"],
        cwd: turn.cwd,
        env,
        box: { rw: [home], allowEnv: instanceEnvNames(input.environment, env), engine: DRIVER_KIND },
      }, "bot");

      let settled = false;
      let completion: Promise<void> | null = null;
      let assistantText = "";
      let stderrText = "";
      let sessionId: string | null = resumeId;
      let streamedAnyText = false;
      const openTools: Array<{ itemId: string; name: string }> = [];

      const flushAssistantText = () => {
        const text = assistantText;
        assistantText = "";
        if (!text.trim()) return;
        emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", text });
      };

      const settle = (
        ok: boolean,
        stopReason?: string | null,
        usage?: { input: number; output: number; cachedInput?: number },
        cost?: number,
      ): Promise<void> => {
        if (completion) return completion;
        settled = true;
        completion = (async () => {
          try {
            child.stdin.end();
          } catch {}
          if (child.exitCode === null && child.signalCode === null) {
            await killCliTree(child);
          }
          active.delete(threadId);
          flushAssistantText();
          if (ok && sessionId) {
            if (pendingReceipt) {
              try {
                writePromptSplitReceipt("freehand", pendingReceipt.key, pendingReceipt.receipt);
              } catch {}
            } else if (!resumeId && halves.stable !== null) {
              const key = JSON.stringify([threadId, sessionId]);
              const split = splitSessionPrompt(
                halves.stable,
                halves.volatile,
                null,
                turn.system,
                "",
                Boolean(turn.mentionTurn),
                PROMPT_RE_ANCHOR_TURNS, { volatileSections: turn.systemVolatileSections },
              );
              try {
                writePromptSplitReceipt("freehand", key, split.receipt);
              } catch {}
            }
          }
          emit({
            ...base(threadId, turnId),
            type: "turn.completed",
            ok,
            stopReason: stopReason ?? (ok ? "end_turn" : "failed"),
            ...(usage ? { usage } : {}),
            ...(cost === undefined ? {} : { cost }),
          });
        })();
        void completion.catch((error: Error) => {
          completion = null;
          emit({ ...base(threadId, turnId), type: "runtime.error", message: error.message });
        });
        return completion;
      };

      const stop = () => settle(true, "cancelled");
      active.set(threadId, { stop, turnId });

      const onEvent = (evt: FreehandJsonEvent) => {
        appendNative(threadId, { dir: "in", source: "freehand.json", msg: evt });
        if (settled) return;
        switch (evt.type) {
          case "session": {
            if (typeof evt.id === "string" && evt.id.trim()) {
              sessionId = evt.id.trim();
              emit({
                ...base(threadId, turnId),
                type: "session.started",
                sessionId,
                model: typeof turn.model === "string" && turn.model.trim() ? turn.model.trim() : null,
              });
            }
            return;
          }
          case "text": {
            if (typeof evt.delta === "string" && evt.delta.length > 0) {
              streamedAnyText = true;
              assistantText += evt.delta;
              emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: evt.delta });
            }
            return;
          }
          case "reasoning": {
            if (typeof evt.delta === "string" && evt.delta.length > 0) {
              emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "reasoning_text", delta: evt.delta });
            }
            return;
          }
          case "tool_start": {
            flushAssistantText();
            const name = typeof evt.name === "string" && evt.name ? evt.name : "tool";
            const itemId = newId();
            openTools.push({ itemId, name });
            emit({
              ...base(threadId, turnId),
              type: "item.started",
              itemType: "tool",
              itemId,
              title: name,
              summary: commandSummary(evt.args),
              input: toolDetailPreview(evt.args),
            });
            return;
          }
          case "tool_end": {
            const name = typeof evt.name === "string" ? evt.name : "";
            const idx = openTools.findIndex((entry) => entry.name === name);
            const matched = idx >= 0 ? openTools.splice(idx, 1)[0] : openTools.shift();
            const output = typeof evt.result === "string" ? evt.result : toolDetailPreview(evt.result);
            emit({
              ...base(threadId, turnId),
              type: "item.completed",
              itemType: "tool",
              itemId: matched?.itemId ?? newId(),
              ok: true,
              output: toolDetailPreview(output),
            });
            return;
          }
          case "compaction": {
            flushAssistantText();
            emit({ ...base(threadId, turnId), type: "context.compacted" });
            return;
          }
          case "result": {
            const usage = freehandUsageFromEvent(evt.usage);
            if (usage) {
              const cw = models.options.find((option) => option.id === (evt.model || turn.model))?.contextWindow;
              emit({
                ...base(threadId, turnId),
                type: "thread.token-usage.updated",
                input: usage.input,
                output: usage.output,
                ...(usage.cachedInput === undefined ? {} : { cachedInput: usage.cachedInput }),
                ...(usage.contextTokens === undefined ? {} : { contextTokens: usage.contextTokens }),
                ...(typeof cw === "number" && cw > 0 ? { contextWindow: cw } : {}),
              });
            }
            const status = typeof evt.status === "string" ? evt.status : "done";
            if (status === "error" || status === "stopped_usage_limit" || status === "context_full") {
              const msg = String(evt.summary || stderrText.trim() || `Freehand turn ended with ${status}`).slice(0, 2_000);
              emit({ ...base(threadId, turnId), type: "runtime.error", message: msg });
              void settle(false, "failed", usage, usage?.costUsd);
              return;
            }
            if (!streamedAnyText && typeof evt.summary === "string" && evt.summary.trim()) {
              assistantText += evt.summary;
              emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: evt.summary });
            }
            const stopReason = status === "interrupted" ? "cancelled" : "end_turn";
            void settle(true, stopReason, usage, usage?.costUsd);
            return;
          }
          default:
            return;
        }
      };

      let lineBuf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        lineBuf += chunk;
        for (;;) {
          const nl = lineBuf.indexOf("\n");
          if (nl === -1) break;
          const line = lineBuf.slice(0, nl).trim();
          lineBuf = lineBuf.slice(nl + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof (parsed as { type?: unknown }).type === "string") {
              onEvent(parsed as FreehandJsonEvent);
            }
          } catch {}
        }
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (stderrText.length < 4000) stderrText += chunk;
      });

      child.on("error", (err) => {
        const fail = describeSpawnFailure(err as NodeJS.ErrnoException, config.cli, turn.cwd);
        emit({ ...base(threadId, turnId), type: "runtime.error", message: fail.message, setup: fail.setup });
        void settle(false);
      });

      child.on("close", (code) => {
        if (lineBuf.trim()) {
          try {
            const parsed = JSON.parse(lineBuf.trim()) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof (parsed as { type?: unknown }).type === "string") {
              onEvent(parsed as FreehandJsonEvent);
            }
          } catch {}
          lineBuf = "";
        }
        if (settled) return;
        const msg = stderrText.trim() || `Freehand exited before replying${code !== null ? ` (exit ${code})` : ""}`;
        emit({ ...base(threadId, turnId), type: "runtime.error", message: msg.slice(0, 2_000) });
        void settle(false);
      });

      emit({ ...base(threadId, turnId), type: "turn.started" });
      try {
        child.stdin.write(promptText);
        child.stdin.end();
      } catch (err) {
        emit({
          ...base(threadId, turnId),
          type: "runtime.error",
          message: String((err as Error)?.message ?? err).slice(0, 2_000),
        });
        void settle(false);
      }
      return { turnId };
    };

    const snapshot = async (): Promise<ProviderSnapshot> => {
      const env = freehandEnvironment(sourceEnvironment());
      const home = freehandHomeDir(env);
      const allowEnv = instanceEnvNames(input.environment, env);
      const version = await new Promise<string | null>((resolve) => {
        execCliBoxed(
          config.cli,
          ["--version"],
          { env, timeout: VERSION_TIMEOUT_MS, maxBuffer: 256 * 1024, box: { allowEnv, engine: DRIVER_KIND, rw: [home] } },
          (error, stdout) => resolve(error ? null : (stdout.trim() || null)),
        );
      });
      if (!version) {
        return {
          state: "unavailable",
          reason: `\`${config.cli}\` CLI not found`,
          reasonCode: { code: "cli-not-found", params: { cli: config.cli } },
        };
      }
      const meta = readFreehandLocalMeta(env);
      if (meta.hasGateway) return { state: "available", version, authenticated: true };
      const authenticated = await new Promise<boolean>((resolve) => {
        execCliBoxed(
          config.cli,
          ["status"],
          { env, timeout: STATUS_TIMEOUT_MS, maxBuffer: 256 * 1024, box: { allowEnv, engine: DRIVER_KIND, rw: [home] } },
          (error) => resolve(!error),
        );
      });
      return { state: "available", version, authenticated };
    };

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      displayName: input.displayName,
      enabled: input.enabled,
      get models() {
        return models;
      },
      refreshModels: readModels,
      ...(startupModelRefresh ? { startupModelRefresh } : {}),
      snapshot,
      adapter: {
        provider: DRIVER_KIND,
        capabilities: {
          sessionModelSwitch: "in-session",
          effortLevels: EFFORT_LEVELS,
        },
        sendTurn,
        interruptTurn: async (threadId) => {
          await active.get(threadId)?.stop();
        },
        respondToRequest: async () => "unavailable",
        hasSession: (threadId) => active.has(threadId),
        stopAll,
        onEvent: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      dispose: async () => {
        try {
          await stopAll();
        } finally {
          listeners.clear();
        }
      },
    };
  },
};
