import { z } from "zod";
import { otherProviderSelection } from "../checker-model.ts";
import type { AppConfig } from "../config.ts";
import type { ModelSelection, ProviderInstanceDescription } from "../contracts.ts";
import type { DefaultSelectionContext, SelectableInstance } from "../default-model-selection.ts";
import { ENGINE_LIST_REUSE_MS } from "../harness/registry.ts";
import { SUGGESTION_MAX_AGE_MS, suggestedSelection } from "../host/suggested-selection.ts";
import { pickBotName } from "../names.ts";
import { botSkillTemplateSchema, newBotDefaultsSchema } from "../new-bot-defaults.ts";
import { fetchSkillFromSource, skillImportToken } from "../skill-fetch.ts";
import { parseSkillMd, scanSkillText } from "../skills.ts";
import { githubAudience } from "./github-sign-in.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface BotDefaultsRouteDeps {
  cfg(): AppConfig;
  describeEngines(options?: { reuse?: { ms: number; maxAgeMs: number; changed: () => void } }): Promise<ProviderInstanceDescription[]>;
  broadcastConfig(): void;
  defaultSelection(preferred: ModelSelection | undefined, instances: readonly ProviderInstanceDescription[]): Promise<ModelSelection>;
  hostedModels: boolean;
  selectableInstances(instances: readonly ProviderInstanceDescription[]): SelectableInstance[];
  selectionContext(): DefaultSelectionContext;
  botNames(): string[];
  cloudTeam: boolean;
  fetchSkill?: typeof fetchSkillFromSource;
  skillImportToken?: typeof skillImportToken;
}

const previewBodySchema = z.object({ source: z.string().min(1).max(2000) }).strict();

export function createBotDefaultsRoutes(deps: BotDefaultsRouteDeps): RouteHandler {
  const fetchSkill = deps.fetchSkill ?? fetchSkillFromSource;
  const resolveImportToken = deps.skillImportToken ?? skillImportToken;

  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (method === "GET" && path === "/api/bot-defaults") {
      const defaults = structuredClone(deps.cfg().newBotDefaults ?? newBotDefaultsSchema.parse({}));
      const reused = (ms: number) => deps.describeEngines({
        reuse: { ms, maxAgeMs: SUGGESTION_MAX_AGE_MS, changed: () => deps.broadcastConfig() },
      });
      const modelSelection = await suggestedSelection({
        reused: (age) => reused(age.ms),
        fresh: () => deps.describeEngines(),
        select: (instances) => deps.defaultSelection(undefined, instances),
      });
      const checker = url.searchParams.get("checker") === "1" && !deps.hostedModels
        ? otherProviderSelection(
            deps.selectableInstances(await reused(ENGINE_LIST_REUSE_MS)),
            defaults.profile.modelSelection?.instanceId ? defaults.profile.modelSelection : modelSelection,
            deps.selectionContext(),
          )
        : undefined;
      return json(res, 200, {
        defaults,
        modelSelection,
        suggestedName: pickBotName(deps.botNames()),
        ...(checker === undefined ? {} : { checkerModelSelection: checker }),
      });
    }

    if (method === "POST" && path === "/api/bot-defaults/skills/preview") {
      const checked = previewBodySchema.safeParse(await readBody(req));
      if (!checked.success) return json(res, 400, { error: checked.error.message });
      const input = checked.data;
      const fetched = await fetchSkill(input.source, fetch, undefined, () => resolveImportToken(githubAudience(auth, deps.cloudTeam)));
      if ("error" in fetched) return json(res, 422, { error: fetched.error });
      const skills = [];
      for (const skill of fetched.skills) {
        const text = skill.files.find((file) => file.path === "SKILL.md")?.content.toString("utf8");
        if (text === undefined) continue;
        const parsed = parseSkillMd(text);
        if ("error" in parsed) return json(res, 422, { error: parsed.error });
        const extra = skill.files.length - 1;
        const skippedWarnings = extra > 0
          ? [`${extra} supporting file${extra === 1 ? "" : "s"} left out — a skill added while making a bot keeps only SKILL.md; import it from the bot's Skills afterwards for the whole folder`]
          : [];
        const template = botSkillTemplateSchema.safeParse({
          name: parsed.name,
          description: parsed.description,
          source: skill.source,
          text,
          enabled: false,
          warnings: [...scanSkillText(text), ...skippedWarnings],
        });
        if (!template.success) return json(res, 422, { error: template.error.message });
        skills.push(template.data);
      }
      return json(res, 200, { skills });
    }

    return PASS;
  };
}
