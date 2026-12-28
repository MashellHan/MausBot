// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import { revokeMediaBlobCache } from "@/lib/pwa-config";
import { setActivePwaAuth, type PwaAuthRecord } from "@/lib/pwa-transport";
import type { PreviewImage } from "./AttachmentPreview";
import { AttachmentPreviewDialog } from "./AttachmentPreviewDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
const overlay = () => dialog()?.parentElement ?? null;
const previewImg = () => dialog()?.querySelector<HTMLImageElement>("img") ?? null;

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("ClipboardItem", undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  setActivePwaAuth(null);
  revokeMediaBlobCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(props: {
  image: PreviewImage;
  images?: PreviewImage[];
  initialIndex?: number;
  onClose?: () => void;
}) {
  const onClose = props.onClose ?? vi.fn();
  await act(async () => {
    root.render(createElement(AttachmentPreviewDialog, { ...props, onClose }));
  });
  return { onClose };
}

describe("AttachmentPreviewDialog", () => {
  it("renders a single image portal with loading state, load transition, download and open links, and close triggers", async () => {
    const trigger = document.createElement("button");
    document.body.append(trigger);
    trigger.focus();

    const image: PreviewImage = {
      src: "/api/files/diagram.png",
      name: "diagram.png",
      downloadUrl: "/api/files/diagram.png?download=1",
      downloadName: "custom-diagram.png",
      openUrl: "https://example.test/diagram.png",
    };
    const { onClose } = await mount({ image });

    try {
      const el = dialog()!;
      expect(el).not.toBeNull();
      expect(el.getAttribute("aria-modal")).toBe("true");
      expect(el.getAttribute("aria-label")).toBe(t("attach.previewAria", { name: "diagram.png" }));
      expect(document.activeElement).toBe(el);
      expect(el.textContent).toContain("diagram.png");
      expect(el.textContent).toContain(t("attach.imagePreview"));

      // Single-image mode hides previous/next controls.
      expect(el.querySelector(`[aria-label="${t("attach.previous")}"]`)).toBeNull();
      expect(el.querySelector(`[aria-label="${t("attach.next")}"]`)).toBeNull();

      // Download and open-original links carry expected attributes.
      const downloadLink = el.querySelector<HTMLAnchorElement>(`a[aria-label="${t("attach.downloadAria", { name: "diagram.png" })}"]`)!;
      expect(downloadLink.getAttribute("href")).toBe("/api/files/diagram.png?download=1");
      expect(downloadLink.getAttribute("download")).toBe("custom-diagram.png");

      const openLink = el.querySelector<HTMLAnchorElement>(`a[aria-label="${t("attach.openOriginalAria", { name: "diagram.png" })}"]`)!;
      expect(openLink.getAttribute("href")).toBe("https://example.test/diagram.png");
      expect(openLink.getAttribute("target")).toBe("_blank");
      expect(openLink.getAttribute("rel")).toBe("noreferrer");

      // Loading indicator visible until image fires load.
      expect(el.querySelector('[role="status"]')?.textContent).toContain(t("attach.imageLoading"));
      expect(previewImg()?.className).toContain("opacity-0");

      await act(async () => { previewImg()!.dispatchEvent(new Event("load")); });
      expect(el.querySelector('[role="status"]')).toBeNull();
      expect(previewImg()?.className).toContain("opacity-100");

      // Clicking inside the dialog does not close; mousedown on backdrop does.
      await act(async () => { el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
      expect(onClose).not.toHaveBeenCalled();

      await act(async () => { overlay()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
      expect(onClose).toHaveBeenCalledTimes(1);

      // Clicking the Close button invokes onClose.
      const closeButton = el.querySelector<HTMLButtonElement>(`button[aria-label="${t("attach.close")}"]`)!;
      await act(async () => { closeButton.click(); });
      expect(onClose).toHaveBeenCalledTimes(2);

      // Unmounting restores focus to the element active before opening.
      act(() => { root.unmount(); });
      expect(document.activeElement).toBe(trigger);
      root = createRoot(host);
    } finally {
      trigger.remove();
    }
  });

  it("derives canonical download filename when downloadName is omitted and hides optional action links when absent", async () => {
    const withCanonical: PreviewImage = {
      src: "/api/files/pic.webp",
      name: "Photo",
      downloadUrl: "/api/files/pic.webp",
    };
    await mount({ image: withCanonical });

    const downloadLink = dialog()!.querySelector<HTMLAnchorElement>(`a[aria-label="${t("attach.downloadAria", { name: "Photo" })}"]`)!;
    expect(downloadLink.getAttribute("download")).toBe("Photo.webp");
    expect(dialog()!.querySelector(`a[aria-label="${t("attach.openOriginalAria", { name: "Photo" })}"]`)).toBeNull();

    await mount({ image: { src: "/api/files/bare.png", name: "bare.png" } });
    expect(dialog()!.querySelector('a[download]')).toBeNull();
    expect(dialog()!.querySelector('a[target="_blank"]')).toBeNull();
  });

  it("navigates across multiple images with clamped initialIndex, buttons, and keyboard arrows, and closes on Escape", async () => {
    const images: PreviewImage[] = [
      { src: "/api/files/1.png", name: "one.png" },
      { src: "/api/files/2.png", name: "two.png" },
      { src: "/api/files/3.png", name: "three.png" },
    ];
    const onClose = vi.fn();
    await mount({ image: images[0]!, images, initialIndex: 99, onClose });

    // initialIndex is clamped to the last valid item (3 of 3).
    expect(dialog()!.textContent).toContain("three.png");
    expect(dialog()!.textContent).toContain(t("attach.position", { index: 3, count: 3 }));
    expect(previewImg()?.getAttribute("src")).toBe("/api/files/3.png");

    // Next wraps from 3 -> 1.
    const nextBtn = dialog()!.querySelector<HTMLButtonElement>(`button[aria-label="${t("attach.next")}"]`)!;
    await act(async () => { nextBtn.click(); });
    expect(dialog()!.textContent).toContain("one.png");
    expect(dialog()!.textContent).toContain(t("attach.position", { index: 1, count: 3 }));

    // Previous wraps from 1 -> 3.
    const prevBtn = dialog()!.querySelector<HTMLButtonElement>(`button[aria-label="${t("attach.previous")}"]`)!;
    await act(async () => { prevBtn.click(); });
    expect(dialog()!.textContent).toContain("three.png");

    // ArrowLeft and ArrowRight navigate and prevent default.
    const leftEvent = new KeyboardEvent("keydown", { key: "ArrowLeft", cancelable: true });
    await act(async () => { window.dispatchEvent(leftEvent); });
    expect(leftEvent.defaultPrevented).toBe(true);
    expect(dialog()!.textContent).toContain("two.png");

    const rightEvent = new KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true });
    await act(async () => { window.dispatchEvent(rightEvent); });
    expect(rightEvent.defaultPrevented).toBe(true);
    expect(dialog()!.textContent).toContain("three.png");

    // Escape closes via the latest onClose callback.
    const nextOnClose = vi.fn();
    await act(async () => {
      root.render(createElement(AttachmentPreviewDialog, { image: images[0]!, images, initialIndex: 99, onClose: nextOnClose }));
    });
    const escEvent = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    await act(async () => { window.dispatchEvent(escEvent); });
    expect(escEvent.defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(nextOnClose).toHaveBeenCalledTimes(1);
  });

  it("shows an error alert on image load failure, retries cleanly, and clears failure on navigation", async () => {
    const images: PreviewImage[] = [
      { src: "/api/files/broken.png", name: "broken.png" },
      { src: "/api/files/good.png", name: "good.png" },
    ];
    await mount({ image: images[0]!, images, initialIndex: -5 });

    // Negative initialIndex clamps to 0.
    expect(previewImg()?.getAttribute("src")).toBe("/api/files/broken.png");

    await act(async () => { previewImg()!.dispatchEvent(new Event("error")); });
    expect(previewImg()).toBeNull();
    const alert = dialog()!.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(t("attach.imageFailed"));

    // Clicking Retry mounts a fresh img element and returns to loading state.
    const retryBtn = alert!.querySelector<HTMLButtonElement>("button")!;
    await act(async () => { retryBtn.click(); });
    expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
    expect(dialog()!.querySelector('[role="status"]')).not.toBeNull();
    expect(previewImg()?.getAttribute("src")).toBe("/api/files/broken.png");

    // Failing again and navigating clears failed state for the next image.
    await act(async () => { previewImg()!.dispatchEvent(new Event("error")); });
    expect(dialog()!.querySelector('[role="alert"]')).not.toBeNull();

    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true })); });
    expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
    expect(previewImg()?.getAttribute("src")).toBe("/api/files/good.png");
  });

  it("traps Tab and Shift+Tab focus within the dialog controls", async () => {
    const image: PreviewImage = {
      src: "/api/files/focus.png",
      name: "focus.png",
      downloadUrl: "/api/files/focus.png",
      openUrl: "https://example.test/focus.png",
    };
    await mount({ image });

    const el = dialog()!;
    const focusable = [...el.querySelectorAll<HTMLElement>('button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')];
    expect(focusable.length).toBe(6);
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;

    // Shift+Tab from dialog container wraps to the last focusable element.
    expect(document.activeElement).toBe(el);
    const shiftTabFromDialog = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true });
    await act(async () => { window.dispatchEvent(shiftTabFromDialog); });
    expect(shiftTabFromDialog.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);

    // Tab from the last focusable element wraps to the first.
    const tabFromLast = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    await act(async () => { window.dispatchEvent(tabFromLast); });
    expect(tabFromLast.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    // Shift+Tab from the first focusable element wraps back to the last.
    const shiftTabFromFirst = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true });
    await act(async () => { window.dispatchEvent(shiftTabFromFirst); });
    expect(shiftTabFromFirst.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);
  });

  it("preserves focus inside the dialog and restores the original opener when images change dynamically", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();

    const first: PreviewImage = { src: "/api/files/1.png", name: "one.png" };
    const second: PreviewImage = { src: "/api/files/2.png", name: "two.png" };
    const third: PreviewImage = { src: "/api/files/3.png", name: "three.png" };

    try {
      await mount({ image: second, images: [first, second], initialIndex: 1 });
      const nextBtn = dialog()!.querySelector<HTMLButtonElement>(`button[aria-label="${t("attach.next")}"]`)!;
      nextBtn.focus();
      expect(document.activeElement).toBe(nextBtn);
      expect(previewImg()?.getAttribute("src")).toBe("/api/files/2.png");

      // Appending a new image keeps focus on the Next button and stays on two.png.
      await mount({ image: second, images: [first, second, third], initialIndex: 1 });
      expect(document.activeElement).toBe(nextBtn);
      expect(previewImg()?.getAttribute("src")).toBe("/api/files/2.png");
      expect(dialog()!.textContent).toContain(t("attach.position", { index: 2, count: 3 }));

      // Removing a preceding sibling image keeps focus on Next and tracks two.png at its new index.
      await mount({ image: second, images: [second, third], initialIndex: 0 });
      expect(document.activeElement).toBe(nextBtn);
      expect(previewImg()?.getAttribute("src")).toBe("/api/files/2.png");
      expect(dialog()!.textContent).toContain(t("attach.position", { index: 1, count: 2 }));

      // Unmounting restores focus to the original opener rather than a detached element.
      act(() => { root.unmount(); });
      expect(document.activeElement).toBe(opener);
      root = createRoot(host);
    } finally {
      opener.remove();
    }
  });

  it("advances multiple steps when ArrowRight or ArrowLeft fires repeatedly within one React batch", async () => {
    const images: PreviewImage[] = [
      { src: "/api/files/1.png", name: "one.png" },
      { src: "/api/files/2.png", name: "two.png" },
      { src: "/api/files/3.png", name: "three.png" },
      { src: "/api/files/4.png", name: "four.png" },
    ];
    await mount({ image: images[0]!, images, initialIndex: 0 });
    expect(previewImg()?.getAttribute("src")).toBe("/api/files/1.png");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true }));
    });
    expect(previewImg()?.getAttribute("src")).toBe("/api/files/3.png");
    expect(dialog()!.textContent).toContain(t("attach.position", { index: 3, count: 4 }));

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", cancelable: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", cancelable: true }));
    });
    expect(previewImg()?.getAttribute("src")).toBe("/api/files/1.png");
    expect(dialog()!.textContent).toContain(t("attach.position", { index: 1, count: 4 }));
  });

  describe("remote PWA mode", () => {
    const pwaAuth: PwaAuthRecord = {
      ownerKey: "owner-t125",
      relayUrl: "https://relay.mxhan.com",
      token: "tok-preview-1",
      deviceId: "dev-1",
      environmentId: "env-1",
      sessionId: "sess-1",
      serverName: "Mac",
      scopes: ["client"],
      pairedAt: 1,
    };

    it("resolves lightbox images via authenticated relay fetch into blob URLs and intercepts downloads", async () => {
      setActivePwaAuth(pwaAuth);
      let blobCount = 0;
      const createObjectURL = vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:https://mausbot.mxhan.com/img-${++blobCount}`);
      const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
      const calls: Array<{ url: string; auth: string | null }> = [];
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({ url: String(input), auth: headers.get("authorization") });
        return new Response(new Blob(["png-bytes"], { type: "image/png" }), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }));

      const image: PreviewImage = {
        src: "/api/attachments/shot.png",
        name: "shot.png",
        downloadUrl: "/api/attachments/shot.png?download=1",
        downloadName: "shot.png",
      };
      await mount({ image });
      await act(async () => {});

      expect(calls[0]).toEqual({
        url: "https://relay.mxhan.com/api/attachments/shot.png",
        auth: "Bearer tok-preview-1",
      });
      expect(previewImg()?.getAttribute("src")).toBe("blob:https://mausbot.mxhan.com/img-1");

      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
      const downloadLink = dialog()!.querySelector<HTMLAnchorElement>(`a[aria-label="${t("attach.downloadAria", { name: "shot.png" })}"]`)!;
      const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
      await act(async () => {
        downloadLink.dispatchEvent(clickEvent);
      });
      await act(async () => {});

      expect(clickEvent.defaultPrevented).toBe(true);
      expect(calls[1]).toEqual({
        url: "https://relay.mxhan.com/api/attachments/shot.png?download=1",
        auth: "Bearer tok-preview-1",
      });
      expect(createObjectURL).toHaveBeenCalledTimes(2);
      expect(clickSpy).toHaveBeenCalled();
      expect(revokeObjectURL).toBeDefined();
    });

    it("surfaces remote media fetch failures and recovers on Retry by clearing cache and refetching", async () => {
      setActivePwaAuth(pwaAuth);
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:https://mausbot.mxhan.com/retry-ok");
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
      let fetches = 0;
      vi.stubGlobal("fetch", vi.fn(async () => {
        fetches += 1;
        if (fetches === 1) {
          return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
        }
        return new Response(new Blob(["ok"], { type: "image/png" }), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }));

      await mount({ image: { src: "/api/attachments/flaky.png", name: "flaky.png" } });
      await act(async () => {});

      const alert = dialog()!.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain(t("attach.imageFailed"));
      expect(previewImg()).toBeNull();

      const retryBtn = alert!.querySelector<HTMLButtonElement>("button")!;
      await act(async () => { retryBtn.click(); });
      await act(async () => {});

      expect(fetches).toBe(2);
      expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
      expect(previewImg()?.getAttribute("src")).toBe("blob:https://mausbot.mxhan.com/retry-ok");
    });

    it("transparently self-heals a broken remote blob URL once when the dialog <img> fires error", async () => {
      setActivePwaAuth(pwaAuth);
      let seq = 0;
      vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:https://mausbot.mxhan.com/dlg-${++seq}`);
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
      const fetchMock = vi.fn(async () => new Response(new Blob(["ok"], { type: "image/png" }), {
        status: 200,
        headers: { "content-type": "image/png" },
      }));
      vi.stubGlobal("fetch", fetchMock);

      await mount({ image: { src: "/api/attachments/reclaimed.png", name: "reclaimed.png" } });
      await act(async () => {});
      expect(previewImg()?.getAttribute("src")).toBe("blob:https://mausbot.mxhan.com/dlg-1");

      await act(async () => { previewImg()!.dispatchEvent(new Event("error")); });
      await act(async () => {});
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
      expect(previewImg()?.getAttribute("src")).toBe("blob:https://mausbot.mxhan.com/dlg-2");
    });
  });
});
