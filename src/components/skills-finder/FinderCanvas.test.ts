// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Bot } from "@/state/store";
import type { WorkspaceSkillItem } from "../../../shared/workspace-skills";
import { FinderCanvas, type CanvasProps } from "./FinderCanvas";
import { BOT_DRAG_MIME, SKILL_DRAG_MIME, type FinderFolderEntry } from "./finder-model";

function makeSkill(overrides: Partial<WorkspaceSkillItem> & Pick<WorkspaceSkillItem, "id" | "name">): WorkspaceSkillItem {
  return {
    description: `${overrides.name} description`,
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
    importedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

const BOTS = [
  { id: "b-eng", name: "Maya", section: "Engineering", hidden: false },
] as unknown as Bot[];

const BOT_FOLDER: FinderFolderEntry = {
  id: "folder:bot:b-eng",
  label: "Maya",
  subtitle: "Bot",
  count: 1,
  location: { kind: "bot", botId: "b-eng" },
  kind: "bot",
  bot: { id: "b-eng", name: "Maya", section: "Engineering" },
};

const ALL_BOTS_FOLDER: FinderFolderEntry = {
  id: "folder:all-bots",
  label: "All bots",
  subtitle: "Library",
  count: 2,
  location: { kind: "all-bots" },
  kind: "all-bots",
};

function makeProps(overrides: Partial<CanvasProps> = {}): CanvasProps {
  return {
    location: { kind: "all-bots" }, viewMode: "list", sortKey: "name", sortDir: "asc",
    folders: [], skills: [], skillFiles: [], activeSkill: null,
    selectedIds: new Set<string>(), selectedFile: null, cutIds: new Set<string>(), renamingId: null,
    bots: BOTS,
    scopeLabel: (skill) => (skill.scope.allBots ? "All bots" : "Engineering"),
    isEnabledHere: (skill) => skill.enabled,
    onSort: vi.fn(), onSelect: vi.fn(), onSelectFile: vi.fn(), onSelectSkillFile: vi.fn(),
    onClearSelection: vi.fn(), onOpenFolder: vi.fn(), onOpenSkill: vi.fn(), onToggleSkill: vi.fn(),
    onCommitRename: vi.fn(), onCancelRename: vi.fn(),
    onContextMenuSkill: vi.fn(), onContextMenuFolder: vi.fn(), onContextMenuEmpty: vi.fn(),
    onDropOnFolder: vi.fn(), onDropOnCanvas: vi.fn(),
    ...overrides,
  };
}

function makeDragEvent(type: string, opts: { types?: string[]; files?: File[] } = {}) {
  const store = new Map<string, string>();
  const dataTransfer = {
    types: opts.types ?? [],
    files: opts.files ?? [],
    effectAllowed: "none",
    dropEffect: "none",
    setData: vi.fn((k: string, v: string) => { store.set(k, v); }),
    getData: vi.fn((k: string) => store.get(k) ?? ""),
  };
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  return { event, dataTransfer, store };
}

function setInputValue(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("FinderCanvas", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.restoreAllMocks();
  });

  const renderCanvas = async (props: CanvasProps) => {
    await act(async () => {
      root.render(createElement(FinderCanvas, props));
    });
  };

  it("renders empty state and handles empty-canvas clear & context menu", async () => {
    const props = makeProps();
    await renderCanvas(props);

    expect(container.textContent).toContain("No skills in this folder yet.");
    expect(container.textContent).toContain("Drop a skill folder");

    const canvas = container.querySelector('[data-finder-canvas="list"]')!;
    await act(async () => {
      canvas.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      canvas.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(props.onClearSelection).toHaveBeenCalledTimes(1);
    expect(props.onContextMenuEmpty).toHaveBeenCalledTimes(1);
  });

  it("switches between list and icon views and triggers sort headers by location", async () => {
    const ws = makeSkill({ id: "ws:alpha", name: "alpha-skill", enabled: false });
    const cut = makeSkill({ id: "ws:beta", name: "beta-skill" });
    const listProps = makeProps({ skills: [ws, cut], cutIds: new Set([cut.id]) });
    await renderCanvas(listProps);

    expect(container.querySelector('[data-finder-canvas="list"]')).not.toBeNull();
    const headerButtons = Array.from(container.querySelectorAll("button"));
    const nameHdr = headerButtons.find((b) => b.textContent === "Name")!;
    const sourceHdr = headerButtons.find((b) => b.textContent === "Source")!;
    await act(async () => {
      nameHdr.click();
      sourceHdr.click();
    });
    expect(listProps.onSort).toHaveBeenNthCalledWith(1, "name");
    expect(listProps.onSort).toHaveBeenNthCalledWith(2, "source");

    const botProps = makeProps({ location: { kind: "bot", botId: "b-eng" }, skills: [ws] });
    await renderCanvas(botProps);
    const scopeHdr = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Available to")!;
    await act(async () => { scopeHdr.click(); });
    expect(botProps.onSort).toHaveBeenCalledWith("scope");

    const iconProps = makeProps({ viewMode: "icons", folders: [ALL_BOTS_FOLDER], skills: [ws, cut], cutIds: new Set([cut.id]) });
    await renderCanvas(iconProps);
    expect(container.querySelector('[data-finder-canvas="icons"]')).not.toBeNull();
    expect(container.querySelector('[role="switch"]')).toBeNull();
    expect(container.querySelector(`[data-finder-tile="${ws.id}"]`)?.className).toContain("opacity-55");
    expect(container.querySelector(`[data-finder-tile="${cut.id}"]`)?.className).toContain("opacity-55");
  });

  it("supports single/multi/range selection, double-click/Enter open, bot grouping, and file-tree expansion", async () => {
    const botOnly = makeSkill({ id: "bot:b-eng:local", name: "bot-local", origin: "bot", containerId: "b-eng", files: ["SKILL.md", "scripts/run.mjs"] });
    const shared = makeSkill({ id: "ws:shared", name: "shared-skill" });
    const props = makeProps({
      location: { kind: "bot", botId: "b-eng" },
      folders: [BOT_FOLDER],
      skills: [botOnly, shared],
    });
    await renderCanvas(props);

    expect(container.textContent).toContain("Agent-specific");
    expect(container.textContent).toContain("Shared library");

    const folderRow = container.querySelector(`[data-finder-row="${BOT_FOLDER.id}"]`)!;
    const skillRow = container.querySelector(`[data-finder-row="${shared.id}"]`)!;
    await act(async () => {
      folderRow.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      folderRow.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      folderRow.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      skillRow.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      skillRow.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
      skillRow.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
      skillRow.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      skillRow.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(props.onSelect).toHaveBeenNthCalledWith(1, BOT_FOLDER.id, false, false);
    expect(props.onOpenFolder).toHaveBeenCalledTimes(2);
    expect(props.onOpenFolder).toHaveBeenCalledWith(BOT_FOLDER.location);
    expect(props.onSelect).toHaveBeenNthCalledWith(2, shared.id, false, false);
    expect(props.onSelect).toHaveBeenNthCalledWith(3, shared.id, true, false);
    expect(props.onSelect).toHaveBeenNthCalledWith(4, shared.id, false, true);
    expect(props.onOpenSkill).toHaveBeenCalledTimes(2);
    expect(props.onOpenSkill).toHaveBeenCalledWith(shared);

    const expandBtn = container.querySelector(`button[aria-label="${botOnly.name}"]`)!;
    await act(async () => { expandBtn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(expandBtn.getAttribute("aria-expanded")).toBe("true");
    const treeFile = container.querySelector('[data-finder-tree-file="scripts/run.mjs"]')!;
    await act(async () => { treeFile.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(props.onSelectSkillFile).toHaveBeenCalledWith(botOnly, "scripts/run.mjs");
  });

  it("normalizes, commits, and cancels inline rename on Enter, blur, and Escape", async () => {
    const skill = makeSkill({ id: "ws:rename", name: "old-name" });
    const props = makeProps({ skills: [skill], renamingId: skill.id });
    await renderCanvas(props);

    const input = container.querySelector('input[aria-label="Skill name"]') as HTMLInputElement;
    expect(input.value).toBe("old-name");

    await act(async () => {
      setInputValue(input, "My New Skill");
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(props.onCommitRename).toHaveBeenCalledWith(skill, "my-new-skill");

    await act(async () => {
      setInputValue(input, "blur-name");
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(props.onCommitRename).toHaveBeenCalledWith(skill, "blur-name");

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(props.onCommitRename).toHaveBeenCalledTimes(2);
    expect(props.onCancelRename).toHaveBeenCalledTimes(1);
  });

  it("fires onToggleSkill for workspace skills without selecting row, and hides switch for read-only computer skills", async () => {
    const wsSkill = makeSkill({ id: "ws:toggle", name: "deploy-check", enabled: true });
    const compSkill = makeSkill({
      id: "comp:hermes:builtin",
      name: "hermes-builtin",
      origin: "computer",
      containerId: "hermes",
      editable: false,
      readOnly: true,
    });
    const props = makeProps({ skills: [wsSkill, compSkill] });
    await renderCanvas(props);

    const toggle = container.querySelector('button[role="switch"][aria-label="Disable deploy-check"]')!;
    await act(async () => { toggle.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(props.onToggleSkill).toHaveBeenCalledWith(wsSkill);
    expect(props.onSelect).not.toHaveBeenCalled();

    expect(container.querySelector('[aria-label="Disable hermes-builtin"], [aria-label="Enable hermes-builtin"]')).toBeNull();
    expect(container.querySelectorAll('[role="switch"]')).toHaveLength(1);
  });

  it("handles folder/skill/canvas context menus, drag payloads, folder drop, and canvas file drop boundaries", async () => {
    const skill1 = makeSkill({ id: "ws:one", name: "skill-one" });
    const skill2 = makeSkill({ id: "ws:two", name: "skill-two" });
    const props = makeProps({
      viewMode: "icons",
      folders: [BOT_FOLDER, ALL_BOTS_FOLDER],
      skills: [skill1, skill2],
      selectedIds: new Set([skill1.id, skill2.id]),
    });
    await renderCanvas(props);

    const botTile = container.querySelector(`[data-finder-tile="${BOT_FOLDER.id}"]`)!;
    const allBotsTile = container.querySelector(`[data-finder-tile="${ALL_BOTS_FOLDER.id}"]`)!;
    const skillTile = container.querySelector(`[data-finder-tile="${skill1.id}"]`)!;
    expect(botTile.getAttribute("draggable")).toBe("true");
    expect(allBotsTile.getAttribute("draggable")).toBe("false");

    await act(async () => {
      botTile.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      skillTile.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(props.onContextMenuFolder).toHaveBeenCalledWith(BOT_FOLDER, expect.anything());
    expect(props.onContextMenuSkill).toHaveBeenCalledWith(skill1, expect.anything());

    const botDrag = makeDragEvent("dragstart");
    const skillDrag = makeDragEvent("dragstart");
    const folderDrop = makeDragEvent("drop");
    await act(async () => {
      botTile.dispatchEvent(botDrag.event);
      skillTile.dispatchEvent(skillDrag.event);
      allBotsTile.dispatchEvent(folderDrop.event);
    });
    expect(JSON.parse(botDrag.store.get(BOT_DRAG_MIME)!)).toEqual({ botId: "b-eng", fromSection: "Engineering" });
    expect(JSON.parse(skillDrag.store.get(SKILL_DRAG_MIME)!)).toEqual({ ids: [skill1.id, skill2.id], from: { kind: "all-bots" } });
    expect(props.onDropOnFolder).toHaveBeenCalledWith(ALL_BOTS_FOLDER.location, expect.anything());

    const canvas = container.querySelector('[data-finder-canvas="icons"]')!;
    const fileOver = makeDragEvent("dragover", { types: ["Files"] });
    const fileDrop = makeDragEvent("drop", { types: ["Files"] });
    await act(async () => { canvas.dispatchEvent(fileOver.event); });
    expect(fileOver.event.defaultPrevented).toBe(true);
    expect(container.textContent).toContain("Drop to add skills here");
    await act(async () => { canvas.dispatchEvent(fileDrop.event); });
    expect(props.onDropOnCanvas).toHaveBeenCalledTimes(1);

    // Read-only computer location ignores Files dragover overlay
    await renderCanvas(makeProps({ location: { kind: "computer", locationId: "hermes" }, skills: [skill1] }));
    const roCanvas = container.querySelector('[data-finder-canvas="list"]')!;
    const roOver = makeDragEvent("dragover", { types: ["Files"] });
    await act(async () => { roCanvas.dispatchEvent(roOver.event); });
    expect(roOver.event.defaultPrevented).toBe(false);
    expect(container.textContent).not.toContain("Drop to add skills here");
  });

  it("renders skill-files view in list and icon modes and selects files on click", async () => {
    const active = makeSkill({ id: "ws:active", name: "active-skill", files: ["SKILL.md", "scripts/run.mjs"] });
    const listProps = makeProps({
      location: { kind: "skill", skillId: active.id, parent: { kind: "all-bots" } },
      activeSkill: active,
      skillFiles: active.files,
      selectedFile: "SKILL.md",
    });
    await renderCanvas(listProps);
    expect(container.querySelector('[data-finder-canvas="skill-files"]')).not.toBeNull();
    expect(container.textContent).toContain("Skill");
    expect(container.textContent).toContain("File");
    await act(async () => {
      container.querySelector('[data-finder-file="scripts/run.mjs"]')?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(listProps.onSelectFile).toHaveBeenCalledWith("scripts/run.mjs");

    const iconProps = makeProps({
      ...listProps,
      viewMode: "icons",
    });
    await renderCanvas(iconProps);
    await act(async () => {
      container.querySelector('[data-finder-file="SKILL.md"]')?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(iconProps.onSelectFile).toHaveBeenCalledWith("SKILL.md");
  });
});
