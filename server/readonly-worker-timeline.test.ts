import { describe, expect, it, vi } from "vitest";

import {
  allocateWorkerIds,
  buildConcurrentWorkerMetadata,
  buildReadOnlyContextSnapshot,
  buildReadOnlyWorkerPrompt,
  buildWorkerAssistantMessageDraft,
  buildWorkerIntakeMetadata,
  buildWorkerUserMessageDraft,
  mergeWorkerReplyIntoTimeline,
  type TimelineMergeStore,
  type WorkerMessage,
} from "./readonly-worker-timeline.ts";

function makeMessage(overrides: Partial<WorkerMessage> & { id: string }): WorkerMessage {
  return {
    role: "user",
    kind: "text",
    text: "hello",
    at: 1_000,
    ...overrides,
  };
}

function makeMemoryStore(initial: WorkerMessage[] = []): {
  store: TimelineMergeStore;
  messages: WorkerMessage[];
  appendSpy: ReturnType<typeof vi.fn>;
  patchSpy: ReturnType<typeof vi.fn>;
} {
  const messages = [...initial];
  let seq = 0;

  const appendSpy = vi.fn(
    (_threadId: string, draft: Omit<WorkerMessage, "id" | "at"> & { at?: number }): WorkerMessage => {
      const created: WorkerMessage = {
        ...draft,
        id: `msg-created-${++seq}`,
        at: draft.at ?? 1_000 + seq,
      };
      messages.push(created);
      return created;
    },
  );

  const patchSpy = vi.fn(
    (_threadId: string, messageId: string, patch: Partial<WorkerMessage>): WorkerMessage | null => {
      const idx = messages.findIndex((m) => m.id === messageId);
      if (idx === -1) return null;
      const updated = { ...messages[idx]!, ...patch };
      messages[idx] = updated;
      return updated;
    },
  );

  const store: TimelineMergeStore = {
    messagesFor: () => [...messages],
    appendMessage: appendSpy,
    patchMessage: patchSpy,
  };

  return { store, messages, appendSpy, patchSpy };
}

describe("readonly-worker-timeline", () => {
  describe("buildReadOnlyContextSnapshot", () => {
    it("handles empty timelines with null cutoff and frozen arrays", () => {
      const snapshot = buildReadOnlyContextSnapshot({
        threadId: "thread-empty",
        messages: [],
        capturedAt: 12_345,
      });

      expect(snapshot).toEqual({
        threadId: "thread-empty",
        cutoffMessageId: null,
        capturedAt: 12_345,
        transcript: [],
        inline: [],
        representedIds: [],
        dropped: 0,
      });
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(snapshot.transcript)).toBe(true);
      expect(Object.isFrozen(snapshot.inline)).toBe(true);
      expect(Object.isFrozen(snapshot.representedIds)).toBe(true);
    });

    it("slices after fresh-start dividers, filters non-context messages, redacts secrets, and labels worker replies", () => {
      const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
      const messages: WorkerMessage[] = [
        makeMessage({ id: "m-old", role: "user", text: "Before fresh start" }),
        makeMessage({
          id: "m-fresh",
          role: "bot",
          kind: "compaction",
          text: undefined,
          compaction: {
            summary: "",
            firstKeptId: "",
            foldedThroughId: "m-old",
            tokensBefore: 0,
            by: "person",
            fresh: true,
          },
        }),
        makeMessage({ id: "m-call", role: "bot", kind: "call", text: "ignored call row" }),
        makeMessage({ id: "m-user", role: "user", text: `Use key ${secret} please` }),
        makeMessage({
          id: "m-worker",
          role: "bot",
          text: "Checked status quickly",
          concurrentWorker: { workerId: "ro_abc123", readOnly: true, parentTurnId: "turn-1" },
        }),
        makeMessage({ id: "m-bot", role: "bot", text: "Normal bot reply" }),
      ];

      const snapshot = buildReadOnlyContextSnapshot({
        threadId: "thread-1",
        parentTurnId: "turn-1",
        messages,
        capturedAt: 99_000,
      });

      expect(snapshot.parentTurnId).toBe("turn-1");
      expect(snapshot.cutoffMessageId).toBe("m-bot");
      expect(snapshot.capturedAt).toBe(99_000);
      expect(snapshot.representedIds).toEqual(["m-user", "m-worker", "m-bot"]);
      expect(snapshot.inline).toHaveLength(3);
      expect(snapshot.inline[0]?.role).toBe("user");
      expect(snapshot.inline[0]?.text).not.toContain(secret);
      expect(snapshot.inline[1]).toEqual({
        id: "m-worker",
        role: "assistant",
        text: "[Concurrent read-only worker reply (ro_abc123)]: Checked status quickly",
      });
      expect(snapshot.inline[2]).toEqual({
        id: "m-bot",
        role: "assistant",
        text: "Normal bot reply",
      });
      expect(Object.isFrozen(snapshot.inline[0])).toBe(true);
    });

    it("respects maxMessages, budgetBytes, and excludedIds during replay selection", () => {
      const messages: WorkerMessage[] = [
        makeMessage({ id: "m1", role: "user", text: "first message" }),
        makeMessage({ id: "m2", role: "bot", text: "second message" }),
        makeMessage({ id: "m3", role: "user", text: "third message" }),
        makeMessage({ id: "m4", role: "bot", text: "fourth message" }),
      ];

      const snapshot = buildReadOnlyContextSnapshot({
        threadId: "thread-2",
        messages,
        maxMessages: 2,
        excludedIds: new Set(["m3"]),
        capturedAt: 5_000,
      });

      expect(snapshot.representedIds).toEqual(["m2", "m4"]);
      expect(snapshot.transcript.filter((e) => e.id !== "").map((e) => e.id)).toEqual(["m2", "m4"]);
      expect(snapshot.inline.filter((e) => e.id !== "").map((e) => e.id)).toEqual(["m2", "m4"]);
      expect(snapshot.dropped).toBe(1);
    });
  });

  describe("buildReadOnlyWorkerPrompt", () => {
    it("renders task hint, redacted content, snapshot section, and escaped user query", () => {
      const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234";
      const snapshot = buildReadOnlyContextSnapshot({
        threadId: "t1",
        parentTurnId: "turn-42",
        messages: [
          makeMessage({ id: "u1", role: "user", text: "Deploying service" }),
          makeMessage({ id: "b1", role: "bot", text: "Running checks" }),
        ],
        capturedAt: 1_000,
      });

      const prompt = buildReadOnlyWorkerPrompt({
        query: "What port does it listen on?",
        snapshot,
        primaryTaskHint: `Deploy using ${secret}`,
      });

      expect(prompt).toContain("Active primary turn (turn-42):");
      expect(prompt).not.toContain(secret);
      expect(prompt).toContain("[Conversation snapshot (read-only):]");
      expect(prompt).toContain("User: Deploying service");
      expect(prompt).toContain("Assistant: Running checks");
      expect(prompt).toContain("[End of conversation snapshot]");
      expect(prompt).toContain("[User question to answer now:]\nWhat port does it listen on?");
    });

    it("omits conversation snapshot block when inline history is empty and uses fallback turn label", () => {
      const snapshot = buildReadOnlyContextSnapshot({
        threadId: "t-empty",
        messages: [],
        capturedAt: 1_000,
      });

      const prompt = buildReadOnlyWorkerPrompt({
        query: "Quick question",
        snapshot,
      });

      expect(prompt).toContain("An active primary turn (active) is running concurrently on this thread.");
      expect(prompt).not.toContain("[Conversation snapshot (read-only):]");
      expect(prompt).toContain("Quick question");
    });
  });

  describe("metadata and draft builders", () => {
    it("builds intake, concurrent worker, user draft, and assistant draft with secret redaction", () => {
      expect(
        buildWorkerIntakeMetadata({ state: "processing", workerTurnId: "worker-ro_1", updatedAt: 100 }),
      ).toEqual({
        mode: "readonly-concurrent",
        state: "processing",
        workerTurnId: "worker-ro_1",
        updatedAt: 100,
      });

      expect(
        buildWorkerIntakeMetadata({
          state: "answered",
          parentTurnId: "turn-9",
          workerTurnId: "worker-ro_1",
          updatedAt: 200,
        }),
      ).toEqual({
        mode: "readonly-concurrent",
        state: "answered",
        targetTurnId: "turn-9",
        workerTurnId: "worker-ro_1",
        updatedAt: 200,
      });

      expect(buildConcurrentWorkerMetadata({ workerId: "ro_1" })).toEqual({
        workerId: "ro_1",
        readOnly: true,
      });
      expect(buildConcurrentWorkerMetadata({ workerId: "ro_1", parentTurnId: "turn-9" })).toEqual({
        workerId: "ro_1",
        readOnly: true,
        parentTurnId: "turn-9",
      });

      const userDraft = buildWorkerUserMessageDraft({
        text: "Check status",
        parentTurnId: "turn-9",
        workerTurnId: "worker-ro_1",
        sendId: "send-1",
        replyToId: "m-0",
        now: 300,
      });
      expect(userDraft).toMatchObject({
        role: "user",
        kind: "text",
        text: "Check status",
        sendId: "send-1",
        replyToId: "m-0",
        at: 300,
        intake: {
          mode: "readonly-concurrent",
          state: "processing",
          targetTurnId: "turn-9",
          workerTurnId: "worker-ro_1",
          updatedAt: 300,
        },
      });

      const secret = "sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456";
      const okDraft = buildWorkerAssistantMessageDraft({
        workerId: "ro_1",
        workerTurnId: "worker-ro_1",
        parentTurnId: "turn-9",
        replyToId: "u-1",
        text: `Token was ${secret}`,
        itemId: "item-1",
        succeeded: true,
        now: 400,
      });
      expect(okDraft.role).toBe("bot");
      expect(okDraft.text).not.toContain(secret);
      expect(okDraft.turnSucceeded).toBe(true);
      expect(okDraft.turnCompletedAt).toBe(400);
      expect(okDraft.itemId).toBe("item-1");
      expect(okDraft.concurrentWorker).toEqual({
        workerId: "ro_1",
        readOnly: true,
        parentTurnId: "turn-9",
      });

      const failedDraft = buildWorkerAssistantMessageDraft({
        workerId: "ro_1",
        workerTurnId: "worker-ro_1",
        replyToId: "u-1",
        text: "Could not answer",
        succeeded: false,
        now: 500,
      });
      expect(failedDraft.turnSucceeded).toBe(false);
      expect(failedDraft.turnCompletedAt).toBeUndefined();
    });
  });

  describe("mergeWorkerReplyIntoTimeline", () => {
    it("patches an existing user message, appends the reply, and marks external context on success", () => {
      const { store, messages, patchSpy, appendSpy } = makeMemoryStore([
        makeMessage({
          id: "u-existing",
          role: "user",
          text: "What version?",
          intake: buildWorkerIntakeMetadata({
            state: "processing",
            parentTurnId: "turn-1",
            workerTurnId: "worker-ro_1",
            updatedAt: 1_000,
          }),
        }),
      ]);
      const markExternalContext = vi.fn();

      const res = mergeWorkerReplyIntoTimeline({
        store,
        threadId: "thread-1",
        workerId: "ro_1",
        workerTurnId: "worker-ro_1",
        parentTurnId: "turn-1",
        userMessageId: "u-existing",
        replyText: "  v2.4.0  ",
        succeeded: true,
        now: 2_000,
        markExternalContext,
      });

      expect(patchSpy).toHaveBeenCalledTimes(1);
      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect(res.userMessage.intake).toMatchObject({ state: "answered", updatedAt: 2_000 });
      expect(res.assistantMessage).toMatchObject({
        role: "bot",
        text: "v2.4.0",
        replyToId: "u-existing",
        itemId: "worker-ro_1:reply",
        turnSucceeded: true,
        turnCompletedAt: 2_000,
        concurrentWorker: { workerId: "ro_1", readOnly: true, parentTurnId: "turn-1" },
      });
      expect(markExternalContext).toHaveBeenCalledWith("thread-1");
      expect(messages).toHaveLength(2);
    });

    it("updates an existing worker reply in place instead of appending a duplicate", () => {
      const { store, messages, appendSpy, patchSpy } = makeMemoryStore([
        makeMessage({ id: "u-1", role: "user", text: "Question" }),
        makeMessage({
          id: "b-1",
          role: "bot",
          text: "Initial partial",
          replyToId: "u-1",
          concurrentWorker: { workerId: "ro_1", readOnly: true },
        }),
      ]);

      const res = mergeWorkerReplyIntoTimeline({
        store,
        threadId: "thread-1",
        workerId: "ro_1",
        workerTurnId: "worker-ro_1",
        userMessageId: "u-1",
        replyText: "Final answer",
        succeeded: true,
        now: 3_000,
      });

      expect(appendSpy).not.toHaveBeenCalled();
      expect(patchSpy).toHaveBeenCalledTimes(2);
      expect(res.assistantMessage?.id).toBe("b-1");
      expect(res.assistantMessage?.text).toBe("Final answer");
      expect(messages).toHaveLength(2);
    });

    it("appends user message when missing, marks superseded on failure, and skips empty reply text", () => {
      const { store, messages } = makeMemoryStore();
      const markExternalContext = vi.fn();

      const res = mergeWorkerReplyIntoTimeline({
        store,
        threadId: "thread-1",
        workerId: "ro_2",
        workerTurnId: "worker-ro_2",
        parentTurnId: "turn-7",
        userMessageId: "missing-id",
        userText: "Did the build finish?",
        sendId: "send-9",
        replyText: "   ",
        succeeded: false,
        now: 4_000,
        markExternalContext,
      });

      expect(res.userMessage.text).toBe("Did the build finish?");
      expect(res.userMessage.sendId).toBe("send-9");
      expect(res.userMessage.intake?.state).toBe("superseded");
      expect(res.assistantMessage).toBeNull();
      expect(markExternalContext).not.toHaveBeenCalled();
      expect(messages).toHaveLength(1);
    });

    it("does not call markExternalContext when a non-empty reply has succeeded=false", () => {
      const { store } = makeMemoryStore([makeMessage({ id: "u-fail", role: "user", text: "Check" })]);
      const markExternalContext = vi.fn();

      const res = mergeWorkerReplyIntoTimeline({
        store,
        threadId: "thread-1",
        workerId: "ro_3",
        workerTurnId: "worker-ro_3",
        userMessageId: "u-fail",
        replyText: "Worker timed out",
        succeeded: false,
        now: 5_000,
        markExternalContext,
      });

      expect(res.userMessage.intake?.state).toBe("superseded");
      expect(res.assistantMessage?.turnSucceeded).toBe(false);
      expect(markExternalContext).not.toHaveBeenCalled();
    });
  });

  describe("allocateWorkerIds", () => {
    it("allocates deterministic bounded worker IDs and supports the default generator", () => {
      expect(allocateWorkerIds("thread-abc", () => "0123456789abcdef9999")).toEqual({
        workerId: "ro_0123456789ab",
        workerTurnId: "worker-ro_0123456789ab",
        executionThreadId: "readonly-worker:thread-abc:ro_0123456789ab",
      });

      const generated = allocateWorkerIds("thread-xyz");
      expect(generated.workerId).toMatch(/^ro_[A-Za-z0-9_-]{1,12}$/);
      expect(generated.workerTurnId).toBe(`worker-${generated.workerId}`);
      expect(generated.executionThreadId).toBe(`readonly-worker:thread-xyz:${generated.workerId}`);
    });
  });
});
