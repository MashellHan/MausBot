// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { ActivityEntry } from "@/lib/activity";

type ActivityResponse = { entries: ActivityEntry[]; total: number; retentionDays: number };
type PendingRequest = {
  path: string;
  signal: AbortSignal | undefined;
  resolve: (value: ActivityResponse) => void;
  reject: (reason?: unknown) => void;
};

const fx = vi.hoisted(() => ({
  api: vi.fn(),
}));

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: (...args: unknown[]) => fx.api(...args),
}));

const { ActivitySection } = await import("./ActivitySection");

const entry = (who: string, at: string): ActivityEntry => ({
  type: "approval",
  at,
  who,
  what: "user-approved",
  source: "user",
  bot: "Ops",
  tool: "Bash",
  summary: `run by ${who}`,
  threadId: "t1",
});

let host: HTMLDivElement;
let root: Root;
let pending: PendingRequest[];

function setWho(value: string) {
  const input = host.querySelector<HTMLInputElement>("input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  pending = [];
  fx.api.mockReset();
  fx.api.mockImplementation((path: string, init?: { signal?: AbortSignal }) => new Promise<ActivityResponse>((resolve, reject) => {
    pending.push({ path, signal: init?.signal, resolve, reject });
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("ActivitySection request race and unmount cancellation", () => {
  it("aborts superseded requests and ignores stale late resolutions or rejections", async () => {
    await act(async () => { root.render(createElement(ActivitySection)); });
    await act(async () => { vi.advanceTimersByTime(250); });
    expect(pending).toHaveLength(1);
    const reqA = pending[0]!;
    expect(reqA.path).toBe("/api/admin-activity");
    expect(reqA.signal?.aborted).toBe(false);

    // Filter changes to who=ada -> fires request B and aborts request A.
    await act(async () => { setWho("ada"); });
    await act(async () => { vi.advanceTimersByTime(250); });
    expect(pending).toHaveLength(2);
    const reqB = pending[1]!;
    expect(reqB.path).toBe("/api/admin-activity?who=ada");
    expect(reqA.signal?.aborted).toBe(true);
    expect(reqB.signal?.aborted).toBe(false);

    // Fast request B settles first with filtered rows.
    await act(async () => {
      reqB.resolve({ entries: [entry("ada@example.test", "2026-12-23T10:00:00.000Z")], total: 1, retentionDays: 90 });
      await Promise.resolve();
    });
    expect(host.textContent).toContain("ada@example.test");
    expect(host.querySelector('[role="alert"]')).toBeNull();

    // Slow request A resolves late: must not overwrite B's rows.
    await act(async () => {
      reqA.resolve({ entries: [entry("stale@example.test", "2026-12-22T10:00:00.000Z")], total: 99, retentionDays: 30 });
      await Promise.resolve();
    });
    expect(host.textContent).toContain("ada@example.test");
    expect(host.textContent).not.toContain("stale@example.test");

    // Another superseded request rejecting late must not surface a stale error alert.
    await act(async () => { setWho("grace"); });
    await act(async () => { vi.advanceTimersByTime(250); });
    const reqC = pending[2]!;
    await act(async () => { setWho("linus"); });
    await act(async () => { vi.advanceTimersByTime(250); });
    const reqD = pending[3]!;
    expect(reqC.signal?.aborted).toBe(true);
    await act(async () => {
      reqD.resolve({ entries: [entry("linus@example.test", "2026-12-23T11:00:00.000Z")], total: 1, retentionDays: 90 });
      reqC.reject(new Error("stale network failure"));
      await Promise.resolve();
    });
    expect(host.textContent).toContain("linus@example.test");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps loading true while newer request B is still in flight even if older request A finishes earlier", async () => {
    await act(async () => { root.render(createElement(ActivitySection)); });
    await act(async () => { vi.advanceTimersByTime(250); });
    const reqA = pending[0]!;
    const refreshButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
    expect(refreshButton().disabled).toBe(true);

    await act(async () => { setWho("ada"); });
    await act(async () => { vi.advanceTimersByTime(250); });
    const reqB = pending[1]!;

    // Older request A settles before B finishes: loading must stay true.
    await act(async () => {
      reqA.reject(new Error("aborted"));
      await Promise.resolve();
    });
    expect(refreshButton().disabled).toBe(true);
    expect(host.querySelector('[role="alert"]')).toBeNull();

    // Once B finishes, loading becomes false.
    await act(async () => {
      reqB.resolve({ entries: [entry("ada@example.test", "2026-12-23T10:00:00.000Z")], total: 1, retentionDays: 90 });
      await Promise.resolve();
    });
    expect(refreshButton().disabled).toBe(false);
    expect(host.textContent).toContain("ada@example.test");
  });

  it("aborts in-flight requests on unmount", async () => {
    await act(async () => { root.render(createElement(ActivitySection)); });
    await act(async () => { vi.advanceTimersByTime(250); });
    const reqA = pending[0]!;
    expect(reqA.signal?.aborted).toBe(false);

    await act(async () => { root.unmount(); });
    expect(reqA.signal?.aborted).toBe(true);
  });
});
