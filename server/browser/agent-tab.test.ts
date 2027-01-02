import { runInNewContext } from "node:vm";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CdpConnection } from "./cdp/connection.ts";
import type { CdpTransport } from "./cdp/transport.ts";
import type { AgentCommand } from "./agent-tab.ts";

const mockWebSocketTransport = vi.hoisted(() => vi.fn());

vi.mock("./cdp/transport.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cdp/transport.ts")>();
  return {
    ...actual,
    webSocketTransport: (...args: unknown[]) => mockWebSocketTransport(...args),
  };
});

import { activeTab, attach, connect, recoverDocument } from "./agent-tab.ts";

interface RecordedMessage {
  id: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

function fakeBrowser(responder?: (msg: RecordedMessage, reply: (payload: unknown) => void) => void | Promise<void>) {
  const sent: RecordedMessage[] = [];
  const messageListeners: Array<(message: string) => void> = [];
  const closeListeners: Array<(reason: string) => void> = [];
  let closed = false;
  const reply = (payload: unknown) => {
    for (const listener of messageListeners) listener(JSON.stringify(payload));
  };
  const transport: CdpTransport = {
    send: (raw) => {
      const msg = JSON.parse(raw) as RecordedMessage;
      sent.push(msg);
      if (responder) void Promise.resolve(responder(msg, reply));
    },
    onMessage: (listener) => messageListeners.push(listener),
    onClose: (listener) => closeListeners.push(listener),
    close: () => {
      if (closed) return;
      closed = true;
      for (const listener of closeListeners) listener("closed");
    },
  };
  return {
    transport,
    sent,
    reply,
    get closed() {
      return closed;
    },
  };
}

const VALID_CDP_URL = "ws://127.0.0.1:9222/devtools/browser/abc-123";
const activeWindows: Window[] = [];

afterEach(async () => {
  mockWebSocketTransport.mockReset();
  while (activeWindows.length) {
    await activeWindows.pop()?.close();
  }
});

describe("server/browser/agent-tab", () => {
  describe("activeTab", () => {
    it("returns targetId only when exactly one active http(s) tab exists and matches optional url", async () => {
      const tabs = [
        { targetId: "tab-1", url: "https://example.test/one", active: false },
        { targetId: "tab-2", url: "https://example.test/two", active: true },
      ];
      const command: AgentCommand = vi.fn(async () => ({ success: true, data: { tabs } }));

      expect(await activeTab(command)).toBe("tab-2");
      expect(await activeTab(command, "https://example.test/two")).toBe("tab-2");
      expect(await activeTab(command, "https://example.test/other")).toBeNull();
    });

    it("rejects non-http(s) schemes, ambiguous active tabs, malformed entries, and failed tab_list calls", async () => {
      const cases: Array<Awaited<ReturnType<AgentCommand>>> = [
        { success: false, data: { tabs: [{ targetId: "t1", url: "https://example.test/", active: true }] }, error: "busy" },
        { success: true, data: null },
        { success: true, data: { tabs: "not-an-array" } },
        { success: true, data: { tabs: [] } },
        { success: true, data: { tabs: [{ targetId: "t1", url: "https://a.test/", active: false }] } },
        {
          success: true,
          data: {
            tabs: [
              { targetId: "t1", url: "https://a.test/", active: true },
              { targetId: "t2", url: "https://b.test/", active: true },
            ],
          },
        },
        { success: true, data: { tabs: [{ targetId: 123, url: "https://a.test/", active: true }] } },
        { success: true, data: { tabs: [{ targetId: "t1", url: null, active: true }] } },
        { success: true, data: { tabs: [{ targetId: "t1", url: "chrome://settings", active: true }] } },
        { success: true, data: { tabs: [{ targetId: "t1", url: "file:///tmp/index.html", active: true }] } },
        { success: true, data: { tabs: [{ targetId: "t1", url: "about:blank", active: true }] } },
      ];

      for (const response of cases) {
        const command: AgentCommand = async () => response;
        expect(await activeTab(command)).toBeNull();
      }

      // Case-insensitive HTTP scheme is accepted
      expect(await activeTab(async () => ({
        success: true,
        data: { tabs: [{ targetId: "t-http", url: "HTTP://localhost:3000/page", active: true }] },
      }))).toBe("t-http");
    });
  });

  describe("attach", () => {
    it("attaches with flatten=true, retrieves the attached CdpSession, and fetches Page.getFrameTree", async () => {
      const frameTree = {
        frame: { id: "F-main", url: "https://example.test/", loaderId: "L-1" },
        childFrames: [{ frame: { id: "F-child", parentId: "F-main", url: "https://child.test/" } }],
      };
      const browser = fakeBrowser((msg, reply) => {
        if (msg.method === "Target.attachToTarget") {
          reply({
            method: "Target.attachedToTarget",
            params: { sessionId: "S-1", targetInfo: { targetId: msg.params.targetId, type: "page" } },
          });
          reply({ id: msg.id, result: { sessionId: "S-1" } });
        } else if (msg.method === "Page.getFrameTree") {
          reply({ id: msg.id, result: { frameTree } });
        }
      });
      const connection = new CdpConnection(browser.transport);
      try {
        const attached = await attach(connection, "T-1");
        expect(attached.session.id).toBe("S-1");
        expect(attached.session.kind).toBe("page");
        expect(attached.tree).toEqual(frameTree);
        expect(browser.sent).toEqual([
          { id: 1, method: "Target.attachToTarget", params: { targetId: "T-1", flatten: true } },
          { id: 2, method: "Page.getFrameTree", params: {}, sessionId: "S-1" },
        ]);
      } finally {
        connection.close();
      }
    });

    it("throws 'The tab closed.' when Target.attachToTarget resolves without a live session", async () => {
      const browser = fakeBrowser((msg, reply) => {
        if (msg.method === "Target.attachToTarget") {
          reply({ id: msg.id, result: { sessionId: "S-gone" } });
        }
      });
      const connection = new CdpConnection(browser.transport);
      try {
        await expect(attach(connection, "T-dead")).rejects.toThrow("The tab closed.");
      } finally {
        connection.close();
      }
    });
  });

  describe("connect", () => {
    it("opens a CdpConnection with local DevTools WebSocket URL and 1500ms connect timeout", async () => {
      const browser = fakeBrowser();
      mockWebSocketTransport.mockResolvedValue(browser.transport);
      const command: AgentCommand = vi.fn(async (body) => {
        if (body.action === "tab_list") {
          return { success: true, data: { tabs: [{ targetId: "tab-9", url: "https://example.test/home", active: true }] } };
        }
        if (body.action === "cdp_url") {
          return { success: true, data: { cdpUrl: VALID_CDP_URL } };
        }
        return { success: false, data: null };
      });

      const result = await connect(command, "https://example.test/home");
      expect(result).not.toBeNull();
      expect(result?.tab).toBe("tab-9");
      expect(result?.connection).toBeInstanceOf(CdpConnection);
      expect(mockWebSocketTransport).toHaveBeenCalledWith(VALID_CDP_URL, { timeoutMs: 1_500 });
      result?.connection.close();
      expect(browser.closed).toBe(true);
    });

    it("returns null without dialing WebSocket when no active tab matches or cdpUrl is non-loopback/missing", async () => {
      // Missing matching active tab
      const noTab: AgentCommand = async (body) =>
        body.action === "tab_list"
          ? { success: true, data: { tabs: [{ targetId: "tab-1", url: "https://other.test/", active: true }] } }
          : { success: true, data: { cdpUrl: VALID_CDP_URL } };
      expect(await connect(noTab, "https://wanted.test/")).toBeNull();
      expect(mockWebSocketTransport).not.toHaveBeenCalled();

      // Remote / invalid DevTools URL rejected by localDevToolsUrl
      for (const badUrl of [undefined, "", "ws://192.168.1.5:9222/devtools/browser/abc", "http://127.0.0.1:9222/json"]) {
        const badEndpoint: AgentCommand = async (body) =>
          body.action === "tab_list"
            ? { success: true, data: { tabs: [{ targetId: "tab-1", url: "https://wanted.test/", active: true }] } }
            : { success: true, data: { cdpUrl: badUrl } };
        expect(await connect(badEndpoint, "https://wanted.test/")).toBeNull();
      }
      expect(mockWebSocketTransport).not.toHaveBeenCalled();
    });
  });

  describe("recoverDocument", () => {
    const TARGET_URL = "https://example.test/slow";

    function createRecoveryHarness(options: {
      tabId?: string;
      tabsSequence?: Array<Array<{ targetId: string; url: string; active: boolean }>>;
      frameUrl?: string;
      loaderId?: string | undefined;
      loaderIdSequence?: string[];
      evalResults?: Array<unknown | ((expression: string) => unknown | Promise<unknown>)>;
    } = {}) {
      const tabId = options.tabId ?? "tab-1";
      let tabListIndex = 0;
      const defaultTabs = [{ targetId: tabId, url: TARGET_URL, active: true }];
      const command: AgentCommand = vi.fn(async (body) => {
        if (body.action === "tab_list") {
          const seq = options.tabsSequence;
          const tabs = seq ? seq[Math.min(tabListIndex++, seq.length - 1)]! : defaultTabs;
          return { success: true, data: { tabs } };
        }
        if (body.action === "cdp_url") {
          return { success: true, data: { cdpUrl: VALID_CDP_URL } };
        }
        return { success: false, data: null };
      });

      let frameTreeCalls = 0;
      let evalCalls = 0;
      const evalExpressions: string[] = [];
      const browser = fakeBrowser(async (msg, reply) => {
        if (msg.method === "Target.attachToTarget") {
          reply({
            method: "Target.attachedToTarget",
            params: { sessionId: "S-rec", targetInfo: { targetId: msg.params.targetId, type: "page" } },
          });
          reply({ id: msg.id, result: { sessionId: "S-rec" } });
        } else if (msg.method === "Page.getFrameTree") {
          const loader = options.loaderIdSequence
            ? options.loaderIdSequence[Math.min(frameTreeCalls, options.loaderIdSequence.length - 1)]
            : ("loaderId" in options ? options.loaderId : "loader-1");
          frameTreeCalls += 1;
          reply({
            id: msg.id,
            result: {
              frameTree: {
                frame: {
                  id: "frame-main",
                  url: options.frameUrl ?? TARGET_URL,
                  ...(loader !== undefined ? { loaderId: loader } : {}),
                },
              },
            },
          });
        } else if (msg.method === "Page.createIsolatedWorld") {
          reply({ id: msg.id, result: { executionContextId: 42 } });
        } else if (msg.method === "Runtime.evaluate") {
          const expr = String(msg.params.expression ?? "");
          evalExpressions.push(expr);
          const handler = options.evalResults?.[Math.min(evalCalls++, (options.evalResults?.length ?? 1) - 1)];
          const value = typeof handler === "function" ? await handler(expr) : (handler ?? true);
          reply({ id: msg.id, result: { result: { value } } });
        }
      });
      mockWebSocketTransport.mockResolvedValue(browser.transport);
      return { command, browser, evalExpressions };
    }

    it("recovers a document through queued -> pending -> true, runs snapshot, confirms same document, and closes CDP connection", async () => {
      const { command, browser, evalExpressions } = createRecoveryHarness({
        evalResults: ["queued", "pending", true],
      });
      const snapshot = vi.fn(async () => {});

      const ok = await recoverDocument(
        command,
        { url: TARGET_URL, timeoutMs: 3_000 },
        () => true,
        () => 20_000,
        snapshot,
      );

      expect(ok).toBe(true);
      expect(evalExpressions).toHaveLength(3);
      // First evaluation has extended=false; after "queued" it switches waiting/extended to true
      expect(evalExpressions[0]).toContain("const waiting = false;");
      expect(evalExpressions[1]).toContain("const waiting = true;");
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(browser.closed).toBe(true);
    });

    it("returns false and closes connection if frame URL mismatches, loaderId is missing, or document changes mid-recovery or during snapshot", async () => {
      // Mismatched frame URL
      const wrongUrl = createRecoveryHarness({ frameUrl: "https://example.test/redirected" });
      expect(await recoverDocument(wrongUrl.command, { url: TARGET_URL, timeoutMs: 1_000 }, () => true)).toBe(false);
      expect(wrongUrl.browser.closed).toBe(true);

      // Missing loaderId
      const noLoader = createRecoveryHarness({ loaderId: undefined });
      expect(await recoverDocument(noLoader.command, { url: TARGET_URL, timeoutMs: 1_000 }, () => true)).toBe(false);
      expect(noLoader.browser.closed).toBe(true);

      // Document replaced right after isolated world creation (sameDocument fails before evaluate)
      const replacedEarly = createRecoveryHarness({ loaderIdSequence: ["loader-1", "loader-2"] });
      expect(await recoverDocument(replacedEarly.command, { url: TARGET_URL, timeoutMs: 1_000 }, () => true)).toBe(false);
      expect(replacedEarly.evalExpressions).toHaveLength(0);
      expect(replacedEarly.browser.closed).toBe(true);

      // Document replaced while snapshot() runs (post-snapshot confirmed() returns false)
      const replacedDuringSnapshot = createRecoveryHarness({
        loaderIdSequence: ["loader-1", "loader-1", "loader-1", "loader-2"],
        evalResults: [true],
      });
      const snapshot = vi.fn(async () => {});
      expect(await recoverDocument(
        replacedDuringSnapshot.command,
        { url: TARGET_URL, timeoutMs: 1_000 },
        () => true,
        () => 20_000,
        snapshot,
      )).toBe(false);
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(replacedDuringSnapshot.browser.closed).toBe(true);
    });

    it("aborts immediately when current() turns false or remainingMs leaves no budget", async () => {
      const { command, browser, evalExpressions } = createRecoveryHarness({ evalResults: [true] });

      // Already stale before connect
      expect(await recoverDocument(command, { url: TARGET_URL, timeoutMs: 1_000 }, () => false)).toBe(false);
      expect(mockWebSocketTransport).not.toHaveBeenCalled();

      // Remaining budget <= 1_000ms exits loop without sending Runtime.evaluate
      expect(await recoverDocument(command, { url: TARGET_URL, timeoutMs: 1_000 }, () => true, () => 900)).toBe(false);
      expect(evalExpressions).toHaveLength(0);
      expect(browser.closed).toBe(true);
    });

    it("waits for stalled tab commit and aborts when tab is replaced, navigates elsewhere, or remainingMs <= 6000", async () => {
      // Stalled tab commits from previous URL -> TARGET_URL on second poll and succeeds
      const committed = createRecoveryHarness({
        tabsSequence: [
          [{ targetId: "tab-1", url: "https://example.test/start", active: true }],
          [{ targetId: "tab-1", url: TARGET_URL, active: true }],
          [{ targetId: "tab-1", url: TARGET_URL, active: true }],
          [{ targetId: "tab-1", url: TARGET_URL, active: true }],
        ],
        evalResults: [true],
      });
      expect(await recoverDocument(
        committed.command,
        { url: TARGET_URL, timeoutMs: 1_000, stalled: { tab: "tab-1", startedAt: 500 } },
        () => true,
        () => 20_000,
      )).toBe(true);
      expect(committed.evalExpressions[0]).toContain("performance.timeOrigin < 500");
      expect(committed.browser.closed).toBe(true);

      // Stalled tab replaced by another targetId -> aborts before connecting CDP
      mockWebSocketTransport.mockClear();
      const replacedTab = createRecoveryHarness({
        tabsSequence: [[{ targetId: "tab-other", url: TARGET_URL, active: true }]],
      });
      expect(await recoverDocument(
        replacedTab.command,
        { url: TARGET_URL, timeoutMs: 1_000, stalled: { tab: "tab-1", startedAt: 500 } },
        () => true,
        () => 20_000,
      )).toBe(false);
      expect(mockWebSocketTransport).not.toHaveBeenCalled();

      // Stalled tab redirects to a different URL mid-wait -> aborts without connecting
      const redirected = createRecoveryHarness({
        tabsSequence: [
          [{ targetId: "tab-1", url: "https://example.test/start", active: true }],
          [{ targetId: "tab-1", url: "https://example.test/unexpected", active: true }],
        ],
      });
      expect(await recoverDocument(
        redirected.command,
        { url: TARGET_URL, timeoutMs: 1_000, stalled: { tab: "tab-1", startedAt: 500 } },
        () => true,
        () => 20_000,
      )).toBe(false);
      expect(mockWebSocketTransport).not.toHaveBeenCalled();

      // Insufficient remaining time (<= 6_000ms) skips waitForCommit and returns false
      expect(await recoverDocument(
        redirected.command,
        { url: TARGET_URL, timeoutMs: 1_000, stalled: { tab: "tab-1", startedAt: 500 } },
        () => true,
        () => 5_500,
      )).toBe(false);
    });

    it("executes the injected recovery script in happy-dom: temporarily disables blocking stylesheet until DOMContentLoaded, restores it, and detects partialScriptQueue", async () => {
      const win = new Window({ url: TARGET_URL });
      activeWindows.push(win);
      const doc = win.document;

      // 1) Blocking stylesheet scenario: disabling the stylesheet lets DOMContentLoaded fire, then finally restores link.disabled = false
      const link = doc.createElement("link");
      link.setAttribute("rel", "stylesheet");
      link.setAttribute("href", "/slow.css");
      doc.head.append(link);
      doc.body.textContent = "Loaded content";
      Object.defineProperty(doc.body, "getClientRects", { configurable: true, value: () => [{ width: 200, height: 100 }] });
      Object.defineProperty(doc, "visibilityState", { configurable: true, value: "visible" });
      Object.defineProperty(doc, "readyState", { configurable: true, value: "loading" });

      let dclEnd = 0;
      let disabledStateObservedDuringWait = false;
      const origAddListener = doc.addEventListener.bind(doc);
      doc.addEventListener = ((type: string, listener: Parameters<typeof doc.addEventListener>[1], opts?: Parameters<typeof doc.addEventListener>[2]) => {
        origAddListener(type, listener, opts);
        if (type === "DOMContentLoaded") {
          setTimeout(() => {
            disabledStateObservedDuringWait = (link as unknown as { disabled: boolean }).disabled === true;
            dclEnd = 420;
            doc.dispatchEvent(new win.Event("DOMContentLoaded"));
          }, 10);
        }
      }) as typeof doc.addEventListener;

      const evalInDom = (expression: string, resourceEntries: Array<Record<string, unknown>> = [], paintEntries: unknown[] = []) => {
        const sandbox = {
          document: doc,
          location: win.location,
          URL,
          matchMedia: () => ({ matches: true }),
          performance: {
            now: () => 5_000,
            timeOrigin: 1_000,
            getEntriesByType: (kind: string) => {
              if (kind === "navigation") return [{ domContentLoadedEventEnd: dclEnd }];
              if (kind === "paint") return paintEntries;
              if (kind === "resource") return resourceEntries;
              return [];
            },
          },
          requestAnimationFrame: (cb: () => void) => {
            setTimeout(cb, 0);
            return 1;
          },
          setTimeout,
          clearTimeout,
          Array,
          Set,
          Math,
          Promise,
        };
        return runInNewContext(expression, sandbox) as Promise<unknown>;
      };

      const styleHarness = createRecoveryHarness({
        evalResults: [(expr: string) => evalInDom(expr)],
      });
      expect(await recoverDocument(styleHarness.command, { url: TARGET_URL, timeoutMs: 2_000 }, () => true, () => 20_000)).toBe(true);
      expect(disabledStateObservedDuringWait).toBe(true);
      expect((link as unknown as { disabled: boolean }).disabled).toBe(false);

      // 2) Partial classic script queue scenario: two same-origin classic scripts, one delivered (200) and one pending -> returns "queued", then recovers
      link.remove();
      const s1 = doc.createElement("script");
      s1.src = "https://example.test/a.js";
      const s2 = doc.createElement("script");
      s2.src = "https://example.test/b.js";
      doc.head.append(s1, s2);
      dclEnd = 0;

      let step = 0;
      const scriptHarness = createRecoveryHarness({
        evalResults: [
          async (expr: string) => {
            step += 1;
            if (step === 1) {
              return evalInDom(expr, [
                { initiatorType: "script", name: "https://example.test/a.js", responseEnd: 120, responseStatus: 200 },
              ]);
            }
            dclEnd = 500;
            return evalInDom(expr, [
              { initiatorType: "script", name: "https://example.test/a.js", responseEnd: 120, responseStatus: 200 },
              { initiatorType: "script", name: "https://example.test/b.js", responseEnd: 480, responseStatus: 200 },
            ]);
          },
        ],
      });

      expect(await recoverDocument(scriptHarness.command, { url: TARGET_URL, timeoutMs: 2_000 }, () => true, () => 20_000)).toBe(true);
      expect(step).toBe(2);
      expect(scriptHarness.evalExpressions[0]).toContain("const waiting = false;");
      expect(scriptHarness.evalExpressions[1]).toContain("const waiting = true;");
    });
  });
});
