// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MentionTextarea } from "./MentionTextarea";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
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
  expect(heightWrites).toEqual(["auto", "32px"]);

  // Clearing to empty shrinks back via auto, while initial empty render does not write "auto"
  heightWrites.length = 0;
  await act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], className: "dock", value: "", onChange: () => {} }));
  });
  expect(heightWrites[0]).toBe("auto");

  const emptyInputRef = createRef<HTMLTextAreaElement>();
  const emptyHeightWrites: string[] = [];
  vi.restoreAllMocks();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockImplementation(() => 32);
  const origStyleGet = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "style")!.get!;
  vi.spyOn(HTMLElement.prototype, "style", "get").mockImplementation(function (this: HTMLElement) {
    const style = origStyleGet.call(this) as CSSStyleDeclaration;
    if (this !== emptyInputRef.current) return style;
    return new Proxy(style, {
      set(target, prop, value) {
        if (prop === "height") emptyHeightWrites.push(String(value));
        return Reflect.set(target, prop, value);
      },
    });
  });
  const emptyRoot = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    emptyRoot.render(createElement(MentionTextarea, { inputRef: emptyInputRef, peers: [], className: "dock", value: "", onChange: () => {} }));
  });
  expect(emptyHeightWrites).not.toContain("auto");
  act(() => emptyRoot.unmount());

  scrollSpy.mockRestore();
  act(() => root.unmount());
});
