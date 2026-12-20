// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openPlace, resetViewHistory, stepViewHistory, useRecordViewHistory, useViewHistorySteps } from "@/hooks/use-view-history";
import { newChatThreadId } from "@/state/new-chat";
import type { Action, AppState } from "@/state/store";

type Bot = { id: string; threadId: string; switchingTo?: string };
type Room = { id: string; threadId?: string };
type TestState = Pick<AppState, "activeView" | "selectedId" | "webPanelId" | "newChat" | "forkPanel"> & { bots: Bot[]; groups: Room[] };

const baseState = (): TestState => ({
  activeView: "chat", selectedId: "a", webPanelId: undefined, newChat: null, forkPanel: null,
  bots: [{ id: "a", threadId: "t1" }, { id: "b", threadId: "u1" }], groups: [{ id: "room", threadId: "r1" }],
});
const asApp = (s: TestState) => s as unknown as AppState;

describe("openPlace", () => {
  it("dispatches all non-chat views and ignores empty web-panel id", () => {
    const sent: Action[] = [];
    const dispatch = (a: Action) => sent.push(a);
    const state = asApp(baseState());
    for (const place of [
      { view: "web-panel", id: null }, { view: "web-panel", id: "wp-1" }, { view: "files" }, { view: "team-map" },
      { view: "published-apps" }, { view: "skills" }, { view: "mini-apps" }, { view: "team-files" }, { view: "announcements" },
    ] as const) openPlace(state, dispatch, place);
    expect(sent).toEqual([
      { type: "showWebPanel", id: "wp-1" }, { type: "showFiles" }, { type: "showTeamMap" }, { type: "showPublishedApps" },
      { type: "showSkills" }, { type: "showMiniApps" }, { type: "showTeamFiles" }, { type: "showAnnouncements" },
    ]);
  });

  it("handles chat edge cases: missing owner, newTask without projectId, switchingTo match, and forkPanel", () => {
    const sent: Action[] = [];
    const dispatch = (a: Action) => sent.push(a);
    const state: TestState = {
      ...baseState(),
      bots: [{ id: "a", threadId: "t1", switchingTo: "t2" }],
      forkPanel: { kind: "group", ownerId: "room", threadId: "r2" } as AppState["forkPanel"],
    };
    openPlace(asApp(state), dispatch, { view: "chat", id: "missing", threadId: "x" });
    openPlace(asApp(state), dispatch, { view: "chat", id: "a", threadId: newChatThreadId("a") });
    openPlace(asApp(state), dispatch, { view: "chat", id: "a", threadId: "t2" });
    openPlace(asApp(state), dispatch, { view: "chat", id: "room", threadId: "r1" });
    openPlace(asApp(state), dispatch, { view: "chat", id: "room", threadId: "r2" });
    expect(sent).toEqual([
      { type: "newTask", botId: "a" }, { type: "select", id: "a" }, { type: "select", id: "room" },
      { type: "select", id: "room" }, { type: "switchGroupTask", groupId: "room", threadId: "r2" },
    ]);
  });
});

describe("view history hook lifecycle", () => {
  let state: TestState;
  let host: HTMLDivElement;
  let root: Root;
  let stepRenders = 0;
  let lastSteps = { back: false, forward: false };
  const sent: Action[] = [];

  function StepsProbe() {
    stepRenders++;
    lastSteps = useViewHistorySteps();
    return null;
  }

  function Harness({ showProbe = true }: { showProbe?: boolean }) {
    useRecordViewHistory(asApp(state), (action) => sent.push(action));
    return showProbe ? createElement(StepsProbe) : null;
  }

  const render = (showProbe = true) => flushSync(() => root.render(createElement(Harness, { showProbe })));

  beforeEach(() => {
    resetViewHistory();
    sent.length = 0;
    stepRenders = 0;
    state = baseState();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
  });

  it("returns false when unmounted or at bounds, and skips deleted bot/room on step", () => {
    expect(stepViewHistory(-1)).toBe(false);
    render();
    expect(stepViewHistory(-1)).toBe(false);

    state = { ...state, selectedId: "" };
    render();
    expect(lastSteps).toEqual({ back: false, forward: false });

    state = { ...state, selectedId: "a" };
    render();
    state = { ...state, selectedId: "b" };
    render();
    state = { ...state, selectedId: "room" };
    render();

    state = { ...state, bots: [{ id: "a", threadId: "t1" }] };
    render();
    expect(stepViewHistory(-1)).toBe(true);
    expect(sent).toEqual([{ type: "select", id: "a" }]);
    state = { ...state, selectedId: "a" };
    render();
    expect(stepViewHistory(1)).toBe(true);
    expect(sent.at(-1)).toEqual({ type: "select", id: "room" });
    expect(stepViewHistory(1)).toBe(false);

    resetViewHistory();
    expect(stepViewHistory(-1)).toBe(false);
  });

  it("avoids notifying unchanged steps, handles forkPanel landing, and unsubscribes on unmount", () => {
    render();
    state = { ...state, selectedId: "room", forkPanel: { kind: "group", ownerId: "room", threadId: "r2" } as AppState["forkPanel"] };
    render();
    state = { ...state, selectedId: "a", forkPanel: null };
    render();

    const rendersBeforeNoop = stepRenders;
    state = { ...state, bots: [...state.bots], groups: [...state.groups] };
    render();
    expect(stepRenders).toBe(rendersBeforeNoop + 1);

    expect(stepViewHistory(-1)).toBe(true);
    expect(sent.slice(-2)).toEqual([{ type: "select", id: "room" }, { type: "switchGroupTask", groupId: "room", threadId: "r2" }]);

    render(false);
    const rendersAfterUnmount = stepRenders;
    state = { ...state, bots: [] };
    render(false);
    resetViewHistory();
    expect(stepRenders).toBe(rendersAfterUnmount);
  });
});
