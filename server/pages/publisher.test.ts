import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PublishedPageCard } from "../../shared/published-page.ts";
import type { PagesClient, PagesFailure, Published, Unpublished } from "./client.ts";
import { PublishedPageFiles } from "./owner-files.ts";
import { cardText, createPagePublisher } from "./publisher.ts";
import { PagesStore } from "./store.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeSite(dir: string, files: Record<string, string> = { "index.html": "<h1>Hello</h1>" }): string {
  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

function makeFixture(options: {
  pageOrigin?: () => string | null;
  liveRoots?: (botId: string, threadId: string) => readonly string[] | null;
  paused?: () => boolean;
} = {}) {
  const base = mkdtempSync(join(tmpdir(), "omb-publisher-test-"));
  tempDirs.push(base);
  const work = join(base, "work");
  const data = join(base, "data");
  mkdirSync(work, { recursive: true });
  mkdirSync(data, { recursive: true });

  const store = new PagesStore(data);
  const files = new PublishedPageFiles(join(data, "owner-pages"));
  const cards: Array<{ threadId: string; messageId: string; text: string; card: PublishedPageCard }> = [];
  const patches: Array<{ threadId: string; messageId: string; text: string; card: PublishedPageCard }> = [];
  let seq = 0;

  const clientConfirmCreatedPage = vi.fn<PagesClient["confirmCreatedPage"]>().mockResolvedValue({ ok: false, reason: "unavailable", message: "unavailable" });
  const clientPublish = vi.fn<PagesClient["publish"]>();
  const clientUnpublish = vi.fn<PagesClient["unpublish"]>();
  const client: PagesClient = {
    confirmCreatedPage: clientConfirmCreatedPage,
    publish: clientPublish,
    unpublish: clientUnpublish,
  };

  const publisher = createPagePublisher({
    client,
    store,
    files,
    pageOrigin: options.pageOrigin ?? (() => "https://home.example.test/"),
    patch: (threadId, messageId, text, card) => {
      patches.push({ threadId, messageId, text, card });
      const shown = cards.find((c) => c.threadId === threadId && c.messageId === messageId);
      if (shown) Object.assign(shown, { text, card });
    },
    ...(options.liveRoots ? { liveRoots: options.liveRoots } : {}),
    ...(options.paused ? { paused: options.paused } : {}),
  });

  const post = (threadId: string) => (text: string, card: PublishedPageCard) => {
    const messageId = `msg-${++seq}`;
    cards.push({ threadId, messageId, text, card });
    return messageId;
  };

  return { work, data, store, files, cards, patches, clientConfirmCreatedPage, clientPublish, clientUnpublish, publisher, post };
}

const PAGE_ID_1 = "page0000000000000001";
const PAGE_ID_2 = "page0000000000000002";
const PAGE_ID_3 = "page0000000000000003";
const PAGE_ID_10 = "pub00000000000000010";
const PAGE_ID_20 = "pub00000000000000020";
const PAGE_ID_99 = "pub00000000000000099";

describe("cardText", () => {
  it("formats limit, unpublished, uncertain, owner-only, and public cards", () => {
    expect(cardText({ state: "limit", title: "Demo" })).toBe("This account's pages are used up.");
    expect(cardText({ state: "limit", title: "Demo", message: "Upgrade to add more." })).toBe("Upgrade to add more.");
    expect(cardText({ state: "unpublished", title: "Demo", pageId: "abc12345" })).toBe("Unpublished “Demo”. Its link no longer opens.");
    expect(cardText({ state: "live", title: "Demo", pageId: "abc12345", url: "https://p.example/", uncertain: true }))
      .toBe("“Demo” may be live: https://p.example/. Unpublish it to remove it.");
    expect(cardText({ state: "live", title: "Demo", pageId: "abc12345", url: "https://home/api/published-pages/abc12345/", visibility: "owner" }))
      .toBe("“Demo” is published for you: https://home/api/published-pages/abc12345/. Only you can open it.");
    expect(cardText({ state: "live", title: "Demo", pageId: "abc12345", url: "https://p.example/", usage: { pages: 2, limit: 5 } }))
      .toBe("Published “Demo”: https://p.example/ (2 of 5 pages)");
  });
});

describe("createPagePublisher", () => {
  it("validates required title, pageId format, and path outside bot roots", async () => {
    const f = makeFixture();
    writeSite(join(f.work, "site"));

    const emptyTitle = await f.publisher.publish({
      botId: "b1",
      threadId: "t1",
      path: "site",
      title: "   ",
      roots: [f.work],
      post: f.post("t1"),
    });
    expect(emptyTitle).toEqual({ status: 400, text: "title is required: a short name for the page." });

    const badPageId = await f.publisher.publish({
      botId: "b1",
      threadId: "t1",
      path: "site",
      title: "Report",
      pageId: "../bad!",
      roots: [f.work],
      post: f.post("t1"),
    });
    expect(badPageId.status).toBe(400);
    expect(badPageId.text).toContain("page_id");

    const outsideFile = join(f.work, "..", "outside.html");
    writeFileSync(outsideFile, "<h1>Secret</h1>", "utf8");
    const outsideRoot = await f.publisher.publish({
      botId: "b1",
      threadId: "t1",
      path: outsideFile,
      title: "Escape",
      roots: [f.work],
      post: f.post("t1"),
    });
    expect(outsideRoot.status).toBe(403);
    expect(f.clientPublish).not.toHaveBeenCalled();
  });

  it("publishes public page, handles gone-target fallback, uncertain uploads, and per-thread limit deduplication", async () => {
    const f = makeFixture();
    writeSite(join(f.work, "site"));

    // Initial public publish succeeds and records page + card.
    f.clientPublish.mockImplementationOnce(async ({ beforeUpload }): Promise<Published> => {
      beforeUpload({ pageId: PAGE_ID_1, url: `https://${PAGE_ID_1}.mausbot.page/` });
      return { ok: true, pageId: PAGE_ID_1, url: `https://${PAGE_ID_1}.mausbot.page/`, usage: { pages: 1, limit: 5 }, badge: true };
    });
    const first = await f.publisher.publish({
      botId: "b1",
      threadId: "t1",
      path: "site",
      title: "Launch Notes",
      roots: [f.work],
      post: f.post("t1"),
    });
    expect(first.status).toBe(200);
    expect(first.text).toContain(`Published “Launch Notes” at https://${PAGE_ID_1}.mausbot.page/`);
    expect(first.text).toContain("Free pages carry a small “Made with MausBot” badge.");
    expect(f.store.get(PAGE_ID_1)).not.toBeNull();

    // Republishing when remote reports "gone" forgets old target and creates a new link automatically.
    f.clientPublish
      .mockResolvedValueOnce({ ok: false, reason: "gone", message: "That page no longer exists." })
      .mockImplementationOnce(async ({ beforeUpload }): Promise<Published> => {
        beforeUpload({ pageId: PAGE_ID_2, url: `https://${PAGE_ID_2}.mausbot.page/` });
        return { ok: true, pageId: PAGE_ID_2, url: `https://${PAGE_ID_2}.mausbot.page/`, usage: { pages: 1, limit: 5 }, badge: false };
      });
    const recreated = await f.publisher.publish({
      botId: "b1",
      threadId: "t1",
      path: "site",
      title: "Launch Notes",
      roots: [f.work],
      post: f.post("t1"),
    });
    expect(recreated.status).toBe(200);
    expect(f.store.get(PAGE_ID_1)).toBeNull();
    expect(f.store.get(PAGE_ID_2)).not.toBeNull();

    // Uncertain upload posts a recovery card and keeps the uncertain record removable.
    writeSite(join(f.work, "uncertain"));
    f.clientPublish.mockResolvedValueOnce({
      ok: false,
      reason: "unavailable",
      message: "Lost connection",
      uncertain: { pageId: PAGE_ID_3, url: `https://${PAGE_ID_3}.mausbot.page/` },
    });
    const uncertain = await f.publisher.publish({
      botId: "b1",
      threadId: "t2",
      path: "uncertain",
      title: "Maybe Live",
      roots: [f.work],
      post: f.post("t2"),
    });
    expect(uncertain.status).toBe(503);
    expect(uncertain.card?.uncertain).toBe(true);
    expect(f.store.get(PAGE_ID_3)?.uncertain).toBe(true);

    // Limit failure posts limit card once per conversation, then deduplicates subsequent tries.
    writeSite(join(f.work, "overlimit"));
    const limitFailure: PagesFailure = {
      ok: false,
      reason: "limit",
      message: "Plan limit reached.",
      usage: { pages: 5, limit: 5 },
      upgrade: true,
    };
    f.clientPublish.mockResolvedValue(limitFailure);
    const limit1 = await f.publisher.publish({
      botId: "b1",
      threadId: "t3",
      path: "overlimit",
      title: "Overflow",
      roots: [f.work],
      post: f.post("t3"),
    });
    const limit2 = await f.publisher.publish({
      botId: "b1",
      threadId: "t3",
      path: "overlimit",
      title: "Overflow",
      roots: [f.work],
      post: f.post("t3"),
    });
    expect(limit1.status).toBe(402);
    expect(limit1.text).toContain("Tell the person this in your reply.");
    expect(limit2.status).toBe(402);
    expect(limit2.text).toContain("This conversation already shows it");
    expect(f.cards.filter((c) => c.threadId === "t3")).toHaveLength(1);
  });

  it("publishes owner-only pages, respects aborted calls, handles save failure, and switches visibility safely", async () => {
    const f = makeFixture();
    writeSite(join(f.work, "private-site"));

    // Aborted call stops before writing local files.
    const abort = new AbortController();
    abort.abort();
    const stopped = await f.publisher.publish({
      botId: "b1",
      threadId: "t1",
      path: "private-site",
      title: "Secret",
      visibility: "owner",
      roots: [f.work],
      post: f.post("t1"),
      call: { signal: abort.signal },
    });
    expect(stopped.status).toBe(503);
    expect(f.store.list()).toHaveLength(0);

    // Disk save failure returns 500 cleanly.
    const saveSpy = vi.spyOn(f.files, "save").mockImplementationOnce(() => {
      throw new Error("ENOSPC");
    });
    const diskFull = await f.publisher.publish({
      botId: "b1",
      threadId: "t1",
      path: "private-site",
      title: "Secret",
      visibility: "owner",
      roots: [f.work],
      post: f.post("t1"),
    });
    expect(diskFull.status).toBe(500);
    saveSpy.mockRestore();

    // Publish owner-only page via publishFiles -> stored locally, then switch to public -> removes local copy & patches card.
    const ownerRes = await f.publisher.publishFiles({
      botId: "b1",
      threadId: "t1",
      title: "Draft Board",
      visibility: "owner",
      source: "chat:draft-1",
      files: [{ path: "index.html", data: Buffer.from("<h1>Draft</h1>") }],
      post: f.post("t1"),
    });
    expect(ownerRes.status).toBe(200);
    const ownerId = ownerRes.card!.pageId!;
    expect(ownerRes.card?.url).toBe(`https://home.example.test/api/published-pages/${ownerId}/`);
    expect(f.files.has(ownerId)).toBe(true);

    // Promote owner-only page to public.
    f.clientPublish.mockResolvedValueOnce({
      ok: true,
      pageId: PAGE_ID_10,
      url: `https://${PAGE_ID_10}.mausbot.page/`,
      usage: { pages: 1, limit: 5 },
      badge: false,
    });
    const promoted = await f.publisher.publishFiles({
      botId: "b1",
      threadId: "t2",
      title: "Draft Board",
      pageId: ownerId,
      visibility: "public",
      source: "chat:draft-1",
      files: [{ path: "index.html", data: Buffer.from("<h1>Public</h1>") }],
      post: f.post("t2"),
    });
    expect(promoted.status).toBe(200);
    expect(f.files.has(ownerId)).toBe(false);
    expect(f.store.get(ownerId)).toBeNull();
    expect(f.store.get(PAGE_ID_10)).not.toBeNull();
    expect(f.patches.some((p) => p.threadId === "t1" && p.card.url === `https://${PAGE_ID_10}.mausbot.page/`)).toBe(true);

    // Demoting public back to owner-only fails closed and removes local files if remote unpublish fails.
    f.clientUnpublish.mockResolvedValueOnce({ ok: false, reason: "unavailable", message: "Worker busy" });
    const demoteFail = await f.publisher.publishFiles({
      botId: "b1",
      threadId: "t2",
      title: "Draft Board",
      pageId: PAGE_ID_10,
      visibility: "owner",
      source: "chat:draft-1",
      files: [{ path: "index.html", data: Buffer.from("<h1>Private Again</h1>") }],
      post: f.post("t2"),
    });
    expect(demoteFail.status).toBe(503);
    expect(demoteFail.text).toContain("The page could not be made owner-only");
    expect(f.files.has(PAGE_ID_10)).toBe(false);
    expect(f.store.get(PAGE_ID_10)?.visibility).toBeUndefined();
  });

  it("unpublishes by pageId or source path, validates bad inputs, and patches existing cards", async () => {
    const f = makeFixture();
    writeSite(join(f.work, "site-a"));

    expect((await f.publisher.unpublish({})).status).toBe(400);
    expect((await f.publisher.unpublish({ pageId: "bad/id" })).status).toBe(400);
    expect((await f.publisher.unpublish({ path: "site-a", botId: "b1", roots: [f.work] })).status).toBe(404);
    expect((await f.publisher.unpublish({ path: "../../nope", botId: "b1", roots: [f.work] })).status).toBe(404);

    // Owner-only unpublish removes local files without calling remote client.
    const ownerRes = await f.publisher.publish({
      botId: "b1",
      threadId: "t1",
      path: "site-a",
      title: "Private Notes",
      visibility: "owner",
      roots: [f.work],
      post: f.post("t1"),
    });
    const ownerId = ownerRes.card!.pageId!;
    const tookDownOwner = await f.publisher.unpublish({ path: "site-a", botId: "b1", roots: [f.work] });
    expect(tookDownOwner.status).toBe(200);
    expect(f.files.has(ownerId)).toBe(false);
    expect(f.store.get(ownerId)).toBeNull();
    expect(f.clientUnpublish).not.toHaveBeenCalled();
    expect(f.patches.at(-1)?.card.state).toBe("unpublished");

    // Public unpublish propagates remote failure, and treats "gone" as 200 already taken down.
    f.clientPublish.mockResolvedValueOnce({
      ok: true,
      pageId: PAGE_ID_20,
      url: `https://${PAGE_ID_20}.mausbot.page/`,
      usage: { pages: 1, limit: 5 },
      badge: false,
    });
    await f.publisher.publish({
      botId: "b1",
      threadId: "t1",
      path: "site-a",
      title: "Public Notes",
      roots: [f.work],
      post: f.post("t1"),
    });

    f.clientUnpublish.mockResolvedValueOnce({ ok: false, reason: "rate_limited", message: "Slow down" });
    expect((await f.publisher.unpublish({ pageId: PAGE_ID_20 })).status).toBe(429);
    expect(f.store.get(PAGE_ID_20)).not.toBeNull();

    f.clientUnpublish.mockResolvedValueOnce({ ok: false, reason: "gone", message: "Already removed" } as PagesFailure);
    const alreadyGone = await f.publisher.unpublish({ pageId: PAGE_ID_20 });
    expect(alreadyGone.status).toBe(200);
    expect(alreadyGone.text).toBe("That page was already taken down.");
    expect(f.store.get(PAGE_ID_20)).toBeNull();

    f.clientUnpublish.mockResolvedValueOnce({ ok: true, pageId: PAGE_ID_99, usage: { pages: 0, limit: 5 } } as Unpublished);
    const unknownPublic = await f.publisher.unpublish({ pageId: PAGE_ID_99 });
    expect(unknownPublic.status).toBe(200);
    expect(unknownPublic.card?.usage).toEqual({ pages: 0, limit: 5 });
  });

  it("refreshes live pages when files change, skips while paused, and disables live when roots disappear", async () => {
    let paused = false;
    let allowedRoots: readonly string[] | null = null;
    const f = makeFixture({
      paused: () => paused,
      liveRoots: () => allowedRoots,
    });
    allowedRoots = [f.work];
    const site = writeSite(join(f.work, "live-site"), { "index.html": "<h1>v1</h1>" });

    const first = await f.publisher.publish({
      botId: "b1",
      threadId: "t1",
      path: "live-site",
      title: "Live Board",
      visibility: "owner",
      live: true,
      roots: [f.work],
      post: f.post("t1"),
    });
    expect(first.status).toBe(200);
    const pageId = first.card!.pageId!;
    const baseTime = f.store.get(pageId)!.updatedAt;

    // Paused skips refresh completely.
    writeFileSync(join(site, "index.html"), "<h1>v2</h1>", "utf8");
    paused = true;
    expect(await f.publisher.refreshLive(baseTime + 120_000)).toBe(0);

    // Unpaused refreshes changed files once interval has elapsed.
    paused = false;
    expect(await f.publisher.refreshLive(baseTime + 120_000)).toBe(1);
    expect(f.files.read(pageId, "index.html")?.toString("utf8")).toContain("<h1>v2</h1>");

    // No-op when files did not change.
    expect(await f.publisher.refreshLive(baseTime + 240_000)).toBe(0);

    // When bot loses access to the folder, live flag is turned off cleanly.
    allowedRoots = [];
    expect(await f.publisher.refreshLive(baseTime + 360_000)).toBe(0);
    expect(f.store.get(pageId)?.live).toBeUndefined();
  });
});
