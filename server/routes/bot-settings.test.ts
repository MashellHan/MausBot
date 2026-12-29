import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CommandAllowlistResponse } from "../../shared/command-allowlist.ts";
import type { WireBot } from "../../shared/wire.ts";
import { MAX_ALWAYS_ALLOW } from "../always-allow.ts";
import * as attachments from "../attachments.ts";
import * as avatarImage from "../avatar-image.ts";
import { DATA_DIR, type AppConfig } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import * as profileVersions from "../profile-versions.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store, type BotRecord, type GroupRecord } from "../store.ts";
import * as threadPresence from "../thread-presence.ts";
import { createBotSettingsRoutes, type BotSettingsRouteDeps } from "./bot-settings.ts";
import * as notifications from "./notifications.ts";
import { PASS, type RouteContext } from "./table.ts";

vi.mock("../avatar-image.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../avatar-image.ts")>();
  return { ...actual, generateAvatarImage: vi.fn() };
});

vi.mock("../attachments.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../attachments.ts")>();
  return { ...actual, saveImage: vi.fn(), deleteAttachment: vi.fn() };
});

vi.mock("../profile-versions.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../profile-versions.ts")>();
  return { ...actual, recordProfileChange: vi.fn() };
});

vi.mock("../thread-presence.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../thread-presence.ts")>();
  return { ...actual, sawThread: vi.fn() };
});

vi.mock("./notifications.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./notifications.ts")>();
  return { ...actual, readThreadNotifications: vi.fn(), readThreadsNotifications: vi.fn() };
});

const generateAvatarMock = vi.mocked(avatarImage.generateAvatarImage);
const saveImageMock = vi.mocked(attachments.saveImage);
const deleteAttachmentMock = vi.mocked(attachments.deleteAttachment);
const recordProfileChangeMock = vi.mocked(profileVersions.recordProfileChange);
const sawThreadMock = vi.mocked(threadPresence.sawThread);
const readThreadsNotificationsMock = vi.mocked(notifications.readThreadsNotifications);

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const gpt: ModelSelection = { instanceId: "codex", model: "gpt-6" };

const ownerAuth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
const clientSessionAuth = {
  kind: "session",
  via: "bearer",
  scopes: ["client"],
  session: { id: "sess-1", label: "Phone", scopes: ["client"] },
} as unknown as RequestAuth;

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  vi.clearAllMocks();
  generateAvatarMock.mockResolvedValue({ bytes: Buffer.from("png-bytes"), mime: "image/png" });
  saveImageMock.mockReturnValue({
    path: "/tmp/avatars/avatar-1.png",
    mime: "image/png",
    bytes: 9,
  });
});

interface FixtureOptions {
  deps?: Partial<BotSettingsRouteDeps>;
  instances?: Record<string, { driverKind: string }>;
}

function fixture(options: FixtureOptions = {}) {
  const store = new Store(() => sonnet);
  const bot = store.createBot({ name: "Scout", title: "Researcher", description: "Finds answers" });
  const broadcasts: Array<Record<string, unknown>> = [];
  const botChanges: Array<{ bot: BotRecord; threadIds: readonly string[] }> = [];
  const addedRules: Array<{ botId: string; candidate: unknown }> = [];
  const removedRules: Array<{ botId: string; ruleId: string }> = [];
  const directTurnBots = new Map<string, BotRecord>();
  const instances = options.instances ?? { claude: { driverKind: "claude-code" }, custom: { driverKind: "plain-http" } };
  const resetTask = vi.fn(() => ({}));

  const deps: BotSettingsRouteDeps = {
    store,
    cfg: {} as AppConfig,
    registry: {
      get: (id: string) => instances[id] as ReturnType<BotSettingsRouteDeps["registry"]["get"]>,
    },
    commandAllowlist: {
      add: ((botId: string, candidate: unknown) => {
        addedRules.push({ botId, candidate });
        return { id: "rule-1", ...(candidate as object) };
      }) as BotSettingsRouteDeps["commandAllowlist"]["add"],
      remove: (botId: string, ruleId: string) => {
        removedRules.push({ botId, ruleId });
        return true;
      },
    },
    commandAllowlistDrivers: new Set(["claude-code"]),
    cloudHome: false,
    cloudOwnerProfileFields: ["name", "title", "description", "soul", "notifications"],
    hostedModels: { resetTask } as unknown as BotSettingsRouteDeps["hostedModels"],
    supportsApprovalMode: vi.fn(() => true) as unknown as BotSettingsRouteDeps["supportsApprovalMode"],
    directTurnBots,
    broadcast: (payload) => broadcasts.push(payload),
    botChanged: (changedBot, threadIds) => botChanges.push({ bot: changedBot, threadIds }),
    notificationListed: vi.fn(() => () => true),
    wireBot: (record: BotRecord) => record as unknown as WireBot,
    cloudOwnerSession: vi.fn(() => true),
    storedAvatarExists: vi.fn(() => true),
    requestedTaskBot: (botId: string, rawThreadId: unknown) => {
      const current = store.bot(botId);
      if (!current) throw Object.assign(new Error("no such bot"), { status: 404 });
      if (typeof rawThreadId === "string" && rawThreadId) {
        const task = store.taskByThread(botId, rawThreadId);
        if (!task) throw Object.assign(new Error("no such thread"), { status: 404 });
        return { ...current, threadId: task.threadId, modelSelection: task.modelSelection ?? current.modelSelection, alwaysAllow: task.alwaysAllow ?? current.alwaysAllow };
      }
      return { ...current };
    },
    threadBusy: vi.fn(() => false),
    activeGroupTurnForBot: vi.fn(() => null),
    checkedModelSelection: vi.fn((raw: unknown) => ({ ok: true as const, selection: raw as ModelSelection })),
    engineSwitchNeedsAsk: vi.fn(() => false),
    readCursor: vi.fn(() => ({})),
    canManageCommandAllowlist: vi.fn(() => true),
    commandAllowlistResponse: vi.fn(
      (record: BotRecord): CommandAllowlistResponse => ({
        botId: record.id,
        rules: [],
        supported: true,
      }) as unknown as CommandAllowlistResponse,
    ),
    cardAnswerRefusal: vi.fn(() => null),
    ...options.deps,
  };

  const handler = createBotSettingsRoutes(deps);

  const call = async (
    method: string,
    path: string,
    opts: { body?: unknown; auth?: RequestAuth; headers?: Record<string, string>; query?: string } = {},
  ) => {
    const sent: Array<{ status: number; body: any }> = [];
    const url = new URL(`http://localhost${path}${opts.query ? `?${opts.query}` : ""}`);
    const out = await handler({
      req: { headers: opts.headers ?? {} } as unknown as IncomingMessage,
      res: {} as ServerResponse,
      url,
      path,
      method,
      auth: opts.auth ?? ownerAuth,
      json: ((_res: ServerResponse, status: number, response: unknown) => {
        sent.push({ status, body: response });
      }) as RouteContext["json"],
      readBody: (async () => opts.body ?? {}) as RouteContext["readBody"],
    });
    return { out, sent, response: sent[0] };
  };

  return { store, bot, deps, broadcasts, botChanges, addedRules, removedRules, directTurnBots, resetTask, call };
}

describe("createBotSettingsRoutes", () => {
  it("returns PASS for unmatched paths or methods", async () => {
    const { bot, call } = fixture();
    expect((await call("GET", `/api/bots/${bot.id}/profile`)).out).toBe(PASS);
    expect((await call("POST", `/api/bots/${bot.id}/model`)).out).toBe(PASS);
    expect((await call("GET", "/api/unrelated")).out).toBe(PASS);
  });

  describe("POST /api/bots/:id/avatar/generate", () => {
    it("returns 404 for unknown bot and 400 when prompt exceeds 400 characters", async () => {
      const { bot, call } = fixture();
      const missing = await call("POST", "/api/bots/unknown-bot/avatar/generate", { body: { prompt: "fox" } });
      expect(missing.response).toEqual({ status: 404, body: { error: "no such bot" } });

      const tooLong = await call("POST", `/api/bots/${bot.id}/avatar/generate`, { body: { prompt: "a".repeat(401) } });
      expect(tooLong.response).toEqual({ status: 400, body: { error: "prompt must be at most 400 characters" } });
      expect(generateAvatarMock).not.toHaveBeenCalled();
    });

    it("generates and saves an avatar, defaults mascot crop to circle, and announces the bot change", async () => {
      const { store, bot, botChanges, call } = fixture();
      store.patchBot(bot.id, { avatarCrop: "mascot" });

      const res = await call("POST", `/api/bots/${bot.id}/avatar/generate`, { body: { prompt: "  wise owl  " } });
      expect(res.response?.status).toBe(201);
      expect(res.response?.body.avatarUrl).toBe("/api/attachments/avatar-1.png");
      expect(store.bot(bot.id)?.avatarUrl).toBe("/api/attachments/avatar-1.png");
      expect(store.bot(bot.id)?.avatarCrop).toBe("circle");
      expect(generateAvatarMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: bot.id }), "wise owl");
      expect(botChanges).toEqual([{ bot: store.bot(bot.id), threadIds: [] }]);
    });

    it("preserves non-mascot crop and returns 409 if avatar changed during async generation", async () => {
      const { store, bot, call } = fixture();
      store.patchBot(bot.id, { avatarCrop: "rounded" });
      const ok = await call("POST", `/api/bots/${bot.id}/avatar/generate`, { body: { prompt: "fox" } });
      expect(ok.response?.status).toBe(201);
      expect(store.bot(bot.id)?.avatarCrop).toBe("rounded");

      generateAvatarMock.mockImplementationOnce(async () => {
        store.patchBot(bot.id, { avatarUrl: "/api/files/concurrent.png" });
        return { bytes: Buffer.from("late"), mime: "image/png" };
      });
      const conflict = await call("POST", `/api/bots/${bot.id}/avatar/generate`, { body: { prompt: "fox" } });
      expect(conflict.response).toEqual({ status: 409, body: { error: "avatar changed while generation was in progress" } });
      expect(saveImageMock).toHaveBeenCalledTimes(1);
    });

    it("deletes saved attachment and returns 404 if bot disappears before patch completes", async () => {
      const { store, bot, call } = fixture();
      vi.spyOn(store, "patchBot").mockReturnValueOnce(null);
      const res = await call("POST", `/api/bots/${bot.id}/avatar/generate`, { body: { prompt: "owl" } });
      expect(res.response).toEqual({ status: 404, body: { error: "no such bot" } });
      expect(deleteAttachmentMock).toHaveBeenCalledWith("/tmp/avatars/avatar-1.png");
    });
  });

  describe("PATCH /api/bots/:id/profile", () => {
    it("rejects invalid patches, missing stored avatars, and unknown bots", async () => {
      const { bot, call } = fixture({ deps: { storedAvatarExists: vi.fn(() => false) } });

      const badPatch = await call("PATCH", `/api/bots/${bot.id}/profile`, { body: { name: "" } });
      expect(badPatch.response?.status).toBe(400);

      const badAvatar = await call("PATCH", `/api/bots/${bot.id}/profile`, {
        body: { avatarUrl: "/api/attachments/missing-1.png" },
      });
      expect(badAvatar.response).toEqual({ status: 400, body: { error: "avatarUrl must reference an existing stored image" } });

      const missing = await call("PATCH", "/api/bots/ghost/profile", { body: { name: "New Name" } });
      expect(missing.response).toEqual({ status: 404, body: { error: "no such bot" } });
    });

    it("enforces Cloud home owner/editor boundary on protected profile fields", async () => {
      const { store, bot, call } = fixture({
        deps: {
          cloudHome: true,
          cloudOwnerSession: vi.fn(() => false),
          levelOf: vi.fn(() => "chat"),
        },
      });

      const forbiddenName = await call("PATCH", `/api/bots/${bot.id}/profile`, {
        body: { name: "Renamed" },
        auth: clientSessionAuth,
      });
      expect(forbiddenName.response?.status).toBe(403);
      expect(store.bot(bot.id)?.name).toBe("Scout");

      const forbiddenNotifications = await call("PATCH", `/api/bots/${bot.id}/profile`, {
        body: { notifications: false },
        auth: clientSessionAuth,
      });
      expect(forbiddenNotifications.response?.status).toBe(403);

      // Sending unchanged protected field values is allowed (no change to protected fields).
      const unchanged = await call("PATCH", `/api/bots/${bot.id}/profile`, {
        body: { name: "Scout", avatarCrop: "rounded" },
        auth: clientSessionAuth,
      });
      expect(unchanged.response?.status).toBe(200);
      expect(store.bot(bot.id)?.avatarCrop).toBe("rounded");
    });

    it("allows Team Cloud editor role to update protected fields, records revision, and announces the bot change", async () => {
      const { store, bot, broadcasts, botChanges, call } = fixture({
        deps: {
          cloudHome: true,
          cloudOwnerSession: vi.fn(() => false),
          levelOf: vi.fn(() => "edit"),
        },
      });

      const res = await call("PATCH", `/api/bots/${bot.id}/profile`, {
        body: { name: "Scout Pro", title: "Lead Researcher" },
        auth: clientSessionAuth,
      });
      expect(res.response?.status).toBe(200);
      expect(store.bot(bot.id)?.name).toBe("Scout Pro");
      expect(recordProfileChangeMock).toHaveBeenCalledTimes(1);
      expect(botChanges).toEqual([{ bot: store.bot(bot.id), threadIds: [] }]);
      expect(broadcasts).toHaveLength(0);
    });
  });

  describe("PATCH /api/bots/:id/model", () => {
    it("rejects unsupported fields, unknown bots, and bots with pending approvalGrant", async () => {
      const { store, bot, call } = fixture();

      const extraField = await call("PATCH", `/api/bots/${bot.id}/model`, {
        body: { instanceId: "claude", model: "claude-sonnet-5", rogue: true },
      });
      expect(extraField.response).toEqual({ status: 400, body: { error: "unsupported model field: rogue" } });

      const missing = await call("PATCH", "/api/bots/missing/model", { body: gpt });
      expect(missing.response).toEqual({ status: 404, body: { error: "no such bot" } });

      store.patchBot(bot.id, { approvalGrant: { level: "custom", token: "t1" } as unknown as BotRecord["approvalGrant"] });
      const busyGrant = await call("PATCH", `/api/bots/${bot.id}/model`, { body: gpt });
      expect(busyGrant.response).toEqual({
        status: 409,
        body: { error: "wait for the approval-level change to finish before changing models" },
      });
    });

    it("rejects invalid selection, active group turn refusal, and elevated provider switch", async () => {
      const checkedModelSelection = vi.fn()
        .mockReturnValueOnce({ ok: false as const, status: 400, error: "model not available" })
        .mockReturnValueOnce({ ok: true as const, selection: gpt })
        .mockReturnValueOnce({ ok: false as const, status: 409, error: "busy in group" });
      const activeGroupTurnForBot = vi.fn(() => ({ group: { id: "g1" } as GroupRecord, threadId: "gt-1" }));
      const f1 = fixture({ deps: { checkedModelSelection, activeGroupTurnForBot } });

      const badSelect = await f1.call("PATCH", `/api/bots/${f1.bot.id}/model`, { body: gpt });
      expect(badSelect.response?.status).toBe(400);

      const groupConflict = await f1.call("PATCH", `/api/bots/${f1.bot.id}/model`, { body: gpt });
      expect(groupConflict.response?.status).toBe(409);

      const f2 = fixture({
        deps: {
          engineSwitchNeedsAsk: vi.fn(() => true),
        },
      });
      f2.store.patchBot(f2.bot.id, { approvalMode: "custom" });
      const elevated = await f2.call("PATCH", `/api/bots/${f2.bot.id}/model`, { body: gpt });
      expect(elevated.response).toEqual({
        status: 400,
        body: { error: "Changing providers with elevated permissions requires choosing Ask first" },
      });
    });

    it("updates bot model, clears task override, resets hosted task, and calls modelSwitched", async () => {
      const modelSwitched = vi.fn();
      const { store, bot, resetTask, call } = fixture({ deps: { modelSwitched } });

      const res = await call("PATCH", `/api/bots/${bot.id}/model`, { body: gpt });
      expect(res.response?.status).toBe(200);
      expect(store.bot(bot.id)?.modelSelection).toEqual(gpt);
      expect(resetTask).toHaveBeenCalledWith(sonnet, gpt);
      expect(modelSwitched).toHaveBeenCalledWith(bot.id, bot.threadId, sonnet, gpt, true);
    });
  });

  describe("POST /api/bots/:id/read", () => {
    it("marks thread read via patchTask without a redundant whole-bot broadcast, and supports personMarkThread", async () => {
      const threadRead = vi.fn();
      const { store, bot, broadcasts, call } = fixture({
        deps: {
          threadRead,
          readCursor: vi.fn(() => ({ lastReadMessageId: "msg-9" })),
        },
      });
      store.patchTask(bot.id, bot.threadId, { unread: true });
      const readThreads = vi.spyOn(store, "readThreads");

      const first = await call("POST", `/api/bots/${bot.id}/read`, { body: {} });
      expect(first.response?.status).toBe(200);
      expect(sawThreadMock).toHaveBeenCalledWith(bot.threadId);
      expect(threadRead).toHaveBeenCalledWith(ownerAuth, bot.threadId);
      expect(readThreadsNotificationsMock).toHaveBeenCalledTimes(1);
      expect(readThreads).toHaveBeenCalledTimes(1);
      expect(readThreads.mock.calls[0]?.[1]?.size).toBe(1);
      expect(store.taskByThread(bot.id, bot.threadId)?.unread).toBe(false);
      expect(store.taskByThread(bot.id, bot.threadId)?.lastReadMessageId).toBe("msg-9");
      // store.readThreads already emits the read thread's frame; route must not broadcast the whole bot again.
      expect(broadcasts).toHaveLength(0);

      // Calling again with no change passes an empty map and does not broadcast.
      const second = await call("POST", `/api/bots/${bot.id}/read`, { body: {} });
      expect(second.response?.status).toBe(200);
      expect(readThreads.mock.calls[1]?.[1]?.size).toBe(0);
      expect(broadcasts).toHaveLength(0);

      // Shared Team Cloud personReadThreads short-circuits global task read.
      const personReadThreads = vi.fn(() => []);
      const fTeam = fixture({ deps: { personReadThreads } });
      fTeam.store.patchTask(fTeam.bot.id, fTeam.bot.threadId, { unread: true });
      const teamRes = await fTeam.call("POST", `/api/bots/${fTeam.bot.id}/read`, { body: {} });
      expect(teamRes.response?.status).toBe(200);
      expect(personReadThreads).toHaveBeenCalledWith(ownerAuth, [fTeam.bot.threadId]);
      expect(fTeam.store.taskByThread(fTeam.bot.id, fTeam.bot.threadId)?.unread).toBe(true);
      expect(fTeam.broadcasts).toHaveLength(0);
    });

    it("throws 409 when a session client omits threadId for a multi-thread bot", async () => {
      const { store, bot, call } = fixture();
      store.createTask(bot.id, "Second thread");
      await expect(
        call("POST", `/api/bots/${bot.id}/read`, { body: {}, auth: clientSessionAuth }),
      ).rejects.toMatchObject({ status: 409 });
    });
  });

  describe("GET/POST/DELETE /api/bots/:id/command-allowlist", () => {
    it("enforces permission check, validates candidates and driver support, and handles CRUD + 405", async () => {
      const forbiddenFixture = fixture({ deps: { canManageCommandAllowlist: vi.fn(() => false) } });
      const denied = await forbiddenFixture.call("GET", `/api/bots/${forbiddenFixture.bot.id}/command-allowlist`);
      expect(denied.response).toEqual({
        status: 403,
        body: { error: "Only the owner or an admin can manage command permissions." },
      });

      const { bot, addedRules, removedRules, call } = fixture();

      const listed = await call("GET", `/api/bots/${bot.id}/command-allowlist`);
      expect(listed.response?.status).toBe(200);

      const badCandidate = await call("POST", `/api/bots/${bot.id}/command-allowlist`, {
        body: { command: "echo hi", cwd: "relative/path", providerInstanceId: "claude" },
      });
      expect(badCandidate.response?.status).toBe(400);

      const unsupportedDriver = await call("POST", `/api/bots/${bot.id}/command-allowlist`, {
        body: { command: "ls -la", cwd: "/tmp/work", providerInstanceId: "custom" },
      });
      expect(unsupportedDriver.response).toEqual({
        status: 400,
        body: { error: "This provider does not supply structured command approvals." },
      });

      const added = await call("POST", `/api/bots/${bot.id}/command-allowlist`, {
        body: { command: "ls -la", cwd: "/tmp/work", providerInstanceId: "claude" },
      });
      expect(added.response?.status).toBe(200);
      expect(addedRules).toEqual([
        { botId: bot.id, candidate: { command: "ls -la", cwd: "/tmp/work", providerInstanceId: "claude" } },
      ]);

      const deleted = await call("DELETE", `/api/bots/${bot.id}/command-allowlist/rule-1`);
      expect(deleted.response?.status).toBe(200);
      expect(removedRules).toEqual([{ botId: bot.id, ruleId: "rule-1" }]);

      const unsupportedMethodOp = await call("DELETE", `/api/bots/${bot.id}/command-allowlist`);
      expect(unsupportedMethodOp.response).toEqual({ status: 405, body: { error: "Unsupported command allowlist operation" } });
    });
  });

  describe("POST /api/bots/:id/always-allow", () => {
    it("validates allowKey, requires matching pending card, respects cardAnswerRefusal, and enforces capacity", async () => {
      const cardAnswerRefusal = vi.fn<BotSettingsRouteDeps["cardAnswerRefusal"]>(() => null);
      const { store, bot, directTurnBots, botChanges, call } = fixture({ deps: { cardAnswerRefusal } });

      const missingKey = await call("POST", `/api/bots/${bot.id}/always-allow`, { body: {} });
      expect(missingKey.response).toEqual({ status: 400, body: { error: "allowKey required" } });

      const noPending = await call("POST", `/api/bots/${bot.id}/always-allow`, { body: { allowKey: "tool:read" } });
      expect(noPending.response).toEqual({
        status: 409,
        body: { error: "that grant is not on a pending approval for this bot" },
      });

      store.appendMessage(bot.threadId, {
        role: "bot",
        kind: "options",
        text: "Approve tool?",
        card: {
          kind: "permission",
          requestId: "req-1",
          allowKey: "tool:read",
          answered: false,
        } as never,
      });

      cardAnswerRefusal.mockReturnValueOnce("only admins may approve");
      const refused = await call("POST", `/api/bots/${bot.id}/always-allow`, { body: { allowKey: "tool:read" } });
      expect(refused.response?.status).toBe(403);

      const liveBot = { ...store.bot(bot.id)!, alwaysAllow: [] as string[] };
      directTurnBots.set(bot.threadId, liveBot);
      const granted = await call("POST", `/api/bots/${bot.id}/always-allow`, { body: { allowKey: "tool:read" } });
      expect(granted.response?.status).toBe(200);
      expect(store.bot(bot.id)?.alwaysAllow).toContain("tool:read");
      expect(store.taskByThread(bot.id, bot.threadId)?.alwaysAllow).toContain("tool:read");
      expect(liveBot.alwaysAllow).toContain("tool:read");
      expect(botChanges).toEqual([{ bot: store.bot(bot.id), threadIds: [bot.threadId] }]);

      // Full allowlist rejects adding a new key with 400.
      const fullKeys = Array.from({ length: MAX_ALWAYS_ALLOW }, (_, i) => `tool:k${i}`);
      store.patchBot(bot.id, { alwaysAllow: fullKeys });
      store.appendMessage(bot.threadId, {
        role: "bot",
        kind: "options",
        text: "Approve another?",
        card: {
          kind: "permission",
          requestId: "req-2",
          allowKey: "tool:overflow",
          answered: false,
        } as never,
      });
      const overflow = await call("POST", `/api/bots/${bot.id}/always-allow`, { body: { allowKey: "tool:overflow" } });
      expect(overflow.response?.status).toBe(400);
    });

    it("remembers a live app approval after an older card for the same tool", async () => {
      const target = { id: "b", threadId: "t" };
      const allowKey = "app-tool:GOOGLEDRIVE_DOWNLOAD_FILE";
      const patchTask = vi.fn(() => ({}));
      const cardAnswerRefusal = vi.fn(() => null);
      const pending = new Set<string>(), botChanged = vi.fn();
      const handler = createBotSettingsRoutes({
        store: {
          bot: () => target,
          patchTask,
          messagesFor: () => ["old", "live"].map((requestId) => ({ card: { requestId, allowKey, outboundRequest: {} } })),
        },
        requestedTaskBot: () => target,
        directTurnBots: new Map(),
        pendingOutbound: () => [...pending],
        canManageCommandAllowlist: () => true,
        cardAnswerRefusal,
        broadcast: vi.fn(),
        botChanged,
        wireBot: () => target,
      } as unknown as BotSettingsRouteDeps);
      const save = () => handler({
        path: "/api/bots/b/always-allow",
        method: "POST",
        req: { headers: {} },
        res: {},
        auth: { kind: "loopback" },
        readBody: async () => ({ threadId: "t", allowKey }),
        json: (_res: unknown, status: number) => status,
      } as unknown as RouteContext);
      expect(await save()).toBe(409);
      expect(patchTask).not.toHaveBeenCalled();
      pending.add("live");
      expect(await save()).toBe(200);
      expect(cardAnswerRefusal).toHaveBeenCalledWith(expect.anything(), "t", "live", "allow");
      expect(patchTask).toHaveBeenCalledWith("b", "t", { alwaysAllow: [allowKey] }, { botAlwaysAllow: [allowKey] });
      expect(botChanged.mock.calls).toEqual([[target, ["t"]]]);
    });

    it("commits an app permission to the bot and thread together, or neither when saving fails", async () => {
      const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
      const store = new Store(selection);
      const bot = store.createBot({ name: "Sample" });
      const { id, threadId } = bot;
      const live = { ...bot };
      const tool = "GOOGLEDRIVE_DOWNLOAD_FILE";
      const allowKey = "app-tool:" + tool;
      const requestId = "pending-file";
      store.appendMessage(threadId, {
        role: "bot",
        kind: "options",
        card: {
          title: "Get a file?",
          subtitle: "Download",
          options: ["Allow", "Deny"],
          tool,
          allowKey,
          requestId,
          outboundRequest: { tool, app: "Google Drive", calls: [{ app: "Google Drive", label: "Download" }] },
        },
      });
      const handler = createBotSettingsRoutes({
        store,
        requestedTaskBot: () => store.projectBotForTask(id, threadId),
        directTurnBots: new Map([[threadId, live]]),
        pendingOutbound: () => [requestId],
        canManageCommandAllowlist: () => true,
        cardAnswerRefusal: () => null,
        broadcast: vi.fn(),
        botChanged: vi.fn(),
        wireBot: () => bot,
      } as unknown as BotSettingsRouteDeps);
      const save = () => handler({
        path: "/api/bots/" + id + "/always-allow",
        method: "POST",
        req: { headers: {} },
        res: {},
        auth: { kind: "loopback" },
        readBody: async () => ({ threadId, allowKey }),
        json: (_res: unknown, status: number) => status,
      } as unknown as RouteContext);
      const write = vi.spyOn(store as unknown as { saveBots(): void }, "saveBots")
        .mockImplementationOnce(() => { throw new Error("disk full"); });
      await expect(save()).rejects.toThrow();
      for (const source of [store, new Store(selection)]) {
        expect(source.bot(id)?.alwaysAllow ?? []).not.toContain(allowKey);
        expect(source.taskByThread(id, threadId)?.alwaysAllow ?? []).not.toContain(allowKey);
      }
      expect(live.alwaysAllow ?? []).not.toContain(allowKey);
      write.mockClear();
      expect(await save()).toBe(200);
      expect(write).toHaveBeenCalledTimes(1);
      const reloaded = new Store(selection);
      expect(reloaded.bot(id)?.alwaysAllow).toContain(allowKey);
      expect(reloaded.taskByThread(id, threadId)?.alwaysAllow).toContain(allowKey);
      expect(live.alwaysAllow).toContain(allowKey);
    });
  });
});
