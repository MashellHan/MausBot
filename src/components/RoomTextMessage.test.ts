// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, setLocale, t } from "@/lib/i18n";
import type { Bot, Message } from "@/state/store";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  liveRow: null as Message | null,
  focusMessage: null as { messageId: string; matchText?: string; threadId: string; nonce: number } | null,
  tts: undefined as Record<string, unknown> | undefined,
  profileName: "Owner" as string | undefined,
  reactor: "user",
  advancedMode: false,
  rawPresentation: false,
  speech: { messageId: null as string | null, status: "idle" as "idle" | "speaking" },
  teammates: { peers: [] as Array<{ id: string; name: string }> },
  userAttachments: null as { display: string; images: unknown[]; files: unknown[] } | null,
  replyGroup: null as { images: unknown[]; files: unknown[]; originals: unknown[]; delivered: unknown[] } | null,
  chatMarkdownRenders: 0,
  lastChatMarkdownProps: null as Record<string, unknown> | null,
  lastMessageActionsProps: null as Record<string, unknown> | null,
  lastReplyQuoteProps: null as Record<string, unknown> | null,
  lastRawToggle: null as (() => void) | null,
}));

vi.mock("@/state/store-select", () => ({
  useStoreDispatch: () => fixture.dispatch,
  useStoreSelector: (selector: (s: {
    focusMessage: typeof fixture.focusMessage;
    config: { tts: typeof fixture.tts; profile: { name: typeof fixture.profileName } };
  }) => unknown) => selector({
    focusMessage: fixture.focusMessage,
    config: { tts: fixture.tts, profile: { name: fixture.profileName } },
  }),
}));

vi.mock("@/state/live-reply", () => ({
  useLiveRow: (_threadId: string, row: Message) => fixture.liveRow ?? row,
  isLiveReply: () => false,
  streamedReply: () => false,
}));

vi.mock("@/lib/cloud-guest", () => ({
  useReactor: () => fixture.reactor,
  useSpeakerViewer: () => (fixture.reactor !== "user" ? fixture.reactor : null),
}));

vi.mock("@/lib/interface-mode", () => ({
  useAdvancedMode: () => fixture.advancedMode,
}));

vi.mock("@/lib/raw-presentation", () => ({
  rawNeutralBubbleStyle: { background: "transparent" },
  useRawPresentation: () => fixture.rawPresentation,
}));

vi.mock("@/lib/tts/useSpeech", () => ({
  useSpeech: () => fixture.speech,
}));

vi.mock("@/state/team-people", () => ({
  useTeammates: () => fixture.teammates,
}));

vi.mock("./ThreadRefs", () => ({
  ThreadRefText: ({ text }: { text: string }) => createElement("span", { "data-testid": "thread-ref-text" }, text),
}));

vi.mock("./BugReportNote", () => ({
  BugReportNote: ({ report }: { report: { id?: string } }) =>
    createElement("div", { "data-testid": "bug-report-note" }, report.id ?? "bug"),
}));

vi.mock("./ChatMarkdown", () => ({
  ChatMarkdown: (props: { text: string }) => {
    fixture.chatMarkdownRenders += 1;
    fixture.lastChatMarkdownProps = props;
    return createElement("div", { "data-testid": "chat-markdown" }, props.text);
  },
}));

vi.mock("./ChatView", () => ({
  MessageBoundary: ({ children }: { children: ReactNode }) => createElement("div", { "data-testid": "message-boundary" }, children),
}));

vi.mock("./ReplyBlocks", () => ({
  ReplyBlocks: ({ blocks, tray, render }: {
    blocks: Array<{ kind: string; text: string }>;
    tray: ReactNode;
    render: (block: string) => ReactNode;
  }) => createElement(
    "div",
    { "data-testid": "reply-blocks" },
    blocks.map((block, index) => createElement("div", { key: index, "data-block-kind": block.kind }, render(block.text))),
    tray,
  ),
}));

vi.mock("./MessageActions", () => ({
  MESSAGE_ROW: "data-message-row",
  messageActionClass: "action-cls",
  MessageActions: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => {
    fixture.lastMessageActionsProps = rest;
    return createElement("div", { "data-testid": `actions-${String(rest.side)}` }, children);
  },
  CopyButton: ({ text }: { text: string }) => createElement("button", { type: "button", "data-testid": "copy-btn" }, text.slice(0, 12)),
  ReplyAction: ({ onReply }: { onReply: () => void }) =>
    createElement("button", { type: "button", "data-testid": "reply-btn", onClick: onReply }, "Reply"),
}));

vi.mock("./Reactions", () => ({
  ReactAction: () => createElement("button", { type: "button", "data-testid": "react-btn" }, "React"),
  ReactionChips: () => createElement("div", { "data-testid": "reaction-chips" }),
}));

vi.mock("./message-menu", () => ({
  replyAndCopy: () => [{ key: "reply", label: "Reply" }, { key: "copy", label: "Copy" }],
  roomPin: () => ({ key: "pin", label: "Pin" }),
  userMessageMenu: () => [{ key: "user-menu", label: "UserMenu" }],
  useBotMessageMenu: ({ onToggleRaw }: { onToggleRaw: () => void }) => {
    fixture.lastRawToggle = onToggleRaw;
    return [{ key: "raw", label: "Raw", onSelect: onToggleRaw }];
  },
}));

vi.mock("./ForkMessage", () => ({
  forkMessageItem: () => ({ key: "fork", label: "Fork" }),
  ForkLinks: () => createElement("div", { "data-testid": "fork-links" }),
}));

vi.mock("./RawMarkdownToggle", () => ({
  RawMarkdownView: ({ text }: { text: string }) => createElement("pre", { "data-testid": "raw-markdown" }, text),
  RawToggleAction: ({ onToggle }: { onToggle: () => void }) =>
    createElement("button", { type: "button", "data-testid": "raw-toggle-btn", onClick: onToggle }, "Hide raw"),
}));

vi.mock("./SpeakButton", () => ({
  speakReady: (_tts: unknown, voiceId: unknown, localVoice: boolean) => Boolean(voiceId || localVoice),
  SpeakButton: () => createElement("button", { type: "button", "data-testid": "speak-btn" }, "Speak"),
}));

vi.mock("./CitationUI", () => ({
  SentCitations: ({ citations, onNavigate }: { citations: unknown[]; onNavigate: (c: unknown) => void }) =>
    createElement("button", {
      type: "button",
      "data-testid": "sent-citations",
      onClick: () => onNavigate(citations[0]),
    }, `Citations:${citations.length}`),
}));

vi.mock("./ReplyQuote", () => ({
  ReplyQuote: (props: { onJump?: () => void; message: Message | null }) => {
    fixture.lastReplyQuoteProps = props;
    return createElement("button", {
      type: "button",
      "data-testid": "reply-quote",
      onClick: () => props.onJump?.(),
    }, props.message?.text ?? "missing");
  },
}));

vi.mock("./AttachmentGallery", () => ({
  useUserMessageAttachments: () => fixture.userAttachments,
  replyAttachmentGroup: () => fixture.replyGroup,
  AttachmentGallery: ({ beneath, align }: { beneath?: boolean; align?: "start" | "end" }) =>
    createElement("div", {
      "data-testid": beneath ? "reply-attachment-gallery" : "user-attachment-gallery",
      "data-align": align ?? "start",
    }),
  MessageAttachmentGallery: () => createElement("div", { "data-testid": "message-attachment-gallery" }),
}));

vi.mock("./VoiceNoteBubble", () => ({
  VoiceNoteBubble: ({ attachment }: { attachment: { path: string } }) =>
    createElement("div", { "data-testid": "voice-note" }, attachment.path),
}));

vi.mock("./RichMessageRow", () => ({
  UserLineNote: () => createElement("div", { "data-testid": "user-line-note" }),
}));

vi.mock("./ProgressiveIntakeNote", () => ({
  ConcurrentWorkerNote: ({ worker }: { worker: { label?: string } }) =>
    createElement("div", { "data-testid": "concurrent-worker-note" }, worker.label ?? "worker"),
}));

vi.mock("./RoomQueueList", () => ({
  RoutedByLine: ({ routedBy }: { routedBy: NonNullable<Message["routedBy"]> }) =>
    createElement("div", { "data-testid": "routed-by-line" }, `${routedBy.provider}:${Math.round(routedBy.probability * 100)}`),
}));

import { RoomTextMessage } from "./RoomTextMessage";

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "bot-1",
    name: "Maus",
    avatar: "mouse",
    color: "#3366ff",
    voice: "alloy",
    voicePlaybackRate: 1.2,
    ...overrides,
  } as Bot;
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-1",
    role: "assistant",
    kind: "text",
    text: "Hello from bot",
    at: 1_700_000_000_000,
    from: { botId: "bot-1", name: "Maus" },
    ...overrides,
  } as Message;
}

describe("RoomTextMessage", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await loadLocale("en");
    setLocale("en");
    fixture.dispatch.mockReset();
    fixture.liveRow = null;
    fixture.focusMessage = null;
    fixture.tts = undefined;
    fixture.profileName = "Owner";
    fixture.reactor = "user";
    fixture.advancedMode = false;
    fixture.rawPresentation = false;
    fixture.speech = { messageId: null, status: "idle" };
    fixture.teammates = { peers: [] };
    fixture.userAttachments = null;
    fixture.replyGroup = null;
    fixture.chatMarkdownRenders = 0;
    fixture.lastChatMarkdownProps = null;
    fixture.lastMessageActionsProps = null;
    fixture.lastReplyQuoteProps = null;
    fixture.lastRawToggle = null;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  function baseProps(overrides: Partial<Parameters<typeof RoomTextMessage>[0]> = {}) {
    return {
      groupId: "grp-1",
      threadId: "thr-1",
      dm: false,
      pinned: false,
      working: false,
      message: makeMessage(),
      members: [makeBot()],
      emerging: false,
      eager: false,
      onReply: vi.fn(),
      onNavigateCitation: vi.fn(async () => true),
      canReact: true,
      phone: false,
      locale: "en",
      localVoice: false,
      timestampBelow: false,
      ...overrides,
    };
  }

  async function renderMessage(overrides: Partial<Parameters<typeof RoomTextMessage>[0]> = {}) {
    const props = baseProps(overrides);
    await act(async () => {
      root.render(createElement(RoomTextMessage, props));
    });
    return props;
  }

  it("renders a bot message stripping leaked harness/thought tags, toggles raw markdown view, and wires reply/speak/fork actions", async () => {
    const message = makeMessage({
      text: "<thought>hidden reasoning</thought>Visible answer",
      routedBy: { provider: "gemini", probability: 0.92 },
      concurrentWorker: { label: "Worker A" } as unknown as Message["concurrentWorker"],
      attachments: [{ kind: "audio", path: "/tmp/note.ogg" } as unknown as NonNullable<Message["attachments"]>[number]],
    });
    const props = await renderMessage({ message });

    expect(host.querySelector('[data-look="message-bot"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="chat-markdown"]')?.textContent).toBe("Visible answer");
    expect(host.querySelector('[data-testid="concurrent-worker-note"]')?.textContent).toBe("Worker A");
    expect(host.querySelector('[data-testid="routed-by-line"]')?.textContent).toBe("gemini:92");
    expect(host.querySelector('[data-testid="voice-note"]')?.textContent).toBe("/tmp/note.ogg");
    expect(host.querySelector('[data-testid="speak-btn"]')).toBeTruthy();
    expect(fixture.lastMessageActionsProps?.reactionTarget).toEqual({ threadId: "thr-1", message });

    // Non-phone, non-DM, non-optimistic message includes fork action in bot menu.
    const menu = fixture.lastMessageActionsProps?.menu as Array<{ key: string }>;
    expect(menu.some((item) => item.key === "fork")).toBe(true);

    // Reply action invokes onReply with the message.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="reply-btn"]')!.click();
    });
    expect(props.onReply).toHaveBeenCalledWith(message);

    // Toggling raw view switches from ChatMarkdown to RawMarkdownView and exposes RawToggleAction.
    await act(async () => {
      fixture.lastRawToggle?.();
    });
    expect(host.querySelector('[data-testid="raw-markdown"]')?.textContent).toBe("Visible answer");
    expect(host.querySelector('[data-testid="chat-markdown"]')).toBeNull();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="raw-toggle-btn"]')!.click();
    });
    expect(host.querySelector('[data-testid="chat-markdown"]')?.textContent).toBe("Visible answer");
  });

  it("renders table replies via ReplyBlocks in simple mode and falls back to ChatMarkdown in advanced mode", async () => {
    const tableMessage = makeMessage({
      text: "Summary\n\n| Name | Score |\n| --- | --- |\n| Alpha | 99 |\n| Beta | 95 |",
    });
    await renderMessage({ message: tableMessage });
    expect(host.querySelector('[data-testid="reply-blocks"]')).toBeTruthy();
    expect(host.querySelector('[data-look="bot-bubble"]')?.className).toContain("w-full");

    // In advanced mode, simple=false so ReplyBlocks is bypassed and ChatMarkdown renders directly.
    fixture.advancedMode = true;
    await renderMessage({ message: makeMessage({ ...tableMessage, id: "msg-2" }) });
    expect(host.querySelector('[data-testid="reply-blocks"]')).toBeNull();
    expect(host.querySelector('[data-testid="chat-markdown"]')).toBeTruthy();
  });

  it("renders user message with collapse/expand, auto-expands on search focus, shows viaApi/reply quote jump, and omits fork on optimistic/DM messages", async () => {
    const longText = Array.from({ length: 18 }, (_, i) => `Line ${i + 1}: detailed user context`).join("\n");
    const replyTarget = makeMessage({ id: "target-1", text: "Original message" });
    const userMessage = makeMessage({
      id: "optimistic-1",
      role: "user",
      text: longText,
      via: "api",
      replyToId: "target-1",
      from: undefined,
    });
    await renderMessage({ message: userMessage, replyTarget, dm: true });

    expect(host.querySelector('[data-look="message-user"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="user-line-note"]')).toBeTruthy();
    expect(host.textContent).toContain(t("room.viaApi"));

    // Optimistic/DM messages do not receive forkAction or reactionTarget.
    const menu = fixture.lastMessageActionsProps?.menu as Array<{ key: string }>;
    expect(menu.some((item) => item.key === "fork")).toBe(false);
    expect(fixture.lastMessageActionsProps?.reactionTarget).toBeUndefined();

    // Clicking reply quote dispatches focusMessage jump.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="reply-quote"]')!.click();
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "focusMessage",
      threadId: "thr-1",
      messageId: "target-1",
    });

    // Long user message is collapsed and toggles expand/collapse via buttons.
    const showFullBtn = [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent === t("chat.showFull"))!;
    expect(showFullBtn).toBeTruthy();
    await act(async () => {
      showFullBtn.click();
    });
    const showLessBtn = [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent === t("chat.showLess"))!;
    expect(showLessBtn).toBeTruthy();
    await act(async () => {
      showLessBtn.click();
    });

    // Focus search match auto-expands the collapsed user message.
    fixture.focusMessage = { messageId: "optimistic-1", matchText: "Line 15", threadId: "thr-1", nonce: 1 };
    await renderMessage({ message: userMessage, replyTarget, dm: true, locale: "en-US" });
    expect([...host.querySelectorAll("button")].some((btn) => btn.textContent === t("chat.showLess"))).toBe(true);
  });

  it("memoizes RoomTextMessage via sameRow comparator, skipping re-render for unchanged drawn/voice member fields and re-rendering when voice changes", async () => {
    const message = makeMessage({ id: "memo-1", text: "Stable reply" });
    const onReply = vi.fn();
    const onNavigateCitation = vi.fn(async () => true);

    const firstProps = baseProps({
      message,
      members: [makeBot({ id: "bot-1", name: "Maus", voice: "alloy", voicePlaybackRate: 1.0 })],
      onReply,
      onNavigateCitation,
    });
    await act(async () => {
      root.render(createElement(RoomTextMessage, firstProps));
    });
    expect(fixture.chatMarkdownRenders).toBe(1);

    // New members array with identical drawn & voice properties should NOT trigger a re-render.
    await act(async () => {
      root.render(createElement(RoomTextMessage, {
        ...firstProps,
        members: [makeBot({ id: "bot-1", name: "Maus", voice: "alloy", voicePlaybackRate: 1.0 })],
      }));
    });
    expect(fixture.chatMarkdownRenders).toBe(1);

    // Changing voicePlaybackRate MUST bypass memo and re-render.
    await act(async () => {
      root.render(createElement(RoomTextMessage, {
        ...firstProps,
        members: [makeBot({ id: "bot-1", name: "Maus", voice: "alloy", voicePlaybackRate: 1.5 })],
      }));
    });
    expect(fixture.chatMarkdownRenders).toBe(2);
  });

  it("renders attachment-only bot messages via MessageAttachmentGallery without ChatMarkdown", async () => {
    const imgOnly = makeMessage({
      id: "msg-img",
      text: "",
      attachments: [{ kind: "image", path: "/tmp/pic.png" } as unknown as NonNullable<Message["attachments"]>[number]],
    });
    await renderMessage({ message: imgOnly });
    expect(host.querySelector('[data-testid="message-attachment-gallery"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="chat-markdown"]')).toBeNull();
  });

  it("passes align='end' to user AttachmentGallery and omits user bubble chrome for attachment-only user messages", async () => {
    fixture.userAttachments = {
      display: "",
      images: [{ path: "/store/123e4567-e89b-42d3-a456-426614174000.png", name: "photo.png", private: true }],
      files: [],
    };
    const imgOnlyUser = makeMessage({
      id: "msg-user-img",
      role: "user",
      text: "[Image: /store/123e4567-e89b-42d3-a456-426614174000.png]",
      from: undefined,
    });
    await renderMessage({ message: imgOnlyUser });
    const gallery = host.querySelector('[data-testid="user-attachment-gallery"]');
    expect(gallery?.getAttribute("data-align")).toBe("end");
    const bubble = host.querySelector('[data-look="user-bubble"]');
    expect(bubble?.className).not.toContain("bg-bubble-user");
    expect(host.querySelector('[data-citation-source="msg-user-img"]')).toBeNull();

    // User message with both image and caption keeps user bubble styling and end-aligned gallery.
    fixture.userAttachments = {
      display: "See screenshot",
      images: [{ path: "/store/123e4567-e89b-42d3-a456-426614174000.png", name: "photo.png", private: true }],
      files: [],
    };
    await renderMessage({
      message: makeMessage({
        id: "msg-user-caption",
        role: "user",
        text: "[Image: /store/123e4567-e89b-42d3-a456-426614174000.png]\nSee screenshot",
        from: undefined,
      }),
    });
    expect(host.querySelector('[data-testid="user-attachment-gallery"]')?.getAttribute("data-align")).toBe("end");
    expect(host.querySelector('[data-look="user-bubble"]')?.className).toContain("bg-bubble-user");
    expect(host.querySelector('[data-citation-source="msg-user-caption"]')).toBeTruthy();
  });
});
