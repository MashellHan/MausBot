// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PreviewImage } from "@/components/AttachmentPreview";
import { AttachmentPreviewDialog } from "@/components/AttachmentPreviewDialog";
import { setLocale, t } from "@/lib/i18n";
import { resetCloudPowerForTests } from "./cloud-power";
import { openLiveEvents, type LiveEventSourceLike, type LiveEventsPlatform, type LiveStreamTicketResult } from "./live-events";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function target() {
  const map = new Map<string, Set<() => void>>();
  return {
    addEventListener: (type: string, fn: () => void) => { const s = map.get(type) ?? new Set(); s.add(fn); map.set(type, s); },
    removeEventListener: (type: string, fn: () => void) => { map.get(type)?.delete(fn); },
    emit: (type: string) => { for (const fn of map.get(type) ?? []) fn(); },
  };
}

function liveHarness(initialNow = 1_000) {
  const sources: Array<LiveEventSourceLike & { url: string }> = [];
  const windowTarget = target();
  const documentTarget = target();
  let visible = true;
  let now = initialNow;
  const platform: LiveEventsPlatform = {
    createEventSource: (url) => { const s = { url, onopen: null, onerror: null, onmessage: null, close: vi.fn() }; sources.push(s); return s; },
    windowTarget, documentTarget, isVisible: () => visible, isOnline: () => true, now: () => now,
  };
  return { sources, windowTarget, documentTarget, platform, setVisible: (v: boolean) => { visible = v; }, setNow: (v: number) => { now = v; } };
}

const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
const cleanups: Array<() => void> = [];
let host: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  if (root) { act(() => { root!.unmount(); }); root = null; }
  host?.remove(); host = null;
  vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  resetCloudPowerForTests();
});

describe("T107 live-events ticket recovery boundaries", () => {
  it("aborts an expired hung ticket immediately when clock jumps past ticketTimeoutMs on wake and ignores late stale resolution", async () => {
    vi.useFakeTimers();
    const h = liveHarness(1_000);
    const signals: AbortSignal[] = [];
    const onError = vi.fn();
    let resolveStale!: (result: LiveStreamTicketResult) => void;
    let calls = 0;
    const acquireTicket = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return ++calls === 1
        ? new Promise<LiveStreamTicketResult>((resolve) => { resolveStale = resolve; })
        : Promise.resolve({ ok: true as const, ticket: "fresh-tkt" });
    });
    const stop = openLiveEvents({ onFrame: vi.fn(), onSnapshotRequired: async () => true, onError, ticketTimeoutMs: 1_000 }, { ...h.platform, acquireTicket });
    cleanups.push(stop);

    h.setVisible(false); h.documentTarget.emit("visibilitychange");
    h.setNow(3_000); h.setVisible(true); h.documentTarget.emit("visibilitychange");
    expect(signals[0]!.aborted).toBe(true);
    expect(acquireTicket).toHaveBeenCalledTimes(2);

    await flush();
    expect(h.sources).toHaveLength(1);
    expect(h.sources[0]!.url).toContain("ticket=fresh-tkt");

    resolveStale({ ok: true, ticket: "stale" });
    await flush();
    expect(h.sources).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores async rejection from an old ticket generation aborted by online recovery and leaves no dangling timers", async () => {
    vi.useFakeTimers();
    const h = liveHarness(1_000);
    const signals: AbortSignal[] = [];
    const onError = vi.fn();
    let rejectStale!: (reason?: unknown) => void;
    let calls = 0;
    const acquireTicket = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return ++calls === 1
        ? new Promise<LiveStreamTicketResult>((_resolve, reject) => { rejectStale = reject; })
        : Promise.resolve({ ok: true as const, ticket: "online-tkt" });
    });
    const stop = openLiveEvents({ onFrame: vi.fn(), onSnapshotRequired: async () => true, onError, ticketTimeoutMs: 10_000 }, { ...h.platform, acquireTicket });
    cleanups.push(stop);

    h.windowTarget.emit("online");
    expect(signals[0]!.aborted).toBe(true);
    await flush();
    expect(h.sources).toHaveLength(1);
    expect(h.sources[0]!.url).toContain("ticket=online-tkt");

    rejectStale(new Error("aborted stale ticket"));
    await flush();
    expect(onError).not.toHaveBeenCalled();
    expect(h.sources).toHaveLength(1);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("T107 AttachmentPreviewDialog id tracking and detached opener unmount boundaries", () => {
  it("tracks active item by stable id when src updates in-place with prepended sibling, preserves focus, and unmounts cleanly if opener detaches", async () => {
    setLocale("en"); vi.stubGlobal("ClipboardItem", undefined);
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    const opener = document.createElement("button"); document.body.append(opener); opener.focus();

    type IdPreviewImage = PreviewImage & { id: string };
    const first: IdPreviewImage = { id: "att-1", src: "blob:local-1", name: "first.png" };
    const second: IdPreviewImage = { id: "att-2", src: "blob:local-2", name: "second.png" };
    try {
      await act(async () => { root!.render(createElement(AttachmentPreviewDialog, { image: second, images: [first, second], initialIndex: 1, onClose: vi.fn() })); });
      const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
      const nextBtn = dialog()!.querySelector<HTMLButtonElement>(`button[aria-label="${t("attach.next")}"]`)!;
      nextBtn.focus();
      expect(document.activeElement).toBe(nextBtn);

      const prepended: IdPreviewImage = { id: "att-0", src: "/api/attachments/0.png", name: "zero.png" };
      const uploadedSecond: IdPreviewImage = { id: "att-2", src: "/api/attachments/uploaded-2.png", name: "second.png" };
      await act(async () => { root!.render(createElement(AttachmentPreviewDialog, { image: uploadedSecond, images: [prepended, first, uploadedSecond], initialIndex: 1, onClose: vi.fn() })); });
      expect(dialog()!.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe("/api/attachments/uploaded-2.png");
      expect(dialog()!.textContent).toContain("second.png");
      expect(dialog()!.textContent).toContain(t("attach.position", { index: 3, count: 3 }));
      expect(dialog()!.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).toBe(nextBtn);

      const focusSpy = vi.spyOn(opener, "focus");
      opener.remove();
      expect(() => { act(() => { root!.unmount(); }); }).not.toThrow();
      root = null;
      expect(focusSpy).not.toHaveBeenCalled();
    } finally { opener.remove(); }
  });
});
