// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { SettingsDialog } from "./SettingsDialog";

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

describe("SettingsDialog", () => {
  it("renders a .ui-scrim backdrop, traps Tab focus, closes on Escape, and restores focus to the opener", () => {
    const opener = document.createElement("button");
    opener.type = "button";
    opener.textContent = "Open";
    document.body.append(opener);
    opener.focus();

    const onClose = vi.fn();
    act(() => {
      root.render(
        createElement(SettingsDialog, {
          title: "Connect",
          onClose,
          footer: createElement("button", { type: "button" }, "Save"),
          children: createElement("input", { type: "text", "aria-label": "Token" }),
        }),
      );
    });

    const scrim = document.body.querySelector<HTMLElement>(".ui-scrim");
    const dialog = document.body.querySelector<HTMLElement>("[data-settings-dialog]");
    expect(scrim).not.toBeNull();
    expect(dialog?.getAttribute("role")).toBe("dialog");
    expect(dialog?.getAttribute("tabindex")).toBe("-1");

    const input = dialog!.querySelector<HTMLInputElement>("input")!;
    const closeBtn = dialog!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    const saveBtn = [...dialog!.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent === "Save")!;
    expect(document.activeElement).toBe(input);

    saveBtn.focus();
    const wrapForward = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    saveBtn.dispatchEvent(wrapForward);
    expect(wrapForward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    const wrapBackward = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    closeBtn.dispatchEvent(wrapBackward);
    expect(wrapBackward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(saveBtn);

    const composingEscape = new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true });
    input.dispatchEvent(composingEscape);
    expect(composingEscape.defaultPrevented).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    saveBtn.dispatchEvent(escape);
    expect(onClose).toHaveBeenCalledOnce();

    const windowEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(windowEscape);
    expect(onClose).toHaveBeenCalledTimes(2);

    act(() => root.unmount());
    expect(document.activeElement).toBe(opener);
  });
});
