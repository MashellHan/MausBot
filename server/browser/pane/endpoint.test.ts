import { afterEach, describe, expect, it, vi } from "vitest";
import type { Params } from "../cdp/connection.ts";
import { PaneEndpoint, PERSON_HOLDS_TAB, type PaneChannel, type PaneTab } from "./endpoint.ts";

interface WireMessage {
  id?: number;
  method?: string;
  params?: Params;
  result?: Params;
  error?: { code?: number; message?: string };
  sessionId?: string;
}

interface RecordedCommand {
  tab: string;
  method: string;
  params: Params;
  session?: string;
}

function makeHarness(
  initialTabs: PaneTab[] = [],
  options: ConstructorParameters<typeof PaneEndpoint>[2] = {},
  overrides: Partial<{
    create: (url: string, background: boolean) => Promise<PaneTab>;
    command: (tab: string, method: string, params: Params, session?: string) => Promise<Params>;
  }> = {},
) {
  let nextPane = initialTabs.length;
  const commands: RecordedCommand[] = [];
  const fronts: string[] = [];
  const closedTabs: string[] = [];
  const canceledDownloads: string[] = [];
  const created: Array<{ url: string; background: boolean }> = [];
  let closedChannel = 0;

  const channel: PaneChannel = {
    version: "136.0.0.0",
    userAgent: "MausBot/Test",
    async create(url, background) {
      created.push({ url, background });
      if (overrides.create) return overrides.create(url, background);
      const id = `p${++nextPane}`;
      return { tab: id, target: `target-${id}`, url, title: "" };
    },
    async command(tab, method, params, session) {
      commands.push({ tab, method, params, ...(session !== undefined ? { session } : {}) });
      if (overrides.command) return overrides.command(tab, method, params, session);
      return { ok: true, method };
    },
    front(tab) {
      fronts.push(tab);
    },
    closeTab(tab) {
      closedTabs.push(tab);
    },
    cancelDownload(guid) {
      canceledDownloads.push(guid);
    },
    close() {
      closedChannel++;
    },
  };

  const endpoint = new PaneEndpoint(channel, initialTabs, options);
  const messages: WireMessage[] = [];
  const pending = new Map<number, (msg: WireMessage) => void>();
  let nextId = 0;

  endpoint.onMessage((raw) => {
    const parsed = JSON.parse(raw) as WireMessage;
    messages.push(parsed);
    if (typeof parsed.id === "number") {
      const resolve = pending.get(parsed.id);
      if (resolve) {
        pending.delete(parsed.id);
        resolve(parsed);
      }
    }
  });

  const send = (
    method: string,
    params: Params = {},
    opts: { sessionId?: string; readOnly?: boolean } = {},
  ): Promise<WireMessage> => {
    const id = ++nextId;
    return new Promise<WireMessage>((resolve) => {
      pending.set(id, resolve);
      const payload = opts.sessionId ? { id, method, params, sessionId: opts.sessionId } : { id, method, params };
      endpoint.send(JSON.stringify(payload), opts.readOnly ? { readOnly: true } : undefined);
    });
  };

  const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  return {
    endpoint,
    channel,
    commands,
    fronts,
    closedTabs,
    canceledDownloads,
    created,
    messages,
    send,
    flushMicrotasks,
    get closedChannel() {
      return closedChannel;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("PaneEndpoint browser-level commands and lifecycle", () => {
  it("answers version, targets, window, permission, download cancel, close, and unsupported methods", async () => {
    const t1: PaneTab = { tab: "p1", target: "T1", url: "https://example.test", title: "Home" };
    const t2: PaneTab = { tab: "p2", target: "T2", url: "https://example.test/pop", title: "Pop", opener: "p1" };
    const h = makeHarness([t1, t2]);

    expect(h.endpoint.tabs).toEqual(["p1", "p2"]);
    expect(await h.send("Target.setDiscoverTargets", { discover: true })).toMatchObject({ result: {} });
    expect(await h.send("Browser.getVersion")).toMatchObject({
      result: {
        protocolVersion: "1.3",
        product: "Chrome/136.0.0.0",
        revision: "",
        userAgent: "MausBot/Test",
        jsVersion: "",
      },
    });
    expect(await h.send("Browser.setPermission")).toMatchObject({ result: {} });
    expect(await h.send("Browser.resetPermissions")).toMatchObject({ result: {} });
    expect(await h.send("Browser.setDownloadBehavior")).toMatchObject({ result: {} });
    expect(await h.send("Browser.getWindowForTarget", { targetId: "T1" })).toMatchObject({ result: { windowId: 1, bounds: {} } });
    expect(await h.send("Browser.getWindowBounds", { windowId: 1 })).toMatchObject({ result: { bounds: {} } });

    const targets = await h.send("Target.getTargets");
    expect(targets.result).toEqual({
      targetInfos: [
        { targetId: "T1", type: "page", url: "https://example.test", title: "Home", attached: true },
        { targetId: "T2", type: "page", url: "https://example.test/pop", title: "Pop", attached: true, openerId: "T1" },
      ],
    });

    expect(await h.send("Target.getTargetInfo", { targetId: "T2" })).toMatchObject({
      result: { targetInfo: { targetId: "T2", openerId: "T1" } },
    });
    expect(await h.send("Target.getTargetInfo", { targetId: "missing" })).toMatchObject({
      error: { code: -32000, message: "No target with given id found" },
    });

    expect(await h.send("Browser.cancelDownload", { guid: "dl-9" })).toMatchObject({ result: {} });
    expect(h.canceledDownloads).toEqual(["dl-9"]);

    expect(await h.send("Browser.close")).toMatchObject({ result: {} });
    expect(h.closedChannel).toBe(1);

    expect(await h.send("Memory.getDOMCounters")).toMatchObject({
      error: { code: -32000, message: "Memory.getDOMCounters is not available on a desktop pane." },
    });
  });

  it("announces tabs once on Target.setAutoAttach, updates existing tabs, and emits crash/detach/destroy on tabGone", async () => {
    const h = makeHarness([{ tab: "p1", target: "T1", url: "https://a.test", title: "A" }]);
    await h.flushMicrotasks();
    // Before auto-attach, initial tabs are not announced.
    expect(h.messages).toEqual([]);

    await h.send("Target.setAutoAttach");
    // Repeat setAutoAttach must not double-announce p1.
    await h.send("Target.setAutoAttach");
    const attachedEvents = h.messages.filter((m) => m.method === "Target.attachedToTarget");
    expect(attachedEvents).toHaveLength(1);
    expect(attachedEvents[0]?.params).toEqual({
      sessionId: "pane-p1",
      targetInfo: { targetId: "T1", type: "page", url: "https://a.test", title: "A", attached: true },
      waitingForDebugger: false,
    });

    // Updating an already-known tab emits Target.targetInfoChanged instead of duplicating.
    h.endpoint.tabOpened({ tab: "p1", target: "T1-new", url: "https://a.test/2", title: "A2" });
    await h.flushMicrotasks();
    expect(h.endpoint.tabs).toEqual(["p1"]);
    expect(h.messages.find((m) => m.method === "Target.targetInfoChanged")?.params).toEqual({
      targetInfo: { targetId: "T1-new", type: "page", url: "https://a.test/2", title: "A2", attached: true },
    });

    // Attach a viewer, then simulate tab crash.
    const viewerAttach = await h.send("Target.attachToTarget", { targetId: "T1-new" });
    const viewerId = viewerAttach.result?.sessionId as string;
    expect(viewerId).toBe("pane-p1~v1");

    h.messages.length = 0;
    h.endpoint.tabGone("p1", true);
    h.endpoint.tabGone("p1", true); // idempotent when already gone
    await h.flushMicrotasks();

    expect(h.endpoint.tabs).toEqual([]);
    expect(h.messages.map((m) => [m.method, m.params])).toEqual([
      ["Target.targetCrashed", { targetId: "T1-new", status: "crashed", errorCode: 0 }],
      ["Target.detachedFromTarget", { sessionId: viewerId, targetId: "T1-new" }],
      ["Target.detachedFromTarget", { sessionId: "pane-p1", targetId: "T1-new" }],
      ["Target.targetDestroyed", { targetId: "T1-new" }],
    ]);
  });

  it("ignores malformed JSON, ignores sends after close, notifies late onClose listeners, and swallows listener errors", async () => {
    const h = makeHarness([{ tab: "p1", target: "T1", url: "https://a.test", title: "A" }]);
    const received: string[] = [];
    h.endpoint.onMessage(() => {
      throw new Error("bad message listener");
    });
    h.endpoint.onMessage((msg) => received.push(msg));

    // Malformed JSON is silently ignored.
    h.endpoint.send("{not valid json");
    await h.flushMicrotasks();
    expect(received).toEqual([]);

    const closeReasons: string[] = [];
    h.endpoint.onClose(() => {
      throw new Error("bad close listener");
    });
    h.endpoint.onClose((reason) => closeReasons.push(`first:${reason}`));

    h.endpoint.close();
    // Second close is a no-op; reason stays from first close.
    h.endpoint.closed("ignored second reason");
    expect(closeReasons).toEqual(["first:closed by the driver"]);

    // Listeners registered after close are notified immediately.
    h.endpoint.onClose((reason) => closeReasons.push(`late:${reason}`));
    expect(closeReasons).toEqual(["first:closed by the driver", "late:closed by the driver"]);

    // Sends and microtask events after close do not emit.
    const countBefore = received.length;
    h.endpoint.send(JSON.stringify({ id: 99, method: "Browser.getVersion", params: {} }));
    h.endpoint.download({ tab: "p1", guid: "g1", state: "begin" });
    await h.flushMicrotasks();
    expect(received).toHaveLength(countBefore);
  });

  it("propagates custom error codes and non-Error rejections from channel commands", async () => {
    const h = makeHarness(
      [{ tab: "p1", target: "T1", url: "https://a.test", title: "A" }],
      {},
      {
        async command(_tab, method) {
          if (method === "Runtime.enable") {
            throw Object.assign(new Error("debugger detached"), { code: -32001 });
          }
          throw "plain-string-failure";
        },
      },
    );
    await h.send("Target.setAutoAttach");

    expect(await h.send("Runtime.enable", {}, { sessionId: "pane-p1" })).toMatchObject({
      sessionId: "pane-p1",
      error: { message: "debugger detached", code: -32001 },
    });
    expect(await h.send("DOM.getDocument", {}, { sessionId: "pane-p1" })).toMatchObject({
      sessionId: "pane-p1",
      error: { message: "plain-string-failure" },
    });
  });
});

describe("PaneEndpoint hold policy, tab creation, and ownership", () => {
  it("tracks owner transitions across bot input, person input, and explicit holds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T10:00:00.000Z"));

    const h = makeHarness(
      [{ tab: "p1", target: "T1", url: "https://a.test", title: "A" }],
      { quietMs: 100, maxHoldMs: 500 },
    );
    await h.send("Target.setAutoAttach");

    expect(h.endpoint.owner("T1")).toBeNull();
    expect(h.endpoint.owner("unknown")).toBeNull();

    // Bot input claims ownership.
    await h.send("Input.dispatchKeyEvent", { type: "keyDown" }, { sessionId: "pane-p1" });
    expect(h.endpoint.owner("T1")).toBe("bot");

    // Person input at same or later timestamp hands ownership to person.
    vi.advanceTimersByTime(10);
    h.endpoint.personInput("p1");
    expect(h.endpoint.owner("T1")).toBe("person");

    // After quiet period, bot input reclaims ownership.
    vi.advanceTimersByTime(150);
    await h.send("Input.dispatchMouseEvent", { type: "mousePressed" }, { sessionId: "pane-p1" });
    expect(h.endpoint.owner("T1")).toBe("bot");

    // Explicit hold overrides even newer bot timestamps, and releasing restores bot ownership.
    h.endpoint.hold("T1", true);
    expect(h.endpoint.owner("T1")).toBe("person");
    h.endpoint.hold("T1", false);
    expect(h.endpoint.owner("T1")).toBe("bot");
  });

  it("allows only read/setup/readOnly-runtime/bringToFront-self on a held tab and blocks mutations, closes, and fronting other tabs", async () => {
    const h = makeHarness([
      { tab: "p1", target: "T1", url: "https://a.test", title: "A" },
      { tab: "p2", target: "T2", url: "https://b.test", title: "B" },
    ]);
    await h.send("Target.setAutoAttach");
    h.endpoint.hold("T1", true);

    // Allowed on held tab: reads, setup, readOnly Runtime calls, and fronting the held tab itself.
    expect(await h.send("Page.getFrameTree", {}, { sessionId: "pane-p1" })).toMatchObject({ result: { ok: true } });
    expect(await h.send("DOM.enable", {}, { sessionId: "pane-p1" })).toMatchObject({ result: { ok: true } });
    expect(await h.send("Page.createIsolatedWorld", {}, { sessionId: "pane-p1" })).toMatchObject({ result: { ok: true } });
    expect(await h.send("Fetch.continueRequest", {}, { sessionId: "pane-p1" })).toMatchObject({ result: { ok: true } });
    expect(await h.send("Runtime.evaluate", { expression: "1+1" }, { sessionId: "pane-p1", readOnly: true })).toMatchObject({
      result: { ok: true },
    });
    expect(await h.send("Runtime.callFunctionOn", {}, { sessionId: "pane-p1", readOnly: true })).toMatchObject({
      result: { ok: true },
    });
    expect(await h.send("Page.bringToFront", {}, { sessionId: "pane-p1" })).toMatchObject({ result: {} });
    expect(await h.send("Target.activateTarget", { targetId: "T1" })).toMatchObject({ result: {} });
    expect(h.fronts).toEqual(["p1", "p1"]);

    // Refused on held tab: mutating calls, non-readOnly Runtime calls, Page.close, Target.closeTarget.
    for (const [method, opts] of [
      ["Input.dispatchKeyEvent", { sessionId: "pane-p1" }],
      ["Page.navigate", { sessionId: "pane-p1" }],
      ["Page.close", { sessionId: "pane-p1" }],
      ["Runtime.evaluate", { sessionId: "pane-p1", readOnly: false }],
      ["Runtime.callFunctionOn", { sessionId: "pane-p1" }],
    ] as const) {
      expect(await h.send(method, {}, opts), method).toMatchObject({
        error: { code: -32000, message: PERSON_HOLDS_TAB },
      });
    }
    expect(await h.send("Target.closeTarget", { targetId: "T1" })).toMatchObject({
      error: { code: -32000, message: PERSON_HOLDS_TAB },
    });
    expect(h.closedTabs).toEqual([]);

    // Refused on OTHER tabs: bringing another tab to front would steal focus from the held tab.
    expect(await h.send("Page.bringToFront", {}, { sessionId: "pane-p2" })).toMatchObject({
      error: { code: -32000, message: PERSON_HOLDS_TAB },
    });
    expect(await h.send("Target.activateTarget", { targetId: "T2" })).toMatchObject({
      error: { code: -32000, message: PERSON_HOLDS_TAB },
    });

    // Creating a new tab while any tab is held forces background=true; default URL is about:blank.
    const created = await h.send("Target.createTarget", {});
    expect(created.result).toEqual({ targetId: "target-p3" });
    expect(h.created).toEqual([{ url: "about:blank", background: true }]);

    // Closing the unheld tab succeeds normally.
    expect(await h.send("Target.closeTarget", { targetId: "T2" })).toMatchObject({ result: { success: true } });
    expect(h.closedTabs).toEqual(["p2"]);
  });
});

describe("PaneEndpoint input gating, navigation priming, and page command translation", () => {
  it("waits for quietMs after personInput, caps wait at maxHoldMs, serializes queued commands, and aborts if held during wait", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T10:00:00.000Z"));

    const h = makeHarness(
      [{ tab: "p1", target: "T1", url: "https://a.test", title: "A" }],
      { quietMs: 200, maxHoldMs: 450 },
    );
    await h.send("Target.setAutoAttach");

    // Person is active: bot input and a following non-input command must both queue behind the quiet gate.
    h.endpoint.personInput("p1");
    const inputPromise = h.send("Input.dispatchKeyEvent", { key: "a" }, { sessionId: "pane-p1" });
    const followPromise = h.send("DOM.getDocument", {}, { sessionId: "pane-p1" });

    await vi.advanceTimersByTimeAsync(150);
    expect(h.commands).toEqual([]);

    // Another person input resets the quiet timer; advancing past maxHoldMs releases anyway.
    h.endpoint.personInput("p1");
    await vi.advanceTimersByTimeAsync(150);
    expect(h.commands).toEqual([]);

    await vi.advanceTimersByTimeAsync(160);
    expect(await inputPromise).toMatchObject({ result: { ok: true, method: "Input.dispatchKeyEvent" } });
    expect(await followPromise).toMatchObject({ result: { ok: true, method: "DOM.getDocument" } });
    expect(h.commands.map((c) => c.method)).toEqual(["Input.dispatchKeyEvent", "DOM.getDocument"]);

    // If the person grabs a hold while bot input is waiting in the quiet gate, it is refused upon wake.
    h.commands.length = 0;
    h.endpoint.personInput("p1");
    const blockedPromise = h.send("Input.dispatchMouseEvent", { type: "mousePressed" }, { sessionId: "pane-p1" });
    await vi.advanceTimersByTimeAsync(50);
    h.endpoint.hold("T1", true);
    await vi.advanceTimersByTimeAsync(200);
    expect(await blockedPromise).toMatchObject({
      error: { code: -32000, message: PERSON_HOLDS_TAB },
    });
    expect(h.commands).toEqual([]);
  });

  it("enables focus emulation on Page.enable, primes events on navigate/reload with primeMs cap, strips waitForDebuggerOnStart, and refuses device metrics override", async () => {
    vi.useFakeTimers();
    let stallPrime = false;
    const h = makeHarness(
      [{ tab: "p1", target: "T1", url: "https://a.test", title: "A" }],
      { primeMs: 120 },
      {
        async command(_tab, method) {
          if (stallPrime && method === "Network.enable") {
            return new Promise<Params>(() => {});
          }
          return { ok: true, method };
        },
      },
    );
    await h.send("Target.setAutoAttach");

    // Page.enable triggers Emulation.setFocusEmulationEnabled(true) alongside Page.enable.
    await h.send("Page.enable", {}, { sessionId: "pane-p1" });
    expect(h.commands.map((c) => [c.method, c.params])).toEqual([
      ["Emulation.setFocusEmulationEnabled", { enabled: true }],
      ["Page.enable", {}],
    ]);

    // Target.setAutoAttach forces waitForDebuggerOnStart: false so pages never freeze across restarts.
    h.commands.length = 0;
    await h.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, { sessionId: "pane-p1" });
    expect(h.commands).toEqual([
      { tab: "p1", method: "Target.setAutoAttach", params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true } },
    ]);

    // Emulation.setDeviceMetricsOverride is refused on both page and viewer sessions.
    expect(await h.send("Emulation.setDeviceMetricsOverride", {}, { sessionId: "pane-p1" })).toMatchObject({
      error: { code: -32000, message: "A desktop pane is sized by the app window." },
    });

    // Page.reload primes Network.enable, Page.enable, and Page.setLifecycleEventsEnabled before executing.
    h.commands.length = 0;
    await h.send("Page.reload", { ignoreCache: true }, { sessionId: "pane-p1" });
    expect(h.commands.map((c) => [c.method, c.params])).toEqual([
      ["Network.enable", {}],
      ["Page.enable", {}],
      ["Page.setLifecycleEventsEnabled", { enabled: true }],
      ["Page.reload", { ignoreCache: true }],
    ]);

    // Page.navigate still proceeds if priming hangs past primeMs.
    h.commands.length = 0;
    stallPrime = true;
    const navPromise = h.send("Page.navigate", { url: "https://b.test" }, { sessionId: "pane-p1" });
    await vi.advanceTimersByTimeAsync(125);
    expect(await navPromise).toMatchObject({ result: { ok: true, method: "Page.navigate" } });
    expect(h.commands.map((c) => c.method)).toEqual(["Network.enable", "Page.navigate"]);

    // Page.close delegates to channel.closeTab.
    expect(await h.send("Page.close", {}, { sessionId: "pane-p1" })).toMatchObject({ result: {} });
    expect(h.closedTabs).toEqual(["p1"]);
  });
});

describe("PaneEndpoint viewers, child sessions, and event routing", () => {
  it("routes viewer screencasts with multi-viewer refcounting, allows viewer bringToFront even when held, and cleans up on detach", async () => {
    const h = makeHarness([{ tab: "p1", target: "T1", url: "https://a.test", title: "A" }]);
    await h.send("Target.setAutoAttach");
    h.endpoint.hold("T1", true);

    const v1 = (await h.send("Target.attachToTarget", { targetId: "T1" })).result?.sessionId as string;
    const v2 = (await h.send("Target.attachToTarget", { targetId: "T1" })).result?.sessionId as string;
    expect([v1, v2]).toEqual(["pane-p1~v1", "pane-p1~v2"]);

    // Viewer sessions bypass the bot hold (viewers represent the person), can front, and reject device metrics override.
    expect(await h.send("Page.bringToFront", {}, { sessionId: v1 })).toMatchObject({ result: {} });
    expect(h.fronts).toEqual(["p1"]);
    expect(await h.send("Emulation.setDeviceMetricsOverride", {}, { sessionId: v1 })).toMatchObject({
      error: { code: -32000, message: "A desktop pane is sized by the app window." },
    });

    // Both viewers start screencast; frames only go to casting viewers, never to the page session.
    await h.send("Page.startScreencast", { format: "jpeg" }, { sessionId: v1 });
    await h.send("Page.startScreencast", { format: "jpeg" }, { sessionId: v2 });
    h.messages.length = 0;
    h.endpoint.pageEvent("p1", "Page.screencastFrame", { data: "frame-1" });
    await h.flushMicrotasks();
    expect(h.messages.map((m) => m.sessionId)).toEqual([v1, v2]);

    // Stopping screencast on v1 suppresses Page.stopScreencast to the channel while v2 is still casting.
    h.commands.length = 0;
    await h.send("Page.stopScreencast", {}, { sessionId: v1 });
    expect(h.commands).toEqual([]);

    h.messages.length = 0;
    h.endpoint.pageEvent("p1", "Page.screencastFrame", { data: "frame-2" });
    await h.flushMicrotasks();
    expect(h.messages.map((m) => m.sessionId)).toEqual([v2]);

    // Detaching the last casting viewer stops the screencast on the channel and invalidates its session id.
    h.commands.length = 0;
    await h.send("Target.detachFromTarget", { sessionId: v2 });
    expect(h.commands.map((c) => c.method)).toEqual(["Page.stopScreencast"]);
    expect(await h.send("Page.bringToFront", {}, { sessionId: v2 })).toMatchObject({
      error: { code: -32000, message: "No session with given id" },
    });

    // Regular page events fan out to the announced page session and any remaining attached viewers.
    h.messages.length = 0;
    h.endpoint.pageEvent("p1", "Page.loadEventFired", { timestamp: 1 });
    await h.flushMicrotasks();
    expect(h.messages.map((m) => m.sessionId)).toEqual(["pane-p1", v1]);
  });

  it("namespaces child iframe/worker session ids on events and unrenames Target.detachFromTarget back to the pane", async () => {
    const h = makeHarness([{ tab: "p1", target: "T1", url: "https://a.test", title: "A" }]);
    await h.send("Target.setAutoAttach");
    const v1 = (await h.send("Target.attachToTarget", { targetId: "T1" })).result?.sessionId as string;

    // Target.attachedToTarget on the page is renamed with pane-p1: prefix and NOT fanned out to viewers.
    h.messages.length = 0;
    h.endpoint.pageEvent("p1", "Target.attachedToTarget", { sessionId: "iframe-7", targetInfo: { type: "iframe" } });
    h.endpoint.pageEvent("p1", "Runtime.consoleAPICalled", { args: [] }, "iframe-7");
    h.endpoint.pageEvent("p1", "Target.detachedFromTarget", { sessionId: "nested-9" }, "iframe-7");
    // Events for an unknown tab are ignored safely.
    h.endpoint.pageEvent("p999", "Page.loadEventFired", {});
    await h.flushMicrotasks();

    expect(h.messages).toEqual([
      {
        method: "Target.attachedToTarget",
        sessionId: "pane-p1",
        params: { sessionId: "pane-p1:iframe-7", targetInfo: { type: "iframe" } },
      },
      {
        method: "Runtime.consoleAPICalled",
        sessionId: "pane-p1:iframe-7",
        params: { args: [] },
      },
      {
        method: "Target.detachedFromTarget",
        sessionId: "pane-p1:iframe-7",
        params: { sessionId: "pane-p1:nested-9" },
      },
    ]);
    expect(h.messages.some((m) => m.sessionId === v1)).toBe(false);

    // Child commands forward to channel with the stripped child session id, and unrename Target.detachFromTarget params.
    h.commands.length = 0;
    await h.send("DOM.getDocument", { depth: 1 }, { sessionId: "pane-p1:iframe-7" });
    await h.send("Target.detachFromTarget", { sessionId: "pane-p1:nested-9" }, { sessionId: "pane-p1:iframe-7" });
    expect(h.commands).toEqual([
      { tab: "p1", method: "DOM.getDocument", params: { depth: 1 }, session: "iframe-7" },
      { tab: "p1", method: "Target.detachFromTarget", params: { sessionId: "nested-9" }, session: "iframe-7" },
    ]);

    // Invalid session routes fail cleanly with Refusal.
    for (const badSession of ["unknown", "pane-p999", "pane-p1~v999"]) {
      expect(await h.send("DOM.getDocument", {}, { sessionId: badSession }), badSession).toMatchObject({
        error: { code: -32000, message: "No session with given id" },
      });
    }
  });

  it("translates PaneDownload begin, progress, completed, and canceled events into Browser.download* CDP events", async () => {
    const h = makeHarness([{ tab: "p1", target: "T1", url: "https://a.test", title: "A" }]);
    h.endpoint.download({ tab: "p1", guid: "dl-1", state: "begin", url: "https://a.test/report.pdf", name: "report.pdf" });
    h.endpoint.download({ tab: "p999", guid: "dl-2", state: "begin" });
    h.endpoint.download({ tab: "p1", guid: "dl-1", state: "inProgress", received: 512, total: 1024 });
    h.endpoint.download({ tab: "p1", guid: "dl-1", state: "completed", received: 1024, total: 1024, path: "/tmp/report.pdf" });
    h.endpoint.download({ tab: "p1", guid: "dl-2", state: "canceled" });
    await h.flushMicrotasks();

    expect(h.messages).toEqual([
      {
        method: "Browser.downloadWillBegin",
        params: { frameId: "T1", guid: "dl-1", url: "https://a.test/report.pdf", suggestedFilename: "report.pdf" },
      },
      {
        method: "Browser.downloadWillBegin",
        params: { frameId: "", guid: "dl-2", url: "", suggestedFilename: "" },
      },
      {
        method: "Browser.downloadProgress",
        params: { guid: "dl-1", receivedBytes: 512, totalBytes: 1024, state: "inProgress" },
      },
      {
        method: "Browser.downloadProgress",
        params: { guid: "dl-1", receivedBytes: 1024, totalBytes: 1024, state: "completed", filePath: "/tmp/report.pdf" },
      },
      {
        method: "Browser.downloadProgress",
        params: { guid: "dl-2", receivedBytes: 0, totalBytes: 0, state: "canceled" },
      },
    ]);
  });
});
