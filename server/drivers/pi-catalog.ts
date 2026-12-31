import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GLOBAL_EFFORT_LEVELS, type EffortLevel } from "../../shared/model-selection.ts";
import type { ModelCatalog } from "../contracts.ts";
import { configuredProviderRoute, loopbackOriginTag } from "../model-provider-routes.ts";
import { killCliTree, spawnCli } from "../procs.ts";
import { assertPiAuthReachableInBox, readPiDefaultModel } from "./pi-agent-dir.ts";
import { decodePiFrame, PiRpcChunks, piLineReader } from "./pi-rpc.ts";

export function piThinkingLevel(effort: EffortLevel): (typeof GLOBAL_EFFORT_LEVELS)[number] | "off" {
  return effort === "none" ? "off" : effort === "persistent" ? "max" : effort;
}

interface PiModelEntry {
  provider: string;
  id: string;
  name?: string;
  baseUrl?: string;
  contextWindow?: number;
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<ReturnType<typeof piThinkingLevel>, string | null>>;
}

interface PiModelsResponse {
  type: "response";
  command: "get_available_models";
  success: boolean;
  data?: { models?: PiModelEntry[] };
}

export function piCatalogFromFrame(frame: unknown, fallbackDefault: string): ModelCatalog | null {
  const res = frame as PiModelsResponse;
  if (res?.type !== "response" || res.command !== "get_available_models" || !res.success) return null;
  const options: ModelCatalog["options"] = [];
  for (const m of res.data?.models ?? []) {
    if (typeof m?.provider !== "string" || !m.provider || typeof m.id !== "string" || !m.id) continue;
    const id = `${m.provider}/${m.id}`;
    const contextWindow = typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow) && m.contextWindow > 0
      ? Math.floor(m.contextWindow)
      : undefined;
    const effortLevels = typeof m.reasoning === "boolean" ? piModelEffortLevels(m) : undefined;
    const hasBaseUrl = typeof m.baseUrl === "string" && m.baseUrl.length > 0;
    const loopbackOrigin = hasBaseUrl ? loopbackOriginTag(m.baseUrl) : undefined;
    options.push({
      id, label: typeof m.name === "string" ? m.name : m.id, custom: true, provider: m.provider,
      ...(hasBaseUrl ? { providerRoute: configuredProviderRoute(m.provider, m.provider, m.baseUrl) } : {}),
      ...(loopbackOrigin ? { loopbackOrigin } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(effortLevels ? { effortLevels } : {}),
    });
  }
  return { default: fallbackDefault || (options[0]?.id ?? ""), options };
}

function piModelEffortLevels(model: PiModelEntry): EffortLevel[] {
  if (!model.reasoning) return [];
  // Pi 1.5.2 excludes null mappings and requires an explicit mapping for xhigh and max.
  return GLOBAL_EFFORT_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[piThinkingLevel(level)];
    return mapped !== null && ((level !== "xhigh" && level !== "max") || typeof mapped === "string");
  });
}

export function parsePiCatalog(stdout: string, fallbackDefault = ""): ModelCatalog {
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    const catalog = piCatalogFromFrame(msg, fallbackDefault);
    if (catalog) return catalog;
  }
  return { default: fallbackDefault, options: [] };
}

const PI_DISCOVERY_FALLBACK_ARGS = ["--mode", "rpc", "--no-session"];
const PI_DISCOVERY_ARGS = [...PI_DISCOVERY_FALLBACK_ARGS, "--no-mcp", "--no-extensions"];
const PI_NEGOTIATE_FRAME = { id: "negotiate", type: "negotiate_protocol", protocolVersion: 2 };
const UNKNOWN_OPTION = /unknown option|unrecognized option|unknown flag|unexpected argument|--no-mcp|--no-extensions/i;

function probePiModelsOnce(
  cli: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
  allowEnv: readonly string[],
  agentDir?: string,
): Promise<{ catalog: ModelCatalog; rejectedFlags: boolean }> {
  const cwd = mkdtempSync(join(tmpdir(), "omb-pi-models-"));
  const removeCwd = () => { try { rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {} };
  let child: ReturnType<typeof spawnCli>;
  try {
    child = spawnCli(cli, [...args], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env,
      box: { allowEnv, engine: "piAgent", rw: agentDir ? [agentDir] : [] },
    });
  } catch {
    removeCwd();
    return Promise.resolve({ catalog: { default: "", options: [] }, rejectedFlags: false });
  }
  return new Promise((resolve) => {
    let done = false;
    let stderr = "";
    const fallbackDefault = readPiDefaultModel(env);
    const finish = (catalog: ModelCatalog, rejectedFlags = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void killCliTree(child).catch(() => {}).finally(() => {
        removeCwd();
        resolve({ catalog, rejectedFlags });
      });
    };
    const timer = setTimeout(() => finish({ default: "", options: [] }), 15_000);
    timer.unref?.();
    const chunks = new PiRpcChunks();
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 2_048) stderr += chunk;
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", piLineReader((line) => {
      const frame = decodePiFrame(line, chunks);
      if (frame?.command !== "get_available_models") return false;
      finish(piCatalogFromFrame(frame, fallbackDefault) ?? { default: fallbackDefault, options: [] });
      return true;
    }));
    child.on("error", () => finish({ default: "", options: [] }));
    child.on("close", (code) => finish({ default: "", options: [] }, code !== 0 && UNKNOWN_OPTION.test(stderr)));
    child.stdin.on("error", () => {});
    try {
      child.stdin.write(`${JSON.stringify(PI_NEGOTIATE_FRAME)}\n`);
      child.stdin.write(JSON.stringify({ id: "catalog", type: "get_available_models" }) + "\n");
    } catch {
      finish({ default: "", options: [] });
    }
  });
}

/** Security: Pi loads its extensions from its agent folder on every start, so while the bot box is on its model list runs in
 * the box, as a bot's turn does. Discovery disables MCP servers and extensions in a throwaway folder and falls back only
 * when an older CLI rejects those flags. `allowEnv`: the keys the instance's own settings put in `env`. */
export async function fetchPiModels(
  cli: string,
  env: Record<string, string | undefined>,
  allowEnv: readonly string[] = [],
  agentDir?: string,
): Promise<ModelCatalog> {
  if (agentDir) assertPiAuthReachableInBox(agentDir, env, cli);
  const first = await probePiModelsOnce(cli, PI_DISCOVERY_ARGS, env, allowEnv, agentDir);
  if (first.catalog.options.length || !first.rejectedFlags) return first.catalog;
  return (await probePiModelsOnce(cli, PI_DISCOVERY_FALLBACK_ARGS, env, allowEnv, agentDir)).catalog;
}
