// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { MediaCard as Card } from "../../shared/media-card";
import { setLocale } from "@/lib/i18n";
import { workingFileStrips } from "@/lib/media-card";
import { revokeMediaBlobCache } from "@/lib/pwa-config";
import { setActivePwaAuth, type PwaAuthRecord } from "@/lib/pwa-transport";
import { MediaRow } from "./MediaCard";
import { ChatBusyContext } from "./MessageActions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  document.body.innerHTML = "";
  setActivePwaAuth(null);
  revokeMediaBlobCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const PROMPT = "A quiet harbour at sunrise";
const making: Card = { tool: "generate_image", prompt: PROMPT, aspect: "16:9", status: "making" };
const done: Card = { ...making, status: "done", model: "gpt-image-2", width: 1536, height: 1024 };
const picture = (name: string) => ({ kind: "image" as const, path: `/store/${name}.png`, mime: "image/png" });
const row = (id: string, media: Card, attachments?: Array<ReturnType<typeof picture>>) => ({ id, kind: "text", at: 0, media, ...(attachments ? { attachments } : {}) });

async function draw(rows: ReturnType<typeof row>[], botWorking: boolean) {
  setLocale("en");
  const host = document.createElement("div");
  document.body.append(host);
  const strips = workingFileStrips(rows);
  const drawn: ReactElement[] = rows.map((message) => createElement(MediaRow, { key: message.id, message, strips, threadId: "thread" }));
  await act(async () => { createRoot(host).render(createElement(ChatBusyContext, { value: botWorking }, drawn)); });
  return host;
}

it("says what is being made, with the prompt, while the bot works", async () => {
  const host = await draw([row("a", making)], true);
  const card = host.querySelector('[data-look="media-card"]')!;
  expect(card.getAttribute("data-media-phase")).toBe("making");
  expect(card.querySelector('[role="status"]')!.textContent).toContain("Making an image…");
  expect(card.textContent).toContain(PROMPT);
  expect(card.querySelector("a[download]")).toBeNull();
});

it("shows the made image in the same card with its model, size and a download", async () => {
  const host = await draw([row("a", done, [picture("harbour")])], false);
  const card = host.querySelector('[data-look="media-card"]')!;
  expect(card.getAttribute("data-media-phase")).toBe("done");
  expect(card.querySelector("img")!.getAttribute("src")).toBe("/api/attachments/harbour.png");
  expect(card.textContent).toContain("GPT Image 2 · 1536 × 1024");
  expect(card.querySelector("a[download]")!.getAttribute("download")).toBe("a-quiet-harbour-at-sunrise.png");
  expect(card.textContent).not.toContain("Making an image");
});

it("says why in one line when nothing was made, and when the bot stopped before it finished", async () => {
  const failed = await draw([row("a", { ...making, status: "failed", reason: "OpenAI turned the request down." })], true);
  expect(failed.querySelector('[data-media-phase="failed"]')!.textContent).toBe("OpenAI turned the request down.");
  expect(failed.querySelector("figure")).toBeNull();

  const stalled = await draw([row("b", making)], false);
  expect(stalled.querySelector('[data-media-phase="stalled"]')!.textContent).toBe("The image wasn't finished.");
});

it("draws a run of working files as one strip of small pictures, never as cards", async () => {
  const frame = (n: number): Card => ({ ...done, savedAs: `board/${n}.png`, attachments: [picture(`frame-${n}`)] });
  const host = await draw([row("a", frame(1)), row("b", frame(2)), row("c", { ...making, savedAs: "board/3.png" })], true);
  expect(host.querySelectorAll('[data-look="media-strip"]')).toHaveLength(1);
  expect(host.querySelectorAll('[data-look="media-card"]')).toHaveLength(0);
  expect(host.querySelectorAll('[data-look="media-strip"] li')).toHaveLength(3);
  expect(host.querySelectorAll('[data-look="media-strip"] img')).toHaveLength(2);
  expect(host.querySelector('[data-look="media-strip"] p')!.textContent).toBe("Making working files… 2 of 3");
});

it("puts a made image in the chat's message box with Edit, and offers no Edit outside a bot's chat", async () => {
  const drafts = await import("@/lib/drafts");
  const { ChatRowsContext } = await import("./ChatView");
  setLocale("en");
  const host = document.createElement("div");
  document.body.append(host);
  const message = row("a", done, [picture("harbour")]);
  const rows = { botId: "bot", threadId: "thread" } as unknown as NonNullable<Parameters<typeof ChatRowsContext.Provider>[0]["value"]>;
  await act(async () => { createRoot(host).render(createElement(ChatRowsContext, { value: rows }, createElement(MediaRow, { message, strips: new Map(), threadId: "thread" }))); });
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-media-edit]")!.click(); });
  expect(drafts.getDraftAttachments(localStorage, "bot:bot:thread")).toEqual([
    expect.objectContaining({ kind: "image", path: "/store/harbour.png", mime: "image/png", name: "a-quiet-harbour-at-sunrise.png" }),
  ]);
  expect((await draw([row("b", done, [picture("harbour")])], false)).querySelector("[data-media-edit]")).toBeNull();
});

it("resolves ClipPlayer videos and image downloads through authenticated remote PWA transport", async () => {
  const auth: PwaAuthRecord = {
    ownerKey: "owner-media-card",
    relayUrl: "https://relay.mxhan.com",
    token: "tok-card-1",
    deviceId: "dev-1",
    environmentId: "env-1",
    sessionId: "sess-1",
    serverName: "Mac",
    scopes: ["client"],
    pairedAt: 1,
  };
  setActivePwaAuth(auth);
  let blobIndex = 0;
  const createdBlobs: Blob[] = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob: Blob | MediaSource) => {
    if (blob instanceof Blob) createdBlobs.push(blob);
    return `blob:https://mausbot.mxhan.com/card-${++blobIndex}`;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  const mediaUrl = `/api/threads/thread/messages/clip-msg/file?media=${"v".repeat(43)}`;
  const requests: Array<{ url: string; method: string; auth: string | null }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    requests.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization") });
    if (url.endsWith("/api/threads/thread/messages/clip-msg/file")) {
      // Simulate CORS hiding x-openmausbot-media while content-type: application/json remains safelisted.
      return new Response(JSON.stringify({ url: mediaUrl, mime: "video/mp4", bytes: 4096 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("?media=")) {
      return new Response(new Blob(["mp4-bytes"], { type: "" }), {
        status: 200,
        headers: { "content-type": "video/mp4" },
      });
    }
    return new Response(new Blob(["png-bytes"], { type: "image/png" }), {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  }));

  const clipCard: Card = { tool: "generate_video", prompt: "Harbour wave", aspect: "16:9", seconds: 4, status: "done", model: "veo-3", width: 1280, height: 720 };
  const clipFile = { kind: "file" as const, path: "/store/wave.mp4", mime: "video/mp4", name: "wave.mp4" };
  const host = await draw([
    { id: "clip-msg", kind: "text", at: 0, media: clipCard, attachments: [clipFile] as unknown as Array<ReturnType<typeof picture>> },
    row("img-msg", done, [picture("harbour")]),
  ], false);
  await act(async () => {});
  await act(async () => {});

  const video = host.querySelector("video")!;
  expect(video).not.toBeNull();
  expect(video.getAttribute("src")).toMatch(/^blob:https:\/\/mausbot\.mxhan\.com\/card-\d+#t=0\.1$/);
  expect(createdBlobs.some((b) => b.type === "video/mp4")).toBe(true);
  expect(requests.some((r) => r.url === `https://relay.mxhan.com${mediaUrl}` && r.auth === "Bearer tok-card-1")).toBe(true);

  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  const imgDownload = host.querySelector<HTMLAnchorElement>("a[download]")!;
  const downloadHref = imgDownload.getAttribute("href")!;
  const beforeCount = requests.length;
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  await act(async () => { imgDownload.dispatchEvent(event); });
  await act(async () => {});

  expect(event.defaultPrevented).toBe(true);
  expect(requests.slice(beforeCount).some((r) => r.url === `https://relay.mxhan.com${downloadHref}` && r.auth === "Bearer tok-card-1")).toBe(true);
  expect(clickSpy).toHaveBeenCalled();
});

it("auto-renews an expired ClipPlayer remote media link and offers Retry after a fatal error", async () => {
  const auth: PwaAuthRecord = {
    ownerKey: "owner-clip-renew",
    relayUrl: "https://relay.mxhan.com",
    token: "tok-clip-2",
    deviceId: "dev-1",
    environmentId: "env-1",
    sessionId: "sess-1",
    serverName: "Mac",
    scopes: ["client"],
    pairedAt: 1,
  };
  setActivePwaAuth(auth);
  let seq = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:https://mausbot.mxhan.com/clip-${++seq}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

  const link1 = `/api/threads/thread/messages/clip-renew/file?media=${"x".repeat(43)}`;
  const link2 = `/api/threads/thread/messages/clip-renew/file?media=${"y".repeat(43)}`;
  const link3 = `/api/threads/thread/messages/clip-renew/file?media=${"z".repeat(43)}`;
  let issued = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
    const target = String(input);
    if (target.endsWith("/file")) {
      issued += 1;
      const url = issued === 1 ? link1 : issued === 2 ? link2 : link3;
      return new Response(JSON.stringify({ url, mime: "video/mp4", bytes: 4096 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (target.includes("x".repeat(43))) {
      return new Response(JSON.stringify({ error: "expired", code: "media_link_expired" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    if (target.includes("y".repeat(43))) {
      return new Response("forbidden", { status: 403 });
    }
    return new Response(new Blob(["mp4"], { type: "video/mp4" }), {
      status: 200,
      headers: { "content-type": "video/mp4" },
    });
  }));

  const clipCard: Card = { tool: "generate_video", prompt: "Wave", aspect: "16:9", seconds: 4, status: "done", model: "veo-3", width: 1280, height: 720 };
  const clipFile = { kind: "file" as const, path: "/store/wave.mp4", mime: "video/mp4", name: "wave.mp4" };
  const host = await draw([
    { id: "clip-renew", kind: "text", at: 0, media: clipCard, attachments: [clipFile] as unknown as Array<ReturnType<typeof picture>> },
  ], false);
  await act(async () => {});
  await act(async () => {});
  await act(async () => {});

  expect(issued).toBe(2);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("cannot be played");
  const retryBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Retry loading wave.mp4"]')!;
  expect(retryBtn).not.toBeNull();

  await act(async () => { retryBtn.click(); });
  await act(async () => {});
  await act(async () => {});

  const video = host.querySelector("video")!;
  expect(video).not.toBeNull();
  expect(video.getAttribute("src")).toBe("blob:https://mausbot.mxhan.com/clip-1#t=0.1");
  expect(issued).toBe(3);
});
