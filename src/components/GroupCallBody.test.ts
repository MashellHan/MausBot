// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import { currentCall, endCall, startCall } from "@/lib/call";
import type { SpeechSnapshot } from "@/lib/tts";
import type { Action, Bot, Group, Message } from "@/state/store";

type TranscriptLine = { text?: string; partial?: boolean; error?: boolean };
type SpeechEndInfo = { code: number; reason?: string; message?: string };

const fixture = vi.hoisted(() => ({
  config: { tts: { configured: true, ready: true, playbackRate: 1.25 } } as Record<string, unknown>,
  dispatch: vi.fn<(action: Action) => void>(),
  speechState: {
    status: "idle",
    caption: undefined,
    error: undefined,
  } as SpeechSnapshot,
  isSpeaking: false,
  speak: vi.fn(),
  stop: vi.fn(),
  speechStart: vi.fn(),
  speechStop: vi.fn(),
  speechFinish: vi.fn(),
  transcriptListeners: new Set<(line: TranscriptLine) => void>(),
  endListeners: new Set<(info: SpeechEndInfo) => void>(),
  pushToTalkActive: false,
  pushToTalkErrorCb: null as (() => void) | null,
  level: 0.42,
}));

vi.mock("@/state/store-select", () => ({
  useStoreSelector: (selector: (state: { config: Record<string, unknown> }) => unknown) =>
    selector({ config: fixture.config }),
  useStoreDispatch: () => fixture.dispatch,
}));

vi.mock("@/lib/tts", () => ({
  speaker: {
    speak: fixture.speak,
    stop: fixture.stop,
    isSpeaking: () => fixture.isSpeaking,
    subscribe: () => () => {},
    get state() {
      return fixture.speechState;
    },
  },
}));

vi.mock("@/lib/tts/useSpeech", () => ({
  useSpeech: () => fixture.speechState,
}));

vi.mock("@/lib/call-level", () => ({
  useCallLevel: () => fixture.level,
}));

vi.mock("@/lib/push-to-talk", () => ({
  pushToTalkKeys: () => "Control + Option",
  usePushToTalk: (
    _id: string,
    _bridge: unknown,
    _enabled: boolean,
    onError: () => void,
  ) => {
    fixture.pushToTalkErrorCb = onError;
    return fixture.pushToTalkActive;
  },
}));

vi.mock("@/lib/speech", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/speech")>();
  return {
    ...original,
    speechBridge: () => ({
      speechStart: fixture.speechStart,
      speechStop: fixture.speechStop,
      speechFinish: fixture.speechFinish,
      onSpeechTranscript: (cb: (line: TranscriptLine) => void) => {
        fixture.transcriptListeners.add(cb);
        return () => {
          fixture.transcriptListeners.delete(cb);
        };
      },
      onSpeechEnd: (cb: (info: SpeechEndInfo) => void) => {
        fixture.endListeners.add(cb);
        return () => {
          fixture.endListeners.delete(cb);
        };
      },
    }),
  };
});

const { default: GroupCall } = await import("./GroupCallBody");

function makeBot(id: string, name: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id,
    threadId: `thread-${id}`,
    name,
    title: "",
    description: "",
    color: "green",
    voice: `voice-${id}`,
    notifications: true,
    unread: false,
    messages: [],
    modelSelection: { instanceId: "claude", model: "m" },
    ...overrides,
  };
}

function makeGroup(overrides: Partial<Group> = {}): Group {
  return {
    id: "room-1",
    threadId: "thread-room-1",
    name: "Launch planning",
    memberIds: ["ada", "max"],
    defaultResponder: { kind: "everyone" },
    bulletin: "",
    unread: false,
    createdAt: 1,
    setupCompletedAt: 1,
    messages: [],
    ...overrides,
  };
}

function botText(id: string, botId: string, text: string): Message {
  return {
    id,
    role: "bot",
    kind: "text",
    text,
    at: 1,
    from: { botId, name: botId === "ada" ? "Ada" : "Max", color: "green" },
  };
}

function approvalMessage(
  id: string,
  requestId: string,
  overrides: {
    botId?: string;
    name?: string;
    tool?: string;
    skillAction?: "enable" | "update";
  } = {},
): Message {
  return {
    id,
    role: "bot",
    kind: "options",
    at: 1,
    from: { botId: overrides.botId ?? "ada", name: overrides.name ?? "Ada", color: "green" },
    card: {
      requestId,
      tool: overrides.tool ?? "Bash",
      title: "",
      subtitle: "Run ls -la",
      options: ["Allow", "Deny"],
      ...(overrides.skillAction
        ? {
            skillRequest: {
              version: 1 as const,
              requestId,
              botId: overrides.botId ?? "ada",
              threadId: "thread-room-1",
              stagedId: "staged-1",
              action: overrides.skillAction,
              name: "calendar",
              gist: "Calendar skill",
              warnings: [],
              createdAt: 1,
            },
          }
        : {}),
    },
  };
}

function questionMessage(id: string, requestId: string, subtitle: string, options: string[]): Message {
  return {
    id,
    role: "bot",
    kind: "options",
    at: 1,
    from: { botId: "max", name: "Max", color: "green" },
    card: {
      requestId,
      title: "Clarify",
      subtitle,
      options,
    },
  };
}

const ada = makeBot("ada", "Ada", { voice: "voice-ada", voicePlaybackRate: 1.1 });
const max = makeBot("max", "Max", { voice: "voice-max" });

let container: HTMLElement;
let root: Root;

function renderCall(group: Group, members: Bot[] = [ada, max]) {
  return act(async () => {
    root.render(createElement(GroupCall, { group, members }));
  });
}

function bar(): HTMLElement | null {
  return container.querySelector<HTMLElement>("[data-turns-call-bar]");
}

function button(ariaLabel: string): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(`button[aria-label="${ariaLabel}"]`);
}

function emitTranscript(line: TranscriptLine) {
  return act(async () => {
    for (const cb of fixture.transcriptListeners) cb(line);
  });
}

function emitSpeechEnd(info: SpeechEndInfo) {
  return act(async () => {
    for (const cb of fixture.endListeners) cb(info);
  });
}

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.dispatch.mockReset();
  fixture.speak.mockReset().mockResolvedValue(undefined);
  fixture.stop.mockReset();
  fixture.speechStart.mockReset().mockResolvedValue(undefined);
  fixture.speechStop.mockReset().mockResolvedValue(undefined);
  fixture.speechFinish.mockReset().mockResolvedValue(undefined);
  fixture.transcriptListeners.clear();
  fixture.endListeners.clear();
  fixture.isSpeaking = false;
  fixture.pushToTalkActive = false;
  fixture.pushToTalkErrorCb = null;
  fixture.level = 0.42;
  fixture.speechState = {
    status: "idle",
    caption: undefined,
    error: undefined,
  };

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  startCall("room-1");
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => {
    root.unmount();
  });
  container.remove();
  endCall();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("GroupCallBody", () => {
  it("starts listening on mount, renders room identity and partial transcript, and toggles mute/unmute", async () => {
    await renderCall(makeGroup());

    expect(bar()?.dataset.turnsCallBar).toBe("listening");
    expect(bar()?.getAttribute("aria-label")).toBe(
      t("call.turns.with", { name: "Launch planning" }),
    );
    expect(bar()?.textContent).toContain(t("call.turns.listening"));
    expect(bar()?.textContent).toContain(t("call.group.sayPrompt"));
    expect(fixture.speechStart).toHaveBeenCalledTimes(1);

    await emitTranscript({ text: "Ada check status", partial: true });
    expect(container.querySelector("[data-call-words]")?.textContent).toBe("Ada check status");

    await act(async () => {
      button(t("call.live.mute"))!.click();
    });
    expect(fixture.speechStop).toHaveBeenCalled();
    expect(bar()?.textContent).toContain(t("call.turns.muted"));
    expect(button(t("call.live.unmute"))?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("[data-call-level]")?.getAttribute("data-call-level")).toBe("0.00");

    fixture.speechStart.mockClear();
    await act(async () => {
      button(t("call.live.unmute"))!.click();
    });
    expect(fixture.speechStart).toHaveBeenCalledTimes(1);
    expect(bar()?.textContent).toContain(t("call.turns.listening"));
  });

  it("shows working status for a busy member and transitions back to listening when the turn finishes", async () => {
    vi.useFakeTimers();
    await renderCall(makeGroup({ working: true, busyBotId: "max" }));

    expect(bar()?.dataset.turnsCallBar).toBe("working");
    expect(bar()?.textContent).toContain(t("call.group.working", { name: "Max" }));
    expect(container.querySelector("[data-call-words]")?.textContent).toBe(t("call.group.inTurn"));
    expect(fixture.speechStart).not.toHaveBeenCalled();

    await renderCall(makeGroup({ working: false, busyBotId: null }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(bar()?.dataset.turnsCallBar).toBe("listening");
    expect(fixture.speechStart).toHaveBeenCalledTimes(1);
  });

  it("routes addressed speech to sendGroup and reminds the user when mentions-only room is not addressed", async () => {
    const mentionsGroup = makeGroup({ defaultResponder: { kind: "mentions" } });
    await renderCall(mentionsGroup);

    await emitTranscript({ text: "what is the plan", partial: false });
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(bar()?.textContent).toContain(
      t("call.group.sayNameOf", { names: "Ada, Max" }),
    );

    await emitTranscript({ text: "Ada, please summarize", partial: false });
    expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "sendGroup",
      groupId: "room-1",
      text: "@Ada please summarize",
      threadId: "thread-room-1",
    });
    expect(bar()?.dataset.turnsCallBar).toBe("sending");
  });

  it("queues replies in order, speaks with member voice settings, ignores pre-existing history, and stops reading on button or Space", async () => {
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    fixture.speak
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            fixture.isSpeaking = true;
            fixture.speechState = { status: "speaking", messageId: "m2", caption: "First reply", error: undefined };
            resolveFirst = () => {
              fixture.isSpeaking = false;
              resolve();
            };
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            fixture.isSpeaking = true;
            fixture.speechState = { status: "speaking", messageId: "m3", caption: "Second reply", error: undefined };
            resolveSecond = () => {
              fixture.isSpeaking = false;
              resolve();
            };
          }),
      );

    const existing = botText("m1", "ada", "Older message");
    await renderCall(makeGroup({ messages: [existing] }));
    expect(fixture.speak).not.toHaveBeenCalled();

    const first = botText("m2", "ada", "First reply");
    const second = botText("m3", "max", "Second reply");
    await renderCall(makeGroup({ messages: [existing, first, second] }));

    await vi.waitFor(() => {
      expect(fixture.speak).toHaveBeenCalledTimes(1);
    });
    expect(fixture.speak).toHaveBeenNthCalledWith(1, "First reply", {
      botId: "ada",
      voiceId: "voice-ada",
      playbackRate: 1.1,
    });
    expect(bar()?.dataset.turnsCallBar).toBe("speaking");
    expect(bar()?.textContent).toContain(t("call.group.speaking", { name: "Ada" }));

    await act(async () => {
      resolveFirst();
    });
    await vi.waitFor(() => {
      expect(fixture.speak).toHaveBeenCalledTimes(2);
    });
    expect(fixture.speak).toHaveBeenNthCalledWith(2, "Second reply", {
      botId: "max",
      voiceId: "voice-max",
      playbackRate: 1.25,
    });

    await renderCall(makeGroup({ working: true, busyBotId: "max", messages: [existing, first, second] }));
    const stopBtn = container.querySelector<HTMLButtonElement>("[data-call-stop-reading]")!;
    expect(stopBtn).not.toBeNull();
    await act(async () => {
      stopBtn.click();
    });
    expect(fixture.stop).toHaveBeenCalled();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "interruptGroup", groupId: "room-1" });
    expect(bar()?.dataset.turnsCallBar).toBe("listening");
    resolveSecond();
  });

  it("speaks approval prompts, handles spoken yes/no and retry on ambiguous reply or submit error", async () => {
    vi.useFakeTimers();
    const pending = approvalMessage("m-app", "req-1");
    await renderCall(makeGroup({ messages: [] }));
    await renderCall(makeGroup({ messages: [pending] }));

    await vi.waitFor(() => {
      expect(fixture.speak).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(bar()?.dataset.turnsCallBar).toBe("listening");

    await emitTranscript({ text: "maybe later", partial: false });
    await vi.waitFor(() => {
      expect(fixture.speak).toHaveBeenCalledTimes(2);
    });
    expect(fixture.speak.mock.calls[1]![0]).toContain("yes or a no");
    expect(fixture.dispatch).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    await emitTranscript({ text: "yes", partial: false });
    expect(fixture.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "decideRequest",
        threadId: "thread-room-1",
        requestId: "req-1",
        behavior: "allow",
      }),
    );
    expect(bar()?.dataset.turnsCallBar).toBe("working");

    const action = fixture.dispatch.mock.calls[0]![0] as Extract<Action, { type: "decideRequest" }>;
    await act(async () => {
      action.onError?.("Permission expired");
    });
    await vi.waitFor(() => {
      expect(fixture.speak).toHaveBeenCalledTimes(3);
    });
    expect(fixture.speak.mock.calls[2]![0]).toContain("Permission expired");
  });

  it("refuses voice-only approval for learned skill requests while allowing spoken denial, and answers open questions", async () => {
    vi.useFakeTimers();
    const skillPending = approvalMessage("m-skill", "req-skill", { skillAction: "enable" });
    await renderCall(makeGroup({ messages: [] }));
    await renderCall(makeGroup({ messages: [skillPending] }));

    await vi.waitFor(() => {
      expect(fixture.speak).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    await emitTranscript({ text: "yes", partial: false });
    await vi.waitFor(() => {
      expect(fixture.speak).toHaveBeenCalledTimes(2);
    });
    expect(fixture.speak.mock.calls[1]![0]).toContain("Open the group thread to review the complete skill");
    expect(fixture.dispatch).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    await emitTranscript({ text: "no", partial: false });
    expect(fixture.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "decideRequest",
        requestId: "req-skill",
        behavior: "deny",
      }),
    );

    fixture.dispatch.mockClear();
    const q = questionMessage("m-q", "req-q", "Which branch should we ship", ["main", "release"]);
    await renderCall(makeGroup({ messages: [q] }));
    await vi.waitFor(() => {
      expect(fixture.speak).toHaveBeenCalledTimes(3);
    });
    expect(fixture.speak.mock.calls[2]![0]).toContain("Max asks: Which branch should we ship.");
    expect(fixture.speak.mock.calls[2]![0]).toContain("The options are main, release.");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    await emitTranscript({ text: "ship main", partial: false });
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "decideRequest",
      threadId: "thread-room-1",
      requestId: "req-q",
      behavior: "answer",
      message: "ship main",
    });
  });

  it("renders dictation error notes, speech fix CTA, TTS errors, and hangs up via button or Escape", async () => {
    fixture.speechState = {
      status: "idle",
      caption: undefined,
      error: "Speaker offline",
    };
    await renderCall(makeGroup(), []);

    expect(bar()?.textContent).toContain("Speaker offline");

    await emitSpeechEnd({ code: 2 });
    expect(bar()?.textContent).toContain(t("call.turns.needsDictation"));
    fixture.speechStart.mockClear();
    await act(async () => {
      const retryBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (el) => el.textContent?.trim() === t("call.turns.tryMicrophone"),
      )!;
      retryBtn.click();
    });
    expect(fixture.speechStart).toHaveBeenCalledTimes(1);

    await emitSpeechEnd({ code: 1, reason: "speech-unavailable" });
    expect(bar()?.textContent).toContain(t("call.turns.recognizerMissing"));
    const fixBtn = container.querySelector<HTMLButtonElement>('[data-call-note-fix="fishAudio"]');
    expect(fixBtn).not.toBeNull();

    await emitTranscript({ error: true });
    expect(bar()?.textContent).toContain(t("call.turns.dictationStopped"));

    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(currentCall()).toBeNull();

    startCall("room-1");
    await act(async () => {
      button(t("call.live.hangUp"))!.click();
    });
    expect(currentCall()).toBeNull();
  });
});
