// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import { productName } from "@/lib/brand";
import type { AppState, Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
  state: {
    bots: [] as Bot[],
    computerControl: {} as AppState["computerControl"],
  },
  obscured: false,
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: fixture.api,
    useStore: () => ({
      state: {
        ...original.initialState,
        bots: fixture.state.bots,
        computerControl: fixture.state.computerControl,
      },
      dispatch: fixture.dispatch,
    }),
  };
});

vi.mock("@/components/DesktopCapabilities", () => ({
  useCaptionChrome: () => ({ dragProps: {} }),
}));

vi.mock("@/lib/native-view-obscured", () => ({
  useNativeViewObscured: (explicit: boolean) => explicit || fixture.obscured,
}));

vi.mock("@/lib/random-uuid", () => ({
  randomUuid: () => "lease-test-1",
}));

const { LocalVmWorkspace } = await import("./LocalVmWorkspace");

function makeBot(overrides: Partial<Bot> & { id: string; name: string }): Bot {
  return {
    threadId: `thread-${overrides.id}`,
    title: "",
    description: "",
    color: "green",
    computer: "vm",
    notifications: true,
    unread: false,
    messages: [],
    modelSelection: { instanceId: "codex", model: "m" },
    ...overrides,
  };
}

function readyPayload(viewerUrl = "http://127.0.0.1:6080/vnc.html#password=secret") {
  return {
    mode: "per-bot",
    max_instances: 2,
    container: "running",
    network: "loopback",
    security: "hardened",
    persistence: "durable",
    desktopReady: true,
    ready: true,
    viewer_url: viewerUrl,
  };
}

interface WorkspaceBridgeMock {
  open: ReturnType<typeof vi.fn>;
  layout: ReturnType<typeof vi.fn>;
  setInteractive: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  onState: ReturnType<typeof vi.fn>;
  emit: (state: DesktopWorkspaceState) => void;
}

function createWorkspaceBridge(): WorkspaceBridgeMock {
  const listeners = new Set<(state: DesktopWorkspaceState) => void>();
  return {
    open: vi.fn(async (input: { contextId: string }) => ({
      contextId: input.contextId,
      open: true,
      status: "ready" as const,
      interactive: false,
    })),
    layout: vi.fn(async () => true),
    setInteractive: vi.fn(async () => true),
    close: vi.fn(async () => true),
    onState: vi.fn((cb: (state: DesktopWorkspaceState) => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    }),
    emit(state: DesktopWorkspaceState) {
      for (const listener of listeners) listener(state);
    },
  };
}

let container: HTMLElement;
let root: Root;
let bridge: WorkspaceBridgeMock | null;
let onClose: ReturnType<typeof vi.fn<() => void>>;
let onOpenComputer: ReturnType<typeof vi.fn<(botId: string) => void>>;
let fetchMock: ReturnType<typeof vi.fn>;
let viewportRect: DOMRect;

function renderWorkspace(props: { primaryBotId?: string; overlayOpen?: boolean } = {}) {
  return act(async () => {
    root.render(
      createElement(LocalVmWorkspace, {
        primaryBotId: props.primaryBotId ?? "vm-a",
        overlayOpen: props.overlayOpen ?? false,
        onClose,
        onOpenComputer,
      }),
    );
  });
}

function paneSections(): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>("section")];
}

function paneSelect(index: 0 | 1): HTMLSelectElement {
  return container.querySelector<HTMLSelectElement>(`#local-vm-slot-${index}`)!;
}

function paneButton(pane: HTMLElement, label: string): HTMLButtonElement | undefined {
  return [...pane.querySelectorAll<HTMLButtonElement>("button")].find(
    (btn) => btn.textContent?.trim() === label,
  );
}

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.api.mockReset();
  fixture.dispatch.mockReset();
  fixture.obscured = false;
  fixture.state.bots = [
    makeBot({ id: "vm-a", name: "Alpha" }),
    makeBot({ id: "vm-b", name: "Beta" }),
    makeBot({ id: "cloud-1", name: "Cloud", computer: "cloud" }),
    makeBot({ id: "hidden-vm", name: "Hidden", computer: "vm", hidden: true }),
  ];
  fixture.state.computerControl = {};

  onClose = vi.fn<() => void>();
  onOpenComputer = vi.fn<(botId: string) => void>();
  bridge = createWorkspaceBridge();
  (window as { ogb?: Partial<Window["ogb"]> }).ogb = {
    desktopWorkspace: bridge as unknown as NonNullable<Window["ogb"]>["desktopWorkspace"],
  };

  fetchMock = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal("fetch", fetchMock);

  viewportRect = {
    x: 20,
    y: 80,
    left: 20,
    top: 80,
    width: 640,
    height: 480,
    right: 660,
    bottom: 560,
    toJSON: () => ({}),
  } as DOMRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute("data-native-view-host")) return viewportRect;
    return {
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      width: 0,
      height: 0,
      right: 0,
      bottom: 0,
      toJSON: () => ({}),
    } as DOMRect;
  });

  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
    unobserve() {}
  });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    queueMicrotask(() => cb(0));
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  delete (window as { ogb?: unknown }).ogb;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("LocalVmWorkspace", () => {
  it("opens ready local VM panes, filters non-VM/hidden bots, and syncs live status and layout", async () => {
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/bots/vm-a/local-computer") return readyPayload("http://127.0.0.1:6081/vnc.html#a");
      if (path === "/api/bots/vm-b/local-computer") return readyPayload("http://127.0.0.1:6082/vnc.html#b");
      if (path.endsWith("/computer/control")) return { held: false, helpReason: null };
      throw new Error(`Unexpected path: ${path}`);
    });

    await renderWorkspace({ primaryBotId: "vm-a" });

    await vi.waitFor(() => {
      expect(bridge?.open).toHaveBeenCalledTimes(2);
    });
    expect(bridge?.open).toHaveBeenCalledWith({
      contextId: "local-vm-workspace:left",
      url: "http://127.0.0.1:6081/vnc.html#a",
      title: t("vm.workspace.windowTitle", { name: "Alpha" }),
      bounds: { x: 20, y: 80, width: 640, height: 480 },
    });
    expect(bridge?.open).toHaveBeenCalledWith({
      contextId: "local-vm-workspace:right",
      url: "http://127.0.0.1:6082/vnc.html#b",
      title: t("vm.workspace.windowTitle", { name: "Beta" }),
      bounds: { x: 20, y: 80, width: 640, height: 480 },
    });
    expect(bridge?.layout).toHaveBeenCalledWith([
      {
        contextId: "local-vm-workspace:left",
        bounds: { x: 20, y: 80, width: 640, height: 480 },
        visible: true,
      },
    ]);

    const options = [...paneSelect(0).querySelectorAll("option")].map((option) => ({
      value: option.value,
      label: option.textContent,
      disabled: option.disabled,
    }));
    expect(options).toEqual([
      { value: "", label: t("vm.workspace.chooseBot"), disabled: false },
      { value: "vm-a", label: "Alpha", disabled: false },
      { value: "vm-b", label: "Beta", disabled: true },
    ]);

    const [leftPane, rightPane] = paneSections();
    expect(leftPane!.textContent).toContain(t("vm.workspace.status.live"));
    expect(rightPane!.textContent).toContain(t("vm.workspace.status.live"));
    expect(paneButton(leftPane!, t("vm.workspace.takeControl"))?.disabled).toBe(false);
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "computerControl",
      botId: "vm-a",
      held: false,
      helpReason: null,
      help: null,
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "computerControl",
      botId: "vm-b",
      held: false,
      helpReason: null,
      help: null,
    });
  });

  it("shows desktop-required error and empty right pane when only one VM exists without Electron bridge", async () => {
    fixture.state.bots = [makeBot({ id: "vm-a", name: "Alpha" })];
    delete (window as { ogb?: unknown }).ogb;
    bridge = null;
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/bots/vm-a/computer/control") return { held: false, helpReason: null };
      throw new Error(`Unexpected path: ${path}`);
    });

    await renderWorkspace({ primaryBotId: "vm-a" });

    const [leftPane, rightPane] = paneSections();
    await vi.waitFor(() => {
      expect(leftPane!.textContent).toContain(t("vm.workspace.desktopRequired"));
    });
    expect(rightPane!.textContent).toContain(t("vm.workspace.chooseAnother"));
    expect(paneButton(leftPane!, t("vm.workspace.takeControl"))?.disabled).toBe(true);
  });

  it("renders missing, stopped, not-ready, and layout-unavailable errors with working retry and Open Computer actions", async () => {
    let leftAttempt = 0;
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/bots/vm-a/local-computer") {
        leftAttempt += 1;
        if (leftAttempt === 1) {
          return { ...readyPayload(), container: "missing", ready: false, desktopReady: false };
        }
        return readyPayload("http://127.0.0.1:6081/vnc.html#retried");
      }
      if (path === "/api/bots/vm-b/local-computer") {
        return { ...readyPayload(), container: "stopped", ready: false, desktopReady: false };
      }
      if (path.endsWith("/computer/control")) return { held: false, helpReason: null };
      throw new Error(`Unexpected path: ${path}`);
    });

    await renderWorkspace({ primaryBotId: "vm-a" });

    const [leftPane, rightPane] = paneSections();
    await vi.waitFor(() => {
      expect(leftPane!.textContent).toContain(t("vm.workspace.notCreated", { name: "Alpha" }));
      expect(rightPane!.textContent).toContain(t("vm.workspace.stopped", { name: "Beta" }));
    });
    expect(leftPane!.textContent).toContain(t("vm.workspace.status.missing"));
    expect(rightPane!.textContent).toContain(t("vm.workspace.status.stopped"));

    await act(async () => {
      paneButton(rightPane!, t("vm.workspace.openComputer"))!.click();
    });
    expect(onOpenComputer).toHaveBeenCalledExactlyOnceWith("vm-b");

    await act(async () => {
      paneButton(leftPane!, t("vm.workspace.retryStatus"))!.click();
    });
    await vi.waitFor(() => {
      expect(leftPane!.textContent).toContain(t("vm.workspace.status.live"));
    });
    expect(leftAttempt).toBe(2);

    await act(async () => {
      bridge?.emit({
        contextId: "local-vm-workspace:left",
        open: false,
        status: "error",
        interactive: false,
      });
    });
    await vi.waitFor(() => {
      expect(leftPane!.textContent).toContain(t("vm.workspace.status.viewerUnavailable"));
    });
  });

  it("reports layout-unavailable when the native viewport has zero dimensions", async () => {
    viewportRect = {
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      width: 0,
      height: 0,
      right: 0,
      bottom: 0,
      toJSON: () => ({}),
    } as DOMRect;
    fixture.state.bots = [makeBot({ id: "vm-a", name: "Alpha" })];
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/bots/vm-a/local-computer") return readyPayload();
      if (path.endsWith("/computer/control")) return { held: false, helpReason: null };
      throw new Error(`Unexpected path: ${path}`);
    });

    await renderWorkspace({ primaryBotId: "vm-a" });

    const [leftPane] = paneSections();
    await vi.waitFor(() => {
      expect(leftPane!.textContent).toContain(t("vm.workspace.layoutUnavailable"));
    });
    expect(bridge?.open).not.toHaveBeenCalled();
  });

  it("takes control, switches control between panes, hands back on close, and handles held-elsewhere/errors", async () => {
    let takeShouldBeHeldElsewhere = false;
    let releaseShouldFail = false;

    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots/vm-a/local-computer") return readyPayload("http://127.0.0.1:6081/vnc.html#a");
      if (path === "/api/bots/vm-b/local-computer") return readyPayload("http://127.0.0.1:6082/vnc.html#b");
      if (path.endsWith("/computer/control") && (!init || !init.method)) {
        return { held: false, helpReason: null };
      }
      if (path.endsWith("/computer/control") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { action: "take" | "release"; controlLeaseId: string };
        expect(body.controlLeaseId).toBe("lease-test-1");
        if (body.action === "take") {
          if (takeShouldBeHeldElsewhere) {
            return { held: true, helpReason: null, owned: false, acquired: false };
          }
          return { held: true, helpReason: null, owned: true, acquired: true };
        }
        if (releaseShouldFail) throw new Error("network-down");
        return { held: false, helpReason: null, released: true };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    await renderWorkspace({ primaryBotId: "vm-a" });
    await vi.waitFor(() => {
      expect(bridge?.open).toHaveBeenCalledTimes(2);
    });

    const [leftPane, rightPane] = paneSections();

    takeShouldBeHeldElsewhere = true;
    await act(async () => {
      paneButton(leftPane!, t("vm.workspace.takeControl"))!.click();
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain(t("vm.workspace.alreadyControlled"));
    });
    expect(bridge?.setInteractive).not.toHaveBeenCalled();

    takeShouldBeHeldElsewhere = false;
    await act(async () => {
      paneButton(leftPane!, t("vm.workspace.takeControl"))!.click();
    });
    await vi.waitFor(() => {
      expect(leftPane!.textContent).toContain(t("vm.workspace.youHaveControl"));
      expect(paneButton(leftPane!, t("vm.workspace.handBack"))).toBeDefined();
    });
    expect(bridge?.setInteractive).toHaveBeenCalledWith("local-vm-workspace:left");

    await act(async () => {
      paneButton(rightPane!, t("vm.workspace.takeControl"))!.click();
    });
    await vi.waitFor(() => {
      expect(rightPane!.textContent).toContain(t("vm.workspace.youHaveControl"));
      expect(paneButton(rightPane!, t("vm.workspace.handBack"))).toBeDefined();
    });
    expect(bridge?.setInteractive.mock.calls).toEqual([
      ["local-vm-workspace:left"],
      [null],
      ["local-vm-workspace:right"],
    ]);

    releaseShouldFail = true;
    const closeBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("vm.workspace.closeView")}"]`,
    )!;
    await act(async () => {
      closeBtn.click();
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain(
        t("vm.workspace.handBackFailed", { app: productName() }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();

    releaseShouldFail = false;
    await act(async () => {
      closeBtn.click();
    });
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(bridge?.setInteractive).toHaveBeenLastCalledWith(null);
  });

  it("disables Take control when another surface already holds a bot, hides native views when overlayOpen is true, and releases on unmount", async () => {
    fixture.state.computerControl = {
      "vm-b": { held: true, helpReason: null, help: null },
    };
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots/vm-a/local-computer") return readyPayload("http://127.0.0.1:6081/vnc.html#a");
      if (path === "/api/bots/vm-b/local-computer") return readyPayload("http://127.0.0.1:6082/vnc.html#b");
      if (path.endsWith("/computer/control") && (!init || !init.method)) {
        return { held: path.includes("vm-b"), helpReason: null };
      }
      if (path.endsWith("/computer/control") && init?.method === "POST") {
        return { held: true, helpReason: null, owned: true, acquired: true };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    await renderWorkspace({ primaryBotId: "vm-a", overlayOpen: true });
    await vi.waitFor(() => {
      expect(bridge?.open).toHaveBeenCalledTimes(2);
    });

    expect(bridge?.layout).toHaveBeenCalledWith([
      {
        contextId: "local-vm-workspace:left",
        bounds: { x: 20, y: 80, width: 640, height: 480 },
        visible: false,
      },
    ]);

    const [leftPane, rightPane] = paneSections();
    expect(rightPane!.textContent).toContain(t("vm.workspace.controlElsewhere"));
    expect(paneButton(rightPane!, t("vm.workspace.heldElsewhere"))?.disabled).toBe(true);

    await act(async () => {
      paneButton(leftPane!, t("vm.workspace.takeControl"))!.click();
    });
    await vi.waitFor(() => {
      expect(leftPane!.textContent).toContain(t("vm.workspace.youHaveControl"));
    });

    await act(async () => {
      root.unmount();
    });
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/bots/vm-a/computer/control",
        expect.objectContaining({
          method: "POST",
          keepalive: true,
          body: JSON.stringify({ action: "release", controlLeaseId: "lease-test-1" }),
        }),
      );
      expect(bridge?.close).toHaveBeenCalledWith();
    });
  });

  it("releases control when selecting another bot in the controlled slot and swaps duplicate selections", async () => {
    fixture.state.bots = [
      makeBot({ id: "vm-a", name: "Alpha" }),
      makeBot({ id: "vm-b", name: "Beta" }),
      makeBot({ id: "vm-c", name: "Gamma" }),
    ];
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/local-computer")) return readyPayload();
      if (path.endsWith("/computer/control") && (!init || !init.method)) {
        return { held: false, helpReason: null };
      }
      if (path.endsWith("/computer/control") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { action: "take" | "release" };
        return body.action === "take"
          ? { held: true, helpReason: null, owned: true, acquired: true }
          : { held: false, helpReason: null, released: true };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    await renderWorkspace({ primaryBotId: "vm-a" });
    await vi.waitFor(() => {
      expect(bridge?.open).toHaveBeenCalledTimes(2);
    });

    const [leftPane] = paneSections();
    await act(async () => {
      paneButton(leftPane!, t("vm.workspace.takeControl"))!.click();
    });
    await vi.waitFor(() => {
      expect(leftPane!.textContent).toContain(t("vm.workspace.youHaveControl"));
    });

    await act(async () => {
      const select = paneSelect(0);
      select.value = "vm-c";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(paneSelect(0).value).toBe("vm-c");
      expect(paneSelect(1).value).toBe("vm-b");
    });
    expect(fixture.api).toHaveBeenCalledWith(
      "/api/bots/vm-a/computer/control",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ action: "release", controlLeaseId: "lease-test-1" }),
      }),
    );
  });
});
