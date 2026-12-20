import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ track: vi.fn(), openBot: vi.fn() }));
vi.mock("@/lib/analytics", () => ({ track: fixture.track }));
vi.mock("@/state/thread-navigation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/thread-navigation")>(), openBot: fixture.openBot,
}));

import type { Action, Bot } from "@/state/store";
import { setTeamChats } from "@/state/team-chats";
import { setTeamPeople, type TeamPeople } from "@/state/team-people";
import { setActivePeerId } from "./active-peer";
import { botLimitReason, closeBotLimit, createdPausedBot } from "./bot-limit";
import { startingTemplate, makeNewBot, setNewBotNameAsker, type BotDefaultsAnswer } from "./new-bot";

const ME = { email: "ada@acme.test", name: "Ada", role: "member", you: true as const };
const BOB = { email: "bob@acme.test", name: "Bob", role: "admin" };
const team: TeamPeople = { people: [ME, BOB], me: ME, admin: true, needsYou: [] };

function server(answer: Partial<BotDefaultsAnswer> = {}, fail?: { on: "POST" | "PATCH"; error: string }, paused = false) {
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  let bot: Bot | null = null;
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ method, path, body });
    if (path === "/api/bot-defaults") {
      return { defaults: { profile: {}, memory: {}, skills: [], routines: [] }, modelSelection: { instanceId: "claude", model: "sonnet" }, suggestedName: "Pixel", ...answer };
    }
    if (fail?.on === method) throw new Error(fail.error);
    if (path === "/api/bots" && method === "POST") {
      bot = { id: "created", threadId: "created-main", name: body.name, title: "", description: "", soul: "", color: "green", notifications: true,
        unread: false, messages: [], section: body.section, modelSelection: body.modelSelection ?? { instanceId: "", model: "" } } as Bot;
      return paused ? { bot, paused: true } : { bot };
    }
    if (path === "/api/bots/created" && method === "PATCH") { bot = { ...bot!, ...body }; return { bot }; }
    return {};
  });
  return { calls, request: request as never, created: () => calls.find((call) => call.method === "POST" && call.path === "/api/bots")?.body };
}

async function newBot(request: never, action: Partial<Extract<Action, { type: "newBot" }>> = {}, bots: Bot[] = []) {
  const dispatch = vi.fn<(action: Action) => void>();
  await makeNewBot({ type: "newBot", ...action }, bots, dispatch, false, request);
  return dispatch.mock.calls.map(([sent]) => sent);
}

beforeEach(() => { fixture.track.mockReset(); fixture.openBot.mockReset(); });
afterEach(() => { vi.unstubAllGlobals(); setTeamPeople(null); setTeamChats(null); closeBotLimit(); setNewBotNameAsker(null); setActivePeerId(null); });

describe("New bot", () => {
  it("leaves an older server's refusal of a sixth Starter bot to the popup: no error line beside it, and no onError", async () => {
    const onError = vi.fn();
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/bot-defaults") return { defaults: { profile: {}, memory: {}, skills: [], routines: [] }, modelSelection: { instanceId: "claude", model: "sonnet" }, suggestedName: "Pixel" };
      if (init?.method === "POST") throw Object.assign(new Error("You've reached the 5 bots Starter includes."), { body: { code: "bot_limit" } });
      return {};
    });
    expect(await newBot(request as never, { onError })).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
    expect(fixture.track).not.toHaveBeenCalled();
  });

  it("makes a Starter bot past the five awake, opens its chat, and offers to swap it in", async () => {
    const { request } = server({}, undefined, true);
    const sent = await newBot(request);
    expect(sent[0]).toMatchObject({ type: "botAdded", bot: { id: "created" } });
    expect([botLimitReason(), createdPausedBot()]).toEqual(["created", "created"]);
  });

  it("opens no popup for a bot made awake", async () => {
    await newBot(server().request);
    expect(botLimitReason()).toBeNull();
  });

  it("makes a User's own bot on a team with one bare request: no defaults read, no department, nobody named to look after it", async () => {
    setTeamPeople({ ...team, admin: false });
    const { calls, request } = server();
    const sent = await newBot(request, { section: "Sales" });
    expect(calls).toEqual([{ method: "POST", path: "/api/bots", body: {} }]);
    expect(sent[0]).toMatchObject({ type: "botAdded", bot: { id: "created" } });
  });

  it("makes a bot at once from the New bot defaults and opens its chat", async () => {
    const { calls, request, created } = server();
    const sent = await newBot(request);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["GET /api/bot-defaults", "POST /api/bots", "PATCH /api/bots/created"]);
    expect(created()).toMatchObject({ name: "Pixel", modelSelection: { instanceId: "claude", model: "sonnet" }, requireAvailableModel: true, useDefaults: false });
    expect(created()).not.toHaveProperty("reportsTo");
    expect(sent).toEqual([{ type: "botAdded", bot: expect.objectContaining({ id: "created", name: "Pixel" }), preserveSelection: false }]);
    expect(fixture.track.mock.calls).toEqual([["bot_created", { source: "blank" }]]);
  });

  it("on a team, asks for the bot's name before making anything, and makes nothing when the person backs out", async () => {
    setTeamPeople(team);
    const ask = vi.fn<() => Promise<string | null>>().mockResolvedValueOnce("Quotes").mockResolvedValueOnce(null);
    setNewBotNameAsker(ask);
    const named = server();
    const sent = await newBot(named.request);
    expect(named.created()).toMatchObject({ name: "Quotes" });
    expect(sent.slice(0, 2), "nothing is under way while the person types").toEqual([{ type: "botCreationPending", on: false }, { type: "botCreationPending", on: true }]);
    const cancelled = server();
    expect(await newBot(cancelled.request)).toEqual([{ type: "botCreationPending", on: false }]);
    expect(cancelled.calls).toEqual([]);
  });

  it("off a team, never asks: the bot is made at once with a suggested name", async () => {
    const ask = vi.fn(async () => "Quotes");
    setNewBotNameAsker(ask);
    const { request, created } = server();
    await newBot(request);
    expect(ask).not.toHaveBeenCalled();
    expect(created()).toMatchObject({ name: "Pixel" });
  });

  it("names the bot so it never repeats one already here", async () => {
    const taken = [{ name: "Helper" }, { name: "helper 2" }] as Bot[];
    const named = server({ defaults: { profile: { name: "Helper" }, memory: {}, skills: [], routines: [] } });
    await newBot(named.request, {}, taken);
    expect(named.created()).toMatchObject({ name: "Helper 3" });
  });

  it("with no AI set up, still makes the bot, without one, for the first AI connected later", async () => {
    const { calls, request, created } = server({ modelSelection: { instanceId: "", model: "" } });
    const sent = await newBot(request);
    expect(created()).not.toHaveProperty("modelSelection");
    expect(created()).not.toHaveProperty("requireAvailableModel");
    expect(calls.find((call) => call.method === "PATCH")!.body).not.toHaveProperty("modelSelection");
    expect(sent.map((action) => action.type)).toEqual(["botAdded"]);
  });

  it("on a team, makes it in this place, reporting to the department's person or else to its creator, in their own chat", async () => {
    setTeamPeople(team);
    setTeamChats({ teamId: "acme", member: true, opened: [] });
    const sales = [{ id: "closer", name: "Closer", section: "Sales", reportsTo: BOB.email }] as Bot[];
    const inSales = server();
    const sent = await newBot(inSales.request, { section: "Sales" }, sales);
    expect(inSales.created()).toMatchObject({ section: "Sales", reportsTo: BOB.email });
    expect(sent[0]).toMatchObject({ type: "botAdded", preserveSelection: false });
    expect(fixture.openBot).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ id: "created" }), false);
    const general = server();
    await newBot(general.request, {}, sales);
    expect(general.created()).toMatchObject({ reportsTo: ME.email });
  });

  it("keeps a department dialog where it is", async () => {
    setTeamChats({ teamId: "acme", member: true, opened: [] });
    const onCreated = vi.fn();
    const sent = await newBot(server().request, { section: "Sales", preserveSelection: true, onCreated });
    expect(sent).toEqual([expect.objectContaining({ type: "botAdded", preserveSelection: true })]);
    expect(fixture.openBot).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "created" }));
  });

  it.each(["POST", "PATCH"] as const)("a failure (%s) shows one plain error and leaves no bot behind", async (on) => {
    const { calls, request } = server({}, { on, error: "this workspace is limited to 200 bots" });
    const sent = await newBot(request);
    expect(sent).toEqual([{ type: "error", message: "Couldn't make a new bot: this workspace is limited to 200 bots" }]);
    if (on === "PATCH") expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/api/bots/created" });
    expect(fixture.track).not.toHaveBeenCalled();
    const onError = vi.fn();
    expect(await newBot(server({}, { on, error: "offline" }).request, { onError })).toEqual([]);
    expect(onError).toHaveBeenCalledWith("Couldn't make a new bot: offline");
  });

  it("starts a bot whose defaults say Auto on this computer on Ask, and says so", async () => {
    const { calls, request } = server({ defaults: { profile: { approvalMode: "auto", computer: "local" }, memory: {}, skills: [], routines: [] } });
    const sent = await newBot(request);
    expect(calls.find((call) => call.method === "PATCH")!.body).toMatchObject({ approvalMode: "ask" });
    expect(sent.at(-1)).toEqual({ type: "notice", notice: { kind: "note", botName: null,
      text: "Pixel will ask before acting. To let it act on this computer by itself, choose Approve for me in its settings." } });
  });

  it("from a paired device, sends one request and leaves the defaults to the host", async () => {
    vi.stubGlobal("window", { ogb: { remoteClient: { active: true } } });
    const { calls, request } = server();
    const sent = await newBot(request, { section: "Sales" });
    expect(calls).toEqual([{ method: "POST", path: "/api/bots", body: { section: "Sales" } }]);
    expect(sent.map((action) => action.type)).toEqual(["botAdded"]);
  });

  it("creates a bot on a remote peer via peer proxy, namespaces its store id, and opens it in-place", async () => {
    const calls: Array<{ method: string; path: string; local?: boolean; body: Record<string, unknown> }> = [];
    let createdBot: Bot | null = null;
    const request = vi.fn(async (path: string, init?: RequestInit & { local?: boolean }) => {
      const method = init?.method ?? "GET";
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ method, path, local: init?.local, body });
      if (path === "/api/peers/peer-mini2/proxy/api/bot-defaults") {
        return {
          defaults: { profile: {}, memory: {}, skills: [], routines: [] },
          modelSelection: { instanceId: "remote-claude", model: "sonnet-4" },
          suggestedName: "Atlas",
        };
      }
      if (path === "/api/peers/peer-mini2/proxy/api/bots" && method === "POST") {
        createdBot = {
          id: "bot-remote-1",
          threadId: "thread-remote-1",
          name: body.name,
          title: "",
          description: "",
          soul: "",
          color: "green",
          notifications: true,
          unread: false,
          messages: [],
          modelSelection: body.modelSelection ?? { instanceId: "", model: "" },
        } as Bot;
        return { bot: createdBot };
      }
      if (path === "/api/peers/peer-mini2/proxy/api/bots/bot-remote-1" && method === "PATCH") {
        createdBot = { ...createdBot!, ...body };
        return { bot: createdBot };
      }
      return {};
    });

    const existingBots = [
      { id: "local-atlas", name: "Atlas" },
      { id: "peer:peer-other:b1", peerId: "peer-other", peerBotId: "b1", name: "Nova" },
    ] as Bot[];
    const sent = await newBot(request as never, { peerId: "peer-mini2", peerName: "Mac Mini" }, existingBots);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/peers/peer-mini2/proxy/api/bot-defaults",
      "POST /api/peers/peer-mini2/proxy/api/bots",
      "PATCH /api/peers/peer-mini2/proxy/api/bots/bot-remote-1",
    ]);
    expect(calls.every((c) => c.local === true)).toBe(true);
    expect(calls[1]!.body).toMatchObject({ name: "Atlas", modelSelection: { instanceId: "remote-claude", model: "sonnet-4" } });
    expect(sent).toEqual([
      {
        type: "botAdded",
        preserveSelection: false,
        bot: expect.objectContaining({
          id: "peer:peer-mini2:bot-remote-1",
          peerId: "peer-mini2",
          peerBotId: "bot-remote-1",
          peerName: "Mac Mini",
          name: "Atlas",
        }),
      },
    ]);
  });

  it("keeps every local creation request bound to the local host even when a remote peer bot is currently selected", async () => {
    setActivePeerId("peer-mini2");
    const calls: Array<{ method: string; path: string; local?: boolean }> = [];
    let bot: Bot | null = null;
    const request = vi.fn(async (path: string, init?: RequestInit & { local?: boolean }) => {
      const method = init?.method ?? "GET";
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ method, path, local: init?.local });
      if (path === "/api/bot-defaults") {
        return {
          defaults: { profile: {}, memory: { "MEMORY.md": "hello" }, skills: [], routines: [] },
          modelSelection: { instanceId: "claude", model: "sonnet" },
          suggestedName: "LocalPixel",
        };
      }
      if (path === "/api/bots" && method === "POST") {
        bot = { id: "local-1", threadId: "t-local-1", name: body.name, messages: [] } as unknown as Bot;
        return { bot };
      }
      if (path === "/api/bots/local-1" && method === "PATCH") {
        bot = { ...bot!, ...body };
        return { bot };
      }
      return {};
    });

    const sent = await newBot(request as never);
    expect(calls).toEqual([
      { method: "GET", path: "/api/bot-defaults", local: true },
      { method: "POST", path: "/api/bots", local: true },
      { method: "PATCH", path: "/api/bots/local-1", local: true },
      { method: "PUT", path: "/api/bots/local-1/memory/file", local: true },
    ]);
    expect(sent[0]).toMatchObject({ type: "botAdded", bot: { id: "local-1", name: "LocalPixel" } });
  });
});

it("omits persistent only when seeding the defaults editor", () => {
  const model = { instanceId: "codex", model: "astra" };
  const answer: BotDefaultsAnswer = { defaults: { profile: {}, memory: {}, skills: [], routines: [] },
    modelSelection: { ...model, effort: "persistent" }, suggestedName: "Scout" };
  expect(startingTemplate(answer, false).profile.modelSelection).toEqual(model);
  expect(startingTemplate(answer, true).profile.modelSelection).toEqual({ ...model, effort: "persistent" });
});

it("restores Persistent on creation from the mirrored template without changing the editor", async () => {
  const model = { instanceId: "codex", model: "astra" };
  const answer: BotDefaultsAnswer = { defaults: { profile: { modelSelection: model }, memory: {}, skills: [], routines: [] },
    modelSelection: { ...model, effort: "persistent" }, suggestedName: "Scout" };
  const { request, created } = server(answer);
  await newBot(request);
  expect(created()).toMatchObject({ modelSelection: answer.modelSelection });
  expect(startingTemplate(answer, false).profile.modelSelection).toEqual(model);
  for (const override of [{ ...model, effort: "high" as const }, { ...model, variant: "fast" },
    { ...model, instanceId: "other" }, { ...model, model: "other" }]) {
    answer.defaults.profile.modelSelection = override;
    expect(startingTemplate(answer, true).profile.modelSelection).toEqual(override);
  }
});
