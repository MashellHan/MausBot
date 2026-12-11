// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Bot } from "@/state/store";
import type { LinkedSkillFolder, WorkspaceSkillItem, WorkspaceSkillsSnapshot } from "../../../shared/workspace-skills";
import { FinderSidebar } from "./FinderSidebar";
import { BOT_DRAG_MIME, SKILL_DRAG_MIME, type FinderBaseLocation, type FinderLocation } from "./finder-model";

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
  { id: "b-free", name: "Solo", section: "ArchivedDept", hidden: false },
  { id: "b-hidden", name: "Ghost", section: "Engineering", hidden: true },
] as unknown as Bot[];

const LINKED_FOLDER: LinkedSkillFolder = {
  id: "lf-1",
  label: "Shared Prompts",
  path: "/tmp/shared-prompts",
  scope: { allBots: true, departments: [], bots: [] },
  count: 1,
};

function makeSnapshot(overrides: Partial<WorkspaceSkillsSnapshot> = {}): WorkspaceSkillsSnapshot {
  return {
    localAvailable: true,
    skills: [
      makeSkill({ id: "s-all", name: "Core Skill" }),
      makeSkill({ id: "s-linked", name: "Linked Skill", origin: "linked", containerId: "lf-1", scope: { allBots: false, departments: [], bots: [] } }),
    ],
    devices: [
      { id: "dev-cloud", label: "Cloud", kind: "cloud", status: "online", botIds: ["b-eng"] },
    ],
    computerLocations: [
      { id: "comp-active", source: "claudeCode", label: "~/.claude/skills", path: "/Users/me/.claude/skills", exists: true, count: 2 },
      { id: "comp-empty", source: "claudeCode", label: "~/.empty", path: "/Users/me/.empty", exists: false, count: 0 },
    ],
    linkedFolders: [LINKED_FOLDER],
    ...overrides,
  };
}

function makeDragEvent(type: string, opts: { types?: string[]; data?: Record<string, string>; altKey?: boolean } = {}) {
  const store = new Map<string, string>(Object.entries(opts.data ?? {}));
  const dataTransfer = {
    types: opts.types ?? Array.from(store.keys()),
    files: [],
    effectAllowed: "none",
    dropEffect: "none",
    setData: vi.fn((k: string, v: string) => { store.set(k, v); }),
    getData: vi.fn((k: string) => store.get(k) ?? ""),
  };
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  if (opts.altKey !== undefined) {
    Object.defineProperty(event, "altKey", { value: opts.altKey });
  }
  return { event, dataTransfer, store };
}

function renderSidebar(
  root: Root,
  overrides: Partial<{
    location: FinderLocation;
    snapshot: WorkspaceSkillsSnapshot;
    departments: readonly string[];
    bots: readonly Bot[];
    onNavigate: (loc: FinderBaseLocation) => void;
    onDropOnLocation: (target: FinderBaseLocation, e: React.DragEvent) => void;
    onDropBotOnDepartment: (botId: string, department: string) => void;
    onLinkFolder: () => void;
    onUnlinkFolder: (folder: LinkedSkillFolder) => void;
  }> = {},
) {
  const props = {
    location: { kind: "all-bots" } as FinderLocation,
    snapshot: makeSnapshot(),
    departments: ["Engineering"],
    bots: BOTS,
    onNavigate: vi.fn(),
    onDropOnLocation: vi.fn(),
    onDropBotOnDepartment: vi.fn(),
    onLinkFolder: vi.fn(),
    onUnlinkFolder: vi.fn(),
    ...overrides,
  };
  act(() => root.render(createElement(FinderSidebar, props)));
  return props;
}

describe("FinderSidebar", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders workspace, departments, unassigned/visible bots, and active locations with skill-parent active state", () => {
    const props = renderSidebar(root, {
      location: { kind: "skill", skillId: "s-all", parent: { kind: "department", department: "Engineering" } },
    });

    expect(container.querySelector('[data-finder-nav="dept:Engineering"]')?.getAttribute("aria-current")).toBe("page");
    expect(container.querySelector('[data-finder-nav="bot:b-eng"]')).not.toBeNull();
    expect(container.querySelector('[data-finder-nav="bot:b-free"]')).not.toBeNull();
    expect(container.querySelector('[data-finder-nav="bot:b-hidden"]')).toBeNull();
    expect(container.querySelector('[data-finder-nav="device:dev-cloud"]')).not.toBeNull();
    expect(container.querySelector('[data-finder-nav="computer:comp-active"]')).not.toBeNull();
    expect(container.querySelector('[data-finder-nav="computer:comp-empty"]')).toBeNull();
    expect(container.querySelector('[data-finder-nav="linked:lf-1"]')).not.toBeNull();

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-finder-nav="root"]')?.click();
      container.querySelector<HTMLButtonElement>('[data-finder-nav="computer:comp-active"]')?.click();
      container.querySelector<HTMLButtonElement>('[data-finder-nav="linked:lf-1"]')?.click();
    });
    expect(props.onNavigate).toHaveBeenNthCalledWith(1, { kind: "root" });
    expect(props.onNavigate).toHaveBeenNthCalledWith(2, { kind: "computer", locationId: "comp-active" });
    expect(props.onNavigate).toHaveBeenNthCalledWith(3, { kind: "linked", folderId: "lf-1" });
  });

  it("toggles section and department expansion, and spring-opens collapsed department on dragover", () => {
    vi.useFakeTimers();
    const props = renderSidebar(root);

    // Collapse Engineering department via chevron without triggering navigation
    const deptChevron = container.querySelector<HTMLButtonElement>('button[aria-label="Engineering"]')!;
    expect(deptChevron.getAttribute("aria-expanded")).toBe("true");
    act(() => deptChevron.click());
    expect(deptChevron.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-finder-nav="bot:b-eng"]')).toBeNull();
    expect(props.onNavigate).not.toHaveBeenCalled();

    // Dragover cancels spring-open on dragleave, then spring-opens after 450ms
    const deptRow = container.querySelector('[data-finder-nav="dept:Engineering"]')!.parentElement!;
    act(() => {
      deptRow.dispatchEvent(makeDragEvent("dragover", { types: [SKILL_DRAG_MIME] }).event);
      vi.advanceTimersByTime(250);
      deptRow.dispatchEvent(makeDragEvent("dragleave").event);
      vi.advanceTimersByTime(300);
    });
    expect(container.querySelector('[data-finder-nav="bot:b-eng"]')).toBeNull();

    act(() => {
      deptRow.dispatchEvent(makeDragEvent("dragover", { types: [SKILL_DRAG_MIME] }).event);
      vi.advanceTimersByTime(460);
    });
    expect(container.querySelector('[data-finder-nav="bot:b-eng"]')).not.toBeNull();

    // Collapse Workspace section header
    const workspaceToggle = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]"))[0]!;
    act(() => workspaceToggle.click());
    expect(workspaceToggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-finder-nav="all-bots"]')).toBeNull();
  });

  it("handles link/unlink folder actions and omits Locations section when empty and localAvailable is false", () => {
    const props = renderSidebar(root);

    const unlinkBtn = container.querySelector<HTMLButtonElement>(`[aria-label*="Shared Prompts"]`)!;
    act(() => unlinkBtn.click());
    expect(props.onUnlinkFolder).toHaveBeenCalledWith(LINKED_FOLDER);
    expect(props.onNavigate).not.toHaveBeenCalled();

    const linkBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((btn) => btn.textContent?.includes("Link"))!;
    act(() => linkBtn.click());
    expect(props.onLinkFolder).toHaveBeenCalledTimes(1);

    renderSidebar(root, {
      snapshot: makeSnapshot({
        localAvailable: false,
        devices: [],
        computerLocations: [{ id: "comp-empty", source: "claudeCode", label: "Missing", path: "/none", exists: false, count: 0 }],
        linkedFolders: [],
      }),
    });
    expect(container.querySelectorAll("aside > div").length).toBe(2);
  });

  it("handles bot drag-and-drop assignment/unassignment and guards read-only or mismatched drop targets", () => {
    const props = renderSidebar(root);

    // Bot dragstart writes BOT_DRAG_MIME payload
    const botRow = container.querySelector('[data-finder-nav="bot:b-eng"]')!.parentElement!;
    const dragStart = makeDragEvent("dragstart");
    act(() => botRow.dispatchEvent(dragStart.event));
    expect(JSON.parse(dragStart.store.get(BOT_DRAG_MIME) ?? "{}")).toEqual({
      botId: "b-eng",
      fromSection: "Engineering",
    });

    // Drop bot on department -> onDropBotOnDepartment(botId, department)
    const deptRow = container.querySelector('[data-finder-nav="dept:Engineering"]')!.parentElement!;
    const botDrop = makeDragEvent("drop", {
      types: [BOT_DRAG_MIME],
      data: { [BOT_DRAG_MIME]: JSON.stringify({ botId: "b-free" }) },
    });
    act(() => deptRow.dispatchEvent(botDrop.event));
    expect(props.onDropBotOnDepartment).toHaveBeenCalledWith("b-free", "Engineering");
    expect(props.onDropOnLocation).not.toHaveBeenCalled();

    // Drop bot on Bots section -> unassigns department ("")
    const botsSection = container.querySelectorAll("aside > div")[1]!;
    const unassignDrop = makeDragEvent("drop", {
      types: [BOT_DRAG_MIME],
      data: { [BOT_DRAG_MIME]: JSON.stringify({ botId: "b-eng" }) },
    });
    act(() => botsSection.dispatchEvent(unassignDrop.event));
    expect(props.onDropBotOnDepartment).toHaveBeenCalledWith("b-eng", "");

    // Read-only computer/linked/root rows ignore dragover & drop; non-dept rows reject BOT_DRAG_MIME
    const computerRow = container.querySelector('[data-finder-nav="computer:comp-active"]')!.parentElement!;
    const linkedRow = container.querySelector('[data-finder-nav="linked:lf-1"]')!.parentElement!;
    const allBotsRow = container.querySelector('[data-finder-nav="all-bots"]')!.parentElement!;

    const compOver = makeDragEvent("dragover", { types: [SKILL_DRAG_MIME] });
    const linkedDrop = makeDragEvent("drop", { types: [SKILL_DRAG_MIME] });
    const botOverAllBots = makeDragEvent("dragover", { types: [BOT_DRAG_MIME] });
    act(() => {
      computerRow.dispatchEvent(compOver.event);
      linkedRow.dispatchEvent(linkedDrop.event);
      allBotsRow.dispatchEvent(botOverAllBots.event);
    });
    expect(compOver.event.defaultPrevented).toBe(false);
    expect(botOverAllBots.event.defaultPrevented).toBe(false);
    expect(props.onDropOnLocation).not.toHaveBeenCalled();

    // Skill drop on all-bots & device forwards to onDropOnLocation
    const deviceRow = container.querySelector('[data-finder-nav="device:dev-cloud"]')!.parentElement!;
    act(() => {
      allBotsRow.dispatchEvent(makeDragEvent("drop", { types: [SKILL_DRAG_MIME] }).event);
      deviceRow.dispatchEvent(makeDragEvent("drop", { types: [SKILL_DRAG_MIME] }).event);
    });
    expect(props.onDropOnLocation).toHaveBeenCalledWith({ kind: "all-bots" }, expect.any(Object));
    expect(props.onDropOnLocation).toHaveBeenCalledWith({ kind: "device", deviceId: "dev-cloud" }, expect.any(Object));
  });
});
