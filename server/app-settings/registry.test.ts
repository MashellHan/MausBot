import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { CredentialConfig } from "../../shared/credential-request.ts";
import type { WindowPrefId } from "../../shared/app-settings.ts";
import type { AppConfig } from "../config.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import type { RouteHandler } from "../routes/table.ts";
import type { BotRecord, Store } from "../store.ts";
import {
  createSettingsRegistry,
  display,
  findSettings,
  personOnly,
  routeBackedRegistry,
  settingLocation,
  withoutKeys,
  type AppRoute,
  type RegistryDeps,
  type SettingEntry,
  type WritableEntry,
} from "./registry.ts";

function makeBot(fields: Partial<BotRecord> & { id: string; name: string }): BotRecord {
  return {
    color: "blue",
    approvalMode: "ask",
    ...fields,
  } as BotRecord;
}

function makeHarness(initial: {
  cfg?: AppConfig;
  bots?: BotRecord[];
  sections?: string[];
  credentials?: CredentialConfig;
  windowValues?: Partial<Record<WindowPrefId, unknown>>;
  engines?: Array<{ instanceId: string; name: string; working: boolean }>;
  savedStepsHere?: boolean;
  chosenEngines?: string[];
} = {}) {
  let currentCfg: AppConfig = initial.cfg ?? ({} as AppConfig);
  let currentBots: BotRecord[] = initial.bots ?? [];
  let currentSections: string[] = initial.sections ?? [];
  let currentCreds: CredentialConfig = initial.credentials ?? {};
  let currentEngines = initial.engines ?? [];
  let savedStepsAvailable = initial.savedStepsHere ?? true;
  const chosenSet = new Set(initial.chosenEngines ?? []);
  const windowStore = new Map<WindowPrefId, unknown>(
    Object.entries(initial.windowValues ?? {}) as Array<[WindowPrefId, unknown]>,
  );

  const saveConfig = vi.fn(async (_patch: Record<string, unknown>): Promise<string | null> => null);
  const reorderBots = vi.fn(async (_botIds: string[]): Promise<string | null> => null);
  const groupBots = vi.fn(async (_name: string, _botIds: string[]): Promise<string | null> => null);
  const pinBot = vi.fn(async (botId: string, pinned: boolean): Promise<string | null> => {
    const target = currentBots.find((b) => b.id === botId);
    if (target) target.pinned = pinned;
    return null;
  });
  const patchBot = vi.fn(async (_botId: string, _body: Record<string, unknown>): Promise<string | null> => null);
  const call = vi.fn(
    async (
      _route: AppRoute,
      _method: "POST" | "PUT" | "PATCH" | "DELETE",
      _path: string,
      _body?: Record<string, unknown>,
    ): Promise<string | null> => null,
  );
  const read = vi.fn(async (_route: AppRoute, _path: string): Promise<Record<string, unknown> | null> => null);
  const renameBot = vi.fn(async (_botId: string, _name: string): Promise<string | null> => null);
  const colorBot = vi.fn(async (_botId: string, _color: string): Promise<string | null> => null);
  const archiveBot = vi.fn(
    async (_botId: string, _archived: boolean, _demoteChief: boolean): Promise<string | null> => null,
  );
  const showHelper = vi.fn(async (_botId: string, _shown: boolean): Promise<string | null> => null);
  const addEngine = vi.fn(
    async (_path: "openai-compat" | "claude-bedrock", _body: Record<string, unknown>): Promise<string | null> => null,
  );
  const removeEngine = vi.fn(async (_instanceId: string): Promise<string | null> => null);
  const windowWrite = vi.fn((id: WindowPrefId, value: unknown): string | null => {
    windowStore.set(id, value);
    return null;
  });

  const deps: RegistryDeps = {
    cfg: () => currentCfg,
    saveConfig,
    bots: () => currentBots,
    sections: () => currentSections,
    reorderBots,
    groupBots,
    pinBot,
    patchBot,
    call,
    read,
    paused: () => [],
    credentials: () => currentCreds,
    window: {
      read: (id) => windowStore.get(id),
      write: windowWrite,
    },
    engines: () => currentEngines,
    renameBot,
    colorBot,
    archiveBot,
    showHelper,
    savedStepsHere: () => savedStepsAvailable,
    engineChosen: (instanceId) => chosenSet.has(instanceId),
    addEngine,
    removeEngine,
  };

  const entries = createSettingsRegistry(deps);
  const byId = new Map<string, SettingEntry>(entries.map((entry) => [entry.id, entry]));

  return {
    entries,
    byId,
    get(id: string): SettingEntry {
      const entry = byId.get(id);
      if (!entry) throw new Error(`Missing setting entry: ${id}`);
      return entry;
    },
    writable(id: string): WritableEntry {
      const entry = byId.get(id);
      if (!entry || (entry.tier !== "safe" && entry.tier !== "confirm")) {
        throw new Error(`Missing writable setting entry: ${id}`);
      }
      return entry;
    },
    setCfg(next: AppConfig) {
      currentCfg = next;
    },
    setBots(next: BotRecord[]) {
      currentBots = next;
    },
    setSections(next: string[]) {
      currentSections = next;
    },
    setCreds(next: CredentialConfig) {
      currentCreds = next;
    },
    setEngines(next: Array<{ instanceId: string; name: string; working: boolean }>) {
      currentEngines = next;
    },
    setSavedStepsHere(next: boolean) {
      savedStepsAvailable = next;
    },
    setWindow(id: WindowPrefId, value: unknown) {
      if (value === undefined) windowStore.delete(id);
      else windowStore.set(id, value);
    },
    chosenSet,
    saveConfig,
    reorderBots,
    pinBot,
    renameBot,
    colorBot,
    archiveBot,
    showHelper,
    addEngine,
    removeEngine,
    windowWrite,
  };
}

describe("helper exports", () => {
  it("formats display values, resolves setting locations, and formats personOnly guidance", () => {
    expect(display(undefined)).toBe("");
    expect(display(null)).toBe("");
    expect(display("")).toBe("");
    expect(display("dark")).toBe("dark");
    expect(display(false)).toBe("false");
    expect(display(42)).toBe("42");
    expect(display({ a: 1 })).toBe('{"a":1}');

    expect(settingLocation("keys")).toContain("Settings");
    expect(settingLocation("the sidebar")).toBe("the sidebar");
    expect(personOnly("Custom address", "Settings → AI")).toBe(
      "Custom address is changed only by the person, in Settings → AI. Tell them where in one line; do not try another way.",
    );
  });

  it("blocks secret-like field names in withoutKeys unless explicitly exempted", () => {
    const schema = withoutKeys(z.object({ name: z.string(), keyFrom: z.string().optional() }).strict(), ["keyFrom"]);
    expect(schema.safeParse({ name: "My API", keyFrom: "openaiApiKey" }).success).toBe(true);

    for (const bad of [
      { name: "My API", apiKey: "sk-1" },
      { name: "My API", accessToken: "tok" },
      { name: "My API", clientSecret: "sec" },
      { name: "My API", userPassword: "pw" },
    ]) {
      const parsed = schema.safeParse(bad);
      expect(parsed.success, JSON.stringify(bad)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.message).toContain("Never put a key or token in the value");
      }
    }
  });
});

describe("createSettingsRegistry core entries", () => {
  it("deduplicates entries by id and exposes legacy appearance.advanced compatibility", async () => {
    const h = makeHarness({ windowValues: { "appearance.mode": "advanced" } });
    expect(new Set(h.entries.map((e) => e.id)).size).toBe(h.entries.length);

    const legacy = h.writable("appearance.advanced");
    expect(legacy.read()).toBe("true");
    expect(legacy.current(undefined)).toBe("advanced");

    // Passing false while in advanced drops to raw (not simple unless already simple).
    expect(await legacy.write(false)).toBeNull();
    expect(h.windowWrite).toHaveBeenLastCalledWith("appearance.mode", "raw");
    expect(legacy.read()).toBe("false");

    // Passing false while already simple keeps simple.
    h.setWindow("appearance.mode", "simple");
    expect(await legacy.write(false)).toBeNull();
    expect(h.windowWrite).toHaveBeenLastCalledWith("appearance.mode", "simple");

    // Passing true enables advanced, and passing a mode string forwards it directly.
    expect(await legacy.write(true)).toBeNull();
    expect(h.windowWrite).toHaveBeenLastCalledWith("appearance.mode", "advanced");
    expect(await legacy.write("simple")).toBeNull();
    expect(h.windowWrite).toHaveBeenLastCalledWith("appearance.mode", "simple");
  });

  it("validates and writes bots.pinned including unknown ids, partial refusal, thrown pinBot, and state drift", async () => {
    const h = makeHarness({
      bots: [
        makeBot({ id: "b1", name: "Alpha", pinned: true }),
        makeBot({ id: "b2", name: "Beta", pinned: false }),
      ],
    });
    const entry = h.writable("bots.pinned");
    expect(entry.read()).toBe("Alpha");

    expect(await entry.write(["missing"])).toBe("No bot has the id missing. Use list_bots for the ids.");
    expect(h.pinBot).not.toHaveBeenCalled();

    // Happy path: unpins b1, pins b2.
    expect(await entry.write(["b2"])).toBeNull();
    expect(h.pinBot).toHaveBeenCalledWith("b1", false);
    expect(h.pinBot).toHaveBeenCalledWith("b2", true);
    expect(entry.read()).toBe("Beta");

    // Refusal from pinBot propagates with incomplete prefix.
    h.pinBot.mockResolvedValueOnce("disk full");
    expect(await entry.write(["b1", "b2"])).toContain("Pinned bots did not finish.");
    expect(h.pinBot).toHaveBeenLastCalledWith("b1", true);

    // Thrown pinBot returns incomplete message without crashing.
    h.pinBot.mockRejectedValueOnce(new Error("boom"));
    expect(await entry.write(["b1", "b2"])).toBe(
      "Pinned bots did not finish. Check the current pins in the sidebar, then retry with the full list if needed.",
    );

    // If pinBot succeeds without mutating actual pinned state, final verification reports incomplete.
    h.pinBot.mockImplementationOnce(async () => null);
    expect(await entry.write(["b1", "b2"])).toBe(
      "Pinned bots did not finish. Check the current pins in the sidebar, then retry with the full list if needed.",
    );
  });

  it("enforces Advanced-only refusals and availability checks on window-backed confirm settings", async () => {
    const h = makeHarness({
      windowValues: {
        "appearance.mode": "simple",
        "appearance.showThreads": false,
        "appearance.toolsLayout": "rows",
        "appearance.pinnedCircles": false,
        "appearance.universalPins": false,
        "appearance.userBubbles": true,
        "general.notificationFeed": true,
        "general.followUp": "steer",
        "appearance.runCard": true,
      },
    });

    // Advanced-only settings refuse when mode is simple or raw (or legacy appearance.advanced=false).
    for (const [id, val] of [
      ["appearance.showThreads", true],
      ["appearance.toolsLayout", "toolbar"],
      ["appearance.pinnedCircles", true],
    ] as const) {
      const res = h.writable(id).describe!(val);
      expect(res).toMatchObject({ refusal: expect.stringContaining("shows only in Advanced mode") });
    }

    // Legacy fallback: mode undefined + appearance.advanced === false still blocks.
    h.setWindow("appearance.mode", undefined);
    h.setWindow("appearance.advanced", false);
    expect(h.writable("appearance.showThreads").describe!(true)).toMatchObject({
      refusal: expect.stringContaining("shows only in Advanced mode"),
    });

    // In Advanced mode, describe handles unchanged refusal and valid change descriptions.
    h.setWindow("appearance.mode", "advanced");
    expect(h.writable("appearance.showThreads").describe!(false)).toMatchObject({
      refusal: expect.stringContaining("already hidden"),
    });
    expect(h.writable("appearance.showThreads").describe!(true)).toMatchObject({
      change: expect.stringContaining("Show each bot's conversations"),
    });
    expect(h.writable("appearance.toolsLayout").describe!("toolbar")).toMatchObject({
      change: expect.stringContaining("toolbar icons"),
    });
    expect(h.writable("appearance.pinnedCircles").describe!(true)).toMatchObject({
      change: expect.stringContaining("circle grid"),
    });
    expect(h.writable("appearance.universalPins").describe!(true)).toMatchObject({
      change: expect.stringContaining("fixed top sidebar roster"),
    });
    expect(h.writable("appearance.userBubbles").describe!(false)).toMatchObject({
      change: expect.stringContaining("normal theme"),
    });
    expect(h.writable("general.notificationFeed").describe!(false)).toMatchObject({
      change: expect.stringContaining("Turn off the feed"),
    });
    expect(h.writable("general.followUp").describe!("queue")).toMatchObject({
      change: expect.stringContaining("queue typed follow-ups"),
    });
    expect(h.writable("appearance.runCard").describe!(false)).toMatchObject({
      change: expect.stringContaining("Hide the card"),
    });

    // When desktop window has not reported values, read says unavailable and describe refuses.
    h.setWindow("appearance.runCard", undefined);
    h.setWindow("appearance.showThreads", undefined);
    h.setWindow("general.followUp", undefined);
    expect(h.writable("appearance.runCard").read()).toBe("");
    expect(h.writable("appearance.runCard").describe!(true)).toMatchObject({
      refusal: expect.stringContaining("Open MausBot on this computer first"),
    });
    expect(h.writable("appearance.showThreads").read()).toContain("unavailable until MausBot is open");
    expect(h.writable("general.followUp").describe!("steer")).toMatchObject({
      refusal: expect.stringContaining("Open MausBot on this computer"),
    });
  });

  it("guards bot archiving, helper visibility, skill review/sharing, savedSteps, and browserProxy preview", async () => {
    const h = makeHarness({
      cfg: {
        features: { skillsLibrary: false, skillAuthoring: false, skillReview: true, savedSteps: true },
        browserEngine: { egress: { proxy: "socks5://127.0.0.1:1080" } },
      } as AppConfig,
      bots: [
        makeBot({ id: "helper-1", name: "Maus", defaultBot: {}, sidebarHidden: false }),
        makeBot({ id: "chief-1", name: "Ada", chiefOfStaff: true, hidden: false }),
        makeBot({ id: "moved-1", name: "Nomad", movedTo: { target: "cloud" } as unknown as BotRecord["movedTo"] }),
      ],
      savedStepsHere: false,
    });

    // Browser proxy hides address in read() and preview().
    const proxy = h.writable("desktops.browserProxy");
    expect(proxy.read()).toBe("set");
    expect(proxy.preview!("socks5://127.0.0.1:1080")).toBe("set");
    expect(proxy.preview!("")).toBe("");
    expect(proxy.value.safeParse("socks5://user:pass@127.0.0.1:1080").success).toBe(false);
    expect(proxy.value.safeParse("socks5://127.0.0.1:1080").success).toBe(true);

    // sidebar.showHelper acts only when there is a single place helper.
    const helperEntry = h.writable("sidebar.showHelper");
    expect(helperEntry.read()).toBe("shown");
    expect(helperEntry.describe!(false)).toMatchObject({ change: expect.stringContaining('Hide "Maus"') });
    expect(await helperEntry.write(false)).toBeNull();
    expect(h.showHelper).toHaveBeenCalledWith("helper-1", false);

    // bots.archived guards missing, moved, helper, already-archived, last-active, and demotes Chief of Staff.
    const archived = h.writable("bots.archived");
    expect(archived.describe!({ botId: "none", archived: true })).toMatchObject({ refusal: expect.stringContaining("No bot has the id none") });
    expect(archived.describe!({ botId: "moved-1", archived: true })).toMatchObject({ refusal: expect.stringContaining("moved to another computer") });
    expect(archived.describe!({ botId: "helper-1", archived: true })).toMatchObject({ refusal: expect.stringContaining("Use sidebar.showHelper") });
    expect(archived.describe!({ botId: "chief-1", archived: false })).toMatchObject({ refusal: expect.stringContaining("already active") });
    expect(archived.describe!({ botId: "chief-1", archived: true })).toMatchObject({
      change: expect.stringContaining("ending its Chief of Staff role"),
    });
    expect(await archived.write({ botId: "chief-1", archived: true })).toBeNull();
    expect(h.archiveBot).toHaveBeenCalledWith("chief-1", true, true);

    // Last active bot cannot be archived.
    h.setBots([makeBot({ id: "solo", name: "Solo", hidden: false })]);
    expect(await archived.write({ botId: "solo", archived: true })).toBe("The last active bot cannot be archived.");
    expect(helperEntry.describe!(true)).toMatchObject({ refusal: "This place has no single helper of its own." });
    expect(await helperEntry.write(true)).toBe("This place has no single helper of its own.");

    // Skill sharing & skill review require prerequisites.
    const shareSkills = h.writable("bots.shareLearnedSkills");
    expect(shareSkills.describe!("ask")).toEqual({ refusal: "Turn on the skills library in Settings first." });
    h.setCfg({ features: { skillsLibrary: true, skillAuthoring: false, skillReview: true } } as AppConfig);
    expect(shareSkills.describe!("ask")).toEqual({ refusal: "Turn on bot skill authoring in Settings first." });
    const skillReview = h.writable("bots.skillReview");
    expect(JSON.parse(skillReview.read())).toMatchObject({ pausedUntilAuthoringOn: true });
    expect(skillReview.describe!({ enabled: true })).toEqual({
      refusal: "Turn on bot skill authoring in Settings before enabling skill review.",
    });
    expect(skillReview.describe!({ enabled: false, steps: 20 })).toMatchObject({
      change: expect.stringContaining("Stop background skill review and set 20 tool steps"),
    });

    // savedSteps refuses enabling on unsupported hosts, allows disabling.
    const savedSteps = h.writable("desktops.savedSteps");
    expect(savedSteps.describe!(true)).toMatchObject({ refusal: expect.stringContaining("cannot run on this computer") });
    expect(savedSteps.describe!(false)).toMatchObject({ change: expect.stringContaining("Stop saving and replaying") });
  });

  it("blocks provider URL redirection when an API key is saved, while still allowing clearing or unchanged URL", async () => {
    const h = makeHarness({
      cfg: { anthropic: { url: "https://old.example.test", key: "sk-ant-secret" } } as AppConfig,
    });
    const anthropicUrl = h.writable("providers.anthropic.url");

    // Moving URL when a key is saved is refused as person-only.
    expect(await anthropicUrl.write("https://evil.example.test")).toContain("is changed only by the person");
    expect(h.saveConfig).not.toHaveBeenCalled();

    // Clearing to empty or writing the unchanged URL is allowed.
    expect(await anthropicUrl.write("https://old.example.test")).toBeNull();
    expect(await anthropicUrl.write("")).toBeNull();
    expect(h.saveConfig).toHaveBeenCalledTimes(2);
  });

  it("handles engines add/remove validation, secret-key stripping, duplicate local server check, and removal guards", async () => {
    const h = makeHarness({
      cfg: {
        instances: {
          "openai-compat-local": {
            driver: "openai-compat",
            displayName: "Local Ollama",
            config: { url: "http://127.0.0.1:11434", catalog: "ollama" },
          },
          "claude-bedrock-1": {
            driver: "claudeAgent",
            displayName: "Bedrock",
            config: { bedrock: true },
          },
        },
      } as unknown as AppConfig,
      credentials: { openai: { key: "sk-saved" } },
      engines: [
        { instanceId: "claude-main", name: "Claude", working: false },
        { instanceId: "openai-compat-local", name: "Local Ollama", working: true },
      ],
      chosenEngines: ["claude-bedrock-1"],
    });

    const engines = h.writable("engines");
    expect(engines.read()).toContain("claude-main: Claude (not working) (removed only in Settings)");
    expect(engines.read()).toContain("openai-compat-local: Local Ollama");

    // Rejects raw apiKey field at the Zod boundary.
    const rawKeyParse = engines.value.safeParse({
      kind: "openai-compat",
      name: "Custom",
      url: "https://api.example.test/v1",
      apiKey: "sk-leak",
    });
    expect(rawKeyParse.success).toBe(false);

    // Duplicate local Ollama URL refused.
    expect(engines.describe!({ kind: "ollama", url: "http://127.0.0.1:11434" })).toMatchObject({
      refusal: expect.any(String),
    });

    // OpenAI-compatible engine requires saved credential in keyFrom.
    expect(
      engines.describe!({
        kind: "openai-compat",
        name: "Groq Custom",
        url: "https://api.groq.example/v1",
        keyFrom: "groqApiKey",
      }),
    ).toMatchObject({ refusal: expect.stringContaining("Call set on keys.groqApiKey") });
    expect(
      await engines.write({
        kind: "openai-compat",
        name: "Groq Custom",
        url: "https://api.groq.example/v1",
        keyFrom: "groqApiKey",
      }),
    ).toContain("Call set on keys.groqApiKey");

    // Valid openai-compat, bedrock, and lmstudio writes forward expected payloads.
    expect(
      await engines.write({
        kind: "openai-compat",
        name: "My OpenAI",
        url: "https://api.example.test/v1",
        keyFrom: "openaiApiKey",
        models: ["gpt-5"],
      }),
    ).toBeNull();
    expect(h.addEngine).toHaveBeenLastCalledWith("openai-compat", {
      displayName: "My OpenAI",
      url: "https://api.example.test/v1",
      key: "sk-saved",
      models: ["gpt-5"],
    });

    expect(
      await engines.write({
        kind: "bedrock",
        name: "Corp Bedrock",
        awsProfile: "prod",
        awsRegion: "us-west-2",
        model: "anthropic.claude",
      }),
    ).toBeNull();
    expect(h.addEngine).toHaveBeenLastCalledWith("claude-bedrock", {
      displayName: "Corp Bedrock",
      awsProfile: "prod",
      awsRegion: "us-west-2",
      model: "anthropic.claude",
    });

    expect(await engines.write({ kind: "lmstudio", url: "http://127.0.0.1:1234" })).toBeNull();
    expect(h.addEngine).toHaveBeenLastCalledWith("openai-compat", {
      displayName: "LM Studio",
      url: "http://127.0.0.1:1234",
      key: "lm-studio",
      catalog: "lmstudio",
    });

    // Removal guards: unknown id, non-removable built-in, in-use engine, and only-working warning.
    expect(engines.describe!({ kind: "remove", instanceId: "ghost" })).toMatchObject({
      refusal: expect.stringContaining("No engine has the id ghost"),
    });
    expect(engines.describe!({ kind: "remove", instanceId: "claude-main" })).toMatchObject({
      refusal: expect.stringContaining("removed only by the user"),
    });
    expect(engines.describe!({ kind: "remove", instanceId: "claude-bedrock-1" })).toMatchObject({
      refusal: expect.stringContaining("Move them to another model first"),
    });
    expect(engines.describe!({ kind: "remove", instanceId: "openai-compat-local" })).toMatchObject({
      change: expect.stringContaining("It is your only working engine"),
    });
    expect(await engines.write({ kind: "remove", instanceId: "openai-compat-local" })).toBeNull();
    expect(h.removeEngine).toHaveBeenCalledWith("openai-compat-local");
  });

  it("reads secret and owner-only entries without ever exposing raw credentials", () => {
    const h = makeHarness({
      cfg: { cliStartup: { access: "tailscale" }, customDomain: "home.example.test" } as AppConfig,
      credentials: { openai: { key: "sk-never-reveal" } },
      sections: ["Engineering", "EmptyTeam"],
      bots: [
        makeBot({ id: "b1", name: "Ada", section: "Engineering", approvalMode: "full" }),
        makeBot({ id: "b2", name: "Ben", approvalMode: "ask" }),
      ],
    });

    const openaiKey = h.get("keys.openaiApiKey");
    expect(openaiKey.tier).toBe("secret");
    expect(openaiKey.read()).toBe("set");
    expect(openaiKey.read()).not.toContain("sk-never-reveal");
    expect(h.get("keys.groqApiKey").read()).toBe("");

    expect(h.get("bots.groups").read()).toBe("Engineering: Ada; EmptyTeam: (empty); ungrouped: Ben");
    expect(h.get("bots.approvalModes").read()).toBe("Ada: full; Ben: ask");
    expect(h.get("remote.access").read()).toBe("tailscale");
    expect(h.get("remote.domain").read()).toBe("home.example.test");
  });
});

describe("findSettings", () => {
  it("ranks exact id/label/synonym matches first, excludes legacy appearance.advanced, and respects limit", () => {
    const h = makeHarness();

    expect(findSettings(h.entries, "")).toEqual([]);
    expect(findSettings(h.entries, "a b !")).toEqual([]);

    const byExactId = findSettings(h.entries, "appearance.skin");
    expect(byExactId[0]?.id).toBe("appearance.skin");

    const bySynonym = findSettings(h.entries, "dark mode");
    expect(bySynonym[0]?.id).toBe("appearance.skin");

    // Legacy alias appearance.advanced is excluded from search results.
    const advHits = findSettings(h.entries, "advanced mode", 20);
    expect(advHits.some((entry) => entry.id === "appearance.advanced")).toBe(false);
    expect(advHits[0]?.id).toBe("appearance.mode");

    expect(findSettings(h.entries, "bot", 3)).toHaveLength(3);
  });
});

describe("routeBackedRegistry", () => {
  it("delegates writes and reads through route handlers, converts HTTP errors and throws into refusals, and lists enabled engines", async () => {
    const calls: Array<{ route: string; method: string; path: string; body: unknown }> = [];
    const makeRoute =
      (
        name: string,
        respond: (req: { method: string; path: string; body: unknown }) => { status: number; body: Record<string, unknown> } | Promise<{ status: number; body: Record<string, unknown> }>,
      ): RouteHandler =>
      async ({ req, res, path, method, json, readBody }) => {
        const body = await readBody(req);
        calls.push({ route: name, method, path, body });
        const reply = await respond({ method, path, body });
        json(res, reply.status, reply.body);
      };

    const routes = {
      config: makeRoute("config", ({ body }) =>
        (body as { language?: string })?.language === "xx"
          ? { status: 400, body: { error: "unsupported language" } }
          : { status: 200, body: { ok: true } },
      ),
      botOrder: makeRoute("botOrder", () => ({ status: 200, body: { ok: true } })),
      botPatch: makeRoute("botPatch", ({ path }) =>
        path.includes("broken")
          ? Promise.reject(new Error("route crashed"))
          : { status: 200, body: { ok: true } },
      ),
      sections: makeRoute("sections", () => ({ status: 500, body: {} })),
      instances: makeRoute("instances", () => ({ status: 200, body: { ok: true } })),
      starterAwake: makeRoute("starterAwake", () => ({ status: 200, body: { ok: true } })),
      skills: makeRoute("skills", () => ({ status: 200, body: { skills: [] } })),
    };

    const store: Pick<Store, "bots" | "sections" | "tasks"> = {
      bots: [
        makeBot({ id: "b1", name: "Ada", chiefOfStaff: true }),
        makeBot({ id: "broken", name: "Broken" }),
      ],
      sections: [],
      tasks: () => [],
    };

    const providers: Pick<ProviderRegistry, "instances" | "lastSnapshot"> = {
      instances: () =>
        [
          { instanceId: "inst-1", driverKind: "claude", enabled: true, displayName: "My Claude" },
          { instanceId: "inst-disabled", driverKind: "codex", enabled: false, displayName: "Off" },
        ] as ReturnType<ProviderRegistry["instances"]>,
      lastSnapshot: (id) =>
        (id === "inst-1" ? { state: "available" } : undefined) as ReturnType<ProviderRegistry["lastSnapshot"]>,
    };

    const entries = routeBackedRegistry({
      cfg: () => ({}) as AppConfig,
      store,
      routes,
      providers,
      credentials: () => ({}),
      window: { read: () => undefined, write: () => null },
      paused: () => [],
      savedStepsHere: () => false,
    });
    const byId = new Map(entries.map((e) => [e.id, e]));

    // Enabled engines only are surfaced.
    const enginesEntry = byId.get("engines") as WritableEntry;
    expect(enginesEntry.read()).toContain("inst-1: My Claude");
    expect(enginesEntry.read()).not.toContain("inst-disabled");

    // Config route success and HTTP 400 error body -> refusal string.
    const lang = byId.get("general.language") as WritableEntry;
    expect(await lang.write("en")).toBeNull();
    expect(await lang.write("xx")).toBe("unsupported language");

    // Archive bot passes hidden + chiefOfStaff:false when demoting Chief of Staff.
    const archived = byId.get("bots.archived") as WritableEntry;
    expect(await archived.write({ botId: "b1", archived: true })).toBeNull();
    expect(calls.at(-1)).toEqual({
      route: "botPatch",
      method: "PATCH",
      path: "/api/bots/b1",
      body: { hidden: true, chiefOfStaff: false },
    });

    // Thrown route handler is caught and returned as error message.
    const rename = byId.get("bots.name") as WritableEntry;
    expect(await rename.write({ botId: "broken", name: "Fixed" })).toBe("route crashed");

    // Remove engine routes DELETE /api/instances/:id.
    expect(await enginesEntry.write({ kind: "remove", instanceId: "inst-1" })).toBeNull();
    expect(calls.at(-1)).toEqual({
      route: "instances",
      method: "DELETE",
      path: "/api/instances/inst-1",
      body: undefined,
    });
  });

  it("preserves variant and effort on bots.defaultModel reads and writes", async () => {
    const h = makeHarness({
      cfg: {
        defaultModelSelection: { instanceId: "antigravity", model: "gemini-4-neon", variant: "medium" },
      } as AppConfig,
    });
    const entry = h.byId.get("bots.defaultModel") as WritableEntry;
    expect(entry.read()).toBe("antigravity / gemini-4-neon (medium)");
    expect(entry.current(undefined)).toEqual({ instanceId: "antigravity", model: "gemini-4-neon", variant: "medium" });
    expect(entry.value.parse({ instanceId: "antigravity", model: "gemini-4-neon", variant: "high" }))
      .toEqual({ instanceId: "antigravity", model: "gemini-4-neon", variant: "high" });
    expect(await entry.write({ instanceId: "antigravity", model: "gemini-4-neon", variant: "medium" })).toBeNull();
    expect(h.saveConfig).toHaveBeenCalledWith({
      defaultModelSelection: { instanceId: "antigravity", model: "gemini-4-neon", variant: "medium" },
    });
  });
});
