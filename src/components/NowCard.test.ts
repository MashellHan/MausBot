// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LocaleKey, LocalePack } from "@/locales";
import type { Bot, Message } from "@/state/store";
import type { TurnLive } from "@/state/turn-status";
import type { TurnPlanStep } from "../../shared/turn-progress";
import type { NowStep } from "@/lib/now-steps";

const {
  dispatchMock,
  focusActivityRunMock,
  useAdvancedModeMock,
  useChatLiveStatusKeyMock,
  useTurnStatusLanguageMock,
  activePlanSummaryMock,
  activeSubagentSummaryMock,
  hasPriorityLiveStatusMock,
  currentTurnPlanFromMessagesMock,
  nowStepsMock,
  runningStepMock,
} = vi.hoisted(() => ({
  dispatchMock: vi.fn(),
  focusActivityRunMock: vi.fn(),
  useAdvancedModeMock: vi.fn(() => false),
  useChatLiveStatusKeyMock: vi.fn<() => LocaleKey | undefined>(() => undefined),
  useTurnStatusLanguageMock: vi.fn(() => ({ language: "en", pack: undefined as LocalePack | undefined })),
  activePlanSummaryMock: vi.fn<() => { text: string; phase: string } | null>(() => null),
  activeSubagentSummaryMock: vi.fn<() => { count: number; targets: string[]; phase: string } | null>(() => null),
  hasPriorityLiveStatusMock: vi.fn(() => false),
  currentTurnPlanFromMessagesMock: vi.fn<() => readonly TurnPlanStep[] | undefined>(() => undefined),
  nowStepsMock: vi.fn<() => readonly NowStep[]>(() => []),
  runningStepMock: vi.fn<() => NowStep | undefined>(() => undefined),
}));

vi.mock("@/state/store-select", () => ({
  useStoreDispatch: () => dispatchMock,
}));

vi.mock("@/lib/activity-focus", () => ({
  focusActivityRun: focusActivityRunMock,
}));

vi.mock("@/lib/interface-mode", () => ({
  useAdvancedMode: useAdvancedModeMock,
}));

vi.mock("@/lib/chat-live-status", () => ({
  activePlanSummary: activePlanSummaryMock,
  activeSubagentSummary: activeSubagentSummaryMock,
  hasPriorityLiveStatus: hasPriorityLiveStatusMock,
  useChatLiveStatusKey: useChatLiveStatusKeyMock,
  useTurnStatusLanguage: useTurnStatusLanguageMock,
}));

vi.mock("@/lib/now-steps", () => ({
  currentTurnPlanFromMessages: currentTurnPlanFromMessagesMock,
  nowSteps: nowStepsMock,
  runningStep: runningStepMock,
}));

import { setLocale, t } from "@/lib/i18n";
import { NowCard, useTurnNow } from "./NowCard";

type TurnNowResult = ReturnType<typeof useTurnNow>;

function makeBot(): Pick<Bot, "id" | "name" | "threadId"> {
  return { id: "bot-1", name: "Ada", threadId: "thread-1" };
}

function makeLive(overrides: Partial<TurnLive> = {}): TurnLive {
  return {
    ended: false,
    status: null,
    toolSteps: 3,
    ...overrides,
  };
}

describe("src/components/NowCard", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    setLocale("en");
    useAdvancedModeMock.mockReturnValue(false);
    useChatLiveStatusKeyMock.mockReturnValue(undefined);
    useTurnStatusLanguageMock.mockReturnValue({ language: "en", pack: {} });
    activePlanSummaryMock.mockReturnValue(null);
    activeSubagentSummaryMock.mockReturnValue(null);
    hasPriorityLiveStatusMock.mockReturnValue(false);
    currentTurnPlanFromMessagesMock.mockReturnValue(undefined);
    nowStepsMock.mockReturnValue([]);
    runningStepMock.mockReturnValue(undefined);

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  describe("NowCard component", () => {
    it("renders plan progress counter, step states, command tail, and open-activity button", () => {
      const onOpenActivity = vi.fn();
      const plan: TurnPlanStep[] = [
        { label: "Inspect logs", status: "completed" },
        { label: "Patch driver", status: "in_progress" },
        { label: "Verify tests", status: "pending" },
      ];
      const steps: NowStep[] = [
        { id: "s1", label: "Read server.ts", state: "done" },
        { id: "s2", label: "Run vitest", state: "now" },
        { id: "s3", label: "Check lint", state: "failed" },
      ];

      flushSync(() => {
        root.render(
          createElement(NowCard, {
            plan,
            steps,
            tail: ["line 1", "line 2"],
            onOpenActivity,
          }),
        );
      });

      expect(host.querySelector("[data-now-card]")).not.toBeNull();
      expect(host.querySelector("[data-now-plan-count]")?.textContent).toBe("1/3");
      const planItems = Array.from(host.querySelectorAll("[data-now-plan-step]"));
      expect(planItems.map((el) => el.getAttribute("data-now-plan-step"))).toEqual([
        "completed",
        "in_progress",
        "pending",
      ]);

      const stepItems = Array.from(host.querySelectorAll("[data-now-step]"));
      expect(stepItems.map((el) => el.getAttribute("data-now-step"))).toEqual(["done", "now", "failed"]);

      const output = host.querySelector("[data-now-output]");
      expect(output?.textContent).toBe("line 1\nline 2");

      const btn = host.querySelector<HTMLButtonElement>("button");
      expect(btn?.textContent).toBe(t("chat.now.openActivity"));
      btn?.click();
      expect(onOpenActivity).toHaveBeenCalledTimes(1);
    });

    it("omits optional plan, steps, tail, and activity button when empty", () => {
      flushSync(() => {
        root.render(createElement(NowCard, { steps: [] }));
      });

      expect(host.querySelector("[data-now-card]")).not.toBeNull();
      expect(host.querySelector("[data-now-plan]")).toBeNull();
      expect(host.querySelector("[data-now-step]")).toBeNull();
      expect(host.querySelector("[data-now-output]")).toBeNull();
      expect(host.querySelector("button")).toBeNull();
    });
  });

  describe("useTurnNow", () => {
    function renderHook(props: {
      messages?: readonly Message[];
      lastMessage?: Message;
      live: TurnLive;
    }): TurnNowResult {
      let latest!: TurnNowResult;
      function Harness() {
        latest = useTurnNow(makeBot(), props.messages ?? [], props.lastMessage, props.live);
        return latest.card ?? null;
      }
      flushSync(() => {
        root.render(createElement(Harness));
      });
      return latest;
    }

    it("combines plan summary with uncovered subagents and formats multi-subagent overflow (+N)", () => {
      useAdvancedModeMock.mockReturnValue(true);
      activePlanSummaryMock.mockReturnValue({ text: "Shipping release", phase: "plan:2" });
      activeSubagentSummaryMock.mockReturnValue({
        count: 4,
        targets: ["Researcher", "Reviewer", "Tester"],
        phase: "sub:4",
      });

      const res = renderHook({
        live: makeLive({
          turnId: "turn-9",
          toolSteps: 7,
          plan: [{ label: "Ship", status: "in_progress" }],
        }),
      });

      expect(res.stepCount).toBe(7);
      expect(res.cardLabel).toBe(t("chat.now.title", { name: "Ada" }));
      expect(res.phase).toBe("plan:2|sub:4");
      expect(res.phrases).toEqual([
        `Shipping release · ${t("chat.activity.runningSubagentsNamed", { count: 4, targets: "Researcher · Reviewer +2" }, {})}`,
      ]);
      expect(res.card).toBeDefined();

      // Clicking Open activity focuses run and dispatches toggleActivity
      host.querySelector<HTMLButtonElement>("button")?.click();
      expect(focusActivityRunMock).toHaveBeenCalledWith({
        botId: "bot-1",
        threadId: "thread-1",
        turnId: "turn-9",
      });
      expect(dispatchMock).toHaveBeenCalledWith({ type: "toggleActivity", open: true });
    });

    it("suppresses duplicate subagent phrase when plan text already covers all subagent targets", () => {
      activePlanSummaryMock.mockReturnValue({ text: "Waiting on Reviewer", phase: "plan:1" });
      activeSubagentSummaryMock.mockReturnValue({
        count: 1,
        targets: ["Reviewer"],
        phase: "sub:1",
      });

      const res = renderHook({ live: makeLive() });

      expect(res.phrases).toEqual(["Waiting on Reviewer"]);
      expect(res.phase).toBe("plan:1");
      expect(res.stepCount).toBeUndefined();
      expect(res.card).toBeUndefined();
    });

    it("falls back to single-sentence notice extraction and omits openActivity in remote client mode", () => {
      const prevOgb = window.ogb;
      window.ogb = { remoteClient: { active: true } } as unknown as typeof window.ogb;
      try {
        nowStepsMock.mockReturnValue([{ id: "k1", label: "Checking", state: "now" }]);
        const lastMessage = {
          id: "m1",
          kind: "activity",
          turnId: "turn-42",
          tool: { name: "notice: Waiting for approval. Second sentence ignored.", args: {} },
        } as unknown as Message;

        const res = renderHook({
          lastMessage,
          live: makeLive({ ended: false, status: null }),
        });

        expect(res.phrases).toEqual(["Waiting for approval."]);
        expect(res.phase).toBe("notice:Waiting for approval.");
        expect(res.card).toBeDefined();
        expect(host.querySelector("button")).toBeNull();
      } finally {
        window.ogb = prevOgb;
      }
    });

    it("suppresses plan and subagent summaries when hasPriorityLiveStatus is true or live.ended is true", () => {
      hasPriorityLiveStatusMock.mockReturnValue(true);
      useChatLiveStatusKeyMock.mockReturnValue("chat.activity.waitingForResource");
      activePlanSummaryMock.mockReturnValue({ text: "Should hide", phase: "plan:hidden" });
      activeSubagentSummaryMock.mockReturnValue({ count: 1, targets: ["Sub"], phase: "sub:hidden" });

      const priority = renderHook({ live: makeLive() });
      expect(priority.phrases).toEqual([t("chat.activity.waitingForResource", undefined, {})]);
      expect(priority.phase).toBe("chat.activity.waitingForResource");

      hasPriorityLiveStatusMock.mockReturnValue(false);
      useChatLiveStatusKeyMock.mockReturnValue(undefined);
      activePlanSummaryMock.mockReturnValue(null);
      activeSubagentSummaryMock.mockReturnValue(null);
      currentTurnPlanFromMessagesMock.mockReturnValue([{ label: "Persisted", status: "in_progress" }]);

      const ended = renderHook({ live: makeLive({ ended: true }) });
      expect(ended.card).toBeUndefined();
      expect(ended.phrases).toBeUndefined();
    });
  });
});
