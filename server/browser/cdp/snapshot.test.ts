import { describe, expect, it, vi } from "vitest";

import type { CdpSession } from "./connection.ts";
import type { FrameRecord, FrameTree } from "./frames.ts";
import { RefCounter, RefTable } from "./refs.ts";
import {
  MASKED_VALUE,
  MAX_VISIBLE_TEXT_LENGTH,
  takeSnapshot,
  visibleText,
  type AXNode,
} from "./snapshot.ts";

type SendHandler = (method: string, params?: Record<string, unknown>) => unknown | Promise<unknown>;

function makeSession(id: string, sendImpl: SendHandler, parent?: CdpSession): {
  session: CdpSession;
  sent: Array<{ method: string; params: Record<string, unknown> }>;
} {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const session = {
    id,
    parent,
    send: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      sent.push({ method, params });
      return await sendImpl(method, params);
    }),
  } as unknown as CdpSession;
  return { session, sent };
}

function makeFrameTree(options: {
  records: FrameRecord[];
  mainFrameId?: string;
  mainMissing?: boolean;
  rootBySession?: Map<CdpSession, string>;
}): FrameTree {
  const mainFrameId = options.mainFrameId ?? options.records[0]?.id ?? "main";
  const byId = new Map(options.records.map((record) => [record.id, record]));
  return {
    mainFrameId,
    get main() {
      return options.mainMissing ? undefined : byId.get(mainFrameId);
    },
    all: () => options.records,
    get: (frameId: string) => byId.get(frameId),
    rootOf: (session: CdpSession) => options.rootBySession?.get(session) ?? mainFrameId,
    inWorld: vi.fn(async (frameId: string, fn: (session: CdpSession, contextId: number) => Promise<unknown>) => {
      const frame = byId.get(frameId);
      if (!frame) throw new Error(`missing frame ${frameId}`);
      return fn(frame.session, 1);
    }),
  } as unknown as FrameTree;
}

describe("cdp snapshot", () => {
  it("renders roles, states, refs, links, inline text, flattened containers, and pointer promotion", async () => {
    const nodes: AXNode[] = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["wrap", "skip-lb", "ignored-wrap"] },
      { nodeId: "skip-lb", role: { value: "LineBreak" } },
      {
        nodeId: "ignored-wrap",
        ignored: true,
        role: { value: "generic" },
        childIds: ["btn-1"],
      },
      {
        nodeId: "btn-1",
        role: { value: "button" },
        name: { value: "Save" },
        backendDOMNodeId: 10,
        properties: [
          { name: "pressed", value: { value: "mixed" } },
          { name: "disabled", value: { value: true } },
        ],
        childIds: ["btn-1-text"],
      },
      { nodeId: "btn-1-text", role: { value: "StaticText" }, name: { value: "Save" } },
      {
        nodeId: "wrap",
        role: { value: "GenericContainer" },
        childIds: ["h1", "link-1", "chk-1", "card-clickable", "empty-text"],
      },
      {
        nodeId: "h1",
        role: { value: "Heading" },
        name: { value: "Dashboard" },
        properties: [{ name: "level", value: { value: 2 } }],
        childIds: ["h1-sub"],
      },
      { nodeId: "h1-sub", role: { value: "StaticText" }, name: { value: "Overview" } },
      {
        nodeId: "link-1",
        role: { value: "link" },
        name: { value: "Docs" },
        backendDOMNodeId: 11,
        properties: [{ name: "url", value: { value: "https://example.test/docs" } }],
        childIds: ["link-1-dup", "link-1-extra"],
      },
      { nodeId: "link-1-dup", role: { value: "StaticText" }, name: { value: "Docs" } },
      { nodeId: "link-1-extra", role: { value: "StaticText" }, name: { value: "API" } },
      {
        nodeId: "chk-1",
        role: { value: "checkbox" },
        name: { value: "Remember me" },
        backendDOMNodeId: 12,
        properties: [
          { name: "checked", value: { value: true } },
          { name: "expanded", value: { value: true } },
          { name: "selected", value: { value: true } },
        ],
      },
      {
        nodeId: "card-clickable",
        role: { value: "article" },
        name: { value: "Promo" },
        backendDOMNodeId: 13,
      },
      { nodeId: "empty-text", role: { value: "StaticText" }, name: { value: "   " } },
    ];

    const { session, sent } = makeSession("main-session", (method, params = {}) => {
      if (method === "Accessibility.getFullAXTree") return { nodes };
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params.backendNodeId)}` } };
      if (method === "Runtime.callFunctionOn") {
        const args = (params.arguments as Array<{ objectId: string }>) ?? [];
        return {
          result: {
            value: args.map((arg) => (arg.objectId === "obj-13" ? [true, null] : [false, null])),
          },
        };
      }
      return {};
    });

    const frames = makeFrameTree({
      records: [{ id: "main", session, url: "https://example.test/" } as FrameRecord],
    });
    const refs = new RefTable(new RefCounter());

    const snap = await takeSnapshot(frames, refs);
    expect(snap.frames).toBe(1);
    expect(snap.truncated).toBe(false);
    expect(snap.refs).toBe(4);
    expect(snap.tree).toContain('- heading "Dashboard" [level=2]: Overview');
    expect(snap.tree).toContain('- link "Docs" [ref=e1]:');
    expect(snap.tree).toContain("  - /url: https://example.test/docs");
    expect(snap.tree).toContain("  - text: API");
    expect(snap.tree).not.toContain("  - text: Docs");
    expect(snap.tree).toContain('- checkbox "Remember me" [checked] [expanded] [selected] [ref=e2]');
    expect(snap.tree).toContain('- article "Promo" [ref=e3] [cursor=pointer]');
    expect(snap.tree).toContain('- button "Save" [disabled] [pressed=mixed] [ref=e4]');
    expect(sent.some((c) => c.method === "Runtime.releaseObjectGroup" && c.params.objectGroup === "omb-snapshot-main")).toBe(true);
  });

  it("masks sensitive inputs, bullet values, and custom maskValue matches while showing plain values", async () => {
    const nodes: AXNode[] = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["email", "pwd", "dots", "secret"] },
      { nodeId: "email", role: { value: "textbox" }, name: { value: "Email" }, value: { value: "alice@example.test" }, backendDOMNodeId: 21, childIds: ["email-t"] },
      { nodeId: "email-t", role: { value: "StaticText" }, name: { value: "should not appear as child" } },
      { nodeId: "pwd", role: { value: "textbox" }, name: { value: "Password" }, value: { value: "hunter2" }, backendDOMNodeId: 22 },
      { nodeId: "dots", role: { value: "textbox" }, name: { value: "PIN" }, value: { value: "••••••" }, backendDOMNodeId: 23 },
      { nodeId: "secret", role: { value: "searchbox" }, name: { value: "Token" }, value: { value: "top-secret-token" }, backendDOMNodeId: 24 },
    ];

    const { session } = makeSession("s1", (method, params = {}) => {
      if (method === "Accessibility.getFullAXTree") return { nodes };
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params.backendNodeId)}` } };
      if (method === "Runtime.callFunctionOn") {
        const args = (params.arguments as Array<{ objectId: string }>) ?? [];
        return {
          result: {
            value: args.map((arg) => {
              if (arg.objectId === "obj-22") return [false, ["password", "current-password", "pw", "pw", null, null]];
              return [false, ["text", "", "field", "field", null, null]];
            }),
          },
        };
      }
      return {};
    });

    const frames = makeFrameTree({
      records: [{ id: "main", session, url: "https://example.test/" } as FrameRecord],
    });
    const refs = new RefTable(new RefCounter());

    const snap = await takeSnapshot(frames, refs, {
      maskValue: (value) => value === "top-secret-token",
    });

    expect(snap.tree).toContain('- textbox "Email" [ref=e1] [value="alice@example.test"]');
    expect(snap.tree).not.toContain("should not appear as child");
    expect(snap.tree).toContain(`- textbox "Password" [ref=e2] [value=${MASKED_VALUE}]`);
    expect(snap.tree).not.toContain("hunter2");
    expect(snap.tree).toContain(`- textbox "PIN" [ref=e3] [value=${MASKED_VALUE}]`);
    expect(snap.tree).toContain(`- searchbox "Token" [ref=e4] [value=${MASKED_VALUE}]`);
    expect(snap.tree).not.toContain("top-secret-token");
  });

  it("embeds child iframe trees across sessions and annotates unreadable frames", async () => {
    const mainNodes: AXNode[] = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["f-ok", "f-err"] },
      { nodeId: "f-ok", role: { value: "Iframe" }, name: { value: "Payment" }, backendDOMNodeId: 50 },
      { nodeId: "f-err", role: { value: "Iframe" }, name: { value: "Ad" }, backendDOMNodeId: 51 },
    ];
    const childNodes: AXNode[] = [
      { nodeId: "c-root", role: { value: "RootWebArea" }, childIds: ["c-btn"] },
      { nodeId: "c-btn", role: { value: "button" }, name: { value: "Pay Now" }, backendDOMNodeId: 60 },
    ];

    const { session: mainSession } = makeSession("main-s", (method, params = {}) => {
      if (method === "Accessibility.getFullAXTree") {
        if (params.frameId === "main") return { nodes: mainNodes };
        if (params.frameId === "child-err") throw new Error("Frame detached");
      }
      if (method === "DOM.getFrameOwner") {
        if (params.frameId === "child-oop") return { backendNodeId: 50 };
        if (params.frameId === "child-err") return { backendNodeId: 51 };
      }
      if (method === "DOM.resolveNode") return { object: {} };
      return {};
    });

    const { session: oopSession } = makeSession(
      "oop-s",
      (method) => {
        if (method === "Accessibility.getFullAXTree") return { nodes: childNodes };
        if (method === "DOM.resolveNode") return { object: {} };
        return {};
      },
      mainSession,
    );

    const frames = makeFrameTree({
      records: [
        { id: "main", session: mainSession, url: "https://example.test/" } as FrameRecord,
        { id: "child-oop", session: oopSession, url: "https://pay.example.test/" } as FrameRecord,
        { id: "child-err", session: mainSession, url: "https://ad.example.test/" } as FrameRecord,
      ],
      rootBySession: new Map([
        [mainSession, "main"],
        [oopSession, "child-oop"],
      ]),
    });
    const refs = new RefTable(new RefCounter());

    const snap = await takeSnapshot(frames, refs);
    expect(snap.frames).toBe(3);
    expect(snap.tree).toContain('- iframe "Payment" [ref=e1]:');
    expect(snap.tree).toContain('  - button "Pay Now" [ref=e2]');
    expect(snap.tree).toContain('- iframe "Ad" [ref=e3]:');
    expect(snap.tree).toContain("  - (frame not readable: Frame detached)");
  });

  it("handles empty AX tree, throws when main tree fails or tab closes, and truncates oversized trees", async () => {
    // Empty AX tree produces empty string without error.
    const { session: emptySession } = makeSession("empty-s", (method) =>
      method === "Accessibility.getFullAXTree" ? { nodes: [] } : {},
    );
    const emptyFrames = makeFrameTree({
      records: [{ id: "main", session: emptySession, url: "about:blank" } as FrameRecord],
    });
    const emptySnap = await takeSnapshot(emptyFrames, new RefTable(new RefCounter()));
    expect(emptySnap).toEqual({ tree: "", refs: 0, frames: 1, truncated: false });

    // Main AX tree error throws descriptive failure.
    const { session: failSession } = makeSession("fail-s", (method) => {
      if (method === "Accessibility.getFullAXTree") throw new Error("Target closed");
      return {};
    });
    await expect(
      takeSnapshot(
        makeFrameTree({ records: [{ id: "main", session: failSession, url: "https://example.test/" } as FrameRecord] }),
        new RefTable(new RefCounter()),
      ),
    ).rejects.toThrow("The page's accessibility tree could not be read: Target closed");

    // Missing main frame reports tab closed.
    await expect(
      takeSnapshot(
        makeFrameTree({
          records: [{ id: "main", session: emptySession, url: "https://example.test/" } as FrameRecord],
          mainMissing: true,
        }),
        new RefTable(new RefCounter()),
      ),
    ).rejects.toThrow("The page's accessibility tree could not be read: the tab closed");

    // Oversized tree (> 5000 lines) sets truncated=true and appends stop marker.
    const childIds: string[] = [];
    const bigNodes: AXNode[] = [{ nodeId: "root", role: { value: "RootWebArea" }, childIds }];
    for (let i = 0; i < 5_020; i++) {
      const id = `n-${i}`;
      childIds.push(id);
      bigNodes.push({ nodeId: id, role: { value: "button" }, name: { value: `Btn ${i}` } });
    }
    const { session: bigSession } = makeSession("big-s", (method) =>
      method === "Accessibility.getFullAXTree" ? { nodes: bigNodes } : {},
    );
    const bigSnap = await takeSnapshot(
      makeFrameTree({ records: [{ id: "main", session: bigSession, url: "https://example.test/" } as FrameRecord] }),
      new RefTable(new RefCounter()),
    );
    expect(bigSnap.truncated).toBe(true);
    expect(bigSnap.tree.split("\n").at(-1)).toBe("- … (the snapshot stops at 5000 lines)");
  });

  it("reads visibleText with clamped maxChars and returns empty string for non-string results", async () => {
    const expressions: string[] = [];
    let evalValue: unknown = "Hello world";
    const { session } = makeSession("vis-s", (method, params = {}) => {
      if (method === "Runtime.evaluate") {
        expressions.push(String(params.expression ?? ""));
        return { result: { value: evalValue } };
      }
      return {};
    });
    const frames = makeFrameTree({
      records: [{ id: "main", session, url: "https://example.test/" } as FrameRecord],
    });

    expect(await visibleText(frames)).toBe("Hello world");
    expect(expressions[0]).toContain(`.slice(0, ${MAX_VISIBLE_TEXT_LENGTH})`);

    expect(await visibleText(frames, -10.7)).toBe("Hello world");
    expect(expressions[1]).toContain(".slice(0, 0)");

    evalValue = null;
    expect(await visibleText(frames, 123.9)).toBe("");
    expect(expressions[2]).toContain(".slice(0, 123)");
  });
});
