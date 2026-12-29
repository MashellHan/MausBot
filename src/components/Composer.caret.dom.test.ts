// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Message } from "@/state/store";
import { appendDraftAttachments, replaceDraftAttachment, restoreComposerDraft } from "@/lib/drafts";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
const ADDED_CLAUDE = "claude-5b0e1d2c-7a4f-4e1b-9c3d-2f6a8b1c4d5e";
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({
      state: {
        ...original.initialState,
        bots: [bot],
        instances: [{
          instanceId: ADDED_CLAUDE,
          driverKind: "claudeAgent",
          displayName: "Claude",
          capabilities: { agentsMcp: true, images: true },
        }],
      },
      dispatch: fixture.dispatch,
    }),
  };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => false }));
vi.mock("./CallView", () => ({ CallButton: () => null }));

import { Composer } from "./Composer";

const bot: Bot = {
  id: "caret-bot",
  threadId: "caret-thread",
  name: "Atlas",
  title: "",
  description: "",
  color: "blue",
  notifications: false,
  unread: false,
  busy: false,
  messages: [],
  modelSelection: { instanceId: ADDED_CLAUDE, model: "fake" },
};
const draftId = `bot:${bot.id}:${bot.threadId}`;
const replyMsg: Message = { id: "m-reply-1", role: "bot", kind: "text", text: "Earlier answer", at: 1 };

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

describe("Composer cursor preservation across late async updates", () => {
  let root: Root;
  let container: HTMLDivElement;

  function render(props: Partial<Parameters<typeof Composer>[0]> = {}) {
    flushSync(() => root.render(createElement(Composer, { bot, ...props })));
    return container.querySelector("textarea")!;
  }

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("preserves mid-string caret when already focused during initial mount open-focus frame", async () => {
    restoreComposerDraft(draftId, { text: "hello world", attachments: [] });
    const input = render();
    input.focus();
    input.setSelectionRange(5, 5);
    await nextFrame();
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(5);
    expect(input.selectionEnd).toBe(5);
  });

  it("preserves mid-string caret when a late replyToId arrives while the textarea is already focused", async () => {
    const input = render();
    await nextFrame();
    flushSync(() => restoreComposerDraft(draftId, { text: "draft middle text", attachments: [] }));
    input.focus();
    input.setSelectionRange(6, 6);

    // Late async reply target resolves while the person is typing mid-string.
    render({ replyTo: replyMsg, replyDraftId: replyMsg.id });
    await nextFrame();

    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("draft middle text");
    expect(input.selectionStart).toBe(6);
    expect(input.selectionEnd).toBe(6);
  });

  it("still focuses the composer and moves caret to end when a reply is chosen from outside the textarea", async () => {
    const input = render();
    await nextFrame();
    flushSync(() => restoreComposerDraft(draftId, { text: "draft text", attachments: [] }));
    input.blur();
    expect(document.activeElement).not.toBe(input);

    render({ replyTo: replyMsg, replyDraftId: replyMsg.id });
    await nextFrame();

    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe("draft text".length);
    expect(input.selectionEnd).toBe("draft text".length);
  });

  it("preserves mid-string caret when an async image upload completes via replaceDraftAttachment", async () => {
    const input = render();
    await nextFrame();
    flushSync(() => restoreComposerDraft(draftId, { text: "checking screenshot now", attachments: [] }));
    input.focus();
    input.setSelectionRange(9, 9);

    flushSync(() => {
      appendDraftAttachments(draftId, [{
        kind: "image",
        id: "img-1",
        path: "",
        name: "shot.png",
        size: 128,
        mime: "image/png",
        uploading: true,
      }]);
    });
    flushSync(() => {
      replaceDraftAttachment(draftId, "img-1", {
        kind: "image",
        id: "img-1",
        path: "attachments/shot.png",
        name: "shot.png",
        size: 128,
        mime: "image/png",
      });
    });
    await nextFrame();

    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("checking screenshot now");
    expect(input.selectionStart).toBe(9);
    expect(input.selectionEnd).toBe(9);
  });
});
