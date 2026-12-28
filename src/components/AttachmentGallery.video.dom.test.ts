// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { revokeMediaBlobCache } from "@/lib/pwa-config";
import { setActivePwaAuth } from "@/lib/pwa-transport";
import { AttachmentGallery } from "./AttachmentGallery";

const message = { threadId: "thread-one", messageId: "message-two" };
const file = { path: "/workspace/trip.mov", name: "trip.mov", linked: true };
const url = `/api/threads/thread-one/messages/message-two/file?media=${"a".repeat(43)}`;

describe("a chat video the player cannot decode", () => {
  let root: Root, host: HTMLElement;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ url, mime: "video/quicktime", bytes: 300 * 1024 * 1024 }), {
      headers: { "content-type": "application/json", "x-openmausbot-media": "1" },
    })));
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    setActivePwaAuth(null);
    revokeMediaBlobCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("streams a large file, and when it will not play offers a download of the same link instead of a dead player", async () => {
    await act(async () => root.render(createElement(AttachmentGallery, { files: [file], message })));
    expect(host.textContent).toContain("Plays on request");
    expect(host.textContent).not.toContain("25 MB");
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Preview trip.mov"]')!.click());
    const video = host.querySelector("video")!;
    expect(video.getAttribute("src")).toBe(url);

    await act(async () => { video.dispatchEvent(new Event("error")); });
    expect(host.querySelector("video")).toBeNull();
    expect(host.querySelector("[role=alert]")!.textContent).toBe("This video cannot be played here. You can still save a copy.");
    const download = host.querySelector<HTMLAnchorElement>('a[aria-label="Download trip.mov"]')!;
    expect(download.getAttribute("href")).toBe(url);
    expect(download.getAttribute("download")).toBe("trip.mov");
    expect(download.textContent).toBe("Download");
  });

  it("plays inline video in remote PWA mode when CORS hides x-openmausbot-media", async () => {
    setActivePwaAuth({
      ownerKey: "owner-video-pwa",
      relayUrl: "https://relay.mxhan.com",
      token: "tok-video-1",
      deviceId: "dev-1",
      environmentId: "env-1",
      sessionId: "sess-1",
      serverName: "Mac",
      scopes: ["client"],
      pairedAt: 1,
    });
    const createdBlobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob: Blob | MediaSource) => {
      if (blob instanceof Blob) createdBlobs.push(blob);
      return "blob:https://mausbot.mxhan.com/video-1";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const target = String(input);
      if (target.endsWith("/file")) {
        return new Response(JSON.stringify({ url, mime: "video/mp4", bytes: 4096 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(new Blob(["mp4"], { type: "" }), {
        status: 200,
        headers: { "content-type": "video/mp4" },
      });
    }));

    await act(async () => root.render(createElement(AttachmentGallery, { files: [file], message })));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Preview trip.mov"]')!.click());
    await act(async () => {});

    const video = host.querySelector("video")!;
    expect(video).not.toBeNull();
    expect(video.getAttribute("src")).toBe("blob:https://mausbot.mxhan.com/video-1");
    expect(createdBlobs[0]?.type).toBe("video/mp4");
  });

  it("keeps the audio Play button available to retry when remote PWA media fetch fails", async () => {
    setActivePwaAuth({
      ownerKey: "owner-audio-pwa",
      relayUrl: "https://relay.mxhan.com",
      token: "tok-audio-1",
      deviceId: "dev-1",
      environmentId: "env-1",
      sessionId: "sess-1",
      serverName: "Mac",
      scopes: ["client"],
      pairedAt: 1,
    });
    const audioFile = { path: "/workspace/note.mp3", name: "note.mp3", linked: true };
    const audioUrl = `/api/threads/thread-one/messages/message-two/file?media=${"b".repeat(43)}`;
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:https://mausbot.mxhan.com/audio-1");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    let mediaAttempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const target = String(input);
      if (target.endsWith("/file")) {
        return new Response(JSON.stringify({ url: audioUrl, mime: "audio/mpeg", bytes: 1024 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      mediaAttempts += 1;
      if (mediaAttempts === 1) {
        return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
      }
      return new Response(new Blob(["mp3"], { type: "audio/mpeg" }), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    }));

    await act(async () => root.render(createElement(AttachmentGallery, { files: [audioFile], message })));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Play note.mp3"]')!.click());
    await act(async () => {});

    expect(host.querySelector("[role=alert]")?.textContent).toContain("cannot be played");
    const retryBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Play note.mp3"]');
    expect(retryBtn).not.toBeNull();
    expect(retryBtn!.disabled).toBe(false);

    await act(async () => retryBtn!.click());
    await act(async () => {});
    const audio = host.querySelector("audio")!;
    expect(audio).not.toBeNull();
    expect(audio.getAttribute("src")).toBe("blob:https://mausbot.mxhan.com/audio-1");
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("renews expired remote PWA video media links automatically and offers a Retry button on failure", async () => {
    setActivePwaAuth({
      ownerKey: "owner-video-renew",
      relayUrl: "https://relay.mxhan.com",
      token: "tok-video-renew",
      deviceId: "dev-1",
      environmentId: "env-1",
      sessionId: "sess-1",
      serverName: "Mac",
      scopes: ["client"],
      pairedAt: 1,
    });
    const url1 = `/api/threads/thread-one/messages/message-two/file?media=${"c".repeat(43)}`;
    const url2 = `/api/threads/thread-one/messages/message-two/file?media=${"d".repeat(43)}`;
    const url3 = `/api/threads/thread-one/messages/message-two/file?media=${"e".repeat(43)}`;
    let blobSeq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:https://mausbot.mxhan.com/vid-${++blobSeq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    let linkIssued = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const target = String(input);
      if (target.endsWith("/file")) {
        linkIssued += 1;
        const issued = linkIssued === 1 ? url1 : linkIssued === 2 ? url2 : url3;
        return new Response(JSON.stringify({ url: issued, mime: "video/mp4", bytes: 4096 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target.includes("c".repeat(43))) {
        return new Response(JSON.stringify({ error: "that video link has expired", code: "media_link_expired" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      if (target.includes("d".repeat(43))) {
        return new Response("forbidden", { status: 403, headers: { "content-type": "text/plain" } });
      }
      return new Response(new Blob(["mp4"], { type: "video/mp4" }), {
        status: 200,
        headers: { "content-type": "video/mp4" },
      });
    }));

    await act(async () => root.render(createElement(AttachmentGallery, { files: [file], message })));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Preview trip.mov"]')!.click());
    await act(async () => {});
    await act(async () => {});
    await act(async () => {});

    // First link expired -> auto-renewed to url2 (which returned 403), showing alert + Retry button.
    expect(linkIssued).toBe(2);
    expect(host.querySelector("[role=alert]")?.textContent).toContain("cannot be played");
    const retryBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Retry loading trip.mov"]')!;
    expect(retryBtn).not.toBeNull();

    // Clicking Retry requests a fresh link (url3) and plays cleanly.
    await act(async () => retryBtn.click());
    await act(async () => {});
    await act(async () => {});
    const video = host.querySelector("video")!;
    expect(video).not.toBeNull();
    expect(video.getAttribute("src")).toBe("blob:https://mausbot.mxhan.com/vid-1");
    expect(linkIssued).toBe(3);
  });
});
