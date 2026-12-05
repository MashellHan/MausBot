import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CdpConnection, type Params } from "./connection.ts";
import { DriverError } from "./errors.ts";
import { CdpPage, navigable, type PageHost, type TargetInfo } from "./page.ts";
import { RefCounter } from "./refs.ts";
import type { TargetSetup } from "./targets.ts";
import type { CdpTransport } from "./transport.ts";

interface SentMessage {
  id: number;
  method: string;
  params: Params;
  sessionId?: string;
}

type CommandResponder = (message: SentMessage) => Params | Promise<Params> | undefined;

interface HarnessOptions {
  info?: Partial<TargetInfo>;
  setup?: Partial<TargetSetup>;
  mac?: boolean;
  responder?: CommandResponder;
}

function makeHarness(options: HarnessOptions = {}) {
  const listeners: Array<(text: string) => void> = [];
  const closeListeners: Array<(reason: string) => void> = [];
  const sent: SentMessage[] = [];
  let responder: CommandResponder = options.responder ?? (() => ({}));

  const deliver = (payload: Record<string, unknown>) => {
    const text = JSON.stringify(payload);
    for (const listener of listeners) listener(text);
  };

  const transport: CdpTransport = {
    send(text) {
      const msg = JSON.parse(text) as SentMessage;
      sent.push(msg);
      queueMicrotask(async () => {
        try {
          const result = await responder(msg);
          if (result !== undefined) deliver({ id: msg.id, result });
        } catch (error) {
          deliver({
            id: msg.id,
            error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
          });
        }
      });
    },
    onMessage(listener) { listeners.push(listener); },
    onClose(listener) { closeListeners.push(listener); },
    close() {
      for (const listener of closeListeners) listener("closed");
    },
  };

  const connection = new CdpConnection(transport, { defaultTimeoutMs: 5_000 });
  const targetInfo: TargetInfo = {
    targetId: "page-1",
    type: "page",
    url: "https://example.test/",
    title: "Example",
    ...options.info,
  };

  // Attach the page session through the real connection attach event.
  deliver({
    method: "Target.attachedToTarget",
    params: {
      sessionId: "sess-page-1",
      targetInfo: { ...targetInfo },
      waitingForDebugger: true,
    },
  });
  const session = connection.session("sess-page-1")!;

  const bringToFront = vi.fn<PageHost["bringToFront"]>(async () => {});
  const closePage = vi.fn<PageHost["closePage"]>(async () => {});
  const host: PageHost = {
    refCounter: new RefCounter(),
    setup: {
      identity: null,
      focusEmulation: false,
      interceptFileChooser: true,
      handleAuth: true,
      ...options.setup,
    },
    mac: options.mac ?? false,
    bringToFront,
    closePage,
  };

  const page = new CdpPage(host, session, targetInfo);

  const emit = (method: string, params: Params = {}, sessionId = "sess-page-1") => {
    deliver({ method, params, sessionId });
  };

  const setResponder = (next: CommandResponder) => {
    responder = next;
  };

  return {
    page,
    session,
    connection,
    sent,
    emit,
    deliver,
    setResponder,
    bringToFront,
    closePage,
  };
}

function defaultEvalResponder(values: Record<string, unknown>): CommandResponder {
  return (msg) => {
    if (msg.method === "Page.getFrameTree") {
      return {
        frameTree: {
          frame: { id: "page-1", url: "https://example.test/", loaderId: "loader-init" },
        },
      };
    }
    if (msg.method === "Page.createIsolatedWorld") {
      return { executionContextId: 42 };
    }
    if (msg.method === "Runtime.evaluate") {
      const expr = String(msg.params.expression ?? "");
      for (const [needle, value] of Object.entries(values)) {
        if (expr.includes(needle)) return { result: { value } };
      }
      return { result: { value: undefined } };
    }
    return {};
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("navigable", () => {
  it("allows http(s), about:blank, and data: URLs while refusing other schemes", () => {
    expect(navigable("https://example.test/page")).toBe(true);
    expect(navigable("HTTP://localhost:3000")).toBe(true);
    expect(navigable("about:blank")).toBe(true);
    expect(navigable("data:text/html,<h1>Hi</h1>")).toBe(true);

    expect(navigable("file:///etc/passwd")).toBe(false);
    expect(navigable("chrome://settings")).toBe(false);
    expect(navigable("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/index.html")).toBe(false);
    expect(navigable("javascript:alert(1)")).toBe(false);
    expect(navigable("")).toBe(false);
  });
});

describe("CdpPage", () => {
  it("adopts the initial document on startup and tracks url, title, closed, crashed, bringToFront, and close", async () => {
    const h = makeHarness({
      responder: defaultEvalResponder({ "document.readyState": "complete" }),
    });
    await h.page.ready;

    expect(h.page.targetId).toBe("page-1");
    expect(h.page.openerId).toBeNull();
    expect(h.page.url()).toBe("https://example.test/");
    expect(h.page.title()).toBe("Example");
    expect(h.page.closed).toBe(false);
    expect(h.page.crashed).toBe(false);
    expect(h.page.lifecycle.loaderId).toBe("loader-init");
    expect(h.page.lifecycle.reached("load")).toBe(true);

    h.page.updateInfo({ url: "https://example.test/updated", title: "Updated" });
    expect(h.page.title()).toBe("Updated");

    await h.page.bringToFront();
    expect(h.bringToFront).toHaveBeenCalledWith(h.page);

    await h.page.close();
    expect(h.closePage).toHaveBeenCalledWith(h.page);

    h.page.markCrashed();
    expect(h.page.crashed).toBe(true);
    await expect(h.page.navigate("https://example.test/next")).rejects.toThrow("This tab's page crashed");

    h.emit("Target.detachedFromTarget", { sessionId: "sess-page-1" }, "");
    h.connection.close();
    expect(h.page.closed).toBe(true);
    await expect(h.page.navigate("https://example.test/next")).rejects.toThrow("This tab is closed.");
  });

  it("wires child iframe, worker, and unknown target sessions and invalidates refs/choosers on detach and navigation", async () => {
    const h = makeHarness({
      setup: {
        identity: {
          userAgent: "TestAgent/1.0",
          userAgentMetadata: {
            brands: [],
            fullVersionList: [],
            fullVersion: "1.0",
            platform: "macOS",
            platformVersion: "15.0",
            architecture: "arm",
            model: "",
            mobile: false,
            bitness: "64",
            wow64: false,
            formFactors: ["Desktop"],
          },
        },
      },
      responder: defaultEvalResponder({ "document.readyState": "complete" }),
    });
    await h.page.ready;

    const mainRef = h.page.refs.refFor({ session: h.session, frameId: "page-1", backendNodeId: 101 });
    expect(h.page.refs.resolve(mainRef).backendNodeId).toBe(101);

    // Attach an OOP iframe child target
    h.emit("Target.attachedToTarget", {
      sessionId: "sess-iframe-1",
      targetInfo: { targetId: "frame-child", type: "iframe", url: "https://child.test/", title: "" },
    });
    const iframeSession = h.connection.session("sess-iframe-1")!;
    expect(iframeSession).toBeDefined();
    const iframeRef = h.page.refs.refFor({ session: iframeSession, frameId: "frame-child", backendNodeId: 202 });
    expect(h.page.refs.resolve(iframeRef).backendNodeId).toBe(202);

    // Open a file chooser on the iframe session, then detach the iframe session
    h.emit("Page.fileChooserOpened", { frameId: "frame-child", backendNodeId: 202, mode: "selectSingle" }, "sess-iframe-1");
    expect(h.page.fileChoosers.open?.backendNodeId).toBe(202);

    h.deliver({ method: "Target.detachedFromTarget", params: { sessionId: "sess-iframe-1" } });
    expect(() => h.page.refs.resolve(iframeRef)).toThrow(DriverError);
    expect(h.page.fileChoosers.open).toBeNull();
    expect(h.page.refs.resolve(mainRef).backendNodeId).toBe(101);

    // Attach a worker target and an unrelated target type ("other")
    h.emit("Target.attachedToTarget", {
      sessionId: "sess-worker-1",
      targetInfo: { targetId: "worker-1", type: "worker", url: "https://example.test/sw.js", title: "" },
    });
    h.emit("Target.attachedToTarget", {
      sessionId: "sess-other-1",
      targetInfo: { targetId: "other-1", type: "service", url: "", title: "" },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.sent.some((m) => m.sessionId === "sess-worker-1" && m.method === "Network.setUserAgentOverride")).toBe(true);
    expect(h.sent.some((m) => m.sessionId === "sess-other-1" && m.method === "Runtime.runIfWaitingForDebugger")).toBe(true);

    // Main-frame navigation invalidates all refs and forgets open file choosers
    h.emit("Page.fileChooserOpened", { frameId: "page-1", backendNodeId: 101, mode: "selectSingle" });
    expect(h.page.fileChoosers.open).not.toBeNull();
    h.emit("Page.frameNavigated", {
      frame: { id: "page-1", url: "https://example.test/page2", loaderId: "loader-2" },
    });
    expect(() => h.page.refs.resolve(mainRef)).toThrow(DriverError);
    expect(h.page.fileChoosers.open).toBeNull();

    // Closing a JS dialog also invalidates refs
    const postNavRef = h.page.refs.refFor({ session: h.session, frameId: "page-1", backendNodeId: 303 });
    h.emit("Page.javascriptDialogOpening", { type: "alert", message: "Hi", defaultPrompt: "", url: "https://example.test/page2" });
    await h.page.answerDialog({ accept: true });
    expect(() => h.page.refs.resolve(postNavRef)).toThrow(DriverError);
  });

  it("handles navigate refusals, personExtension allowance, downloads, net errors, HTTP status, same-document nav, and auth challenges", async () => {
    const h = makeHarness({ responder: defaultEvalResponder({ "document.readyState": "complete" }) });
    await h.page.ready;

    await expect(h.page.navigate("file:///etc/hosts")).rejects.toThrow(/Only http\(s\), about:blank and data:/);
    await expect(
      h.page.navigate("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.html"),
    ).rejects.toThrow(/Only http\(s\)/);

    // personExtension allows a valid extension page URL
    h.setResponder((msg) => {
      if (msg.method === "Page.navigate") {
        queueMicrotask(() => {
          h.emit("Page.frameNavigated", {
            frame: { id: "page-1", url: String(msg.params.url), loaderId: "loader-ext" },
          });
          h.emit("Page.lifecycleEvent", { frameId: "page-1", loaderId: "loader-ext", name: "load" });
        });
        return { loaderId: "loader-ext" };
      }
      return {};
    });
    const extRes = await h.page.navigate(
      "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.html",
      { personExtension: true },
    );
    expect(extRes).toEqual({ url: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.html", status: null });

    // Download navigation error
    h.setResponder((msg) => (msg.method === "Page.navigate" ? { isDownload: true } : {}));
    await expect(h.page.navigate("https://example.test/report.pdf")).rejects.toThrow(/downloaded instead/);

    // Network error
    h.setResponder((msg) => (msg.method === "Page.navigate" ? { errorText: "net::ERR_NAME_NOT_RESOLVED" } : {}));
    await expect(h.page.navigate("https://missing.invalid/")).rejects.toThrow(/Navigation to https:\/\/missing\.invalid\/ failed/);

    // Full document navigation with HTTP status from Network.responseReceived
    h.setResponder((msg) => {
      if (msg.method === "Page.navigate") {
        queueMicrotask(() => {
          h.emit("Network.responseReceived", {
            type: "Document",
            frameId: "page-1",
            loaderId: "loader-200",
            response: { status: 201 },
          });
          h.emit("Page.frameNavigated", {
            frame: { id: "page-1", url: "https://example.test/created", loaderId: "loader-200" },
          });
          h.emit("Page.lifecycleEvent", { frameId: "page-1", loaderId: "loader-200", name: "load" });
        });
        return { loaderId: "loader-200" };
      }
      return {};
    });
    expect(await h.page.navigate("https://example.test/created")).toEqual({
      url: "https://example.test/created",
      status: 201,
    });

    // Same-document (fragment) navigation returns no loaderId and waits for navigatedWithinDocument
    h.setResponder((msg) => {
      if (msg.method === "Page.navigate") {
        queueMicrotask(() => {
          h.emit("Page.navigatedWithinDocument", { frameId: "page-1", url: "https://example.test/created#section" });
        });
        return {};
      }
      return {};
    });
    expect(await h.page.navigate("https://example.test/created#section")).toEqual({
      url: "https://example.test/created#section",
      status: null,
    });

    // HTTP auth challenge interrupts navigation with 401 + signInPrompt
    h.setResponder((msg) => {
      if (msg.method === "Page.navigate") {
        queueMicrotask(() => {
          h.emit("Fetch.authRequired", {
            requestId: "auth-1",
            authChallenge: { origin: "https://vault.test", realm: "Members", scheme: "Basic", source: "Server" },
          });
        });
        return undefined; // Page.navigate stays pending while auth challenge awaits answer
      }
      return {};
    });
    const authRes = await h.page.navigate("https://vault.test/private");
    expect(authRes).toEqual({
      url: "https://vault.test/private",
      status: 401,
      signInPrompt: { origin: "https://vault.test", realm: "Members" },
    });
  });

  it("supports back, forward, history boundary refusals, and reload (clearing crashed state)", async () => {
    const h = makeHarness({ responder: defaultEvalResponder({ "document.readyState": "complete" }) });
    await h.page.ready;

    // No earlier entry -> refused
    h.setResponder((msg) => {
      if (msg.method === "Page.getNavigationHistory") return { currentIndex: 0, entries: [{ id: 1 }] };
      return {};
    });
    await expect(h.page.back()).rejects.toThrow("There is no earlier page in this tab's history.");
    await expect(h.page.forward()).rejects.toThrow("There is no later page in this tab's history.");

    // Back & forward with history entries
    h.setResponder((msg) => {
      if (msg.method === "Page.getNavigationHistory") {
        return { currentIndex: 1, entries: [{ id: 10 }, { id: 20 }, { id: 30 }] };
      }
      if (msg.method === "Page.navigateToHistoryEntry") {
        const entryId = msg.params.entryId;
        const loaderId = `loader-hist-${String(entryId)}`;
        queueMicrotask(() => {
          h.emit("Page.frameNavigated", {
            frame: { id: "page-1", url: `https://example.test/entry-${String(entryId)}`, loaderId },
          });
          h.emit("Page.lifecycleEvent", { frameId: "page-1", loaderId, name: "load" });
        });
        return {};
      }
      if (msg.method === "Page.reload") {
        queueMicrotask(() => {
          h.emit("Page.frameNavigated", {
            frame: { id: "page-1", url: "https://example.test/reloaded", loaderId: "loader-reloaded" },
          });
          h.emit("Page.lifecycleEvent", { frameId: "page-1", loaderId: "loader-reloaded", name: "load" });
        });
        return {};
      }
      return {};
    });

    expect(await h.page.back()).toEqual({ url: "https://example.test/entry-10", status: null });
    expect(await h.page.forward()).toEqual({ url: "https://example.test/entry-30", status: null });

    // Reload recovers from crashed state
    h.page.markCrashed();
    expect(h.page.crashed).toBe(true);
    expect(await h.page.reload()).toEqual({ url: "https://example.test/reloaded", status: null });
    expect(h.page.crashed).toBe(false);
  });

  it("emulates viewport sizes with cached devicePixelRatio and records ended emulation once", async () => {
    const h = makeHarness({
      responder: defaultEvalResponder({ "document.readyState": "complete", devicePixelRatio: 2 }),
    });
    await h.page.ready;

    expect(h.page.emulated).toBeNull();
    expect(h.page.takeEndedEmulation()).toBeNull();

    await h.page.emulateSize({ width: 1280, height: 800 }, 1.5);
    expect(h.page.emulated).toEqual({ width: 1280, height: 800, zoom: 1.5 });
    expect(h.sent).toContainEqual(expect.objectContaining({
      method: "Emulation.setDeviceMetricsOverride",
      params: { width: 1280, height: 800, deviceScaleFactor: 3, mobile: false },
    }));

    // Cached DPR avoids extra Runtime.evaluate calls
    expect(await h.page.devicePixelRatio()).toBe(2);

    await h.page.emulateSize(null);
    expect(h.page.emulated).toBeNull();
    expect(h.sent).toContainEqual(expect.objectContaining({ method: "Emulation.clearDeviceMetricsOverride" }));
    expect(h.page.takeEndedEmulation()).toEqual({ width: 1280, height: 800 });
    expect(h.page.takeEndedEmulation()).toBeNull();
  });

  it("blocks actions while a JS dialog is open, refuses evaluate/screenshot while a secret is armed, and reads copied text", async () => {
    const h = makeHarness({
      responder: defaultEvalResponder({
        "document.readyState": "complete",
        devicePixelRatio: 1,
        __ombTakeCopy: "copied-snippet",
      }),
    });
    await h.page.ready;

    // Dialog gate blocks actions but allows answerDialog
    h.emit("Page.javascriptDialogOpening", { type: "confirm", message: "Delete item?", defaultPrompt: "", url: "https://example.test/" });
    await expect(h.page.evaluate("1 + 1")).rejects.toThrow(/A confirm dialog is open/);
    await expect(h.page.screenshot()).rejects.toThrow(/A confirm dialog is open/);
    const answered = await h.page.answerDialog({ accept: false });
    expect(answered.message).toBe("Delete item?");

    // Armed secret blocks evaluate and screenshot until document navigates away
    h.page.secrets.arm(h.page.frames, ["super-secret-value"]);
    await expect(h.page.evaluate("1 + 1")).rejects.toThrow(DriverError);
    await expect(h.page.screenshot()).rejects.toThrow(DriverError);

    // Copied text helper reads from frame world
    expect(await h.page.takeCopiedText()).toBe("copied-snippet");

    // Invalidate refs and release input cleanly
    const ref = h.page.refs.refFor({ session: h.session, frameId: "page-1", backendNodeId: 55 });
    h.page.invalidateRefs();
    expect(() => h.page.refs.resolve(ref)).toThrow(DriverError);
    await h.page.releaseInput();

    // Health report returns structure without throwing
    expect(h.page.takeHealth()).toEqual({
      failedRequests: [],
      log: [],
      humanChecks: [],
      dropped: { failedRequests: 0, log: 0 },
    });
  });

  it("captures element-clipped screenshots and answers open file choosers via upload()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-cdp-page-test-"));
    tempDirs.push(dir);
    const sampleFile = join(dir, "upload.txt");
    writeFileSync(sampleFile, "hello");

    const pngBase64 = Buffer.from("fake-png").toString("base64");
    const h = makeHarness({
      responder: (msg) => {
        if (msg.method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "page-1", url: "https://example.test/", loaderId: "loader-1" } } };
        }
        if (msg.method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (msg.method === "Runtime.evaluate") {
          const expr = String(msg.params.expression ?? "");
          if (expr.includes("document.readyState")) return { result: { value: "complete" } };
          if (expr.includes("devicePixelRatio")) return { result: { value: 2 } };
        }
        if (msg.method === "DOM.getBoxModel") {
          return { model: { border: [10, 20, 110, 20, 110, 70, 10, 70] } };
        }
        if (msg.method === "Page.getLayoutMetrics") {
          return {
            cssVisualViewport: { pageX: 5, pageY: 15, clientWidth: 800, clientHeight: 600 },
            cssContentSize: { width: 800, height: 600 },
          };
        }
        if (msg.method === "Page.captureScreenshot") {
          return { data: pngBase64 };
        }
        return {};
      },
    });
    await h.page.ready;

    const ref = h.page.refs.refFor({ session: h.session, frameId: "page-1", backendNodeId: 99 });
    const shot = await h.page.screenshot({ target: { ref } });
    expect(shot.data.toString("utf8")).toBe("fake-png");
    expect(shot.region).toEqual({ width: 100, height: 50 });
    expect(h.sent).toContainEqual(expect.objectContaining({
      method: "Page.captureScreenshot",
      params: expect.objectContaining({
        clip: expect.objectContaining({ x: 15, y: 35, width: 100, height: 50 }),
      }),
    }));

    // Upload without explicit target answers the intercepted file chooser
    h.emit("Page.fileChooserOpened", { frameId: "page-1", backendNodeId: 77, mode: "selectSingle" });
    await h.page.upload([sampleFile]);
    expect(h.sent).toContainEqual(expect.objectContaining({
      method: "DOM.setFileInputFiles",
      params: { files: [sampleFile], backendNodeId: 77 },
    }));
    expect(h.page.fileChoosers.open).toBeNull();
  });
});
