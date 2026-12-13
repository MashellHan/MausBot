import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerFrame } from "../../shared/wire";
import type { Bot } from "@/state/store";
import { setActivePeerId } from "./active-peer";
import {
  createLocalScopedRequest,
  createPeerScopedRequest,
  fetchOnlinePeers,
  fetchPeerBots,
  mergePeerBots,
  namespacePeerBotPayload,
  namespacePeerFrame,
  peerBotHasConversation,
  peerBotToStoreBot,
  shouldIncludePeerBot,
  type PeerBotSummary,
} from "./peer-bots";

function makeSummary(patch: Partial<PeerBotSummary> = {}): PeerBotSummary {
  return {
    id: "scout",
    peerId: "peer-1",
    peerName: "Studio Mac",
    name: "Scout",
    ...patch,
  };
}

function makeBot(patch: Partial<Bot> = {}): Bot {
  return {
    id: "scout",
    threadId: "thread-1",
    name: "Scout",
    title: "",
    description: "",
    color: "green",
    notifications: true,
    unread: false,
    busy: false,
    modelSelection: { instanceId: "claude", model: "sonnet" },
    messages: [],
    ...patch,
  } as unknown as Bot;
}

afterEach(() => {
  setActivePeerId(null);
  vi.restoreAllMocks();
});

describe("shouldIncludePeerBot", () => {
  it("omits untouched default bots without conversation", () => {
    expect(shouldIncludePeerBot({ defaultBot: true, hasConversation: false })).toBe(false);
    expect(shouldIncludePeerBot({ defaultBot: true, hasConversation: undefined })).toBe(false);
  });

  it("includes default bots with conversation and all non-default bots", () => {
    expect(shouldIncludePeerBot({ defaultBot: true, hasConversation: true })).toBe(true);
    expect(shouldIncludePeerBot({ defaultBot: false, hasConversation: false })).toBe(true);
    expect(shouldIncludePeerBot({ defaultBot: undefined, hasConversation: undefined })).toBe(true);
  });
});

describe("peerBotToStoreBot", () => {
  it("maps summary fields and falls back on invalid color, mascot, or activity", () => {
    const bot = peerBotToStoreBot(
      makeSummary({
        section: "  Research  ",
        title: "Lead",
        color: "neon-invalid",
        mascotBody: "unknown-body",
        mascotFaceColor: "unknown-face",
        activity: "unexpected-activity",
        unread: 2,
        busy: true,
        defaultBot: true,
        threadId: "t-remote",
      }),
    );

    expect(bot.id).toBe("peer:peer-1:scout");
    expect(bot.peerId).toBe("peer-1");
    expect(bot.peerBotId).toBe("scout");
    expect(bot.peerName).toBe("Studio Mac");
    expect(bot.section).toBe("Research");
    expect(bot.title).toBe("Lead");
    expect(bot.color).toBe("green");
    expect(bot.mascotBody).toBeNull();
    expect(bot.mascotFaceColor).toBeNull();
    expect(bot.activity).toBeUndefined();
    expect(bot.unread).toBe(true);
    expect(bot.busy).toBe(true);
    expect(bot.defaultBot).toEqual({});
    expect(bot.threadId).toBe("t-remote");
    expect(bot.notifications).toBe(true);
    expect(bot.modelSelection).toEqual({ instanceId: "", model: "" });
    expect(bot.messages).toEqual([]);
  });

  it("accepts valid color, mascot, and activity while preserving existing bot fields", () => {
    const existing = makeBot({
      id: "peer:peer-1:scout",
      peerId: "peer-1",
      title: "Existing Title",
      description: "Existing description",
      chiefOfStaff: true,
      threadId: "t-existing",
      defaultBot: { enabled: true } as Bot["defaultBot"],
      notifications: false,
      modelSelection: { instanceId: "codex", model: "gpt-5" },
      messages: [{ id: "m1" }] as Bot["messages"],
    });

    const bot = peerBotToStoreBot(
      makeSummary({
        section: "   ",
        color: "blue",
        mascotBody: "circle",
        mascotFaceColor: "white",
        activity: "waiting-on-you",
        threadId: "t-summary",
        defaultBot: true,
      }),
      existing,
    );

    expect(bot.section).toBeUndefined();
    expect(bot.color).toBe("blue");
    expect(bot.mascotBody).toBe("circle");
    expect(bot.mascotFaceColor).toBe("white");
    expect(bot.activity).toBe("waiting-on-you");
    expect(bot.title).toBe("Existing Title");
    expect(bot.description).toBe("Existing description");
    expect(bot.chiefOfStaff).toBe(true);
    expect(bot.threadId).toBe("t-existing");
    expect(bot.defaultBot).toEqual({ enabled: true });
    expect(bot.notifications).toBe(false);
    expect(bot.modelSelection).toEqual({ instanceId: "codex", model: "gpt-5" });
    expect(bot.messages).toEqual([{ id: "m1" }]);
  });
});

describe("mergePeerBots", () => {
  it("keeps local bots, filters empty default peer bots, and preserves existing peer state", () => {
    const localBot = makeBot({ id: "local-1", name: "Local" });
    const existingPeer = makeBot({
      id: "peer:peer-1:scout",
      peerId: "peer-1",
      peerBotId: "scout",
      messages: [{ id: "m1" }] as Bot["messages"],
    });
    const stalePeer = makeBot({
      id: "peer:peer-1:removed",
      peerId: "peer-1",
      peerBotId: "removed",
    });

    const merged = mergePeerBots(
      [localBot, existingPeer, stalePeer],
      [
        makeSummary({ id: "scout", name: "Scout Updated" }),
        makeSummary({ id: "empty-default", defaultBot: true, hasConversation: false }),
        makeSummary({ id: "active-default", defaultBot: true, hasConversation: true }),
      ],
    );

    expect(merged.map((b) => b.id)).toEqual(["local-1", "peer:peer-1:scout", "peer:peer-1:active-default"]);
    expect(merged[1].name).toBe("Scout Updated");
    expect(merged[1].messages).toEqual([{ id: "m1" }]);
  });
});

describe("peerBotHasConversation", () => {
  it("returns true when bot has messages or multiple tasks", () => {
    expect(peerBotHasConversation({ messages: [], tasks: [] })).toBe(false);
    expect(peerBotHasConversation({ messages: [], tasks: [{ threadId: "t1" }] as Bot["tasks"] })).toBe(false);
    expect(peerBotHasConversation({ messages: [{ id: "m1" }] as Bot["messages"], tasks: [] })).toBe(true);
    expect(
      peerBotHasConversation({
        messages: [],
        tasks: [{ threadId: "t1" }, { threadId: "t2" }] as Bot["tasks"],
      }),
    ).toBe(true);
  });
});

describe("namespacePeerBotPayload", () => {
  it("namespaces raw bot payloads and preserves already-namespaced store IDs", () => {
    const raw = namespacePeerBotPayload("peer-1", "Studio Mac", makeBot({ id: "scout" }));
    expect(raw.id).toBe("peer:peer-1:scout");
    expect(raw.peerId).toBe("peer-1");
    expect(raw.peerBotId).toBe("scout");
    expect(raw.peerName).toBe("Studio Mac");

    const alreadyNamespaced = namespacePeerBotPayload(
      "peer-other",
      "Studio Mac",
      makeBot({ id: "peer:peer-2:scout", peerBotId: "ignored" }),
    );
    expect(alreadyNamespaced.id).toBe("peer:peer-2:scout");
    expect(alreadyNamespaced.peerId).toBe("peer-2");
    expect(alreadyNamespaced.peerBotId).toBe("scout");
    expect(alreadyNamespaced.peerName).toBe("Studio Mac");
  });
});

describe("namespacePeerFrame", () => {
  it("namespaces bot frames and strips any prior peer prefix", () => {
    const botFrame = {
      kind: "bot",
      bot: { id: "peer:old-peer:scout", name: "Scout" },
    } as unknown as ServerFrame;

    const result = namespacePeerFrame("peer-1", "Studio Mac", botFrame) as Extract<ServerFrame, { kind: "bot" }>;
    expect(result.bot.id).toBe("peer:peer-1:scout");
    expect((result.bot as unknown as Bot).peerId).toBe("peer-1");
    expect((result.bot as unknown as Bot).peerBotId).toBe("scout");
    expect((result.bot as unknown as Bot).peerName).toBe("Studio Mac");
  });

  it.each(["bot.deleted", "screen", "computer", "computer-control"] as const)(
    "namespaces %s frames by botId",
    (kind) => {
      const frame = { kind, botId: "scout" } as unknown as ServerFrame;
      const result = namespacePeerFrame("peer-1", "Studio Mac", frame) as { kind: string; botId: string };
      expect(result.botId).toBe("peer:peer-1:scout");
    },
  );

  it("returns unrelated frames unchanged", () => {
    const frame = { kind: "hello", version: 1 } as unknown as ServerFrame;
    expect(namespacePeerFrame("peer-1", "Studio Mac", frame)).toBe(frame);
  });
});

describe("fetchPeerBots and fetchOnlinePeers", () => {
  it("returns validated arrays and falls back to [] on malformed payloads or errors", async () => {
    expect(await fetchPeerBots(async <T>() => ({ bots: [makeSummary()] }) as unknown as T)).toHaveLength(1);
    expect(await fetchPeerBots(async <T>() => ({ bots: "bad" }) as unknown as T)).toEqual([]);
    expect(await fetchPeerBots(async () => { throw new Error("network"); })).toEqual([]);

    expect(
      await fetchOnlinePeers(async <T>() => ({
        peers: [
          { id: "p1", name: "Mac 1", local: false, online: true },
          { id: "p2", name: "Mac 2", local: false, online: false },
          { id: 123, name: "Invalid", local: false, online: true },
        ],
      }) as unknown as T),
    ).toEqual([{ id: "p1", name: "Mac 1", local: false, online: true }]);
    expect(await fetchOnlinePeers(async <T>() => ({ peers: null }) as unknown as T)).toEqual([]);
    expect(await fetchOnlinePeers(async () => { throw new Error("network"); })).toEqual([]);
  });
});

describe("createPeerScopedRequest and createLocalScopedRequest", () => {
  it("prefixes non-peer /api/ paths with peer proxy and forces local: true", async () => {
    const spy = vi.fn(async (_path: string, _init?: RequestInit & { local?: boolean }) => ({ ok: true }));
    const base = async <T>(path: string, init?: RequestInit & { local?: boolean }): Promise<T> =>
      (await spy(path, init)) as unknown as T;
    const scoped = createPeerScopedRequest(base, "peer/1");

    await scoped("/api/bots/scout", { method: "POST" });
    await scoped("/api/peers/other/proxy/api/bots", { method: "GET" });
    await scoped("/health", { method: "GET" });

    expect(spy).toHaveBeenNthCalledWith(1, "/api/peers/peer%2F1/proxy/api/bots/scout", { method: "POST", local: true });
    expect(spy).toHaveBeenNthCalledWith(2, "/api/peers/other/proxy/api/bots", { method: "GET", local: true });
    expect(spy).toHaveBeenNthCalledWith(3, "/health", { method: "GET", local: true });
  });

  it("returns original request when no active peer, or wraps with local: true when active", async () => {
    const spy = vi.fn(async (_path: string, _init?: RequestInit & { local?: boolean }) => ({ ok: true }));
    const base = async <T>(path: string, init?: RequestInit & { local?: boolean }): Promise<T> =>
      (await spy(path, init)) as unknown as T;

    setActivePeerId(null);
    expect(createLocalScopedRequest(base)).toBe(base);

    setActivePeerId("peer-1");
    const localScoped = createLocalScopedRequest(base);
    expect(localScoped).not.toBe(base);
    await localScoped("/api/bots", { method: "GET" });
    expect(spy).toHaveBeenCalledWith("/api/bots", { method: "GET", local: true });
  });
});
