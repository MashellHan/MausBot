import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_SUCH_BOT } from "../../shared/bot-read";
import { setActivePwaAuth } from "@/lib/pwa-transport";
import { ApiError } from "./api";
import { readOneBot } from "./bot-read";
import type { BotAnnouncement } from "./store";

const bot = (id: string) => ({ id, threadId: `${id}-thread`, name: id }) as BotAnnouncement;

describe("reading one bot to reconcile it", () => {
  afterEach(() => {
    setActivePwaAuth(null);
  });

  it("asks for that bot alone", async () => {
    const read = vi.fn(async (_path: string) => ({ bot: bot("scout") }) as never);
    expect(await readOneBot("scout", 200, undefined, read)).toEqual(bot("scout"));
    expect(read.mock.calls.map(([path]) => path)).toEqual(["/api/bots/scout?messages=200"]);
  });

  it("appends compact=1 on single-bot and fallback list reads in remote PWA mode", async () => {
    setActivePwaAuth({
      relayUrl: "https://relay.mxhan.com",
      environmentId: "env-1",
      sessionId: "ses-1",
      deviceId: "dev-1",
      serverName: "Mac",
      scopes: ["read", "write"],
      token: "tok",
      ownerKey: "https://relay.mxhan.com::env-1::ses-1",
      pairedAt: 1,
    });
    const read = vi.fn(async (path: string) => {
      if (path.startsWith("/api/bots/")) throw new ApiError("not found", 404, { error: "not found" });
      return { bots: [bot("scout")] } as never;
    });
    expect(await readOneBot("scout", 40, undefined, read)).toEqual(bot("scout"));
    expect(read.mock.calls.map(([path]) => path)).toEqual([
      "/api/bots/scout?messages=40&compact=1",
      "/api/bots?messages=40&compact=1",
    ]);
  });

  it("answers null for a bot the server no longer has, without reading every bot", async () => {
    const read = vi.fn(async () => { throw new ApiError(NO_SUCH_BOT, 404, { error: NO_SUCH_BOT }); });
    expect(await readOneBot("gone", 200, undefined, read)).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads the list from a server without the one-bot read", async () => {
    const read = vi.fn(async (path: string) => {
      if (path.startsWith("/api/bots/")) throw new ApiError("not found", 404, { error: "not found" });
      return { bots: [bot("other"), bot("scout")] } as never;
    });
    expect(await readOneBot("scout", 200, undefined, read)).toEqual(bot("scout"));
    expect(read.mock.calls.map(([path]) => path)).toEqual(["/api/bots/scout?messages=200", "/api/bots?messages=200"]);
  });

  it("passes any other failure on", async () => {
    const read = vi.fn(async () => { throw new ApiError("offline", 503); });
    await expect(readOneBot("scout", 200, undefined, read)).rejects.toThrow("offline");
    expect(read).toHaveBeenCalledTimes(1);
  });
});
