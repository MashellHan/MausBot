// @vitest-environment happy-dom
import { createElement, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { restoreComposerDraft, useComposerDraft, useFailedComposerSends } from "@/lib/drafts";
import type { Action, Bot, Group } from "@/state/store";
import { useComposerQueuedMessages, type ComposerQueuedItem } from "./use-composer-queued-messages";
import { handleComposerPaste } from "./composer-paste";
import type { Attachment } from "@/lib/composer-attachments";

const bot: Bot = {
  id: "bot-1",
  threadId: "thread-1",
  name: "Scout",
  title: "",
  description: "",
  color: "blue",
  notifications: false,
  unread: false,
  busy: true,
  messages: [],
  modelSelection: { instanceId: "claude", model: "test" },
};

const group: Group = {
  id: "group-1",
  threadId: "room-1",
  name: "Team",
  memberIds: [bot.id],
  defaultResponder: { kind: "member", botId: bot.id },
  bulletin: "",
  unread: false,
  createdAt: 1,
  setupCompletedAt: 1,
  messages: [],
  working: true,
  busyBotId: bot.id,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useComposerQueuedMessages", () => {
  it("hides queued messages in shared team chats and dispatches interrupt/cancel/steer for bot and room", () => {
    const dispatch = vi.fn<(action: Action) => void>();
    const draftId = "bot:bot-1:thread-1";
    restoreComposerDraft(draftId, { text: "", attachments: [] });

    let latest!: ReturnType<typeof useComposerQueuedMessages>;
    function Harness(props: {
      useGroup?: boolean;
      sharedChat?: boolean;
      canSteer?: boolean;
      queued?: ComposerQueuedItem[];
    }) {
      const draftIdRef = useRef(draftId);
      const inputRef = useRef<HTMLTextAreaElement | null>(null);
      latest = useComposerQueuedMessages({
        bot: props.useGroup ? undefined : bot,
        group: props.useGroup ? group : undefined,
        threadId: props.useGroup ? group.threadId : bot.threadId,
        draftId,
        draftIdRef,
        inputRef,
        queued: props.queued ?? [{ queueId: "q1", text: "follow up" }],
        sharedChat: props.sharedChat ?? false,
        busy: true,
        locked: false,
        blocking: false,
        canSteer: props.canSteer ?? true,
        steerSupport: (props.canSteer ?? true) ? "yes" : "no",
        groupBusyBotId: props.useGroup ? bot.id : null,
        dispatch,
      });
      return createElement("textarea", { ref: inputRef });
    }

    flushSync(() => root.render(createElement(Harness, { sharedChat: true })));
    expect(latest.queuedMessages).toEqual([]);
    expect(latest.canSteerQueued).toBe(false);

    flushSync(() => root.render(createElement(Harness, { sharedChat: false })));
    expect(latest.pendingCount).toBe(1);
    expect(latest.canSteerQueued).toBe(true);

    latest.interruptTurn();
    expect(dispatch).toHaveBeenLastCalledWith({ type: "interrupt", botId: bot.id, threadId: bot.threadId });

    flushSync(() => latest.steerQueued());
    expect(latest.steering).toBe(true);
    const steerCall = dispatch.mock.calls.at(-1)?.[0] as { type: string; onSettled?: () => void };
    expect(steerCall.type).toBe("steerQueued");
    flushSync(() => steerCall.onSettled?.());
    expect(latest.steering).toBe(false);

    latest.cancelQueued("q1");
    expect(dispatch).toHaveBeenLastCalledWith({ type: "cancelQueued", botId: bot.id, threadId: bot.threadId, queueId: "q1" });

    flushSync(() => root.render(createElement(Harness, { useGroup: true, canSteer: true })));
    latest.interruptTurn();
    expect(dispatch).toHaveBeenLastCalledWith({ type: "interruptGroup", groupId: group.id, threadId: group.threadId });

    flushSync(() => latest.steerQueued());
    const groupSteerCall = dispatch.mock.calls.at(-1)?.[0] as { type: string } | undefined;
    expect(groupSteerCall?.type).toBe("steerGroupQueued");

    latest.cancelQueued("q1");
    expect(dispatch).toHaveBeenLastCalledWith({ type: "cancelGroupQueued", groupId: group.id, threadId: group.threadId, queueId: "q1" });
  });

  it("restores cancelled queued text into the composer draft and moves caret to inserted text", () => {
    const dispatch = vi.fn<(action: Action) => void>();
    const draftId = "bot:bot-1:edit-q";
    restoreComposerDraft(draftId, { text: " existing", attachments: [] });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });

    let latest!: ReturnType<typeof useComposerQueuedMessages>;
    let draftText = "";
    let failedCount = 0;

    function Harness() {
      const [text] = useComposerDraft(draftId);
      const failed = useFailedComposerSends(draftId);
      draftText = text;
      failedCount = failed.length;
      const draftIdRef = useRef(draftId);
      const inputRef = useRef<HTMLTextAreaElement | null>(null);
      latest = useComposerQueuedMessages({
        bot,
        group: undefined,
        threadId: bot.threadId,
        draftId,
        draftIdRef,
        inputRef,
        queued: [{ queueId: "q-edit", text: "queued words" }],
        sharedChat: false,
        busy: true,
        locked: false,
        blocking: false,
        canSteer: true,
        steerSupport: "yes",
        groupBusyBotId: null,
        dispatch,
      });
      return createElement("textarea", { ref: inputRef, value: text, readOnly: true });
    }

    flushSync(() => root.render(createElement(Harness)));
    latest.editQueued("q-edit");
    const cancelAction = dispatch.mock.calls.at(-1)?.[0] as { type: string; onCancelled?: () => void };
    expect(cancelAction.type).toBe("cancelQueued");
    flushSync(() => cancelAction.onCancelled?.());
    expect(draftText).toBe("queued words\n\n existing");
    expect(failedCount).toBe(0);
    restoreComposerDraft(draftId, { text: "", attachments: [] });
  });
});

describe("handleComposerPaste", () => {
  function makeClipboardEvent(opts: {
    text?: string;
    files?: File[];
    items?: Array<{ kind: string; type: string; getAsFile: () => File | null }>;
    types?: string[];
    selectionStart?: number;
    selectionEnd?: number;
  }) {
    const preventDefault = vi.fn();
    const textarea = document.createElement("textarea");
    textarea.value = "hello world";
    textarea.selectionStart = opts.selectionStart ?? 0;
    textarea.selectionEnd = opts.selectionEnd ?? 0;
    const files = opts.files ?? [];
    const items = opts.items ?? [];
    const types = opts.types ?? [];
    return {
      preventDefault,
      currentTarget: textarea,
      clipboardData: {
        files,
        items,
        types,
        getData: (mime: string) => (mime === "text/plain" ? (opts.text ?? "") : ""),
      },
    } as unknown as React.ClipboardEvent<HTMLTextAreaElement>;
  }

  it("rejects pasted images when the target engine does not support images", () => {
    const dispatch = vi.fn<(action: Action) => void>();
    const image = new File(["png"], "shot.png", { type: "image/png" });
    const event = makeClipboardEvent({
      items: [{ kind: "file", type: "image/png", getAsFile: () => image }],
      types: ["Files"],
    });

    handleComposerPaste(event, {
      draftId: "bot:1:t1",
      text: "",
      attachments: [],
      engineSupportsImages: false,
      threads: [],
      currentBotId: "1",
      inputRef: { current: null },
      pickFiles: vi.fn(async () => {}),
      uploadImage: vi.fn(async () => {}),
      editText: vi.fn(),
      editAttachments: vi.fn(),
      setCaret: vi.fn(),
      setAttachmentNotice: vi.fn(),
      dispatch,
    });

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
  });

  it("converts long pasted plain text into a paste attachment and trims selected range", () => {
    const editText = vi.fn();
    const setCaret = vi.fn();
    let attached: Attachment[] = [];
    const editAttachments = vi.fn((update: React.SetStateAction<Attachment[]>) => {
      attached = typeof update === "function" ? update(attached) : update;
    });
    const longText = "line\n".repeat(400);
    const event = makeClipboardEvent({
      text: longText,
      selectionStart: 5,
      selectionEnd: 11,
    });

    handleComposerPaste(event, {
      draftId: "bot:1:t1",
      text: "hello world",
      attachments: [],
      engineSupportsImages: true,
      threads: [],
      currentBotId: "1",
      inputRef: { current: null },
      pickFiles: vi.fn(async () => {}),
      uploadImage: vi.fn(async () => {}),
      editText,
      editAttachments,
      setCaret,
      setAttachmentNotice: vi.fn(),
      dispatch: vi.fn(),
    });

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(editText).toHaveBeenCalledWith("hello");
    expect(setCaret).toHaveBeenCalledWith(5);
    expect(attached).toHaveLength(1);
    expect(attached[0]?.kind).toBe("paste");
  });

  it("passes non-image pasted files directly to pickFiles", () => {
    const pickFiles = vi.fn(async () => {});
    const doc = new File(["csv"], "report.csv", { type: "text/csv" });
    const event = makeClipboardEvent({
      files: [doc],
      items: [{ kind: "file", type: "text/csv", getAsFile: () => doc }],
      types: ["Files"],
    });

    handleComposerPaste(event, {
      draftId: "bot:1:t1",
      text: "",
      attachments: [],
      engineSupportsImages: true,
      threads: [],
      currentBotId: "1",
      inputRef: { current: null },
      pickFiles,
      uploadImage: vi.fn(async () => {}),
      editText: vi.fn(),
      editAttachments: vi.fn(),
      setCaret: vi.fn(),
      setAttachmentNotice: vi.fn(),
      dispatch: vi.fn(),
    });

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(pickFiles).toHaveBeenCalledWith([doc]);
  });
});
