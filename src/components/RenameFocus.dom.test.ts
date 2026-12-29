// @vitest-environment happy-dom
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RenameTitle } from "./RenameTitle";
import { SidebarThreadRow } from "./SidebarThreadRow";
import { ThreadRenameField } from "./ThreadRenameField";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function typeValue(input: HTMLInputElement, next: string, caret: number) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, next);
  act(() => {
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  input.setSelectionRange(caret, caret);
}

describe("inline rename cursor and focus preservation", () => {
  it("RenameTitle selects all once on enter-edit, preserves mid-string caret across refocus and late value props, and guards double-commit", () => {
    const onCommit = vi.fn();
    const draw = (value: string, editRequest: number) => {
      act(() => {
        root.render(createElement(RenameTitle, { value, onCommit, editRequest }));
      });
    };

    draw("Alpha Bot", 0);
    draw("Alpha Bot", 1);

    const input = host.querySelector<HTMLInputElement>("input")!;
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("Alpha Bot".length);

    // Move caret to middle and edit text.
    typeValue(input, "Alpha Prime Bot", 6);
    expect(input.selectionStart).toBe(6);
    expect(input.selectionEnd).toBe(6);

    // Late external value prop update while editing must not overwrite draft or clobber caret.
    draw("Alpha Synced", 1);
    expect(input.value).toBe("Alpha Prime Bot");
    expect(input.selectionStart).toBe(6);
    expect(input.selectionEnd).toBe(6);

    // Programmatic focus / window refocus must not re-select all text.
    act(() => {
      input.dispatchEvent(new FocusEvent("focus", { bubbles: false }));
    });
    expect(input.selectionStart).toBe(6);
    expect(input.selectionEnd).toBe(6);

    // Enter followed by unmount blur must only commit once.
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      input.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith("Alpha Prime Bot");
  });

  it("ThreadRenameField selects all once on mount and preserves caret across late title props and refocus", () => {
    const onDone = vi.fn();
    const draw = (title: string) => {
      act(() => {
        root.render(createElement(ThreadRenameField, { title, onDone }));
      });
    };

    draw("Release plan");
    const input = host.querySelector<HTMLInputElement>("input")!;
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("Release plan".length);

    typeValue(input, "Release v2 plan", 8);
    expect(input.selectionStart).toBe(8);
    expect(input.selectionEnd).toBe(8);

    // Late title prop change and refocus event keep both draft and mid-string caret intact.
    draw("Server updated title");
    act(() => {
      input.dispatchEvent(new FocusEvent("focus", { bubbles: false }));
    });
    expect(input.value).toBe("Release v2 plan");
    expect(input.selectionStart).toBe(8);
    expect(input.selectionEnd).toBe(8);
  });

  it("SidebarThreadRow selects all once on double-click rename and preserves caret across late task title updates and refocus", () => {
    const onRename = vi.fn();
    const draw = (title: string) => {
      flushSync(() => {
        root.render(createElement(SidebarThreadRow, {
          task: { threadId: "t-caret", title },
          ownerId: "scout",
          current: false,
          onSelect: vi.fn(),
          onRename,
          onDelete: vi.fn(),
          locale: "en",
        }));
      });
    };

    draw("Weekly notes");
    const row = host.querySelector<HTMLButtonElement>("[data-sidebar-thread-row]")!;
    act(() => {
      row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });

    const input = host.querySelector<HTMLInputElement>("input")!;
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("Weekly notes".length);

    typeValue(input, "Weekly team notes", 7);
    expect(input.selectionStart).toBe(7);
    expect(input.selectionEnd).toBe(7);

    // Late prop update and focus event do not wipe mid-string caret.
    draw("Auto-titled thread");
    act(() => {
      input.dispatchEvent(new FocusEvent("focus", { bubbles: false }));
    });
    expect(input.value).toBe("Weekly team notes");
    expect(input.selectionStart).toBe(7);
    expect(input.selectionEnd).toBe(7);
  });
});
