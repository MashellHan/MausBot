// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

vi.mock("@/lib/usage-trace", () => ({
  fetchTrace: vi.fn(() => new Promise(() => {})),
}));

import { TraceDialog } from "./TraceView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("TraceDialog", () => {
  it("uses .ui-scrim, reduced-motion pop-in, logical close margin, and traps/restores focus via useModalDialog", () => {
    const opener = document.createElement("button");
    opener.type = "button";
    opener.textContent = "View trace";
    document.body.append(opener);
    opener.focus();

    const onClose = vi.fn();
    act(() => {
      root.render(createElement(TraceDialog, { id: "trace-1", onClose }));
    });

    const scrim = document.body.querySelector<HTMLElement>(".ui-scrim");
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    const closeBtn = dialog?.querySelector<HTMLButtonElement>("button");
    expect(scrim).not.toBeNull();
    expect(dialog?.className).toContain("motion-reduce:animate-none");
    expect(closeBtn?.className).toContain("-me-1.5");
    expect(closeBtn?.className).not.toContain("-mr-1.5");
    expect(closeBtn?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(document.activeElement).toBe(closeBtn);

    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    closeBtn!.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    closeBtn!.dispatchEvent(escape);
    expect(onClose).toHaveBeenCalledOnce();

    act(() => root.unmount());
    expect(document.activeElement).toBe(opener);
  });
});
