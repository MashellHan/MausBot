import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isThreadUuid,
  looksLikeThreadRefUrl,
  parseBotRefUrl,
  parseThreadRefUrl,
  takePwaNotificationTargetFromLocation,
  takeThreadLinkFromLocation,
  threadRefUrl,
  threadWebRefUrl,
} from "./thread-ref-urls";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("thread-ref-urls", () => {
  it("formats custom-scheme and web thread reference URLs", () => {
    expect(threadRefUrl({ botId: "bot a", threadId: "t/1?x" })).toBe(
      "openmausbot://thread/t%2F1%3Fx?bot=bot%20a",
    );

    const web = threadWebRefUrl(
      { botId: "scout", threadId: "thread-1" },
      "https://app.example/chat?stale=1#top",
    );
    expect(web).toBe("https://app.example/chat?thread=thread-1&bot=scout");
    expect(threadWebRefUrl({ botId: "scout", threadId: "t1" }, "ftp://app.example/")).toBeNull();
    expect(threadWebRefUrl({ botId: "scout", threadId: "t1" }, "https://user:pass@app.example/")).toBeNull();
  });

  it("parses valid openmausbot://thread/ URLs and rejects malformed or unsafe variants", () => {
    expect(parseThreadRefUrl("  OPENMAUSBOT://THREAD/t-1?bot=scout  ")).toEqual({
      threadId: "t-1",
      botId: "scout",
    });
    expect(parseThreadRefUrl("openmausbot://thread/t-1")).toEqual({ threadId: "t-1" });

    expect(parseThreadRefUrl("openmausbot://thread/")).toBeNull();
    expect(parseThreadRefUrl("openmausbot://thread/a/b")).toBeNull();
    expect(parseThreadRefUrl("openmausbot://thread/t-1?bot=")).toBeNull();
    expect(parseThreadRefUrl("openmausbot://thread/t-1?bot=a&bot=b")).toBeNull();
    expect(parseThreadRefUrl("openmausbot://thread/t-1?extra=1")).toBeNull();
    expect(parseThreadRefUrl("openmausbot://thread/t-1#frag")).toBeNull();
    expect(parseThreadRefUrl("openmausbot://thread/t%001")).toBeNull();
    expect(parseThreadRefUrl(`openmausbot://thread/${"a".repeat(257)}`)).toBeNull();
    expect(parseThreadRefUrl("openmausbot://thread/bad%ZZ")).toBeNull();
    expect(parseThreadRefUrl("https://example.com/thread/t-1")).toBeNull();
  });

  it("parses valid openmausbot://bot/ URLs and rejects invalid ones", () => {
    expect(parseBotRefUrl("openmausbot://bot/scout")).toEqual({ botId: "scout" });
    expect(parseBotRefUrl("OPENMAUSBOT://BOT/bot%20one")).toEqual({ botId: "bot one" });

    expect(parseBotRefUrl("openmausbot://bot/")).toBeNull();
    expect(parseBotRefUrl("openmausbot://bot/scout?x=1")).toBeNull();
    expect(parseBotRefUrl("openmausbot://bot/scout/extra")).toBeNull();
    expect(parseBotRefUrl("openmausbot://bot/scout#hash")).toBeNull();
    expect(parseBotRefUrl("openmausbot://bot/bad%07id")).toBeNull();
    expect(parseBotRefUrl("openmausbot://thread/scout")).toBeNull();
  });

  it("detects thread-ref prefixes and UUID thread ids", () => {
    expect(looksLikeThreadRefUrl("  OpenMausBot://thread/anything#even-invalid")).toBe(true);
    expect(looksLikeThreadRefUrl("https://example.com")).toBe(false);

    expect(isThreadUuid("  550e8400-e29b-41d4-a716-446655440000 ")).toBe(true);
    expect(isThreadUuid("not-a-uuid")).toBe(false);
  });

  it("reads and strips thread links from window.location", () => {
    const replaceState = vi.fn();
    vi.stubGlobal("window", {
      location: { pathname: "/app", search: "?keep=1&thread=t%201&bot=scout", hash: "#sec" },
      history: { replaceState },
    });

    expect(takeThreadLinkFromLocation()).toBe("openmausbot://thread/t%201?bot=scout");
    expect(replaceState).toHaveBeenCalledWith(null, "", "/app?keep=1#sec");

    vi.stubGlobal("window", {
      location: { pathname: "/app", search: "?keep=1", hash: "" },
      history: { replaceState },
    });
    expect(takeThreadLinkFromLocation()).toBeNull();
  });

  it("reads and strips PWA notification targets from window.location", () => {
    const replaceState = vi.fn();
    vi.stubGlobal("window", {
      location: {
        pathname: "/",
        search: "?bot=scout&thread=t1&group=g1&notificationId=n1&other=ok",
        hash: "#h",
      },
      history: { replaceState },
    });

    expect(takePwaNotificationTargetFromLocation()).toEqual({
      botId: "scout",
      threadId: "t1",
      groupId: "g1",
      notificationId: "n1",
    });
    expect(replaceState).toHaveBeenCalledWith(null, "", "/?other=ok#h");

    const replaceState2 = vi.fn();
    vi.stubGlobal("window", {
      location: { pathname: "/", search: "?notificationId=only-notif&bot=%00bad", hash: "" },
      history: { replaceState: replaceState2 },
    });
    expect(takePwaNotificationTargetFromLocation()).toBeNull();
    expect(replaceState2).toHaveBeenCalledWith(null, "", "/");
  });
});
