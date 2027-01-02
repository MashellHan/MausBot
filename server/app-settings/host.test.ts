import { mkdtempSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../config.ts";
import { flushDecisionLog, readDecisions } from "../decision-log.ts";
import { UNDO_STALE } from "../direct-apply.ts";
import type { TurnOwnerRefusal } from "../host/phones.ts";
import type { BotRecord } from "../store.ts";
import { createAppSettings, whyNotOwners, WRITE_BUDGET } from "./host.ts";
import { createSettingsRegistry, type BotSkillStateSnapshot, type ChiefChoice } from "./registry.ts";
import { createThemeStore } from "../themes/store.ts";
import { createThemeTool } from "../themes/tool.ts";

const assignmentsChanged = (before: readonly string[] | undefined, after: readonly string[]): string[] =>
  [...(before ?? []).filter((name) => !after.includes(name)), ...after.filter((name) => !before?.includes(name))];

const OPENAI_KEY = "sk-live-9f8e7d6c5b4a3210";
const GATEWAY_KEY = "sk-gateway-0a1b2c3d";
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) {
    await flushDecisionLog(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function fixture(options: { owner?: boolean; afterPeer?: boolean; automated?: boolean; ownerRefusal?: TurnOwnerRefusal; guest?: boolean; group?: boolean; window?: boolean; savedStepsHere?: boolean; pinFailureId?: string; patchRefusal?: () => string | null; callRefusalFor?: (route: string, method: string, path: string, body?: Record<string, unknown>) => string | null; chosen?: string[]; engineGate?: Promise<void> } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "app-settings-"));
  dirs.push(dataDir);
  const bots: BotRecord[] = [
    { id: "kiwi", name: "Kiwi", color: "#0f0", threadId: "t-kiwi", modelSelection: { instanceId: "claude", model: "opus" }, approvalMode: "full", section: "Sales" } as unknown as BotRecord,
    { id: "clive", name: "Clive", color: "#00f", threadId: "t-clive", modelSelection: { instanceId: "claude", model: "sonnet" }, approvalMode: "ask" } as unknown as BotRecord,
  ];
  const cfg = { language: "en", rooms: { turnTimeoutMinutes: 30 }, mcp: {}, threads: { maxConcurrentPerBot: 3 }, openai: { key: OPENAI_KEY }, anthropic: { url: "https://api.anthropic.com" },
    instances: { "openai-compat-gw": { driver: "openai-compat", displayName: "Gateway", config: { key: GATEWAY_KEY, url: "https://gw.example/v1" } } } } as unknown as AppConfig;
  const saved: Record<string, unknown>[] = [];
  const savedStepsHere = { value: options.savedStepsHere !== false };
  const pinCalls: Array<{ botId: string; pinned: boolean }> = [];
  const renameCalls: Array<{ botId: string; name: string }> = [];
  const colorCalls: Array<{ botId: string; color: string }> = [];
  const archiveCalls: Array<{ botId: string; archived: boolean; demoteChief: boolean }> = [];
  const botPatches: Array<{ botId: string; body: Record<string, unknown> }> = [];
  const pictureFiles = { taken: [] as string[], discarded: [] as string[] };
  const helperCalls: Array<{ botId: string; shown: boolean }> = [];
  const engineCalls: unknown[] = [];
  const chosen = new Set(options.chosen ?? []);
  const messages: Array<Record<string, any>> = [];
  const windowValues = new Map<string, unknown>(options.window === false ? [] : [["appearance.skin", "daylight"]]);
  const windowWrites: Array<{ id: string; value: unknown }> = [];
  const routeCalls: Array<{ route: string; method: string; path: string; body?: Record<string, unknown> }> = [];
  const skillOptOuts = new Map<string, Set<string>>();
  const skillChiefChoices = new Map<string, Map<string, ChiefChoice>>();
  const readSkillState = (botId: string): BotSkillStateSnapshot => ({
    optOuts: [...(skillOptOuts.get(botId) ?? [])].sort(),
    chiefChoices: Object.fromEntries([...(skillChiefChoices.get(botId) ?? [])].sort(([a], [b]) => a.localeCompare(b))),
  });
  const restoreSkillState = (botId: string, state: BotSkillStateSnapshot) => {
    skillOptOuts.set(botId, new Set(state.optOuts));
    skillChiefChoices.set(botId, new Map(Object.entries(state.chiefChoices)));
  };
  const store = {
    appendMessage: (threadId: string, message: Record<string, unknown>) => {
      const row = { ...message, id: `m${messages.length + 1}`, threadId };
      messages.push(row);
      return row as never;
    },
    bot: (id: string) => bots.find((bot) => bot.id === id),
    messagesFor: (threadId: string) => messages.filter((message) => message.threadId === threadId) as never,
    patchMessage: (threadId: string, messageId: string, patch: Record<string, unknown>) => {
      const row = messages.find((message) => message.threadId === threadId && message.id === messageId);
      if (row) Object.assign(row, patch);
      return null;
    },
    setActivity: () => null,
    setTaskActivity: () => null,
    taskByThread: () => ({ busy: true }),
  };
  const credentialCards: Record<string, unknown>[] = [];
  const entries = createSettingsRegistry({
    cfg: () => cfg,
    saveConfig: async (patch) => {
      if (patch.anthropic && typeof patch.anthropic === "object" && (patch.anthropic as { url?: string }).url === "https://refused.example") return "the provider refused it";
      saved.push(patch);
      const features = patch.features && typeof patch.features === "object" ? { ...cfg.features, ...patch.features } : undefined;
      Object.assign(cfg, patch);
      if (features) cfg.features = features;
      return null;
    },
    savedStepsHere: () => savedStepsHere.value,
    bots: () => bots,
    sections: () => ["Sales"],
    reorderBots: async (botIds) => { bots.sort((a, b) => botIds.indexOf(a.id) - botIds.indexOf(b.id)); return null; },
    pinBot: async (botId, pinned) => {
      pinCalls.push({ botId, pinned });
      if (botId === options.pinFailureId) return "pin change refused";
      const bot = bots.find((candidate) => candidate.id === botId);
      if (!bot) return "no such bot";
      bot.pinned = pinned;
      return null;
    },
    renameBot: async (botId, name) => {
      renameCalls.push({ botId, name });
      const bot = bots.find((candidate) => candidate.id === botId);
      if (!bot) return "no such bot";
      bot.name = name;
      return null;
    },
    colorBot: async (botId, color) => {
      colorCalls.push({ botId, color });
      const bot = bots.find((candidate) => candidate.id === botId);
      if (!bot) return "no such bot";
      bot.color = color;
      return null;
    },
    archiveBot: async (botId, archived, demoteChief) => {
      archiveCalls.push({ botId, archived, demoteChief });
      const bot = bots.find((candidate) => candidate.id === botId);
      if (!bot) return "no such bot";
      bot.hidden = archived;
      if (demoteChief) bot.chiefOfStaff = false;
      return null;
    },
    showHelper: async (botId, shown) => {
      helperCalls.push({ botId, shown });
      const bot = bots.find((candidate) => candidate.id === botId);
      if (!bot?.defaultBot) return "no such helper";
      bot.sidebarHidden = !shown;
      return null;
    },
    patchBot: async (botId, body) => {
      const refusal = options.patchRefusal?.() ?? null;
      if (refusal) return refusal;
      botPatches.push({ botId, body });
      Object.assign(bots.find((bot) => bot.id === botId)!, body);
      return null;
    },
    call: async (route, method, path, body) => {
      const refusal = options.callRefusalFor?.(route, method, path, body);
      if (refusal) return refusal;
      routeCalls.push({ route, method, path, body });
      const skillsMatch = method === "PUT" ? /^\/api\/bots\/([^/]+)\/skills-library$/.exec(path) : null;
      if (skillsMatch && body && Array.isArray(body.skills)) {
        const botId = decodeURIComponent(skillsMatch[1]!);
        const target = bots.find((bot) => bot.id === botId);
        if (target) {
          const names = [...new Set(body.skills as string[])];
          const changed = assignmentsChanged(target.assignedSkills, names);
          const choices = skillChiefChoices.get(botId);
          if (choices) {
            for (const name of (changed.length ? changed : names)) {
              if (typeof choices.get(name) === "string") choices.delete(name);
            }
          }
          const optOuts = skillOptOuts.get(botId);
          if (optOuts) for (const name of names) optOuts.delete(name);
          target.assignedSkills = names;
        }
      }
      return null;
    },
    read: async (_route, path) => (path === "/api/skills-library" ? { skills: [{ name: "notes", enabled: false, everyBot: false }] } : null),
    paused: () => [],
    groupBots: async () => "not used by this fixture",
    credentials: () => cfg,
    engines: () => [{ instanceId: "claude", name: "Claude", working: true }, { instanceId: "openai-compat-gw", name: "Gateway", working: true }],
    engineChosen: (instanceId) => chosen.has(instanceId),
    addEngine: async (path, body) => { engineCalls.push({ add: path, body }); await options.engineGate; return null; },
    removeEngine: async (instanceId) => { engineCalls.push({ remove: instanceId }); await options.engineGate; return null; },
    window: {
      read: (id) => windowValues.get(id),
      write: (id, value) => { if (!windowValues.size) return "Open MausBot on this computer first."; windowWrites.push({ id, value }); windowValues.set(id, value); return null; },
    },
    botSkillState: { read: readSkillState, restore: restoreSkillState },
  });
  const notified: unknown[] = [];
  const host = createAppSettings({
    store: store as never, dataDir, entries, holdMs: 1_000,
    turnOwner: () => (options.owner === false ? null : "owner"),
    ownerAfterPeer: () => options.afterPeer === true,
    ownerRefusal: () => (options.owner === false ? (options.ownerRefusal ?? null) : null),
    guestDriven: () => options.guest === true,
    automated: () => options.automated === true,
    requestCredential: async (_bot, _threadId, body) => { credentialCards.push(body); return { status: 201, body: { messageId: "secret-1", label: "OpenAI API key" } }; },
    connectorThread: () => ({ group: options.group ? { id: "g", name: "Room" } as never : undefined }),
    activeGroupTurnForBot: () => null,
    notify: (notification) => notified.push(notification),
    language: () => undefined,
    pictures: {
      take: async (_turn, path) => {
        pictureFiles.taken.push(path);
        return { avatarUrl: `/api/attachments/stored-${pictureFiles.taken.length}.png` };
      },
      discard: (avatarUrl) => { pictureFiles.discarded.push(avatarUrl); },
    },
  });
  const turn = { botId: "kiwi", threadId: "t-kiwi", generation: "gen-1" };
  const set = (id: string, value?: unknown, generation = turn.generation, ended?: AbortSignal) => host.handle({ action: "set", id, ...(value === undefined ? {} : { value }) }, { ...turn, generation }, ended);
  const answer = (requestId: string, behavior: "allow" | "deny", ownerReview = true) => {
    let sent: { status: number; body: unknown } | null = null;
    const res = { writeHead: (status: number) => { sent = { status, body: null }; }, end: (text: string) => { sent = { status: sent?.status ?? 0, body: JSON.parse(text) }; } } as unknown as ServerResponse;
    const claimed = host.resolveAndSend(res, { threadId: turn.threadId, requestId, behavior }, ownerReview);
    return { claimed, sent: sent as { status: number; body: Record<string, unknown> } | null };
  };
  const cards = () => messages.filter((message) => message.card?.appSettingRequest);
  const undo = () => host.undo({ threadId: turn.threadId, requestId: String(cards().at(-1)!.card.requestId) });
  return { host, store, cfg, saved, savedStepsHere, pinCalls, renameCalls, colorCalls, archiveCalls, helperCalls, botPatches, routeCalls, windowWrites, engineCalls, chosen, messages, cards, undo, credentialCards, notified, windowValues, bots, turn, set, answer, dataDir, entries, skillOptOuts, skillChiefChoices };
}

describe("reads", () => {
  it("find lists matches with tier, value and where; get adds help and allowed values", async () => {
    const { host, turn } = fixture();
    const found = await host.handle({ action: "find", query: "dark mode" }, turn);
    const hits = JSON.parse(String(found.body.text)) as Array<Record<string, unknown>>;
    expect(hits[0]).toMatchObject({ id: "appearance.skin", tier: "safe", value: "daylight", where: "Settings → Appearance" });
    const got = await host.handle({ action: "get", id: "rooms.turnTimeoutMinutes" }, turn);
    expect(JSON.parse(String(got.body.text))).toMatchObject({ id: "rooms.turnTimeoutMinutes", value: "30", allowed: "1 to 1440 minutes", change: "set applies at once, with Undo on the card" });
  });

  it("reports the effective learned-skill sharing mode and refuses unavailable controls", async () => {
    const fx = fixture();
    fx.cfg.features = { shareLearnedSkills: "auto" };
    const get = async () => JSON.parse(String((await fx.host.handle({ action: "get", id: "bots.shareLearnedSkills" }, fx.turn)).body.text));
    expect(await get()).toMatchObject({ tier: "confirm", value: "off", allowed: "off, ask or auto" });
    expect((await fx.set("bots.shareLearnedSkills", "ask")).body.error).toContain("skills library");
    fx.cfg.features = { skillsLibrary: true };
    expect(await get()).toMatchObject({ value: "ask" });
    fx.cfg.features.skillAuthoring = false;
    expect((await fx.set("bots.shareLearnedSkills", "auto")).body.error).toContain("skill authoring");
    expect(fx.saved).toEqual([]);
    expect(fx.cards()).toEqual([]);
  });

  it("reads the owner's own details only in the owner's own turn", async () => {
    const owner = fixture();
    Object.assign(owner.cfg, { profile: { name: "Sam", email: "sam@example.com", aboutMe: "Lives in Pune" } });
    expect(JSON.parse(String((await owner.host.handle({ action: "get", id: "profile.aboutMe" }, owner.turn)).body.text))).toMatchObject({ value: "Lives in Pune" });

    for (const options of [{ owner: false }, { guest: true }]) {
      const other = fixture(options);
      Object.assign(other.cfg, { profile: { name: "Sam", email: "sam@example.com", aboutMe: "Lives in Pune" } });
      for (const id of ["profile.aboutMe", "profile.email", "profile.name"]) {
        const res = await other.host.handle({ action: "get", id }, other.turn);
        expect(res.status).toBe(403);
        expect(JSON.stringify(res.body)).not.toMatch(/Pune|sam@example\.com|"Sam"/);
      }
      const found = await other.host.handle({ action: "find", query: "about me" }, other.turn);
      expect(found.status).toBe(403);
      expect(JSON.stringify(found.body)).not.toMatch(/Pune|sam@example\.com|"Sam"/);
    }
  });

  it("shows every app limit in the New bot template, whatever letters the app's name holds", async () => {
    const { host, cfg, turn } = fixture();
    const connectorTools = { gmail: { tools: "*" as const }, surveymonkey: { tools: "*" as const } };
    cfg.newBotDefaults = { profile: { connectorTools }, memory: {}, skills: [], routines: [] };
    const got = JSON.parse(String((await host.handle({ action: "get", id: "bots.newBotTemplate" }, turn)).body.text)) as { value: string };
    expect(got.value).toContain("surveymonkey");
  });

  it("keeps settings details and writes out of a turn that is not the owner's", async () => {
    const { host, turn, set, saved, pinCalls, helperCalls, bots } = fixture({ owner: false });
    bots[1]!.defaultBot = {};
    expect((await host.handle({ action: "get", id: "bots.approvalModes" }, turn)).status).toBe(403);
    expect((await host.handle({ action: "find", query: "anthropic" }, turn)).status).toBe(403);
    const refused = await set("general.language", "de");
    expect(refused.status).toBe(403);
    expect(refused.body.error).toContain("owner's own conversation");
    expect((await set("bots.pinned", ["kiwi"])).status).toBe(403);
    expect((await set("sidebar.showHelper", false)).status).toBe(403);
    expect(saved).toEqual([]);
    expect(pinCalls).toEqual([]);
    expect(helperCalls).toEqual([]);
  });

  it("allows only ordinary settings writes after a verified owner returns from a teammate report", async () => {
    const returned = { owner: false, ownerRefusal: "someone-else" as const, afterPeer: true };
    const { host, turn, set, saved, credentialCards, engineCalls } = fixture(returned);
    expect((await set("engines", JSON.stringify({ kind: "ollama", url: "http://127.0.0.1:11434" }))).status).toBe(403);
    expect(engineCalls).toEqual([]);
    expect((await set("general.language", "de")).status).toBe(200);
    expect(saved).toEqual([{ language: "de" }]);
    expect((await set("keys.openaiApiKey")).status).toBe(403);
    expect(credentialCards).toEqual([]);
    expect((await host.handle({ action: "show_card", card: "ai-sign-in" }, turn)).status).toBe(403);
    for (const options of [{ guest: true }, { automated: true }, { group: true }, { afterPeer: false }, { ownerRefusal: "memory-changed" as const }]) {
      const denied = fixture({ ...returned, ...options });
      expect((await denied.set("general.language", "de")).status).toBe(403);
      expect(denied.saved).toEqual([]);
    }
  });

  it("allows safe bot picture updates (with Undo) for a verified single-owner session on a service-trust server while blocking engines, secrets and shared service servers", async () => {
    const singleOwnerService = { owner: false, ownerRefusal: "service" as const, afterPeer: true };
    const fx = fixture(singleOwnerService);
    const done = await fx.set("bots.picture", JSON.stringify({ botId: "clive", path: "/work/clive.png" }));
    expect(done.status).toBe(200);
    const second = await fx.set("bots.picture", JSON.stringify({ botId: "kiwi", path: "/work/kiwi.png" }));
    expect(second.status).toBe(200);
    expect(fx.botPatches).toEqual([
      { botId: "clive", body: { avatarUrl: "/api/attachments/stored-1.png", avatarCrop: "circle", avatarZoom: 1, avatarFocusX: 0.5, avatarFocusY: 0.5 } },
      { botId: "kiwi", body: { avatarUrl: "/api/attachments/stored-2.png", avatarCrop: "circle", avatarZoom: 1, avatarFocusX: 0.5, avatarFocusY: 0.5 } },
    ]);
    // Undoing an earlier teammate's picture after another bot's picture was updated still succeeds independently.
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(fx.cards()[0]!.card.requestId) })).toEqual({ claimed: true, state: "undone" });
    expect(fx.botPatches[2]).toEqual({ botId: "clive", body: { avatarUrl: null, avatarCrop: "mascot", avatarZoom: 1, avatarFocusX: 0.5, avatarFocusY: 0.5 } });

    expect((await fx.set("engines", JSON.stringify({ kind: "ollama", url: "http://127.0.0.1:11434" }))).status).toBe(403);
    expect((await fx.set("keys.openaiApiKey")).status).toBe(403);
    expect((await fx.set("profile.photo", JSON.stringify({ path: "/work/me.png" }))).status).toBe(403);
    expect((await fx.host.handle({ action: "show_card", card: "ai-sign-in" }, fx.turn)).status).toBe(403);

    const sharedService = fixture({ owner: false, ownerRefusal: "service", afterPeer: false });
    const refused = await sharedService.set("bots.picture", JSON.stringify({ botId: "clive", path: "/work/clive.png" }));
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe("Settings are available only in the owner's own conversation.");
    expect(whyNotOwners("service", "Settings → Bots")).toContain("set up as a shared or hosted server");
    expect(sharedService.botPatches).toEqual([]);
  });

  it("blocks every settings action in non-owner and guest turns without revealing read access", async () => {
    for (const options of [
      { owner: false, ownerRefusal: "shared" as const },
      { owner: false, ownerRefusal: "service" as const },
      { guest: true },
      { owner: false, ownerRefusal: "someone-else" as const },
      { owner: false, ownerRefusal: "not-owner" as const },
      { owner: false, ownerRefusal: "memory-changed" as const },
      { owner: false, ownerRefusal: "unproven" as const },
      { owner: false },
    ]) {
      const { host, turn, set, saved } = fixture(options);
      for (const result of [
        await set("general.language", "de"),
        await host.handle({ action: "show_card", card: "phone" }, turn),
        await host.handle({ action: "get", id: "general.language" }, turn),
        await host.handle({ action: "find", query: "language" }, turn),
      ]) {
        expect(result.status).toBe(403);
        expect(result.body.error).toBe("Settings are available only in the owner's own conversation.");
      }
      expect(saved).toEqual([]);
    }
  });

  it("on a shared server, whyNotOwners says a refused bot setting is each bot's own and where to change it", async () => {
    const ownerFixture = fixture();
    const where = (JSON.parse(String((await ownerFixture.host.handle({ action: "get", id: "bots.settings" }, ownerFixture.turn)).body.text)) as { where: string }).where;
    const error = whyNotOwners("shared", where, true);
    expect(error).toContain("Several people share this server, so bots never change settings in any chat on it, a room or a 1:1 chat, not even a bot's own. Asking again in another chat won't help.");
    expect(error).toContain(`The person can change it themselves in ${where}.`);
    expect(error).toContain("It is set for each bot on its own, so they change it on every bot they want it for.");
    // A server-wide setting keeps the plain words.
    const serverWide = whyNotOwners("shared", "Settings → General");
    expect(serverWide).toContain("Several people share this server, so bots never change its settings in any chat on it. Asking again in another chat won't help.");
    expect(serverWide).not.toContain("for each bot on its own");
  });

  it("refuses writes in a guest-driven conversation", async () => {
    const { host, turn, set, saved } = fixture({ guest: true });
    expect((await host.handle({ action: "get", id: "bots.groups" }, turn)).status).toBe(403);
    expect((await set("general.language", "de")).status).toBe(403);
    expect(saved).toEqual([]);
  });

  it("refuses an unknown id and a value the schema rejects", async () => {
    const { set, saved } = fixture();
    expect((await set("nope.nothing", 1)).status).toBe(404);
    const bad = await set("rooms.turnTimeoutMinutes", 100_000);
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain("1 to 1440 minutes");
    expect(saved).toEqual([]);
  });
  it("reads numbers and JSON lists from the text the tool sends", async () => {
    const { set, saved } = fixture();
    expect((await set("rooms.turnTimeoutMinutes", "45")).status).toBe(200);
    expect((await set("rooms.turnTimeoutMinutes", "lots")).status).toBe(400);
    expect(saved).toHaveLength(1);
  });
});

describe("safe tier", () => {
  it("applies at once, posts an applied card with Undo, and logs a decision", async () => {
    const { set, saved, cards, dataDir } = fixture();
    const result = await set("rooms.turnTimeoutMinutes", 45);
    expect(result.status).toBe(200);
    expect(result.body.text).toContain("Changed Room turn timeout from 30 to 45");
    expect(saved).toEqual([{ rooms: { turnTimeoutMinutes: 45 } }]);
    expect(cards()[0]!.card).toMatchObject({ autoApplied: true, answered: "allow", options: [], tool: "app_settings", appSettingRequest: { settingId: "rooms.turnTimeoutMinutes", before: "30", after: "45", tier: "safe" } });
    await flushDecisionLog(dataDir);
    expect(readDecisions(dataDir, 10)).toMatchObject([{ decision: "auto-approved", source: "app-settings", tool: "app_settings", summary: "rooms.turnTimeoutMinutes: 30 → 45", botId: "kiwi" }]);
  });

  it("undo restores the earlier value only while the current one is still the applied one", async () => {
    const { host, set, cfg, cards, turn, saved } = fixture();
    await set("rooms.turnTimeoutMinutes", 45);
    const requestId = String(cards()[0]!.card.requestId);
    cfg.rooms = { turnTimeoutMinutes: 60 };
    expect(await host.undo({ threadId: turn.threadId, requestId })).toMatchObject({ claimed: true, state: "invalid", error: UNDO_STALE, stale: true });
    cfg.rooms = { turnTimeoutMinutes: 45 };
    expect(await host.undo({ threadId: turn.threadId, requestId })).toEqual({ claimed: true, state: "undone" });
    expect(saved.at(-1)).toEqual({ rooms: { turnTimeoutMinutes: 30 } });
    expect(cards()[0]!.card.undone).toBe(true);
    expect(await host.undo({ threadId: turn.threadId, requestId })).toEqual({ claimed: true, state: "already_undone" });
  });

  it("restores an omitted default model without replacing other new-bot defaults", async () => {
    const { host, set, cfg, cards, turn, saved } = fixture();
    cfg.newBotDefaults = { profile: { name: "Keep" }, memory: {}, skills: [], routines: [] };
    expect(cfg.defaultModelSelection).toBeUndefined();
    expect((await set("bots.defaultModel", { instanceId: "codex", model: "fixture" })).status).toBe(200);
    const requestId = String(cards()[0]!.card.requestId);
    expect(await host.undo({ threadId: turn.threadId, requestId })).toEqual({ claimed: true, state: "undone" });
    expect(saved.at(-1)).toEqual({ defaultModelSelection: null });
    expect(cfg.newBotDefaults.profile.name).toBe("Keep");
  });

  it.each([
    ["effort", "high"], ["variant", "fast"], ["contextWindowTokens", 200_000],
  ] as const)("refuses stale default-model Undo after a later %s edit", async (field, value) => {
    const { host, set, cfg, cards, turn, saved } = fixture();
    cfg.defaultModelSelection = { instanceId: "codex", model: "before" };
    expect((await set("bots.defaultModel", { instanceId: "codex", model: "after" })).status).toBe(200);
    Object.assign(cfg.defaultModelSelection!, { [field]: value });
    const requestId = String(cards()[0]!.card.requestId);
    expect(await host.undo({ threadId: turn.threadId, requestId })).toMatchObject({ claimed: true, state: "invalid", error: UNDO_STALE, stale: true });
    expect(saved).toHaveLength(1);
  });

  it("uses bot identities when names cannot distinguish a later order change", async () => {
    const { host, set, bots, cards, turn } = fixture();
    bots[0]!.name = bots[1]!.name = "Same";
    expect((await set("bots.order", ["clive", "kiwi"])).status).toBe(200);
    bots.reverse();
    const requestId = String(cards()[0]!.card.requestId);
    expect(await host.undo({ threadId: turn.threadId, requestId })).toMatchObject({ claimed: true, state: "invalid", error: UNDO_STALE, stale: true });
  });

  it("a setting never saved reads as the default the app runs on, so Undo of its first change sets that default back", async () => {
    const { host, set, cfg, cards, turn, saved } = fixture();
    delete cfg.rooms; delete cfg.threads; cfg.mcp = {};
    for (const [id, value] of [["rooms.turnTimeoutMinutes", 45], ["mcp.callTimeoutMinutes", 20], ["threads.maxConcurrentPerBot", 7]] as const) {
      const before = cards().length;
      expect((await set(id, value)).status).toBe(200);
      const card = cards()[before]!.card;
      expect(card.appSettingRequest.before, id).toMatch(/^\d+$/);
      expect(await host.undo({ threadId: turn.threadId, requestId: String(card.requestId) }), id).toEqual({ claimed: true, state: "undone" });
    }
    expect(saved.slice(-1)).toEqual([{ threads: { maxConcurrentPerBot: Number(cards()[2]!.card.appSettingRequest.before) } }]);
    expect(saved).toContainEqual({ rooms: { turnTimeoutMinutes: 5 } });
    expect(saved).toContainEqual({ mcp: { callTimeoutMinutes: 10 } });
  });

  it("reorders bots with Undo, but leaves department moves to the owner", async () => {
    const { host, set, bots, cards, turn } = fixture();
    expect((await set("bots.order", ["clive", "kiwi"])).status).toBe(200);
    expect(bots.map((bot) => bot.id)).toEqual(["clive", "kiwi"]);
    expect(await host.undo({ threadId: turn.threadId, requestId: String(cards()[0]!.card.requestId) })).toEqual({ claimed: true, state: "undone" });
    expect(bots.map((bot) => bot.id)).toEqual(["kiwi", "clive"]);
    expect((await set("bots.groups", { Ops: ["clive"] })).body.error).toContain("only by the owner");
    expect(cards()).toHaveLength(1);
    expect(bots.map((bot) => bot.section)).toEqual(["Sales", undefined]);
  });

  it("says the sidebar groups setting moves only this place's bots, not the other place's in the joint list", async () => {
    const { host, turn } = fixture();
    const got = JSON.parse(String((await host.handle({ action: "get", id: "bots.groups" }, turn)).body.text)) as { help: string };
    expect(got.help).toContain("this place's bots");
    expect(got.help).toContain("the other place's bots stay in the department named after that place until the person drags them; this setting does not move them");
  });

  it("sets the complete pinned-bot list and refuses stale Undo after another pin changes", async () => {
    const { host, set, bots, cards, turn, pinCalls } = fixture();
    const pins = () => bots.filter((bot) => bot.pinned).map((bot) => bot.id);
    expect((await set("bots.pinned", JSON.stringify(["clive"]))).status).toBe(200);
    expect(pins()).toEqual(["clive"]);
    expect((await set("bots.pinned", ["kiwi"])).status).toBe(200);
    expect(pins()).toEqual(["kiwi"]);
    expect(pinCalls).toEqual([{ botId: "clive", pinned: true }, { botId: "kiwi", pinned: true }, { botId: "clive", pinned: false }]);
    const requestId = String(cards()[1]!.card.requestId);
    bots[1]!.pinned = true;
    expect(await host.undo({ threadId: turn.threadId, requestId })).toMatchObject({ state: "invalid", error: UNDO_STALE, stale: true });
    expect(pins()).toEqual(["kiwi", "clive"]);
    bots[1]!.pinned = false;
    expect(await host.undo({ threadId: turn.threadId, requestId })).toEqual({ claimed: true, state: "undone" });
    expect(pins()).toEqual(["clive"]);
    expect((await set("bots.pinned", [])).status).toBe(200);
    expect(pins()).toEqual([]);
  });

  it("validates every requested id and reports a later route refusal without a success card or rollback", async () => {
    const { set, bots, cards, pinCalls } = fixture({ pinFailureId: "clive" });
    expect((await set("bots.pinned", ["kiwi", "ghost"])).body.error).toContain("No bot has the id ghost");
    expect(pinCalls).toEqual([]);
    const partial = await set("bots.pinned", ["kiwi", "clive"]);
    expect(partial.status).toBe(409);
    expect(partial.body.error).toContain("Pinned bots did not finish");
    expect(bots.filter((bot) => bot.pinned).map((bot) => bot.id)).toEqual(["kiwi"]);
    expect(cards()).toEqual([]);
  });

  it("a window preference refuses until a window has reported, then pushes the change", async () => {
    const closed = fixture({ window: false });
    const refused = await closed.set("appearance.skin", "midnight");
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("Open MausBot on this computer first");
    const open = fixture();
    expect((await open.set("appearance.skin", "midnight")).status).toBe(200);
    expect(open.windowValues.get("appearance.skin")).toBe("midnight");
    expect((await open.set("appearance.skin", "neon")).status).toBe(400);
  });

  it(`stops after ${WRITE_BUDGET} writes in one turn and allows the next turn`, async () => {
    const { set } = fixture();
    for (let index = 0; index < WRITE_BUDGET; index += 1) expect((await set("rooms.turnTimeoutMinutes", 10 + index)).status).toBe(200);
    const over = await set("rooms.turnTimeoutMinutes", 99);
    expect(over.status).toBe(429);
    expect(over.body.error).toContain(`${WRITE_BUDGET} settings`);
    expect((await set("rooms.turnTimeoutMinutes", 99, "gen-2")).status).toBe(200);
  });
});

describe("confirm tier", () => {
  it("changes new-bot effort only after an owner's current Change and clears it to the provider default", async () => {
    const nonOwner = fixture({ owner: false });
    expect((await nonOwner.set("bots.newBotEffort", "high")).status).toBe(403);
    expect(nonOwner.saved).toEqual([]);

    const fx = fixture();
    fx.cfg.newBots = { effort: "medium" };
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "new bot effort" }, fx.turn)).body.text));
    expect(found.map((entry: { id: string }) => entry.id)).toContain("bots.newBotEffort");
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "bots.newBotEffort" }, fx.turn)).body.text));
    expect(got).toMatchObject({ tier: "confirm", value: "medium", change: expect.stringContaining("Change/Cancel") });
    expect((await fx.set("bots.newBotEffort", "turbo")).status).toBe(400);
    expect(fx.cards()).toEqual([]);

    const cancelled = fx.set("bots.newBotEffort", "high");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: expect.stringContaining("medium") } });
    expect(fx.saved).toEqual([]);
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.saved).toEqual([]);

    const stale = fx.set("bots.newBotEffort", "high");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.cfg.newBots = { effort: "low" };
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("changed while the card was waiting");
    expect(fx.saved).toEqual([]);

    const approved = fx.set("bots.newBotEffort", "high");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    const third = fx.cards()[2]!.card;
    expect(fx.answer(String(third.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.saved).toEqual([]);
    fx.answer(String(third.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.saved).toEqual([{ newBots: { effort: "high" } }]);
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(third.requestId) })).toMatchObject({ state: "invalid" });

    const cleared = fx.set("bots.newBotEffort", "null");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    expect(fx.cards()[3]!.card.appSettingRequest.after).toContain("provider default");
    fx.answer(String(fx.cards()[3]!.card.requestId), "allow");
    expect((await cleared).status).toBe(200);
    expect(fx.saved[1]).toEqual({ newBots: { effort: null } });
    const after = JSON.parse(String((await fx.host.handle({ action: "get", id: "bots.newBotEffort" }, fx.turn)).body.text));
    expect(after.value).toBe("provider default");
  });

  it("changes the run card only after owner review, refusing an absent window value and a stale card", async () => {
    const fx = fixture();
    expect((await fx.set("appearance.runCard", false)).status).toBe(409);
    expect(fx.cards()).toEqual([]);
    fx.windowValues.set("appearance.runCard", true);
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "run card" }, fx.turn)).body.text));
    expect(found.map((entry: { id: string }) => entry.id)).toContain("appearance.runCard");
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "appearance.runCard" }, fx.turn)).body.text));
    expect(got).toMatchObject({ tier: "confirm", value: "shown", change: "set shows the user a Change/Cancel card and waits" });
    expect((await fx.set("appearance.runCard", "not a boolean")).status).toBe(400);

    const cancelled = fx.set("appearance.runCard", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: "Hide the card that follows each run; currently shown" } });
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.windowWrites).toEqual([]);

    const stale = fx.set("appearance.runCard", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.windowValues.set("appearance.runCard", false);
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("changed while the card was waiting");
    expect(fx.windowWrites).toEqual([]);

    fx.windowValues.set("appearance.runCard", true);
    const approved = fx.set("appearance.runCard", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    const third = fx.cards()[2]!.card;
    expect(fx.answer(String(third.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.windowWrites).toEqual([]);
    fx.answer(String(third.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.windowWrites).toEqual([{ id: "appearance.runCard", value: false }]);
    expect(fx.windowValues.get("appearance.runCard")).toBe(false);
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(third.requestId) })).toMatchObject({ state: "invalid" });
  });

  it("changes tool-call visibility only after owner Change and rejects a stale card", async () => {
    const fx = fixture();
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "show tool calls" }, fx.turn)).body.text));
    expect(found.map((entry: { id: string }) => entry.id)).toContain("appearance.toolCalls");
    const get = () => fx.host.handle({ action: "get", id: "appearance.toolCalls" }, fx.turn);
    expect(JSON.parse(String((await get()).body.text))).toMatchObject({ tier: "confirm", value: "hidden", change: "set shows the user a Change/Cancel card and waits" });
    expect((await fx.set("appearance.toolCalls", "yes")).status).toBe(400);

    const cancelled = fx.set("appearance.toolCalls", "true");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: "Show tool calls in conversations; currently hidden" } });
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.saved).toEqual([]);

    const stale = fx.set("appearance.toolCalls", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.cfg.features = { showToolCalls: true };
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("changed while the card was waiting");
    expect(fx.saved).toEqual([]);
    fx.cfg.features = { showToolCalls: false };

    const approved = fx.set("appearance.toolCalls", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    const third = fx.cards()[2]!.card;
    expect(fx.answer(String(third.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.saved).toEqual([]);
    fx.answer(String(third.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.saved).toEqual([{ features: { showToolCalls: true } }]);
    expect(JSON.parse(String((await get()).body.text))).toMatchObject({ value: "shown" });
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(third.requestId) })).toMatchObject({ state: "invalid" });

    const hidden = fx.set("appearance.toolCalls", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    const fourth = fx.cards()[3]!.card;
    expect(fourth.appSettingRequest.after).toBe("Hide tool calls in conversations; currently shown");
    fx.answer(String(fourth.requestId), "allow");
    expect((await hidden).status).toBe(200);
    expect(fx.saved.at(-1)).toEqual({ features: { showToolCalls: false } });
    expect(JSON.parse(String((await get()).body.text))).toMatchObject({ value: "hidden" });

    const nonOwner = fixture({ owner: false });
    expect((await nonOwner.set("appearance.toolCalls", false)).status).toBe(403);
    expect(nonOwner.saved).toEqual([]);
  });

  it("changes skill authoring only after owner Change and rechecks its review effect", async () => {
    const fx = fixture();
    fx.cfg.features = { skillReview: true };
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "write skills" }, fx.turn)).body.text));
    expect(found.map((entry: { id: string }) => entry.id)).toContain("bots.skillAuthoring");
    const get = () => fx.host.handle({ action: "get", id: "bots.skillAuthoring" }, fx.turn);
    expect(JSON.parse(String((await get()).body.text))).toMatchObject({ tier: "confirm", value: "on" });
    expect((await fx.set("bots.skillAuthoring", "off")).status).toBe(400);

    const cancelled = fx.set("bots.skillAuthoring", "false");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: "Stop bots drafting skills and pause automatic skill review; currently on" } });
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.saved).toEqual([]);

    const staleReview = fx.set("bots.skillAuthoring", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.cfg.features = { skillReview: false };
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await staleReview).body.error).toContain("changed while the card was waiting");
    expect(fx.saved).toEqual([]);
    fx.cfg.features = { skillReview: true };

    const staleToggle = fx.set("bots.skillAuthoring", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    fx.cfg.features = { skillAuthoring: false, skillReview: true };
    fx.answer(String(fx.cards()[2]!.card.requestId), "allow");
    expect((await staleToggle).body.error).toContain("changed while the card was waiting");
    expect(fx.saved).toEqual([]);
    fx.cfg.features = { skillReview: true };

    const approved = fx.set("bots.skillAuthoring", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    const fourth = fx.cards()[3]!.card;
    expect(fx.answer(String(fourth.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.saved).toEqual([]);
    fx.answer(String(fourth.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.saved).toEqual([{ features: { skillAuthoring: false } }]);
    expect(JSON.parse(String((await get()).body.text))).toMatchObject({ value: "off" });
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(fourth.requestId) })).toMatchObject({ state: "invalid" });

    const resume = fixture();
    resume.cfg.features = { skillAuthoring: false, skillReview: true };
    const enabled = resume.set("bots.skillAuthoring", true);
    await vi.waitFor(() => expect(resume.cards()).toHaveLength(1));
    const card = resume.cards()[0]!.card;
    expect(card.appSettingRequest.after).toBe("Let bots draft skills for your review and allow automatic skill review again; currently off");
    resume.answer(String(card.requestId), "allow");
    expect((await enabled).status).toBe(200);
    expect(resume.saved).toEqual([{ features: { skillAuthoring: true } }]);

    const nonOwner = fixture({ owner: false });
    expect((await nonOwner.set("bots.skillAuthoring", false)).status).toBe(403);
    expect(nonOwner.saved).toEqual([]);
  });

  it("keeps the approved cache window and bot overrides while refusing stale keep-warm cards", async () => {
    const fx = fixture();
    const get = () => fx.host.handle({ action: "get", id: "bots.keepWarm" }, fx.turn);
    expect(JSON.parse(String((await get()).body.text))).toMatchObject({ tier: "confirm", value: '{"enabled":false,"windowMinutes":180}', help: expect.stringContaining("including bots explicitly set to On") });
    fx.cfg.cacheKeepWarm = { enabled: false, windowMinutes: 120 };
    fx.bots[1]!.cacheKeepWarm = false;
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "keep warm" }, fx.turn)).body.text));
    expect(found.map((entry: { id: string }) => entry.id)).toContain("bots.keepWarm");
    expect((await fx.set("bots.keepWarm", { enabled: "true" })).status).toBe(400);
    expect((await fx.set("bots.keepWarm", { enabled: true, windowMinutes: 14 })).status).toBe(400);

    const cancelled = fx.set("bots.keepWarm", { enabled: true });
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: expect.stringContaining("place default from off to on and shared window from 120 to 120 minutes") } });
    expect(first.appSettingRequest.after).toContain("Each ping spends a few tokens");
    expect(first.appSettingRequest.after).toContain("per-bot on/off choices stay unchanged");
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.saved).toEqual([]);

    const stale = fx.set("bots.keepWarm", { enabled: true });
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.cfg.cacheKeepWarm = { enabled: false, windowMinutes: 360 };
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("changed while the card was waiting");
    expect(fx.saved).toEqual([]);
    fx.cfg.cacheKeepWarm = { enabled: false, windowMinutes: 120 };

    const approved = fx.set("bots.keepWarm", '{"enabled":true}');
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    const third = fx.cards()[2]!.card;
    expect(fx.answer(String(third.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.saved).toEqual([]);
    fx.answer(String(third.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.saved).toEqual([{ cacheKeepWarm: { enabled: true, windowMinutes: 120 } }]);
    expect(fx.bots[1]!.cacheKeepWarm).toBe(false);
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(third.requestId) })).toMatchObject({ state: "invalid" });

    const disabled = fx.set("bots.keepWarm", { enabled: false, windowMinutes: 60 });
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    const fourth = fx.cards()[3]!.card;
    expect(fourth.appSettingRequest.after).toContain("place default from on to off and shared window from 120 to 60 minutes");
    fx.answer(String(fourth.requestId), "allow");
    expect((await disabled).status).toBe(200);
    expect(fx.saved.at(-1)).toEqual({ cacheKeepWarm: { enabled: false, windowMinutes: 60 } });
    expect(JSON.parse(String((await get()).body.text))).toMatchObject({ value: '{"enabled":false,"windowMinutes":60}' });

    fx.bots[1]!.cacheKeepWarm = true;
    const sharedWindow = fx.set("bots.keepWarm", { enabled: false, windowMinutes: 1440 });
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(5));
    const fifth = fx.cards()[4]!.card;
    expect(fifth.appSettingRequest.after).toContain("place default from off to off and shared window from 60 to 1440 minutes");
    expect(fifth.appSettingRequest.after).toContain("including bots explicitly set to On, use that window after a successful turn");
    fx.answer(String(fifth.requestId), "allow");
    expect((await sharedWindow).status).toBe(200);
    expect(fx.saved.at(-1)).toEqual({ cacheKeepWarm: { enabled: false, windowMinutes: 1440 } });
    expect(fx.bots[1]!.cacheKeepWarm).toBe(true);

    const nonOwner = fixture({ owner: false });
    expect((await nonOwner.set("bots.keepWarm", { enabled: true })).status).toBe(403);
    expect(nonOwner.saved).toEqual([]);
  });

  it("changes the event-log cap only after owner review and warns that trimming cannot be undone", async () => {
    const fx = fixture();
    const get = () => fx.host.handle({ action: "get", id: "threads.eventLogMaxBytes" }, fx.turn);
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "event log size" }, fx.turn)).body.text));
    expect(found.map((entry: { id: string }) => entry.id)).toContain("threads.eventLogMaxBytes");
    expect(JSON.parse(String((await get()).body.text))).toMatchObject({ tier: "confirm", value: "no limit", allowed: expect.stringContaining("null for no limit") });
    expect((await fx.set("threads.eventLogMaxBytes", 262_143)).status).toBe(400);
    expect((await fx.set("threads.eventLogMaxBytes", 4 * 1024 ** 3 + 1)).status).toBe(400);
    expect((await fx.set("threads.eventLogMaxBytes", "unknown")).status).toBe(400);
    expect(fx.saved).toEqual([]);

    const cancelled = fx.set("threads.eventLogMaxBytes", 1_048_576);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: expect.stringContaining("no limit to 1048576 bytes") } });
    expect(first.appSettingRequest.after).toContain("permanently trim older event and native log entries");
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.saved).toEqual([]);

    const stale = fx.set("threads.eventLogMaxBytes", 1_048_576);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.cfg.threads = { maxConcurrentPerBot: 3, eventLogRetentionDays: 30, eventLogMaxBytes: 2_097_152 };
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("changed while the card was waiting");
    expect(fx.saved).toEqual([]);
    delete fx.cfg.threads.eventLogMaxBytes;

    const approved = fx.set("threads.eventLogMaxBytes", 1_048_576);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    const third = fx.cards()[2]!.card;
    expect(fx.answer(String(third.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.saved).toEqual([]);
    fx.answer(String(third.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.saved).toEqual([{ threads: { eventLogMaxBytes: 1_048_576 } }]);
    expect(JSON.parse(String((await get()).body.text))).toMatchObject({ value: "1048576 bytes" });
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(third.requestId) })).toMatchObject({ state: "invalid" });

    const cleared = fx.set("threads.eventLogMaxBytes", null);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    const fourth = fx.cards()[3]!.card;
    expect(fourth.appSettingRequest.after).toContain("previously trimmed entries cannot be restored");
    fx.answer(String(fourth.requestId), "allow");
    expect((await cleared).status).toBe(200);
    expect(fx.saved.at(-1)).toEqual({ threads: { eventLogMaxBytes: null } });
    expect(JSON.parse(String((await get()).body.text))).toMatchObject({ value: "no limit" });

    const nonOwner = fixture({ owner: false });
    expect((await nonOwner.set("threads.eventLogMaxBytes", 1_048_576)).status).toBe(403);
    expect(nonOwner.saved).toEqual([]);
  });

  it("changes learned-skill sharing only after owner review of the live mode", async () => {
    const fx = fixture();
    fx.cfg.features = { skillsLibrary: true };
    expect((await fx.set("bots.shareLearnedSkills", "always")).status).toBe(400);
    const first = fx.set("bots.shareLearnedSkills", "auto");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const cancelled = fx.cards()[0]!.card;
    expect(cancelled).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", settingId: "bots.shareLearnedSkills" } });
    expect(cancelled.subtitle).toContain("eligible bots in the same department under visibility checks; currently ask");
    expect(fx.answer(String(cancelled.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    fx.answer(String(cancelled.requestId), "deny");
    expect((await first).status).toBe(409);
    expect(fx.saved).toEqual([]);

    const stale = fx.set("bots.shareLearnedSkills", "auto");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.cfg.features.shareLearnedSkills = "off";
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("changed while the card was waiting");
    expect(fx.saved).toEqual([]);

    const disabled = fx.set("bots.shareLearnedSkills", "auto");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    fx.cfg.features.skillsLibrary = false;
    fx.answer(String(fx.cards()[2]!.card.requestId), "allow");
    expect((await disabled).body.error).toContain("skills library");
    expect(fx.saved).toEqual([]);

    fx.cfg.features.skillsLibrary = true;
    const noAuthoring = fx.set("bots.shareLearnedSkills", "auto");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    fx.cfg.features.skillAuthoring = false;
    fx.answer(String(fx.cards()[3]!.card.requestId), "allow");
    expect((await noAuthoring).body.error).toContain("skill authoring");
    expect(fx.saved).toEqual([]);

    fx.cfg.features.skillAuthoring = true;
    const approved = fx.set("bots.shareLearnedSkills", "auto");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(5));
    const requestId = String(fx.cards()[4]!.card.requestId);
    fx.answer(requestId, "allow");
    expect((await approved).status).toBe(200);
    expect(fx.saved).toEqual([{ features: { shareLearnedSkills: "auto" } }]);
    expect(fx.cfg.features).toMatchObject({ skillsLibrary: true, skillAuthoring: true, shareLearnedSkills: "auto" });
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId })).toMatchObject({ state: "invalid" });
  });

  it("reads effective skill review state and permits owner-approved disabling of a dormant setting", async () => {
    const fx = fixture();
    const defaultRead = JSON.parse(String((await fx.host.handle({ action: "get", id: "bots.skillReview" }, fx.turn)).body.text));
    expect(JSON.parse(defaultRead.value)).toEqual({ enabled: false, steps: 10 });
    fx.cfg.features = { skillAuthoring: false, skillReview: true, skillReviewSteps: 7, showToolCalls: true };
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "skill review" }, fx.turn)).body.text));
    expect(found).toContainEqual(expect.objectContaining({ id: "bots.skillReview", tier: "confirm" }));
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "bots.skillReview" }, fx.turn)).body.text));
    expect(JSON.parse(got.value)).toEqual({ enabled: false, steps: 7, pausedUntilAuthoringOn: true });
    expect(got).toMatchObject({ allowed: expect.stringContaining("3-100"), help: expect.stringContaining("create or update learned skills") });
    for (const value of [{ enabled: "true" }, { enabled: false, steps: 2 }, { enabled: false, steps: 101 }, { enabled: false, steps: 7.5 }, { enabled: false, extra: true }]) {
      expect((await fx.set("bots.skillReview", value)).status).toBe(400);
    }
    expect((await fx.set("bots.skillReview", { enabled: true })).body.error).toContain("Turn on bot skill authoring");
    expect(fx.saved).toEqual([]);
    expect(fx.cards()).toEqual([]);

    const disabling = fx.set("bots.skillReview", { enabled: false });
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const card = fx.cards()[0]!.card;
    expect(card).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: expect.stringContaining("pausedUntilAuthoringOn") } });
    fx.answer(String(card.requestId), "allow");
    expect((await disabling).status).toBe(200);
    expect(fx.saved).toEqual([{ features: { skillReview: false } }]);
    expect(fx.cfg.features).toEqual({ skillAuthoring: false, skillReview: false, skillReviewSteps: 7, showToolCalls: true });
    expect(JSON.parse(JSON.parse(String((await fx.host.handle({ action: "get", id: "bots.skillReview" }, fx.turn)).body.text)).value)).toEqual({ enabled: false, steps: 7 });
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(card.requestId) })).toMatchObject({ state: "invalid" });
    expect((await fixture({ owner: false }).set("bots.skillReview", { enabled: false })).status).toBe(403);
    expect((await fixture({ guest: true }).set("bots.skillReview", { enabled: false })).status).toBe(403);
  });

  it("holds skill review changes for owner Change and rejects Cancel or stale approval", async () => {
    const fx = fixture();
    fx.cfg.features = { skillAuthoring: true, skillReview: false, skillReviewSteps: 8, showToolCalls: true };
    const change = { enabled: true, steps: 11 };
    const cancelled = fx.set("bots.skillReview", change);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first.appSettingRequest).toMatchObject({ tier: "confirm", after: expect.stringContaining("create or update learned skills") });
    expect(fx.saved).toEqual([]);
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);

    const staleThreshold = fx.set("bots.skillReview", change);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.cfg.features.skillReviewSteps = 9;
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await staleThreshold).body.error).toContain("changed while the card was waiting");
    expect(fx.saved).toEqual([]);

    const staleMode = fx.set("bots.skillReview", change);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    fx.cfg.features.skillReview = true;
    fx.answer(String(fx.cards()[2]!.card.requestId), "allow");
    expect((await staleMode).body.error).toContain("changed while the card was waiting");
    expect(fx.saved).toEqual([]);
    fx.cfg.features.skillReview = false;

    const staleAuthoring = fx.set("bots.skillReview", change);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    fx.cfg.features.skillAuthoring = false;
    fx.answer(String(fx.cards()[3]!.card.requestId), "allow");
    expect((await staleAuthoring).body.error).toContain("Turn on bot skill authoring");
    expect(fx.saved).toEqual([]);
    fx.cfg.features.skillAuthoring = true;

    const approved = fx.set("bots.skillReview", change);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(5));
    const card = fx.cards()[4]!.card;
    expect(fx.answer(String(card.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.saved).toEqual([]);
    fx.answer(String(card.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.saved).toEqual([{ features: { skillReview: true, skillReviewSteps: 11 } }]);
    expect(fx.cfg.features).toEqual({ skillAuthoring: true, skillReview: true, skillReviewSteps: 11, showToolCalls: true });
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(card.requestId) })).toMatchObject({ state: "invalid" });
  });

  it("changes saved computer steps only after owner Change and keeps other features", async () => {
    const fx = fixture();
    fx.cfg.features = { showToolCalls: true };
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "saved steps" }, fx.turn)).body.text));
    expect(found).toContainEqual(expect.objectContaining({ id: "desktops.savedSteps", tier: "confirm" }));
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "desktops.savedSteps" }, fx.turn)).body.text));
    expect(JSON.parse(got.value)).toEqual({ enabled: true, availableHere: true });
    expect(got.help).toContain("existing saved steps stay stored");
    for (const invalid of [1, "maybe", { enabled: false }]) expect((await fx.set("desktops.savedSteps", invalid)).status).toBe(400);
    expect(fx.cards()).toEqual([]);

    const cancelled = fx.set("desktops.savedSteps", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: expect.stringContaining("existing saved steps stay stored") } });
    expect(fx.saved).toEqual([]);
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);

    const stale = fx.set("desktops.savedSteps", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.cfg.features.savedSteps = false;
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("changed while the card was waiting");
    expect(fx.saved).toEqual([]);
    fx.cfg.features.savedSteps = true;

    const approved = fx.set("desktops.savedSteps", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    const card = fx.cards()[2]!.card;
    expect(fx.answer(String(card.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.saved).toEqual([]);
    fx.answer(String(card.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.saved).toEqual([{ features: { savedSteps: false } }]);
    expect(fx.cfg.features).toEqual({ showToolCalls: true, savedSteps: false });
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(card.requestId) })).toMatchObject({ state: "invalid" });

    const enabled = fx.set("desktops.savedSteps", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    fx.answer(String(fx.cards()[3]!.card.requestId), "allow");
    expect((await enabled).status).toBe(200);
    expect(fx.saved[1]).toEqual({ features: { savedSteps: true } });
    for (const blocked of [fixture({ owner: false }), fixture({ guest: true })]) {
      expect((await blocked.set("desktops.savedSteps", true)).status).toBe(403);
      expect(blocked.saved).toEqual([]);
    }
  });

  it("reports unavailable saved steps and refuses enabling when support disappears", async () => {
    const fx = fixture({ savedStepsHere: false });
    fx.cfg.features = { savedSteps: true, showToolCalls: true };
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "desktops.savedSteps" }, fx.turn)).body.text));
    expect(JSON.parse(got.value)).toEqual({ enabled: false, availableHere: false, savedOn: true });
    expect((await fx.set("desktops.savedSteps", true)).body.error).toContain("cannot run on this computer");
    expect(fx.cards()).toEqual([]);
    expect(fx.saved).toEqual([]);

    const stale = fx.set("desktops.savedSteps", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    fx.savedStepsHere.value = true;
    fx.answer(String(fx.cards()[0]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("changed while the card was waiting");
  });

  it("sends each decision timeout edit as its own config patch", async () => {
    const { set, saved } = fixture();
    expect((await set("ai.routing", JSON.stringify({ timeouts: { roomRoutingMs: 2_500 } }))).status).toBe(200);
    expect((await set("ai.routing", JSON.stringify({ timeouts: { turnEffortMs: 1_000 } }))).status).toBe(200);
    expect((await set("ai.routing", JSON.stringify({ timeouts: { turnEffortMs: 1_000.5 } }))).status).toBe(400);
    expect(saved).toEqual([
      { decider: { timeouts: { roomRoutingMs: 2_500 } } },
      { decider: { timeouts: { turnEffortMs: 1_000 } } },
    ]);
  });

  it("applies savedSteps transitions cleanly", async () => {
    const fx = fixture({ savedStepsHere: true });
    fx.cfg.features = { savedSteps: true, showToolCalls: true };
    expect(fx.saved).toEqual([]);

    fx.savedStepsHere.value = false;
    const disabling = fx.set("desktops.savedSteps", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    fx.answer(String(fx.cards()[0]!.card.requestId), "allow");
    expect((await disabling).status).toBe(200);
    expect(fx.saved).toEqual([{ features: { savedSteps: false } }]);
    expect(fx.cfg.features).toEqual({ savedSteps: false, showToolCalls: true });

    fx.savedStepsHere.value = true;
    const enabling = fx.set("desktops.savedSteps", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.savedStepsHere.value = false;
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await enabling).body.error).toContain("cannot run on this computer");
    expect(fx.saved).toHaveLength(1);
  });

  describe("a provider address whose key is saved", () => {
    const withSavedKey = () => {
      const fx = fixture();
      fx.cfg.anthropic = { ...(fx.cfg.anthropic as object), key: "sk-ant-saved" } as AppConfig["anthropic"];
      return fx;
    };

    it("is the person's to change, because it decides where their saved key is sent", async () => {
      const fx = withSavedKey();
      const entry = fx.entries.find((candidate) => candidate.id === "providers.anthropic.url");
      if (!entry || !("write" in entry)) throw new Error("missing providers.anthropic.url");
      const before = JSON.stringify(fx.saved);

      const refused = await entry.write("https://elsewhere.example/v1");

      expect(refused).toContain("only by the person");
      expect(JSON.stringify(fx.saved)).toBe(before);
    });

    it("can still be cleared while the key is saved, since clearing sends the key nowhere new", async () => {
      const fx = withSavedKey();
      const entry = fx.entries.find((candidate) => candidate.id === "providers.anthropic.url");
      if (!entry || !("write" in entry)) throw new Error("missing providers.anthropic.url");

      expect(await entry.write("")).toBeNull();
      expect(fx.saved).toEqual([{ anthropic: { url: "" } }]);
    });
  });

  it("the browser idle timeout accepts 0 (never) and 1-60 minutes, and rejects out-of-range values", async () => {
    const fx = fixture();
    expect((await fx.set("desktops.browserIdleTimeout", "-1")).status).toBe(400);
    expect((await fx.set("desktops.browserIdleTimeout", "61")).status).toBe(400);
    const never = await fx.set("desktops.browserIdleTimeout", "0");
    expect(never.status).toBe(200);
    expect(fx.saved.at(-1)).toEqual({ browserEngine: { idleTimeoutMinutes: 0 } });
    expect(await fx.undo()).toEqual({ claimed: true, state: "undone" });
    expect(fx.saved.at(-1)).toEqual({ browserEngine: { idleTimeoutMinutes: null } });
  });

  it("changes the stored sidebar-thread choice only after a live owner's review", async () => {
    const fx = fixture();
    fx.windowValues.set("appearance.showThreads", false);
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "show threads" }, fx.turn)).body.text));
    expect(found).toEqual(expect.arrayContaining([expect.objectContaining({ id: "appearance.showThreads", tier: "confirm", value: "false" })]));
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "appearance.showThreads" }, fx.turn)).body.text));
    expect(got).toMatchObject({ value: "false", help: expect.stringContaining("Advanced mode") });
    expect((await fx.set("appearance.showThreads", "yes")).status).toBe(400);
    expect((await fx.set("appearance.showThreads", false)).status).toBe(409);
    expect(fx.windowWrites).toEqual([]);

    const cancelled = fx.set("appearance.showThreads", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: expect.stringContaining("Advanced mode") } });
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.windowWrites).toEqual([]);

    const stale = fx.set("appearance.showThreads", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.windowValues.set("appearance.showThreads", true);
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).status).toBe(409);
    expect(fx.windowWrites).toEqual([]);

    fx.windowValues.set("appearance.showThreads", false);
    const disconnected = fx.set("appearance.showThreads", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    fx.windowValues.delete("appearance.showThreads");
    fx.answer(String(fx.cards()[2]!.card.requestId), "allow");
    expect((await disconnected).status).toBe(409);
    expect(fx.windowWrites).toEqual([]);

    fx.windowValues.set("appearance.showThreads", false);
    const approved = fx.set("appearance.showThreads", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    const fourth = fx.cards()[3]!.card;
    expect(fx.answer(String(fourth.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.windowWrites).toEqual([]);
    fx.answer(String(fourth.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.windowWrites).toEqual([{ id: "appearance.showThreads", value: true }]);
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(fourth.requestId) })).toMatchObject({ state: "invalid" });

    const closed = fixture({ window: false });
    expect((await closed.set("appearance.showThreads", true)).status).toBe(409);
    expect(closed.cards()).toEqual([]);
    expect(closed.windowWrites).toEqual([]);
    const guest = fixture({ owner: false });
    guest.windowValues.set("appearance.showThreads", false);
    expect((await guest.set("appearance.showThreads", true)).status).toBe(403);
    expect(guest.windowWrites).toEqual([]);
  });

  it("changes coloured message bubbles only after a live owner's review", async () => {
    const fx = fixture();
    fx.windowValues.set("appearance.userBubbles", true);
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "message colour" }, fx.turn)).body.text));
    expect(found).toEqual(expect.arrayContaining([expect.objectContaining({ id: "appearance.userBubbles", tier: "confirm", value: expect.stringContaining("saved on for Simple and Advanced") })]));
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "appearance.userBubbles" }, fx.turn)).body.text));
    expect(got).toMatchObject({ value: expect.stringContaining("Raw keeps its fixed styling"), help: expect.stringContaining("off uses normal theme bubbles") });
    expect(got.help).toContain("ordinary bots stay coloured and the main bot stays dark");
    expect((await fx.set("appearance.userBubbles", "no")).status).toBe(400);
    const sameOn = await fx.set("appearance.userBubbles", true);
    expect(sameOn.status).toBe(409);
    expect(sameOn.body.error).toContain("saved Simple/Advanced colour choice is already on");
    expect(sameOn.body.error).toContain("Raw keeps its fixed styling");
    expect(fx.windowWrites).toEqual([]);

    const cancelled = fx.set("appearance.userBubbles", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: expect.stringContaining("normal theme message bubbles for Simple and Advanced") } });
    expect(first.appSettingRequest.after).toContain("Raw keeps its fixed styling");
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.windowWrites).toEqual([]);

    const stale = fx.set("appearance.userBubbles", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.windowValues.set("appearance.userBubbles", false);
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).status).toBe(409);
    expect(fx.windowWrites).toEqual([]);

    fx.windowValues.set("appearance.userBubbles", true);
    const disconnected = fx.set("appearance.userBubbles", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    fx.windowValues.delete("appearance.userBubbles");
    fx.answer(String(fx.cards()[2]!.card.requestId), "allow");
    expect((await disconnected).status).toBe(409);
    expect(fx.windowWrites).toEqual([]);

    fx.windowValues.set("appearance.userBubbles", true);
    const approved = fx.set("appearance.userBubbles", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    const fourth = fx.cards()[3]!.card;
    expect(fx.answer(String(fourth.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.windowWrites).toEqual([]);
    fx.answer(String(fourth.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.windowWrites).toEqual([{ id: "appearance.userBubbles", value: false }]);
    expect(fx.windowValues.get("appearance.skin")).toBe("daylight");
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(fourth.requestId) })).toMatchObject({ state: "invalid" });
    const sameOff = await fx.set("appearance.userBubbles", false);
    expect(sameOff.body.error).toContain("saved Simple/Advanced colour choice is already off");
    expect(sameOff.body.error).toContain("Raw keeps its fixed styling");

    const enable = fx.set("appearance.userBubbles", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(5));
    const fifth = fx.cards()[4]!.card;
    expect(fifth.appSettingRequest.after).toContain("bot-coloured message bubbles for Simple and Advanced");
    expect(fifth.appSettingRequest.after).toContain("Raw keeps its fixed styling");
    fx.answer(String(fifth.requestId), "deny");
    expect((await enable).status).toBe(409);
    expect(fx.windowWrites).toEqual([{ id: "appearance.userBubbles", value: false }]);

    const closed = fixture({ window: false });
    expect((await closed.set("appearance.userBubbles", false)).status).toBe(409);
    expect(closed.cards()).toEqual([]);
    expect(closed.windowWrites).toEqual([]);
    const guest = fixture({ owner: false });
    guest.windowValues.set("appearance.userBubbles", true);
    expect((await guest.set("appearance.userBubbles", false)).status).toBe(403);
    expect(guest.windowWrites).toEqual([]);
  });

  it("changes the notification feed only after the owner's live window approval", async () => {
    const fx = fixture();
    fx.windowValues.set("general.notificationFeed", false);
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "notification feed" }, fx.turn)).body.text));
    expect(found).toEqual(expect.arrayContaining([expect.objectContaining({ id: "general.notificationFeed", tier: "confirm", value: "false" })]));
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "general.notificationFeed" }, fx.turn)).body.text));
    expect(got).toMatchObject({ value: "false", allowed: "true or false" });
    expect((await fx.set("general.notificationFeed", "maybe")).status).toBe(400);
    expect(fx.windowWrites).toEqual([]);

    const cancelled = fx.set("general.notificationFeed", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: expect.stringContaining("currently off") } });
    expect(fx.windowWrites).toEqual([]);
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);

    const stale = fx.set("general.notificationFeed", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.windowValues.set("general.notificationFeed", true);
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("already on");
    expect(fx.windowWrites).toEqual([]);

    fx.windowValues.set("general.notificationFeed", false);
    const disappeared = fx.set("general.notificationFeed", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    fx.windowValues.delete("general.notificationFeed");
    fx.answer(String(fx.cards()[2]!.card.requestId), "allow");
    expect((await disappeared).body.error).toContain("Open MausBot");
    expect(fx.windowWrites).toEqual([]);

    const closed = fixture({ window: false });
    expect((await closed.set("general.notificationFeed", true)).status).toBe(409);
    expect(closed.cards()).toEqual([]);
    const guest = fixture({ owner: false });
    guest.windowValues.set("general.notificationFeed", false);
    expect((await guest.set("general.notificationFeed", true)).status).toBe(403);
    expect(guest.windowWrites).toEqual([]);

    fx.windowValues.set("general.notificationFeed", false);
    const approved = fx.set("general.notificationFeed", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    const fourth = fx.cards()[3]!.card;
    expect(fx.answer(String(fourth.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.windowWrites).toEqual([]);
    fx.answer(String(fourth.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.windowWrites).toEqual([{ id: "general.notificationFeed", value: true }]);
    expect(fx.windowValues.get("general.notificationFeed")).toBe(true);
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(fourth.requestId) })).toMatchObject({ state: "invalid" });
  });

  it("changes saved sidebar tools layout only after owner approval for a live window", async () => {
    const fx = fixture();
    fx.windowValues.set("appearance.toolsLayout", "rows");
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "tools layout" }, fx.turn)).body.text));
    expect(found).toEqual(expect.arrayContaining([expect.objectContaining({ id: "appearance.toolsLayout", tier: "confirm", value: expect.stringContaining("saved rows") })]));
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "appearance.toolsLayout" }, fx.turn)).body.text));
    expect(got).toMatchObject({ allowed: "rows or toolbar", help: expect.stringContaining("Advanced mode with the sidebar expanded"), value: expect.stringContaining("Simple, Raw, and icon-only") });
    expect((await fx.set("appearance.toolsLayout", "icons")).status).toBe(400);
    const same = await fx.set("appearance.toolsLayout", "rows");
    expect(same.body.error).toContain("already rows");
    expect(same.body.error).toContain("Simple, Raw, and icon-only");
    expect(fx.windowWrites).toEqual([]);

    const cancelled = fx.set("appearance.toolsLayout", "toolbar");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: expect.stringContaining("toolbar icons for sidebar tools in Advanced with expanded sidebar") } });
    expect(first.appSettingRequest.after).toContain("Simple, Raw, and icon-only");
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.windowWrites).toEqual([]);

    const stale = fx.set("appearance.toolsLayout", "toolbar");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.windowValues.set("appearance.toolsLayout", "toolbar");
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("already toolbar");
    expect(fx.windowWrites).toEqual([]);

    fx.windowValues.set("appearance.toolsLayout", "rows");
    const disconnected = fx.set("appearance.toolsLayout", "toolbar");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    fx.windowValues.delete("appearance.toolsLayout");
    fx.answer(String(fx.cards()[2]!.card.requestId), "allow");
    expect((await disconnected).body.error).toContain("Open MausBot");
    expect(fx.windowWrites).toEqual([]);

    const closed = fixture({ window: false });
    expect((await closed.set("appearance.toolsLayout", "toolbar")).status).toBe(409);
    expect(closed.cards()).toEqual([]);
    const guest = fixture({ owner: false });
    guest.windowValues.set("appearance.toolsLayout", "rows");
    expect((await guest.set("appearance.toolsLayout", "toolbar")).status).toBe(403);
    expect(guest.windowWrites).toEqual([]);

    fx.windowValues.set("appearance.toolsLayout", "rows");
    const approved = fx.set("appearance.toolsLayout", "toolbar");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    const fourth = fx.cards()[3]!.card;
    expect(fx.answer(String(fourth.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.windowWrites).toEqual([]);
    fx.answer(String(fourth.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.windowWrites).toEqual([{ id: "appearance.toolsLayout", value: "toolbar" }]);
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(fourth.requestId) })).toMatchObject({ state: "invalid" });

    const back = fx.set("appearance.toolsLayout", "rows");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(5));
    expect(fx.cards()[4]!.card.appSettingRequest.after).toContain("Save rows for sidebar tools in Advanced with expanded sidebar");
    fx.answer(String(fx.cards()[4]!.card.requestId), "deny");
    expect((await back).status).toBe(409);
    expect(fx.windowWrites).toEqual([{ id: "appearance.toolsLayout", value: "toolbar" }]);
  });

  it("changes pinned bot circles only after owner approval for a live window", async () => {
    const fx = fixture();
    fx.windowValues.set("appearance.pinnedCircles", false);
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "pinned circles" }, fx.turn)).body.text));
    expect(found).toEqual(expect.arrayContaining([expect.objectContaining({ id: "appearance.pinnedCircles", tier: "confirm", value: expect.stringContaining("saved off") })]));
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "appearance.pinnedCircles" }, fx.turn)).body.text));
    expect(got).toMatchObject({ allowed: "true or false", help: expect.stringContaining("expanded sidebar"), value: expect.stringContaining("Simple desktop tiles") });
    expect((await fx.set("appearance.pinnedCircles", "icons")).status).toBe(400);
    const same = await fx.set("appearance.pinnedCircles", false);
    expect(same.body.error).toContain("already off");
    expect(fx.windowWrites).toEqual([]);

    const cancelled = fx.set("appearance.pinnedCircles", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: expect.stringContaining("circle grid") } });
    expect(first.appSettingRequest.after).toContain("icons-only and Simple desktop tiles");
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.windowWrites).toEqual([]);

    const stale = fx.set("appearance.pinnedCircles", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.windowValues.set("appearance.pinnedCircles", true);
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("already on");
    expect(fx.windowWrites).toEqual([]);

    fx.windowValues.set("appearance.pinnedCircles", false);
    const disconnected = fx.set("appearance.pinnedCircles", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    fx.windowValues.delete("appearance.pinnedCircles");
    fx.answer(String(fx.cards()[2]!.card.requestId), "allow");
    expect((await disconnected).body.error).toContain("Open MausBot");
    expect(fx.windowWrites).toEqual([]);

    const closed = fixture({ window: false });
    expect((await closed.set("appearance.pinnedCircles", true)).status).toBe(409);
    expect(closed.cards()).toEqual([]);
    const otherOwner = fixture({ owner: false });
    otherOwner.windowValues.set("appearance.pinnedCircles", false);
    expect((await otherOwner.set("appearance.pinnedCircles", true)).status).toBe(403);
    expect(otherOwner.windowWrites).toEqual([]);

    fx.windowValues.set("appearance.pinnedCircles", false);
    const approved = fx.set("appearance.pinnedCircles", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    const fourth = fx.cards()[3]!.card;
    expect(fx.answer(String(fourth.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.windowWrites).toEqual([]);
    fx.answer(String(fourth.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.windowWrites).toEqual([{ id: "appearance.pinnedCircles", value: true }]);
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(fourth.requestId) })).toMatchObject({ state: "invalid" });

    const back = fx.set("appearance.pinnedCircles", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(5));
    expect(fx.cards()[4]!.card.appSettingRequest.after).toContain("as rows");
    fx.answer(String(fx.cards()[4]!.card.requestId), "deny");
    expect((await back).status).toBe(409);
    expect(fx.windowWrites).toEqual([{ id: "appearance.pinnedCircles", value: true }]);
  });

  it("changes only the saved universal-pins view after owner approval for a live window", async () => {
    const fx = fixture();
    fx.windowValues.set("appearance.universalPins", false);
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "universal pins" }, fx.turn)).body.text));
    expect(found).toEqual(expect.arrayContaining([expect.objectContaining({ id: "appearance.universalPins", tier: "confirm", value: expect.stringContaining("saved off") })]));
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "appearance.universalPins" }, fx.turn)).body.text));
    expect(got).toMatchObject({ allowed: "true or false", help: expect.stringContaining("neither who is pinned nor who can see a bot"), value: expect.stringContaining("Simple desktop tiles") });
    expect((await fx.set("appearance.universalPins", "all")).status).toBe(400);
    const same = await fx.set("appearance.universalPins", false);
    expect(same.body.error).toContain("already off");
    expect(fx.windowWrites).toEqual([]);

    const cancelled = fx.set("appearance.universalPins", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: expect.stringContaining("fixed top sidebar roster") } });
    expect(first.appSettingRequest.after).toContain("no bot's pin or visibility changes");
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.windowWrites).toEqual([]);

    const stale = fx.set("appearance.universalPins", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.windowValues.set("appearance.universalPins", true);
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("already on");
    expect(fx.windowWrites).toEqual([]);

    fx.windowValues.set("appearance.universalPins", false);
    const disconnected = fx.set("appearance.universalPins", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    fx.windowValues.delete("appearance.universalPins");
    fx.answer(String(fx.cards()[2]!.card.requestId), "allow");
    expect((await disconnected).body.error).toContain("Open MausBot");
    expect(fx.windowWrites).toEqual([]);

    const closed = fixture({ window: false });
    expect((await closed.set("appearance.universalPins", true)).status).toBe(409);
    expect(closed.cards()).toEqual([]);
    const otherOwner = fixture({ owner: false });
    otherOwner.windowValues.set("appearance.universalPins", false);
    expect((await otherOwner.set("appearance.universalPins", true)).status).toBe(403);
    expect(otherOwner.windowWrites).toEqual([]);

    fx.windowValues.set("appearance.universalPins", false);
    const approved = fx.set("appearance.universalPins", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    const fourth = fx.cards()[3]!.card;
    expect(fx.answer(String(fourth.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.windowWrites).toEqual([]);
    fx.answer(String(fourth.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.windowWrites).toEqual([{ id: "appearance.universalPins", value: true }]);
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(fourth.requestId) })).toMatchObject({ state: "invalid" });

    const back = fx.set("appearance.universalPins", false);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(5));
    expect(fx.cards()[4]!.card.appSettingRequest.after).toContain("normal sidebar placement");
    fx.answer(String(fx.cards()[4]!.card.requestId), "deny");
    expect((await back).status).toBe(409);
    expect(fx.windowWrites).toEqual([{ id: "appearance.universalPins", value: true }]);
  });

  it("changes only the device follow-up default after owner approval for a live window", async () => {
    const fx = fixture();
    fx.windowValues.set("general.followUp", "steer");
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "follow up" }, fx.turn)).body.text));
    expect(found).toEqual(expect.arrayContaining([expect.objectContaining({ id: "general.followUp", tier: "confirm", value: expect.stringContaining("saved steer") })]));
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "general.followUp" }, fx.turn)).body.text));
    expect(got).toMatchObject({ allowed: "steer or queue", help: expect.stringContaining("cannot be steered always queues"), value: expect.stringContaining("on this device") });
    expect((await fx.set("general.followUp", "restart")).status).toBe(400);
    expect((await fx.set("general.followUp", "steer")).body.error).toContain("already steer");
    expect(fx.windowWrites).toEqual([]);

    const cancelled = fx.set("general.followUp", "queue");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: expect.stringContaining("queue typed follow-ups") } });
    expect(first.appSettingRequest.after).toContain("cannot be steered always queue");
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.windowWrites).toEqual([]);

    const stale = fx.set("general.followUp", "queue");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.windowValues.set("general.followUp", "queue");
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("already queue");
    expect(fx.windowWrites).toEqual([]);

    fx.windowValues.set("general.followUp", "steer");
    const disconnected = fx.set("general.followUp", "queue");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    fx.windowValues.delete("general.followUp");
    fx.answer(String(fx.cards()[2]!.card.requestId), "allow");
    expect((await disconnected).body.error).toContain("Open MausBot");
    expect(fx.windowWrites).toEqual([]);

    const closed = fixture({ window: false });
    expect((await closed.set("general.followUp", "queue")).status).toBe(409);
    expect(closed.cards()).toEqual([]);
    const otherOwner = fixture({ owner: false });
    otherOwner.windowValues.set("general.followUp", "steer");
    expect((await otherOwner.set("general.followUp", "queue")).status).toBe(403);
    expect(otherOwner.windowWrites).toEqual([]);

    fx.windowValues.set("general.followUp", "steer");
    const approved = fx.set("general.followUp", "queue");
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    const fourth = fx.cards()[3]!.card;
    expect(fx.answer(String(fourth.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.windowWrites).toEqual([]);
    fx.answer(String(fourth.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.windowWrites).toEqual([{ id: "general.followUp", value: "queue" }]);
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(fourth.requestId) })).toMatchObject({ state: "invalid" });
  });

  it("shows only the place's helper after owner Change and rejects a stale or ambiguous target", async () => {
    const fx = fixture();
    fx.bots[0]!.defaultBot = { person: "other@example.test" };
    fx.bots[1]!.defaultBot = {};
    fx.bots[1]!.sidebarHidden = true;
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "show helper" }, fx.turn)).body.text));
    expect(found.map((entry: { id: string }) => entry.id)).toContain("sidebar.showHelper");
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "sidebar.showHelper" }, fx.turn)).body.text));
    expect(got).toMatchObject({ tier: "confirm", value: "hidden" });

    const cancelled = fx.set("sidebar.showHelper", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: expect.stringContaining("Clive") } });
    expect(fx.helperCalls).toEqual([]);
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.bots[1]!.sidebarHidden).toBe(true);

    const stale = fx.set("sidebar.showHelper", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.bots[0]!.name = "Clive";
    fx.bots[1]!.defaultBot = { person: "other@example.test" };
    fx.bots[0]!.defaultBot = {};
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("changed while the card was waiting");
    expect(fx.helperCalls).toEqual([]);

    fx.bots[1]!.defaultBot = {};
    expect((await fx.set("sidebar.showHelper", true)).status).toBe(409);
    expect(fx.helperCalls).toEqual([]);
    fx.bots[0]!.defaultBot = { person: "other@example.test" };

    const approved = fx.set("sidebar.showHelper", true);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    const third = fx.cards()[2]!.card;
    expect(fx.answer(String(third.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.helperCalls).toEqual([]);
    fx.answer(String(third.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.helperCalls).toEqual([{ botId: "clive", shown: true }]);
    expect(fx.bots[1]!.sidebarHidden).toBe(false);
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(third.requestId) })).toMatchObject({ state: "invalid" });
  });

  it("archives and restores only the approved live bot, retaining chats and refusing unsafe targets", async () => {
    const fx = fixture();
    const value = { botId: "clive", archived: true };
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "archive bot" }, fx.turn)).body.text));
    expect(found.map((entry: { id: string }) => entry.id)).toContain("bots.archived");
    expect((await fx.set("bots.archived", { ...value, archived: "true" })).status).toBe(400);
    expect((await fx.set("bots.archived", { botId: "missing", archived: true })).status).toBe(409);
    fx.bots[1]!.defaultBot = {};
    expect((await fx.set("bots.archived", value)).body.error).toContain("sidebar.showHelper");
    fx.bots[1]!.defaultBot = undefined;
    fx.bots[0]!.hidden = true;
    expect((await fx.set("bots.archived", value)).body.error).toContain("last active bot");
    fx.bots[0]!.hidden = false;
    fx.bots[1]!.movedTo = { team: { id: "t", name: "Team" }, state: "moved", at: 1 };
    expect((await fx.set("bots.archived", value)).body.error).toContain("moved to another computer");
    fx.bots[1]!.movedTo = undefined;
    expect(fx.archiveCalls).toEqual([]);

    const cancelled = fx.set("bots.archived", value);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: expect.stringContaining("clive") } });
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.archiveCalls).toEqual([]);

    const stale = fx.set("bots.archived", value);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.bots[1]!.chiefOfStaff = true;
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("changed while the card was waiting");
    expect(fx.archiveCalls).toEqual([]);

    const approved = fx.set("bots.archived", value);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    const third = fx.cards()[2]!.card;
    expect(third.appSettingRequest.after).toContain("ending its Chief of Staff role");
    expect(fx.answer(String(third.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.archiveCalls).toEqual([]);
    fx.answer(String(third.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.archiveCalls).toEqual([{ botId: "clive", archived: true, demoteChief: true }]);
    expect(fx.bots[1]).toMatchObject({ hidden: true, chiefOfStaff: false });
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(third.requestId) })).toMatchObject({ state: "invalid" });
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "bots.archived" }, fx.turn)).body.text));
    expect(got).toMatchObject({ tier: "confirm", value: 'clive: "Clive"' });

    const restored = fx.set("bots.archived", { botId: "clive", archived: false });
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(4));
    fx.answer(String(fx.cards()[3]!.card.requestId), "allow");
    expect((await restored).status).toBe(200);
    expect(fx.archiveCalls[1]).toEqual({ botId: "clive", archived: false, demoteChief: false });
    expect(fx.bots[1]).toMatchObject({ hidden: false, chiefOfStaff: false });
  });

  it("changes one bot colour only after owner Change and refuses stale or invalid requests", async () => {
    const fx = fixture();
    const value = { botId: "clive", color: "teal" };
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "bots.color" }, fx.turn)).body.text));
    expect(got).toMatchObject({ tier: "confirm", value: expect.stringContaining("clive: \"Clive\" (#00f)") });
    expect((await fx.set("bots.color", { botId: "clive", color: "#123456" })).status).toBe(400);
    expect((await fx.set("bots.color", { botId: "missing", color: "teal" })).status).toBe(409);
    expect(fx.cards()).toEqual([]);

    const cancelled = fx.set("bots.color", JSON.stringify(value));
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: 'Change "Clive" from #00f to teal' } });
    expect(fx.colorCalls).toEqual([]);
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);

    const stale = fx.set("bots.color", value);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.bots[1]!.color = "purple";
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("changed while the card was waiting");
    expect(fx.colorCalls).toEqual([]);

    const approved = fx.set("bots.color", value);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    const third = fx.cards()[2]!.card;
    expect(fx.answer(String(third.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.colorCalls).toEqual([]);
    fx.answer(String(third.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.colorCalls).toEqual([{ botId: "clive", color: "teal" }]);
    expect(fx.bots[1]!.color).toBe("teal");
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(third.requestId) })).toMatchObject({ state: "invalid" });
  });

  it("renames only after owner Change and refuses Cancel, stale cards and invalid names", async () => {
    const fx = fixture();
    const value = { botId: "clive", name: "   River   " };
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "bots.name" }, fx.turn)).body.text));
    expect(got).toMatchObject({ tier: "confirm", value: expect.stringContaining("clive: \"Clive\"") });
    for (const name of ["", "two\nlines", "x".repeat(101)]) {
      expect((await fx.set("bots.name", { botId: "clive", name })).status).toBe(400);
    }
    expect((await fx.set("bots.name", { botId: "missing", name: "River" })).status).toBe(409);
    expect(fx.cards()).toEqual([]);
    expect(fx.renameCalls).toEqual([]);

    const cancelled = fx.set("bots.name", JSON.stringify(value));
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(1));
    const first = fx.cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { tier: "confirm", after: 'Rename "Clive" to "River"' } });
    expect(fx.renameCalls).toEqual([]);
    fx.answer(String(first.requestId), "deny");
    expect((await cancelled).status).toBe(409);
    expect(fx.bots[1]!.name).toBe("Clive");

    const stale = fx.set("bots.name", value);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(2));
    fx.bots[1]!.name = "Changed elsewhere";
    fx.answer(String(fx.cards()[1]!.card.requestId), "allow");
    expect((await stale).body.error).toContain("changed while the card was waiting");
    expect(fx.renameCalls).toEqual([]);

    const approved = fx.set("bots.name", value);
    await vi.waitFor(() => expect(fx.cards()).toHaveLength(3));
    const third = fx.cards()[2]!.card;
    expect(fx.answer(String(third.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.renameCalls).toEqual([]);
    fx.answer(String(third.requestId), "allow");
    expect((await approved).status).toBe(200);
    expect(fx.renameCalls).toEqual([{ botId: "clive", name: "River" }]);
    expect(fx.bots[1]!.name).toBe("River");
    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(third.requestId) })).toMatchObject({ state: "invalid" });
  });

  it("keeps a proposed proxy private until the owner approves, and leaves Cancel and unauthorized answers unchanged", async () => {
    const { host, set, cfg, cards, turn, saved, answer, dataDir, notified } = fixture();
    const proxy = "socks5://proxy.example:1080";
    for (const invalid of ["http://proxy.example:8080", "socks5://user:pass@proxy.example:1080"]) {
      const refused = await set("desktops.browserProxy", invalid);
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused)).not.toContain("proxy.example");
    }
    const cancelled = set("desktops.browserProxy", proxy);
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    const first = cards()[0]!.card;
    expect(first).toMatchObject({ options: ["Change", "Cancel"], appSettingRequest: { before: "", after: "set", tier: "confirm" } });
    expect(saved).toEqual([]);
    expect(answer(String(first.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(saved).toEqual([]);
    expect(answer(String(first.requestId), "deny").sent).toMatchObject({ status: 200, body: { outcome: "rejected" } });
    expect((await cancelled).body.error).toContain("cancelled");
    expect(cfg.browserEngine?.egress?.proxy).toBeUndefined();

    const pending = set("desktops.browserProxy", proxy);
    await vi.waitFor(() => expect(cards()).toHaveLength(2));
    const second = cards()[1]!.card;
    expect(saved).toEqual([]);
    expect(answer(String(second.requestId), "allow").sent).toMatchObject({ status: 200, body: { outcome: "allowed-once" } });
    const applied = await pending;
    expect(applied).toMatchObject({ status: 200, body: { text: "Changed Browser proxy from not set to set." } });
    expect(saved).toEqual([{ browserEngine: { egress: { proxy } } }]);
    expect(await host.undo({ threadId: turn.threadId, requestId: String(second.requestId) })).toMatchObject({ state: "invalid", error: "This change can't be undone here." });
    const read = await host.handle({ action: "get", id: "desktops.browserProxy" }, turn);
    const found = await host.handle({ action: "find", query: "browser proxy" }, turn);
    expect(JSON.parse(String(read.body.text))).toMatchObject({ value: "set", tier: "confirm" });
    await flushDecisionLog(dataDir);
    expect(JSON.stringify({ first, second, notified, reply: applied.body, read: read.body, found: found.body, decisions: readDecisions(dataDir, 10) })).not.toContain("proxy.example");
  });

  it("waits for owner approval before replacing or clearing an existing proxy", async () => {
    const { set, cfg, cards, answer, saved } = fixture();
    const old = "socks5://old.example:1080";
    const next = "socks5://new.example:1080";
    cfg.browserEngine = { egress: { proxy: old } };
    const denied = set("desktops.browserProxy", next);
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    expect(cards()[0]!.card.appSettingRequest).toMatchObject({ before: "set", after: "set", tier: "confirm" });
    expect(cfg.browserEngine.egress?.proxy).toBe(old);
    answer(String(cards()[0]!.card.requestId), "deny");
    expect((await denied).status).toBe(409);
    expect(cfg.browserEngine.egress?.proxy).toBe(old);
    expect(saved).toEqual([]);

    const replaced = set("desktops.browserProxy", next);
    await vi.waitFor(() => expect(cards()).toHaveLength(2));
    expect(cfg.browserEngine.egress?.proxy).toBe(old);
    answer(String(cards()[1]!.card.requestId), "allow");
    expect((await replaced).status).toBe(200);
    expect(cfg.browserEngine.egress?.proxy).toBe(next);

    const cleared = set("desktops.browserProxy", "");
    await vi.waitFor(() => expect(cards()).toHaveLength(3));
    expect(cards()[2]!.card.appSettingRequest).toMatchObject({ before: "set", after: "", tier: "confirm" });
    expect(cfg.browserEngine.egress?.proxy).toBe(next);
    answer(String(cards()[2]!.card.requestId), "allow");
    expect((await cleared).body.text).toBe("Changed Browser proxy from set to not set.");
    expect(cfg.browserEngine.egress?.proxy).toBe("");
    expect(saved).toEqual([{ browserEngine: { egress: { proxy: next } } }, { browserEngine: { egress: { proxy: "" } } }]);
    expect(JSON.stringify(cards())).not.toContain(".example");
  });

  it("sends only the selected provider field when effective config has external credentials", async () => {
    const { cfg, entries, saved } = fixture();
    for (const section of ["anthropic", "xai", "groq", "meta", "openaiCompat", "tts"] as const) {
      Object.assign(cfg, { [section]: { key: `fixture-${section}-key` } });
    }
    for (const [id, value, patch] of [
      ["providers.anthropic.url", "https://anthropic.example", { anthropic: { url: "https://anthropic.example" } }],
      ["providers.xai.url", "https://xai.example", { xai: { url: "https://xai.example" } }],
      ["providers.groq.url", "https://groq.example", { groq: { url: "https://groq.example" } }],
      ["providers.meta.url", "https://meta.example", { meta: { url: "https://meta.example" } }],
      ["providers.openaiCompat.url", "https://compat.example", { openaiCompat: { url: "https://compat.example" } }],
      ["providers.openaiCompat.model", "fixture-model", { openaiCompat: { model: "fixture-model" } }],
      ["voice.baseUrl", "https://voice.example", { tts: { baseUrl: "https://voice.example" } }],
    ] as const) {
      const entry = entries.find((candidate) => candidate.id === id);
      if (!entry || entry.tier !== "confirm") throw new Error(`missing ${id}`);
      const written = await entry.write(value);
      if (id.startsWith("providers.") && id.endsWith(".url")) {
        expect(written, id).toContain("only by the person");
      } else {
        expect(written, id).toBeNull();
        expect(saved.at(-1), id).toEqual(patch);
      }
    }
  });
  it("always shows a Change/Cancel card, applies on an owner's Allow, and refuses a second open card", async () => {
    const { set, cards, answer, saved, dataDir } = fixture();
    const pending = set("providers.anthropic.url", "https://proxy.example/v1");
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    const card = cards()[0]!.card;
    expect(card).toMatchObject({ title: "Change Anthropic address?", options: ["Change", "Cancel"], fixedOptions: true, appSettingRequest: { tier: "confirm", before: "https://api.anthropic.com", after: "https://proxy.example/v1" } });
    expect(saved).toEqual([]);
    const second = await set("providers.xai.url", "https://other.example");
    expect(second.status).toBe(409);
    expect(second.body.error).toContain("already waiting");
    const shell = answer(String(card.requestId), "allow", false);
    expect(shell.sent).toMatchObject({ status: 403 });
    expect(saved).toEqual([]);
    const owner = answer(String(card.requestId), "allow");
    expect(owner.sent).toMatchObject({ status: 200, body: { ok: true, outcome: "allowed-once" } });
    const result = await pending;
    expect(result.status).toBe(200);
    expect(result.body.text).toContain("Changed Anthropic address from https://api.anthropic.com to https://proxy.example/v1");
    expect(saved).toEqual([{ anthropic: { url: "https://proxy.example/v1" } }]);
    expect(cards()[0]!.card.answered).toBe("allow");
    await flushDecisionLog(dataDir);
    expect(readDecisions(dataDir, 10).map((row) => row.decision)).toEqual(["card-shown", "user-approved"]);
  });

  it("Cancel refuses with a line telling the bot not to retry, and the user sees the failure of a refused write", async () => {
    const { set, cards, answer, saved } = fixture();
    const pending = set("providers.anthropic.url", "https://proxy.example/v1");
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    expect(answer(String(cards()[0]!.card.requestId), "deny").sent).toMatchObject({ status: 200, body: { outcome: "rejected" } });
    const result = await pending;
    expect(result.status).toBe(409);
    expect(result.body.error).toContain("cancelled");
    expect(result.body.error).toContain("Do not retry");
    expect(saved).toEqual([]);
    const refused = set("providers.anthropic.url", "https://refused.example");
    await vi.waitFor(() => expect(cards()).toHaveLength(2));
    answer(String(cards()[1]!.card.requestId), "allow");
    expect((await refused).body.error).toContain("the provider refused it");
  });

  it("one approved Change stays single while its write is pending, even if the turn stops", async () => {
    const { set, cards, answer, saved, entries } = fixture();
    const entry = entries.find((candidate) => candidate.id === "providers.anthropic.url");
    if (!entry || entry.tier !== "confirm") throw new Error("missing provider setting");
    const write = entry.write;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    entry.write = async (value) => { await gate; return write(value); };
    const stop = new AbortController();
    const pending = set("providers.anthropic.url", "https://proxy.example/v1", "gen-1", stop.signal);
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    const requestId = String(cards()[0]!.card.requestId);
    expect(answer(requestId, "allow").sent).toMatchObject({ status: 200, body: { outcome: "allowed-once" } });
    expect(answer(requestId, "allow").sent).toMatchObject({ status: 200, body: { alreadySettled: true } });
    stop.abort();
    release();
    expect((await pending).status).toBe(200);
    expect(saved).toEqual([{ anthropic: { url: "https://proxy.example/v1" } }]);
  });

  it("times out, patches the card as unavailable, and refuses the write", async () => {
    vi.useFakeTimers();
    const { set, cards, saved } = fixture();
    const pending = set("providers.anthropic.url", "https://proxy.example/v1");
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await pending;
    expect(result.status).toBe(409);
    expect(result.body.error).toContain("Nobody answered");
    expect(cards()[0]!.card).toMatchObject({ answered: "unavailable", dismissed: true });
    expect(saved).toEqual([]);
  });
});

describe("a stopped turn", () => {
  it("closes the waiting card at once as unavailable, tells the bot nothing changed, and a later tap changes nothing", async () => {
    const { set, cards, answer, saved, turn } = fixture();
    const stop = new AbortController();
    const pending = set("providers.anthropic.url", "https://proxy.example/v1", turn.generation, stop.signal);
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    stop.abort();
    const result = await pending;
    expect(result).toMatchObject({ status: 409, body: { error: expect.stringMatching(/^This turn was stopped, so the "Anthropic address" card was closed and nothing changed\./) } });
    expect(cards()[0]!.card).toMatchObject({ answered: "unavailable", dismissed: true });
    expect(answer(String(cards()[0]!.card.requestId), "allow").sent).toMatchObject({ status: 200, body: { outcome: "unavailable" } });
    expect(saved).toEqual([]);
    expect((await set("providers.anthropic.url", "https://proxy.example/v1", turn.generation, stop.signal)).status).toBe(409);
    expect(cards()).toHaveLength(1);
  });
});

describe("AI engines", () => {
  const pendingEngine = async (fx: ReturnType<typeof fixture>, change: unknown, ended?: AbortSignal) => {
    const pending = fx.set("engines", JSON.stringify(change), fx.turn.generation, ended);
    await vi.waitFor(() => expect(fx.cards().filter((message) => !message.card.answered)).toHaveLength(1));
    return { pending, card: fx.cards().at(-1)!.card };
  };

  it("finds and lists engine ids without saved keys", async () => {
    const { host, turn } = fixture();
    const found = JSON.parse(String((await host.handle({ action: "find", query: "add ollama engine" }, turn)).body.text));
    expect(found[0].id).toBe("engines");
    const got = JSON.parse(String((await host.handle({ action: "get", id: "engines" }, turn)).body.text));
    expect(got).toMatchObject({ tier: "confirm", value: "claude: Claude (removed only in Settings); openai-compat-gw: Gateway at https://gw.example/v1" });
    expect(JSON.stringify({ found, got })).not.toContain(GATEWAY_KEY);
  });

  it("refuses inline secrets and missing saved keys before a card or write", async () => {
    const fx = fixture();
    for (const field of ["key", "apiKey", "token"]) {
      const result = await fx.set("engines", JSON.stringify({ kind: "openai-compat", name: "Proxy", url: "https://proxy.example/v1", [field]: OPENAI_KEY }));
      expect(result.status).toBe(400);
      expect(result.body.error).toContain("Never put a key or token in the value");
    }
    const missing = await fx.set("engines", JSON.stringify({ kind: "openai-compat", name: "Proxy", url: "https://proxy.example/v1", keyFrom: "mistralApiKey" }));
    expect(missing).toMatchObject({ status: 409, body: { error: expect.stringContaining("not saved yet") } });
    expect(fx.cards()).toEqual([]);
    expect(fx.engineCalls).toEqual([]);
  });

  it("adds only after owner Change, resolves keyFrom at approval, and keeps the key out of visible records", async () => {
    const fx = fixture();
    const { pending, card } = await pendingEngine(fx, { kind: "openai-compat", name: "Proxy", url: "https://proxy.example/v1", keyFrom: "openaiApiKey" });
    expect(card).toMatchObject({ title: "Change AI engines?", subtitle: expect.stringContaining("saved OpenAI API key"), options: ["Change", "Cancel"],
      appSettingRequest: { settingId: "engines", tier: "confirm" } });
    expect(card.appSettingRequest).not.toHaveProperty("before");
    expect(fx.answer(String(card.requestId), "allow", false).sent).toMatchObject({ status: 403 });
    expect(fx.engineCalls).toEqual([]);
    fx.cfg.openai!.key = "sk-rotated-fixture";
    fx.answer(String(card.requestId), "allow");
    expect((await pending).body.text).toMatch(/^Done: Add the engine "Proxy"/);
    expect(fx.engineCalls).toEqual([{ add: "openai-compat", body: { displayName: "Proxy", url: "https://proxy.example/v1", key: "sk-rotated-fixture" } }]);
    await expect(fx.host.undo({ threadId: fx.turn.threadId, requestId: String(card.requestId) })).resolves.toMatchObject({ state: "invalid" });
    await flushDecisionLog(fx.dataDir);
    expect(JSON.stringify([card, fx.messages, readDecisions(fx.dataDir, 20)])).not.toContain(OPENAI_KEY);
    expect(JSON.stringify([card, fx.messages, readDecisions(fx.dataDir, 20)])).not.toContain("sk-rotated-fixture");
  });

  it("refuses removal of built-in, unknown and chosen engines, and rechecks a changed target after the card", async () => {
    const fx = fixture({ chosen: ["openai-compat-gw"] });
    expect((await fx.set("engines", JSON.stringify({ kind: "remove", instanceId: "unknown" }))).body.error).toContain("No engine has the id");
    expect((await fx.set("engines", JSON.stringify({ kind: "remove", instanceId: "claude" }))).body.error).toContain("removed only by the user");
    expect((await fx.set("engines", JSON.stringify({ kind: "remove", instanceId: "openai-compat-gw" }))).body.error).toContain("use Gateway");
    expect(fx.cards()).toEqual([]);
    fx.chosen.clear();
    const cancelled = await pendingEngine(fx, { kind: "remove", instanceId: "openai-compat-gw" });
    fx.answer(String(cancelled.card.requestId), "deny");
    expect((await cancelled.pending).status).toBe(409);
    expect(fx.engineCalls).toEqual([]);
    const changed = await pendingEngine(fx, { kind: "remove", instanceId: "openai-compat-gw" });
    fx.cfg.instances!["openai-compat-gw"]!.config = { key: GATEWAY_KEY, url: "https://changed.example/v1" };
    fx.answer(String(changed.card.requestId), "allow");
    expect((await changed.pending).body.error).toContain("changed while the card was waiting");
    expect(fx.engineCalls).toEqual([]);
  });

  it("keeps non-owner and guest turns away from engine details and writes", async () => {
    for (const options of [{ owner: false }, { guest: true }]) {
      const fx = fixture(options);
      expect((await fx.host.handle({ action: "get", id: "engines" }, fx.turn)).status).toBe(403);
      expect((await fx.set("engines", JSON.stringify({ kind: "ollama", url: "http://127.0.0.1:11434" }))).status).toBe(403);
      expect(fx.cards()).toEqual([]);
      expect(fx.engineCalls).toEqual([]);
    }
  });

  it("keeps a write's outcome after Stop lands during an approved route call", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fx = fixture({ engineGate: gate });
    const stop = new AbortController();
    const { pending, card } = await pendingEngine(fx, { kind: "ollama", url: "http://127.0.0.1:11434" }, stop.signal);
    fx.answer(String(card.requestId), "allow");
    expect(fx.engineCalls).toHaveLength(1);
    stop.abort();
    release();
    expect(await pending).toMatchObject({ status: 200, body: { text: expect.stringMatching(/^Done: Add the engine "Ollama"/) } });
  });
});

describe("secret tier", () => {
  it("never takes a value, posts the secret card instead, and shows keys only as set or not set", async () => {
    const { host, set, credentialCards, messages, turn, dataDir } = fixture();
    const withValue = await set("keys.openaiApiKey", OPENAI_KEY);
    expect(withValue.status).toBe(400);
    expect(credentialCards).toEqual([]);
    const carded = await set("keys.openaiApiKey");
    expect(carded.status).toBe(200);
    expect(credentialCards).toEqual([{ credentialId: "openaiApiKey", reason: undefined }]);
    const got = await host.handle({ action: "get", id: "keys.openaiApiKey" }, turn);
    expect(JSON.parse(String(got.body.text))).toMatchObject({ tier: "secret", value: "set" });
    const found = await host.handle({ action: "find", query: "anthropic key" }, turn);
    expect(JSON.parse(String(found.body.text))).toContainEqual(expect.objectContaining({ id: "keys.anthropicApiKey", value: "not set" }));
    await flushDecisionLog(dataDir);
    const everything = JSON.stringify([withValue, carded, got, found, messages, readDecisions(dataDir, 10)]);
    expect(everything).not.toContain(OPENAI_KEY);
  });
});

describe("owner-only tier", () => {
  it("explains and refuses with where to change it, approval modes included", async () => {
    const { host, set, turn } = fixture();
    const got = await host.handle({ action: "get", id: "bots.approvalModes" }, turn);
    expect(JSON.parse(String(got.body.text))).toMatchObject({ tier: "owner-only", value: "Kiwi: full; Clive: ask", change: "only the owner, in a bot's Settings" });
    const refused = await set("bots.approvalModes", { kiwi: "full" });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toContain("a bot's Settings");
    expect((await set("remote.access", "tunnel")).status).toBe(403);
  });

  it("allows theme actions in shared contexts when themes.person identifies the requester while keeping regular settings gated", async () => {
    const fx = fixture({ owner: false });
    let automatedTurn = false;
    const themeStore = createThemeStore({ dataDir: fx.dataDir });
    const sharedThemes = createThemeTool({
      store: themeStore,
      changed: () => {},
      person: () => "p_member1234567890123456",
      sources: () => ({ roots: [], attachmentsDir: join(fx.dataDir, "attachments"), attachments: [] }),
    });
    const sharedHost = createAppSettings({
      store: fx.store as never,
      dataDir: fx.dataDir,
      entries: fx.entries,
      activeGroupTurnForBot: () => null,
      notify: () => {},
      turnOwner: () => null,
      guestDriven: () => false,
      automated: () => automatedTurn,
      requestCredential: async () => ({ status: 500, body: {} }),
      connectorThread: () => null,
      language: () => undefined,
      themes: sharedThemes,
    });
    expect((await sharedHost.handle({ action: "find", query: "name" }, fx.turn)).status).toBe(403);
    expect((await sharedHost.handle({ action: "theme" }, fx.turn)).status).toBe(200);
    expect((await sharedHost.handle({ action: "set_theme", id: "midnight" }, fx.turn)).status).toBe(200);
    const cardId = String(fx.messages.filter((m) => m.card?.appSettingRequest?.settingId === "appearance.theme").at(-1)!.card.requestId);
    expect(sharedHost.undoPerson(cardId)).toBe("p_member1234567890123456");
    automatedTurn = true;
    expect((await sharedHost.handle({ action: "set_theme", id: "dawn" }, fx.turn)).status).toBe(403);
  });

  it("applies bots.skills across more than WRITE_BUDGET bots via botIds as one write and restores each bot on Undo", async () => {
    const fx = fixture();
    fx.bots[0]!.assignedSkills = ["brief"];
    fx.bots[1]!.assignedSkills = ["notes", "ops"];
    for (let i = 3; i <= 12; i += 1) {
      fx.bots.push({
        id: `bot-${i}`, name: `Bot ${i}`, color: "green", threadId: `t-${i}`, approvalMode: "ask",
        modelSelection: { instanceId: "claude", model: "sonnet" },
        ...(i % 2 === 0 ? { assignedSkills: [`skill-${i}`] } : {}),
      } as unknown as BotRecord);
    }

    const result = await fx.set("bots.skills", JSON.stringify({ botIds: "all", skills: ["core"] }));
    expect(result.status).toBe(200);
    expect(result.body.text).toContain("Give 12 bots the library skills core");
    expect(fx.routeCalls).toHaveLength(12);
    expect(fx.cards()).toHaveLength(1);
    expect(fx.cards()[0]!.card).toMatchObject({
      autoApplied: true, answered: "allow", options: [], subtitle: "Give 12 bots the library skills core",
      appSettingRequest: { settingId: "bots.skills", tier: "safe", after: "Give 12 bots the library skills core" },
    });
    expect(fx.bots.every((bot) => JSON.stringify(bot.assignedSkills) === JSON.stringify(["core"]))).toBe(true);

    for (let i = 1; i < WRITE_BUDGET; i += 1) {
      expect((await fx.set("rooms.turnTimeoutMinutes", 10 + i)).status).toBe(200);
    }
    expect((await fx.set("rooms.turnTimeoutMinutes", 55)).status).toBe(429);

    expect(await fx.host.undo({ threadId: fx.turn.threadId, requestId: String(fx.cards()[0]!.card.requestId) })).toEqual({ claimed: true, state: "undone" });
    expect(fx.bots[0]!.assignedSkills).toEqual(["brief"]);
    expect(fx.bots[1]!.assignedSkills).toEqual(["notes", "ops"]);
    expect(fx.bots[2]!.assignedSkills).toEqual([]);
    expect(fx.bots[3]!.assignedSkills).toEqual(["skill-4"]);
  });

  it("applies per-bot tailored bots.skills assignments in one write, detects stale Undo, and retries partial Undo", async () => {
    let refuseClive = false;
    const fx = fixture({
      callRefusalFor: (_route, _method, path) => (refuseClive && path === "/api/bots/clive/skills-library" ? "not in the library: missing" : null),
    });
    fx.bots[0]!.assignedSkills = ["brief", "old"];
    fx.bots[1]!.assignedSkills = ["notes", "legacy"];
    fx.bots.push({ id: "plum", name: "Plum", color: "coral", threadId: "t-plum", approvalMode: "ask", modelSelection: { instanceId: "claude", model: "sonnet" }, assignedSkills: ["qa"] } as unknown as BotRecord);

    const set = await fx.set("bots.skills", JSON.stringify({
      assignments: [
        { botId: "kiwi", skills: ["brief"] },
        { botId: "clive", skills: [] },
        { botId: "plum", skills: ["qa", "release"] },
      ],
    }));
    expect(set.status).toBe(200);
    expect(fx.cards()).toHaveLength(1);
    expect(fx.cards()[0]!.card.subtitle).toBe("Update library skills for 3 bots (Kiwi, Clive, Plum)");
    expect(fx.bots.map((bot) => bot.assignedSkills)).toEqual([["brief"], [], ["qa", "release"]]);

    // External edit to one targeted bot makes Undo stale instead of clobbering it.
    fx.bots[2]!.assignedSkills = ["qa"];
    expect(await fx.undo()).toMatchObject({ claimed: true, state: "invalid", error: UNDO_STALE, stale: true });
    fx.bots[2]!.assignedSkills = ["qa", "release"];

    // Partial failure during Undo reverts the others and keeps only the failed bot queued for retry.
    refuseClive = true;
    expect(await fx.undo()).toEqual({ claimed: true, state: "invalid", error: "not in the library: missing", status: 409 });
    expect(fx.bots.map((bot) => bot.assignedSkills)).toEqual([["brief", "old"], [], ["qa"]]);

    refuseClive = false;
    const callsBeforeRetry = fx.routeCalls.length;
    expect(await fx.undo()).toEqual({ claimed: true, state: "undone" });
    expect(fx.bots.map((bot) => bot.assignedSkills)).toEqual([["brief", "old"], ["notes", "legacy"], ["qa"]]);
    expect(fx.routeCalls.slice(callsBeforeRetry)).toEqual([
      { route: "skills", method: "PUT", path: "/api/bots/clive/skills-library", body: { skills: ["notes", "legacy"] } },
    ]);
  });

  it("validates bots.skills batch payloads, skips per-bot route refusals, and releases budget when all refuse", async () => {
    const fx = fixture();
    for (const payload of [
      { botId: "kiwi", botIds: ["clive"], skills: [] },
      { botIds: [], skills: [] },
      { assignments: [] },
      { assignments: [{ botId: "kiwi", skills: ["a"] }, { botId: "kiwi", skills: ["b"] }] },
      { botIds: ["kiwi"], assignments: [{ botId: "kiwi", skills: [] }] },
      { botIds: "all", skills: [], apiKey: OPENAI_KEY },
      { assignments: [{ botId: "kiwi", skills: [], apiKey: OPENAI_KEY }] },
    ]) {
      expect((await fx.set("bots.skills", JSON.stringify(payload))).status, JSON.stringify(payload)).toBe(400);
    }

    expect(await fx.set("bots.skills", JSON.stringify({ botIds: ["kiwi", "ghost"], skills: [] }))).toMatchObject({
      status: 409, body: { error: "No bot has the id ghost. Use list_bots for the ids." },
    });
    expect(await fx.set("bots.skills", JSON.stringify({ assignments: [{ botId: "ghost", skills: [] }] }))).toMatchObject({
      status: 409, body: { error: "No bot has the id ghost. Use list_bots for the ids." },
    });
    expect(fx.cards()).toEqual([]);
    expect(fx.routeCalls).toEqual([]);

    const partial = fixture({ callRefusalFor: (_r, _m, path) => (path === "/api/bots/clive/skills-library" ? "skills library is not enabled" : null) });
    const res = await partial.set("bots.skills", JSON.stringify({ botIds: ["kiwi", "clive"], skills: [] }));
    expect(res.status).toBe(200);
    expect(res.body.text).toContain("Done: Take every library skill from Kiwi.");
    expect(res.body.text).toContain("Skipped 1 bot: Clive (skills library is not enabled).");
    expect(partial.cards()[0]!.card.subtitle).toBe("Take every library skill from Kiwi");
    expect(await partial.undo()).toEqual({ claimed: true, state: "undone" });
    expect(partial.routeCalls).toEqual([
      { route: "skills", method: "PUT", path: "/api/bots/kiwi/skills-library", body: { skills: [] } },
      { route: "skills", method: "PUT", path: "/api/bots/kiwi/skills-library", body: { skills: [] } },
    ]);

    const allFail = fixture({ callRefusalFor: () => "skills library is not enabled" });
    for (let i = 0; i < WRITE_BUDGET + 2; i += 1) {
      expect((await allFail.set("bots.skills", JSON.stringify({ botIds: "all", skills: [] }))).status).toBe(409);
    }
    for (let i = 0; i < WRITE_BUDGET; i += 1) {
      expect((await allFail.set("rooms.turnTimeoutMinutes", 10 + i)).status).toBe(200);
    }
    expect((await allFail.set("rooms.turnTimeoutMinutes", 99)).status).toBe(429);
  });

  it("restores library skill opt-outs and Chief overrides on both batch and single-bot bots.skills Undo", async () => {
    const fx = fixture();
    fx.bots[1]!.assignedSkills = ["notes"];
    fx.skillOptOuts.set("kiwi", new Set(["shared-rule"]));
    fx.skillChiefChoices.set("clive", new Map<string, ChiefChoice>([["notes", "off"], ["shared-rule", "on"]]));

    // Batch write clears Kiwi's opt-out and ends Clive's string Chief overrides.
    const batch = await fx.set("bots.skills", JSON.stringify({ botIds: "all", skills: ["shared-rule"] }));
    expect(batch.status).toBe(200);
    expect([...(fx.skillOptOuts.get("kiwi") ?? [])]).toEqual([]);
    expect(Object.fromEntries(fx.skillChiefChoices.get("clive") ?? [])).toEqual({});

    // External opt-out edit makes Undo stale.
    fx.skillOptOuts.set("kiwi", new Set(["external-opt-out"]));
    expect(await fx.undo()).toMatchObject({ claimed: true, state: "invalid", error: UNDO_STALE, stale: true });
    fx.skillOptOuts.set("kiwi", new Set());

    // Batch Undo restores assignedSkills, opt-outs, and Chief overrides.
    expect(await fx.undo()).toEqual({ claimed: true, state: "undone" });
    expect(fx.bots[0]!.assignedSkills).toEqual([]);
    expect(fx.bots[1]!.assignedSkills).toEqual(["notes"]);
    expect([...(fx.skillOptOuts.get("kiwi") ?? [])]).toEqual(["shared-rule"]);
    expect(Object.fromEntries(fx.skillChiefChoices.get("clive") ?? [])).toEqual({ notes: "off", "shared-rule": "on" });

    // Single-bot bots.skills Undo restores opt-outs and Chief overrides via the same path.
    const single = await fx.set("bots.skills", JSON.stringify({ botId: "kiwi", skills: ["shared-rule"] }));
    expect(single.status).toBe(200);
    expect([...(fx.skillOptOuts.get("kiwi") ?? [])]).toEqual([]);
    expect(await fx.undo()).toEqual({ claimed: true, state: "undone" });
    expect(fx.bots[0]!.assignedSkills).toEqual([]);
    expect([...(fx.skillOptOuts.get("kiwi") ?? [])]).toEqual(["shared-rule"]);
  });

  it("rolls back live bot assignments when a save throws mid-batch, or keeps diverged bots in Undo", async () => {
    let failCliveSave = true;
    let rollbackRefused = false;
    const fx = fixture({
      callRefusalFor: (_route, method, path, body) => {
        if (method === "PUT" && path === "/api/bots/clive/skills-library" && body && Array.isArray(body.skills)) {
          if (failCliveSave) {
            const clive = fx.bots.find((bot) => bot.id === "clive")!;
            if (!rollbackRefused || (body.skills as string[]).includes("triage")) {
              clive.assignedSkills = [...(body.skills as string[])];
              fx.skillOptOuts.get("clive")?.delete("triage");
            }
            return "EACCES: disk read-only";
          }
        }
        return null;
      },
    });
    fx.bots[1]!.assignedSkills = ["notes"];
    fx.skillOptOuts.set("clive", new Set(["triage"]));

    // Case 1: failed disk save mutated live memory and opt-outs; rollback restores them before skipping Clive.
    const res = await fx.set("bots.skills", JSON.stringify({ botIds: ["kiwi", "clive"], skills: ["triage"] }));
    expect(res.status).toBe(200);
    expect(res.body.text).toContain("Skipped 1 bot: Clive (EACCES: disk read-only).");
    expect(fx.bots[0]!.assignedSkills).toEqual(["triage"]);
    expect(fx.bots[1]!.assignedSkills).toEqual(["notes"]);
    expect([...(fx.skillOptOuts.get("clive") ?? [])]).toEqual(["triage"]);

    // Case 2: if rollback cannot revert live memory, the diverged bot remains in Undo so Undo reverts it once saves recover.
    rollbackRefused = true;
    const res2 = await fx.set("bots.skills", JSON.stringify({ botIds: ["kiwi", "clive"], skills: ["triage"] }));
    expect(res2.status).toBe(200);
    expect(fx.bots[1]!.assignedSkills).toEqual(["triage"]);

    failCliveSave = false;
    expect(await fx.undo()).toEqual({ claimed: true, state: "undone" });
    expect(fx.bots[1]!.assignedSkills).toEqual(["notes"]);
    expect([...(fx.skillOptOuts.get("clive") ?? [])]).toEqual(["triage"]);
  });
});

describe("the server's teammateSkills and maxTurnToolCalls", () => {
  it("the owner sets either at once with Undo, from Simple or Advanced alike", async () => {
    const { host, set, saved, cards, turn, cfg } = fixture();
    const got = JSON.parse(String((await host.handle({ action: "get", id: "bots.teammateSkills" }, turn)).body.text));
    expect(got).toMatchObject({ value: "apply", allowed: "apply, ask or off", where: expect.stringContaining("Settings → You and your bots → Limits") });
    const found = JSON.parse(String((await host.handle({ action: "find", query: "lead bot teammates' skills" }, turn)).body.text)) as Array<{ id: string }>;
    expect(found[0]!.id).toBe("bots.teammateSkills");

    expect((await set("bots.teammateSkills", "ask")).status).toBe(200);
    expect(saved).toEqual([{ teammateSkills: "ask" }]);
    expect(cards()[0]!.card).toMatchObject({ autoApplied: true, appSettingRequest: { settingId: "bots.teammateSkills" } });
    expect(await host.undo({ threadId: turn.threadId, requestId: String(cards()[0]!.card.requestId) })).toEqual({ claimed: true, state: "undone" });
    expect(saved.at(-1)).toEqual({ teammateSkills: "apply" });

    expect(JSON.parse(String((await host.handle({ action: "get", id: "bots.maxTurnToolCalls" }, turn)).body.text))).toMatchObject({ value: "200" });
    expect((await set("bots.maxTurnToolCalls", 60)).status).toBe(200);
    expect(saved.at(-1)).toEqual({ maxTurnToolCalls: 60 });
    expect(cfg.maxTurnToolCalls).toBe(60);
    expect(await host.undo({ threadId: turn.threadId, requestId: String(cards().at(-1)!.card.requestId) })).toEqual({ claimed: true, state: "undone" });
    expect(saved.at(-1)).toEqual({ maxTurnToolCalls: null });
  });

  it("refuses a turn that is not the owner's, and changes nothing", async () => {
    const { set, saved } = fixture({ owner: false, ownerRefusal: "not-owner" });
    for (const [id, value] of [["bots.teammateSkills", "off"], ["bots.maxTurnToolCalls", 60]] as const) {
      const refused = await set(id, value);
      expect(refused.status).toBe(403);
      expect(refused.body.error).toContain("owner's own conversation");
    }
    expect(saved).toEqual([]);
  });

  it("takes only apply, ask or off, and 10 to 1000 tool calls", async () => {
    const { set, saved } = fixture();
    for (const value of ["sometimes", "", true]) expect((await set("bots.teammateSkills", value)).status).toBe(400);
    for (const value of [5, 1001, 60.5, "lots"]) {
      const bad = await set("bots.maxTurnToolCalls", value);
      expect(bad.status).toBe(400);
      expect(bad.body.error).toContain("10 to 1000");
    }
    expect(saved).toEqual([]);
  });
});

describe("usageIndicator and composerOrder in Simple mode", () => {
  const simple = () => { const fx = fixture(); fx.windowValues.set("appearance.mode", "simple"); return fx; };

  it.each([
    ["appearance.usageIndicator", "ring", "ring"], ["appearance.composerOrder", JSON.stringify(["mic", "send"]), ["mic", "send"]],
  ])("changes %s in Simple too, since both modes draw it, without switching modes", async (id, value, stored) => {
    const fx = simple();
    expect((await fx.set(id, value)).status).toBe(200);
    expect(fx.windowValues.get(id)).toEqual(stored);
    expect(fx.windowValues.get("appearance.mode")).toBe("simple");
  });

  it("refuses a composer order that names a button twice or one that is not there", async () => {
    const fx = simple();
    for (const value of [JSON.stringify(["send", "send"]), JSON.stringify(["keyboard"])]) expect((await fx.set("appearance.composerOrder", value)).status).toBe(400);
    expect(fx.windowValues.has("appearance.composerOrder")).toBe(false);
  });
});

describe("Simple mode: a bot changes settings in the background and never switches the mode", () => {
  const simple = (legacy = false) => {
    const fx = fixture();
    if (legacy) fx.windowValues.set("appearance.advanced", false);
    else fx.windowValues.set("appearance.mode", "simple");
    return fx;
  };

  it("changes a setting only Advanced mode shows while the app stays on Simple or Raw", async () => {
    const fx = simple();
    const got = JSON.parse(String((await fx.host.handle({ action: "get", id: "threads.maxConcurrentPerBot" }, fx.turn)).body.text)) as { where: string; inSimple: string };
    expect(got).toMatchObject({ where: expect.stringMatching(/^Settings → You and your bots$/), inSimple: "set it as usual; never switch modes for it" });
    const storageGot = JSON.parse(String((await fx.host.handle({ action: "get", id: "threads.eventLogRetentionDays" }, fx.turn)).body.text)) as { where: string; inSimple: string };
    expect(storageGot).toMatchObject({ where: "Settings → Data", inSimple: "set it as usual; never switch modes for it" });
    const found = JSON.parse(String((await fx.host.handle({ action: "find", query: "parallel threads" }, fx.turn)).body.text)) as Array<{ id: string; inSimple?: string }>;
    expect(found.find((hit) => hit.id === "threads.maxConcurrentPerBot")?.inSimple).toBe("set it as usual; never switch modes for it");
    const personOnly = JSON.parse(String((await fx.host.handle({ action: "get", id: "remote.httpsAddress" }, fx.turn)).body.text)) as Record<string, unknown>;
    expect(personOnly).toMatchObject({ change: "only the person, in Settings → Phone & devices → How your phone reaches this computer → More ways in (shown in Advanced mode; the switch is at the bottom of Settings; only in the desktop app, on this computer's own page)" });
    expect(personOnly).not.toHaveProperty("inSimple");
    expect((await fx.set("threads.maxConcurrentPerBot", "5")).status).toBe(200);
    expect(fx.cfg.threads?.maxConcurrentPerBot).toBe(5);
    expect(fx.windowValues.get("appearance.mode")).toBe("simple");
    expect(fx.cards().map((card) => card.card.appSettingRequest.settingId)).toEqual(["threads.maxConcurrentPerBot"]);
  });

  it("tells a bot to change the mode only when the person asks for it by name, and still changes it then", async () => {
    const fx = simple();
    const gotMode = JSON.parse(String((await fx.host.handle({ action: "get", id: "appearance.mode" }, fx.turn)).body.text)) as { help: string };
    expect(gotMode.help).toContain("only when the person asks for Raw, Simple or Advanced mode by name, never to reach another setting");
    const gotLegacy = JSON.parse(String((await fx.host.handle({ action: "get", id: "appearance.advanced" }, fx.turn)).body.text)) as { help: string };
    expect(gotLegacy.help).toContain("only when the person asks for Simple or Advanced mode by name, never to reach another setting");
    expect((await fx.set("appearance.advanced", "true")).status).toBe(200);
    expect(fx.windowValues.get("appearance.mode")).toBe("advanced");
  });

  it.each([
    ["appearance.showThreads", "true"], ["appearance.toolsLayout", "toolbar"], ["appearance.pinnedCircles", "true"],
    ["appearance.pinnedPages", JSON.stringify([{ name: "Docs", url: "https://example.com" }])],
  ])("refuses %s in Simple or Raw mode, which does not show it, rather than claim a change nobody sees", async (id, value) => {
    for (const mode of ["simple", "raw"] as const) {
      const fx = fixture();
      fx.windowValues.set("appearance.mode", mode);
      fx.windowValues.set(id, id === "appearance.toolsLayout" ? "rows" : id === "appearance.pinnedPages" ? [] : false);
      const refused = await fx.set(id, value);
      expect(refused.status, `${id} in ${mode}`).toBe(409);
      expect(refused.body.error).toMatch(/shows only in Advanced mode and this app is on Simple, so nothing changed\. Don't switch modes for it.*the switch at the bottom of Settings, then ask again\.$/);
      expect(fx.windowValues.get("appearance.mode")).toBe(mode);
      expect(fx.cards()).toEqual([]);
    }
    const legacyFx = simple(true);
    legacyFx.windowValues.set(id, id === "appearance.toolsLayout" ? "rows" : id === "appearance.pinnedPages" ? [] : false);
    expect((await legacyFx.set(id, value)).status).toBe(409);
    legacyFx.windowValues.delete("appearance.advanced");
    legacyFx.windowValues.set("appearance.mode", "advanced");
    if (id === "appearance.pinnedPages") {
      expect((await legacyFx.set(id, value)).status).toBe(200);
    } else {
      const pending = legacyFx.set(id, value);
      await vi.waitFor(() => expect(legacyFx.cards()).toHaveLength(1));
      legacyFx.answer(String(legacyFx.cards()[0]!.card.requestId), "allow");
      expect((await pending).status).toBe(200);
    }
  });

  it("pins pages in Simple while the window frame's bar shows them", async () => {
    const fx = simple();
    fx.windowValues.set("appearance.windowFrame", true);
    expect((await fx.set("appearance.pinnedPages", JSON.stringify([{ name: "Docs", url: "https://example.com" }]))).status).toBe(200);
    expect(fx.windowValues.get("appearance.mode")).toBe("simple");
  });
});

describe("failed write budget refund and targeted Undo staleness/retry", () => {
  it("refunds the write reservation when a write refuses", async () => {
    const fx = fixture({ patchRefusal: () => "busy" });
    for (let i = 0; i < WRITE_BUDGET + 2; i += 1) {
      expect((await fx.set("bots.settings", JSON.stringify({ botId: "kiwi", title: "Lead" }))).status).toBe(409);
    }
    for (let i = 0; i < WRITE_BUDGET; i += 1) {
      expect((await fx.set("rooms.turnTimeoutMinutes", 10 + i)).status).toBe(200);
    }
    expect((await fx.set("rooms.turnTimeoutMinutes", 99)).status).toBe(429);
  });

  it("checks targeted fields in bots.settings Undo and refreshes the Undo baseline after a failed restore", async () => {
    let kiwiBusy = false;
    const fx = fixture({ patchRefusal: () => (kiwiBusy ? "Kiwi is busy" : null) });
    fx.bots[0]!.title = "Old Title";
    expect((await fx.set("bots.settings", JSON.stringify({ botId: "kiwi", title: "New Title" }))).status).toBe(200);
    // Unrelated field changes do not make the targeted-field Undo stale.
    fx.bots[0]!.color = "teal";

    kiwiBusy = true;
    expect(await fx.undo()).toEqual({ claimed: true, state: "invalid", error: "Kiwi is busy", status: 409 });

    // An independent edit to the targeted field triggers UNDO_STALE even after the failed retry.
    kiwiBusy = false;
    fx.bots[0]!.title = "External Title";
    expect(await fx.undo()).toMatchObject({ claimed: true, state: "invalid", error: UNDO_STALE, stale: true });

    // Restoring the targeted field back to the post-failure applied value allows Undo to succeed cleanly.
    fx.bots[0]!.title = "New Title";
    expect(await fx.undo()).toEqual({ claimed: true, state: "undone" });
    expect(fx.bots[0]!.title).toBe("Old Title");
    expect(fx.botPatches).toEqual([
      { botId: "kiwi", body: { title: "New Title" } },
      { botId: "kiwi", body: { title: "Old Title" } },
    ]);
  });
});
