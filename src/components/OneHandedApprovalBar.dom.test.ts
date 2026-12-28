// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { Bot, Message } from "@/state/store";
import type { Pending } from "./PendingApproval";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  dispatched: [] as unknown[],
  ownerOrAdmin: true as boolean | null,
  remotePwa: true,
}));

vi.mock("@/state/store-select", () => ({
  useStoreDispatch: () => (action: unknown) => fixture.dispatched.push(action),
}));
vi.mock("@/lib/use-owner-or-admin", () => ({
  useOwnerOrAdmin: () => fixture.ownerOrAdmin,
}));
vi.mock("@/lib/pwa-transport", () => ({
  isRemotePwaMode: () => fixture.remotePwa,
}));

const { OneHandedApprovalBar, isOneHandedApprovalEligible } = await import("./OneHandedApprovalBar");

const makePending = (over: Partial<Pending> = {}, cardOver: Record<string, unknown> = {}): Pending => {
  const card = {
    requestId: "req-1",
    tool: "Bash",
    title: "Run command",
    detail: "git status",
    options: ["Allow", "Deny"],
    ...cardOver,
  } as unknown as Message["card"];
  return {
    message: { id: "msg-1", role: "bot", kind: "options", at: 1, card },
    requestId: "req-1",
    tool: "Bash",
    detail: "git status",
    ...over,
  };
};

const bot: Bot = {
  id: "bot-1",
  name: "MausBot",
  threadId: "t-1",
  title: "",
  description: "",
  color: "green",
  notifications: true,
  unread: false,
  modelSelection: { instanceId: "codex", model: "gpt-6.2-sol" },
  messages: [],
  tasks: [{ threadId: "t-1", title: "Main", createdAt: 1 }],
};

describe("OneHandedApprovalBar", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    setLocale("en");
    fixture.dispatched = [];
    fixture.ownerOrAdmin = true;
    fixture.remotePwa = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    setLocale("en");
  });

  it("allows standard tool approvals and excludes computerAsk, skillBatch, and durable multi-field cards", () => {
    expect(isOneHandedApprovalEligible(makePending())).toBe(true);
    expect(isOneHandedApprovalEligible(makePending({}, { computerAsk: { place: "local", reason: "run app" } }))).toBe(false);
    expect(isOneHandedApprovalEligible(makePending({}, { skillBatch: { items: [] } }))).toBe(false);
    expect(isOneHandedApprovalEligible(makePending({}, { skillRequest: { action: "create" } }))).toBe(false);
    expect(isOneHandedApprovalEligible(makePending({}, { profileRequest: { fields: [] } }))).toBe(false);
    expect(isOneHandedApprovalEligible(makePending({}, { mcpRequest: { name: "github" } }))).toBe(false);
  });

  it("renders thumb-sized Deny and Allow once actions and dispatches decideRequest while suppressing permanent grants in remote PWA", () => {
    const onJumpToCard = vi.fn();
    const pending = makePending({
      allowKey: "Bash",
      allowSession: true,
      allowTurn: true,
      commandAllowlist: { command: "pnpm test", cwd: "/repo", providerInstanceId: "codex" },
    });

    act(() => {
      root.render(createElement(OneHandedApprovalBar, {
        pending,
        count: 2,
        threadId: "t-1",
        bot,
        onJumpToCard,
      }));
    });

    const denyBtn = host.querySelector<HTMLButtonElement>('[data-one-handed-approval-action="deny"]')!;
    const allowBtn = host.querySelector<HTMLButtonElement>('[data-one-handed-approval-action="allow"]')!;
    expect(denyBtn.className).toContain("min-h-11");
    expect(allowBtn.className).toContain("min-h-11");
    expect(host.textContent).toContain("1/2");

    // Expand details: in remotePwa mode permanent alwaysAllow is suppressed, while allowSession & allowTurn are available.
    const detailsBtn = host.querySelector<HTMLButtonElement>("[data-one-handed-approval-details]")!;
    act(() => { detailsBtn.click(); });
    expect(detailsBtn.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector('[data-one-handed-approval-action="always"]')).toBeNull();
    expect(host.querySelector('[data-one-handed-approval-action="allow-session"]')).not.toBeNull();
    expect(host.querySelector('[data-one-handed-approval-action="allow-turn"]')).not.toBeNull();

    act(() => {
      host.querySelector<HTMLButtonElement>("[data-one-handed-approval-jump]")!.click();
    });
    expect(onJumpToCard).toHaveBeenCalledTimes(1);

    act(() => { allowBtn.click(); });
    expect(fixture.dispatched).toEqual([{
      type: "decideRequest",
      threadId: "t-1",
      requestId: "req-1",
      behavior: "allow",
      message: undefined,
      alwaysAllow: undefined,
      always: undefined,
      rememberCommand: undefined,
      allowTurn: undefined,
    }]);
  });

  it("keeps alwaysAllow and allowSession mutually exclusive on non-remote-PWA viewports", () => {
    fixture.remotePwa = false;
    fixture.ownerOrAdmin = true;
    const pending = makePending({
      allowKey: undefined,
      allowSession: true,
      allowTurn: true,
      commandAllowlist: { command: "pnpm test", cwd: "/repo", providerInstanceId: "codex" },
    });

    act(() => {
      root.render(createElement(OneHandedApprovalBar, {
        pending,
        count: 1,
        threadId: "t-1",
        bot,
      }));
    });

    act(() => {
      host.querySelector<HTMLButtonElement>("[data-one-handed-approval-details]")!.click();
    });
    expect(host.querySelector('[data-one-handed-approval-action="always"]')).not.toBeNull();
    expect(host.querySelector('[data-one-handed-approval-action="allow-session"]')).toBeNull();
    expect(host.querySelector('[data-one-handed-approval-action="allow-turn"]')).not.toBeNull();
  });

  it("dispatches deny with the standard user denial message", () => {
    act(() => {
      root.render(createElement(OneHandedApprovalBar, {
        pending: makePending(),
        count: 1,
        threadId: "t-1",
        bot,
      }));
    });

    act(() => {
      host.querySelector<HTMLButtonElement>('[data-one-handed-approval-action="deny"]')!.click();
    });
    expect(fixture.dispatched).toEqual([{
      type: "decideRequest",
      threadId: "t-1",
      requestId: "req-1",
      behavior: "deny",
      message: "Denied by the user.",
      alwaysAllow: undefined,
      always: undefined,
      rememberCommand: undefined,
      allowTurn: undefined,
    }]);
  });
});
