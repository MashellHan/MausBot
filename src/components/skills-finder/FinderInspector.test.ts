// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkspaceSkillItem } from "../../../shared/workspace-skills";
import { FinderInspector } from "./FinderInspector";
import * as finderApi from "./finder-api";

function makeSkill(overrides: Partial<WorkspaceSkillItem> = {}): WorkspaceSkillItem {
  return {
    id: "skill-1",
    name: "Deploy Helper",
    description: "Helps deploy",
    origin: "workspace",
    source: "Created here",
    sourceKind: "created",
    enabled: true,
    scope: { allBots: true, departments: [], bots: [] },
    botOff: [],
    editable: true,
    readOnly: false,
    warnings: [],
    files: ["SKILL.md", "notes.txt"],
    importedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type InspectorProps = ComponentProps<typeof FinderInspector>;

function makeProps(overrides: Partial<InspectorProps> = {}): InspectorProps {
  return {
    skill: makeSkill(),
    locationLabel: "All bots",
    selectedFile: "SKILL.md",
    onSelectFile: vi.fn(),
    onToggleEnabled: vi.fn(),
    onSaveFile: vi.fn(async () => {}),
    onCreateFile: vi.fn(async () => {}),
    onDeleteFile: vi.fn(async () => {}),
    onDuplicate: vi.fn(),
    onCopyToWorkspace: vi.fn(),
    onRemove: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

describe("FinderInspector", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("loads file content, guards stale async responses on file switch, and enters startEditing once", async () => {
    const first = makeDeferred<string>();
    const second = makeDeferred<string>();
    const readSpy = vi.spyOn(finderApi, "readSkillFileApi")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const onClearStartEditing = vi.fn();

    const base = makeProps({ startEditing: true, onClearStartEditing });
    await act(async () => root.render(createElement(FinderInspector, base)));
    expect(container.textContent).toContain("Loading");

    // Switch file before first request resolves -> stale response must be ignored
    await act(async () => root.render(createElement(FinderInspector, { ...base, selectedFile: "notes.txt" })));
    await act(async () => {
      second.resolve("fresh notes");
      await second.promise;
    });
    await act(async () => {
      first.resolve("stale content");
      await first.promise;
    });

    expect(readSpy).toHaveBeenNthCalledWith(1, "skill-1", "SKILL.md");
    expect(readSpy).toHaveBeenNthCalledWith(2, "skill-1", "notes.txt");
    expect(onClearStartEditing).toHaveBeenCalledTimes(1);
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="notes.txt"]')!;
    expect(textarea.value).toBe("fresh notes");

    // Error state on failed read
    vi.spyOn(finderApi, "readSkillFileApi").mockRejectedValueOnce(new Error("Read denied"));
    await act(async () => root.render(createElement(FinderInspector, { ...base, selectedFile: "missing.md", startEditing: false })));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Read denied");
  });

  it("enforces editable vs readOnly/computer permissions and footer action callbacks", async () => {
    vi.spyOn(finderApi, "readSkillFileApi").mockResolvedValue("body");
    const onCopyToWorkspace = vi.fn();
    const onDuplicate = vi.fn();
    const onRemove = vi.fn();
    const onReveal = vi.fn();
    const onClose = vi.fn();

    const computerSkill = makeSkill({
      origin: "computer",
      source: "~/.claude/skills",
      sourceKind: "claudeCode",
      editable: false,
      readOnly: true,
      diskPath: "/Users/me/.claude/skills/deploy",
      warnings: ["Unverified script"],
    });

    await act(async () => root.render(createElement(FinderInspector, makeProps({
      skill: computerSkill,
      onCopyToWorkspace,
      onDuplicate,
      onRemove,
      onReveal,
      onClose,
    }))));

    expect(container.textContent).toContain("Unverified script");
    expect(container.querySelector('[role="switch"]')).toBeNull();
    expect(container.querySelector("[data-finder-edit]")).toBeNull();
    expect(container.textContent).not.toContain("New file");
    expect(container.textContent).not.toContain("Remove");

    const addBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((b) => b.textContent?.includes("Add to library"))!;
    act(() => addBtn.click());
    expect(onCopyToWorkspace).toHaveBeenCalledWith(computerSkill);

    const revealBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((b) => b.textContent?.includes("Reveal") || b.textContent?.includes("Finder"))!;
    act(() => revealBtn.click());
    expect(onReveal).toHaveBeenCalledWith("/Users/me/.claude/skills/deploy");

    const dupBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((b) => b.textContent?.includes("Duplicate"))!;
    act(() => dupBtn.click());
    expect(onDuplicate).toHaveBeenCalledWith(computerSkill);

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.click());
    expect(onClose).toHaveBeenCalledTimes(1);

    // Editable workspace skill exposes Remove
    const editableSkill = makeSkill({ editable: true, readOnly: false });
    await act(async () => root.render(createElement(FinderInspector, makeProps({ skill: editableSkill, onRemove }))));
    const removeBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((b) => b.textContent?.includes("Remove"))!;
    act(() => removeBtn.click());
    expect(onRemove).toHaveBeenCalledWith(editableSkill);
  });

  it("supports editing save/cancel, Cmd+S shortcut, new file creation, and error reporting", async () => {
    vi.spyOn(finderApi, "readSkillFileApi").mockResolvedValue("initial text");
    const onSaveFile = vi.fn(async () => {});
    const onCreateFile = vi.fn(async () => {});
    const skill = makeSkill();

    await act(async () => root.render(createElement(FinderInspector, makeProps({ skill, onSaveFile, onCreateFile }))));

    // Edit and cancel restores initial content
    act(() => container.querySelector<HTMLButtonElement>("[data-finder-edit]")!.click());
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="SKILL.md"]')!;
    act(() => setInputValue(textarea, "unsaved draft"));
    const cancelBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((b) => b.textContent === "Cancel")!;
    act(() => cancelBtn.click());
    expect(container.querySelector("pre")?.textContent).toBe("initial text");

    // Edit and save via Cmd+S
    act(() => container.querySelector<HTMLButtonElement>("[data-finder-edit]")!.click());
    const editor = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="SKILL.md"]')!;
    act(() => setInputValue(editor, "saved content"));
    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true }));
    });
    expect(onSaveFile).toHaveBeenCalledWith(skill, "SKILL.md", "saved content");
    expect(container.querySelector("pre")?.textContent).toBe("saved content");

    // Create file strips leading slashes and handles rejection
    const newFileBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((b) => b.textContent?.includes("New file"))!;
    act(() => newFileBtn.click());
    const fileInput = container.querySelector<HTMLInputElement>('input[aria-label="New file"]')!;
    act(() => setInputValue(fileInput, "///refs/guide.md"));
    await act(async () => {
      fileInput.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onCreateFile).toHaveBeenCalledWith(skill, "refs/guide.md");
    expect(container.querySelector('input[aria-label="New file"]')).toBeNull();

    // Failed save surfaces error alert and stays in editing mode
    onSaveFile.mockRejectedValueOnce(new Error("Disk full"));
    act(() => container.querySelector<HTMLButtonElement>("[data-finder-edit]")!.click());
    await act(async () => container.querySelector<HTMLButtonElement>("[data-finder-save]")!.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Disk full");
  });

  it("evaluates botContextId toggle state and clamps/persists resized width in localStorage", async () => {
    vi.spyOn(finderApi, "readSkillFileApi").mockResolvedValue("content");
    localStorage.setItem("omb-skills-finder-inspector-w", "420");
    const onToggleEnabled = vi.fn();
    const skill = makeSkill({ enabled: true, botOff: ["bot-2"] });

    await act(async () => root.render(createElement(FinderInspector, makeProps({
      skill,
      botContextId: "bot-2",
      onToggleEnabled,
    }))));

    const aside = container.querySelector<HTMLElement>('[data-finder-inspector="skill-1"]')!;
    expect(aside.style.width).toBe("420px");

    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    act(() => toggle.click());
    expect(onToggleEnabled).toHaveBeenCalledWith(skill);

    // Drag resize separator left by 300px -> clamped to MAX_WIDTH (640) and saved
    const sep = container.querySelector<HTMLDivElement>('[role="separator"]')!;
    act(() => {
      const down = new Event("pointerdown", { bubbles: true, cancelable: true });
      Object.defineProperty(down, "clientX", { value: 500 });
      sep.dispatchEvent(down);
    });
    act(() => {
      const move = new Event("pointermove", { bubbles: true });
      Object.defineProperty(move, "clientX", { value: 200 });
      window.dispatchEvent(move);
      window.dispatchEvent(new Event("pointerup", { bubbles: true }));
    });
    expect(aside.style.width).toBe("640px");
    expect(localStorage.getItem("omb-skills-finder-inspector-w")).toBe("640");
  });
});
