// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import type { Attachment } from "@/lib/composer-attachments";
import { ComposerAttachments, composerImagePreviews, composerPreviewIndex } from "./ComposerAttachments";
import { previewKeyAction, wrappedImageIndex } from "./AttachmentPreview";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("composer image preview queue", () => {
  it("lists only image chips, keeps order, and skips files that have no preview yet", () => {
    const items = [
      { kind: "file", id: "f1", name: "notes.txt", path: "/tmp/notes.txt", size: 12 },
      { kind: "image", id: "i1", name: "a.png", path: "/tmp/a.png", size: 20, previewUrl: "blob:a" },
      { kind: "paste", id: "p1", text: "hello" },
      { kind: "image", id: "i2", name: "b.png", path: "", size: 20 },
      { kind: "image", id: "i3", name: "c.png", path: "/tmp/c.png", size: 20, previewUrl: "blob:c" },
    ] as Attachment[];
    expect(composerImagePreviews(items).map((image) => image.name)).toEqual(["a.png", "c.png"]);
  });

  it("selects a duplicate path by attachment id, not the first matching src", () => {
    const items = [
      { kind: "image", id: "first", name: "same.png", path: "/tmp/same.png", size: 20 },
      { kind: "image", id: "mid", name: "other.png", path: "/tmp/other.png", size: 20 },
      { kind: "image", id: "again", name: "same.png", path: "/tmp/same.png", size: 20 },
    ] as Attachment[];
    const images = composerImagePreviews(items);
    expect(images.map((image) => image.id)).toEqual(["first", "mid", "again"]);
    expect(composerPreviewIndex(images, "again")).toBe(2);
    expect(images[0]!.src).toBe(images[2]!.src);
  });

  it("drops a failed upload from the live queue so its revoked blob is not arrowable", () => {
    const open = composerImagePreviews([
      { kind: "image", id: "a", name: "a.png", path: "", size: 1, previewUrl: "blob:a" },
      { kind: "image", id: "b", name: "b.png", path: "/tmp/b.png", size: 1 },
      { kind: "image", id: "c", name: "c.png", path: "/tmp/c.png", size: 1 },
    ] as Attachment[]);
    expect(composerPreviewIndex(open, "b")).toBe(1);
    const afterFail = composerImagePreviews([
      { kind: "image", id: "b", name: "b.png", path: "/tmp/b.png", size: 1 },
      { kind: "image", id: "c", name: "c.png", path: "/tmp/c.png", size: 1 },
    ] as Attachment[]);
    expect(afterFail.map((image) => image.id)).toEqual(["b", "c"]);
    expect(composerPreviewIndex(afterFail, "a")).toBe(-1);
    expect(composerPreviewIndex(afterFail, "b")).toBe(0);
  });

  it("lets arrow keys move between several composer images", () => {
    expect(previewKeyAction("ArrowRight", 1)).toBeNull();
    expect(previewKeyAction("ArrowRight", 2)).toBe("next");
    expect(previewKeyAction("ArrowLeft", 2)).toBe("previous");
    expect(wrappedImageIndex(0, 1, 2)).toBe(1);
    expect(wrappedImageIndex(1, 1, 2)).toBe(0);
  });

  describe("live preview dialog stability", () => {
    let host: HTMLDivElement;
    let root: Root;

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
      vi.unstubAllGlobals();
    });

    it("keeps preview dialog mounted and preserves internal focus when sibling uploads finish or are removed", async () => {
      const renderItems = async (items: Attachment[]) => {
        await act(async () => {
          root.render(createElement(ComposerAttachments, {
            items,
            onAdd: vi.fn(),
            onRemove: vi.fn(),
            onChangeCitation: vi.fn(),
            onDisplayInChatBox: vi.fn(),
            notice: null,
            onNotice: vi.fn(),
            uploadImage: vi.fn(async () => null),
            listenDrop: false,
          }));
        });
      };

      const imgA: Attachment = { kind: "image", id: "a", name: "a.png", path: "/tmp/a.png", size: 10, mime: "image/png" };
      const imgB: Attachment = { kind: "image", id: "b", name: "b.png", path: "/tmp/b.png", size: 10, mime: "image/png" };
      const imgC: Attachment = { kind: "image", id: "c", name: "c.png", path: "/tmp/c.png", size: 10, mime: "image/png" };

      await renderItems([imgA, imgB]);
      const openButton = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("attach.previewAria", { name: "b.png" })}"]`)!;
      openButton.focus();
      await act(async () => { openButton.click(); });
      await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).not.toBeNull());

      const dialogEl = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
      const closeBtn = dialogEl.querySelector<HTMLButtonElement>(`button[aria-label="${t("attach.close")}"]`)!;
      closeBtn.focus();
      expect(document.activeElement).toBe(closeBtn);

      // Adding a third image updates the queue without remounting the dialog or stealing focus.
      await renderItems([imgA, imgB, imgC]);
      expect(document.body.querySelector('[role="dialog"]')).toBe(dialogEl);
      expect(document.activeElement).toBe(closeBtn);
      expect(dialogEl.querySelector("img")?.getAttribute("alt")).toBe("b.png");

      // Removing preceding sibling imgA keeps the same dialog mounted, keeps focus, and stays on b.png.
      await renderItems([imgB, imgC]);
      expect(document.body.querySelector('[role="dialog"]')).toBe(dialogEl);
      expect(document.activeElement).toBe(closeBtn);
      expect(dialogEl.querySelector("img")?.getAttribute("alt")).toBe("b.png");

      // Closing returns focus to the original opener chip button.
      await act(async () => { closeBtn.click(); });
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(openButton);
    });

    it("renders image card size/status and IMAGE badge on one row with an enlarged preview", async () => {
      const onRemove = vi.fn();
      const renderItems = async (items: Attachment[]) => {
        await act(async () => {
          root.render(createElement(ComposerAttachments, {
            items,
            onAdd: vi.fn(),
            onRemove,
            onChangeCitation: vi.fn(),
            onDisplayInChatBox: vi.fn(),
            notice: null,
            onNotice: vi.fn(),
            uploadImage: vi.fn(async () => null),
            listenDrop: false,
          }));
        });
      };

      await renderItems([
        { kind: "image", id: "img-sized", name: "photo.png", path: "/tmp/photo.png", size: 1_677_722, mime: "image/png" },
        { kind: "image", id: "img-uploading", name: "camera.png", path: "", size: 0, mime: "image/png", previewUrl: "blob:up", uploading: true },
        { kind: "image", id: "img-fallback", name: "very-long-screenshot-filename-without-size.png", path: "/tmp/fallback.png", size: 0, mime: "image/png" },
        { kind: "file", id: "file-1", name: "report.pdf", path: "/tmp/report.pdf", size: 2048 },
        { kind: "paste", id: "paste-1", text: "line 1\nline 2", size: 13, lines: 2 },
      ]);

      const imageChips = [...host.querySelectorAll<HTMLElement>('[data-composer-chip="image"]')];
      expect(imageChips).toHaveLength(3);

      // Sized image: enlarged 104px preview, single-row footer pairing size text with IMAGE badge.
      const sizedChip = imageChips[0]!;
      const previewBtn = sizedChip.querySelector<HTMLButtonElement>("[data-composer-image-preview]")!;
      expect(previewBtn.className).toContain("h-[104px]");
      expect(previewBtn.className).not.toContain("h-[76px]");
      const previewImg = previewBtn.querySelector<HTMLImageElement>("img")!;
      expect(previewImg.className).toContain("max-h-[104px]");
      expect(previewImg.className).not.toContain("max-h-[76px]");

      const footer = sizedChip.querySelector<HTMLElement>("[data-composer-chip-footer]")!;
      const meta = footer.querySelector<HTMLElement>("[data-composer-chip-meta]")!;
      const badge = footer.querySelector<HTMLElement>("[data-composer-chip-badge]")!;
      expect(footer.className).toContain("flex");
      expect(footer.className).toContain("items-center");
      expect(footer.className).toContain("justify-between");
      expect(meta.textContent).toBe("1.6 MB");
      expect(meta.className).toContain("min-w-0");
      expect(meta.className).toContain("truncate");
      expect(badge.className).toContain("shrink-0");
      expect(badge.textContent).toBe(t("composer.chip.image"));
      expect(sizedChip.children).toHaveLength(3);

      // Uploading image & zero-size filename fallback share the same single-row footer.
      const uploadingMeta = imageChips[1]!.querySelector<HTMLElement>("[data-composer-chip-footer] [data-composer-chip-meta]")!;
      expect(uploadingMeta.textContent).toBe(t("composer.chip.uploading"));
      const fallbackMeta = imageChips[2]!.querySelector<HTMLElement>("[data-composer-chip-footer] [data-composer-chip-meta]")!;
      expect(fallbackMeta.textContent).toBe("very-long-screenshot-filename-without-size.png");

      // Clicking remove button still removes the chip without opening the preview.
      const removeBtn = sizedChip.querySelector<HTMLButtonElement>(`button[aria-label="${t("composer.chip.removeFile")}"]`)!;
      await act(async () => { removeBtn.click(); });
      expect(onRemove).toHaveBeenCalledWith("img-sized");

      // FILE and PASTED chips keep their badge-only footer and existing 76px body untouched.
      const fileChip = host.querySelector<HTMLElement>('[data-composer-chip="file"]')!;
      expect(fileChip.querySelector("[data-composer-chip-meta]")).toBeNull();
      expect(fileChip.querySelector("[data-composer-chip-badge]")?.textContent).toBe(t("composer.chip.file"));
      expect(fileChip.innerHTML).toContain("h-[76px]");

      const pasteChip = host.querySelector<HTMLElement>('[data-composer-chip="pasted"]')!;
      expect(pasteChip.querySelector("[data-composer-chip-meta]")).toBeNull();
      expect(pasteChip.querySelector("[data-composer-chip-badge]")?.textContent).toBe(t("composer.chip.pasted"));
      expect(pasteChip.innerHTML).toContain("h-[76px]");
    });
  });
});
