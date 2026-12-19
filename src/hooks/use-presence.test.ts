import type { EffectCallback } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialState, type Action, type AppState, type Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ effects: [] as EffectCallback[], refs: [] as Array<{ current: unknown }>, refAt: 0, showThreads: true, api: vi.fn(), choice: null as string | null }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useEffect: (effect: EffectCallback) => { fixture.effects.push(effect); },
  useRef: (initial: unknown) => { const at = fixture.refAt++; fixture.refs[at] ??= { current: initial }; return fixture.refs[at]; },
}));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => fixture.showThreads }));
vi.mock("@/lib/language-preference", async (original) => ({ ...await original<typeof import("@/lib/language-preference")>(), useLanguageChoice: () => fixture.choice }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: fixture.api }));

import { usePresence } from "./use-presence";

const chief: Bot = {
  id: "chief", threadId: "chief-main", name: "Chief", title: "", description: "", notifications: true,
  color: "green", unread: false, messages: [], modelSelection: { instanceId: "fake", model: "test" }, chiefOfStaff: true,
  tasks: [{ threadId: "chief-main", title: "Main", createdAt: 1 }, { threadId: "chief-2", title: "Plans", createdAt: 2 }],
};
const scout: Bot = { ...chief, id: "scout", threadId: "scout-main", name: "Scout", chiefOfStaff: false, tasks: [{ threadId: "scout-main", title: "Main", createdAt: 1 }] };
const loading: AppState = { ...initialState, bots: [], selectedId: "" };
const loaded: AppState = { ...initialState, bots: [chief], selectedId: "chief", hydrated: true };
const team: AppState = { ...loaded, bots: [chief, scout] };
const toChief = { ok: true, returned: true, open: { botId: "chief", threadId: "chief-main" } };

/** One render with changed dependencies: run its effects in order, as React would after commit. */
function render(state: AppState, dispatch: (action: Action) => void) {
  fixture.effects = [];
  fixture.refAt = 0;
  usePresence(state, dispatch);
  return fixture.effects.map((effect) => effect());
}
/** A render whose `state.hydrated` is unchanged: React keeps the effect, so it is not run again. */
function rerender(state: AppState, dispatch: (action: Action) => void) {
  fixture.refAt = 0;
  usePresence(state, dispatch);
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

type Listener = { scope: "window" | "document"; name: string; fn: (event?: unknown) => void; options?: unknown };
function stubDom(options: { visibilityState?: "visible" | "hidden"; hasFocus?: boolean; activeElement?: { tagName: string } | null; standalone?: boolean; ogb?: unknown } = {}) {
  const added: Listener[] = [];
  const removed: Listener[] = [];
  const target = (scope: Listener["scope"]) => ({
    addEventListener: (name: string, fn: (event?: unknown) => void, listenerOptions?: unknown) => { added.push({ scope, name, fn, options: listenerOptions }); },
    removeEventListener: (name: string, fn: (event?: unknown) => void) => { removed.push({ scope, name, fn }); },
  });
  let focused = options.hasFocus ?? true;
  const doc = {
    ...target("document"),
    visibilityState: options.visibilityState ?? "visible",
    hasFocus: () => focused,
    activeElement: options.activeElement ?? null,
  };
  vi.stubGlobal("window", { ogb: options.ogb, ...(options.standalone ? { matchMedia: () => ({ matches: true }) } : {}), ...target("window") });
  vi.stubGlobal("document", doc);
  if (options.standalone !== undefined) vi.stubGlobal("navigator", { standalone: options.standalone });
  const fire = (name: string, event?: unknown) => { for (const listener of added.filter((entry) => entry.name === name)) listener.fn(event); };
  const setFocused = (next: boolean) => { focused = next; };
  return { added, removed, doc, fire, setFocused };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fixture.effects = [];
  fixture.refs = [];
  fixture.refAt = 0;
  fixture.api.mockReset();
  fixture.choice = null;
});

describe("usePresence", () => {
  it("sends a newly picked language at once, without waiting for activity or the once-a-minute cooldown", async () => {
    stubDom();
    fixture.api.mockResolvedValue({ ok: true, returned: false });
    const dispatch = vi.fn();
    fixture.choice = "en";
    render(loaded, dispatch);
    await flush();
    fixture.choice = "pt-br";
    render(loaded, dispatch);
    await flush();
    const languages = fixture.api.mock.calls.map(([, init]) => JSON.parse((init as { body: string }).body).language);
    expect(languages).toEqual(["en", "pt-br"]);
    render(loaded, dispatch);
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(2);
  });

  it.each(["visible", "hidden"] as const)("sends nothing more for hours while the page is open and nobody touches it (%s)", async (visibilityState) => {
    const dom = stubDom({ visibilityState });
    fixture.api.mockResolvedValue({ ok: true, returned: false });
    vi.useFakeTimers();
    try {
      render(loaded, vi.fn());
      const opened = fixture.api.mock.calls.length;
      expect(opened).toBe(visibilityState === "visible" ? 1 : 0);
      vi.advanceTimersByTime(6 * 3_600_000);
      expect(fixture.api).toHaveBeenCalledTimes(opened);
      // Going out of sight is no one coming back (only clears focus once when previously visible).
      dom.doc.visibilityState = "hidden";
      dom.fire("visibilitychange");
      vi.advanceTimersByTime(3_600_000);
      expect(fixture.api).toHaveBeenCalledTimes(visibilityState === "visible" ? opened + 1 : opened);
      if (visibilityState === "visible") {
        const lastInit = fixture.api.mock.calls.at(-1)?.[1] as { body?: string } | undefined;
        expect(JSON.parse(lastInit?.body ?? "{}")).toMatchObject({ focusOnly: true, focusedThreadIds: [] });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("posts presence once the bots are loaded, and opens the Chief's chat when a card landed while away", async () => {
    stubDom();
    fixture.api.mockResolvedValue(toChief);
    const dispatch = vi.fn();
    render(loading, dispatch);
    expect(fixture.api).not.toHaveBeenCalled();
    render(loaded, dispatch);
    await flush();
    expect(fixture.api).toHaveBeenCalledWith("/api/presence/active", { method: "POST", body: JSON.stringify({ source: "desktop", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, language: "en", threadId: "chief-main" }) });
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "select", id: "chief" },
      { type: "switchTask", botId: "chief", threadId: "chief-main" },
      { type: "revealThread", threadId: "chief-main" },
    ]);
  });

  it.each([
    ["an unknown bot", { botId: "nobody", threadId: "chief-main" }],
    ["a thread that belongs to another bot", { botId: "chief", threadId: "scout-main" }],
    ["a thread the viewer no longer has", { botId: "chief", threadId: "gone" }],
  ])("opens nothing for an answer naming %s", async (_name, open) => {
    stubDom();
    fixture.api.mockResolvedValue({ ok: true, returned: true, open });
    const dispatch = vi.fn();
    render(team, dispatch);
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("waits for a hidden window to be shown before the first ping", async () => {
    const dom = stubDom({ visibilityState: "hidden" });
    fixture.api.mockResolvedValue(toChief);
    const dispatch = vi.fn();
    render(loaded, dispatch);
    await flush();
    expect(fixture.api).not.toHaveBeenCalled();
    dom.fire("visibilitychange");
    await flush();
    expect(fixture.api).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    dom.doc.visibilityState = "visible";
    dom.fire("visibilitychange");
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalled();
  });

  it("pings again on focus, at most once a minute, and ignores a failed call", async () => {
    const dom = stubDom();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    fixture.api.mockRejectedValue(new Error("404"));
    const dispatch = vi.fn();
    render(loaded, dispatch);
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);
    dom.fire("focus");
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000_000 + 61_000);
    dom.fire("visibilitychange");
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(2);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("counts typing and clicks in the window as the person being here, at most once a minute", async () => {
    const dom = stubDom();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    fixture.api.mockResolvedValue({ ok: true, returned: false });
    render(loaded, vi.fn());
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000_000 + 60_000);
    dom.fire("keydown");
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(2);
    now.mockReturnValue(1_000_000 + 90_000);
    dom.fire("keydown");
    dom.fire("pointerdown");
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(2);
    now.mockReturnValue(1_000_000 + 120_000);
    dom.fire("pointerdown");
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(3);
    for (const name of ["pointerdown", "keydown"]) {
      expect(dom.added.find((listener) => listener.scope === "window" && listener.name === name)?.options).toEqual({ passive: true });
    }
  });

  it("says at once that the person is typing in the open chat's composer, then once a minute at most while they type there", async () => {
    const dom = stubDom();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    fixture.api.mockResolvedValue({ ok: true, returned: false });
    render(loaded, vi.fn());
    await flush();
    const inComposer = { closest: (selector: string) => (selector === "[data-composer-row]" ? {} : null) };
    const elsewhere = { closest: () => null };
    const bodies = () => fixture.api.mock.calls.map(([, init]) => JSON.parse((init as { body: string }).body));
    now.mockReturnValue(1_000_000 + 5_000);
    dom.fire("keydown", { type: "keydown", target: elsewhere });
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);
    dom.fire("keydown", { type: "keydown", target: inComposer });
    await flush();
    expect(bodies()[1]).toMatchObject({ threadId: "chief-main", typing: true });
    now.mockReturnValue(1_000_000 + 30_000);
    dom.fire("keydown", { type: "keydown", target: inComposer });
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(2);
    now.mockReturnValue(1_000_000 + 65_000);
    dom.fire("keydown", { type: "keydown", target: inComposer });
    await flush();
    expect(bodies()[2]).toMatchObject({ threadId: "chief-main", typing: true });
  });

  it("never names the conversation a blank chat covers: typing there makes the blank chat's own conversation ahead", async () => {
    const dom = stubDom();
    vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    fixture.api.mockResolvedValue({ ok: true, returned: false });
    const dispatch = vi.fn();
    const blank: AppState = { ...loaded, newChat: { session: 1, botId: "chief", held: [] } };
    render(blank, dispatch);
    await flush();
    dom.fire("keydown", { type: "keydown", target: { closest: (selector: string) => (selector === "[data-composer-row]" ? {} : null) } });
    await flush();
    const bodies = fixture.api.mock.calls.map(([, init]) => JSON.parse((init as { body: string }).body));
    expect(bodies.some((body) => body.threadId === "chief-main")).toBe(false);
    expect(dispatch).toHaveBeenCalledWith({ type: "prepareNewChat", botId: "chief" });
  });

  it.each([
    ["another bot", { ...team, selectedId: "scout" }],
    ["another of the Chief's threads", { ...team, bots: [{ ...chief, switchingTo: "chief-2" }, scout] }],
  ])("leaves the person where they went when they opened %s while the ping was in flight", async (_name, moved) => {
    stubDom();
    let answer: (value: unknown) => void = () => {};
    fixture.api.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const dispatch = vi.fn();
    render(team, dispatch);
    rerender(moved, dispatch);
    answer(toChief);
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("still opens the Chief's chat when only other state changed while the ping was in flight", async () => {
    stubDom();
    let answer: (value: unknown) => void = () => {};
    fixture.api.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const dispatch = vi.fn();
    render(team, dispatch);
    rerender({ ...team, bots: [{ ...chief, unread: true }, scout] }, dispatch);
    answer(toChief);
    await flush();
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "select", id: "chief" },
      { type: "switchTask", botId: "chief", threadId: "chief-main" },
      { type: "revealThread", threadId: "chief-main" },
    ]);
  });

  it("removes every listener it added when it unmounts", () => {
    const dom = stubDom();
    fixture.api.mockResolvedValue({ ok: true, returned: false });
    const cleanups = render(loaded, vi.fn());
    expect(dom.added.map(({ scope, name }) => `${scope}:${name}`).sort()).toEqual(["document:visibilitychange", "window:blur", "window:focus", "window:keydown", "window:pagehide", "window:pointerdown"]);
    for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup();
    const pairs = (listeners: Listener[]) => listeners.map(({ scope, name, fn }) => [`${scope}:${name}`, fn] as const).sort(([a], [b]) => a.localeCompare(b));
    expect(pairs(dom.removed)).toEqual(pairs(dom.added));
  });

  it("pings in companion client mode too, where the companion lets the route through", async () => {
    stubDom({ ogb: { remoteClient: { active: true } } });
    fixture.api.mockResolvedValue({ ok: true, returned: false });
    render(loaded, vi.fn());
    await flush();
    expect(fixture.api).toHaveBeenCalledWith("/api/presence/active", expect.objectContaining({ method: "POST" }));
  });

  it("syncs focus immediately across bot/thread/fork/view switches and clears focus with keepalive on blur/hidden/pagehide", async () => {
    const dom = stubDom();
    fixture.api.mockResolvedValue({ ok: true, returned: false });
    const dispatch = vi.fn();
    const bodies = () => fixture.api.mock.calls.map(([, init]) => ({
      body: JSON.parse((init as { body: string }).body),
      keepalive: (init as { keepalive?: boolean }).keepalive ?? false,
    }));

    render(team, dispatch);
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);

    // Switch to Scout -> immediate focus-only sync (does not wait for 60s ping interval).
    render({ ...team, selectedId: "scout" }, dispatch);
    await flush();
    expect(bodies().at(-1)).toEqual({
      body: { focusOnly: true, focusedThreadIds: ["scout-main"], threadId: "scout-main" },
      keepalive: false,
    });

    // Open a fork panel alongside Scout -> reports both main and fork threads.
    const withFork: AppState = {
      ...team,
      selectedId: "scout",
      forkPanel: {
        kind: "bot",
        ownerId: "scout",
        threadId: "scout-fork",
        messages: [],
        activeLeafId: null,
        loading: false,
        loadingAppends: [],
        loadId: "l1",
        loadFailed: false,
      },
    };
    render(withFork, dispatch);
    await flush();
    expect(bodies().at(-1)).toEqual({
      body: { focusOnly: true, focusedThreadIds: ["scout-main", "scout-fork"], threadId: "scout-main" },
      keepalive: false,
    });

    // Leave chat view -> clears focused threads.
    render({ ...withFork, activeView: "routines" }, dispatch);
    await flush();
    expect(bodies().at(-1)).toEqual({
      body: { focusOnly: true, focusedThreadIds: [], threadId: null },
      keepalive: false,
    });

    // Return to chat view with a group selected -> reports group thread.
    const groupState: AppState = {
      ...team,
      selectedId: "room-1",
      groups: [{
        id: "room-1",
        name: "Ops",
        threadId: "room-thread",
        memberIds: ["chief"],
        defaultResponder: { kind: "everyone" },
        bulletin: "",
        unread: false,
        createdAt: 1,
        messages: [],
      }],
    };
    render(groupState, dispatch);
    await flush();
    expect(bodies().at(-1)).toEqual({
      body: { focusOnly: true, focusedThreadIds: ["room-thread"], threadId: "room-thread" },
      keepalive: false,
    });

    // Blur clears focus with keepalive: true.
    dom.setFocused(false);
    dom.fire("blur");
    await flush();
    expect(bodies().at(-1)).toEqual({
      body: { focusOnly: true, focusedThreadIds: [], threadId: null },
      keepalive: true,
    });

    // Focus restores focus.
    dom.setFocused(true);
    dom.fire("focus", { type: "focus" });
    await flush();
    expect(bodies().at(-1)).toEqual({
      body: { focusOnly: true, focusedThreadIds: ["room-thread"], threadId: "room-thread" },
      keepalive: false,
    });

    // Hidden visibilitychange clears focus with keepalive: true.
    dom.doc.visibilityState = "hidden";
    dom.fire("visibilitychange");
    await flush();
    expect(bodies().at(-1)).toEqual({
      body: { focusOnly: true, focusedThreadIds: [], threadId: null },
      keepalive: true,
    });

    // Restoring visibility restores focus, then pagehide clears it with keepalive: true.
    dom.doc.visibilityState = "visible";
    dom.fire("visibilitychange");
    await flush();
    expect(bodies().at(-1)).toEqual({
      body: { focusOnly: true, focusedThreadIds: ["room-thread"], threadId: "room-thread" },
      keepalive: false,
    });

    dom.fire("pagehide");
    await flush();
    expect(bodies().at(-1)).toEqual({
      body: { focusOnly: true, focusedThreadIds: [], threadId: null },
      keepalive: true,
    });
  });

  it("re-syncs the current focused thread when SSE reconnects (connected: false -> true)", async () => {
    stubDom();
    fixture.api.mockResolvedValue({ ok: true, returned: false });
    const dispatch = vi.fn();
    const bodies = () => fixture.api.mock.calls.map(([, init]) => JSON.parse((init as { body: string }).body));

    render({ ...team, connected: true }, dispatch);
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);

    // SSE disconnects -> no spurious sync while disconnected on same view.
    render({ ...team, connected: false }, dispatch);
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);

    // SSE reconnects while still on Chief -> forces focus re-sync even though viewKey did not change.
    render({ ...team, connected: true }, dispatch);
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(2);
    expect(bodies().at(-1)).toEqual({
      focusOnly: true,
      focusedThreadIds: ["chief-main"],
      threadId: "chief-main",
    });
  });

  it("keeps focus on window.blur in foreground standalone PWA, clearing only on hidden/pagehide, while desktop blur clears immediately", async () => {
    const pwaDom = stubDom({ standalone: true, hasFocus: false, visibilityState: "visible" });
    fixture.api.mockResolvedValue({ ok: true, returned: false });
    const dispatch = vi.fn();
    const bodies = () => fixture.api.mock.calls.map(([, init]) => ({
      body: JSON.parse((init as { body: string }).body),
      keepalive: (init as { keepalive?: boolean }).keepalive ?? false,
    }));

    render({ ...team, connected: true }, dispatch);
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);

    // Keyboard dismiss / overlay triggers window.blur while still visible in standalone PWA -> must NOT clear focus.
    pwaDom.fire("blur");
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);

    // Truly backgrounding via visibilitychange=hidden clears focus with keepalive: true.
    pwaDom.doc.visibilityState = "hidden";
    pwaDom.fire("visibilitychange");
    await flush();
    expect(bodies().at(-1)).toEqual({
      body: { focusOnly: true, focusedThreadIds: [], threadId: null },
      keepalive: true,
    });

    // Returning to foreground restores focus, and pagehide clears it.
    pwaDom.doc.visibilityState = "visible";
    pwaDom.fire("visibilitychange");
    await flush();
    expect(bodies().at(-1)).toEqual({
      body: { focusOnly: true, focusedThreadIds: ["chief-main"], threadId: "chief-main" },
      keepalive: false,
    });

    pwaDom.fire("pagehide");
    await flush();
    expect(bodies().at(-1)).toEqual({
      body: { focusOnly: true, focusedThreadIds: [], threadId: null },
      keepalive: true,
    });
  });

  it("resets lastFocusSig when a focus-only sync fails so a subsequent render or reconnect retries", async () => {
    stubDom();
    const dispatch = vi.fn();
    fixture.api
      .mockResolvedValueOnce({ ok: true, returned: false })
      .mockRejectedValueOnce(new Error("network blip"))
      .mockResolvedValueOnce({ ok: true, returned: false });

    render({ ...team, connected: true }, dispatch);
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);

    // Switch to Scout -> sync fails transiently, resetting lastFocusSig.
    const onScout = { ...team, selectedId: "scout", connected: true };
    render(onScout, dispatch);
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(2);

    // Re-running effect on the same thread retries successfully instead of being deduped away.
    render(onScout, dispatch);
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(3);
    expect(JSON.parse((fixture.api.mock.calls[2]![1] as { body: string }).body)).toEqual({
      focusOnly: true,
      focusedThreadIds: ["scout-main"],
      threadId: "scout-main",
    });
  });

  it("keeps focus on desktop window.blur when focus moved into an embedded iframe, and still clears when leaving the window", async () => {
    const dom = stubDom({ visibilityState: "visible", hasFocus: true, activeElement: { tagName: "IFRAME" } });
    fixture.api.mockResolvedValue({ ok: true, returned: false });
    const dispatch = vi.fn();
    const bodies = () => fixture.api.mock.calls.map(([, init]) => ({
      body: JSON.parse((init as { body: string }).body),
      keepalive: (init as { keepalive?: boolean }).keepalive ?? false,
    }));

    render({ ...team, connected: true }, dispatch);
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);

    // Clicking into an embedded HTML page / MCP app iframe blurs the host window while document.activeElement is the iframe.
    dom.setFocused(false);
    dom.fire("blur");
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(1);

    // Leaving the app window (activeElement is no longer an iframe) clears focus immediately with keepalive: true.
    dom.doc.activeElement = { tagName: "BODY" };
    dom.fire("blur");
    await flush();
    expect(fixture.api).toHaveBeenCalledTimes(2);
    expect(bodies().at(-1)).toEqual({
      body: { focusOnly: true, focusedThreadIds: [], threadId: null },
      keepalive: true,
    });
  });

  it("heartbeats focused threads while passively viewing a bot page and stops when hidden or unmounted", async () => {
    vi.useFakeTimers();
    try {
      const dom = stubDom({ visibilityState: "visible", hasFocus: true });
      fixture.api.mockResolvedValue({ ok: true, returned: false });
      const cleanups = render({ ...team, connected: true }, vi.fn());
      expect(fixture.api).toHaveBeenCalledTimes(1);

      // 2 minutes of passively watching refreshes server focus before the 5-minute TTL expires.
      vi.advanceTimersByTime(2 * 60_000);
      expect(fixture.api).toHaveBeenCalledTimes(2);
      expect(JSON.parse((fixture.api.mock.calls[1]![1] as { body: string }).body)).toEqual({
        focusOnly: true,
        focusedThreadIds: ["chief-main"],
        threadId: "chief-main",
      });

      // While hidden, heartbeat does not send a focused refresh.
      dom.doc.visibilityState = "hidden";
      vi.advanceTimersByTime(4 * 60_000);
      expect(fixture.api).toHaveBeenCalledTimes(2);

      // Visible but unfocused desktop window with stale IFRAME activeElement must NOT heartbeat-renew server focus indefinitely.
      dom.doc.visibilityState = "visible";
      dom.setFocused(false);
      dom.doc.activeElement = { tagName: "IFRAME" };
      vi.advanceTimersByTime(4 * 60_000);
      expect(fixture.api).toHaveBeenCalledTimes(2);

      // Disconnected state skips heartbeat even when attended.
      dom.setFocused(true);
      dom.doc.activeElement = null;
      rerender({ ...team, connected: false }, vi.fn());
      vi.advanceTimersByTime(4 * 60_000);
      expect(fixture.api).toHaveBeenCalledTimes(2);

      // Reconnected and attended resumes heartbeat.
      rerender({ ...team, connected: true }, vi.fn());
      vi.advanceTimersByTime(2 * 60_000);
      expect(fixture.api).toHaveBeenCalledTimes(3);

      // Unmounting clears the interval.
      for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup();
      vi.advanceTimersByTime(4 * 60_000);
      expect(fixture.api).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("heartbeats focused threads in a foreground standalone PWA when connected", async () => {
    vi.useFakeTimers();
    try {
      const dom = stubDom({ standalone: true, visibilityState: "visible", hasFocus: false });
      fixture.api.mockResolvedValue({ ok: true, returned: false });
      const cleanups = render({ ...team, connected: true }, vi.fn());
      expect(fixture.api).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(2 * 60_000);
      expect(fixture.api).toHaveBeenCalledTimes(2);
      expect(JSON.parse((fixture.api.mock.calls[1]![1] as { body: string }).body)).toEqual({
        focusOnly: true,
        focusedThreadIds: ["chief-main"],
        threadId: "chief-main",
      });

      dom.doc.visibilityState = "hidden";
      vi.advanceTimersByTime(4 * 60_000);
      expect(fixture.api).toHaveBeenCalledTimes(2);

      for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup();
    } finally {
      vi.useRealTimers();
    }
  });
});
