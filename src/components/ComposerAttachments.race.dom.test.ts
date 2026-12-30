// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Attachment } from "@/lib/composer-attachments";
import {
  appendDraftAttachments,
  changeDraftAttachmentPending,
  getDraftAttachments,
  isDraftAttachmentPending,
  restoreComposerDraft,
} from "@/lib/drafts";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
const ADDED_CLAUDE = "claude-race-1111-2222-3333-444444444444";

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({
      state: {
        ...original.initialState,
        connected: true,
        bots: [botA, botB],
        instances: [{
          instanceId: ADDED_CLAUDE,
          driverKind: "claudeAgent",
          displayName: "Claude",
          capabilities: { images: true, agentsMcp: true },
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
import { ComposerAttachments } from "./ComposerAttachments";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const botA: Bot = {
  id: "race-bot-a", threadId: "race-thread-a", name: "Alpha", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: ADDED_CLAUDE, model: "fake" },
};
const botB: Bot = { ...botA, id: "race-bot-b", threadId: "race-thread-b", name: "Beta" };
const draftA = `bot:${botA.id}:${botA.threadId}`;
const draftB = `bot:${botB.id}:${botB.threadId}`;

function dropFiles(files: File[]) {
  const event = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
    clientX: 100, clientY: 100, dataTransfer: { types: ["Files"], files },
  });
  return act(async () => { document.body.dispatchEvent(event); });
}

describe("ComposerAttachments draft switch and cancel upload races", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    restoreComposerDraft(draftA, { text: "", attachments: [] });
    restoreComposerDraft(draftB, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftA, { text: "", attachments: [] });
    restoreComposerDraft(draftB, { text: "", attachments: [] });
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps onDrop attachments, pending count, and notice isolated when switching drafts mid-drop", async () => {
    const uploadDeferred = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", vi.fn(async () => uploadDeferred.promise));
    const notices: Array<{ draftId: string; notice: string | null }> = [];
    const renderFor = (draftId: string) =>
      act(async () => root.render(createElement(ComposerAttachments, {
        draftId, items: [],
        onAdd: (added: Attachment[]) => appendDraftAttachments(draftId, added),
        onRemove: () => {}, onChangeCitation: () => {}, onDisplayInChatBox: () => {},
        allowImages: true, notice: null,
        onNotice: (notice) => notices.push({ draftId, notice }),
        onPendingChange: (pending) => changeDraftAttachmentPending(draftId, pending),
        uploadImage: async () => null,
      })));

    await renderFor(draftA);
    const pdf = new File(["%PDF-1.4"], "spec.pdf", { type: "application/pdf" });
    const rejected = Object.assign(new File(["bin"], "ghost.bin", { type: "application/octet-stream" }), {
      arrayBuffer: undefined,
    });
    await dropFiles([pdf, rejected]);
    expect(isDraftAttachmentPending(draftA)).toBe(true);
    expect(isDraftAttachmentPending(draftB)).toBe(false);

    await renderFor(draftB);
    expect(isDraftAttachmentPending(draftA)).toBe(true);
    expect(isDraftAttachmentPending(draftB)).toBe(false);

    uploadDeferred.resolve(Response.json({ path: "/private/attachments/spec.pdf", name: "spec.pdf", bytes: pdf.size }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(isDraftAttachmentPending(draftA)).toBe(false);
    expect(isDraftAttachmentPending(draftB)).toBe(false);
    expect(getDraftAttachments(localStorage, draftA)).toMatchObject([
      { kind: "file", name: "spec.pdf", path: "/private/attachments/spec.pdf" },
    ]);
    expect(getDraftAttachments(localStorage, draftB)).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("aborts in-flight image upload and unlocks send immediately when removing its placeholder", async () => {
    const fetchStarted = Promise.withResolvers<AbortSignal>();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.startsWith("/api/attachments") || init?.method !== "POST") return Response.json({});
      const signal = init.signal;
      if (!signal) throw new Error("expected AbortSignal on image upload fetch");
      fetchStarted.resolve(signal);
      return await new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    }));
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:uploading-chip");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    restoreComposerDraft(draftA, { text: "hello", attachments: [] });
    await act(async () => root.render(createElement(Composer, { bot: botA })));
    await dropFiles([new File([new Uint8Array([137, 80, 78, 71])], "slow.png", { type: "image/png" })]);

    const signal = await fetchStarted.promise;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(isDraftAttachmentPending(draftA)).toBe(true);
    const sendButtonBefore = container.querySelector<HTMLButtonElement>('button[data-composer-send], button[aria-label="Send"]');
    expect(sendButtonBefore?.disabled).toBe(true);

    const removeButton = container.querySelector<HTMLButtonElement>('[title="slow.png"] button[aria-label="Remove file"]');
    expect(removeButton).not.toBeNull();
    await act(async () => {
      removeButton!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(signal.aborted).toBe(true);
    expect(isDraftAttachmentPending(draftA)).toBe(false);
    expect(getDraftAttachments(localStorage, draftA)).toEqual([]);
    const sendButtonAfter = container.querySelector<HTMLButtonElement>('button[data-composer-send], button[aria-label="Send"]');
    expect(sendButtonAfter?.disabled).toBe(false);
    expect(container.querySelector('[aria-label="Dismiss notice"]')).toBeNull();
  });

  it("keeps pending and send disabled when removing only the first of two concurrent image uploads", async () => {
    const uploads: Array<{ uploadId: string; signal: AbortSignal; resolve: (res: Response) => void }> = [];
    const twoStarted = Promise.withResolvers<void>();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.startsWith("/api/attachments") || init?.method !== "POST") return Response.json({});
      const signal = init.signal!;
      const uploadId = new URL(url, "http://localhost").searchParams.get("uploadId") ?? "";
      return await new Promise<Response>((resolve, reject) => {
        uploads.push({ uploadId, signal, resolve });
        if (uploads.length === 2) twoStarted.resolve();
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    }));
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:concurrent-chip");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    restoreComposerDraft(draftA, { text: "hello", attachments: [] });
    await act(async () => root.render(createElement(Composer, { bot: botA })));
    await dropFiles([
      new File([new Uint8Array([137, 80, 78, 71])], "first.png", { type: "image/png" }),
      new File([new Uint8Array([137, 80, 78, 71])], "second.png", { type: "image/png" }),
    ]);

    await twoStarted.promise;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    const removeFirst = container.querySelector<HTMLButtonElement>('[title="first.png"] button[aria-label="Remove file"]');
    expect(removeFirst).not.toBeNull();
    await act(async () => {
      removeFirst!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(uploads[0]!.signal.aborted).toBe(true);
    expect(uploads[1]!.signal.aborted).toBe(false);
    expect(isDraftAttachmentPending(draftA)).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('button[data-composer-send], button[aria-label="Send"]')?.disabled).toBe(true);

    const secondPath = `/private/attachments/${uploads[1]!.uploadId}.png`;
    uploads[1]!.resolve(Response.json({
      path: secondPath,
      mime: "image/png",
      bytes: 4,
    }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(isDraftAttachmentPending(draftA)).toBe(false);
    expect(container.querySelector<HTMLButtonElement>('button[data-composer-send], button[aria-label="Send"]')?.disabled).toBe(false);
    expect(getDraftAttachments(localStorage, draftA)).toMatchObject([
      { kind: "image", name: "second.png", path: secondPath },
    ]);
  });
});
