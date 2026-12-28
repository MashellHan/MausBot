// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { Bot, Message, Task } from "@/state/store";
import {
  PwaQuickFilterBar,
  PwaQuickFilterList,
  classifyBotForQuickFilter,
  filterBotsByQuickFilter,
  summarizeQuickFilter,
  type PwaQuickFilter,
} from "./PwaQuickFilterBar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const makeTask = (over: Partial<Task> = {}): Task => ({
  threadId: "t-main",
  title: "Main",
  createdAt: 10,
  ...over,
});

const makeBot = (id: string, name: string, over: Partial<Bot> = {}): Bot => ({
  id,
  name,
  threadId: `${id}-main`,
  title: "",
  description: "",
  color: "green",
  notifications: true,
  unread: false,
  modelSelection: { instanceId: "codex", model: "gpt-6.2-sol" },
  messages: [],
  tasks: [makeTask({ threadId: `${id}-main`, createdAt: 10 })],
  ...over,
});

describe("PwaQuickFilterBar", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    setLocale("en");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    setLocale("en");
  });

  it("classifies bots into Needs You and Running and sorts Needs You by urgency (waiting > failed > unread)", () => {
    const approvalMsg: Message = {
      id: "m-app",
      role: "bot",
      kind: "options",
      at: 100,
      card: {
        requestId: "req-1",
        tool: "Bash",
        title: "Run command",
        options: ["Allow", "Deny"],
      } as Message["card"],
    };
    const failedMsg: Message = {
      id: "m-fail",
      role: "bot",
      kind: "activity",
      at: 90,
      text: "Tool failed",
      tool: { id: "tool-1", name: "Bash", ok: false },
    };

    const unreadBot = makeBot("b-unread", "Unread Bot", {
      unread: true,
      tasks: [makeTask({ threadId: "b-unread-main", unread: true, updatedAt: 500 })],
    });
    const failedBot = makeBot("b-failed", "Failed Bot", {
      messages: [failedMsg],
      tasks: [makeTask({ threadId: "b-failed-main", updatedAt: 200 })],
    });
    const waitingBot = makeBot("b-wait", "Waiting Bot", {
      busy: true,
      activity: "waiting-on-you",
      messages: [approvalMsg],
      tasks: [
        makeTask({ threadId: "b-wait-main", updatedAt: 100 }),
        makeTask({ threadId: "b-wait-sub", busy: true, activity: "waiting-on-you", updatedAt: 120 }),
      ],
    });
    const runningBot = makeBot("b-run", "Running Bot", {
      busy: true,
      activity: "working",
      tasks: [makeTask({ threadId: "b-run-main", busy: true, activity: "working", updatedAt: 300 })],
    });
    const idleBot = makeBot("b-idle", "Idle Bot");

    const bots = [idleBot, unreadBot, runningBot, failedBot, waitingBot];
    const summary = summarizeQuickFilter(bots, {});
    expect(summary.needsYouCount).toBe(3);
    expect(summary.runningCount).toBe(1);

    const needsYou = filterBotsByQuickFilter(bots, {}, "needs-you");
    expect(needsYou.map((entry) => entry.bot.id)).toEqual(["b-wait", "b-failed", "b-unread"]);
    expect(needsYou[0]!.reasonLabel).toBe("Approval needed");
    expect(needsYou[0]!.targetThreadId).toBe("b-wait-sub");
    expect(needsYou[0]!.focusWait).toBe(true);
    expect(needsYou[1]!.reasonLabel).toBe("Failed");
    expect(needsYou[2]!.reasonLabel).toBe("Unread");

    const running = filterBotsByQuickFilter(bots, {}, "running");
    expect(running.map((entry) => entry.bot.id)).toEqual(["b-run"]);
  });

  it("renders segmented counts, dispatches tab switches, and shows a quiet empty state with reset", () => {
    const onChange = vi.fn();
    const onReset = vi.fn();
    const onSelect = vi.fn();

    const draw = (filter: PwaQuickFilter, needsYouCount: number, runningCount: number) => {
      act(() => {
        root.render(
          createElement("div", null,
            createElement(PwaQuickFilterBar, { filter, needsYouCount, runningCount, onChange }),
            filter !== "all"
              ? createElement(PwaQuickFilterList, {
                  filter,
                  entries: needsYouCount > 0 ? [classifyBotForQuickFilter(makeBot("b1", "Scout", { unread: true }), {})] : [],
                  onSelect,
                  onReset,
                })
              : null,
          ),
        );
      });
    };

    draw("all", 2, 1);
    expect(host.querySelector('[data-pwa-quick-filter-count="needs-you"]')?.textContent).toBe("2");
    expect(host.querySelector('[data-pwa-quick-filter-count="running"]')?.textContent).toBe("1");

    act(() => {
      host.querySelector<HTMLButtonElement>('[data-pwa-quick-filter="needs-you"]')!.click();
    });
    expect(onChange).toHaveBeenCalledWith("needs-you");

    draw("needs-you", 0, 1);
    expect(host.querySelector('[data-pwa-quick-filter-empty="needs-you"]')?.textContent).toContain(
      "Nothing needs your attention right now.",
    );
    act(() => {
      host.querySelector<HTMLButtonElement>("[data-pwa-quick-filter-reset]")!.click();
    });
    expect(onReset).toHaveBeenCalledTimes(1);

    draw("needs-you", 1, 0);
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-pwa-quick-filter-item="b1"]')!.click();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]![0].bot.id).toBe("b1");
  });
});
