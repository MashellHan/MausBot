// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import type { WidgetActionEntry, WidgetNode } from "../../../shared/widget";
import {
  WIDGET_COMPACT_BELOW,
  WidgetButton,
  WidgetCheckbox,
  WidgetDatePicker,
  WidgetFormProvider,
  WidgetGlyph,
  WidgetInput,
  WidgetRadioGroup,
  WidgetSelect,
  WidgetTextarea,
  widgetActionUrl,
  widgetCanPress,
  widgetFieldId,
  widgetThreadTarget,
  type WidgetForm,
} from "./WidgetControls";

function makeForm(overrides: Partial<WidgetForm> = {}): WidgetForm {
  return {
    uid: "w42",
    values: {},
    setValue: vi.fn(),
    other: {},
    chooseOther: vi.fn(),
    setOther: vi.fn(),
    locked: false,
    errorId: "w42-error",
    fields: new Map(),
    actions: new Map(),
    press: vi.fn(),
    imagesAllowed: false,
    allowImages: vi.fn(),
    labelled: new Set(),
    compact: false,
    name: "Test widget",
    ...overrides,
  };
}

let container: HTMLElement;
let root: Root;

function renderWithForm(form: WidgetForm, child: ReactNode) {
  return act(async () => {
    root.render(createElement(WidgetFormProvider, { value: form }, child));
  });
}

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("WidgetControls pure helpers and security checks", () => {
  it("builds deterministic field IDs and exposes compact threshold", () => {
    expect(WIDGET_COMPACT_BELOW).toBe(400);
    expect(widgetFieldId(makeForm({ uid: "abc" }), "dueDate")).toBe("abc-field-dueDate");
  });

  it("enforces press eligibility for server actions vs client actions", () => {
    const serverAction: WidgetActionEntry = {
      ref: "submit",
      label: "Submit",
      action: { type: "submit_form" },
      kind: "button",
    };
    const clientAction: WidgetActionEntry = {
      ref: "open",
      label: "Open",
      action: { type: "open_url", payload: { url: "https://example.com" } },
      client: true,
      kind: "button",
    };

    expect(widgetCanPress(makeForm(), undefined)).toBe(false);
    expect(widgetCanPress(makeForm({ locked: false }), serverAction)).toBe(true);
    expect(widgetCanPress(makeForm({ locked: true }), serverAction)).toBe(false);
    expect(widgetCanPress(makeForm({ locked: true, pendingRef: undefined }), clientAction)).toBe(true);
    expect(widgetCanPress(makeForm({ locked: false, pendingRef: "submit" }), clientAction)).toBe(false);
  });

  it("accepts only http/https URLs on client actions and rejects dangerous protocols", () => {
    const entry = (client: boolean, payload: unknown): WidgetActionEntry => ({
      ref: "a",
      label: "Open",
      action: { type: "open_url", payload: payload as WidgetActionEntry["action"]["payload"] },
      kind: "button",
      ...(client ? { client: true as const } : {}),
    });

    expect(widgetActionUrl(undefined)).toBeUndefined();
    expect(widgetActionUrl(entry(true, { url: "https://example.com/docs" }))).toBe("https://example.com/docs");
    expect(widgetActionUrl(entry(true, { url: "HTTP://localhost:3000" }))).toBe("HTTP://localhost:3000");
    expect(widgetActionUrl(entry(false, { url: "https://example.com" }))).toBeUndefined();
    expect(widgetActionUrl(entry(true, { url: "javascript:alert(1)" }))).toBeUndefined();
    expect(widgetActionUrl(entry(true, { url: "file:///etc/passwd" }))).toBeUndefined();
    expect(widgetActionUrl(entry(true, { url: "data:text/html,<script>" }))).toBeUndefined();
    expect(widgetActionUrl(entry(true, ["https://example.com"]))).toBeUndefined();
  });

  it("extracts valid bot or group thread targets only for client open_thread actions", () => {
    const botEntry: WidgetActionEntry = {
      ref: "b",
      label: "Open bot thread",
      action: { type: "open_thread", payload: { botId: "bot-1", threadId: "thread_9" } },
      client: true,
      kind: "button",
    };
    const groupEntry: WidgetActionEntry = {
      ref: "g",
      label: "Open room thread",
      action: { type: "open_thread", payload: { groupId: "group-1", threadId: "thread_2" } },
      client: true,
      kind: "button",
    };
    const invalidEntry: WidgetActionEntry = {
      ref: "bad",
      label: "Bad",
      action: { type: "open_thread", payload: { botId: "bot-1", groupId: "group-1", threadId: "t1" } },
      client: true,
      kind: "button",
    };
    const serverEntry: WidgetActionEntry = {
      ref: botEntry.ref,
      label: botEntry.label,
      action: botEntry.action,
      kind: "button",
    };

    expect(widgetThreadTarget(botEntry)).toEqual({ botId: "bot-1", threadId: "thread_9" });
    expect(widgetThreadTarget(groupEntry)).toEqual({ groupId: "group-1", threadId: "thread_2" });
    expect(widgetThreadTarget(invalidEntry)).toBeUndefined();
    expect(widgetThreadTarget(serverEntry)).toBeUndefined();
    expect(widgetThreadTarget(undefined)).toBeUndefined();
  });
});

describe("WidgetGlyph and WidgetButton", () => {
  it("renders status dot for dot/unknown names, outline SVG for known icons, and filled star for star-filled", async () => {
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(WidgetGlyph, { name: "dot", size: 18 }),
          createElement(WidgetGlyph, { name: "not-a-real-icon", size: 14 }),
          createElement(WidgetGlyph, { name: "search", size: 16 }),
          createElement(WidgetGlyph, { name: "star-filled", size: 16 }),
        ),
      );
    });

    const dots = container.querySelectorAll("span.rounded-full.bg-current");
    expect(dots).toHaveLength(2);
    const svgs = [...container.querySelectorAll("svg")];
    expect(svgs).toHaveLength(2);
    expect(svgs[0]?.getAttribute("fill")).toBe("none");
    expect(svgs[1]?.getAttribute("fill")).toBe("currentColor");
  });

  it("handles click with stopPropagation, pending/sent states, URL tooltip, and disabled locking", async () => {
    const press = vi.fn();
    const parentClick = vi.fn();
    const urlAction: WidgetActionEntry = {
      ref: "visit",
      label: "Visit site",
      action: { type: "open_url", payload: { url: "https://docs.example.com" } },
      client: true,
      kind: "button",
    };
    const submitAction: WidgetActionEntry = {
      ref: "save",
      label: "Save changes",
      action: { type: "save" },
      kind: "button",
    };
    const actions = new Map([
      ["visit", urlAction],
      ["save", submitAction],
    ]);

    const form = makeForm({ actions, press, pendingRef: undefined, sentRef: "save" });
    await renderWithForm(
      form,
      createElement(
        "div",
        { onClick: parentClick },
        createElement(WidgetButton, { actionRef: "visit", label: "Docs", look: "primary", iconEnd: "external-link" }),
        createElement(WidgetButton, { actionRef: "save", look: "unknown" }),
      ),
    );

    const visitBtn = container.querySelector<HTMLButtonElement>('button[data-widget-ref="visit"]')!;
    const saveBtn = container.querySelector<HTMLButtonElement>('button[data-widget-ref="save"]')!;
    expect(visitBtn.title).toBe("Docs\nhttps://docs.example.com");
    expect(saveBtn.getAttribute("aria-label")).toBe("Save changes");

    await act(async () => {
      visitBtn.click();
    });
    expect(press).toHaveBeenCalledExactlyOnceWith("visit");
    expect(parentClick).not.toHaveBeenCalled();

    const pendingForm = makeForm({ actions, press, pendingRef: "visit", locked: true });
    await renderWithForm(
      pendingForm,
      createElement(
        "div",
        null,
        createElement(WidgetButton, { actionRef: "visit", label: "Docs", look: "primary" }),
        createElement(WidgetButton, { actionRef: "save", label: "Save", look: "danger" }),
      ),
    );
    const pendingVisit = container.querySelector<HTMLButtonElement>('button[data-widget-ref="visit"]')!;
    const lockedSave = container.querySelector<HTMLButtonElement>('button[data-widget-ref="save"]')!;
    expect(pendingVisit.getAttribute("aria-busy")).toBe("true");
    expect(pendingVisit.disabled).toBe(true);
    expect(lockedSave.disabled).toBe(true);
  });
});

describe("Widget form controls", () => {
  it("drives WidgetSelect with Other input, WidgetDatePicker clear button, WidgetCheckbox, WidgetRadioGroup, WidgetInput, and WidgetTextarea", async () => {
    const setValue = vi.fn();
    const chooseOther = vi.fn();
    const setOther = vi.fn();
    const form = makeForm({
      values: {
        role: "dev",
        due: "2026-12-04",
        agree: true,
        priority: "high",
        title: "Launch",
        notes: "Initial",
      },
      other: { role: "Custom role" },
      invalid: "title",
      setValue,
      chooseOther,
      setOther,
    });

    const selectNode: WidgetNode = {
      type: "Select",
      id: "n1",
      name: "role",
      allowOther: true,
      clearable: true,
      options: [{ label: "Developer", value: "dev" }],
    };
    const dateNode: WidgetNode = {
      type: "DatePicker",
      id: "n2",
      name: "due",
      clearable: true,
      ariaLabel: "Due date",
    };
    const checkboxNode: WidgetNode = {
      type: "Checkbox",
      id: "n3",
      name: "agree",
      label: "Confirm schedule",
    };
    const radioNode: WidgetNode = {
      type: "RadioGroup",
      id: "n4",
      name: "priority",
      direction: "col",
      options: [
        { label: "High", value: "high" },
        { label: "Low", value: "low" },
      ],
    };
    const inputNode: WidgetNode = {
      type: "Input",
      id: "n5",
      name: "title",
      placeholder: "Title",
    };
    const textareaNode: WidgetNode = {
      type: "Textarea",
      id: "n6",
      name: "notes",
      autoResize: true,
      maxRows: 4,
    };

    await renderWithForm(
      form,
      createElement(
        "div",
        null,
        createElement(WidgetSelect, { node: selectNode, bare: false }),
        createElement(WidgetDatePicker, { node: dateNode, bare: false }),
        createElement(WidgetCheckbox, { node: checkboxNode }),
        createElement(WidgetRadioGroup, { node: radioNode }),
        createElement(WidgetInput, { node: inputNode, bare: true }),
        createElement(WidgetTextarea, { node: textareaNode }),
      ),
    );

    const otherInput = container.querySelector<HTMLInputElement>('input[data-widget-other="role"]')!;
    expect(otherInput).not.toBeNull();
    expect(otherInput.value).toBe("Custom role");

    const clearDateBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("widget.clear", { label: "Due date" })}"]`,
    )!;
    await act(async () => {
      clearDateBtn.click();
    });
    expect(setValue).toHaveBeenCalledWith("due", "");

    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(true);
    await act(async () => {
      checkbox.click();
    });
    expect(setValue).toHaveBeenCalledWith("agree", false);

    const lowRadio = container.querySelector<HTMLInputElement>('input[type="radio"][value="low"]')!;
    await act(async () => {
      lowRadio.click();
    });
    expect(setValue).toHaveBeenCalledWith("priority", "low");

    const titleInput = container.querySelector<HTMLInputElement>('input[data-widget-field="title"]')!;
    expect(titleInput.getAttribute("aria-invalid")).toBe("true");
    expect(titleInput.getAttribute("aria-describedby")).toBe("w42-error");

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[data-widget-field="notes"]')!;
    expect(textarea.style.maxHeight).toBe("98px");
  });
});
