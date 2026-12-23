// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import type { ActivityEntry } from "@/lib/activity";
import type { Bot, Message, Task } from "@/state/store";
import type { RuntimeEvent } from "../../shared/runtime-events";

type ActivityResponse = { entries: ActivityEntry[]; total: number; retentionDays: number };
type PendingActivity = {
  path: string;
  signal: AbortSignal | undefined;
  resolve: (value: ActivityResponse) => void;
  reject: (reason?: unknown) => void;
};

const fx = vi.hoisted(() => ({
  bots: [] as Bot[],
  dispatched: [] as unknown[],
  api: vi.fn(),
  opened: [] as unknown[],
}));

vi.mock("@/state/store-select", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreSelect(await importOriginal()));
vi.mock("@/state/store-ref", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreRef(await importOriginal()));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => true }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: (...args: unknown[]) => fx.api(...args),
    openThread: (_dispatch: unknown, target: unknown) => { fx.opened.push(target); },
    useStore: () => ({
      state: { ...original.initialState, bots: fx.bots },
      dispatch: (action: unknown) => fx.dispatched.push(action),
    }),
  };
});

const { ActiveWorkersStrip, sameActiveWorkers } = await import("./ActiveWorkersStrip");
const { ActivitySection } = await import("./ActivitySection");
const { HandoffReply } = await import("./HandoffReply");
const { SettingsSearchField } = await import("./settings/SettingsNavSearch");
const { noteTurnEvent, resetTurnLive } = await import("@/state/turn-status");

type ActiveWorkerItem = Parameters<typeof sameActiveWorkers>[0][number];
let host: HTMLDivElement;
let root: Root;

const makeTask = (over: Partial<Task>): Task => ({ threadId: "t-1", title: "Task", createdAt: 1, ...over });
const makeBot = (id: string, name: string, tasks: Task[]): Bot => ({
  id, name, threadId: tasks[0]?.threadId ?? "main", title: "", description: "", color: "green",
  notifications: true, unread: false, modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
  messages: [], tasks,
});

const makeActivityEntry = (who: string, at: string): ActivityEntry => ({
  type: "approval", at, who, what: "user-approved", source: "user", bot: "Ops", tool: "Bash", summary: `run by ${who}`, threadId: "t1",
});

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  resetTurnLive();
  fx.bots = [];
  fx.dispatched = [];
  fx.opened = [];
  fx.api.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("#3054 & #3062 sameActiveWorkers and ActiveWorkersStrip boundaries", () => {
  it("compares active worker items including nested handoff fields", () => {
    const base: ActiveWorkerItem = {
      botId: "b1", botName: "Goutui", own: true, threadId: "w-1", title: "Build dashboard", state: "waiting", openedAt: 100,
      handoff: { id: "h-1", state: "waiting", waitingOn: { kind: "bot", name: "Writer" }, forPerson: { name: "Mira" }, at: 100 },
    };
    const equalCopy: ActiveWorkerItem = {
      ...base, handoff: { ...base.handoff!, waitingOn: { kind: "bot", name: "Writer" }, forPerson: { name: "Mira" } },
    };

    expect(sameActiveWorkers([base], [equalCopy])).toBe(true);
    expect(sameActiveWorkers([base], [])).toBe(false);
    expect(sameActiveWorkers([base], [{ ...base, state: "working" }])).toBe(false);
    expect(sameActiveWorkers([base], [{ ...base, title: "Renamed" }])).toBe(false);
    expect(sameActiveWorkers([base], [{ ...base, openedAt: 101 }])).toBe(false);
    expect(sameActiveWorkers([base], [{ ...base, handoff: { ...base.handoff!, forPerson: { name: "Mira", private: true } } }])).toBe(false);
    expect(sameActiveWorkers([base], [{ ...base, handoff: { ...base.handoff!, waitingOn: { kind: "bot", name: "Reviewer" } } }])).toBe(false);
  });

  it("links aria-controls to live plan, re-enables Stop on rejection, and hides when empty", async () => {
    let rejectStop!: (reason?: unknown) => void;
    fx.api.mockImplementation(() => new Promise((_resolve, reject) => { rejectStop = reject; }));
    fx.bots = [
      makeBot("b1", "Goutui", [
        makeTask({ threadId: "main", title: "Main chat", busy: false }),
        makeTask({
          threadId: "w-1", title: "Auth Dashboard", busy: true, activity: "working",
          handoff: { id: "assign-1", state: "working", at: 10 },
          openedBy: { botId: "b1", name: "Goutui", threadId: "main", kind: "work", at: 10 },
        }),
      ]),
    ];

    act(() => {
      noteTurnEvent({
        eventId: "e1", provider: "harness", threadId: "w-1", turnId: "t1", createdAt: new Date().toISOString(),
        type: "turn.progress", activity: "tool",
        plan: [{ label: "Create repo", status: "completed" }, { label: "Wire auth", status: "in_progress" }],
      } as RuntimeEvent);
    });

    await act(async () => { root.render(createElement(ActiveWorkersStrip, { botId: "b1", threadId: "main" })); });

    const toggleBtn = host.querySelector<HTMLButtonElement>('[data-active-worker-toggle="w-1"]')!;
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-active-worker-plan="w-1"]')).toBeNull();

    await act(async () => { toggleBtn.click(); });
    const planBox = host.querySelector<HTMLElement>('[data-active-worker-plan="w-1"]');
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(planBox?.id).toBeTruthy();
    expect(planBox?.id).toBe(toggleBtn.getAttribute("aria-controls"));

    const stopBtn = host.querySelector<HTMLButtonElement>('[data-active-worker-stop="w-1"]')!;
    expect(stopBtn.disabled).toBe(false);
    await act(async () => { stopBtn.click(); });
    expect(stopBtn.disabled).toBe(true);

    await act(async () => { rejectStop(new Error("stop failed")); await Promise.resolve(); });
    expect(stopBtn.disabled).toBe(false);

    fx.bots = [makeBot("b1", "Goutui", [makeTask({ threadId: "main", title: "Main chat", busy: false })])];
    await act(async () => { root.render(createElement(ActiveWorkersStrip, { botId: "b1", threadId: "main" })); });
    expect(host.querySelector("[data-active-workers-strip]")).toBeNull();
  });
});

describe("#3061 SettingsSearchField Escape/IME & ActivitySection request race", () => {
  it("guards Escape during IME composition, clears non-empty query, and closes when empty", async () => {
    const onQuery = vi.fn();
    const onClose = vi.fn();
    const onFirst = vi.fn();
    const bodyKeyDown = vi.fn();
    document.body.addEventListener("keydown", bodyKeyDown);

    try {
      await act(async () => { root.render(createElement(SettingsSearchField, { query: "vault", onQuery, onClose, onFirst })); });
      const input = host.querySelector<HTMLInputElement>("input[data-settings-search]")!;

      await act(async () => {
        const composing = new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true });
        const webkitIme = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        Object.defineProperty(webkitIme, "keyCode", { value: 229 });
        input.dispatchEvent(composing);
        input.dispatchEvent(webkitIme);
      });
      expect(onQuery).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();

      bodyKeyDown.mockClear();
      let clearEsc!: KeyboardEvent;
      await act(async () => {
        clearEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        input.dispatchEvent(clearEsc);
      });
      expect(clearEsc.defaultPrevented).toBe(true);
      expect(bodyKeyDown).not.toHaveBeenCalled();
      expect(onQuery).toHaveBeenCalledWith("");
      expect(onClose).not.toHaveBeenCalled();

      onQuery.mockClear();
      await act(async () => { root.render(createElement(SettingsSearchField, { query: "", onQuery, onClose, onFirst })); });
      await act(async () => {
        host.querySelector<HTMLInputElement>("input[data-settings-search]")!
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      document.body.removeEventListener("keydown", bodyKeyDown);
    }
  });

  it("aborts superseded ActivitySection requests, ignores stale results/errors, and aborts on unmount", async () => {
    vi.useFakeTimers();
    const pending: PendingActivity[] = [];
    fx.api.mockImplementation((path: string, init?: { signal?: AbortSignal }) =>
      new Promise<ActivityResponse>((resolve, reject) => { pending.push({ path, signal: init?.signal, resolve, reject }); }),
    );

    await act(async () => { root.render(createElement(ActivitySection)); });
    await act(async () => { vi.advanceTimersByTime(250); });
    expect(pending).toHaveLength(1);
    const reqA = pending[0]!;
    expect(reqA.signal?.aborted).toBe(false);

    await act(async () => { setInputValue(host.querySelector<HTMLInputElement>("input")!, "ada"); });
    await act(async () => { vi.advanceTimersByTime(250); });
    expect(pending).toHaveLength(2);
    const reqB = pending[1]!;
    expect(reqA.signal?.aborted).toBe(true);
    expect(reqB.signal?.aborted).toBe(false);

    await act(async () => {
      reqB.resolve({ entries: [makeActivityEntry("ada@example.test", "2026-12-23T10:00:00.000Z")], total: 1, retentionDays: 90 });
      await Promise.resolve();
    });
    expect(host.textContent).toContain("ada@example.test");

    await act(async () => {
      reqA.resolve({ entries: [makeActivityEntry("stale@example.test", "2026-12-22T10:00:00.000Z")], total: 99, retentionDays: 30 });
      await Promise.resolve();
    });
    expect(host.textContent).toContain("ada@example.test");
    expect(host.textContent).not.toContain("stale@example.test");

    await act(async () => { setInputValue(host.querySelector<HTMLInputElement>("input")!, "grace"); });
    await act(async () => { vi.advanceTimersByTime(250); });
    const reqC = pending[2]!;
    await act(async () => { setInputValue(host.querySelector<HTMLInputElement>("input")!, "linus"); });
    await act(async () => { vi.advanceTimersByTime(250); });
    const reqD = pending[3]!;
    expect(reqC.signal?.aborted).toBe(true);
    expect(reqD.signal?.aborted).toBe(false);

    await act(async () => {
      reqC.reject(new Error("stale failure"));
      await Promise.resolve();
    });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toContain("stale failure");

    await act(async () => { root.unmount(); });
    expect(reqD.signal?.aborted).toBe(true);
    await act(async () => {
      reqD.resolve({ entries: [makeActivityEntry("after-unmount@example.test", "2026-12-23T11:00:00.000Z")], total: 1, retentionDays: 90 });
      await Promise.resolve();
    });
    expect(host.innerHTML).toBe("");
  });
});

describe("#3064 HandoffReply compact single-line request strip", () => {
  const baseRequest = (over: Partial<Message>): Message => ({
    id: "h1-req", role: "bot", kind: "activity", at: 1,
    roomRequest: { id: "h1", phase: "request" }, tool: { name: "Sent to Mira", ok: true }, ...over,
  });

  const renderReply = async (message: Message, threadId = "chief-main") => {
    await act(async () => {
      root.render(createElement(HandoffReply, { message, threadId, children: createElement("span", null, "Sent to Mira") }));
    });
  };

  it("omits compact strip for audio-only requests without doneWhen", async () => {
    await renderReply(baseRequest({ attachments: [{ kind: "audio", path: "/data/attachments/memo.mp3", mime: "audio/mpeg" }] }));
    expect(host.querySelector("[data-handoff-compact]")).toBeNull();
    expect(host.querySelector("[data-handoff-files-badge]")).toBeNull();
  });

  it("renders filename vs count badge, toggles hidden details, and links aria-controls", async () => {
    const report = { kind: "file" as const, path: "/data/attachments/1f0c.pdf", mime: "application/pdf", name: "report.pdf" };
    const spec = { kind: "file" as const, path: "/data/attachments/2a1b.md", mime: "text/markdown", name: "spec.md" };

    await renderReply(baseRequest({ attachments: [report] }));
    expect(host.querySelector("[data-handoff-compact]")).not.toBeNull();
    expect(host.querySelector("[data-handoff-files-badge]")?.textContent).toContain("report.pdf");

    await renderReply(baseRequest({ attachments: [report, spec], doneWhen: "all checks pass" }));
    const badge = host.querySelector<HTMLButtonElement>("[data-handoff-files-badge]")!;
    const doneBtn = host.querySelector<HTMLButtonElement>("[data-handoff-done-when]")!;
    expect(badge.textContent).toContain(t("attach.galleryCount", { count: 2 }));
    expect(badge.getAttribute("aria-expanded")).toBe("false");
    expect(doneBtn.getAttribute("aria-expanded")).toBe("false");

    const detailsId = badge.getAttribute("aria-controls")!;
    expect(detailsId).toBeTruthy();
    expect(doneBtn.getAttribute("aria-controls")).toBe(detailsId);
    const details = host.querySelector<HTMLElement>(`#${CSS.escape(detailsId)}`)!;
    expect(details.hidden).toBe(true);

    await act(async () => { badge.click(); });
    expect(badge.getAttribute("aria-expanded")).toBe("true");
    expect(doneBtn.getAttribute("aria-expanded")).toBe("true");
    expect(details.hidden).toBe(false);
    expect(details.querySelector("[data-handoff-files]")).not.toBeNull();
    expect(details.textContent).toContain("Done when: all checks pass");

    await act(async () => { doneBtn.click(); });
    expect(badge.getAttribute("aria-expanded")).toBe("false");
    expect(details.hidden).toBe(true);
  });

  it("uses data-handoff-reply layout rather than compact strip for result replies", async () => {
    await renderReply({
      id: "h1-res", role: "bot", kind: "activity", at: 2,
      roomRequest: { id: "h1", phase: "result" }, tool: { name: "Mira replied", ok: true, output: "Done." },
      doneWhen: "ignored on result",
      attachments: [{ kind: "file", path: "/data/attachments/out.txt", mime: "text/plain", name: "out.txt" }],
    });
    expect(host.querySelector('[data-handoff-reply="h1"]')).not.toBeNull();
    expect(host.querySelector("[data-handoff-compact]")).toBeNull();
  });
});
