// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { Message } from "@/state/store";
import { ExportTranscriptMenu } from "./ExportTranscriptMenu";

const { copyTranscriptToClipboardMock, downloadMarkdownTranscriptMock, downloadJsonTranscriptMock } = vi.hoisted(() => ({
  copyTranscriptToClipboardMock: vi.fn<(content: string | Promise<string>) => Promise<boolean>>(),
  downloadMarkdownTranscriptMock: vi.fn<(filename: string, content: string) => void>(),
  downloadJsonTranscriptMock: vi.fn<(filename: string, content: string) => void>(),
}));

vi.mock("@/lib/export-transcript", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/export-transcript")>();
  return {
    ...actual,
    copyTranscriptToClipboard: copyTranscriptToClipboardMock,
    downloadMarkdownTranscript: downloadMarkdownTranscriptMock,
    downloadJsonTranscript: downloadJsonTranscriptMock,
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-1",
    role: "user",
    kind: "text",
    text: "Hello world",
    at: new Date("2026-04-12T10:00:00Z").getTime(),
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;

async function renderMenu(props: {
  title?: string;
  messages?: readonly Message[];
  botName?: string;
  isGroup?: boolean;
} = {}) {
  await act(async () => {
    root.render(
      createElement(ExportTranscriptMenu, {
        title: props.title ?? "Project Kickoff!",
        messages: props.messages ?? [makeMessage()],
        botName: props.botName ?? "Maus",
        isGroup: props.isGroup,
      }),
    );
  });
}

function getTrigger(): HTMLButtonElement {
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
  if (!trigger) throw new Error("Export trigger button not found");
  return trigger;
}

async function clickTrigger() {
  await act(async () => {
    getTrigger().click();
  });
}

beforeEach(() => {
  setLocale("en");
  copyTranscriptToClipboardMock.mockReset();
  copyTranscriptToClipboardMock.mockResolvedValue(true);
  downloadMarkdownTranscriptMock.mockReset();
  downloadJsonTranscriptMock.mockReset();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => {
    root.unmount();
  });
  host.remove();
  document.body.innerHTML = "";
});

describe("ExportTranscriptMenu", () => {
  it("toggles aria-expanded on trigger click and closes on outside pointerdown or Escape", async () => {
    await renderMenu();

    const trigger = getTrigger();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[role="menu"]')).toBeNull();

    await clickTrigger();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector('[role="menu"]')).not.toBeNull();

    // Pointerdown inside the menu should keep it open.
    const menu = host.querySelector<HTMLElement>('[role="menu"]')!;
    await act(async () => {
      menu.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    // Outside pointerdown should close the menu.
    const outside = document.createElement("div");
    document.body.appendChild(outside);
    await act(async () => {
      outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[role="menu"]')).toBeNull();

    // Re-open and close via Escape key.
    await clickTrigger();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[role="menu"]')).toBeNull();
  });

  it("shows empty state and omits copy/download menuitems when messages is empty", async () => {
    await renderMenu({ messages: [] });
    await clickTrigger();

    const menu = host.querySelector('[role="menu"]');
    expect(menu?.textContent).toContain("No messages to export yet.");
    expect(host.querySelectorAll('[role="menuitem"]')).toHaveLength(0);
  });

  it("shows copiedToClipboard on copy success, resets after 2000ms, and clears timeout on unmount", async () => {
    vi.useFakeTimers();
    copyTranscriptToClipboardMock.mockResolvedValue(true);

    await renderMenu();
    await clickTrigger();

    const [copyItem] = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    expect(copyItem?.textContent).toContain("Copy as Markdown");

    await act(async () => {
      copyItem.click();
    });

    expect(copyTranscriptToClipboardMock).toHaveBeenCalledTimes(1);
    expect(copyTranscriptToClipboardMock.mock.calls[0]?.[0]).toContain("# Thread with Project Kickoff!");
    expect(copyItem.textContent).toContain("Copied to clipboard!");
    expect(host.querySelector('[role="status"]')).toBeNull();

    // Advance 1999ms: still showing copied feedback.
    await act(async () => {
      vi.advanceTimersByTime(1_999);
    });
    expect(copyItem.textContent).toContain("Copied to clipboard!");

    // Advance the remaining 1ms to hit 2000ms: resets to default copy label.
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(copyItem.textContent).toContain("Copy as Markdown");

    // Trigger copy again, then unmount before 2000ms elapses to verify clearTimeout cleanup.
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
    await act(async () => {
      copyItem.click();
    });
    expect(copyItem.textContent).toContain("Copied to clipboard!");

    await act(async () => {
      root.unmount();
    });
    expect(clearTimeoutSpy).toHaveBeenCalled();

    // Advancing timers after unmount must not throw or warn.
    expect(() => {
      vi.advanceTimersByTime(2_500);
    }).not.toThrow();
    clearTimeoutSpy.mockRestore();
  });

  it("shows role=status clipboardUnavailable notice when copyTranscriptToClipboard returns false", async () => {
    copyTranscriptToClipboardMock.mockResolvedValue(false);

    await renderMenu();
    await clickTrigger();

    const [copyItem] = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    await act(async () => {
      copyItem.click();
    });

    const status = host.querySelector('[role="status"]');
    expect(status?.textContent).toContain("Clipboard unavailable. Download the Markdown file instead.");
    expect(copyItem.textContent).toContain("Copy as Markdown");
  });

  it("downloads transcript with slugified filename and closes the menu", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-12T12:00:00Z"));

    await renderMenu({
      title: "  Q2 Roadmap: Sync & Review!  ",
      messages: [makeMessage({ text: "Shipped export tests" })],
    });
    await clickTrigger();

    const items = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const downloadItem = items[1];
    expect(downloadItem?.textContent).toContain("Download as .md");

    await act(async () => {
      downloadItem.click();
    });

    expect(downloadMarkdownTranscriptMock).toHaveBeenCalledTimes(1);
    const [filename, markdown] = downloadMarkdownTranscriptMock.mock.calls[0] ?? [];
    expect(filename).toBe("q2-roadmap-sync-review-transcript-2026-04-12.md");
    expect(markdown).toContain("Shipped export tests");

    // Menu closes automatically after download.
    expect(getTrigger().getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[role="menu"]')).toBeNull();
  });

  it("downloads JSON transcript with .json filename and closes the menu", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-12T12:00:00Z"));

    await renderMenu({
      title: "Q2 Roadmap",
      messages: [makeMessage({ text: "JSON export check" })],
    });
    await clickTrigger();

    const items = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const jsonItem = items[2];
    expect(jsonItem?.textContent).toContain("Download as .json");

    await act(async () => {
      jsonItem.click();
    });

    expect(downloadJsonTranscriptMock).toHaveBeenCalledTimes(1);
    const [filename, content] = downloadJsonTranscriptMock.mock.calls[0] ?? [];
    expect(filename).toBe("q2-roadmap-transcript-2026-04-12.json");
    expect(JSON.parse(content)).toMatchObject({ version: 1, title: "Q2 Roadmap" });
    expect(getTrigger().getAttribute("aria-expanded")).toBe("false");
  });
});
