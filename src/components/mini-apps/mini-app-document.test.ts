// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_PROTOCOL_VERSION } from "../../../shared/app";
import { MAUS_MINI_APP_UI_CSS } from "../../../shared/mini-app-ui-kit";
import type { MiniAppDataBinding } from "../../../shared/mini-app-data";
import type { MiniAppDocument, MiniAppSummary } from "../../../shared/mini-apps";
import { GITHUB_ACTIVITY_APP_ID } from "./github-activity-host";
import { isCustomLocalMiniApp, MINI_APP_CSP, miniAppFrameDocument } from "./mini-app-document";

interface MausAppRuntimeApi {
  version: number;
  sdkVersion: number;
  rpc(method: string, params?: Record<string, unknown>): Promise<unknown>;
  query(queryId: string, parameters?: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
  queryBatch(items: unknown): Promise<unknown>;
  dashboard: {
    read(selection?: unknown): Promise<unknown>;
    openAgentEditor?(selection?: unknown): Promise<unknown>;
  };
  storage: {
    get(keys?: unknown, namespace?: string): Promise<unknown>;
    set(entries?: Record<string, unknown>, namespace?: string): Promise<unknown>;
    delete(keys?: unknown, namespace?: string): Promise<unknown>;
  };
  meta: {
    capabilities: readonly string[];
    responsibleBotId: string | null;
    bindings: ReadonlyArray<{ id: string; datasetId: string; schema: string; table: string }>;
  };
  actions: {
    capabilities: readonly string[];
    responsibleBotId: string | null;
    bindings: ReadonlyArray<{ id: string; datasetId: string; schema: string; table: string }>;
    can(kindOrCap: string, target?: unknown): boolean;
    invoke(action: Record<string, unknown>, requestKey?: string): Promise<unknown>;
  };
  onDataChanged(listener: (info?: unknown) => void): () => void;
  onVisibilityChanged(listener: (info: { visible: boolean }) => void): () => void;
  openSource?: (url: string) => Promise<void>;
  setSelection?: (selection: { editionKey?: string | null; repo?: string | null } | null) => Promise<void>;
  onSelectionChanged?: (listener: (selection: { editionKey: string | null; repo: string | null }) => void) => () => void;
  onGithubViewChanged?: (listener: (view: string) => void) => () => void;
  readMedia?: (input: unknown) => Promise<{ blobUrl: string; mimeType: string; sha256: string }>;
  markReady?: () => Promise<void>;
  site?: {
    show(target: string, viewport: unknown, options?: { opening?: number; retry?: boolean }): Promise<unknown>;
    onStatusChanged(listener: (status: { site: string; opening: unknown; phase: unknown }) => void): () => void;
  };
  hongguo?: unknown;
}

const sampleBinding: MiniAppDataBinding = {
  id: "b-ledger",
  datasetId: "ds-1",
  source: { schema: "main", table: "entries" },
  fields: { title: { column: "title", sourceType: "text", as: "text" } },
  queries: {},
};

function makeDocument(
  appOverrides: Partial<MiniAppSummary> = {},
  docOverrides: Partial<Omit<MiniAppDocument, "app">> = {},
): MiniAppDocument {
  return {
    app: {
      id: "app-custom-1",
      slug: "budget-tracker",
      title: "Budget Tracker",
      description: "Tracks expenses",
      status: "active",
      revision: 3,
      templateVersion: 2,
      publisherBotIds: ["bot-pub-1"],
      responsibleBotId: null,
      capabilities: [],
      dashboard: null,
      dashboardIdentity: null,
      nativeKind: null,
      nativeIdentity: null,
      shippedTemplateKind: null,
      release: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_100_000,
      ...appOverrides,
    },
    html: "<!doctype html><html><body><main>Hello Mini App</main></body></html>",
    bindings: [sampleBinding],
    versions: [],
    ...docOverrides,
  };
}

function extractSdkScript(srcdoc: string): string {
  const match = srcdoc.match(/<script>(\(function \(\) \{[\s\S]*?\}\)\(\);)<\/script>/);
  if (!match) throw new Error("SDK script block not found in srcdoc");
  return match[1]!;
}

function bootSdkFromDocument(
  doc: MiniAppDocument,
  desktopOpenerAvailable = true,
  scope: Parameters<typeof miniAppFrameDocument>[2] = {},
) {
  const frameDoc = miniAppFrameDocument(doc, desktopOpenerAvailable, scope);
  const sdkSource = extractSdkScript(frameDoc.srcdoc);

  const messageHandlers: Array<(event: { source: unknown; data: unknown }) => void> = [];
  const pagehideHandlers: Array<() => void> = [];
  const posted: Array<{ message: Record<string, unknown>; targetOrigin: string }> = [];
  const parent = {
    postMessage(message: Record<string, unknown>, targetOrigin: string) {
      posted.push({ message, targetOrigin });
    },
  };
  const cssProps = new Map<string, string>();
  const attrs = new Map<string, string>();
  const rootEl = {
    lang: "",
    style: {
      colorScheme: "",
      setProperty: (name: string, value: string) => { cssProps.set(name, value); },
    },
    setAttribute: (name: string, value: string) => { attrs.set(name, value); },
  };
  const fakeWindow: Record<string, unknown> = {
    parent,
    addEventListener(type: string, handler: (...args: unknown[]) => void) {
      if (type === "message") messageHandlers.push(handler as (event: { source: unknown; data: unknown }) => void);
      if (type === "pagehide") pagehideHandlers.push(handler as () => void);
    },
  };
  const fakeDocument = { documentElement: rootEl };
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const fakeUrl = {
    createObjectURL: vi.fn(() => {
      const next = `blob:test/${createdUrls.length + 1}`;
      createdUrls.push(next);
      return next;
    }),
    revokeObjectURL: vi.fn((url: string) => {
      revokedUrls.push(url);
    }),
  };

  const runner = new Function("window", "document", "URL", sdkSource);
  runner(fakeWindow, fakeDocument, fakeUrl);

  const mausApp = fakeWindow.mausApp as MausAppRuntimeApi;
  const sendFromHost = (data: unknown, source: unknown = parent) => {
    for (const handler of messageHandlers) handler({ source, data });
  };
  const triggerPagehide = () => {
    for (const handler of pagehideHandlers) handler();
  };
  const completeInit = async (
    hostCapabilities: Record<string, unknown> = { openLinks: true },
    hostContext: Record<string, unknown> = {
      theme: "dark",
      locale: "zh-CN",
      styles: { variables: { "--color-accent": "#22cc88", ignored: "nope" } },
    },
  ) => {
    const initCall = posted.find((entry) => entry.message.method === "ui/initialize");
    if (!initCall) throw new Error("ui/initialize was not sent");
    sendFromHost({ jsonrpc: "2.0", id: initCall.message.id, result: { hostCapabilities, hostContext } });
    await Promise.resolve();
    await Promise.resolve();
  };

  return {
    frameDoc,
    mausApp,
    posted,
    parent,
    rootEl,
    cssProps,
    attrs,
    fakeUrl,
    revokedUrls,
    sendFromHost,
    triggerPagehide,
    completeInit,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isCustomLocalMiniApp and miniAppFrameDocument metadata", () => {
  it("classifies custom local apps vs built-in dashboard, native, and shipped templates", () => {
    expect(isCustomLocalMiniApp({ dashboardIdentity: null, nativeIdentity: null, shippedTemplateKind: null })).toBe(true);
    expect(isCustomLocalMiniApp({ dashboardIdentity: "usage", nativeIdentity: null, shippedTemplateKind: null })).toBe(false);
    expect(isCustomLocalMiniApp({ dashboardIdentity: null, nativeIdentity: "hongguo", shippedTemplateKind: null })).toBe(false);
    expect(isCustomLocalMiniApp({ dashboardIdentity: null, nativeIdentity: null, shippedTemplateKind: "bookkeeping" })).toBe(false);
  });

  it("enforces strict CSP, network lockdown, conditional UI kit CSS, and openLinks gating", () => {
    expect(MINI_APP_CSP).toContain("default-src 'none'");
    expect(MINI_APP_CSP).toContain("connect-src 'none'");
    expect(MINI_APP_CSP).toContain("frame-src 'none'");

    const customActive = miniAppFrameDocument(
      makeDocument({}, { html: '<meta name="maus-ui" content="1"><div>Styled</div>' }),
      true,
    );
    expect(customActive.v).toBe(1);
    expect(customActive.messageId).toBe("app-custom-1");
    expect(customActive.rev).toBe(2);
    expect(customActive.csp).toBe(MINI_APP_CSP);
    expect(customActive.network).toEqual({ connect: [], resources: [] });
    expect(customActive.can).toEqual({
      serverTools: false,
      serverResources: false,
      message: false,
      openLinks: true,
      modelContext: false,
    });
    expect(customActive.srcdoc).toContain(MAUS_MINI_APP_UI_CSS);

    const noOptInArchived = miniAppFrameDocument(makeDocument({ status: "archived" }), true);
    expect(noOptInArchived.srcdoc).not.toContain(MAUS_MINI_APP_UI_CSS);
    expect(noOptInArchived.can.openLinks).toBe(false);

    const customWithoutOpener = miniAppFrameDocument(makeDocument(), false);
    expect(customWithoutOpener.can.openLinks).toBe(false);

    const xDigest = miniAppFrameDocument(makeDocument({ shippedTemplateKind: "x_ai_digest" }), true);
    expect(xDigest.can.openLinks).toBe(true);

    const bookkeeping = miniAppFrameDocument(makeDocument({ shippedTemplateKind: "bookkeeping" }), true);
    expect(bookkeeping.can.openLinks).toBe(false);

    const agentTeamHtml = miniAppFrameDocument(
      makeDocument({
        dashboardIdentity: "agent-team",
        dashboard: {
          kind: "agent-team",
          renderer: "html",
          htmlRole: "primary",
          editableFields: ["title", "description"],
          resources: ["teams", "activity"],
        },
      }),
      true,
    );
    expect(agentTeamHtml.can.openLinks).toBe(true);

    const agentTeamNative = miniAppFrameDocument(
      makeDocument({
        dashboardIdentity: "agent-team",
        dashboard: {
          kind: "agent-team",
          renderer: "native",
          htmlRole: "fallback-only",
          editableFields: ["title", "description"],
          resources: ["teams", "activity"],
        },
      }),
      true,
    );
    expect(agentTeamNative.can.openLinks).toBe(false);
  });
});

describe("injected mausApp runtime SDK", () => {
  it("completes ui/initialize handshake, applies host theme/locale/CSS vars, and resolves query/storage/actions", async () => {
    const { mausApp, posted, rootEl, cssProps, attrs, sendFromHost, completeInit } = bootSdkFromDocument(
      makeDocument({ capabilities: ["action:dataset-write", "custom:extra"] }),
    );

    expect(mausApp.version).toBe(2);
    expect(mausApp.sdkVersion).toBe(2);
    expect(mausApp.meta.responsibleBotId).toBe("bot-pub-1");
    expect(mausApp.meta.capabilities).toEqual([
      "action:dataset-write",
      "action:dataset-append",
      "action:bot-task",
      "action:routine-run",
      "custom:extra",
    ]);
    expect(mausApp.actions.can("run-routine")).toBe(true);
    expect(mausApp.actions.can("send-bot-message")).toBe(true);
    expect(mausApp.actions.can("append-record", "ds-1")).toBe(true);
    expect(mausApp.actions.can("update-record", { bindingDatasetId: "ds-1", table: "entries" })).toBe(true);
    expect(mausApp.actions.can("delete-record", { table: "other" })).toBe(false);
    expect(mausApp.actions.can("unknown-action")).toBe(false);
    expect(mausApp.openSource).toBeUndefined();

    expect(posted).toHaveLength(1);
    expect(posted[0]!.message).toMatchObject({
      jsonrpc: "2.0",
      method: "ui/initialize",
      params: { protocolVersion: APP_PROTOCOL_VERSION },
    });

    await completeInit();
    expect(rootEl.style.colorScheme).toBe("dark");
    expect(attrs.get("data-theme")).toBe("dark");
    expect(rootEl.lang).toBe("zh-CN");
    expect(cssProps.get("--color-accent")).toBe("#22cc88");
    expect(cssProps.has("ignored")).toBe(false);
    expect(typeof mausApp.openSource).toBe("function");
    expect(posted.some((entry) => entry.message.method === "ui/notifications/initialized")).toBe(true);

    // Non-parent events are ignored.
    const onData = vi.fn();
    const unsubData = mausApp.onDataChanged(onData);
    sendFromHost({ mausMiniApp: 1, type: "data-changed" }, {});
    expect(onData).not.toHaveBeenCalled();
    sendFromHost({ jsonrpc: "2.0", method: "maus/notifications/data-changed", params: { revision: 4 } });
    expect(onData).toHaveBeenCalledWith({ revision: 4 });
    unsubData();

    // Visibility notifications catch failing listeners without breaking subsequent listeners.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const secondVis = vi.fn();
    mausApp.onVisibilityChanged(() => { throw new Error("boom"); });
    mausApp.onVisibilityChanged(secondVis);
    sendFromHost({ jsonrpc: "2.0", method: "ui/notifications/visibility-changed", params: { visible: false } });
    expect(warn).toHaveBeenCalledOnce();
    expect(secondVis).toHaveBeenCalledWith({ visible: false });

    // Query + batch validation + storage + action error mapping.
    await expect(mausApp.queryBatch("not-an-array")).rejects.toThrow(TypeError);

    const queryPromise = mausApp.query("list-entries", { limit: 10 });
    await Promise.resolve();
    await Promise.resolve();
    const queryMsg = posted.at(-1)!.message;
    expect(queryMsg).toMatchObject({ mausMiniApp: 1, type: "query", queryId: "list-entries", parameters: { limit: 10 } });
    sendFromHost({ mausMiniApp: 1, type: "query-result", id: queryMsg.id, result: { rows: [1, 2] } });
    expect(await queryPromise).toEqual({ rows: [1, 2] });

    // Multiple same-tick mausApp.query() calls coalesce into one query-batch postMessage and preserve per-item errors.
    const batchBefore = posted.length;
    const pA = mausApp.query("q-a", { range: "7d" });
    const pB = mausApp.query("q-b", { range: "30d" });
    const pC = mausApp.query("q-c");
    await Promise.resolve();
    await Promise.resolve();
    expect(posted.length - batchBefore).toBe(1);
    const batchMsg = posted.at(-1)!.message;
    expect(batchMsg).toMatchObject({
      mausMiniApp: 1,
      type: "query-batch",
      queries: [
        { queryId: "q-a", parameters: { range: "7d" }, options: undefined },
        { queryId: "q-b", parameters: { range: "30d" }, options: undefined },
        { queryId: "q-c", parameters: {}, options: undefined },
      ],
    });
    sendFromHost({
      mausMiniApp: 1,
      type: "query-batch-result",
      id: batchMsg.id,
      result: [
        { rows: [["a"]] },
        { ok: false, error: "bad filter" },
        { ok: true, result: { rows: [["c"]] } },
      ],
    });
    expect(await pA).toEqual({ rows: [["a"]] });
    await expect(pB).rejects.toThrow("bad filter");
    expect(await pC).toEqual({ rows: [["c"]] });

    const kvPromise = mausApp.storage.set({ theme: "compact" });
    await Promise.resolve();
    const kvMsg = posted.at(-1)!.message;
    expect(kvMsg).toMatchObject({ mausMiniApp: 1, type: "kv-set", entries: { theme: "compact" }, namespace: "prefs" });
    sendFromHost({ mausMiniApp: 1, type: "kv-result", id: kvMsg.id, result: { ok: true } });
    expect(await kvPromise).toEqual({ ok: true });

    const actionPromise = mausApp.actions.invoke({ kind: "run-routine" }, "req-1");
    await Promise.resolve();
    const actionMsg = posted.at(-1)!.message;
    expect(actionMsg).toMatchObject({ mausMiniApp: 1, type: "action-invoke", requestKey: "req-1" });
    sendFromHost({ mausMiniApp: 1, type: "action-result", id: actionMsg.id, error: "Denied", code: "POLICY_DENIED", status: 403 });
    await expect(actionPromise).rejects.toMatchObject({
      name: "MausAppError",
      message: "Denied",
      code: "POLICY_DENIED",
      status: 403,
    });
  });

  it("exposes scoped GitHub activity, managed-release markReady, site overlay, roleEditor, and revokes blob URLs on teardown", async () => {
    const githubDoc = makeDocument({
      id: GITHUB_ACTIVITY_APP_ID,
      slug: "github-activity",
      shippedTemplateKind: "github_activity",
      publisherBotIds: [],
      release: {
        packageId: "github_activity",
        appVersion: "1.0.0",
        sourceCommit: "abc1234",
        tag: "mini-app/github-activity/v1.0.0",
        requires: ["site:github-activity"],
        htmlSha256: "a".repeat(64),
        htmlBytes: 128,
        queriesSha256: "b".repeat(64),
        queriesBytes: 64,
      },
    });
    const { mausApp, posted, revokedUrls, sendFromHost, completeInit } = bootSdkFromDocument(
      githubDoc,
      true,
      { site: "github-activity", roleEditor: true },
    );
    await completeInit();

    expect(typeof mausApp.markReady).toBe("function");
    expect(typeof mausApp.dashboard.openAgentEditor).toBe("function");
    expect(typeof mausApp.readMedia).toBe("function");
    expect(typeof mausApp.site?.show).toBe("function");

    // Non-custom app does not auto-grant custom action capabilities and has no responsible bot.
    expect(mausApp.meta.capabilities).toEqual([]);
    expect(mausApp.actions.can("run-routine")).toBe(false);

    // markReady posts runtime-ready only once.
    await mausApp.markReady!();
    await mausApp.markReady!();
    expect(posted.filter((entry) => entry.message.type === "runtime-ready")).toHaveLength(1);

    // Site show rejects mismatched targets and forwards retry/opening for report sites.
    await expect(mausApp.site!.show("mojo-poetry", null)).rejects.toThrow("This site is unavailable.");
    const showPromise = mausApp.site!.show("github-activity", { x: 0, y: 0, width: 100, height: 100 }, { opening: 2, retry: true });
    await Promise.resolve();
    const showMsg = posted.at(-1)!.message;
    expect(showMsg).toMatchObject({ mausMiniApp: 1, type: "site-show", site: "github-activity", opening: 2, retry: true });
    sendFromHost({ mausMiniApp: 1, type: "site-result", id: showMsg.id, result: { ok: true } });
    expect(await showPromise).toEqual({ ok: true });

    // Host selection replays latest cached value to late subscribers.
    sendFromHost({ mausMiniApp: 1, type: "host-selection", editionKey: "2026-11-22", repo: "tobymao/sqlglot" });
    const selListener = vi.fn();
    mausApp.onSelectionChanged!(selListener);
    await Promise.resolve();
    expect(selListener).toHaveBeenCalledWith({ editionKey: "2026-11-22", repo: "tobymao/sqlglot" });

    // readMedia validates input, creates blob URL, and revokes it on ui/resource-teardown.
    await expect(mausApp.readMedia!({ url: 123 })).rejects.toThrow(TypeError);
    const mediaPromise = mausApp.readMedia!({ url: "https://mxhan.com/img.png", sha256: "f".repeat(64) });
    await Promise.resolve();
    const mediaMsg = posted.at(-1)!.message;
    sendFromHost({
      mausMiniApp: 1,
      type: "media-result",
      id: mediaMsg.id,
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: "image/png",
      sha256: "f".repeat(64),
    });
    const media = await mediaPromise;
    expect(media.blobUrl).toBe("blob:test/1");

    const pendingAfterClose = mausApp.query("q-pending");
    await Promise.resolve();
    sendFromHost({ jsonrpc: "2.0", id: "teardown-1", method: "ui/resource-teardown", params: {} });
    await expect(pendingAfterClose).rejects.toThrow("This app was closed.");
    expect(revokedUrls).toEqual(["blob:test/1"]);
    expect(posted.some((entry) => entry.message.id === "teardown-1" && "result" in entry.message)).toBe(true);
    await expect(mausApp.query("q-after")).rejects.toMatchObject({ name: "MausAppError", code: "CLOSED" });
  });

  it("bridges mausApp.copyText and navigator.clipboard.writeText with gesture gating and drag-selection click guard", async () => {
    const frameDoc = miniAppFrameDocument(makeDocument(), true);
    expect(frameDoc.srcdoc).toContain("-webkit-user-select:text;user-select:text;-webkit-touch-callout:default");
    const sdkSource = extractSdkScript(frameDoc.srcdoc);

    const posted: Array<{ message: Record<string, unknown>; targetOrigin: string }> = [];
    const parent = {
      postMessage(message: Record<string, unknown>, targetOrigin: string) {
        posted.push({ message, targetOrigin });
      },
    };
    const docListeners = new Map<string, Array<{ fn: (ev: any) => void; capture: boolean }>>();
    const rootAttrs = new Map<string, string>();
    const rootEl = {
      lang: "",
      style: { colorScheme: "", setProperty: vi.fn() },
      setAttribute: (k: string, v: string) => rootAttrs.set(k, v),
      removeAttribute: (k: string) => rootAttrs.delete(k),
      getAttribute: (k: string) => rootAttrs.get(k) ?? null,
    };
    let selectionText = "";
    let selectionCollapsed = true;
    const winListeners = new Map<string, Array<(ev: any) => void>>();
    const fakeClipboard = { writeText: vi.fn(async (_text: string) => { throw new DOMException("Not allowed", "NotAllowedError"); }) };
    const fakeNavigator = { userActivation: { isActive: false }, clipboard: fakeClipboard };
    const fakeWindow: Record<string, unknown> = {
      origin: "null",
      parent,
      getSelection: () => ({ isCollapsed: selectionCollapsed, toString: () => selectionText }),
      addEventListener(type: string, handler: (ev: any) => void) {
        const list = winListeners.get(type) ?? [];
        list.push(handler);
        winListeners.set(type, list);
      },
    };
    const fakeDocument = {
      documentElement: rootEl,
      addEventListener(type: string, handler: (ev: any) => void, capture?: boolean) {
        const list = docListeners.get(type) ?? [];
        list.push({ fn: handler, capture: Boolean(capture) });
        docListeners.set(type, list);
      },
      removeEventListener: vi.fn(),
      querySelector: () => null,
    };

    const runner = new Function("window", "document", "navigator", "URL", sdkSource);
    runner(fakeWindow, fakeDocument, fakeNavigator, { createObjectURL: vi.fn(), revokeObjectURL: vi.fn() });

    const sendFromHost = (data: unknown) => {
      for (const h of winListeners.get("message") ?? []) h({ source: parent, data });
    };
    const initMsg = posted.find((e) => e.message.method === "ui/initialize")!.message;
    sendFromHost({ jsonrpc: "2.0", id: initMsg.id, result: { hostCapabilities: { openLinks: true }, hostContext: { theme: "light" } } });
    await Promise.resolve();
    await Promise.resolve();

    const mausApp = fakeWindow.mausApp as MausAppRuntimeApi & { copyText(text: string): Promise<boolean> };
    expect(typeof mausApp.copyText).toBe("function");

    // 1. Without user gesture, copyText resolves false and does not post clipboard-write
    expect(await mausApp.copyText("no gesture")).toBe(false);
    expect(posted.some((e) => e.message.type === "clipboard-write")).toBe(false);

    // 2. Trusted click unlocks gesture window and bridges navigator.clipboard.writeText fallback
    for (const entry of docListeners.get("click") ?? []) {
      if (entry.capture) entry.fn({ isTrusted: true, target: null });
    }
    const writePromise = fakeClipboard.writeText("copied via fallback");
    await Promise.resolve();
    await Promise.resolve();
    const clipReq = posted.find((e) => e.message.type === "clipboard-write")!;
    expect(clipReq.message.text).toBe("copied via fallback");
    sendFromHost({ mausMiniApp: 1, type: "clipboard-result", id: clipReq.message.id, ok: true });
    await expect(writePromise).resolves.toBeUndefined();

    // 3. Drag-selection (> 4px) with non-empty selection stops click on non-interactive targets
    const dispatchDoc = (type: string, ev: Record<string, unknown>) => {
      for (const entry of docListeners.get(type) ?? []) {
        if (entry.capture) entry.fn(ev);
      }
    };
    selectionText = "Selected cell text";
    selectionCollapsed = false;
    const stopPropagation = vi.fn();
    const preventDefault = vi.fn();
    const nonInteractiveTarget = { closest: () => null };
    dispatchDoc("pointerdown", { isTrusted: true, button: 0, clientX: 10, clientY: 10, target: nonInteractiveTarget });
    dispatchDoc("pointermove", { clientX: 25, clientY: 12, target: nonInteractiveTarget });
    dispatchDoc("click", { isTrusted: true, target: nonInteractiveTarget, stopPropagation, preventDefault });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(preventDefault).toHaveBeenCalledTimes(1);

    // 4. Interactive target (button) still receives click even with selection
    const stopBtn = vi.fn();
    const preventBtn = vi.fn();
    const buttonTarget = { closest: (sel: string) => sel.includes("button") ? {} : null };
    dispatchDoc("pointerdown", { isTrusted: true, button: 0, clientX: 10, clientY: 10, target: buttonTarget });
    dispatchDoc("pointermove", { clientX: 25, clientY: 12, target: buttonTarget });
    dispatchDoc("click", { isTrusted: true, target: buttonTarget, stopPropagation: stopBtn, preventDefault: preventBtn });
    expect(stopBtn).not.toHaveBeenCalled();

    // 5. Normal click without drag (<= 4px) is not blocked even if selection exists
    const stopTap = vi.fn();
    dispatchDoc("pointerdown", { isTrusted: true, button: 0, clientX: 10, clientY: 10, target: nonInteractiveTarget });
    dispatchDoc("pointermove", { clientX: 12, clientY: 11, target: nonInteractiveTarget });
    dispatchDoc("click", { isTrusted: true, target: nonInteractiveTarget, stopPropagation: stopTap, preventDefault: vi.fn() });
    expect(stopTap).not.toHaveBeenCalled();
  });

  it("logs unexpected external link failures while suppressing benign teardown rejections", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const frameDoc = miniAppFrameDocument(makeDocument(), true);
    const sdkSource = extractSdkScript(frameDoc.srcdoc);

    const posted: Array<{ message: Record<string, unknown>; targetOrigin: string }> = [];
    const parent = {
      postMessage(message: Record<string, unknown>, targetOrigin: string) {
        posted.push({ message, targetOrigin });
      },
    };
    const docListeners = new Map<string, Array<(ev: any) => void>>();
    const winListeners = new Map<string, Array<(ev: any) => void>>();
    const rootEl = { lang: "", style: { colorScheme: "", setProperty: vi.fn() }, setAttribute: vi.fn(), getAttribute: () => null };
    const fakeWindow: Record<string, unknown> = {
      parent,
      addEventListener(type: string, handler: (ev: any) => void) {
        const list = winListeners.get(type) ?? [];
        list.push(handler);
        winListeners.set(type, list);
      },
    };
    const fakeDocument = {
      documentElement: rootEl,
      addEventListener(type: string, handler: (ev: any) => void) {
        const list = docListeners.get(type) ?? [];
        list.push(handler);
        docListeners.set(type, list);
      },
      removeEventListener: vi.fn(),
      querySelector: () => null,
    };

    const runner = new Function("window", "document", "console", "URL", sdkSource);
    const testUrl = Object.assign(
      function TestURL(input: string, base?: string) {
        return new URL(input, base);
      },
      { createObjectURL: vi.fn(), revokeObjectURL: vi.fn() },
    );
    runner(fakeWindow, fakeDocument, console, testUrl);

    const sendFromHost = (data: unknown) => {
      for (const h of winListeners.get("message") ?? []) h({ source: parent, data });
    };
    const initMsg = posted.find((e) => e.message.method === "ui/initialize")!.message;
    sendFromHost({ jsonrpc: "2.0", id: initMsg.id, result: { hostCapabilities: { openLinks: true }, hostContext: {} } });
    await Promise.resolve();
    await Promise.resolve();

    const clickAnchor = () => {
      const preventDefault = vi.fn();
      const anchor = { hasAttribute: () => false, getAttribute: () => "https://example.com/article" };
      for (const h of docListeners.get("click") ?? []) {
        h({
          defaultPrevented: false,
          isTrusted: true,
          button: 0,
          altKey: false,
          target: { closest: (sel: string) => (sel === "a[href]" ? anchor : null) },
          preventDefault,
        });
      }
      return preventDefault;
    };

    // 1. Host rejects ui/open-link while open -> warns with diagnostic error.
    expect(clickAnchor()).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(posted.some((e) => e.message.method === "ui/open-link")).toBe(true));
    const openReq1 = posted.filter((e) => e.message.method === "ui/open-link").at(-1)!.message;
    sendFromHost({ jsonrpc: "2.0", id: openReq1.id, error: { message: "Link blocked by host policy" } });
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith("[mausApp] Failed to open external link:", expect.objectContaining({ message: "Link blocked by host policy" }));
    });

    // 2. Pending ui/open-link rejected by frame teardown -> suppressed without extra warnings.
    warn.mockClear();
    expect(clickAnchor()).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(posted.filter((e) => e.message.method === "ui/open-link")).toHaveLength(2));
    sendFromHost({ jsonrpc: "2.0", id: "teardown-link", method: "ui/resource-teardown", params: {} });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(warn).not.toHaveBeenCalled();
  });

  it("handles clipboard bridge restrictions cleanly and warns only on unexpected setup errors", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sdkSource = extractSdkScript(miniAppFrameDocument(makeDocument(), true).srcdoc);

    const bootWithNavigator = (fakeNavigator: unknown) => {
      const posted: Array<{ message: Record<string, unknown> }> = [];
      const docListeners = new Map<string, Array<(ev: any) => void>>();
      const fakeWindow: Record<string, unknown> = {
        origin: "null",
        parent: { postMessage: (message: Record<string, unknown>) => posted.push({ message }) },
        addEventListener: vi.fn(),
      };
      const fakeDocument = {
        documentElement: { lang: "", style: { colorScheme: "", setProperty: vi.fn() }, setAttribute: vi.fn(), getAttribute: () => null },
        addEventListener(type: string, handler: (ev: any) => void) {
          const list = docListeners.get(type) ?? [];
          list.push(handler);
          docListeners.set(type, list);
        },
        removeEventListener: vi.fn(),
        querySelector: () => null,
      };
      const runner = new Function("window", "document", "navigator", "console", "URL", sdkSource);
      runner(fakeWindow, fakeDocument, fakeNavigator, console, { createObjectURL: vi.fn(), revokeObjectURL: vi.fn() });
      return fakeWindow.mausApp as MausAppRuntimeApi & { copyText(text: string): Promise<boolean> };
    };

    // 1. Frozen navigator.clipboard -> warns and keeps mausApp.copyText operational.
    const frozenClipApp = bootWithNavigator({
      userActivation: { isActive: false },
      clipboard: Object.freeze({ writeText: vi.fn() }),
    });
    expect(warn).toHaveBeenCalledWith("[mausApp] Failed to bridge clipboard.writeText:", expect.any(TypeError));
    expect(await frozenClipApp.copyText("")).toBe(false);

    // 2. Frozen navigator without clipboard -> warns when defineProperty fails.
    warn.mockClear();
    const frozenNavApp = bootWithNavigator(Object.freeze({ userActivation: { isActive: false } }));
    expect(warn).toHaveBeenCalledWith("[mausApp] Failed to define navigator.clipboard bridge:", expect.any(TypeError));
    expect(await frozenNavApp.copyText("")).toBe(false);

    // 3. SecurityError when reading navigator.clipboard in strict sandbox -> suppressed silently.
    warn.mockClear();
    const secNav = { userActivation: { isActive: false } };
    Object.defineProperty(secNav, "clipboard", {
      get() {
        const err = new Error("Clipboard blocked");
        err.name = "SecurityError";
        throw err;
      },
    });
    const secApp = bootWithNavigator(secNav);
    expect(warn).not.toHaveBeenCalled();
    expect(await secApp.copyText("")).toBe(false);

    // 4. Unexpected error when reading navigator.clipboard -> logged via console.warn.
    warn.mockClear();
    const brokenNav = { userActivation: { isActive: false } };
    Object.defineProperty(brokenNav, "clipboard", {
      get() {
        throw new Error("Unexpected clipboard getter failure");
      },
    });
    const brokenApp = bootWithNavigator(brokenNav);
    expect(warn).toHaveBeenCalledWith("[mausApp] Failed to initialize clipboard bridge:", expect.objectContaining({ message: "Unexpected clipboard getter failure" }));
    expect(await brokenApp.copyText("")).toBe(false);
  });

  it("logs errors from custom nav-back handlers without falling back to history.back", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { mausApp, sendFromHost } = bootSdkFromDocument(makeDocument());
    const navApi = (mausApp as unknown as {
      navigation: { onBack(handler: () => void): () => void; setCanGoBack(canGoBack: boolean): void };
    }).navigation;
    navApi.setCanGoBack(true);
    navApi.onBack(() => {
      throw new Error("back handler boom");
    });

    sendFromHost({ mausMiniApp: 1, type: "nav-back" });
    expect(warn).toHaveBeenCalledWith("[mausApp] Back navigation handler failed:", expect.objectContaining({ message: "back handler boom" }));
  });

  it("exposes dual-site SDK and GitHub media/selection helpers for active ai-daily apps", async () => {
    const aiDailyDoc = makeDocument({ id: "app-ai-daily", slug: "ai-daily", title: "AI 日报" });
    const { mausApp, posted, sendFromHost, completeInit } = bootSdkFromDocument(
      aiDailyDoc,
      true,
      { sites: ["daily-x", "github-activity"] },
    );
    await completeInit();

    expect(typeof mausApp.readMedia).toBe("function");
    expect(typeof mausApp.setSelection).toBe("function");
    expect(typeof mausApp.onSelectionChanged).toBe("function");
    expect(typeof mausApp.site?.show).toBe("function");

    const statuses: Array<{ site: string; opening: unknown; phase: unknown }> = [];
    mausApp.site!.onStatusChanged((status) => statuses.push(status));

    await expect(mausApp.site!.show("mojo-poetry", null)).rejects.toThrow("This site is unavailable.");

    for (const target of ["daily-x", "github-activity"] as const) {
      const p = mausApp.site!.show(target, { x: 0, y: 0, width: 300, height: 200 }, { opening: 1 });
      await Promise.resolve();
      const msg = posted.at(-1)!.message;
      expect(msg).toMatchObject({ mausMiniApp: 1, type: "site-show", site: target, opening: 1 });
      sendFromHost({ mausMiniApp: 1, type: "site-result", id: msg.id, result: { ok: true } });
      expect(await p).toEqual({ ok: true });
      sendFromHost({ mausMiniApp: 1, type: "site-status", site: target, opening: 1, phase: "ready" });
    }
    sendFromHost({ mausMiniApp: 1, type: "site-status", site: "mojo-poetry", opening: 1, phase: "ready" });
    expect(statuses).toEqual([
      { site: "daily-x", opening: 1, phase: "ready" },
      { site: "github-activity", opening: 1, phase: "ready" },
    ]);
  });
});
