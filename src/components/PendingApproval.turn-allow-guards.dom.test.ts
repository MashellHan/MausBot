// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Message } from "@/state/store";
const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), ownerOrAdmin: true }));
vi.mock("@/state/store-select", async (original) => ({ ...await original<typeof import("@/state/store-select")>(), useStoreDispatch: () => fixture.dispatch }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.ownerOrAdmin }));
import { pendingApprovals, PendingApprovalActions } from "./PendingApproval";
const bot = { id: "bot-1", name: "Scout" } as Bot;
const makeMessage = (card: Partial<NonNullable<Message["card"]>> = {}): Message => ({
  id: "approval-edge-1", at: 1, role: "bot", kind: "options",
  card: { title: "Approval needed", subtitle: "Read README.md", options: ["Allow", "Deny"], tool: "Read", requestId: "req-edge-1", allowTurn: true, ...card },
});
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.dispatch.mockReset();
  fixture.ownerOrAdmin = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
describe("PendingApproval turn-allow guards", () => {
  it("dispatches primary Allow without allowTurn", async () => {
    const pending = pendingApprovals([makeMessage()])[0]!;
    await act(async () => root.render(createElement(PendingApprovalActions, { pending, bot, threadId: "t1", onCancelTurn: () => {} })));
    const allowBtn = [...container.querySelectorAll("button")].find((btn) => btn.textContent === "Allow once")!;
    await act(async () => allowBtn.click());
    expect(fixture.dispatch.mock.calls[0]?.[0]).toMatchObject({ type: "decideRequest", behavior: "allow", allowTurn: undefined });
  });
  it("hides Allow for this request on durable requests and non-owner app grants", async () => {
    const skillPending = pendingApprovals([makeMessage({ skillRequest: { action: "enable", name: "demo", description: "d", stagedId: "s1", sha256: "abc" } as never })])[0]!;
    await act(async () => root.render(createElement(PendingApprovalActions, { pending: skillPending, bot, threadId: "t1", onCancelTurn: () => {} })));
    expect([...container.querySelectorAll("button")].find((btn) => btn.textContent === "Allow for this request")).toBeUndefined();
    fixture.ownerOrAdmin = false;
    const appPending = pendingApprovals([makeMessage({
      allowKey: "app-tool:GOOGLEDRIVE_DOWNLOAD_FILE",
      outboundRequest: { tool: "GOOGLEDRIVE_DOWNLOAD_FILE", app: "Google Drive", calls: [{ app: "Google Drive", label: "Download" }] },
    })])[0]!;
    await act(async () => root.render(createElement(PendingApprovalActions, { pending: appPending, bot, threadId: "t1", onCancelTurn: () => {} })));
    expect([...container.querySelectorAll("button")].find((btn) => btn.textContent === "Allow for this request")).toBeUndefined();
  });
});
