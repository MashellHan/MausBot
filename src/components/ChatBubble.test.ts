// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";
import { contrastRatio } from "@/lib/color-contrast";
import { rawNeutralBubbleStyle } from "@/lib/raw-presentation";
import { ChatBusyContext } from "./MessageActions";
import type { ChatRows } from "./ChatBubble";

vi.mock("./ChatMarkdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ChatMarkdown")>();
  return {
    ...actual,
    ChatMarkdown: ({ text }: { text: string }) => createElement("p", { "data-md": "" }, text),
  };
});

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

  it("preserves bg-bubble-user and high-contrast tokens for paired-device/other-speaker user bubbles in raw + simple mode", () => {
    const rows = makeRows({
      simple: true,
      raw: true,
      bubbleStyle: rawNeutralBubbleStyle,
      speakerViewer: "desktop-owner",
    });
    const pairedUserMessage = makeMessage({
      id: "u-paired",
      role: "user",
      text: "Sent from MX Safari on iPhone",
      sender: { id: "ses-pwa", name: "MX Safari on iPhone" },
      intake: { mode: "readonly-concurrent", state: "answered", updatedAt: 60 },
    });
    const botReply = makeMessage({
      id: "b-reply",
      role: "bot",
      text: "Acknowledged.",
    });

    const html = renderToStaticMarkup(
      createElement(
        ChatRowsContext.Provider,
        { value: rows },
        createElement(
          "div",
          null,
          createElement(Bubble, {
            message: pairedUserMessage,
            editing: false,
            pinned: false,
            onStartEdit: vi.fn(),
            onCancelEdit: vi.fn(),
            onSubmitEdit: vi.fn(),
            onReply: vi.fn(),
          }),
          createElement(Bubble, {
            message: botReply,
            editing: false,
            pinned: false,
            onStartEdit: vi.fn(),
            onCancelEdit: vi.fn(),
            onSubmitEdit: vi.fn(),
            onReply: vi.fn(),
          }),
        ),
      ),
    );

    expect(html).toContain("MX Safari on iPhone");
    expect(html).toContain(">Replied directly</span>");
    expect(html).not.toContain("bg-[#1c1c1c]");
    expect(html).not.toContain("text-white");
    expect(html).not.toContain("user-bubble-colored");

    const userBubbleMatch = html.match(/<div data-chat-bubble="simple" data-look="user-bubble" data-raw-bubble="" class="([^"]+)"/);
    expect(userBubbleMatch).not.toBeNull();
    expect(userBubbleMatch![1]).toContain("bg-bubble-user");
    expect(userBubbleMatch![1]).toContain("text-ink");

    const botBubbleMatch = html.match(/<div data-chat-bubble="simple" data-look="bot-bubble" data-raw-bubble="" class="([^"]+)"/);
    expect(botBubbleMatch).not.toBeNull();
    expect(botBubbleMatch![1]).not.toContain("bg-bubble-user");
    expect(botBubbleMatch![1]).not.toContain("user-bubble-colored");

    const styles = readFileSync("src/styles.css", "utf8");
    expect(styles).toContain('[data-chat-bubble="simple"][data-raw-bubble][data-look="bot-bubble"]:not(.user-bubble-colored):not(.bg-bubble-user)');
    expect(styles).not.toContain('[data-chat-bubble="simple"][data-raw-bubble]:not(.user-bubble-colored):not(.bg-bubble-user)');
    const rawUserBlock = styles.match(/\[data-interface-mode="raw"\] \.bg-bubble-user:not\(\.user-bubble-colored\) \{([\s\S]*?)\}/);
    expect(rawUserBlock).not.toBeNull();
    for (const token of ["--color-ink", "--color-ink-secondary", "--color-ink-tertiary", "--color-accent", "--color-danger", "--color-success"]) {
      const m = rawUserBlock![1]!.match(new RegExp(`${token}:\\s*(#[0-9a-fA-F]+)`));
      expect(m, token).not.toBeNull();
      expect(contrastRatio(m![1]!, "#1c1c1c"), `${token} on #1c1c1c`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(m![1]!, "#303030"), `${token} on #303030`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("marks bubble row, min-w-0 bubble, and message-time hook for narrow chat-column container queries", () => {
    const html = renderToStaticMarkup(
      createElement(
        ChatRowsContext.Provider,
        { value: makeRows({ simple: true, raw: true }) },
        createElement(Bubble, {
          message: makeMessage({ id: "b-hooks", role: "bot", text: "Hello narrow column" }),
          editing: false,
          pinned: false,
          onStartEdit: vi.fn(),
          onCancelEdit: vi.fn(),
          onSubmitEdit: vi.fn(),
          onReply: vi.fn(),
        }),
      ),
    );
    expect(html).toContain("data-bubble-row");
    expect(html).toContain("data-message-time");
    expect(html).toContain('data-chat-bubble="simple"');
  });

  it("aligns user attachment galleries to the end edge and shrink-wraps single-image bubbles with or without text, while keeping bot galleries start-aligned", () => {
    const userImgTag = '<attached-image path="/store/123e4567-e89b-42d3-a456-426614174000.png" name="photo.png" />';
    const userImgOnly = makeMessage({
      id: "u-img-only",
      role: "user",
      text: userImgTag,
    });
    const userImgShortText = makeMessage({
      id: "u-img-short",
      role: "user",
      text: `${userImgTag}\nShort caption`,
    });
    const userImgLongText = makeMessage({
      id: "u-img-long",
      role: "user",
      text: `${userImgTag}\nThis is a much longer user caption that naturally widens the user bubble beyond a portrait thumbnail.`,
    });
    const botImgOnly = makeMessage({
      id: "b-img-only",
      role: "bot",
      text: "",
      attachments: [{ kind: "image", path: "/store/223e4567-e89b-42d3-a456-426614174000.png", mime: "image/png" }],
    });

    const html = renderToStaticMarkup(
      createElement(
        ChatRowsContext.Provider,
        { value: makeRows({ simple: true }) },
        createElement(
          "div",
          null,
          ...[userImgOnly, userImgShortText, userImgLongText, botImgOnly].map((message) =>
            createElement(Bubble, {
              key: message.id,
              message,
              editing: false,
              pinned: false,
              onStartEdit: vi.fn(),
              onCancelEdit: vi.fn(),
              onSubmitEdit: vi.fn(),
              onReply: vi.fn(),
            }),
          ),
        ),
      ),
    );

    const sections = [...html.matchAll(/<section[^>]*data-align="(start|end)" class="([^"]+)"[^>]*>/g)];
    expect(sections.map((match) => match[1])).toEqual(["end", "end", "end", "start"]);
    for (const [, align, cls] of sections) {
      expect(cls).toContain("w-fit");
      expect(cls).not.toContain("w-[min(34rem,70vw)]");
      if (align === "end") expect(cls).toContain("ms-auto");
      else expect(cls).not.toContain("ms-auto");
    }
  });
});
