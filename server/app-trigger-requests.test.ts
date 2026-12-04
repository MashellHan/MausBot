import { describe, expect, it, vi } from "vitest";
import type { AppTrigger } from "../shared/app-triggers.ts";
import type { AppTriggerManager } from "./app-triggers.ts";
import {
  AppTriggerRequestService,
  appTriggerSentence,
  appWhenText,
  type AppTriggerRequestCard,
  type AppTriggerRequestStore,
} from "./app-trigger-requests.ts";
import { UNDO_STALE } from "./direct-apply.ts";

function makeTrigger(overrides: Partial<AppTrigger> = {}): AppTrigger {
  return {
    id: "trig-1",
    name: "VIP Inbox",
    prompt: "Summarize the message and draft a reply",
    botId: "bot-1",
    runOn: "maus",
    enabled: true,
    app: "gmail",
    appName: "Gmail",
    event: "GMAIL_NEW_GMAIL_MESSAGE",
    eventName: "New Gmail Message",
    delivery: "poll",
    accountId: "acct-1",
    accountLabel: "sales@acme.com",
    config: { query: "from:acme.com" },
    filter: { from: "acme.com", subject: "Invoice" },
    remote: { triggerId: "remote-1", state: "active" },
    received: 0,
    filtered: 0,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeHarness(initial: AppTrigger[] = []) {
  const byId = new Map<string, AppTrigger>(initial.map((t) => [t.id, structuredClone(t)]));
  const deleted = new Map<string, AppTrigger>();
  const messages = new Map<string, Array<{ id: string; card?: AppTriggerRequestCard }>>();
  let msgSeq = 0;
  let tick = 5000;

  const store: AppTriggerRequestStore = {
    messagesFor(threadId) {
      return messages.get(threadId) ?? [];
    },
    appendMessage(threadId, message) {
      const id = `msg-${++msgSeq}`;
      const list = messages.get(threadId) ?? [];
      list.push({ id, card: structuredClone(message.card) });
      messages.set(threadId, list);
      return { id };
    },
    patchMessage(threadId, messageId, patch) {
      const list = messages.get(threadId) ?? [];
      const row = list.find((m) => m.id === messageId);
      if (row) row.card = structuredClone(patch.card);
    },
  };

  const triggers = {
    get: vi.fn((id: string) => byId.get(id)),
    create: vi.fn(async (input: Record<string, unknown>) => {
      const created = makeTrigger({
        id: "trig-new",
        name: String(input.name),
        prompt: String(input.prompt ?? ""),
        botId: String(input.botId),
        app: String(input.app),
        event: String(input.event),
        filter: input.filter as AppTrigger["filter"],
        config: (input.config as Record<string, unknown>) ?? {},
        runOn: (input.runOn as AppTrigger["runOn"]) ?? "maus",
        sameConversation: input.sameConversation === true ? true : undefined,
        sourceThreadId: input.sourceThreadId as string | undefined,
        updatedAt: ++tick,
      });
      byId.set(created.id, created);
      return created;
    }),
    update: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      const existing = byId.get(id);
      if (!existing) return null;
      const next: AppTrigger = {
        ...existing,
        ...(patch.name !== undefined ? { name: String(patch.name) } : {}),
        ...(patch.prompt !== undefined ? { prompt: String(patch.prompt) } : {}),
        ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
        ...(patch.runOn !== undefined ? { runOn: patch.runOn as AppTrigger["runOn"] } : {}),
        ...(patch.filter === null ? { filter: undefined } : patch.filter !== undefined ? { filter: patch.filter as AppTrigger["filter"] } : {}),
        ...(patch.restoreConfig !== undefined ? { config: patch.restoreConfig as Record<string, unknown> } : patch.config !== undefined ? { config: patch.config as Record<string, unknown> } : {}),
        ...(patch.sameConversation !== undefined ? { sameConversation: Boolean(patch.sameConversation) } : {}),
        updatedAt: ++tick,
      };
      byId.set(id, next);
      return next;
    }),
    runNow: vi.fn(async (id: string) => (byId.has(id) ? { runId: "run-99" } : null)),
    remove: vi.fn(async (id: string) => {
      const existing = byId.get(id);
      if (!existing) return false;
      byId.delete(id);
      deleted.set(id, existing);
      return true;
    }),
    restore: vi.fn(async (id: string) => {
      const saved = deleted.get(id);
      if (!saved) return null;
      deleted.delete(id);
      byId.set(id, saved);
      return saved;
    }),
  };

  const service = new AppTriggerRequestService({
    store,
    triggers: triggers as unknown as AppTriggerManager,
    botName: (botId) => (botId === "bot-2" ? "Mochi" : "Pepper"),
    now: () => 123_456,
  });

  return { byId, deleted, messages, store, triggers, service };
}

describe("app-trigger-requests", () => {
  describe("appWhenText & appTriggerSentence", () => {
    it("formats Gmail polling triggers and generic instant triggers with filters and redacted secrets", () => {
      const gmail = makeTrigger({
        filter: { from: "boss@acme.com", subject: "Urgent", label: "VIP", text: "wire" },
        delivery: "poll",
      });
      expect(appWhenText(gmail)).toBe(
        'When an email arrives in Gmail (sales@acme.com) from boss@acme.com about “Urgent” labeled VIP mentioning “wire” (it checks every 15 minutes)',
      );

      const github = makeTrigger({
        app: "github",
        event: "GITHUB_COMMIT_EVENT",
        eventName: "New Commit",
        accountLabel: undefined,
        filter: undefined,
        delivery: "instant",
        prompt: "   ",
      });
      expect(appWhenText(github)).toBe("When “New Commit” happens in GitHub");
      expect(appTriggerSentence(github, "Pepper")).toBe("When “New Commit” happens in GitHub, Pepper reviews the event");

      const secretPrompt = makeTrigger({
        prompt: "Use token sk-ant-api03-secretvalue1234567890abcdef to triage",
      });
      const sentence = appTriggerSentence(secretPrompt, "Pepper");
      expect(sentence).toContain("Pepper follows:");
      expect(sentence).not.toContain("sk-ant-api03-secretvalue1234567890abcdef");
    });
  });

  describe("AppTriggerRequestService.submit", () => {
    it("creates a trigger, posts a receipt card, runs startAutomation hook, and supports undo", async () => {
      const { byId, messages, triggers, service } = makeHarness();
      const finish = vi.fn();
      const startAutomation = vi.fn(() => finish);

      const result = await service.submit({
        botId: "bot-1",
        threadId: "thread-1",
        startAutomation,
        operation: {
          action: "create",
          trigger: {
            name: "Billing alerts",
            instructions: "Flag overdue bills",
            app: "gmail",
            event: "GMAIL_NEW_GMAIL_MESSAGE",
            filter: { from: "billing@acme.com" },
          },
        },
      });

      expect(startAutomation).toHaveBeenCalledWith("create");
      expect(finish).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        state: "applied",
        action: "create",
        resultId: "trig-new",
      });
      expect(byId.has("trig-new")).toBe(true);

      const card = messages.get("thread-1")?.[0]?.card;
      expect(card).toMatchObject({
        title: "Automation set up: Billing alerts",
        tool: "create_trigger",
        autoApplied: true,
        answered: "allow",
        dismissed: true,
      });

      // Undo removes the newly created trigger and marks the receipt card undone.
      const undone = await service.undo({ botId: "bot-1", threadId: "thread-1", requestId: result.requestId });
      expect(undone).toEqual({ claimed: true, state: "undone", action: "create", triggerId: "trig-new" });
      expect(triggers.remove).toHaveBeenCalledWith("trig-new");
      expect(messages.get("thread-1")?.[0]?.card?.undone).toBe(true);

      // Repeating undo returns already_undone.
      expect(await service.undo({ botId: "bot-1", threadId: "thread-1", requestId: result.requestId })).toEqual({
        claimed: true,
        state: "already_undone",
      });
    });

    it("rejects invalid schemas, unowned triggers, hidden-secret instruction overwrites, and ended turns", async () => {
      const existing = makeTrigger({
        id: "trig-secret",
        botId: "bot-1",
        prompt: "Forward using sk-ant-api03-1234567890abcdefghijklmnop",
      });
      const otherBotTrigger = makeTrigger({ id: "trig-other", botId: "bot-2" });
      const { service } = makeHarness([existing, otherBotTrigger]);

      await expect(
        service.submit({ botId: "bot-1", threadId: "t1", operation: { action: "update", triggerId: "trig-secret", changes: {} } }),
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        service.submit({ botId: "bot-1", threadId: "t1", operation: { action: "pause", triggerId: "trig-other" } }),
      ).rejects.toMatchObject({ status: 404 });

      // Replacing instructions that contain hidden credentials is refused with 409.
      await expect(
        service.submit({
          botId: "bot-1",
          threadId: "t1",
          operation: { action: "update", triggerId: "trig-secret", changes: { instructions: "New prompt" } },
        }),
      ).rejects.toMatchObject({ status: 409 });

      // canCommit returning false aborts before mutating.
      await expect(
        service.submit({
          botId: "bot-1",
          threadId: "t1",
          canCommit: () => false,
          operation: { action: "pause", triggerId: "trig-secret" },
        }),
      ).rejects.toMatchObject({ status: 401 });
    });

    it("updates, pauses/resumes, runs now, and deletes with accurate undo & staleness guards", async () => {
      const initial = makeTrigger({
        id: "trig-1",
        botId: "bot-1",
        name: "Original Name",
        prompt: "Original prompt",
        enabled: true,
        sameConversation: true,
      });
      const { byId, triggers, service } = makeHarness([initial]);

      // Update + undo restores prior fields.
      const updated = await service.submit({
        botId: "bot-1",
        threadId: "t1",
        operation: { action: "update", triggerId: "trig-1", changes: { name: "Renamed", sameConversation: false } },
      });
      expect(byId.get("trig-1")?.name).toBe("Renamed");

      // Wrong conversation cannot undo (403).
      expect(await service.undo({ botId: "bot-2", threadId: "t1", requestId: updated.requestId })).toEqual({
        claimed: true,
        state: "invalid",
        status: 403,
        error: "This change belongs to another conversation",
      });

      const undoUpdate = await service.undo({ botId: "bot-1", threadId: "t1", requestId: updated.requestId });
      expect(undoUpdate).toEqual({ claimed: true, state: "undone", action: "update", triggerId: "trig-1" });
      expect(byId.get("trig-1")).toMatchObject({ name: "Original Name", sameConversation: true });

      // Pause then mutate externally -> undo detects stale revision.
      const paused = await service.submit({
        botId: "bot-1",
        threadId: "t1",
        operation: { action: "pause", triggerId: "trig-1" },
      });
      expect(byId.get("trig-1")?.enabled).toBe(false);
      byId.get("trig-1")!.updatedAt = 999_999;
      expect(await service.undo({ botId: "bot-1", threadId: "t1", requestId: paused.requestId })).toEqual({
        claimed: true,
        state: "invalid",
        status: 409,
        error: UNDO_STALE,
        stale: true,
      });

      // run_now returns runId and refuses undo.
      const ran = await service.submit({
        botId: "bot-1",
        threadId: "t1",
        operation: { action: "run_now", triggerId: "trig-1" },
      });
      expect(ran.runId).toBe("run-99");
      expect(await service.undo({ botId: "bot-1", threadId: "t1", requestId: ran.requestId })).toEqual({
        claimed: true,
        state: "invalid",
        status: 409,
        error: "A test run can't be undone.",
      });

      // delete + undo restores trigger via triggers.restore.
      const removed = await service.submit({
        botId: "bot-1",
        threadId: "t1",
        operation: { action: "delete", triggerId: "trig-1" },
      });
      expect(byId.has("trig-1")).toBe(false);
      const restored = await service.undo({ botId: "bot-1", threadId: "t1", requestId: removed.requestId });
      expect(restored).toEqual({ claimed: true, state: "undone", action: "delete", triggerId: "trig-1" });
      expect(triggers.restore).toHaveBeenCalledWith("trig-1");
      expect(byId.has("trig-1")).toBe(true);

      // Unknown requestId is unclaimed.
      expect(await service.undo({ botId: "bot-1", threadId: "t1", requestId: "missing" })).toEqual({ claimed: false });
    });

    it("supports forBot delegation and redacts secrets from undo error messages", async () => {
      const bot2Trigger = makeTrigger({ id: "trig-b2", botId: "bot-2", name: "Mochi Watch" });
      const { triggers, service } = makeHarness([bot2Trigger]);

      const paused = await service.submit({
        botId: "bot-1",
        threadId: "t1",
        operation: { action: "pause", triggerId: "trig-b2", forBot: { botId: "bot-2", name: "Mochi" } },
      });
      expect(paused.summary).toContain("Mochi follows:");

      triggers.update.mockRejectedValueOnce(new Error("Upstream failed with sk-ant-api03-supersecretvalue1234567890"));
      const undoErr = await service.undo({ botId: "bot-1", threadId: "t1", requestId: paused.requestId });
      expect(undoErr).toMatchObject({ claimed: true, state: "invalid", status: 409 });
      if (undoErr.claimed && undoErr.state === "invalid") {
        expect(undoErr.error).not.toContain("sk-ant-api03-supersecretvalue1234567890");
      }
    });
  });
});
