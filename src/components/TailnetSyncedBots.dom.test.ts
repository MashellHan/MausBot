// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getActivePeerId, peerBotStoreId, resolvePeerApiPath, setActivePeerId } from "@/lib/active-peer";
import { liveEventsUrl, openLiveEvents } from "@/lib/live-events";
import { fetchPeerBots, mergePeerBots, namespacePeerBotPayload, shouldIncludePeerBot, type PeerBotSummary } from "@/lib/peer-bots";
import { resetTailnetAutoSyncForTest } from "@/lib/tailnet-auto-sync";
import { applyPeerSelectionOnAction, preservePeerBotsOnHydrate, reducePeerAction, startActivePeerSync } from "@/state/peer-store";
import { initialState, type Bot } from "@/state/store";
import { TailnetSyncedBots } from "./TailnetSyncedBots";

function makeLocalBot(patch: Partial<Bot> = {}): Bot {
  return {
    id: "scout",
    threadId: "t-local",
    name: "Scout",
    title: "Research",
    description: "",
    notifications: true,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "claude", model: "sonnet" },
    messages: [],
    ...patch,
  };
}

describe("Unified sidebar peer bot merging & deduplication", () => {
  it("merges remote peer bots into matching departments and omits untouched default MausBot", () => {
    const localBots = [makeLocalBot({ id: "mausbot", name: "MausBot", defaultBot: {}, section: "General" })];
    const peerBots: PeerBotSummary[] = [
      {
        id: "mausbot",
        peerId: "peer-mini2",
        peerName: "MacMini-2",
        name: "MausBot",
        section: "General",
        defaultBot: true,
        hasConversation: false,
      },
      {
        id: "bot-ops",
        peerId: "peer-mini2",
        peerName: "MacMini-2",
        name: "OpsHelper",
        section: "Operations",
        title: "Infra monitor",
        unread: 2,
        busy: true,
        activity: "working",
        defaultBot: false,
        hasConversation: true,
      },
      {
        id: "mausbot-active",
        peerId: "peer-mini3",
        peerName: "MacMini-3",
        name: "MausBot",
        section: "Engineering",
        defaultBot: true,
        hasConversation: true,
      },
    ];

    expect(shouldIncludePeerBot(peerBots[0]!)).toBe(false);
    expect(shouldIncludePeerBot(peerBots[1]!)).toBe(true);
    expect(shouldIncludePeerBot(peerBots[2]!)).toBe(true);

    const merged = mergePeerBots(localBots, peerBots);
    expect(merged.map((b) => ({ id: b.id, name: b.name, section: b.section, peerId: b.peerId }))).toEqual([
      { id: "mausbot", name: "MausBot", section: "General", peerId: undefined },
      { id: "peer:peer-mini2:bot-ops", name: "OpsHelper", section: "Operations", peerId: "peer-mini2" },
      { id: "peer:peer-mini3:mausbot-active", name: "MausBot", section: "Engineering", peerId: "peer-mini3" },
    ]);
  });

  it("gracefully returns empty list when /api/peers/bots returns 404 or non-array", async () => {
    expect(await fetchPeerBots(async () => { throw new Error("404"); })).toEqual([]);
    expect(await fetchPeerBots(async () => ({}) as never)).toEqual([]);
  });
});

describe("In-place peer selection & proxy API/SSE routing", () => {
  afterEach(() => {
    setActivePeerId(null);
  });

  it("routes /api/... and SSE URLs through /api/peers/:peerId/proxy/api/... when a remote bot is selected", () => {
    const remoteStoreId = peerBotStoreId("peer-mini2", "scout");
    const stateWithPeer = reducePeerAction(
      { ...initialState, bots: [makeLocalBot({ id: "scout" })] },
      {
        type: "peerBotsLoaded",
        peerBots: [{ id: "scout", peerId: "peer-mini2", peerName: "MacMini-2", name: "Scout Remote", section: "Ops", hasConversation: true }],
      },
    );

    const afterSelectRemote = applyPeerSelectionOnAction(
      { ...stateWithPeer, activeView: "chat", selectedId: remoteStoreId },
      { type: "select", id: remoteStoreId },
    );
    expect(afterSelectRemote.activePeerId).toBe("peer-mini2");
    expect(getActivePeerId()).toBe("peer-mini2");

    expect(resolvePeerApiPath(`/api/bots/${remoteStoreId}/messages`)).toBe("/api/peers/peer-mini2/proxy/api/bots/scout/messages");
    expect(resolvePeerApiPath("/api/threads/t-1/messages?limit=50")).toBe("/api/peers/peer-mini2/proxy/api/threads/t-1/messages?limit=50");
    // Explicit peer:<peerId>:<botId> routes to that peer even when another peer or local is active.
    expect(resolvePeerApiPath("/api/bots/peer:peer-mini3:atlas/messages", null)).toBe("/api/peers/peer-mini3/proxy/api/bots/atlas/messages");
    // Local global workspace endpoints must NEVER be forwarded to the active remote peer.
    expect(resolvePeerApiPath("/api/bots")).toBe("/api/bots");
    expect(resolvePeerApiPath("/api/bots?messages=200&tail=20")).toBe("/api/bots?messages=200&tail=20");
    expect(resolvePeerApiPath("/api/groups")).toBe("/api/groups");
    expect(resolvePeerApiPath("/api/config")).toBe("/api/config");
    expect(resolvePeerApiPath("/api/sidebar-layout")).toBe("/api/sidebar-layout");
    expect(resolvePeerApiPath("/api/sidebar-sections")).toBe("/api/sidebar-sections");
    expect(resolvePeerApiPath("/api/peers/bots")).toBe("/api/peers/bots");
    expect(resolvePeerApiPath("/api/bots/scout/messages", "peer-mini2", { local: true })).toBe("/api/bots/scout/messages");
    expect(liveEventsUrl({ since: "10" })).toContain("/api/events?");
    expect(liveEventsUrl({ since: "10", peerId: "peer-mini2" })).toContain("/api/peers/peer-mini2/proxy/api/events?");

    const afterSelectLocal = applyPeerSelectionOnAction(
      { ...afterSelectRemote, activeView: "chat", selectedId: "scout" },
      { type: "select", id: "scout" },
    );
    expect(afterSelectLocal.activePeerId).toBeNull();
    expect(getActivePeerId()).toBeNull();
    expect(resolvePeerApiPath("/api/bots/scout/messages")).toBe("/api/bots/scout/messages");
  });

  it("uses EventSource directly (skipping WebSocket upgrade) when handlers.peerId is set", () => {
    const createEventSource = vi.fn((_url: string) => ({ onopen: null, onerror: null, onmessage: null, close: vi.fn() }));
    const createWebSocket = vi.fn((_url: string) => ({ onopen: null, onerror: null, onmessage: null, close: vi.fn() }));
    const stop = openLiveEvents(
      { peerId: "peer-mini2", onFrame: vi.fn(), onSnapshotRequired: async () => true },
      { createEventSource, createWebSocket, isOnline: () => true, isVisible: () => true },
    );
    expect(createWebSocket).not.toHaveBeenCalled();
    expect(createEventSource).toHaveBeenCalledTimes(1);
    expect(createEventSource.mock.calls[0]?.[0]).toContain("/api/peers/peer-mini2/proxy/api/events?");
    stop();
  });

  it("hydrates peer bots in-place without double-namespacing and skips omitted empty default MausBot", async () => {
    const remoteScout = makeLocalBot({
      id: "scout",
      name: "Scout Remote",
      messages: [{ id: "m-1", role: "user", kind: "text", text: "hi", at: 1 }],
    });
    const emptyDefaultMausBot = makeLocalBot({
      id: "mausbot",
      name: "MausBot",
      defaultBot: {},
      messages: [],
      tasks: [{ threadId: "t-default", title: "New chat", createdAt: 1 }],
    });

    // Idempotent namespacing never produces peer:<id>:peer:<id>:...
    const once = namespacePeerBotPayload("peer-mini2", "MacMini-2", remoteScout);
    const twice = namespacePeerBotPayload("peer-mini2", "MacMini-2", once);
    expect(twice.id).toBe("peer:peer-mini2:scout");

    let state = reducePeerAction(
      { ...initialState, bots: [makeLocalBot({ id: "local-1" })] },
      {
        type: "peerBotsLoaded",
        peerBots: [{ id: "scout", peerId: "peer-mini2", peerName: "MacMini-2", name: "Scout Remote", hasConversation: true }],
      },
    );

    const hydratedBots: Bot[] = [];
    const stop = startActivePeerSync({
      peerId: "peer-mini2",
      peerName: "MacMini-2",
      read: async (path) => {
        if (path.startsWith("/api/bots")) return { bots: [remoteScout, emptyDefaultMausBot] } as never;
        return {} as never;
      },
      onBot: (bot) => {
        hydratedBots.push(bot);
        state = reducePeerAction(state, { type: "peerBotHydrated", peerId: "peer-mini2", peerName: "MacMini-2", bot });
      },
      onConfig: () => {},
      onInstances: () => {},
      onFrame: () => {},
    });
    await act(async () => {});
    stop();

    expect(hydratedBots).toHaveLength(2);
    expect(state.bots.map((b) => b.id)).toEqual(["local-1", "peer:peer-mini2:scout"]);
    expect(state.bots.find((b) => b.id === "peer:peer-mini2:scout")?.messages).toHaveLength(1);
    expect(state.bots.some((b) => b.id.includes("mausbot"))).toBe(false);
  });

  it("preserves merged peer bots across local hydrate refreshes", () => {
    const existing = [
      makeLocalBot({ id: "local-1" }),
      makeLocalBot({ id: "peer:peer-mini2:bot-1", peerId: "peer-mini2", peerBotId: "bot-1", peerName: "MacMini-2" }),
    ];
    const hydrated = preservePeerBotsOnHydrate(existing, [makeLocalBot({ id: "local-1", name: "Local Updated" })]);
    expect(hydrated.map((b) => b.id)).toEqual(["local-1", "peer:peer-mini2:bot-1"]);
  });
});

describe("TailnetSyncedBots removal of machine headers & full-page navigation", () => {
  let container: HTMLDivElement;
  let root: Root;
  const openBot = vi.fn(async () => true);

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    window.ogb = {
      tailnetSync: {
        state: vi.fn(async () => ({ v: 1, enabled: true, here: { id: "local", name: "MacBook", local: true }, peers: [] })),
        refresh: vi.fn(),
        openBot,
        onChanged: vi.fn(() => () => {}),
      },
    } as never;
    openBot.mockClear();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetTailnetAutoSyncForTest();
    vi.unstubAllGlobals();
    delete (window as { ogb?: unknown }).ogb;
  });

  it("renders no separate machine sections or badges and never calls navigateMainWindow/openBot", async () => {
    await act(async () => root.render(createElement(TailnetSyncedBots, { query: "" })));
    expect(container.textContent).toBe("");
    expect(openBot).not.toHaveBeenCalled();
  });
});
