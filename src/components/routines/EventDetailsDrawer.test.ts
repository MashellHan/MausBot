// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group } from "@/state/store";
import type { Routine, RoutineRun } from "@/lib/routines";

const fixture = vi.hoisted(() => ({
  state: {} as Partial<AppState>,
  dispatch: vi.fn(),
  api: vi.fn(),
  advanced: false,
  showThreads: true,
}));

vi.mock("@/lib/interface-mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => fixture.advanced,
}));

vi.mock("@/lib/thread-preferences", () => ({
  useShowThreads: () => fixture.showThreads,
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: fixture.api,
    useStore: () => ({
      state: { ...original.initialState, ...fixture.state },
      dispatch: fixture.dispatch,
    }),
  };
});

const { AttachmentChips, EventDetails, PausedList } = await import("./EventDetailsDrawer");

const atlas: Bot = {
  id: "atlas",
  threadId: "atlas-main",
  mainThreadId: "atlas-main",
  name: "Atlas",
  title: "Ops",
  description: "",
  color: "green",
  notifications: true,
  unread: false,
  busy: false,
  messages: [],
  modelSelection: { instanceId: "test", model: "test" },
  tasks: [{ threadId: "atlas-main", title: "Main", createdAt: 1 }],
};

const room: Group = {
  id: "room-ops",
  threadId: "room-ops-main",
  name: "Ops room",
  memberIds: ["atlas"],
  defaultResponder: { kind: "mentions" },
  bulletin: "",
  unread: false,
  createdAt: 1,
  messages: [],
  tasks: [{ threadId: "room-ops-main", title: "Main", createdAt: 1 }],
};

const routine: Routine = {
  id: "rt-1",
  name: "Morning standup",
  prompt: "Summarize open blockers.",
  target: "bot",
  botId: "atlas",
  runOn: "maus",
  enabled: true,
  schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] },
  durationMinutes: 30,
  nextRunAt: 1_700_000_000_000,
  createdAt: 1,
  updatedAt: 1,
};

let host: HTMLDivElement;
let root: Root;

const render = (element: ReturnType<typeof createElement>) => flushSync(() => root.render(element));
const settle = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
  fixture.advanced = false;
  fixture.showThreads = true;
  fixture.state = { bots: [atlas], groups: [room], routines: [routine], routineRuns: [] };
  fixture.dispatch.mockReset();
  fixture.api.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe("AttachmentChips", () => {
  it("renders attachment names and invokes onRemove when removable", () => {
    const onRemove = vi.fn();
    render(
      createElement(AttachmentChips, {
        attachments: [{ id: "att-1", name: "agenda.md", kind: "file", path: "/tmp/agenda.md", size: 128 }],
        onRemove,
      }),
    );

    expect(host.textContent).toContain("agenda.md");
    const removeButton = host.querySelector("button") as HTMLButtonElement;
    flushSync(() => removeButton.click());
    expect(onRemove).toHaveBeenCalledWith("att-1");
  });
});

describe("EventDetails", () => {
  it("dispatches runRoutine on Run now and patches enabled state on Pause", async () => {
    fixture.api.mockResolvedValue({ routine: { ...routine, enabled: false } });
    const onClose = vi.fn();

    render(
      createElement(EventDetails, {
        item: { kind: "routine", id: routine.id, at: 1_700_000_000_000, durationMinutes: 30, routine, run: null },
        bots: [atlas],
        onClose,
        onEdit: vi.fn(),
        onCallChanged: vi.fn(),
        onOpenRoom: vi.fn(),
      }),
    );

    const buttons = () => [...host.querySelectorAll("button")] as HTMLButtonElement[];
    const runNow = buttons().find((btn) => btn.textContent?.includes("Run now"))!;
    flushSync(() => runNow.click());
    expect(fixture.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "runRoutine",
        routineId: "rt-1",
      }),
    );

    const runCall = fixture.dispatch.mock.calls[0]![0] as { onSettled?: () => void };
    flushSync(() => runCall.onSettled?.());

    const pause = buttons().find((btn) => btn.textContent?.includes("Pause"))!;
    flushSync(() => pause.click());
    await settle();

    expect(fixture.api).toHaveBeenCalledWith("/api/routines/rt-1", {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "routinePatched",
      routine: { ...routine, enabled: false },
    });
  });

  it("cancels an active run and shows an alert when the API fails", async () => {
    const activeRun: RoutineRun = {
      id: "run-9",
      routineId: routine.id,
      routineName: routine.name,
      target: "bot",
      botId: atlas.id,
      runOn: "maus",
      scheduledFor: 1_700_000_000_000,
      createdAt: 1_700_000_000_000,
      status: "running",
      manual: true,
    };
    fixture.state = { bots: [atlas], groups: [room], routines: [routine], routineRuns: [activeRun] };
    fixture.api.mockRejectedValue(new Error("Cancel rejected"));

    render(
      createElement(EventDetails, {
        item: { kind: "routine", id: activeRun.id, at: activeRun.scheduledFor, durationMinutes: 30, routine, run: activeRun },
        bots: [atlas],
        onClose: vi.fn(),
        onEdit: vi.fn(),
        onCallChanged: vi.fn(),
        onOpenRoom: vi.fn(),
      }),
    );

    const cancelButton = [...host.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Cancel"),
    ) as HTMLButtonElement;
    expect(cancelButton).toBeDefined();

    flushSync(() => cancelButton.click());
    await settle();

    expect(fixture.api).toHaveBeenCalledWith("/api/routine-runs/run-9/cancel", { method: "POST" });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Cancel rejected");
  });
});

describe("PausedList", () => {
  it("resumes a paused routine, opens its room, and triggers edit", () => {
    const pausedGoal: Routine = {
      ...routine,
      id: "rt-goal",
      name: "Nightly QA",
      target: "room-goal",
      groupId: room.id,
      enabled: false,
    };
    const onClose = vi.fn();
    const onEdit = vi.fn();
    const onOpenRoom = vi.fn();

    render(
      createElement(PausedList, {
        routines: [pausedGoal],
        bots: [atlas],
        groups: [room],
        onClose,
        onEdit,
        onOpenRoom,
      }),
    );

    const buttons = [...host.querySelectorAll("button")] as HTMLButtonElement[];
    const resume = buttons.find((btn) => btn.textContent === "Resume")!;
    flushSync(() => resume.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "updateRoutine",
      routineId: "rt-goal",
      patch: { enabled: true },
    });

    const edit = buttons.find((btn) => btn.textContent === "Edit")!;
    flushSync(() => edit.click());
    expect(onEdit).toHaveBeenCalledWith(pausedGoal);

    const openRoom = buttons.find((btn) => btn.textContent === "Group")!;
    flushSync(() => openRoom.click());
    expect(onOpenRoom).toHaveBeenCalledWith("room-ops");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
