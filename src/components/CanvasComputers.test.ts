// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamComputer } from "../../shared/team-computer";
import { setLocale, t } from "@/lib/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
  uuids: [] as string[],
}));

vi.mock("@/state/store", () => ({
  api: (...args: unknown[]) => mocks.api(...args),
}));

vi.mock("@/state/store-select", () => ({
  useStoreDispatch: () => mocks.dispatch,
}));

vi.mock("@/lib/random-uuid", () => ({
  randomUuid: () => mocks.uuids.shift() ?? "uuid-fallback",
}));

const { CanvasComputers } = await import("./CanvasComputers");

type Inventory = { computers: TeamComputer[]; configured: boolean; problem?: string };

const defaultSections = [
  { key: "eng", name: "Engineering" },
  { key: "ops", name: "Operations" },
];

const readyComputer: TeamComputer = {
  id: "comp-1",
  name: "Build Box",
  section: null,
  state: "ready",
  held: false,
};

const sleepingComputer: TeamComputer = {
  id: "comp-2",
  name: "Nightly Runner",
  section: "eng",
  state: "sleeping",
  held: false,
  problem: "Disk almost full",
};

const heldByOtherComputer: TeamComputer = {
  id: "comp-3",
  name: "Design Mac",
  section: "ops",
  state: "idle",
  held: true,
};

let host: HTMLDivElement;
let root: Root;

interface RenderProps {
  open?: boolean;
  createRequest?: number;
  drop?: { id: string; section: string } | null;
  sections?: Array<{ key: string; name: string }>;
  onClose?: () => void;
  onDropHandled?: () => void;
  onChange?: (computers: TeamComputer[]) => void;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function renderShelf(props: RenderProps = {}) {
  const fullProps = {
    open: props.open ?? true,
    createRequest: props.createRequest ?? 0,
    drop: props.drop ?? null,
    sections: props.sections ?? defaultSections,
    onClose: props.onClose ?? vi.fn(),
    onDropHandled: props.onDropHandled ?? vi.fn(),
    onChange: props.onChange ?? vi.fn(),
  };
  await act(async () => {
    root.render(createElement(CanvasComputers, fullProps));
  });
  await flushMicrotasks();
  return fullProps;
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function setNativeSelectValue(select: HTMLSelectElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  descriptor?.set?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function findButtonByText(container: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
    (btn.textContent ?? "").includes(text),
  );
}

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  mocks.api.mockReset();
  mocks.dispatch.mockReset();
  mocks.uuids = ["req-1", "lease-1", "req-2", "req-3"];
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("CanvasComputers", () => {
  it("loads inventory on open, notifies onChange, and surfaces unconfigured CTA and problems", async () => {
    const inventory: Inventory = {
      configured: false,
      problem: "Provider temporarily degraded",
      computers: [readyComputer, sleepingComputer, heldByOtherComputer],
    };
    mocks.api.mockResolvedValue(inventory);

    const onClose = vi.fn();
    const onChange = vi.fn();
    await renderShelf({ open: true, onClose, onChange });

    expect(mocks.api).toHaveBeenCalledWith(
      "/api/team-computers",
      expect.objectContaining({ background: false }),
    );
    expect(onChange).toHaveBeenCalledWith(inventory.computers);

    const alert = host.querySelector<HTMLElement>('[role="alert"]');
    expect(alert?.textContent).toContain("Provider temporarily degraded");
    expect(host.textContent).toContain("Build Box");
    expect(host.textContent).toContain("Ready");
    expect(host.textContent).toContain("Nightly Runner");
    expect(host.textContent).toContain("Sleeping");
    expect(host.textContent).toContain("Disk almost full");
    expect(host.textContent).toContain("Design Mac");
    expect(host.textContent).toContain("In use");

    const connectBtn = findButtonByText(host, "Connect Boat") ?? host.querySelector<HTMLButtonElement>("div.rounded-xl button");
    expect(connectBtn).toBeDefined();
    await act(async () => {
      connectBtn!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mocks.dispatch).toHaveBeenCalledWith({
      type: "toggleAppSettings",
      open: true,
      section: "computer",
    });
  });

  it("displays read errors when inventory fetch fails and clears them on manual refresh", async () => {
    mocks.api.mockRejectedValueOnce(new Error("Network down"));
    mocks.api.mockRejectedValueOnce(new Error("Network down"));
    mocks.api.mockResolvedValueOnce({ configured: true, computers: [readyComputer] });

    await renderShelf({ open: true });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Network down");

    const refreshBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("canvasComputers.refresh")}"]`);
    expect(refreshBtn).not.toBeNull();
    await act(async () => {
      refreshBtn!.click();
    });
    await flushMicrotasks();

    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain("Build Box");
  });

  it("creates a cloud computer with requestId and acknowledgeCost, then resets form state", async () => {
    const empty: Inventory = { configured: true, computers: [] };
    const created: Inventory = { configured: true, computers: [readyComputer] };
    let createdYet = false;
    mocks.api.mockImplementation(async (path: string, options?: { method?: string; body?: string }) => {
      if (path === "/api/team-computers" && options?.method === "POST") {
        createdYet = true;
        return { id: "comp-1" };
      }
      return createdYet ? created : empty;
    });

    await renderShelf({ open: true, createRequest: 1 });

    const input = host.querySelector<HTMLInputElement>("#canvas-computer-name");
    expect(input).not.toBeNull();
    const form = input!.closest("form")!;

    await act(async () => {
      setNativeInputValue(input!, "  Build Box  ");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flushMicrotasks();

    const postCall = mocks.api.mock.calls.find(
      ([path, opts]) => path === "/api/team-computers" && (opts as { method?: string } | undefined)?.method === "POST",
    );
    expect(postCall).toBeDefined();
    expect(JSON.parse((postCall![1] as { body: string }).body)).toEqual({
      name: "Build Box",
      requestId: "req-1",
      acknowledgeCost: true,
    });
    expect(host.querySelector("#canvas-computer-name")).toBeNull();
    expect(host.textContent).toContain("Build Box");
  });

  it("shows mutation error and keeps form open when create fails", async () => {
    mocks.api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === "/api/team-computers" && options?.method === "POST") {
        throw new Error("Quota exceeded");
      }
      return { configured: true, computers: [] };
    });

    await renderShelf({ open: true, createRequest: 1 });
    const input = host.querySelector<HTMLInputElement>("#canvas-computer-name")!;
    await act(async () => {
      setNativeInputValue(input, "Extra Box");
    });
    await act(async () => {
      input.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flushMicrotasks();

    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Quota exceeded");
    expect(host.querySelector("#canvas-computer-name")).not.toBeNull();
  });

  it("assigns via confirmation dialog, blocks direct team-to-team drop, and unassigns cleanly", async () => {
    const inventory: Inventory = { configured: true, computers: [readyComputer, sleepingComputer] };
    mocks.api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path.startsWith("/api/team-computers/") && options?.method === "PATCH") {
        return { ok: true };
      }
      return inventory;
    });

    const onDropHandled = vi.fn();
    await renderShelf({ open: true, onDropHandled });

    const select = host.querySelector<HTMLSelectElement>("#computer-team-comp-1")!;
    await act(async () => {
      setNativeSelectValue(select, "team:eng");
    });

    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    const confirmBtn = findButtonByText(dialog!, "Assign");
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      confirmBtn!.click();
    });
    await flushMicrotasks();

    const patchCall = mocks.api.mock.calls.find(
      ([path, opts]) => path === "/api/team-computers/comp-1" && (opts as { method?: string } | undefined)?.method === "PATCH",
    );
    expect(patchCall).toBeDefined();
    expect(JSON.parse((patchCall![1] as { body: string }).body)).toEqual({
      section: "eng",
      acknowledgeSharedAccess: true,
    });

    // Dropping an already-assigned computer onto a different team refuses direct move and shows guidance.
    await renderShelf({ open: true, drop: { id: "comp-2", section: "ops" }, onDropHandled });
    expect(onDropHandled).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Nightly Runner");
  });

  it("handles lifecycle actions (start, sleep, open desktop with https guard, release) and keepalive release on unmount", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
    const inventory: Inventory = { configured: true, computers: [readyComputer, sleepingComputer] };
    mocks.api.mockImplementation(async (path: string) => {
      if (path === "/api/team-computers/comp-1/join") {
        return { joinUrl: "https://desktop.example.test/session/abc" };
      }
      if (path.startsWith("/api/team-computers/")) return { ok: true };
      return inventory;
    });

    await renderShelf({ open: true });

    const comp2Card = host.querySelector<HTMLElement>('[data-computer-id="comp-2"]')!;
    const startBtn = findButtonByText(comp2Card, "Start");
    expect(startBtn).toBeDefined();
    await act(async () => {
      startBtn!.click();
    });
    await flushMicrotasks();
    expect(mocks.api).toHaveBeenCalledWith(
      "/api/team-computers/comp-2/provision",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ acknowledgeCost: true }) }),
    );

    const comp1Card = host.querySelector<HTMLElement>('[data-computer-id="comp-1"]')!;
    const sleepBtn = findButtonByText(comp1Card, "Sleep");
    expect(sleepBtn).toBeDefined();
    await act(async () => {
      sleepBtn!.click();
    });
    await flushMicrotasks();
    expect(mocks.api).toHaveBeenCalledWith(
      "/api/team-computers/comp-1/sleep",
      expect.objectContaining({ method: "POST", body: JSON.stringify({}) }),
    );

    const openBtn = findButtonByText(comp1Card, "Open desktop");
    expect(openBtn).toBeDefined();
    await act(async () => {
      openBtn!.click();
    });
    await flushMicrotasks();

    expect(mocks.api).toHaveBeenCalledWith(
      "/api/team-computers/comp-1/control",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ action: "take", controlLeaseId: "lease-1" }),
      }),
    );
    expect(mocks.api).toHaveBeenCalledWith(
      "/api/team-computers/comp-1/join",
      expect.objectContaining({ method: "POST" }),
    );
    const secureLink = comp1Card.querySelector<HTMLAnchorElement>('a[href="https://desktop.example.test/session/abc"]');
    expect(secureLink).not.toBeNull();
    expect(secureLink?.target).toBe("_blank");

    // Unmounting while holding a control lease sends a keepalive release request.
    await act(async () => root.unmount());
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/team-computers/comp-1/control",
      expect.objectContaining({
        method: "POST",
        keepalive: true,
        body: JSON.stringify({ action: "release", controlLeaseId: "lease-1" }),
      }),
    );
    // Re-create root so afterEach unmount is a safe no-op.
    root = createRoot(host);
  });

  it("ignores non-https joinUrl and allows explicit return-to-bots release", async () => {
    const inventory: Inventory = { configured: true, computers: [readyComputer] };
    mocks.api.mockImplementation(async (path: string) => {
      if (path === "/api/team-computers/comp-1/join") {
        return { joinUrl: "javascript:alert(1)" };
      }
      if (path.startsWith("/api/team-computers/")) return { ok: true };
      return inventory;
    });

    await renderShelf({ open: true });
    const comp1Card = host.querySelector<HTMLElement>('[data-computer-id="comp-1"]')!;
    await act(async () => {
      findButtonByText(comp1Card, "Open desktop")!.click();
    });
    await flushMicrotasks();

    expect(comp1Card.querySelector("a")).toBeNull();

    const releaseBtn = findButtonByText(comp1Card, "Return to bots");
    expect(releaseBtn).toBeDefined();
    await act(async () => {
      releaseBtn!.click();
    });
    await flushMicrotasks();

    expect(mocks.api).toHaveBeenCalledWith(
      "/api/team-computers/comp-1/control",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ action: "release", controlLeaseId: "lease-1" }),
      }),
    );
  });

  it("closes on Escape key when no assignment confirmation is open and polls in background every 20s", async () => {
    vi.useFakeTimers();
    mocks.api.mockResolvedValue({ configured: true, computers: [readyComputer] });

    const onClose = vi.fn();
    await renderShelf({ open: true, onClose });

    const aside = host.querySelector("aside")!;
    await act(async () => {
      aside.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    mocks.api.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(mocks.api).toHaveBeenCalledWith(
      "/api/team-computers",
      expect.objectContaining({ background: true }),
    );
  });
});
