import { describe, expect, it, vi } from "vitest";

import { DEFAULT_WINDOW_MINUTES } from "../cache-keepwarm.ts";
import { MAX_THREAD_EVENT_LOG_BYTES, MIN_THREAD_EVENT_LOG_BYTES, type AppConfig } from "../config.ts";
import { DEFAULT_MAX_TURN_TOOL_CALLS, MAX_MAX_TURN_TOOL_CALLS, MIN_MAX_TURN_TOOL_CALLS } from "../config-switches.ts";
import type { BotRecord } from "../store.ts";
import { configEntries } from "./registry-config.ts";
import { display, type RegistryDeps, type SettingEntry, type WritableEntry, type WritableSpec } from "./registry.ts";

type ConfigDeps = Pick<RegistryDeps, "cfg" | "saveConfig" | "bots" | "call" | "read" | "paused">;

function makeHarness(initial: {
  cfg?: AppConfig;
  bots?: BotRecord[];
  paused?: string[];
  librarySkills?: Array<{ name: string; enabled: boolean; everyBot: boolean }> | null;
} = {}) {
  let currentCfg: AppConfig = initial.cfg ?? ({} as AppConfig);
  let currentBots: BotRecord[] = initial.bots ?? [];
  let currentPaused: string[] = initial.paused ?? [];
  let libraryPayload: Record<string, unknown> | null =
    initial.librarySkills === null ? null : { skills: initial.librarySkills ?? [] };

  const saveConfig = vi.fn(async (_patch: Record<string, unknown>): Promise<string | null> => null);
  const call = vi.fn(
    async (
      _route: "starterAwake" | "skills",
      _method: "POST" | "PUT" | "PATCH" | "DELETE",
      _path: string,
      _body?: Record<string, unknown>,
    ): Promise<string | null> => null,
  );
  const read = vi.fn(async (_route: "starterAwake" | "skills", _path: string) => libraryPayload);

  const deps: ConfigDeps = {
    cfg: () => currentCfg,
    saveConfig,
    bots: () => currentBots,
    call,
    read,
    paused: () => currentPaused,
  };

  const writable = (spec: WritableSpec): SettingEntry => ({
    ...spec,
    tier: spec.tier ?? "safe",
    read: spec.read ?? (() => display((spec.current as () => unknown)())),
    current: spec.current as WritableEntry["current"],
    write: spec.write as WritableEntry["write"],
    ...(spec.describe ? { describe: spec.describe as WritableEntry["describe"] } : {}),
  });

  const entries = configEntries(deps, writable);
  const byId = new Map<string, WritableEntry>();
  for (const entry of entries) {
    if (entry.tier === "safe" || entry.tier === "confirm") {
      byId.set(entry.id, entry);
    }
  }

  return {
    entries,
    byId,
    get(id: string): WritableEntry {
      const entry = byId.get(id);
      if (!entry) throw new Error(`Missing config entry: ${id}`);
      return entry;
    },
    setCfg(next: AppConfig) {
      currentCfg = next;
    },
    setBots(next: BotRecord[]) {
      currentBots = next;
    },
    setPaused(next: string[]) {
      currentPaused = next;
    },
    setLibrary(next: Record<string, unknown> | null) {
      libraryPayload = next;
    },
    saveConfig,
    call,
    read,
  };
}

function bot(fields: Partial<BotRecord> & { id: string; name: string }): BotRecord {
  return fields as BotRecord;
}

describe("configEntries", () => {
  it("registers all 31 unique writable config entries with metadata", () => {
    const h = makeHarness();
    const ids = h.entries.map((entry) => entry.id);

    expect(ids).toHaveLength(31);
    expect(new Set(ids).size).toBe(31);
    for (const entry of h.entries) {
      expect(entry.label.length).toBeGreaterThan(0);
      expect(entry.help.length).toBeGreaterThan(0);
      expect(entry.where.length).toBeGreaterThan(0);
      expect(entry.synonyms.length).toBeGreaterThan(0);
    }
  });

  it("strips key, token, secret, and password fields recursively when reading sections", () => {
    const h = makeHarness({
      cfg: {
        decider: {
          enabled: true,
          provider: "openrouter",
          key: "sk-decider-secret",
          openrouterKey: "sk-or-secret",
          workersAiToken: "cf-token-secret",
          customKey: "custom-key-secret",
          nested: {
            safe: "visible-value",
            apiKey: "nested-key",
            authToken: "nested-token",
            clientSecret: "nested-secret",
            userPassword: "nested-password",
          },
        },
        imageGen: {
          primary: { provider: "openai", model: "gpt-image-2" },
          key: "sk-img-secret",
          geminiKey: "AIza-secret",
          customApiKey: "custom-img-secret",
        },
      } as unknown as AppConfig,
    });

    const routingRead = h.get("ai.routing").read();
    expect(routingRead).toContain("openrouter");
    expect(routingRead).toContain("visible-value");
    for (const leaked of [
      "sk-decider-secret",
      "sk-or-secret",
      "cf-token-secret",
      "custom-key-secret",
      "nested-key",
      "nested-token",
      "nested-secret",
      "nested-password",
    ]) {
      expect(routingRead).not.toContain(leaked);
    }

    const imageRead = h.get("ai.images").read();
    expect(imageRead).toContain("gpt-image-2");
    for (const leaked of ["sk-img-secret", "AIza-secret", "custom-img-secret"]) {
      expect(imageRead).not.toContain(leaked);
    }
  });

  it("handles ai.backupModel, ai.routing, and ai.images defaults, validation, security refusals, describe, and write", async () => {
    const h = makeHarness();

    // ai.backupModel
    const backup = h.get("ai.backupModel");
    expect(backup.current(undefined)).toEqual({ enabled: false });
    expect(backup.describe?.({ enabled: false })).toEqual({ change: "Turn off automatic recovery" });
    expect(backup.describe?.({ enabled: true, backup: { instanceId: "claude", model: "sonnet" } })).toEqual({
      change: "Set claude / sonnet as the default backup for bots without their own backup list",
    });
    expect(backup.value.safeParse({ enabled: true, backup: { instanceId: "claude", model: "sonnet" } }).success).toBe(true);
    await backup.write({ enabled: false });
    expect(h.saveConfig).toHaveBeenLastCalledWith({ automaticRecovery: { enabled: false } });

    // ai.taskRoutingDefaults
    const taskDefaults = h.get("ai.taskRoutingDefaults");
    expect(taskDefaults.current(undefined)).toEqual({});
    expect(taskDefaults.describe?.({ enabled: true })).toEqual({ change: "Set Auto routing defaults with Auto on" });
    expect(taskDefaults.describe?.({ enabled: false })).toEqual({ change: "Set Auto routing defaults with Auto off" });
    expect(taskDefaults.value.safeParse({ enabled: true, free: { instanceId: "claude", model: "haiku" } }).success).toBe(true);
    await taskDefaults.write({ enabled: true, daily: { instanceId: "claude", model: "sonnet" } });
    expect(h.saveConfig).toHaveBeenLastCalledWith({ taskRoutingDefaults: { enabled: true, daily: { instanceId: "claude", model: "sonnet" } } });

    // ai.routing: rejects empty object, keys/tokens, and customBaseUrl
    const routing = h.get("ai.routing");
    expect(routing.current(undefined)).toEqual({});
    expect(routing.value.safeParse({}).success).toBe(false);
    expect(routing.value.safeParse({ openrouterKey: "sk-123" }).success).toBe(false);
    expect(routing.value.safeParse({ customBaseUrl: "https://evil.example" }).success).toBe(false);
    expect(routing.value.safeParse({ unknownField: 1 }).success).toBe(false);
    const validRouting = { enabled: true, provider: "openrouter", customModel: "" };
    expect(routing.value.safeParse(validRouting).success).toBe(true);
    expect(routing.describe?.(validRouting)).toEqual({
      change: "Decision and extraction: enabled true, provider openrouter, customModel cleared. Decisions send conversation text to the chosen provider, off this computer",
    });
    await routing.write(validRouting);
    expect(h.saveConfig).toHaveBeenLastCalledWith({ decider: validRouting });

    // ai.images: rejects empty, secret keys, out-of-range maxPerTurn, unknown provider
    const images = h.get("ai.images");
    expect(images.current(undefined)).toEqual({});
    expect(images.value.safeParse({}).success).toBe(false);
    expect(images.value.safeParse({ apiKey: "sk-secret" }).success).toBe(false);
    expect(images.value.safeParse({ maxPerTurn: 0 }).success).toBe(false);
    expect(images.value.safeParse({ maxPerTurn: 11 }).success).toBe(false);
    expect(images.value.safeParse({ primary: { provider: "unknown" } }).success).toBe(false);
    const validImages = { primary: { provider: "openai", model: "gpt-image-2" }, fallback: null, maxPerTurn: 4, complexity: "high" };
    expect(images.value.safeParse(validImages).success).toBe(true);
    expect(images.describe?.(validImages)).toEqual({
      change: expect.stringContaining("fallback cleared"),
    });
    await images.write(validImages);
    expect(h.saveConfig).toHaveBeenLastCalledWith({ imageGen: validImages });
  });

  it("handles profile entries and bots.everyBotRules including email validation and 160-char quote truncation", async () => {
    const h = makeHarness();

    const name = h.get("profile.name");
    expect(name.current(undefined)).toBe("");
    expect(name.value.safeParse("  Ada  ")).toMatchObject({ success: true, data: "Ada" });
    expect(name.value.safeParse("x".repeat(201)).success).toBe(false);
    await name.write("Ada");
    expect(h.saveConfig).toHaveBeenLastCalledWith({ profile: { name: "Ada" } });

    const email = h.get("profile.email");
    expect(email.current(undefined)).toBe("");
    expect(email.value.safeParse("").success).toBe(true);
    expect(email.value.safeParse("ada@example.com").success).toBe(true);
    expect(email.value.safeParse("not-an-email").success).toBe(false);
    await email.write("ada@example.com");
    expect(h.saveConfig).toHaveBeenLastCalledWith({ profile: { email: "ada@example.com" } });

    const aboutMe = h.get("profile.aboutMe");
    expect(aboutMe.current(undefined)).toBe("");
    expect(aboutMe.read()).toBe("");
    expect(aboutMe.describe?.("")).toEqual({ change: "Clear what every bot knows about you" });
    expect(aboutMe.describe?.("Short bio")).toEqual({ change: 'Tell every bot this about you: "Short bio"' });
    const longText = "a".repeat(170);
    expect(aboutMe.describe?.(longText)).toEqual({
      change: `Tell every bot this about you: "${"a".repeat(160)}…"`,
    });
    expect(aboutMe.value.safeParse("x".repeat(4001)).success).toBe(false);
    await aboutMe.write("Short bio");
    expect(h.saveConfig).toHaveBeenLastCalledWith({ profile: { aboutMe: "Short bio" } });

    const rules = h.get("bots.everyBotRules");
    expect(rules.current(undefined)).toBe("");
    expect(rules.read()).toBe("");
    expect(rules.describe?.("")).toEqual({ change: "Clear the rules every bot follows" });
    expect(rules.describe?.("Be concise")).toEqual({ change: 'Make every bot follow: "Be concise"' });
    expect(rules.describe?.(longText)).toEqual({
      change: `Make every bot follow: "${"a".repeat(160)}…"`,
    });
    await rules.write("Be concise");
    expect(h.saveConfig).toHaveBeenLastCalledWith({ everyBotRules: "Be concise" });

    h.setCfg({ profile: { name: "Ada", email: "ada@example.com", aboutMe: "Bio" }, everyBotRules: "Rule 1" } as AppConfig);
    expect(name.current(undefined)).toBe("Ada");
    expect(email.current(undefined)).toBe("ada@example.com");
    expect(aboutMe.read()).toBe("Bio");
    expect(rules.read()).toBe("Rule 1");
  });

  it("handles bot defaults, keepWarm, teammateSkills, maxTurnToolCalls, skill settings, and thread log limits", async () => {
    const h = makeHarness();

    // bots.newBotEffort
    const effort = h.get("bots.newBotEffort");
    expect(effort.current(undefined)).toBeNull();
    expect(effort.value.safeParse(null).success).toBe(true);
    expect(effort.value.safeParse("high").success).toBe(true);
    expect(effort.value.safeParse("turbo").success).toBe(false);
    await effort.write("high");
    expect(h.saveConfig).toHaveBeenLastCalledWith({ newBots: { effort: "high" } });

    // bots.newBotTemplate: rejects secret keys, strips keys in describe, slices to 400
    const tpl = h.get("bots.newBotTemplate");
    expect(tpl.current(undefined)).toBeUndefined();
    expect(tpl.value.safeParse({ apiKey: "sk-nope" }).success).toBe(false);
    const tplDesc = tpl.describe?.({ description: "d".repeat(500), token: "secret-hidden" });
    expect(tplDesc && "change" in tplDesc ? tplDesc.change : "").not.toContain("secret-hidden");
    expect(tplDesc && "change" in tplDesc ? tplDesc.change.length : 0).toBeLessThanOrEqual(
      "Replace the template every new bot starts from with: ".length + 400,
    );
    await tpl.write({ approvalMode: "ask" });
    expect(h.saveConfig).toHaveBeenLastCalledWith({ newBotDefaults: { approvalMode: "ask" } });

    // bots.keepWarm
    const keepWarm = h.get("bots.keepWarm");
    expect(keepWarm.current(undefined)).toEqual({ enabled: false });
    expect(keepWarm.describe?.({ enabled: false })).toEqual({ change: "Stop keeping prompt caches warm" });
    expect(keepWarm.describe?.({ enabled: true })).toEqual({
      change: `Keep prompt caches warm for ${DEFAULT_WINDOW_MINUTES} minutes after each turn (spends tokens)`,
    });
    expect(keepWarm.describe?.({ enabled: true, windowMinutes: 45 })).toEqual({
      change: "Keep prompt caches warm for 45 minutes after each turn (spends tokens)",
    });
    await keepWarm.write({ enabled: true, windowMinutes: 30 });
    expect(h.saveConfig).toHaveBeenLastCalledWith({ cacheKeepWarm: { enabled: true, windowMinutes: 30 } });

    // bots.teammateSkills
    const teamSkills = h.get("bots.teammateSkills");
    expect(teamSkills.current(undefined)).toBe("apply");
    expect(teamSkills.describe?.("apply")).toEqual({
      change: "Let a lead bot change its teammates' skills as its approval level allows",
    });
    expect(teamSkills.describe?.("ask")).toEqual({
      change: "Ask you on a card before a lead bot changes its teammates' skills",
    });
    expect(teamSkills.describe?.("off")).toEqual({
      change: "Stop lead bots changing their teammates' skills",
    });
    expect(teamSkills.value.safeParse("invalid").success).toBe(false);
    await teamSkills.write("ask");
    expect(h.saveConfig).toHaveBeenLastCalledWith({ teammateSkills: "ask" });

    // bots.maxTurnToolCalls
    const toolCalls = h.get("bots.maxTurnToolCalls");
    expect(toolCalls.current(undefined)).toBeNull();
    expect(toolCalls.read()).toBe(String(DEFAULT_MAX_TURN_TOOL_CALLS));
    expect(toolCalls.describe?.(null)).toEqual({
      change: `Let a bot on an OpenAI-compatible engine make up to ${DEFAULT_MAX_TURN_TOOL_CALLS} tool calls in one turn`,
    });
    expect(toolCalls.describe?.(50)).toEqual({
      change: "Let a bot on an OpenAI-compatible engine make up to 50 tool calls in one turn",
    });
    expect(toolCalls.value.safeParse(MIN_MAX_TURN_TOOL_CALLS - 1).success).toBe(false);
    expect(toolCalls.value.safeParse(MAX_MAX_TURN_TOOL_CALLS + 1).success).toBe(false);
    expect(toolCalls.value.safeParse(MIN_MAX_TURN_TOOL_CALLS).success).toBe(true);
    expect(toolCalls.value.safeParse(null).success).toBe(true);
    h.setCfg({ maxTurnToolCalls: 99999 } as AppConfig);
    expect(toolCalls.current(undefined)).toBe(MAX_MAX_TURN_TOOL_CALLS);
    expect(toolCalls.read()).toBe(String(MAX_MAX_TURN_TOOL_CALLS));
    await toolCalls.write(120);
    expect(h.saveConfig).toHaveBeenLastCalledWith({ maxTurnToolCalls: 120 });

    // bots.skillReview
    const skillReview = h.get("bots.skillReview");
    h.setCfg({} as AppConfig);
    expect(skillReview.current(undefined)).toEqual({ enabled: false });
    expect(skillReview.describe?.({ enabled: false })).toEqual({ change: "Stop reviewing conversations for skills" });
    expect(skillReview.describe?.({ enabled: true })).toEqual({
      change: "Let each bot's engine review long conversations and update its skills",
    });
    expect(skillReview.describe?.({ enabled: true, steps: 12 })).toEqual({
      change: "Let each bot's engine review long conversations every 12 tool steps and update its skills",
    });
    expect(skillReview.value.safeParse({ enabled: true, steps: 2 }).success).toBe(false);
    expect(skillReview.value.safeParse({ enabled: true, steps: 101 }).success).toBe(false);
    await skillReview.write({ enabled: true, steps: 15 });
    expect(h.saveConfig).toHaveBeenLastCalledWith({ features: { skillReview: true, skillReviewSteps: 15 } });
    await skillReview.write({ enabled: false });
    expect(h.saveConfig).toHaveBeenLastCalledWith({ features: { skillReview: false } });
    h.setCfg({ features: { skillReview: true, skillReviewSteps: 20 } } as AppConfig);
    expect(skillReview.current(undefined)).toEqual({ enabled: true, steps: 20 });

    // bots.shareLearnedSkills
    const shareSkills = h.get("bots.shareLearnedSkills");
    expect(shareSkills.current(undefined)).toBe("off");
    expect(shareSkills.value.safeParse("auto").success).toBe(true);
    expect(shareSkills.value.safeParse("always").success).toBe(false);
    await shareSkills.write("ask");
    expect(h.saveConfig).toHaveBeenLastCalledWith({ features: { shareLearnedSkills: "ask" } });

    // threads.eventLogMaxBytes
    const logMax = h.get("threads.eventLogMaxBytes");
    expect(logMax.current(undefined)).toBeNull();
    expect(logMax.read()).toBe("256 MiB (default ceiling)");
    expect(logMax.value.safeParse(MIN_THREAD_EVENT_LOG_BYTES - 1).success).toBe(false);
    expect(logMax.value.safeParse(MAX_THREAD_EVENT_LOG_BYTES + 1).success).toBe(false);
    expect(logMax.value.safeParse(MIN_THREAD_EVENT_LOG_BYTES).success).toBe(true);
    expect(logMax.value.safeParse(null).success).toBe(true);
    h.setCfg({ threads: { eventLogMaxBytes: MIN_THREAD_EVENT_LOG_BYTES } } as AppConfig);
    expect(logMax.read()).toBe(String(MIN_THREAD_EVENT_LOG_BYTES));
    await logMax.write(MIN_THREAD_EVENT_LOG_BYTES);
    expect(h.saveConfig).toHaveBeenLastCalledWith({ threads: { eventLogMaxBytes: MIN_THREAD_EVENT_LOG_BYTES } });
  });

  it("evaluates feature flag defaults (onUnlessFalse vs opt-in), describe strings, and patches", async () => {
    const h = makeHarness();

    // onUnlessFalse = true entries default to true when unset, false only when explicitly false
    for (const [id, field, yes, no] of [
      ["bots.skillAuthoring", "skillAuthoring", "Let bots draft skills for your review", "Stop bots drafting skills"],
      ["desktops.browser", "browser", "Let bots use the built-in browser", "Turn off the built-in browser for every bot"],
      ["desktops.savedSteps", "savedSteps", "Let bots repeat saved steps without AI", "Turn off saved steps"],
    ] as const) {
      const entry = h.get(id);
      h.setCfg({} as AppConfig);
      expect(entry.current(undefined)).toBe(true);
      h.setCfg({ features: { [field]: false } } as AppConfig);
      expect(entry.current(undefined)).toBe(false);
      expect(entry.describe?.(true)).toEqual({ change: yes });
      expect(entry.describe?.(false)).toEqual({ change: no });
      await entry.write(true);
      expect(h.saveConfig).toHaveBeenLastCalledWith({ features: { [field]: true } });
    }

    // onUnlessFalse = false entries default to false when unset, true only when explicitly true
    for (const [id, field, yes, no] of [
      ["appearance.toolCalls", "showToolCalls", "Show each tool a bot runs in its conversation", "Hide tool runs from conversations"],
      [
        "computer.sharing",
        "sharedComputers",
        "Let every paired device lend its computer to bots here, not only your own. A lent folder can be used to reach a shell",
        "Stop every device, your own included, lending its computer to bots here",
      ],
    ] as const) {
      const entry = h.get(id);
      h.setCfg({} as AppConfig);
      expect(entry.current(undefined)).toBe(false);
      h.setCfg({ features: { [field]: true } } as AppConfig);
      expect(entry.current(undefined)).toBe(true);
      expect(entry.describe?.(true)).toEqual({ change: yes });
      expect(entry.describe?.(false)).toEqual({ change: no });
      await entry.write(false);
      expect(h.saveConfig).toHaveBeenLastCalledWith({ features: { [field]: false } });
    }
  });

  it("handles browser egress, proxy secrecy/validation, browser engine, idle timeout, and private desktops", async () => {
    const h = makeHarness();

    // desktops.browserLocalNetwork
    const localNet = h.get("desktops.browserLocalNetwork");
    expect(localNet.current(undefined)).toBe(false);
    expect(localNet.describe?.(true)).toEqual({ change: "Let bots' browsers open sites on your local network" });
    expect(localNet.describe?.(false)).toEqual({ change: "Keep bots' browsers off your local network" });
    await localNet.write(true);
    expect(h.saveConfig).toHaveBeenLastCalledWith({ browserEngine: { egress: { localNetwork: true } } });

    // desktops.browserProxy: hides actual proxy address in read(), validates SOCKS5 format
    const proxy = h.get("desktops.browserProxy");
    expect(proxy.current(undefined)).toBe("");
    expect(proxy.read()).toBe("");
    expect(proxy.value.safeParse("").success).toBe(true);
    expect(proxy.value.safeParse("socks5://127.0.0.1:1080").success).toBe(true);
    expect(proxy.value.safeParse("http://127.0.0.1:8080").success).toBe(false);
    expect(proxy.value.safeParse("socks5://user:pass@127.0.0.1:1080").success).toBe(false);
    expect(proxy.describe?.("socks5://127.0.0.1:1080")).toEqual({
      change: "Send bots' browsers to public sites through the SOCKS5 proxy you named",
    });
    expect(proxy.describe?.("")).toEqual({
      change: "Send bots' browsers to public sites directly, with no proxy",
    });
    h.setCfg({ browserEngine: { egress: { proxy: "socks5://10.0.0.5:1080" } } } as AppConfig);
    expect(proxy.read()).toBe("set");
    expect(proxy.read()).not.toContain("10.0.0.5");
    await proxy.write("socks5://127.0.0.1:1080");
    expect(h.saveConfig).toHaveBeenLastCalledWith({ browserEngine: { egress: { proxy: "socks5://127.0.0.1:1080" } } });

    // desktops.browserEngine
    const engine = h.get("desktops.browserEngine");
    expect(engine.current(undefined)).toBe("agent-browser");
    expect(engine.value.safeParse("chrome").success).toBe(true);
    expect(engine.value.safeParse("firefox").success).toBe(false);
    await engine.write("chrome");
    expect(h.saveConfig).toHaveBeenLastCalledWith({ browserEngine: { engine: "chrome" } });

    // desktops.browserIdleTimeout
    const idle = h.get("desktops.browserIdleTimeout");
    expect(idle.current(undefined)).toBeNull();
    expect(idle.value.safeParse(-1).success).toBe(false);
    expect(idle.value.safeParse(61).success).toBe(false);
    expect(idle.value.safeParse(0).success).toBe(true);
    expect(idle.value.safeParse(null).success).toBe(true);
    expect(idle.describe?.(null)).toEqual({ change: "Restore the default unused browser close timeout" });
    expect(idle.describe?.(0)).toEqual({ change: "Keep unused built-in browsers open" });
    expect(idle.describe?.(1)).toEqual({ change: "Close unused built-in browsers after 1 minute" });
    expect(idle.describe?.(15)).toEqual({ change: "Close unused built-in browsers after 15 minutes" });
    await idle.write(10);
    expect(h.saveConfig).toHaveBeenLastCalledWith({ browserEngine: { idleTimeoutMinutes: 10 } });

    // desktops.privateDesktop
    const vm = h.get("desktops.privateDesktop");
    expect(vm.current(undefined)).toEqual({});
    expect(vm.value.safeParse({}).success).toBe(false);
    expect(vm.value.safeParse({ mode: "pool", maxInstances: 3 }).success).toBe(true);
    expect(vm.value.safeParse({ mode: "pool", extraField: true }).success).toBe(false);
    expect(vm.describe?.({ mode: "pool", maxInstances: 3 })).toEqual({
      change: "Private desktops: mode pool, maxInstances 3",
    });
    await vm.write({ mode: "shared" });
    expect(h.saveConfig).toHaveBeenLastCalledWith({ localVm: { mode: "shared" } });
  });

  it("enforces browserProfiles safety refusals, diff descriptions, and UUID generation on write", async () => {
    const h = makeHarness({
      cfg: {
        browserProfiles: [
          { id: "work", name: "Work" },
          { id: "personal", name: "Personal", browser: "chrome" },
        ],
      } as AppConfig,
    });
    const profiles = h.get("desktops.browserProfiles");

    expect(profiles.current(undefined)).toEqual([
      { id: "work", name: "Work" },
      { id: "personal", name: "Personal", browser: "chrome" },
    ]);
    expect(profiles.read()).toBe("work: Work; personal: Personal (your Chrome)");

    // Refuses profile deletion
    expect(profiles.describe?.([{ id: "work", name: "Work" }])).toEqual({
      refusal: 'Removing the browser profile "Personal" deletes its saved logins, so only the user does that, in Settings → Desktops & browser. Send every current profile.',
    });

    // Refuses unknown id
    expect(
      profiles.describe?.([
        { id: "work", name: "Work" },
        { id: "personal", name: "Personal", browser: "chrome" },
        { id: "ghost", name: "Ghost" },
      ]),
    ).toEqual({
      refusal: "No browser profile has the id ghost. Leave out id for a new profile.",
    });

    // Refuses no-op list
    expect(
      profiles.describe?.([
        { id: "work", name: "Work" },
        { id: "personal", name: "Personal", browser: "chrome" },
      ]),
    ).toEqual({
      refusal: "That list is the same as the current one.",
    });

    // Describes rename, browser move, and new profile additions
    expect(
      profiles.describe?.([
        { id: "work", name: "Office", browser: "chrome" },
        { id: "personal", name: "Personal" },
        { name: "Research" },
        { name: "Finance", browser: "chrome" },
      ]),
    ).toEqual({
      change:
        'Browser profiles: rename "Work" to "Office"; move "Office" to your own running Chrome, with its logins; move "Personal" to the built-in browser; add the profile "Research" on the built-in browser; add the profile "Finance" on your own running Chrome, with its logins',
    });

    // Validation rejects invalid id characters and overlong names
    expect(profiles.value.safeParse([{ id: "BAD ID", name: "X" }]).success).toBe(false);
    expect(profiles.value.safeParse([{ name: "   " }]).success).toBe(false);

    // write() preserves existing ids, generates profile-<32hex> for new profiles, and sends expectedBrowserProfiles
    await profiles.write([
      { id: "work", name: "Work" },
      { id: "personal", name: "Personal", browser: "chrome" },
      { name: "Research" },
    ]);
    expect(h.saveConfig).toHaveBeenCalledTimes(1);
    const patch = h.saveConfig.mock.calls[0]![0] as {
      browserProfiles: Array<{ id: string; name: string; browser?: string }>;
      expectedBrowserProfiles: Array<{ id: string; name: string; browser?: string }>;
    };
    expect(patch.expectedBrowserProfiles).toEqual([
      { id: "work", name: "Work" },
      { id: "personal", name: "Personal", browser: "chrome" },
    ]);
    expect(patch.browserProfiles[0]).toEqual({ id: "work", name: "Work" });
    expect(patch.browserProfiles[2]!.name).toBe("Research");
    expect(patch.browserProfiles[2]!.id).toMatch(/^profile-[0-9a-f]{32}$/);
  });

  it("handles bots.awake limit filtering, paused display, unknown bot refusal, and route call", async () => {
    const h = makeHarness({
      bots: [
        bot({ id: "b1", name: "Alpha" }),
        bot({ id: "b2", name: "Beta" }),
        bot({ id: "b-chief", name: "Chief", chiefOfStaff: true }),
        bot({ id: "b-default", name: "Helper", defaultBot: {} }),
        bot({ id: "b-hidden", name: "Archived", hidden: true }),
        bot({ id: "b-moved", name: "Moved", movedTo: { team: { id: "t1", name: "T" }, state: "moved", at: 1 } }),
      ],
      paused: [],
    });

    const awake = h.get("bots.awake");
    // Only non-default, non-hidden, non-moved, non-chief, non-paused bots count as awakeNow
    expect(awake.current(undefined)).toEqual(["b1", "b2"]);
    // When nothing is paused, read() returns empty string
    expect(awake.read()).toBe("");

    h.setPaused(["b2"]);
    expect(awake.current(undefined)).toEqual(["b1"]);
    expect(awake.read()).toBe("awake: Alpha");

    // Validation rejects empty array and invalid id chars
    expect(awake.value.safeParse([]).success).toBe(false);
    expect(awake.value.safeParse(["bad id!"]).success).toBe(false);
    expect(awake.value.safeParse(["b1"]).success).toBe(true);

    // Refuses unknown bot id
    expect(awake.describe?.(["b1", "missing-bot"])).toEqual({
      refusal: "No bot has the id missing-bot. Use list_bots for the ids.",
    });
    expect(awake.describe?.(["b1", "b2"])).toEqual({
      change: "Keep Alpha, Beta awake; your other bots pause",
    });

    await awake.write(["b1"]);
    expect(h.call).toHaveBeenLastCalledWith("starterAwake", "POST", "/api/starter/awake", { awake: ["b1"] });
  });

  it("handles skills.library xor validation, async current lookup, null read fallback, describe, and PATCH call", async () => {
    const h = makeHarness({
      librarySkills: [
        { name: "deploy-helper", enabled: true, everyBot: false },
      ],
    });
    const lib = h.get("skills.library");

    expect(lib.read()).toBe("");
    // XOR refinement: exactly one of enabled or everyBot must be provided
    expect(lib.value.safeParse({ name: "deploy-helper" }).success).toBe(false);
    expect(lib.value.safeParse({ name: "deploy-helper", enabled: true, everyBot: true }).success).toBe(false);
    expect(lib.value.safeParse({ name: "Bad Name", enabled: true }).success).toBe(false);
    expect(lib.value.safeParse({ name: "deploy-helper", enabled: false }).success).toBe(true);
    expect(lib.value.safeParse({ name: "deploy-helper", everyBot: true }).success).toBe(true);

    await expect(lib.current({ name: "deploy-helper", enabled: false })).resolves.toEqual({
      name: "deploy-helper",
      enabled: true,
    });
    await expect(lib.current({ name: "deploy-helper", everyBot: true })).resolves.toEqual({
      name: "deploy-helper",
      everyBot: false,
    });
    await expect(lib.current({ name: "missing-skill", enabled: true })).resolves.toBeUndefined();

    // Null response from deps.read degrades gracefully to empty list -> undefined
    h.setLibrary(null);
    await expect(lib.current({ name: "deploy-helper", enabled: true })).resolves.toBeUndefined();

    expect(lib.describe?.({ name: "deploy-helper", enabled: true })).toEqual({
      change: "Turn on the library skill deploy-helper",
    });
    expect(lib.describe?.({ name: "deploy-helper", enabled: false })).toEqual({
      change: "Turn off the library skill deploy-helper",
    });
    expect(lib.describe?.({ name: "deploy-helper", everyBot: true })).toEqual({
      change: "Give the library skill deploy-helper to every bot",
    });
    expect(lib.describe?.({ name: "deploy-helper", everyBot: false })).toEqual({
      change: "Stop giving the library skill deploy-helper to every bot",
    });

    await lib.write({ name: "deploy-helper", enabled: false });
    expect(h.call).toHaveBeenLastCalledWith("skills", "PATCH", "/api/skills-library/deploy-helper", { enabled: false });
  });

  it("handles bots.skills validation, current snapshot, unknown bot refusal, empty-list copy, and PUT call", async () => {
    const h = makeHarness({
      bots: [
        bot({ id: "bot-1", name: "Mochi", assignedSkills: ["code-review"] }),
        bot({ id: "bot-2", name: "Yuzu" }),
      ],
    });
    const botSkills = h.get("bots.skills");

    expect(botSkills.read()).toBe("");
    expect(botSkills.current({ botId: "bot-1" })).toEqual({ botId: "bot-1", skills: ["code-review"], state: { optOuts: [], chiefChoices: {} } });
    expect(botSkills.current({ botId: "bot-2" })).toEqual({ botId: "bot-2", skills: [], state: { optOuts: [], chiefChoices: {} } });
    expect(botSkills.current({ botId: "ghost" })).toBeUndefined();

    expect(botSkills.value.safeParse({ botId: "bot-1", skills: ["a", "b"] }).success).toBe(true);
    expect(botSkills.value.safeParse({ botId: "bad id", skills: [] }).success).toBe(false);
    expect(botSkills.value.safeParse({ botId: "bot-1", skills: [""] }).success).toBe(false);

    expect(botSkills.describe?.({ botId: "ghost", skills: ["a"] })).toEqual({
      refusal: "No bot has the id ghost. Use list_bots for the ids.",
    });
    expect(botSkills.describe?.({ botId: "bot-1", skills: ["a", "b"] })).toEqual({
      change: "Give Mochi the library skills a, b",
    });
    expect(botSkills.describe?.({ botId: "bot-1", skills: [] })).toEqual({
      change: "Take every library skill from Mochi",
    });

    await botSkills.write({ botId: "bot-1", skills: ["a", "b"] });
    expect(h.call).toHaveBeenLastCalledWith("skills", "PUT", "/api/bots/bot-1/skills-library", { skills: ["a", "b"] });
  });
});
