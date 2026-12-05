// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, setLocale, t } from "@/lib/i18n";
import type { DepartmentMetaSnapshot } from "../../shared/departments";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  isOwnerOrAdmin: true as boolean | null,
  state: {
    departmentMeta: {
      coordination: { enabled: false, mode: "all" as "all" | "chiefs", links: [] as Array<[string, string]> },
      members: {} as Record<string, Array<{ id: string; name: string }>>,
      defaults: {},
    } as DepartmentMetaSnapshot,
    sections: [] as string[],
    bots: [] as Array<{ id: string; name: string; section?: string; hidden?: boolean; defaultBot?: boolean }>,
  },
  saveDepartmentCoordination: vi.fn(),
  ensureDefaultGroup: vi.fn(),
  createCrossDepartmentRoom: vi.fn(),
}));

vi.mock("@/state/store-select", () => ({
  sameFields: () => false,
  useStoreDispatch: () => fixture.dispatch,
  useStoreSelector: (selector: (s: typeof fixture.state) => unknown) => selector(fixture.state),
}));

vi.mock("@/lib/use-owner-or-admin", () => ({
  useOwnerOrAdmin: () => fixture.isOwnerOrAdmin,
}));

vi.mock("@/lib/department-api", () => ({
  saveDepartmentCoordination: fixture.saveDepartmentCoordination,
  ensureDefaultGroup: fixture.ensureDefaultGroup,
  createCrossDepartmentRoom: fixture.createCrossDepartmentRoom,
}));

import { InterDepartmentDialog } from "./InterDepartmentDialog";

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("InterDepartmentDialog", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await loadLocale("en");
    setLocale("en");
    fixture.dispatch.mockReset();
    fixture.saveDepartmentCoordination.mockReset();
    fixture.ensureDefaultGroup.mockReset();
    fixture.createCrossDepartmentRoom.mockReset();
    fixture.isOwnerOrAdmin = true;
    fixture.state = {
      departmentMeta: {
        coordination: { enabled: false, mode: "all", links: [] },
        members: {
          Engineering: [{ id: "p1", name: "Alice" }, { id: "p2", name: "Bob" }],
          Design: [{ id: "p3", name: "Carol" }],
        },
        defaults: {},
      },
      sections: ["Engineering", "Design"],
      bots: [
        { id: "b1", name: "Dev", section: "Engineering" },
        { id: "b2", name: "QA", section: "Engineering" },
        { id: "b3", name: "Hidden", section: "Engineering", hidden: true },
        { id: "b4", name: "Default", section: "Engineering", defaultBot: true },
        { id: "b5", name: "UX", section: "Design" },
        { id: "b6", name: "OpsBot", section: "Ops" },
      ],
    };
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  async function render(onClose = vi.fn()) {
    await act(async () => {
      root.render(createElement(InterDepartmentDialog, { onClose }));
    });
    return onClose;
  }

  function dialogEl(): HTMLDivElement {
    return document.body.querySelector<HTMLDivElement>('[role="dialog"]')!;
  }

  function buttonByText(text: string): HTMLButtonElement {
    const found = [...dialogEl().querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent?.includes(text));
    if (!found) throw new Error(`Button containing "${text}" not found`);
    return found;
  }

  it("opens as a modal portal, focuses the checked reach radio, restores opener focus on unmount, and closes via button, backdrop, and Escape", async () => {
    const opener = document.createElement("button");
    opener.textContent = "Open";
    document.body.appendChild(opener);
    opener.focus();

    const onClose = await render();
    const dialog = dialogEl();
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const checkedRadio = dialog.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')!;
    expect(document.activeElement).toBe(checkedRadio);

    // Close button calls onClose.
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>(`button[aria-label="${t("team.closeDialog")}"]`)!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Backdrop mousedown calls onClose; inner dialog mousedown does not.
    const backdrop = dialog.parentElement!;
    await act(async () => {
      dialog.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    // Escape closes unless IME composing.
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(3);

    // Unmounting restores focus to opener.
    await act(async () => {
      root.unmount();
    });
    expect(document.activeElement).toBe(opener);
    opener.remove();
    root = createRoot(host);
  });

  it("saves reach, bridge toggle, and custom pairs immediately, dispatches meta, and surfaces save errors", async () => {
    const chiefsMeta: DepartmentMetaSnapshot = {
      ...fixture.state.departmentMeta,
      coordination: { reach: "chiefs", enabled: false, mode: "all", links: [] },
    };
    fixture.saveDepartmentCoordination.mockResolvedValueOnce({
      coordination: chiefsMeta.coordination,
      departmentMeta: chiefsMeta,
    });

    await render();
    const chiefsRadio = dialogEl().querySelector<HTMLButtonElement>('[data-department-reach="chiefs"]')!;
    await act(async () => { chiefsRadio.click(); });
    expect(fixture.saveDepartmentCoordination).toHaveBeenCalledWith({
      enabled: false,
      mode: "all",
      links: [],
      reach: "chiefs",
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "departmentMeta", departmentMeta: chiefsMeta });

    // Enable different-people bridge and toggle an Engineering <-> Design pair.
    fixture.state.departmentMeta = {
      ...fixture.state.departmentMeta,
      coordination: { reach: "chiefs", enabled: true, mode: "all", links: [] },
    };
    await render();
    const pairMeta: DepartmentMetaSnapshot = {
      ...fixture.state.departmentMeta,
      coordination: { reach: "chiefs", enabled: true, mode: "all", links: [["Design", "Engineering"]] },
    };
    fixture.saveDepartmentCoordination.mockResolvedValueOnce({
      coordination: pairMeta.coordination,
      departmentMeta: pairMeta,
    });
    const engDesignPair = [...dialogEl().querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent?.includes("Engineering") && btn.textContent?.includes("Design"))!;
    await act(async () => { engDesignPair.click(); });
    expect(fixture.saveDepartmentCoordination).toHaveBeenLastCalledWith({
      reach: "chiefs",
      enabled: true,
      mode: "all",
      links: [["Design", "Engineering"]],
    });

    // Simulate save failure when toggling bridge off.
    fixture.saveDepartmentCoordination.mockRejectedValueOnce(new Error("Forbidden by policy"));
    const bridgeCheckbox = dialogEl().querySelector<HTMLInputElement>("[data-department-bridge]")!;
    await act(async () => { bridgeCheckbox.click(); });
    expect(dialogEl().querySelector('[role="alert"]')?.textContent).toBe("Forbidden by policy");
  });

  it("disables policy editing for non-admin users, and shows empty hint when fewer than two departments exist", async () => {
    fixture.isOwnerOrAdmin = false;
    fixture.state.sections = ["Solo"];
    fixture.state.bots = [{ id: "b1", name: "SoloBot", section: "Solo" }];

    await render();
    const dialog = dialogEl();
    expect(dialog.querySelector<HTMLButtonElement>('[data-department-reach="open"]')?.disabled).toBe(true);
    expect(dialog.querySelector<HTMLInputElement>("[data-department-bridge]")?.disabled).toBe(true);
    expect(dialog.textContent).toContain(t("team.coordination.needTwoDepartments"));
  });

  it("selects departments (showing bot & member counts), creates a cross-department sync room, opens team hub, and surfaces API errors", async () => {
    const onClose = await render();

    // Engineering has 2 visible non-default bots and 2 people; Design has 1 bot and 1 person; Ops derived from bots.
    expect(dialogEl().textContent).toContain("2 bots");
    expect(dialogEl().textContent).toContain("1 bot");
    expect(dialogEl().textContent).toContain("Ops");

    // Deselect Engineering so only 1 department remains -> Create button disables.
    const createBtn = buttonByText(t("team.coordination.syncCreate"));
    expect(createBtn.disabled).toBe(false);
    const engDeptBtn = [...dialogEl().querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent?.startsWith("Engineering"))!;
    await act(async () => { engDeptBtn.click(); });
    expect(createBtn.disabled).toBe(true);

    // Select Ops so Design + Ops are selected, enter custom room name, and handle create failure then success.
    const opsDeptBtn = [...dialogEl().querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent?.startsWith("Ops"))!;
    await act(async () => { opsDeptBtn.click(); });
    expect(createBtn.disabled).toBe(false);

    const nameInput = dialogEl().querySelector<HTMLInputElement>('input:not([type="checkbox"])')!;
    expect(nameInput.placeholder).toBe("Design ↔ Ops");
    await act(async () => { setInputValue(nameInput, "  Weekly Sync  "); });

    fixture.createCrossDepartmentRoom.mockRejectedValueOnce(new Error("Room limit reached"));
    await act(async () => { createBtn.click(); });
    expect(dialogEl().querySelector('[role="alert"]')?.textContent).toBe("Room limit reached");
    expect(onClose).not.toHaveBeenCalled();

    const createdGroup = { id: "grp-sync", name: "Weekly Sync" };
    fixture.createCrossDepartmentRoom.mockResolvedValueOnce({ group: createdGroup });
    await act(async () => { createBtn.click(); });
    expect(fixture.createCrossDepartmentRoom).toHaveBeenLastCalledWith({
      sections: ["Design", "Ops"],
      name: "Weekly Sync",
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "groupPatched", group: createdGroup });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "select", id: "grp-sync" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Open team hub: failure renders alert, success dispatches and closes.
    fixture.ensureDefaultGroup.mockRejectedValueOnce(new Error("Hub unavailable"));
    await act(async () => { buttonByText(t("team.coordination.openTeamHub")).click(); });
    expect(dialogEl().querySelector('[role="alert"]')?.textContent).toBe("Hub unavailable");

    const hubGroup = { id: "grp-team", name: "Team Hub" };
    fixture.ensureDefaultGroup.mockResolvedValueOnce({ group: hubGroup, created: false });
    await act(async () => { buttonByText(t("team.coordination.openTeamHub")).click(); });
    expect(fixture.ensureDefaultGroup).toHaveBeenLastCalledWith({ kind: "team" });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "groupPatched", group: hubGroup });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "select", id: "grp-team" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
