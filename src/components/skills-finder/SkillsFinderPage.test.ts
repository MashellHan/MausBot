// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initialState, type AppState } from "@/state/store";
import { StoreSourceContext, type StoreSource } from "@/state/store-context";
import type { WorkspaceSkillItem, WorkspaceSkillsSnapshot } from "../../../shared/workspace-skills";
import * as finderApi from "./finder-api";
import { SkillsFinderPage } from "./SkillsFinderPage";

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
  { id: "b-sales", name: "Theo", section: "Sales", hidden: false },
] as AppState["bots"];

function makeSnapshot(skills: WorkspaceSkillItem[]): WorkspaceSkillsSnapshot {
  return {
    skills,
    computerLocations: [{ id: "hermes", source: "hermes", label: "Hermes", path: "/tmp/.hermes/skills", count: 0, exists: true }],
    linkedFolders: [],
    localAvailable: true,
  };
}

function makeStoreSource(dispatch = vi.fn()): StoreSource {
  const state: AppState = { ...initialState, connected: true, hydrated: true, bots: BOTS, sections: ["Engineering", "Sales"] };
  return {
    getState: () => state,
    subscribe: () => () => {},
    dispatch,
    flushBotPatches: async () => null,
    refreshInstances: async () => {},
    refreshModels: async () => {},
  };
}

const flushPromises = () => new Promise((resolve) => setTimeout(resolve, 0));

async function renderPage(node: ReactNode, storeSource = makeStoreSource()) {
  const container = document.createElement("div");
  document.body.append(container);
  let root!: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(createElement(StoreSourceContext.Provider, { value: storeSource }, node));
    await flushPromises();
  });
  return {
    container,
    unmount: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

function click(el: Element | null | undefined) {
  if (!el) throw new Error("Expected element to click");
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("SkillsFinderPage", () => {
  let cleanup: (() => Promise<void>) | null = null;
  const storage = new Map<string, string>();

  beforeEach(() => {
    vi.restoreAllMocks();
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    storage.clear();
    vi.spyOn(finderApi, "readSkillFileApi").mockResolvedValue("# SKILL\n");
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)); },
      removeItem: (k: string) => { storage.delete(k); },
      clear: () => { storage.clear(); },
    });
  });

  afterEach(async () => {
    if (cleanup) {
      await cleanup();
      cleanup = null;
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("shows load errors, retries on refresh, and renders empty folder state", async () => {
    const fetchSpy = vi
      .spyOn(finderApi, "fetchWorkspaceSkills")
      .mockRejectedValueOnce(new Error("Network down"))
      .mockResolvedValueOnce(makeSnapshot([]));

    const rendered = await renderPage(createElement(SkillsFinderPage));
    cleanup = rendered.unmount;
    expect(rendered.container.querySelector('[role="alert"]')?.textContent).toBe("Network down");

    await act(async () => {
      click(rendered.container.querySelector('button[aria-label="Rescan skills"]'));
      await flushPromises();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(rendered.container.querySelector('[role="alert"]')).toBeNull();
    expect(rendered.container.textContent).toContain("No skills in this folder yet.");
  });

  it("supports initialBotId scoping, navigation history, search filtering, and view mode persistence", async () => {
    const skills = [
      makeSkill({ id: "ws:all", name: "code-review" }),
      makeSkill({ id: "ws:sales", name: "sales-pitch", scope: { allBots: false, departments: ["Sales"], bots: [] } }),
    ];
    vi.spyOn(finderApi, "fetchWorkspaceSkills").mockResolvedValue(makeSnapshot(skills));

    const dispatch = vi.fn();
    const rendered = await renderPage(createElement(SkillsFinderPage, { initialBotId: "b-eng" }), makeStoreSource(dispatch));
    cleanup = rendered.unmount;

    // Maya is in Engineering: sees all-bots skill, not Sales-only skill
    expect(rendered.container.textContent).toContain("code-review");
    expect(rendered.container.textContent).not.toContain("sales-pitch");

    // Navigate up to Engineering, then Back to Maya, then Forward to Engineering
    await act(async () => {
      click(rendered.container.querySelector('button[aria-label="Enclosing folder"]'));
      await flushPromises();
    });
    expect(rendered.container.querySelector('nav[aria-label="Folder path"]')?.textContent).toContain("Engineering");

    await act(async () => {
      click(rendered.container.querySelectorAll('button[aria-label="Back"]')[1]);
      await flushPromises();
    });
    expect(rendered.container.querySelector('nav[aria-label="Folder path"]')?.textContent).toContain("Maya");

    await act(async () => {
      click(rendered.container.querySelector('button[aria-label="Forward"]'));
      await flushPromises();
    });
    expect(rendered.container.querySelector('nav[aria-label="Folder path"]')?.textContent).toContain("Engineering");

    // Search filters out non-matching skills
    const search = rendered.container.querySelector('input[aria-label="Search skills"]') as HTMLInputElement;
    await act(async () => { setInputValue(search, "zzz-no-match"); });
    expect(rendered.container.textContent).not.toContain("code-review");

    // View mode persists to localStorage
    await act(async () => { click(rendered.container.querySelector('button[aria-label="Icon view"]')); });
    expect(localStorage.getItem("omb-skills-finder-view")).toBe("icons");

    // Back-to-chat button dispatches showChat
    click(rendered.container.querySelectorAll('button[aria-label="Back"]')[0]);
    expect(dispatch).toHaveBeenCalledWith({ type: "showChat" });
  });

  it("handles new-skill prompt failure then success, selecting the created skill", async () => {
    const created = makeSkill({ id: "ws:new-one", name: "triage-helper" });
    vi.spyOn(finderApi, "fetchWorkspaceSkills")
      .mockResolvedValueOnce(makeSnapshot([]))
      .mockResolvedValueOnce(makeSnapshot([created]));
    const createSpy = vi
      .spyOn(finderApi, "createWorkspaceSkillApi")
      .mockRejectedValueOnce(new Error("Invalid skill name"))
      .mockResolvedValueOnce(created);

    const rendered = await renderPage(createElement(SkillsFinderPage));
    cleanup = rendered.unmount;

    await act(async () => { click(rendered.container.querySelector('button[aria-label="Add or create a skill"]')); });
    const newSkillBtn = Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) => el.textContent?.includes("New skill"));
    await act(async () => { click(newSkillBtn); });

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const input = dialog!.querySelector("input") as HTMLInputElement;
    await act(async () => {
      setInputValue(input, "bad name");
      dialog!.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flushPromises();
    });
    expect(dialog!.querySelector('[role="alert"]')?.textContent).toBe("Invalid skill name");

    await act(async () => {
      setInputValue(input, "triage-helper");
      dialog!.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flushPromises();
    });

    expect(createSpy).toHaveBeenLastCalledWith({ name: "triage-helper", scope: { allBots: true, departments: [], bots: [] } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(rendered.container.querySelector('[role="status"]')?.textContent).toContain("Created triage-helper.");
    expect(rendered.container.querySelector('aside[aria-label="Skill preview"]')).not.toBeNull();
  });

  it("toggles skills globally vs per-bot and ignores computer read-only skills", async () => {
    const wsSkill = makeSkill({ id: "ws:one", name: "deploy-check", enabled: true });
    const compSkill = makeSkill({
      id: "comp:hermes:foo",
      name: "hermes-builtin",
      origin: "computer",
      editable: false,
      readOnly: true,
      containerId: "hermes",
    });

    vi.spyOn(finderApi, "fetchWorkspaceSkills").mockResolvedValue(makeSnapshot([wsSkill, compSkill]));
    const patchSpy = vi.spyOn(finderApi, "patchSkillItemApi").mockResolvedValue(wsSkill);

    const globalView = await renderPage(createElement(SkillsFinderPage));
    cleanup = globalView.unmount;
    await act(async () => {
      click(globalView.container.querySelector('button[aria-label="Disable deploy-check"]'));
      await flushPromises();
    });
    expect(patchSpy).toHaveBeenCalledWith("ws:one", { enabled: false });

    // Computer read-only skill renders without an enable/disable switch
    await act(async () => {
      const hermesBtn = Array.from(globalView.container.querySelectorAll('aside[aria-label="Skill folders"] button')).find((b) => b.textContent?.includes("Hermes"));
      click(hermesBtn);
      await flushPromises();
    });
    expect(globalView.container.textContent).toContain("hermes-builtin");
    expect(globalView.container.querySelector('button[aria-label="Disable hermes-builtin"], button[aria-label="Enable hermes-builtin"]')).toBeNull();
    await globalView.unmount();
    cleanup = null;

    // Bot-context toggle
    patchSpy.mockClear();
    const botView = await renderPage(createElement(SkillsFinderPage, { initialBotId: "b-eng" }));
    cleanup = botView.unmount;
    await act(async () => {
      click(botView.container.querySelector('button[aria-label="Disable deploy-check"]'));
      await flushPromises();
    });
    expect(patchSpy).toHaveBeenCalledWith("ws:one", { botToggle: { botId: "b-eng", enabled: false } });
  });

  it("copies and pastes a skill to a department with undo, and guards delete on read-only skills", async () => {
    const editable = makeSkill({ id: "ws:editable", name: "editable-skill", scope: { allBots: false, departments: ["Engineering"], bots: [] } });
    const readOnly = makeSkill({
      id: "linked:1:ro",
      name: "linked-skill",
      origin: "linked",
      editable: false,
      readOnly: true,
      scope: { allBots: false, departments: ["Engineering"], bots: [] },
    });

    vi.spyOn(finderApi, "fetchWorkspaceSkills").mockResolvedValue(makeSnapshot([editable, readOnly]));
    const patchSpy = vi.spyOn(finderApi, "patchSkillItemApi").mockResolvedValue(editable);
    const deleteSpy = vi.spyOn(finderApi, "deleteSkillItemApi").mockResolvedValue(undefined);

    const rendered = await renderPage(createElement(SkillsFinderPage, { initialBotId: "b-eng" }));
    cleanup = rendered.unmount;

    // Right-click editable skill -> Copy
    const row = Array.from(rendered.container.querySelectorAll('[role="button"]')).find((el) => el.textContent?.includes("editable-skill"))!;
    await act(async () => { row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })); });
    const copyBtn = Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) => el.textContent?.startsWith("Copy"));
    await act(async () => { click(copyBtn); });
    expect(rendered.container.querySelector('[role="status"]')?.textContent).toContain("Copied 1 to clipboard.");

    // Navigate to Sales department and Paste via empty canvas context menu
    const salesNav = Array.from(rendered.container.querySelectorAll('aside[aria-label="Skill folders"] button')).find((b) => b.textContent?.includes("Sales"));
    await act(async () => { click(salesNav); await flushPromises(); });
    const canvas = rendered.container.querySelector("[data-finder-canvas]");
    await act(async () => { canvas?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })); });
    const pasteBtn = Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) => el.textContent?.startsWith("Paste"));
    await act(async () => { click(pasteBtn); await flushPromises(); });

    expect(patchSpy).toHaveBeenCalledWith("ws:editable", { scope: { allBots: false, departments: ["Engineering", "Sales"], bots: [] } });
    expect(rendered.container.querySelector('[role="status"]')?.textContent).toContain("Copied 1.");

    // Click Undo in status bar
    const undoBtn = Array.from(rendered.container.querySelectorAll("footer button")).find((b) => b.textContent?.includes("Undo"));
    await act(async () => { click(undoBtn); await flushPromises(); });
    expect(patchSpy).toHaveBeenLastCalledWith("ws:editable", { scope: { allBots: false, departments: ["Engineering"], bots: [] } });

    // Navigate back to Engineering, select read-only skill, and verify Backspace does not delete it
    const engNav = Array.from(rendered.container.querySelectorAll('aside[aria-label="Skill folders"] button')).find((b) => b.textContent?.includes("Engineering"));
    await act(async () => { click(engNav); await flushPromises(); });
    const roRow = Array.from(rendered.container.querySelectorAll('[role="button"]')).find((el) => el.textContent?.includes("linked-skill"));
    expect(roRow).toBeTruthy();
    await act(async () => {
      click(roRow);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
      await flushPromises();
    });
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it("switches between Skills and MCPs & Tools tabs and honors initialTab", async () => {
    vi.spyOn(finderApi, "fetchWorkspaceSkills").mockResolvedValue(makeSnapshot([]));
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const { pathname } = new URL(input, "http://x");
      if (pathname === "/api/mcp/servers") {
        return new Response(JSON.stringify({ servers: [] }), { headers: { "content-type": "application/json" } });
      }
      if (pathname.endsWith("/tool-budget")) {
        return new Response(JSON.stringify({ budget: null }), { headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({}), { headers: { "content-type": "application/json" } });
    }));

    const rendered = await renderPage(createElement(SkillsFinderPage, { initialBotId: "b-eng" }));
    cleanup = rendered.unmount;

    const skillsTab = rendered.container.querySelector<HTMLButtonElement>('[data-skills-finder-tab="skills"]')!;
    const mcpTab = rendered.container.querySelector<HTMLButtonElement>('[data-skills-finder-tab="mcp-tools"]')!;
    expect(skillsTab.getAttribute("aria-selected")).toBe("true");
    expect(mcpTab.getAttribute("aria-selected")).toBe("false");

    await act(async () => {
      click(mcpTab);
      await flushPromises();
    });
    expect(mcpTab.getAttribute("aria-selected")).toBe("true");
    expect(rendered.container.querySelector('[data-skills-finder-panel="mcp-tools"]')).not.toBeNull();
    expect(rendered.container.querySelector('[data-mcp-servers]')).not.toBeNull();
    expect(rendered.container.querySelector('[data-mcp-tools-section="global"]')).not.toBeNull();
    expect(rendered.container.querySelector('[data-mcp-tools-section="bot"]')).not.toBeNull();

    await act(async () => {
      click(skillsTab);
      await flushPromises();
    });
    expect(skillsTab.getAttribute("aria-selected")).toBe("true");
    expect(rendered.container.querySelector('[data-skills-finder-panel="mcp-tools"]')).toBeNull();
    await rendered.unmount();
    cleanup = null;

    const direct = await renderPage(createElement(SkillsFinderPage, { initialBotId: "b-sales", initialTab: "mcp-tools" }));
    cleanup = direct.unmount;
    expect(direct.container.querySelector('[data-skills-finder-panel="mcp-tools"]')).not.toBeNull();
    const botSelect = direct.container.querySelector<HTMLSelectElement>('select[aria-label="Select bot"]')!;
    expect(botSelect.value).toBe("b-sales");
  });
});
