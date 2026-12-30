// @vitest-environment happy-dom
import { createElement, createRef, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ComposerSlashCommand } from "@/lib/composer-commands";
import { setLocale, t } from "@/lib/i18n";
import type { MenuMotion } from "./MenuMotion";
import { SlashCommandMenu } from "./SlashCommandMenu";

function makeMotion(overrides: Partial<MenuMotion> = {}): MenuMotion {
  return {
    shown: true,
    closing: false,
    className: "animate-menu-in",
    exitProps: {},
    ...overrides,
  };
}

describe("SlashCommandMenu", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    setLocale("en");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
  });

  function renderMenu(props: ComponentProps<typeof SlashCommandMenu>) {
    flushSync(() => {
      root.render(createElement(SlashCommandMenu, props));
    });
  }

  it("returns null when motion.shown is false", () => {
    const listRef = createRef<HTMLDivElement>();
    renderMenu({
      listRef,
      motion: makeMotion({ shown: false }),
      commands: [{ kind: "command", id: "goal", label: "/goal", description: "Start a goal" }],
      highlight: 0,
      onPick: vi.fn(),
      onHighlight: vi.fn(),
    });

    expect(host.innerHTML).toBe("");
    expect(listRef.current).toBeNull();
  });

  it("renders single-section header, binds listRef, and forwards motion className & exitProps", () => {
    const listRef = createRef<HTMLDivElement>();
    const commands: ComposerSlashCommand[] = [
      { kind: "command", id: "goal", label: "/goal", description: "Start a goal" },
      { kind: "command", id: "btw", label: "/btw", description: "Side question" },
      { kind: "command", id: "chat", label: "/chat", description: "Chat freely" },
      { kind: "command", id: "schedule", label: "/schedule", description: "Run on a schedule" },
    ];

    renderMenu({
      listRef,
      motion: makeMotion({ className: "custom-enter", exitProps: { "aria-hidden": true } }),
      commands,
      highlight: 1,
      onPick: vi.fn(),
      onHighlight: vi.fn(),
    });

    const listbox = host.querySelector<HTMLDivElement>('[role="listbox"]');
    expect(listbox).not.toBeNull();
    expect(listRef.current).toBe(listbox);
    expect(listbox?.getAttribute("aria-label")).toBe(t("composer.commands.aria"));
    expect(listbox?.getAttribute("aria-hidden")).toBe("true");
    expect(listbox?.className).toContain("custom-enter");
    expect(listbox?.className).not.toContain("py-1");

    // Single-section header uses presentation div and no data-command-section markers
    const headers = listbox?.querySelectorAll('[role="presentation"]') ?? [];
    expect(headers).toHaveLength(1);
    expect(headers[0]?.textContent).toBe(t("composer.commands.title"));
    expect(listbox?.querySelectorAll("[data-command-section]")).toHaveLength(0);

    const options = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options).toHaveLength(4);
    expect(options.map((opt) => opt.dataset.commandIndex)).toEqual(["0", "1", "2", "3"]);
    expect(options.map((opt) => opt.getAttribute("aria-selected"))).toEqual([
      "false",
      "true",
      "false",
      "false",
    ]);
    expect(options[1]?.className).toContain("bg-raised-hover");
    expect(options[0]?.className).not.toContain("bg-raised-hover");
  });

  it("falls back to built-in command title when single-section list is empty", () => {
    renderMenu({
      listRef: createRef<HTMLDivElement>(),
      motion: makeMotion(),
      commands: [],
      highlight: 0,
      onPick: vi.fn(),
      onHighlight: vi.fn(),
    });

    const header = host.querySelector('[role="presentation"]');
    expect(header?.textContent).toBe(t("composer.commands.title"));
    expect(host.querySelectorAll('[role="option"]')).toHaveLength(0);
  });

  it("uses skills title for a skill-only list and renders skill badge without session hint", () => {
    const commands: ComposerSlashCommand[] = [
      { kind: "skill", id: "code-review", label: "/code-review", description: "Audit diff" },
    ];

    renderMenu({
      listRef: createRef<HTMLDivElement>(),
      motion: makeMotion(),
      commands,
      highlight: 0,
      onPick: vi.fn(),
      onHighlight: vi.fn(),
    });

    expect(host.querySelector('[role="presentation"]')?.textContent).toBe(t("composer.commands.skills"));
    const option = host.querySelector<HTMLButtonElement>('[role="option"]');
    expect(option?.textContent).toContain("/code-review");
    expect(option?.textContent).toContain(t("composer.command.skillTag"));
    expect(option?.textContent).toContain("Audit diff");
    expect(option?.querySelector('[dir="auto"]')?.textContent).toBe("Audit diff");
  });

  it("uses trimmed sessionLabel for session-only lists and falls back to default AI title when blank", () => {
    const sessionOnly: ComposerSlashCommand[] = [
      {
        kind: "session",
        id: "plan",
        label: "/plan",
        description: "Draft a plan",
        hint: "<topic>",
      },
    ];

    renderMenu({
      listRef: createRef<HTMLDivElement>(),
      motion: makeMotion(),
      commands: sessionOnly,
      highlight: 0,
      sessionLabel: "  Claude Code  ",
      onPick: vi.fn(),
      onHighlight: vi.fn(),
    });

    expect(host.querySelector('[role="presentation"]')?.textContent).toBe("Claude Code");
    const option = host.querySelector<HTMLButtonElement>('[role="option"]');
    const iconBox = option?.firstElementChild;
    expect(iconBox?.className).toContain("text-ink-secondary");
    const labelEl = option?.querySelector("span.text-\\[14px\\]");
    expect(labelEl?.className).toContain("text-ink");
    expect(labelEl?.className).toContain("max-w-[65%]");
    expect(option?.textContent).toContain("<topic>");
    expect(option?.textContent).not.toContain(t("composer.command.skillTag"));

    // Whitespace-only sessionLabel falls back to composer.commands.ai
    renderMenu({
      listRef: createRef<HTMLDivElement>(),
      motion: makeMotion(),
      commands: [{ kind: "session", id: "compact", label: "/compact", description: "" }],
      highlight: 0,
      sessionLabel: "   ",
      onPick: vi.fn(),
      onHighlight: vi.fn(),
    });

    expect(host.querySelector('[role="presentation"]')?.textContent).toBe(t("composer.commands.ai"));
    const compactOpt = host.querySelector<HTMLButtonElement>('[role="option"]');
    const compactLabel = compactOpt?.querySelector("span.text-\\[14px\\]");
    expect(compactLabel?.className).not.toContain("max-w-[65%]");
    // Empty description is omitted from DOM
    expect(compactOpt?.querySelectorAll('[dir="auto"]')).toHaveLength(0);
  });

  it("renders multi-section headers and dividers between distinct contiguous command kinds", () => {
    const commands: ComposerSlashCommand[] = [
      { kind: "command", id: "goal", label: "/goal", description: "Start a goal" },
      { kind: "command", id: "compact", label: "/compact", description: "Summarize thread" },
      { kind: "skill", id: "research", label: "/research", description: "Deep lookup" },
      { kind: "session", id: "review", label: "/review", description: "Run review", hint: "[branch]" },
    ];

    renderMenu({
      listRef: createRef<HTMLDivElement>(),
      motion: makeMotion(),
      commands,
      highlight: 2,
      sessionLabel: "Antigravity",
      onPick: vi.fn(),
      onHighlight: vi.fn(),
    });

    const listbox = host.querySelector<HTMLDivElement>('[role="listbox"]');
    expect(listbox?.className).toContain("py-1");

    const sections = Array.from(host.querySelectorAll<HTMLDivElement>("[data-command-section]"));
    expect(sections.map((el) => el.dataset.commandSection)).toEqual(["command", "skill", "session"]);
    expect(sections.map((el) => el.textContent)).toEqual([
      t("composer.commands.title"),
      t("composer.commands.skills"),
      "Antigravity",
    ]);

    // Exactly two dividers: before "skill" and before "session", never before index 0
    const dividers = host.querySelectorAll('[role="presentation"].h-px');
    expect(dividers).toHaveLength(2);
  });

  it("prevents default on mousedown, invokes onPick on click, and invokes onHighlight on mouseenter", () => {
    const onPick = vi.fn();
    const onHighlight = vi.fn();
    const commands: ComposerSlashCommand[] = [
      { kind: "command", id: "goal", label: "/goal", description: "Start a goal" },
      { kind: "session", id: "plan", label: "/plan", description: "Draft a plan" },
    ];

    renderMenu({
      listRef: createRef<HTMLDivElement>(),
      motion: makeMotion(),
      commands,
      highlight: 0,
      onPick,
      onHighlight,
    });

    const options = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    options[1]!.dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);

    options[1]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    expect(onHighlight).toHaveBeenCalledWith(1);

    options[1]!.click();
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(commands[1]);
  });
});
