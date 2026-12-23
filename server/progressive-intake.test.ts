import { describe, expect, it, vi } from "vitest";

import { createThreadMaps } from "./host/thread-maps.ts";
import {
  HOST_DELIVERY_NOTE_HEADER,
  buildDelegatedForwardPrompt,
  buildDeliveredFollowUpPrompt,
  buildEarlyFoldPrompt,
  buildProgressiveContinuationPrompt,
  buildSoftRedirectPrompt,
  classifyBusyIntake,
  createProgressiveIntakeTracker,
  extractDeliveredReplyExcerpt,
  extractTurnProgressSummary,
  isHostCancelledTurn,
  isSoftRedirectIntent,
  planQueuedBusyFollowUp,
  shouldEarlyFoldNoSteerFollowUp,
} from "./progressive-intake.ts";
import type { Message } from "./store.ts";

describe("progressive-intake classification", () => {
  it("recognizes explicit English and Chinese soft redirects without misfiring on style tweaks or bare quotes", () => {
    expect(isSoftRedirectIntent("stop using tabs and indent with spaces")).toBe(false);
    expect(isSoftRedirectIntent("Also check the footer contrast while you're there")).toBe(false);
    expect(isSoftRedirectIntent('The README says "cancel that refactor" in an example')).toBe(false);
    expect(isSoftRedirectIntent("不要忘了运行测试")).toBe(false);

    expect(isSoftRedirectIntent("Cancel that refactor and write unit tests instead")).toBe(true);
    expect(isSoftRedirectIntent("Stop what you're doing, switch to the billing API")).toBe(true);
    expect(isSoftRedirectIntent("Never mind, start over with SQLite")).toBe(true);
    expect(isSoftRedirectIntent("取消当前重构，直接改写登录模块")).toBe(true);
    expect(isSoftRedirectIntent("算了，直接检查权限边界")).toBe(true);
    expect(isSoftRedirectIntent("换个方向，做并发读写分离")).toBe(true);
  });

  it("routes busy inputs across live-steer, progressive-continue, and soft-redirect cleanly", () => {
    expect(
      classifyBusyIntake({
        text: "stop using tabs and indent with spaces",
        engineCanSteer: true,
      }),
    ).toMatchObject({ mode: "live-steer", initialState: "processing", shouldInterrupt: false, redirect: false });

    expect(
      classifyBusyIntake({
        text: "Also check edge cases",
        engineCanSteer: false,
      }),
    ).toMatchObject({ mode: "progressive-continue", initialState: "received", shouldInterrupt: false });

    expect(
      classifyBusyIntake({
        text: "Look at this screenshot",
        carriesImages: true,
        engineCanSteer: true,
        engineCanSteerImages: false,
      }),
    ).toMatchObject({ mode: "progressive-continue", initialState: "received", blockedBy: "images" });

    expect(
      classifyBusyIntake({
        text: "Cancel the previous plan and write tests instead",
        engineCanSteer: false,
      }),
    ).toMatchObject({ mode: "soft-redirect", initialState: "received", shouldInterrupt: true, redirect: true });

    expect(
      classifyBusyIntake({
        text: "Please check tests too",
        engineCanSteer: true,
        followUp: "restart",
      }),
    ).toMatchObject({ mode: "soft-redirect", initialState: "received", shouldInterrupt: true, redirect: true, chose: "restart" });

    expect(
      classifyBusyIntake({
        text: "Cancel that refactor and switch to B",
        engineCanSteer: true,
        followUp: "queue",
      }),
    ).toMatchObject({ mode: "progressive-continue", initialState: "received", shouldInterrupt: false, chose: "queue" });
    expect(
      classifyBusyIntake({
        text: "Cancel the previous plan and write tests instead",
        engineCanSteer: false,
        allowSoftRedirect: false,
      }),
    ).toMatchObject({ mode: "progressive-continue", initialState: "received", shouldInterrupt: false, redirect: false });
  });

  it("allows delegation-forward eligibility only when exactly one delegated worker is active and message carries no images", () => {
    expect(
      classifyBusyIntake({
        text: "Also verify error paths",
        engineCanSteer: false,
        hasActiveDelegation: true,
      }),
    ).toMatchObject({ allowDelegationForward: true });

    expect(
      classifyBusyIntake({
        text: "Also verify error paths",
        engineCanSteer: true,
        hasActiveDelegation: true,
        activeDelegationCount: 1,
      }),
    ).toMatchObject({ allowDelegationForward: true });

    expect(
      classifyBusyIntake({
        text: "Also verify error paths",
        engineCanSteer: true,
        hasActiveDelegation: true,
        activeDelegationCount: 2,
      }),
    ).toMatchObject({ allowDelegationForward: false, mode: "live-steer" });

    expect(
      classifyBusyIntake({
        text: "See screenshot",
        carriesImages: true,
        engineCanSteer: false,
        hasActiveDelegation: true,
      }),
    ).toMatchObject({ allowDelegationForward: false });
  });
});

describe("progressive-intake context summaries & prompts", () => {
  const msg = (partial: Partial<Message> & Pick<Message, "role" | "kind">): Message =>
    ({ id: `m_${Math.random()}`, at: 1_000, ...partial }) as Message;

  it("extracts completed tool steps and partial assistant progress for target turn", () => {
    const summary = extractTurnProgressSummary(
      [
        msg({ role: "user", kind: "text", text: "Old request" }),
        msg({ role: "bot", kind: "text", text: "Old reply", turnId: "t0" }),
        msg({ role: "user", kind: "text", text: "Inspect server routing" }),
        msg({ role: "bot", kind: "activity", turnId: "t1", tool: { name: "read server/index.ts", ok: true, output: "read 200 lines" } }),
        msg({ role: "bot", kind: "text", turnId: "t1", text: "Found direct busy branch." }),
      ],
      "t1",
    );
    expect(summary).toContain("[ok] read server/index.ts");
    expect(summary).toContain("Found direct busy branch.");
    expect(summary).not.toContain("Old reply");
  });

  it("preserves exact blank-line separated follow-ups and soft-redirect context blocks", () => {
    const continuation = buildProgressiveContinuationPrompt({
      followUpPrompts: ["steer two", "steer three"],
      progressSummary: "Completed tool steps:\n- [ok] read config.ts",
    });
    expect(continuation).toContain("steer two\n\nsteer three");
    expect(continuation).toContain("read config.ts");

    const redirectPrompt = buildSoftRedirectPrompt({
      latestPrompt: "Cancel that refactor and write unit tests instead",
      supersededText: "Refactor storage layer",
      progressSummary: "Completed tool steps:\n- [ok] audited store.ts",
    });
    expect(redirectPrompt).toContain("Refactor storage layer");
    expect(redirectPrompt).toContain("audited store.ts");
    expect(redirectPrompt).toContain("Cancel that refactor and write unit tests instead");

    expect(buildDelegatedForwardPrompt({ userText: "Include metrics", assignmentId: "as_9" })).toContain("assignment as_9");
    expect(buildDelegatedForwardPrompt({ userText: "Switch to JSON", redirect: true })).toContain("direction change");
  });

  it("tracks redirect context by threadId so clearRedirectContext, threadMaps.forget, and queuedMatchReceipt stay isolated", () => {
    const messages = new Map<string, Message[]>();
    const threadMaps = createThreadMaps();
    const tracker = createProgressiveIntakeTracker(
      {
        activePath: (threadId) => messages.get(threadId) ?? [],
        patchMessage: (threadId, id, patch) => {
          const list = messages.get(threadId) ?? [];
          const idx = list.findIndex((m) => m.id === id);
          if (idx < 0) return null;
          list[idx] = { ...list[idx], ...patch };
          return list[idx];
        },
      },
      threadMaps,
    );

    const softRow = {
      id: "m1",
      at: 1000,
      role: "user" as const,
      kind: "text" as const,
      text: "Cancel old work",
      intake: { mode: "soft-redirect" as const, state: "received" as const, updatedAt: 1000 },
    };
    const contRow = {
      id: "m2",
      at: 2000,
      role: "user" as const,
      kind: "text" as const,
      text: "Continue plain",
      intake: { mode: "progressive-continue" as const, state: "received" as const, updatedAt: 2000 },
    };

    tracker.saveRedirectContext("t-forget", "q-1", { supersededText: "Old task", progressSummary: "Did step 1" });
    threadMaps.forget("t-forget");
    expect(
      tracker.formatDrainedPrompt({
        threadId: "t-forget",
        group: [{ messageId: "q-1", prompt: "New goal" }],
        appended: [softRow],
        defaultPrompt: "New goal",
      }),
    ).not.toContain("Old task");

    tracker.saveRedirectContext("t-cancel", "q-cancel", { supersededText: "Dropped task", progressSummary: "Partial work" });
    tracker.clearRedirectContext("t-cancel", ["q-cancel"]);
    expect(
      tracker.formatDrainedPrompt({
        threadId: "t-cancel",
        group: [{ messageId: "q-next", prompt: "Fresh follow-up" }],
        appended: [contRow],
        defaultPrompt: "Fresh follow-up",
      }),
    ).toBe("Fresh follow-up");

    const waitWords = vi.fn((_tid: string, reason: "capacity" | "group-turn" | undefined) => (reason === "capacity" ? "slot busy" : undefined));
    expect(
      tracker.queuedMatchReceipt({
        botId: "bot-1",
        threadId: "t-1",
        text: "Wait here",
        acceptedMessage: contRow,
        queued: { id: "q-cap", text: "Wait here", reason: "capacity" },
        waitWords,
      }),
    ).toMatchObject({
      ok: true,
      queued: true,
      queueId: "q-cap",
      threadId: "t-1",
      reason: "capacity",
      why: "slot busy",
      intake: contRow.intake,
    });
  });

  it("injects Host delivery note with delivered excerpt on normal completion and never stale progressive-continuation", () => {
    const messages = new Map<string, Message[]>();
    const threadId = "t-delivered";
    messages.set(threadId, [
      { id: "u1", at: 1000, role: "user", kind: "text", text: "Summarize auth" },
      { id: "tool1", at: 1200, role: "bot", kind: "activity", turnId: "turn-1", tool: { name: "read auth.ts", ok: true, output: "200 lines" } },
      { id: "b1", at: 1800, role: "bot", kind: "text", turnId: "turn-1", text: "Auth checks bearer tokens and session cookies." },
      { id: "u2", at: 2000, role: "user", kind: "text", text: "Also check rate limits", intake: { mode: "progressive-continue", state: "processing", targetTurnId: "turn-1", updatedAt: 2000 } },
    ]);
    const threadMaps = createThreadMaps();
    const tracker = createProgressiveIntakeTracker(
      {
        activePath: (tid) => messages.get(tid) ?? [],
        patchMessage: () => null,
      },
      threadMaps,
    );

    tracker.saveRedirectContext(threadId, "q-follow", { targetTurnId: "turn-1" });
    tracker.settleCompletedTurn(threadId, "turn-1", false, new Set(["u2"]));

    const drained = tracker.formatDrainedPrompt({
      threadId,
      group: [{ messageId: "q-follow", prompt: "Also check rate limits" }],
      appended: [messages.get(threadId)![3]],
      defaultPrompt: "Also check rate limits",
    });

    expect(drained).toContain(HOST_DELIVERY_NOTE_HEADER);
    expect(drained).toContain("Auth checks bearer tokens and session cookies.");
    expect(drained).toContain("Also check rate limits");
    expect(drained).not.toContain("[Progressive continuation");
    expect(drained).not.toContain("Completed tool steps");
  });

  it("computes fresh progress summary at drain time when the target turn was interrupted", () => {
    const messages = new Map<string, Message[]>();
    const threadId = "t-interrupted";
    const rowList: Message[] = [
      { id: "u1", at: 1000, role: "user", kind: "text", text: "Audit database indexes" },
      { id: "u2", at: 1200, role: "user", kind: "text", text: "Include migration scripts", intake: { mode: "progressive-continue", state: "received", targetTurnId: "turn-1", updatedAt: 1200 } },
    ];
    messages.set(threadId, rowList);
    const threadMaps = createThreadMaps();
    const tracker = createProgressiveIntakeTracker(
      {
        activePath: (tid) => messages.get(tid) ?? [],
        patchMessage: () => null,
      },
      threadMaps,
    );

    tracker.saveRedirectContext(threadId, "q-follow", { targetTurnId: "turn-1" });
    // Tool step lands after enqueue and before the turn gets interrupted.
    rowList.splice(1, 0, {
      id: "tool-late",
      at: 1500,
      role: "bot",
      kind: "activity",
      turnId: "turn-1",
      tool: { name: "grep CREATE INDEX", ok: true, output: "found 4 tables" },
    });
    tracker.settleCompletedTurn(threadId, "turn-1", true, new Set(["u2"]));

    const drained = tracker.formatDrainedPrompt({
      threadId,
      group: [{ messageId: "q-follow", prompt: "Include migration scripts" }],
      appended: [rowList[2]],
      defaultPrompt: "Include migration scripts",
    });

    expect(drained).toContain("[Progressive continuation");
    expect(drained).toContain("grep CREATE INDEX");
    expect(drained).toContain("Include migration scripts");
    expect(drained).not.toContain(HOST_DELIVERY_NOTE_HEADER);
  });

  it("keeps explicit followUp: queue prompts isolated from previous turn summaries or delivery notes", () => {
    const messages = new Map<string, Message[]>();
    const threadId = "t-explicit-queue";
    messages.set(threadId, [
      { id: "u1", at: 1000, role: "user", kind: "text", text: "First task" },
      { id: "b1", at: 1500, role: "bot", kind: "text", turnId: "turn-1", text: "First answer." },
      { id: "u2", at: 1600, role: "user", kind: "text", text: "Queued unrelated task", intake: { mode: "progressive-continue", state: "processing", targetTurnId: "turn-1", updatedAt: 1600 } },
    ]);
    const tracker = createProgressiveIntakeTracker(
      { activePath: (tid) => messages.get(tid) ?? [], patchMessage: () => null },
      createThreadMaps(),
    );
    tracker.saveRedirectContext(threadId, "q-explicit", { targetTurnId: "turn-1", explicitQueue: true });
    tracker.settleCompletedTurn(threadId, "turn-1", false, new Set(["u2"]));

    expect(
      tracker.formatDrainedPrompt({
        threadId,
        group: [{ messageId: "q-explicit", prompt: "Queued unrelated task" }],
        appended: [messages.get(threadId)![2]],
        defaultPrompt: "Queued unrelated task",
      }),
    ).toBe("Queued unrelated task");

    // followUp: restart skips saveRedirectContext so stopped turn progress is never folded into the fresh restart turn.
    const restartThreadId = "t-explicit-restart";
    messages.set(restartThreadId, [
      { id: "r-u1", at: 1000, role: "user", kind: "text", text: "first" },
      { id: "r-t1", at: 1200, role: "bot", kind: "activity", turnId: "r-turn-1", tool: { name: "Bash", ok: true, output: "hello" } },
      { id: "r-u2", at: 1500, role: "user", kind: "text", text: "start over with this", intake: { mode: "progressive-continue", state: "received", updatedAt: 1500 } },
    ]);
    tracker.settleCompletedTurn(restartThreadId, "r-turn-1", true, new Set(["r-u2"]));
    expect(
      tracker.formatDrainedPrompt({
        threadId: restartThreadId,
        group: [{ messageId: "q-restart", prompt: "start over with this" }],
        appended: [messages.get(restartThreadId)![2]],
        defaultPrompt: "start over with this",
      }),
    ).toBe("start over with this");
  });

  it("coalesces early no-text follow-ups into one combined turn and enforces safety boundaries", () => {
    const samePerson = { id: "p_alice", name: "Alice" };
    const otherPerson = { id: "p_bob", name: "Bob" };
    const emptyTurnMessages: Message[] = [
      { id: "u1", at: 1000, role: "user", kind: "text", text: "Check server logs", sender: samePerson },
    ];
    expect(
      shouldEarlyFoldNoSteerFollowUp({
        engineCanSteer: false,
        humanTrigger: true,
        fromApp: false,
        pendingComputerSelection: false,
        personPresent: true,
        ownerSender: samePerson,
        sender: samePerson,
        turnStartedAt: 1000,
        now: 2500,
        messages: emptyTurnMessages,
        targetTurnId: "turn-1",
      }),
    ).toBe(true);

    expect(
      shouldEarlyFoldNoSteerFollowUp({
        engineCanSteer: false,
        humanTrigger: true,
        fromApp: false,
        fromCall: true,
        pendingComputerSelection: false,
        personPresent: true,
        ownerSender: samePerson,
        sender: samePerson,
        turnStartedAt: 1000,
        now: 2500,
        messages: emptyTurnMessages,
        targetTurnId: "turn-1",
      }),
    ).toBe(false);

    // Different sender must not fold.
    expect(
      shouldEarlyFoldNoSteerFollowUp({
        engineCanSteer: false,
        humanTrigger: true,
        fromApp: false,
        pendingComputerSelection: false,
        personPresent: true,
        ownerSender: undefined,
        sender: otherPerson,
        turnStartedAt: 1000,
        now: 2500,
        messages: emptyTurnMessages,
        targetTurnId: "turn-1",
      }),
    ).toBe(false);

    // Explicit followUp: queue or >= 4000ms or started tool activity must not fold.
    expect(
      shouldEarlyFoldNoSteerFollowUp({
        engineCanSteer: false,
        humanTrigger: true,
        fromApp: false,
        pendingComputerSelection: false,
        followUp: "queue",
        personPresent: true,
        ownerSender: samePerson,
        sender: samePerson,
        turnStartedAt: 1000,
        now: 2500,
        messages: emptyTurnMessages,
        targetTurnId: "turn-1",
      }),
    ).toBe(false);
    expect(
      shouldEarlyFoldNoSteerFollowUp({
        engineCanSteer: false,
        humanTrigger: true,
        fromApp: false,
        pendingComputerSelection: false,
        personPresent: true,
        ownerSender: samePerson,
        sender: samePerson,
        turnStartedAt: 1000,
        now: 5000,
        messages: emptyTurnMessages,
        targetTurnId: "turn-1",
      }),
    ).toBe(false);
    expect(
      shouldEarlyFoldNoSteerFollowUp({
        engineCanSteer: false,
        humanTrigger: true,
        fromApp: false,
        pendingComputerSelection: false,
        personPresent: true,
        ownerSender: samePerson,
        sender: samePerson,
        turnStartedAt: 1000,
        now: 2000,
        messages: [
          ...emptyTurnMessages,
          { id: "act1", at: 1500, role: "bot", kind: "activity", turnId: "turn-1", tool: { name: "Bash", ok: true } },
        ],
        targetTurnId: "turn-1",
      }),
    ).toBe(false);

    const plan = planQueuedBusyFollowUp({
      engineCanSteer: false,
      humanTrigger: true,
      fromApp: false,
      pendingComputerSelection: false,
      isSoftRedirect: false,
      personPresent: true,
      ownerMessageId: "u1",
      sender: samePerson,
      turnStartedAt: 1000,
      now: 2000,
      targetTurnId: "turn-1",
      activePath: emptyTurnMessages,
    });
    expect(plan).toEqual({
      earlyFold: true,
      shouldSupersedePrior: true,
      shouldInterruptTurn: true,
      effectiveMode: "progressive-continue",
    });

    const combined = buildEarlyFoldPrompt({
      supersededText: "Check server logs",
      followUpPrompts: ["Focus on 502 errors"],
    });
    expect(combined).toContain("Check server logs");
    expect(combined).toContain("Focus on 502 errors");

    const excerpt = extractDeliveredReplyExcerpt([
      { id: "b1", at: 1000, role: "bot", kind: "text", turnId: "t1", text: "Done." },
    ], "t1");
    expect(excerpt).toBe("Done.");
    expect(buildDeliveredFollowUpPrompt({ followUpPrompts: ["Next step"] })).toContain(HOST_DELIVERY_NOTE_HEADER);
  });

  it("does not mark a host-cancelled turn with stopReason 'cancelled' and no assistant text as answered", () => {
    expect(isHostCancelledTurn("cancelled", true)).toBe(true);
    expect(isHostCancelledTurn("cancelled", false)).toBe(false);
    expect(isHostCancelledTurn("end_turn", true)).toBe(false);

    const messages = new Map<string, Message[]>();
    const threadId = "t-host-cancelled";
    const rows: Message[] = [
      { id: "u1", at: 1000, role: "user", kind: "text", text: "First question" },
      { id: "u2", at: 1500, role: "user", kind: "text", text: "Second steered question", steered: true, intake: { mode: "live-steer", state: "processing", targetTurnId: "turn-1", updatedAt: 1500 } },
    ];
    messages.set(threadId, rows);
    const tracker = createProgressiveIntakeTracker(
      {
        activePath: (tid) => messages.get(tid) ?? [],
        patchMessage: (tid, id, patch) => {
          const list = messages.get(tid) ?? [];
          const idx = list.findIndex((m) => m.id === id);
          if (idx < 0) return null;
          list[idx] = { ...list[idx], ...patch };
          return list[idx];
        },
      },
      createThreadMaps(),
    );

    const stopped = isHostCancelledTurn("cancelled", true);
    tracker.settleCompletedTurn(threadId, "turn-1", stopped, new Set());
    expect(rows[1]!.intake?.state).toBe("superseded");
    expect(rows[1]!.intake?.state).not.toBe("answered");
  });
});
