// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import type { WorkspaceSkillItem } from "../../../shared/workspace-skills";
import { FinderContextMenu, type FinderMenuState } from "./FinderContextMenu";
import type { FinderFolderEntry } from "./finder-model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSkill(patch: Partial<WorkspaceSkillItem> = {}): WorkspaceSkillItem {
  return {
    id: "skill-1",
    name: "Research Helper",
    description: "Helps with research",
    origin: "workspace",
    source: "Created here",
    sourceKind: "created",
    enabled: true,
    scope: { allBots: true, departments: [], bots: [] },
    botOff: [],
    editable: true,
    readOnly: false,
    warnings: [],
    files: ["SKILL.md"],
    diskPath: "/tmp/skills/research-helper",
    importedAt: "2026-01-01T00:00:00Z",
    ...patch,
  };
}

function makeFolder(patch: Partial<FinderFolderEntry> = {}): FinderFolderEntry {
  return {
    id: "folder-1",
    label: "Workspace",
    subtitle: "3 skills",
    count: 3,
    location: { kind: "root" },
    kind: "computer",
    ...patch,
  };
}

function makeHandlers() {
  return {
    onClose: vi.fn(),
    onNewSkill: vi.fn(),
    onPasteLink: vi.fn(),
    onImportFolder: vi.fn(),
    onImportFiles: vi.fn(),
    onLinkFolder: vi.fn(),
    onOpenSkill: vi.fn(),
    onCopySkill: vi.fn(),
    onCutSkill: vi.fn(),
    onPasteHere: vi.fn(),
    onDuplicateSkill: vi.fn(),
    onRenameSkill: vi.fn(),
    onRevealSkill: vi.fn(),
    onRemoveSkill: vi.fn(),
    onOpenFolder: vi.fn(),
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function renderMenu(
  menu: FinderMenuState,
  overrides: Partial<Parameters<typeof FinderContextMenu>[0]> = {},
) {
  const handlers = makeHandlers();
  act(() => {
    root.render(
      createElement(FinderContextMenu, {
        menu,
        canPaste: true,
        canLinkLocal: true,
        canReveal: true,
        ...handlers,
        ...overrides,
      }),
    );
  });
  return handlers;
}

function menuElement(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>("[data-finder-context-menu]");
}

function clickItem(label: string) {
  const item = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (el) => el.textContent?.includes(label),
  );
  expect(item, `Missing menuitem: ${label}`).toBeDefined();
  act(() => {
    item!.click();
  });
}

describe("FinderContextMenu", () => {
  it("renders into document.body portal and clamps position to viewport bounds", () => {
    Object.defineProperty(window, "innerWidth", { value: 600, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 500, configurable: true });

    renderMenu({ kind: "empty", x: 580, y: 490 });
    const el = menuElement();
    expect(el).not.toBeNull();
    expect(host.contains(el)).toBe(false);
    expect(el!.style.left).toBe(`${600 - 236}px`);
    expect(el!.style.top).toBe(`${500 - 280}px`);

    renderMenu({ kind: "empty", x: -20, y: 0 });
    expect(menuElement()!.style.left).toBe("8px");
    expect(menuElement()!.style.top).toBe("8px");
  });

  it("renders empty menu actions, gates canPaste/canLinkLocal/onImportFolder, and invokes callbacks with onClose", () => {
    const handlers = renderMenu({ kind: "empty", x: 40, y: 40 });
    expect(host.querySelector("[data-finder-context-menu]")).toBeNull();

    clickItem(t("skillsFinder.action.newSkill"));
    expect(handlers.onClose).toHaveBeenCalledTimes(1);
    expect(handlers.onNewSkill).toHaveBeenCalledTimes(1);

    clickItem(t("skillsFinder.action.paste"));
    expect(handlers.onPasteHere).toHaveBeenCalledWith();

    clickItem(t("skillsFinder.action.pasteLink"));
    expect(handlers.onPasteLink).toHaveBeenCalledTimes(1);

    clickItem(t("skillsFinder.action.importFolder"));
    expect(handlers.onImportFolder).toHaveBeenCalledTimes(1);

    clickItem(t("skillsFinder.action.importFiles"));
    expect(handlers.onImportFiles).toHaveBeenCalledTimes(1);

    clickItem(t("skillsFinder.linkFolder"));
    expect(handlers.onLinkFolder).toHaveBeenCalledTimes(1);

    renderMenu(
      { kind: "empty", x: 40, y: 40 },
      { canPaste: false, canLinkLocal: false, onImportFolder: undefined },
    );
    const labels = [...document.body.querySelectorAll('[role="menuitem"] > span:nth-child(2)')].map((el) => el.textContent);
    expect(labels).not.toContain(t("skillsFinder.action.paste"));
    expect(labels).not.toContain(t("skillsFinder.action.importFolder"));
    expect(labels).not.toContain(t("skillsFinder.linkFolder"));
  });

  it("renders folder menu actions and respects canPaste", () => {
    const folder = makeFolder();
    const handlers = renderMenu({ kind: "folder", folder, x: 50, y: 60 });

    clickItem(t("skillsFinder.action.open"));
    expect(handlers.onClose).toHaveBeenCalledTimes(1);
    expect(handlers.onOpenFolder).toHaveBeenCalledWith(folder);

    clickItem(t("skillsFinder.action.pasteHere"));
    expect(handlers.onPasteHere).toHaveBeenCalledWith(folder);

    clickItem(t("skillsFinder.action.newSkill"));
    expect(handlers.onNewSkill).toHaveBeenCalledTimes(1);

    renderMenu({ kind: "folder", folder, x: 50, y: 60 }, { canPaste: false });
    const labels = [...document.body.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent);
    expect(labels.some((text) => text?.includes(t("skillsFinder.action.pasteHere")))).toBe(false);
  });

  it("renders skill menu actions, respects readOnly/editable/canReveal/diskPath, and invokes callbacks", () => {
    const skill = makeSkill();
    const handlers = renderMenu({ kind: "skill", skill, x: 80, y: 90 });

    clickItem(t("skillsFinder.action.open"));
    expect(handlers.onOpenSkill).toHaveBeenCalledWith(skill);
    clickItem(t("skillsFinder.action.copy"));
    expect(handlers.onCopySkill).toHaveBeenCalledWith(skill);
    clickItem(t("skillsFinder.action.cut"));
    expect(handlers.onCutSkill).toHaveBeenCalledWith(skill);
    clickItem(t("skillsFinder.duplicate"));
    expect(handlers.onDuplicateSkill).toHaveBeenCalledWith(skill);
    clickItem(t("skills.library.rename"));
    expect(handlers.onRenameSkill).toHaveBeenCalledWith(skill);
    clickItem(t("skillsFinder.reveal"));
    expect(handlers.onRevealSkill).toHaveBeenCalledWith(skill);
    clickItem(t("skills.remove"));
    expect(handlers.onRemoveSkill).toHaveBeenCalledWith(skill);

    const readOnlySkill = makeSkill({ readOnly: true, editable: false, diskPath: undefined });
    renderMenu({ kind: "skill", skill: readOnlySkill, x: 80, y: 90 }, { canReveal: false });
    const labels = [...document.body.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent);
    expect(labels.some((text) => text?.includes(t("skillsFinder.action.cut")))).toBe(false);
    expect(labels.some((text) => text?.includes(t("skills.library.rename")))).toBe(false);
    expect(labels.some((text) => text?.includes(t("skillsFinder.reveal")))).toBe(false);
    expect(labels.some((text) => text?.includes(t("skills.remove")))).toBe(false);
  });

  it("closes on Escape key and outside mousedown without closing on inside mousedown", () => {
    const handlers = renderMenu({ kind: "empty", x: 50, y: 50 });
    const menuEl = menuElement()!;

    act(() => {
      menuEl.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(handlers.onClose).not.toHaveBeenCalled();

    act(() => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(handlers.onClose).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(handlers.onClose).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(handlers.onClose).toHaveBeenCalledTimes(2);
  });
});
