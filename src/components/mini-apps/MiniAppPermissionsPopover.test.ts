// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { MiniAppSources, MiniAppSummary } from "../../../shared/mini-apps";
import { MiniAppLibraryPopover } from "./MiniAppLibraryPopover";
import { MiniAppsHeader } from "./MiniAppsPanelViews";
import { MiniAppPermissionsPopover } from "./MiniAppPermissionsPopover";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  ApiError: class ApiError extends Error {
    constructor(message: string, readonly status: number, readonly body?: Record<string, unknown>) {
      super(message);
    }
  },
}));

const baseApp: MiniAppSummary = {
  id: "app_custom_1",
  slug: "work-threads-tracker",
  title: "Work messages",
  description: "Track threads",
  status: "active",
  revision: 3,
  templateVersion: 2,
  publisherBotIds: [],
  responsibleBotId: "bot_1",
  capabilities: ["action:dataset-append", "action:dataset-write:work_threads"],
  createdAt: 1_000,
  updatedAt: 2_000,
};

const sourcesResponse: MiniAppSources = {
  bots: [
    { id: "bot_1", name: "Ada" },
    { id: "bot_2", name: "Milo" },
  ],
  datasets: [],
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.api.mockReset().mockImplementation(async (path: string) => {
    if (path === "/api/mini-apps/sources") return sourcesResponse;
    if (path.endsWith("/grants")) {
      return {
        app: {
          ...baseApp,
          revision: 4,
          responsibleBotId: "bot_2",
          capabilities: ["action:dataset-write:work_threads", "action:dataset-write", "action:bot-task"],
        },
        replayed: false,
      };
    }
    throw new Error(`Unexpected API path: ${path}`);
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("MiniAppPermissionsPopover", () => {
  it("loads local bots, toggles capabilities while preserving scoped entries, and posts atomic /grants updates", async () => {
    const onSaved = vi.fn();
    await act(async () => {
      root.render(createElement(MiniAppPermissionsPopover, { app: baseApp, onSaved }));
    });

    const trigger = host.querySelector<HTMLButtonElement>("[data-mini-app-permissions]")!;
    expect(trigger).not.toBeNull();
    expect(host.querySelector("[data-mini-app-permissions-popover]")).toBeNull();

    await act(async () => {
      trigger.click();
    });
    await vi.waitFor(() => {
      const options = [...host.querySelectorAll<HTMLOptionElement>("select option")];
      expect(options.map((opt) => opt.textContent)).toEqual(["None", "Ada", "Milo"]);
    });

    const saveButton = host.querySelector<HTMLButtonElement>("[data-mini-app-permissions-save]")!;
    expect(saveButton.disabled).toBe(true);

    const select = host.querySelector<HTMLSelectElement>("select")!;
    await act(async () => {
      select.value = "bot_2";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const checkboxes = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(checkboxes.map((box) => box.checked)).toEqual([false, true, false, false]);

    // Check datasetWrite, uncheck datasetAppend, check botTask.
    await act(async () => { checkboxes[0]!.click(); });
    await act(async () => { checkboxes[1]!.click(); });
    await act(async () => { checkboxes[2]!.click(); });

    expect(saveButton.disabled).toBe(false);
    await act(async () => {
      saveButton.click();
    });

    const grantsCall = fixture.api.mock.calls.find(([path]) => path === `/api/mini-apps/${baseApp.id}/grants`);
    expect(grantsCall).toBeTruthy();
    const requestInit = grantsCall![1] as RequestInit;
    expect(requestInit.method).toBe("POST");
    const sentBody = JSON.parse(String(requestInit.body)) as {
      expectedRevision: number;
      requestKey: string;
      responsibleBotId: string | null;
      capabilities: string[];
    };
    expect(sentBody.expectedRevision).toBe(3);
    expect(sentBody.requestKey).toBeTruthy();
    expect(sentBody.responsibleBotId).toBe("bot_2");
    expect(sentBody.capabilities).toEqual(["action:dataset-write:work_threads", "action:dataset-write", "action:bot-task"]);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: baseApp.id, revision: 4, responsibleBotId: "bot_2" }));
    expect(host.querySelector("[data-mini-app-permissions-popover]")).toBeNull();
  });

  it("shows inline error if /grants fails and preserves selections for retry", async () => {
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/mini-apps/sources") return sourcesResponse;
      if (path.endsWith("/grants")) throw new Error("Revision conflict");
      throw new Error(`Unexpected API path: ${path}`);
    });
    const onSaved = vi.fn();
    await act(async () => {
      root.render(createElement(MiniAppPermissionsPopover, { app: baseApp, onSaved }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-mini-app-permissions]")!.click();
    });
    await vi.waitFor(() => expect(host.querySelectorAll("select option")).toHaveLength(3));

    const checkboxes = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    await act(async () => { checkboxes[0]!.click(); });
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-mini-app-permissions-save]")!.click();
    });

    expect(onSaved).not.toHaveBeenCalled();
    expect(host.querySelector("[data-mini-app-permissions-error]")?.textContent).toBe("Revision conflict");
    expect(host.querySelector("[data-mini-app-permissions-popover]")).not.toBeNull();
  });

  it("shows the permissions control in MiniAppsHeader only for active custom apps owned in the guarded desktop window", async () => {
    const libraryPopover = createElement(MiniAppLibraryPopover, {
      open: false,
      inventory: [baseApp],
      issues: [],
      busyKind: null,
      focusKind: null,
      owner: true,
      nativeGuard: true,
      onToggle: vi.fn(),
      onClose: vi.fn(),
      onOpen: vi.fn(),
      onAdd: vi.fn(),
      onRemove: vi.fn(),
    });
    const tabListRef = { current: null };

    const renderHeader = async (app: MiniAppSummary, canManagePermissions: boolean) => {
      await act(async () => {
        root.render(createElement(MiniAppsHeader, {
          apps: [app],
          selected: app,
          selectedId: app.id,
          selectedUpdate: null,
          barCollapsed: false,
          archivedKind: null,
          actionsBusy: false,
          checking: false,
          canRestore: false,
          canManagePermissions,
          libraryPopover,
          tabListRef,
          choose: vi.fn(),
          toggleBar: vi.fn(),
          onAddArchived: vi.fn(),
          onRefresh: vi.fn(),
          onRestorePrevious: vi.fn(),
          onPermissionsSaved: vi.fn(),
        }));
      });
    };

    await renderHeader(baseApp, true);
    expect(host.querySelector("[data-mini-app-permissions]")).not.toBeNull();

    await renderHeader(baseApp, false);
    expect(host.querySelector("[data-mini-app-permissions]")).toBeNull();

    await renderHeader({ ...baseApp, status: "archived" }, true);
    expect(host.querySelector("[data-mini-app-permissions]")).toBeNull();

    await renderHeader({ ...baseApp, dashboardIdentity: "agent-team" }, true);
    expect(host.querySelector("[data-mini-app-permissions]")).toBeNull();

    await renderHeader({ ...baseApp, nativeIdentity: "hongguo" }, true);
    expect(host.querySelector("[data-mini-app-permissions]")).toBeNull();

    await renderHeader({ ...baseApp, shippedTemplateKind: "bookkeeping" }, true);
    expect(host.querySelector("[data-mini-app-permissions]")).toBeNull();
  });
});
