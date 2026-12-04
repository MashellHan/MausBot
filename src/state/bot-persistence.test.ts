import { afterEach, describe, expect, it, vi } from "vitest";
import {
  desktopApprovalBridge,
  loadSnapshotBoundary,
  normalizeSnapshotFailure,
  persistBotUpdate,
  persistTaskApproval,
  requestConfirmedBotDeletion,
  threadApprovalModes,
  type TrustedApprovalBridge,
} from "./bot-persistence";
import type { BotAnnouncement } from "./store";

const sampleBot = (overrides: Partial<BotAnnouncement> = {}): BotAnnouncement => ({
  id: "bot-1",
  threadId: "thread-1",
  name: "Pepper",
  title: "Assistant",
  description: "",
  notifications: true,
  color: "blue",
  unread: false,
  modelSelection: { instanceId: "inst-1", model: "model-1" },
  ...overrides,
});

describe("bot-persistence helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as { window?: unknown }).window;
  });

  it("exposes desktopApprovalBridge only when packaged desktop approvals bridge is present", () => {
    expect(desktopApprovalBridge()).toBeUndefined();
    const setMode = vi.fn();
    (globalThis as { window?: unknown }).window = {
      ogb: { approvals: { setMode } },
    };
    // Without packaged host capabilities, desktopApprovalBridge stays undefined.
    expect(desktopApprovalBridge()).toBeUndefined();
  });

  it("derives effective approval modes per thread via threadApprovalModes", () => {
    expect(
      threadApprovalModes({
        approvalMode: "ask",
        autoApprove: false,
        tasks: [
          { threadId: "t1", title: "One", createdAt: 1, unread: false },
          { threadId: "t2", title: "Two", createdAt: 1, unread: false, approvalMode: "custom" },
          { threadId: "t3", title: "Three", createdAt: 1, unread: false, autoApprove: true },
        ],
      }),
    ).toEqual(["ask", "custom", "auto"]);
  });

  it("routes persistTaskApproval through trusted bridge or HTTP PATCH and rejects custom without bridge", async () => {
    const bot = sampleBot();
    const request = vi.fn(async () => ({ bot }));
    const setMode = vi.fn(async () => bot);
    const bridge: TrustedApprovalBridge = { setMode };

    await expect(
      persistTaskApproval("bot-1", "thread-1", { approvalMode: "custom" }, undefined, request),
    ).rejects.toThrow(/desktop/i);

    const viaBridge = await persistTaskApproval(
      "bot-1",
      "thread-1",
      { approvalMode: "auto", pinned: true, acknowledgeLocalAuto: true },
      bridge,
      request,
    );
    expect(viaBridge).toBe(bot);
    expect(request).toHaveBeenCalledWith("/api/bots/bot-1/tasks/thread-1", {
      method: "PATCH",
      body: JSON.stringify({ pinned: true }),
    });
    expect(setMode).toHaveBeenCalledWith("bot-1", "auto", {
      threadId: "thread-1",
      threadOnly: true,
      acknowledgeLocalAuto: true,
    });

    request.mockClear();
    const viaHttp = await persistTaskApproval("bot-1", "thread-1", { autoApprove: false }, undefined, request);
    expect(viaHttp).toBe(bot);
    expect(request).toHaveBeenCalledWith("/api/bots/bot-1/tasks/thread-1", {
      method: "PATCH",
      body: JSON.stringify({ approvalMode: undefined, autoApprove: false, acknowledgeLocalAuto: undefined }),
    });
  });

  it("orders ordinary fields before entering custom and revokes custom before ordinary fields when leaving", async () => {
    const order: string[] = [];
    const bot = sampleBot();
    const request = vi.fn(async () => {
      order.push("http");
      return { bot };
    });
    const setMode = vi.fn(async () => {
      order.push("bridge");
      return bot;
    });

    await persistBotUpdate(
      "bot-1",
      { title: "New", approvalMode: "custom", acknowledgeLocalAuto: true },
      new AbortController().signal,
      request,
      { setMode },
      sampleBot({ approvalMode: "ask" }),
    );
    expect(order).toEqual(["http", "bridge"]);

    order.length = 0;
    await persistBotUpdate(
      "bot-1",
      { title: "Revoked", approvalMode: "ask" },
      new AbortController().signal,
      request,
      { setMode },
      sampleBot({ approvalMode: "custom" }),
    );
    expect(order).toEqual(["bridge", "http"]);
  });

  it("revokes an aborted trusted Full/Custom grant before throwing AbortError", async () => {
    const controller = new AbortController();
    const setMode = vi.fn(async (_id, mode) => {
      if (mode === "full") controller.abort();
      return sampleBot();
    });
    const request = vi.fn(async () => ({ bot: sampleBot() }));

    await expect(
      persistBotUpdate("bot-1", { approvalMode: "full" }, controller.signal, request, { setMode }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(setMode).toHaveBeenNthCalledWith(1, "bot-1", "full", { acknowledgeLocalAuto: false });
    expect(setMode).toHaveBeenNthCalledWith(2, "bot-1", "ask", { acknowledgeLocalAuto: false });
  });

  it("coalesces concurrent requestConfirmedBotDeletion calls per botId and clears after settlement", async () => {
    let resolveDelete!: (value: { ok: boolean }) => void;
    const requestDelete = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => { resolveDelete = resolve; }));
    const onConfirmed = vi.fn();

    const first = requestConfirmedBotDeletion("bot-1", requestDelete, onConfirmed);
    const second = requestConfirmedBotDeletion("bot-1", requestDelete, onConfirmed);
    expect(requestDelete).toHaveBeenCalledTimes(1);
    expect(onConfirmed).not.toHaveBeenCalled();
    resolveDelete({ ok: true });
    await Promise.all([first, second]);

    expect(requestDelete).toHaveBeenCalledTimes(1);
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(onConfirmed).toHaveBeenCalledWith("bot-1", { ok: true });

    // A later deletion for the same botId starts fresh.
    await requestConfirmedBotDeletion("bot-1", async () => ({ ok: true }), onConfirmed);
    expect(onConfirmed).toHaveBeenCalledTimes(2);
  });

  it("isolates peripheral failures in loadSnapshotBoundary and normalizes non-Error causes", async () => {
    expect(normalizeSnapshotFailure("boom")).toBeInstanceOf(Error);
    expect(normalizeSnapshotFailure("boom").message).toBe("boom");

    const failures: Array<{ key: string; message: string }> = [];
    const ok = await loadSnapshotBoundary(
      async () => undefined,
      [
        { key: "routines", load: async () => { throw "routines down"; } },
        { key: "config", load: async () => undefined },
      ],
      (part, error) => failures.push({ key: part.key, message: error.message }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ok).toBe(true);
    expect(failures).toEqual([{ key: "routines", message: "routines down" }]);

    const failed = await loadSnapshotBoundary(
      async () => { throw new Error("chat down"); },
      [],
      () => undefined,
    );
    expect(failed).toBe(false);
  });
});
