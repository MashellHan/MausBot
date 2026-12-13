// @vitest-environment happy-dom
// Picking a bot from the @ list sends its id with the words, so the bot picked is the one reached even when another
// bot has the same name. Typed names carry no ids. The desktop app and the web app share this composer.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group } from "@/state/store";
import { failedComposerSends, forgetFailedComposerSend, markDraftEdited, restoreComposerDraft } from "@/lib/drafts";
import { POINT_LIMITS } from "../../shared/app-frame/point";
import { addPointedChip, forgetPointedChips, takePointedChips } from "@/lib/pointed-chips";
import { setTeamPeople } from "@/state/team-people";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), queued: [] as Array<{ queueId: string; text: string; pointedChips?: import("@/lib/pointed-chips").PointedChip[]; pointed?: import("../../shared/app-frame/point").PointedElement[]; mentions?: string[]; replyToId?: string; channelMode?: "chat" | "goal" }> }));
const ENGINE = "claude-3f0c2b1e-9d1a-4c55-8a51-0a3a6f1e2b7c";
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: (path: string) => (path === "/api/email" ? Promise.resolve({ state: "disconnected" }) : Promise.reject(new Error(`no ${path} here`))), useStore: () => ({
    state: { ...original.initialState, bots: [scout, analyst, chief], pendingQueued: { [room.threadId]: fixture.queued }, instances: [{
      instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: { agentsMcp: true, composioMcp: true },
    }] },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/lib/connected-apps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/connected-apps")>()),
  preloadConnectedApps: () => Promise.resolve({ authoritative: true, services: { gmail: { connected: true }, slack: { connected: true }, notion: { connected: false } } }),
}));
vi.mock("@/lib/app-catalog-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-catalog-cache")>()),
  loadAppCards: () => Promise.resolve(new Map([["gmail", { slug: "gmail", label: "Gmail", logo: null, domain: null, blurb: "" }]])),
  onAppCatalog: () => () => {},
}));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/live-call-media", () => ({ isLiveCallRunning: () => false, useLiveMedia: () => ({ phase: "idle", botId: null }) }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./GroupCallView", () => ({ GroupCallButton: () => null }));
const sideApi = vi.hoisted(() => vi.fn());
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return { ...actual, api: (path: string, init?: Parameters<typeof actual.api>[1]) => path.startsWith("/api/side-question") ? sideApi(path, init) : actual.api(path, init) };
});

import { Composer } from "./Composer";
import { currentSideQuestion, resetSideQuestion } from "@/state/side-question";

const scout: Bot = {
  id: "scout", threadId: "scout-thread", name: "Scout", title: "Support agent", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: ENGINE, model: "fake" },
};
const analyst: Bot = { ...scout, id: "quill-analyst", threadId: "analyst-thread", name: "Quill", title: "Analyst", color: "teal" };
const chief: Bot = { ...scout, id: "quill-chief", threadId: "chief-thread", name: "Quill", title: "", color: "purple", chiefOfStaff: true };
const room: Group = {
  id: "room", threadId: "room-thread", name: "Launch", memberIds: [scout.id, analyst.id, chief.id],
  defaultResponder: { kind: "member", botId: scout.id }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
};
const quiet: Group = { ...room, id: "quiet", threadId: "quiet-thread" };
const drafts = [`group:${room.id}:${room.threadId}`, `bot:${scout.id}:${scout.threadId}`, `group:${quiet.id}:${quiet.threadId}`];

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  fixture.queued = [];
  forgetPointedChips();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  for (const id of drafts) restoreComposerDraft(id, { text: "", attachments: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  for (const id of drafts) restoreComposerDraft(id, { text: "", attachments: [] });
  for (const draftId of drafts) for (const failed of failedComposerSends(draftId)) forgetFailedComposerSend(draftId, failed.id);
  forgetPointedChips();
  resetSideQuestion();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const input = () => [...container.querySelectorAll("textarea")].find((field) => !field.closest("[data-side-question]"))!;
function type(draftId: string, text: string) {
  flushSync(() => restoreComposerDraft(draftId, { text, attachments: [] }));
  input().setSelectionRange(text.length, text.length);
  flushSync(() => input().dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true })));
}
const options = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
function pick(name: string, role: string) {
  const option = options().find((one) => one.textContent?.includes(name) && one.textContent.includes(role));
  if (!option) throw new Error(`no ${name}, ${role} in the @ list: ${options().map((one) => one.textContent).join(" | ")}`);
  flushSync(() => option.click());
}
function send() {
  flushSync(() => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
}
const sent = () => fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "sendGroup" || action.type === "send");

describe("a room's @ list", () => {
  beforeEach(() => flushSync(() => root.render(createElement(Composer, { group: room, members: [scout, analyst, chief] }))));

  it("shows each Quill by its role, and sends the picked one's id", () => {
    type(drafts[0]!, "@Qu");
    expect(options().map((one) => one.textContent)).toEqual([expect.stringContaining("Analyst"), expect.stringContaining("Chief of Staff")]);
    pick("Quill", "Chief of Staff");
    expect(input().value).toBe("@Quill ");
    send();
    expect(sent()).toEqual([expect.objectContaining({ type: "sendGroup", groupId: room.id, text: "@Quill", mentions: [chief.id] })]);
  });

  it("sends a typed name with no ids, and forgets a pick once its line is sent", () => {
    type(drafts[0]!, "@Qu");
    pick("Quill", "Analyst");
    send();
    type(drafts[0]!, "@Quill check the numbers");
    send();
    expect(sent().map((action) => action.mentions)).toEqual([[analyst.id], []]);
  });

  it("keeps the pick with words a failed send hands back", () => {
    type(drafts[0]!, "@Qu");
    pick("Quill", "Chief of Staff");
    send();
    flushSync(() => sent()[0]!.onError());
    expect(input().value).toBe("@Quill ");
    send();
    expect(sent().map((action) => action.mentions)).toEqual([[chief.id], [chief.id]]);
  });
});

describe("a room's /btw", () => {
  beforeEach(() => flushSync(() => root.render(createElement(Composer, { group: room, members: [scout, analyst, chief] }))));

  it("forgets a pick once a side question takes its line", async () => {
    sideApi.mockImplementation(async (_path: string, init?: { method?: string; body?: string }) =>
      init?.method === "POST" ? { sideId: `side-${JSON.parse(init.body!).botId}`, text: "Done." } : {});
    const asked = () => sideApi.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(init.body).botId);
    type(drafts[0]!, "/btw @Qu");
    pick("Quill", "Analyst");
    type(drafts[0]!, "/btw @Quill what changed?");
    send();
    await vi.waitFor(() => expect(currentSideQuestion()?.status).toBe("idle"));
    type(drafts[0]!, "/btw and @Qu");
    pick("Quill", "Chief of Staff");
    type(drafts[0]!, "/btw and @Quill, the plan?");
    send();
    await vi.waitFor(() => expect(currentSideQuestion()?.status).toBe("idle"));
    expect(asked()).toEqual([analyst.id, chief.id]);
    expect(sent()).toEqual([]);
  });
});

describe("a one-to-one chat's @ list", () => {
  it("sends the picked teammate's id too", () => {
    flushSync(() => root.render(createElement(Composer, { bot: scout })));
    type(drafts[1]!, "ask @Qu");
    pick("Quill", "Analyst");
    send();
    expect(sent()).toEqual([expect.objectContaining({ type: "send", botId: scout.id, text: "ask @Quill", mentions: [analyst.id] })]);
  });
});

describe("a one-to-one chat's connected apps in the @ list", () => {
  const gmailOnly: Bot = { ...scout, connectorScopes: { apps: { gmail: "read" } } };

  it("lists the connected apps the bot may use under Apps, draws the pick as a mention, and sends its slug", async () => {
    flushSync(() => root.render(createElement(Composer, { bot: scout })));
    type(drafts[1]!, "@");
    await vi.waitFor(() => expect(options().map((one) => one.textContent)).toContainEqual(expect.stringContaining("GmailUse this app for this message")));
    expect([...container.querySelectorAll("[data-mention-section]")].map((heading) => heading.textContent)).toEqual(["Bots", "Apps"]);
    expect(options().map((one) => one.textContent)).not.toContain(expect.stringContaining("Notion"));
    type(drafts[1]!, "@gm");
    pick("Gmail", "Use this app");
    expect(input().value).toBe("@Gmail ");
    expect(container.querySelector(".mention-highlight")?.textContent).toBe("@Gmail");
    type(drafts[1]!, "@Gmail find the invoice");
    send();
    expect(sent()).toEqual([expect.objectContaining({ type: "send", botId: scout.id, text: "@Gmail find the invoice", apps: ["gmail"] })]);
  });

  it("leaves out an app the bot may not use, and sends no apps for it", async () => {
    flushSync(() => root.render(createElement(Composer, { bot: gmailOnly })));
    type(drafts[1]!, "@");
    await vi.waitFor(() => expect(options().map((one) => one.textContent)).toContainEqual(expect.stringContaining("GmailUse this app for this message")));
    expect(options().map((one) => one.textContent)).not.toContain(expect.stringContaining("Slack"));
    type(drafts[1]!, "@Slack post it");
    send();
    expect(sent()[0]).not.toHaveProperty("apps");
  });
});

describe("room Point recovery", () => {
  const chip = (selector: string, note: string) => ({ appId: "page", rev: 2, title: "Pricing", tag: "button", role: "button", text: selector, selector, html: `<button>${selector}</button>`, note });

  beforeEach(() => flushSync(() => root.render(createElement(Composer, { group: room, members: [scout, analyst, chief] }))));

  it("keeps failed picks in the outbox and retries the same send without taking a newer draft's picks", () => {
    addPointedChip(room.threadId, chip("original", "make it larger"));
    type(drafts[0]!, "Change this");
    send();
    const first = sent()[0]!;
    type(drafts[0]!, "New request");
    markDraftEdited(drafts[0]!);
    addPointedChip(room.threadId, chip("newer", "leave this alone"));
    flushSync(() => first.onError());
    expect(input().value).toBe("New request");
    const outbox = failedComposerSends(drafts[0]!)[0]!;
    expect(outbox).toMatchObject({ sendId: first.sendId, pointed: first.pointed });
    const current = takePointedChips(room.threadId)!;
    expect(current.pointed.map((point) => point.selector)).toEqual(["newer"]);
    current.restore();
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Retry")!;
    flushSync(() => retry.click());
    expect(sent()[1]).toMatchObject({ type: "sendGroup", sendId: first.sendId, pointed: first.pointed, pointedChips: first.pointedChips });
    flushSync(() => sent()[1]!.onError());
    expect(failedComposerSends(drafts[0]!)[0]).toMatchObject({ sendId: first.sendId, pointed: first.pointed });
  });

  it("restores queued picks and notes only after Edit's confirmed withdrawal", () => {
    addPointedChip(room.threadId, chip("original", "make it larger"));
    addPointedChip(room.threadId, chip("second", "make it blue"));
    type(drafts[0]!, "Change this");
    send();
    const first = sent()[0]!;
    fixture.queued = [{ queueId: "queued-point", text: first.text, pointedChips: first.pointedChips }];
    flushSync(() => root.render(createElement(Composer, { group: room, members: [scout, analyst, chief] })));
    const edit = [...container.querySelectorAll("button")].find((button) => button.getAttribute("aria-label")?.startsWith("Edit queued message"))!;
    flushSync(() => edit.click());
    const withdrawal = fixture.dispatch.mock.calls.at(-1)![0];
    expect(withdrawal).toMatchObject({ type: "cancelGroupQueued", groupId: room.id, queueId: "queued-point" });
    expect(takePointedChips(room.threadId)).toBeNull();
    type(drafts[0]!, "New request");
    addPointedChip(room.threadId, chip("current", "keep this note"));
    flushSync(() => withdrawal.onCancelled());
    expect(input().value).toBe("Change this\n\nNew request");
    const restored = takePointedChips(room.threadId)!;
    expect(restored.pointed.slice(0, 2)).toEqual(first.pointed);
    expect(restored.chips.map(({ selector, title, note }) => ({ selector, title, note }))).toEqual([
      { selector: "original", title: "Pricing", note: "make it larger" },
      { selector: "second", title: "Pricing", note: "make it blue" },
      { selector: "current", title: "Pricing", note: "keep this note" },
    ]);
  });

  it.each([POINT_LIMITS.perMessage - 1, POINT_LIMITS.perMessage])("keeps queued and current picks separately when %i current picks fill the limit", (beforeWithdrawal) => {
    addPointedChip(room.threadId, chip("queued", "queued note"));
    type(drafts[0]!, "Queued words");
    send();
    const first = sent()[0]!;
    for (let index = 0; index < beforeWithdrawal; index += 1) addPointedChip(room.threadId, chip(`current-${index}`, `note-${index}`));
    type(drafts[0]!, "Current words");
    fixture.queued = [{ queueId: "queued-overflow", text: first.text, pointedChips: first.pointedChips, pointed: first.pointed, mentions: [chief.id], replyToId: "original-reply", channelMode: "chat" }];
    flushSync(() => root.render(createElement(Composer, { group: room, members: [scout, analyst, chief] })));
    const edit = [...container.querySelectorAll("button")].find((button) => button.getAttribute("aria-label")?.startsWith("Edit queued message"))!;
    flushSync(() => edit.click());
    const withdrawal = fixture.dispatch.mock.calls.at(-1)![0];
    expect(withdrawal.type).toBe("cancelGroupQueued");
    expect(failedComposerSends(drafts[0]!)).toHaveLength(0);
    if (beforeWithdrawal === POINT_LIMITS.perMessage - 1) {
      type(drafts[0]!, "Current words edited while waiting");
      addPointedChip(room.threadId, chip(`current-${POINT_LIMITS.perMessage - 1}`, `note-${POINT_LIMITS.perMessage - 1}`));
    }
    flushSync(() => withdrawal.onCancelled());
    expect(input().value).toBe(beforeWithdrawal === POINT_LIMITS.perMessage - 1 ? "Current words edited while waiting" : "Current words");
    const current = takePointedChips(room.threadId)!;
    expect(current.chips).toHaveLength(POINT_LIMITS.perMessage);
    expect(current.chips.map(({ selector, note }) => [selector, note])).toEqual(
      Array.from({ length: POINT_LIMITS.perMessage }, (_, index) => [`current-${index}`, `note-${index}`]),
    );
    current.restore();
    const outbox = failedComposerSends(drafts[0]!)[0]!;
    expect(outbox).toMatchObject({ text: "Queued words", requestText: "Queued words", pointed: first.pointed, pointedChips: first.pointedChips, mentions: [chief.id], replyToId: "original-reply" });
    expect(outbox.sendId).not.toBe(first.sendId);
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Retry")!;
    flushSync(() => retry.click());
    expect(sent()[1]).toMatchObject({ type: "sendGroup", text: "Queued words", sendId: outbox.sendId, pointed: first.pointed, pointedChips: first.pointedChips, mentions: [chief.id], replyToId: "original-reply" });
  });
});

describe("a one-to-one chat's @ list", () => {
  it("sends the picked teammate's id too", () => {
    flushSync(() => root.render(createElement(Composer, { bot: scout })));
    type(drafts[1]!, "ask @Qu");
    pick("Quill", "Analyst");
    send();
    expect(sent()).toEqual([expect.objectContaining({ type: "send", botId: scout.id, text: "ask @Quill", mentions: [analyst.id] })]);
  });
});

describe("the @ list's shape", () => {
  beforeEach(() => flushSync(() => root.render(createElement(Composer, { group: quiet, members: [scout, analyst, chief] }))));
  const typeChange = (value: string) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), value);
    flushSync(() => input().dispatchEvent(new Event("input", { bubbles: true })));
  };

  it("groups its rows under Bots and Groups, calls nobody an Agent, says what @everyone does, and offers no bug report", () => {
    type(drafts[2]!, "@");
    expect([...container.querySelectorAll("[data-mention-section]")].map((heading) => heading.textContent)).toEqual(["Bots", "Groups"]);
    expect(options().map((one) => one.textContent)).toEqual([
      expect.stringContaining("Scout"), expect.stringContaining("Quill"), expect.stringContaining("Quill"), "everyoneNotify everyone in this room",
    ]);
    expect(container.textContent).not.toContain("Agent");
    expect(container.textContent).not.toContain("devs");
  });

  it("puts teammates first, under People", () => {
    const olive = { email: "olive@acme.test", name: "Olive", role: "admin", you: true as const };
    const mira = { email: "mira@acme.test", name: "Mira", role: "member" };
    flushSync(() => setTeamPeople({ people: [olive, mira], me: olive, admin: true, needsYou: [] }));
    try {
      type(drafts[2]!, "@");
      expect([...container.querySelectorAll("[data-mention-section]")].map((heading) => heading.textContent)).toEqual(["People", "Bots", "Groups"]);
      expect(options()[0]!.textContent).toContain("Mira");
    } finally {
      flushSync(() => setTeamPeople(null));
    }
  });

  it("says in one line that no one has the name typed, and Enter still sends", () => {
    type(drafts[2]!, "@Eng");
    expect(options()).toEqual([]);
    expect(container.querySelector("[data-mention-unmatched]")?.textContent).toBe("No one called “Eng” here");
    type(drafts[2]!, "@Eng team");
    expect(container.querySelector("[data-mention-unmatched]"), "a space ends the name").toBeNull();
    type(drafts[2]!, "@dev");
    expect(container.querySelector("[data-mention-unmatched]"), "@devs is typed, never offered, and is no one's name").toBeNull();
    type(drafts[2]!, "@Eng");
    send();
    expect(sent()).toEqual([expect.objectContaining({ type: "sendGroup", groupId: quiet.id, text: "@Eng" })]);
  });

  it("leaves one space after a picked name, whether the person types another or one was already there", () => {
    type(drafts[2]!, "@Sc");
    pick("Scout", "Support agent");
    expect(input().value).toBe("@Scout ");
    typeChange("@Scout  ");
    expect(input().value).toBe("@Scout ");
    typeChange("@Scout c");
    expect(input().value).toBe("@Scout c");
    flushSync(() => restoreComposerDraft(drafts[2]!, { text: "@Sc can you", attachments: [] }));
    input().setSelectionRange(3, 3);
    flushSync(() => input().dispatchEvent(new KeyboardEvent("keyup", { key: "c", bubbles: true })));
    pick("Scout", "Support agent");
    expect(input().value).toBe("@Scout can you");
  });
});
