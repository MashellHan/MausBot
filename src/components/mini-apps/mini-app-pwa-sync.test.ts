import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MiniAppBootstrapResponse, MiniAppDocument, MiniAppState, MiniAppSummary } from "../../../shared/mini-apps";
import { MiniAppClientCache } from "./mini-app-client-cache";
import type { CachedMiniAppBundle } from "./mini-app-pwa-idb";

const {
  apiMock,
  fetchMiniAppBootstrapMock,
  applyMiniAppBootstrapInitialDataMock,
  readCachedMiniAppInventoryMock,
  writeCachedMiniAppInventoryMock,
  readCachedMiniAppBundleMock,
  hydrateMiniAppBundleIntoCacheMock,
  writeCachedMiniAppDocumentMock,
  writeCachedMiniAppStateMock,
} = vi.hoisted(() => ({
  apiMock: vi.fn(),
  fetchMiniAppBootstrapMock: vi.fn(),
  applyMiniAppBootstrapInitialDataMock: vi.fn(),
  readCachedMiniAppInventoryMock: vi.fn(),
  writeCachedMiniAppInventoryMock: vi.fn(async () => undefined),
  readCachedMiniAppBundleMock: vi.fn(),
  hydrateMiniAppBundleIntoCacheMock: vi.fn(),
  writeCachedMiniAppDocumentMock: vi.fn(async () => undefined),
  writeCachedMiniAppStateMock: vi.fn(async () => undefined),
}));

vi.mock("@/state/store", async () => {
  const { ApiError } = await import("@/state/api");
  return { api: apiMock, ApiError };
});

vi.mock("./mini-app-bootstrap", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mini-app-bootstrap")>();
  return {
    ...actual,
    fetchMiniAppBootstrap: fetchMiniAppBootstrapMock,
    applyMiniAppBootstrapInitialData: applyMiniAppBootstrapInitialDataMock,
  };
});

vi.mock("./mini-app-pwa-idb", () => ({
  readCachedMiniAppInventory: readCachedMiniAppInventoryMock,
  writeCachedMiniAppInventory: writeCachedMiniAppInventoryMock,
  readCachedMiniAppBundle: readCachedMiniAppBundleMock,
  hydrateMiniAppBundleIntoCache: hydrateMiniAppBundleIntoCacheMock,
  writeCachedMiniAppDocument: writeCachedMiniAppDocumentMock,
  writeCachedMiniAppState: writeCachedMiniAppStateMock,
}));

import { ApiError } from "@/state/api";
import { runPwaMiniAppsSync, type PwaMiniAppsSyncContext } from "./mini-app-pwa-sync";

function makeSummary(id: string, status: "active" | "archived" = "active"): MiniAppSummary {
  return {
    id,
    slug: id,
    title: id,
    description: "",
    status,
    revision: 1,
    templateVersion: 1,
    createdAt: 1,
    updatedAt: 2,
  } as unknown as MiniAppSummary;
}

function makeDoc(id = "app-1", revision = 2, templateVersion = 1): MiniAppDocument {
  return {
    app: { ...makeSummary(id), revision, templateVersion },
    html: "<html></html>",
    bindings: [],
  } as unknown as MiniAppDocument;
}

function makeState(appId = "app-1", revision = 2, templateVersion = 1): MiniAppState {
  return {
    appId,
    status: "active",
    revision,
    templateVersion,
    data: [{ datasetId: "ds-1", revision: 4 }],
  } as unknown as MiniAppState;
}

function makeContext(overrides: Partial<PwaMiniAppsSyncContext> = {}) {
  const clientCache = new MiniAppClientCache();
  let apps: MiniAppSummary[] | null = null;
  let doc: MiniAppDocument | null = null;
  let state: MiniAppState | null = null;
  const controller = new AbortController();

  const ctx: PwaMiniAppsSyncContext = {
    scopeKey: "scope-1",
    clientCache,
    target: null,
    signal: controller.signal,
    isActive: () => true,
    isCurrentTarget: (appId) => appId === ctx.target,
    getApps: () => apps,
    setApps: vi.fn((next) => { apps = next; }),
    getDocument: () => doc,
    getState: () => state,
    setDocumentAndState: vi.fn((nextDoc, nextState) => { doc = nextDoc; state = nextState; }),
    onInventoryMissingTarget: vi.fn(),
    onTargetHydratedFromIdb: vi.fn(),
    onAppsReadyForGrid: vi.fn(),
    onUnauthorized: vi.fn(),
    onSmallInventory: vi.fn(),
    changedDuringReadMessage: () => "Changed during read",
    ...overrides,
  };
  return { ctx, clientCache, controller, getDoc: () => doc, getState: () => state };
}

describe("src/components/mini-apps/mini-app-pwa-sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readCachedMiniAppInventoryMock.mockResolvedValue(null);
    readCachedMiniAppBundleMock.mockResolvedValue(null);
  });

  it("in grid mode (target=null), hydrates IDB inventory first while fetching network inventory, filters active apps, and signals small inventory", async () => {
    const idbApps = [makeSummary("cached-1")];
    let resolveNetwork!: (value: { apps: MiniAppSummary[] }) => void;
    apiMock.mockImplementationOnce(() => new Promise((resolve) => { resolveNetwork = resolve; }));
    readCachedMiniAppInventoryMock.mockResolvedValueOnce(idbApps);

    const { ctx, clientCache } = makeContext({ target: null });
    const pending = runPwaMiniAppsSync(ctx);
    await Promise.resolve();
    await Promise.resolve();

    // IDB hydrated before network returned
    expect(ctx.setApps).toHaveBeenCalledWith(idbApps);
    expect(clientCache.getInventory()).toEqual(idbApps);

    const freshActive = makeSummary("live-1", "active");
    const archived = makeSummary("old-2", "archived");
    resolveNetwork({ apps: [freshActive, archived] });
    await pending;

    expect(ctx.setApps).toHaveBeenLastCalledWith([freshActive]);
    expect(writeCachedMiniAppInventoryMock).toHaveBeenCalledWith("scope-1", [freshActive]);
    expect(ctx.onSmallInventory).toHaveBeenCalledTimes(1);
    expect(ctx.onAppsReadyForGrid).toHaveBeenCalledWith([freshActive]);
  });

  it("hydrates target bundle from IDB before bootstrap settles, then applies bootstrap initial data and persists updated state/doc", async () => {
    const cachedDoc = makeDoc("app-1", 2, 1);
    const cachedState = makeState("app-1", 2, 1);
    const idbBundle: CachedMiniAppBundle = {
      inventory: [makeSummary("app-1"), makeSummary("app-2")],
      document: { doc: cachedDoc, etag: '"etag-2"', savedAt: 1000 },
      state: cachedState,
      queries: [],
      kv: [],
      dashboards: [],
    };

    let resolveBootstrap!: (value: MiniAppBootstrapResponse) => void;
    fetchMiniAppBootstrapMock.mockImplementationOnce(() => new Promise((resolve) => { resolveBootstrap = resolve; }));
    readCachedMiniAppBundleMock.mockResolvedValueOnce(idbBundle);
    apiMock.mockResolvedValueOnce({ apps: [makeSummary("app-1"), makeSummary("app-2")] });

    const { ctx, clientCache } = makeContext({ target: "app-1" });
    const run = runPwaMiniAppsSync(ctx);
    await Promise.resolve();
    await Promise.resolve();

    // IDB bundle immediately painted matching doc+state before bootstrap resolved
    expect(hydrateMiniAppBundleIntoCacheMock).toHaveBeenCalledWith(idbBundle, "app-1", cachedState, clientCache);
    expect(ctx.setDocumentAndState).toHaveBeenCalledWith(cachedDoc, cachedState);
    expect(ctx.onTargetHydratedFromIdb).toHaveBeenCalledTimes(1);

    // Bootstrap answers with newer revision 3
    const nextDoc = makeDoc("app-1", 3, 1);
    const nextState = makeState("app-1", 3, 1);
    resolveBootstrap({
      state: nextState,
      document: nextDoc,
      etag: '"etag-3"',
      notModified: false,
    });
    await run;

    expect(applyMiniAppBootstrapInitialDataMock).toHaveBeenCalledWith(
      expect.objectContaining({ appId: "app-1", state: nextState, scopeKey: "scope-1" }),
    );
    expect(clientCache.getDocument("app-1", 3, 1)).toEqual(nextDoc);
    expect(writeCachedMiniAppDocumentMock).toHaveBeenCalledWith("scope-1", nextDoc, '"etag-3"');
    expect(writeCachedMiniAppStateMock).toHaveBeenCalledWith("scope-1", nextState);
    expect(ctx.setDocumentAndState).toHaveBeenLastCalledWith(nextDoc, nextState);
    expect(ctx.onInventoryMissingTarget).not.toHaveBeenCalled();
  });

  it("fetches document directly when bootstrap omits it and throws changedDuringReadMessage on revision mismatch", async () => {
    const nextState = makeState("app/special", 5, 1);
    fetchMiniAppBootstrapMock.mockResolvedValueOnce({
      state: nextState,
      document: null,
      notModified: false,
      etag: '"etag-5"',
    });
    apiMock
      .mockResolvedValueOnce({ apps: [makeSummary("other-app")] }) // inventory missing target
      .mockResolvedValueOnce(makeDoc("app/special", 6, 1)); // mismatched doc revision 6 != 5

    const { ctx } = makeContext({ target: "app/special", scopeKey: null });
    await expect(runPwaMiniAppsSync(ctx)).rejects.toThrow("Changed during read");

    expect(apiMock).toHaveBeenCalledWith("/api/mini-apps/app%2Fspecial", {
      background: true,
      signal: ctx.signal,
      timeoutMs: 10_000,
    });
    expect(ctx.onInventoryMissingTarget).toHaveBeenCalledTimes(1);
    expect(ctx.setDocumentAndState).not.toHaveBeenCalled();
  });

  it("reuses known document on 304 notModified, writes back state when unchanged, and invokes onUnauthorized on inventory 401/403", async () => {
    const doc = makeDoc("app-1", 2, 1);
    const state = makeState("app-1", 2, 1);
    const { ctx, clientCache } = makeContext({ target: "app-1" });
    clientCache.setDocument(doc, '"etag-2"');
    clientCache.setState(state);

    fetchMiniAppBootstrapMock.mockResolvedValueOnce({
      state,
      document: null,
      notModified: true,
      etag: '"etag-2"',
    });
    apiMock.mockRejectedValueOnce(new ApiError("Unauthorized", 401));

    await runPwaMiniAppsSync(ctx);

    expect(ctx.setDocumentAndState).toHaveBeenCalledWith(doc, state);
    expect(ctx.onUnauthorized).toHaveBeenCalledTimes(1);
    // Second sync when ctx already holds same doc & state skips setDocumentAndState and only refreshes cache/IDB
    (ctx.setDocumentAndState as ReturnType<typeof vi.fn>).mockClear();
    fetchMiniAppBootstrapMock.mockResolvedValueOnce({
      state,
      document: null,
      notModified: true,
      etag: '"etag-2b"',
    });
    apiMock.mockResolvedValueOnce({ apps: [makeSummary("app-1"), makeSummary("app-2")] });

    await runPwaMiniAppsSync(ctx);
    expect(ctx.setDocumentAndState).not.toHaveBeenCalled();
    expect(writeCachedMiniAppStateMock).toHaveBeenCalledWith("scope-1", state);
  });

  it("aborts cleanly without mutating state when target switches or context becomes inactive mid-flight", async () => {
    let active = true;
    const { ctx } = makeContext({
      target: "app-1",
      isActive: () => active,
      isCurrentTarget: () => false,
    });
    fetchMiniAppBootstrapMock.mockResolvedValueOnce({
      state: makeState("app-1", 2, 1),
      document: makeDoc("app-1", 2, 1),
      notModified: false,
      etag: '"etag-2"',
    });
    apiMock.mockResolvedValueOnce({ apps: [] });

    await runPwaMiniAppsSync(ctx);
    expect(ctx.setDocumentAndState).not.toHaveBeenCalled();
    expect(ctx.onInventoryMissingTarget).not.toHaveBeenCalled();

    active = false;
    await runPwaMiniAppsSync({ ...ctx, target: null });
    expect(ctx.onAppsReadyForGrid).not.toHaveBeenCalled();
  });

  it("still hydrates offline IDB cache when bootstrap rejects immediately (Failed to fetch) before IDB resolves", async () => {
    const cachedDoc = makeDoc("app-1", 2, 1);
    const cachedState = makeState("app-1", 2, 1);
    const idbBundle: CachedMiniAppBundle = {
      inventory: [makeSummary("app-1"), makeSummary("app-2")],
      document: { doc: cachedDoc, etag: '"etag-2"', savedAt: 1000 },
      state: cachedState,
      queries: [],
      kv: [],
      dashboards: [],
    };

    let resolveIdb!: (value: CachedMiniAppBundle) => void;
    readCachedMiniAppBundleMock.mockImplementationOnce(() => new Promise((resolve) => { resolveIdb = resolve; }));
    fetchMiniAppBootstrapMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    apiMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    const { ctx, clientCache } = makeContext({ target: "app-1" });
    const run = runPwaMiniAppsSync(ctx);
    await Promise.resolve();
    await Promise.resolve();

    // IDB finishes after the immediate network rejection.
    resolveIdb(idbBundle);
    await expect(run).rejects.toThrow("Failed to fetch");

    expect(ctx.setApps).toHaveBeenCalledWith(idbBundle.inventory);
    expect(clientCache.getDocument("app-1", 2, 1)).toEqual(cachedDoc);
    expect(clientCache.getState("app-1")).toEqual(cachedState);
    expect(hydrateMiniAppBundleIntoCacheMock).toHaveBeenCalledWith(idbBundle, "app-1", cachedState, clientCache);
    expect(ctx.setDocumentAndState).toHaveBeenCalledTimes(1);
    expect(ctx.setDocumentAndState).toHaveBeenCalledWith(cachedDoc, cachedState);
    expect(ctx.onTargetHydratedFromIdb).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 404])("does not hydrate IDB fallback when bootstrap rejects with terminal ApiError %d", async (status) => {
    const cachedDoc = makeDoc("app-1", 2, 1);
    const cachedState = makeState("app-1", 2, 1);
    const idbBundle: CachedMiniAppBundle = {
      inventory: [makeSummary("app-1")],
      document: { doc: cachedDoc, etag: '"etag-2"', savedAt: 1000 },
      state: cachedState,
      queries: [],
      kv: [],
      dashboards: [],
    };

    let resolveIdb!: (value: CachedMiniAppBundle) => void;
    readCachedMiniAppBundleMock.mockImplementationOnce(() => new Promise((resolve) => { resolveIdb = resolve; }));
    fetchMiniAppBootstrapMock.mockRejectedValueOnce(new ApiError(`HTTP ${status}`, status));
    apiMock.mockRejectedValueOnce(new ApiError(`HTTP ${status}`, status));

    const { ctx, clientCache } = makeContext({ target: "app-1" });
    await expect(runPwaMiniAppsSync(ctx)).rejects.toThrow(`HTTP ${status}`);

    // Late IDB resolution after terminal failure must not overwrite or resurrect state.
    resolveIdb(idbBundle);
    await Promise.resolve();
    await Promise.resolve();

    expect(clientCache.getLatestDocument("app-1")).toBeNull();
    expect(ctx.setDocumentAndState).not.toHaveBeenCalled();
    expect(ctx.onTargetHydratedFromIdb).not.toHaveBeenCalled();
  });

  it("does not block first paint on a hung IDB bundle when bootstrap already returns matching document and complete initial data", async () => {
    const nextDoc = makeDoc("app-1", 3, 1);
    const nextState = makeState("app-1", 3, 1);
    // Simulate a hung IDB read that never resolves.
    readCachedMiniAppBundleMock.mockImplementationOnce(() => new Promise(() => {}));
    fetchMiniAppBootstrapMock.mockResolvedValueOnce({
      state: nextState,
      document: nextDoc,
      etag: '"etag-3"',
      notModified: false,
      initialQueries: [
        {
          queryId: "summary",
          datasetId: "ds-1",
          dataRevision: 4,
          result: { columns: [], rows: [], revision: 4 },
        },
      ],
      initialKv: { revision: 3, namespaces: {} },
    });
    apiMock.mockResolvedValueOnce({ apps: [makeSummary("app-1"), makeSummary("app-2")] });

    const { ctx, clientCache } = makeContext({ target: "app-1" });
    await runPwaMiniAppsSync(ctx);

    expect(ctx.setDocumentAndState).toHaveBeenCalledWith(nextDoc, nextState);
    expect(clientCache.getDocument("app-1", 3, 1)).toEqual(nextDoc);
    expect(applyMiniAppBootstrapInitialDataMock).toHaveBeenCalledTimes(1);
  });
});
