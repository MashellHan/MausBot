// @vitest-environment happy-dom
// The Simple model menu in a real DOM, where effects run, focus moves and the menu floats in a portal.
import { createElement } from "react";
import { readFileSync } from "node:fs";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { forgetFavoriteModelsForTest, toggleFavoriteModel } from "@/lib/favorite-models";

const fixture = vi.hoisted(() => ({
  advanced: false,
  owner: true as boolean | null,
  instances: [] as InstanceInfo[],
  bots: [] as Bot[],
  dispatch: vi.fn(),
  refreshModels: vi.fn(() => Promise.resolve()),
  refreshInstances: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  useStore: () => ({
    state: { instances: fixture.instances, bots: fixture.bots, modelVariantSessions: {}, config: {} },
    dispatch: fixture.dispatch,
    refreshInstances: fixture.refreshInstances,
    refreshModels: fixture.refreshModels,
  }),
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: () => {} }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.owner }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));

const { ModelPicker } = await import("./ModelPicker");

type Option = InstanceInfo["models"]["options"][number];
const claude = (options: Option[], authenticated = true): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription",
  snapshot: { state: "available", version: "2.1.300", authenticated },
  models: { default: options[0]!.id, options },
  capabilities: { effortLevels: ["low", "medium", "high"] },
});
const three: Option[] = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
];
const scout = (model = "claude-opus-5-5"): Bot => ({
  id: "scout", threadId: "thread-scout", name: "Scout", title: "", description: "", notifications: true,
  color: "green", unread: false, messages: [], modelSelection: { instanceId: "claude", model },
});
const numbered = (count: number): Option[] => Array.from({ length: count }, (_, index) => ({ id: `model-${index}`, label: `Model ${index}` }));
/** The thread runs `threadModel` on its own; the bot's own model is `botModel`; `others` threads keep their own models too. */
function ownModelThread(threadModel: string, botModel: string, others: Array<[string, string]> = []): Bot {
  const own = (threadId: string, model: string) => ({ threadId, title: threadId, createdAt: 1, modelSelection: { instanceId: "claude", model }, followsBotModel: false });
  fixture.bots = [{ ...scout(botModel), tasks: [own("thread-scout", threadModel), ...others.map(([threadId, model]) => own(threadId, model))] }];
  return scout(threadModel);
}

let host: HTMLDivElement;
let root: Root;
const parentKey = vi.fn();
const render = (bot = scout(), options: { contained?: boolean; showReasoning?: boolean; inlineSettings?: boolean } = {}) => flushSync(() => root.render(createElement("div", { onKeyDown: (event: { key: string }) => parentKey(event.key) },
  createElement(ModelPicker, { bot, threadId: bot.threadId, ...options }))));
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const chip = () => host.querySelector<HTMLButtonElement>('[data-tour="model"]')!;
const menu = () => document.querySelector<HTMLElement>("[data-model-picker-content]");
const focused = () => document.activeElement as HTMLElement | null;
const press = (key: string, target: Element | null = focused(), init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  flushSync(() => target!.dispatchEvent(event));
  return event;
};
const type = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
};
const openWith = async (key: "ArrowDown" | "click") => {
  chip().focus();
  if (key === "click") flushSync(() => chip().click());
  else press(key, chip());
  await settle();
};

beforeEach(() => {
  localStorage.clear();
  forgetFavoriteModelsForTest();
  fixture.advanced = false;
  fixture.owner = true;
  fixture.bots = [];
  fixture.instances = [claude(three)];
  fixture.dispatch.mockReset();
  parentKey.mockReset();
  document.documentElement.dataset.reducedMotion = "true";
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  render();
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

it("requests Claude gateway discovery on Refresh, never on opening the picker", async () => {
  fixture.advanced = true;
  fixture.refreshModels.mockClear();
  fixture.instances = [{
    ...claude(three), access: "custom",
    claudeEndpoint: {
      baseUrl: "https://gateway.example", models: three.map(option => option.id), tokenSaved: true,
      cacheKeepWarm: false, opusModel: "", sonnetModel: "", haikuModel: "", smallFastModel: "",
    },
  }];
  render();
  await openWith("click");
  expect(fixture.refreshModels).not.toHaveBeenCalledWith("claude", true);
  fixture.refreshModels.mockRejectedValueOnce(new Error("Gateway busy"));
  menu()!.querySelector<HTMLButtonElement>("[data-model-refresh]")!.click();
  await settle();
  expect(fixture.refreshModels).toHaveBeenLastCalledWith("claude", true);
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "error", message: "Gateway busy" });
});

describe("choosing a model with the keyboard", () => {
  it("opens from the chip, starts on the current model, moves with the arrows and picks with Enter", async () => {
    fixture.instances = [{ ...claude(three), capabilities: {} }];
    render();
    await openWith("ArrowDown");
    expect(menu()).not.toBeNull();
    expect(host.contains(menu())).toBe(false);
    expect(focused()?.hasAttribute("data-current-model")).toBe(true);
    expect(chip().getAttribute("aria-expanded")).toBe("true");

    press("ArrowDown");
    expect(focused()?.textContent).toBe("Sonnet 5.5");
    press("ArrowDown");
    expect(focused()?.textContent).toBe("Haiku 5.5");
    press("ArrowUp");
    press("Enter");
    await settle();

    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel", selection: expect.objectContaining({ model: "claude-sonnet-5-5" }),
    }));
    expect(menu()).toBeNull();
    expect(focused()).toBe(chip());
  });

  it("closes on Enter right after opening, from the checked row it starts on, changing nothing", async () => {
    render(ownModelThread("claude-sonnet-5-5", "claude-opus-5-5", [["kept", "claude-haiku-5-5"]]));
    await openWith("ArrowDown");
    expect(focused()?.hasAttribute("data-current-model")).toBe(true);
    press("Enter");
    await settle();
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(menu()).toBeNull();
    expect(focused()).toBe(chip());
    expect(document.querySelector("[data-thread-models-notice]")).toBeNull();
  });

  it("keeps a Space inside a name being typed, instead of pressing the row it has reached", async () => {
    render(scout("claude-sonnet-5-5"));
    await openWith("click");
    press("o");
    expect(focused()?.textContent).toBe("Opus 5.5");
    press("p");
    expect(press(" ").defaultPrevented).toBe(true);
    expect(focused()?.textContent).toBe("Opus 5.5");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
  });

  it("wraps around the rows, and jumps to a row by the letters typed", async () => {
    await openWith("click");
    press("ArrowUp");
    expect(focused()?.hasAttribute("data-simple-manage")).toBe(true);
    press("ArrowDown");
    expect(focused()?.hasAttribute("data-current-model")).toBe(true);
    press("h");
    expect(focused()?.textContent).toBe("Haiku 5.5");
    press("End");
    expect(focused()?.hasAttribute("data-simple-manage")).toBe(true);
    press("Home");
    expect(focused()?.hasAttribute("data-current-model")).toBe(true);
  });

  it("moves through the Thinking steps with the arrow keys and applies one only on Enter, staying open", async () => {
    await openWith("click");
    const toggle = document.querySelector<HTMLElement>("[data-simple-thinking-toggle]")!;
    expect(toggle.textContent).toBe("ThinkingAuto");
    expect(document.querySelector("[data-simple-effort]")!.closest("[hidden]")).not.toBeNull();
    flushSync(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector("[data-simple-effort]")!.closest("[hidden]")).toBeNull();
    const low = document.querySelector<HTMLElement>("[data-effort-pill]:not([data-effort-auto])")!;
    low.focus();
    press("ArrowRight");
    expect(focused()?.textContent).toBe("Medium");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    flushSync(() => focused()!.click());
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ selection: expect.objectContaining({ effort: "medium" }) }));
    expect(menu()).not.toBeNull();
  });

  it("clears a search with Escape before closing, keeps every Escape from the panel around it, and returns focus to the chip", async () => {
    fixture.instances = [{ ...claude(numbered(14)), capabilities: {} }];
    render(scout("model-0"));
    await openWith("click");
    const search = document.querySelector<HTMLInputElement>("[data-menu-search]")!;
    expect(focused()).toBe(search);
    expect(press("Enter", search).defaultPrevented).toBe(true);
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
    type(search, "model 1");
    expect(document.querySelectorAll('[data-simple-provider] [data-menu-row]')).toHaveLength(5);
    press("Enter", search);
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ selection: expect.objectContaining({ model: "model-1" }) }));
    await openWith("click");
    type(document.querySelector<HTMLInputElement>("[data-menu-search]")!, "model 1");
    expect(press("Escape").defaultPrevented).toBe(true);
    expect(document.querySelector<HTMLInputElement>("[data-menu-search]")!.value).toBe("");
    expect(menu()).not.toBeNull();
    press("Escape");
    await settle();
    expect(menu()).toBeNull();
    expect(focused()).toBe(chip());
    expect(parentKey).not.toHaveBeenCalledWith("Escape");
  });

  it("Enter in a search skips a blocked model's star and picks only an enabled row", async () => {
    const options = numbered(13).map((option) => option.id === "model-0"
      ? { ...option, label: "Blocked Zebra", orgBlocked: true as const }
      : option.id === "model-1" ? { ...option, label: "Enabled Zebra" } : option);
    toggleFavoriteModel("claude", "model-0");
    fixture.instances = [claude(options)];
    render(scout("model-2"));
    await openWith("click");
    const search = document.querySelector<HTMLInputElement>("[data-menu-search]")!;
    const star = () => [...document.querySelectorAll<HTMLButtonElement>("[data-model-favorite]")]
      .find((button) => button.dataset.favoriteKey === "claude\nmodel-0")!;
    type(search, "Blocked Zebra");
    expect(star().getAttribute("aria-pressed")).toBe("true");
    press("Enter", search);
    await Promise.resolve();
    expect(star().getAttribute("aria-pressed")).toBe("true");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
    type(search, "Zebra");
    press("Enter", search);
    await settle();
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ selection: expect.objectContaining({ model: "model-1" }) }));
  });

  it("closes when Tab leaves its last stop, and hands focus back to the chip", async () => {
    await openWith("click");
    document.querySelector<HTMLElement>("[data-simple-manage]")!.focus();
    expect(press("Tab").defaultPrevented).toBe(true);
    await settle();
    expect(menu()).toBeNull();
    expect(focused()).toBe(chip());
  });

  it("opens the full picker from a provider that needs signing in, and Escape brings the list back on that row", async () => {
    fixture.instances = [claude(three, false)];
    render();
    await openWith("click");
    const signIn = document.querySelector<HTMLElement>("[data-simple-set-up]")!;
    signIn.focus();
    press("ArrowRight");
    await settle();
    expect(document.querySelector("[data-simple-model-menu]")).toBeNull();
    expect(focused()?.hasAttribute("data-model-back")).toBe(true);
    press("Escape");
    await settle();
    expect(document.querySelector("[data-simple-model-menu]")).not.toBeNull();
    expect(focused()?.hasAttribute("data-simple-set-up")).toBe(true);

    flushSync(() => focused()!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
    await settle();
    expect(document.querySelector("[data-model-back]")).not.toBeNull();
    expect(focused()).toBe(menu());
  });
});

describe("the full picker's search and the rows around it", () => {
  it.each([false, null])("limits the reset hint to this thread without confirmed admin access (%s)", async (allowed) => {
    fixture.advanced = true;
    fixture.owner = allowed;
    fixture.instances = [claude(numbered(14))];
    render(ownModelThread("model-1", "model-0"));
    await openWith("click");
    expect(document.querySelector("[data-follow-bot-model]")?.textContent).toContain("Reset the model and effort for this thread.");
  });

  it("goes from the search to its first result and back, and up to the row above it, so Enter picks what was searched", async () => {
    fixture.advanced = true;
    fixture.instances = [claude(numbered(14))];
    render(ownModelThread("model-1", "model-0"));
    await openWith("click");
    const search = document.querySelector<HTMLInputElement>("[data-menu-search]")!;
    expect(focused()).toBe(search);
    type(search, "model 5");
    press("ArrowDown", search);
    expect(focused()?.textContent).toContain("Model 5");
    press("ArrowUp");
    expect(focused()).toBe(search);
    press("ArrowUp", search);
    expect(focused()?.hasAttribute("data-follow-bot-model")).toBe(true);
    expect(focused()?.textContent).toContain("Reset the model and effort for this thread and new threads.");
    press("ArrowDown");
    expect(focused()).toBe(search);
    press("ArrowDown", search);
    press("Enter");
    await settle();
    expect(fixture.dispatch).toHaveBeenLastCalledWith({
      type: "setModel", botId: "scout", threadId: "thread-scout", updateBotDefault: false,
      selection: { instanceId: "claude", model: "model-5" },
    });
  });
});

describe("an OpenCode model typed by hand", () => {
  const typed = "venice/deepseek-v4-1-flash-uncensored";
  const opencode: InstanceInfo = {
    instanceId: "opencode", driverKind: "opencodeGo", displayName: "OpenCode", access: "subscription",
    snapshot: { state: "available", version: "1.19.4", authenticated: true },
    models: { default: "opencode/big-pickle", options: [
      { id: "opencode/big-pickle", label: "Zen · Big Pickle" }, { id: "venice/deepseek-v4-flash", label: "Venice · DeepSeek V4 Flash" },
    ] },
  };
  const onOpenCode = (model: string): Bot => ({ ...scout(), modelSelection: { instanceId: "opencode", model } });
  const typedRows = () => [...document.querySelectorAll<HTMLElement>("[data-menu-row]")].filter((candidate) => candidate.textContent?.includes("typed by hand"));

  it.each([false, true])("is picked from the search box (advanced: %s) and then named as typed by hand", async (advanced) => {
    fixture.advanced = advanced;
    fixture.instances = [opencode];
    render(onOpenCode("opencode/big-pickle"));
    await openWith("click");
    type(document.querySelector<HTMLInputElement>("[data-menu-search]")!, typed);
    const row = [...document.querySelectorAll<HTMLElement>("[data-menu-row]")].find((candidate) => candidate.textContent?.includes("typed by hand"))!;
    flushSync(() => row.click());
    await settle();
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "setModel", selection: { instanceId: "opencode", model: `typed::${typed}` } }));
    render(onOpenCode(`typed::${typed}`));
    expect(chip().textContent).toContain(`${typed} · typed by hand`);
  });

  it.each([false, true])("is never offered under a provider OpenCode lists no model of (advanced: %s)", async (advanced) => {
    fixture.advanced = advanced;
    fixture.instances = [opencode];
    render(onOpenCode("opencode/big-pickle"));
    await openWith("click");
    type(document.querySelector<HTMLInputElement>("[data-menu-search]")!, "chutes/deepseek-ai/DeepSeek-V4.1-Flash-1017");
    expect(typedRows()).toEqual([]);
  });
});

describe("picking a model that has reasoning levels", () => {
  for (const advanced of [false, true]) {
    it(`offers reasoning in the overview's contained ${advanced ? "full" : "Simple"} picker after a model pick`, async () => {
      fixture.advanced = advanced;
      const options = { contained: true, showReasoning: true };
      render(scout(), options);
      await openWith("click");
      press("ArrowDown");
      press("Enter");
      await settle();
      expect(menu()).not.toBeNull();
      render(scout("claude-sonnet-5-5"), options);
      await settle();
      expect(menu()!.querySelector(advanced ? 'select[aria-label="Reasoning effort"]' : "[data-effort-pill]")).not.toBeNull();
    });
  }

  for (const advanced of [false, true]) {
    it(`keeps the ${advanced ? "full" : "Simple"} menu open on the new model so its level can be set next, and Escape still closes it`, async () => {
      fixture.advanced = advanced;
      render();
      await openWith("ArrowDown");
      press("ArrowDown");
      expect(focused()?.textContent).toContain("Sonnet 5.5");
      press("Enter");
      await settle();

      expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
        type: "setModel", selection: expect.objectContaining({ model: "claude-sonnet-5-5" }),
      }));
      expect(menu()).not.toBeNull();
      expect(chip().getAttribute("aria-expanded")).toBe("true");
      expect(menu()!.querySelector(advanced ? 'select[aria-label="Reasoning effort"]' : "[data-effort-pill]")).not.toBeNull();

      // The store applies the pick; the picked row may be redrawn elsewhere, but focus stays in the menu.
      render(scout("claude-sonnet-5-5"));
      await settle();
      expect(menu()).not.toBeNull();
      expect(menu()!.contains(focused())).toBe(true);

      press("Escape");
      await settle();
      expect(menu()).toBeNull();
    });
  }
});

describe("DeepSeek thinking choices before a conversation starts", () => {
  it("offers catalog choices, saves the chosen variant, and restores it after remount without session events", async () => {
    const model = "deepseek-official/deepseek-v4-flash";
    const models = { default: model, options: [{ id: model, label: "DeepSeek V4 Flash",
      variants: ["off", "low", "high", "max"].map(id => ({ id, label: id })) }] };
    fixture.instances = [{ instanceId: "deepseek", driverKind: "deepseekAgent", displayName: "DeepSeek Harness",
      snapshot: { state: "available", authenticated: true }, capabilities: { modelVariants: true }, models }];
    const selected = { ...scout(), modelSelection: { instanceId: "deepseek", model } };
    render(selected);
    await openWith("click");
    const pills = [...document.querySelectorAll<HTMLButtonElement>("[data-variant-pill]")];
    expect(pills.map(pill => pill.textContent)).toEqual(["off", "low", "high", "max"]);
    expect(document.querySelector('[data-effort-auto="true"]')?.textContent).toBe("Use session setting");
    flushSync(() => pills.find(pill => pill.dataset.variantPill === "low")!.click());
    const saved = fixture.dispatch.mock.lastCall![0];
    expect(saved).toMatchObject({ type: "setModel", botId: selected.id, threadId: selected.threadId,
      selection: { instanceId: "deepseek", model, variant: "low" } });
    flushSync(() => root.unmount());
    root = createRoot(host);
    render({ ...selected, modelSelection: saved.selection });
    await openWith("click");
    const restored = [...document.querySelectorAll<HTMLButtonElement>("[data-variant-pill]")]
      .find(pill => pill.getAttribute("aria-pressed") === "true")!;
    expect(restored.dataset.variantPill).toBe("low");
    // Roving focus moves across variant pills with ArrowRight and returns to the active pill after picking.
    restored.focus();
    press("ArrowRight");
    expect(focused()?.getAttribute("data-variant-pill")).toBe("high");
  });
});

describe("clearing a search after a pick that keeps the menu open", () => {
  it("keeps focus in the Simple menu when Escape removes the picked row, so the next Escape still closes it", async () => {
    fixture.instances = [claude(numbered(14))];
    render(scout("model-0"));
    await openWith("click");
    const search = document.querySelector<HTMLInputElement>("[data-menu-search]")!;
    type(search, "model 13");
    press("ArrowDown", search);
    expect(focused()?.textContent).toContain("Model 13");
    press("Enter");
    await settle();
    render(scout("model-13"));
    await settle();
    expect(menu()!.contains(focused())).toBe(true);

    press("Escape");
    await settle();
    expect(document.querySelector<HTMLInputElement>("[data-menu-search]")!.value).toBe("");
    expect(menu()).not.toBeNull();
    expect(menu()!.contains(focused())).toBe(true);

    press("Escape");
    await settle();
    expect(menu()).toBeNull();
  });
});

describe("the floating menu and the pointer", () => {
  it("stays open for a click inside its portal and closes for one outside, without taking focus", async () => {
    await openWith("click");
    const row = document.querySelector<HTMLElement>("[data-simple-provider] [data-menu-row]")!;
    flushSync(() => row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(menu()).not.toBeNull();
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    flushSync(() => outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    await settle();
    expect(menu()).toBeNull();
    expect(focused()).toBe(outside);
    outside.remove();
  });

  it("follows its chip to where it settles once the panel around it finishes sliding in", async () => {
    let right = 980;
    vi.spyOn(chip(), "getBoundingClientRect").mockImplementation(() =>
      ({ left: right - 80, right, top: 40, bottom: 72, width: 80, height: 32, x: right - 80, y: 40, toJSON: () => ({}) }) as DOMRect);
    await openWith("click");
    expect(menu()!.style.left).toBe(`${980 - 324}px`);
    right = 952;
    flushSync(() => chip().parentElement!.dispatchEvent(new Event("animationend", { bubbles: true })));
    expect(menu()!.style.left).toBe(`${952 - 324}px`);
    right = 900;
    flushSync(() => menu()!.dispatchEvent(new Event("animationend", { bubbles: true })));
    expect(menu()!.style.left).toBe(`${952 - 324}px`);
  });

  it("moves the keyboard highlight to the row under the mouse once the keyboard is in the list", async () => {
    await openWith("click");
    const rows = [...document.querySelectorAll<HTMLElement>("[data-simple-provider] [data-menu-row]")];
    flushSync(() => rows[1]!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" })));
    expect(focused()).toBe(rows[1]);
  });
});

describe("the full picker's frame", () => {
  it("keeps the same height when the rail switches to a provider with fewer models", async () => {
    fixture.advanced = true;
    const manyOptions = numbered(20);
    const fewOptions = numbered(2);
    const provider = (instanceId: string, displayName: string, options: Option[]): InstanceInfo => ({
      instanceId, driverKind: "openaiChat", displayName, access: "custom",
      snapshot: { state: "available", authenticated: true },
      models: { default: options[0]!.id, options },
    });
    fixture.instances = [provider("many", "Many", manyOptions), provider("few", "Few", fewOptions)];
    render({ ...scout(manyOptions[0]!.id), modelSelection: { instanceId: "many", model: manyOptions[0]!.id } });
    await openWith("click");
    const height = menu()!.style.height;
    expect(height).toMatch(/^\d+(\.\d+)?px$/);
    const few = document.querySelector<HTMLButtonElement>('button[aria-label="Few"]')!;
    flushSync(() => few.click());
    expect(menu()!.textContent).toContain("Few");
    expect(menu()!.style.height).toBe(height);
  });
});

describe("a model the organization turned off", () => {
  const blockedThree: Option[] = three.map((option) => option.id === "claude-sonnet-5-5" ? { ...option, orgBlocked: true } : option);
  const row = () => document.querySelector<HTMLButtonElement>("[data-org-blocked]")!;

  for (const advanced of [false, true]) {
    const name = advanced ? "the full picker" : "the Simple menu";
    it(`${name} keeps it visible, disabled, with the reason, and it cannot be picked`, async () => {
      fixture.advanced = advanced;
      fixture.instances = [claude(blockedThree)];
      render();
      await openWith("click");
      expect(row().disabled).toBe(true);
      expect(row().textContent).toContain("Sonnet 5.5");
      expect(row().textContent).toContain("Turned off by your organization");
      const starred = () => [...document.querySelectorAll<HTMLButtonElement>("[data-model-favorite]")]
        .find((star) => star.dataset.favoriteKey === "claude\nclaude-sonnet-5-5")!;
      expect(starred().getAttribute("aria-pressed")).toBe("false");
      flushSync(() => starred().click());
      expect(starred().getAttribute("aria-pressed")).toBe("true");
      expect(document.querySelector("[data-model-favorites]")).toBeNull();
      flushSync(() => row().click());
      await settle();
      expect(fixture.dispatch).not.toHaveBeenCalled();
      expect(menu()).not.toBeNull();
    });

    it(`${name}: the arrows go past the row and land on its star`, async () => {
      fixture.advanced = advanced;
      fixture.instances = [claude(blockedThree)];
      render();
      await openWith("ArrowDown");
      press("ArrowDown");
      expect(focused()?.hasAttribute("data-org-blocked")).toBe(false);
      expect(focused()?.matches("[data-model-favorite]")).toBe(true);
      expect(focused()?.getAttribute("aria-label")).toContain("Sonnet 5.5");
      press("ArrowDown");
      expect(focused()?.textContent).toContain("Haiku 5.5");
    });
  }

  it("the Simple menu unstars a blocked model from the keyboard without picking it", async () => {
    fixture.instances = [claude(blockedThree)];
    render();
    await openWith("ArrowDown");
    const star = () => [...document.querySelectorAll<HTMLButtonElement>("[data-model-favorite]")]
      .find((button) => button.dataset.favoriteKey === "claude\nclaude-sonnet-5-5")!;
    flushSync(() => star().click());
    await Promise.resolve();
    document.querySelector<HTMLElement>("[data-current-model]")!.focus();
    press("ArrowDown");
    expect(focused()).toBe(star());
    expect(star().getAttribute("aria-pressed")).toBe("true");
    press("Enter");
    await Promise.resolve();
    expect(star().getAttribute("aria-pressed")).toBe("false");
    press(" ");
    await Promise.resolve();
    expect(star().getAttribute("aria-pressed")).toBe("true");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(row().disabled).toBe(true);
    expect(menu()).not.toBeNull();
  });

  it("a selection the organization turned off shows on the chip and the current row", async () => {
    fixture.instances = [claude(blockedThree)];
    render(scout("claude-sonnet-5-5"));
    expect(chip().querySelector("[data-model-attention]")).not.toBeNull();
    expect(chip().title).toContain("Turned off by your organization");
    await openWith("click");
    expect(document.querySelector("[data-current-model]")?.textContent).toContain("Turned off by your organization");
  });

  it("the current row of a blocked model has nothing to set up: tapping it just closes the menu", async () => {
    fixture.instances = [claude(blockedThree)];
    render(scout("claude-sonnet-5-5"));
    await openWith("click");
    flushSync(() => document.querySelector<HTMLButtonElement>("[data-current-model]")!.click());
    await settle();
    expect(menu()).toBeNull();
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("the full picker opens on a row it can focus when the selection is the blocked one", async () => {
    fixture.advanced = true;
    fixture.instances = [claude(blockedThree)];
    render(scout("claude-sonnet-5-5"));
    await openWith("ArrowDown");
    expect(focused()?.hasAttribute("data-menu-row")).toBe(true);
    expect((focused() as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("while the bot is working", () => {
  it("opens to the reasoning level only, saves a pick for the next message, and keeps the model locked", async () => {
    fixture.instances[0]!.capabilities!.configurableContextWindow = true;
    const busy = { ...scout(), busy: true };
    fixture.bots = [busy];
    render(busy);
    expect(chip().disabled).toBe(false);
    await openWith("click");
    const panel = menu()!.querySelector<HTMLElement>("[data-model-busy]")!;
    expect(panel.textContent).toContain("Reasoning level applies from the next message");
    expect(panel.textContent).toContain("Stop this thread's turn before changing its model");
    expect(menu()!.querySelector("[data-simple-models]")).toBeNull();
    expect(menu()!.querySelector("[data-model-context-window]")).toBeNull();
    for (const option of three) expect(menu()!.textContent).not.toContain(option.label);
    const effort = panel.querySelector<HTMLSelectElement>("select")!;
    effort.value = "high";
    flushSync(() => effort.dispatchEvent(new Event("change", { bubbles: true })));
    expect(fixture.dispatch).toHaveBeenLastCalledWith({
      type: "setModel", botId: "scout", threadId: "thread-scout",
      selection: { instanceId: "claude", model: "claude-opus-5-5", effort: "high" },
    });
  });

  it("keeps a reasoning pick on a thread with its own model to that thread, so the bot's model is not overwritten", async () => {
    const busy = { ...ownModelThread("claude-sonnet-5-5", "claude-opus-5-5"), busy: true };
    fixture.bots = fixture.bots.map((bot) => ({ ...bot, busy: true }));
    render(busy);
    await openWith("click");
    const panel = menu()!.querySelector<HTMLElement>("[data-model-busy]")!;
    const effort = panel.querySelector<HTMLSelectElement>("select")!;
    effort.value = "high";
    flushSync(() => effort.dispatchEvent(new Event("change", { bubbles: true })));
    const sent = fixture.dispatch.mock.lastCall![0];
    expect(sent).toMatchObject({ type: "setModel", botId: "scout", threadId: "thread-scout",
      selection: { instanceId: "claude", model: "claude-sonnet-5-5", effort: "high" } });
    expect(sent.updateBotDefault).toBeUndefined();
  });

  it("stays locked when the engine has no reasoning level to change", () => {
    fixture.instances = [{ ...claude(three), capabilities: {} }];
    const busy = { ...scout(), busy: true };
    fixture.bots = [busy];
    render(busy);
    expect(chip().disabled).toBe(true);
  });
});

describe("the header pill beside an open side panel", () => {
  const renderFolded = (folded: boolean) => flushSync(() => root.render(createElement(ModelPicker, { bot: scout(), threadId: "thread-scout", folded })));
  const pill = () => host.querySelector<HTMLButtonElement>("[data-model-pill]")!;

  it("folds to a 32px mark button, names the model and reasoning, stays focusable, and opens the same menu", async () => {
    renderFolded(true);
    expect(pill().hasAttribute("data-folded")).toBe(true);
    expect(pill().className).toContain("h-8");
    expect(pill().className).toContain("min-w-8");
    expect(pill().getAttribute("aria-label")).toContain("Claude Opus 5.5");
    expect(pill().getAttribute("aria-label")).toBe(pill().title.split("\n")[0]);
    pill().focus();
    expect(document.activeElement).toBe(pill());
    await openWith("click");
    expect(menu()).not.toBeNull();
    expect(chip().getAttribute("aria-expanded")).toBe("true");
    flushSync(() => { menu()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await settle();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(pill());
  });

  it("opens back out to the full pill, named by its words again, when the panel closes", () => {
    renderFolded(true);
    renderFolded(false);
    expect(pill().hasAttribute("data-folded")).toBe(false);
    expect(pill().hasAttribute("aria-label")).toBe(false);
    expect(pill().textContent).toContain("Claude Opus 5.5");
  });

  it("never folds a contained or small picker", () => {
    flushSync(() => root.render(createElement(ModelPicker, { bot: scout(), threadId: "thread-scout", contained: true, folded: true })));
    expect(host.querySelector("[data-model-pill]")).toBeNull();
    expect(chip().hasAttribute("aria-label")).toBe(false);

    flushSync(() => root.render(createElement(ModelPicker, { bot: scout(), threadId: "thread-scout", size: "sm", folded: true })));
    expect(host.querySelector("[data-model-pill]")).toBeNull();
    expect(chip().hasAttribute("aria-label")).toBe(false);
  });

  it("disables pill transitions under prefers-reduced-motion and data-reduced-motion", () => {
    const css = readFileSync("src/styles.css", "utf8").replace(/\r\n/g, "\n");
    expect(css).toContain("@media (prefers-reduced-motion: reduce) {\n  [data-model-pill], [data-model-pill] * { transition: none !important; }\n}");
    expect(css).toContain(':root[data-reduced-motion="true"] [data-model-pill],\n:root[data-reduced-motion="true"] [data-model-pill] * { transition: none !important; }');
  });
});

describe("requested context window", () => {
  const setup = () => {
    fixture.instances = [{ ...claude([{ id: "fixture-model", label: "Fixture model" }]), instanceId: "codex", driverKind: "codex",
      capabilities: { effortLevels: ["low", "high"], configurableContextWindow: true } }];
    return { ...scout(), modelSelection: { instanceId: "codex", model: "fixture-model", effort: "high" as const, contextWindowTokens: 256_000 } };
  };
  const section = () => menu()!.querySelector<HTMLElement>("[data-model-context-window]")!;
  const openContext = () => flushSync(() => section().querySelector<HTMLButtonElement>("button")!.click());
  const chooseWindow = (value: string) => flushSync(() => {
    const select = section().querySelector<HTMLSelectElement>("select")!;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });

  for (const advanced of [false, true]) it(`saves and resets the requested window without changing reasoning in ${advanced ? "full" : "simple"} mode`, async () => {
    fixture.advanced = advanced;
    const bot = setup();
    render(bot, { contained: true, showReasoning: true });
    await openWith("click");
    expect(section().querySelector("select")).toBeNull();
    expect(section().textContent).toContain("256,000");
    openContext();
    chooseWindow("1000000");
    const next = { ...bot.modelSelection, contextWindowTokens: 1_000_000 };
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "setModel", botId: bot.id, threadId: bot.threadId, updateBotDefault: false, selection: next });
    render({ ...bot, modelSelection: next }, { contained: true, showReasoning: true });
    chooseWindow("auto");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "setModel", botId: bot.id, threadId: bot.threadId, updateBotDefault: false,
      selection: { instanceId: "codex", model: "fixture-model", effort: "high" } });
  });

  it("keeps a guest change on their own thread", async () => {
    fixture.owner = false;
    const bot = setup();
    render(bot);
    await openWith("click");
    openContext();
    chooseWindow("128000");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: bot.threadId, updateBotDefault: false,
      selection: { ...bot.modelSelection, contextWindowTokens: 128_000 } }));
  });

  it.each(["bot", "thread"])("preserves a saved nonpreset window and follows the selected %s", async (target) => {
    const initial = setup();
    const bot = { ...initial, modelSelection: { ...initial.modelSelection, contextWindowTokens: 196_608 } };
    render(bot);
    await openWith("click");
    openContext();
    expect(section().querySelector<HTMLSelectElement>("select")!.value).toBe("196608");
    expect(section().querySelector<HTMLSelectElement>("select")!.selectedOptions[0]!.textContent).toBe("196,608");
    render({ ...bot, modelSelection: { ...bot.modelSelection, contextWindowTokens: 200_000 },
      ...(target === "bot" ? { id: "other-bot" } : { threadId: "other-thread" }) });
    expect(section().querySelector("select")).toBeNull();
    openContext();
    expect(section().querySelector<HTMLSelectElement>("select")!.value).toBe("200000");
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("uses the existing provider-switch confirmation before changing a Bot default across permission mappings", async () => {
    const bot = setup();
    fixture.instances.push(claude(three));
    fixture.bots = [{ ...scout(), approvalMode: "edits", tasks: [{ threadId: bot.threadId, title: "Synthetic task", createdAt: 1,
      modelSelection: bot.modelSelection, approvalMode: "full", followsBotModel: false }] }];
    flushSync(() => root.render(createElement(ModelPicker, { bot })));
    await openWith("click");
    openContext();
    chooseWindow("1000000");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain("Switch model with Ask permissions?");
    flushSync(() => [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Switch with Ask")!.click());
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "setModel", botId: bot.id, threadId: bot.threadId, updateBotDefault: true,
      selection: { ...bot.modelSelection, contextWindowTokens: 1_000_000 }, resetApprovalToAsk: true });
  });

  it("offers only known windows and does not invent support for another engine", async () => {
    const bot = setup();
    render(bot);
    await openWith("click");
    openContext();
    expect(section().querySelector("input")).toBeNull();
    for (const value of ["4096", "1000001", "12.5", "1e6"]) {
      chooseWindow(value);
      expect(fixture.dispatch).not.toHaveBeenCalled();
    }
    fixture.instances[0]!.capabilities!.configurableContextWindow = false;
    render(bot);
    expect(menu()!.querySelector("[data-model-context-window]")).toBeNull();
  });
});

describe("inline overview model settings", () => {
  const options = { contained: true, showReasoning: true, inlineSettings: true };
  const select = (name: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`)!;
  const provider = (instanceId: string, routeId = "unknown") => JSON.stringify([instanceId, routeId]);
  const choose = (control: HTMLSelectElement, value: string) => flushSync(() => {
    control.value = value;
    control.dispatchEvent(new Event("change", { bubbles: true }));
  });

  it("shows native model, effort and context controls together and saves each without a settings popup", async () => {
    fixture.instances[0]!.capabilities!.configurableContextWindow = true;
    let bot = { ...scout(), modelSelection: { ...scout().modelSelection, effort: "high" as const, contextWindowTokens: 256_000 } };
    render(bot, options);
    await settle();
    expect(menu()).toBeNull();
    expect(chip()).toBeNull();
    expect(select("Provider").value).toBe(provider("claude"));
    expect(select("Agent type").value).toBe("claudeAgent");
    expect(select("Agent type").selectedOptions[0]!.textContent).toBe("Claude");
    expect(host.querySelector('[data-current-model-settings]')).toBeNull();
    expect(select("Choose model").selectedOptions[0]!.textContent).toBe("Claude Opus 5.5");
    expect(select("Reasoning effort").value).toBe("high");
    expect(select("Context window").value).toBe("256000");
    expect(host.querySelector('[data-model-context-window] input')).toBeNull();

    choose(select("Choose model"), JSON.stringify(["claude", "claude-sonnet-5-5"]));
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "setModel", botId: bot.id, threadId: bot.threadId, updateBotDefault: false,
      selection: { instanceId: "claude", model: "claude-sonnet-5-5", effort: "high" } });
    bot = { ...bot, modelSelection: { ...bot.modelSelection, model: "claude-sonnet-5-5" } };
    render(bot, options);
    choose(select("Reasoning effort"), "low");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ selection: { ...bot.modelSelection, effort: "low" } }));

    choose(select("Context window"), "128000");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "setModel", botId: bot.id, threadId: bot.threadId, updateBotDefault: false,
      selection: { ...bot.modelSelection, contextWindowTokens: 128_000 } });
    choose(select("Context window"), "auto");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ selection: { instanceId: "claude", model: "claude-sonnet-5-5", effort: "high" } }));
    expect(menu()).toBeNull();
  });

  it("previews a provider and its execution driver before committing its model", async () => {
    fixture.instances.push({ ...claude([{ id: "gpt-5.6", label: "GPT-5.6" }]),
      instanceId: "codex", driverKind: "codex", displayName: "Work account" });
    fixture.instances.push({ ...claude([{ id: "proxy-model", label: "Proxy model" }]),
      instanceId: "proxy", driverKind: "openai-compat", displayName: "Custom connection" });
    fixture.instances.push({ ...claude([{ id: "future-model", label: "Future model" }]),
      instanceId: "future", driverKind: "__proto__", displayName: "Not an agent type" });
    render(scout(), options);
    await settle();
    choose(select("Provider"), provider("codex"));
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(select("Agent type").value).toBe("codex");
    expect(select("Agent type").selectedOptions[0]!.textContent).toBe("Codex");
    expect(host.querySelector('[data-current-model-settings]')?.textContent).toContain("Current model settings · Claude Opus 5.5");
    expect(select("Choose model").selectedOptions[0]!.textContent).toBe("Choose model");
    expect([...select("Choose model").options].map((option) => option.textContent)).not.toContain("Claude Opus 5.5");
    choose(select("Provider"), provider("proxy"));
    expect(select("Agent type").selectedOptions[0]!.textContent).toBe("OpenAI-compatible");
    choose(select("Provider"), provider("future"));
    expect(select("Agent type").selectedOptions[0]!.textContent).toBe("Unknown agent type");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    render({ ...scout(), id: "another-bot" }, options);
    await settle();
    expect(select("Provider").value).toBe(provider("claude"));
    expect(host.querySelector('[data-current-model-settings]')).toBeNull();
    choose(select("Provider"), provider("codex"));
    choose(select("Choose model"), JSON.stringify(["codex", "gpt-5.6"]));
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "setModel",
      selection: { instanceId: "codex", model: "gpt-5.6" } }));
  });

  it("routes a model through a supported type and limits thinking to its declared options", async () => {
    const route = { id: "local:raven", connectionGroup: "loopback:0123456789abcdef", label: "Raven (Local)", provenance: "local" as const };
    const gpt = { id: "raven::gpt-6.1-sol", label: "GPT 6.1 Sol", custom: true, providerRoute: route, effortLevels: ["high", "xhigh"] as const };
    const unsupported = { id: "raven::gemini-4-carbon", label: "Gemini Carbon", custom: true, providerRoute: route, protocolUnsupported: true as const };
    const carbon = { id: "raven/gemini-4-carbon", label: "Gemini Carbon", custom: true, providerRoute: route, effortLevels: ["high"] as const };
    const flash = { id: "raven/gemini-flash", label: "Gemini Flash", custom: true, providerRoute: route, effortLevels: [] };
    fixture.instances = [
      { ...claude([gpt, unsupported]), instanceId: "codex", driverKind: "codex", displayName: "Codex" },
      { ...claude([carbon, flash]), instanceId: "pi", driverKind: "piAgent", displayName: "pi" },
    ];
    const bot: Bot = { ...scout(), modelSelection: { instanceId: "codex", model: gpt.id, effort: "xhigh" } };
    render(bot, options);
    await settle();
    expect([...select("Provider").options].map((option) => option.textContent)).toEqual(["Raven (Local)"]);
    expect([...select("Agent type").options].map((option) => option.value)).toEqual(["codex", "piAgent"]);
    expect([...select("Choose model").options].find((option) => option.value.includes(unsupported.id))?.disabled).toBe(true);
    expect([...select("Reasoning effort").options].map((option) => option.value)).toEqual(["", "high", "xhigh"]);
    choose(select("Agent type"), "piAgent");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(select("Reasoning effort").closest("fieldset")?.disabled).toBe(true);
    expect([...select("Choose model").options].map((option) => option.textContent)).toEqual(["Choose model", "Gemini Carbon", "Gemini Flash"]);
    choose(select("Choose model"), JSON.stringify(["pi", carbon.id]));
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "setModel",
      selection: { instanceId: "pi", model: carbon.id } }));
    render({ ...bot, modelSelection: { instanceId: "pi", model: carbon.id, effort: "high" } }, options);
    await settle();
    expect(select("Agent type").value).toBe("piAgent");
    expect([...select("Reasoning effort").options].map((option) => option.value)).toEqual(["", "high"]);
    choose(select("Choose model"), JSON.stringify(["pi", flash.id]));
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "setModel",
      selection: { instanceId: "pi", model: flash.id } }));
    render({ ...bot, modelSelection: { instanceId: "pi", model: flash.id } }, options);
    expect(select("Reasoning effort")).toBeNull();
  });

  it("keeps Codex reasoning available on a configured route when its catalog omits effort levels", async () => {
    const model = "raven::gpt-6.2-sol";
    const option: Option = { id: model, label: "GPT 6.2 Sol", custom: true,
      providerRoute: { id: "configured:fixture", label: "Raven", provenance: "configured" } };
    const instance: InstanceInfo = { ...claude([option]), instanceId: "codex", driverKind: "codex", displayName: "Codex" };
    fixture.instances = [instance];
    const bot: Bot = { ...scout(), modelSelection: { instanceId: "codex", model, effort: "high" } };
    render(bot, options);
    await settle();
    expect([...select("Reasoning effort").options].map(({ value }) => value)).toEqual(["", "low", "medium", "high"]);
    expect(select("Reasoning effort").value).toBe("high");
    choose(select("Reasoning effort"), "medium");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "setModel",
      selection: { instanceId: "codex", model, effort: "medium" } }));
    render({ ...bot, modelSelection: { ...bot.modelSelection, effort: "none" } }, options);
    await settle();
    expect(select("Reasoning effort").selectedOptions[0]).toMatchObject({ value: "none", disabled: true, textContent: "None (unavailable)" });
    fixture.instances = [{ ...instance, models: { default: model, options: [{ ...option, effortLevels: [] }] } }];
    fixture.dispatch.mockClear();
    render(bot, options);
    await settle();
    expect(select("Reasoning effort")).toBeNull();
    expect(document.querySelector('[data-effort-readonly]')?.textContent).toBe("High");
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("skips refreshing instances in remote PWA mode", async () => {
    const { setActivePwaAuth } = await import("@/lib/pwa-transport");
    setActivePwaAuth({
      ownerKey: "https://relay.mxhan.com::env::s1",
      relayUrl: "https://relay.mxhan.com",
      token: "omb_sess_1",
      deviceId: "d1",
      environmentId: "env",
      sessionId: "s1",
      serverName: "Mac",
      scopes: ["client"],
      pairedAt: 1,
    });
    try {
      fixture.refreshInstances.mockClear();
      await openWith("click");
      expect(fixture.refreshInstances).not.toHaveBeenCalled();
    } finally {
      setActivePwaAuth(null);
    }
  });

  it("keeps the saved OpenCode provider and model selected when reasoning uses a native variant", async () => {
    const option: Option = { id: "provider/model", label: "Provider model",
      providerRoute: { id: "configured:route", label: "Example", provenance: "configured" },
      variants: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] };
    fixture.instances = [{ ...claude([option]), instanceId: "opencode", driverKind: "opencodeGo", displayName: "OpenCode",
      capabilities: { modelVariants: true } }];
    const bot: Bot = { ...scout(), modelSelection: { instanceId: "opencode", model: option.id, variant: "high" } };
    render(bot, options);
    await settle();
    expect(select("Provider").value).toBe(provider("opencode", "configured:route"));
    expect(select("Choose model").disabled).toBe(false);
    expect(select("Choose model").selectedOptions[0]!.textContent).toBe("Provider model");
    choose(select("Choose model"), JSON.stringify(["opencode", option.id]));
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ selection: bot.modelSelection }));
  });

  it("keeps equally named connections and local routes separate by exact instance and route", async () => {
    const sharedRoute = { id: "native:openai", label: "OpenAI", provenance: "native" as const };
    fixture.instances = [
      claude([{ id: "claude-opus-5-5", label: "Opus", providerRoute: { id: "unknown", provenance: "unknown" } }]),
      { ...claude([{ id: "same", label: "Model A", providerRoute: sharedRoute },
        { id: "local", label: "Local model", providerRoute: { id: "local:omlx", provenance: "local" } }]),
        instanceId: "connection-a", driverKind: "codex", displayName: "Same account" },
      { ...claude([{ id: "same", label: "Model B", providerRoute: sharedRoute }]),
        instanceId: "connection-b", driverKind: "codex", displayName: "Same account" },
    ];
    render(scout(), options);
    await settle();
    const providers = select("Provider");
    expect([...providers.options].map((option) => option.value)).toEqual([
      provider("claude"), provider("connection-a", "native:openai"),
      provider("connection-a", "local:omlx"), provider("connection-b", "native:openai"),
    ]);
    expect([...providers.options].map((option) => option.textContent)).toEqual([
      "Unknown connection", "OpenAI · Same account · 1", "Local connection", "OpenAI · Same account · 2",
    ]);
    expect([...providers.options].map((option) => option.textContent).join(" ")).not.toMatch(/connection-[ab]|native:openai/);

    choose(providers, provider("connection-a", "native:openai"));
    expect(select("Agent type").value).toBe("codex");
    expect(select("Agent type").selectedOptions[0]!.textContent).toBe("Codex");
    expect([...select("Choose model").options].map((option) => option.textContent)).not.toContain("Local model");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    choose(select("Choose model"), JSON.stringify(["connection-a", "same"]));
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ selection: { instanceId: "connection-a", model: "same" } }));

    choose(select("Provider"), provider("connection-b", "native:openai"));
    choose(select("Choose model"), JSON.stringify(["connection-b", "same"]));
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ selection: { instanceId: "connection-b", model: "same" } }));
  });

  it("keeps guest changes on their thread and exposes only supported model settings", async () => {
    fixture.owner = false;
    fixture.instances[0]!.capabilities = {};
    render(scout(), options);
    await settle();
    choose(select("Choose model"), JSON.stringify(["claude", "claude-sonnet-5-5"]));
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ updateBotDefault: false }));
    expect(select("Reasoning effort")).toBeNull();
    expect(host.querySelector('[data-model-context-window]')).toBeNull();
    render({ ...scout(), busy: true }, options);
    expect(select("Choose model").disabled).toBe(true);
    expect(host.querySelector<HTMLFieldSetElement>("fieldset")!.disabled).toBe(true);
  });

  it("names the running thread's model lock while keeping supported next-message reasoning available", async () => {
    fixture.instances[0]!.capabilities!.configurableContextWindow = true;
    const busy = { ...scout(), busy: true };
    render(busy, options);
    await settle();
    expect(select("Provider").disabled).toBe(true);
    expect(select("Agent type").disabled).toBe(true);
    expect(select("Choose model").disabled).toBe(true);
    expect(host.querySelector('[data-model-busy-reason]')?.textContent).toContain("Stop this thread's turn before changing its model");
    expect(host.querySelector('[data-model-busy-reason]')?.textContent).toContain("Reasoning level applies from the next message");
    expect(host.querySelector<HTMLFieldSetElement>("fieldset")!.disabled).toBe(false);
    expect(select("Context window").disabled).toBe(true);
    choose(select("Reasoning effort"), "high");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "setModel", threadId: "thread-scout",
      selection: { instanceId: "claude", model: "claude-opus-5-5", effort: "high" } }));
  });

  it("keeps busy reasoning on an independent task instead of changing the Bot default", async () => {
    const busy = { ...ownModelThread("claude-sonnet-5-5", "claude-opus-5-5"), busy: true };
    fixture.bots = fixture.bots.map((bot) => ({ ...bot, busy: true }));
    render(busy, options);
    await settle();
    choose(select("Reasoning effort"), "high");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "setModel", botId: "scout", threadId: "thread-scout",
      selection: { instanceId: "claude", model: "claude-sonnet-5-5", effort: "high" } });
  });

  it("keeps signed-out and blocked catalog options unavailable while allowing configured custom models", async () => {
    fixture.instances = [claude([...three, { id: "local", label: "Local model", custom: true }, { id: "blocked", label: "Blocked model", custom: true, orgBlocked: true }], false)];
    render(scout(), options);
    await settle();
    const control = select("Choose model");
    const option = (id: string) => [...control.options].find((candidate) => candidate.value === JSON.stringify(["claude", id]))!;
    expect(option("claude-sonnet-5-5").disabled).toBe(true);
    expect(option("blocked").disabled).toBe(true);
    expect(option("local").disabled).toBe(false);
    choose(control, option("blocked").value);
    expect(fixture.dispatch).not.toHaveBeenCalled();
    choose(control, option("local").value);
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ selection: { instanceId: "claude", model: "local" } }));
  });

  it("explains sign-in on a previewed source without blocking its configured custom model", async () => {
    fixture.instances.push({ ...claude([{ id: "official", label: "Official" }, { id: "local", label: "Local", custom: true }], false),
      instanceId: "second", displayName: "Second" });
    render(scout(), options);
    await settle();
    choose(select("Provider"), provider("second"));
    expect(host.querySelector('[data-model-settings]')?.textContent).toContain("Sign in for Second's own models");
    const models = select("Choose model");
    expect([...models.options].find((option) => option.textContent === "Official")!.disabled).toBe(true);
    expect([...models.options].find((option) => option.textContent === "Local")!.disabled).toBe(false);
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("groups Codex, pi, OpenCode and Antigravity under one loopback provider with stable label, variants and context windows", async () => {
    const group = "loopback:fedcba9876543210";
    const piModel: Option = {
      id: "raven/gpt-6.1-sol", label: "GPT 6.1 Sol", custom: true, contextWindow: 1_050_000,
      effortLevels: ["high"],
      providerRoute: { id: "local:raven", connectionGroup: group, label: "raven", provenance: "local" },
    };
    const agyModel: Option = {
      id: "gemini-4-neon", label: "Gemini 4 Neon", custom: true, contextWindow: 1_048_576,
      variants: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "extra", label: "Extra" },
      ],
      providerRoute: { id: "local:antigravity", connectionGroup: group, label: "Antigravity (Local)", provenance: "local" },
    };
    const openCodeModel: Option = {
      id: "raven/gemini-4-neon", label: "Gemini 4 Neon", custom: true, contextWindow: 1_048_576,
      variants: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
      providerRoute: { id: "configured:raven", connectionGroup: group, label: "Raven", provenance: "configured" },
    };
    const codexModel: Option = {
      id: "raven::gpt-6.1-sol", label: "GPT 6.1 Sol", custom: true, contextWindow: 1_050_000,
      effortLevels: ["high", "xhigh"],
      providerRoute: { id: "local:raven", connectionGroup: group, label: "Raven (Local)", provenance: "local" },
    };
    fixture.instances = [
      { ...claude([piModel]), instanceId: "pi", driverKind: "piAgent", displayName: "pi", capabilities: { effortLevels: ["low", "high"] } },
      { ...claude([agyModel]), instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Antigravity", capabilities: { modelVariants: true } },
      { ...claude([openCodeModel]), instanceId: "opencode", driverKind: "opencodeGo", displayName: "OpenCode", capabilities: { modelVariants: true, configurableContextWindow: true } },
      { ...claude([codexModel]), instanceId: "codex", driverKind: "codex", displayName: "Codex", capabilities: { effortLevels: ["low", "high", "xhigh"], configurableContextWindow: true } },
    ];
    let bot: Bot = { ...scout(), modelSelection: { instanceId: "codex", model: codexModel.id, effort: "xhigh", contextWindowTokens: 256_000 } };
    render(bot, options);
    await settle();

    expect([...select("Provider").options].map((option) => option.textContent)).toEqual(["Raven (Local)"]);
    expect(select("Agent type").disabled).toBe(false);
    expect([...select("Agent type").options].map((option) => [option.value, option.textContent])).toEqual([
      ["piAgent", "pi"],
      ["antigravityAgent", "Antigravity"],
      ["opencodeGo", "OpenCode"],
      ["codex", "Codex"],
    ]);
    expect(select("Agent type").value).toBe("codex");
    expect([...select("Context window").options][0]!.textContent).toBe("Auto (1,050,000)");
    expect(select("Context window").value).toBe("256000");

    choose(select("Agent type"), "opencodeGo");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect([...select("Choose model").options].map((option) => option.textContent)).toEqual(["Choose model", "Gemini 4 Neon"]);
    choose(select("Choose model"), JSON.stringify(["opencode", openCodeModel.id]));
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel",
      selection: { instanceId: "opencode", model: openCodeModel.id },
    }));

    bot = { ...bot, modelSelection: { instanceId: "opencode", model: openCodeModel.id } };
    render(bot, options);
    await settle();
    expect(select("Agent type").value).toBe("opencodeGo");
    expect([...select("Reasoning variant").options].map((option) => option.textContent)).toEqual(["Use session setting", "Low", "High"]);
    expect(host.querySelector("[data-model-context-window]")).not.toBeNull();
    expect(host.querySelector("[data-context-window-readonly]")).toBeNull();
    expect([...select("Context window").options].map((option) => option.textContent)).toEqual([
      "Auto (1,048,576)", "32,000", "64,000", "128,000", "256,000", "512,000", "1,000,000",
    ]);
    choose(select("Reasoning variant"), "1");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel",
      selection: { instanceId: "opencode", model: openCodeModel.id, variant: "high" },
    }));
    bot = { ...bot, modelSelection: { instanceId: "opencode", model: openCodeModel.id, variant: "high" } };
    render(bot, options);
    choose(select("Context window"), "256000");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel",
      selection: { instanceId: "opencode", model: openCodeModel.id, variant: "high", contextWindowTokens: 256_000 },
    }));
    bot = { ...bot, modelSelection: { instanceId: "opencode", model: openCodeModel.id, variant: "high", contextWindowTokens: 256_000 } };
    render(bot, options);
    fixture.dispatch.mockClear();

    choose(select("Agent type"), "antigravityAgent");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect([...select("Choose model").options].map((option) => option.textContent)).toEqual(["Choose model", "Gemini 4 Neon"]);
    choose(select("Choose model"), JSON.stringify(["antigravity", agyModel.id]));
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel",
      selection: { instanceId: "antigravity", model: agyModel.id },
    }));

    bot = { ...bot, modelSelection: { instanceId: "antigravity", model: agyModel.id } };
    render(bot, options);
    await settle();
    expect(select("Agent type").value).toBe("antigravityAgent");
    expect([...select("Reasoning variant").options].map((option) => option.textContent)).toEqual([
      "Use session setting", "Low", "Medium", "High", "Extra",
    ]);
    expect(host.querySelector("[data-model-context-window]")).toBeNull();
    expect(select("Context window")).toBeNull();
    const readOnlyContext = host.querySelector("[data-context-window-readonly]")!;
    const contextOutput = readOnlyContext.querySelector("output")!;
    const contextLabelId = contextOutput.getAttribute("aria-labelledby");
    expect(contextLabelId).toBeTruthy();
    expect(document.getElementById(contextLabelId!)?.textContent).toBe("Context window");
    expect(contextOutput.textContent).toBe("1,048,576");

    choose(select("Agent type"), "piAgent");
    choose(select("Choose model"), JSON.stringify(["pi", piModel.id]));
    bot = { ...bot, modelSelection: { instanceId: "pi", model: piModel.id } };
    render(bot, options);
    await settle();
    expect([...select("Reasoning effort").options].map((option) => option.value)).toEqual(["", "high"]);
    expect(host.querySelector("[data-model-context-window]")).toBeNull();
    expect(host.querySelector("[data-context-window-readonly] output")?.textContent).toBe("1,050,000");
  });

  it("includes Freehand as an agent type under a shared loopback provider and prefers non-generic provider labels", async () => {
    const group = "loopback:2222333344445555";
    const freehandModel: Option = {
      id: "gemini-4-neon", label: "Gemini 4 Neon", custom: true, contextWindow: 1_048_576,
      effortLevels: ["none", "low", "medium", "high", "xhigh", "max"],
      providerRoute: { id: "configured:freehand", connectionGroup: group, label: "Freehand (Local)", provenance: "configured" },
    };
    const codexModel: Option = {
      id: "raven::gpt-6.1-sol", label: "GPT 6.1 Sol", custom: true, contextWindow: 1_050_000,
      effortLevels: ["high", "xhigh"],
      providerRoute: { id: "configured:raven", connectionGroup: group, label: "Raven (Local)", provenance: "configured" },
    };
    fixture.instances = [
      { ...claude([freehandModel]), instanceId: "freehand", driverKind: "freehandAgent", displayName: "Freehand", capabilities: { effortLevels: ["none", "low", "medium", "high", "xhigh", "max"] } },
      { ...claude([codexModel]), instanceId: "codex", driverKind: "codex", displayName: "Codex", capabilities: { effortLevels: ["low", "high", "xhigh"] } },
    ];
    let bot: Bot = { ...scout(), modelSelection: { instanceId: "codex", model: codexModel.id } };
    render(bot, options);
    await settle();

    expect([...select("Provider").options].map((option) => option.textContent)).toEqual(["Raven (Local)"]);
    expect([...select("Agent type").options].map((option) => [option.value, option.textContent])).toEqual([
      ["freehandAgent", "Freehand"],
      ["codex", "Codex"],
    ]);

    choose(select("Agent type"), "freehandAgent");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    choose(select("Choose model"), JSON.stringify(["freehand", freehandModel.id]));
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel",
      selection: { instanceId: "freehand", model: freehandModel.id },
    }));

    bot = { ...bot, modelSelection: { instanceId: "freehand", model: freehandModel.id } };
    render(bot, options);
    await settle();
    expect(select("Agent type").value).toBe("freehandAgent");
    expect(host.querySelector("[data-context-window-readonly] output")?.textContent).toBe("1,048,576");
  });

  it("prefers a non-Antigravity configured label over a generic Antigravity label in a shared group", async () => {
    const group = "loopback:1111222233334444";
    fixture.instances = [
      { ...claude([{ id: "gemini-4-neon", label: "Gemini 4 Neon", custom: true,
        providerRoute: { id: "local:antigravity", connectionGroup: group, label: "Antigravity (Local)", provenance: "local" } }]),
        instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Antigravity", capabilities: { modelVariants: true } },
      { ...claude([{ id: "raven/gemini-4-neon", label: "Gemini 4 Neon", custom: true,
        providerRoute: { id: "configured:raven", connectionGroup: group, label: "Raven", provenance: "configured" } }]),
        instanceId: "opencode", driverKind: "opencodeGo", displayName: "OpenCode", capabilities: { modelVariants: true } },
    ];
    render({ ...scout(), modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" } }, options);
    await settle();
    expect([...select("Provider").options].map((option) => option.textContent)).toEqual(["Raven"]);
  });

  it("caps context window choices to the model's declared window and marks oversized saved overrides unavailable", async () => {
    const model: Option = { id: "compact-128k", label: "Compact 128k", contextWindow: 128_000 };
    const unsupported: Option = { id: "unsupported-model", label: "Unsupported", contextWindow: 128_000, protocolUnsupported: true };
    fixture.instances = [{
      ...claude([model, unsupported]),
      instanceId: "codex",
      driverKind: "codex",
      capabilities: { effortLevels: ["low", "high"], configurableContextWindow: true },
    }];
    const bot: Bot = { ...scout(), modelSelection: { instanceId: "codex", model: model.id } };
    render(bot, options);
    await settle();

    expect([...select("Context window").options].map((option) => option.textContent)).toEqual([
      "Auto (128,000)", "32,000", "64,000", "128,000",
    ]);

    render({ ...bot, modelSelection: { ...bot.modelSelection, contextWindowTokens: 256_000 } }, options);
    await settle();
    const control = select("Context window");
    expect([...control.options].map((option) => ({ text: option.textContent, disabled: option.disabled }))).toEqual([
      { text: "Auto (128,000)", disabled: false },
      { text: "32,000", disabled: false },
      { text: "64,000", disabled: false },
      { text: "128,000", disabled: false },
      { text: "256,000 (unavailable)", disabled: true },
    ]);
    expect(control.value).toBe("256000");
    choose(control, "128000");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel",
      selection: { instanceId: "codex", model: model.id, contextWindowTokens: 128_000 },
    }));
    choose(control, "auto");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel",
      selection: { instanceId: "codex", model: model.id },
    }));

    render({ ...bot, modelSelection: { instanceId: "codex", model: unsupported.id } }, options);
    await settle();
    expect(host.querySelector("[data-model-context-window]")).toBeNull();
    expect(host.querySelector("[data-context-window-readonly]")).toBeNull();

    fixture.instances = [{
      ...claude([model, unsupported]),
      instanceId: "pi",
      driverKind: "piAgent",
      capabilities: { effortLevels: ["low", "high"] },
    }];
    render({ ...bot, modelSelection: { instanceId: "pi", model: model.id } }, options);
    await settle();
    expect(host.querySelector("[data-context-window-readonly] output")?.textContent).toBe("128,000");

    render({ ...bot, modelSelection: { instanceId: "pi", model: unsupported.id } }, options);
    await settle();
    expect(host.querySelector("[data-model-context-window]")).toBeNull();
    expect(host.querySelector("[data-context-window-readonly]")).toBeNull();
  });

  it("renders Manage AI accounts as a right-aligned link", async () => {
    render(scout(), options);
    await settle();
    const manage = [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Manage AI accounts"))!;
    expect(manage).toBeDefined();
    expect(manage.parentElement?.className).toContain("justify-end");
    expect(manage.className).toContain("text-accent");
    expect(manage.className).toContain("underline");
  });

  it("surfaces inline and global errors for explicit Refresh models on non-Claude endpoints while keeping auto-open refresh silent", async () => {
    const emptyOpenCode: InstanceInfo = {
      instanceId: "opencode",
      driverKind: "opencodeGo",
      displayName: "OpenCode",
      access: "subscription",
      snapshot: { state: "available", version: "1.19.4", authenticated: true },
      models: { default: "", options: [] },
    };
    fixture.instances = [emptyOpenCode];
    fixture.refreshModels.mockClear();
    fixture.refreshModels.mockRejectedValueOnce(new Error("Background probe failed"));
    const onOpenCode: Bot = { ...scout(), modelSelection: { instanceId: "opencode", model: "" } };

    // Background auto-open refresh fails silently (no alert, no store error dispatch).
    render(onOpenCode, options);
    await settle();
    expect(fixture.refreshModels).toHaveBeenCalledExactlyOnceWith("opencode");
    expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
    expect(host.querySelector('[role="alert"]')).toBeNull();

    // Explicit click on inline Refresh models for non-claudeEndpoint surfaces both inline alert and store error.
    fixture.refreshModels.mockRejectedValueOnce(new Error("OpenCode catalog timeout"));
    const refreshBtn = host.querySelector<HTMLButtonElement>("[data-model-settings-refresh]")!;
    expect(refreshBtn).not.toBeNull();
    flushSync(() => refreshBtn.click());
    await settle();
    expect(fixture.refreshModels).toHaveBeenLastCalledWith("opencode");
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "error", message: "OpenCode catalog timeout" });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("OpenCode catalog timeout");
  });
});

describe("starring a model", () => {
  const showAll = () => [...document.querySelectorAll<HTMLElement>("[data-menu-row]")].find((row) => row.textContent?.includes("Show all"));
  const starFor = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("[data-model-favorite]")]
    .find((star) => star.getAttribute("aria-label")?.includes(name));

  it("moves it to the top of the open Advanced list, above the rest, without hiding the rail", async () => {
    fixture.advanced = true;
    fixture.instances = [claude(numbered(8))];
    render(scout("model-0"));
    await openWith("click");
    flushSync(() => showAll()!.click());
    const star = starFor("Model 7")!;
    expect(star.getAttribute("aria-pressed")).toBe("false");
    flushSync(() => star.click());
    const names = [...document.querySelectorAll("[data-model-list] [data-menu-row]")].map((row) => row.textContent ?? "");
    expect(names[0]).toContain("Model 7");
    expect(starFor("Model 7")!.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector("[data-model-picker-content]")!.textContent).toContain("Cloud");
  });

  it("keeps the keyboard on a custom model's star after the row moves into Favorites", async () => {
    const options: Option[] = [
      { id: "model-0", label: "Model 0" },
      { id: "qwen", label: "Qwen 3", custom: true },
      { id: "mistral", label: "Mistral Small", custom: true },
    ];
    fixture.advanced = true;
    fixture.instances = [claude(options)];
    render(scout("model-0"));
    await openWith("click");
    flushSync(() => document.querySelector<HTMLElement>("[data-model-local-entry]")!.click());
    const star = starFor("Mistral Small")!;
    star.focus();
    flushSync(() => star.click());
    await Promise.resolve();
    const kept = starFor("Mistral Small")!;
    expect(kept.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(kept);
    const names = [...document.querySelectorAll("[data-model-list] [data-menu-row]")].map((row) => row.textContent ?? "");
    expect(names[0]).toContain("Mistral Small");
  });

  it("pins it above its provider in the open Simple list", async () => {
    fixture.instances = [claude(numbered(8))];
    render(scout("model-0"));
    await openWith("click");
    flushSync(() => document.querySelector<HTMLElement>("[data-simple-show-all]")!.click());
    flushSync(() => starFor("Model 7")!.click());
    const favorites = document.querySelector("[data-model-favorites]")!;
    const provider = document.querySelector("[data-simple-provider]")!;
    expect(favorites.textContent).toContain("Favorites");
    expect(favorites.textContent).toContain("Model 7");
    expect(provider.compareDocumentPosition(favorites) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });
});

describe("older models behind Show all", () => {
  const rows = () => [...document.querySelectorAll<HTMLElement>("[data-model-list] [data-menu-row]")];
  const menuRow = (text: string) => rows().find((row) => row.textContent?.includes(text));
  const olderShown = () => rows().some((row) => row.textContent?.startsWith("Claude Opus 5") && !row.textContent.includes("5.5"));

  it("offers the way back to Suggested from the full list, even when it is short", async () => {
    fixture.advanced = true;
    fixture.instances = [claude([...three, { id: "claude-opus-5", label: "Claude Opus 5", older: true }])];
    render(scout());
    await openWith("click");
    expect(olderShown()).toBe(false);
    flushSync(() => menuRow("Show all")!.click());
    expect(olderShown()).toBe(true);
    flushSync(() => menuRow("Show suggested")!.click());
    expect(olderShown()).toBe(false);
    expect(menuRow("Show all")).toBeDefined();
  });

  it("keeps the keyboard focus in the menu when the list opens and folds", async () => {
    fixture.advanced = true;
    fixture.instances = [claude([...three, { id: "claude-opus-5", label: "Claude Opus 5", older: true }])];
    render(scout());
    await openWith("click");
    menuRow("Show all")!.focus();
    flushSync(() => menuRow("Show all")!.click());
    expect(document.activeElement).toBe(menuRow("Show suggested"));
    flushSync(() => menuRow("Show suggested")!.click());
    expect(document.activeElement).toBe(menuRow("Show all"));
  });
});
