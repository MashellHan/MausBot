import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentCommand } from "./agent-tab.ts";
import type { NativeRef } from "./agent-index.ts";
import type { CdpSession } from "./cdp/connection.ts";
import { DriverError, UnconfirmedInput } from "./cdp/errors.ts";
import type { FrameTree, FrameTreeNode } from "./cdp/frames.ts";
import type { Point } from "./cdp/input.ts";
import type { PointerGuard } from "./cdp/target-point.ts";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  attach: vi.fn(),
  activeTab: vi.fn(),
  axNodes: vi.fn(),
  frameOwners: vi.fn(),
  frameTargets: vi.fn(),
  attachEmbedded: vi.fn(),
  prepareEmbedded: vi.fn(),
  callInWorld: vi.fn(),
  callOnNode: vi.fn(),
  resolveSelector: vi.fn(),
  targetPoint: vi.fn(),
  checkPress: vi.fn(),
  hoverDelivered: vi.fn(),
  needsToggle: vi.fn(),
  confirmToggle: vi.fn(),
  untilDialog: vi.fn(),
  withPressGuard: vi.fn(),
  textEntry: vi.fn(),
  replaceSelection: vi.fn(),
  mouseMove: vi.fn(),
  mouseClickHere: vi.fn(),
  mouseReleaseAll: vi.fn(),
  navMark: vi.fn(),
  navFollow: vi.fn(),
}));

vi.mock("./agent-tab.ts", () => ({
  connect: mocks.connect,
  attach: mocks.attach,
  activeTab: mocks.activeTab,
}));

vi.mock("./agent-frames.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent-frames.ts")>();
  return {
    ...actual,
    axNodes: mocks.axNodes,
    frameOwners: mocks.frameOwners,
    frameTargets: mocks.frameTargets,
    attachEmbedded: mocks.attachEmbedded,
    prepareEmbedded: mocks.prepareEmbedded,
  };
});

vi.mock("./cdp/evaluate.ts", () => ({
  callInWorld: mocks.callInWorld,
  callOnNode: mocks.callOnNode,
}));

vi.mock("./cdp/selectors.ts", () => ({
  resolveSelector: mocks.resolveSelector,
}));

vi.mock("./cdp/target-point.ts", () => ({
  targetPoint: mocks.targetPoint,
  checkPress: mocks.checkPress,
  hoverDelivered: mocks.hoverDelivered,
}));

vi.mock("./cdp/actions.ts", () => ({
  needsToggle: mocks.needsToggle,
  confirmToggle: mocks.confirmToggle,
  untilDialog: mocks.untilDialog,
  withPressGuard: mocks.withPressGuard,
}));

vi.mock("./cdp/field-edit.ts", () => ({
  textEntry: mocks.textEntry,
  replaceSelection: mocks.replaceSelection,
}));

vi.mock("./cdp/input.ts", () => ({
  Mouse: class MockMouse {
    move = mocks.mouseMove;
    clickHere = mocks.mouseClickHere;
    releaseAll = mocks.mouseReleaseAll;
  },
}));

vi.mock("./cdp/keyboard.ts", () => ({
  Keyboard: class MockKeyboard {},
}));

vi.mock("./cdp/navigations.ts", () => ({
  Navigations: class MockNavigations {
    mark = mocks.navMark;
    follow = mocks.navFollow;
  },
}));

import { indexTargets, nestedHover, shadowFieldRef, verifiedAction } from "./agent-pointer.ts";

const PAGE_URL = "https://example.test/app";
const DEFAULT_BOX = { x: 20, y: 40, width: 120, height: 36 };

interface FakeSession {
  id: string;
  send: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  onDetach: ReturnType<typeof vi.fn>;
  listeners: Map<string, Set<(params: Record<string, unknown>) => void>>;
  emit: (event: string, params: Record<string, unknown>) => void;
}

function createFakeSession(
  id: string,
  handler?: (method: string, params?: Record<string, unknown>) => Promise<unknown> | unknown,
): FakeSession {
  const listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (handler) {
      const custom = await handler(method, params);
      if (custom !== undefined) return custom;
    }
    if (method === "Page.enable" || method === "Page.setLifecycleEventsEnabled" || method === "Runtime.releaseObject" || method === "DOM.scrollIntoViewIfNeeded") {
      return {};
    }
    if (method === "DOM.describeNode") {
      return { node: { backendNodeId: 101 } };
    }
    if (method === "Accessibility.queryAXTree") {
      return { nodes: [] };
    }
    return {};
  });
  const on = vi.fn((event: string, listener: (params: Record<string, unknown>) => void) => {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(listener);
    return () => set?.delete(listener);
  });
  const onDetach = vi.fn(() => () => {});
  return {
    id,
    send,
    on,
    onDetach,
    listeners,
    emit: (event, params) => {
      for (const listener of listeners.get(event) ?? []) listener(params);
    },
  };
}

function createFrameTreeNode(url = PAGE_URL, id = "main-frame", loaderId = "loader-1"): FrameTreeNode {
  return { frame: { id, url, loaderId } };
}

function setupConnectedPage(options: {
  tab?: string;
  url?: string;
  loaderId?: string;
  sessionHandler?: (method: string, params?: Record<string, unknown>) => Promise<unknown> | unknown;
} = {}) {
  const tab = options.tab ?? "tab-1";
  const url = options.url ?? PAGE_URL;
  const loaderId = options.loaderId ?? "loader-1";
  const close = vi.fn();
  const session = createFakeSession("sess-main", options.sessionHandler);
  const tree = createFrameTreeNode(url, "main-frame", loaderId);
  mocks.connect.mockResolvedValue({ tab, connection: { close } });
  mocks.attach.mockResolvedValue({ session: session as unknown as CdpSession, tree });
  mocks.activeTab.mockResolvedValue(tab);
  return { tab, session, tree, close };
}

function createCommand(overrides: {
  idValue?: string | null;
  idOrigin?: string;
  idSuccess?: boolean;
  box?: Record<string, unknown> | null;
  boxSuccess?: boolean;
  boxSequence?: Array<Record<string, unknown> | null>;
  ownerBox?: Record<string, unknown> | null;
  ownerSuccess?: boolean;
  evalResult?: unknown;
  evalSuccess?: boolean;
} = {}): AgentCommand {
  let boxCalls = 0;
  return vi.fn(async (body: Record<string, unknown>) => {
    if (body.action === "evaluate") {
      return {
        success: overrides.evalSuccess ?? true,
        data: overrides.evalResult !== undefined ? { result: overrides.evalResult } : null,
      };
    }
    if (body.action === "getattribute") {
      return {
        success: overrides.idSuccess ?? true,
        data: overrides.idSuccess === false
          ? null
          : { origin: overrides.idOrigin ?? PAGE_URL, value: overrides.idValue ?? "btn-1" },
      };
    }
    if (body.action === "boundingbox") {
      if (typeof body.selector === "string" && body.selector === "@e99") {
        return {
          success: overrides.ownerSuccess ?? true,
          data: overrides.ownerBox === undefined ? { x: 0, y: 0, width: 500, height: 400 } : overrides.ownerBox,
        };
      }
      if (overrides.boxSequence) {
        const next = overrides.boxSequence[Math.min(boxCalls, overrides.boxSequence.length - 1)] ?? null;
        boxCalls += 1;
        return { success: next !== null, data: next };
      }
      return {
        success: overrides.boxSuccess ?? true,
        data: overrides.box === undefined ? DEFAULT_BOX : overrides.box,
      };
    }
    return { success: true, data: {} };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.axNodes.mockResolvedValue([]);
  mocks.frameOwners.mockResolvedValue([]);
  mocks.frameTargets.mockResolvedValue([]);
  mocks.attachEmbedded.mockResolvedValue(undefined);
  mocks.prepareEmbedded.mockResolvedValue(undefined);
  mocks.callInWorld.mockResolvedValue({ session: null, result: {} });
  mocks.callOnNode.mockResolvedValue(true);
  mocks.resolveSelector.mockResolvedValue({ session: null, frameId: "main-frame", backendNodeId: 202 });
  mocks.targetPoint.mockResolvedValue({ x: 80, y: 58 } satisfies Point);
  mocks.checkPress.mockResolvedValue(undefined);
  mocks.hoverDelivered.mockResolvedValue(true);
  mocks.needsToggle.mockResolvedValue(true);
  mocks.confirmToggle.mockResolvedValue(undefined);
  mocks.untilDialog.mockImplementation(async (_ctx: unknown, action: Promise<unknown>) => {
    await action;
    return false;
  });
  mocks.withPressGuard.mockImplementation(async (_frames: FrameTree, _dialogs: unknown, intercept: boolean, act: (guard: PointerGuard) => Promise<unknown>) =>
    act({ intercept }),
  );
  mocks.textEntry.mockResolvedValue({ binding: "field-bind-1", maxLength: -1 });
  mocks.replaceSelection.mockResolvedValue(undefined);
  mocks.mouseMove.mockResolvedValue(undefined);
  mocks.mouseClickHere.mockResolvedValue(undefined);
  mocks.mouseReleaseAll.mockResolvedValue(undefined);
  mocks.navMark.mockReturnValue({ requested: 0, withinDocument: 0, stopped: 0, loaderId: "loader-1" });
  mocks.navFollow.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("server/browser/agent-pointer", () => {
  it("re-exports indexTargets from agent-index", () => {
    expect(typeof indexTargets).toBe("function");
  });

  it("nestedHover returns true only when evaluate succeeds with strict boolean true", async () => {
    const okTrue = createCommand({ evalSuccess: true, evalResult: true });
    expect(await nestedHover(okTrue)).toBe(true);
    expect(okTrue).toHaveBeenCalledWith(expect.objectContaining({
      action: "evaluate",
      script: expect.stringContaining(":is(*):hover"),
    }));

    expect(await nestedHover(createCommand({ evalSuccess: true, evalResult: false }))).toBe(false);
    expect(await nestedHover(createCommand({ evalSuccess: true, evalResult: 1 }))).toBe(false);
    expect(await nestedHover(createCommand({ evalSuccess: false, evalResult: true }))).toBe(false);
  });

  describe("shadowFieldRef", () => {
    it("resolves a unique open shadow-root field ref and closes the connection", async () => {
      const { session, close } = setupConnectedPage({
        sessionHandler: (method) => {
          if (method === "DOM.describeNode") return { node: { backendNodeId: 501 } };
          if (method === "Accessibility.queryAXTree") {
            return {
              nodes: [
                { ignored: true, backendDOMNodeId: 501, role: { value: "textbox" }, name: { value: "Email" } },
                { ignored: false, backendDOMNodeId: 501, role: { value: "textbox" }, name: { value: "Email" } },
              ],
            };
          }
          return undefined;
        },
      });
      mocks.callInWorld.mockResolvedValue({ session, result: { objectId: "obj-shadow-1" } });
      mocks.callOnNode.mockResolvedValue(true);

      const refs: Array<[string, NativeRef]> = [
        ["e1", { role: "button", name: "Submit", inFrame: false }],
        ["e2", { role: "textbox", name: "Email", inFrame: false }],
        ["e3", { role: "textbox", name: "Email", inFrame: true }],
      ];
      const command = createCommand({ idValue: "email-input", box: DEFAULT_BOX });

      const resolved = await shadowFieldRef(command, PAGE_URL, "input.email", refs);
      expect(resolved).toBe("@e2");
      expect(session.send).toHaveBeenCalledWith("Runtime.releaseObject", { objectId: "obj-shadow-1" });
      expect(mocks.callOnNode).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ frameId: "main-frame", backendNodeId: 501 }),
        expect.stringContaining('getRootNode().mode === "open"'),
        ["email-input", DEFAULT_BOX],
        { readOnly: true },
      );
      expect(close).toHaveBeenCalledOnce();
    });

    it("returns null when connect fails, URL mismatches, refs are ambiguous, active tab changes, or node fails open-shadow check", async () => {
      const command = createCommand();

      mocks.connect.mockResolvedValueOnce(null);
      expect(await shadowFieldRef(command, PAGE_URL, "input", [])).toBeNull();

      const mismatch = setupConnectedPage({ url: "https://example.test/other" });
      expect(await shadowFieldRef(command, PAGE_URL, "input", [])).toBeNull();
      expect(mismatch.close).toHaveBeenCalledOnce();

      // Ambiguous same-role/name main-frame refs
      const ambig = setupConnectedPage({
        sessionHandler: (method) => {
          if (method === "DOM.describeNode") return { node: { backendNodeId: 502 } };
          if (method === "Accessibility.queryAXTree") {
            return { nodes: [{ ignored: false, backendDOMNodeId: 502, role: { value: "textbox" }, name: { value: "Code" } }] };
          }
          return undefined;
        },
      });
      mocks.callInWorld.mockResolvedValue({ session: ambig.session, result: { objectId: "obj-2" } });
      const dupRefs: Array<[string, NativeRef]> = [
        ["e1", { role: "textbox", name: "Code", inFrame: false }],
        ["e2", { role: "textbox", name: "Code", inFrame: false }],
      ];
      expect(await shadowFieldRef(command, PAGE_URL, "input", dupRefs)).toBeNull();
      expect(ambig.close).toHaveBeenCalledOnce();

      // Active tab changed or origin mismatch or callOnNode false
      const tabShift = setupConnectedPage({
        sessionHandler: (method) => {
          if (method === "DOM.describeNode") return { node: { backendNodeId: 503 } };
          if (method === "Accessibility.queryAXTree") {
            return { nodes: [{ ignored: false, backendDOMNodeId: 503, role: { value: "textbox" }, name: { value: "Code" } }] };
          }
          return undefined;
        },
      });
      mocks.callInWorld.mockResolvedValue({ session: tabShift.session, result: { objectId: "obj-3" } });
      mocks.activeTab.mockResolvedValueOnce("tab-other");
      expect(await shadowFieldRef(command, PAGE_URL, "input", [dupRefs[0]!])).toBeNull();

      mocks.activeTab.mockResolvedValueOnce(tabShift.tab);
      mocks.callOnNode.mockResolvedValueOnce(false);
      expect(await shadowFieldRef(command, PAGE_URL, "input", [dupRefs[0]!])).toBeNull();
    });
  });

  describe("verifiedAction guards and ref staleness", () => {
    it("returns false for non-http(s) URLs without connecting", async () => {
      const command = createCommand();
      const beforeInput = vi.fn();
      expect(await verifiedAction(command, "file:///tmp/index.html", "#go", undefined, null, "click", beforeInput)).toBe(false);
      expect(await verifiedAction(command, "about:blank", "#go", undefined, null, "click", beforeInput)).toBe(false);
      expect(mocks.connect).not.toHaveBeenCalled();
    });

    it("returns false when connect fails for unanchored target, but throws stale-ref for anchored or frameRef targets", async () => {
      const command = createCommand();
      const beforeInput = vi.fn();
      mocks.connect.mockResolvedValue(null);

      expect(await verifiedAction(command, PAGE_URL, "#btn", undefined, null, "click", beforeInput)).toBe(false);

      const anchoredRef: NativeRef = {
        role: "button",
        name: "Save",
        inFrame: false,
        anchor: { tab: "tab-1", loader: "loader-1", token: "tok-1" },
      };
      await expect(verifiedAction(command, PAGE_URL, "@e1", anchoredRef, null, "click", beforeInput)).rejects.toMatchObject({
        code: "stale-ref",
      });

      const frameOnlyRef: NativeRef = {
        role: "button",
        name: "Inside",
        inFrame: true,
        frameRef: "e99",
      };
      await expect(verifiedAction(command, PAGE_URL, "@e2", frameOnlyRef, null, "click", beforeInput)).rejects.toMatchObject({
        code: "stale-ref",
      });
    });

    it("throws stale-ref when anchored tab or loaderId differs from the attached page and closes connection", async () => {
      const { close } = setupConnectedPage({ tab: "tab-1", loaderId: "loader-new" });
      const command = createCommand();
      const ref: NativeRef = {
        role: "button",
        name: "Save",
        inFrame: false,
        anchor: { tab: "tab-1", loader: "loader-old", token: "tok-1" },
      };

      await expect(verifiedAction(command, PAGE_URL, "@e1", ref, null, "click", vi.fn())).rejects.toThrow(
        "This ref belongs to a different page",
      );
      expect(close).toHaveBeenCalledOnce();
    });

    it("returns false when attached frame URL mismatches for unanchored selector, or throws stale-ref when anchored", async () => {
      const { close } = setupConnectedPage({ url: "https://example.test/redirected" });
      const command = createCommand();
      expect(await verifiedAction(command, PAGE_URL, "#btn", undefined, null, "click", vi.fn())).toBe(false);
      expect(close).toHaveBeenCalledOnce();

      const anchored = setupConnectedPage({ url: "https://example.test/redirected" });
      const ref: NativeRef = {
        role: "button",
        name: "Save",
        inFrame: false,
        anchor: { tab: "tab-1", loader: "loader-1", token: "tok-1" },
      };
      await expect(verifiedAction(command, PAGE_URL, "@e1", ref, null, "click", vi.fn())).rejects.toMatchObject({
        code: "stale-ref",
      });
      expect(anchored.close).toHaveBeenCalledOnce();
    });
  });

  describe("verifiedAction pointer flows (click, hover, check, uncheck)", () => {
    it("clicks an anchored action ref via identifiedControl quick path, confirms press, and follows navigation", async () => {
      const { session, close } = setupConnectedPage({
        sessionHandler: (method) => (method === "DOM.describeNode" ? { node: { backendNodeId: 701 } } : undefined),
      });
      mocks.callInWorld.mockResolvedValueOnce({ session, result: { objectId: "obj-btn" } });
      const command = createCommand({ idValue: "save-btn", box: DEFAULT_BOX });
      const beforeInput = vi.fn();
      const ref: NativeRef = {
        role: "button",
        name: "  Save   Now ",
        inFrame: false,
        anchor: { tab: "tab-1", loader: "loader-1", token: "snap-tok-1" },
      };

      const outcome = await verifiedAction(command, PAGE_URL, "@e1", ref, null, "click", beforeInput);
      expect(outcome).toBe("done");
      expect(session.send).toHaveBeenCalledWith("Page.enable");
      expect(session.send).toHaveBeenCalledWith("Page.setLifecycleEventsEnabled", { enabled: true });
      expect(session.send).toHaveBeenCalledWith("DOM.scrollIntoViewIfNeeded", { backendNodeId: 701 });
      expect(mocks.mouseMove).toHaveBeenCalledWith(80, 58);
      expect(mocks.mouseClickHere).toHaveBeenCalledWith("left", 1);
      expect(mocks.checkPress).toHaveBeenCalledOnce();
      expect(mocks.navFollow).toHaveBeenCalledWith(expect.objectContaining({ loaderId: "loader-1" }), 2_000);
      expect(beforeInput.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(close).toHaveBeenCalledOnce();
    });

    it("resolves nested iframe refs via frameTargets, watches out-of-process child session, and handles repeated-ref movement", async () => {
      const main = setupConnectedPage();
      const childSession = createFakeSession("sess-oopif", (method) =>
        method === "DOM.describeNode" ? { node: { backendNodeId: 888 } } : undefined,
      );
      mocks.frameTargets
        .mockResolvedValueOnce([{ frameId: "mid-frame", session: main.session, frameOwner: 10 }])
        .mockResolvedValueOnce([{ frameId: "leaf-frame", session: childSession, frameOwner: 20 }])
        // Second matchingNode call after repeated ref bounding box shifted
        .mockResolvedValueOnce([{ frameId: "mid-frame", session: main.session, frameOwner: 10 }])
        .mockResolvedValueOnce([{ frameId: "leaf-frame", session: childSession, frameOwner: 20 }]);
      // identifiedControl returns null on first box (stale position), then succeeds on updated box
      mocks.callInWorld
        .mockResolvedValueOnce({ session: childSession, result: {} })
        .mockResolvedValueOnce({ session: childSession, result: { objectId: "obj-leaf" } });
      mocks.axNodes.mockResolvedValue([]);
      mocks.callOnNode.mockResolvedValue(true);

      const movedBox = { x: 20, y: 120, width: 120, height: 36 };
      const command = createCommand({
        idValue: "row-del",
        boxSequence: [DEFAULT_BOX, movedBox, movedBox],
        ownerBox: { x: 5, y: 10, width: 400, height: 300 },
      });
      const ref: NativeRef = {
        role: "summary",
        name: "Details",
        inFrame: true,
        frameRef: "e99",
        repeated: true,
        anchor: { tab: "tab-1", loader: "loader-1", token: "tok-frame", path: [10, 20] },
      };

      const outcome = await verifiedAction(command, PAGE_URL, "@e7", ref, null, "click", vi.fn());
      expect(outcome).toBe("done");
      expect(childSession.send).toHaveBeenCalledWith("Page.enable");
      expect(childSession.send).toHaveBeenCalledWith("DOM.scrollIntoViewIfNeeded", { backendNodeId: 888 });
      expect(mocks.frameTargets).toHaveBeenCalledWith(expect.anything(), [20], { x: 5, y: 10, width: 400, height: 300 }, "mid-frame");
      // Confirm repeated-ref verification ran SAME_TARGET with anchor token against latest box
      expect(mocks.callOnNode).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ frameId: "leaf-frame", backendNodeId: 888 }),
        expect.stringContaining("getAttribute(\"id\")"),
        ["row-del", movedBox, "tok-frame"],
        { readOnly: true },
      );
      expect(main.close).toHaveBeenCalledOnce();
    });

    it("falls back to AX-tree disambiguation when quick lookup misses and rejects when >12 candidates exist", async () => {
      const { session } = setupConnectedPage();
      mocks.callInWorld.mockResolvedValue({ session, result: {} });
      mocks.axNodes.mockResolvedValueOnce([
        { ignored: false, backendDOMNodeId: 301, role: { value: "button" }, name: { value: "Delete" } },
        { ignored: false, backendDOMNodeId: 302, role: { value: "button" }, name: { value: "Delete" } },
      ]);
      mocks.callOnNode
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);

      const ref: NativeRef = { role: "button", name: "Delete", inFrame: false };
      const outcome = await verifiedAction(createCommand(), PAGE_URL, "@e4", ref, null, "click", vi.fn());
      expect(outcome).toBe("done");
      expect(session.send).toHaveBeenCalledWith("DOM.scrollIntoViewIfNeeded", { backendNodeId: 302 });

      // >12 matching AX nodes refuses to guess and returns false for unanchored ref
      setupConnectedPage();
      mocks.axNodes.mockResolvedValueOnce(
        Array.from({ length: 13 }, (_, idx) => ({
          ignored: false,
          backendDOMNodeId: 400 + idx,
          role: { value: "button" },
          name: { value: "Delete" },
        })),
      );
      expect(await verifiedAction(createCommand(), PAGE_URL, "@e4", ref, null, "click", vi.fn())).toBe(false);
    });

    it("handles hover delivery, dialog-on-hover, and hover failure after 3 moves", async () => {
      const { session } = setupConnectedPage();
      mocks.resolveSelector.mockResolvedValue({ session, frameId: "main-frame", backendNodeId: 601 });
      mocks.hoverDelivered.mockResolvedValueOnce(true);

      // Successful hover via text label (no scope -> resolveSelector text=)
      const label = { xpath: "xpath=//body//*", text: "Menu", exact: true };
      expect(await verifiedAction(createCommand(), PAGE_URL, 'text="Menu"', undefined, label, "hover", vi.fn())).toBe("done");
      expect(mocks.resolveSelector).toHaveBeenCalledWith(expect.anything(), 'text="Menu"', { pointer: true });
      expect(mocks.mouseClickHere).not.toHaveBeenCalled();

      // Dialog opened during hover returns "dialog" (unlike click which throws dialog-pending)
      setupConnectedPage();
      mocks.resolveSelector.mockResolvedValue({ session, frameId: "main-frame", backendNodeId: 601 });
      mocks.untilDialog.mockResolvedValueOnce(true);
      expect(await verifiedAction(createCommand(), PAGE_URL, "role=button[name=\"Menu\"]", undefined, null, "hover", vi.fn())).toBe("dialog");

      // Hover never delivered across 3 move attempts throws not-visible
      setupConnectedPage();
      mocks.resolveSelector.mockResolvedValue({ session, frameId: "main-frame", backendNodeId: 601 });
      mocks.hoverDelivered.mockResolvedValue(false);
      await expect(
        verifiedAction(createCommand(), PAGE_URL, "role=button[name=\"Menu\"]", undefined, null, "hover", vi.fn()),
      ).rejects.toMatchObject({ code: "not-visible", message: "The frame did not receive the hover." });
    });

    it("short-circuits check/uncheck when already in desired state, satisfies guard toggle without clicking, and confirms toggle after click", async () => {
      const { session } = setupConnectedPage();
      mocks.resolveSelector.mockResolvedValue({ session, frameId: "main-frame", backendNodeId: 710 });

      // Already checked -> no scroll, no mouse move/click
      mocks.needsToggle.mockResolvedValueOnce(false);
      expect(await verifiedAction(createCommand(), PAGE_URL, "role=checkbox[name=\"Agree\"]", undefined, null, "check", vi.fn())).toBe("done");
      expect(mocks.mouseMove).not.toHaveBeenCalled();
      expect(mocks.mouseClickHere).not.toHaveBeenCalled();

      // Needs uncheck and guard.toggle.satisfied flips true before click -> skips clickHere
      setupConnectedPage();
      mocks.needsToggle.mockResolvedValueOnce(true);
      mocks.targetPoint.mockImplementation(async (_f: unknown, _h: unknown, opts?: { guard?: PointerGuard }) => {
        if (opts?.guard?.toggle) opts.guard.toggle.satisfied = true;
        return { x: 40, y: 40 };
      });
      expect(await verifiedAction(createCommand(), PAGE_URL, "role=checkbox[name=\"Agree\"]", undefined, null, "uncheck", vi.fn())).toBe("done");
      expect(mocks.mouseClickHere).not.toHaveBeenCalled();

      // Needs check -> clicks and calls confirmToggle(frames, handle, true)
      setupConnectedPage();
      mocks.needsToggle.mockResolvedValueOnce(true);
      mocks.targetPoint.mockResolvedValue({ x: 45, y: 45 });
      expect(await verifiedAction(createCommand(), PAGE_URL, "role=checkbox[name=\"Agree\"]", undefined, null, "check", vi.fn())).toBe("done");
      expect(mocks.mouseClickHere).toHaveBeenCalledWith("left", 1);
      expect(mocks.confirmToggle).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ backendNodeId: 710 }), true);
    });

    it("centers a covered element once and retries targetPoint, then clicks once uncovered", async () => {
      const { session } = setupConnectedPage();
      mocks.resolveSelector.mockResolvedValue({ session, frameId: "main-frame", backendNodeId: 720 });
      mocks.targetPoint
        .mockRejectedValueOnce(new DriverError("covered", "Covered by sticky header"))
        .mockResolvedValueOnce({ x: 100, y: 200 })
        .mockResolvedValueOnce({ x: 100, y: 200 });

      const outcome = await verifiedAction(createCommand(), PAGE_URL, "role=button[name=\"Buy\"]", undefined, null, "click", vi.fn());
      expect(outcome).toBe("done");
      expect(mocks.callOnNode).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ backendNodeId: 720 }),
        expect.stringContaining('block: "center"'),
      );
      expect(mocks.mouseMove).toHaveBeenCalledWith(100, 200);
      expect(mocks.mouseClickHere).toHaveBeenCalledWith("left", 1);
    });

    it("detects moving targets, active tab changes, selector node swaps, dialog-before-click, and releases mouse on click failure", async () => {
      const { session } = setupConnectedPage();
      mocks.resolveSelector.mockResolvedValue({ session, frameId: "main-frame", backendNodeId: 730 });

      // Moving target across 3 moves throws not-visible
      let step = 0;
      mocks.targetPoint.mockImplementation(async () => ({ x: 10 + ++step * 25, y: 50 }));
      await expect(
        verifiedAction(createCommand(), PAGE_URL, "role=button[name=\"Drift\"]", undefined, null, "click", vi.fn()),
      ).rejects.toMatchObject({ code: "not-visible", message: "The target is moving. Wait for it to settle." });

      // Dialog opened during mouse.move before click throws dialog-pending
      setupConnectedPage();
      mocks.targetPoint.mockResolvedValue({ x: 30, y: 30 });
      mocks.untilDialog.mockResolvedValueOnce(true);
      await expect(
        verifiedAction(createCommand(), PAGE_URL, "role=button[name=\"Alert\"]", undefined, null, "click", vi.fn()),
      ).rejects.toMatchObject({ code: "dialog-pending" });

      // Active tab switches mid-click -> throws stale-ref
      setupConnectedPage({ tab: "tab-1" });
      mocks.activeTab.mockResolvedValueOnce("tab-2");
      mocks.untilDialog.mockImplementation(async (_ctx: unknown, action: Promise<unknown>) => {
        await action;
        return false;
      });
      await expect(
        verifiedAction(createCommand(), PAGE_URL, "role=button[name=\"Go\"]", undefined, null, "click", vi.fn()),
      ).rejects.toMatchObject({ code: "stale-ref", message: "The active tab changed. Take a fresh snapshot." });

      // CSS selector resolves to a different backendNodeId after mouse.move -> throws stale-ref
      const swap = setupConnectedPage({
        sessionHandler: (() => {
          let describeCalls = 0;
          return (method: string) => (method === "DOM.describeNode" ? { node: { backendNodeId: ++describeCalls === 1 ? 801 : 802 } } : undefined);
        })(),
      });
      mocks.callInWorld.mockResolvedValue({ session: swap.session, result: { objectId: "obj-css" } });
      await expect(
        verifiedAction(createCommand(), PAGE_URL, "button.primary", undefined, null, "click", vi.fn()),
      ).rejects.toMatchObject({ code: "stale-ref", message: "The target changed. Take a fresh snapshot." });

      // mouse.clickHere failure calls mouse.releaseAll() and throws UnconfirmedInput
      setupConnectedPage();
      mocks.mouseClickHere.mockRejectedValueOnce(new Error("transport stalled"));
      await expect(
        verifiedAction(createCommand(), PAGE_URL, "role=button[name=\"Pay\"]", undefined, null, "click", vi.fn()),
      ).rejects.toBeInstanceOf(UnconfirmedInput);
      expect(mocks.mouseReleaseAll).toHaveBeenCalledOnce();
    });

    it("returns 'dialog' when a dialog opens during clickHere or during post-click confirmation", async () => {
      const { session } = setupConnectedPage();
      mocks.resolveSelector.mockResolvedValue({ session, frameId: "main-frame", backendNodeId: 740 });
      mocks.untilDialog
        .mockResolvedValueOnce(false) // move
        .mockResolvedValueOnce(true); // clickHere
      expect(await verifiedAction(createCommand(), PAGE_URL, "role=button[name=\"Confirm\"]", undefined, null, "click", vi.fn())).toBe("dialog");
      expect(mocks.checkPress).not.toHaveBeenCalled();

      setupConnectedPage();
      mocks.untilDialog
        .mockResolvedValueOnce(false) // move
        .mockResolvedValueOnce(false) // clickHere
        .mockResolvedValueOnce(true); // checkPress + navigations.follow
      expect(await verifiedAction(createCommand(), PAGE_URL, "role=button[name=\"Confirm\"]", undefined, null, "click", vi.fn())).toBe("dialog");
    });

    it("throws not-found or ambiguous DriverError when CSS selector probe matches 0 or multiple elements", async () => {
      const { session } = setupConnectedPage();
      // Ambiguous fails immediately without waiting for deadline
      mocks.callInWorld.mockResolvedValueOnce({ session, result: { value: 3 } });
      await expect(
        verifiedAction(createCommand(), PAGE_URL, "button.dup", undefined, null, "click", vi.fn()),
      ).rejects.toMatchObject({ code: "ambiguous" });

      // Not-found retries until deadline then throws not-found
      setupConnectedPage();
      vi.spyOn(Date, "now").mockReturnValue(1_000);
      mocks.callInWorld.mockImplementation(async () => {
        vi.spyOn(Date, "now").mockReturnValue(2_000);
        return { session, result: { value: 0 } };
      });
      await expect(
        verifiedAction(createCommand(), PAGE_URL, "button.missing", undefined, null, "click", vi.fn()),
      ).rejects.toMatchObject({ code: "not-found" });
    });
  });

  describe("verifiedAction text fill flows", () => {
    it("fills an unanchored textbox via fieldByBox, warns on maxlength truncation, and returns 'dialog' if edit opens a dialog", async () => {
      const { session } = setupConnectedPage({
        sessionHandler: (method) => {
          if (method === "DOM.describeNode") return { node: { backendNodeId: 901 } };
          if (method === "Accessibility.queryAXTree") {
            return { nodes: [{ ignored: false, backendDOMNodeId: 901, role: { value: "textbox" }, name: { value: "Name" } }] };
          }
          return undefined;
        },
      });
      mocks.callInWorld.mockResolvedValue({ session, result: { objectId: "obj-field" } });
      mocks.textEntry.mockResolvedValueOnce({ binding: "bind-name", maxLength: 5 });
      const fieldRef: NativeRef = {
        role: "textbox",
        name: "Name",
        inFrame: false,
        fieldAnchor: { tab: "tab-1", loader: "loader-1", token: "ftok-1" },
      };

      const truncated = await verifiedAction(createCommand({ idValue: "name-field" }), PAGE_URL, "@e10", fieldRef, null, { text: "Alexander" }, vi.fn());
      expect(truncated).toEqual({
        warning: "value_truncated: The text exceeds the field's character limit (maxlength). Check how much was accepted.",
      });
      expect(mocks.textEntry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ backendNodeId: 901, fieldBinding: "bind-name" }), "ftok-1");
      expect(mocks.replaceSelection).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ backendNodeId: 901, fieldBinding: "bind-name" }),
        expect.anything(),
        "Alexander",
        expect.objectContaining({ beforeInput: expect.any(Function), discoverFrames: expect.any(Function) }),
      );

      // Non-editable target returns false without replacing selection
      setupConnectedPage({
        sessionHandler: (method) => {
          if (method === "DOM.describeNode") return { node: { backendNodeId: 902 } };
          if (method === "Accessibility.queryAXTree") {
            return { nodes: [{ ignored: false, backendDOMNodeId: 902, role: { value: "textbox" }, name: { value: "Name" } }] };
          }
          return undefined;
        },
      });
      mocks.callInWorld.mockResolvedValue({ session, result: { objectId: "obj-field-2" } });
      mocks.textEntry.mockResolvedValueOnce(null);
      expect(await verifiedAction(createCommand({ idValue: "name-field" }), PAGE_URL, "@e10", fieldRef, null, { text: "Hi" }, vi.fn())).toBe(false);

      // Active tab changed before typing throws stale-ref
      setupConnectedPage({
        sessionHandler: (method) => {
          if (method === "DOM.describeNode") return { node: { backendNodeId: 903 } };
          if (method === "Accessibility.queryAXTree") {
            return { nodes: [{ ignored: false, backendDOMNodeId: 903, role: { value: "textbox" }, name: { value: "Name" } }] };
          }
          return undefined;
        },
      });
      mocks.callInWorld.mockResolvedValue({ session, result: { objectId: "obj-field-3" } });
      mocks.textEntry.mockResolvedValueOnce({ binding: "bind-3", maxLength: 100 });
      mocks.activeTab.mockResolvedValueOnce("tab-switched");
      await expect(
        verifiedAction(createCommand({ idValue: "name-field" }), PAGE_URL, "@e10", fieldRef, null, { text: "Hi" }, vi.fn()),
      ).rejects.toMatchObject({ code: "stale-ref", message: "The active tab changed. Take a fresh snapshot." });

      // Dialog opened during replaceSelection returns "dialog"
      setupConnectedPage({
        sessionHandler: (method) => {
          if (method === "DOM.describeNode") return { node: { backendNodeId: 904 } };
          if (method === "Accessibility.queryAXTree") {
            return { nodes: [{ ignored: false, backendDOMNodeId: 904, role: { value: "textbox" }, name: { value: "Name" } }] };
          }
          return undefined;
        },
      });
      mocks.callInWorld.mockResolvedValue({ session, result: { objectId: "obj-field-4" } });
      mocks.textEntry.mockResolvedValueOnce({ binding: "bind-4", maxLength: 100 });
      mocks.untilDialog.mockResolvedValueOnce(true);
      expect(await verifiedAction(createCommand({ idValue: "name-field" }), PAGE_URL, "@e10", fieldRef, null, { text: "Hi" }, vi.fn())).toBe("dialog");
    });

    it("propagates prepareEmbedded errors during fill and refuses inFrame ref with empty anchor path", async () => {
      const { session } = setupConnectedPage();
      mocks.resolveSelector.mockResolvedValue({ session, frameId: "main-frame", backendNodeId: 950 });
      mocks.prepareEmbedded.mockRejectedValueOnce(new Error("iframe target crashed"));

      await expect(
        verifiedAction(createCommand(), PAGE_URL, "role=textbox[name=\"Bio\"]", undefined, null, { text: "Hello" }, vi.fn()),
      ).rejects.toThrow("iframe target crashed");

      setupConnectedPage();
      const emptyPathRef: NativeRef = {
        role: "button",
        name: "Broken",
        inFrame: true,
        anchor: { tab: "tab-1", loader: "loader-1", token: "tok-bad", path: [] },
      };
      await expect(
        verifiedAction(createCommand(), PAGE_URL, "@e12", emptyPathRef, null, "click", vi.fn()),
      ).rejects.toMatchObject({ code: "stale-ref" });
    });
  });
});
