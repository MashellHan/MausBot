// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RawPresentation } from "@/lib/raw-presentation";
import { setLocale } from "@/lib/i18n";
import type { Bot, Task } from "@/state/store";
import type { RuntimeEvent } from "../../shared/runtime-events";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  bots: [] as Bot[],
  dispatched: [] as unknown[],
  apiCalls: [] as Array<{ path: string; init?: RequestInit }>,
  opened: [] as unknown[],
}));

vi.mock("@/state/store-select", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreSelect(await importOriginal()));
vi.mock("@/state/store-ref", () => ({ useStoreRef: () => ({ dispatch: (action: unknown) => fixture.dispatched.push(action), state: () => ({ bots: fixture.bots }) }) }));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => true }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: (path: string, init?: RequestInit) => {
      fixture.apiCalls.push({ path, init });
      return Promise.resolve({ ok: true });
    },
    openThread: (_dispatch: unknown, target: unknown) => {
      fixture.opened.push(target);
    },
    useStore: () => ({
      state: { ...original.initialState, bots: fixture.bots },
      dispatch: (action: unknown) => fixture.dispatched.push(action),
    }),
  };
});

const { ActiveWorkersStrip, WorkerRow, sameActiveWorkers, selectActiveWorkers, workersHeading } = await import("./ActiveWorkersStrip");
const { noteTurnEvent, resetTurnLive } = await import("@/state/turn-status");

let host: HTMLDivElement;
let root: Root;

const makeTask = (over: Partial<Task>): Task => ({
  threadId: "t-1",
  title: "Task",
  createdAt: 1,
  ...over,
});

const makeBot = (id: string, name: string, tasks: Task[]): Bot => ({
  id,
  name,
  threadId: tasks[0]?.threadId ?? "main",
  title: "",
  description: "",
  color: "green",
  notifications: true,
  unread: false,
  modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
  messages: [],
  tasks,
});

beforeEach(() => {
  setLocale("en");
  resetTurnLive();
  fixture.bots = [];
  fixture.dispatched = [];
  fixture.apiCalls = [];
  fixture.opened = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  setLocale("en");
});

describe("ActiveWorkersStrip", () => {
  it("lists multiple parallel worker threads with live step-plan progress, expand, open and per-worker stop", async () => {
    const parent = makeBot("b1", "Goutui", [
      makeTask({ threadId: "main", title: "Main chat", busy: false }),
      makeTask({
        threadId: "w-1",
        title: "Auth Dashboard",
        busy: true,
        activity: "working",
        handoff: { id: "assign-1", state: "working", at: 10 },
        openedBy: { botId: "b1", name: "Goutui", threadId: "main", kind: "work", at: 10 },
      }),
      makeTask({
        threadId: "w-2",
        title: "Guangxi Photos",
        busy: true,
        activity: "working",
        openedBy: { botId: "b1", name: "Goutui", parentThreadId: "main", at: 20 },
      }),
      makeTask({
        threadId: "w-done",
        title: "Old finished",
        busy: false,
        activity: "idle",
        openedBy: { botId: "b1", name: "Goutui", threadId: "main", at: 5 },
      }),
    ]);
    const helper = makeBot("b2", "Designer", [
      makeTask({
        threadId: "w-3",
        title: "Poster layout",
        busy: false,
        handoff: { id: "assign-3", state: "claimed", at: 30 },
        openedBy: { botId: "b1", name: "Goutui", threadId: "main", kind: "work", at: 30 },
      }),
    ]);
    fixture.bots = [parent, helper];

    expect(selectActiveWorkers(fixture.bots, "b1", "main").map((w) => w.threadId)).toEqual(["w-1", "w-2", "w-3"]);

    act(() => {
      noteTurnEvent({
        eventId: "e1",
        provider: "harness",
        threadId: "w-1",
        turnId: "t1",
        createdAt: new Date().toISOString(),
        type: "turn.progress",
        activity: "tool",
        plan: [
          { label: "Create GitHub repo", status: "completed" },
          { label: "Build dashboard", activeLabel: "Building dashboard", status: "in_progress" },
          { label: "Verify mobile auth", status: "pending" },
        ],
      } as RuntimeEvent);
      noteTurnEvent({
        eventId: "e2",
        provider: "harness",
        threadId: "w-2",
        turnId: "t2",
        createdAt: new Date().toISOString(),
        type: "turn.progress",
        activity: "tool",
        plan: [
          { label: "Search Xiaohongshu", status: "in_progress" },
          { label: "Review Guangxi photos", status: "pending" },
        ],
      } as RuntimeEvent);
    });

    act(() => root.render(createElement(ActiveWorkersStrip, { botId: "b1", threadId: "main" })));

    expect(host.textContent).toContain("2 running · 1 queued");
    expect(host.querySelector('[data-active-worker-status="w-1"]')?.textContent).toBe("Building dashboard (2/3)");
    expect(host.querySelector('[data-active-worker-status="w-2"]')?.textContent).toBe("Search Xiaohongshu (1/2)");
    expect(host.querySelector('[data-active-worker="w-3"]')?.textContent).toContain("Designer · Poster layout");

    // Expand worker 1's full plan checklist and check aria-controls + reduced-motion/focus-visible classes.
    const toggleBtn = host.querySelector<HTMLButtonElement>('[data-active-worker-toggle="w-1"]');
    expect(toggleBtn?.getAttribute("aria-controls")).toBeTruthy();
    expect(toggleBtn?.className).toContain("focus-visible:outline-2");
    act(() => toggleBtn?.click());
    const planBox = host.querySelector<HTMLElement>('[data-active-worker-plan="w-1"]');
    expect(planBox?.id).toBe(toggleBtn?.getAttribute("aria-controls"));
    expect(planBox?.textContent).toContain("Create GitHub repo");
    expect(planBox?.textContent).toContain("Verify mobile auth");
    expect(host.querySelector('[data-active-worker="w-1"]')?.className).toContain("motion-reduce:transition-none");

    // Selector equality keeps stable references when active worker fields have not changed.
    const first = selectActiveWorkers(fixture.bots, "b1", "main");
    const second = selectActiveWorkers(fixture.bots, "b1", "main");
    expect(sameActiveWorkers(first, second)).toBe(true);
    expect(sameActiveWorkers(first, [{ ...second[0]!, state: "waiting" }, ...second.slice(1)])).toBe(false);

    // Click worker 2 opens its thread.
    act(() => host.querySelector<HTMLButtonElement>('[data-active-worker-open="w-2"]')?.click());
    expect(fixture.opened).toEqual([{ botId: "b1", threadId: "w-2" }]);

    // Stop worker 1 calls handoff stop; stop worker 2 calls interrupt.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-active-worker-stop="w-1"]')?.click();
      host.querySelector<HTMLButtonElement>('[data-active-worker-stop="w-2"]')?.click();
      await Promise.resolve();
    });
    expect(fixture.apiCalls).toEqual([
      { path: "/api/threads/main/job/assign-1/stop", init: { method: "POST" } },
      { path: "/api/bots/b1/interrupt", init: { method: "POST", body: JSON.stringify({ threadId: "w-2" }) } },
    ]);
  });

  it("uses accurate headings for parallel, mixed running/waiting, and single waiting/queued workers", () => {
    const item = (state: "working" | "waiting" | "queued", idx: number) => ({
      botId: "b1",
      botName: "Goutui",
      own: true,
      threadId: `w-${idx}`,
      title: `Task ${idx}`,
      state,
      openedAt: idx,
    });
    expect(workersHeading([item("working", 1)])).toBe("1 task running in background");
    expect(workersHeading([item("waiting", 1)])).toBe("1 task waiting in background");
    expect(workersHeading([item("queued", 1)])).toBe("1 task queued in background");
    expect(workersHeading([item("working", 1), item("working", 2)])).toBe("2 tasks running in parallel");
    expect(workersHeading([item("working", 1), item("waiting", 2)])).toBe("1 running · 1 waiting");
    expect(workersHeading([item("waiting", 1), item("waiting", 2)])).toBe("2 waiting");
  });

  it("collapses multiple workers into a single expandable summary bar in raw mode, and renders one inline row for a single worker", () => {
    const parent = makeBot("b1", "Goutui", [
      makeTask({ threadId: "main", title: "Main chat", busy: false }),
      makeTask({
        threadId: "w-1",
        title: "Signpost Local",
        busy: true,
        activity: "working",
        handoff: { id: "assign-1", state: "working", at: 10 },
        openedBy: { botId: "b1", name: "Goutui", threadId: "main", at: 10 },
      }),
      makeTask({
        threadId: "w-2",
        title: "XHS Integration",
        busy: false,
        handoff: { id: "assign-2", state: "waiting", waitingOn: { kind: "bot", name: "MausBot" }, at: 20 },
        openedBy: { botId: "b1", name: "Goutui", threadId: "main", at: 20 },
      }),
    ]);
    fixture.bots = [parent];

    act(() => root.render(createElement(RawPresentation, { value: true }, createElement(ActiveWorkersStrip, { botId: "b1", threadId: "main" }))));

    const toggle = host.querySelector<HTMLButtonElement>("[data-active-workers-raw-toggle]");
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(toggle?.textContent).toContain("1 running · 1 waiting");
    expect(toggle?.textContent).toContain("Signpost Local");
    expect(host.querySelector('[data-active-worker="w-2"]')).toBeNull();

    act(() => toggle?.click());
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector('[data-active-worker="w-1"]')).not.toBeNull();
    expect(host.querySelector('[data-active-worker="w-2"]')).not.toBeNull();

    // Single worker in raw mode renders directly in one compact row without a separate heading line.
    fixture.bots = [makeBot("b1", "Goutui", [parent.tasks![0]!, parent.tasks![1]!])];
    act(() => root.render(createElement(RawPresentation, { value: true }, createElement(ActiveWorkersStrip, { botId: "b1", threadId: "main" }))));
    expect(host.querySelector("[data-active-workers-raw-toggle]")).toBeNull();
    expect(host.querySelector('[data-active-worker="w-1"]')).not.toBeNull();
    expect(host.textContent).not.toContain("1 task running in background");
  });

  it("renders nothing when no active child workers belong to this thread", () => {
    fixture.bots = [makeBot("b1", "Goutui", [makeTask({ threadId: "main", title: "Main" })])];
    act(() => root.render(createElement(ActiveWorkersStrip, { botId: "b1", threadId: "main" })));
    expect(host.querySelector("[data-active-workers-strip]")).toBeNull();
  });

  it("ticks MM:SS and H:MM:SS from server startedAt without resetting on step updates, expand/collapse, remount, or re-rendering parent", () => {
    vi.useFakeTimers();
    const baseNow = 1_700_000_000_000;
    vi.setSystemTime(baseNow + 754_000); // 12m 34s after baseNow

    const parent = makeBot("b1", "Goutui", [
      makeTask({ threadId: "main", title: "Main chat", busy: false }),
      makeTask({
        threadId: "w-live",
        title: "Snow trail map alignment",
        busy: true,
        activity: "working",
        handoff: { id: "assign-live", state: "working", at: baseNow + 1_000, startedAt: baseNow },
        openedBy: { botId: "b1", name: "Goutui", threadId: "main", at: baseNow },
      }),
      makeTask({
        threadId: "w-long",
        title: "Long multi-hour audit",
        busy: true,
        activity: "working",
        handoff: { id: "assign-long", state: "working", at: baseNow, startedAt: baseNow - 3_000_000 }, // 1h 02m 34s
        openedBy: { botId: "b1", name: "Goutui", threadId: "main", at: baseNow - 3_000_000 },
      }),
    ]);
    fixture.bots = [parent];

    let parentRenders = 0;
    function Harness() {
      parentRenders += 1;
      return createElement(ActiveWorkersStrip, { botId: "b1", threadId: "main" });
    }

    setLocale("zh");
    act(() => root.render(createElement(Harness)));
    expect(parentRenders).toBe(1);
    const liveTimer = () => host.querySelector<HTMLElement>('[data-active-worker-timer="w-live"]');
    const longTimer = () => host.querySelector<HTMLElement>('[data-active-worker-timer="w-long"]');
    expect(liveTimer()?.textContent).toBe("已用 12:34");
    expect(longTimer()?.textContent).toBe("已用 1:02:34");

    // Advance 5 seconds: timers advance directly via DOM ref with zero parent React re-renders.
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(liveTimer()?.textContent).toBe("已用 12:39");
    expect(longTimer()?.textContent).toBe("已用 1:02:39");
    expect(parentRenders).toBe(1);

    // Plan step updates & expand/collapse keep the same cumulative elapsed clock (no reset).
    act(() => {
      noteTurnEvent({
        eventId: "step-1",
        provider: "harness",
        threadId: "w-live",
        turnId: "t-live",
        createdAt: new Date(baseNow + 759_000).toISOString(),
        type: "turn.progress",
        activity: "tool",
        plan: [
          { label: "Step 1", status: "completed" },
          { label: "Step 2", status: "in_progress" },
        ],
      } as RuntimeEvent);
    });
    expect(liveTimer()?.textContent).toBe("已用 12:39");
    const toggleBtn = host.querySelector<HTMLButtonElement>('[data-active-worker-toggle="w-live"]');
    act(() => toggleBtn?.click());
    expect(host.querySelector('[data-active-worker-plan="w-live"]')).not.toBeNull();
    expect(liveTimer()?.textContent).toBe("已用 12:39");
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(liveTimer()?.textContent).toBe("已用 12:41");
    act(() => toggleBtn?.click());
    expect(liveTimer()?.textContent).toBe("已用 12:41");

    // Unmount and remount (conversation switch / reload / SSE reconnect) resumes from real startedAt.
    act(() => root.unmount());
    vi.advanceTimersByTime(10_000);
    root = createRoot(host);
    act(() => root.render(createElement(Harness)));
    expect(liveTimer()?.textContent).toBe("已用 12:51");
    expect(longTimer()?.textContent).toBe("已用 1:02:51");
  });

  it("freezes elapsed time on done, failed, and cancelled terminal workers and omits stop button", () => {
    vi.useFakeTimers();
    const start = 1_700_000_000_000;
    vi.setSystemTime(start + 500_000);

    setLocale("zh");
    const rows = [
      {
        botId: "b1", botName: "Goutui", own: true, threadId: "w-done", title: "Done job", state: "done" as const,
        handoff: { id: "a-done", state: "done" as const, at: start + 125_000, startedAt: start, endedAt: start + 125_000 },
      },
      {
        botId: "b1", botName: "Goutui", own: true, threadId: "w-fail", title: "Failed job", state: "failed" as const,
        handoff: { id: "a-fail", state: "failed" as const, at: start + 65_000, startedAt: start, endedAt: start + 65_000, why: "Timeout" },
      },
      {
        botId: "b1", botName: "Goutui", own: true, threadId: "w-cancel", title: "Cancelled job", state: "cancelled" as const,
        openedAt: start, endedAt: start + 19_000,
      },
    ];

    act(() => root.render(createElement("ul", null,
      ...rows.map((worker) => createElement(WorkerRow, { key: worker.threadId, worker, parentThreadId: "main", canStop: true })),
    )));

    expect(host.querySelector('[data-active-worker-timer="w-done"]')?.textContent).toBe("已用 02:05");
    expect(host.querySelector('[data-active-worker-timer="w-fail"]')?.textContent).toBe("已用 01:05");
    expect(host.querySelector('[data-active-worker-timer="w-cancel"]')?.textContent).toBe("已用 00:19");
    expect(host.querySelector('[data-active-worker-timer="w-done"]')?.getAttribute("data-timer-frozen")).toBe("true");
    expect(host.querySelector('[data-active-worker-stop="w-done"]')).toBeNull();
    expect(host.querySelector('[data-active-worker-stop="w-fail"]')).toBeNull();
    expect(host.querySelector('[data-active-worker-stop="w-cancel"]')).toBeNull();

    // Advancing clock must not change frozen terminal elapsed values.
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(host.querySelector('[data-active-worker-timer="w-done"]')?.textContent).toBe("已用 02:05");
    expect(host.querySelector('[data-active-worker-timer="w-fail"]')?.textContent).toBe("已用 01:05");
    expect(host.querySelector('[data-active-worker-timer="w-cancel"]')?.textContent).toBe("已用 00:19");
  });

  it("isolates repeated runs on the same thread, omits timer when timestamps are missing, and keeps narrow/long-title controls intact", () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0 + 40_000);

    // Run 1 starts at t0 -> Elapsed 00:40; missing-timestamp worker renders no timer.
    fixture.bots = [makeBot("b1", "Goutui", [
      makeTask({ threadId: "main", title: "Main chat", busy: false }),
      makeTask({
        threadId: "w-repeat",
        title: "Very Long Task Title That Should Truncate Cleanly On Narrow Mobile Screens Without Covering Controls",
        busy: true,
        activity: "working",
        handoff: { id: "run-1", state: "working", at: t0, startedAt: t0 },
        openedBy: { botId: "b1", name: "Goutui", threadId: "main", at: t0 },
      }),
      makeTask({
        threadId: "w-missing",
        title: "No timestamp task",
        createdAt: 0,
        busy: true,
        activity: "working",
        openedBy: { botId: "b1", name: "Goutui", threadId: "main", at: 0 },
      }),
    ])];

    act(() => root.render(createElement(ActiveWorkersStrip, { botId: "b1", threadId: "main" })));
    const repeatTimer = host.querySelector<HTMLElement>('[data-active-worker-timer="w-repeat"]');
    expect(repeatTimer?.textContent).toBe("Elapsed 00:40");
    expect(repeatTimer?.className).toContain("shrink-0");
    expect(repeatTimer?.className).toContain("tabular-nums");
    expect(host.querySelector('[data-active-worker-stop="w-repeat"]')).not.toBeNull();
    expect(host.querySelector('[data-active-worker-timer="w-missing"]')).toBeNull();

    // Run 2 on the same thread with a new assignment startedAt uses Run 2's own start time.
    const t1 = t0 + 35_000;
    fixture.bots = [makeBot("b1", "Goutui", [
      makeTask({ threadId: "main", title: "Main chat", busy: false }),
      makeTask({
        threadId: "w-repeat",
        title: "Very Long Task Title That Should Truncate Cleanly On Narrow Mobile Screens Without Covering Controls",
        busy: true,
        activity: "working",
        handoff: { id: "run-2", state: "working", at: t1, startedAt: t1 },
        openedBy: { botId: "b1", name: "Goutui", threadId: "main", at: t0 },
      }),
    ])];
    act(() => root.render(createElement(ActiveWorkersStrip, { botId: "b1", threadId: "main" })));
    expect(host.querySelector('[data-active-worker-timer="w-repeat"]')?.textContent).toBe("Elapsed 00:05");
  });

  it("includes idle child threads waiting on teammates and surfaces grandchild teammate targets for direct jump", () => {
    const parent = makeBot("b1", "Goutui", [
      makeTask({ threadId: "main", title: "Main chat", busy: false }),
      makeTask({
        threadId: "child-wait",
        title: "Release checklist",
        busy: false,
        activity: "idle",
        waitingForTeammates: true,
        openedBy: { botId: "b1", name: "Goutui", threadId: "main", at: 100 },
      }),
    ]);
    const teammate = makeBot("b2", "Lobster", [
      makeTask({
        threadId: "grandchild-wait",
        title: "Confirm deployment credentials",
        busy: true,
        activity: "waiting-on-you",
        openedBy: { botId: "b1", name: "Goutui", threadId: "child-wait", at: 200 },
      }),
      makeTask({
        threadId: "grandchild-work",
        title: "Secondary scan",
        busy: true,
        activity: "working",
        openedBy: { botId: "b1", name: "Goutui", threadId: "child-wait", at: 150 },
      }),
    ]);
    fixture.bots = [parent, teammate];

    const workers = selectActiveWorkers(fixture.bots, "b1", "main");
    expect(workers).toHaveLength(1);
    expect(workers[0]!.threadId).toBe("child-wait");
    expect(workers[0]!.state).toBe("waiting");
    expect(workers[0]!.waitingOnTeammate).toBe(true);
    // Prioritize waiting-on-you grandchild over working grandchild.
    expect(workers[0]!.downstream).toMatchObject({
      botId: "b2",
      botName: "Lobster",
      threadId: "grandchild-wait",
      state: "waiting",
    });

    act(() => root.render(createElement(ActiveWorkersStrip, { botId: "b1", threadId: "main" })));
    expect(host.querySelector('[data-active-worker-status="child-wait"]')?.textContent).toBe("Waiting on Lobster · Waiting");

    act(() => {
      host.querySelector<HTMLButtonElement>('[data-active-worker-open="child-wait"]')!.click();
    });
    expect(fixture.opened).toContainEqual({ botId: "b2", threadId: "grandchild-wait" });
  });

  it("shows a collapsible fallback strip when another same-bot thread is waiting on a teammate, deduplicating and excluding archived/closed threads", () => {
    const parent = makeBot("b1", "Goutui", [
      makeTask({ threadId: "main", title: "Main chat", busy: false }),
      makeTask({
        threadId: "other-wait",
        title: "Independent follow-up",
        busy: false,
        activity: "idle",
        waitingForTeammates: true,
        openedBy: { botId: "b3", name: "Helper", threadId: "external-parent", at: 50 },
      }),
      makeTask({
        threadId: "archived-wait",
        title: "Archived wait",
        busy: false,
        waitingForTeammates: true,
        archivedAt: 10,
      }),
      makeTask({
        threadId: "closed-wait",
        title: "Closed wait",
        busy: false,
        waitingForTeammates: true,
        closedBy: { botId: "b1", name: "Goutui", at: 20 },
      }),
    ]);
    const teammate = makeBot("b2", "Architect", [
      makeTask({
        threadId: "other-downstream",
        title: "Review PR",
        busy: true,
        activity: "working",
        openedBy: { botId: "b1", name: "Goutui", threadId: "other-wait", at: 80 },
      }),
    ]);
    fixture.bots = [parent, teammate];

    const workers = selectActiveWorkers(fixture.bots, "b1", "main");
    expect(workers.map((w) => w.threadId)).toEqual(["other-wait"]);
    expect(workers[0]!.elsewhere).toBe(true);
    expect(workers[0]!.downstream?.threadId).toBe("other-downstream");

    act(() => root.render(createElement(ActiveWorkersStrip, { botId: "b1", threadId: "main" })));
    const toggle = host.querySelector<HTMLButtonElement>("[data-active-workers-elsewhere-toggle]")!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("1 other thread waiting on a teammate");
    expect(host.querySelector('[data-active-worker="other-wait"]')).toBeNull();

    act(() => { toggle.click(); });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const rowStatus = host.querySelector('[data-active-worker-status="other-wait"]');
    expect(rowStatus?.textContent).toBe("Waiting on Architect · Working");

    act(() => {
      host.querySelector<HTMLButtonElement>('[data-active-worker-open="other-wait"]')!.click();
    });
    expect(fixture.opened).toContainEqual({ botId: "b2", threadId: "other-downstream" });
  });
});
