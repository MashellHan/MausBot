// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RawPresentation } from "@/lib/raw-presentation";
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

const { ActiveWorkersStrip, sameActiveWorkers, selectActiveWorkers, workersHeading } = await import("./ActiveWorkersStrip");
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
});
