// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { Message } from "@/state/store";
import { activeWaitingTarget, WaitingJumpBar } from "./WaitingJumpBar";

const approval: Message = {
  id: "msg-approval",
  at: 100,
  role: "bot",
  kind: "options",
  card: { title: "Allow command", subtitle: "rm -rf build", options: ["Allow"], requestId: "req-1", tool: "Bash" },
};
const question: Message = {
  id: "msg-question",
  at: 110,
  role: "bot",
  kind: "options",
  card: { title: "Which branch?", subtitle: "", options: ["main"], requestId: "req-2" },
};

describe("activeWaitingTarget", () => {
  it("returns null when no turn is running (resting leftover cards)", () => {
    expect(activeWaitingTarget([approval], { busy: false })).toBeNull();
    expect(activeWaitingTarget([question], { busy: false })).toBeNull();
  });

  it("finds the open approval or unanswered question during a running turn", () => {
    expect(activeWaitingTarget([approval], { busy: true })).toEqual({
      messageId: "msg-approval",
      label: "rm -rf build",
      kind: "approval",
    });
    expect(activeWaitingTarget([question], { busy: true })).toEqual({
      messageId: "msg-question",
      label: "Which branch?",
      kind: "question",
    });
  });

  it("skips a question the person has already written past", () => {
    const reply: Message = { id: "u1", at: 120, role: "user", kind: "text", text: "Use main" };
    expect(activeWaitingTarget([question, reply], { busy: true })).toBeNull();
    expect(activeWaitingTarget([approval, question, reply], { busy: true })?.messageId).toBe("msg-approval");
  });
});

describe("WaitingJumpBar", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setLocale("en");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("renders a jump button when the waiting card is not drawn and invokes onJump on click", async () => {
    const onJump = vi.fn();
    const scrollRef = createRef<HTMLDivElement>();
    const transcriptRef = createRef<HTMLDivElement>();
    await act(async () => {
      root.render(createElement(WaitingJumpBar, {
        target: { messageId: "msg-approval", label: "rm -rf build", kind: "approval" },
        drawn: false,
        scrollRef,
        transcriptRef,
        onJump,
      }));
    });
    const button = host.querySelector<HTMLButtonElement>("[data-waiting-jump]");
    expect(button).not.toBeNull();
    expect(button?.textContent).toContain("Jump to: rm -rf build");
    await act(async () => button!.click());
    expect(onJump).toHaveBeenCalledOnce();
  });

  it("renders a fallback jump button when blocked waiting on an unloaded older page", async () => {
    const onJump = vi.fn();
    const scrollRef = createRef<HTMLDivElement>();
    const transcriptRef = createRef<HTMLDivElement>();
    await act(async () => {
      root.render(createElement(WaitingJumpBar, {
        target: null,
        fallbackWaiting: true,
        drawn: false,
        scrollRef,
        transcriptRef,
        onJump,
      }));
    });
    const button = host.querySelector<HTMLButtonElement>("[data-waiting-jump]");
    expect(button?.textContent).toContain("Jump to request");
    await act(async () => button!.click());
    expect(onJump).toHaveBeenCalledOnce();
  });

  it("renders nothing when there is no active waiting target", async () => {
    const scrollRef = createRef<HTMLDivElement>();
    const transcriptRef = createRef<HTMLDivElement>();
    await act(async () => {
      root.render(createElement(WaitingJumpBar, {
        target: null,
        fallbackWaiting: false,
        drawn: false,
        scrollRef,
        transcriptRef,
        onJump: vi.fn(),
      }));
    });
    expect(host.querySelector("[data-waiting-jump]")).toBeNull();
  });
});
