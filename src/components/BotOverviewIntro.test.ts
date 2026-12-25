// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MiniAppSuggestion, MiniAppSuggestionsResult } from "../../shared/mini-apps";
import type { Bot, InstanceInfo } from "@/state/store";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), owner: true, visible: true, instances: [] as InstanceInfo[] }));
vi.mock("@/state/store", () => ({ api: fixture.api, useStore: () => ({ state: { instances: fixture.instances }, dispatch: fixture.dispatch }) }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.owner }));
vi.mock("@/lib/page-visible", () => ({ usePageVisible: () => fixture.visible }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("./bot-settings/RoutinesSection", () => ({ RoutinesSection: () => null }));
vi.mock("./bot-panel/rows", () => ({ RowIcon: () => null, RowText: () => null, rowCls: "" }));

import { BotOverviewIntro } from "./BotOverviewIntro";

const bot = (id = "scout"): Bot => ({
  id, threadId: `${id}-task`, name: id, title: "", description: "Synthetic role", notifications: true,
  color: "green", unread: false, messages: [], modelSelection: { instanceId: "fixture", model: "model" },
});
const suggestion = (id: string, reason: MiniAppSuggestion["reason"] = { kind: "responsible" }): MiniAppSuggestion => ({
  app: { id, slug: id, title: id, description: "Synthetic application", status: "active", revision: 1,
    templateVersion: 1, publisherBotIds: [], createdAt: 1, updatedAt: 1 },
  reason,
});
const response = (selected: Bot, suggestions: MiniAppSuggestion[] = [], status: MiniAppSuggestionsResult["status"] = "ready"): MiniAppSuggestionsResult => ({
  botId: selected.id, threadId: selected.threadId, suggestions, refreshPending: status === "pending", status,
});

let root: Root;
let host: HTMLDivElement;
const onOpenApps = vi.fn();
const onOpenThreads = vi.fn();
const render = async (selected = bot(), withThreads = false) => {
  await act(async () => { root.render(createElement(BotOverviewIntro, {
    bot: selected, routines: [], runs: [], defaultRunOn: "maus", onOpenApps,
    ...(withThreads ? { onOpenThreads } : {}),
  })); });
};
const card = (name: string) => host.querySelector<HTMLButtonElement>(`button[title="${name}"]`);
const more = () => host.querySelector<HTMLButtonElement>('button[aria-label="All Mini Apps"]');

beforeEach(() => {
  setLocale("en");
  fixture.api.mockReset();
  fixture.dispatch.mockReset();
  onOpenThreads.mockReset();
  fixture.owner = true;
  fixture.visible = true;
  fixture.instances = [];
  onOpenApps.mockReset();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ogb", { app: { blocksOpaqueFrameNavigation: true } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows the configured reasoning or provider default on the collapsed Model row", async () => {
  const model = "raven::gpt-6.2-sol";
  fixture.instances = [{
    instanceId: "codex", displayName: "Codex", driverKind: "codex", access: "subscription",
    snapshot: { state: "available", version: "0.169.0" }, capabilities: { effortLevels: ["high", "xhigh"] },
    models: { default: model, options: [{ id: model, label: "GPT 6.2 Sol", custom: true,
      providerRoute: { id: "configured:fixture", label: "Raven", provenance: "configured" } }] },
  }];
  const selected: Bot = { ...bot(), modelSelection: { instanceId: "codex", model, effort: "xhigh" } };
  fixture.api.mockResolvedValue(response(selected));
  await render(selected);
  const modelRow = host.querySelector('[data-panel-card="model"] button')!;
  expect(modelRow.getAttribute("aria-expanded")).toBe("false");
  expect(modelRow.textContent).toContain("Codex · Raven · GPT 6.2 Sol");
  expect(modelRow.textContent).toContain("Reasoning · X-High");
  expect(modelRow.querySelector("span[title]")?.getAttribute("title")).toBe("Codex · Raven · GPT 6.2 Sol · Reasoning · X-High");
  await render({ ...selected, modelSelection: { instanceId: "codex", model } });
  expect(modelRow.textContent).toContain("Reasoning · Provider default");
  await render({ ...selected, modelSelection: { instanceId: "codex", model, effort: "none" } });
  expect(modelRow.textContent).toContain("Reasoning · None (unavailable)");
});

it("formats Agent Type, Raven route, and variant tier uniformly across Antigravity and OpenCode, deduplicates Claude/Cursor, and degrades safely when instance is missing", async () => {
  const tiers = [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }];
  const ravenRoute = { id: "configured:raven", label: "Raven (Local)", provenance: "configured" as const };
  fixture.instances = [
    {
      instanceId: "antigravity", displayName: "Google Gemini", driverKind: "antigravityAgent", access: "subscription",
      snapshot: { state: "available", version: "1.5.14" }, capabilities: { modelVariants: true },
      models: { default: "gemini-4-neon", options: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", custom: true, variants: tiers, providerRoute: ravenRoute }] },
    },
    {
      instanceId: "opencode", displayName: "OpenCode", driverKind: "opencodeGo", access: "api",
      snapshot: { state: "available", version: "2.1.4" }, capabilities: { modelVariants: true },
      models: { default: "raven/gemini-4-neon", options: [{ id: "raven/gemini-4-neon", label: "Raven · Gemini 4 Neon", custom: true, variants: tiers, providerRoute: ravenRoute }] },
    },
    {
      instanceId: "claude", displayName: "Claude", driverKind: "claudeAgent", access: "subscription",
      snapshot: { state: "available", version: "1.0.0" },
      models: { default: "claude-opus-5-5", options: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }] },
    },
    {
      instanceId: "cursor", displayName: "Cursor", driverKind: "cursorAgent", access: "subscription",
      snapshot: { state: "available", version: "1.0.0" },
      models: { default: "auto", options: [{ id: "auto", label: "Auto" }] },
    },
  ];
  const agyBot: Bot = { ...bot("agy"), modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" } };
  fixture.api.mockResolvedValue(response(agyBot));
  await render(agyBot);
  expect(host.querySelector('[data-panel-card="model"] button')?.textContent).toContain("Antigravity · Raven · Gemini 4 Neon · Medium");
  expect(host.querySelector('[data-panel-card="model"] button span[title]')?.getAttribute("title")).toBe("Antigravity · Raven · Gemini 4 Neon · Medium");

  const openCodeBot: Bot = { ...bot("oc"), modelSelection: { instanceId: "opencode", model: "raven/gemini-4-neon", variant: "high" } };
  fixture.api.mockResolvedValue(response(openCodeBot));
  await render(openCodeBot);
  expect(host.querySelector('[data-panel-card="model"] button')?.textContent).toContain("OpenCode · Raven · Gemini 4 Neon · High");

  const claudeBot: Bot = { ...bot("cl"), modelSelection: { instanceId: "claude", model: "claude-opus-5-5" } };
  fixture.api.mockResolvedValue(response(claudeBot));
  await render(claudeBot);
  expect(host.querySelector('[data-panel-card="model"] button span[title]')?.getAttribute("title")).toBe("Claude Opus 5.5");

  const cursorBot: Bot = { ...bot("cu"), modelSelection: { instanceId: "cursor", model: "auto" } };
  fixture.api.mockResolvedValue(response(cursorBot));
  await render(cursorBot);
  expect(host.querySelector('[data-panel-card="model"] button span[title]')?.getAttribute("title")).toBe("Cursor Auto");

  const missingBot: Bot = { ...bot("missing"), modelSelection: { instanceId: "gone", model: "fallback-model" } };
  fixture.api.mockResolvedValue(response(missingBot));
  await render(missingBot);
  expect(host.querySelector('[data-panel-card="model"] button span[title]')?.getAttribute("title")).toBe("fallback-model");
});

describe("Bot overview suggestions", () => {
  it("uses the Mojo mark only for the existing Mojo app", async () => {
    const mojo = suggestion("01d8d54b-5b1c-4e8d-be21-e60aa6e42fc7");
    mojo.app.slug = "mojo";
    mojo.app.title = "Mojo";
    const work = { ...suggestion("work-sec"), app: { ...suggestion("work-sec").app, title: "Work Secretary", icon: { kind: "preset" as const, name: "microsoft" as const } } };
    fixture.api.mockResolvedValue(response(bot(), [mojo, { ...suggestion("other"), app: { ...suggestion("other").app, slug: "mojo", title: "Other" } }, work]));
    await render();
    expect(card("Mojo")?.querySelector('[data-mini-app-icon="mojo"]')).not.toBeNull();
    expect(card("Other")?.querySelector('[data-mini-app-icon="custom"]')).not.toBeNull();
    expect(card("Work Secretary")?.querySelector('[data-mini-app-icon="preset:microsoft"]')).not.toBeNull();
  });

  it("shows at most three active suggestions with their reasons and opens the app or full list", async () => {
    const selected = bot();
    fixture.api.mockResolvedValue(response(selected, [
      suggestion("Budget"), suggestion("Report", { kind: "developed" }),
      suggestion("Expenses", { kind: "task", capability: "Summarize expenses", taskPhrase: "monthly budget" }),
      suggestion("Fourth"),
    ]));
    await render(selected);
    expect(fixture.api).toHaveBeenCalledWith("/api/mini-apps/suggestions", expect.objectContaining({
      method: "POST", body: JSON.stringify({ botId: selected.id, threadId: selected.threadId }),
    }));
    expect(card("Fourth")).toBeNull();
    expect(card("Budget")?.textContent).toContain("Responsible");
    expect(card("Report")?.textContent).toContain("Developed");
    expect(card("Expenses")?.textContent).toContain("Summarize expenses");
    await act(async () => { card("Budget")!.click(); more()!.click(); });
    expect(onOpenApps).toHaveBeenNthCalledWith(1, "Budget");
    expect(onOpenApps).toHaveBeenNthCalledWith(2);
  });

  it("describes a publisher grant as permission rather than completed development", async () => {
    fixture.api.mockResolvedValue(response(bot(), [suggestion("Publisher app", { kind: "publisher-grant" })]));
    await render();
    expect(card("Publisher app")?.textContent).toContain("This Bot can publish this app");
    expect(card("Publisher app")?.textContent).not.toContain("Developed");
  });

  it("cancels the old Bot request and never shows its late response in the newly selected Bot", async () => {
    const first = bot("first");
    const second = bot("second");
    let finishFirst!: (result: MiniAppSuggestionsResult) => void;
    fixture.api.mockImplementationOnce(() => new Promise<MiniAppSuggestionsResult>((resolve) => { finishFirst = resolve; }))
      .mockResolvedValueOnce(response(second, [suggestion("Current app")]));
    await render(first);
    const signal: AbortSignal = fixture.api.mock.calls[0]![1].signal;
    await render({ ...second, awaitingThreadSnapshot: true });
    expect(fixture.api).toHaveBeenCalledTimes(1);
    await render(second);
    expect(signal.aborted).toBe(true);
    await act(async () => finishFirst(response(first, [suggestion("Old app")])));
    expect(card("Old app")).toBeNull();
    expect(card("Current app")).not.toBeNull();
  });

  it("makes only one delayed follow-up while a semantic refresh is pending", async () => {
    vi.useFakeTimers();
    fixture.api.mockResolvedValueOnce(response(bot(), [], "pending"))
      .mockResolvedValue(response(bot(), [suggestion("Relevant app")], "pending"));
    await render();
    expect(host.querySelector('[role="status"]')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(card("Relevant app")).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(fixture.api).toHaveBeenCalledTimes(2);
  });

  it("honors legacy refreshPending and shows a completed legacy empty result", async () => {
    vi.useFakeTimers();
    const selected = bot();
    const legacy = { botId: selected.id, threadId: selected.threadId, suggestions: [] };
    fixture.api.mockResolvedValueOnce({ ...legacy, refreshPending: true })
      .mockResolvedValue({ ...legacy, refreshPending: false });
    await render(selected);
    expect(host.querySelector('[role="status"]')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(8_999); });
    expect(fixture.api).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(host.textContent).toContain("No related Mini Apps.");
    expect(host.querySelector('[role="status"]')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fixture.api).toHaveBeenCalledTimes(2);
  });

  it.each(["empty", "error"])("keeps More available for an %s result without substituting catalog apps", async (state) => {
    if (state === "empty") fixture.api.mockResolvedValue(response(bot()));
    else fixture.api.mockRejectedValue(new Error("Fixture unavailable"));
    await render();
    expect(host.querySelectorAll("button[title]")).toHaveLength(0);
    expect(more()).not.toBeNull();
    expect(host.textContent).toContain(state === "empty" ? "No related Mini Apps." : "Mini Apps could not be loaded.");
    expect(fixture.api).toHaveBeenCalledTimes(1);
  });

  it("ends loading when the sole follow-up is still pending without usable suggestions", async () => {
    vi.useFakeTimers();
    fixture.api.mockResolvedValue(response(bot(), [], "pending"));
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Mini Apps could not be loaded.");
    expect(more()).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(fixture.api).toHaveBeenCalledTimes(2);
  });

  it("removes suggestions and cancels pending refresh when owner access ends", async () => {
    vi.useFakeTimers();
    fixture.api.mockResolvedValue(response(bot(), [suggestion("Private app")], "pending"));
    await render();
    expect(card("Private app")).not.toBeNull();
    fixture.owner = false;
    await render();
    expect(card("Private app")).toBeNull();
    expect(more()).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(fixture.api).toHaveBeenCalledTimes(1);
  });

  it("does not request suggestions or expose More outside the native guard", async () => {
    vi.stubGlobal("ogb", undefined);
    await render();
    expect(fixture.api).not.toHaveBeenCalled();
    expect(more()).toBeNull();
  });

  it("shows Activities from its trusted task reason and opens its existing app", async () => {
    fixture.api.mockResolvedValue(response(bot(), [suggestion("Activities", { kind: "activities-task" })], "unavailable"));
    await render();
    expect(card("Activities")?.textContent).toContain("Contribution and token usage reports");
    await act(async () => { card("Activities")!.click(); });
    expect(onOpenApps).toHaveBeenCalledWith("Activities");
  });

  it("keeps unavailable distinct from empty and retries only once after backoff", async () => {
    vi.useFakeTimers();
    fixture.api.mockResolvedValue({ ...response(bot(), [], "unavailable"), retryAfterMs: 60_000 });
    await render();
    expect(host.textContent).toContain("Suggestions are temporarily unavailable.");
    expect(host.textContent).not.toContain("No related Mini Apps.");
    expect(more()).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(59_999); });
    expect(fixture.api).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fixture.api).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(fixture.api).toHaveBeenCalledTimes(2);
  });
});

describe("Bot overview unread banner", () => {
  it("collapses unread threads into a header pill trigger by default and expands the popover on click", async () => {
    const selected: Bot = {
      ...bot(),
      unread: true,
      tasks: [
        { threadId: "scout-task", title: "Main", createdAt: 1, unread: false },
        { threadId: "bg-1", title: "Meeting 1", createdAt: 2, unread: true },
        { threadId: "bg-2", title: "Meeting 2", createdAt: 3, unread: true },
        { threadId: "run-1", title: "Routine run", createdAt: 4, unread: true, routineRunId: "r1" },
      ],
    };
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/mini-apps/suggestions") return response(selected);
      const { threadId } = JSON.parse(String(init?.body));
      return { bot: { ...selected, unread: false, tasks: selected.tasks!.map((task) => task.threadId === threadId ? { ...task, unread: false } : task) } };
    });

    await render(selected, true);
    const trigger = host.querySelector<HTMLButtonElement>("header [data-overview-activity-trigger]");
    expect(trigger).not.toBeNull();
    expect(trigger!.getAttribute("aria-expanded")).toBe("false");
    expect(trigger!.textContent).toContain("Unread threads (2)");
    // Collapsed by default: popover is not rendered in the DOM.
    expect(host.querySelector("[data-overview-activity]")).toBeNull();
    expect(host.querySelector("[data-overview-unread]")).toBeNull();

    // Open popover by clicking trigger.
    await act(async () => { trigger!.click(); });
    expect(trigger!.getAttribute("aria-expanded")).toBe("true");
    const popover = host.querySelector("[data-overview-unread]");
    expect(popover).not.toBeNull();
    expect(popover!.getAttribute("id")).toBe(trigger!.getAttribute("aria-controls"));
    expect(popover!.textContent).toContain("Unread threads (2)");

    // Clicking View threads invokes callback and closes the popover.
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-overview-view-threads]")!.click(); });
    expect(onOpenThreads).toHaveBeenCalledOnce();
    expect(host.querySelector("[data-overview-activity]")).toBeNull();

    // Re-open and verify Mark all as read clears every unread thread.
    await act(async () => { trigger!.click(); });
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-overview-mark-read]")!.click(); });
    const readCalls = fixture.api.mock.calls.filter(([path]) => path === "/api/bots/scout/read");
    expect(readCalls.map(([, init]) => JSON.parse(String(init?.body)).threadId)).toEqual(["bg-1", "bg-2", "run-1"]);
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "botPatched" }));
  });

  it("hides the activity trigger and popover when every visible conversation is read and idle", async () => {
    const quiet = bot();
    fixture.api.mockResolvedValue(response(quiet));
    await render(quiet, true);
    expect(host.querySelector("[data-overview-activity-trigger]")).toBeNull();
    expect(host.querySelector("[data-overview-unread]")).toBeNull();
    expect(host.querySelector("[data-overview-activity]")).toBeNull();
    expect(host.querySelector("[data-overview-view-threads]")).toBeNull();
  });

  it("shows a header View threads button when a bot has multiple open threads even with no unread or background activity", async () => {
    const multi: Bot = {
      ...bot(),
      unread: false,
      tasks: [
        { threadId: "scout-task", title: "Main", createdAt: 1, unread: false },
        { threadId: "side-1", title: "Side investigation", createdAt: 2, unread: false },
      ],
    };
    fixture.api.mockResolvedValue(response(multi));
    await render(multi, true);
    expect(host.querySelector("[data-overview-activity-trigger]")).toBeNull();
    const viewThreads = host.querySelector<HTMLButtonElement>("[data-overview-view-threads]");
    expect(viewThreads).not.toBeNull();
    expect(viewThreads!.textContent).toContain("View threads");
    await act(async () => { viewThreads!.click(); });
    expect(onOpenThreads).toHaveBeenCalledTimes(1);
  });

  it("closes the activity popover on outside click, Escape key, thread jump, and bot switch", async () => {
    const active: Bot = {
      ...bot(),
      unread: false,
      tasks: [
        { threadId: "scout-task", title: "Main", createdAt: 1, unread: false },
        { threadId: "bg-wait", title: "Approve deploy", createdAt: 2, unread: false, busy: true, activity: "waiting-on-you" },
        { threadId: "bg-work", title: "Audit Mini Apps", createdAt: 3, unread: false, busy: true, activity: "working" },
      ],
    };
    fixture.api.mockResolvedValue(response(active));

    await render(active, true);
    const trigger = host.querySelector<HTMLButtonElement>("[data-overview-activity-trigger]")!;
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.textContent).toContain("Other activity (2)");
    expect(host.querySelector("[data-overview-activity]")).toBeNull();

    // Open popover and verify background threads are listed.
    await act(async () => { trigger.click(); });
    const card = host.querySelector("[data-overview-activity]");
    expect(card).not.toBeNull();
    expect(host.querySelector("[data-overview-unread]")).toBeNull();
    expect(card!.textContent).toContain("Other activity (2)");
    expect(card!.textContent).toContain("Approve deploy");
    expect(card!.textContent).toContain("Audit Mini Apps");

    // Outside pointerdown closes the popover.
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(host.querySelector("[data-overview-activity]")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    // Re-open, then Escape closes the popover and returns focus to the trigger.
    await act(async () => { trigger.click(); });
    expect(host.querySelector("[data-overview-activity]")).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(host.querySelector("[data-overview-activity]")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Re-open and jump to a waiting thread (dispatches focusWait: true and closes popover).
    await act(async () => { trigger.click(); });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-overview-activity-thread="bg-wait"]')!.click();
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "switchTask",
      botId: "scout",
      threadId: "bg-wait",
      focusWait: true,
    });
    expect(host.querySelector("[data-overview-activity]")).toBeNull();

    // Re-open and jump to a working thread.
    await act(async () => { trigger.click(); });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-overview-activity-thread="bg-work"]')!.click();
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "switchTask",
      botId: "scout",
      threadId: "bg-work",
    });
    expect(host.querySelector("[data-overview-activity]")).toBeNull();

    // Re-open and switch to a different bot -> popover resets to collapsed.
    await act(async () => { trigger.click(); });
    expect(host.querySelector("[data-overview-activity]")).not.toBeNull();
    const otherBot: Bot = {
      ...active,
      id: "other",
      name: "Other",
      threadId: "other-main",
      tasks: [
        { threadId: "other-main", title: "Main", createdAt: 1, unread: false },
        { threadId: "other-bg", title: "Other task", createdAt: 2, unread: true },
      ],
    };
    fixture.api.mockResolvedValue(response(otherBot));
    await render(otherBot, true);
    expect(host.querySelector("[data-overview-activity]")).toBeNull();
    expect(host.querySelector("[data-overview-activity-trigger]")!.getAttribute("aria-expanded")).toBe("false");
  });
});
