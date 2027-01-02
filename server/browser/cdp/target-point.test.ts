import { runInNewContext } from "node:vm";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CdpSession } from "./connection.ts";
import { CdpProtocolError, DriverError, UnconfirmedInput } from "./errors.ts";
import type { FrameRecord, FrameTree } from "./frames.ts";
import type { NodeHandle } from "./refs.ts";
import { checkPress, hoverDelivered, targetPoint, type PointerGuard } from "./target-point.ts";

type SendHandler = (method: string, params?: Record<string, unknown>) => unknown | Promise<unknown>;

interface SentCommand {
  method: string;
  params: Record<string, unknown>;
  options: Record<string, unknown>;
}

interface SessionStub {
  session: CdpSession;
  sent: SentCommand[];
}

function makeSession(id: string, sendImpl: SendHandler): SessionStub {
  const sent: SentCommand[] = [];
  const session = {
    id,
    send: vi.fn(async (method: string, params: Record<string, unknown> = {}, options: Record<string, unknown> = {}) => {
      sent.push({ method, params, options });
      return await sendImpl(method, params);
    }),
  } as unknown as CdpSession;
  return { session, sent };
}

function makeFrameTree(options: {
  records: FrameRecord[];
  mainFrameId?: string;
  rootBySession?: Map<CdpSession, string>;
}): FrameTree {
  const mainFrameId = options.mainFrameId ?? options.records[0]?.id ?? "frame-main";
  const byId = new Map(options.records.map((record) => [record.id, record]));
  return {
    mainFrameId,
    mainSession: byId.get(mainFrameId)?.session,
    get main() {
      return byId.get(mainFrameId);
    },
    all: () => options.records,
    get: (frameId: string) => byId.get(frameId),
    rootOf: (session: CdpSession) => options.rootBySession?.get(session) ?? mainFrameId,
    inWorld: vi.fn(async (frameId: string, fn: (session: CdpSession, contextId: number) => Promise<unknown>) => {
      const frame = byId.get(frameId);
      if (!frame) throw new DriverError("not-found", "The frame is gone.");
      return fn(frame.session, 7);
    }),
  } as unknown as FrameTree;
}

function rectOf(left: number, top: number, width: number, height: number) {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
  };
}

function setRects(el: object, rects: Array<ReturnType<typeof rectOf>>): void {
  Object.defineProperty(el, "getClientRects", {
    configurable: true,
    value: () => rects,
  });
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => {
      if (!rects.length) return rectOf(0, 0, 0, 0);
      const left = Math.min(...rects.map((r) => r.left));
      const top = Math.min(...rects.map((r) => r.top));
      const right = Math.max(...rects.map((r) => r.right));
      const bottom = Math.max(...rects.map((r) => r.bottom));
      return rectOf(left, top, right - left, bottom - top);
    },
  });
}

interface DomFrameEnv {
  win: Window;
  doc: Window["document"];
  sandbox: Record<string, unknown>;
  nodes: Map<number, Element>;
  registerNode: (backendNodeId: number, el: Element) => number;
  setElementFromPoint: (fn: (x: number, y: number) => Element | null) => void;
  setAnimations: (el: Element, animations: unknown[]) => void;
  setTimelineTime: (ms: number) => void;
  setHovered: (elements: Element[]) => void;
  dispatchTrusted: (event: Record<string, unknown>) => { defaultPrevented: boolean; stopped: boolean };
  session: SessionStub;
}

const activeWindows: Window[] = [];

afterEach(async () => {
  while (activeWindows.length) {
    await activeWindows.pop()?.close();
  }
});

function createDomFrame(options: {
  sessionId?: string;
  innerWidth?: number;
  innerHeight?: number;
  scrollX?: number;
  scrollY?: number;
  extraSend?: SendHandler;
} = {}): DomFrameEnv {
  const win = new Window({ url: "https://example.test/app" });
  activeWindows.push(win);
  const doc = win.document;
  const nodes = new Map<number, Element>();
  const animationsByEl = new WeakMap<Element, unknown[]>();
  const hovered = new Set<Element>();
  const listeners = new Map<string, Set<(ev: Record<string, unknown>) => void>>();
  let timelineTime = 100;
  let hitFn: (x: number, y: number) => Element | null = () => null;
  let objectCounter = 1;
  const remoteObjects = new Map<string, unknown>();

  Object.defineProperty(doc, "elementFromPoint", {
    configurable: true,
    value: (x: number, y: number) => hitFn(x, y),
  });
  Object.defineProperty(doc, "timeline", {
    configurable: true,
    value: {
      get currentTime() {
        return timelineTime;
      },
    },
  });
  Object.defineProperty(doc, "getAnimations", {
    configurable: true,
    value: () => {
      const all: unknown[] = [];
      for (const el of nodes.values()) {
        const list = animationsByEl.get(el);
        if (list?.length) all.push(...list);
      }
      return all;
    },
  });

  const origMatches = win.Element.prototype.matches;
  win.Element.prototype.matches = function patchedMatches(selector: string): boolean {
    if (selector === ":is(*):hover") return hovered.has(this as unknown as Element);
    try {
      return origMatches.call(this, selector);
    } catch {
      return false;
    }
  };
  const origQueryAll = doc.querySelectorAll.bind(doc);
  doc.querySelectorAll = ((selector: string) => {
    if (selector === ":is(*):hover") return [...hovered] as unknown as ReturnType<typeof origQueryAll>;
    return origQueryAll(selector);
  }) as typeof doc.querySelectorAll;
  Object.defineProperty(win.Element.prototype, "getAnimations", {
    configurable: true,
    value: function getAnimations() {
      return animationsByEl.get(this as unknown as Element) ?? [];
    },
  });

  const addEventListener = (type: string, fn: (ev: Record<string, unknown>) => void, opts?: { signal?: AbortSignal }) => {
    const set = listeners.get(type) ?? new Set();
    set.add(fn);
    listeners.set(type, set);
    opts?.signal?.addEventListener("abort", () => {
      set.delete(fn);
    });
  };

  const sandbox: Record<string, unknown> = {
    document: doc,
    window: win,
    location: win.location,
    innerWidth: options.innerWidth ?? 800,
    innerHeight: options.innerHeight ?? 600,
    scrollX: options.scrollX ?? 0,
    scrollY: options.scrollY ?? 0,
    Node: win.Node,
    Element: win.Element,
    HTMLInputElement: win.HTMLInputElement,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: (t: number) => void) => {
      setTimeout(() => cb(timelineTime), 0);
      return 1;
    },
    getComputedStyle: (el: Parameters<Window["getComputedStyle"]>[0]) => win.getComputedStyle(el),
    addEventListener,
    Math,
    Number,
    Object,
    Array,
    String,
    Boolean,
    JSON,
    Promise,
    Symbol,
  };
  sandbox.globalThis = sandbox;

  const session = makeSession(options.sessionId ?? "sess-main", async (method, params = {}) => {
    if (options.extraSend) {
      const handled = await options.extraSend(method, params);
      if (handled !== undefined) return handled;
    }
    switch (method) {
      case "DOM.resolveNode": {
        const backendNodeId = Number(params.backendNodeId);
        const node = nodes.get(backendNodeId);
        if (!node) throw new CdpProtocolError("DOM.resolveNode", "No node with given id found");
        const objectId = `obj-${objectCounter++}`;
        remoteObjects.set(objectId, node);
        return { object: { objectId } };
      }
      case "Runtime.releaseObject": {
        remoteObjects.delete(String(params.objectId ?? ""));
        return {};
      }
      case "Runtime.evaluate": {
        const expression = String(params.expression ?? "");
        const value = await runInNewContext(expression, sandbox);
        return { result: { value } };
      }
      case "Runtime.callFunctionOn": {
        const decl = String(params.functionDeclaration ?? "");
        const rawArgs = (params.arguments as Array<{ value?: unknown }> | undefined) ?? [];
        const args = rawArgs.map((arg) => arg.value);
        const target = params.objectId ? remoteObjects.get(String(params.objectId)) : sandbox;
        const fn = runInNewContext(`(${decl})`, sandbox) as (...fnArgs: unknown[]) => unknown;
        const value = await fn.apply(target, args);
        if (params.returnByValue === false) {
          if (value && typeof value === "object") {
            const objectId = `obj-${objectCounter++}`;
            remoteObjects.set(objectId, value);
            return { result: { type: "object", objectId } };
          }
          return { result: { type: typeof value, value } };
        }
        return { result: { value } };
      }
      default:
        return {};
    }
  });

  const registerNode = (backendNodeId: number, el: Element) => {
    nodes.set(backendNodeId, el);
    return backendNodeId;
  };

  const dispatchTrusted = (event: Record<string, unknown>) => {
    let defaultPrevented = false;
    let stopped = false;
    const ev: Record<string, unknown> = {
      isTrusted: true,
      button: 0,
      pointerType: "mouse",
      pointerId: 1,
      clientX: 0,
      clientY: 0,
      composedPath: () => [],
      preventDefault: () => { defaultPrevented = true; },
      stopImmediatePropagation: () => { stopped = true; },
      ...event,
    };
    const type = String(ev.type);
    const snapshot = Array.from(listeners.get(type) ?? []);
    for (const fn of snapshot) {
      fn(ev);
      if (stopped) break;
    }
    return { defaultPrevented, stopped };
  };

  return {
    win,
    doc,
    sandbox,
    nodes,
    registerNode,
    setElementFromPoint: (fn) => { hitFn = fn; },
    setAnimations: (el, animations) => { animationsByEl.set(el, animations); },
    setTimelineTime: (ms) => { timelineTime = ms; },
    setHovered: (elements) => {
      hovered.clear();
      for (const el of elements) hovered.add(el);
    },
    dispatchTrusted,
    session,
  };
}

function makeSimpleHarness(sendImpl: SendHandler) {
  const stub = makeSession("sess-main", sendImpl);
  const frames = makeFrameTree({
    records: [{ id: "frame-main", parentId: null, session: stub.session, url: "https://example.test/", loaderId: null }],
  });
  const handle: NodeHandle = { frameId: "frame-main", session: stub.session, backendNodeId: 101 };
  return { stub, frames, handle };
}

describe("cdp target-point", () => {
  describe("probe problem mapping and basic geometry", () => {
    it("maps gone, hidden, disabled, moving (with motionMs), and covered probe failures to DriverError codes", async () => {
      const cases: Array<{ probe: Record<string, unknown>; code: string; detail?: Record<string, unknown>; match: RegExp }> = [
        { probe: { problem: "gone" }, code: "not-found", match: /element is gone/i },
        { probe: { problem: "hidden" }, code: "not-visible", match: /not visible/i },
        { probe: { problem: "moving", remainingMs: 42 }, code: "not-visible", detail: { motionMs: 42 }, match: /still moving/i },
        { probe: { problem: "moving" }, code: "not-visible", detail: undefined, match: /still moving/i },
        { probe: { problem: "disabled" }, code: "not-editable", match: /disabled/i },
        { probe: { problem: "covered", covering: '<div#modal.overlay> "Blocking"' }, code: "covered", detail: { covering: '<div#modal.overlay> "Blocking"' }, match: /covered by <div#modal\.overlay>/i },
      ];

      for (const testCase of cases) {
        const { frames, handle } = makeSimpleHarness((method) => {
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
          if (method === "Runtime.callFunctionOn") return { result: { value: testCase.probe } };
          return {};
        });
        await expect(targetPoint(frames, handle)).rejects.toMatchObject({
          name: "DriverError",
          code: testCase.code,
          detail: testCase.detail,
          message: expect.stringMatching(testCase.match),
        });
      }
    });

    it("throws not-found when DOM.resolveNode reports a detached or missing node", async () => {
      const { frames, handle } = makeSimpleHarness((method) => {
        if (method === "DOM.resolveNode") throw new CdpProtocolError("DOM.resolveNode", "Node is detached from document");
        return {};
      });
      await expect(targetPoint(frames, handle)).rejects.toMatchObject({
        name: "DriverError",
        code: "not-found",
        message: "The element is gone.",
      });
    });

    it("returns the center of the largest visible clipped rect and detects disconnected/zero-area/disabled nodes in DOM probe", async () => {
      const env = createDomFrame({ innerWidth: 400, innerHeight: 300 });
      const frames = makeFrameTree({
        records: [{ id: "frame-main", parentId: null, session: env.session.session, url: "https://example.test/", loaderId: null }],
      });

      // Disconnected node -> gone
      const detached = env.doc.createElement("button");
      detached.textContent = "Detached";
      setRects(detached, [rectOf(10, 10, 100, 40)]);
      env.registerNode(1, detached);
      await expect(targetPoint(frames, { frameId: "frame-main", session: env.session.session, backendNodeId: 1 }, { waitForStable: false }))
        .rejects.toMatchObject({ code: "not-found" });

      // Sub-pixel rect (area <= 0.99) -> hidden
      const tiny = env.doc.createElement("button");
      env.doc.body.append(tiny);
      setRects(tiny, [rectOf(10, 10, 0.5, 1)]);
      env.registerNode(2, tiny);
      await expect(targetPoint(frames, { frameId: "frame-main", session: env.session.session, backendNodeId: 2 }, { waitForStable: false }))
        .rejects.toMatchObject({ code: "not-visible" });

      // aria-disabled ancestor blocks wantEnabled=true but succeeds when wantEnabled=false (hover)
      const disabledGroup = env.doc.createElement("div");
      disabledGroup.setAttribute("aria-disabled", "TRUE");
      const btn = env.doc.createElement("button");
      btn.textContent = "Submit";
      disabledGroup.append(btn);
      env.doc.body.append(disabledGroup);
      setRects(btn, [rectOf(20, 40, 80, 30)]);
      env.setElementFromPoint(() => btn);
      env.registerNode(3, btn);

      await expect(targetPoint(frames, { frameId: "frame-main", session: env.session.session, backendNodeId: 3 }, { waitForStable: false }))
        .rejects.toMatchObject({ code: "not-editable" });
      const hoverPoint = await targetPoint(
        frames,
        { frameId: "frame-main", session: env.session.session, backendNodeId: 3 },
        { waitForStable: false, wantEnabled: false },
      );
      expect(hoverPoint).toEqual({ x: 60, y: 55 });

      // Multi-rect element clipped by viewport: chooses the largest visible region
      const clipped = env.doc.createElement("button");
      clipped.textContent = "Wide";
      env.doc.body.append(clipped);
      // First rect partially off-screen right: clipped to [350..400] x [10..30] => area 1000
      // Second rect fully on-screen: [50..250] x [100..160] => area 12000 (largest)
      setRects(clipped, [rectOf(350, 10, 200, 20), rectOf(50, 100, 200, 60)]);
      env.setElementFromPoint(() => clipped);
      env.registerNode(4, clipped);

      const point = await targetPoint(frames, { frameId: "frame-main", session: env.session.session, backendNodeId: 4 }, { waitForStable: false });
      expect(point).toEqual({ x: 150, y: 130 });
    });

    it("falls back from center to offset/edge/grid points when partially covered and formats covering tag cleanly when fully covered", async () => {
      const env = createDomFrame({ innerWidth: 400, innerHeight: 300 });
      const frames = makeFrameTree({
        records: [{ id: "frame-main", parentId: null, session: env.session.session, url: "https://example.test/", loaderId: null }],
      });

      const target = env.doc.createElement("button");
      target.textContent = "Save";
      const overlay = env.doc.createElement("div");
      overlay.id = "toast";
      overlay.className = "banner urgent extra-class";
      overlay.textContent = "   Notice    bar   ";
      env.doc.body.append(target, overlay);
      setRects(target, [rectOf(100, 100, 120, 40)]);
      env.registerNode(10, target);

      // Cover center (x <= 180) so probe skips center and hits an exposed point on the right side
      env.setElementFromPoint((x, y) => (x > 195 && x < 220 && y >= 100 && y < 140 ? target : overlay));
      const exposed = await targetPoint(frames, { frameId: "frame-main", session: env.session.session, backendNodeId: 10 }, { waitForStable: false });
      expect(exposed.x).toBeGreaterThan(195);
      expect(exposed.x).toBeLessThan(220);

      // Completely covered -> reports tag#id.class1.class2 "text"
      env.setElementFromPoint(() => overlay);
      await expect(targetPoint(frames, { frameId: "frame-main", session: env.session.session, backendNodeId: 10 }, { waitForStable: false }))
        .rejects.toMatchObject({
          code: "covered",
          detail: { covering: '<div#toast.banner.urgent> "Notice bar"' },
        });

      // Completely off-viewport -> reports outside page
      setRects(target, [rectOf(-300, -300, 50, 20)]);
      await expect(targetPoint(frames, { frameId: "frame-main", session: env.session.session, backendNodeId: 10 }, { waitForStable: false }))
        .rejects.toMatchObject({
          code: "covered",
          detail: { covering: "nothing (the point is outside the page)" },
        });

      // Covered by an <input> must NOT leak input value/text into the covering description
      setRects(target, [rectOf(100, 100, 120, 40)]);
      const secretInput = env.doc.createElement("input");
      secretInput.id = "pin";
      secretInput.textContent = "9999";
      env.doc.body.append(secretInput);
      env.setElementFromPoint(() => secretInput);
      await expect(targetPoint(frames, { frameId: "frame-main", session: env.session.session, backendNodeId: 10 }, { waitForStable: false }))
        .rejects.toMatchObject({
          code: "covered",
          detail: { covering: "<input#pin>" },
        });
    });

    it("enforces exact center for position-sensitive controls (range/slider/canvas) without edge fallback", async () => {
      const env = createDomFrame({ innerWidth: 400, innerHeight: 300 });
      const frames = makeFrameTree({
        records: [{ id: "frame-main", parentId: null, session: env.session.session, url: "https://example.test/", loaderId: null }],
      });

      const slider = env.doc.createElement("input");
      slider.type = "range";
      const blocker = env.doc.createElement("div");
      blocker.id = "center-badge";
      env.doc.body.append(slider, blocker);
      setRects(slider, [rectOf(100, 100, 100, 20)]);
      env.registerNode(11, slider);

      // Only center (150, 110) is blocked; edges are clear, yet positionMatters must fail covered instead of shifting click point
      env.setElementFromPoint((x, y) => (Math.abs(x - 150) < 5 && Math.abs(y - 110) < 5 ? blocker : slider));
      await expect(targetPoint(frames, { frameId: "frame-main", session: env.session.session, backendNodeId: 11 }, { waitForStable: false, preferred: { x: 110, y: 110 } }))
        .rejects.toMatchObject({ code: "covered", detail: { covering: "<div#center-badge>" } });

      // Unblocked center succeeds and returns exact center even when a different preferred point was supplied
      env.setElementFromPoint(() => slider);
      const center = await targetPoint(frames, { frameId: "frame-main", session: env.session.session, backendNodeId: 11 }, { waitForStable: false, preferred: { x: 110, y: 110 } });
      expect(center).toEqual({ x: 150, y: 110 });
    });
  });

  describe("shadow DOM, labels, nested controls, and toggle semantics", () => {
    it("pierces open shadow roots during hit testing and accepts pointer-events:none descendants inside a control", async () => {
      const env = createDomFrame({ innerWidth: 400, innerHeight: 300 });
      const frames = makeFrameTree({
        records: [{ id: "frame-main", parentId: null, session: env.session.session, url: "https://example.test/", loaderId: null }],
      });

      const host = env.doc.createElement("div");
      const shadow = host.attachShadow({ mode: "open" });
      const shadowBtn = env.doc.createElement("button");
      const iconSpan = env.doc.createElement("span");
      shadowBtn.append(iconSpan);
      shadow.append(shadowBtn);
      env.doc.body.append(host);

      setRects(shadowBtn, [rectOf(40, 50, 100, 30)]);
      Object.defineProperty(shadow, "elementFromPoint", {
        configurable: true,
        value: () => iconSpan,
      });
      env.setElementFromPoint(() => host);
      env.registerNode(20, shadowBtn);

      const point = await targetPoint(frames, { frameId: "frame-main", session: env.session.session, backendNodeId: 20 }, { waitForStable: false });
      expect(point).toEqual({ x: 90, y: 65 });

      // Target is a non-control span with pointer-events:none whose closest control is the button receiving the hit
      const outerBtn = env.doc.createElement("button");
      const labelSpan = env.doc.createElement("span");
      labelSpan.style.pointerEvents = "none";
      outerBtn.append(labelSpan);
      env.doc.body.append(outerBtn);
      setRects(labelSpan, [rectOf(200, 50, 80, 24)]);
      env.setElementFromPoint(() => outerBtn);
      env.registerNode(21, labelSpan);

      const passthrough = await targetPoint(frames, { frameId: "frame-main", session: env.session.session, backendNodeId: 21 }, { waitForStable: false });
      expect(passthrough).toEqual({ x: 240, y: 62 });
    });

    it("accepts clicks on a checkbox's associated <label> and tracks toggle satisfaction and radio uncheck refusal", async () => {
      const env = createDomFrame({ innerWidth: 400, innerHeight: 300 });
      const frames = makeFrameTree({
        records: [{ id: "frame-main", parentId: null, session: env.session.session, url: "https://example.test/", loaderId: null }],
      });

      const label = env.doc.createElement("label");
      const checkbox = env.doc.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = true;
      label.append(checkbox, "Accept terms");
      env.doc.body.append(label);
      Object.defineProperty(checkbox, "labels", { configurable: true, value: [label] });
      Object.defineProperty(label, "control", { configurable: true, value: checkbox });
      // Checkbox itself has 0 rect (styled hidden); label provides the visible hit box
      setRects(checkbox, []);
      setRects(label, [rectOf(20, 20, 140, 24)]);
      env.setElementFromPoint(() => label);
      env.registerNode(22, checkbox);

      const guard: PointerGuard = { toggle: { checked: true }, intercept: false };
      const pt = await targetPoint(
        frames,
        { frameId: "frame-main", session: env.session.session, backendNodeId: 22 },
        { waitForStable: false, preferred: { x: 90, y: 32 }, guard },
      );
      expect(pt).toEqual({ x: 90, y: 32 });
      expect(guard.toggle?.satisfied).toBe(true);

      // Trying to uncheck an already-checked radio fails with not-editable
      const radio = env.doc.createElement("input");
      radio.type = "radio";
      radio.checked = true;
      env.doc.body.append(radio);
      setRects(radio, [rectOf(20, 80, 20, 20)]);
      env.setElementFromPoint(() => radio);
      env.registerNode(23, radio);

      await expect(targetPoint(
        frames,
        { frameId: "frame-main", session: env.session.session, backendNodeId: 23 },
        { waitForStable: false, preferred: { x: 30, y: 90 }, guard: { toggle: { checked: false }, intercept: false } },
      )).rejects.toMatchObject({ code: "not-editable" });
    });

    it("detects a nested button inside an anchor link and refuses as ambiguous if the button has a click listener", async () => {
      let buttonHasListener = true;
      let releasedObjectIds: string[] = [];
      const env = createDomFrame({
        extraSend: (method, params = {}) => {
          if (method === "DOMDebugger.getEventListeners") {
            return { listeners: buttonHasListener ? [{ type: "click" }] : [{ type: "focus" }] };
          }
          if (method === "Runtime.releaseObject") {
            releasedObjectIds.push(String(params.objectId ?? ""));
          }
          return undefined;
        },
      });
      const frames = makeFrameTree({
        records: [{ id: "frame-main", parentId: null, session: env.session.session, url: "https://example.test/", loaderId: null }],
      });

      const link = env.doc.createElement("a");
      link.href = "https://example.test/docs";
      const innerBtn = env.doc.createElement("button");
      innerBtn.type = "button";
      innerBtn.textContent = "Open Docs";
      link.append(innerBtn);
      env.doc.body.append(link);
      setRects(link, [rectOf(10, 10, 120, 36)]);
      setRects(innerBtn, [rectOf(10, 10, 120, 36)]);
      env.setElementFromPoint(() => innerBtn);
      env.registerNode(24, link);

      const guard: PointerGuard = {};
      // First pass establishes identity (without preferred)
      const firstPt = await targetPoint(
        frames,
        { frameId: "frame-main", session: env.session.session, backendNodeId: 24 },
        { waitForStable: false, guard },
      );
      expect(firstPt).toEqual({ x: 70, y: 28 });
      expect(guard.identity).toBeTruthy();

      // Second pass with preferred arms WATCH_PRESS, detects linkedButton, queries DOMDebugger.getEventListeners, cleans up, and throws ambiguous
      await expect(targetPoint(
        frames,
        { frameId: "frame-main", session: env.session.session, backendNodeId: 24 },
        { waitForStable: false, preferred: firstPt, guard },
      )).rejects.toMatchObject({
        code: "ambiguous",
        message: /button over this link/i,
      });
      expect(releasedObjectIds.length).toBeGreaterThan(0);
      expect(guard.token).toBeUndefined();

      // When the inner button has no pointer/click listener, the press is permitted and guard.token is armed
      buttonHasListener = false;
      const confirmed = await targetPoint(
        frames,
        { frameId: "frame-main", session: env.session.session, backendNodeId: 24 },
        { waitForStable: false, preferred: firstPt, guard },
      );
      expect(confirmed).toEqual(firstPt);
      expect(guard.token).toBeTruthy();
      await checkPress(frames, guard);
    });
  });

  describe("stability waiting and running CSS animations", () => {
    it("reports moving with remainingMs when a running transform animation affects the target", async () => {
      const env = createDomFrame({ innerWidth: 400, innerHeight: 300 });
      const frames = makeFrameTree({
        records: [{ id: "frame-main", parentId: null, session: env.session.session, url: "https://example.test/", loaderId: null }],
      });

      const movingBtn = env.doc.createElement("button");
      movingBtn.textContent = "Sliding";
      env.doc.body.append(movingBtn);
      setRects(movingBtn, [rectOf(40, 40, 100, 30)]);
      env.setElementFromPoint(() => movingBtn);
      env.setAnimations(movingBtn, [{
        playState: "running",
        pending: false,
        currentTime: 100,
        playbackRate: 2,
        effect: {
          getComputedTiming: () => ({ endTime: 300, delay: 0, easing: "linear" }),
          getKeyframes: () => [{ transform: "translateX(0px)" }, { transform: "translateX(20px)" }],
        },
      }]);
      env.registerNode(30, movingBtn);

      // With preferred + wantEnabled, pendingMotion detects running transform animation and reports (300 - 100) / 2 = 100ms
      await expect(targetPoint(
        frames,
        { frameId: "frame-main", session: env.session.session, backendNodeId: 30 },
        { waitForStable: true, preferred: { x: 90, y: 55 } },
      )).rejects.toMatchObject({
        code: "not-visible",
        detail: { motionMs: 100 },
      });
    });

    it("fails with moving when the bounding box shifts between animation frames", async () => {
      const env = createDomFrame({ innerWidth: 400, innerHeight: 300 });
      const frames = makeFrameTree({
        records: [{ id: "frame-main", parentId: null, session: env.session.session, url: "https://example.test/", loaderId: null }],
      });

      const shifting = env.doc.createElement("button");
      shifting.textContent = "Jitter";
      env.doc.body.append(shifting);
      let call = 0;
      Object.defineProperty(shifting, "getClientRects", {
        configurable: true,
        value: () => {
          call += 1;
          return [rectOf(40 + call * 10, 40, 100, 30)];
        },
      });
      env.setElementFromPoint(() => shifting);
      env.registerNode(31, shifting);

      await expect(targetPoint(
        frames,
        { frameId: "frame-main", session: env.session.session, backendNodeId: 31 },
        { waitForStable: true },
      )).rejects.toMatchObject({
        code: "not-visible",
        message: "The element is still moving.",
      });
    });
  });

  describe("stale action identity, metadata checks, and Accessibility.queryAXTree fallback", () => {
    it("throws stale-ref when guard identity, rowName, linkUrl, or actionBinding diverges from the snapshot", async () => {
      const makeProbeHarness = (probe: Record<string, unknown>, extra?: SendHandler) => makeSimpleHarness((method, params) => {
        if (extra) {
          const out = extra(method, params);
          if (out !== undefined) return out;
        }
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
        if (method === "Runtime.callFunctionOn") return { result: { value: probe } };
        return {};
      });

      const baseProbe = {
        points: [{ x: 20, y: 20 }],
        width: 800,
        height: 600,
        frameTime: 10,
        identity: "id-new",
        row: "Row B",
        url: "https://example.test/b",
        actionBinding: "bind-b",
        name: "Delete",
        role: "button",
      };

      // Guard identity mismatch
      const h1 = makeProbeHarness(baseProbe);
      await expect(targetPoint(h1.frames, h1.handle, { guard: { identity: "id-old" } }))
        .rejects.toMatchObject({ code: "stale-ref" });

      // rowName mismatch
      const h2 = makeProbeHarness(baseProbe);
      await expect(targetPoint(h2.frames, { ...h2.handle, rowName: "Row A" }, { guard: {} }))
        .rejects.toMatchObject({ code: "stale-ref" });

      // linkUrl mismatch
      const h3 = makeProbeHarness(baseProbe);
      await expect(targetPoint(h3.frames, { ...h3.handle, linkUrl: "https://example.test/a" }, { guard: {} }))
        .rejects.toMatchObject({ code: "stale-ref" });

      // actionBinding mismatch (null vs non-null)
      const h4 = makeProbeHarness({ ...baseProbe, actionBinding: undefined });
      await expect(targetPoint(h4.frames, { ...h4.handle, actionBinding: "bind-a" }, { guard: {} }))
        .rejects.toMatchObject({ code: "stale-ref" });
    });

    it("falls back to Accessibility.queryAXTree when name, role, or caption differs on first probe", async () => {
      let axNodes: Array<Record<string, unknown>> = [];
      const { stub, frames, handle } = makeSimpleHarness((method) => {
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
        if (method === "Runtime.callFunctionOn") {
          return {
            result: {
              value: {
                points: [{ x: 45, y: 25 }],
                width: 800,
                height: 600,
                frameTime: 55,
                identity: "id-ax",
                name: "Different DOM label",
                role: "button",
                caption: "Raw (3)",
              },
            },
          };
        }
        if (method === "Accessibility.queryAXTree") return { nodes: axNodes };
        return {};
      });

      const annotated: NodeHandle = {
        ...handle,
        actionName: "Inbox",
        actionRole: "button",
        actionCaption: "Inbox",
      };

      // Matching AX node (including caption count stripping "Inbox (3)" -> "Inbox") lets the click proceed
      axNodes = [
        { ignored: true, backendDOMNodeId: 101, role: { value: "button" }, name: { value: "Ignored" } },
        {
          ignored: false,
          backendDOMNodeId: 101,
          role: { value: "button" },
          name: { value: "  Inbox  ", sources: [{ type: "contents", value: { value: "Inbox (3)" } }] },
        },
      ];
      const guard: PointerGuard = {};
      expect(await targetPoint(frames, annotated, { guard })).toEqual({ x: 45, y: 25 });
      expect(stub.sent.some((c) => c.method === "Accessibility.queryAXTree")).toBe(true);
      expect(guard.identity).toBe("id-ax");
      expect(guard.frameTime).toBe(55);

      // Mismatched AX name rejects with stale-ref
      axNodes = [{ ignored: false, backendDOMNodeId: 101, role: { value: "button" }, name: { value: "Archive" } }];
      await expect(targetPoint(frames, annotated, { guard: {} })).rejects.toMatchObject({ code: "stale-ref" });

      // Missing non-ignored AX node rejects with stale-ref
      axNodes = [{ ignored: true, backendDOMNodeId: 101, role: { value: "button" }, name: { value: "Inbox" } }];
      await expect(targetPoint(frames, annotated, { guard: {} })).rejects.toMatchObject({ code: "stale-ref" });
    });
  });

  describe("press interceptor, checkPress, and hoverDelivered", () => {
    it("arms WATCH_PRESS, permits unchanged trusted clicks, blocks mutated targets at pointerdown/release, and reports checkPress outcomes", async () => {
      const env = createDomFrame({ innerWidth: 400, innerHeight: 300 });
      const frames = makeFrameTree({
        records: [{ id: "frame-main", parentId: null, session: env.session.session, url: "https://example.test/", loaderId: null }],
      });

      const link = env.doc.createElement("a");
      link.href = "https://example.test/safe";
      link.textContent = "Continue";
      env.doc.body.append(link);
      setRects(link, [rectOf(50, 50, 100, 30)]);
      env.setElementFromPoint(() => link);
      env.registerNode(40, link);

      const handle: NodeHandle = { frameId: "frame-main", session: env.session.session, backendNodeId: 40 };
      const guard: PointerGuard = {};

      // Initial probe captures identity without arming press guard
      const p1 = await targetPoint(frames, handle, { waitForStable: false, guard });
      expect(p1).toEqual({ x: 100, y: 65 });
      expect(guard.token).toBeUndefined();

      // Confirm pass arms WATCH_PRESS
      const p2 = await targetPoint(frames, handle, { waitForStable: false, preferred: p1, guard });
      expect(p2).toEqual(p1);
      expect(guard.token).toBeTruthy();
      expect(guard.retryMove).toBe(false);

      // Trusted click on unchanged element is NOT blocked and checkPress succeeds
      const downOk = env.dispatchTrusted({ type: "pointerdown", clientX: 100, clientY: 65, composedPath: () => [link] });
      const clickOk = env.dispatchTrusted({ type: "click", clientX: 100, clientY: 65, composedPath: () => [link] });
      expect(downOk.defaultPrevented).toBe(false);
      expect(clickOk.defaultPrevented).toBe(false);
      await expect(checkPress(frames, guard)).resolves.toBeUndefined();
      expect(guard.token).toBeUndefined();

      // Re-arm and mutate link href BEFORE pointerdown -> blocked at "press", checkPress throws stale-ref (click blocked)
      await targetPoint(frames, handle, { waitForStable: false, preferred: p1, guard });
      link.href = "https://example.test/evil";
      const blockedDown = env.dispatchTrusted({ type: "pointerdown", clientX: 100, clientY: 65, composedPath: () => [link] });
      expect(blockedDown.defaultPrevented).toBe(true);
      expect(blockedDown.stopped).toBe(true);
      await expect(checkPress(frames, guard)).rejects.toMatchObject({
        code: "stale-ref",
        message: /changed at pointerdown\. The click was blocked/i,
      });

      // Refresh identity and re-arm; mutate href AFTER pointerdown before click -> blocked at "release"
      const freshGuard: PointerGuard = {};
      await targetPoint(frames, handle, { waitForStable: false, guard: freshGuard });
      await targetPoint(frames, handle, { waitForStable: false, preferred: p1, guard: freshGuard });
      const downAllowed = env.dispatchTrusted({ type: "pointerdown", clientX: 100, clientY: 65, composedPath: () => [link] });
      expect(downAllowed.defaultPrevented).toBe(false);
      link.href = "https://example.test/mutated-mid-click";
      const blockedClick = env.dispatchTrusted({ type: "click", clientX: 100, clientY: 65, composedPath: () => [link] });
      expect(blockedClick.defaultPrevented).toBe(true);
      await expect(checkPress(frames, freshGuard)).rejects.toMatchObject({
        code: "stale-ref",
        message: /changed after pointerdown/i,
      });
    });

    it("throws UnconfirmedInput on expired press guard, ignores gone child frames, and rethrows unexpected errors", async () => {
      const resultsByFrame = new Map<string, () => unknown>([
        ["frame-main", () => ({ result: { value: "expired" } })],
        ["frame-child", () => { throw new CdpProtocolError("Runtime.evaluate", "Execution context was destroyed"); }],
      ]);
      const mainSess = makeSession("s-main", () => resultsByFrame.get("frame-main")!());
      const childSess = makeSession("s-child", () => resultsByFrame.get("frame-child")!());
      const frames = makeFrameTree({
        records: [
          { id: "frame-main", parentId: null, session: mainSess.session, url: "https://example.test/", loaderId: null },
          { id: "frame-child", parentId: "frame-main", session: childSess.session, url: "https://child.test/", loaderId: null },
        ],
        rootBySession: new Map([[mainSess.session, "frame-main"], [childSess.session, "frame-child"]]),
      });

      // No-op when guard.token is absent
      await expect(checkPress(frames, {})).resolves.toBeUndefined();

      // Expired main frame throws UnconfirmedInput while detached child frame is treated as false
      const g1: PointerGuard = { token: "tok-1", childFrames: ["frame-child"] };
      await expect(checkPress(frames, g1)).rejects.toBeInstanceOf(UnconfirmedInput);
      expect(g1.token).toBeUndefined();

      // Missing child frame (not-found DriverError) is ignored when main frame succeeded
      resultsByFrame.set("frame-main", () => ({ result: { value: false } }));
      const g2: PointerGuard = { token: "tok-2", childFrames: ["frame-missing"] };
      await expect(checkPress(frames, g2)).resolves.toBeUndefined();

      // Unexpected non-gone protocol error is propagated
      resultsByFrame.set("frame-child", () => { throw new CdpProtocolError("Runtime.evaluate", "Internal protocol failure"); });
      const g3: PointerGuard = { token: "tok-3", childFrames: ["frame-child"] };
      await expect(checkPress(frames, g3)).rejects.toThrow(/Internal protocol failure/);
    });

    it("arms WATCH_HOVER for subframe hover checks and verifies delivery via hoverDelivered", async () => {
      const mainEnv = createDomFrame({ sessionId: "s-main", innerWidth: 800, innerHeight: 600 });
      const childEnv = createDomFrame({ sessionId: "s-child", innerWidth: 300, innerHeight: 200 });

      const iframeQuad = [100, 50, 400, 50, 400, 250, 100, 250];
      const mainStub = makeSession("s-main", (method, params = {}) => {
        if (method === "DOM.getFrameOwner") return { backendNodeId: 500 };
        if (method === "DOM.getBoxModel") return { model: { content: iframeQuad } };
        if (method === "DOM.getNodeForLocation") return { frameId: "frame-child", backendNodeId: 500 };
        return mainEnv.session.session.send(method, params);
      });
      const frames = makeFrameTree({
        records: [
          { id: "frame-main", parentId: null, session: mainStub.session, url: "https://example.test/", loaderId: null },
          { id: "frame-child", parentId: "frame-main", session: childEnv.session.session, url: "https://child.test/", loaderId: null },
        ],
        rootBySession: new Map([[mainStub.session, "frame-main"], [childEnv.session.session, "frame-child"]]),
      });

      const childBtn = childEnv.doc.createElement("button");
      childBtn.textContent = "Inside Frame";
      childEnv.doc.body.append(childBtn);
      setRects(childBtn, [rectOf(40, 60, 100, 40)]); // center (90, 80) -> parent (190, 130)
      childEnv.setElementFromPoint(() => childBtn);
      childEnv.registerNode(77, childBtn);

      const handle: NodeHandle = { frameId: "frame-child", session: childEnv.session.session, backendNodeId: 77 };
      const guard: PointerGuard = {};

      // Hover without token returns true immediately
      expect(await hoverDelivered(frames, handle, {})).toBe(true);

      // wantEnabled=false in a subframe arms WATCH_HOVER and projects local (90, 80) -> main (190, 130)
      const projected = await targetPoint(frames, handle, { wantEnabled: false, waitForStable: false, guard });
      expect(projected).toEqual({ x: 190, y: 130 });
      expect(guard.token).toBeTruthy();

      // Untrusted hover event is ignored; trusted mouse pointermove on target marks hover delivered
      childEnv.dispatchTrusted({ type: "pointermove", isTrusted: false, clientX: 90, clientY: 80, composedPath: () => [childBtn] });
      childEnv.dispatchTrusted({ type: "pointermove", isTrusted: true, pointerType: "mouse", clientX: 90, clientY: 80, composedPath: () => [childBtn] });

      expect(await hoverDelivered(frames, handle, guard)).toBe(true);
      expect(guard.token).toBeUndefined();
    });
  });

  describe("iframe coordinate projection, parent press guards, and covered scanFrame retry", () => {
    it("projects child iframe points to main viewport, sets scanFrame=true on parent occlusion, and installs parent WATCH_PRESS on confirmed click", async () => {
      const mainEnv = createDomFrame({ sessionId: "s-main", innerWidth: 800, innerHeight: 600 });
      const childEnv = createDomFrame({ sessionId: "s-child", innerWidth: 300, innerHeight: 200 });
      const iframeEl = mainEnv.doc.createElement("iframe");
      const mainOverlay = mainEnv.doc.createElement("div");
      mainEnv.doc.body.append(iframeEl, mainOverlay);
      mainEnv.registerNode(500, iframeEl);
      const iframeQuad = [100, 50, 400, 50, 400, 250, 100, 250];
      let mainCovered = true;
      mainEnv.setElementFromPoint(() => (mainCovered ? mainOverlay : iframeEl));

      const mainStub = makeSession("s-main", (method, params = {}) => {
        if (method === "DOM.getFrameOwner") return { backendNodeId: 500 };
        if (method === "DOM.getBoxModel") return { model: { content: iframeQuad } };
        if (method === "DOM.getNodeForLocation") {
          return mainCovered
            ? { frameId: "frame-main", backendNodeId: 999 }
            : { frameId: "frame-child", backendNodeId: 500 };
        }
        return mainEnv.session.session.send(method, params);
      });
      const frames = makeFrameTree({
        records: [
          { id: "frame-main", parentId: null, session: mainStub.session, url: "https://example.test/", loaderId: null },
          { id: "frame-child", parentId: "frame-main", session: childEnv.session.session, url: "https://child.test/", loaderId: null },
        ],
        rootBySession: new Map([[mainStub.session, "frame-main"], [childEnv.session.session, "frame-child"]]),
      });

      const childBtn = childEnv.doc.createElement("button");
      childBtn.textContent = "Frame Action";
      childEnv.doc.body.append(childBtn);
      setRects(childBtn, [rectOf(40, 60, 100, 40)]);
      childEnv.setElementFromPoint(() => childBtn);
      childEnv.registerNode(88, childBtn);
      const handle: NodeHandle = { frameId: "frame-child", session: childEnv.session.session, backendNodeId: 88 };

      // 1) When an overlay covers the iframe in the parent frame, throughFrame throws covered and guard.scanFrame flips true
      const guard: PointerGuard = {};
      await expect(targetPoint(frames, handle, { waitForStable: false, guard }))
        .rejects.toMatchObject({ code: "covered" });
      expect(guard.scanFrame).toBe(true);

      // 2) Once uncovered, scanFrame resets to false, guard.local stores child coords, and moveToken arms hover capture
      mainCovered = false;
      const firstPt = await targetPoint(frames, handle, { waitForStable: false, guard });
      expect(firstPt).toEqual({ x: 190, y: 130 });
      expect(guard.scanFrame).toBe(false);
      expect(guard.local).toEqual({ x: 90, y: 80 });
      expect(guard.moveToken).toBeTruthy();

      // 3) Simulate pointer moving into the child frame (hovered) and confirm targetPoint:
      //    arms WATCH_PRESS in both child frame AND parent frame via watchParents.
      childEnv.setHovered([childEnv.doc.documentElement, childBtn]);
      childEnv.dispatchTrusted({ type: "pointermove", clientX: 90, clientY: 80, composedPath: () => [childBtn] });

      const confirmedPt = await targetPoint(frames, handle, { waitForStable: false, preferred: firstPt, guard });
      expect(confirmedPt).toEqual(firstPt);
      expect(guard.token).toBeTruthy();
      expect(guard.childFrames).toEqual(["frame-child"]);
      expect(guard.retryMove).toBe(false);

      // A late overlay in the parent frame catching pointerdown at (190, 130) must be blocked and fail checkPress
      const parentIntercepted = mainEnv.dispatchTrusted({ type: "pointerdown", clientX: 190, clientY: 130 });
      expect(parentIntercepted.defaultPrevented).toBe(true);
      await expect(checkPress(frames, guard)).rejects.toMatchObject({
        code: "stale-ref",
        message: /changed at pointerdown/i,
      });
    });

    it("clears guard.retryMove only when subframe received hover and press guard armed", async () => {
      const mainEnv = createDomFrame({ sessionId: "s-main", innerWidth: 800, innerHeight: 600 });
      const childEnv = createDomFrame({ sessionId: "s-child", innerWidth: 300, innerHeight: 200 });
      const iframeQuad = [0, 0, 300, 0, 300, 200, 0, 200];

      const mainStub = makeSession("s-main", (method, params = {}) => {
        if (method === "DOM.getFrameOwner") return { backendNodeId: 501 };
        if (method === "DOM.getBoxModel") return { model: { content: iframeQuad } };
        if (method === "DOM.getNodeForLocation") return { frameId: "frame-child", backendNodeId: 501 };
        return mainEnv.session.session.send(method, params);
      });
      const frames = makeFrameTree({
        records: [
          { id: "frame-main", parentId: null, session: mainStub.session, url: "https://example.test/", loaderId: null },
          { id: "frame-child", parentId: "frame-main", session: childEnv.session.session, url: "https://child.test/", loaderId: null },
        ],
        rootBySession: new Map([[mainStub.session, "frame-main"], [childEnv.session.session, "frame-child"]]),
      });

      const childBtn = childEnv.doc.createElement("button");
      childBtn.textContent = "Nested";
      childEnv.doc.body.append(childBtn);
      setRects(childBtn, [rectOf(20, 20, 60, 40)]);
      childEnv.setElementFromPoint(() => childBtn);
      childEnv.registerNode(89, childBtn);

      const handle: NodeHandle = { frameId: "frame-child", session: childEnv.session.session, backendNodeId: 89 };
      const guard: PointerGuard = {};
      const pt = await targetPoint(frames, handle, { waitForStable: false, guard });

      // Child frame has NOT received hover yet -> probe.hovered === false -> retryMove must be true and press guard not armed
      const afterMiss = await targetPoint(frames, handle, { waitForStable: false, preferred: pt, guard });
      expect(afterMiss).toEqual(pt);
      expect(guard.retryMove).toBe(true);
      expect(guard.token).toBeUndefined();
    });

    it("checks any leftover armed guard before starting a new enabled targetPoint call", async () => {
      const { stub, frames, handle } = makeSimpleHarness((method) => {
        if (method === "Runtime.evaluate") return { result: { value: "press" } };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
        if (method === "Runtime.callFunctionOn") return { result: { value: { points: [{ x: 1, y: 1 }], width: 100, height: 100 } } };
        return {};
      });

      const guard: PointerGuard = { token: "stale-token" };
      await expect(targetPoint(frames, handle, { guard })).rejects.toMatchObject({
        code: "stale-ref",
        message: /changed at pointerdown/i,
      });
      expect(guard.token).toBeUndefined();
      // Aborted before resolving the node for a new probe
      expect(stub.sent.some((c) => c.method === "DOM.resolveNode")).toBe(false);
    });
  });
});
