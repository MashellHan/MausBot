// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo, Message } from "@/state/store";
import type { RuntimeEvent } from "../../shared/runtime-events";
import { loadLocalePack } from "@/locales";
import { activeLocale, setLocale } from "@/lib/i18n";
import type { ApprovalModeSelector } from "./ApprovalModeSelector";
import type { ModelPicker } from "./ModelPicker";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dispatch = vi.hoisted(() => vi.fn());
const storeBots = vi.hoisted(() => ({ current: [] as Bot[] }));
const stream = vi.hoisted(() => ({ connected: true }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, connected: stream.connected, bots: storeBots.current, config: null, instances: [{ instanceId: "test", driverKind: "claudeAgent", displayName: "Test" } as InstanceInfo] },
    dispatch,
  }) };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false, reasonCode: "x", message: "" } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/thread-preferences", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/thread-preferences")>(),
  useShowThreads: () => true,
}));
const mode = vi.hoisted(() => ({ advanced: true }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => mode.advanced, useInterfaceMode: () => mode.advanced ? "advanced" : "simple", setAdvancedMode: vi.fn() }));
vi.mock("./SidebarPopoverMenu", async (importOriginal) => ({
  ...await importOriginal<typeof import("./SidebarPopoverMenu")>(),
  SidebarPopoverMenu: (props: { renderTrigger: (state: { open: boolean }) => unknown }) => props.renderTrigger({ open: false }),
}));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => null, useReactor: () => "user", useSpeakerViewer: () => null }));
vi.mock("./CitationUI", async (importOriginal) => ({
  ...await importOriginal<typeof import("./CitationUI")>(),
  CitationSelectionToolbar: () => createElement("span"),
}));
vi.mock("./ModelPicker", () => ({ ModelPicker: (_props: ComponentProps<typeof ModelPicker>) => createElement("span") }));
vi.mock("./ApprovalModeSelector", () => ({ ApprovalModeSelector: (_props: ComponentProps<typeof ApprovalModeSelector>) => createElement("span") }));

const { ChatView } = await import("./ChatView");
const { noteTurnEvent, resetTurnLive } = await import("@/state/turn-status");
const { publishMissedFrames } = await import("@/lib/live-events");
const { useActivityFocus } = await import("@/lib/activity-focus");

const THREAD = "selected";
const started = Date.UTC(2026, 9, 23, 12, 0, 0);
const busyBot = (messages: Message[], busy = true): Bot => ({
  id: "bot", threadId: THREAD, name: "Pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy, activity: busy ? "working" : "idle", turnStartedAt: busy ? started : undefined, messages,
  modelSelection: { instanceId: "test", model: "profile-default" },
  tasks: [{ threadId: THREAD, title: "Dashboard", createdAt: 1, busy, activity: busy ? "working" : "idle", turnStartedAt: busy ? started : undefined,
    modelSelection: { instanceId: "test", model: "thread-model" }, approvalMode: "full" }],
});
const ask: Message = { id: "ask", role: "user", kind: "text", at: started, text: "Build me a sales dashboard" };
const intro: Message = { id: "intro", role: "bot", kind: "text", at: started + 5_000, text: "I'll build the dashboard now.", turnId: "t1" };

let seq = 0;
const engine = (event: Partial<RuntimeEvent>) => act(() => noteTurnEvent({
  eventId: `e${++seq}`, provider: "claudeAgent", threadId: THREAD, createdAt: new Date().toISOString(), turnId: "t1", ...event,
} as RuntimeEvent));

let host: HTMLDivElement;
let root: Root;
const render = (shown: Bot) => act(() => root.render(createElement(ChatView, { bot: shown })));
const mascot = () => host.querySelector(".turn-presence");
/** The line as it reads: the phrase fading out is not part of it. */
const statusLine = () => {
  const line = host.querySelector("[data-turn-status]")?.cloneNode(true) as HTMLElement | undefined;
  line?.querySelectorAll(".turn-phrase-out").forEach((node) => node.remove());
  return line?.textContent?.replace(/\s+/g, " ").trim() ?? null;
};

beforeEach(() => {
  storeBots.current = [];
  vi.useFakeTimers({ now: started + 72_000 });
  resetTurnLive();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  mode.advanced = true;
  setLocale("en");
  stream.connected = true;
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the working line's room at the end of the chat", () => {
  const last = () => host.querySelector('[role="log"]')!.lastElementChild as HTMLElement;

  it("is kept between turns, so the newest row rests where the line will push it and stays put when the turn ends", () => {
    mode.advanced = false;
    render(busyBot([ask, intro], false));
    expect(last().hasAttribute("data-turn-tail"), "idle, the line's room is held").toBe(true);
    expect([...last().classList], "the same room the line takes under the bot's bubble").toEqual(expect.arrayContaining(["h-9", "-mt-3"]));

    engine({ type: "turn.started" });
    render(busyBot([ask, intro]));
    expect(last().classList).toContain("turn-presence");
    expect(host.querySelector("[data-turn-tail]")).toBeNull();

    render(busyBot([ask, intro], false));
    act(() => void vi.advanceTimersByTime(600));
    expect(last().hasAttribute("data-turn-tail"), "and handed back when the line goes").toBe(true);
    expect([...last().classList]).toEqual(expect.arrayContaining(["h-9", "-mt-3"]));
  });

  it("is not held in an empty chat", () => {
    render(busyBot([], false));
    expect(host.querySelector("[data-turn-tail]")).toBeNull();
  });
});

describe("Simple mode's working line", () => {
  it("shows ACP execution only after a running signal and clears it for permission waits", () => {
    mode.advanced = false;
    engine({ type: "turn.started", requestMessageId: ask.id });
    render(busyBot([ask]));
    engine({ type: "item.started", itemType: "tool", itemId: "acp", title: "Command", toolState: "pending" });
    engine({ type: "turn.progress", activity: "command", itemId: "acp", toolState: "pending", target: "fixture-private-command" });
    expect(statusLine()).toBe("");
    engine({ type: "turn.progress", activity: "command", itemId: "acp", toolState: "running" });
    expect(statusLine()).toBe("Running a command");
    engine({ type: "request.opened", requestType: "permission", requestId: "permission", tool: "Command", summary: "fixture-private-approval" });
    expect(statusLine()).toBe("");
    engine({ type: "item.completed", itemType: "tool", itemId: "acp", ok: false });
    expect(statusLine()).toBe("");
    expect(mascot()?.outerHTML).not.toContain("fixture-private");
  });

  it("keeps the existing avatar and shows a safe phrase only after a tool starts", () => {
    mode.advanced = false;
    engine({ type: "turn.started" });
    render(busyBot([ask]));
    expect(mascot()).not.toBeNull();
    expect(statusLine()).toBe("");
    expect(mascot()!.innerHTML).toContain('width="28px"');
    const row = mascot()!.firstElementChild as HTMLElement;
    expect([...row.classList]).toEqual(expect.arrayContaining(["h-9", "ps-2", "gap-2"]));
    expect(row.title).toBe("1m 12s");
    expect(mascot()!.querySelector("[data-turn-status]")!.classList).toContain("text-ink-tertiary");
    expect(mascot()!.classList).not.toContain("-mt-3");

    engine({ type: "item.completed", itemType: "assistant_text", text: intro.text! } as Partial<RuntimeEvent>);
    render(busyBot([ask, intro]));
    expect(mascot()!.classList, "under the bot's own bubble it sits close, as one more part of the reply").toContain("-mt-3");
    // The reply that just arrived pops in first; the line comes back once it has.
    act(() => void vi.advanceTimersByTime(600));
    engine({ type: "turn.progress", activity: "write", itemId: "toolu_write", file: "index.html", bytes: 14 * 1024 + 300 } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe("");
    engine({ type: "item.started", itemType: "tool", itemId: "toolu_write", title: "Write" });
    expect(statusLine()).toBe("Writing a file");
    expect(row.title).not.toContain("index.html");
  });

  it("says Teammates working while the bot waits on its teammates", () => {
    mode.advanced = false;
    const waiting = busyBot([ask, intro], false);
    render({ ...waiting, waitingForTeammates: true, tasks: waiting.tasks!.map((task) => ({ ...task, waitingForTeammates: true })) });
    expect(statusLine()).toBe("Teammates working");
    act(() => void vi.advanceTimersByTime(10 * 60_000));
    expect(statusLine(), "their work is in their own chats, so this one says nothing about silence").toBe("Teammates working");
  });

  it("says how long nothing new has come once a turn goes quiet, and stops saying it when something does", () => {
    mode.advanced = false;
    engine({ type: "turn.started" });
    engine({ type: "content.delta", streamKind: "assistant_text", delta: "I'll build" } as Partial<RuntimeEvent>);
    render(busyBot([ask]));
    const silence = () => host.querySelector("[data-turn-silent]")?.textContent;
    act(() => void vi.advanceTimersByTime(30_000));
    expect(silence()).toBeUndefined();
    act(() => void vi.advanceTimersByTime(15_000));
    expect(silence()).toBe("nothing new for 1 min");
    act(() => void vi.advanceTimersByTime(9 * 60_000 + 15_000));
    expect(silence()).toBe("nothing new for 10 min");

    engine({ type: "turn.progress", activity: "write", itemId: "toolu_write", file: "index.html", bytes: 300 } as Partial<RuntimeEvent>);
    expect(silence()).toBeUndefined();
  });

  it.each([true, false])("never counts the time before a turn started as silence (advanced: %s)", (advanced) => {
    mode.advanced = advanced;
    engine({ type: "turn.completed", ok: true } as Partial<RuntimeEvent>);
    act(() => void vi.advanceTimersByTime(60 * 60_000));
    const sent = started + 72_000 + 60 * 60_000;
    const next: Message = { id: "next", role: "user", kind: "text", at: sent, text: "Add a chart" };
    const asking = busyBot([ask, intro, next]);
    render({ ...asking, turnStartedAt: sent, tasks: asking.tasks!.map((task) => ({ ...task, turnStartedAt: sent })) });
    expect(mascot()).not.toBeNull();
    expect(host.querySelector("[data-turn-silent]")).toBeNull();
    act(() => void vi.advanceTimersByTime(3 * 60_000));
    expect(host.querySelector("[data-turn-silent]")?.textContent).toBe("nothing new for 3 min");
  });

  it.each([true, false])("says only what the turn waits for while it waits for its place (advanced: %s)", (advanced) => {
    mode.advanced = advanced;
    const wait: Message = { id: "wait", role: "bot", kind: "activity", at: started + 72_000, tool: { name: "notice:Waiting for memory on this Cloud. Running now: 2. Ahead of this one: 0." } };
    render(busyBot([ask, wait]));
    act(() => void vi.advanceTimersByTime(3 * 60_000));
    expect(statusLine()).toContain("Waiting for memory on this Cloud.");
    expect(host.querySelector("[data-turn-silent]")).toBeNull();
  });

  describe.each([true, false])("a reply after a long pause (advanced: %s)", (advanced) => {
    const words = (delta: string) => engine({ type: "content.delta", streamKind: "assistant_text", delta } as Partial<RuntimeEvent>);
    const silence = () => host.querySelector("[data-turn-silent]")?.textContent;
    beforeEach(() => {
      mode.advanced = advanced;
      engine({ type: "turn.started" });
      words("I'll build");
      render(busyBot([ask]));
      act(() => void vi.advanceTimersByTime(5 * 60_000));
      expect(silence()).toBe("nothing new for 5 min");
    });

    it("stops saying nothing new came with the next word of the same reply", () => {
      words(" the dashboard");
      expect(silence()).toBeUndefined();
    });

    it("counts again from a reconnect that had to catch up, since what came meanwhile was not seen", () => {
      act(() => publishMissedFrames());
      expect(silence()).toBeUndefined();
      act(() => void vi.advanceTimersByTime(3 * 60_000));
      expect(silence()).toBe("nothing new for 3 min");
    });

    it("says nothing about silence while the connection is down, and keeps the count when nothing was missed", () => {
      stream.connected = false;
      render(busyBot([ask]));
      expect(silence()).toBeUndefined();
      act(() => void vi.advanceTimersByTime(60_000));
      expect(silence()).toBeUndefined();
      stream.connected = true;
      render(busyBot([ask]));
      expect(silence()).toBe("nothing new for 6 min");
    });
  });
  it("hides duplicate Teammates working line when ActiveWorkersStrip already shows active child workers", () => {
    mode.advanced = false;
    const waiting = busyBot([ask, intro], false);
    const parentThreadId = waiting.threadId;
    const withChild: Bot = {
      ...waiting,
      waitingForTeammates: true,
      tasks: [
        ...waiting.tasks!.map((task) => ({ ...task, waitingForTeammates: true })),
        {
          threadId: "child-worker-1",
          title: "Background job",
          createdAt: 10,
          busy: true,
          activity: "working",
          openedBy: { botId: waiting.id, name: waiting.name, threadId: parentThreadId, at: 10 },
        },
      ],
    };
    storeBots.current = [withChild];
    render(withChild);
    expect(mascot()).toBeNull();
    expect(host.querySelector(`[data-active-workers-strip="${parentThreadId}"]`)).not.toBeNull();
  });
});

describe.each([true, false])("a tool call that does not return (advanced: %s)", (advanced) => {
  const at = started + 72_000;
  const row = (itemId: string, name: string, tool: Partial<NonNullable<Message["tool"]>> = {}, begun = at): Message =>
    ({ id: `row-${itemId}`, role: "bot", kind: "activity", at: begun, turnId: "t1", tool: { name, itemId, ...tool } });
  const linear = row("linear", "mcp__linear__list_issues");
  const named = advanced ? "List issues" : "Working in Linear";
  const begin = (itemId: string) => engine({ type: "item.started", itemType: "tool", itemId, title: "tool" } as Partial<RuntimeEvent>);
  const end = (itemId: string) => engine({ type: "item.completed", itemType: "tool", itemId, ok: true } as Partial<RuntimeEvent>);
  /** Claude Code sends a heartbeat every 30 s while a tool runs. */
  const beat = (seconds: number) => { for (let past = 0; past < seconds; past += 30) { act(() => void vi.advanceTimersByTime(30_000)); engine({ type: "item.updated", itemType: "tool" } as Partial<RuntimeEvent>); } };
  const long = () => host.querySelector("[data-turn-silent]")?.textContent;
  beforeEach(() => {
    mode.advanced = advanced;
    engine({ type: "turn.started" });
  });

  it("is named with its minutes once past the silence threshold, though its engine keeps sending heartbeats, and goes with its result", () => {
    begin("linear");
    render(busyBot([ask, linear]));
    beat(30);
    expect(long()).toBeUndefined();
    beat(90);
    expect(statusLine()).toContain(`${named} · still running, 2 min`);
    beat(8 * 60);
    expect(statusLine()).toContain(`${named} · still running, 10 min`);
    beat(60 * 60);
    expect(long()).toBe("still running, 1 h");

    end("linear");
    render(busyBot([ask, { ...linear, tool: { ...linear.tool!, ok: true } }]));
    expect(long()).toBeUndefined();
  });

  it("says so in place of the silence of an engine that sends no heartbeat, and beside a command's own state", () => {
    begin("linear");
    render(busyBot([ask, linear]));
    act(() => void vi.advanceTimersByTime(5 * 60_000));
    expect(long()).toBe("still running, 5 min");

    const step = { activity: "command" as const, target: "npm run build" };
    engine({ type: "turn.progress", itemId: "build", ...step, quiet: { kind: "idle" } } as Partial<RuntimeEvent>);
    begin("build");
    render(busyBot([ask, { ...linear, tool: { ...linear.tool!, ok: true } }, row("build", "Bash", { step }, Date.now())]));
    expect(statusLine()).toContain("idle, no output yet");
    expect(long()).toBeUndefined();
    beat(3 * 60);
    expect(statusLine()).toContain("Running npm run build · idle, no output yet · still running, 3 min");
  });

  it("is still named once a call made beside it has ended, but not once the turn went on to later steps", () => {
    begin("linear");
    begin("read");
    end("read");
    const read = row("read", "Read", { ok: true }, at + 1_000);
    render(busyBot([ask, linear, read]));
    beat(3 * 60);
    expect(statusLine()).toContain(`${named} · still running, 3 min`);
    begin("later");
    end("later");
    render(busyBot([ask, linear, read, row("later", "Read", { ok: true }, at + 3 * 60_000)]));
    expect(long()).toBeUndefined();
  });

  it("counts from the person's answer, not from the question", () => {
    begin("linear");
    const card = { id: "card", role: "bot", kind: "options", at: at + 1_000, turnId: "t1", card: { title: "Allow?", options: [], requestId: "r1" } } as unknown as Message;
    engine({ type: "request.opened", requestId: "r1", requestType: "permission", tool: "linear", summary: "" } as Partial<RuntimeEvent>);
    act(() => void vi.advanceTimersByTime(20 * 60_000));
    engine({ type: "request.resolved", requestId: "r1", behavior: "allow", source: "user" } as Partial<RuntimeEvent>);
    render(busyBot([ask, linear, card]));
    beat(30);
    expect(long()).toBeUndefined();
    beat(90);
    expect(long()).toBe("still running, 2 min");
  });

  it("is known after the window reloads from when its row was made, unless it may have waited for the person", () => {
    resetTurnLive();
    act(() => void vi.advanceTimersByTime(12 * 60_000));
    render(busyBot([ask, linear]));
    expect(statusLine()).toContain(`${named} · still running, 12 min`);
    const card = { id: "card", role: "bot", kind: "options", at: at + 1_000, turnId: "t1", card: { title: "Allow?", options: [], requestId: "r1" } } as unknown as Message;
    render(busyBot([ask, linear, card]));
    expect(long()).toBeUndefined();
  });

  it("is not said while the connection is down, nor just after missed frames, when it may have ended meanwhile", () => {
    begin("linear");
    render(busyBot([ask, linear]));
    beat(5 * 60);
    stream.connected = false;
    render(busyBot([ask, linear]));
    expect(long()).toBeUndefined();
    act(() => publishMissedFrames());
    stream.connected = true;
    render(busyBot([ask, linear]));
    expect(long()).toBeUndefined();
    beat(30);
    expect(long()).toBe("still running, 5 min");
  });
});

describe("the mascot and its status line through a long turn", () => {
  it("stays after the bot's words while a started file tool runs", () => {
    engine({ type: "turn.started" });
    engine({ type: "item.completed", itemType: "assistant_text", text: intro.text! } as Partial<RuntimeEvent>);
    render(busyBot([ask, intro]));
    expect(mascot(), "the bot said a sentence mid-turn: the mascot must not vanish").not.toBeNull();
    expect(statusLine()).toBe("1m 12s");

    engine({ type: "turn.progress", activity: "write", itemId: "toolu_write", bytes: 0 } as Partial<RuntimeEvent>);
    engine({ type: "turn.progress", activity: "write", itemId: "toolu_write", file: "index.html", bytes: 14 * 1024 + 300 } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe("1m 12s");
    engine({ type: "item.started", itemType: "tool", itemId: "toolu_write", title: "Write" });
    expect(statusLine()).toBe("1m 12s · 1 step · Writing a file");

    act(() => void vi.advanceTimersByTime(10 * 60_000));
    expect(mascot()).not.toBeNull();
    expect(statusLine()).toBe("11m 12s · 1 step · Writing a file · nothing new for 10 min");
  });

  it("stays through a long silent tool, keeping the call's own words while it runs", () => {
    const bash: Message = { id: "bash", role: "bot", kind: "activity", at: started + 6_000, turnId: "t1", tool: { name: "Bash", itemId: "toolu_bash" } };
    engine({ type: "turn.progress", activity: "command", itemId: "toolu_bash", bytes: 20 } as Partial<RuntimeEvent>);
    engine({ type: "item.started", itemType: "tool", itemId: "toolu_bash", title: "Bash" } as Partial<RuntimeEvent>);
    render(busyBot([ask, intro, bash]));
    expect(statusLine()).toBe("1m 12s · 1 step · Running a command");
    for (let beat = 0; beat < 20; beat++) {
      act(() => void vi.advanceTimersByTime(30_000));
      engine({ type: "item.updated", itemType: "tool" } as Partial<RuntimeEvent>);
    }
    expect(mascot()).not.toBeNull();
    expect(statusLine()).toBe("11m 12s · 1 step · Running a command · still running, 10 min");

    engine({ type: "item.completed", itemType: "tool", itemId: "toolu_bash", ok: true } as Partial<RuntimeEvent>);
    render(busyBot([ask, intro, { ...bash, tool: { ...bash.tool!, ok: true } }]));
    expect(statusLine(), "with nothing reported, the line is its timer and how many steps the turn took").toBe("11m 12s · 1 step");
  });

  it("clears when the turn ends, even before busy winds down", () => {
    engine({ type: "turn.progress", activity: "write", itemId: "toolu_write", file: "index.html", bytes: 15_000 } as Partial<RuntimeEvent>);
    render(busyBot([ask, intro]));
    expect(mascot()).not.toBeNull();

    const done: Message = { id: "done", role: "bot", kind: "text", at: started + 80_000, text: "Done: index.html is ready.", turnId: "t1" };
    engine({ type: "item.started", itemType: "tool", itemId: "toolu_write", title: "Write" } as Partial<RuntimeEvent>);
    engine({ type: "item.completed", itemType: "tool", itemId: "toolu_write", ok: true } as Partial<RuntimeEvent>);
    engine({ type: "item.completed", itemType: "assistant_text", text: done.text! } as Partial<RuntimeEvent>);
    render(busyBot([ask, intro, done]));
    engine({ type: "turn.completed", ok: true } as Partial<RuntimeEvent>);
    act(() => void vi.advanceTimersByTime(600));
    expect(mascot(), "the reply settled and the turn ended: busy is still on, the mascot is not").toBeNull();
    expect(statusLine()).toBeNull();

    render(busyBot([ask, intro, done], false));
    expect(mascot()).toBeNull();
  });

  it("hides while the bot waits on the person, and the next turn starts clean", () => {
    engine({ type: "turn.progress", activity: "edit", itemId: "toolu_edit", file: "app.ts", bytes: 2048 } as Partial<RuntimeEvent>);
    const asking = busyBot([ask, intro]);
    render({ ...asking, activity: "waiting-on-you", tasks: asking.tasks!.map((task) => ({ ...task, activity: "waiting-on-you" })) });
    expect(mascot()).toBeNull();

    engine({ type: "turn.completed", ok: true } as Partial<RuntimeEvent>);
    const next: Message = { id: "next", role: "user", kind: "text", at: started + 90_000, text: "Add a chart" };
    render(busyBot([ask, intro, next]));
    expect(statusLine(), "the timer can show before the new turn's first frame").toBe("1m 12s");
    engine({ type: "turn.started", turnId: "t2" } as Partial<RuntimeEvent>);
    engine({ type: "content.delta", turnId: "t2", streamKind: "reasoning_text", delta: "Plan the chart" } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe("1m 12s · Thinking");
    expect(mascot()?.textContent).not.toContain("Plan the chart");
    engine({ type: "turn.wait_started", turnId: "t2", resource: "browser:private-seat", holder: { name: "private-holder" } });
    expect(statusLine()).toBe("1m 12s · Waiting for computer access");
    expect(mascot()?.outerHTML).not.toContain("private-");
    engine({ type: "turn.wait_ended", turnId: "t2", resource: "browser:private-seat", outcome: "acquired", waitedMs: 200 });
    expect(statusLine()).toBe("1m 12s · Thinking");
  });

  it("shows localized Thinking status in Simple mode without exposing raw reasoning text", async () => {
    await loadLocalePack("zh");
    setLocale("zh");
    mode.advanced = false;
    engine({ type: "turn.started", requestMessageId: ask.id });
    render(busyBot([ask]));
    expect(statusLine()).toBe("");
    engine({ type: "content.delta", streamKind: "reasoning_text", delta: "secret chain of thought" } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe("思考中");
    expect(mascot()?.outerHTML).not.toContain("secret chain of thought");
  });
});

describe("what the bot is doing right now", () => {
  const search: Message = { id: "search", role: "bot", kind: "activity", at: started + 4_000, turnId: "t1",
    tool: { name: "WebSearch", itemId: "s1", ok: true, step: { activity: "web", target: "Acme construction leads" } } };
  const bash: Message = { id: "bash", role: "bot", kind: "activity", at: started + 6_000, turnId: "t1",
    tool: { name: "Bash", itemId: "b1", step: { activity: "command", target: "scrape.py", detail: "python3 scrape.py --pages 40" } } };
  const toggle = () => host.querySelector<HTMLButtonElement>(".turn-presence button[aria-expanded]");
  const steps = () => [...host.querySelectorAll("[data-now-step]")].map((step) => `${step.getAttribute("data-now-step")}: ${step.querySelector("[dir=auto]")?.textContent}`);

  it("keeps raw step details in the explicit activity card and opens the Activity panel for this run", () => {
    engine({ type: "turn.started" });
    engine({ type: "item.started", itemType: "tool", itemId: "b1", title: "Bash" } as Partial<RuntimeEvent>);
    engine({ type: "turn.progress", activity: "command", itemId: "b1", target: "scrape.py", detail: "python3 scrape.py --pages 40", quiet: { kind: "busy" } } as Partial<RuntimeEvent>);
    render(busyBot([ask, search, bash]));
    expect(statusLine()).toBe("1m 12s · 1 step · Running a command");
    expect(host.querySelector("[data-turn-now]")?.getAttribute("title")).toBeNull();
    expect(mascot()?.outerHTML).not.toContain("scrape.py");
    expect(toggle()?.getAttribute("aria-label")).toBe("What Pepper is doing");
    expect(host.querySelector("[data-now-card]")).toBeNull();

    act(() => toggle()!.click());
    expect(steps()).toEqual(["done: Searched the web for “Acme construction leads”", "now: Running scrape.py"]);
    expect(host.querySelector("[data-now-step] [title]")).toBeNull();
    const seen: Array<ReturnType<typeof useActivityFocus>> = [];
    const probe = createRoot(document.createElement("div"));
    act(() => probe.render(createElement(() => { seen.push(useActivityFocus("bot")); return null; })));
    act(() => [...host.querySelectorAll<HTMLButtonElement>("[data-now-card] button")].find((button) => button.textContent === "Open activity")!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleActivity", open: true });
    expect(seen.at(-1)).toEqual({ botId: "bot", threadId: THREAD, turnId: "t1" });
    act(() => probe.unmount());
  });

  it("shows running command output in the opened card", () => {
    engine({ type: "turn.started" });
    engine({ type: "item.started", itemType: "tool", itemId: "b1", title: "Bash" } as Partial<RuntimeEvent>);
    engine({ type: "turn.progress", activity: "command", itemId: "b1", target: "scrape.py", quiet: { kind: "output", at: started + 72_000 - 125_000 },
      tail: ["page 39 of 40", "page 40 of 40"] } as Partial<RuntimeEvent>);
    render(busyBot([ask, bash]));
    expect(statusLine()).toBe("1m 12s · 1 step · Running a command");
    act(() => toggle()!.click());
    expect(host.querySelector("[data-now-output]")?.textContent).toBe("page 39 of 40\npage 40 of 40");
  });

  it("is the same calm line in Simple mode, where the card unfolds too", () => {
    mode.advanced = false;
    engine({ type: "turn.started" });
    engine({ type: "item.started", itemType: "tool", itemId: "b1", title: "Bash" } as Partial<RuntimeEvent>);
    engine({ type: "turn.progress", activity: "command", itemId: "b1", target: "scrape.py", quiet: { kind: "idle" } } as Partial<RuntimeEvent>);
    render(busyBot([ask, search, bash]));
    expect(statusLine()).toBe("Running a command");
    act(() => toggle()!.click());
    expect(steps()).toEqual(["done: Searched the web for “Acme construction leads”", "now: Running scrape.py"]);
  });
});

describe("verified automation updates in the accepted turn language", () => {
  it("uses the app language for guarded relay text, even when a host frame names that row", async () => {
    await loadLocalePack("zh");
    setLocale("zh");
    mode.advanced = false;
    const relay = { ...ask, relayed: true, text: "Update automation." };
    engine({ type: "turn.started", requestMessageId: relay.id });
    render(busyBot([relay]));
    engine({ type: "turn.progress", activity: "tool", itemId: "update", automation: { action: "update", phase: "started" } });
    expect(statusLine()).toBe("正在更新自动化");
    expect(host.querySelector("[data-turn-status]")?.getAttribute("lang")).toBe("zh");
  });

  it("uses the app language for a routine-generated user-role row", async () => {
    await loadLocalePack("zh");
    setLocale("zh");
    mode.advanced = false;
    const routine = { ...ask, automated: true, text: "Update the daily automation schedule tomorrow." };
    engine({ type: "turn.started", requestMessageId: routine.id });
    render(busyBot([routine]));
    engine({ type: "turn.progress", activity: "tool", itemId: "update", automation: { action: "update", phase: "started" } });
    expect(statusLine()).toBe("正在更新自动化");
    expect(host.querySelector("[data-turn-status]")?.getAttribute("lang")).toBe("zh");
  });

  it("uses the current operation and ignores a different finish or a retired turn", () => {
    mode.advanced = false;
    engine({ type: "turn.started", requestMessageId: ask.id });
    render(busyBot([ask]));
    for (const [action, label] of [
      ["view", "Checking automations"], ["create", "Creating automation"],
      ["update", "Updating automation"], ["pause", "Pausing automation"],
    ] as const) {
      engine({ type: "turn.progress", activity: "tool", itemId: action, automation: { action, phase: "started" } });
      expect(statusLine()).toBe(label);
      engine({ type: "turn.progress", activity: "tool", itemId: "other", automation: { action, phase: "finished" } });
      expect(statusLine()).toBe(label);
      act(() => vi.advanceTimersByTime(600));
      engine({ type: "turn.progress", activity: "tool", itemId: action, automation: { action, phase: "finished" } });
      expect(statusLine()).toBe("");
    }
    engine({ type: "turn.started", turnId: "t2" });
    engine({ type: "turn.progress", activity: "tool", itemId: "late", automation: { action: "update", phase: "started" } });
    expect(statusLine()).toBe("");
    engine({ type: "content.delta", streamKind: "assistant_text", turnId: "t2", delta: "Replying" });
    expect(statusLine()).toBe("Writing a reply");
  });

  it("renders a verified operation when start and finish are batched before paint", () => {
    mode.advanced = false;
    engine({ type: "turn.started", requestMessageId: ask.id });
    render(busyBot([ask]));
    const fast = (id: string, action: "view" | "update" | "pause") => act(() => {
      engine({ type: "turn.progress", activity: "tool", itemId: id, automation: { action, phase: "started" } });
      engine({ type: "turn.progress", activity: "tool", itemId: id, automation: { action, phase: "finished" } });
    });
    fast("update", "update");
    expect(statusLine()).toBe("Updating automation");
    act(() => vi.advanceTimersByTime(400));
    expect(statusLine()).toBe("Updating automation");
    act(() => vi.advanceTimersByTime(101));
    expect(statusLine()).toBe("");

    fast("view", "view");
    expect(statusLine()).toBe("Checking automations");
    fast("pause", "pause");
    expect(statusLine()).toBe("Pausing automation");
    engine({ type: "item.started", itemType: "tool", itemId: "read", step: { activity: "read", target: "private-path" } });
    expect(statusLine()).toBe("Reading a file");
    expect(mascot()?.outerHTML).not.toContain("private-path");

    fast("last-update", "update");
    expect(statusLine()).toBe("Updating automation");
    engine({ type: "turn.completed", ok: false });
    expect(statusLine() ?? "").not.toContain("Updating automation");
    engine({ type: "turn.started", turnId: "t2" });
    expect(statusLine()).toBe("");
  });

  it.each([
    { app: "en", language: "zh", text: "请更新这条自动化的运行时间。", status: "正在更新自动化" },
    { app: "zh", language: "en", text: "Please update when this automation runs.", status: "Updating automation" },
    { app: "zh", language: "en", text: "Update the daily automation schedule tomorrow.", status: "Updating automation" },
    { app: "zh", language: "en", text: "Update automation.", status: "Updating automation" },
    { app: "zh", language: "en", text: "Rename this automation.", status: "Updating automation" },
    { app: "zh", language: "en", text: "Rename yesterday’s automation schedule, keeping Monday mornings unchanged.", status: "Updating automation" },
    { app: "en", language: "ja", text: "この自動化を更新してください。", status: "自動化を更新中" },
    { app: "en", language: "ko", text: "이 자동화를 업데이트해 주세요.", status: "자동화 업데이트 중" },
    { app: "zh", language: "zh", text: "OK", status: "正在更新自动化" },
    { app: "en", language: "en", text: "好", status: "Updating automation" },
    { app: "fr", language: "fr", text: "Modifier cette automatisation.", status: "Mise à jour de l’automatisation" },
  ])("localizes the checked update from $language in the $app app", async ({ app, language, text, status }) => {
    await Promise.all([loadLocalePack(app), loadLocalePack(language)]);
    setLocale(app);
    mode.advanced = false;
    const person = { ...ask, text };
    const peer: Message = { ...ask, id: "peer", text: app === "zh" ? "另一个请求" : "Another request", peerAsk: { botId: "other", name: "Other" } };
    engine({ type: "turn.started", requestMessageId: person.id });
    render(busyBot([person, peer]));
    engine({ type: "item.started", itemType: "tool", itemId: "bare", title: "trigger", input: '{"action":"update","private":"raw-secret"}' });
    expect(statusLine()).not.toContain(status);
    engine({ type: "turn.progress", activity: "tool", itemId: "old", turnId: "old", automation: { action: "update", phase: "started" } });
    expect(statusLine()).not.toContain(status);
    engine({ type: "turn.progress", activity: "tool", itemId: "authorized", automation: { action: "update", phase: "started" },
      target: "private-target", detail: "private-tool-input" });
    expect(statusLine()).toBe(status);
    expect(host.querySelector("[data-turn-status]")?.getAttribute("lang")).toBe(language);
    expect(mascot()?.outerHTML).not.toMatch(/raw-secret|private-target|private-tool-input/);
    expect(activeLocale()).toBe(app);
    act(() => void vi.advanceTimersByTime(15_000));
    expect(statusLine()).toBe(status);
    engine({ type: "turn.progress", activity: "tool", itemId: "authorized", automation: { action: "update", phase: "finished" } });
    expect(statusLine()).not.toContain(status);
    engine({ type: "item.completed", itemType: "tool", itemId: "bare", ok: true });
    expect(statusLine()).toBe("");
  });
});

describe("live execution plan steps in the working indicator and card", () => {
  const toggle = () => host.querySelector<HTMLButtonElement>(".turn-presence button[aria-expanded]");
  const planRows = () => [...host.querySelectorAll("[data-now-plan-step]")].map((row) =>
    `${row.getAttribute("data-now-plan-step")}: ${row.querySelector("[dir=auto]")?.textContent}`);

  it("shows the active plan step instead of generic tool labels and expands the full checklist", () => {
    engine({ type: "turn.started", requestMessageId: ask.id });
    render(busyBot([ask]));
    engine({
      type: "turn.progress",
      activity: "tool",
      plan: [
        { label: "寻找 mini app", status: "completed" },
        { label: "检查布局", status: "completed" },
        { label: "修改 mini app 布局", activeLabel: "正在修改 mini app 布局", status: "in_progress" },
        { label: "验证结果", status: "pending" },
      ],
    } as Partial<RuntimeEvent>);
    engine({ type: "item.started", itemType: "tool", itemId: "b1", title: "Bash" } as Partial<RuntimeEvent>);
    engine({ type: "turn.progress", activity: "command", itemId: "b1", target: "scrape.py" } as Partial<RuntimeEvent>);

    expect(statusLine()).toBe("1m 12s · 1 step · 正在修改 mini app 布局 (3/4)");
    expect(mascot()?.outerHTML).not.toContain("scrape.py");
    expect(toggle()).not.toBeNull();

    act(() => toggle()!.click());
    expect(host.querySelector("[data-now-plan-count]")?.textContent).toBe("2/4");
    expect(planRows()).toEqual([
      "completed: 寻找 mini app",
      "completed: 检查布局",
      "in_progress: 正在修改 mini app 布局",
      "pending: 验证结果",
    ]);

    // Streaming the final reply takes priority over the plan step.
    engine({ type: "content.delta", streamKind: "assistant_text", delta: "Done" } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe("1m 12s · 1 step · Writing a reply");
  });

  it("shows the active plan step in Simple mode too and lets blocking waits take precedence", () => {
    mode.advanced = false;
    engine({ type: "turn.started", requestMessageId: ask.id });
    render(busyBot([ask]));
    engine({
      type: "turn.progress",
      activity: "tool",
      plan: [
        { label: "寻找 mini app", status: "in_progress" },
        { label: "验证结果", status: "pending" },
      ],
    } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe("寻找 mini app (1/2)");

    engine({ type: "turn.wait_started", resource: "browser:seat" } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe("Waiting for computer access");
    engine({ type: "turn.wait_ended", resource: "browser:seat", outcome: "acquired", waitedMs: 50 } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe("寻找 mini app (1/2)");
  });

  it("recovers the active plan from persisted set_plan tool rows when switching back mid-turn", () => {
    mode.advanced = false;
    const planMsg: Message = {
      id: "plan-row",
      role: "bot",
      kind: "activity",
      at: started + 3_000,
      turnId: "t1",
      tool: {
        name: "Run mcp_agents_set_plan",
        itemId: "call_plan_1",
        ok: true,
        input: JSON.stringify({
          steps: [
            { label: "梳理现有仓库结构", status: "completed" },
            { label: "设计分层知识库架构", status: "in_progress" },
            { label: "验证检索与对比能力", status: "pending" },
          ],
        }),
      },
    };
    const runningBash: Message = {
      id: "bash-row",
      role: "bot",
      kind: "activity",
      at: started + 5_000,
      turnId: "t1",
      tool: { name: "Bash", itemId: "b1" },
    };
    // No live turn.progress plan frame received in this window, only the persisted messages + running tool.
    engine({ type: "item.started", itemType: "tool", itemId: "b1", title: "Bash" } as Partial<RuntimeEvent>);
    render(busyBot([ask, planMsg, runningBash]));
    expect(statusLine()).toBe("设计分层知识库架构 (2/3)");
    act(() => toggle()!.click());
    expect(planRows()).toEqual([
      "completed: 梳理现有仓库结构",
      "in_progress: 设计分层知识库架构",
      "pending: 验证检索与对比能力",
    ]);
  });

  it("recovers persisted update_steps plans and keeps the checklist visible across Running a command updates", () => {
    mode.advanced = false;
    const stepsMsg: Message = {
      id: "update-steps-row",
      role: "bot",
      kind: "activity",
      at: started + 3_000,
      turnId: "t1",
      tool: {
        name: "update_steps",
        itemId: "call_steps_1",
        ok: true,
        input: JSON.stringify({
          steps: [
            { title: "读取配置", status: "done" },
            { title: "执行校验命令", status: "in_progress" },
            { title: "汇总结果", status: "pending" },
          ],
        }),
      },
    };
    const runningCmd: Message = {
      id: "cmd-row",
      role: "bot",
      kind: "activity",
      at: started + 5_000,
      turnId: "t1",
      tool: { name: "run_command", itemId: "cmd_1" },
    };
    engine({ type: "turn.started", requestMessageId: ask.id });
    engine({ type: "item.started", itemType: "tool", itemId: "cmd_1", title: "run_command" } as Partial<RuntimeEvent>);
    engine({ type: "turn.progress", activity: "command", itemId: "cmd_1", toolState: "running" } as Partial<RuntimeEvent>);
    render(busyBot([ask, stepsMsg, runningCmd]));
    expect(statusLine()).toBe("执行校验命令 (2/3)");
    act(() => toggle()!.click());
    expect(planRows()).toEqual([
      "completed: 读取配置",
      "in_progress: 执行校验命令",
      "pending: 汇总结果",
    ]);
  });

  it("does not render a separate top plan card when collapsed or expanded for checklist plan tool rows", () => {
    mode.advanced = false;
    const planMsg: Message = {
      id: "plan-checklist-row",
      role: "bot",
      kind: "activity",
      at: started + 3_000,
      turnId: "t1",
      tool: {
        name: "update_plan",
        itemId: "call_plan_2",
        ok: true,
        input: "- [~] 核对本机页面和项目版本\n- [ ] 检查实机画面与运行性能\n- [ ] 对照原版梳理差异和优先级",
      },
    };
    const runningBash: Message = {
      id: "bash-row",
      role: "bot",
      kind: "activity",
      at: started + 5_000,
      turnId: "t1",
      tool: { name: "Bash", itemId: "b1" },
    };
    engine({ type: "turn.started", requestMessageId: ask.id });
    engine({ type: "item.started", itemType: "tool", itemId: "b1", title: "Bash" } as Partial<RuntimeEvent>);
    render(busyBot([ask, planMsg, runningBash]));

    expect(statusLine()).toBe("核对本机页面和项目版本 (1/3)");
    expect(host.querySelector("[data-task-plan]")).toBeNull();
    expect(host.querySelector("[data-now-card]")).toBeNull();

    act(() => toggle()!.click());
    expect(host.querySelector("[data-task-plan]")).toBeNull();
    expect(host.querySelector("[data-now-plan-count]")?.textContent).toBe("0/3");
    expect(planRows()).toEqual([
      "in_progress: 核对本机页面和项目版本",
      "pending: 检查实机画面与运行性能",
      "pending: 对照原版梳理差异和优先级",
    ]);
  });

  it("shows animated thinking dots while waiting for the first step and maps named MCP tools past generic Using a tool", () => {
    mode.advanced = false;
    engine({ type: "turn.started", requestMessageId: ask.id });
    render(busyBot([ask]));
    expect(statusLine()).toBe("");
    expect(mascot()?.querySelectorAll(".animate-status-pulse")).toHaveLength(3);

    engine({ type: "item.started", itemType: "tool", itemId: "s1", title: "Run mcp_agents_session_search" } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe("Searching");
    expect(mascot()?.querySelectorAll(".animate-status-pulse")).toHaveLength(0);

    engine({ type: "item.completed", itemType: "tool", itemId: "s1", ok: true } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe("");
    expect(mascot()?.querySelectorAll(".animate-status-pulse")).toHaveLength(3);
  });

  it("surfaces parallel subagents in the live process tip both standalone and alongside an active plan", () => {
    mode.advanced = false;
    engine({ type: "turn.started", requestMessageId: ask.id });
    const subagentA: Message = {
      id: "sub-a",
      role: "bot",
      kind: "activity",
      at: started + 1_000,
      turnId: "t1",
      tool: {
        name: "Run invoke_subagent",
        itemId: "call_sub_1",
        step: { activity: "tool", target: "Mobile Dashboard Researcher" },
      },
    };
    const subagentB: Message = {
      id: "sub-b",
      role: "bot",
      kind: "activity",
      at: started + 1_200,
      turnId: "t1",
      tool: {
        name: "Run invoke_subagent",
        itemId: "call_sub_2",
        step: { activity: "tool", target: "Chat Connectivity Researcher" },
      },
    };
    const subagentC: Message = {
      id: "sub-c",
      role: "bot",
      kind: "activity",
      at: started + 1_400,
      turnId: "t1",
      tool: {
        name: "Run invoke_subagent",
        itemId: "call_sub_3",
        step: { activity: "tool", target: "Kusto Query Researcher" },
      },
    };
    render(busyBot([ask, subagentA]));
    expect(statusLine()).toBe("Running subagent: Mobile Dashboard Researcher");

    render(busyBot([ask, subagentA, subagentB]));
    expect(statusLine()).toBe("Running 2 subagents: Mobile Dashboard Researcher · Chat Connectivity Researcher");

    render(busyBot([ask, subagentA, subagentB, subagentC]));
    expect(statusLine()).toBe("Running 3 subagents: Mobile Dashboard Researcher · Chat Connectivity Researcher +1");

    render(busyBot([ask, subagentA, subagentB]));
    engine({
      type: "turn.progress",
      activity: "tool",
      plan: [
        { label: "Inspect telemetry repos", status: "in_progress" },
        { label: "Summarize OCM chat query", status: "pending" },
      ],
    } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe(
      "Inspect telemetry repos (1/2) · Running 2 subagents: Mobile Dashboard Researcher · Chat Connectivity Researcher",
    );
  });
});
