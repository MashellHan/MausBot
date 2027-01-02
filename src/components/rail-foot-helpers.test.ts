// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudPlanSnapshot } from "../../electron/cloud-account.mjs";
import type { ServerUpdateCheck } from "@/lib/server-update";
import type { UpdaterState } from "@/lib/updater";
import type { AccountSummary } from "./settings/account-summary-core";

const mocks = vi.hoisted(() => ({
  appVersion: vi.fn(() => "1.2.3"),
  openExternalLink: vi.fn(),
  pageIsThisComputer: vi.fn(() => true),
  otherServerName: null as string | null,
  updaterState: null as UpdaterState | null,
  api: vi.fn(),
  cloudPlanSnapshot: null as CloudPlanSnapshot | null,
  accountSummary: { signedIn: null, email: null, plan: null, paid: false } as AccountSummary,
}));

vi.mock("@/lib/app-links", () => ({
  appVersion: () => mocks.appVersion(),
  openExternalLink: (...args: unknown[]) => mocks.openExternalLink(...args),
}));
vi.mock("@/lib/companion-bridge", () => ({
  pageIsThisComputer: () => mocks.pageIsThisComputer(),
}));
vi.mock("@/lib/other-server", () => ({
  useOtherServerName: () => mocks.otherServerName,
}));
vi.mock("@/lib/updater", async (original) => ({
  ...(await original<typeof import("@/lib/updater")>()),
  useUpdaterState: () => mocks.updaterState,
}));
vi.mock("@/state/api", () => ({
  api: (...args: unknown[]) => mocks.api(...args),
}));
vi.mock("./CloudTrialNotice", () => ({
  useCloudPlanSnapshot: () => mocks.cloudPlanSnapshot,
}));
vi.mock("./settings/account-summary-core", () => ({
  useAccountSummary: () => mocks.accountSummary,
}));

const {
  UpdateIcon,
  helpMenuItems,
  simpleUpdateTop,
  updateBusy,
  updateHasButton,
  updateLabel,
  updateNoteworthy,
  updatePhase,
  useRailPlanEntry,
  useServerUpdateItem,
  useUpdateEntry,
  useUpdateItem,
} = await import("./rail-foot-helpers");

let container: HTMLDivElement;
let root: Root;

function renderHook<T>(useHook: () => T) {
  let latest!: T;
  function Probe() {
    latest = useHook();
    return null;
  }
  const rerender = () => {
    act(() => {
      root.render(createElement(Probe));
    });
  };
  rerender();
  return { get: () => latest, rerender };
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.appVersion.mockReturnValue("1.2.3");
  mocks.openExternalLink.mockReset();
  mocks.pageIsThisComputer.mockReturnValue(true);
  mocks.otherServerName = null;
  mocks.updaterState = null;
  mocks.api.mockReset();
  mocks.cloudPlanSnapshot = null;
  mocks.accountSummary = { signedIn: null, email: null, plan: null, paid: false };
  delete (window as { ogb?: unknown }).ogb;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  delete (window as { ogb?: unknown }).ogb;
  vi.useRealTimers();
});

describe("rail-foot-helpers pure state and menu helpers", () => {
  it("computes updatePhase, updateBusy, updateHasButton, updateNoteworthy, and UpdateIcon across phases", () => {
    expect(updatePhase(null, false)).toBe("idle");
    expect(updatePhase({ status: "idle" }, true)).toBe("up-to-date");
    expect(updatePhase({ status: "downloading", percent: 42 }, true)).toBe("downloading");
    expect(updatePhase({ status: "error", message: "boom" }, true)).toBe("error");

    expect(updateBusy("idle")).toBe(false);
    expect(updateBusy("idle", true)).toBe(true);
    expect(updateBusy("checking")).toBe(true);
    expect(updateBusy("downloading")).toBe(true);
    expect(updateBusy("preparing")).toBe(true);
    expect(updateBusy("installing")).toBe(true);
    expect(updateBusy("downloaded")).toBe(false);

    expect(updateHasButton("downloading")).toBe(true);
    expect(updateHasButton("preparing")).toBe(true);
    expect(updateHasButton("downloaded")).toBe(true);
    expect(updateHasButton("installing")).toBe(true);
    expect(updateHasButton("checking")).toBe(false);
    expect(updateHasButton("error")).toBe(false);

    expect(updateNoteworthy("idle")).toBe(false);
    expect(updateNoteworthy("up-to-date")).toBe(false);
    expect(updateNoteworthy("checking")).toBe(false);
    expect(updateNoteworthy("idle", true)).toBe(true);
    expect(updateNoteworthy("downloaded")).toBe(true);
    expect(updateNoteworthy("error")).toBe(true);

    expect(renderToStaticMarkup(createElement(UpdateIcon, { phase: "downloading", pending: false }))).toContain("animate-spin");
    expect(renderToStaticMarkup(createElement(UpdateIcon, { phase: "idle", pending: true }))).toContain("animate-spin");
    expect(renderToStaticMarkup(createElement(UpdateIcon, { phase: "up-to-date", pending: false }))).toContain("lucide-check");
    expect(renderToStaticMarkup(createElement(UpdateIcon, { phase: "downloaded", pending: false }))).toContain("lucide-arrow-down-to-line");
    expect(renderToStaticMarkup(createElement(UpdateIcon, { phase: "idle", pending: false }))).toContain("lucide-refresh-cw");
  });

  it("formats updateLabel across downloading, downloaded, installing, error, and fallback states", () => {
    expect(updateLabel("downloading", { status: "downloading" })).toBe("Starting download…");
    expect(updateLabel("downloading", { status: "downloading", percent: 49.6 })).toBe("Downloading… 50%");
    expect(updateLabel("preparing", { status: "preparing" })).toBe("Preparing update…");

    const downloadedNoVersion = updateLabel("downloaded", { status: "downloaded" });
    expect(downloadedNoVersion).not.toContain("  ");
    expect(downloadedNoVersion).toContain("Restart to update");
    expect(updateLabel("downloaded", { status: "downloaded", version: "2.0.0", installMode: "handoff" })).toContain("2.0.0");
    expect(updateLabel("downloaded", { status: "downloaded", version: "2.0.0", installMode: "handoff" })).toContain("Install");

    expect(updateLabel("installing", { status: "installing", message: "Applying patch…" })).toBe("Applying patch…");
    expect(updateLabel("installing", { status: "installing", installMode: "handoff" })).toBe("Opening a terminal…");
    expect(updateLabel("installing", { status: "installing" })).toBe("Restarting to update…");

    expect(updateLabel("checking", { status: "checking" })).toBe("Checking for updates…");
    expect(updateLabel("handed-off", { status: "handed-off" })).toBe("Finish the update in your terminal");
    expect(updateLabel("error", { status: "error", message: "  Disk full  " })).toBe("Disk full");
    expect(updateLabel("error", { status: "error", message: "   " })).toBe("The update didn't finish. Try again.");
    expect(updateLabel("up-to-date", null)).toBe("You're up to date");
    expect(updateLabel("idle", null)).toBe("Check for updates");
  });

  it("raises only actionable desktop/server updates in simpleUpdateTop and structures helpMenuItems separators", () => {
    expect(simpleUpdateTop(null)).toBeNull();
    expect(simpleUpdateTop({ source: "desktop", phase: "idle" })).toBeNull();
    expect(simpleUpdateTop({ source: "desktop", phase: "downloaded" })).toEqual({ label: "Update ready", action: "Restart" });
    expect(simpleUpdateTop({ source: "desktop", phase: "downloaded", installMode: "handoff" })).toEqual({ label: "Update ready", action: "Install" });
    expect(simpleUpdateTop({ source: "desktop", phase: "error" })).toEqual({ label: "Update failed", action: "Retry" });
    expect(simpleUpdateTop({ source: "desktop", phase: "error", manualReleaseUrl: "https://example.com/releases" })).toEqual({
      label: "Update failed",
      action: "Open releases",
    });
    expect(simpleUpdateTop({ source: "server", phase: "available" })).toEqual({ label: "Update ready", action: "Install" });
    expect(simpleUpdateTop({ source: "server", phase: "reload" })).toEqual({ label: "Update ready", action: "Restart" });
    expect(simpleUpdateTop({ source: "server", phase: "error" })).toBeNull();

    const actions = {
      onShortcuts: vi.fn(),
      onAbout: vi.fn(),
      onHelp: vi.fn(),
      onFeedback: vi.fn(),
    };
    const withoutUpdate = helpMenuItems({ ...actions, update: null });
    expect(withoutUpdate.map((item) => item.key)).toEqual(["help", "shortcuts", "feedback", "about"]);
    expect(withoutUpdate.find((item) => item.key === "about")?.separatorBefore).toBe(true);

    const onWhatsNew = vi.fn();
    const updateRow = { key: "update", label: "Check for updates", onSelect: vi.fn() };
    const withUpdate = helpMenuItems({ ...actions, onWhatsNew, update: updateRow });
    expect(withUpdate.map((item) => item.key)).toEqual(["help", "whats-new", "shortcuts", "feedback", "update", "about"]);
    expect(withUpdate.find((item) => item.key === "update")?.separatorBefore).toBe(true);
    expect(withUpdate.find((item) => item.key === "about")?.separatorBefore).toBe(false);
  });
});

describe("rail-foot-helpers React hooks", () => {
  it("useUpdateItem manages check/up-to-date timer, install pending state, retryable guard, and manual release links", () => {
    vi.useFakeTimers();
    const check = vi.fn(() => Promise.resolve());
    const install = vi.fn(() => Promise.resolve());

    const empty = renderHook(() => useUpdateItem());
    expect(empty.get()).toBeNull();

    (window as { ogb?: unknown }).ogb = { updater: { check, install, onState: () => () => {} } };
    mocks.updaterState = { status: "idle" };
    empty.rerender();

    expect(empty.get()?.phase).toBe("idle");
    act(() => {
      empty.get()!.item.onSelect();
    });
    expect(check).toHaveBeenCalledTimes(1);
    expect(empty.get()?.phase).toBe("up-to-date");

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(empty.get()?.phase).toBe("idle");

    mocks.updaterState = { status: "downloaded", version: "2.1.0" };
    empty.rerender();
    expect(empty.get()?.item.attention).toBe(true);
    expect(empty.get()?.item.attentionTone).toBe("accent");
    act(() => {
      empty.get()!.item.onSelect();
    });
    expect(install).toHaveBeenCalledTimes(1);
    expect(empty.get()?.pending).toBe(true);
    expect(empty.get()?.item.disabled).toBe(true);

    mocks.updaterState = { status: "installing" };
    empty.rerender();
    expect(empty.get()?.pending).toBe(false);

    mocks.updaterState = { status: "error", retryable: false, message: "Blocked" };
    empty.rerender();
    expect(empty.get()?.item.disabled).toBe(true);
    expect(empty.get()?.item.attentionTone).toBe("danger");

    mocks.updaterState = {
      status: "error",
      retryable: false,
      manualReleaseUrl: "https://github.com/MashellHan/MausBot/releases",
    };
    empty.rerender();
    expect(empty.get()?.item.disabled).toBe(false);
    act(() => {
      empty.get()!.item.onSelect();
    });
    expect(mocks.openExternalLink).toHaveBeenCalledWith("https://github.com/MashellHan/MausBot/releases");
  });

  it("useServerUpdateItem transitions through checking, available, up-to-date auto-reset, and error", async () => {
    vi.useFakeTimers();

    const disabled = renderHook(() => useServerUpdateItem(false));
    expect(disabled.get()).toBeNull();

    let resolveCheck!: (value: ServerUpdateCheck) => void;
    mocks.api.mockImplementationOnce(
      () => new Promise<ServerUpdateCheck>((resolve) => {
        resolveCheck = resolve;
      }),
    );

    const hook = renderHook(() => useServerUpdateItem(true));
    expect(hook.get()?.source).toBe("server");
    expect(hook.get()?.phase).toBe("idle");

    act(() => {
      hook.get()!.item.onSelect();
    });
    expect(hook.get()?.phase).toBe("checking");
    expect(hook.get()?.item.disabled).toBe(true);
    expect(mocks.api).toHaveBeenCalledWith("/api/updates/check", { timeoutMs: 20_000 });

    resolveCheck({
      current: "1.2.3",
      install: "npm",
      latest: "1.3.0",
      available: true,
      releaseUrl: "https://github.com/MashellHan/MausBot/releases/tag/v1.3.0",
    });
    await flushMicrotasks();

    expect(hook.get()?.phase).toBe("available");
    expect(hook.get()?.item.attention).toBe(true);
    act(() => {
      hook.get()!.item.onSelect();
    });
    expect(mocks.openExternalLink).toHaveBeenCalledWith("https://github.com/MashellHan/MausBot/releases/tag/v1.3.0");

    mocks.api.mockResolvedValueOnce({ current: "1.2.3", install: "npm", available: false });
    const upToDateHook = renderHook(() => useServerUpdateItem(true));
    act(() => {
      upToDateHook.get()!.item.onSelect();
    });
    await flushMicrotasks();
    expect(upToDateHook.get()?.phase).toBe("up-to-date");
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(upToDateHook.get()?.phase).toBe("idle");

    mocks.api.mockRejectedValueOnce(new Error("offline"));
    act(() => {
      upToDateHook.get()!.item.onSelect();
    });
    await flushMicrotasks();
    expect(upToDateHook.get()?.phase).toBe("error");
    expect(upToDateHook.get()?.item.attentionTone).toBe("danger");
  });

  it("useUpdateEntry routes desktop cloud pages to openComputer and useRailPlanEntry guards remote/browser states", async () => {
    const openComputer = vi.fn(() => Promise.reject(new Error("closed")));
    mocks.pageIsThisComputer.mockReturnValue(false);
    (window as { ogb?: unknown }).ogb = { rail: { openComputer } };

    const entryHook = renderHook(() => useUpdateEntry(true));
    expect(entryHook.get()?.source).toBeUndefined();
    expect(entryHook.get()?.label).toContain("This computer");
    act(() => {
      entryHook.get()!.item.onSelect();
    });
    await flushMicrotasks();
    expect(openComputer).toHaveBeenCalledWith("app");

    // Without cloudHome, falls back to server update entry
    const fallbackHook = renderHook(() => useUpdateEntry(false));
    expect(fallbackHook.get()?.source).toBe("server");

    // useRailPlanEntry: hidden when remote client active or cloudAccount absent
    (window as { ogb?: unknown }).ogb = { remoteClient: { active: true }, cloudAccount: {} };
    const planHook = renderHook(() => useRailPlanEntry());
    expect(planHook.get()).toBeNull();

    (window as { ogb?: unknown }).ogb = { cloudAccount: {}, cloudPlan: {} };
    mocks.accountSummary = { signedIn: true, email: "a@b.com", plan: "Pro", paid: true };
    mocks.cloudPlanSnapshot = {
      status: "paid",
      tier: "pro",
      usage: {
        meters: [{ used: 42, max: 100, usedUp: false }],
      },
    } as unknown as CloudPlanSnapshot;
    planHook.rerender();
    expect(planHook.get()?.percent).toBe(42);
    expect(planHook.get()?.line).toContain("Pro");
    expect(planHook.get()?.line).toContain("42%");

    mocks.cloudPlanSnapshot = null;
    mocks.accountSummary = { signedIn: false, email: null, plan: null, paid: false };
    planHook.rerender();
    expect(planHook.get()?.percent).toBeNull();
    expect(planHook.get()?.line).toBe("Free · Add a Cloud");
  });
});
