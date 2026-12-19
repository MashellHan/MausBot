// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImageAttachment } from "@/lib/composer-attachments";
import type { Bot } from "@/state/store";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
  imageAttachmentFromFile: vi.fn(),
  discardUnsentUpload: vi.fn(),
}));

vi.mock("@/state/store", () => ({ api: mocks.api }));
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => mocks.dispatch }));
vi.mock("@/components/DesktopCapabilities", () => ({ useCaptionChrome: () => ({ dragProps: {} }) }));
vi.mock("./VoiceSettings", () => ({ VoiceSettings: () => null }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));
vi.mock("@/lib/composer-attachments", () => ({
  imageAttachmentFromFile: mocks.imageAttachmentFromFile,
  discardUnsentUpload: mocks.discardUnsentUpload,
}));

import { RemoteAgentSettingsPanel } from "./RemoteAgentSettingsPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeBot(id: string, name: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id,
    threadId: `thread-${id}`,
    name,
    title: `${name} title`,
    description: `${name} desc`,
    color: "blue",
    notifications: false,
    unread: false,
    busy: false,
    messages: [],
    modelSelection: { instanceId: "inst-1", model: "fake" },
    ...overrides,
  };
}

function flush(): Promise<void> {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("RemoteAgentSettingsPanel bot switch and unmount isolation", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    mocks.api.mockReset();
    mocks.dispatch.mockReset();
    mocks.imageAttachmentFromFile.mockReset();
    mocks.discardUnsentUpload.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("isolates patch queues and saving/error state across bot switches even without a React key", async () => {
    const botA = makeBot("bot-a", "Alpha");
    const botB = makeBot("bot-b", "Beta");
    const patchA = Promise.withResolvers<{ bot: Bot }>();
    const patchB = Promise.withResolvers<{ bot: Bot }>();
    mocks.api.mockImplementation((url: string) => {
      if (url === "/api/bots/bot-a/profile") return patchA.promise;
      if (url === "/api/bots/bot-b/profile") return patchB.promise;
      throw new Error(`unexpected api url: ${url}`);
    });

    await act(async () => root.render(createElement(RemoteAgentSettingsPanel, { bot: botA })));
    const toggleA = container.querySelector<HTMLButtonElement>('button[role="switch"]');
    expect(toggleA).not.toBeNull();
    await act(async () => { toggleA!.click(); });

    expect(mocks.api).toHaveBeenCalledTimes(1);
    expect(mocks.api).toHaveBeenNthCalledWith(1, "/api/bots/bot-a/profile", {
      method: "PATCH",
      body: JSON.stringify({ notifications: true }),
    });
    expect(toggleA!.disabled).toBe(true);

    // Rerender in-place without a key while bot-a's PATCH is still in flight.
    await act(async () => root.render(createElement(RemoteAgentSettingsPanel, { bot: botB })));
    const toggleB = container.querySelector<HTMLButtonElement>('button[role="switch"]');
    expect(toggleB?.disabled).toBe(false);
    await act(async () => { toggleB!.click(); });

    expect(mocks.api).toHaveBeenCalledTimes(2);
    expect(mocks.api).toHaveBeenNthCalledWith(2, "/api/bots/bot-b/profile", {
      method: "PATCH",
      body: JSON.stringify({ notifications: true }),
    });

    // Reject bot-a's stale PATCH: must not leak error or clear bot-b's saving state.
    patchA.reject(new Error("bot-a failed"));
    await flush();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(toggleB!.disabled).toBe(true);

    // Resolve bot-b's PATCH: dispatches bot-b and unlocks bot-b saving.
    const updatedB = { ...botB, notifications: true };
    patchB.resolve({ bot: updatedB });
    await flush();
    expect(mocks.dispatch).toHaveBeenCalledWith({ type: "botPatched", bot: updatedB });
    expect(toggleB!.disabled).toBe(false);
    expect(mocks.api).toHaveBeenCalledTimes(2);
  });

  it("drops stale uploadAvatar completion and errors after switching bots or unmounting", async () => {
    const botA = makeBot("bot-a", "Alpha");
    const botB = makeBot("bot-b", "Beta");
    const uploadA = Promise.withResolvers<ImageAttachment | null>();
    let capturedSignal: AbortSignal | undefined;
    mocks.imageAttachmentFromFile.mockImplementation(
      (_file: File, _opt: unknown, options?: { signal?: AbortSignal }) => {
        capturedSignal = options?.signal;
        return uploadA.promise;
      },
    );

    await act(async () => root.render(createElement(RemoteAgentSettingsPanel, { bot: botA })));
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    const avatarFile = new File([new Uint8Array([137, 80, 78, 71])], "avatar.png", { type: "image/png" });
    Object.defineProperty(fileInput!, "files", { value: [avatarFile], configurable: true });
    await act(async () => {
      fileInput!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(mocks.imageAttachmentFromFile).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

    // Switch to bot-b while bot-a's avatar upload is still in flight.
    await act(async () => root.render(createElement(RemoteAgentSettingsPanel, { bot: botB })));
    expect(capturedSignal?.aborted).toBe(true);

    const lateSaved: ImageAttachment = {
      kind: "image",
      id: "img-a",
      path: "/private/attachments/11111111-1111-4111-8111-111111111111.png",
      name: "avatar.png",
      size: 4,
      mime: "image/png",
    };
    uploadA.resolve(lateSaved);
    await flush();

    expect(mocks.discardUnsentUpload).toHaveBeenCalledWith(lateSaved);
    expect(mocks.api).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // Start upload on bot-b, unmount before rejection: no error/state update after unmount.
    const uploadB = Promise.withResolvers<ImageAttachment | null>();
    mocks.imageAttachmentFromFile.mockImplementationOnce(
      (_file: File, _opt: unknown, options?: { signal?: AbortSignal }) => {
        capturedSignal = options?.signal;
        return uploadB.promise;
      },
    );
    const fileInputB = container.querySelector<HTMLInputElement>('input[type="file"]');
    Object.defineProperty(fileInputB!, "files", { value: [avatarFile], configurable: true });
    await act(async () => {
      fileInputB!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    act(() => root.unmount());
    expect(capturedSignal?.aborted).toBe(true);
    uploadB.reject(new Error("late failure after unmount"));
    await flush();
    expect(mocks.api).not.toHaveBeenCalled();
  });

  it("mounts RemoteAgentSettingsPanel in App.tsx with a bot.id-scoped key", () => {
    const appPath = resolve(dirname(fileURLToPath(import.meta.url)), "../App.tsx");
    const appSource = readFileSync(appPath, "utf8");
    expect(appSource).toMatch(/<RemoteAgentSettingsPanel\s+key=\{`[^`]*\$\{bot\.id\}[^`]*`\}/);
  });
});
