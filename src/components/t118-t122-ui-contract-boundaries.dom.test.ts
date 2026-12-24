// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { RawPresentation } from "@/lib/raw-presentation";
import { compactRawHandoffItems, groupTranscript, type TranscriptItem } from "@/lib/activity-runs";
import { isEligibleSignpostMiniApp } from "@/components/mini-apps/signpost-host";
import type { AppState, Bot, InstanceInfo, Message, Task } from "@/state/store";
import type { MiniAppDocument } from "../../shared/mini-apps";

type StoreShape = Pick<AppState, "instances" | "modelVariantSessions">;

const fx = vi.hoisted(() => ({
  bots: [] as Bot[],
  dispatched: [] as unknown[],
  api: vi.fn(),
  opened: [] as unknown[],
  observers: [] as Array<{ callback: () => void; observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }>,
}));

vi.mock("@/state/store-select", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreSelect(await importOriginal()));
vi.mock("@/state/store-ref", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreRef(await importOriginal()));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => true }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: (...args: unknown[]) => fx.api(...args),
    openThread: (_dispatch: unknown, target: unknown) => { fx.opened.push(target); },
    useStore: () => ({ state: { ...original.initialState, bots: fx.bots }, dispatch: (action: unknown) => fx.dispatched.push(action) }),
  };
});

const { TeamContextMenu } = await import("./SidebarTeamMenu");
const { lockedWhileBusy, offersReasoning, variantChoices, variantPills } = await import("./model-picker-reasoning");
const { SimpleModelMenu } = await import("./SimpleModelMenu");
const { ActiveWorkersStrip, selectActiveWorkers, workersHeading } = await import("./ActiveWorkersStrip");
const { ThreadContextWarningView } = await import("./ContextWarning");
const { noteTurnEvent, resetTurnLive } = await import("@/state/turn-status");

let host: HTMLDivElement;
let root: Root;

const makeTask = (over: Partial<Task>): Task => ({ threadId: "t-1", title: "Task", createdAt: 1, ...over });
const makeBot = (id: string, name: string, tasks: Task[]): Bot => ({
  id, name, threadId: tasks[0]?.threadId ?? "main", title: "", description: "", color: "green",
  notifications: true, unread: false, modelSelection: { instanceId: "acp-1", model: "model-a" }, messages: [], tasks,
});

const makeInstance = (over?: Partial<InstanceInfo>): InstanceInfo => ({
  instanceId: "acp-1",
  driverKind: "acp",
  displayName: "ACP Engine",
  snapshot: { state: "available", authenticated: true },
  models: {
    default: "model-a",
    options: [{ id: "model-a", label: "Model A", variants: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }],
  },
  capabilities: { modelVariants: true },
  ...over,
} as InstanceInfo);

const makeMiniApp = (over?: Partial<MiniAppDocument["app"]>): MiniAppDocument["app"] => ({
  id: "app-1", slug: "signpost", title: "Signpost", description: "Signpost mini app", status: "active",
  revision: 1, templateVersion: 1, publisherBotIds: [], createdAt: 1, updatedAt: 1, ...over,
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  resetTurnLive();
  fx.bots = [];
  fx.dispatched = [];
  fx.opened = [];
  fx.api.mockReset();
  fx.observers = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("#3067 TeamContextMenu viewport clamping and ResizeObserver lifecycle", () => {
  it("clamps bottom/right overflow, repositions on ResizeObserver growth, and disconnects on unmount", async () => {
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 800 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 600 });

    const size = { width: 256, height: 220 };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      x: 0, y: 0, top: 0, left: 0, right: size.width, bottom: size.height, width: size.width, height: size.height, toJSON: () => ({}),
    }));
    vi.stubGlobal("ResizeObserver", class {
      callback: () => void;
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
      constructor(callback: () => void) { this.callback = callback; fx.observers.push(this); }
    });

    const onClose = vi.fn();
    const items = () => createElement("button", { type: "button", role: "menuitem" }, "Delete department");
    await act(async () => {
      root.render(createElement(TeamContextMenu, { menu: { name: "Product", x: 760, y: 500 }, onClose, children: items }));
    });

    const menuEl = document.body.querySelector<HTMLElement>('[role="menu"]');
    expect(menuEl).not.toBeNull();
    expect(menuEl!.style.left).toBe("536px");
    expect(menuEl!.style.top).toBe("372px");
    expect(fx.observers).toHaveLength(1);
    expect(fx.observers[0]!.observe).toHaveBeenCalledWith(menuEl);

    size.height = 420;
    await act(async () => { fx.observers[0]!.callback(); });
    expect(menuEl!.style.top).toBe("172px");

    await act(async () => {
      root.render(createElement(TeamContextMenu, { menu: null, onClose, children: items }));
    });
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    expect(fx.observers[0]!.disconnect).toHaveBeenCalledTimes(1);

    window.innerWidth = innerWidth;
    window.innerHeight = innerHeight;
  });
});

describe("#3070 variant effort pills, unverified/unknown variant preservation, and busy lock", () => {
  it("maps session-reported variants over static options, preserves unknown picks, and unlocks busy bots", () => {
    const instance = makeInstance();
    const state: StoreShape = {
      instances: [instance],
      modelVariantSessions: {
        "th-1": {
          instanceId: "acp-1",
          model: "model-a",
          turnId: "turn-1",
          startedAt: "2026-12-24T00:00:00Z",
          acceptingUpdates: true,
          variants: { currentValue: "deep", options: [{ id: "fast", label: "Fast" }, { id: "deep", label: "Deep" }] },
        },
      },
    };

    expect(variantChoices(state, { instanceId: "acp-1", model: "model-a" }, "th-1")?.options.map((o) => o.id)).toEqual(["fast", "deep"]);
    const sessionHintPills = variantPills(state, { instanceId: "acp-1", model: "model-a" }, "th-1");
    expect(sessionHintPills?.variants.map((v) => v.id)).toEqual(["fast", "deep"]);
    expect(sessionHintPills?.hint).toContain("Deep");

    const unknownReported = variantPills(state, { instanceId: "acp-1", model: "model-a", variant: "legacy-x" }, "th-1");
    expect(unknownReported?.current).toBe("legacy-x");
    expect(unknownReported?.hint).toBeTruthy();

    const unknownUnverified = variantPills(
      { instances: [instance], modelVariantSessions: {} },
      { instanceId: "acp-1", model: "model-a", variant: "legacy-x" },
      "th-missing",
    );
    expect(unknownUnverified?.current).toBe("legacy-x");
    expect(unknownUnverified?.hint).not.toBe(unknownReported?.hint);

    expect(offersReasoning(state, instance, { instanceId: "acp-1", model: "model-a" }, "th-1")).toBe(true);
    expect(lockedWhileBusy(state, { busy: true, modelSelection: { instanceId: "acp-1", model: "model-a" }, threadId: "th-1" }, false, undefined)).toBe(false);
    expect(lockedWhileBusy(state, { busy: true, modelSelection: { instanceId: "acp-1", model: "model-a" }, threadId: "th-1" }, true, undefined)).toBe(true);
  });

  it("renders SimpleModelMenu variant pills and wires onPick/onReset", async () => {
    const onPick = vi.fn();
    const onReset = vi.fn();
    await act(async () => {
      root.render(createElement(SimpleModelMenu, {
        menu: { current: null, follow: false, favorites: [], groups: [], search: false, query: "", results: null, empty: null, busy: false, hiddenSignedOut: 0 },
        query: "",
        bot: { name: "Maus", color: "green" },
        botModel: { label: "Model A", title: "Model A" },
        thinking: {
          variants: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
          current: "unknown-variant",
          hint: "Unknown variant kept",
          onPick,
          onReset,
        },
        idPrefix: "sm",
        onQuery: vi.fn(),
        onPick: vi.fn(),
        onPickCurrent: vi.fn(),
        onFollowBot: vi.fn(),
        onToggle: vi.fn(),
        onSetUp: vi.fn(),
        onCheckAgain: vi.fn(),
      }));
    });

    const autoBtn = host.querySelector<HTMLButtonElement>("[data-effort-auto]");
    const highBtn = host.querySelector<HTMLButtonElement>('[data-variant-pill="high"]');
    expect(autoBtn?.tabIndex).toBe(0);
    expect(highBtn?.getAttribute("aria-pressed")).toBe("false");
    expect(host.textContent).toContain("Unknown variant kept");

    await act(async () => { highBtn?.click(); autoBtn?.click(); });
    expect(onPick).toHaveBeenCalledWith("high");
    expect(onReset).toHaveBeenCalledTimes(1);
  });
});

describe("#3071 & #3074 ActiveWorkersStrip, compactRawHandoffItems, and ContextWarning", () => {
  it("reports separate running/waiting/queued counts and raw-mode expandable summary", async () => {
    const bot = makeBot("b1", "Goutui", [
      makeTask({ threadId: "main", title: "Main", busy: false }),
      makeTask({ threadId: "w-run", title: "Build", busy: true, activity: "working", openedBy: { botId: "b1", name: "Goutui", threadId: "main", at: 10 } }),
      makeTask({ threadId: "w-wait", title: "Login", busy: true, activity: "waiting-on-you", openedBy: { botId: "b1", name: "Goutui", threadId: "main", at: 20 } }),
      makeTask({ threadId: "w-queue", title: "Deploy", busy: false, handoff: { id: "h-q", state: "claimed", at: 30 }, openedBy: { botId: "b1", name: "Goutui", threadId: "main", at: 30 } }),
    ]);
    fx.bots = [bot];

    const workers = selectActiveWorkers(fx.bots, "b1", "main");
    expect(workers.map((w) => [w.threadId, w.state])).toEqual([["w-run", "working"], ["w-wait", "waiting"], ["w-queue", "queued"]]);
    expect(workersHeading(workers)).toBe("1 running · 1 waiting · 1 queued");

    await act(async () => {
      noteTurnEvent({
        eventId: "ev-1", provider: "harness", threadId: "w-run", turnId: "t-1",
        createdAt: new Date().toISOString(), type: "turn.progress", activity: "tool",
        plan: [{ label: "Compile", status: "in_progress" }, { label: "Test", status: "pending" }],
      } as never);
      root.render(createElement(RawPresentation, {
        value: true,
        children: createElement(ActiveWorkersStrip, { botId: "b1", threadId: "main" }),
      }));
    });

    const toggle = host.querySelector<HTMLButtonElement>("[data-active-workers-raw-toggle]");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(toggle?.textContent).toContain("1 running · 1 waiting · 1 queued");
    expect(toggle?.textContent).toContain("Build · Compile (1/2)");
    expect(host.querySelector('[data-active-worker="w-wait"]')).toBeNull();

    await act(async () => { toggle?.click(); });
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector('[data-active-worker="w-wait"]')).not.toBeNull();
  });

  it("compacts consecutive handoffs across quiet tool rows in raw mode while respecting day/error boundaries", () => {
    const handoff = (id: string, at: number, extra?: Partial<Message>): Message => ({
      id, role: "bot", kind: "activity", at, tool: { name: "Handoff", ok: true },
      threadRef: { botId: "b1", threadId: "t-sub", title: "Sub" }, ...extra,
    });
    const toolStep: Message = { id: "s1", role: "bot", kind: "activity", at: 1_500, tool: { name: "Read", ok: true } };
    const h1 = handoff("h1", 1_000);
    const h2 = handoff("h2", 2_000);
    const statusHandoff = handoff("h-err", 2_500, { tool: { name: "error: failed", ok: false } });
    const h3 = handoff("h3", 3_000);

    const grouped: TranscriptItem[] = groupTranscript([h1, toolStep, h2, statusHandoff, h3]);
    expect(compactRawHandoffItems(grouped, false).map((i) => i.kind)).toEqual(["message", "handoffs", "message", "message"]);
    expect(compactRawHandoffItems(grouped, true).map((i) => i.kind)).toEqual(["message", "message", "message", "message", "message"]);
  });

  it("renders opaque ContextWarning pill with danger/calm tones and raw compact percentage", async () => {
    const onCompact = vi.fn();
    await act(async () => {
      root.render(createElement(RawPresentation, {
        value: true,
        children: createElement(ThreadContextWarningView, { name: "Maus", tokens: 85_000, window: 100_000, percent: 85, busy: false, pending: false, onCompact }),
      }));
    });

    const pill = host.querySelector<HTMLElement>('[data-testid="context-warning"]');
    expect(pill?.dataset.contextWarningTone).toBe("danger");
    expect(pill?.className).toContain("bg-composer");
    expect(pill?.textContent).toContain("85%");
    await act(async () => { pill?.querySelector("button")?.click(); });
    expect(onCompact).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(createElement(ThreadContextWarningView, { name: "Maus", tokens: 40_000, window: 100_000, percent: 40, busy: true, pending: false, onCompact }));
    });
    const calm = host.querySelector<HTMLElement>('[data-testid="context-warning"]');
    expect(calm?.dataset.contextWarningTone).toBe("calm");
    expect(calm?.querySelector("button")?.disabled).toBe(true);
  });
});

describe("#3075 isEligibleSignpostMiniApp pure helper", () => {
  it("accepts only active signpost apps without dashboard, native, or shipped-template identities", () => {
    expect(isEligibleSignpostMiniApp(makeMiniApp())).toBe(true);
    expect(isEligibleSignpostMiniApp(makeMiniApp({ status: "archived" }))).toBe(false);
    expect(isEligibleSignpostMiniApp(makeMiniApp({ slug: "other-app" }))).toBe(false);
    expect(isEligibleSignpostMiniApp(makeMiniApp({ dashboardIdentity: "usage" }))).toBe(false);
    expect(isEligibleSignpostMiniApp(makeMiniApp({ nativeIdentity: "hongguo" }))).toBe(false);
    expect(isEligibleSignpostMiniApp(makeMiniApp({ shippedTemplateKind: "mojo" }))).toBe(false);
  });
});
