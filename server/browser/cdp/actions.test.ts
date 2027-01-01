import { describe, expect, it, vi } from "vitest";

import { check, click, drag, fill, hover, MAX_TYPED_KEYS, press, scroll, select, type, type ActionContext } from "./actions.ts";
import type { CdpSession } from "./connection.ts";
import { Dialogs, type PendingDialog } from "./dialogs.ts";
import { DriverError } from "./errors.ts";
import type { FrameTree } from "./frames.ts";
import type { Mouse, Point } from "./input.ts";
import type { Keyboard } from "./keyboard.ts";
import { RefCounter, RefTable } from "./refs.ts";

type SendHandler = (method: string, params?: Record<string, unknown>) => unknown | Promise<unknown>;

interface ActionHarness {
  context: ActionContext;
  sent: Array<{ method: string; params: Record<string, unknown> }>;
  mouse: {
    move: ReturnType<typeof vi.fn>;
    down: ReturnType<typeof vi.fn>;
    up: ReturnType<typeof vi.fn>;
    click: ReturnType<typeof vi.fn>;
    clickHere: ReturnType<typeof vi.fn>;
    wheel: ReturnType<typeof vi.fn>;
  };
  keyboard: {
    type: ReturnType<typeof vi.fn>;
    insertText: ReturnType<typeof vi.fn>;
    press: ReturnType<typeof vi.fn>;
    modifiers: number;
  };
  bringToFront: ReturnType<typeof vi.fn>;
  emit: (event: string, params: Record<string, unknown>) => void;
  refs: RefTable;
  dialogs: Dialogs;
  setUrl: (url: string) => void;
  setOffset: (offset: Point) => void;
}

function makeHarness(sendImpl: SendHandler): ActionHarness {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  let currentUrl = "https://example.test/";
  let rootOffset: Point = { x: 0, y: 0 };

  const session = {
    send: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      sent.push({ method, params });
      return await sendImpl(method, params);
    }),
    on: vi.fn((event: string, listener: (params: Record<string, unknown>) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return () => { set.delete(listener); };
    }),
    onDetach: vi.fn(() => () => {}),
  } as unknown as CdpSession;

  const emit = (event: string, params: Record<string, unknown>) => {
    for (const listener of listeners.get(event) ?? []) listener(params);
  };

  const frames = {
    mainFrameId: "frame-main",
    get main() {
      return { id: "frame-main", url: currentUrl, session };
    },
    all: () => [{ id: "frame-main", url: currentUrl, session }],
    get: (frameId: string) => (frameId === "frame-main" ? { id: frameId, url: currentUrl, session } : undefined),
    inWorld: vi.fn(async (_frameId: string, fn: (s: CdpSession, contextId: number) => Promise<unknown>) => fn(session, 1)),
    localRootOffset: vi.fn(async () => rootOffset),
  } as unknown as FrameTree;

  const refs = new RefTable(new RefCounter());
  const mouse = {
    move: vi.fn(async () => {}),
    down: vi.fn(async () => {}),
    up: vi.fn(async () => {}),
    click: vi.fn(async () => {}),
    clickHere: vi.fn(async () => {}),
    wheel: vi.fn(async () => {}),
  };
  const keyboard = {
    type: vi.fn(async () => {}),
    insertText: vi.fn(async () => {}),
    press: vi.fn(async () => {}),
    modifiers: 0,
  };
  const dialogs = new Dialogs();
  dialogs.watch(session);
  const bringToFront = vi.fn(async () => {});

  const context: ActionContext = {
    session,
    frames,
    refs,
    mouse: mouse as unknown as Mouse,
    keyboard: keyboard as unknown as Keyboard,
    dialogs,
    bringToFront,
  };

  return {
    context,
    sent,
    mouse,
    keyboard,
    bringToFront,
    emit,
    refs,
    dialogs,
    setUrl: (url: string) => { currentUrl = url; },
    setOffset: (offset: Point) => { rootOffset = offset; },
  };
}

const RECT_QUAD = [10, 20, 50, 20, 50, 40, 10, 40]; // center (30, 30), area 800

function defaultCallSend(overrides: Partial<Record<string, SendHandler>> = {}): SendHandler {
  return (method, params = {}) => {
    const custom = overrides[method];
    if (custom) return custom(method, params);
    switch (method) {
      case "DOM.scrollIntoViewIfNeeded":
      case "DOM.focus":
      case "Runtime.releaseObject":
      case "Input.setInterceptDrags":
      case "Input.dispatchDragEvent":
        return {};
      case "DOM.getContentQuads":
        return { quads: [RECT_QUAD] };
      case "Page.getLayoutMetrics":
        return { cssLayoutViewport: { pageX: 0, pageY: 0 } };
      case "DOM.getNodeForLocation":
        return { backendNodeId: 101, frameId: "frame-main" };
      case "DOM.resolveNode":
        return { object: { objectId: `obj-${String(params.backendNodeId)}` } };
      case "DOM.describeNode":
        return { node: { nodeName: "DIV" } };
      case "Runtime.evaluate": {
        const expr = String(params.expression ?? "");
        if (expr === "[innerWidth, innerHeight]") return { result: { value: [800, 600] } };
        if (expr.includes("innerWidth / 2")) return { result: { value: { x: 400, y: 300 } } };
        if (expr.includes("requestAnimationFrame")) return { result: { value: 1 } };
        if (expr.includes("omb.edit.guard")) return { result: { value: false } };
        if (expr.includes("omb.press.guard")) return { result: { value: null } };
        return { result: { value: true } };
      }
      case "Runtime.callFunctionOn": {
        const decl = String(params.functionDeclaration ?? "");
        if (decl.includes("elementFromPoint")) {
          return { result: { value: { points: [{ x: 30, y: 30 }], width: 800, height: 600, frameTime: 1, armed: true, hovered: true } } };
        }
        if (decl.includes("omb.edit.guard")) return { result: { value: "ready" } };
        return { result: { value: { disabled: false, covering: null } } };
      }
      default:
        return {};
    }
  };
}

describe("cdp actions", () => {
  describe("click and hover", () => {
    it("refuses chrome-error:// pages and out-of-viewport coordinates", async () => {
      const h = makeHarness(defaultCallSend());
      h.setUrl("chrome-error://chromewebdata/");
      await expect(click(h.context, { x: 10, y: 10 })).rejects.toMatchObject({
        name: "DriverError",
        code: "refused",
      });

      h.setUrl("https://example.test/");
      await expect(click(h.context, { x: 900, y: 10 })).rejects.toMatchObject({
        name: "DriverError",
        code: "refused",
      });
    });

    it("clicks an actionable ref with frame offset, notifies pointer, and returns dialog=false", async () => {
      const h = makeHarness(defaultCallSend());
      const ref = h.refs.refFor({ frameId: "frame-main", session: h.context.session, backendNodeId: 101 });
      const pointer = vi.fn(async () => {});

      const result = await click(h.context, { ref }, { button: "right", clickCount: 2, pointer });
      expect(result).toEqual({ x: 30, y: 30, dialog: false });
      expect(h.bringToFront).toHaveBeenCalledTimes(1);
      expect(pointer).toHaveBeenCalledWith({ x: 30, y: 30 }, "click");
      expect(h.mouse.move).toHaveBeenCalledWith(30, 30);
      expect(h.mouse.clickHere).toHaveBeenNthCalledWith(1, "right", 1);
      expect(h.mouse.clickHere).toHaveBeenNthCalledWith(2, "right", 2);
    });

    it("returns dialog=true early when click opens a JavaScript dialog", async () => {
      const h = makeHarness(defaultCallSend());
      h.mouse.clickHere.mockImplementationOnce(() => new Promise<void>(() => {
        queueMicrotask(() => {
          h.emit("Page.javascriptDialogOpening", { type: "alert", message: "Hi", url: "https://example.test/" });
        });
      }));

      const result = await click(h.context, { x: 40, y: 50 });
      expect(result).toEqual({ x: 40, y: 50, dialog: true });
      expect(h.dialogs.pending).toMatchObject<Partial<PendingDialog>>({ type: "alert", message: "Hi" });
    });

    it("surfaces disabled, covered, invisible, and stale-ref errors cleanly", async () => {
      const disabledHarness = makeHarness(defaultCallSend({
        "Runtime.callFunctionOn": () => ({ result: { value: { problem: "disabled" } } }),
      }));
      const disabledRef = disabledHarness.refs.refFor({ frameId: "frame-main", session: disabledHarness.context.session, backendNodeId: 101 });
      await expect(click(disabledHarness.context, { ref: disabledRef }, { timeoutMs: 0 })).rejects.toMatchObject({
        code: "not-editable",
      });

      const coveredHarness = makeHarness(defaultCallSend({
        "Runtime.callFunctionOn": () => ({ result: { value: { problem: "covered", covering: "<div#modal>" } } }),
      }));
      const coveredRef = coveredHarness.refs.refFor({ frameId: "frame-main", session: coveredHarness.context.session, backendNodeId: 101 });
      await expect(click(coveredHarness.context, { ref: coveredRef }, { timeoutMs: 0 })).rejects.toMatchObject({
        code: "covered",
        detail: { covering: "<div#modal>" },
      });

      const hiddenHarness = makeHarness(defaultCallSend({
        "Runtime.callFunctionOn": () => ({ result: { value: { problem: "hidden" } } }),
      }));
      const hiddenRef = hiddenHarness.refs.refFor({ frameId: "frame-main", session: hiddenHarness.context.session, backendNodeId: 101 });
      await expect(click(hiddenHarness.context, { ref: hiddenRef }, { timeoutMs: 0 })).rejects.toMatchObject({
        code: "not-visible",
      });

      const staleHarness = makeHarness(defaultCallSend({
        "DOM.scrollIntoViewIfNeeded": () => { throw new Error("Could not find node with given id"); },
      }));
      const staleRef = staleHarness.refs.refFor({ frameId: "frame-main", session: staleHarness.context.session, backendNodeId: 101 });
      await expect(click(staleHarness.context, { ref: staleRef }, { timeoutMs: 0 })).rejects.toMatchObject({
        code: "stale-ref",
        detail: { staleRef: true, ref: staleRef },
      });
    });

    it("hovers even when element is disabled because wantEnabled=false", async () => {
      const h = makeHarness(defaultCallSend({
        "DOM.getNodeForLocation": () => ({ backendNodeId: 101, frameId: "frame-main" }),
      }));
      const ref = h.refs.refFor({ frameId: "frame-main", session: h.context.session, backendNodeId: 101 });
      const point = await hover(h.context, { ref });
      expect(point).toEqual({ x: 30, y: 30 });
      expect(h.mouse.move).toHaveBeenCalledWith(30, 30);
    });
  });

  describe("fill, type, and press", () => {
    it("fills text fields via guarded selection replace + insertText and date/time fields via SET_VALUE", async () => {
      let kind: "text" | "value" = "text";
      const setValues: unknown[] = [];
      const h = makeHarness(defaultCallSend({
        "Runtime.callFunctionOn": (_m, params = {}) => {
          const decl = String(params.functionDeclaration ?? "");
          if (decl.includes("valueTypes")) return { result: { value: { kind } } };
          if (decl.includes("omb.edit.guard")) return { result: { value: "ready" } };
          if (decl.includes("getRootNode")) return { result: { value: true } };
          if (decl.includes("this.value = value")) {
            setValues.push((params.arguments as Array<{ value: unknown }>)?.[0]?.value);
            return { result: { value: "2026-12-04" } };
          }
          return { result: { value: null } };
        },
      }));
      const ref = h.refs.refFor({ frameId: "frame-main", session: h.context.session, backendNodeId: 101 });

      await fill(h.context, { ref }, "hello");
      expect(h.keyboard.insertText).toHaveBeenCalledWith("hello");

      kind = "value";
      await fill(h.context, { ref }, "2026-12-04");
      expect(setValues).toEqual(["2026-12-04"]);
    });

    it("rejects non-editable targets and unfocused null-target typing, and splits long type() at MAX_TYPED_KEYS", async () => {
      const nonEditable = makeHarness(defaultCallSend({
        "Runtime.callFunctionOn": () => ({ result: { value: null } }),
      }));
      const badRef = nonEditable.refs.refFor({ frameId: "frame-main", session: nonEditable.context.session, backendNodeId: 101 });
      await expect(fill(nonEditable.context, { ref: badRef }, "x")).rejects.toMatchObject({ code: "not-editable" });

      let focused = false;
      const typeHarness = makeHarness(defaultCallSend({
        "Runtime.evaluate": (_m, params = {}) => {
          if (String(params.expression ?? "").includes("document.activeElement")) {
            return { result: { value: focused } };
          }
          return { result: { value: true } };
        },
      }));
      await expect(type(typeHarness.context, null, "abc")).rejects.toMatchObject({ code: "not-editable" });

      focused = true;
      const longText = "a".repeat(MAX_TYPED_KEYS) + "tail";
      await type(typeHarness.context, null, longText);
      expect(typeHarness.keyboard.type).toHaveBeenCalledWith("a".repeat(MAX_TYPED_KEYS));
      expect(typeHarness.keyboard.insertText).toHaveBeenCalledWith("tail");

      const pressed = await press(typeHarness.context, "Enter");
      expect(pressed).toEqual({ dialog: false });
      expect(typeHarness.keyboard.press).toHaveBeenCalledWith("Enter");
    });
  });

  describe("select and check", () => {
    it("selects by value or label, rejects non-select/disabled/unknown/multi-mismatch, and supports typeable single select", async () => {
      let info: unknown = {
        multiple: false,
        disabled: false,
        value: "us",
        options: [
          { value: "us", label: "United States", disabled: false },
          { value: "ca", label: "Canada", disabled: false },
          { value: "xx", label: "Disabled Country", disabled: true },
        ],
      };
      const setCalls: unknown[] = [];
      const h = makeHarness(defaultCallSend({
        "Runtime.callFunctionOn": (_m, params = {}) => {
          const decl = String(params.functionDeclaration ?? "");
          if (decl.includes("HTMLSelectElement")) return { result: { value: info } };
          if (decl.includes("selectedOptions")) {
            const vals = (params.arguments as Array<{ value: unknown }>)?.[0]?.value;
            setCalls.push(vals);
            return { result: { value: vals } };
          }
          return { result: { value: null } };
        },
      }));
      const ref = h.refs.refFor({ frameId: "frame-main", session: h.context.session, backendNodeId: 101 });

      // Already selected value short-circuits without typing or setting.
      expect(await select(h.context, { ref }, ["us"])).toEqual({ selected: ["us"] });
      expect(h.keyboard.type).not.toHaveBeenCalled();

      // Label match on unique prefix types the label; after typing value updates so it returns directly.
      h.keyboard.type.mockImplementationOnce(async () => {
        info = { ...(info as Record<string, unknown>), value: "ca" };
      });
      expect(await select(h.context, { ref }, ["  Canada "])).toEqual({ selected: ["ca"] });
      expect(h.keyboard.type).toHaveBeenCalledWith("Canada");

      // Error branches: unknown option, disabled option, multiple values on single select, disabled list, non-select.
      await expect(select(h.context, { ref }, ["missing"])).rejects.toMatchObject({ code: "not-found" });
      await expect(select(h.context, { ref }, ["xx"])).rejects.toMatchObject({ code: "not-editable" });
      await expect(select(h.context, { ref }, ["us", "ca"])).rejects.toMatchObject({ code: "refused" });

      info = { ...(info as Record<string, unknown>), multiple: true };
      expect(await select(h.context, { ref }, ["us", "ca"])).toEqual({ selected: ["us", "ca"] });
      expect(setCalls).toEqual([["us", "ca"]]);

      info = { ...(info as Record<string, unknown>), disabled: true };
      await expect(select(h.context, { ref }, ["us"])).rejects.toMatchObject({ code: "not-editable" });

      info = null;
      await expect(select(h.context, { ref }, ["us"])).rejects.toMatchObject({ code: "not-editable" });
    });

    it("handles check() no-op, radio uncheck refusal, click toggle verification, and failed toggle", async () => {
      let state: { kind: "checkbox" | "radio"; checked: boolean | "mixed" } | null = { kind: "checkbox", checked: false };
      let toggleOnClick = true;
      const h = makeHarness(defaultCallSend({
        "Runtime.callFunctionOn": (_m, params = {}) => {
          const decl = String(params.functionDeclaration ?? "");
          if (decl.includes("elementFromPoint")) {
            return { result: { value: { points: [{ x: 30, y: 30 }], width: 800, height: 600, frameTime: 1, armed: true, hovered: true, satisfied: false } } };
          }
          if (decl.includes("aria-checked")) return { result: { value: state } };
          return { result: { value: { disabled: false, covering: null } } };
        },
      }));
      h.mouse.clickHere.mockImplementation(async () => {
        if (toggleOnClick && state) state = { ...state, checked: !state.checked };
      });
      const ref = h.refs.refFor({ frameId: "frame-main", session: h.context.session, backendNodeId: 101 });

      // Already unchecked -> changed: false.
      expect(await check(h.context, { ref }, false)).toEqual({ checked: false, changed: false });
      expect(h.mouse.clickHere).not.toHaveBeenCalled();

      // Check transitions false -> true.
      expect(await check(h.context, { ref }, true)).toEqual({ checked: true, changed: true });

      // Clicking that fails to change state throws execution DriverError.
      toggleOnClick = false;
      await expect(check(h.context, { ref }, false)).rejects.toMatchObject({ code: "execution" });

      // Radio button cannot be unchecked.
      state = { kind: "radio", checked: true };
      await expect(check(h.context, { ref }, false)).rejects.toMatchObject({ code: "refused" });

      // Non-checkable element throws not-editable.
      state = null;
      await expect(check(h.context, { ref }, true)).rejects.toBeInstanceOf(DriverError);
    });
  });

  describe("drag and scroll", () => {
    it("performs mouse drag when no HTML5 dragstart fires and HTML5 drag-drop when intercepted", async () => {
      let dragStarted = false;
      const h = makeHarness(defaultCallSend({
        "Runtime.evaluate": (_m, params = {}) => {
          const expr = String(params.expression ?? "");
          if (expr === "[innerWidth, innerHeight]") return { result: { value: [800, 600] } };
          if (expr === "globalThis.__ombDragStarted === true") return { result: { value: dragStarted } };
          return { result: { value: true } };
        },
      }));

      const mouseDrag = await drag(h.context, { x: 20, y: 20 }, { x: 200, y: 120 });
      expect(mouseDrag).toEqual({ from: { x: 20, y: 20 }, to: { x: 200, y: 120 }, dropped: "mouse" });
      expect(h.mouse.down).toHaveBeenCalledTimes(1);
      expect(h.mouse.up).toHaveBeenCalledTimes(1);
      expect(h.sent.some((c) => c.method === "Input.setInterceptDrags" && c.params.enabled === false)).toBe(true);

      dragStarted = true;
      h.mouse.move.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => {
        h.emit("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } });
      });
      const html5Drag = await drag(h.context, { x: 20, y: 20 }, { x: 200, y: 120 });
      expect(html5Drag).toEqual({ from: { x: 20, y: 20 }, to: { x: 200, y: 120 }, dropped: "html5" });
      const dragEvents = h.sent
        .filter((c) => c.method === "Input.dispatchDragEvent")
        .map((c) => c.params.type);
      expect(dragEvents).toEqual(["dragEnter", "dragOver", "drop"]);
    });

    it("scrolls at viewport center when target is null and at explicit point when provided", async () => {
      const h = makeHarness(defaultCallSend());
      const centerPoint = await scroll(h.context, null, 0, 240);
      expect(centerPoint).toEqual({ x: 400, y: 300 });
      expect(h.mouse.move).toHaveBeenCalledWith(400, 300);
      expect(h.mouse.wheel).toHaveBeenCalledWith(0, 240);

      const customPoint = await scroll(h.context, { x: 120, y: 180 }, 10, -50);
      expect(customPoint).toEqual({ x: 120, y: 180 });
      expect(h.mouse.wheel).toHaveBeenLastCalledWith(10, -50);
    });
  });
});
