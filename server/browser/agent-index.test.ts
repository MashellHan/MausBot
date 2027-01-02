import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FrameBox } from "./agent-capture.ts";
import type { OpeningCheck } from "./agent-page.ts";
import type { AgentCommand } from "./agent-tab.ts";
import type { CdpConnection, CdpSession } from "./cdp/connection.ts";
import type { FrameTree, FrameTreeNode } from "./cdp/frames.ts";

const {
  mockConnect,
  mockAttach,
  mockInspectFrame,
  mockPrepareFrames,
  mockIndexDocument,
  mockIndexClosedRoots,
  mockIndexFrameOwners,
  mockIndexIsolatedFrame,
  mockFrameOwners,
  mockFrameTargets,
} = vi.hoisted(() => ({
  mockConnect: vi.fn(),
  mockAttach: vi.fn(),
  mockInspectFrame: vi.fn(),
  mockPrepareFrames: vi.fn(),
  mockIndexDocument: vi.fn(),
  mockIndexClosedRoots: vi.fn(),
  mockIndexFrameOwners: vi.fn(),
  mockIndexIsolatedFrame: vi.fn(),
  mockFrameOwners: vi.fn(),
  mockFrameTargets: vi.fn(),
}));

vi.mock("./agent-tab.ts", () => ({
  connect: (...args: unknown[]) => mockConnect(...args),
  attach: (...args: unknown[]) => mockAttach(...args),
}));

vi.mock("./agent-capture.ts", async () => {
  const actual = await vi.importActual<typeof import("./agent-capture.ts")>("./agent-capture.ts");
  return {
    controlKey: actual.controlKey,
    inspectFrame: (...args: unknown[]) => mockInspectFrame(...args),
    prepareFrames: (...args: unknown[]) => mockPrepareFrames(...args),
    indexDocument: (...args: unknown[]) => mockIndexDocument(...args),
    indexClosedRoots: (...args: unknown[]) => mockIndexClosedRoots(...args),
    indexFrameOwners: (...args: unknown[]) => mockIndexFrameOwners(...args),
    indexIsolatedFrame: (...args: unknown[]) => mockIndexIsolatedFrame(...args),
  };
});

vi.mock("./agent-frames.ts", async () => {
  const actual = await vi.importActual<typeof import("./agent-frames.ts")>("./agent-frames.ts");
  return {
    FRAME_LIMIT: actual.FRAME_LIMIT,
    OWNER_LIMIT: actual.OWNER_LIMIT,
    frameOwners: (...args: unknown[]) => mockFrameOwners(...args),
    frameTargets: (...args: unknown[]) => mockFrameTargets(...args),
  };
});

import { controlKey } from "./agent-capture.ts";
import { FRAME_LIMIT, OWNER_LIMIT } from "./agent-frames.ts";
import { indexTargets, type NativeRef } from "./agent-index.ts";

interface FakeSession {
  session: CdpSession;
  connection: CdpConnection;
  close: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
}

function createFakeCdp(options?: {
  worldContextId?: number | Promise<number>;
  loaderId?: string;
  frameId?: string;
  url?: string;
  tab?: string;
}) {
  const close = vi.fn();
  const send = vi.fn(async (method: string) => {
    if (method === "Page.createIsolatedWorld") {
      const executionContextId = options?.worldContextId !== undefined ? await options.worldContextId : 42;
      return { executionContextId };
    }
    return {};
  });
  const connection = { close } as unknown as CdpConnection;
  const session = {
    connection,
    detached: false,
    send,
    on: vi.fn(() => () => {}),
    onDetach: vi.fn(() => () => {}),
  } as unknown as CdpSession;

  const frameId = options?.frameId ?? "frame-main";
  const loaderId = options && "loaderId" in options ? options.loaderId : "loader-1";
  const tree: FrameTreeNode = {
    frame: {
      id: frameId,
      url: options?.url ?? "https://example.test/app",
      ...(loaderId !== undefined ? { loaderId } : {}),
    },
  };
  const tab = options?.tab ?? "tab-1";
  mockConnect.mockResolvedValue({ connection, tab });
  mockAttach.mockResolvedValue({ session, tree });
  return { session, connection, close, send, tab, frameId, loaderId, tree } as FakeSession & {
    tab: string;
    frameId: string;
    loaderId: string | undefined;
    tree: FrameTreeNode;
  };
}

function pageSummary(overrides?: Partial<{
  loadingUrl: string | null;
  counts: Record<string, number>;
  focusHost: boolean;
  frames: number;
  actions: string[] | null;
}>) {
  return {
    loadingUrl: null,
    counts: {},
    focusHost: false,
    frames: 0,
    actions: null,
    ...overrides,
  };
}

function makeRef(
  role: string,
  name: string,
  extra?: Partial<NativeRef>,
): NativeRef {
  return {
    role,
    name,
    inFrame: false,
    ...extra,
  };
}

function makeCommand(boxesByRef: Record<string, Record<string, unknown> | null> = {}): AgentCommand {
  return vi.fn(async (body: Record<string, unknown>) => {
    if (body.action === "boundingbox" && typeof body.selector === "string" && body.selector.startsWith("@")) {
      const ref = body.selector.slice(1);
      if (ref in boxesByRef) {
        const data = boxesByRef[ref];
        return data ? { success: true, data } : { success: false, data: null, error: "missing" };
      }
    }
    return { success: false, data: null };
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// indexTargets() starts frames.world(main).then(inspectFrame) in the background while the snapshot runs.
// Flushing microtasks lets that eager path start before bind() sets withFrames.
async function flushEagerIndex() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  mockInspectFrame.mockResolvedValue({
    page: pageSummary(),
    roots: [],
    boxes: [],
  });
  mockPrepareFrames.mockImplementation(async (_frames: FrameTree, _token: string, _signal: AbortSignal, boxes: FrameBox[]) => boxes);
  mockIndexDocument.mockResolvedValue(pageSummary());
  mockIndexClosedRoots.mockResolvedValue(undefined);
  mockIndexFrameOwners.mockResolvedValue([]);
  mockIndexIsolatedFrame.mockResolvedValue(pageSummary());
  mockFrameOwners.mockResolvedValue([]);
  mockFrameTargets.mockResolvedValue([]);
});

describe("server/browser/agent-index", () => {
  describe("connection, abort, and lifecycle gates", () => {
    it("returns undefined when connect() cannot resolve an active tab", async () => {
      mockConnect.mockResolvedValue(null);
      const ac = new AbortController();

      const result = await indexTargets(makeCommand(), ac.signal);

      expect(result).toBeUndefined();
      expect(mockAttach).not.toHaveBeenCalled();
    });

    it("closes the CDP connection immediately if the signal is already aborted after connect()", async () => {
      const cdp = createFakeCdp();
      const ac = new AbortController();
      mockConnect.mockImplementation(async () => {
        ac.abort();
        return { connection: cdp.connection, tab: cdp.tab };
      });

      const result = await indexTargets(makeCommand(), ac.signal);

      expect(result).toBeUndefined();
      expect(cdp.close).toHaveBeenCalledTimes(1);
      expect(mockAttach).not.toHaveBeenCalled();
    });

    it("registers a one-shot abort listener that closes the connection when aborted later", async () => {
      const cdp = createFakeCdp();
      const ac = new AbortController();

      const result = await indexTargets(makeCommand(), ac.signal);
      expect(result).toBeDefined();
      expect(cdp.close).not.toHaveBeenCalled();

      ac.abort();
      expect(cdp.close).toHaveBeenCalledTimes(1);
    });

    it("returns undefined when the main frame tree has no loaderId", async () => {
      createFakeCdp({ loaderId: "" });
      const ac = new AbortController();

      const result = await indexTargets(makeCommand(), ac.signal);

      expect(result).toBeUndefined();
      expect(mockInspectFrame).not.toHaveBeenCalled();
    });

    it("stops bind() cleanly when aborted before indexing begins", async () => {
      createFakeCdp();
      const ac = new AbortController();
      const target = await indexTargets(makeCommand(), ac.signal);
      expect(target).toBeDefined();

      ac.abort();
      const btn = makeRef("button", "Save");
      await target!.bind([["e1", btn]]);

      expect(btn.anchor).toEqual({ tab: "tab-1", loader: "loader-1", token: expect.any(String) });
      expect(mockIndexDocument).not.toHaveBeenCalled();
      expect(mockIndexFrameOwners).not.toHaveBeenCalled();
    });
  });

  describe("main-frame role binding, repeated refs, and review()", () => {
    it("binds ACTION_ROLES, disclosure controls, and FIELD_ROLES to the right anchor slots, skips non-interactive roles, and scopes repeated flags per frame", async () => {
      const cdp = createFakeCdp({ worldContextId: 77 });
      mockInspectFrame.mockResolvedValue({
        page: pageSummary({
          loadingUrl: "https://example.test/loading",
          counts: { button: 2, field: 1, disclosuretriangle: 2 },
          actions: [
            controlKey("button", "Delete"),
            controlKey("field", "Email"),
          ],
        }),
        roots: [],
        boxes: [],
      });

      const ac = new AbortController();
      const indexed = await indexTargets(makeCommand(), ac.signal);
      expect(indexed).toBeDefined();
      await flushEagerIndex();

      const heading = makeRef("heading", "Settings");
      const firstDelete = makeRef("button", "Delete");
      const secondDelete = makeRef("BUTTON", "  Delete  ");
      const email = makeRef("textbox", "Email");
      const summary = makeRef("summary", "Advanced");
      const disclosure = makeRef("disclosureTriangle", "Details");
      const iframe = makeRef("iframe", "Sidebar");
      const iframeDelete = makeRef("button", "Delete", { inFrame: true, frameRef: "e7" });

      await indexed!.bind([
        ["e1", heading],
        ["e2", firstDelete],
        ["e3", secondDelete],
        ["e4", email],
        ["e5", summary],
        ["e6", disclosure],
        ["e7", iframe],
        ["e8", iframeDelete],
      ]);

      expect(heading.anchor).toBeUndefined();
      expect(heading.fieldAnchor).toBeUndefined();
      expect(iframe.anchor).toBeUndefined();
      expect(iframe.fieldAnchor).toBeUndefined();

      expect(firstDelete.anchor).toMatchObject({ tab: "tab-1", loader: "loader-1" });
      expect(firstDelete.fieldAnchor).toBeUndefined();
      expect(secondDelete.anchor).toEqual(firstDelete.anchor);
      expect(firstDelete.repeated).toBe(true);
      expect(secondDelete.repeated).toBe(true);

      // Same role + name in a different frameRef is not treated as repeated with the main frame
      expect(iframeDelete.repeated).toBeUndefined();

      expect(email.fieldAnchor).toEqual(firstDelete.anchor);
      expect(email.anchor).toBeUndefined();
      expect(summary.anchor).toEqual(firstDelete.anchor);
      expect(disclosure.anchor).toEqual(firstDelete.anchor);

      const check = vi.fn<OpeningCheck>(async () => "refresh");
      const reviewResult = await indexed!.review(check);
      expect(check).toHaveBeenCalledWith(cdp.session, 77, "https://example.test/loading");
      expect(reviewResult).toBe("refresh");
    });

    it("indexes eager closed shadow roots found by inspectFrame and refreshes the document summary", async () => {
      createFakeCdp();
      const refreshed = pageSummary({
        loadingUrl: "https://example.test/after-roots",
        counts: { button: 1 },
        actions: [controlKey("button", "Confirm")],
      });
      mockInspectFrame.mockResolvedValue({
        page: pageSummary({ counts: {}, actions: [] }),
        roots: [901, 902],
        boxes: [],
      });
      mockIndexDocument.mockResolvedValue(refreshed);

      const ac = new AbortController();
      const indexed = await indexTargets(makeCommand(), ac.signal);
      await flushEagerIndex();
      const btn = makeRef("button", "Confirm");
      await indexed!.bind([["e1", btn]]);

      expect(mockIndexClosedRoots).toHaveBeenCalledWith(
        expect.anything(),
        "frame-main",
        btn.anchor?.token,
        ac.signal,
        false,
        [901, 902],
      );
      expect(mockIndexDocument).toHaveBeenCalledTimes(1);
      expect(mockIndexDocument).toHaveBeenCalledWith(expect.anything(), "frame-main", btn.anchor?.token);

      const check = vi.fn(async (_session, _ctx, url) => url);
      expect(await indexed!.review(check)).toBe("https://example.test/after-roots");
    });

    it("skips inspectFrame when bind() sets withFrames before frames.world() resolves", async () => {
      const worldGate = deferred<number>();
      createFakeCdp({ worldContextId: worldGate.promise });
      mockIndexDocument.mockResolvedValue(pageSummary({ counts: { button: 1 }, actions: [controlKey("button", "Go")] }));

      const ac = new AbortController();
      const indexed = await indexTargets(makeCommand(), ac.signal);

      const btn = makeRef("button", "Go");
      const bindPromise = indexed!.bind([["e1", btn]]);
      // Let bind() advance past `withFrames = false` before resolving the isolated world
      await Promise.resolve();
      worldGate.resolve(55);
      await bindPromise;

      expect(mockInspectFrame).not.toHaveBeenCalled();
      expect(mockIndexDocument).toHaveBeenCalledTimes(1);
      expect(btn.anchor?.token).toEqual(expect.any(String));
    });

    it("returns null from pageIndex when frames.world() resolves after bind() sets withFrames=true, then indexes frames and main document", async () => {
      const worldGate = deferred<number>();
      createFakeCdp({ worldContextId: worldGate.promise });
      mockIndexFrameOwners.mockResolvedValue([
        {
          owner: 303,
          name: "Widget",
          rect: [0, 0, 120, 80],
          counts: { button: 1 },
          actions: [controlKey("button", "Open")],
          roots: [],
        },
      ]);
      mockIndexDocument.mockResolvedValue(pageSummary({
        loadingUrl: "https://example.test/late-with-frames",
        counts: { button: 1 },
        actions: [controlKey("button", "Main")],
      }));

      const ac = new AbortController();
      const indexed = await indexTargets(makeCommand(), ac.signal);

      const mainBtn = makeRef("button", "Main");
      const iframe = makeRef("iframe", "Widget");
      const childBtn = makeRef("button", "Open", { inFrame: true, frameRef: "e2" });
      const bindPromise = indexed!.bind([
        ["e1", mainBtn],
        ["e2", iframe],
        ["e3", childBtn],
      ]);
      await Promise.resolve();
      worldGate.resolve(88);
      await bindPromise;

      expect(mockInspectFrame).not.toHaveBeenCalled();
      expect(mockIndexFrameOwners).toHaveBeenCalledWith(expect.anything(), "frame-main", mainBtn.anchor?.token, true, undefined);
      expect(mockIndexDocument).toHaveBeenCalledTimes(1);
      expect(childBtn.anchor?.path).toEqual([303]);

      const check = vi.fn(async (_session, _ctx, url) => url);
      expect(await indexed!.review(check)).toBe("https://example.test/late-with-frames");
    });

    it("falls back to indexDocument when eager inspectFrame rejects", async () => {
      createFakeCdp();
      mockInspectFrame.mockRejectedValue(new Error("transient world error"));
      mockIndexDocument.mockResolvedValue(pageSummary({ counts: { button: 1 }, actions: [controlKey("button", "Retry")] }));

      const ac = new AbortController();
      const indexed = await indexTargets(makeCommand(), ac.signal);
      await flushEagerIndex();
      const btn = makeRef("button", "Retry");
      await indexed!.bind([["e1", btn]]);

      expect(mockInspectFrame).toHaveBeenCalledTimes(1);
      expect(mockIndexDocument).toHaveBeenCalledTimes(1);
      expect(btn.anchor?.token).toEqual(expect.any(String));
    });
  });

  describe("unseen main-frame controls and closed shadow root recovery", () => {
    it("rotates to a fresh token with firstToken for unseen controls, recovers closed roots when roles are missing, and only rebinds confirmed unseen refs", async () => {
      createFakeCdp();
      // Initial inspectFrame saw only "Existing", missing "Late" and "Ghost"
      mockInspectFrame.mockResolvedValue({
        page: pageSummary({
          counts: { button: 1 },
          actions: [controlKey("button", "Existing")],
        }),
        roots: [],
        boxes: [],
      });
      // First re-index with (current, firstToken) still lacks enough button counts (triggers closed-root scan)
      mockIndexDocument
        .mockResolvedValueOnce(pageSummary({
          counts: { button: 1 },
          actions: [controlKey("button", "Existing")],
        }))
        // Second re-index after indexClosedRoots confirms "Late", while "Ghost" remains absent
        .mockResolvedValueOnce(pageSummary({
          counts: { button: 2 },
          actions: [controlKey("button", "Existing"), controlKey("button", "Late")],
        }));

      const ac = new AbortController();
      const indexed = await indexTargets(makeCommand(), ac.signal);
      await flushEagerIndex();

      const existing = makeRef("button", "Existing");
      const late = makeRef("button", "Late");
      const ghost = makeRef("button", "Ghost");

      await indexed!.bind([
        ["e1", existing],
        ["e2", late],
        ["e3", ghost],
      ]);

      const firstToken = existing.anchor?.token;
      const freshToken = late.anchor?.token;
      expect(firstToken).toEqual(expect.any(String));
      expect(freshToken).toEqual(expect.any(String));
      expect(freshToken).not.toBe(firstToken);

      // Unconfirmed unseen ref keeps the original token so it cannot authorize a late replacement
      expect(ghost.anchor?.token).toBe(firstToken);

      expect(mockIndexDocument).toHaveBeenNthCalledWith(1, expect.anything(), "frame-main", freshToken, firstToken);
      expect(mockIndexClosedRoots).toHaveBeenCalledWith(expect.anything(), "frame-main", freshToken, ac.signal, false);
      expect(mockIndexDocument).toHaveBeenNthCalledWith(2, expect.anything(), "frame-main", freshToken);
    });

    it("scans only the focused host when counts already satisfy local refs but page.focusHost is true", async () => {
      createFakeCdp();
      mockInspectFrame.mockResolvedValue({
        page: pageSummary({
          counts: { field: 1 },
          focusHost: true,
          actions: [controlKey("field", "OTP")],
        }),
        roots: [],
        boxes: [],
      });

      const ac = new AbortController();
      const indexed = await indexTargets(makeCommand(), ac.signal);
      await flushEagerIndex();
      const otp = makeRef("textbox", "OTP");
      await indexed!.bind([["e1", otp]]);

      expect(mockIndexDocument).not.toHaveBeenCalled();
      expect(mockIndexClosedRoots).toHaveBeenCalledTimes(1);
      expect(mockIndexClosedRoots).toHaveBeenCalledWith(
        expect.anything(),
        "frame-main",
        otp.fieldAnchor?.token,
        ac.signal,
        true,
      );
    });
  });

  describe("iframe indexing, fast paths, and observation security invariants", () => {
    it("binds named iframes directly from prepared FrameBoxes without calling boundingbox or frameTargets", async () => {
      createFakeCdp();
      const boxA: FrameBox = {
        owner: 101,
        name: "Checkout",
        rect: [0, 0, 300, 200],
        counts: { button: 1 },
        actions: [controlKey("button", "Pay")],
        roots: [],
      };
      const boxB: FrameBox = {
        owner: 202,
        name: "Help",
        rect: [320, 0, 200, 200],
        counts: { link: 1 },
        actions: [controlKey("link", "FAQ")],
        roots: [],
      };
      mockInspectFrame.mockResolvedValue({
        page: pageSummary({ counts: { button: 1 }, actions: [controlKey("button", "Close")] }),
        roots: [],
        boxes: [boxA, boxB],
      });

      const command = makeCommand();
      const ac = new AbortController();
      const indexed = await indexTargets(command, ac.signal);
      await flushEagerIndex();

      const close = makeRef("button", "Close");
      const frameA = makeRef("iframe", "Checkout");
      const pay = makeRef("button", "Pay", { inFrame: true, frameRef: "e2" });
      const frameB = makeRef("iframe", "Help");
      const faq = makeRef("link", "FAQ", { inFrame: true, frameRef: "e4" });

      await indexed!.bind([
        ["e1", close],
        ["e2", frameA],
        ["e3", pay],
        ["e4", frameB],
        ["e5", faq],
      ]);

      expect(mockPrepareFrames).toHaveBeenCalledTimes(1);
      expect(command).not.toHaveBeenCalled();
      expect(mockFrameTargets).not.toHaveBeenCalled();
      expect(mockIndexFrameOwners).not.toHaveBeenCalled();

      expect(pay.anchor).toEqual({
        tab: "tab-1",
        loader: "loader-1",
        token: close.anchor?.token,
        path: [101],
      });
      expect(faq.anchor).toEqual({
        tab: "tab-1",
        loader: "loader-1",
        token: close.anchor?.token,
        path: [202],
      });
    });

    it("matches unnamed iframes via cached boundingbox with <0.5px tolerance and skips out-of-tolerance boxes", async () => {
      createFakeCdp();
      const boxA: FrameBox = {
        owner: 11,
        name: "",
        rect: [10, 20, 400, 300],
        counts: { button: 1 },
        actions: [controlKey("button", "Approve")],
        roots: [],
      };
      const boxB: FrameBox = {
        owner: 22,
        name: "",
        rect: [450, 20, 400, 300],
        counts: { button: 1 },
        actions: [controlKey("button", "Reject")],
        roots: [],
      };
      mockInspectFrame.mockResolvedValue({
        page: pageSummary(),
        roots: [],
        boxes: [boxA, boxB],
      });
      // Because e3's rect is 0.5px off (not <0.5), initial frameObservation is incomplete and triggers a fresh indexFrameOwners read.
      mockIndexFrameOwners.mockResolvedValue([boxA, boxB]);

      const command = makeCommand({
        // Within 0.5px tolerance (max diff = 0.4)
        e1: { x: 10.4, y: 19.7, width: 400.2, height: 299.6 },
        // Outside 0.5px tolerance (diff = 0.5 exact is NOT < 0.5)
        e3: { x: 450.5, y: 20, width: 400, height: 300 },
      });
      const ac = new AbortController();
      const indexed = await indexTargets(command, ac.signal);
      await flushEagerIndex();

      const frame1 = makeRef("iframe", "");
      const approve = makeRef("button", "Approve", { inFrame: true, frameRef: "e1" });
      const frame2 = makeRef("iframe", "");
      const reject = makeRef("button", "Reject", { inFrame: true, frameRef: "e3" });

      await indexed!.bind([
        ["e1", frame1],
        ["e2", approve],
        ["e3", frame2],
        ["e4", reject],
      ]);

      // Position lookups for e1 and e3 are memoized across frameObservation and owner matching
      const calls = (command as ReturnType<typeof vi.fn>).mock.calls.map(([body]) => body);
      expect(calls).toEqual([
        { action: "boundingbox", selector: "@e1" },
        { action: "boundingbox", selector: "@e3" },
      ]);

      expect(approve.anchor?.path).toEqual([11]);
      // e3 never matched any FrameBox within <0.5px so reject keeps its initial main-frame anchor without a frame path
      expect(reject.anchor?.path).toBeUndefined();
    });

    it("uses the single-owner single-group shortcut without invoking boundingbox", async () => {
      createFakeCdp();
      mockInspectFrame.mockResolvedValue({ page: pageSummary(), roots: [], boxes: [] });
      mockIndexFrameOwners.mockResolvedValue([
        {
          owner: 707,
          name: "",
          rect: [0, 0, 100, 100],
          counts: { field: 1 },
          actions: [controlKey("field", "Card")],
          roots: [],
        },
      ]);

      const command = makeCommand();
      const ac = new AbortController();
      const indexed = await indexTargets(command, ac.signal);

      const frame = makeRef("iframe", "");
      const card = makeRef("textbox", "Card", { inFrame: true, frameRef: "e1" });
      await indexed!.bind([
        ["e1", frame],
        ["e2", card],
      ]);

      expect(command).not.toHaveBeenCalled();
      expect(card.fieldAnchor?.path).toEqual([707]);
    });

    it("rotates iframe token on incomplete prepared observation and blocks an already-observed ref from binding to a different owner", async () => {
      createFakeCdp();
      // Prepared observation saw "Keep" only in owner 101 and did not see "Fresh" yet
      mockInspectFrame.mockResolvedValue({
        page: pageSummary(),
        roots: [],
        boxes: [
          {
            owner: 101,
            name: "Panel",
            rect: [0, 0, 300, 200],
            counts: { button: 1 },
            actions: [controlKey("button", "Keep")],
            roots: [],
          },
        ],
      });
      // Re-reading owners after token rotation reports owner 999 under the same name "Panel"
      // with both "Keep" (spoofed replacement) and "Fresh" (newly confirmed), plus owner 101 for a second frame.
      mockIndexFrameOwners.mockResolvedValue([
        {
          owner: 999,
          name: "Panel",
          rect: [0, 0, 300, 200],
          counts: { button: 3 },
          actions: [controlKey("button", "Keep"), controlKey("button", "Fresh")],
          roots: [],
        },
      ]);

      const ac = new AbortController();
      const indexed = await indexTargets(makeCommand(), ac.signal);
      await flushEagerIndex();

      const frame = makeRef("iframe", "Panel");
      const keep = makeRef("button", "Keep", { inFrame: true, frameRef: "e1" });
      const fresh = makeRef("button", "Fresh", { inFrame: true, frameRef: "e1" });
      const unconfirmed = makeRef("button", "UnseenStill", { inFrame: true, frameRef: "e1" });

      await indexed!.bind([
        ["e1", frame],
        ["e2", keep],
        ["e3", fresh],
        ["e4", unconfirmed],
      ]);

      expect(mockIndexFrameOwners).toHaveBeenCalledTimes(1);
      const [, parentId, freshToken, includePage, firstToken] = mockIndexFrameOwners.mock.calls[0]!;
      expect(parentId).toBe("frame-main");
      expect(includePage).toBe(false);
      expect(firstToken).toEqual(expect.any(String));
      expect(freshToken).not.toBe(firstToken);

      // "Keep" was observed in owner 101, so owner 999 must NOT replace its binding
      expect(keep.anchor?.path).toBeUndefined();
      expect(keep.anchor?.token).toBe(firstToken);

      // "Fresh" was confirmed in the re-read and receives the rotated token
      expect(fresh.anchor).toEqual({
        tab: "tab-1",
        loader: "loader-1",
        token: freshToken,
        path: [999],
      });

      // "UnseenStill" was not in latest actions, so it binds to path [999] with firstToken (never freshToken)
      expect(unconfirmed.anchor).toEqual({
        tab: "tab-1",
        loader: "loader-1",
        token: firstToken,
        path: [999],
      });
    });

    it("falls back to frameOwners, frameTargets, indexIsolatedFrame, and closed-root scan when owner boxes are unknown or lack counts", async () => {
      const cdp = createFakeCdp();
      mockInspectFrame.mockResolvedValue({ page: pageSummary(), roots: [], boxes: [] });
      mockIndexFrameOwners.mockResolvedValue([]);
      mockFrameOwners.mockResolvedValue([501, 502]);
      mockFrameTargets.mockResolvedValue([
        { frameId: "child-frame-1", session: cdp.session, frameOwner: 501 },
      ]);
      // indexIsolatedFrame returns missing button count + focusHost -> triggers indexClosedRoots
      mockIndexIsolatedFrame.mockResolvedValue(pageSummary({
        counts: {},
        focusHost: true,
        actions: [],
      }));

      const box = { x: 20, y: 30, width: 500, height: 400 };
      const command = makeCommand({ e1: box });
      const ac = new AbortController();
      const indexed = await indexTargets(command, ac.signal);

      const frame = makeRef("iframe", "CrossOrigin");
      const submit = makeRef("button", "Submit", { inFrame: true, frameRef: "e1" });

      await indexed!.bind([
        ["e1", frame],
        ["e2", submit],
      ]);

      expect(mockFrameOwners).toHaveBeenCalledWith(expect.anything(), "frame-main");
      expect(mockFrameTargets).toHaveBeenCalledWith(expect.anything(), [501, 502], box, "frame-main");
      expect(mockIndexIsolatedFrame).toHaveBeenCalledWith(
        expect.anything(),
        cdp.session,
        "child-frame-1",
        submit.anchor?.token,
        [submit],
        undefined,
      );
      expect(mockIndexClosedRoots).toHaveBeenCalledWith(
        expect.anything(),
        "child-frame-1",
        submit.anchor?.token,
        ac.signal,
        false,
      );
      expect(submit.anchor?.path).toEqual([501]);
    });

    it("re-runs indexDocument after closed-root recovery inside an isolated frame when firstToken is active", async () => {
      const cdp = createFakeCdp();
      // Prepared box has no counts/actions for "Reveal" -> incomplete observation -> firstToken active
      mockInspectFrame.mockResolvedValue({
        page: pageSummary(),
        roots: [],
        boxes: [
          {
            owner: 601,
            name: "Isolated",
            rect: [0, 0, 200, 150],
            roots: [],
          },
        ],
      });
      mockIndexFrameOwners.mockResolvedValue([
        {
          owner: 601,
          name: "Isolated",
          rect: [0, 0, 200, 150],
          roots: [],
        },
      ]);
      mockFrameTargets.mockResolvedValue([
        { frameId: "iso-frame", session: cdp.session, frameOwner: 601 },
      ]);
      mockIndexIsolatedFrame.mockResolvedValue(pageSummary({ counts: {}, actions: [] }));
      mockIndexDocument.mockResolvedValue(pageSummary({
        counts: { button: 1 },
        actions: [controlKey("button", "Reveal")],
      }));

      const ac = new AbortController();
      const indexed = await indexTargets(makeCommand(), ac.signal);
      await flushEagerIndex();

      const frame = makeRef("iframe", "Isolated");
      const reveal = makeRef("button", "Reveal", { inFrame: true, frameRef: "e1" });
      await indexed!.bind([
        ["e1", frame],
        ["e2", reveal],
      ]);

      const isolatedToken = mockIndexIsolatedFrame.mock.calls[0]?.[3];
      const firstToken = mockIndexIsolatedFrame.mock.calls[0]?.[5];
      expect(isolatedToken).toEqual(expect.any(String));
      expect(firstToken).toEqual(expect.any(String));
      expect(isolatedToken).not.toBe(firstToken);

      expect(mockIndexClosedRoots).toHaveBeenCalledWith(expect.anything(), "iso-frame", isolatedToken, ac.signal, false);
      expect(mockIndexDocument).toHaveBeenCalledWith(expect.anything(), "iso-frame", isolatedToken);
      expect(reveal.anchor).toEqual({
        tab: "tab-1",
        loader: "loader-1",
        token: isolatedToken,
        path: [601],
      });
    });

    it("recursively indexes nested iframes, builds multi-hop paths, and forwards prepared children", async () => {
      const cdp = createFakeCdp();
      const innerPrepared: FrameBox = {
        owner: 2002,
        name: "Inner",
        rect: [5, 5, 100, 80],
        counts: { button: 1 },
        actions: [controlKey("button", "DeepClick")],
        roots: [],
      };
      const outerPrepared: FrameBox = {
        owner: 1001,
        name: "Outer",
        rect: [0, 0, 400, 300],
        counts: {},
        actions: [],
        roots: [],
        children: [innerPrepared],
        target: { frameId: "outer-frame", session: cdp.session, frameOwner: 1001 },
      };
      mockInspectFrame.mockResolvedValue({
        page: pageSummary(),
        roots: [],
        boxes: [outerPrepared],
      });

      const ac = new AbortController();
      const indexed = await indexTargets(makeCommand(), ac.signal);
      await flushEagerIndex();

      const outer = makeRef("iframe", "Outer");
      const inner = makeRef("iframe", "Inner", { inFrame: true, frameRef: "e1" });
      const deep = makeRef("button", "DeepClick", { inFrame: true, frameRef: "e2" });

      await indexed!.bind([
        ["e1", outer],
        ["e2", inner],
        ["e3", deep],
      ]);

      // Outer target came straight from prepared box.target and inner matched prepared.children
      expect(mockFrameTargets).not.toHaveBeenCalled();
      expect(mockIndexFrameOwners).not.toHaveBeenCalled();
      expect(deep.anchor).toEqual({
        tab: "tab-1",
        loader: "loader-1",
        token: expect.any(String),
        path: [1001, 2002],
      });
    });

    it("enforces OWNER_LIMIT, FRAME_LIMIT open budget, and FRAME_LIMIT recursion depth", async () => {
      const cdp = createFakeCdp();
      mockInspectFrame.mockResolvedValue({ page: pageSummary(), roots: [], boxes: [] });

      // 1) OWNER_LIMIT (48): 49 iframe groups aborts iframe indexing before calling indexFrameOwners
      const ac1 = new AbortController();
      const overOwner = await indexTargets(makeCommand(), ac1.signal);
      const manyEntries: Array<[string, NativeRef]> = [];
      for (let i = 0; i <= OWNER_LIMIT; i++) {
        const frameId = `f${i}`;
        manyEntries.push([frameId, makeRef("iframe", `Frame ${i}`)]);
        manyEntries.push([`b${i}`, makeRef("button", `Act ${i}`, { inFrame: true, frameRef: frameId })]);
      }
      await overOwner!.bind(manyEntries);
      expect(mockIndexFrameOwners).not.toHaveBeenCalled();
      expect(mockFrameOwners).not.toHaveBeenCalled();

      // 2) FRAME_LIMIT open budget (12): 14 isolated frames only open 12 targets
      vi.clearAllMocks();
      createFakeCdp();
      mockInspectFrame.mockResolvedValue({ page: pageSummary(), roots: [], boxes: [] });
      const boxes: FrameBox[] = [];
      const entries: Array<[string, NativeRef]> = [];
      for (let i = 1; i <= FRAME_LIMIT + 2; i++) {
        boxes.push({
          owner: i,
          name: `Box${i}`,
          rect: [i * 10, 0, 50, 50],
          roots: [],
        });
        entries.push([`f${i}`, makeRef("iframe", `Box${i}`)]);
        entries.push([`b${i}`, makeRef("button", `Click${i}`, { inFrame: true, frameRef: `f${i}` })]);
      }
      mockIndexFrameOwners.mockResolvedValue(boxes);
      mockFrameTargets.mockImplementation(async (_frames: FrameTree, owners: number[]) => [
        { frameId: `frame-${owners[0]}`, session: cdp.session, frameOwner: owners[0]! },
      ]);
      mockIndexIsolatedFrame.mockResolvedValue(pageSummary({ counts: { button: 1 }, actions: [] }));

      const ac2 = new AbortController();
      const budgeted = await indexTargets(makeCommand(), ac2.signal);
      await budgeted!.bind(entries);

      expect(mockFrameTargets).toHaveBeenCalledTimes(FRAME_LIMIT);
      const boundCount = entries
        .filter(([, ref]) => ref.role === "button")
        .filter(([, ref]) => Array.isArray(ref.anchor?.path)).length;
      expect(boundCount).toBe(FRAME_LIMIT);

      // 3) FRAME_LIMIT recursion depth (12): a 13-deep iframe chain stops descending at depth 12
      vi.clearAllMocks();
      const cdp3 = createFakeCdp();
      mockInspectFrame.mockResolvedValue({ page: pageSummary(), roots: [], boxes: [] });
      mockIndexFrameOwners.mockImplementation(async (_frames: FrameTree, parentId: string) => {
        const depth = parentId === "frame-main" ? 1 : Number(parentId.replace("depth-", "")) + 1;
        return [
          {
            owner: 100 + depth,
            name: `Level${depth}`,
            rect: [0, 0, 100, 100],
            counts: {},
            actions: [],
            roots: [],
            target: { frameId: `depth-${depth}`, session: cdp3.session, frameOwner: 100 + depth },
          },
        ];
      });

      const deepEntries: Array<[string, NativeRef]> = [];
      for (let d = 1; d <= FRAME_LIMIT + 1; d++) {
        deepEntries.push([
          `df${d}`,
          makeRef("iframe", `Level${d}`, d === 1 ? {} : { inFrame: true, frameRef: `df${d - 1}` }),
        ]);
      }
      const leaf = makeRef("button", "Leaf", { inFrame: true, frameRef: `df${FRAME_LIMIT + 1}` });
      deepEntries.push(["leaf", leaf]);

      const ac3 = new AbortController();
      const deepIndex = await indexTargets(makeCommand(), ac3.signal);
      await deepIndex!.bind(deepEntries);

      // Depth 1..12 indexed via indexFrameOwners; depth 13 hits path.length >= FRAME_LIMIT and returns early
      expect(mockIndexFrameOwners).toHaveBeenCalledTimes(FRAME_LIMIT);
      expect(leaf.anchor?.path).toBeUndefined();
    });
  });
});
