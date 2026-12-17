// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MentionTextarea, revealCaret } from "./MentionTextarea";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("draws its words in the field's own type and padding, so the caret stays at the end of the text", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  document.head.appendChild(document.createElement("style")).textContent =
    ".dock { font-size: 14px; line-height: 20px; padding: 4px 2px } .wide { font-size: 15px; line-height: 24px; padding: 4px }";
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const inputRef = createRef<HTMLTextAreaElement>();
  const show = (className: string) => act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], className, value: "asdasdasdasjashdjas", onChange: () => {} }));
  });
  const mirror = () => document.querySelector<HTMLElement>(".mention-editor-mirror")!.style;
  await show("dock");
  expect([mirror().fontSize, mirror().lineHeight, mirror().paddingLeft]).toEqual(["14px", "20px", "2px"]);
  await show("wide");
  expect([mirror().fontSize, mirror().lineHeight, mirror().paddingLeft], "and follows the field when its classes change").toEqual(["15px", "24px", "4px"]);
  act(() => root.unmount());
});

it("lays its words out in the field's own box, never a rounded copy of its width, and scrolls on the same axis", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(HTMLTextAreaElement.prototype, "clientWidth", { configurable: true, get: () => 591 });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => {
      root.render(createElement(MentionTextarea, { inputRef: createRef<HTMLTextAreaElement>(), peers: [], value: "", onChange: () => {} }));
    });
    const mirror = document.querySelector<HTMLElement>(".mention-editor-mirror")!;
    expect(mirror.style.width).toBe("");
    expect(mirror.classList.contains("overflow-y-auto")).toBe(true);
  } finally {
    act(() => root.unmount());
    delete (HTMLTextAreaElement.prototype as { clientWidth?: number }).clientWidth;
  }
});

it("takes the field's border widths and the text settings a browser resets on a textarea", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  document.head.appendChild(document.createElement("style")).textContent =
    ".framed { border-style: solid; border-width: 1px 2px 3px 4px; text-transform: uppercase; text-align: center }";
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root.render(createElement(MentionTextarea, { inputRef: createRef<HTMLTextAreaElement>(), peers: [], className: "framed", value: "hello", onChange: () => {} }));
  });
  const mirror = document.querySelector<HTMLElement>(".mention-editor-mirror")!.style;
  expect([mirror.borderTopWidth, mirror.borderRightWidth, mirror.borderBottomWidth, mirror.borderLeftWidth]).toEqual(["1px", "2px", "3px", "4px"]);
  expect([mirror.textTransform, mirror.textAlign]).toEqual(["uppercase", "center"]);
  act(() => root.unmount());
});

it("shows and edits the line breaks a textarea keeps, whatever the value it is given", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const inputRef = createRef<HTMLTextAreaElement>();
  await act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], value: "one\r\ntwo\rthree", onChange: () => {} }));
  });
  expect(inputRef.current!.value).toBe("one\ntwo\nthree");
  expect(document.querySelector(".mention-editor-mirror")!.textContent).toBe("one\ntwo\nthree\n");
  act(() => root.unmount());
});

/** A field 8px of padding plus 24px a line, as tall as its `style.height` once set. */
function fakeHeights(lines: () => number) {
  const box = (input: HTMLTextAreaElement) => (input.style.height && input.style.height !== "auto" ? parseFloat(input.style.height) : 32);
  const proto = HTMLTextAreaElement.prototype;
  Object.defineProperty(proto, "clientHeight", { configurable: true, get(this: HTMLTextAreaElement) { return box(this); } });
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get(this: HTMLTextAreaElement) {
    const content = 8 + lines() * 24;
    return this.style.height === "auto" ? content : Math.max(content, box(this));
  } });
  return () => { delete (proto as { clientHeight?: number }).clientHeight; delete (proto as { scrollHeight?: number }).scrollHeight; };
}

function recordHeights(input: HTMLTextAreaElement): string[] {
  const writes: string[] = [];
  const style = input.style;
  const spy = new Proxy(style, {
    get: (target, key) => { const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value; },
    set: (target, key, value) => { if (key === "height") writes.push(value); return Reflect.set(target, key, value, target); },
  });
  Object.defineProperty(input, "style", { configurable: true, get: () => spy });
  return writes;
}

it("types and scrolls without restyling its mirror, and grows without first collapsing to one line", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  document.head.appendChild(document.createElement("style")).textContent = ".field { font-size: 15px; line-height: 24px; padding: 4px 0 }";
  let lines = 1;
  const restore = fakeHeights(() => lines);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const inputRef = createRef<HTMLTextAreaElement>();
  const type = (value: string) => act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], className: "field", value, onChange: () => {} }));
  });
  await type("");
  const input = inputRef.current!;
  const writes = recordHeights(input);
  const styleReads = vi.spyOn(globalThis, "getComputedStyle");

  for (const value of ["h", "he", "hel", "hell", "hello"]) await type(value);
  await act(async () => { input.dispatchEvent(new Event("scroll")); });
  expect(styleReads, "no style read per keystroke or scroll").not.toHaveBeenCalled();

  lines = 3;
  await type("hello\nthere\nfriend");
  lines = 4;
  await type("hello\nthere\nfriend\nagain");
  lines = 3;
  await type("hello\nthere\nfriend");
  await act(async () => {});
  expect(writes, "grows straight to the new height, and measures from auto only when text was removed").toEqual(["80px", "104px", "auto", "80px"]);
  expect(styleReads).not.toHaveBeenCalled();
  act(() => root.unmount());
  restore();
});

it("follows a new font, skin or text size without waiting for a keystroke", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  document.head.appendChild(document.createElement("style")).textContent =
    ".field { font-size: 15px; line-height: 24px } :root[data-font=\"serif\"] .field { font-size: 17px; line-height: 26px }";
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const inputRef = createRef<HTMLTextAreaElement>();
  await act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], className: "field", value: "hello", onChange: () => {} }));
  });
  const mirror = document.querySelector<HTMLElement>(".mention-editor-mirror")!.style;
  expect([mirror.fontSize, mirror.lineHeight]).toEqual(["15px", "24px"]);
  document.documentElement.dataset.font = "serif";
  await act(async () => {});
  expect([mirror.fontSize, mirror.lineHeight]).toEqual(["17px", "26px"]);
  delete document.documentElement.dataset.font;
  act(() => root.unmount());
});

it("avoids collapsing height to auto or rewriting mirror styles when content grows monotonically", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  document.head.appendChild(document.createElement("style")).textContent =
    ".dock { font-size: 16px; line-height: 24px; padding: 4px }";
  let measuredHeight = 32;
  const scrollSpy = vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockImplementation(() => measuredHeight);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const inputRef = createRef<HTMLTextAreaElement>();
  await act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], className: "dock", value: "hi", onChange: () => {} }));
  });
  const textarea = inputRef.current!;
  const mirror = document.querySelector<HTMLElement>(".mention-editor-mirror")!;
  const setPropSpy = vi.spyOn(mirror.style, "setProperty");
  const heightWrites: string[] = [];
  const rawStyle = textarea.style;
  const wrappedStyle = new Proxy(rawStyle, {
    set(target, prop, value) {
      if (prop === "height") heightWrites.push(String(value));
      return Reflect.set(target, prop, value);
    },
  });
  vi.spyOn(HTMLElement.prototype, "style", "get").mockImplementation(function (this: HTMLElement) {
    return this === textarea ? wrappedStyle : Reflect.get(HTMLElement.prototype, "style", this) as CSSStyleDeclaration;
  });

  // Same line height keystroke skips height rewrite and skips redundant TEXT_LAYOUT setProperty calls
  setPropSpy.mockClear();
  heightWrites.length = 0;
  await act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], className: "dock", value: "hello", onChange: () => {} }));
  });
  expect(setPropSpy).not.toHaveBeenCalled();
  expect(heightWrites).toEqual([]);

  // Growing to a new line updates directly without transiently collapsing height to auto
  measuredHeight = 56;
  heightWrites.length = 0;
  await act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], className: "dock", value: "hello\nworld", onChange: () => {} }));
  });
  expect(textarea.style.height).toBe("56px");
  expect(heightWrites).toEqual(["56px"]);

  // Deleting text re-measures downward via auto
  measuredHeight = 32;
  heightWrites.length = 0;
  await act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], className: "dock", value: "hi", onChange: () => {} }));
  });
  expect(textarea.style.height).toBe("32px");
  expect(heightWrites).toEqual(["32px"]);

  scrollSpy.mockRestore();
  act(() => root.unmount());
});

it("scrolls a full field to the caret's line after the app writes a new line itself, as list numbering does", () => {
  document.head.appendChild(document.createElement("style")).textContent = ".field { line-height: 20px; padding: 4px 0 }";
  const input = document.body.appendChild(document.createElement("textarea"));
  input.className = "field";
  input.value = ["1. a", "2. b", "3. c", "4. d", "5. e", "6. f", "7. g", "8. h", "9. i", "10. "].join("\n");
  input.setSelectionRange(input.value.length, input.value.length);
  Object.defineProperty(input, "clientHeight", { configurable: true, value: 120 });
  input.scrollTop = 68;
  // Layout stand-in: the caret marker sits on the tenth line, 4px of padding plus nine lines of 20px down.
  const offsetTop = vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
    return this.tagName === "SPAN" ? 184 : 0;
  });
  revealCaret(input);
  expect(input.scrollTop, "the new tenth line and the bottom padding are in view").toBe(88);
  input.scrollTop = 200;
  revealCaret(input);
  expect(input.scrollTop, "and a caret above the view scrolls back up to it").toBe(180);
  offsetTop.mockRestore();
  expect(document.body.children, "and leaves no measuring element behind").toHaveLength(1);
});
