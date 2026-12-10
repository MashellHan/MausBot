// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IMAGE_MAX_BYTES } from "@/lib/composer-attachments";
import { restoreComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { makePwaOwnerKey } from "@/lib/pwa-config";
import { resetPwaCacheForTests } from "@/lib/pwa-cache";
import { setActivePwaAuth } from "@/lib/pwa-transport";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  connected: false,
  cachedHydrated: true,
  call: null as Record<string, unknown> | null,
  groupCall: null as Record<string, unknown> | null,
  instances: [{ instanceId: "inst-1", driverKind: "claudeAgent", displayName: "Claude", capabilities: { images: true } }] as Array<{
    instanceId: string;
    driverKind: string;
    displayName: string;
    capabilities?: { images?: boolean };
  }>,
}));

const bot: Bot = {
  id: "accounting",
  threadId: "t-accounting",
  name: "Accounting",
  title: "",
  description: "",
  color: "blue",
  notifications: false,
  unread: false,
  busy: false,
  awaitingThreadSnapshot: true,
  modelSelection: { instanceId: "inst-1", model: "gpt-6" },
  messages: [],
};

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({
      state: {
        ...original.initialState,
        connected: fixture.connected,
        hydrated: true,
        cachedHydrated: fixture.cachedHydrated,
        bots: [bot],
        selectedId: bot.id,
        instances: fixture.instances,
      },
      dispatch: fixture.dispatch,
    }),
  };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("./CallView", () => ({
  CallButton: (props: Record<string, unknown>) => {
    fixture.call = props;
    return createElement("button", { type: "button", "data-testid": "mock-call-button", "aria-label": "Voice call" });
  },
}));
vi.mock("./GroupCallView", () => ({
  GroupCallButton: (props: Record<string, unknown>) => {
    fixture.groupCall = props;
    return createElement("button", { type: "button", "data-testid": "mock-group-call-button", "aria-label": "Room call" });
  },
}));

import { Composer } from "./Composer";
import { ComputerCard } from "./bot-panel/ComputerTab";

const draftId = `bot:${bot.id}:${bot.threadId}`;

describe("Stage 5-7 Composer offline drafting and receipt images", () => {
  let root: Root;
  let container: HTMLDivElement;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fixture.connected = false;
    fixture.cachedHydrated = true;
    fixture.call = null;
    fixture.groupCall = null;
    fixture.instances = [{ instanceId: "inst-1", driverKind: "claudeAgent", displayName: "Claude", capabilities: { images: true } }];
    fixture.dispatch.mockClear();
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchSpy);
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-pwa");
    setActivePwaAuth({
      relayUrl: "https://relay.mxhan.com",
      sessionId: "ses-pwa",
      deviceId: "dev-1",
      token: "tok",
      environmentId: "env-1",
      ownerKey,
      serverName: "Mac mini",
      scopes: ["admin"],
      pairedAt: 100,
    });
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    setActivePwaAuth(null);
    resetPwaCacheForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("queues plain-text sends while offline/cached on Enter and Send button click", () => {
    flushSync(() => root.render(createElement(Composer, { bot })));
    const textarea = container.querySelector("textarea")!;
    expect(textarea).not.toBeNull();
    expect(textarea.disabled).toBe(false);

    const draft = "Reconcile Q4 invoices";
    flushSync(() => restoreComposerDraft(draftId, { text: draft, attachments: [] }));
    expect(textarea.value).toBe(draft);

    // 1. Submit via Enter key
    fetchSpy.mockClear();
    flushSync(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(textarea.value).toBe("");
    expect(fixture.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "send", botId: "accounting", text: draft }),
    );
    expect(
      fetchSpy.mock.calls.filter(([url, init]) => String(url).includes("/messages") || init?.method === "POST"),
    ).toEqual([]);

    // 2. Submit via Send button click
    fixture.dispatch.mockClear();
    const secondDraft = "Check ledger totals";
    flushSync(() => restoreComposerDraft(draftId, { text: secondDraft, attachments: [] }));
    const sendButton = container.querySelector(`button[aria-label="${t("composer.send.message")}"]`) as HTMLButtonElement | null;
    expect(sendButton).not.toBeNull();
    flushSync(() => sendButton!.click());
    expect(textarea.value).toBe("");
    expect(fixture.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "send", botId: "accounting", text: secondDraft }),
    );
  });

  it("queues compressed receipt images into outbox while offline/cached without POSTing", async () => {
    fixture.instances = [];
    const blobUrls = new Map<string, Blob | MediaSource>();
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob: Blob | MediaSource) => {
      const url = `blob:https://mausbot.mxhan.com/mock-${blobUrls.size + 1}`;
      blobUrls.set(url, blob);
      return url;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    flushSync(() => root.render(createElement(Composer, { bot })));
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    const receiptFile = new File([new Uint8Array([137, 80, 78, 71])], "receipt.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [receiptFile], configurable: true });
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => {
      expect(container.querySelector('img[src^="blob:"]')).not.toBeNull();
      expect(container.querySelector('[data-composer-image-uploading]')).toBeNull();
    });

    const previewImg = container.querySelector('img[src^="blob:"]') as HTMLImageElement | null;
    expect(previewImg).not.toBeNull();

    const textarea = container.querySelector("textarea")!;
    const draft = "Review attached receipt";
    flushSync(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, draft);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const sendButton = container.querySelector(`button[aria-label="${t("composer.send.message")}"]`) as HTMLButtonElement | null;
    expect(sendButton).not.toBeNull();
    flushSync(() => sendButton!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "send",
        botId: "accounting",
        text: draft,
        outboxAttachments: [
          expect.objectContaining({
            uploadId: expect.any(String),
            name: "receipt.png",
            mime: "image/png",
            compressedBlob: expect.any(Blob),
          }),
        ],
      }),
    );
    expect(
      fetchSpy.mock.calls.filter(([url, init]) => String(url).includes("/api/attachments") || String(url).includes("/messages") || init?.method === "POST"),
    ).toEqual([]);
  });

  it("still blocks non-image file attachments while offline/cached", () => {
    flushSync(() => root.render(createElement(Composer, { bot })));
    const textarea = container.querySelector("textarea")!;
    const draft = "Review attached pdf";
    flushSync(() =>
      restoreComposerDraft(draftId, {
        text: draft,
        attachments: [{ kind: "file", id: "file-1", name: "statement.pdf", size: 120, path: "/tmp/statement.pdf" }],
      }),
    );

    const sendButton = container.querySelector(`button[aria-label="${t("composer.send.message")}"]`) as HTMLButtonElement | null;
    expect(sendButton).not.toBeNull();
    flushSync(() => sendButton!.click());
    expect(textarea.value).toBe(draft);
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(
      fetchSpy.mock.calls.filter(([url, init]) => String(url).includes("/messages") || init?.method === "POST"),
    ).toEqual([]);
  });

  it("still disables Composer when setupLocked is true", () => {
    flushSync(() => root.render(createElement(Composer, { bot, locked: true })));
    const textarea = container.querySelector("textarea")!;
    expect(textarea.disabled).toBe(true);
  });

  it("keeps the chat input pill clean and omits camera/photo when the active engine does not support images", () => {
    fixture.connected = true;
    fixture.instances = [{ instanceId: "inst-1", driverKind: "claudeAgent", displayName: "Claude", capabilities: { images: false } }];
    flushSync(() => root.render(createElement(Composer, { bot })));
    expect(container.querySelector('button[aria-label="Attach files"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Attach photo"]')).toBeNull();
    expect(container.querySelector("input[data-image-input]")).toBeNull();
    expect(container.querySelector("input[data-camera-input]")).toBeNull();

    const plusBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Add"]')!;
    expect(plusBtn).not.toBeNull();
    flushSync(() => plusBtn.click());

    const camera = document.body.querySelector<HTMLButtonElement>('[role="menu"] [data-menu-key="camera"]');
    const photo = document.body.querySelector<HTMLButtonElement>('[role="menu"] [data-menu-key="photo"]');
    const attach = document.body.querySelector<HTMLButtonElement>('[role="menu"] [data-menu-key="attach"]')!;
    const goal = document.body.querySelector<HTMLButtonElement>('[role="menu"] [data-menu-key="goal"]')!;
    expect(camera).toBeNull();
    expect(photo).toBeNull();
    expect(attach).not.toBeNull();
    expect(goal).not.toBeNull();

    const clicked: HTMLInputElement[] = [];
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      clicked.push(this);
    });
    flushSync(() => attach.click());
    expect(clicked).toHaveLength(1);
    expect(clicked[0]!.multiple).toBe(true);
    expect(clicked[0]!.getAttribute("accept")).toBeNull();
  });

  it("splits camera, photo, and attach in the phone + menu and omits Call mode in remote PWA mode", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width: 767.98px"),
      addEventListener() {},
      removeEventListener() {},
    }));
    fixture.connected = true;
    flushSync(() => root.render(createElement(Composer, { bot })));

    const cameraInput = container.querySelector<HTMLInputElement>("input[data-camera-input]");
    const imageInput = container.querySelector<HTMLInputElement>("input[data-image-input]");
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]:not([data-camera-input]):not([data-image-input])');
    expect(cameraInput).not.toBeNull();
    expect(cameraInput!.getAttribute("accept")).toBe("image/*");
    expect(cameraInput!.getAttribute("capture")).toBe("environment");
    expect(imageInput).not.toBeNull();
    expect(imageInput!.getAttribute("accept")).toBe("image/*");
    expect(imageInput!.multiple).toBe(true);
    expect(fileInput).not.toBeNull();
    expect(fileInput!.getAttribute("accept")).toBeNull();
    expect(fileInput!.multiple).toBe(true);

    const clicked: HTMLInputElement[] = [];
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      clicked.push(this);
    });

    const plusBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Add"]');
    expect(plusBtn).not.toBeNull();
    flushSync(() => plusBtn!.click());

    const menu = document.body.querySelector<HTMLElement>('[data-sidebar-popover-menu="anchored"]');
    expect(menu).not.toBeNull();
    const keys = [...menu!.querySelectorAll("[data-menu-key]")].map((row) => row.getAttribute("data-menu-key"));
    expect(keys.slice(0, 3)).toEqual(["camera", "photo", "attach"]);
    expect(keys).toEqual(expect.arrayContaining(["goal", "approval"]));
    expect(keys).not.toContain("call:turns");
    expect(keys).not.toContain("call:live");
    expect(menu!.textContent).not.toContain(t("call.mode.menu"));

    flushSync(() => menu!.querySelector<HTMLButtonElement>('[data-menu-key="camera"]')!.click());
    expect(clicked.at(-1)).toBe(cameraInput);

    flushSync(() => plusBtn!.click());
    const menu2 = document.body.querySelector<HTMLElement>('[data-sidebar-popover-menu="anchored"]')!;
    flushSync(() => menu2.querySelector<HTMLButtonElement>('[data-menu-key="photo"]')!.click());
    expect(clicked.at(-1)).toBe(imageInput);

    flushSync(() => plusBtn!.click());
    const menu3 = document.body.querySelector<HTMLElement>('[data-sidebar-popover-menu="anchored"]')!;
    flushSync(() => menu3.querySelector<HTMLButtonElement>('[data-menu-key="attach"]')!.click());
    expect(clicked.at(-1)).toBe(fileInput);
  });

  it("eliminates nested picker menus on iOS remote PWA by using a single universal file input", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", maxTouchPoints: 5 });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width: 767.98px"),
      addEventListener() {},
      removeEventListener() {},
    }));
    fixture.connected = true;
    flushSync(() => root.render(createElement(Composer, { bot })));

    expect(container.querySelector("input[data-camera-input]")).toBeNull();
    expect(container.querySelector("input[data-image-input]")).toBeNull();
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(fileInput).not.toBeNull();
    expect(fileInput.multiple).toBe(true);
    expect(fileInput.getAttribute("accept")).toBeNull();

    const clicked: HTMLInputElement[] = [];
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      clicked.push(this);
    });

    const plusBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Add"]')!;
    flushSync(() => plusBtn.click());
    const menu = document.body.querySelector<HTMLElement>('[data-sidebar-popover-menu="anchored"]')!;
    const keys = [...menu.querySelectorAll("[data-menu-key]")].map((row) => row.getAttribute("data-menu-key"));
    expect(keys).not.toContain("camera");
    expect(keys).not.toContain("photo");
    expect(keys[0]).toBe("attach");
    const attachRow = menu.querySelector<HTMLButtonElement>('[data-menu-key="attach"]')!;
    expect(attachRow.textContent).toContain(t("composer.attachPhotoOrFile"));
    flushSync(() => attachRow.click());
    expect(clicked).toEqual([fileInput]);
  });

  it("shows an immediate uploading placeholder before background HEIC transcode and Bearer-authenticated upload via the universal input", async () => {
    fixture.connected = true;
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:https://mausbot.mxhan.com/compressed-preview");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const bitmapDeferred = Promise.withResolvers<{ width: number; height: number; close: () => void }>();
    const createImageBitmapMock = vi.fn(() => bitmapDeferred.promise);
    vi.stubGlobal("createImageBitmap", createImageBitmapMock);
    vi.stubGlobal("OffscreenCanvas", class {
      width: number;
      height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
      getContext() {
        return { drawImage: vi.fn() };
      }
      async convertToBlob(opts?: { type?: string }) {
        return new Blob([new Uint8Array(512)], { type: opts?.type || "image/webp" });
      }
    });
    fetchSpy.mockImplementation(async (input) => {
      if (String(input).includes("/api/attachments?uploadId=")) {
        return new Response(JSON.stringify({
          path: "/private/attachments/11111111-1111-4111-8111-111111111111.webp",
          mime: "image/webp",
          bytes: 512,
        }), { status: 201, headers: { "content-type": "application/json" } });
      }
      return new Response(null, { status: 404 });
    });

    flushSync(() => root.render(createElement(Composer, { bot })));
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(fileInput).not.toBeNull();
    expect(fileInput.getAttribute("accept")).toBeNull();

    const oversized = new File([new Uint8Array(16)], "camera.heic", { type: "" });
    Object.defineProperty(oversized, "size", { value: IMAGE_MAX_BYTES + 1024 });
    Object.defineProperty(fileInput, "files", { value: [oversized], configurable: true });
    flushSync(() => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Immediately after returning from the picker, placeholder + spinner appear without blocking on decode/upload.
    expect(createImageBitmapMock).not.toHaveBeenCalled();
    expect(container.querySelector('[data-composer-image-placeholder]')).not.toBeNull();
    expect(container.querySelector('[data-composer-image-uploading]')).not.toBeNull();
    expect(container.querySelector('img[src^="blob:"]')).toBeNull();
    const textarea = container.querySelector("textarea")!;
    expect(textarea.disabled).toBe(false);

    // Wait for the paint-frame yield so background HEIC decoding starts, then resolve transcoding & upload.
    await vi.waitFor(() => {
      expect(createImageBitmapMock).toHaveBeenCalledTimes(1);
    });
    bitmapDeferred.resolve({ width: 3000, height: 2000, close: vi.fn() });

    await vi.waitFor(() => {
      const attachmentCalls = fetchSpy.mock.calls.filter(([url]) => String(url).includes("/api/attachments?uploadId="));
      expect(attachmentCalls).toHaveLength(1);
      expect(container.querySelector('[data-composer-image-uploading]')).toBeNull();
    });

    const attachmentCalls = fetchSpy.mock.calls.filter(([url]) => String(url).includes("/api/attachments?uploadId="));
    const [url, init] = attachmentCalls[0] as [string, RequestInit];
    expect(url).toBe("https://relay.mxhan.com/api/attachments?uploadId=" + url.split("uploadId=")[1]);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer tok");
    expect(new Headers(init.headers).get("content-type")).toBe("image/webp");
    const previewImg = container.querySelector('img[src^="blob:"]') as HTMLImageElement | null;
    expect(previewImg).not.toBeNull();
  });

  it("defers send-on-request while background uploads run and preserves image order", async () => {
    fixture.connected = true;
    const firstUpload = Promise.withResolvers<Response>();
    const secondUpload = Promise.withResolvers<Response>();
    let uploadSeq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:https://mausbot.mxhan.com/img-${++uploadSeq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    fetchSpy.mockImplementation(async (input) => {
      if (String(input).includes("/api/attachments?uploadId=")) {
        return fetchSpy.mock.calls.filter(([u]) => String(u).includes("/api/attachments")).length === 1
          ? firstUpload.promise
          : secondUpload.promise;
      }
      return new Response(null, { status: 404 });
    });

    flushSync(() => root.render(createElement(Composer, { bot })));
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const photoOne = new File([new Uint8Array([1, 2, 3])], "first.jpg", { type: "" });
    const photoTwo = new File([new Uint8Array([4, 5, 6])], "second.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [photoOne, photoTwo], configurable: true });
    flushSync(() => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Request a send while both uploads are still in flight (e.g. from a citation card).
    const { addCitationToDraft } = await import("@/lib/drafts");
    flushSync(() => {
      addCitationToDraft(
        draftId,
        {
          kind: "citation",
          version: 1,
          id: "cite-wait",
          quote: "Check these",
          size: 11,
          source: { ownerType: "bot", ownerId: bot.id, threadId: bot.threadId, messageId: "m1", start: 0, end: 11, prefix: "", suffix: "" },
        },
        true,
      );
    });
    expect(fixture.dispatch).not.toHaveBeenCalled();

    // Finish the second upload BEFORE the first upload to verify original order is preserved.
    await vi.waitFor(() => {
      expect(fetchSpy.mock.calls.filter(([u]) => String(u).includes("/api/attachments"))).toHaveLength(2);
    });
    secondUpload.resolve(new Response(JSON.stringify({
      path: "/private/attachments/22222222-2222-4222-8222-222222222222.png",
      mime: "image/png",
      bytes: 3,
    }), { status: 201, headers: { "content-type": "application/json" } }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fixture.dispatch).not.toHaveBeenCalled();

    firstUpload.resolve(new Response(JSON.stringify({
      path: "/private/attachments/11111111-1111-4111-8111-111111111111.jpg",
      mime: "image/jpeg",
      bytes: 3,
    }), { status: 201, headers: { "content-type": "application/json" } }));

    await vi.waitFor(() => {
      expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", botId: bot.id }));
    });
    const sent = fixture.dispatch.mock.calls.find(([action]) => action.type === "send")?.[0] as { text: string };
    const firstIdx = sent.text.indexOf("first.jpg");
    const secondIdx = sent.text.indexOf("second.png");
    expect(firstIdx).toBeGreaterThan(-1);
    expect(secondIdx).toBeGreaterThan(firstIdx);
  });

  it("loads ComputerCard screen thumbnail with Bearer auth via useRemoteMediaUrl in remote PWA mode", async () => {
    fixture.connected = true;
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:https://mausbot.mxhan.com/screen-thumb");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    fetchSpy.mockResolvedValue(new Response(new Uint8Array([137, 80, 78, 71]), {
      status: 200,
      headers: { "content-type": "image/png" },
    }));
    const botWithScreen: Bot = {
      ...bot,
      messages: [{ id: "m-screen-1", role: "bot", kind: "screen", at: 1, text: "", hasImage: true, mime: "image/png" }],
    };
    flushSync(() => root.render(createElement(ComputerCard, { bot: botWithScreen })));
    await new Promise((resolve) => setTimeout(resolve, 30));

    const screenCalls = fetchSpy.mock.calls.filter(([url]) => String(url).includes("/api/threads/t-accounting/messages/m-screen-1/image"));
    expect(screenCalls).toHaveLength(1);
    const [url, init] = screenCalls[0] as [string, RequestInit];
    expect(url).toBe("https://relay.mxhan.com/api/threads/t-accounting/messages/m-screen-1/image");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer tok");
    const img = container.querySelector('img[src="blob:https://mausbot.mxhan.com/screen-thumb"]');
    expect(img).not.toBeNull();
  });

  it("declutters right-side composer actions on mobile/remote PWA while typing and keeps Stop only inside composer", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width: 767.98px"),
      addEventListener() {},
      removeEventListener() {},
    }));
    fixture.connected = true;

    // 1-on-1 busy in remote PWA: Stop lives in the composer, Call is hidden, Context stays while idle
    const busyBot: Bot = { ...bot, busy: true };
    flushSync(() => root.render(createElement(Composer, { bot: busyBot })));
    const actionsIdle = container.querySelector("[data-composer-actions]")!;
    expect(actionsIdle.querySelector('[data-testid="mock-call-button"]')).toBeNull();
    expect(actionsIdle.querySelector(`button[aria-label="${t("chat.stopTurn")}"]`)).not.toBeNull();
    expect(actionsIdle.querySelector("[data-composer-context]")).not.toBeNull();

    // waitingForTeammates (!busy) fallback is also stoppable in composer
    const waitingBot: Bot = { ...bot, busy: false, waitingForTeammates: true };
    flushSync(() => root.render(createElement(Composer, { bot: waitingBot })));
    expect(container.querySelector(`[data-composer-actions] button[aria-label="${t("chat.stopTurn")}"]`)).not.toBeNull();
    flushSync(() => root.render(createElement(Composer, { bot: busyBot })));

    // Opening + menu on remote PWA also omits Call mode items
    const plusBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Add"]')!;
    flushSync(() => plusBtn.click());
    expect(document.body.querySelector('[data-menu-key="call:turns"]')).toBeNull();
    flushSync(() => plusBtn.click());

    // While typing in remote PWA singleRow when busy: keep Stop + compact Send (no Call, no Context, no follow-up chevron)
    flushSync(() => restoreComposerDraft(draftId, { text: "Drafting a longer\nmultiline message", attachments: [] }));
    const actionsTyping = container.querySelector("[data-composer-actions]")!;
    expect(actionsTyping.querySelector('[data-testid="mock-call-button"]')).toBeNull();
    expect(actionsTyping.querySelector(`button[aria-label="${t("chat.stopTurn")}"]`)).not.toBeNull();
    expect(actionsTyping.querySelector("[data-composer-context]")).toBeNull();
    expect(actionsTyping.querySelector("[data-composer-follow-up]")).toBeNull();
    const buttons = actionsTyping.querySelectorAll<HTMLButtonElement>("button");
    const sendBtn = buttons[buttons.length - 1] ?? null;
    expect(sendBtn).not.toBeNull();
    expect(sendBtn!.className.split(" ")).toEqual(expect.arrayContaining(["size-7", "touch:size-10"]));
    expect(actionsTyping.children).toHaveLength(2);

    // Group room in remote PWA keeps Stop in composer when idle and while typing, without Call or Context clutter while typing
    const room = {
      id: "room-1",
      threadId: "t-room-1",
      name: "Project",
      memberIds: [bot.id],
      defaultResponder: { kind: "member" as const, botId: bot.id },
      bulletin: "",
      unread: false,
      createdAt: 1,
      setupCompletedAt: 1,
      busyBotId: bot.id,
      messages: [],
    };
    const roomDraftId = `group:${room.id}:${room.threadId}`;
    restoreComposerDraft(roomDraftId, { text: "", attachments: [] });
    flushSync(() => root.render(createElement(Composer, { group: room, members: [busyBot] })));
    expect(container.querySelector('[data-testid="mock-group-call-button"]')).toBeNull();
    expect(container.querySelector(`button[aria-label="${t("chat.stopTurn")}"]`)).not.toBeNull();

    flushSync(() => restoreComposerDraft(roomDraftId, { text: "Next task", attachments: [] }));
    const roomActionsTyping = container.querySelector("[data-composer-actions]")!;
    expect(roomActionsTyping.querySelector('[data-testid="mock-group-call-button"]')).toBeNull();
    expect(roomActionsTyping.querySelector(`button[aria-label="${t("chat.stopTurn")}"]`)).not.toBeNull();
    expect(roomActionsTyping.querySelector("[data-composer-context]")).toBeNull();
    expect(roomActionsTyping.children).toHaveLength(2);
    restoreComposerDraft(roomDraftId, { text: "", attachments: [] });
  });

  it("renders staged image thumbnails compactly on the right inside the PWA composer shell", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width: 767.98px"),
      addEventListener() {},
      removeEventListener() {},
    }));
    fixture.connected = true;
    flushSync(() => root.render(createElement(Composer, { bot })));

    flushSync(() =>
      restoreComposerDraft(draftId, {
        text: "",
        attachments: [
          {
            kind: "image",
            id: "img-1",
            name: "receipt.png",
            size: 2048,
            mime: "image/png",
            path: "",
            previewUrl: "blob:https://mausbot.mxhan.com/receipt-thumb",
          },
        ],
      }),
    );

    const shell = container.querySelector<HTMLElement>('[data-tour="composer"]')!;
    const strip = shell.querySelector<HTMLElement>('[data-composer-attachments="compact"]');
    expect(strip).not.toBeNull();
    expect(container.querySelector('[data-composer-attachments="default"]')).toBeNull();

    const thumb = strip!.querySelector<HTMLElement>('[data-composer-image-thumb="compact"]');
    expect(thumb).not.toBeNull();
    const img = thumb!.querySelector<HTMLImageElement>('img[src="blob:https://mausbot.mxhan.com/receipt-thumb"]');
    expect(img).not.toBeNull();
    expect(img!.className).toContain("object-cover");

    // Leading flex spacer pushes thumbnails to the right side while keeping horizontal scroll safe
    const spacer = strip!.firstElementChild as HTMLElement | null;
    expect(spacer?.getAttribute("aria-hidden")).toBe("true");
    expect(spacer?.className).toContain("flex-1");

    // Clicking the remove control clears the staged thumbnail from the draft
    const removeBtn = thumb!.querySelector<HTMLButtonElement>(`button[aria-label="${t("composer.chip.removeFile")}"]`);
    expect(removeBtn).not.toBeNull();
    flushSync(() => removeBtn!.click());
    expect(shell.querySelector('[data-composer-attachments="compact"]')).toBeNull();
  });

  it("keeps the default attachment strip outside the shell on desktop (non-PWA)", () => {
    setActivePwaAuth(null);
    fixture.connected = true;
    flushSync(() => root.render(createElement(Composer, { bot })));

    flushSync(() =>
      restoreComposerDraft(draftId, {
        text: "",
        attachments: [
          {
            kind: "image",
            id: "img-desktop",
            name: "diagram.png",
            size: 1024,
            mime: "image/png",
            path: "",
            previewUrl: "blob:https://mausbot.local/diagram-thumb",
          },
        ],
      }),
    );

    const shell = container.querySelector<HTMLElement>('[data-tour="composer"]')!;
    expect(shell.querySelector('[data-composer-attachments="compact"]')).toBeNull();
    expect(container.querySelector('[data-composer-attachments="default"]')).not.toBeNull();
  });
});
