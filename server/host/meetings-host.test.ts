import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEETING_ROUTINE } from "../../shared/meetings.ts";
import * as boat from "../boat.ts";
import { saveBotAttachment } from "../bot-attachment.ts";
import { createAgentCard } from "../chat-widgets.ts";
import { startInBackground } from "../cloud-computer-background.ts";
import type { AppConfig } from "../config.ts";
import { createBotEngine, type MeetingComputer } from "../meetings/engine.ts";
import { LEAVE_ACTION } from "../meetings/cards.ts";
import { MEETINGS_NEED_CLOUD_COMPUTER } from "../meetings/prompt.ts";
import { OUTSIDE_EVENT } from "../peer-provenance.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS } from "../routes/table.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import { createMeetingsHost, type MeetingsHostDeps, type MeetingsHostRoutes } from "./meetings-host.ts";

vi.mock("../boat.ts", () => ({
  boatConfigured: vi.fn(() => true),
  isolatedRemoteCommand: vi.fn((cmd: string) => `isolated:${cmd}`),
  readyBoat: vi.fn(async () => ({ id: "bx-shared" })),
  runCommand: vi.fn(async () => ({ ok: true, stdout: "out", stderr: "" })),
}));

vi.mock("../cloud-computer-background.ts", () => ({
  startInBackground: vi.fn(async () => ({ isError: false, content: [] })),
}));

vi.mock("../chat-widgets.ts", () => ({
  createAgentCard: vi.fn(() => ({ ok: true, messageId: "card-msg-1" })),
}));

vi.mock("../bot-attachment.ts", () => ({
  saveBotAttachment: vi.fn(async ({ name }: { name: string }) => ({
    attachment: { kind: "file" as const, path: `/attachments/${name}`, name, mime: "text/markdown" },
  })),
}));

vi.mock("../meetings/engine.ts", () => ({
  createBotEngine: vi.fn(),
}));

const cleanup: Array<() => void> = [];

function makeEngine() {
  return {
    join: vi.fn<(computer: MeetingComputer, start: unknown) => Promise<void>>(async () => {}),
    events: vi.fn(async () => ({ alive: true, events: [] })),
    leave: vi.fn(async () => {}),
    chatSend: vi.fn(async () => {}),
    supply: vi.fn(async () => {}),
    heard: vi.fn(async () => {}),
  };
}

function makeBot(over: Partial<BotRecord> = {}): BotRecord {
  return {
    id: "bot-1",
    name: "Ada",
    color: "blue",
    ...over,
  } as unknown as BotRecord;
}

function makeHarness(over: {
  bot?: BotRecord | null;
  messages?: Message[];
  threadBusy?: (botId: string, threadId: string) => boolean;
  powerStart?: () => Promise<{ id?: unknown } | null>;
  routines?: MeetingsHostDeps["routines"];
  computerOwner?: (bot: BotRecord) => string;
  folder?: (botId: string, threadId: string) => string | null;
} = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-meetings-host-"));
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));

  const engine = makeEngine();
  vi.mocked(createBotEngine).mockReturnValue(engine);

  const bot = over.bot === undefined ? makeBot() : over.bot;
  const messages: Message[] = over.messages ?? [];
  const appendMessage = vi.fn((_threadId: string, msg: Omit<Message, "id" | "at">) => {
    const created = { id: `m-${messages.length + 1}`, at: Date.now(), ...msg } as Message;
    messages.push(created);
    return created;
  });
  const store = {
    bot: vi.fn((id: string) => (bot && bot.id === id ? bot : undefined)),
    messagesFor: vi.fn(() => messages),
    appendMessage,
  } as unknown as Store;

  const startTurn = vi.fn(async () => ({}));
  const power = {
    start: vi.fn(over.powerStart ?? (async () => ({ id: "bx-bot-1" }))),
    used: vi.fn(),
  };
  const log = vi.fn();
  const deps: MeetingsHostDeps = {
    cfg: { box: { token: "tok" } } as unknown as AppConfig,
    dataDir,
    store,
    startTurn,
    threadBusy: over.threadBusy ?? (() => false),
    power: () => power,
    computerOwner: over.computerOwner ?? ((b) => b.id),
    routines: over.routines ?? (() => null),
    log,
  };
  const routeDeps: MeetingsHostRoutes = {
    personName: () => "Milind",
    folder: over.folder ?? (() => dataDir),
    outbound: () => ({ hold: vi.fn(async () => ({ ok: true as const, approved: true })), beforeDispatch: vi.fn() }),
    sendsFreely: () => false,
  };

  const host = createMeetingsHost(deps, () => routeDeps);
  cleanup.push(() => host.close());

  const callRoute = async (action: string, body: Record<string, unknown>, active = true) => {
    let out: { status: number; body: Record<string, unknown> } | undefined;
    const handled = await host.internal({
      method: "POST",
      path: `/api/internal/meetings/${action}`,
      res: {} as ServerResponse,
      readBody: async () => body,
      bot: (bot ?? makeBot()) as never,
      threadId: "thread-1",
      active: () => active,
      json: ((_res: ServerResponse, status: number, value: unknown) => {
        out = { status, body: value as Record<string, unknown> };
      }) as never,
    });
    return handled === PASS ? "pass" : out!;
  };

  return { host, engine, store, power, startTurn, log, messages, dataDir, callRoute };
}

describe("createMeetingsHost", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(boat.boatConfigured).mockReturnValue(true);
    vi.mocked(boat.readyBoat).mockResolvedValue({ id: "bx-shared" } as never);
    vi.mocked(boat.runCommand).mockResolvedValue({ ok: true, stdout: "ok", stderr: "" } as never);
    vi.mocked(startInBackground).mockResolvedValue({ isError: false, content: [] } as never);
    vi.mocked(createAgentCard).mockReturnValue({ ok: true, messageId: "card-msg-1" });
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const fn of cleanup.splice(0).reverse()) fn();
  });

  it("reports missing bot or missing cloud computer on join and routes unknown paths through", async () => {
    const noBot = makeHarness({ bot: null });
    expect(await noBot.callRoute("join", { link: "https://meet.google.com/abc-defg-hij" })).toEqual({
      status: 409,
      body: { error: "The bot is gone." },
    });

    vi.mocked(boat.boatConfigured).mockReturnValueOnce(false);
    const noBoat = makeHarness();
    expect(await noBoat.callRoute("join", { link: "https://meet.google.com/abc-defg-hij" })).toEqual({
      status: 409,
      body: { error: MEETINGS_NEED_CLOUD_COMPUTER },
    });

    expect(await noBoat.callRoute("unknown", {})).toBe("pass");
  });

  it("wakes the bot's own computer with the 150s budget, tracks keepsAwake, and marks power used", async () => {
    const { host, engine, power, callRoute, messages } = makeHarness();
    let resolveJoin!: () => void;
    const joinDone = new Promise<void>((r) => { resolveJoin = r; });
    engine.join.mockImplementation(async () => { resolveJoin(); });

    const res = await callRoute("join", { link: "https://meet.jit.si/demo" });
    expect(res).not.toBe("pass");
    const statusRes = res as { status: number; body: { text: string } };
    expect(statusRes.status).toBe(200);
    const meetingId = /^meeting_id ([\w-]+)\./.exec(statusRes.body.text)?.[1];
    expect(meetingId).toBeTruthy();

    await joinDone;
    await vi.waitFor(() => expect(engine.events).toHaveBeenCalled());

    expect(power.start).toHaveBeenCalledWith(
      expect.objectContaining({ id: "bot-1" }),
      { threadId: `meeting:${meetingId}`, generation: meetingId },
      { budgetMs: 150_000 },
    );
    expect(power.used).toHaveBeenCalledWith("bot-1");
    expect(host.keepsAwake("bot-1")).toBe(true);
    expect(host.keepsAwake("other-owner")).toBe(false);
    expect(createAgentCard).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "thread-1",
      serverCard: true,
    }));

    // Verify computer adapter delegates run & start properly
    const computerArg = engine.join.mock.calls[0]?.[0] as unknown as MeetingComputer;
    expect(await computerArg.run("echo hi", 5_000)).toEqual({ ok: true, stdout: "ok", stderr: "" });
    expect(boat.isolatedRemoteCommand).toHaveBeenCalledWith("echo hi");
    expect(boat.runCommand).toHaveBeenCalledWith(expect.anything(), "bx-bot-1", "isolated:echo hi", { timeoutMs: 5_000 });

    vi.mocked(startInBackground).mockResolvedValueOnce({
      isError: true,
      content: [{ type: "text", text: "daemon failed" }],
    } as never);
    expect(await computerArg.start("meetbot")).toEqual({ ok: false, error: "daemon failed" });
    expect(messages.length).toBe(0);
  });

  it("uses readyBoat for a shared team computer and ends cleanly when the computer fails to start", async () => {
    const shared = makeHarness({ computerOwner: () => "team-box-1" });
    let joinResolved = false;
    shared.engine.join.mockImplementation(async () => { joinResolved = true; });

    await shared.callRoute("join", { link: "https://meet.jit.si/team" });
    await vi.waitFor(() => expect(joinResolved).toBe(true));
    expect(shared.power.start).not.toHaveBeenCalled();
    expect(boat.readyBoat).toHaveBeenCalledWith(expect.anything(), "team-box-1", 150_000);
    expect(shared.power.used).toHaveBeenCalledWith("team-box-1");

    // Failed start returns null from power.start -> end("join_failed") -> say() appends message
    const failed = makeHarness({ powerStart: async () => null });
    await failed.callRoute("join", { link: "https://meet.jit.si/fail" });
    await vi.waitFor(() => expect(failed.store.appendMessage).toHaveBeenCalled());
    const appended = failed.messages[0];
    expect(appended?.role).toBe("bot");
    expect(appended?.kind).toBe("text");
    expect(appended?.text).toContain("The cloud computer didn't start in time.");
  });

  it("handles serverPress Leave button only for matching serverCard and ignores invalid payloads", async () => {
    const { host, engine, messages, callRoute } = makeHarness();
    const joined = await callRoute("join", { link: "https://meet.jit.si/leave-test" }) as { status: number; body: { text: string } };
    const meetingId = /^meeting_id ([\w-]+)\./.exec(joined.body.text)![1]!;
    await vi.waitFor(() => expect(engine.join).toHaveBeenCalled());

    messages.push({ id: "card-msg-1", at: Date.now(), role: "bot", kind: "widget", text: "", serverCard: true } as Message);

    const auth = {} as RequestAuth;
    expect(host.serverPress({ id: "bot-1" }, "thread-1", "card-msg-1", { type: "other", payload: { meetingId } }, auth)).toBeNull();
    expect(host.serverPress({ id: "bot-1" }, "thread-1", "card-msg-1", { type: LEAVE_ACTION, payload: [] as never }, auth)).toBeNull();
    expect(host.serverPress({ id: "other-bot" }, "thread-1", "card-msg-1", { type: LEAVE_ACTION, payload: { meetingId } }, auth)).toBeNull();
    expect(host.serverPress({ id: "bot-1" }, "thread-2", "card-msg-1", { type: LEAVE_ACTION, payload: { meetingId } }, auth)).toBeNull();
    expect(host.serverPress({ id: "bot-1" }, "thread-1", "wrong-card", { type: LEAVE_ACTION, payload: { meetingId } }, auth)).toBeNull();

    // Non-serverCard row is rejected
    messages[0] = { id: "card-msg-1", at: Date.now(), role: "bot", kind: "widget", text: "" } as Message;
    expect(host.serverPress({ id: "bot-1" }, "thread-1", "card-msg-1", { type: LEAVE_ACTION, payload: { meetingId } }, auth)).toBeNull();

    // Valid serverCard triggers meetings.leave
    messages[0] = { id: "card-msg-1", at: Date.now(), role: "bot", kind: "widget", text: "", serverCard: true } as Message;
    expect(host.serverPress({ id: "bot-1" }, "thread-1", "card-msg-1", { type: LEAVE_ACTION, payload: { meetingId } }, auth)).toBe("handled");
    await vi.waitFor(() => expect(engine.leave).toHaveBeenCalledWith(expect.anything(), meetingId));
  });

  it("waits while threadBusy is true and starts followUp turn with OUTSIDE_EVENT provenance", async () => {
    vi.useFakeTimers();
    let busy = true;
    const { engine, startTurn, callRoute } = makeHarness({ threadBusy: () => busy });
    engine.events
      .mockResolvedValueOnce({
        alive: true,
        events: [
          { seq: 1, at: 1_000, type: "phase", phase: "in_meeting" },
          { seq: 2, at: 2_000, type: "question", from: "Alice", text: "@notes what did we decide?" },
        ],
      } as never)
      .mockImplementation(async () => {
        await new Promise(() => {});
        return { alive: true, events: [] };
      });

    await callRoute("join", { link: "https://meet.jit.si/busy" });
    await vi.waitFor(() => expect(engine.events).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(10);
    expect(startTurn).not.toHaveBeenCalled();

    busy = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(startTurn).toHaveBeenCalledWith(
      "bot-1",
      expect.stringContaining("[Meeting question]"),
      { threadId: "thread-1", unattended: true, cardContinuation: true, origin: OUTSIDE_EVENT },
    );
  });

  it("fails followUp if the conversation stays busy beyond the 15-minute wait budget", async () => {
    vi.useFakeTimers();
    const { engine, startTurn, log, callRoute } = makeHarness({ threadBusy: () => true });
    engine.events
      .mockResolvedValueOnce({
        alive: true,
        events: [
          { seq: 1, at: 1_000, type: "phase", phase: "in_meeting" },
          { seq: 2, at: 2_000, type: "question", from: "Alice", text: "@notes status?" },
        ],
      } as never)
      .mockImplementation(async () => {
        await new Promise(() => {});
        return { alive: true, events: [] };
      });

    await callRoute("join", { link: "https://meet.jit.si/stayed-busy" });
    await vi.waitFor(() => expect(engine.events).toHaveBeenCalled());

    await vi.advanceTimersByTimeAsync(15 * 60_000 + 4_000);
    expect(startTurn).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("the conversation stayed busy"));
  });

  it("creates or reports existing calendar routine and posts notes card with transcript attachment", async () => {
    const noRoutines = makeHarness({ routines: () => null });
    expect(await noRoutines.callRoute("join", { every_calendar_meeting: true })).toEqual({
      status: 200,
      body: { text: "Routines are not available here right now." },
    });

    const listRoutines = vi.fn(() => [] as Array<{ botId: string; name: string; enabled: boolean }>);
    const create = vi.fn();
    const withRoutines = makeHarness({ routines: () => ({ listRoutines, create }) as never });

    const created = await withRoutines.callRoute("join", { every_calendar_meeting: true }) as { status: number; body: { text: string } };
    expect(created.status).toBe(200);
    expect(created.body.text).toContain(`Set up the routine "${MEETING_ROUTINE.name}"`);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      name: MEETING_ROUTINE.name,
      botId: "bot-1",
      enabled: true,
      resultsThreadId: "thread-1",
    }));

    listRoutines.mockReturnValueOnce([{ botId: "bot-1", name: MEETING_ROUTINE.name, enabled: false }]);
    const paused = await withRoutines.callRoute("join", { every_calendar_meeting: true }) as { status: number; body: { text: string } };
    expect(paused.body.text).toContain("paused; turn it on in Routines");

    // End a meeting and post notes to exercise postNotes + saveBotAttachment + dateLine
    const joined = await withRoutines.callRoute("join", { link: "https://meet.jit.si/notes-test" }) as { status: number; body: { text: string } };
    const meetingId = /^meeting_id ([\w-]+)\./.exec(joined.body.text)![1]!;
    await vi.waitFor(() => expect(withRoutines.engine.join).toHaveBeenCalled());

    withRoutines.engine.events.mockResolvedValueOnce({
      alive: false,
      events: [{ seq: 1, at: 1_000, type: "ended", reason: "meeting_ended" }],
    } as never);
    await vi.waitFor(() => expect(withRoutines.engine.events).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));

    const posted = await withRoutines.callRoute("notes", {
      meeting_id: meetingId,
      title: "Weekly Sync",
      summary: "Aligned on release.",
    });
    expect(posted).toEqual({
      status: 200,
      body: { text: "The Meeting notes card is posted, with the transcript attached." },
    });
    expect(saveBotAttachment).toHaveBeenCalledWith(expect.objectContaining({
      roots: [withRoutines.dataDir],
    }));
    expect(withRoutines.messages.some((m) => m.attachments?.[0]?.kind === "file" && m.attachments[0].path.endsWith("Weekly Sync transcript.md") && m.attachments[0].name.endsWith("Weekly Sync transcript.md"))).toBe(true);
    expect(readFileSync(join(withRoutines.dataDir, "meetings", "meetings.json"), "utf8")).toContain(meetingId);
  });
});
