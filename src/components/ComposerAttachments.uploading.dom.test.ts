// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Attachment } from "@/lib/composer-attachments";
import { ComposerAttachments } from "./ComposerAttachments";

const noop = () => {};

describe("ComposerAttachments uploading placeholder and fallback", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
  });

  function renderItems(items: Attachment[], compact = false) {
    flushSync(() =>
      root.render(
        createElement(ComposerAttachments, {
          items,
          onAdd: noop,
          onRemove: noop,
          onChangeCitation: noop,
          onDisplayInChatBox: noop,
          notice: null,
          onNotice: noop,
          uploadImage: async () => null,
          compact,
          listenDrop: false,
        }),
      ),
    );
  }

  it("renders a placeholder icon with spinner in compact mode until previewUrl arrives", () => {
    renderItems(
      [
        {
          kind: "image",
          id: "heic-1",
          path: "",
          name: "IMG_1001.HEIC",
          size: 1024,
          mime: "image/heic",
          uploading: true,
        },
      ],
      true,
    );

    expect(container.querySelector("[data-composer-image-placeholder]")).not.toBeNull();
    expect(container.querySelector("[data-composer-image-uploading]")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
    const button = container.querySelector<HTMLButtonElement>("button[aria-busy='true']");
    expect(button).not.toBeNull();
    expect(button!.disabled).toBe(true);

    renderItems(
      [
        {
          kind: "image",
          id: "heic-1",
          path: "",
          name: "IMG_1001.webp",
          size: 512,
          mime: "image/webp",
          previewUrl: "blob:https://mausbot.mxhan.com/transcoded-1",
          uploading: true,
        },
      ],
      true,
    );

    expect(container.querySelector("[data-composer-image-placeholder]")).toBeNull();
    expect(container.querySelector('img[src="blob:https://mausbot.mxhan.com/transcoded-1"]')).not.toBeNull();
    expect(container.querySelector("[data-composer-image-uploading]")).not.toBeNull();
  });

  it("falls back to the placeholder icon when an image preview fails to decode", () => {
    renderItems([
      {
        kind: "image",
        id: "img-broken",
        path: "",
        name: "photo.jpg",
        size: 1024,
        mime: "image/jpeg",
        previewUrl: "blob:https://mausbot.mxhan.com/unreadable",
        uploading: true,
      },
    ]);

    const img = container.querySelector<HTMLImageElement>('img[src="blob:https://mausbot.mxhan.com/unreadable"]')!;
    expect(img).not.toBeNull();
    flushSync(() => {
      img.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[data-composer-image-placeholder]")).not.toBeNull();
    expect(container.querySelector("[data-composer-image-uploading]")).not.toBeNull();
  });
});
