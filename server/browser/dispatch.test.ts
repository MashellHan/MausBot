import { describe, expect, it, vi } from "vitest";

import { DriverError } from "./cdp/errors.ts";
import { AGENT, BROWSER_CONTROL_REFUSAL, ProfileControl } from "./control.ts";
import {
  DEFAULT_ACTION_MS,
  SECRET_ON_PAGE_EVAL,
  agentUrl,
  executeTool,
  personUrl,
  pictureNote,
  statusOf,
  toolFailure,
  type ToolContext,
} from "./dispatch.ts";
import { BrowserControlInterrupted, SessionControl } from "./session-control.ts";

interface FakeTabOptions {
  id: string;
  url?: string;
  title?: string;
  openerTabId?: string | null;
  targetId?: string;
  loaded?: boolean;
  dialog?: { type: string; message: string; defaultPrompt?: string } | null;
  fileChooser?: { multiple: boolean } | null;
  auth?: { origin: string; realm: string } | null;
}

function createFakeTab(opts: FakeTabOptions) {
  let currentUrl = opts.url ?? "https://example.test/start";
  let currentTitle = opts.title ?? "Start";
  let loaded = opts.loaded ?? true;
  let dialog = opts.dialog ?? null;
  const control = new SessionControl(AGENT);

  const page = {
    targetId: opts.targetId ?? `target-${opts.id}`,
    url: () => currentUrl,
    title: () => currentTitle,
    setUrl: (next: string) => { currentUrl = next; },
    setTitle: (next: string) => { currentTitle = next; },
    setDialog: (next: FakeTabOptions["dialog"]) => { dialog = next ?? null; },
    dialogs: { get pending() { return dialog; } },
    fileChoosers: { open: opts.fileChooser ?? null },
    auth: { pending: opts.auth ?? null },
    lifecycle: { reached: () => loaded },
    navigations: {
      mark: vi.fn(() => ({ seq: 1 })),
      follow: vi.fn(async () => undefined),
    },
    frames: {
      mainFrameId: "frame-main",
      inWorld: vi.fn(async (_frameId: string, run: (session: { send: (method: string, params?: Record<string, unknown>) => Promise<unknown> }, contextId: number) => Promise<unknown>) =>
        run(
          {
            send: async (method: string, params?: Record<string, unknown>) => {
              if (method === "Runtime.evaluate") {
                const expr = String(params?.expression ?? "");
                if (expr.includes("scrollHeight")) return { result: { value: [0, 600, 2400] } };
                return { result: { value: { url: currentUrl, title: currentTitle, text: "Page body" } } };
              }
              return { result: { value: "Element text" } };
            },
          },
          1,
        )),
    },
    refs: {
      get: vi.fn(),
    },
    bringToFront: vi.fn(async () => undefined),
    navigate: vi.fn(async (url: string) => {
      currentUrl = url;
      return { url, status: 200 as number | null, signInPrompt: null as { origin: string; realm: string } | null };
    }),
    back: vi.fn(async () => ({ url: "https://example.test/prev", status: 200, signInPrompt: null })),
    forward: vi.fn(async () => ({ url: "https://example.test/next", status: 200, signInPrompt: null })),
    reload: vi.fn(async () => ({ url: currentUrl, status: 200, signInPrompt: null })),
    snapshot: vi.fn(async () => ({ tree: "- button \"Go\" [ref=e1]", truncated: false, frames: 1 })),
    screenshot: vi.fn(async () => ({
      data: Buffer.from("png-bytes"),
      width: 1280,
      height: 720,
      scale: 1,
      region: { width: 1280, height: 720 },
    })),
    visibleText: vi.fn(async () => "Hello visible world"),
    click: vi.fn(async () => ({ x: 42.4, y: 88.6, dialog: false })),
    fill: vi.fn(async () => undefined),
    type: vi.fn(async () => undefined),
    press: vi.fn(async () => ({ dialog: false })),
    select: vi.fn(async () => ({ selected: ["opt-a"] })),
    check: vi.fn(async () => ({ changed: true })),
    hover: vi.fn(async () => ({ x: 10.2, y: 20.8 })),
    drag: vi.fn(async () => ({ from: { x: 1, y: 2 }, to: { x: 30, y: 40 }, dropped: "html5" as const })),
    scroll: vi.fn(async () => undefined),
    upload: vi.fn(async () => undefined),
    waitFor: vi.fn(async () => undefined),
    evaluate: vi.fn(async () => ({ answer: 42 })),
    answerDialog: vi.fn(async () => {
      const answered = dialog ?? { type: "alert", message: "Hi" };
      dialog = null;
      return answered;
    }),
  };

  return {
    id: opts.id,
    openerTabId: opts.openerTabId ?? null,
    control,
    page,
  };
}

function createFakeContext(initialTabs = [createFakeTab({ id: "t1" })]) {
  const tabsList = [...initialTabs];
  let activeTab: (typeof tabsList)[number] | null = tabsList[0] ?? null;
  const control = new ProfileControl(() => tabsList);
  const downloads: Array<{ fileName: string; path: string | null; receivedBytes: number; url: string; state: string }> = [];
  let healthText: string | null = null;
  let secretPresent = false;
  let nextTabNum = tabsList.length + 1;

  const browser = {
    refreshTargets: vi.fn(async () => undefined),
    settingUp: vi.fn(() => []),
    waitForPage: vi.fn(async () => undefined),
  };

  const context = {
    control,
    tabs: {
      list: () => [...tabsList],
      get: (id: string) => tabsList.find((t) => t.id === id) ?? null,
    },
    browser,
    deadline: Date.now() + 30_000,
    active: () => activeTab,
    openTab: vi.fn(async () => {
      const created = createFakeTab({ id: `t${nextTabNum++}`, url: "about:blank", title: "" });
      tabsList.push(created);
      activeTab = created;
      return created;
    }),
    closeTab: vi.fn(async (tab: (typeof tabsList)[number]) => {
      const idx = tabsList.indexOf(tab);
      if (idx >= 0) tabsList.splice(idx, 1);
      if (activeTab === tab) activeTab = tabsList[0] ?? null;
    }),
    closeBrowser: vi.fn(async () => {
      tabsList.length = 0;
      activeTab = null;
    }),
    pointer: vi.fn(() => undefined),
    paused: vi.fn(async <T,>(_tab: unknown, work: () => Promise<T>) => work()),
    health: vi.fn(() => healthText),
    secretOnPage: vi.fn(async () => secretPresent),
    saveScreenshot: vi.fn(() => "/tmp/saved-shot.png"),
    downloads: () => downloads,
  };

  return {
    context: context as unknown as ToolContext,
    raw: context,
    tabsList,
    browser,
    downloads,
    setActive: (tab: (typeof tabsList)[number] | null) => { activeTab = tab; },
    setHealth: (value: string | null) => { healthText = value; },
    setSecret: (value: boolean) => { secretPresent = value; },
  };
}

describe("URL normalization helpers (agentUrl & personUrl)", () => {
  it("normalizes schemes for public hosts vs loopback and allows about:blank and data: for agents", () => {
    expect(agentUrl("example.com/path")).toBe("https://example.com/path");
    expect(agentUrl("localhost:3000/app")).toBe("http://localhost:3000/app");
    expect(agentUrl("127.0.0.1:8080")).toBe("http://127.0.0.1:8080/");
    expect(agentUrl("[::1]:9000")).toBe("http://[::1]:9000/");
    expect(agentUrl("  about:blank  ")).toBe("about:blank");
    expect(agentUrl("data:text/plain,hello")).toBe("data:text/plain,hello");
  });

  it("refuses disallowed schemes and malformed URLs in agentUrl", () => {
    expect(() => agentUrl("file:///etc/passwd")).toThrow(DriverError);
    expect(() => agentUrl("file:///etc/passwd")).toThrow(/Only http\(s\)/);
    expect(() => agentUrl("ftp://example.com")).toThrow(/Only http\(s\)/);
    expect(() => agentUrl("javascript:alert(1)")).toThrow(DriverError);
    expect(() => agentUrl("http://[bad")).toThrow(/not an address/);
  });

  it("validates personUrl strictly (http/https only, no credentials, control chars, spaces, or backslashes)", () => {
    expect(personUrl("example.com")).toBe("https://example.com/");
    expect(personUrl("localhost:4000")).toBe("http://localhost:4000/");
    expect(personUrl("")).toBeNull();
    expect(personUrl("   ")).toBeNull();
    expect(personUrl("https://user:pass@example.com")).toBeNull();
    expect(personUrl("https://user@example.com")).toBeNull();
    expect(personUrl("about:blank")).toBeNull();
    expect(personUrl("data:text/html,hi")).toBeNull();
    expect(personUrl("https://example.com/a b")).toBeNull();
    expect(personUrl("https://example.com/a\\b")).toBeNull();
    expect(personUrl("https://example.com/\u0007")).toBeNull();
    expect(personUrl("https://example.com/\u007f")).toBeNull();
  });
});

describe("pictureNote & toolFailure", () => {
  it("formats pixel-to-CSS guidance for viewport, page, and element screenshots at 1x and scaled DPI", () => {
    const region = { width: 1000, height: 500 };
    expect(pictureNote({ width: 1000, height: 500, scale: 1, region }, "viewport")).toContain("one per CSS pixel");
    expect(pictureNote({ width: 2000, height: 1000, scale: 2, region }, "viewport")).toContain("divide x and y read off it by 2");
    expect(pictureNote({ width: 1000, height: 3000, scale: 1, region: { width: 1000, height: 3000 } }, "page")).toBe(
      "1000x3000 pixels: the 1000x3000 CSS-pixel page.",
    );
    expect(pictureNote({ width: 400, height: 200, scale: 2, region: { width: 200, height: 100 } }, "element")).toBe(
      "400x200 pixels: the 200x100 CSS-pixel element drawn at 2.",
    );
  });

  it("maps toolFailure to null for unanswered or person-control errors, and errorResult otherwise", () => {
    expect(toolFailure(new DriverError("timeout", "browser hung", { unanswered: true }))).toBeNull();
    expect(toolFailure(new Error(BROWSER_CONTROL_REFUSAL))).toBeNull();
    expect(toolFailure(new DriverError("not-found", "missing tab"))).toEqual({
      isError: true,
      content: [{ type: "text", text: "missing tab" }],
    });
    expect(toolFailure(new BrowserControlInterrupted("interrupted"))).toEqual({
      isError: true,
      content: [{ type: "text", text: "interrupted" }],
    });
    expect(toolFailure(new Error("boom"))).toEqual({
      isError: true,
      content: [{ type: "text", text: "boom" }],
    });
    expect(toolFailure("plain-error")).toEqual({
      isError: true,
      content: [{ type: "text", text: "plain-error" }],
    });
  });
});

describe("statusOf & agent_browser_status", () => {
  it("reports tabs, dialogs (omitting title), file choosers, auth prompts, heldByPerson, and completed downloads only", async () => {
    const t1 = createFakeTab({
      id: "t1",
      url: "https://example.test/dashboard?token=secret",
      title: "Secret Title",
      loaded: false,
      dialog: { type: "prompt", message: "Enter code", defaultPrompt: "123" },
      fileChooser: { multiple: true },
      auth: { origin: "https://example.test", realm: "Admin" },
    });
    const t2 = createFakeTab({ id: "t2", url: "about:blank", title: "", openerTabId: "t1" });
    const h = createFakeContext([t1, t2]);
    h.downloads.push(
      { fileName: "partial.bin", path: null, receivedBytes: 10, url: "https://example.test/a", state: "inProgress" },
      { fileName: "report.pdf", path: "/tmp/report.pdf", receivedBytes: 2048, url: "https://example.test/report.pdf", state: "completed" },
    );

    const status = statusOf(h.context);
    expect(status.tab).toBe("t1");
    expect(status.title).toBe("");
    expect(status.loading).toBe(true);
    expect(status.dialog).toEqual({ type: "prompt", message: "Enter code", defaultPrompt: "123" });
    expect(status.fileChooser).toEqual({ multiple: true });
    expect(status.signInPrompt).toEqual({ origin: "https://example.test", realm: "Admin" });
    expect(status.downloads).toHaveLength(1);
    expect(status.downloads[0]?.fileName).toBe("report.pdf");
    expect(status.tabs[1]).toMatchObject({ tab: "t2", active: false, openedBy: "t1" });

    // `as: "url"` and `as: "title"` shortcuts
    const urlRes = await executeTool(h.context, { name: "agent_browser_status", input: { tab: "t2" }, as: "url" });
    expect(urlRes.content[0]).toEqual({ type: "text", text: "about:blank" });

    const titleRes = await executeTool(h.context, { name: "agent_browser_status", input: { tab: "t1" }, as: "title" });
    expect(titleRes.content).toEqual([]);

    t1.page.setDialog(null);
    const titleAfterDialog = await executeTool(h.context, { name: "agent_browser_status", input: { tab: "t1" }, as: "title" });
    expect(titleAfterDialog.content[0]).toEqual({ type: "text", text: "Secret Title" });
  });
});

describe("executeTool navigation, snapshots, screenshots, and reading", () => {
  it("opens tabs, reports HTTP error status and sign-in prompts, and snapshots with optional image/save", async () => {
    const h = createFakeContext([]);

    // No open tab -> opens a new one and navigates
    const opened = await executeTool(h.context, { name: "agent_browser_open", input: { url: "example.test/login" } });
    expect(h.raw.openTab).toHaveBeenCalledOnce();
    expect(opened.content.map((c) => (c.type === "text" ? c.text : "")).join("\n")).toContain("Opened https://example.test/login");

    // Sign-in prompt during open returns wait instructions without snapshot
    const tab = h.tabsList[0]!;
    tab.page.navigate.mockResolvedValueOnce({
      url: "https://secure.test/area",
      status: 401,
      signInPrompt: { origin: "https://secure.test", realm: "Restricted" },
    });
    const authOpen = await executeTool(h.context, { name: "agent_browser_open", input: { url: "https://secure.test/area" } });
    expect(authOpen.content[0]).toEqual({
      type: "text",
      text: expect.stringContaining('HTTP sign-in for https://secure.test, "Restricted"'),
    });

    // Snapshot with includeImage + save calls paused() and saveScreenshot()
    const snap = await executeTool(h.context, { name: "agent_browser_snapshot", input: { includeImage: true, save: true } });
    expect(h.raw.paused).toHaveBeenCalledOnce();
    expect(h.raw.saveScreenshot).toHaveBeenCalledOnce();
    expect(snap.content).toHaveLength(2);
    expect(snap.content[0]?.type).toBe("text");
    expect((snap.content[0] as { type: "text"; text: string }).text).toContain("Screenshot saved at /tmp/saved-shot.png");
    expect(snap.content[1]).toEqual({ type: "image", data: Buffer.from("png-bytes").toString("base64"), mimeType: "image/png" });
  });

  it("validates agent_browser_navigate arguments and supports back/forward/reload/http errors", async () => {
    const t1 = createFakeTab({ id: "t1" });
    const h = createFakeContext([t1]);

    // Passing neither or both url & action returns errorResult
    expect((await executeTool(h.context, { name: "agent_browser_navigate", input: {} })).isError).toBe(true);
    expect(
      (await executeTool(h.context, { name: "agent_browser_navigate", input: { url: "https://a.test", action: "reload" } })).isError,
    ).toBe(true);

    t1.page.back.mockResolvedValueOnce({ url: "https://example.test/404", status: 404, signInPrompt: null });
    const backRes = await executeTool(h.context, { name: "agent_browser_navigate", input: { action: "back" } });
    expect((backRes.content[0] as { type: "text"; text: string }).text).toContain("(HTTP 404)");

    await executeTool(h.context, { name: "agent_browser_navigate", input: { action: "forward" } });
    expect(t1.page.forward).toHaveBeenCalledOnce();
    await executeTool(h.context, { name: "agent_browser_navigate", input: { action: "reload" } });
    expect(t1.page.reload).toHaveBeenCalledOnce();
  });

  it("reads page text with pagination hint and takes fullPage/element screenshots", async () => {
    const t1 = createFakeTab({ id: "t1" });
    t1.page.visibleText.mockResolvedValueOnce("0123456789abcdefghij");
    const h = createFakeContext([t1]);

    const read = await executeTool(h.context, { name: "agent_browser_read", input: { offset: 2, maxChars: 5 } });
    const readStr = (read.content[0] as { type: "text"; text: string }).text;
    expect(readStr).toContain("23456");
    expect(readStr).toContain("offset 7");

    const shot = await executeTool(h.context, { name: "agent_browser_screenshot", input: { fullPage: true } });
    expect(shot.content[0]).toEqual({ type: "text", text: expect.stringContaining("CSS-pixel page") });
    expect(shot.content[1]?.type).toBe("image");
  });
});

describe("executeTool interactions, eval guard, dialogs, tabs, and close", () => {
  it("dispatches click, fill, type, press, select, check, hover, drag, scroll, upload, wait", async () => {
    const t1 = createFakeTab({ id: "t1" });
    const h = createFakeContext([t1]);

    const clickRes = await executeTool(h.context, { name: "agent_browser_click", input: { ref: "e1" } });
    expect((clickRes.content[0] as { type: "text"; text: string }).text).toContain("Clicked e1.");

    const fillRes = await executeTool(h.context, { name: "agent_browser_fill", input: { ref: "e2", text: "hello", submit: true } });
    expect(t1.page.fill).toHaveBeenCalledWith({ ref: "e2" }, "hello");
    expect(t1.page.press).toHaveBeenCalledWith("Enter");
    expect((fillRes.content[0] as { type: "text"; text: string }).text).toBe("Filled the field and pressed Enter.");

    const typeRes = await executeTool(h.context, { name: "agent_browser_type", input: { selector: "#q", text: "abc", clear: true } });
    expect(t1.page.fill).toHaveBeenCalledWith({ selector: "#q" }, "");
    expect(t1.page.type).toHaveBeenCalledWith({ selector: "#q" }, "abc");
    expect((typeRes.content[0] as { type: "text"; text: string }).text).toBe("Typed 3 characters.");

    const pressRes = await executeTool(h.context, { name: "agent_browser_press", input: { key: "k", modifiers: ["Control"] } });
    expect((pressRes.content[0] as { type: "text"; text: string }).text).toBe("Pressed Control+k.");

    const selectRes = await executeTool(h.context, { name: "agent_browser_select", input: { ref: "e3", values: ["opt-a"] } });
    expect((selectRes.content[0] as { type: "text"; text: string }).text).toBe('Selected "opt-a".');

    t1.page.check.mockResolvedValueOnce({ changed: false });
    const checkRes = await executeTool(h.context, { name: "agent_browser_check", input: { ref: "e4", checked: false } });
    expect((checkRes.content[0] as { type: "text"; text: string }).text).toBe("Already unchecked.");

    const hoverRes = await executeTool(h.context, { name: "agent_browser_hover", input: { x: 10, y: 20 } });
    expect((hoverRes.content[0] as { type: "text"; text: string }).text).toBe("The mouse is over 10,21.");

    const dragRes = await executeTool(h.context, {
      name: "agent_browser_drag",
      input: { from: { x: 1, y: 2 }, to: { x: 30, y: 40 } },
    });
    expect((dragRes.content[0] as { type: "text"; text: string }).text).toContain("(a drag-and-drop)");

    const scrollRes = await executeTool(h.context, { name: "agent_browser_scroll", input: {} });
    expect(t1.page.scroll).toHaveBeenCalledWith(null, 0, 600, expect.objectContaining({ timeoutMs: expect.any(Number) }));
    expect((scrollRes.content[0] as { type: "text"; text: string }).text).toContain("The page is at 0,600 of 2400 pixels high.");

    const uploadRes = await executeTool(h.context, { name: "agent_browser_upload", input: { files: ["/tmp/a.txt"] } });
    expect((uploadRes.content[0] as { type: "text"; text: string }).text).toContain("Put 1 file into the page.");

    const waitRes = await executeTool(h.context, { name: "agent_browser_wait", input: { ms: 50, text: "Done", timeoutMs: DEFAULT_ACTION_MS } });
    expect(t1.page.waitFor).toHaveBeenCalledWith(expect.objectContaining({ ms: 50, text: "Done" }));
    expect((waitRes.content[0] as { type: "text"; text: string }).text).toContain("Done waiting;");
  });

  it("blocks agent_browser_eval when a saved password was just filled, and evaluates otherwise", async () => {
    const t1 = createFakeTab({ id: "t1" });
    const h = createFakeContext([t1]);

    h.setSecret(true);
    const blocked = await executeTool(h.context, { name: "agent_browser_eval", input: { expression: "1+1" } });
    expect(blocked).toEqual({ isError: true, content: [{ type: "text", text: SECRET_ON_PAGE_EVAL }] });
    expect(t1.page.evaluate).not.toHaveBeenCalled();

    h.setSecret(false);
    const ok = await executeTool(h.context, { name: "agent_browser_eval", input: { expression: "({ answer: 42 })" } });
    expect(ok.content[0]).toEqual({ type: "text", text: '{"answer":42}' });

    t1.page.evaluate.mockResolvedValueOnce(undefined as never);
    const undef = await executeTool(h.context, { name: "agent_browser_eval", input: { expression: "void 0" } });
    expect(undef.content[0]).toEqual({ type: "text", text: "undefined" });
  });

  it("handles agent_browser_dialog, rejects when held by a person, and manages tabs/close/restart_browser", async () => {
    const t1 = createFakeTab({ id: "t1", dialog: { type: "confirm", message: "Proceed?" } });
    const h = createFakeContext([t1]);

    // Held by person refuses dialog answer
    await h.raw.control.take("person-1");
    await expect(
      executeTool(h.context, { name: "agent_browser_dialog", input: { accept: true } }),
    ).rejects.toThrow(BROWSER_CONTROL_REFUSAL);
    await h.raw.control.release("person-1", async () => true);

    const answered = await executeTool(h.context, { name: "agent_browser_dialog", input: { accept: false } });
    expect(answered.content[0]).toEqual({ type: "text", text: "Dismissed the confirm dialog." });

    // In-flight agent_browser_dialog participates in ProfileControl.agent: take() waits for drain and turns the answer into BROWSER_CONTROL_REFUSAL.
    let releaseDialog!: () => void;
    t1.page.answerDialog.mockImplementationOnce(
      () => new Promise<{ type: "confirm"; message: string }>((resolve) => {
        releaseDialog = () => resolve({ type: "confirm", message: "Proceed?" });
      }),
    );
    const inFlightDialog = executeTool(h.context, { name: "agent_browser_dialog", input: { accept: true } });
    await Promise.resolve();
    expect(h.raw.control.agents).toBe(1);
    const takePromise = h.raw.control.take("person-2");
    releaseDialog();
    await expect(inFlightDialog).rejects.toThrow(BROWSER_CONTROL_REFUSAL);
    await takePromise;
    await h.raw.control.release("person-2", async () => true);

    // agent_browser_wait({ ms }) refuses durations exceeding the remaining call budget instead of sleeping past deadline.
    const shortBudget = createFakeContext([t1]);
    await expect(
      executeTool({ ...shortBudget.context, deadline: Date.now() + 8_000 }, { name: "agent_browser_wait", input: { ms: 45_000 } }),
    ).rejects.toThrow(/call budget/i);
    expect(t1.page.waitFor).not.toHaveBeenCalled();

    // Tabs list / new / switch / close / missing tab error
    const listed = await executeTool(h.context, { name: "agent_browser_tabs", input: { action: "list" } });
    expect(JSON.parse((listed.content[0] as { type: "text"; text: string }).text)).toHaveLength(1);

    const created = await executeTool(h.context, { name: "agent_browser_tabs", input: { action: "new", url: "https://new.test" } });
    expect((created.content[0] as { type: "text"; text: string }).text).toContain("Opened t2 at https://new.test/");

    const missingParam = await executeTool(h.context, { name: "agent_browser_tabs", input: { action: "switch" } });
    expect(missingParam.isError).toBe(true);

    const switched = await executeTool(h.context, { name: "agent_browser_tabs", input: { action: "switch", tab: "t1" } });
    expect((switched.content[0] as { type: "text"; text: string }).text).toContain("t1 is in front");

    const closedOne = await executeTool(h.context, { name: "agent_browser_close", input: { tab: "t2" } });
    expect((closedOne.content[0] as { type: "text"; text: string }).text).toBe("Closed t2.");

    await expect(
      executeTool(h.context, { name: "agent_browser_close", input: { tab: "nonexistent" } }),
    ).rejects.toThrow(/There is no tab nonexistent/);

    const closedAll = await executeTool(h.context, { name: "agent_browser_close", input: {} });
    expect(h.raw.closeBrowser).toHaveBeenCalledOnce();
    expect((closedAll.content[0] as { type: "text"; text: string }).text).toContain("Closed the browser.");

    const restartErr = await executeTool(h.context, { name: "restart_browser", input: {} });
    expect(restartErr.isError).toBe(true);
    expect((restartErr.content[0] as { type: "text"; text: string }).text).toContain("restart_browser");
  });
});
