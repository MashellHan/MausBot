// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SkillFileTree } from "./SkillFileTree";

let host: HTMLDivElement;
let root: Root;

function renderTree(props: {
  files: readonly string[];
  selectedFile?: string | null;
  editable?: boolean;
  onSelectFile?: (path: string) => void;
  onDeleteFile?: (path: string) => void;
  compact?: boolean;
}) {
  const onSelectFile = props.onSelectFile ?? vi.fn();
  flushSync(() => {
    root.render(
      createElement(SkillFileTree, {
        files: props.files,
        selectedFile: props.selectedFile ?? null,
        editable: props.editable,
        onSelectFile,
        onDeleteFile: props.onDeleteFile,
        compact: props.compact,
      }),
    );
  });
  return { onSelectFile };
}

function click(el: Element | null) {
  if (!el) throw new Error("Expected element to click");
  flushSync(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("SkillFileTree", () => {
  it("renders empty state cleanly without any file or folder buttons", () => {
    renderTree({ files: [] });
    expect(host.querySelectorAll("button")).toHaveLength(0);
    expect(host.firstElementChild?.children).toHaveLength(0);
  });

  it("orders SKILL.md first, then sorted folders, then sorted files with code/text icon differentiation", () => {
    renderTree({
      files: [
        "zeta.txt",
        "scripts/run.ts",
        "assets/guide.md",
        "alpha.json",
        "SKILL.md",
      ],
    });

    const buttons = [...host.querySelectorAll("button")];
    const labels = buttons.map((btn) => btn.textContent?.trim());
    expect(labels).toEqual([
      "SKILL.md",
      "assets",
      "guide.md",
      "scripts",
      "run.ts",
      "alpha.json",
      "zeta.txt",
    ]);

    const codeFileIcon = host.querySelector('[data-finder-tree-file="alpha.json"] svg');
    const textFileIcon = host.querySelector('[data-finder-tree-file="zeta.txt"] svg');
    const folderIcon = buttons.find((b) => b.textContent?.trim() === "scripts")?.querySelectorAll("svg")[1];

    expect(codeFileIcon?.classList.contains("text-accent-text")).toBe(true);
    expect(textFileIcon?.classList.contains("text-ink-secondary")).toBe(true);
    expect(folderIcon?.classList.contains("lucide-folder-open")).toBe(true);
  });

  it("toggles directory expansion and updates aria-expanded and nested children", () => {
    renderTree({
      files: ["SKILL.md", "scripts/build.sh", "scripts/nested/helper.py"],
    });

    const scriptsBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "scripts",
    )!;
    expect(scriptsBtn.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector('[data-finder-tree-file="scripts/build.sh"]')).not.toBeNull();
    expect(host.querySelector('[data-finder-tree-file="scripts/nested/helper.py"]')).not.toBeNull();

    // Collapse directory
    click(scriptsBtn);
    expect(scriptsBtn.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-finder-tree-file="scripts/build.sh"]')).toBeNull();
    expect(host.querySelector('[data-finder-tree-file="scripts/nested/helper.py"]')).toBeNull();
    expect(scriptsBtn.querySelectorAll("svg")[1]?.classList.contains("lucide-folder")).toBe(true);

    // Re-expand directory
    click(scriptsBtn);
    expect(scriptsBtn.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector('[data-finder-tree-file="scripts/build.sh"]')).not.toBeNull();
  });

  it("highlights the selected file and calls onSelectFile when clicked", () => {
    const onSelectFile = vi.fn();
    renderTree({
      files: ["SKILL.md", "scripts/run.ts"],
      selectedFile: "scripts/run.ts",
      onSelectFile,
    });

    const skillBtn = host.querySelector('[data-finder-tree-file="SKILL.md"]')!;
    const scriptBtn = host.querySelector('[data-finder-tree-file="scripts/run.ts"]')!;

    expect(scriptBtn.className).toContain("bg-accent/18");
    expect(skillBtn.className).not.toContain("bg-accent/18");

    click(skillBtn);
    expect(onSelectFile).toHaveBeenCalledExactlyOnceWith("SKILL.md");
  });

  it("shows delete buttons only in editable mode for non-SKILL.md files and invokes onDeleteFile without triggering selection", () => {
    const onSelectFile = vi.fn();
    const onDeleteFile = vi.fn();

    // Non-editable mode hides delete buttons even if onDeleteFile is provided
    renderTree({
      files: ["SKILL.md", "scripts/run.ts"],
      editable: false,
      onSelectFile,
      onDeleteFile,
    });
    expect(host.querySelector('button[aria-label="Delete scripts/run.ts"]')).toBeNull();

    // Editable mode shows delete button for scripts/run.ts, never for SKILL.md
    renderTree({
      files: ["SKILL.md", "scripts/run.ts"],
      editable: true,
      onSelectFile,
      onDeleteFile,
    });
    expect(host.querySelector('button[aria-label="Delete SKILL.md"]')).toBeNull();
    const deleteBtn = host.querySelector('button[aria-label="Delete scripts/run.ts"]');
    expect(deleteBtn).not.toBeNull();

    click(deleteBtn);
    expect(onDeleteFile).toHaveBeenCalledExactlyOnceWith("scripts/run.ts");
    expect(onSelectFile).not.toHaveBeenCalled();
  });
});
