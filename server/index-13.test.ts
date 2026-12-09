import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { openSse } from "./testing/sse.ts";
import { BASE, mintTestCapability, api, delayedJsonBody, readJsonFileWhenReady, storedMessageCount, home, fakeClaudeDump, useIndexServer, drainSharedServer } from "./testing/index-fixture.ts";
useIndexServer();
// Part 13 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("applies a bot's own chat-created trigger and a teammate's at once, each with its card", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    let routineId = "";
    let orphanRoutineId = "";
    let legacyRoutineId = "";
    try {
      const selected = await api("PATCH", `/api/bots/${bot.id}`, {
        approvalMode: "ask",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      });
      expect(selected.status).toBe(200);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "prepare a routine" })).status).toBe(202);
      const dump = await readJsonFileWhenReady<{
        mcpConfig: { mcpServers: { agents: { env: { OMB_COMMS_TOKEN: string } } } };
      }>(fakeClaudeDump);
      expect(dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN).toMatch(/^[a-f0-9]{48}$/);
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBe(false);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const internalHeaders = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };

      const before = await fetch(
        `${BASE}/api/internal/triggers?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(bot.threadId)}`,
        { headers: internalHeaders },
      );
      expect(before.status).toBe(200);
      expect(z.object({ triggers: z.array(z.unknown()) }).parse(await before.json()).triggers).toEqual([]);

      const unavailableCloud = await fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          action: "create",
          kind: "schedule",
          routine: {
            name: "Cloud brief",
            instructions: "Summarize today's priorities in the Cloud VM.",
            schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] },
            runOn: "cloud",
          },
        }),
      });
      expect(unavailableCloud.status).toBe(409);
      expect(await unavailableCloud.json()).toMatchObject({
        error: expect.stringMatching(/^Bots here can get their own cloud desktops from Boat, a paid service\. Connect your Boat account in AI › Other services\./),
      });

      const proposed = await fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          action: "create",
          kind: "schedule",
          routine: {
            name: "Weekday brief",
            instructions: "Summarize the priorities for today.",
            schedule: {
              type: "weekly",
              time: "09:00",
              weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
            },
            runOn: "maus",
            durationMinutes: 30,
          },
        }),
      });
      expect(proposed.status).toBe(201);
      const proposal = z.object({ requestId: z.string(), state: z.literal("applied"), appliedBy: z.literal("self"), result: z.object({ resultId: z.string() }).passthrough() })
        .passthrough().parse(await proposed.json());
      routineId = proposal.result.resultId;
      const state = (await api("GET", "/api/bots")).body;
      const card = state.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)
        ?.messages.find((message: { card?: { requestId?: string } }) => message.card?.requestId === proposal.requestId);
      expect(card?.card).toMatchObject({
        tool: "schedule_routine",
        answered: "allow",
        autoApplied: true,
        routineRequest: { botId: bot.id, threadId: bot.threadId, resultId: routineId, undo: { name: "Weekday brief" } },
      });
      await expect.poll(async () => {
        const decisions = (await api("GET", "/api/decisions")).body.decisions;
        return decisions
          .filter((decision: { requestId?: string }) => decision.requestId === proposal.requestId)
          .map((decision: { decision: string; source: string }) => `${decision.decision}:${decision.source}`)
          .sort();
      }).toEqual(["auto-approved:self"]);

      const after = await api("GET", "/api/routines");
      const confirmedRoutine = after.body.routines.find((routine: { id: string }) => routine.id === routineId);
      expect(confirmedRoutine).toMatchObject({
        botId: bot.id,
        sourceThreadId: bot.threadId,
      });
      const duplicate = await api("POST", `/api/threads/${bot.threadId}/respond`, {
        requestId: proposal.requestId,
        behavior: "allow",
      });
      expect(duplicate.body.alreadySettled).toBe(true);
      expect((await api("GET", "/api/routines")).body.routines
        .filter((routine: { botId: string }) => routine.botId === bot.id)).toHaveLength(1);

      const badTarget = await fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          action: "create",
          kind: "schedule",
          forBotId: "bot-that-does-not-exist",
          routine: {
            name: "Nowhere brief",
            instructions: "Should never be scheduled.",
            schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] },
            runOn: "maus",
          },
        }),
      });
      expect(badTarget.status).toBe(404);
      expect(z.object({ error: z.string() }).parse(await badTarget.json()).error).toMatch(/list_bots/);

      const teammate = (await api("POST", "/api/bots", {})).body.bot;
      const crossProposed = await fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          action: "create",
          kind: "schedule",
          forBotId: teammate.id,
          routine: {
            name: "Teammate brief",
            instructions: "Summarize for the teammate every weekday.",
            schedule: { type: "weekly", time: "08:30", weekdays: ["monday"] },
            runOn: "maus",
            durationMinutes: 30,
          },
        }),
      });
      expect(crossProposed.status).toBe(201);
      // Applied at once for a teammate too (Triggers v2): no card waits on the person.
      const crossProposal = z.object({ requestId: z.string(), state: z.literal("applied"), result: z.object({ resultId: z.string() }).passthrough() }).passthrough().parse(await crossProposed.json());
      const crossState = (await api("GET", "/api/bots")).body;
      const crossCard = crossState.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)
        ?.messages.find((message: { card?: { requestId?: string } }) => message.card?.requestId === crossProposal.requestId);
      expect(crossCard?.card.title).toContain(`for @${teammate.name}`);
      const crossRoutine = (await api("GET", "/api/routines")).body.routines
        .find((routine: { id: string }) => routine.id === crossProposal.result.resultId);
      expect(crossRoutine).toMatchObject({ botId: teammate.id, sourceThreadId: bot.threadId, enabled: true });
      expect((await api("PATCH", `/api/bots/${teammate.id}`, {
        modelSelection: { instanceId: "ghost", model: "unavailable-fixture" },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${teammate.id}/read`, { threadId: teammate.threadId })).status).toBe(200);
      const crossEvents = await openSse(`${BASE}/api/events`);
      let crossRun;
      try {
        crossRun = await api("POST", `/api/routines/${crossRoutine.id}/run`);
        const failedNotice = await crossEvents.until(
          (frame) => frame.kind === "notify" && frame.notification?.kind === "routine-failed",
          5_000,
        );
        expect(failedNotice.notification).toMatchObject({ botId: teammate.id, threadId: teammate.threadId });
      } finally {
        crossEvents.close();
      }
      expect(crossRun.status).toBe(201);
      await expect.poll(async () => {
        const destination = (await api("GET", `/api/threads/${teammate.threadId}/messages`)).body;
        return destination.messages.filter(
          (message: { automation?: { runId?: string; failed?: true } }) =>
            message.automation?.runId === crossRun.body.run.id && message.automation?.failed === true,
        );
      }, { timeout: 5_000 }).toHaveLength(1);
      expect((await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages.some(
        (message: { automation?: { runId?: string }; routineRun?: { runId?: string } }) =>
          message.automation?.runId === crossRun.body.run.id || message.routineRun?.runId === crossRun.body.run.id,
      )).toBe(false);
      const crossStateAfterRun = (await api("GET", "/api/bots?messages=0")).body;
      expect(crossStateAfterRun.bots.find((candidate: { id: string }) => candidate.id === teammate.id)
        ?.tasks.find((task: { threadId: string }) => task.threadId === teammate.threadId)?.unread).toBe(true);

      expect((await api("PATCH", `/api/bots/${teammate.id}`, { section: "Private routine work" })).status).toBe(200);
      const movedRun = await api("POST", `/api/routines/${crossRoutine.id}/run`);
      expect(movedRun.status).toBe(201);
      await expect.poll(async () => {
        const runs = (await api("GET", "/api/routines")).body.runs;
        return runs.find((run: { id: string }) => run.id === movedRun.body.run.id)?.status;
      }, { timeout: 5_000 }).toBe("failed");
      expect((await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages.some(
        (message: { automation?: { runId?: string }; routineRun?: { runId?: string } }) =>
          message.automation?.runId === movedRun.body.run.id || message.routineRun?.runId === movedRun.body.run.id,
      )).toBe(false);
      await api("DELETE", `/api/bots/${teammate.id}`);

      // The fixture turn is hung: once stopped, the ghost provider forces a deterministic dispatch failure.
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      await expect.poll(async () => {
        const current = (await api("GET", "/api/bots?messages=0")).body.bots
          .find((candidate: { id: string }) => candidate.id === bot.id);
        return Boolean(current?.busy);
      }, { timeout: 5_000 }).toBe(false);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "ghost", model: "unavailable-fixture" },
      })).status).toBe(200);
      const sibling = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Unrelated selected thread" });
      expect(sibling.status).toBe(201);
      expect((await api("POST", `/api/bots/${bot.id}/read`, { threadId: bot.threadId })).status).toBe(200);

      const routineEvents = await openSse(`${BASE}/api/events`);
      try {
        const queued = await api("POST", `/api/routines/${routineId}/run`);
        expect(queued.status).toBe(201);
        const failedNotice = await routineEvents.until(
          (frame) =>
            frame.kind === "notify" &&
            frame.notification?.kind === "routine-failed" &&
            frame.notification?.botId === bot.id,
          5_000,
        );
        expect(failedNotice.notification.threadId).toBe(bot.threadId);

        await expect.poll(async () => (await api("GET", "/api/routines")).body.runs
          .find((run: { id: string }) => run.id === queued.body.run.id)?.status, { timeout: 5_000 }).toBe("failed");
        const current = (await api("GET", "/api/bots")).body.bots
          .find((candidate: { id: string }) => candidate.id === bot.id);
        expect(current.tasks.find((task: { threadId: string }) => task.threadId === bot.threadId)?.unread).toBe(true);
        expect(current.tasks.find((task: { threadId: string }) => task.threadId === sibling.body.task.threadId)?.unread).toBeFalsy();
        // Made in this chat: no card per run, and the failure is one line there.
        const chatLines = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as Array<{
          kind?: string; routineRun?: { runId?: string }; automation?: { runId?: string; failed?: true };
        }>;
        expect(chatLines.filter((message) => message.kind === "routine.run" && message.routineRun?.runId === queued.body.run.id)).toHaveLength(0);
        expect(chatLines.filter((message) => message.automation?.runId === queued.body.run.id && message.automation?.failed)).toHaveLength(1);
        const failedRun = (await api("GET", "/api/routines")).body.runs.find((run: { id: string }) => run.id === queued.body.run.id);
        expect(failedRun).toMatchObject({ routineId, routineName: "Weekday brief", status: "failed" });
        expect(failedRun.threadId).not.toBe(bot.threadId);

        expect((await api("POST", `/api/bots/${bot.id}/read`, { threadId: bot.threadId })).status).toBe(200);
        expect((await api("POST", `/api/routine-runs/${queued.body.run.id}/seen`)).status).toBe(200);
        const afterSeen = (await api("GET", "/api/bots?messages=0")).body.bots
          .find((candidate: { id: string }) => candidate.id === bot.id);
        expect(afterSeen.unread).toBe(false);

        const refreshedToken = await mintTestCapability(BASE, bot.id, bot.threadId);
        const refreshedHeaders = {
          authorization: `Bearer ${refreshedToken}`,
          "content-type": "application/json",
        };
        const grounded = await fetch(
          `${BASE}/api/internal/triggers?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(bot.threadId)}`,
          { headers: refreshedHeaders },
        );
        const groundedBody = z.object({
          triggers: z.array(z.object({
            id: z.string(),
            latestRun: z.object({
              status: z.string(),
              scheduledFor: z.string().nullable(),
              startedAt: z.string().nullable(),
              finishedAt: z.string().nullable(),
              output: z.string().nullable(),
              error: z.string().nullable(),
              executionThreadId: z.string().nullable(),
            }).nullable(),
          }).passthrough()),
        }).parse(await grounded.json());
        expect(groundedBody.triggers.find((routine) => routine.id === routineId)?.latestRun).toMatchObject({
          status: "failed",
          startedAt: expect.any(String),
          finishedAt: expect.any(String),
          error: expect.stringMatching(/provider instance "ghost" is unavailable/i),
          executionThreadId: failedRun.threadId,
        });
      } finally {
        routineEvents.close();
      }

      const orphanSource = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Temporary routine source" });
      expect(orphanSource.status).toBe(201);
      const orphanThreadId = z.object({
        task: z.object({ threadId: z.string() }),
      }).parse(orphanSource.body).task.threadId;
      const orphanToken = await mintTestCapability(BASE, bot.id, orphanThreadId);
      const orphanHeaders = {
        authorization: `Bearer ${orphanToken}`,
        "content-type": "application/json",
      };
      const orphanProposalResponse = await fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: orphanHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: orphanThreadId,
          action: "create",
          kind: "schedule",
          routine: {
            name: "Orphan-safe brief",
            instructions: "Summarize without recreating the deleted source.",
            schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] },
            runOn: "maus",
          },
        }),
      });
      expect(orphanProposalResponse.status).toBe(201);
      const orphanProposal = z.object({ result: z.object({ resultId: z.string() }).passthrough() }).passthrough().parse(await orphanProposalResponse.json());
      orphanRoutineId = orphanProposal.result.resultId;
      expect((await api("DELETE", `/api/bots/${bot.id}/tasks/${orphanThreadId}`)).status).toBe(200);
      expect(storedMessageCount(orphanThreadId)).toBe(0);

      const orphanRun = await api("POST", `/api/routines/${orphanRoutineId}/run`);
      expect(orphanRun.status).toBe(201);
      await expect.poll(async () => {
        const runs = (await api("GET", "/api/routines")).body.runs;
        return runs.find((run: { id: string }) => run.id === orphanRun.body.run.id)?.status;
      }, { timeout: 5_000 }).toBe("failed");
      expect(storedMessageCount(orphanThreadId)).toBe(0);

      // Calendar-created routines may predate chat-card redaction.
      const fakeSecret = `Bearer ${"a".repeat(24)}`;
      const fakeNameSecret = `sk-proj-${"b".repeat(24)}`;
      const legacy = await api("POST", "/api/routines", {
        name: `Legacy ${fakeNameSecret}`,
        continuity: true,
        runOnStartup: true,
        prompt: `${fakeSecret}\n${"Review the archive. ".repeat(180)}`,
        botId: bot.id,
        runOn: "maus",
        enabled: false,
        schedule: {
          type: "interval",
          everyMinutes: 15,
          anchorAt: Date.parse("2026-08-28T10:00:00Z"),
          weekdays: [1, 3, 5],
          window: { start: "09:00", end: "17:00" },
          endsAt: Date.parse("2026-09-30T18:00:00Z"),
        },
      });
      legacyRoutineId = legacy.body.routine.id;
      const finalToken = await mintTestCapability(BASE, bot.id, bot.threadId);
      const finalHeaders = {
        authorization: `Bearer ${finalToken}`,
        "content-type": "application/json",
      };
      const listed = await fetch(
        `${BASE}/api/internal/triggers?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(bot.threadId)}`,
        { headers: finalHeaders },
      );
      expect(listed.status).toBe(200);
      const listedBody = z.object({
        triggers: z.array(z.object({
          id: z.string(),
          instructions: z.string(),
          instructionsTruncated: z.boolean(),
        }).passthrough()),
      }).parse(await listed.json());
      const legacyResult = listedBody.triggers.find((routine) => routine.id === legacyRoutineId)!;
      expect(legacyResult.continuity).toBe(true);
      expect(legacyResult.runOnStartup).toBe(true);
      expect(legacyResult.instructions).not.toContain(fakeSecret);
      expect(legacyResult.name).not.toContain(fakeNameSecret);
      expect(legacyResult.instructions).toContain("redacted");
      expect(legacyResult.instructionsTruncated).toBe(true);
      expect(legacyResult.schedule).toEqual({
        type: "interval",
        everyMinutes: 15,
        anchorAt: "2026-08-28T10:00:00.000Z",
        weekdays: ["monday", "wednesday", "friday"],
        window: { start: "09:00", end: "17:00" },
        endsAt: "2026-09-30T18:00:00.000Z",
      });

      const wrongThread = await fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: finalHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: "not-this-bots-thread",
          action: "pause",
          triggerId: routineId,
        }),
      });
      expect(wrongThread.status).toBe(403);
    } finally {
      if (legacyRoutineId) await api("DELETE", `/api/routines/${legacyRoutineId}`);
      if (orphanRoutineId) await api("DELETE", `/api/routines/${orphanRoutineId}`);
      if (routineId) await api("DELETE", `/api/routines/${routineId}`);
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("acts on a teammate's trigger at once, and only while that teammate is in its department", async () => {
    const chief = (await api("POST", "/api/bots", { name: "Acting chief" })).body.bot;
    let teammateId = "";
    let outsiderId = "";
    try {
      expect((await api("PATCH", `/api/bots/${chief.id}`, { approvalMode: "ask" })).status).toBe(200);
      const teammate = (await api("POST", "/api/bots", { name: "Ops helper" })).body.bot;
      const outsider = (await api("POST", "/api/bots", { name: "Other section", section: "Routine elsewhere" })).body.bot;
      teammateId = teammate.id;
      outsiderId = outsider.id;
      const teammateRoutine = (await api("POST", "/api/routines", {
        name: "Teammate digest",
        prompt: "Summarize the teammate's queue.",
        botId: teammate.id,
        runOn: "maus",
        enabled: true,
        schedule: { type: "daily", time: "07:30", weekdays: [1, 2, 3, 4, 5] },
      })).body.routine;
      const ownRoutine = (await api("POST", "/api/routines", {
        name: "Chief digest",
        prompt: "Summarize the chief's queue.",
        botId: chief.id,
        runOn: "maus",
        enabled: true,
        schedule: { type: "daily", time: "08:00", weekdays: [1] },
      })).body.routine;
      const token = await mintTestCapability(BASE, chief.id, chief.threadId);
      const internalHeaders = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };
      const post = (body: Record<string, unknown>) => fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify(body),
      });

      const outOfSection = await post({
        fromBotId: chief.id,
        fromThreadId: chief.threadId,
        action: "pause",
        triggerId: teammateRoutine.id,
        forBotId: outsider.id,
      });
      expect(outOfSection.status).toBe(403);
      expect(z.object({ error: z.string() }).parse(await outOfSection.json()).error).toMatch(/set up by bots in its own department or by its Chief/);

      const unknown = await post({
        fromBotId: chief.id,
        fromThreadId: chief.threadId,
        action: "pause",
        triggerId: teammateRoutine.id,
        forBotId: "bot-that-does-not-exist",
      });
      expect(unknown.status).toBe(404);

      const wrongOwner = await post({
        fromBotId: chief.id,
        fromThreadId: chief.threadId,
        action: "pause",
        triggerId: ownRoutine.id,
        forBotId: teammate.id,
      });
      expect(wrongOwner.status).toBe(404);

      const proposed = await post({
        fromBotId: chief.id,
        fromThreadId: chief.threadId,
        action: "pause",
        triggerId: teammateRoutine.id,
        forBotId: teammate.id,
      });
      expect(proposed.status).toBe(201);
      const proposal = z.object({ requestId: z.string(), state: z.literal("applied") }).passthrough().parse(await proposed.json());
      const proposerState = (await api("GET", "/api/bots")).body;
      const card = proposerState.bots
        .find((candidate: { id: string }) => candidate.id === chief.id)
        ?.messages.find((message: { card?: { requestId?: string } }) => message.card?.requestId === proposal.requestId);
      expect(card?.card.title).toContain(`for @${teammate.name}`);

      const paused = (await api("GET", "/api/routines")).body.routines
        .find((routine: { id: string }) => routine.id === teammateRoutine.id);
      expect(paused).toMatchObject({ botId: teammate.id, enabled: false });

      expect((await api("PATCH", `/api/bots/${teammate.id}`, { section: "Moved away" })).status).toBe(200);
      const refused = await post({
        fromBotId: chief.id,
        fromThreadId: chief.threadId,
        action: "resume",
        triggerId: teammateRoutine.id,
        forBotId: teammate.id,
      });
      expect(refused.status).toBe(403);
      const stillPaused = (await api("GET", "/api/routines")).body.routines
        .find((routine: { id: string }) => routine.id === teammateRoutine.id);
      expect(stillPaused).toMatchObject({ enabled: false });
    } finally {
      await api("DELETE", `/api/bots/${chief.id}`);
      if (teammateId) await api("DELETE", `/api/bots/${teammateId}`);
      if (outsiderId) await api("DELETE", `/api/bots/${outsiderId}`);
    }
  });

  it("applies a teammate's triggers at once, with no open-card budget to run out of", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    const teammate = (await api("POST", "/api/bots", {})).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const post = (body: Record<string, unknown>) => fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, ...body }),
      });
      const routine = (name: string) => ({ name, instructions: `Run ${name}.`, schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] }, runOn: "maus" });
      for (let index = 0; index < 9; index += 1) {
        const teammates = await post({ action: "create", kind: "schedule", forBotId: teammate.id, routine: routine(`Teammate ${index}`) });
        expect(teammates.status).toBe(201);
        expect(await teammates.json()).toMatchObject({ state: "applied" });
      }
      expect((await api("GET", "/api/routines")).body.routines.filter((candidate: { botId: string }) => candidate.botId === teammate.id)).toHaveLength(9);
      const own = await post({ action: "create", kind: "schedule", routine: routine("Own brief") });
      expect(own.status).toBe(201);
      const applied = z.object({ state: z.literal("applied"), result: z.object({ resultId: z.string() }).passthrough() }).passthrough().parse(await own.json());
      const paused = await post({ action: "pause", triggerId: applied.result.resultId });
      expect(paused.status).toBe(201);
      expect(await paused.json()).toMatchObject({ state: "applied", appliedBy: "self" });
    } finally {
      const routines = (await api("GET", "/api/routines")).body.routines as Array<{ id: string; botId: string }>;
      for (const routine of routines.filter((candidate) => candidate.botId === bot.id || candidate.botId === teammate.id)) await api("DELETE", `/api/routines/${routine.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("DELETE", `/api/bots/${teammate.id}`);
    }
  });

  it("applies a bot's own profile change at once, records history, and undoes it from its receipt", async () => {
    const soulFileOf = (botId: string) => join(home, ".openmausbot", "bots", botId, "SOUL.md");
    const bot = (await api("POST", "/api/bots", { name: "Scout" })).body.bot;
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });

      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const internalHeaders = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };

      const proposal = await fetch(`${BASE}/api/internal/profile-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, changes: { name: "Kiwi", soul: "Be brief." }, reason: "you asked" }),
      });
      expect(proposal.status).toBe(201);
      const proposed = z.object({ requestId: z.string(), state: z.literal("applied"), appliedBy: z.literal("level") }).passthrough().parse(await proposal.json());
      const state = (await api("GET", "/api/bots")).body;
      const card = state.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)
        ?.messages.find((message: { card?: { requestId?: string } }) => message.card?.requestId === proposed.requestId);
      expect(card?.card).toMatchObject({ tool: "update_profile", answered: "allow", autoApplied: true, profileRequest: { botId: bot.id, targetBotId: bot.id, undo: { appliedRevision: expect.any(String) } } });
      const after = (await api("GET", `/api/bots/${bot.id}/soul`)).body;
      expect(after.soul).toBe("Be brief.");
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe("Be brief.");

      const history = await api("GET", `/api/bots/${bot.id}/history`);
      expect(history.status).toBe(200);
      const fields = history.body.rows.map((r: any) => `${r.field}:${r.actor}:${r.via.split(":")[0]}`);
      expect(fields.slice(0, 2).sort()).toEqual(["name:bot:card", "soul:bot:card"]);

      const soulRowDefault = history.body.rows.find((r: any) => r.field === "soul");
      expect(soulRowDefault.before).toBeUndefined();
      expect(soulRowDefault.after).toBeUndefined();
      expect(soulRowDefault.summary).toMatch(/^soul: \d+ → \d+ bytes$/);

      const fullHistory = await api("GET", `/api/bots/${bot.id}/history?full=1`);
      const fullSoulRow = fullHistory.body.rows.find((r: any) => r.field === "soul");
      expect(fullSoulRow.before).toBe("");
      expect(fullSoulRow.after).toBe("Be brief.");

      const soulRow = history.body.rows.find((r: any) => r.field === "soul");
      const rolled = await api("POST", `/api/bots/${bot.id}/history/rollback`, { id: soulRow.id, expectedRevision: history.body.revision });
      expect(rolled.status).toBe(200);
      expect(rolled.body.bot.soul).toBe("");
      expect((await api("GET", `/api/bots/${bot.id}/history`)).body.rows[0]).toMatchObject({ field: "soul", via: "rollback", actor: "user" });
      const latestHistory = (await api("GET", `/api/bots/${bot.id}/history`)).body;
      expect((await api("POST", `/api/bots/${bot.id}/history/rollback`, { id: "missing", expectedRevision: latestHistory.revision })).status).toBe(400);

      const stale = await api("POST", `/api/threads/${bot.threadId}/undo`, { requestId: proposed.requestId });
      expect(stale).toMatchObject({ status: 409, body: { code: "changed-since" } });
      expect((await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id).name).toBe("Kiwi");

      const againResponse = await fetch(`${BASE}/api/internal/profile-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, changes: { title: "Lead scout" }, reason: "you asked" }),
      });
      const again = z.object({ requestId: z.string(), state: z.literal("applied") }).passthrough().parse(await againResponse.json());
      expect((await api("POST", `/api/threads/${bot.threadId}/undo`, { requestId: again.requestId })).body).toEqual({ ok: true, undone: true });
      expect((await api("POST", `/api/threads/${bot.threadId}/undo`, { requestId: again.requestId })).body).toMatchObject({ alreadyUndone: true });
      expect((await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id).title).toBe("");
      expect((await api("GET", `/api/bots/${bot.id}/history`)).body.rows[0]).toMatchObject({ field: "title", actor: "user", via: expect.stringMatching(/^undo:/) });

      await expect.poll(async () => {
        const decisions = (await api("GET", "/api/decisions")).body.decisions;
        return decisions.filter((d: any) => d.requestId === again.requestId).map((d: any) => `${d.decision}:${d.source}`).sort();
      }).toEqual(["auto-approved:level", "user-undone:user"]);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("only lets a section's Chief of Staff change another bot's profile, which applies at Ask with an Undo", async () => {
    const a = (await api("POST", "/api/bots", { name: "Ari" })).body.bot;
    const b = (await api("POST", "/api/bots", { name: "Bo" })).body.bot;
    try {
      await api("PATCH", `/api/bots/${a.id}`, { approvalMode: "ask", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });

      const token = await mintTestCapability(BASE, a.id, a.threadId);
      const internalHeaders = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };
      // There is no GET /api/bots/:id: read a bot's fields off the list.
      const botTitle = async (id: string) =>
        (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === id)?.title;

      const refused = await fetch(`${BASE}/api/internal/profile-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: a.id, fromThreadId: a.threadId, forBotId: b.id,
          changes: { title: "Should never land" }, reason: "testing the Chief rule",
        }),
      });
      expect(refused.status).toBe(403);
      expect(await botTitle(b.id)).toBe("");

      expect((await api("PATCH", `/api/bots/${a.id}`, { chiefOfStaff: true })).status).toBe(200);
      const propose = () => fetch(`${BASE}/api/internal/profile-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: a.id, fromThreadId: a.threadId, forBotId: b.id,
          changes: { title: "Lead scout" }, reason: "testing the Chief rule",
        }),
      });
      const appliedResponse = await propose();
      expect(appliedResponse.status).toBe(201);
      const applied = z.object({ requestId: z.string(), state: z.literal("applied"), appliedBy: z.literal("level") }).passthrough().parse(await appliedResponse.json());
      expect(await botTitle(b.id)).toBe("Lead scout");
      expect((await api("POST", `/api/threads/${a.threadId}/undo`, { requestId: applied.requestId })).body).toMatchObject({ ok: true, undone: true });
      expect(await botTitle(b.id)).toBe("");

      expect((await api("PATCH", `/api/bots/${a.id}`, { chiefOfStaff: false })).status).toBe(200);
      expect((await propose()).status).toBe(403);
      expect(await botTitle(b.id)).toBe("");
    } finally {
      await api("POST", `/api/bots/${a.id}/interrupt`);
      await api("DELETE", `/api/bots/${a.id}`);
      await api("DELETE", `/api/bots/${b.id}`);
    }
  });

  it("binds profile proposals to the capability's bot and thread and rechecks late bodies", async () => {
    const sender = (await api("POST", "/api/bots", { name: "Sender" })).body.bot;
    const victim = (await api("POST", "/api/bots", { name: "Victim" })).body.bot;
    let held: Awaited<ReturnType<typeof delayedJsonBody>> | undefined;
    try {
      const token = await mintTestCapability(BASE, sender.id, sender.threadId);
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const claimed = await fetch(`${BASE}/api/internal/profile-requests`, {
        method: "POST", headers,
        body: JSON.stringify({ fromBotId: victim.id, fromThreadId: victim.threadId, changes: { soul: "Forged" }, reason: "r" }),
      });
      expect(claimed.status).toBe(403);
      const otherTask = (await api("POST", `/api/bots/${sender.id}/tasks`, { title: "Other task" })).body.task;
      const wrongThread = await fetch(`${BASE}/api/internal/profile-requests`, {
        method: "POST", headers,
        body: JSON.stringify({ fromBotId: sender.id, fromThreadId: otherTask.threadId, changes: { title: "Forged" }, reason: "r" }),
      });
      expect(wrongThread.status).toBe(403);
      const currentToken = await mintTestCapability(BASE, sender.id, sender.threadId);
      held = await delayedJsonBody("POST", "/api/internal/profile-requests", {
        fromBotId: sender.id, fromThreadId: sender.threadId, changes: { title: "Too late" }, reason: "r",
      }, { authorization: `Bearer ${currentToken}` });
      await mintTestCapability(BASE, sender.id, sender.threadId);
      expect((await held.finish()).status).toBe(401);
      const fleet = (await api("GET", "/api/bots")).body.bots;
      for (const id of [sender.id, victim.id]) {
        expect(fleet.find((bot: any) => bot.id === id).messages.some((message: any) => message.card?.profileRequest)).toBe(false);
      }
    } finally {
      held?.close();
      await api("DELETE", `/api/bots/${sender.id}`);
      await api("DELETE", `/api/bots/${victim.id}`);
    }
  });

  it("stages learned skill references on the card and explains the SKILL.md size cap", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { skillAuthoring: true });
      const post = (body: Record<string, unknown>) => fetch(`${BASE}/api/internal/skills/stage`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, source: "conversation", ...body }),
      });
      const skillMd = (extra = "") =>
        `---\nname: expense-rules\ndescription: Applies the expense rules.\n---\n\n# Expense rules\n\nFor edge cases, read references/edge-cases.md.\n${extra}`;
      const latestCard = async () => {
        const messages = (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id).messages;
        return messages.filter((message: any) => message.card?.skillRequest?.name === "expense-rules").at(-1).card;
      };

      expect((await post({ action: "create", skill_md: skillMd() })).status).toBe(201);
      const tooBig = await post({ action: "update", skill_name: "expense-rules", skill_md: skillMd("- one more rule\n".repeat(5_000)) });
      expect(tooBig.status).toBe(422);
      expect(((await tooBig.json()) as { error: string }).error).toMatch(
        /at most 64KB; this SKILL\.md is \d+\.\dKB, the current version is 0\.\dKB\. .*references\/<topic>\.md/,
      );

      const moved = await post({
        action: "update",
        skill_name: "expense-rules",
        skill_md: skillMd("Rules moved out.\n"),
        references: [{ path: "references/edge-cases.md", content: "# Edge cases\n\n- one more rule\n" }],
      });
      expect(moved.status).toBe(201);
      expect(await moved.json()).toMatchObject({ state: "applied", action: "update" });
      const card = await latestCard();
      expect(card.skillRequest.references).toEqual([{ path: "references/edge-cases.md", content: "# Edge cases\n\n- one more rule\n" }]);
      expect(card.skillRequest.referencesSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(card.subtitle).toContain("1 reference file");
      const reference = join(home, ".openmausbot", "workspaces", bot.id, ".agents", "skills", "expense-rules", "references", "edge-cases.md");
      expect(readFileSync(reference, "utf8")).toContain("one more rule");

      // Undo puts back the version without references.
      expect(await api("POST", `/api/threads/${bot.threadId}/undo`, { requestId: card.requestId }))
        .toMatchObject({ status: 200, body: { undone: true } });
      expect(existsSync(reference)).toBe(false);

      expect((await post({ action: "update", skill_name: "expense-rules", skill_md: skillMd("x\n"), references: "nope" })).status).toBe(400);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("refuses a skill_manage import it cannot fetch with the reason, and stages nothing", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { skillAuthoring: true });
      const post = async (body: Record<string, unknown>) => {
        const response = await fetch(`${BASE}/api/internal/skills/stage`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, action: "import", ...body }),
        });
        return { status: response.status, error: ((await response.json()) as { error: string }).error };
      };
      expect(await post({})).toEqual({ status: 422, error: expect.stringContaining("skill_manage import needs source") });
      expect(await post({ source: "not a link" })).toEqual({ status: 422, error: expect.stringMatching(/^Could not import a skill from not a link: /) });
      expect((await api("GET", `/api/bots/${bot.id}/skills`)).body.skills).toEqual([]);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("applies a learned skill batch through the real internal route without duplicating installed skills", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { skillAuthoring: true });
      const skills = ["batch-route-one", "batch-route-two", "batch-route-three"].map((name) => ({
        action: "create", source: "conversation",
        skill_md: `---\nname: ${name}\ndescription: Tests ${name}.\n---\n\n# ${name}\n\nUse the reviewed ${name} steps.\n`,
      }));
      const post = () => fetch(`${BASE}/api/internal/skills/stage`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, action: "batch", skills }),
      });
      const response = await post();
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ state: "applied", results: [
        { name: "batch-route-one", status: "applied" },
        { name: "batch-route-two", status: "applied" },
        { name: "batch-route-three", status: "applied" },
      ] });
      const installed = (await api("GET", `/api/bots/${bot.id}/skills`)).body.skills;
      expect(installed
        .filter((skill: { name: string }) => skill.name.startsWith("batch-route-"))
        .map((skill: { name: string; enabled: boolean }) => ({ name: skill.name, enabled: skill.enabled }))
        .sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)))
        .toEqual([
          { name: "batch-route-one", enabled: true },
          { name: "batch-route-three", enabled: true },
          { name: "batch-route-two", enabled: true },
        ]);
      for (const item of skills) {
        const name = /name: ([^\n]+)/.exec(item.skill_md)![1]!;
        expect((await api("GET", `/api/bots/${bot.id}/skills/${name}`)).body.text).toBe(item.skill_md);
      }
      expect((await post()).status).toBe(422);
      expect((await api("GET", `/api/bots/${bot.id}/skills`)).body.skills.filter((skill: { name: string }) => skill.name.startsWith("batch-route-"))).toHaveLength(3);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("turns a bot's own skill on, off or deletes it at once, with a receipt the person can undo", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { skillAuthoring: true });
      const post = (body: Record<string, unknown>) => fetch(`${BASE}/api/internal/skills/stage`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, ...body }),
      });
      const latestCard = async (action: string) => {
        const messages = (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id).messages;
        return messages.filter((message: any) => message.card?.skillRequest?.name === "switch-me" && message.card.skillRequest.action === action).at(-1).card;
      };
      const skill = async () => (await api("GET", `/api/bots/${bot.id}/skills`)).body.skills.find((entry: { name: string }) => entry.name === "switch-me");
      const skillText = async () => (await api("GET", `/api/bots/${bot.id}/skills/switch-me`)).body.text;
      const undo = (requestId: string) => api("POST", `/api/threads/${bot.threadId}/undo`, { requestId });
      const skillMd = "---\nname: switch-me\ndescription: Keeps notes.\n---\n\n# Switch me\n";
      const create = async () => expect((await post({ action: "create", source: "conversation", skill_md: skillMd })).status).toBe(201);
      const change = async (action: string, title: string) => {
        const response = await post({ action, skill_name: "switch-me" });
        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({ state: "applied", name: "switch-me", action });
        const receipt = await latestCard(action);
        expect(receipt).toMatchObject({ answered: "allow", autoApplied: true, options: [], title });
        return receipt;
      };

      await create();
      expect(await skill()).toMatchObject({ enabled: true });

      const off = await change("disable", "Skill \"switch-me\" turned off");
      expect(await skill()).toMatchObject({ enabled: false });
      expect((await post({ action: "disable", skill_name: "switch-me" })).status).toBe(422);
      expect((await undo(off.requestId)).status).toBe(200);
      expect(await skill()).toMatchObject({ enabled: true });
      expect(await latestCard("disable")).toMatchObject({ undone: true });

      const offAgain = await change("disable", "Skill \"switch-me\" turned off");
      const on = await change("enable", "Skill \"switch-me\" turned on");
      expect(await skill()).toMatchObject({ enabled: true });
      expect((await undo(offAgain.requestId)).status, "the skill is on again since, so turning it back on is stale").toBe(409);
      expect((await undo(on.requestId)).status).toBe(200);
      expect(await skill()).toMatchObject({ enabled: false });

      const gone = await change("delete", "Skill \"switch-me\" deleted");
      expect(await skill()).toBeUndefined();
      expect(gone.skillRequest.previous).toMatchObject({ preview: skillMd, enabled: false });
      expect((await undo(gone.requestId)).status).toBe(200);
      expect(await skill(), "a skill that was off comes back off").toMatchObject({ enabled: false });
      expect(await skillText()).toBe(skillMd);

      expect((await post({ action: "enable", skill_name: "switch-me" })).status).toBe(201);
      const goneAgain = await change("delete", "Skill \"switch-me\" deleted");
      await create();
      expect((await undo(goneAgain.requestId)).status, "a skill of that name exists again").toBe(409);

      const missing = await post({ action: "enable", skill_name: "not-there" });
      expect(missing.status).toBe(422);
      expect(((await missing.json()) as { error: string }).error).toContain("no skill named");
      expect((await post({ action: "delete" })).status).toBe(400);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 60_000);
});

