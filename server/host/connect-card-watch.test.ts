import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorCardData } from "../../shared/connector-card.ts";
import { SIGN_IN_WATCH_MS } from "../../shared/connect-link.ts";
import { createConnectCardWatch, type CardPlace } from "./connect-card-watch.ts";

function makeCard(overrides: Partial<ConnectorCardData> = {}): ConnectorCardData {
  return {
    slug: "github",
    label: "GitHub",
    description: "Connect GitHub",
    status: "authorizing",
    resumeKey: "resume-1",
    ...overrides,
  };
}

function makePlace(id = "1"): CardPlace {
  return { botId: `bot-${id}`, threadId: `thread-${id}`, messageId: `msg-${id}` };
}

describe("server/host/connect-card-watch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("ignores pressed() when the current card is not actively authorizing or mismatched", async () => {
    const read = vi.fn(async () => ({ ok: true }));
    const settle = vi.fn();
    let current: ConnectorCardData | undefined = makeCard({ status: "required" });
    const watcher = createConnectCardWatch({
      card: () => current,
      read,
      settle,
      ready: () => true,
    });

    const at = makePlace("1");
    watcher.pressed(at, { slug: "github", alias: undefined }, () => true);

    current = makeCard({ dismissed: true });
    watcher.pressed(at, { slug: "github", alias: undefined }, () => true);

    current = makeCard({ superseded: true });
    watcher.pressed(at, { slug: "github", alias: undefined }, () => true);

    current = makeCard({ resumed: true });
    watcher.pressed(at, { slug: "github", alias: undefined }, () => true);

    current = makeCard({ slug: "slack" });
    watcher.pressed(at, { slug: "github", alias: undefined }, () => true);

    current = makeCard({ alias: "work" });
    watcher.pressed(at, { slug: "github", alias: "personal" }, () => true);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it("polls every 10s during the eager 2-minute window, then slows to 30s, and stops after SIGN_IN_WATCH_MS", async () => {
    const card = makeCard();
    const read = vi.fn(async (slugs: string[]) => ({ slugs }));
    const settle = vi.fn();
    const watcher = createConnectCardWatch({
      card: () => card,
      read,
      settle,
      ready: () => true,
    });

    const at = makePlace("1");
    watcher.pressed(at, { slug: "github", alias: undefined }, () => true);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(read).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenLastCalledWith(["github"]);
    expect(settle).toHaveBeenCalledTimes(1);

    // Advance to the end of the 2-minute eager window (120s total -> 12 eager polls)
    await vi.advanceTimersByTimeAsync(110_000);
    expect(read).toHaveBeenCalledTimes(12);

    // After 2 minutes, interval switches to 30s
    await vi.advanceTimersByTimeAsync(29_999);
    expect(read).toHaveBeenCalledTimes(12);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(13);

    // Advance past SIGN_IN_WATCH_MS and ensure watching stops completely
    await vi.advanceTimersByTimeAsync(SIGN_IN_WATCH_MS);
    const totalCalls = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(read).toHaveBeenCalledTimes(totalCalls);
  });

  it("defers polling when asked() records a screen check and waits while ready() is false", async () => {
    const card = makeCard();
    let isReady = false;
    const read = vi.fn(async () => ({ checked: true }));
    const settle = vi.fn();
    const watcher = createConnectCardWatch({
      card: () => card,
      read,
      settle,
      ready: () => isReady,
    });

    const at = makePlace("1");
    watcher.pressed(at, { slug: "github", alias: undefined }, () => true);

    // Not ready -> does not call read even past 10s
    await vi.advanceTimersByTimeAsync(20_000);
    expect(read).not.toHaveBeenCalled();

    // Screen asks at t=20s, then server becomes ready -> pushes dueAt out to t=30s
    watcher.asked(at);
    isReady = true;
    await vi.advanceTimersByTimeAsync(9_999);
    expect(read).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it("batches unique slugs across multiple cards, skips stale/revoked cards after async read, and stops once settled", async () => {
    const cards = new Map<string, ConnectorCardData>([
      ["thread-1:msg-1", makeCard({ slug: "github" })],
      ["thread-2:msg-2", makeCard({ slug: "github", alias: "work" })],
      ["thread-3:msg-3", makeCard({ slug: "slack" })],
    ]);
    let resolveRead!: (value: { done: boolean }) => void;
    const read = vi.fn(() => new Promise<{ done: boolean }>((resolve) => {
      resolveRead = resolve;
    }));
    let card2Stands = true;
    const settle = vi.fn((at: CardPlace) => {
      const key = `${at.threadId}:${at.messageId}`;
      const prev = cards.get(key);
      if (prev) cards.set(key, { ...prev, status: "connected" });
    });

    const watcher = createConnectCardWatch({
      card: (at) => cards.get(`${at.threadId}:${at.messageId}`),
      read,
      settle,
      ready: () => true,
    });

    const at1 = makePlace("1");
    const at2 = makePlace("2");
    const at3 = makePlace("3");
    watcher.pressed(at1, { slug: "github", alias: undefined }, () => true);
    watcher.pressed(at2, { slug: "github", alias: "work" }, () => card2Stands);
    watcher.pressed(at3, { slug: "slack", alias: undefined }, () => true);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(["github", "slack"]);

    // While read is in flight, card2 loses permission and card3 is dismissed
    card2Stands = false;
    cards.set("thread-3:msg-3", makeCard({ slug: "slack", dismissed: true }));

    resolveRead({ done: true });
    await vi.advanceTimersByTimeAsync(0);

    // Only card1 settles; card2 & card3 are skipped and dropped
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith(at1, expect.objectContaining({ slug: "github" }), { done: true });

    // Card1 is now connected, so no further polls occur
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("handles read rejections, non-ready completion, and settle exceptions without crashing or losing the watch", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const card = makeCard();
    let isReady = true;
    const read = vi.fn()
      .mockRejectedValueOnce(new Error("upstream 503"))
      .mockImplementationOnce(async () => {
        isReady = false;
        return { state: "ok" };
      })
      .mockResolvedValueOnce({ state: "throw-once" })
      .mockResolvedValueOnce({ state: "recovered" });
    const settle = vi.fn()
      .mockImplementationOnce(() => {
        throw new Error("boom");
      })
      .mockImplementationOnce(() => undefined);

    const watcher = createConnectCardWatch({
      card: () => card,
      read,
      settle,
      ready: () => isReady,
    });

    const at = makePlace("1");
    watcher.pressed(at, { slug: "github", alias: undefined }, () => true);

    // Poll 1: read rejects -> swallowed, watch survives
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(settle).not.toHaveBeenCalled();

    // Poll 2: ready flips false before read resolves -> settle skipped
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(settle).not.toHaveBeenCalled();

    // Become ready again -> Poll 3: settle throws -> caught & logged
    isReady = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(settle).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("[connect] could not follow a sign-in started from a chat");

    // Poll 4: recovers cleanly
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(4);
    expect(settle).toHaveBeenCalledTimes(2);
  });

  it("caps watched cards at 50 by evicting the oldest watch and lets a re-press replace its prior watch", async () => {
    const cards = new Map<string, ConnectorCardData>();
    const read = vi.fn(async (slugs: string[]) => ({ slugs }));
    const settled: string[] = [];
    const watcher = createConnectCardWatch({
      card: (at) => cards.get(`${at.threadId}:${at.messageId}`),
      read,
      settle: (at) => { settled.push(at.messageId); },
      ready: () => true,
    });

    for (let i = 0; i < 51; i += 1) {
      const at = makePlace(String(i));
      const slug = `app-${i}`;
      cards.set(`${at.threadId}:${at.messageId}`, makeCard({ slug }));
      watcher.pressed(at, { slug, alias: undefined }, () => true);
    }

    // Re-press card 1 so it stays alive with a fresh clock
    const at1 = makePlace("1");
    watcher.pressed(at1, { slug: "app-1", alias: undefined }, () => true);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(settled).toHaveLength(50);
    expect(settled).not.toContain("msg-0");
    expect(settled).toContain("msg-1");
    expect(settled).toContain("msg-50");
  });
});
