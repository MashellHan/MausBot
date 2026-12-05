import { describe, expect, it } from "vitest";
import {
  cardMessages,
  currentTaskBot,
  openOnboardingCard,
  pinBotThreadAction,
  reducer,
  taskPatchFields,
} from "./store-reducer";
import { initialState, type AppState, type Bot, type Group, type Message } from "./store";

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "bot-1",
    threadId: "thread-1",
    name: "Alpha",
    title: "",
    description: "",
    notifications: false,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "inst-a", model: "model-a" },
    messages: [],
    activeLeafId: null,
    tasks: [
      { threadId: "thread-1", title: "Main", createdAt: 10 },
      {
        threadId: "thread-2",
        title: "Side",
        createdAt: 20,
        modelSelection: { instanceId: "inst-b", model: "model-b" },
        approvalMode: "auto",
        alwaysAllow: ["shell"],
        activity: "working",
        unread: true,
        pinnedMessageId: "msg-pin",
        turnStartedAt: 99,
        waitingForTeammates: true,
      },
    ],
    ...overrides,
  };
}

function makeGroup(overrides: Partial<Group> = {}): Group {
  return {
    id: "group-1",
    threadId: "gthread-1",
    name: "Team Room",
    description: "Desc",
    memberIds: ["bot-1"],
    defaultResponder: { kind: "mentions" },
    bulletin: "",
    unread: false,
    createdAt: 1,
    messages: [],
    ...overrides,
  };
}

describe("store-reducer helpers", () => {
  it("resolves task-specific overrides in currentTaskBot", () => {
    const bot = makeBot();
    expect(currentTaskBot(bot, "missing")).toBe(bot);

    const side = currentTaskBot(bot, "thread-2");
    expect(side.threadId).toBe("thread-2");
    expect(side.modelSelection).toEqual({ instanceId: "inst-b", model: "model-b" });
    expect(side.approvalMode).toBe("auto");
    expect(side.alwaysAllow).toEqual(["shell"]);
    expect(side.busy).toBe(true);
    expect(side.unread).toBe(true);
    expect(side.pinnedMessageId).toBe("msg-pin");
    expect(side.turnStartedAt).toBe(99);
    expect(side.waitingForTeammates).toBe(true);
  });

  it("normalizes nullable and resetApprovalToAsk fields in taskPatchFields", () => {
    expect(
      taskPatchFields({
        acknowledgeLocalAuto: true,
        updateBotDefault: true,
        resetApprovalToAsk: true,
        projectId: null,
        archivedAt: null,
        snoozedUntil: 500,
        surface: null,
        pinned: false,
        link: null,
      }),
    ).toEqual({
      approvalMode: "ask",
      autoApprove: false,
      alwaysAllow: [],
      projectId: undefined,
      archivedAt: undefined,
      snoozedUntil: 500,
      surface: undefined,
      surfaceAuto: undefined,
      pinned: undefined,
      link: undefined,
    });
  });

  it("pins missing threadId only on eligible bot actions", () => {
    const bots = [makeBot()];
    expect(pinBotThreadAction({ type: "send", botId: "bot-1", text: "hi" }, bots)).toEqual({
      type: "send",
      botId: "bot-1",
      text: "hi",
      threadId: "thread-1",
    });
    const explicit = { type: "send" as const, botId: "bot-1", threadId: "thread-2", text: "hi" };
    expect(pinBotThreadAction(explicit, bots)).toBe(explicit);
    const nonPinned = { type: "markUnread" as const, botId: "bot-1" };
    expect(pinBotThreadAction(nonPinned, bots)).toBe(nonPinned);
  });

  it("finds card messages across fork panel, bot, and group hosts and detects open onboarding cards", () => {
    const onboarding: Message = {
      id: "m-quiz",
      role: "bot",
      kind: "options",
      text: "Choose",
      at: 1,
      card: { title: "Setup", subtitle: "", options: ["A"] },
    };
    const forkMsg: Message = {
      id: "m-fork",
      role: "bot",
      kind: "options",
      text: "Fork",
      at: 2,
      card: { title: "Ask", subtitle: "", options: ["Yes"], requestId: "req-1" },
    };
    const bot = makeBot({ messages: [onboarding] });
    const group = makeGroup({ messages: [forkMsg] });
    const state: AppState = {
      ...initialState,
      bots: [bot],
      groups: [group],
      forkPanel: {
        kind: "bot",
        ownerId: "bot-1",
        threadId: "thread-fork",
        messages: [forkMsg],
        activeLeafId: "m-fork",
        loading: false,
        loadingAppends: [],
        loadId: "l-1",
        loadFailed: false,
      },
    };

    expect(cardMessages(state, "bot-1", undefined, "thread-fork")).toEqual([forkMsg]);
    expect(cardMessages(state, "bot-1", undefined, "thread-1")).toEqual([onboarding]);
    expect(cardMessages(state, "bot-1", "group-1", "gthread-1")).toEqual([forkMsg]);
    expect(cardMessages(state, "bot-1", undefined, "other-thread")).toBeUndefined();
    expect(openOnboardingCard(bot)?.id).toBe("m-quiz");
    expect(openOnboardingCard(makeBot({ messages: [{ ...onboarding, card: { ...onboarding.card!, dismissed: true } }] }))).toBeUndefined();
  });
});

describe("store-reducer core transitions", () => {
  it("handles optimistic send, onboarding dismissal, messageAdded reconciliation, and branch switching", () => {
    const onboarding: Message = {
      id: "m-quiz",
      role: "bot",
      kind: "options",
      text: "Welcome",
      at: 1,
      card: { title: "Pick", subtitle: "", options: ["Go"] },
    };
    const state: AppState = {
      ...initialState,
      selectedId: "bot-1",
      bots: [makeBot({ messages: [onboarding], activeLeafId: "m-quiz" })],
    };

    const sent = reducer(state, { type: "send", botId: "bot-1", threadId: "thread-1", text: "Hello", sendId: "send-1" });
    expect(sent.bots[0]?.messages[0]?.card?.dismissed).toBe(true);
    expect(sent.bots[0]?.messages).toHaveLength(2);
    expect(sent.mascotMotion?.kind).toBe("working");

    const confirmed = reducer(sent, {
      type: "messageAdded",
      threadId: "thread-1",
      message: { id: "m-real-1", parentId: "m-quiz", role: "user", kind: "text", text: "Hello", sendId: "send-1", at: 20 },
    });
    expect(confirmed.bots[0]?.messages).toHaveLength(2);
    expect(confirmed.bots[0]?.messages[1]?.id).toBe("m-real-1");
    expect(confirmed.bots[0]?.activeLeafId).toBe("m-real-1");

    const branched = reducer(
      {
        ...confirmed,
        bots: [
          {
            ...confirmed.bots[0]!,
            messages: [
              ...confirmed.bots[0]!.messages,
              { id: "m-child-a", parentId: "m-real-1", role: "bot", kind: "text", text: "old", at: 30 },
              { id: "m-child-b", parentId: "m-real-1", role: "bot", kind: "text", text: "new", at: 40 },
            ],
          },
        ],
      },
      { type: "switchBranch", botId: "bot-1", messageId: "m-real-1" },
    );
    expect(branched.bots[0]?.activeLeafId).toBe("m-child-b");
    expect(branched.transcriptGeneration["thread-1"]).toBe(1);
  });

  it("handles queue receipts, bot deletion fallback selection, and section deletion", () => {
    const botA = makeBot({ id: "bot-a", threadId: "t-a", section: "Sales" });
    const botB = makeBot({ id: "bot-b", threadId: "t-b", section: "Ops" });
    const group = makeGroup({ id: "g-1", section: "Sales" });
    const state: AppState = {
      ...initialState,
      selectedId: "bot-a",
      sections: ["Sales", "Ops"],
      bots: [botA, botB],
      groups: [group],
    };

    const queued = reducer(state, { type: "pendingQueued", threadId: "t-a", queueId: "q-1", text: "Later" });
    expect(queued.pendingQueued["t-a"]).toHaveLength(1);

    const consumed = reducer(queued, { type: "consumePendingQueued", threadId: "t-a", queueId: "q-1" });
    expect(consumed.pendingQueued["t-a"]).toBeUndefined();
    expect(consumed.consumedQueueIds["q-1"]).toBeDefined();

    const clearedSection = reducer(consumed, { type: "sectionDeleted", section: "Sales", sections: ["Ops"] });
    expect(clearedSection.sections).toEqual(["Ops"]);
    expect(clearedSection.bots[0]?.section).toBeUndefined();
    expect(clearedSection.groups[0]?.section).toBeUndefined();

    const deleted = reducer(clearedSection, { type: "deleteBot", botId: "bot-a" });
    expect(deleted.bots.map((bot) => bot.id)).toEqual(["bot-b"]);
    expect(deleted.selectedId).toBe("bot-b");
  });
});
