// @vitest-environment happy-dom
// The / menu in the real composer: skills can be picked anywhere in a message, built-in commands only at its start.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";

const ENGINE = "claude-3f0c2b1e-9d1a-4c55-8a51-0a3a6f1e2b7c";
const dispatch = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: [bot], instances: [{
      instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: { agentsMcp: true },
    }] },
    dispatch,
  }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/use-slash-skills", () => ({
  useSlashSkills: (botIds: readonly string[] | undefined, _threadId: string, active: boolean) =>
    active && botIds?.length ? [{ name: "standup", description: "Writes the weekly standup note." }] : [],
}));
vi.mock("./CallView", () => ({ CallButton: () => null }));
const sideApi = vi.hoisted(() => vi.fn());
// Only side-question calls go to the mock; the conversation commands (/compact) still reach the stubbed fetch.
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return { ...actual, api: (path: string, init?: Parameters<typeof actual.api>[1]) => path.startsWith("/api/side-question") ? sideApi(path, init) : actual.api(path, init) };
});

import { Composer } from "./Composer";
import { currentSideQuestion, resetSideQuestion } from "@/state/side-question";

const bot: Bot = {
  id: "slash-bot", threadId: "slash-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  tasks: [{ threadId: "slash-thread", title: "Slash test", createdAt: 1 }],
  modelSelection: { instanceId: ENGINE, model: "fake" },
};
const draftId = `bot:${bot.id}:${bot.threadId}`;

describe("the / menu in the composer", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    sideApi.mockResolvedValue({});
    dispatch.mockClear();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot })));
  });

  afterEach(() => {
    resetSideQuestion();
    sideApi.mockReset();
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function fill(text: string, caret = text.length, on = draftId) {
    flushSync(() => restoreComposerDraft(on, { text, attachments: [] }));
    const input = container.querySelector("textarea")!;
    input.setSelectionRange(caret, caret);
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keyup", { key: "/", bubbles: true })));
    return input;
  }
  const press = (input: HTMLTextAreaElement, key: string) =>
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
  const options = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
  const labels = () => options().map((option) => option.querySelector(".truncate")?.textContent);

  it("offers the built-in commands and skills at the start of a message", () => {
    fill("/");
    expect(labels()).toEqual(["/goal", "/learn", "/setup", "/burst", "/btw", "/compact", "/context", "/standup"]);
  });

  it("opens the current conversation's context reading without sending a message", () => {
    const withUsage = { ...bot, tasks: [{ ...bot.tasks![0]!, usage: { turns: 1, input: 0, output: 0, costUsd: null, context: { tokens: 25_000, window: 100_000 } } }] };
    flushSync(() => root.render(createElement(Composer, { bot: withUsage })));
    const input = fill("/context");
    press(input, "Enter");
    expect(input.value).toBe("");
    expect(container.querySelector("[data-context-panel] [data-context-meter]")?.getAttribute("data-context-meter")).toBe("25");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("compacts the chosen conversation without sending a message", () => {
    const withHistory: Bot = { ...bot, messages: [{ id: "visible-leaf", role: "user", kind: "text", text: "Earlier", at: 1 }] };
    flushSync(() => root.render(createElement(Composer, { bot: withHistory })));
    const fetch = vi.fn(async () => Response.json({ ok: true }, { status: 202 }));
    vi.stubGlobal("fetch", fetch);
    const input = fill("/compact");
    press(input, "Enter");
    expect(input.value).toBe("");
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining(`/api/bots/${bot.id}/compact`), expect.objectContaining({ method: "POST", body: JSON.stringify({ threadId: bot.threadId }) }));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("leaves a reply draft in place when inspecting context", () => {
    const earlier = { id: "visible-leaf", role: "user" as const, kind: "text" as const, text: "Earlier", at: 1 };
    const onConsumeReply = vi.fn();
    flushSync(() => root.render(createElement(Composer, { bot, replyTo: earlier, onConsumeReply })));
    const input = fill("/context");
    press(input, "Enter");
    expect(input.value).toBe("");
    expect(container.textContent).toContain("Earlier");
    expect(onConsumeReply).not.toHaveBeenCalled();
  });

  it("does not request compaction while the bot is busy", () => {
    flushSync(() => root.render(createElement(Composer, { bot: { ...bot, busy: true } })));
    const fetch = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    const input = fill("/compact");
    press(input, "Enter");
    expect(input.value).toBe("/compact");
    expect(fetch.mock.calls).toEqual([]);
    expect(dispatch).toHaveBeenCalledWith({ type: "error", message: "Stop this bot's turn first" });
  });

  it("leaves a provider command with arguments in the message path", () => {
    const input = fill("/compact keep the design decisions");
    press(input, "Enter");
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", text: "/compact keep the design decisions" }));
  });

  it("leaves the conversation commands out of a blank New thread", () => {
    flushSync(() => root.render(createElement(Composer, { bot: { ...bot, tasks: [] } })));
    fill("/");
    expect(labels()).toEqual(["/goal", "/learn", "/setup", "/burst", "/btw", "/standup"]);
  });

  it("asks a /btw question beside the chat instead of sending it, even while the bot works", async () => {
    flushSync(() => root.render(createElement(Composer, { bot: { ...bot, busy: true } })));
    sideApi.mockResolvedValueOnce({ sideId: "side-1", text: "A **test** copy of the site." });
    const input = fill("/btw what is staging?");
    press(input, "Enter");
    expect(input.value).toBe("");
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("send");
    expect(sideApi).toHaveBeenCalledWith("/api/side-question", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(sideApi.mock.calls[0]![1].body)).toEqual({ botId: bot.id, threadId: bot.threadId, text: "what is staging?" });
    await vi.waitFor(() => expect(currentSideQuestion()?.status).toBe("idle"));
    const drawer = container.querySelector<HTMLElement>("[data-side-question]")!;
    expect(drawer.getAttribute("aria-label")).toBe("Side question");
    expect(drawer.textContent).toContain("what is staging?");
    expect(drawer.querySelector("strong")?.textContent).toBe("test");
    flushSync(() => drawer.querySelector<HTMLButtonElement>('[aria-label="Close side question"]')!.click());
    expect(container.querySelector("[data-side-question]")).toBeNull();
    expect(sideApi).toHaveBeenLastCalledWith("/api/side-question/side-1", expect.objectContaining({ method: "DELETE" }));
  });

  it("never steers or queues a /btw question into the working turn, on the alternate send key either", async () => {
    flushSync(() => root.render(createElement(Composer, { bot: { ...bot, busy: true } })));
    sideApi.mockResolvedValueOnce({ sideId: "side-1", text: "Yes." });
    const input = fill("/btw is this safe?");
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, metaKey: true, bubbles: true })));
    expect(input.value).toBe("");
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("send");
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("steer");
    expect(sideApi).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(currentSideQuestion()?.status).toBe("idle"));
  });

  it("opens an empty drawer on a bare /btw, also through /byb in the menu", () => {
    const input = fill("/byb");
    expect(labels()).toContain("/btw");
    press(input, "Enter");
    expect(input.value).toBe("");
    expect(sideApi).not.toHaveBeenCalled();
    const drawer = container.querySelector<HTMLElement>("[data-side-question]")!;
    expect(drawer.textContent).toContain("Ask something without adding it to this chat.");
    expect(document.activeElement).toBe(drawer.querySelector("textarea"));
  });

  it("asks a /btw question in a room: the lead answers, or the member it names, with no fork", async () => {
    const quill: Bot = { ...bot, id: "quill-bot", threadId: "quill-thread", name: "Quill", tasks: [] };
    const room: Group = {
      id: "room", threadId: "room-thread", name: "Launch", memberIds: [bot.id, quill.id],
      defaultResponder: { kind: "member", botId: bot.id }, bulletin: "", unread: false, createdAt: 1, messages: [],
    };
    const roomDraft = `group:${room.id}:${room.threadId}`;
    flushSync(() => root.render(createElement(Composer, { group: room, members: [bot, quill] })));
    expect(fill("/", 1, roomDraft) && labels()).toContain("/btw");
    sideApi.mockResolvedValueOnce({ sideId: "side-1", text: "The test copy." });
    press(fill("/btw what is staging?", undefined, roomDraft), "Enter");
    expect(JSON.parse(sideApi.mock.calls[0]![1].body)).toEqual({ botId: bot.id, threadId: room.threadId, text: "what is staging?" });
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("sendGroup");
    await vi.waitFor(() => expect(currentSideQuestion()?.status).toBe("idle"));
    let drawer = container.querySelector<HTMLElement>("[data-side-question]")!;
    expect(drawer.textContent).toContain("AtlasThe test copy.");
    expect(drawer.textContent).not.toContain("Convert to fork");

    sideApi.mockImplementation(async (_path: string, init?: { method?: string }) => init?.method === "POST" ? { sideId: "side-2", text: "Quill did." } : {});
    fill("/btw @Quill who wrote the docs?", undefined, roomDraft);
    const input = [...container.querySelectorAll("textarea")].find((field) => !field.closest("[data-side-question]"))!;
    expect(input.value).toBe("/btw @Quill who wrote the docs?");
    expect(container.querySelector("[data-side-question]")?.textContent).toContain("The test copy.");
    press(input, "Enter");
    expect(sideApi.mock.calls.slice(1).map(([path, init]) => [path, init.method])).toEqual([["/api/side-question/side-1", "DELETE"], ["/api/side-question", "POST"]]);
    expect(JSON.parse(sideApi.mock.calls.at(-1)![1].body)).toEqual({ botId: quill.id, threadId: room.threadId, text: "@Quill who wrote the docs?" });
    await vi.waitFor(() => expect(currentSideQuestion()).toMatchObject({ botId: quill.id, status: "idle" }));
    drawer = container.querySelector<HTMLElement>("[data-side-question]")!;
    expect(drawer.textContent).toContain("QuillQuill did.");
    expect(drawer.textContent).not.toContain("The test copy.");
    restoreComposerDraft(roomDraft, { text: "", attachments: [] });
  });

  it("holds a room /btw that names a shared name until one bot is picked", () => {
    const twin: Bot = { ...bot, id: "twin-bot", threadId: "twin-thread", tasks: [] };
    const room: Group = {
      id: "twins", threadId: "twins-thread", name: "Twins", memberIds: [bot.id, twin.id],
      defaultResponder: { kind: "member", botId: bot.id }, bulletin: "", unread: false, createdAt: 1, messages: [],
    };
    const roomDraft = `group:${room.id}:${room.threadId}`;
    flushSync(() => root.render(createElement(Composer, { group: room, members: [bot, twin] })));
    const input = fill(`/btw @${bot.name} summarize`, undefined, roomDraft);
    press(input, "Enter");
    expect(dispatch).toHaveBeenCalledWith({ type: "error", message: expect.stringContaining(`Two bots here are named "${bot.name}"`) });
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("sendGroup");
    expect(sideApi).not.toHaveBeenCalled();
    expect(input.value).toBe(`/btw @${bot.name} summarize`);
    restoreComposerDraft(roomDraft, { text: "", attachments: [] });
  });

  it("offers no /btw in a bot-to-bot channel", () => {
    const pair: Group = {
      id: "pair", threadId: "pair-thread", name: "Pair", memberIds: [bot.id], dm: true,
      defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages: [],
    };
    const pairDraft = `group:${pair.id}:${pair.threadId}`;
    flushSync(() => root.render(createElement(Composer, { group: pair, members: [bot] })));
    fill("/", 1, pairDraft);
    expect(labels()).not.toContain("/btw");
    restoreComposerDraft(pairDraft, { text: "", attachments: [] });
  });

  it("offers only skills after a space later in the message, and puts the pick in place", () => {
    const input = fill("write it up with /");
    expect(labels()).toEqual(["/standup"]);
    flushSync(() => options()[0]!.click());
    expect(input.value).toBe("write it up with /standup ");
  });

  it("adds no second space when text already follows the pick", () => {
    const input = fill("use /st later", "use /st".length);
    flushSync(() => options()[0]!.click());
    expect(input.value).toBe("use /standup later");
  });

  it("offers the room's shared skills in a room", () => {
    const room: Group = {
      id: "room", threadId: "room-thread", name: "Launch", memberIds: [bot.id],
      defaultResponder: { kind: "member", botId: bot.id }, bulletin: "", unread: false, createdAt: 1, messages: [],
    };
    flushSync(() => root.render(createElement(Composer, { group: room, members: [bot] })));
    const roomDraft = `group:${room.id}:${room.threadId}`;
    fill("/", 1, roomDraft);
    expect(labels()).toEqual(expect.arrayContaining(["/standup"]));
    restoreComposerDraft(roomDraft, { text: "", attachments: [] });
  });
  it("opens nothing inside a path or link", () => {
    fill("open notes/st");
    expect(options()).toEqual([]);
    fill("see https://x.test/");
    expect(options()).toEqual([]);
  });
});
