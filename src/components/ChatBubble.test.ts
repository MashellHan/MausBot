// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";
import { ChatBusyContext } from "./MessageActions";
import type { ChatRows } from "./ChatBubble";

vi.mock("./ChatMarkdown", () => ({
  ChatMarkdown: ({ text }: { text: string }) => createElement("p", { "data-md": "" }, text),
}));

vi.mock("./CitationUI", () => ({
  SentCitations: () => null,
}));

const { Bubble, ChatRowsContext, useChatRows } = await import("./ChatBubble");

const makeRows = (patch: Partial<ChatRows> = {}): ChatRows => ({
  botId: "atlas",
  threadId: "thread-1",
  botName: "Atlas",
  botColor: "green",
  tts: undefined,
  localVoice: false,
  playbackRate: 1,
  hasMore: false,
  bots: [],
  mentionPeers: [],
  mentionPerson: {},
  speakerViewer: null,
  focus: null,
  showToolCalls: false,
  locale: "en",
  dispatch: vi.fn(),
  onBranch: () => true,
  conversational: false,
  simple: false,
  raw: false,
  canReact: false,
  openedAt: 100,
  phone: false,
  ...patch,
});

const makeMessage = (patch: Partial<Message> = {}): Message => ({
  id: "msg-1",
  role: "user",
  kind: "text",
  at: 50,
  text: "Check the deploy status",
  ...patch,
});

let host: HTMLDivElement;
let root: Root;

const render = (element: ReturnType<typeof createElement>) => flushSync(() => root.render(element));

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("ChatBubble", () => {
  it("throws from useChatRows when rendered outside ChatRowsContext", () => {
    function Outside() {
      useChatRows();
      return null;
    }
    expect(() => renderToStaticMarkup(createElement(Outside))).toThrow("a chat row outside ChatView");
  });

  it("renders a user bubble, expands and collapses long text, and switches between message versions", () => {
    const dispatch = vi.fn();
    const rows = makeRows({ dispatch });
    const v1 = makeMessage({ id: "v1", text: "word ".repeat(160) });
    const v2 = makeMessage({ id: "v2", text: "Updated prompt" });

    render(
      createElement(
        ChatRowsContext.Provider,
        { value: rows },
        createElement(
          ChatBusyContext.Provider,
          { value: false },
          createElement(Bubble, {
            message: v1,
            editing: false,
            pinned: false,
            versions: [v1, v2],
            onStartEdit: vi.fn(),
            onCancelEdit: vi.fn(),
            onSubmitEdit: vi.fn(),
            onReply: vi.fn(),
          }),
        ),
      ),
    );

    const showFull = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("Show full")) as HTMLButtonElement;
    expect(showFull).toBeDefined();
    flushSync(() => showFull.click());

    const showLess = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("Show less")) as HTMLButtonElement;
    expect(showLess).toBeDefined();
    flushSync(() => showLess.click());
    expect([...host.querySelectorAll("button")].some((btn) => btn.textContent?.includes("Show full"))).toBe(true);

    expect(host.textContent).toContain("1/2");
    const nextVersion = host.querySelector('button[title="Next version"]') as HTMLButtonElement;
    flushSync(() => nextVersion.click());
    expect(dispatch).toHaveBeenCalledWith({
      type: "switchBranch",
      botId: "atlas",
      threadId: "thread-1",
      messageId: "v2",
    });
  });

  it("renders an inline editor when editing a plain user message and submits the updated text", () => {
    const onSubmitEdit = vi.fn();
    const onCancelEdit = vi.fn();
    const rows = makeRows();
    const message = makeMessage({ id: "u-edit", text: "Draft line" });

    render(
      createElement(
        ChatRowsContext.Provider,
        { value: rows },
        createElement(Bubble, {
          message,
          editing: true,
          pinned: false,
          onStartEdit: vi.fn(),
          onCancelEdit,
          onSubmitEdit,
          onReply: vi.fn(),
        }),
      ),
    );

    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea.value).toBe("Draft line");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    flushSync(() => {
      setter?.call(textarea, "Edited line");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    flushSync(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });

    expect(onSubmitEdit).toHaveBeenCalledWith("u-edit", "Edited line");
  });

  it("folds an earlier check-before-done bot answer until opened and expands on click", () => {
    const rows = makeRows();
    const botReply = makeMessage({
      id: "b-round-1",
      role: "bot",
      text: "First draft answer before review.",
    });

    render(
      createElement(
        ChatRowsContext.Provider,
        { value: rows },
        createElement(Bubble, {
          message: botReply,
          earlierRound: 1,
          editing: false,
          pinned: false,
          onStartEdit: vi.fn(),
          onCancelEdit: vi.fn(),
          onSubmitEdit: vi.fn(),
          onReply: vi.fn(),
        }),
      ),
    );

    const compact = host.querySelector('[data-testid="earlier-answer"]') as HTMLButtonElement;
    expect(compact).not.toBeNull();
    expect(host.querySelector("[data-md]")).toBeNull();

    flushSync(() => compact.click());
    expect(host.querySelector("[data-md]")?.textContent).toBe("First draft answer before review.");
  });
});
