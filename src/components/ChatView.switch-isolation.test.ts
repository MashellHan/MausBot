// @vitest-environment happy-dom
// Keeping ChatView mounted across bot switches must still isolate stateful header children so an active rename draft,
// open Share dialog or Undo toast, compaction pending indicator, or pinned menu cannot leak onto or mutate the next bot.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotAnnouncement, InstanceInfo, Message } from "@/state/store";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({
    capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } },
    ready: true,
  }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/cloud-guest")>(),
  useReactor: () => "user",
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => true, setAdvancedMode: vi.fn() }));

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}

const ADA = { email: "ada@acme.test", name: "Ada", role: "admin" };
const BOB = { email: "bob@acme.test", name: "Bob", role: "member" };
const CARA = { email: "cara@acme.test", name: "Cara", role: "member" };

const messagesFor = (bot: string): Message[] => [
  { id: `${bot}-pin`, role: "bot", kind: "text", at: 1_000, text: `Pinned note for ${bot}` },
];

const announced = (id: string, name: string, people: Record<string, "view" | "chat" | "edit">): BotAnnouncement => ({
  id,
  threadId: `${id}-thread`,
  name,
  title: "",
  description: "",
  notifications: true,
  unread: false,
  color: "green",
  createdBy: ADA.email,
  yourAccess: "edit",
  access: { everyone: "none", people },
  pinnedMessageId: `${id}-pin`,
  modelSelection: { instanceId: "test", model: "m" },
  tasks: [{
    threadId: `${id}-thread`,
    title: "Chat",
    createdAt: 1,
    approvalMode: "ask",
    pinnedMessageId: `${id}-pin`,
    usage: {
      input: 170_000,
      output: 5_000,
      costUsd: null,
      turns: 1,
      context: { tokens: 170_000, window: 200_000 },
    },
  }],
});

const requests: Array<{ method: string; path: string; body: unknown }> = [];
let resolveCompact: (() => void) | null = null;
const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));

const { setTeamPeople } = await import("@/state/team-people");
const { StoreProvider, useStore } = await import("@/state/store");
const { useStoreSelector } = await import("@/state/store-select");
const { ChatView } = await import("./ChatView");
await (await import("./lazy-screens")).ShareBotDialog.preload();

let dispatch!: ReturnType<typeof useStore>["dispatch"];
let latestState!: () => ReturnType<typeof useStore>["state"];
function Shown() {
  const store = useStore();
  dispatch = store.dispatch;
  latestState = () => store.state;
  return null;
}
function Shell() {
  const bot = useStoreSelector((state) => state.bots.find((candidate) => candidate.id === state.selectedId));
  return bot ? createElement(ChatView, { bot }) : null;
}

let host: HTMLDivElement;
let root: Root;
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const setInputValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

beforeAll(async () => {
  setTeamPeople({
    people: [{ ...ADA, you: true }, BOB, CARA],
    me: { ...ADA, you: true },
    admin: true,
    needsYou: [],
  });
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    const cleanPath = path.replace(/\?.*$/, "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path: cleanPath, body });
    if (path.startsWith("/api/bots?")) {
      return json({
        bots: [
          { ...announced("a", "Alpha", { [BOB.email]: "chat" }), messages: messagesFor("a") },
          { ...announced("b", "Beta", { [CARA.email]: "chat" }), messages: messagesFor("b") },
        ],
        groups: [],
      });
    }
    if (cleanPath === "/api/instances") {
      return json({
        instances: [{
          instanceId: "test",
          driverKind: "codex",
          displayName: "Test",
          snapshot: { state: "available" },
          models: { options: [{ id: "m", label: "Model" }] },
        } as unknown as InstanceInfo],
      });
    }
    if (cleanPath === "/api/config") {
      return json({ team: { id: "team-acme", name: "Acme" }, features: { showToolCalls: true } });
    }
    if (cleanPath === "/api/routines") return json({ routines: [], runs: [] });
    if (cleanPath === "/api/webhooks") return json({ webhooks: [], attempts: [] });
    if (method === "POST" && cleanPath.endsWith("/compact")) {
      return new Promise<Response>((done) => {
        resolveCompact = () => done(new Response(JSON.stringify({ ok: true })));
      });
    }
    return json({ ok: true, bot: {} });
  });

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(StoreProvider, null, createElement(Shown), createElement(Shell))));
  await settle();
  FixtureEventSource.opened[0]!.send({ kind: "hello", resumed: false, cursor: "run:0" });
  await settle();
});

beforeEach(async () => {
  requests.length = 0;
  resolveCompact = null;
  flushSync(() => dispatch({ type: "select", id: "a" }));
  await settle();
});

afterAll(() => {
  flushSync(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  setTeamPeople(null);
  vi.unstubAllGlobals();
});

describe("ChatView header isolation across bot switches without unmounting", () => {
  it("resets RenameTitle edit draft on bot switch so it cannot rename the newly selected bot", async () => {
    const renameButton = host.querySelector<HTMLButtonElement>('button[aria-label="Rename Alpha"]')!;
    expect(renameButton).not.toBeNull();
    flushSync(() => renameButton.click());
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Rename"]')!;
    expect(input).not.toBeNull();
    flushSync(() => setInputValue(input, "Alpha Draft"));
    expect(input.value).toBe("Alpha Draft");

    flushSync(() => dispatch({ type: "select", id: "b" }));
    await settle();

    expect(host.querySelector('input[aria-label="Rename"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Rename Beta"]')).not.toBeNull();
    expect(latestState().bots.find((bot) => bot.id === "b")?.name).toBe("Beta");
    expect(requests.filter((call) => call.path === "/api/bots/b" || call.path === "/api/bots/b/profile")).toEqual([]);
  });

  it("closes ShareBotDialog and clears UndoToast on bot switch so Undo cannot overwrite the next bot's access", async () => {
    host.querySelector<HTMLButtonElement>("[data-share-bot-button]")!.click();
    await settle();
    expect(document.querySelector("[data-share-bot]")?.getAttribute("data-share-bot")).toBe("a");

    document.querySelector<HTMLButtonElement>('[data-share-bot] button[aria-label="Bob\'s access"]')!.click();
    await settle();
    const removeItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [data-menu-key]')]
      .find((row) => row.dataset.menuKey === "remove")!;
    removeItem.click();
    await settle();

    expect(requests.some((call) => call.path === "/api/bots/a/access")).toBe(true);
    expect(document.querySelector("[data-access-toast]")).not.toBeNull();

    flushSync(() => dispatch({ type: "select", id: "b" }));
    await settle();

    expect(document.querySelector("[data-share-bot]")).toBeNull();
    expect(document.querySelector("[data-access-toast]")).toBeNull();
    expect(requests.filter((call) => call.path === "/api/bots/b/access")).toEqual([]);
  });

  it("isolates ThreadContextWarning pending compaction and PinnedMessagesMenu open state per bot/thread", async () => {
    const compactA = host.querySelector<HTMLButtonElement>('[data-testid="context-warning"] button')!;
    expect(compactA.disabled).toBe(false);
    flushSync(() => compactA.click());
    expect(compactA.disabled).toBe(true);

    const pinnedTriggerA = host.querySelector<HTMLButtonElement>("[data-pinned-menu] > button")!;
    flushSync(() => pinnedTriggerA.click());
    expect(pinnedTriggerA.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector('[data-pinned-menu] [role="menu"]')).not.toBeNull();

    flushSync(() => dispatch({ type: "select", id: "b" }));
    await settle();

    const compactB = host.querySelector<HTMLButtonElement>('[data-testid="context-warning"] button')!;
    expect(compactB.disabled).toBe(false);
    const pinnedTriggerB = host.querySelector<HTMLButtonElement>("[data-pinned-menu] > button")!;
    expect(pinnedTriggerB.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-pinned-menu] [role="menu"]')).toBeNull();

    resolveCompact?.();
    await settle();
  });
});
