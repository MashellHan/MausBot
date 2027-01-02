import { runInNewContext } from "node:vm";
import {
  Window,
  type Element as HappyElement,
  type Event as HappyEvent,
  type HTMLElement as HappyHTMLElement,
  type HTMLInputElement as HappyHTMLInputElement,
  type HTMLTextAreaElement as HappyHTMLTextAreaElement,
} from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HARNESS_CALL_BUDGET_MS } from "../../harness-budget.ts";
import type { CdpSession } from "./connection.ts";
import { SNAPSHOT_INDEX } from "./controls.ts";
import { CdpProtocolError, DriverError, UnconfirmedInput } from "./errors.ts";
import { EDITABLE, notEditable, replaceSelection, textEntry } from "./field-edit.ts";
import type { FrameRecord, FrameTree } from "./frames.ts";
import type { Keyboard } from "./keyboard.ts";
import type { NodeHandle } from "./refs.ts";

type SendHandler = (method: string, params?: Record<string, unknown>, options?: Record<string, unknown>) => unknown | Promise<unknown>;

interface FrameDom {
  id: string;
  win: Window;
  nodes: Map<number, HappyElement>;
  objects: Map<string, HappyElement>;
  evalInWindow: (source: string) => unknown;
  callOnElement: (el: HappyElement, fnSource: string, args: unknown[]) => unknown;
}

const openWindows: Window[] = [];

function makeFrameDom(id: string, html = "", url = "https://example.test/form"): FrameDom {
  const win = new Window({ url });
  openWindows.push(win);
  win.document.body.innerHTML = html;

  const nodes = new Map<number, HappyElement>();
  const objects = new Map<string, HappyElement>();
  const sandbox: Record<string, unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    getSelection: () => win.getSelection(),
    getComputedStyle: (el: Parameters<Window["getComputedStyle"]>[0]) => win.getComputedStyle(el),
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    Element: win.Element,
    NodeFilter: win.NodeFilter,
    Event: win.Event,
    InputEvent: win.InputEvent,
    FocusEvent: win.FocusEvent,
    MessageEvent: win.MessageEvent,
    AbortController,
    URL,
    WeakMap,
    WeakSet,
    WeakRef,
    Map,
    Set,
    JSON,
    Symbol,
    Array,
    Object,
    String,
    Number,
    Boolean,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;

  const evalInWindow = (source: string) => runInNewContext(source, sandbox);
  const callOnElement = (el: HappyElement, fnSource: string, args: unknown[]) => {
    const fn = runInNewContext(`(${fnSource})`, sandbox) as (this: HappyElement, ...rest: unknown[]) => unknown;
    return fn.apply(el, args);
  };

  return { id, win, nodes, objects, evalInWindow, callOnElement };
}

function makeTrustedEvent(win: Window, type: string, init: Record<string, unknown> = {}, composedPath?: unknown[]): HappyEvent {
  const event = new win.Event(type, {
    bubbles: Boolean(init.bubbles),
    cancelable: Boolean(init.cancelable),
    composed: Boolean(init.composed),
  });
  Object.defineProperty(event, "isTrusted", { configurable: true, value: init.isTrusted ?? true });
  for (const [key, value] of Object.entries(init)) {
    if (key === "bubbles" || key === "cancelable" || key === "composed" || key === "isTrusted") continue;
    Object.defineProperty(event, key, { configurable: true, value });
  }
  if (composedPath) {
    Object.defineProperty(event, "composedPath", { configurable: true, value: () => composedPath });
  }
  return event;
}

function makeDomHarness(frameDoms: FrameDom[], overrides: {
  onEval?: (frameId: string, expression: string, options?: Record<string, unknown>) => unknown;
  onCall?: (frameId: string, decl: string, args: unknown[], options?: Record<string, unknown>) => unknown;
} = {}) {
  const sent: Array<{ frameId: string; method: string; params: Record<string, unknown>; options?: Record<string, unknown> }> = [];
  const domById = new Map(frameDoms.map((frame) => [frame.id, frame]));
  let nextObjectId = 1;

  const records: FrameRecord[] = frameDoms.map((dom) => {
    const session = {
      id: `session-${dom.id}`,
      send: vi.fn(async (method: string, params: Record<string, unknown> = {}, options?: Record<string, unknown>) => {
        sent.push({ frameId: dom.id, method, params, options });
        if (method === "DOM.resolveNode") {
          const el = dom.nodes.get(Number(params.backendNodeId));
          if (!el) throw new Error("Could not find node with given id");
          const objectId = `obj-${dom.id}-${nextObjectId++}`;
          dom.objects.set(objectId, el);
          return { object: { objectId } };
        }
        if (method === "Runtime.releaseObject") {
          dom.objects.delete(String(params.objectId));
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expression = String(params.expression ?? "");
          if (overrides.onEval) {
            const custom = overrides.onEval(dom.id, expression, options);
            if (custom !== undefined) return custom;
          }
          return { result: { value: dom.evalInWindow(expression) } };
        }
        if (method === "Runtime.callFunctionOn") {
          const decl = String(params.functionDeclaration ?? "");
          const rawArgs = (params.arguments as Array<{ value: unknown }> | undefined) ?? [];
          const args = rawArgs.map((arg) => arg.value);
          if (overrides.onCall) {
            const custom = overrides.onCall(dom.id, decl, args, options);
            if (custom !== undefined) return custom;
          }
          const el = dom.objects.get(String(params.objectId));
          if (!el) throw new Error("No node with given id found");
          return { result: { value: dom.callOnElement(el, decl, args) } };
        }
        return {};
      }),
    } as unknown as CdpSession;

    return {
      id: dom.id,
      parentId: dom.id === frameDoms[0]?.id ? null : frameDoms[0]?.id ?? null,
      session,
      url: dom.win.location.href,
      loaderId: "loader-1",
    };
  });

  const recordById = new Map(records.map((record) => [record.id, record]));
  const frames = {
    mainFrameId: records[0]?.id ?? "main",
    get main() {
      return records[0];
    },
    all: () => [...records],
    get: (frameId: string) => recordById.get(frameId),
    inWorld: vi.fn(async (frameId: string, fn: (session: CdpSession, contextId: number) => Promise<unknown>) => {
      const record = recordById.get(frameId);
      if (!record) throw new Error(`Frame with the given id was not found: ${frameId}`);
      return fn(record.session, 1);
    }),
  } as unknown as FrameTree;

  const registerNode = (frameId: string, backendNodeId: number, el: HappyElement, fieldBinding?: string): NodeHandle => {
    const dom = domById.get(frameId)!;
    dom.nodes.set(backendNodeId, el);
    return {
      frameId,
      session: recordById.get(frameId)!.session,
      backendNodeId,
      ...(fieldBinding !== undefined ? { fieldBinding } : {}),
    };
  };

  return { frames, records, sent, registerNode };
}

function makeProtocolHarness(frameIds: string[], sendImpl: (frameId: string, method: string, params: Record<string, unknown>, options?: Record<string, unknown>) => unknown | Promise<unknown>) {
  const sent: Array<{ frameId: string; method: string; params: Record<string, unknown>; options?: Record<string, unknown> }> = [];
  let activeFrames = [...frameIds];
  const sessions = new Map<string, CdpSession>();

  const sessionFor = (frameId: string): CdpSession => {
    let existing = sessions.get(frameId);
    if (!existing) {
      const handler: SendHandler = async (method, params = {}, options) => {
        sent.push({ frameId, method, params, options });
        return await sendImpl(frameId, method, params, options);
      };
      existing = { id: `s-${frameId}`, send: vi.fn(handler) } as unknown as CdpSession;
      sessions.set(frameId, existing);
    }
    return existing;
  };

  const frames = {
    mainFrameId: frameIds[0] ?? "main",
    get main() {
      const id = activeFrames[0];
      return id ? { id, parentId: null, session: sessionFor(id), url: "https://example.test/", loaderId: "l1" } : undefined;
    },
    all: () => activeFrames.map((id, i) => ({
      id,
      parentId: i === 0 ? null : activeFrames[0] ?? null,
      session: sessionFor(id),
      url: "https://example.test/",
      loaderId: "l1",
    })),
    get: (id: string) => activeFrames.includes(id)
      ? { id, parentId: id === activeFrames[0] ? null : activeFrames[0] ?? null, session: sessionFor(id), url: "https://example.test/", loaderId: "l1" }
      : undefined,
    inWorld: vi.fn(async (frameId: string, fn: (session: CdpSession, contextId: number) => Promise<unknown>) => {
      if (!activeFrames.includes(frameId)) throw new Error(`Frame with the given id was not found: ${frameId}`);
      return fn(sessionFor(frameId), 1);
    }),
  } as unknown as FrameTree;

  const makeHandle = (frameId: string, backendNodeId = 101, fieldBinding?: string): NodeHandle => ({
    frameId,
    session: sessionFor(frameId),
    backendNodeId,
    ...(fieldBinding !== undefined ? { fieldBinding } : {}),
  });

  const setFrames = (ids: string[]) => {
    activeFrames = [...ids];
  };

  return { frames, sent, makeHandle, setFrames };
}

function makeKeyboard(impl: {
  insertText?: (text: string) => Promise<void> | void;
  press?: (chord: string) => Promise<void> | void;
} = {}) {
  const insertText = vi.fn(async (text: string) => {
    await impl.insertText?.(text);
  });
  const press = vi.fn(async (chord: string) => {
    await impl.press?.(chord);
  });
  return {
    keyboard: { insertText, press } as unknown as Keyboard,
    insertText,
    press,
  };
}

function simulateTrustedInsert(
  dom: FrameDom,
  target: HappyElement,
  text: string,
  options: {
    beforeInputTarget?: HappyElement;
    inputTarget?: HappyElement;
    keepSelection?: boolean;
    dispatchInput?: boolean;
    mutateValue?: boolean;
  } = {},
) {
  const beforeInput = makeTrustedEvent(
    dom.win,
    "beforeinput",
    { bubbles: true, cancelable: true, composed: true, data: text },
    [options.beforeInputTarget ?? target, dom.win.document.body, dom.win.document, dom.win],
  );
  (options.beforeInputTarget ?? target).dispatchEvent(beforeInput);
  if (beforeInput.defaultPrevented) return { beforeInput, prevented: true };

  if (options.mutateValue !== false) {
    if (target instanceof dom.win.HTMLInputElement || target instanceof dom.win.HTMLTextAreaElement) {
      const start = options.keepSelection ? (target.selectionStart ?? target.value.length) : 0;
      const end = options.keepSelection ? (target.selectionEnd ?? target.value.length) : target.value.length;
      target.value = target.value.slice(0, start) + text + target.value.slice(end);
    } else {
      target.textContent = text;
    }
  }

  if (options.dispatchInput !== false) {
    const inputTarget = options.inputTarget ?? target;
    const inputEvent = makeTrustedEvent(
      dom.win,
      "input",
      { bubbles: true, composed: true, data: text },
      [inputTarget, dom.win.document.body, dom.win.document, dom.win],
    );
    inputTarget.dispatchEvent(inputEvent);
  }
  return { beforeInput, prevented: false };
}

afterEach(async () => {
  vi.useRealTimers();
  while (openWindows.length) {
    const win = openWindows.pop();
    await win?.close();
  }
});

describe("cdp field-edit", () => {
  describe("notEditable", () => {
    it("creates a DriverError with code not-editable and descriptive message", () => {
      const err = notEditable();
      expect(err).toBeInstanceOf(DriverError);
      expect(err.code).toBe("not-editable");
      expect(err.message).toBe("The target is not an enabled text field, so no text was typed.");
    });
  });

  describe("EDITABLE script", () => {
    it("classifies text inputs, password, email, search, url, tel, number, textarea, and unknown input types as text", () => {
      const dom = makeFrameDom("main", `
        <input id="bare" />
        <input id="text" type="text" />
        <input id="pwd" type="password" />
        <input id="email" type="email" />
        <input id="search" type="search" />
        <input id="url" type="url" />
        <input id="tel" type="tel" />
        <input id="num" type="number" />
        <input id="unknown" type="custom-type" />
        <textarea id="ta"></textarea>
      `);

      for (const id of ["bare", "text", "pwd", "email", "search", "url", "tel", "num", "unknown", "ta"]) {
        const el = dom.win.document.getElementById(id)!;
        expect(dom.callOnElement(el, EDITABLE, [])).toEqual({ kind: "text" });
      }
    });

    it("classifies date and time input types as value", () => {
      const dom = makeFrameDom("main", `
        <input id="d" type="date" />
        <input id="dt" type="datetime-local" />
        <input id="m" type="month" />
        <input id="t" type="time" />
        <input id="w" type="week" />
      `);

      for (const id of ["d", "dt", "m", "t", "w"]) {
        const el = dom.win.document.getElementById(id)!;
        expect(dom.callOnElement(el, EDITABLE, [])).toEqual({ kind: "value" });
      }
    });

    it("classifies contenteditable elements and gives text controls precedence if also contenteditable", () => {
      const dom = makeFrameDom("main", `
        <div id="ce" contenteditable="true">hello</div>
        <div id="ce-inherited">hello</div>
        <div id="ce-false" contenteditable="false">nope</div>
        <div id="plain">nope</div>
        <input id="input-ce" type="text" contenteditable="true" />
        <textarea id="ta-ce" contenteditable="true"></textarea>
      `);
      const ceInherited = dom.win.document.getElementById("ce-inherited")!;
      Object.defineProperty(ceInherited, "isContentEditable", { configurable: true, value: true });

      expect(dom.callOnElement(dom.win.document.getElementById("ce")!, EDITABLE, [])).toEqual({ kind: "contenteditable" });
      expect(dom.callOnElement(ceInherited, EDITABLE, [])).toEqual({ kind: "contenteditable" });
      expect(dom.callOnElement(dom.win.document.getElementById("ce-false")!, EDITABLE, [])).toBeNull();
      expect(dom.callOnElement(dom.win.document.getElementById("plain")!, EDITABLE, [])).toBeNull();
      expect(dom.callOnElement(dom.win.document.getElementById("input-ce")!, EDITABLE, [])).toEqual({ kind: "text" });
      expect(dom.callOnElement(dom.win.document.getElementById("ta-ce")!, EDITABLE, [])).toEqual({ kind: "text" });
    });

    it("rejects non-text input types, disabled inputs, and readonly inputs", () => {
      const dom = makeFrameDom("main", `
        <input id="btn" type="button" />
        <input id="chk" type="checkbox" />
        <input id="col" type="color" />
        <input id="file" type="file" />
        <input id="hid" type="hidden" />
        <input id="img" type="image" />
        <input id="rad" type="radio" />
        <input id="rng" type="range" />
        <input id="rst" type="reset" />
        <input id="sub" type="submit" />
        <input id="dis" type="text" disabled />
        <input id="ro" type="text" readonly />
        <textarea id="ta-dis" disabled></textarea>
        <textarea id="ta-ro" readonly></textarea>
        <select id="sel"><option>A</option></select>
      `);

      for (const id of ["btn", "chk", "col", "file", "hid", "img", "rad", "rng", "rst", "sub", "dis", "ro", "ta-dis", "ta-ro", "sel"]) {
        const el = dom.win.document.getElementById(id)!;
        expect(dom.callOnElement(el, EDITABLE, [])).toBeNull();
      }
    });
  });

  describe("textEntry", () => {
    it("returns maxLength and binding for editable text, password, textarea, and contenteditable fields", async () => {
      const dom = makeFrameDom("main", `
        <form id="signup" action="/register" method="post">
          <label for="user">Username</label>
          <input id="user" name="username" type="text" maxlength="32" />
          <input id="secret" name="password" type="password" placeholder="Secret" />
          <textarea id="bio" name="bio" maxlength="140"></textarea>
        </form>
        <div id="note" contenteditable="true" aria-label="Notes">Draft</div>
      `);
      const h = makeDomHarness([dom]);

      const userHandle = h.registerNode("main", 1, dom.win.document.getElementById("user")!);
      const pwdHandle = h.registerNode("main", 2, dom.win.document.getElementById("secret")!);
      const bioHandle = h.registerNode("main", 3, dom.win.document.getElementById("bio")!);
      const noteHandle = h.registerNode("main", 4, dom.win.document.getElementById("note")!);

      const userEntry = await textEntry(h.frames, userHandle);
      expect(userEntry).not.toBeNull();
      expect(userEntry!.maxLength).toBe(32);
      expect(JSON.parse(userEntry!.binding)).toEqual([
        "input",
        "text",
        "username",
        null,
        "Username",
        "",
        ["signup", "https://example.test/register", "post", ""],
      ]);

      const pwdEntry = await textEntry(h.frames, pwdHandle);
      expect(pwdEntry).toMatchObject({ maxLength: -1 });
      expect(JSON.parse(pwdEntry!.binding)).toEqual([
        "input",
        "password",
        "password",
        null,
        "Secret",
        "",
        ["signup", "https://example.test/register", "post", ""],
      ]);

      const bioEntry = await textEntry(h.frames, bioHandle);
      expect(bioEntry).toMatchObject({ maxLength: 140 });
      expect(JSON.parse(bioEntry!.binding)[0]).toBe("textarea");

      const noteEntry = await textEntry(h.frames, noteHandle);
      expect(noteEntry).toMatchObject({ maxLength: -1 });
      expect(JSON.parse(noteEntry!.binding)).toEqual(["div", null, null, null, "Notes", "", null]);

      const callCommand = h.sent.find((entry) => entry.method === "Runtime.callFunctionOn");
      expect(callCommand?.options).toEqual({ readOnly: true });
    });

    it("returns null for value-kind inputs, :disabled selector matches, readonly fields, and inherited aria-disabled", async () => {
      const dom = makeFrameDom("main", `
        <input id="date" type="date" />
        <fieldset disabled>
          <legend>Billing</legend>
          <input id="fs-dis" type="text" />
        </fieldset>
        <div aria-disabled="TRUE">
          <input id="aria-dis" type="text" />
        </div>
        <div aria-disabled="false">
          <input id="aria-enabled" type="text" />
        </div>
        <div aria-disabled="true">
          <div aria-disabled="false">
            <input id="aria-override" type="text" />
          </div>
        </div>
        <input id="ro" type="text" readonly />
      `);
      const fsDis = dom.win.document.getElementById("fs-dis")!;
      // happy-dom does not match :disabled via an ancestor <fieldset disabled>; stub matches() for that Chrome behavior.
      const origMatches = fsDis.matches.bind(fsDis);
      Object.defineProperty(fsDis, "matches", {
        configurable: true,
        value: (selector: string) => (selector === ":disabled" ? true : origMatches(selector)),
      });
      const h = makeDomHarness([dom]);

      expect(await textEntry(h.frames, h.registerNode("main", 1, dom.win.document.getElementById("date")!))).toBeNull();
      expect(await textEntry(h.frames, h.registerNode("main", 2, fsDis))).toBeNull();
      expect(await textEntry(h.frames, h.registerNode("main", 3, dom.win.document.getElementById("aria-dis")!))).toBeNull();
      expect(await textEntry(h.frames, h.registerNode("main", 4, dom.win.document.getElementById("ro")!))).toBeNull();
      expect(await textEntry(h.frames, h.registerNode("main", 5, dom.win.document.getElementById("aria-enabled")!))).not.toBeNull();
      expect(await textEntry(h.frames, h.registerNode("main", 6, dom.win.document.getElementById("aria-override")!))).not.toBeNull();
    });

    it("validates snapshot tokens for unchanged nodes, first-snapshot fallback, disconnected replacements, and stale changes", async () => {
      const dom = makeFrameDom("main", `
        <input id="email" name="email" type="email" placeholder="Work email" />
        <input id="other" name="other" type="text" placeholder="Other" />
      `);
      const h = makeDomHarness([dom]);
      const email = dom.win.document.getElementById("email")!;
      const other = dom.win.document.getElementById("other")!;
      const emailHandle = h.registerNode("main", 1, email);

      const initial = await textEntry(h.frames, emailHandle);
      expect(initial).not.toBeNull();

      await expect(textEntry(h.frames, emailHandle, "tok-missing")).rejects.toMatchObject({
        name: "DriverError",
        code: "stale-ref",
        message: "The field changed. Take a fresh snapshot before filling it.",
      });

      const fields = new WeakMap<object, string>([[email, initial!.binding]]);
      const replacements = new Map<string, WeakRef<object> | null>([[initial!.binding, new WeakRef(email)]]);
      const firstIndex = { token: "tok-first", fields, replacements };
      dom.evalInWindow(`globalThis[${SNAPSHOT_INDEX}] = null`);
      (dom.evalInWindow("globalThis") as Record<symbol, unknown>)[Symbol.for("omb.snapshot.nodes")] = {
        token: "tok-current",
        fields,
        replacements,
        first: firstIndex,
      };

      expect(await textEntry(h.frames, emailHandle, "tok-current")).toEqual(initial);
      expect(await textEntry(h.frames, emailHandle, "tok-first")).toEqual(initial);

      email.setAttribute("name", "billing_email");
      await expect(textEntry(h.frames, emailHandle, "tok-current")).rejects.toMatchObject({ code: "stale-ref" });
      email.setAttribute("name", "email");

      const clone = dom.win.document.createElement("input");
      clone.setAttribute("name", "email");
      clone.setAttribute("type", "email");
      clone.setAttribute("placeholder", "Work email");
      dom.win.document.body.append(clone);
      const cloneHandle = h.registerNode("main", 2, clone);
      await expect(textEntry(h.frames, cloneHandle, "tok-current")).rejects.toMatchObject({ code: "stale-ref" });

      email.remove();
      const remounted = await textEntry(h.frames, cloneHandle, "tok-current");
      expect(remounted).toEqual(initial);

      replacements.set(initial!.binding, null);
      await expect(textEntry(h.frames, cloneHandle, "tok-current")).rejects.toMatchObject({ code: "stale-ref" });

      const otherHandle = h.registerNode("main", 3, other);
      await expect(textEntry(h.frames, otherHandle, "tok-current")).rejects.toMatchObject({ code: "stale-ref" });
    });
  });

  describe("replaceSelection DOM and guard behavior", () => {
    it("focuses, selects existing text, replaces via keyboard.insertText, and clears the edit guard", async () => {
      const dom = makeFrameDom("main", `<input id="name" type="text" value="old value" placeholder="Name" />`);
      const h = makeDomHarness([dom]);
      const input = dom.win.document.getElementById("name")! as unknown as HappyHTMLInputElement;
      const handle = h.registerNode("main", 10, input);
      const beforeInput = vi.fn();

      let selectionDuringInsert: [number | null, number | null] = [null, null];
      const { keyboard, insertText, press } = makeKeyboard({
        insertText: (text) => {
          selectionDuringInsert = [input.selectionStart, input.selectionEnd];
          simulateTrustedInsert(dom, input, text);
        },
      });

      await replaceSelection(h.frames, handle, keyboard, "new value", { beforeInput });

      expect(selectionDuringInsert).toEqual([0, "old value".length]);
      expect(input.value).toBe("new value");
      expect(insertText).toHaveBeenCalledWith("new value");
      expect(press).not.toHaveBeenCalled();
      expect(beforeInput).toHaveBeenCalledTimes(2);
      expect(dom.evalInWindow("globalThis[Symbol.for('omb.edit.guard')]")).toBeUndefined();
    });

    it("clears a field with Backspace when text is empty", async () => {
      const dom = makeFrameDom("main", `<textarea id="msg">draft text</textarea>`);
      const h = makeDomHarness([dom]);
      const textarea = dom.win.document.getElementById("msg")! as unknown as HappyHTMLTextAreaElement;
      const handle = h.registerNode("main", 11, textarea);

      const { keyboard, insertText, press } = makeKeyboard({
        press: () => {
          simulateTrustedInsert(dom, textarea, "");
        },
      });

      await replaceSelection(h.frames, handle, keyboard, "");

      expect(press).toHaveBeenCalledWith("Backspace");
      expect(insertText).not.toHaveBeenCalled();
      expect(textarea.value).toBe("");
    });

    it("selects all children and replaces content in contenteditable elements", async () => {
      const dom = makeFrameDom("main", `<div id="editor" contenteditable="true" tabindex="0"><span>old</span> <b>rich</b></div>`);
      const h = makeDomHarness([dom]);
      const editor = dom.win.document.getElementById("editor")!;
      const handle = h.registerNode("main", 12, editor);
      const selectAllChildren = vi.spyOn(dom.win.getSelection(), "selectAllChildren");

      const { keyboard } = makeKeyboard({
        insertText: (text) => {
          simulateTrustedInsert(dom, editor, text);
        },
      });

      await replaceSelection(h.frames, handle, keyboard, "fresh body");

      expect(selectAllChildren).toHaveBeenCalledTimes(2);
      expect(selectAllChildren).toHaveBeenCalledWith(editor);
      expect(editor.textContent).toBe("fresh body");
    });

    it("re-expands a collapsed caret back to full selection during beforeinput so controlled inputs still replace instead of append", async () => {
      const dom = makeFrameDom("main", `<input id="code" type="text" value="1234" />`);
      const h = makeDomHarness([dom]);
      const input = dom.win.document.getElementById("code")! as unknown as HappyHTMLInputElement;
      const handle = h.registerNode("main", 13, input);

      input.addEventListener("focus", () => {
        input.setSelectionRange(input.value.length, input.value.length);
      });

      let rangeBeforeMutate: [number | null, number | null] = [null, null];
      const { keyboard } = makeKeyboard({
        insertText: (text) => {
          const ev = makeTrustedEvent(
            dom.win,
            "beforeinput",
            { bubbles: true, cancelable: true, composed: true, data: text },
            [input, dom.win.document.body, dom.win.document, dom.win],
          );
          input.dispatchEvent(ev);
          rangeBeforeMutate = [input.selectionStart, input.selectionEnd];
          expect(ev.defaultPrevented).toBe(false);
          const start = input.selectionStart ?? 0;
          const end = input.selectionEnd ?? 0;
          input.value = input.value.slice(0, start) + text + input.value.slice(end);
          input.dispatchEvent(makeTrustedEvent(dom.win, "input", { bubbles: true, composed: true }, [input, dom.win]));
        },
      });

      await replaceSelection(h.frames, handle, keyboard, "9999");

      expect(rangeBeforeMutate).toEqual([0, 4]);
      expect(input.value).toBe("9999");
    });

    it("rejects with stale-ref when handle.fieldBinding no longer matches the field", async () => {
      const dom = makeFrameDom("main", `<input id="email" name="email" type="text" placeholder="Email" />`);
      const h = makeDomHarness([dom]);
      const input = dom.win.document.getElementById("email")!;
      const handle = h.registerNode("main", 14, input, '["input","text","other",null,"Other","",null]');
      const { keyboard, insertText } = makeKeyboard();

      await expect(replaceSelection(h.frames, handle, keyboard, "alice@example.test")).rejects.toMatchObject({
        name: "DriverError",
        code: "stale-ref",
        message: "The field changed. Take a fresh snapshot before filling it.",
      });
      expect(insertText).not.toHaveBeenCalled();
    });

    it("keeps matching placeholder hint when a focus handler clears placeholder, and blocks if identity changes on focus", async () => {
      const dom = makeFrameDom("main", `<input id="search" type="text" placeholder="Search invoices" />`);
      const h = makeDomHarness([dom]);
      const input = dom.win.document.getElementById("search")! as unknown as HappyHTMLInputElement;
      const handle = h.registerNode("main", 15, input);

      input.addEventListener("focus", () => {
        input.placeholder = "";
      });

      const { keyboard } = makeKeyboard({
        insertText: (text) => {
          simulateTrustedInsert(dom, input, text);
        },
      });

      await replaceSelection(h.frames, handle, keyboard, "INV-42");
      expect(input.value).toBe("INV-42");

      const dom2 = makeFrameDom("main", `<input id="swap" name="first" type="text" />`);
      const h2 = makeDomHarness([dom2]);
      const swap = dom2.win.document.getElementById("swap")!;
      swap.addEventListener("focus", () => {
        swap.setAttribute("name", "second");
      });
      const handle2 = h2.registerNode("main", 16, swap);
      const kb2 = makeKeyboard();
      await expect(replaceSelection(h2.frames, handle2, kb2.keyboard, "abc")).rejects.toMatchObject({ code: "not-editable" });
      expect(kb2.insertText).not.toHaveBeenCalled();
    });

    it("rejects detached, disabled, readonly, and focus-redirected fields before sending keyboard input", async () => {
      const dom = makeFrameDom("main", `
        <input id="dis" type="text" disabled />
        <input id="ro" type="text" readonly />
        <input id="steal" type="text" />
        <input id="decoy" type="text" />
        <input id="det" type="text" />
      `);
      const h = makeDomHarness([dom]);
      const decoy = dom.win.document.getElementById("decoy")!;
      const steal = dom.win.document.getElementById("steal")!;
      steal.addEventListener("focus", () => {
        (decoy as HappyHTMLElement).focus();
      });
      const detached = dom.win.document.getElementById("det")!;
      detached.remove();

      for (const [id, el] of [
        [20, dom.win.document.getElementById("dis")!],
        [21, dom.win.document.getElementById("ro")!],
        [22, steal],
        [23, detached],
      ] as const) {
        const kb = makeKeyboard();
        const handle = h.registerNode("main", id, el);
        await expect(replaceSelection(h.frames, handle, kb.keyboard, "hello")).rejects.toMatchObject({ code: "not-editable" });
        expect(kb.insertText).not.toHaveBeenCalled();
      }
    });

    it("blocks and throws not-editable when the field blurs before, during, or without beforeinput", async () => {
      const dom = makeFrameDom("main", `
        <input id="target" type="text" value="before" />
        <input id="decoy" type="text" value="" />
      `);
      const h = makeDomHarness([dom]);
      const target = dom.win.document.getElementById("target")! as unknown as HappyHTMLInputElement;
      const decoy = dom.win.document.getElementById("decoy")! as unknown as HappyHTMLInputElement;
      const handle = h.registerNode("main", 30, target);

      let prevented = false;
      const { keyboard } = makeKeyboard({
        insertText: (text) => {
          target.blur();
          decoy.focus();
          prevented = simulateTrustedInsert(dom, decoy, text).prevented;
        },
      });
      await expect(replaceSelection(h.frames, handle, keyboard, "secret")).rejects.toMatchObject({ code: "not-editable" });
      expect(prevented).toBe(true);
      expect(decoy.value).toBe("");

      const onBeforeInput = () => {
        target.dispatchEvent(new dom.win.Event("blur"));
      };
      target.addEventListener("beforeinput", onBeforeInput);
      const kbMidBlur = makeKeyboard({
        insertText: (text) => {
          prevented = simulateTrustedInsert(dom, target, text).prevented;
        },
      });
      await expect(replaceSelection(h.frames, handle, kbMidBlur.keyboard, "mid")).rejects.toMatchObject({ code: "not-editable" });
      expect(prevented).toBe(true);
      expect(target.value).toBe("before");
      target.removeEventListener("beforeinput", onBeforeInput);

      const kbSilentBlur = makeKeyboard({
        insertText: () => {
          target.dispatchEvent(new dom.win.Event("blur"));
        },
      });
      await expect(replaceSelection(h.frames, handle, kbSilentBlur.keyboard, "silent")).rejects.toMatchObject({ code: "not-editable" });
    });

    it("detects cancelled beforeinput on contenteditable using textContent", async () => {
      const dom = makeFrameDom("main", `<div id="ce-locked" contenteditable="true" tabindex="0">keep</div>`);
      const h = makeDomHarness([dom]);
      const editor = dom.win.document.getElementById("ce-locked")!;
      const handle = h.registerNode("main", 35, editor);
      editor.addEventListener("beforeinput", (event) => {
        event.preventDefault();
      });

      const { keyboard } = makeKeyboard({
        insertText: (text) => {
          simulateTrustedInsert(dom, editor, text);
        },
      });

      await expect(replaceSelection(h.frames, handle, keyboard, "changed")).rejects.toMatchObject({ code: "not-editable" });
      await expect(replaceSelection(h.frames, handle, keyboard, "keep")).resolves.toBeUndefined();
    });

    it("blocks when a page listener cancels beforeinput and leaves the value unchanged, allows controlled value updates and idempotent same-value cancel, and blocks dynamic readOnly", async () => {
      const dom = makeFrameDom("main", `<input id="locked" type="text" value="keep" />`);
      const h = makeDomHarness([dom]);
      const input = dom.win.document.getElementById("locked")! as unknown as HappyHTMLInputElement;
      const handle = h.registerNode("main", 31, input);

      let mode: "cancel-only" | "controlled-update" | "set-readonly" = "cancel-only";
      const nativeValueSetter = Object.getOwnPropertyDescriptor(dom.win.HTMLInputElement.prototype, "value")!.set!;
      input.addEventListener("beforeinput", (event) => {
        if (mode === "cancel-only") {
          event.preventDefault();
        } else if (mode === "controlled-update") {
          event.preventDefault();
          nativeValueSetter.call(input, "formatted-42");
        } else if (mode === "set-readonly") {
          input.readOnly = true;
        }
      });

      const { keyboard } = makeKeyboard({
        insertText: (text) => {
          simulateTrustedInsert(dom, input, text, {
            mutateValue: mode === "cancel-only",
            dispatchInput: false,
          });
        },
      });

      await expect(replaceSelection(h.frames, handle, keyboard, "different")).rejects.toMatchObject({ code: "not-editable" });
      expect(input.value).toBe("keep");

      await expect(replaceSelection(h.frames, handle, keyboard, "keep")).resolves.toBeUndefined();

      mode = "controlled-update";
      await expect(replaceSelection(h.frames, handle, keyboard, "42")).resolves.toBeUndefined();
      expect(input.value).toBe("formatted-42");

      mode = "set-readonly";
      await expect(replaceSelection(h.frames, handle, keyboard, "next")).rejects.toMatchObject({ code: "not-editable" });
      expect(input.value).toBe("formatted-42");
    });

    it("handles inputs without selectionStart (e.g. email/number) and clears stray focusout selections", async () => {
      const dom = makeFrameDom("main", `
        <input id="num" type="number" value="10" />
        <div id="other">other</div>
      `);
      const h = makeDomHarness([dom]);
      const num = dom.win.document.getElementById("num")! as unknown as HappyHTMLInputElement;
      Object.defineProperty(num, "selectionStart", { configurable: true, get: () => null });
      const setSelectionRange = vi.spyOn(num, "setSelectionRange");
      const removeAllRanges = vi.spyOn(dom.win.getSelection(), "removeAllRanges");
      const handle = h.registerNode("main", 33, num);

      const { keyboard } = makeKeyboard({
        insertText: (text) => {
          const other = dom.win.document.getElementById("other")!;
          const savedActive = Object.getOwnPropertyDescriptor(dom.win.Document.prototype, "activeElement");
          Object.defineProperty(dom.win.document, "activeElement", { configurable: true, get: () => dom.win.document.body });
          other.dispatchEvent(makeTrustedEvent(dom.win, "focusout", { bubbles: true, relatedTarget: null }, [other, dom.win.document.body, dom.win]));
          if (savedActive) Object.defineProperty(dom.win.document, "activeElement", savedActive);
          else delete (dom.win.document as unknown as Record<string, unknown>).activeElement;

          simulateTrustedInsert(dom, num, text);
        },
      });

      await replaceSelection(h.frames, handle, keyboard, "25");
      expect(setSelectionRange).not.toHaveBeenCalled();
      expect(removeAllRanges).toHaveBeenCalled();
      expect(num.value).toBe("25");
    });

    it("refuses in the bubble-phase beforeinput guard when a page handler mutates identity or blurs mid-beforeinput", async () => {
      const dom = makeFrameDom("main", `<input id="mut" name="a" type="text" value="old" />`);
      const h = makeDomHarness([dom]);
      const input = dom.win.document.getElementById("mut")! as unknown as HappyHTMLInputElement;
      const handle = h.registerNode("main", 34, input);

      input.addEventListener("beforeinput", () => {
        input.setAttribute("name", "b");
      });

      let prevented = false;
      const { keyboard } = makeKeyboard({
        insertText: (text) => {
          prevented = simulateTrustedInsert(dom, input, text).prevented;
        },
      });

      await expect(replaceSelection(h.frames, handle, keyboard, "new")).rejects.toMatchObject({ code: "not-editable" });
      expect(prevented).toBe(true);
      expect(input.value).toBe("old");
    });

    it("ignores untrusted beforeinput and input events and accepts shadow-root input events", async () => {
      const dom = makeFrameDom("main", `<div id="host"></div>`);
      const host = dom.win.document.getElementById("host")!;
      const shadow = host.attachShadow({ mode: "open" });
      const input = dom.win.document.createElement("input") as unknown as HappyHTMLInputElement;
      input.type = "text";
      input.value = "old";
      shadow.append(input);

      const h = makeDomHarness([dom]);
      const handle = h.registerNode("main", 32, input);

      const { keyboard } = makeKeyboard({
        insertText: (text) => {
          const fakeBefore = makeTrustedEvent(dom.win, "beforeinput", { isTrusted: false, bubbles: true, cancelable: true, data: "fake" }, [input, shadow, host, dom.win]);
          input.dispatchEvent(fakeBefore);

          const before = makeTrustedEvent(dom.win, "beforeinput", { bubbles: true, cancelable: true, composed: true, data: text }, [input, shadow, host, dom.win]);
          input.dispatchEvent(before);
          expect(before.defaultPrevented).toBe(false);
          input.value = text;
          const inputEv = makeTrustedEvent(dom.win, "input", { bubbles: true, composed: false }, [input, shadow]);
          input.dispatchEvent(inputEv);
        },
      });

      await replaceSelection(h.frames, handle, keyboard, "shadow-ok");
      expect(input.value).toBe("shadow-ok");
    });

    it("guards sibling frames against redirected input and clears sibling guards in finally", async () => {
      const mainDom = makeFrameDom("main", `<input id="main-input" type="text" value="a" />`);
      const childDom = makeFrameDom("child", `<input id="child-input" type="text" value="safe" />`);
      const h = makeDomHarness([mainDom, childDom]);
      const mainInput = mainDom.win.document.getElementById("main-input")! as unknown as HappyHTMLInputElement;
      const childInput = childDom.win.document.getElementById("child-input")! as unknown as HappyHTMLInputElement;
      const handle = h.registerNode("main", 40, mainInput);

      let childPrevented = false;
      const { keyboard } = makeKeyboard({
        insertText: (text) => {
          const res = simulateTrustedInsert(childDom, childInput, text);
          childPrevented = res.prevented;
        },
      });

      await expect(replaceSelection(h.frames, handle, keyboard, "leaked")).rejects.toMatchObject({ code: "not-editable" });
      expect(childPrevented).toBe(true);
      expect(childInput.value).toBe("safe");
      expect(mainDom.evalInWindow("globalThis[Symbol.for('omb.edit.guard')]")).toBeUndefined();
      expect(childDom.evalInWindow("globalThis[Symbol.for('omb.edit.guard')]")).toBeUndefined();
    });

    it("discards stray body selection in a sibling frame on trusted selectionchange and message events", async () => {
      const mainDom = makeFrameDom("main", `<input id="main-input" type="text" value="a" />`);
      const childDom = makeFrameDom("child", `<div id="wrap"><input id="child-input" type="text" value="x" /></div>`);
      const h = makeDomHarness([mainDom, childDom]);
      const mainInput = mainDom.win.document.getElementById("main-input")! as unknown as HappyHTMLInputElement;
      const childInput = childDom.win.document.getElementById("child-input")! as unknown as HappyHTMLInputElement;
      const wrap = childDom.win.document.getElementById("wrap")!;
      const handle = h.registerNode("main", 41, mainInput);

      const selection = childDom.win.getSelection();
      const removeAllRanges = vi.spyOn(selection, "removeAllRanges");
      const { keyboard } = makeKeyboard({
        insertText: (text) => {
          childDom.win.document.body.focus();
          const selChange = makeTrustedEvent(childDom.win, "selectionchange", { bubbles: true }, [childInput, childDom.win]);
          childInput.dispatchEvent(selChange);

          Object.defineProperty(selection, "anchorNode", { configurable: true, get: () => wrap });
          Object.defineProperty(selection, "anchorOffset", { configurable: true, get: () => 0 });
          const msg = makeTrustedEvent(childDom.win, "message", { bubbles: false }, [childDom.win]);
          childDom.win.dispatchEvent(msg);

          simulateTrustedInsert(mainDom, mainInput, text);
        },
      });

      await replaceSelection(h.frames, handle, keyboard, "clean");
      expect(removeAllRanges).toHaveBeenCalledTimes(2);
      expect(mainInput.value).toBe("clean");
    });

    it("cleans up a stale pre-existing edit guard before installing a new one", async () => {
      const dom = makeFrameDom("main", `<input id="reenter" type="text" value="old" />`);
      const previousClean = vi.fn();
      (dom.evalInWindow("globalThis") as Record<symbol, unknown>)[Symbol.for("omb.edit.guard")] = previousClean;
      const h = makeDomHarness([dom]);
      const input = dom.win.document.getElementById("reenter")! as unknown as HappyHTMLInputElement;
      const handle = h.registerNode("main", 43, input);

      const { keyboard } = makeKeyboard({
        insertText: (text) => {
          simulateTrustedInsert(dom, input, text);
        },
      });

      await replaceSelection(h.frames, handle, keyboard, "fresh");
      expect(previousClean).toHaveBeenCalledTimes(1);
      expect(input.value).toBe("fresh");
    });

    it("auto-cleans an abandoned guard after HARNESS_CALL_BUDGET_MS", async () => {
      vi.useFakeTimers();
      const dom = makeFrameDom("main", `<input id="slow" type="text" value="a" />`);
      const h = makeDomHarness([dom]);
      const input = dom.win.document.getElementById("slow")!;
      const handle = h.registerNode("main", 42, input);

      const { keyboard } = makeKeyboard({
        insertText: async () => {
          expect(typeof dom.evalInWindow("globalThis[Symbol.for('omb.edit.guard')]")).toBe("function");
          await vi.advanceTimersByTimeAsync(HARNESS_CALL_BUDGET_MS);
          expect(dom.evalInWindow("globalThis[Symbol.for('omb.edit.guard')]")).toBeUndefined();
        },
      });

      await expect(replaceSelection(h.frames, handle, keyboard, "late")).rejects.toBeInstanceOf(UnconfirmedInput);
    });
  });

  describe("replaceSelection protocol, retry, and error paths", () => {
    const isGuardCleanup = (expression: unknown) =>
      String(expression ?? "") === "globalThis[Symbol.for('omb.edit.guard')]?.()";

    it("retries sibling frame guard setup once after discoverFrames when a sibling frame disappears with isGone", async () => {
      let childAttempts = 0;
      const h = makeProtocolHarness(["main", "child-stale"], (frameId, method, params) => {
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
        if (method === "Runtime.releaseObject") return {};
        if (method === "Runtime.callFunctionOn") return { result: { value: "ready" } };
        if (method === "Runtime.evaluate") {
          if (isGuardCleanup(params.expression)) return { result: { value: false } };
          if (frameId === "child-stale") {
            childAttempts++;
            throw new Error("Execution context was destroyed.");
          }
          return { result: { value: undefined } };
        }
        return {};
      });

      const discoverFrames = vi.fn(async () => {
        h.setFrames(["main", "child-fresh"]);
      });
      const { keyboard, insertText } = makeKeyboard();

      await replaceSelection(h.frames, h.makeHandle("main"), keyboard, "ok", { discoverFrames });

      expect(childAttempts).toBe(1);
      expect(discoverFrames).toHaveBeenCalledTimes(1);
      expect(insertText).toHaveBeenCalledWith("ok");

      const evalCalls = h.sent.filter((entry) => entry.method === "Runtime.evaluate");
      expect(evalCalls.every((entry) => entry.options?.readOnly === false)).toBe(true);
      expect(evalCalls.some((entry) => entry.frameId === "child-fresh" && isGuardCleanup(entry.params.expression))).toBe(true);
      expect(evalCalls.some((entry) => entry.frameId === "main" && isGuardCleanup(entry.params.expression))).toBe(true);
    });

    it("throws after exhausting the single retry on persistent sibling isGone errors and rethrows non-gone errors immediately", async () => {
      const discoverFrames = vi.fn(async () => {});
      const persistent = makeProtocolHarness(["main", "child"], (frameId, method, params) => {
        if (method === "Runtime.evaluate" && !isGuardCleanup(params.expression) && frameId === "child") {
          throw new Error("Frame with the given id was not found");
        }
        return { result: { value: false } };
      });
      const kb1 = makeKeyboard();

      await expect(replaceSelection(persistent.frames, persistent.makeHandle("main"), kb1.keyboard, "x", { discoverFrames }))
        .rejects.toThrow("Frame with the given id was not found");
      expect(discoverFrames).toHaveBeenCalledTimes(1);
      expect(kb1.insertText).not.toHaveBeenCalled();

      const discoverFrames2 = vi.fn(async () => {});
      const nonGone = makeProtocolHarness(["main", "child-ok", "child-err"], (frameId, method, params) => {
        if (method === "Runtime.evaluate") {
          if (isGuardCleanup(params.expression)) return { result: { value: false } };
          if (frameId === "child-err") throw new CdpProtocolError("Runtime.evaluate", "Protocol failure");
        }
        return { result: { value: undefined } };
      });
      const kb2 = makeKeyboard();

      await expect(replaceSelection(nonGone.frames, nonGone.makeHandle("main"), kb2.keyboard, "x", { discoverFrames: discoverFrames2 }))
        .rejects.toThrow("Runtime.evaluate: Protocol failure");
      expect(discoverFrames2).not.toHaveBeenCalled();
      expect(nonGone.sent.some((entry) => entry.frameId === "child-ok" && isGuardCleanup(entry.params.expression))).toBe(true);
    });

    it("cleans up watched sibling guards when REPLACE returns changed or false", async () => {
      for (const [reply, expectedCode] of [["changed", "stale-ref"], [false, "not-editable"]] as const) {
        const beforeInput = vi.fn();
        const h = makeProtocolHarness(["main", "child"], (_frameId, method, params) => {
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
          if (method === "Runtime.releaseObject") return {};
          if (method === "Runtime.callFunctionOn") return { result: { value: reply } };
          if (method === "Runtime.evaluate" && isGuardCleanup(params.expression)) return { result: { value: false } };
          return { result: { value: undefined } };
        });
        const kb = makeKeyboard();

        await expect(replaceSelection(h.frames, h.makeHandle("main"), kb.keyboard, "hi", { beforeInput }))
          .rejects.toMatchObject({ code: expectedCode });
        expect(beforeInput).toHaveBeenCalledTimes(1);
        expect(kb.insertText).not.toHaveBeenCalled();
        expect(h.sent.some((entry) => entry.frameId === "child" && isGuardCleanup(entry.params.expression))).toBe(true);
        expect(h.sent.some((entry) => entry.frameId === "main" && isGuardCleanup(entry.params.expression))).toBe(false);
      }
    });

    it("wraps unanswered and gone keyboard errors in UnconfirmedInput while preserving other errors", async () => {
      const makeReadyHarness = () => makeProtocolHarness(["main"], (_frameId, method, params) => {
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
        if (method === "Runtime.releaseObject") return {};
        if (method === "Runtime.callFunctionOn") return { result: { value: "ready" } };
        if (method === "Runtime.evaluate" && isGuardCleanup(params.expression)) {
          return { result: { value: false } };
        }
        return {};
      });

      const h1 = makeReadyHarness();
      const kbUnanswered = makeKeyboard({
        insertText: () => {
          throw new DriverError("timeout", "No answer", { unanswered: true });
        },
      });
      await expect(replaceSelection(h1.frames, h1.makeHandle("main"), kbUnanswered.keyboard, "hi")).rejects.toMatchObject({
        name: "DriverError",
        code: "timeout",
        detail: { unanswered: true },
        message: "The browser did not confirm the field edit. Check the page before retrying.",
      });
      expect(h1.sent.some((entry) => entry.method === "Runtime.evaluate" && isGuardCleanup(entry.params.expression))).toBe(true);

      const h2 = makeReadyHarness();
      const kbGone = makeKeyboard({
        press: () => {
          throw new Error("Target closed");
        },
      });
      await expect(replaceSelection(h2.frames, h2.makeHandle("main"), kbGone.keyboard, "")).rejects.toBeInstanceOf(UnconfirmedInput);

      const h3 = makeReadyHarness();
      const kbOther = makeKeyboard({
        insertText: () => {
          throw new DriverError("execution", "Keyboard layout error");
        },
      });
      await expect(replaceSelection(h3.frames, h3.makeHandle("main"), kbOther.keyboard, "hi")).rejects.toMatchObject({
        code: "execution",
        message: "Keyboard layout error",
      });
    });

    it("throws UnconfirmedInput when the target frame guard cleanup fails, but tolerates a vanished sibling guard cleanup", async () => {
      const targetCleanupFails = makeProtocolHarness(["main"], (_frameId, method, params) => {
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
        if (method === "Runtime.releaseObject") return {};
        if (method === "Runtime.callFunctionOn") return { result: { value: "ready" } };
        if (method === "Runtime.evaluate" && isGuardCleanup(params.expression)) {
          throw new Error("Execution context was destroyed");
        }
        return {};
      });
      await expect(replaceSelection(targetCleanupFails.frames, targetCleanupFails.makeHandle("main"), makeKeyboard().keyboard, "hi"))
        .rejects.toBeInstanceOf(UnconfirmedInput);

      const siblingCleanupFails = makeProtocolHarness(["main", "child"], (frameId, method, params) => {
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
        if (method === "Runtime.releaseObject") return {};
        if (method === "Runtime.callFunctionOn") return { result: { value: "ready" } };
        if (method === "Runtime.evaluate" && isGuardCleanup(params.expression)) {
          if (frameId === "child") throw new Error("Frame with the given id was not found");
          return { result: { value: false } };
        }
        return { result: { value: undefined } };
      });
      await expect(replaceSelection(siblingCleanupFails.frames, siblingCleanupFails.makeHandle("main"), makeKeyboard().keyboard, "hi"))
        .resolves.toBeUndefined();
    });

    it("surfaces CDP evaluation exceptions and DOM.resolveNode failures cleanly", async () => {
      const exceptionHarness = makeProtocolHarness(["main"], (_frameId, method) => {
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
        if (method === "Runtime.releaseObject") return {};
        if (method === "Runtime.callFunctionOn") {
          return { result: {}, exceptionDetails: { text: "Uncaught Error: boom" } };
        }
        return {};
      });
      await expect(textEntry(exceptionHarness.frames, exceptionHarness.makeHandle("main"))).rejects.toMatchObject({
        code: "execution",
        message: "Uncaught Error: boom",
      });

      const goneNodeHarness = makeProtocolHarness(["main"], (_frameId, method) => {
        if (method === "DOM.resolveNode") throw new Error("Could not find node with given id");
        return {};
      });
      await expect(replaceSelection(goneNodeHarness.frames, goneNodeHarness.makeHandle("main"), makeKeyboard().keyboard, "x"))
        .rejects.toMatchObject({
          code: "not-found",
          message: "The element is gone.",
        });
    });
  });
});
