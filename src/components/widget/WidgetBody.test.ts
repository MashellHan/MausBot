// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import type { WidgetField, WidgetNode } from "../../../shared/widget";
import { WidgetBody } from "./WidgetBody";
import { WidgetFormProvider, type WidgetForm } from "./WidgetControls";

let seq = 0;
const n = (type: string, props: Record<string, unknown> = {}, children?: WidgetNode[]): WidgetNode => ({
  type,
  id: `n${++seq}`,
  ...(children ? { children } : {}),
  ...props,
});

function makeForm(overrides: Partial<WidgetForm> = {}): WidgetForm {
  return {
    uid: "w1",
    values: {},
    setValue: vi.fn(),
    other: {},
    chooseOther: vi.fn(),
    setOther: vi.fn(),
    locked: false,
    errorId: "w1-error",
    fields: new Map<string, WidgetField>(),
    actions: new Map(),
    press: vi.fn(),
    imagesAllowed: false,
    allowImages: vi.fn(),
    labelled: new Set(),
    compact: false,
    name: "Widget",
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;

function renderBody(rootNode: WidgetNode, options: { headed?: boolean; form?: WidgetForm; dir?: "ltr" | "rtl" } = {}) {
  const form = options.form ?? makeForm();
  const body = createElement(
    WidgetFormProvider,
    { value: form },
    createElement(WidgetBody, { root: rootNode, headed: options.headed ?? false }),
  );
  act(() => {
    root.render(options.dir ? createElement("div", { dir: options.dir, style: { direction: options.dir } }, body) : body);
  });
  return form;
}

const radios = () => Array.from(host.querySelectorAll<HTMLElement>('[role="radio"]'));
const pressKey = (el: HTMLElement, key: string) =>
  act(() => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });

function choiceList(count: number, extra: Record<string, unknown> = {}): WidgetNode {
  const items = Array.from({ length: count }, (_, idx) =>
    n("ListViewItem", { value: `opt-${idx + 1}` }, [n("Text", { value: `Option ${idx + 1}` })]),
  );
  return n("ListView", { name: "choice", ...extra }, items);
}

beforeEach(() => {
  seq = 0;
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("WidgetBody empty roots and Card layout spacing", () => {
  it("returns null for empty non-ListView and empty ListView roots", () => {
    renderBody(n("Card", {}, []));
    expect(host.firstElementChild).toBeNull();

    renderBody(n("ListView", { name: "choice" }, []));
    expect(host.firstElementChild).toBeNull();
  });

  it("computes default and explicit card paddings, roomBetween spacers, and flush Divider margins", () => {
    // Unheaded card starting and ending with Row/Checkbox uses 6px vertical edge padding;
    // Row + Checkbox yields 0 roomBetween, while Checkbox + Text inserts a 12px spacer.
    renderBody(
      n("Card", {}, [
        n("Row", {}, [n("Text", { value: "R1" })]),
        n("Checkbox", { name: "agree", label: "Agree" }),
        n("Text", { value: "Note" }),
        n("Divider", { flush: true }),
        n("Text", { value: "Footer" }),
      ]),
      { headed: false },
    );
    const body = host.firstElementChild as HTMLElement;
    expect(body.style.padding).toBe("6px 16px 16px");
    const spacers = Array.from(body.children).filter(
      (el) => el.getAttribute("aria-hidden") === "true" && (el as HTMLElement).style.height === "12px",
    );
    expect(spacers).toHaveLength(1);
    const divider = host.querySelector<HTMLElement>('[role="separator"]')!;
    expect(divider.style.marginTop).toBe("12px");
    expect(divider.style.marginBottom).toBe("12px");
    expect(divider.style.marginLeft).toBe("-16px");
    expect(divider.style.marginRight).toBe("-16px");

    // Headed card sets top=0, Row+Divider+Row gives Divider room [0, 0], and custom padding overrides defaults.
    renderBody(
      n("Card", {}, [
        n("Row", {}, [n("Text", { value: "Top" })]),
        n("Divider"),
        n("Row", {}, [n("Text", { value: "Bottom" })]),
      ]),
      { headed: true },
    );
    const headedBody = host.firstElementChild as HTMLElement;
    expect(headedBody.style.padding).toBe("0px 16px 6px");
    const rowDivider = host.querySelector<HTMLElement>('[role="separator"]')!;
    expect(rowDivider.style.marginTop).toBe("0px");
    expect(rowDivider.style.marginBottom).toBe("0px");

    renderBody(n("Card", { padding: [4, 8, 10, 12] }, [n("Text", { value: "Custom" })]), { headed: true });
    expect((host.firstElementChild as HTMLElement).style.padding).toBe("4px 8px 10px 12px");
  });
});

describe("WidgetBody ListView limit and Show all expansion", () => {
  it("truncates unnamed ListView by limit and expands all items on Show all click", () => {
    const items = [
      n("ListViewItem", {}, [n("Text", { value: "Row 1" })]),
      n("Text", { value: "Plain 2" }),
      n("ListViewItem", {}, [n("Text", { value: "Row 3" })]),
    ];
    renderBody(n("ListView", { limit: 2 }, items), { headed: false });

    const wrapper = host.firstElementChild as HTMLElement;
    expect(wrapper.className).toContain("pt-2");
    expect(host.querySelectorAll('[role="listitem"]')).toHaveLength(2);
    const showAllBtn = host.querySelector<HTMLButtonElement>("button")!;
    expect(showAllBtn.textContent).toBe(t("widget.showAll", { count: 3 }));

    act(() => {
      showAllBtn.click();
    });
    expect(host.querySelectorAll('[role="listitem"]')).toHaveLength(3);
    expect(host.querySelector("button")).toBeNull();
  });

  it("auto-expands named ListView when chosen value is past limit and omits Show all", () => {
    renderBody(choiceList(4, { limit: 2 }), {
      headed: true,
      form: makeForm({ values: { choice: "opt-2" } }),
    });
    expect((host.firstElementChild as HTMLElement).className).not.toContain("pt-2");
    expect(radios()).toHaveLength(2);
    expect(host.textContent).toContain(t("widget.showAll", { count: 4 }));

    renderBody(choiceList(4, { limit: 2 }), {
      form: makeForm({ values: { choice: "opt-4" } }),
    });
    expect(radios()).toHaveLength(4);
    expect(radios()[3]!.getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).not.toContain(t("widget.showAll", { count: 4 }));
  });
});

describe("WidgetBody ChoiceRows radiogroup navigation, takesOther, and locked mode", () => {
  it("sets accessibility attributes, ignores nested control clicks, and selects row on body click", () => {
    const setValue = vi.fn();
    const fields = new Map<string, WidgetField>([
      ["choice", { name: "choice", label: "Preferred option", type: "ListView", node: n("ListView") }],
    ]);
    const list = n("ListView", { name: "choice", required: true }, [
      n("ListViewItem", { value: "a" }, [n("Text", { value: "First" }), n("Button", { label: "Inspect" })]),
      n("ListViewItem", { value: "b" }, [n("Text", { value: "Second" })]),
    ]);
    renderBody(list, {
      form: makeForm({ values: { choice: "b" }, invalid: "choice", fields, setValue }),
    });

    const group = host.querySelector<HTMLElement>('[role="radiogroup"]')!;
    expect(group.getAttribute("aria-label")).toBe("Preferred option");
    expect(group.getAttribute("aria-required")).toBe("true");
    expect(group.getAttribute("aria-invalid")).toBe("true");
    expect(group.getAttribute("aria-describedby")).toBe("w1-error");
    expect(radios().map((el) => el.tabIndex)).toEqual([-1, 0]);
    expect(radios()[1]!.getAttribute("data-widget-field")).toBe("choice");

    // Clicking an inner button inside a choice row must not choose that row.
    const innerBtn = radios()[0]!.querySelector<HTMLButtonElement>("button")!;
    act(() => {
      innerBtn.click();
    });
    expect(setValue).not.toHaveBeenCalled();

    act(() => {
      radios()[0]!.click();
    });
    expect(setValue).toHaveBeenCalledExactlyOnceWith("choice", "a");
  });

  it("navigates with ArrowDown/ArrowUp/Home/End/Space/Enter and reverses ArrowLeft/ArrowRight in RTL", () => {
    const setValue = vi.fn();
    renderBody(choiceList(3), { form: makeForm({ setValue }), dir: "ltr" });

    act(() => radios()[0]!.focus());
    pressKey(radios()[0]!, " ");
    pressKey(radios()[0]!, "ArrowDown");
    expect(document.activeElement).toBe(radios()[1]);
    pressKey(radios()[1]!, "ArrowRight");
    expect(document.activeElement).toBe(radios()[2]);
    pressKey(radios()[2]!, "ArrowDown");
    expect(document.activeElement).toBe(radios()[0]);
    pressKey(radios()[0]!, "ArrowUp");
    expect(document.activeElement).toBe(radios()[2]);
    pressKey(radios()[2]!, "Home");
    expect(document.activeElement).toBe(radios()[0]);
    pressKey(radios()[0]!, "End");
    expect(document.activeElement).toBe(radios()[2]);
    pressKey(radios()[1]!, "Enter");
    expect(setValue.mock.calls).toEqual([
      ["choice", "opt-1"],
      ["choice", "opt-2"],
      ["choice", "opt-3"],
      ["choice", "opt-1"],
      ["choice", "opt-3"],
      ["choice", "opt-1"],
      ["choice", "opt-3"],
      ["choice", "opt-2"],
    ]);

    // Ignore keydown bubbling from a nested child rather than the radio element itself.
    setValue.mockClear();
    const childText = radios()[0]!.lastElementChild as HTMLElement;
    pressKey(childText, "ArrowDown");
    expect(setValue).not.toHaveBeenCalled();

    // RTL reverses ArrowLeft (next) and ArrowRight (previous).
    renderBody(choiceList(3), { form: makeForm({ setValue }), dir: "rtl" });
    act(() => radios()[0]!.focus());
    pressKey(radios()[0]!, "ArrowLeft");
    expect(document.activeElement).toBe(radios()[1]);
    pressKey(radios()[1]!, "ArrowRight");
    expect(document.activeElement).toBe(radios()[0]);
    expect(setValue.mock.calls).toEqual([
      ["choice", "opt-2"],
      ["choice", "opt-1"],
    ]);
  });

  it("handles takesOther selection via pointer focus vs keyboard navigation", () => {
    const chooseOther = vi.fn();
    renderBody(choiceList(2, { allowOther: true }), {
      form: makeForm({ chooseOther }),
    });
    expect(radios()).toHaveLength(3);
    expect(radios()[2]!.textContent).toBe(t("question.other"));

    // Keyboard End selects Other without stealing focus from the radio item.
    act(() => radios()[0]!.focus());
    pressKey(radios()[0]!, "End");
    expect(chooseOther).toHaveBeenCalledExactlyOnceWith("choice");
    expect(document.activeElement).toBe(radios()[2]);

    // First pointer click sets focusOther=true so newly mounted input receives focus;
    // clicking Other again focuses the mounted input directly via ref.
    const nextForm = makeForm({
      chooseOther: vi.fn((fieldName: string) => {
        renderBody(choiceList(2, { allowOther: true }), {
          form: { ...nextForm, other: { [fieldName]: "" } },
        });
      }),
    });
    renderBody(choiceList(2, { allowOther: true }), { form: nextForm });
    act(() => {
      radios()[2]!.click();
    });
    const otherInput = host.querySelector<HTMLInputElement>('input[data-widget-other="choice"]')!;
    expect(document.activeElement).toBe(otherInput);
    act(() => {
      otherInput.blur();
      radios()[2]!.click();
    });
    expect(document.activeElement).toBe(host.querySelector<HTMLInputElement>('input[data-widget-other="choice"]')!);
  });

  it("blocks pointer and keyboard selection and disables Other input when form.locked is true", () => {
    const setValue = vi.fn();
    const chooseOther = vi.fn();
    renderBody(choiceList(2, { allowOther: true }), {
      form: makeForm({ locked: true, other: { choice: "Locked text" }, setValue, chooseOther }),
    });

    for (const radio of radios()) {
      expect(radio.getAttribute("aria-disabled")).toBe("true");
      expect(radio.tabIndex).toBe(-1);
    }
    act(() => {
      radios()[0]!.click();
      radios()[2]!.click();
    });
    pressKey(radios()[0]!, "ArrowDown");
    pressKey(radios()[0]!, "Enter");
    expect(setValue).not.toHaveBeenCalled();
    expect(chooseOther).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLInputElement>('input[data-widget-other="choice"]')!.disabled).toBe(true);
  });
});
