import { runInNewContext } from "node:vm";
import { Window, type Element as HappyElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  controlKey,
  type FrameBox,
  indexClosedRoots,
  indexDocument,
  indexFrameOwners,
  indexIsolatedFrame,
  inspectFrame,
  prepareFrames,
  VISIBLE_ACTION,
} from "./agent-capture.ts";
import { FRAME_LIMIT, OWNER_LIMIT } from "./agent-frames.ts";
import type { CdpSession } from "./cdp/connection.ts";
import { DriverError } from "./cdp/errors.ts";
import { type FrameTreeNode, FrameTree } from "./cdp/frames.ts";

let activeWins: Window[] = [];

type VisibilityOverride = (el: object) => boolean;

// happy-dom rejects unquoted `[attr=val i]` and ignores the CSS4 `i` flag on quoted attributes;
// normalize selectors and lowercase the small set of case-insensitive attributes queried by agent-capture.
const CI_ATTR_RE = /\[\s*([a-zA-Z0-9_-]+)\s*(=|~=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))\s+i\s*\]/g;
const CI_ATTRS = new Set(["aria-hidden", "role", "contenteditable"]);

function normalizeSelectorForHappyDom(selector: string): string {
  return selector.replace(CI_ATTR_RE, (_m, attr: string, op: string, dq?: string, sq?: string, bare?: string) => {
    const val = (dq ?? sq ?? bare ?? "").toLowerCase();
    return `[${attr}${op}"${val}"]`;
  });
}

function ownerProto(obj: object, prop: string): Record<string, unknown> | null {
  let proto: object | null = obj;
  while (proto) {
    if (Object.hasOwn(proto, prop)) return proto as Record<string, unknown>;
    proto = Object.getPrototypeOf(proto) as object | null;
  }
  return null;
}

const patchedProtos = new WeakSet<object>();
const patchedQsaProtos = new WeakSet<object>();

function patchHappyDomSelectors(win: Window, isVisible: VisibilityOverride) {
  const sampleEl = win.document.createElement("div");
  const sampleShadow = sampleEl.attachShadow({ mode: "open" });

  const elProto = ownerProto(sampleEl, "setAttribute");
  if (elProto) {
    Object.defineProperty(elProto, "checkVisibility", {
      configurable: true,
      value(this: object) {
        return isVisible(this);
      },
    });
    if (!patchedProtos.has(elProto)) {
      patchedProtos.add(elProto);
      const origSetAttr = elProto.setAttribute as (this: HappyElement, name: string, value: string) => void;
      elProto.setAttribute = function patchedSetAttribute(this: HappyElement, name: string, value: string) {
        const normalized = CI_ATTRS.has(name.toLowerCase()) ? value.toLowerCase() : value;
        return origSetAttr.call(this, name, normalized);
      };
      const origMatches = elProto.matches as (this: HappyElement, selector: string) => boolean;
      elProto.matches = function patchedMatches(this: HappyElement, selector: string) {
        return origMatches.call(this, normalizeSelectorForHappyDom(selector));
      };
      const origClosest = elProto.closest as (this: HappyElement, selector: string) => HappyElement | null;
      elProto.closest = function patchedClosest(this: HappyElement, selector: string) {
        return origClosest.call(this, normalizeSelectorForHappyDom(selector));
      };
    }
  }

  for (const target of [win.document, sampleEl, sampleShadow]) {
    const qsaProto = ownerProto(target, "querySelectorAll");
    if (qsaProto && !patchedQsaProtos.has(qsaProto)) {
      patchedQsaProtos.add(qsaProto);
      const origQsa = qsaProto.querySelectorAll as (this: object, selector: string) => Iterable<HappyElement>;
      qsaProto.querySelectorAll = function patchedQsa(this: object, selector: string) {
        return origQsa.call(this, normalizeSelectorForHappyDom(selector));
      };
      const origQs = qsaProto.querySelector as (this: object, selector: string) => HappyElement | null;
      qsaProto.querySelector = function patchedQs(this: object, selector: string) {
        return origQs.call(this, normalizeSelectorForHappyDom(selector));
      };
    }
  }
}

function createDom(
  url = "https://example.test/app",
  options: { top?: boolean; readyState?: "loading" | "interactive" | "complete"; isVisible?: VisibilityOverride } = {},
) {
  const win = new Window({ url });
  activeWins.push(win);
  const isVisible = options.isVisible ?? (() => true);
  patchHappyDomSelectors(win, isVisible);

  if (options.readyState) {
    Object.defineProperty(win.document, "readyState", {
      configurable: true,
      get: () => options.readyState,
    });
  }

  const topWindow = options.top === false ? {} : win;
  const context = {
    window: { top: topWindow },
    document: win.document,
    location: win.location,
    globalThis: win as unknown as Record<PropertyKey, unknown>,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    ShadowRoot: win.ShadowRoot,
    NodeFilter: win.NodeFilter,
    URL: win.URL,
    WeakRef,
    WeakSet,
    WeakMap,
    Map,
    Set,
    Symbol,
    JSON,
    Object,
    Array,
    Math,
    String,
    Number,
    RegExp,
    getComputedStyle: (el: Parameters<Window["getComputedStyle"]>[0]) => win.getComputedStyle(el),
  };

  const runExpression = <T = unknown>(source: string): T => runInNewContext(source, context) as T;
  const runFunction = <T = unknown>(fnSource: string, ...args: unknown[]): T => {
    const fn = runInNewContext(`(${fnSource})`, context) as (...fnArgs: unknown[]) => T;
    return fn(...args);
  };

  return { win, doc: win.document, runExpression, runFunction };
}

type SendHandler = (method: string, params: Record<string, unknown>, options?: Record<string, unknown>) => unknown;

function createMockSession(handler: SendHandler, extra: Partial<CdpSession> = {}) {
  const calls: Array<{ method: string; params: Record<string, unknown>; options?: Record<string, unknown> }> = [];
  const session = {
    detached: false,
    on: () => () => {},
    onDetach: () => () => {},
    send: vi.fn(async (method: string, params: Record<string, unknown> = {}, options?: Record<string, unknown>) => {
      calls.push({ method, params, options });
      return handler(method, params, options);
    }),
    ...extra,
  } as unknown as CdpSession;
  return { session, calls };
}

function createFrameTree(
  handler: SendHandler,
  mainFrameId = "main-frame",
  childFrames: FrameTreeNode[] = [],
) {
  let nextContext = 100;
  const { session, calls } = createMockSession((method, params, options) => {
    if (method === "Page.createIsolatedWorld") {
      return { executionContextId: ++nextContext };
    }
    return handler(method, params, options);
  });
  const frames = new FrameTree(session, mainFrameId);
  frames.adopt({
    frame: { id: mainFrameId, url: "https://example.test/app", loaderId: "loader-1" },
    childFrames,
  });
  return { frames, session, calls };
}

afterEach(async () => {
  for (const win of activeWins) {
    await win.close();
  }
  activeWins = [];
});

describe("server/browser/agent-capture", () => {
  describe("controlKey and VISIBLE_ACTION", () => {
    it("normalizes role casing and collapses surrounding/internal whitespace in controlKey", () => {
      expect(controlKey("BUTTON", "  Save\n\t  Draft  ")).toBe('["button","Save Draft"]');
      expect(controlKey("Link", "   ")).toBe('["link",""]');
      expect(controlKey("CheckBox", 'Say "Hi"')).toBe('["checkbox","Say \\"Hi\\""]');
    });

    it("returns action details for visible controls and null for hidden, inert, or aria-hidden controls", () => {
      const hidden = new WeakSet<object>();
      const { doc, runFunction } = createDom("https://example.test/orders", {
        isVisible: el => !hidden.has(el),
      });

      const visibleBtn = doc.createElement("button");
      visibleBtn.textContent = "Approve";
      const hiddenBtn = doc.createElement("button");
      hiddenBtn.textContent = "Hidden";
      hidden.add(hiddenBtn);

      const inertWrap = doc.createElement("div");
      inertWrap.setAttribute("inert", "");
      const inertBtn = doc.createElement("button");
      inertBtn.textContent = "Inert";
      inertWrap.append(inertBtn);

      const ariaHiddenWrap = doc.createElement("div");
      ariaHiddenWrap.setAttribute("aria-hidden", "TRUE");
      const ariaHiddenBtn = doc.createElement("button");
      ariaHiddenBtn.textContent = "AriaHidden";
      ariaHiddenWrap.append(ariaHiddenBtn);

      doc.body.append(visibleBtn, hiddenBtn, inertWrap, ariaHiddenWrap);

      const visibleDetails = runFunction<{ name: string; role: string; identity: string } | null>(VISIBLE_ACTION, visibleBtn);
      expect(visibleDetails).toMatchObject({ name: "Approve", role: "button" });
      expect(typeof visibleDetails?.identity).toBe("string");

      expect(runFunction(VISIBLE_ACTION, hiddenBtn)).toBeNull();
      expect(runFunction(VISIBLE_ACTION, inertBtn)).toBeNull();
      expect(runFunction(VISIBLE_ACTION, ariaHiddenBtn)).toBeNull();
    });
  });

  describe("indexDocument and CAPTURE_DOCUMENT", () => {
    it("indexes fields, select options, actions, visible iframes, open shadow roots, and caches by token", async () => {
      const hidden = new WeakSet<object>();
      const { win, doc, runExpression } = createDom("https://example.test/form", {
        readyState: "complete",
        isVisible: el => !hidden.has(el),
      });

      const textInput = doc.createElement("input");
      textInput.type = "text";
      textInput.setAttribute("aria-label", "Email");

      const hiddenInput = doc.createElement("input");
      hiddenInput.type = "hidden";
      hiddenInput.name = "csrf";

      const ariaHiddenInput = doc.createElement("input");
      ariaHiddenInput.type = "text";
      ariaHiddenInput.setAttribute("aria-hidden", "true");

      const customTextbox = doc.createElement("div");
      customTextbox.setAttribute("role", "TEXTBOX");
      customTextbox.setAttribute("aria-label", "Notes");

      const singleSelect = doc.createElement("select");
      singleSelect.setAttribute("aria-label", "Country");
      Object.defineProperty(singleSelect, "size", { configurable: true, get: () => 0 });
      const opt1 = doc.createElement("option");
      Object.defineProperty(opt1, "label", { configurable: true, value: "Japan" });
      const opt2 = doc.createElement("option");
      Object.defineProperty(opt2, "label", { configurable: true, value: "Germany" });
      singleSelect.append(opt1, opt2);

      const multiSelect = doc.createElement("select");
      multiSelect.multiple = true;
      Object.defineProperty(multiSelect, "size", { configurable: true, get: () => 4 });
      const opt3 = doc.createElement("option");
      Object.defineProperty(opt3, "label", { configurable: true, value: "Tags" });
      multiSelect.append(opt3);

      const hiddenSelect = doc.createElement("select");
      Object.defineProperty(hiddenSelect, "checkVisibility", { configurable: true, value: () => false });
      const hiddenOpt = doc.createElement("option");
      Object.defineProperty(hiddenOpt, "label", { configurable: true, value: "Secret" });
      hiddenSelect.append(hiddenOpt);

      const submitBtn = doc.createElement("button");
      submitBtn.textContent = "Submit";
      const link = doc.createElement("a");
      link.href = "https://example.test/help";
      link.textContent = "Help";

      const visibleIframe = doc.createElement("iframe");
      const hiddenIframe = doc.createElement("iframe");
      hidden.add(hiddenIframe);

      const shadowHost = doc.createElement("div");
      const shadow = shadowHost.attachShadow({ mode: "open" });
      const shadowBtn = doc.createElement("button");
      shadowBtn.textContent = "Shadow Go";
      shadow.append(shadowBtn);

      const inertShadowHost = doc.createElement("div");
      inertShadowHost.setAttribute("inert", "");
      const inertShadow = inertShadowHost.attachShadow({ mode: "open" });
      const inertShadowBtn = doc.createElement("button");
      inertShadowBtn.textContent = "Ignored Shadow";
      inertShadow.append(inertShadowBtn);

      doc.body.append(
        textInput,
        hiddenInput,
        ariaHiddenInput,
        customTextbox,
        singleSelect,
        multiSelect,
        hiddenSelect,
        submitBtn,
        link,
        visibleIframe,
        hiddenIframe,
        shadowHost,
        inertShadowHost,
      );

      const { frames, calls } = createFrameTree((method, params) => {
        if (method === "Runtime.evaluate") {
          return { result: { type: "object", value: runExpression(String(params.expression)) } };
        }
        return {};
      });

      const summary = await indexDocument(frames, "main-frame", "tok-1", "tok-prev");
      expect(summary.loadingUrl).toBeNull();
      expect(summary.frames).toBe(1);
      expect(summary.focusHost).toBe(false);
      expect(summary.counts).toEqual({
        field: 3,
        option: 3,
        button: 2,
        link: 1,
      });
      expect(summary.actions).toEqual(
        expect.arrayContaining([
          '["field","Email"]',
          '["field","Notes"]',
          '["field","Country"]',
          '["option","Japan"]',
          '["option","Germany"]',
          '["option","Tags"]',
          '["button","Submit"]',
          '["button","Shadow Go"]',
          '["link","Help"]',
        ]),
      );

      const evalCall = calls.find(c => c.method === "Runtime.evaluate");
      expect(evalCall?.options).toEqual({ readOnly: false });

      const lateBtn = doc.createElement("button");
      lateBtn.textContent = "Late";
      doc.body.append(lateBtn);
      const cached = await indexDocument(frames, "main-frame", "tok-1", "tok-prev");
      expect(cached).toEqual(summary);

      const second = await indexDocument(frames, "main-frame", "tok-2", "tok-1");
      expect(second.counts.button).toBe(3);
      const stored = (win as unknown as Record<PropertyKey, { token: string; first?: { token: string } }>)[
        Symbol.for("omb.snapshot.nodes")
      ];
      expect(stored?.token).toBe("tok-2");
      expect(stored?.first?.token).toBe("tok-1");

      // Non-matching firstToken clears `first` instead of carrying over an unrelated snapshot
      await indexDocument(frames, "main-frame", "tok-3", "tok-unrelated");
      const thirdStored = (win as unknown as Record<PropertyKey, { token: string; first?: { token: string } }>)[
        Symbol.for("omb.snapshot.nodes")
      ];
      expect(thirdStored?.token).toBe("tok-3");
      expect(thirdStored?.first).toBeUndefined();
    });

    it("reports loadingUrl when readyState is not complete, omits actions without hosts/firstToken, and enforces focusHost exclusions", async () => {
      const { doc, runExpression } = createDom("https://example.test/loading", { readyState: "interactive" });
      const customHost = doc.createElement("x-widget");
      const editableDiv = doc.createElement("div");
      Object.defineProperty(editableDiv, "isContentEditable", { configurable: true, get: () => true });
      const openShadowDiv = doc.createElement("div");
      openShadowDiv.attachShadow({ mode: "open" });
      const plainBtn = doc.createElement("button");
      doc.body.append(customHost, editableDiv, openShadowDiv, plainBtn);

      let currentFocus: HappyElement = customHost;
      Object.defineProperty(doc, "activeElement", { configurable: true, get: () => currentFocus });

      const { frames } = createFrameTree((method, params) =>
        method === "Runtime.evaluate"
          ? { result: { type: "object", value: runExpression(String(params.expression)) } }
          : {},
      );

      const withCustomFocus = await indexDocument(frames, "main-frame", "tok-focus-1");
      expect(withCustomFocus.loadingUrl).toBe("https://example.test/loading");
      expect(withCustomFocus.actions).toBeNull();
      expect(withCustomFocus.focusHost).toBe(true);

      for (const [idx, el] of [doc.body, editableDiv, openShadowDiv, plainBtn].entries()) {
        currentFocus = el;
        const summary = await indexDocument(frames, "main-frame", `tok-focus-excl-${idx}`);
        expect(summary.focusHost).toBe(false);
      }
    });

    it("scopes counts to an open modal dialog and invalidates duplicate replacement bindings", async () => {
      const { win, doc, runExpression } = createDom("https://example.test/modal", { readyState: "complete" });
      const outsideBtn = doc.createElement("button");
      outsideBtn.textContent = "Outside";
      const modal = doc.createElement("dialog");
      const insideBtn = doc.createElement("button");
      insideBtn.textContent = "Confirm";
      const dupInputA = doc.createElement("input");
      dupInputA.type = "text";
      dupInputA.setAttribute("aria-label", "Code");
      const dupInputB = doc.createElement("input");
      dupInputB.type = "text";
      dupInputB.setAttribute("aria-label", "Code");
      const uniqueInput = doc.createElement("input");
      uniqueInput.type = "text";
      uniqueInput.setAttribute("aria-label", "Reason");
      modal.append(insideBtn, dupInputA, dupInputB, uniqueInput);
      doc.body.append(outsideBtn, modal);

      const origQuerySelector = doc.querySelector.bind(doc);
      doc.querySelector = ((sel: string) =>
        sel === "dialog:modal" ? modal : origQuerySelector(sel)) as typeof doc.querySelector;

      const { frames } = createFrameTree((method, params) =>
        method === "Runtime.evaluate"
          ? { result: { type: "object", value: runExpression(String(params.expression)) } }
          : {},
      );

      const summary = await indexDocument(frames, "main-frame", "tok-modal", "tok-0");
      expect(summary.counts).toEqual({ button: 1, field: 3 });

      const stored = (win as unknown as Record<PropertyKey, { replacements: Map<string, WeakRef<HappyElement> | null> }>)[
        Symbol.for("omb.snapshot.nodes")
      ];
      const replacementValues = [...stored.replacements.values()];
      expect(replacementValues.filter(v => v === null)).toHaveLength(1);
      expect(replacementValues.filter(v => v !== null)).toHaveLength(1);
    });

    it("enforces action caps (512 in subframes, 256 KiB byte-budget fallback to 512 in top window)", async () => {
      const subDom = createDom("https://example.test/sub", { top: false });
      for (let i = 0; i < 600; i++) {
        const btn = subDom.doc.createElement("button");
        btn.textContent = `B${i}`;
        subDom.doc.body.append(btn);
      }
      const subTree = createFrameTree((method, params) =>
        method === "Runtime.evaluate"
          ? { result: { type: "object", value: subDom.runExpression(String(params.expression)) } }
          : {},
      );
      const subSummary = await indexDocument(subTree.frames, "main-frame", "tok-sub", "tok-init");
      expect(subSummary.counts.button).toBe(600);
      expect(subSummary.actions).toHaveLength(512);

      const topDom = createDom("https://example.test/top", { top: true });
      const longLabel = "x".repeat(480);
      for (let i = 0; i < 600; i++) {
        const btn = topDom.doc.createElement("button");
        btn.textContent = `${i}-${longLabel}`;
        topDom.doc.body.append(btn);
      }
      const topTree = createFrameTree((method, params) =>
        method === "Runtime.evaluate"
          ? { result: { type: "object", value: topDom.runExpression(String(params.expression)) } }
          : {},
      );
      const topSummary = await indexDocument(topTree.frames, "main-frame", "tok-top", "tok-init");
      expect(topSummary.counts.button).toBe(600);
      expect(topSummary.actions!.length).toBeGreaterThan(512);
      expect(topSummary.actions!.length).toBeLessThan(560);
    });
  });

  describe("indexClosedRoots", () => {
    it("batches closed root IDs in chunks of 32, discovers nested closed roots, skips failed resolutions, and releases objectGroup", async () => {
      const callArgs: Array<Array<{ value?: unknown; objectId?: string }>> = [];
      const initialRoots = Array.from({ length: 35 }, (_, i) => i + 1);
      const controller = new AbortController();

      const { frames, calls } = createFrameTree((method, params) => {
        if (method === "DOM.resolveNode") {
          const id = Number(params.backendNodeId);
          if (id === 2) throw new Error("Node is detached from document");
          return { object: { objectId: `obj-${id}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          const args = (params.arguments as Array<{ value?: unknown; objectId?: string }>) ?? [];
          callArgs.push(args);
          if (callArgs.length === 1) {
            return {
              result: {
                deepSerializedValue: {
                  value: [
                    { value: { shadowRoot: { value: { mode: "closed", backendNodeId: 901 } } } },
                    { value: { shadowRoot: { value: { mode: "open", backendNodeId: 902 } } } },
                    { value: { shadowRoot: { value: { mode: "closed" } } } },
                  ],
                },
              },
            };
          }
          return { result: { deepSerializedValue: { value: [] } } };
        }
        return {};
      });

      await indexClosedRoots(frames, "main-frame", "tok-closed", controller.signal, true, initialRoots);

      expect(callArgs).toHaveLength(2);
      expect(callArgs[0]?.slice(0, 2)).toEqual([{ value: "tok-closed" }, { value: false }]);
      expect(callArgs[0]).toHaveLength(2 + 31);
      expect(callArgs[1]).toEqual([
        { value: "tok-closed" },
        { value: false },
        { objectId: "obj-33" },
        { objectId: "obj-34" },
        { objectId: "obj-35" },
        { objectId: "obj-901" },
      ]);
      expect(calls.some(c => c.method === "Runtime.releaseObjectGroup" && c.params.objectGroup === "omb-roots-tok-closed-main-frame")).toBe(true);
    });

    it("passes focusedOnly=true when roots is empty, skips batches where all resolutions fail, and stops on abort", async () => {
      const controller = new AbortController();
      let evalCount = 0;

      const { frames, calls } = createFrameTree((method) => {
        if (method === "DOM.resolveNode") {
          return { object: {} };
        }
        if (method === "Runtime.callFunctionOn") {
          evalCount++;
          controller.abort();
          return {
            result: {
              deepSerializedValue: {
                value: [{ value: { shadowRoot: { value: { mode: "closed", backendNodeId: 777 } } } }],
              },
            },
          };
        }
        return {};
      });

      await indexClosedRoots(frames, "main-frame", "tok-focus", controller.signal, true, []);
      expect(evalCount).toBe(1);
      const firstCall = calls.find(c => c.method === "Runtime.callFunctionOn");
      expect(firstCall?.params.arguments).toEqual([{ value: "tok-focus" }, { value: true }]);

      evalCount = 0;
      await indexClosedRoots(frames, "main-frame", "tok-empty", new AbortController().signal, false, [10, 11]);
      expect(evalCount).toBe(0);
      expect(calls.some(c => c.method === "Runtime.releaseObjectGroup" && c.params.objectGroup === "omb-roots-tok-empty-main-frame")).toBe(true);
    });

    it("executes SHADOW_HOSTS script against DOM: respects token guard, focusedOnly, and collects valid closed roots", async () => {
      const { doc, runExpression, runFunction } = createDom("https://example.test/shadow");
      const host = doc.createElement("x-card");
      const plainSpan = doc.createElement("span");
      const button = doc.createElement("button");
      button.textContent = "Click";
      doc.body.append(host, plainSpan, button);
      Object.defineProperty(doc, "activeElement", { configurable: true, get: () => host });

      let capturedShadowFn = "";
      const { frames } = createFrameTree((method, params) => {
        if (method === "Runtime.evaluate") {
          return { result: { type: "object", value: runExpression(String(params.expression)) } };
        }
        if (method === "Runtime.callFunctionOn") {
          capturedShadowFn = String(params.functionDeclaration);
          return { result: { deepSerializedValue: { value: [] } } };
        }
        return {};
      });

      await indexDocument(frames, "main-frame", "tok-s", "tok-0");
      await indexClosedRoots(frames, "main-frame", "tok-s", new AbortController().signal, false, []);

      expect(runFunction(capturedShadowFn, "wrong-token", false)).toBeUndefined();
      expect(runFunction(capturedShadowFn, "tok-s", true)).toEqual([host]);

      const hosts = runFunction<HappyElement[]>(capturedShadowFn, "tok-s", false);
      expect(hosts).toContain(host);
      expect(hosts).toContain(plainSpan);
      expect(hosts).not.toContain(button);

      const closedBtn = doc.createElement("button");
      closedBtn.textContent = "Inside Closed";
      const fakeClosedRoot = doc.createElement("div");
      fakeClosedRoot.append(closedBtn);
      Object.defineProperties(fakeClosedRoot, {
        mode: { value: "closed" },
        isConnected: { value: true },
        host: { value: host },
      });

      const ignoredBtn = doc.createElement("button");
      ignoredBtn.textContent = "Ignored";
      const openFakeRoot = doc.createElement("div");
      openFakeRoot.append(ignoredBtn);
      Object.defineProperties(openFakeRoot, {
        mode: { value: "open" },
        isConnected: { value: true },
        host: { value: host },
      });

      const disconnectedRoot = doc.createElement("div");
      disconnectedRoot.append(doc.createElement("button"));
      Object.defineProperties(disconnectedRoot, {
        mode: { value: "closed" },
        isConnected: { value: false },
        host: { value: host },
      });

      const unindexedHostRoot = doc.createElement("div");
      unindexedHostRoot.append(doc.createElement("button"));
      Object.defineProperties(unindexedHostRoot, {
        mode: { value: "closed" },
        isConnected: { value: true },
        host: { value: doc.createElement("div") },
      });

      runFunction(capturedShadowFn, "tok-s", false, fakeClosedRoot, openFakeRoot, disconnectedRoot, unindexedHostRoot);
      const refreshed = await indexDocument(frames, "main-frame", "tok-s");
      expect(refreshed.counts.button).toBe(2);

      // Disconnected focusHost returns [] in focusedOnly mode
      host.remove();
      expect(runFunction(capturedShadowFn, "tok-s", true)).toEqual([]);
    });

    it("releases objectGroup even when Runtime.callFunctionOn throws", async () => {
      const { frames, calls } = createFrameTree((method) => {
        if (method === "Runtime.callFunctionOn") throw new Error("CDP failure");
        return {};
      });

      await expect(
        indexClosedRoots(frames, "main-frame", "tok-err", new AbortController().signal, false, []),
      ).rejects.toThrow("CDP failure");

      expect(calls.some(c => c.method === "Runtime.releaseObjectGroup" && c.params.objectGroup === "omb-roots-tok-err-main-frame")).toBe(true);
    });
  });

  describe("indexFrameOwners", () => {
    it("parses valid owner rows, extracts closed shadow roots, ignores malformed rows, and releases objectId", async () => {
      const { frames, calls } = createFrameTree((method) => {
        if (method === "Runtime.callFunctionOn") {
          return {
            result: {
              objectId: "remote-owners-1",
              deepSerializedValue: {
                value: [
                  {
                    value: [
                      { value: { backendNodeId: 401 } },
                      { value: JSON.stringify({ name: "Billing", rect: [10, 20, 300, 200], counts: { button: 2 }, actions: ['["button","Pay"]'], frames: 1 }) },
                      { value: { shadowRoot: { value: { mode: "closed", backendNodeId: 801 } } } },
                      { value: { shadowRoot: { value: { mode: "open", backendNodeId: 802 } } } },
                    ],
                  },
                  { value: [{ value: {} }, { value: "{}" }] },
                  { value: [{ value: { backendNodeId: 402 } }, {}] },
                  { value: [] },
                  {},
                ],
              },
            },
          };
        }
        return {};
      });

      const boxes = await indexFrameOwners(frames, "main-frame", "tok-owners", true, "tok-first");
      expect(boxes).toEqual([
        {
          owner: 401,
          name: "Billing",
          rect: [10, 20, 300, 200],
          counts: { button: 2 },
          actions: ['["button","Pay"]'],
          frames: 1,
          roots: [801],
        },
      ]);

      const call = calls.find(c => c.method === "Runtime.callFunctionOn");
      expect(call?.params.arguments).toEqual([{ value: "tok-owners" }, { value: true }, { value: "tok-first" }]);
      expect(calls.some(c => c.method === "Runtime.releaseObject" && c.params.objectId === "remote-owners-1")).toBe(true);
    });

    it("executes INDEX_FRAME_OWNERS script: handles same-origin, about:blank, cross-origin, sandboxed iframes, and OWNER_LIMIT", async () => {
      const { doc, runFunction } = createDom("https://example.test/host", { readyState: "complete" });
      const childDom = createDom("https://example.test/embed", { readyState: "complete" });
      const childBtn = childDom.doc.createElement("button");
      childBtn.textContent = "Child Pay";
      childDom.doc.body.append(childBtn);

      const aboutDom = createDom("about:blank", { readyState: "complete" });
      Object.defineProperty(aboutDom.win, "origin", { configurable: true, get: () => "https://example.test" });
      const aboutLink = aboutDom.doc.createElement("a");
      aboutLink.href = "https://example.test/go";
      aboutLink.textContent = "About Link";
      aboutDom.doc.body.append(aboutLink);

      const sameOriginFrame = doc.createElement("iframe");
      sameOriginFrame.setAttribute("aria-label", "  Payment   Frame ");
      Object.defineProperty(sameOriginFrame, "contentDocument", { get: () => childDom.doc });
      sameOriginFrame.getBoundingClientRect = () => ({ x: 5, y: 15, width: 400, height: 300 } as ReturnType<typeof sameOriginFrame.getBoundingClientRect>);

      const aboutFrame = doc.createElement("iframe");
      aboutFrame.title = "Blank Frame";
      Object.defineProperty(aboutFrame, "contentDocument", { get: () => aboutDom.doc });
      aboutFrame.getBoundingClientRect = () => ({ x: 1, y: 2, width: 30, height: 40 } as ReturnType<typeof aboutFrame.getBoundingClientRect>);

      const crossOriginFrame = doc.createElement("iframe");
      crossOriginFrame.title = "Cross Origin";
      Object.defineProperty(crossOriginFrame, "contentDocument", {
        get() {
          throw new Error("Blocked a frame with origin");
        },
      });
      crossOriginFrame.getBoundingClientRect = () => ({ x: 9, y: 8, width: 70, height: 60 } as ReturnType<typeof crossOriginFrame.getBoundingClientRect>);

      const sandboxedFrame = doc.createElement("iframe");
      sandboxedFrame.setAttribute("sandbox", "allow-scripts");
      sandboxedFrame.setAttribute("aria-labelledby", "frame-heading");
      sandboxedFrame.title = "Fallback Title";
      Object.defineProperty(sandboxedFrame, "contentDocument", { get: () => childDom.doc });
      sandboxedFrame.getBoundingClientRect = () => ({ x: 0, y: 0, width: 100, height: 50 } as ReturnType<typeof sandboxedFrame.getBoundingClientRect>);

      doc.body.append(sameOriginFrame, aboutFrame, crossOriginFrame, sandboxedFrame);

      let indexOwnersFn = "";
      const { frames } = createFrameTree((method, params) => {
        if (method === "Runtime.callFunctionOn") {
          indexOwnersFn = String(params.functionDeclaration);
          return { result: { deepSerializedValue: { value: [] } } };
        }
        return {};
      });
      await indexFrameOwners(frames, "main-frame", "tok-f", false);

      const rows = runFunction<Array<[HappyElement, string, ...HappyElement[]]>>(indexOwnersFn, "tok-f", false, undefined);
      expect(rows).toHaveLength(4);

      const sameOriginMeta = JSON.parse(rows[0]![1]) as { name: string; rect: number[]; counts?: Record<string, number> };
      expect(sameOriginMeta.name).toBe("Payment Frame");
      expect(sameOriginMeta.rect).toEqual([5, 15, 400, 300]);
      expect(sameOriginMeta.counts).toEqual({ button: 1 });

      const aboutMeta = JSON.parse(rows[1]![1]) as { name: string; counts?: Record<string, number> };
      expect(aboutMeta.name).toBe("Blank Frame");
      expect(aboutMeta.counts).toEqual({ link: 1 });

      const crossMeta = JSON.parse(rows[2]![1]) as { name: string; counts?: Record<string, number> };
      expect(crossMeta.name).toBe("Cross Origin");
      expect(crossMeta.counts).toBeUndefined();

      const sandboxMeta = JSON.parse(rows[3]![1]) as { name: string; counts?: Record<string, number> };
      expect(sandboxMeta.name).toBe("");
      expect(sandboxMeta.counts).toBeUndefined();

      for (let i = 0; i < OWNER_LIMIT; i++) {
        doc.body.append(doc.createElement("iframe"));
      }
      expect(runFunction(indexOwnersFn, "tok-limit", false, undefined)).toEqual([]);
    });
  });

  describe("indexIsolatedFrame", () => {
    it("falls back to indexDocument when AX tree returns 0 matching targets, >12 matching targets, or errors", async () => {
      let axMode: "empty" | "too-many" | "error" = "empty";
      const pageSummary = { loadingUrl: null, counts: { button: 1 }, focusHost: false, frames: 0, actions: null };

      const { frames, session, calls } = createFrameTree((method) => {
        if (method === "Accessibility.getFullAXTree") {
          if (axMode === "error") throw new Error("AX unavailable");
          if (axMode === "empty") {
            return {
              nodes: [
                { ignored: true, role: { value: "button" }, name: { value: "Save" }, backendDOMNodeId: 1 },
                { ignored: false, role: { value: "button" }, name: { value: "Save" } },
              ],
            };
          }
          return {
            nodes: Array.from({ length: 13 }, (_, i) => ({
              ignored: false,
              role: { value: "Button" },
              name: { value: "Save" },
              backendDOMNodeId: i + 10,
            })),
          };
        }
        if (method === "Runtime.evaluate") {
          return { result: { type: "object", value: pageSummary } };
        }
        return {};
      });

      for (const mode of ["empty", "too-many", "error"] as const) {
        axMode = mode;
        const result = await indexIsolatedFrame(frames, session, "main-frame", `tok-${mode}`, [{ role: "button", name: "Save" }]);
        expect(result).toEqual(pageSummary);
      }
      expect(calls.filter(c => c.method === "Runtime.evaluate")).toHaveLength(3);
      expect(calls.some(c => c.method === "Runtime.callFunctionOn")).toBe(false);
    });

    it("resolves 1..12 matched AX targets, executes CAPTURE_FRAME for nested closed roots, releases objectGroup, and throws on missing value", async () => {
      let returnEmpty = false;
      let captureFrameFn = "";
      const frameResult = { counts: { button: 2 }, focusHost: false, actions: ['["button","Save"]'] };

      const { frames, session, calls } = createFrameTree((method, params) => {
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { ignored: false, role: { value: "Button" }, name: { value: "  Save\nNow " }, backendDOMNodeId: 51 },
              { ignored: false, role: { value: "button" }, name: { value: "Save Now" }, backendDOMNodeId: 52 },
              { ignored: false, role: { value: "link" }, name: { value: "Other" }, backendDOMNodeId: 53 },
            ],
          };
        }
        if (method === "DOM.resolveNode") {
          if (params.backendNodeId === 52) throw new Error("Node is detached from document");
          return { object: { objectId: `node-${String(params.backendNodeId)}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          captureFrameFn = String(params.functionDeclaration);
          return { result: returnEmpty ? {} : { value: frameResult } };
        }
        return {};
      });

      const indexed = await indexIsolatedFrame(frames, session, "main-frame", "tok-iso", [{ role: "BUTTON", name: "Save Now" }], "tok-prev");
      expect(indexed).toEqual(frameResult);

      const call = calls.find(c => c.method === "Runtime.callFunctionOn");
      expect(call?.params.arguments).toEqual([
        { value: "tok-iso" },
        { value: "tok-prev" },
        { objectId: "node-51" },
      ]);
      expect(calls.some(c => c.method === "Runtime.releaseObjectGroup" && c.params.objectGroup === "omb-frame-tok-iso-main-frame")).toBe(true);

      // Verify CAPTURE_FRAME collects nested closed shadow roots outermost-first and ignores disconnected nodes
      const { doc, runFunction } = createDom("https://example.test/iso");
      const outerHost = doc.createElement("div");
      doc.body.append(outerHost);
      const outerShadow = outerHost.attachShadow({ mode: "closed" });
      const innerHost = doc.createElement("div");
      outerShadow.append(innerHost);
      const innerShadow = innerHost.attachShadow({ mode: "closed" });
      const innerBtn = doc.createElement("button");
      innerBtn.textContent = "Deep Save";
      innerShadow.append(innerBtn);
      const detachedBtn = doc.createElement("button");
      detachedBtn.textContent = "Detached";

      const domPage = runFunction<{ counts: Record<string, number>; actions: string[] | null }>(
        captureFrameFn,
        "tok-cf",
        "tok-prev",
        innerBtn,
        innerBtn,
        detachedBtn,
      );
      expect(domPage.counts).toEqual({ button: 1 });
      expect(domPage.actions).toEqual(['["button","Deep Save"]']);

      returnEmpty = true;
      await expect(
        indexIsolatedFrame(frames, session, "main-frame", "tok-iso-fail", [{ role: "button", name: "Save Now" }]),
      ).rejects.toMatchObject({ name: "DriverError", code: "execution", message: "The frame could not be indexed." });
      expect(calls.some(c => c.method === "Runtime.releaseObjectGroup" && c.params.objectGroup === "omb-frame-tok-iso-fail-main-frame")).toBe(true);
    });
  });

  describe("inspectFrame", () => {
    it("parses page JSON, closed shadow roots, and child frame boxes, releases objectId, and throws on missing page", async () => {
      let emptyPreview = false;
      let capturedExpr = "";
      const page = { loadingUrl: null, counts: { button: 1 }, focusHost: false, frames: 1, actions: ['["button","Go"]'] };

      const { frames, calls } = createFrameTree((method, params) => {
        if (method === "Runtime.evaluate") {
          capturedExpr = String(params.expression);
          if (emptyPreview) {
            return { result: { objectId: "inspect-empty", deepSerializedValue: { value: [] } } };
          }
          return {
            result: {
              objectId: "inspect-obj",
              deepSerializedValue: {
                value: [
                  { value: JSON.stringify(page) },
                  { value: [{ value: { shadowRoot: { value: { mode: "closed", backendNodeId: 601 } } } }] },
                  {
                    value: [
                      { value: { backendNodeId: 701 } },
                      { value: JSON.stringify({ name: "Inner", rect: [1, 2, 3, 4], frames: 0 }) },
                      { value: { shadowRoot: { value: { mode: "closed", backendNodeId: 702 } } } },
                    ],
                  },
                ],
              },
            },
          };
        }
        return {};
      });

      const inspected = await inspectFrame(frames, "main-frame", "tok-inspect");
      expect(inspected).toEqual({
        page,
        roots: [601],
        boxes: [{ owner: 701, name: "Inner", rect: [1, 2, 3, 4], frames: 0, roots: [702] }],
      });
      expect(calls.some(c => c.method === "Runtime.releaseObject" && c.params.objectId === "inspect-obj")).toBe(true);

      // PREPARE_FRAME skips child owner rows while document is still loading and enforces 64-host cap
      const loadingDom = createDom("https://example.test/still-loading", { readyState: "loading" });
      loadingDom.doc.body.append(loadingDom.doc.createElement("iframe"));
      for (let i = 0; i < 80; i++) {
        const div = loadingDom.doc.createElement("div");
        if (i >= 40) div.id = `host-${i}`;
        else div.textContent = "non-empty";
        loadingDom.doc.body.append(div);
      }
      const prepResult = loadingDom.runExpression<[string, HappyElement[], ...unknown[]]>(capturedExpr);
      expect(JSON.parse(prepResult[0])).toMatchObject({ loadingUrl: "https://example.test/still-loading", frames: 1 });
      expect(prepResult[1]).toHaveLength(64);
      expect(prepResult.slice(2)).toEqual([]);

      emptyPreview = true;
      await expect(inspectFrame(frames, "main-frame", "tok-fail")).rejects.toThrow(DriverError);
      expect(calls.some(c => c.method === "Runtime.releaseObject" && c.params.objectId === "inspect-empty")).toBe(true);
    });
  });

  describe("prepareFrames", () => {
    it("skips already-complete boxes, indexes missing counts + closed roots + nested children, and respects focusHost guard", async () => {
      const { frames } = createFrameTree(
        (method, params) => {
          if (method === "DOM.describeNode") {
            const id = Number(params.backendNodeId);
            if (id === 10) return { node: { frameId: "child-1" } };
            if (id === 20) return { node: { frameId: "child-2" } };
            if (id === 30) return { node: { frameId: "grandchild-1" } };
            return { node: {} };
          }
          if (method === "DOM.resolveNode") {
            return { object: { objectId: `res-${String(params.backendNodeId)}` } };
          }
          if (method === "Runtime.evaluate") {
            const expr = String(params.expression);
            if (expr.includes("const queue = [];")) {
              if (params.contextId === 101) {
                return {
                  result: {
                    deepSerializedValue: {
                      value: [
                        { value: JSON.stringify({ loadingUrl: null, counts: { button: 1 }, focusHost: false, frames: 1, actions: ['["button","A"]'] }) },
                        { value: [{ value: { shadowRoot: { value: { mode: "closed", backendNodeId: 501 } } } }] },
                        {
                          value: [
                            { value: { backendNodeId: 30 } },
                            { value: JSON.stringify({ name: "Grand", rect: [0, 0, 50, 50] }) },
                          ],
                        },
                      ],
                    },
                  },
                };
              }
              if (params.contextId === 102) {
                return {
                  result: {
                    deepSerializedValue: {
                      value: [
                        { value: JSON.stringify({ loadingUrl: null, counts: { button: 9 }, focusHost: true, frames: 0, actions: null }) },
                        { value: [] },
                      ],
                    },
                  },
                };
              }
              return {
                result: {
                  deepSerializedValue: {
                    value: [
                      { value: JSON.stringify({ loadingUrl: null, counts: { link: 3 }, focusHost: false, frames: 0, actions: ['["link","G"]'] }) },
                      { value: [] },
                    ],
                  },
                },
              };
            }
            return {
              result: {
                type: "object",
                value: { loadingUrl: null, counts: { button: 2 }, focusHost: false, frames: 1, actions: ['["button","A"]', '["button","Closed"]'] },
              },
            };
          }
          if (method === "Runtime.callFunctionOn") {
            return { result: { deepSerializedValue: { value: [] } } };
          }
          return {};
        },
        "main-frame",
        [
          {
            frame: { id: "child-1", parentId: "main-frame", url: "https://example.test/c1", loaderId: "l1" },
            childFrames: [
              { frame: { id: "grandchild-1", parentId: "child-1", url: "https://example.test/gc1", loaderId: "l3" } },
            ],
          },
          { frame: { id: "child-2", parentId: "main-frame", url: "https://example.test/c2", loaderId: "l2" } },
        ],
      );

      const alreadyComplete: FrameBox = {
        owner: 99,
        name: "Done",
        rect: [0, 0, 10, 10],
        counts: { button: 1 },
        actions: ['["button","Done"]'],
        frames: 0,
        roots: [],
      };
      const needsInspect: FrameBox = { owner: 10, name: "One", rect: [0, 0, 100, 100], roots: [] };
      const focusHostBox: FrameBox = { owner: 20, name: "Two", rect: [0, 0, 100, 100], roots: [] };

      const result = await prepareFrames(frames, "tok-prep", new AbortController().signal, [
        alreadyComplete,
        needsInspect,
        focusHostBox,
      ]);

      expect(result).toHaveLength(3);
      expect(alreadyComplete.target).toBeUndefined();

      expect(needsInspect.target?.frameId).toBe("child-1");
      expect(needsInspect.counts).toEqual({ button: 2 });
      expect(needsInspect.actions).toEqual(['["button","A"]', '["button","Closed"]']);
      expect(needsInspect.children).toHaveLength(1);
      expect(needsInspect.children?.[0]?.target?.frameId).toBe("grandchild-1");
      expect(needsInspect.children?.[0]?.counts).toEqual({ link: 3 });

      expect(focusHostBox.target?.frameId).toBe("child-2");
      expect(focusHostBox.counts).toBeUndefined();
    });

    it("reuses pre-populated counts without inspectFrame, still indexes box.roots and discovers children via indexFrameOwners", async () => {
      const { frames, calls } = createFrameTree(
        (method, params) => {
          if (method === "DOM.describeNode") {
            return { node: { frameId: params.backendNodeId === 11 ? "same-origin-child" : "nested-leaf" } };
          }
          if (method === "DOM.resolveNode") {
            return { object: { objectId: `root-${String(params.backendNodeId)}` } };
          }
          if (method === "Runtime.callFunctionOn") {
            const fn = String(params.functionDeclaration);
            if (fn.includes("includePage")) {
              return {
                result: {
                  deepSerializedValue: {
                    value: [
                      {
                        value: [
                          { value: { backendNodeId: 22 } },
                          { value: JSON.stringify({ name: "Leaf", rect: [0, 0, 20, 20], counts: { button: 4 }, frames: 0 }) },
                        ],
                      },
                    ],
                  },
                },
              };
            }
            return { result: { deepSerializedValue: { value: [] } } };
          }
          if (method === "Runtime.evaluate") {
            return {
              result: {
                type: "object",
                value: { loadingUrl: null, counts: { button: 5 }, focusHost: false, frames: 1, actions: ['["button","Rooted"]'] },
              },
            };
          }
          return {};
        },
        "main-frame",
        [
          {
            frame: { id: "same-origin-child", parentId: "main-frame", url: "https://example.test/so", loaderId: "l1" },
            childFrames: [
              { frame: { id: "nested-leaf", parentId: "same-origin-child", url: "https://example.test/leaf", loaderId: "l2" } },
            ],
          },
        ],
      );

      const box: FrameBox = {
        owner: 11,
        name: "SameOrigin",
        rect: [0, 0, 100, 100],
        counts: { button: 1 },
        frames: 1,
        roots: [601],
      };

      await prepareFrames(frames, "tok-reuse", new AbortController().signal, [box]);

      // Must NOT have called inspectFrame (no PREPARE_FRAME evaluate), only indexDocument after indexClosedRoots
      const evals = calls.filter(c => c.method === "Runtime.evaluate");
      expect(evals).toHaveLength(1);
      expect(String(evals[0]?.params.expression)).not.toContain("const queue = [];");
      expect(box.counts).toEqual({ button: 5 });
      expect(box.children).toHaveLength(1);
      expect(box.children?.[0]?.name).toBe("Leaf");
      expect(box.children?.[0]?.counts).toEqual({ button: 4 });
    });

    it("enforces shared budget.left, isolates failing frames via allSettled, and halts when signal is aborted", async () => {
      const described: number[] = [];
      const { frames } = createFrameTree(
        (method, params) => {
          if (method === "DOM.describeNode") {
            const id = Number(params.backendNodeId);
            described.push(id);
            if (id === 1) throw new Error("The frame closed.");
            return { node: { frameId: `f-${id}` } };
          }
          if (method === "Runtime.evaluate") {
            return {
              result: {
                deepSerializedValue: {
                  value: [
                    { value: JSON.stringify({ loadingUrl: null, counts: { button: 1 }, focusHost: false, frames: 0, actions: null }) },
                    { value: [] },
                  ],
                },
              },
            };
          }
          return {};
        },
        "main-frame",
        [
          { frame: { id: "f-2", parentId: "main-frame", url: "https://example.test/2", loaderId: "l2" } },
          { frame: { id: "f-3", parentId: "main-frame", url: "https://example.test/3", loaderId: "l3" } },
        ],
      );

      const boxes: FrameBox[] = [
        { owner: 1, name: "Broken", rect: [0, 0, 10, 10], roots: [] },
        { owner: 2, name: "Ok", rect: [0, 0, 10, 10], roots: [] },
        { owner: 3, name: "OverBudget", rect: [0, 0, 10, 10], roots: [] },
      ];
      const budget = { left: 2 };
      await prepareFrames(frames, "tok-budget", new AbortController().signal, boxes, "main-frame", budget);

      expect(budget.left).toBe(0);
      expect(described).toEqual([1, 2]);
      expect(boxes[0]?.counts).toBeUndefined();
      expect(boxes[1]?.counts).toEqual({ button: 1 });
      expect(boxes[2]?.target).toBeUndefined();

      described.length = 0;
      const aborted = new AbortController();
      aborted.abort();
      const untouchedBudget = { left: FRAME_LIMIT };
      await prepareFrames(frames, "tok-abort", aborted.signal, [boxes[2]!], "main-frame", untouchedBudget);
      expect(described).toEqual([]);
      expect(untouchedBudget.left).toBe(FRAME_LIMIT);
    });
  });
});
