import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const activeLocaleMock = vi.hoisted(() => vi.fn(() => "en"));
const loadLocalePackMock = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("./i18n", () => ({
  activeLocale: activeLocaleMock,
}));

vi.mock("@/locales", async (original) => ({
  ...(await original<typeof import("@/locales")>()),
  loadLocalePack: loadLocalePackMock,
}));

import type { Message } from "@/state/store";
import type { TurnLive } from "@/state/turn-status";
import type { TurnAutomationAction, TurnPlanStep } from "../../shared/turn-progress";
import {
  activePlanSummary,
  activeSubagentSummary,
  chatLiveStatusKey,
  hasPriorityLiveStatus,
  useChatLiveStatusKey,
  useTurnStatusLanguage,
} from "./chat-live-status";

function makeLive(overrides: Partial<TurnLive> = {}): TurnLive {
  return {
    ended: false,
    status: null,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "m-1",
    role: "user",
    kind: "text",
    text: "Hello",
    at: 1,
    ...overrides,
  } as Message;
}

function readTurnLanguage(messages: readonly Message[], requestMessageId?: string) {
  let result: ReturnType<typeof useTurnStatusLanguage> | undefined;
  function Probe() {
    result = useTurnStatusLanguage(messages, requestMessageId);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return result!;
}

beforeEach(() => {
  activeLocaleMock.mockReset().mockReturnValue("en");
  loadLocalePackMock.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("activePlanSummary", () => {
  it("returns null for empty or missing plans", () => {
    expect(activePlanSummary(undefined)).toBeNull();
    expect(activePlanSummary([])).toBeNull();
  });

  it("picks the first in-progress step using activeLabel when provided", () => {
    const plan: TurnPlanStep[] = [
      { label: "Inspect files", status: "completed" },
      { label: "Run test suite", activeLabel: "Running test suite", status: "in_progress" },
      { label: "Open PR", status: "pending" },
    ];
    expect(activePlanSummary(plan)).toEqual({
      text: "Running test suite (2/3)",
      stepIndex: 2,
      total: 3,
      phase: "plan:2/3:Running test suite",
    });
  });

  it("falls back to label when activeLabel is absent, then pending, then the last step", () => {
    expect(
      activePlanSummary([{ label: "Single task", status: "in_progress" }]),
    ).toEqual({
      text: "Single task",
      stepIndex: 1,
      total: 1,
      phase: "plan:1/1:Single task",
    });

    expect(
      activePlanSummary([
        { label: "Step one", status: "completed" },
        { label: "Step two", activeLabel: "Should not use activeLabel", status: "pending" },
      ]),
    ).toEqual({
      text: "Step two (2/2)",
      stepIndex: 2,
      total: 2,
      phase: "plan:2/2:Step two",
    });

    expect(
      activePlanSummary([
        { label: "Check repo A", status: "in_progress" },
        { label: "Check repo B", status: "in_progress" },
        { label: "Synthesize report", status: "pending" },
      ]),
    ).toEqual({
      text: "Check repo A · Check repo B (1/3)",
      stepIndex: 1,
      total: 3,
      phase: "plan:parallel:0,1/3:Check repo A · Check repo B",
    });

    expect(
      activePlanSummary([
        { label: "Check repo A", status: "in_progress" },
        { label: "Check repo B", status: "in_progress" },
        { label: "Check repo C", status: "in_progress" },
        { label: "Synthesize report", status: "pending" },
      ]),
    ).toEqual({
      text: "Check repo A · Check repo B +1 (1/4)",
      stepIndex: 1,
      total: 4,
      phase: "plan:parallel:0,1,2/4:Check repo A · Check repo B +1",
    });

    expect(
      activePlanSummary([
        { label: "First", status: "completed" },
        { label: "Final", status: "completed" },
      ]),
    ).toEqual({
      text: "Final (2/2)",
      stepIndex: 2,
      total: 2,
      phase: "plan:2/2:Final",
    });
  });
});

describe("activeSubagentSummary", () => {
  it("ignores ended/retry turns, pending/rescue/other-turn rows, and lifecycle tools while merging live progress targets", () => {
    const userAsk = makeMessage({ id: "u1", role: "user", kind: "text", text: "Check repos" });
    const subA = makeMessage({
      id: "m-sub-a",
      role: "bot",
      kind: "activity",
      turnId: "t1",
      tool: { name: "Run invoke_subagent", itemId: "sub-1" },
    });
    const rescueSub = makeMessage({
      id: "m-sub-rescue",
      role: "bot",
      kind: "activity",
      turnId: "t1",
      tool: {
        name: "Run invoke_subagent",
        itemId: "sub-rescue",
        rescue: { botId: "b1", threadId: "th1", turnId: "t1", instanceId: "i1", ai: "Test" },
        step: { activity: "tool", target: "Rescue Role" },
      },
    });
    const manageTool = makeMessage({
      id: "m-manage",
      role: "bot",
      kind: "activity",
      turnId: "t1",
      tool: { name: "kill_command_or_subagent", itemId: "kill-1", step: { activity: "tool", target: "Should Ignore" } },
    });
    const otherTurn = makeMessage({
      id: "m-other",
      role: "bot",
      kind: "activity",
      turnId: "t0",
      tool: { name: "Task", itemId: "sub-old", step: { activity: "tool", target: "Old Turn" } },
    });

    expect(activeSubagentSummary(makeLive({ ended: true }), [userAsk, subA], "t1")).toBeNull();
    expect(activeSubagentSummary(makeLive({ waiting: "retry" }), [userAsk, subA], "t1")).toBeNull();
    // When live.startedTools is cleared (e.g. during permission wait or pending tool), stale persisted rows do not leak.
    expect(activeSubagentSummary(makeLive({ startedTools: [] }), [userAsk, subA, rescueSub, manageTool, otherTurn], "t1")).toBeNull();
    // Live progress target fills in when the persisted row had no step target yet.
    expect(
      activeSubagentSummary(
        makeLive({
          startedTools: [{ id: "sub-1", activity: "tool", name: "Run invoke_subagent" }],
          status: { itemId: "sub-1", activity: "tool", target: "Repo Researcher" },
        }),
        [userAsk, subA, rescueSub, manageTool, otherTurn],
        "t1",
      ),
    ).toEqual({
      count: 1,
      targets: ["Repo Researcher"],
      phase: "subagent:1:Repo Researcher",
    });
  });
});

describe("hasPriorityLiveStatus", () => {
  it("returns true for active waits, automations, non-expired recent automation, and reply stream", () => {
    vi.spyOn(Date, "now").mockReturnValue(10_000);

    expect(hasPriorityLiveStatus(makeLive({ ended: true, waiting: "resource" }))).toBe(false);
    expect(hasPriorityLiveStatus(makeLive({ waiting: "resource" }))).toBe(true);
    expect(hasPriorityLiveStatus(makeLive({ waiting: "retry" }))).toBe(true);
    expect(hasPriorityLiveStatus(makeLive({ automation: [{ id: "a1", action: "create" }] }))).toBe(true);
    expect(
      hasPriorityLiveStatus(makeLive({ recentAutomation: { id: "a1", action: "pause", expiresAt: 10_001 } })),
    ).toBe(true);
    expect(
      hasPriorityLiveStatus(makeLive({ recentAutomation: { id: "a1", action: "pause", expiresAt: 10_000 } })),
    ).toBe(false);
    expect(hasPriorityLiveStatus(makeLive({ status: { activity: "reply" } }))).toBe(true);
    expect(hasPriorityLiveStatus(makeLive({ status: { activity: "thinking" } }))).toBe(false);
  });
});

describe("chatLiveStatusKey and useChatLiveStatusKey", () => {
  it("resolves precedence from ended -> waiting -> active/recent automation -> reply -> thinking", () => {
    vi.spyOn(Date, "now").mockReturnValue(20_000);

    expect(chatLiveStatusKey(makeLive({ ended: true, waiting: "resource" }))).toBeUndefined();
    expect(chatLiveStatusKey(makeLive({ waiting: "resource", automation: [{ id: "a1", action: "create" }] }))).toBe(
      "chat.activity.waitingForResource",
    );
    expect(chatLiveStatusKey(makeLive({ waiting: "retry", status: { activity: "reply" } }))).toBe(
      "chat.activity.waitingToRetry",
    );

    const automationCases: Array<[TurnAutomationAction, string]> = [
      ["view", "chat.activity.checkingAutomations"],
      ["create", "chat.activity.creatingAutomation"],
      ["update", "chat.activity.updatingAutomation"],
      ["pause", "chat.activity.pausingAutomation"],
      ["resume", "chat.activity.resumingAutomation"],
      ["run_now", "chat.activity.runningAutomation"],
      ["delete", "chat.activity.deletingAutomation"],
    ];
    for (const [action, expected] of automationCases) {
      expect(
        chatLiveStatusKey(
          makeLive({
            automation: [
              { id: "older", action: "view" },
              { id: "latest", action },
            ],
            status: { activity: "reply" },
          }),
        ),
      ).toBe(expected);
    }

    expect(
      chatLiveStatusKey(
        makeLive({
          recentAutomation: { id: "a2", action: "resume", expiresAt: 20_500 },
          status: { activity: "reply" },
        }),
      ),
    ).toBe("chat.activity.resumingAutomation");

    expect(
      chatLiveStatusKey(
        makeLive({
          recentAutomation: { id: "a2", action: "resume", expiresAt: 20_000 },
          status: { activity: "reply" },
        }),
      ),
    ).toBe("chat.activity.reply");

    expect(chatLiveStatusKey(makeLive({ status: { activity: "thinking" } }))).toBe("chat.activity.thinking");
    expect(chatLiveStatusKey(makeLive())).toBeUndefined();
  });

  it("maps started tool activities, matching progress overrides, and named tool patterns", () => {
    expect(
      chatLiveStatusKey(
        makeLive({
          startedTools: [{ id: "t1", activity: "write" }],
        }),
      ),
    ).toBe("chat.activity.writeFile");

    expect(
      chatLiveStatusKey(
        makeLive({
          startedTools: [{ id: "t1", activity: "tool", name: "custom" }],
          status: { itemId: "t1", activity: "command" },
        }),
      ),
    ).toBe("chat.activity.runCommand");

    const namedToolCases: Array<[string, string]> = [
      ["mcp__session_search", "chat.activity.searching"],
      ["x_search", "chat.activity.searchWeb"],
      ["web_fetch", "chat.activity.readPage"],
      ["agents:list_bots", "chat.activity.whosAround"],
      ["list_rooms", "chat.activity.rooms"],
      ["post_to_room", "chat.activity.postRoom"],
      ["message_person", "chat.activity.messagePerson"],
      ["mini_app_publish", "chat.activity.publishPage"],
      ["delegate_bot", "chat.activity.askTeammate"],
      ["Run invoke_subagent", "chat.activity.runningSubagent"],
      ["run_workflow", "chat.activity.runningSubagent"],
      ["Task", "chat.activity.runningSubagent"],
      ["Run Create task", "chat.activity.usingTool"],
      ["kill_command_or_subagent", "chat.activity.usingTool"],
      ["manage_subagents", "chat.activity.usingTool"],
      ["stop_subagent", "chat.activity.usingTool"],
      ["list_triggers", "chat.activity.checkingAutomations"],
      ["screen_capture", "chat.activity.screen"],
      ["browser_click", "chat.activity.computer"],
      ["unknown_custom_tool", "chat.activity.usingTool"],
    ];

    for (const [toolName, expected] of namedToolCases) {
      expect(
        chatLiveStatusKey(
          makeLive({
            startedTools: [{ id: "t1", activity: "tool", name: toolName }],
          }),
        ),
      ).toBe(expected);
    }

    expect(
      chatLiveStatusKey(
        makeLive({
          startedTools: [{ id: "t1", activity: "tool" }],
          status: { itemId: "t1", activity: "tool", tool: "open_url" },
        }),
      ),
    ).toBe("chat.activity.readPage");

    let hookValue: ReturnType<typeof useChatLiveStatusKey> = undefined;
    function HookProbe() {
      hookValue = useChatLiveStatusKey(makeLive({ status: { activity: "thinking" } }));
      return null;
    }
    renderToStaticMarkup(createElement(HookProbe));
    expect(hookValue).toBe("chat.activity.thinking");
  });
});

describe("useTurnStatusLanguage", () => {
  it("detects ja, ko, zh, and en from normal user messages and ignores code blocks", () => {
    activeLocaleMock.mockReturnValue("fr");

    expect(
      readTurnLanguage([makeMessage({ id: "m1", text: "今日の予定を教えてください" })], "m1").language,
    ).toBe("ja");

    expect(
      readTurnLanguage([makeMessage({ id: "m2", text: "오늘 일정 알려줘" })], "m2").language,
    ).toBe("ko");

    expect(
      readTurnLanguage([makeMessage({ id: "m3", text: "请帮我检查今天的日程" })], "m3").language,
    ).toBe("zh");

    expect(
      readTurnLanguage([makeMessage({ id: "m4", text: "Check automation status now." })], "m4").language,
    ).toBe("en");

    expect(
      readTurnLanguage([makeMessage({ id: "m5", text: "Can you please update my schedule for tomorrow?" })], "m5").language,
    ).toBe("en");

    expect(
      readTurnLanguage(
        [makeMessage({ id: "m6", text: "```ts\nconst x = '请帮我检查今天的日程';\n```\nHello" })],
        "m6",
      ).language,
    ).toBe("fr");
  });

  it("keeps app locale for zh/ja/ko on Han-only prompts and for non-eligible messages", () => {
    activeLocaleMock.mockReturnValue("zh-TW");
    expect(
      readTurnLanguage([makeMessage({ id: "m1", text: "請幫我整理今天會議記錄" })], "m1").language,
    ).toBe("zh-TW");

    activeLocaleMock.mockReturnValue("de");
    const ignoredMessages: Message[] = [
      makeMessage({ id: "bot-1", role: "bot", text: "Can you please update this for me?" }),
      makeMessage({ id: "auto-1", automated: true, text: "Can you please update this for me?" }),
      makeMessage({ id: "queued-1", queued: true, text: "Can you please update this for me?" }),
      makeMessage({ id: "api-1", via: "api", text: "Can you please update this for me?" }),
      makeMessage({ id: "optimistic-1", text: "Can you please update this for me?" }),
      makeMessage({ id: "mixed-jk", text: "こんにちは 안녕하세요" }),
    ];

    for (const msg of ignoredMessages) {
      expect(readTurnLanguage(ignoredMessages, msg.id).language).toBe("de");
    }
    expect(readTurnLanguage(ignoredMessages, "missing-id").language).toBe("de");
    expect(readTurnLanguage(ignoredMessages, undefined).language).toBe("de");
  });
});
