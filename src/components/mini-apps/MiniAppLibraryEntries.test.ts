// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LEGACY_MINI_APP_IDS } from "../../../shared/mini-app-release-packages";
import type { MiniAppDashboardDeclaration, MiniAppSummary } from "../../../shared/mini-apps";
import { MiniAppLibraryEntries } from "./MiniAppLibraryEntries";
import type { MiniAppUpdateCandidate, MiniAppUpdateInfo } from "./mini-app-update";

type Props = ComponentProps<typeof MiniAppLibraryEntries>;

const USAGE_DASHBOARD: MiniAppDashboardDeclaration = {
  kind: "usage",
  renderer: "native",
  htmlRole: "fallback-only",
  editableFields: ["title", "description"],
  resources: ["usage"],
};

const TEAM_DASHBOARD: MiniAppDashboardDeclaration = {
  kind: "agent-team",
  renderer: "native",
  htmlRole: "fallback-only",
  editableFields: ["title", "description"],
  resources: ["teams", "activity"],
};

function makeApp(overrides: Partial<MiniAppSummary> & Pick<MiniAppSummary, "id" | "slug" | "title">): MiniAppSummary {
  return {
    description: "Mini app description",
    status: "active",
    revision: 1,
    templateVersion: 1,
    publisherBotIds: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;

function makeProps(overrides: Partial<Props> = {}): Props {
  return {
    inventory: [],
    issues: [],
    busyKind: null,
    owner: true,
    nativeGuard: true,
    onOpen: vi.fn(),
    onAdd: vi.fn(),
    onRemove: vi.fn(),
    ...overrides,
  };
}

async function renderEntries(props: Props): Promise<void> {
  await act(async () => { root.render(createElement(MiniAppLibraryEntries, props)); });
}

async function click(el: Element | null): Promise<void> {
  expect(el).not.toBeNull();
  await act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

describe("MiniAppLibraryEntries", () => {
  it("renders all 5 catalog states, legacy mojo precedence, and issue messages", async () => {
    const activeBookkeeping = makeApp({ id: "app-bookkeeping", slug: "bookkeeping", title: "Bookkeeping", shippedTemplateKind: "bookkeeping" });
    const removedX = makeApp({ id: "app-x", slug: "x-ai-digest", title: "Daily X", status: "archived", shippedTemplateKind: "x_ai_digest" });
    const needsAccessHongguo = makeApp({ id: "app-hongguo", slug: "hongguo", title: "Hongguo", nativeIdentity: "hongguo", nativeKind: null });
    const needsAccessTeam = makeApp({ id: "app-team", slug: "agent-team", title: "Agent Team", dashboardIdentity: "agent-team", dashboard: null });
    const conflictUsageOne = makeApp({ id: "app-usage-1", slug: "usage-1", title: "Usage One", dashboardIdentity: "usage", dashboard: USAGE_DASHBOARD });
    const conflictUsageTwo = makeApp({ id: "app-usage-2", slug: "usage-2", title: "Usage Two", dashboardIdentity: "usage", dashboard: USAGE_DASHBOARD });
    const legacyMojo = makeApp({ id: LEGACY_MINI_APP_IDS.mojo, slug: "mojo", title: "Mojo" });
    const duplicateMojo = makeApp({ id: "app-mojo-extra", slug: "mojo-extra", title: "Extra Mojo", shippedTemplateKind: "mojo" });
    const onOpen = vi.fn();
    const onAdd = vi.fn();
    const onRemove = vi.fn();

    await renderEntries(makeProps({
      inventory: [activeBookkeeping, removedX, needsAccessHongguo, needsAccessTeam, conflictUsageOne, conflictUsageTwo, legacyMojo, duplicateMojo],
      issues: [
        { kind: "github_activity", error: "GitHub sync failed" },
        { kind: "hongguo", error: "Raw internal error should be masked" },
      ],
      onOpen,
      onAdd,
      onRemove,
    }));

    expect(host.querySelector('[data-mini-app-catalog="bookkeeping"]')?.getAttribute("data-mini-app-state")).toBe("active");
    expect(host.querySelector('[data-mini-app-catalog="github_activity"]')?.getAttribute("data-mini-app-state")).toBe("missing");
    expect(host.querySelector('[data-mini-app-catalog="x_ai_digest"]')?.getAttribute("data-mini-app-state")).toBe("removed");
    expect(host.querySelector('[data-mini-app-catalog="hongguo"]')?.getAttribute("data-mini-app-state")).toBe("needs-access");
    expect(host.querySelector('[data-mini-app-catalog="agent-team"]')?.getAttribute("data-mini-app-state")).toBe("needs-access");
    expect(host.querySelector('[data-mini-app-catalog="usage"]')?.getAttribute("data-mini-app-state")).toBe("conflict");
    expect(host.querySelector('[data-mini-app-catalog="mojo"]')?.getAttribute("data-mini-app-state")).toBe("active");

    expect(host.querySelector<HTMLButtonElement>('[data-mini-app-grid-item="usage"]')?.disabled).toBe(true);
    expect(host.querySelector('[data-mini-app-remove="usage"]')).toBeNull();
    expect(host.querySelector('[data-mini-app-catalog="github_activity"] [role="status"]')?.textContent).toBe("GitHub sync failed");

    const hongguoIssue = host.querySelector('[data-mini-app-catalog="hongguo"] [role="status"]')?.textContent ?? "";
    expect(hongguoIssue).not.toBe("");
    expect(hongguoIssue).not.toContain("Raw internal error");

    await click(host.querySelector('[data-mini-app-grid-item="bookkeeping"]'));
    await click(host.querySelector('[data-mini-app-grid-item="github_activity"]'));
    await click(host.querySelector('[data-mini-app-grid-item="x_ai_digest"]'));
    await click(host.querySelector('[data-mini-app-grid-item="hongguo"]'));
    await click(host.querySelector('[data-mini-app-remove="bookkeeping"]'));

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith("app-bookkeeping");
    expect(onAdd.mock.calls.map((c) => c[0])).toEqual(["github_activity", "x_ai_digest", "hongguo"]);
    expect(onRemove).toHaveBeenCalledWith(activeBookkeeping);
    // Extra non-legacy mojo falls into custom apps section because legacyMojo claimed the catalog slot.
    expect(host.querySelector('[data-mini-app-custom="app-mojo-extra"]')).not.toBeNull();
  });

  it("enforces owner, nativeGuard, and busyKind action gates across catalog and custom apps", async () => {
    const activeTeam = makeApp({ id: "app-team", slug: "agent-team", title: "Agent Team", dashboardIdentity: "agent-team", dashboard: TEAM_DASHBOARD });
    const customApp = makeApp({ id: "custom-1", slug: "custom-notes", title: "Custom Notes" });
    const candidate: MiniAppUpdateCandidate = { appVersion: "2.0.0", sourceCommit: "abc1234" };
    const selectedUpdate: MiniAppUpdateInfo = { installedVersion: "1.0.0", status: "available", available: candidate };
    const onOpen = vi.fn();
    const onAdd = vi.fn();
    const onRemove = vi.fn();
    const onUpdate = vi.fn();

    for (const gate of [
      { owner: false as boolean | null, nativeGuard: true },
      { owner: null as boolean | null, nativeGuard: true },
      { owner: true as boolean | null, nativeGuard: false },
    ]) {
      await renderEntries(makeProps({
        inventory: [activeTeam, customApp],
        owner: gate.owner,
        nativeGuard: gate.nativeGuard,
        selectedId: activeTeam.id,
        selectedUpdate,
        onOpen,
        onAdd,
        onRemove,
        onUpdate,
      }));
      expect(host.querySelector<HTMLButtonElement>('[data-mini-app-grid-item="agent-team"]')?.disabled).toBe(true);
      expect(host.querySelector<HTMLButtonElement>('[data-mini-app-grid-item="bookkeeping"]')?.disabled).toBe(true);
      expect(host.querySelector<HTMLButtonElement>('[data-mini-app-grid-item="custom-1"]')?.disabled).toBe(true);
      expect(host.querySelector('[data-mini-app-remove="agent-team"]')).toBeNull();
      expect(host.querySelector(`[data-mini-app-update="${activeTeam.id}"]`)).toBeNull();
    }

    await renderEntries(makeProps({
      inventory: [activeTeam, customApp],
      busyKind: "bookkeeping",
      selectedId: activeTeam.id,
      selectedUpdate,
      onOpen,
      onAdd,
      onRemove,
      onUpdate,
    }));

    expect(host.querySelector('[data-mini-app-catalog="bookkeeping"] svg.animate-spin')).not.toBeNull();
    expect(host.querySelector<HTMLButtonElement>('[data-mini-app-grid-item="agent-team"]')?.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('[data-mini-app-remove="agent-team"]')?.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>(`[data-mini-app-update="${activeTeam.id}"]`)?.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('[data-mini-app-grid-item="custom-1"]')?.disabled).toBe(true);
    expect(onOpen).not.toHaveBeenCalled();
    expect(onAdd).not.toHaveBeenCalled();
    expect(onRemove).not.toHaveBeenCalled();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("handles update action, busy state, error alert, and restoreFocusOnError behavior", async () => {
    const activeApp = makeApp({ id: "app-bookkeeping", slug: "bookkeeping", title: "Bookkeeping", shippedTemplateKind: "bookkeeping" });
    const candidate: MiniAppUpdateCandidate = { appVersion: "1.2.0", sourceCommit: "deadbeef" };
    const selectedUpdate: MiniAppUpdateInfo = { installedVersion: "1.1.0", status: "available", available: candidate };
    const onUpdate = vi.fn();

    await renderEntries(makeProps({ inventory: [activeApp], selectedId: activeApp.id, selectedUpdate, onUpdate }));
    const updateBtn = host.querySelector<HTMLButtonElement>(`[data-mini-app-update="${activeApp.id}"]`);
    expect(updateBtn?.disabled).toBe(false);
    await click(updateBtn);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenCalledWith(activeApp, candidate);

    const otherBtn = host.querySelector<HTMLButtonElement>('[data-mini-app-grid-item="bookkeeping"]')!;
    otherBtn.focus();
    await renderEntries(makeProps({ inventory: [activeApp], selectedId: activeApp.id, selectedUpdate, updatingAppId: activeApp.id, onUpdate }));
    const busyBtn = host.querySelector<HTMLButtonElement>(`[data-mini-app-update="${activeApp.id}"]`);
    expect(busyBtn?.getAttribute("aria-busy")).toBe("true");
    expect(busyBtn?.disabled).toBe(true);

    // Transition back to idle with an error -> focus is restored to update button.
    await renderEntries(makeProps({
      inventory: [activeApp],
      selectedId: activeApp.id,
      selectedUpdate,
      updatingAppId: null,
      updateError: "Checksum mismatch",
      restoreFocusOnError: true,
      onUpdate,
    }));
    const restoredBtn = host.querySelector<HTMLButtonElement>(`[data-mini-app-update="${activeApp.id}"]`);
    expect(host.querySelector('[data-mini-app-update-error][role="alert"]')?.textContent).toBe("Checksum mismatch");
    expect(document.activeElement).toBe(restoredBtn);

    // When restoreFocusOnError is false, focus is not moved on update failure.
    otherBtn.focus();
    await renderEntries(makeProps({
      inventory: [activeApp],
      selectedId: activeApp.id,
      selectedUpdate,
      updatingAppId: activeApp.id,
      restoreFocusOnError: false,
      onUpdate,
    }));
    await renderEntries(makeProps({
      inventory: [activeApp],
      selectedId: activeApp.id,
      selectedUpdate,
      updatingAppId: null,
      updateError: "Network timeout",
      restoreFocusOnError: false,
      onUpdate,
    }));
    expect(document.activeElement).not.toBe(host.querySelector(`[data-mini-app-update="${activeApp.id}"]`));

    await renderEntries(makeProps({
      inventory: [activeApp],
      selectedId: activeApp.id,
      selectedUpdate: { installedVersion: "1.2.0", status: "current", available: null },
      onUpdate,
    }));
    expect(host.querySelector(`[data-mini-app-update="${activeApp.id}"]`)).toBeNull();
  });

  it("renders custom apps section with active open, archived state, and selected update error", async () => {
    const customActive = makeApp({ id: "custom-active", slug: "custom-active", title: "Custom Active" });
    const customArchived = makeApp({ id: "custom-archived", slug: "custom-archived", title: "Custom Archived", status: "archived" });
    const candidate: MiniAppUpdateCandidate = { appVersion: "3.0.0", sourceCommit: "cafe1234" };
    const onOpen = vi.fn();
    const onUpdate = vi.fn();

    await renderEntries(makeProps({
      inventory: [customActive, customArchived],
      selectedId: customActive.id,
      selectedUpdate: { installedVersion: "2.0.0", status: "available", available: candidate },
      updateError: "Custom update failed",
      onOpen,
      onUpdate,
    }));

    const customSection = host.querySelector('section[aria-labelledby="mini-app-custom-title"]');
    expect(customSection).not.toBeNull();
    const activeBtn = host.querySelector<HTMLButtonElement>('[data-mini-app-grid-item="custom-active"]');
    const archivedBtn = host.querySelector<HTMLButtonElement>('[data-mini-app-grid-item="custom-archived"]');
    expect(activeBtn?.disabled).toBe(false);
    expect(archivedBtn?.disabled).toBe(true);
    expect(host.querySelector('[data-mini-app-custom="custom-archived"] span.text-ink-secondary')).not.toBeNull();

    await click(activeBtn);
    await click(host.querySelector(`[data-mini-app-update="${customActive.id}"]`));
    expect(onOpen).toHaveBeenCalledWith("custom-active");
    expect(onUpdate).toHaveBeenCalledWith(customActive, candidate);
    expect(customSection?.querySelector('[data-mini-app-update-error][role="alert"]')?.textContent).toBe("Custom update failed");
  });
});
