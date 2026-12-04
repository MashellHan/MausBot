import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config.ts";
import type { ModelSelection, ProviderInstanceDescription } from "../contracts.ts";
import type { SelectableInstance } from "../default-model-selection.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createBotDefaultsRoutes, type BotDefaultsRouteDeps } from "./bot-defaults.ts";
import { PASS } from "./table.ts";

const LOOPBACK_AUTH: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

interface InvokeResult {
  passed: boolean;
  status?: number;
  body?: unknown;
}

async function invoke(
  deps: BotDefaultsRouteDeps,
  input: { method: string; path: string; body?: unknown; auth?: RequestAuth },
): Promise<InvokeResult> {
  const handler = createBotDefaultsRoutes(deps);
  let status: number | undefined;
  let replyBody: unknown;
  const url = new URL(input.path, "http://127.0.0.1");
  const out = await handler({
    req: {} as IncomingMessage,
    res: {} as ServerResponse,
    url,
    path: url.pathname,
    method: input.method,
    auth: input.auth ?? LOOPBACK_AUTH,
    json: (_res, code, body) => {
      status = code;
      replyBody = body;
    },
    readBody: async () => input.body,
  });
  return { passed: out === PASS, status, body: replyBody };
}

function makeEngine(id: string, driverKind: "codex" | "claude", model: string): ProviderInstanceDescription {
  return {
    instanceId: id,
    label: id,
    driverKind,
    transport: "acp",
    snapshot: { state: "available", authenticated: true, ready: true },
    models: {
      default: model,
      options: [{ id: model, label: model }],
    },
  } as unknown as ProviderInstanceDescription;
}

function makeDeps(overrides: Partial<BotDefaultsRouteDeps> = {}) {
  const engines = [
    makeEngine("codex-main", "codex", "gpt-5"),
    makeEngine("claude-main", "claude", "claude-sonnet"),
  ];
  const describeEngines = vi.fn(async () => engines);
  const broadcastConfig = vi.fn();
  const defaultSelection = vi.fn(async (_preferred: ModelSelection | undefined, list: readonly ProviderInstanceDescription[]) => {
    const first = list[0];
    return first
      ? { instanceId: first.instanceId, model: first.models.default ?? "" }
      : { instanceId: "", model: "" };
  });
  const fetchSkill = vi.fn(async () => ({
    skills: [
      {
        source: "https://example.com/skill",
        files: [
          {
            path: "SKILL.md",
            content: Buffer.from("---\nname: helper\ndescription: Helps out\n---\n# Helper\nBe concise.\n", "utf8"),
          },
        ],
      },
    ],
  }));
  const skillImportToken = vi.fn(async () => ({ token: null }));

  const deps: BotDefaultsRouteDeps = {
    cfg: () => ({} as AppConfig),
    describeEngines,
    broadcastConfig,
    defaultSelection,
    hostedModels: false,
    selectableInstances: (list) => list as unknown as SelectableInstance[],
    selectionContext: () => ({}),
    botNames: () => [],
    cloudTeam: false,
    fetchSkill: fetchSkill as unknown as BotDefaultsRouteDeps["fetchSkill"],
    skillImportToken,
    ...overrides,
  };

  return { deps, describeEngines, broadcastConfig, defaultSelection, fetchSkill, skillImportToken };
}

describe("createBotDefaultsRoutes", () => {
  it("returns PASS for unrelated routes and methods", async () => {
    const { deps } = makeDeps();
    expect((await invoke(deps, { method: "POST", path: "/api/bot-defaults" })).passed).toBe(true);
    expect((await invoke(deps, { method: "GET", path: "/api/bot-defaults/skills/preview" })).passed).toBe(true);
    expect((await invoke(deps, { method: "GET", path: "/api/health" })).passed).toBe(true);
  });

  describe("GET /api/bot-defaults", () => {
    it("returns cloned defaults, suggested model selection, and suggested bot name without checker when not requested", async () => {
      const { deps, describeEngines } = makeDeps({ botNames: () => ["Maus"] });
      const result = await invoke(deps, { method: "GET", path: "/api/bot-defaults" });

      expect(result.passed).toBe(false);
      expect(result.status).toBe(200);
      const body = result.body as Record<string, unknown>;
      expect(body.defaults).toBeTruthy();
      expect(body.modelSelection).toEqual({ instanceId: "codex-main", model: "gpt-5" });
      expect(typeof body.suggestedName).toBe("string");
      expect(body.suggestedName).not.toBe("Maus");
      expect("checkerModelSelection" in body).toBe(false);
      expect(describeEngines).toHaveBeenCalledTimes(1);
    });

    it("includes checkerModelSelection from another provider when checker=1 and hostedModels is false", async () => {
      const { deps } = makeDeps();
      const result = await invoke(deps, { method: "GET", path: "/api/bot-defaults?checker=1" });

      expect(result.status).toBe(200);
      const body = result.body as Record<string, unknown>;
      expect(body.checkerModelSelection).toEqual({ instanceId: "claude-main", model: "claude-sonnet" });
    });

    it("omits checkerModelSelection when hostedModels is true even if checker=1", async () => {
      const { deps } = makeDeps({ hostedModels: true });
      const result = await invoke(deps, { method: "GET", path: "/api/bot-defaults?checker=1" });

      expect(result.status).toBe(200);
      const body = result.body as Record<string, unknown>;
      expect("checkerModelSelection" in body).toBe(false);
    });

    it("falls back to fresh engine description when reused selection is empty", async () => {
      const { deps, describeEngines } = makeDeps({
        defaultSelection: vi
          .fn()
          .mockResolvedValueOnce({ instanceId: "", model: "" })
          .mockResolvedValueOnce({ instanceId: "claude-main", model: "claude-sonnet" }),
      });

      const result = await invoke(deps, { method: "GET", path: "/api/bot-defaults" });

      expect(result.status).toBe(200);
      expect((result.body as Record<string, unknown>).modelSelection).toEqual({
        instanceId: "claude-main",
        model: "claude-sonnet",
      });
      expect(describeEngines).toHaveBeenCalledTimes(2);
      expect(describeEngines.mock.calls[1]).toEqual([]);
    });
  });

  describe("POST /api/bot-defaults/skills/preview", () => {
    it("returns 400 when body fails validation", async () => {
      const { deps } = makeDeps();
      expect((await invoke(deps, { method: "POST", path: "/api/bot-defaults/skills/preview", body: {} })).status).toBe(400);
      expect((await invoke(deps, { method: "POST", path: "/api/bot-defaults/skills/preview", body: { source: "ok", extra: 1 } })).status).toBe(400);
    });

    it("returns 422 when fetchSkill returns an error", async () => {
      const { deps } = makeDeps({
        fetchSkill: vi.fn(async () => ({ error: "not found" })) as unknown as BotDefaultsRouteDeps["fetchSkill"],
      });
      const result = await invoke(deps, {
        method: "POST",
        path: "/api/bot-defaults/skills/preview",
        body: { source: "https://example.com/missing" },
      });

      expect(result.status).toBe(422);
      expect(result.body).toEqual({ error: "not found" });
    });

    it("parses valid skills and reports warnings for skipped supporting files", async () => {
      const customFetchSkill = vi.fn(async () => ({
        skills: [
          {
            source: "https://example.com/multi",
            files: [
              {
                path: "SKILL.md",
                content: Buffer.from("---\nname: helper\ndescription: Helps out\n---\n# Helper\nBe concise.\n", "utf8"),
              },
              {
                path: "notes.txt",
                content: Buffer.from("extra", "utf8"),
              },
            ],
          },
        ],
      }));
      const { deps } = makeDeps({
        fetchSkill: customFetchSkill as unknown as BotDefaultsRouteDeps["fetchSkill"],
      });

      const result = await invoke(deps, {
        method: "POST",
        path: "/api/bot-defaults/skills/preview",
        body: { source: "https://example.com/multi" },
      });

      expect(result.status).toBe(200);
      expect(customFetchSkill).toHaveBeenCalledTimes(1);
      const skills = (result.body as { skills: Array<{ name: string; enabled: boolean; warnings: string[] }> }).skills;
      expect(skills).toHaveLength(1);
      expect(skills[0]!.name).toBe("helper");
      expect(skills[0]!.enabled).toBe(false);
      expect(skills[0]!.warnings).toEqual([
        "1 supporting file left out — a skill added while making a bot keeps only SKILL.md; import it from the bot's Skills afterwards for the whole folder",
      ]);
    });

    it("returns 422 when SKILL.md frontmatter is invalid", async () => {
      const { deps } = makeDeps({
        fetchSkill: vi.fn(async () => ({
          skills: [
            {
              source: "https://example.com/bad",
              files: [
                {
                  path: "SKILL.md",
                  content: Buffer.from("no frontmatter here", "utf8"),
                },
              ],
            },
          ],
        })) as unknown as BotDefaultsRouteDeps["fetchSkill"],
      });

      const result = await invoke(deps, {
        method: "POST",
        path: "/api/bot-defaults/skills/preview",
        body: { source: "https://example.com/bad" },
      });

      expect(result.status).toBe(422);
      expect((result.body as { error: string }).error).toBeTruthy();
    });
  });
});
