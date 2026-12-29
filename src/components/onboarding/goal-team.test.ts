import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { goals, goalTeam } from "@/lib/goal-roles";
import type { Action, Bot, Group, InstanceInfo } from "@/state/store";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  randomUuid: vi.fn<() => string>(),
}));

vi.mock("@/state/store", () => ({
  api: mocks.api,
}));

vi.mock("@/lib/random-uuid", () => ({
  randomUuid: mocks.randomUuid,
}));

import { newTeamAttempt, startGoal } from "./goal-team";

function makeInstance(overrides: Partial<InstanceInfo> = {}): InstanceInfo {
  return {
    instanceId: "inst-1",
    displayName: "Fixture AI",
    driverKind: "codex",
    state: "available",
    authenticated: true,
    models: {
      default: "gpt-5",
      options: [{ id: "gpt-5", label: "GPT-5" }],
    },
    ...overrides,
  } as InstanceInfo;
}

function makeBot(id: string, instanceId = "inst-1", model = "gpt-5"): Bot {
  return {
    id,
    name: `Bot-${id}`,
    modelSelection: { instanceId, model },
  } as Bot;
}

function makeGroup(id: string, memberIds: string[], dm = false): Group {
  return {
    id,
    name: "Team room",
    threadId: `thread-${id}`,
    memberIds,
    dm,
  } as Group;
}

beforeEach(() => {
  mocks.api.mockReset();
  mocks.randomUuid.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("goalTeam and newTeamAttempt", () => {
  it("returns distinct two-member teams with localized roles for every supported goal", () => {
    for (const goal of goals) {
      const pair = goalTeam(goal);
      expect(pair).toHaveLength(2);
      expect(pair[0]!.name).not.toBe(pair[1]!.name);
      expect(pair[0]!.role.trim().length).toBeGreaterThan(0);
      expect(pair[1]!.role.trim().length).toBeGreaterThan(0);
    }
  });

  it("allocates two bot ids, a sendId, unattempted state, and empty paused set", () => {
    mocks.randomUuid
      .mockReturnValueOnce("bot-a")
      .mockReturnValueOnce("bot-b")
      .mockReturnValueOnce("send-1");

    const attempt = newTeamAttempt();
    expect(attempt.ids).toEqual(["bot-a", "bot-b"]);
    expect(attempt.sendId).toBe("send-1");
    expect(attempt.attempted).toBe(false);
    expect(attempt.paused.size).toBe(0);
  });
});

describe("startGoal", () => {
  it("rejects immediately without API calls when the instance exposes no non-blank model", async () => {
    mocks.randomUuid.mockReturnValueOnce("b1").mockReturnValueOnce("b2").mockReturnValueOnce("s1");
    const attempt = newTeamAttempt();
    const dispatch = vi.fn<(action: Action) => void>();
    const noModelInstance = makeInstance({
      models: { default: "   ", options: [{ id: "  ", label: "Blank" }] },
    });

    await expect(startGoal("app", noModelInstance, attempt, dispatch)).rejects.toThrow();
    expect(mocks.api).not.toHaveBeenCalled();
    expect(attempt.attempted).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("falls back to first non-empty option model, creates both bots and group, dispatches updates, and sends kickoff message", async () => {
    mocks.randomUuid.mockReturnValueOnce("b1").mockReturnValueOnce("b2").mockReturnValueOnce("send-kickoff");
    const attempt = newTeamAttempt();
    const dispatch = vi.fn<(action: Action) => void>();
    const instance = makeInstance({
      models: { default: " ", options: [{ id: "", label: "Empty" }, { id: "claude-4", label: "Claude 4" }] },
    });
    const bot1 = makeBot("b1", "inst-1", "claude-4");
    const bot2 = makeBot("b2", "inst-1", "claude-4");
    const group = makeGroup("g1", ["b1", "b2"]);

    mocks.api.mockImplementation(async (path: string, init?: { body?: string }) => {
      if (path === "/api/bots") {
        const body = JSON.parse(init!.body!);
        return { bot: body.id === "b1" ? bot1 : bot2 };
      }
      if (path === "/api/groups") return { group };
      if (path === "/api/groups/g1/messages") return { ok: true };
      throw new Error(`Unexpected API call: ${path}`);
    });

    const created = await startGoal("business", instance, attempt, dispatch);
    expect(created).toEqual(group);
    expect(attempt.attempted).toBe(true);

    const botPosts = mocks.api.mock.calls.filter(([path]) => path === "/api/bots");
    expect(botPosts).toHaveLength(2);
    expect(JSON.parse(botPosts[0]![1].body)).toMatchObject({
      id: "b1",
      name: "Pip",
      useDefaults: false,
      requireAvailableModel: true,
      modelSelection: { instanceId: "inst-1", model: "claude-4" },
    });
    expect(JSON.parse(botPosts[1]![1].body)).toMatchObject({
      id: "b2",
      name: "Scout",
      modelSelection: { instanceId: "inst-1", model: "claude-4" },
    });

    const msgCall = mocks.api.mock.calls.find(([path]) => path === "/api/groups/g1/messages");
    expect(msgCall).toBeDefined();
    expect(JSON.parse(msgCall![1].body)).toMatchObject({
      threadId: "thread-g1",
      sendId: "send-kickoff",
      mode: "chat",
      mentions: ["b1", "b2"],
    });

    expect(dispatch).toHaveBeenCalledWith({ type: "botAdded", bot: bot1, preserveSelection: true });
    expect(dispatch).toHaveBeenCalledWith({ type: "botAdded", bot: bot2, preserveSelection: true });
    expect(dispatch).toHaveBeenCalledWith({ type: "groupPatched", group });
  });

  it("reconciles by reserved IDs on retry, skips already-created bots, reuses matching non-DM room, and preserves sendId", async () => {
    mocks.randomUuid.mockReturnValueOnce("b1").mockReturnValueOnce("b2").mockReturnValueOnce("send-retry");
    const attempt = newTeamAttempt();
    attempt.attempted = true;
    const dispatch = vi.fn<(action: Action) => void>();
    const existingBot1 = makeBot("b1");
    const createdBot2 = makeBot("b2");
    const dmWithSameMembers = makeGroup("dm-1", ["b1", "b2"], true);
    const room = makeGroup("room-1", ["b2", "b1"], false);

    mocks.api.mockImplementation(async (path: string) => {
      if (path === "/api/bots?messages=0") return { bots: [existingBot1], groups: [dmWithSameMembers, room] };
      if (path === "/api/config") return { pausedBots: [], heldBots: [] };
      if (path === "/api/bots") return { bot: createdBot2 };
      if (path === "/api/groups/room-1/messages") return { ok: true };
      throw new Error(`Unexpected API call: ${path}`);
    });

    const result = await startGoal("life", makeInstance(), attempt, dispatch);
    expect(result).toEqual(room);

    const botPosts = mocks.api.mock.calls.filter(([path]) => path === "/api/bots");
    expect(botPosts).toHaveLength(1);
    expect(JSON.parse(botPosts[0]![1].body).id).toBe("b2");
    expect(mocks.api.mock.calls.some(([path]) => path === "/api/groups")).toBe(false);
    expect(dispatch).toHaveBeenCalledWith({ type: "botAdded", bot: createdBot2, preserveSelection: true });
    expect(dispatch).toHaveBeenCalledWith({ type: "groupPatched", group: room });
  });

  it("records paused bots on initial create and blocks retry when a reserved bot is paused, held, or bound to another model", async () => {
    mocks.randomUuid.mockReturnValueOnce("b1").mockReturnValueOnce("b2").mockReturnValueOnce("send-p");
    const attempt = newTeamAttempt();
    const dispatch = vi.fn<(action: Action) => void>();
    const bot1 = makeBot("b1");
    const bot2 = makeBot("b2");

    mocks.api.mockImplementation(async (path: string, init?: { body?: string }) => {
      if (path === "/api/bots") {
        const body = JSON.parse(init!.body!);
        return body.id === "b1" ? { bot: bot1, paused: true } : { bot: bot2 };
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    await expect(startGoal("money", makeInstance(), attempt, dispatch)).rejects.toThrow();
    expect(attempt.paused.has("b1")).toBe(true);
    expect(mocks.api.mock.calls.some(([path]) => path === "/api/groups")).toBe(false);

    mocks.api.mockReset();
    mocks.api.mockImplementation(async (path: string) => {
      if (path === "/api/bots?messages=0") return { bots: [bot1, bot2], groups: [] };
      if (path === "/api/config") return { heldBots: ["b2"] };
      throw new Error(`Unexpected API call: ${path}`);
    });
    await expect(startGoal("money", makeInstance(), attempt, dispatch)).rejects.toThrow();
    expect(mocks.api.mock.calls.some(([path]) => path === "/api/bots")).toBe(false);

    mocks.api.mockReset();
    attempt.paused.clear();
    mocks.api.mockImplementation(async (path: string) => {
      if (path === "/api/bots?messages=0") {
        return { bots: [makeBot("b1", "other-instance", "gpt-5")], groups: [] };
      }
      if (path === "/api/config") return { pausedBots: [], heldBots: [] };
      throw new Error(`Unexpected API call: ${path}`);
    });
    await expect(startGoal("money", makeInstance(), attempt, dispatch)).rejects.toThrow();
    expect(mocks.api.mock.calls.some(([path]) => path === "/api/bots")).toBe(false);
  });
});
