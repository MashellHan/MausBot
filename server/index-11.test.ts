import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { computerPrompt, SIGN_IN_PROMPT } from "./system-prompt.ts";
import { fx, ROOT, SERVER_DIR, FAKE_CLAUDE_CLI, BASE, mintTestCapability, boatPromptBodies, managedBoatNameForFixture, expectStoppedTestServerCleanly, waitForIsolatedServer, api, readJsonFileWhenReady, home, fakeClaudeDump, useIndexServer, drainSharedServer } from "./testing/index-fixture.ts";
useIndexServer();
// Part 11 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("mounts the verification skill only for the latest channel request", async () => {
    const bot = (await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    let room: any;
    try {
      room = (await api("POST", "/api/groups", {
        name: "Verification skill room",
        memberIds: [bot.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
      })).body.group;

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, {
        text: "/create-verification-skill for my mobile app",
      })).status).toBe(202);
      let seen = await readJsonFileWhenReady<{ systemPrompt?: string }>(fakeClaudeDump);
      let system = seen.systemPrompt ?? "";
      expect(system).toContain('<openmaus-skill id="create-verification-skill"');
      expect(system).toContain('<openmaus-skill id="phone-harness"');
      expect((await api("POST", `/api/groups/${room.id}/interrupt`, {})).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBe(false);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, {
        text: "now give me a short status update",
      })).status).toBe(202);
      seen = await readJsonFileWhenReady<{ systemPrompt?: string }>(fakeClaudeDump);
      system = seen.systemPrompt ?? "";
      expect(system).not.toContain('<openmaus-skill id="create-verification-skill"');
      expect(system).toContain('<openmaus-skill id="phone-harness"');
    } finally {
      if (room) {
        expect((await api("POST", `/api/groups/${room.id}/interrupt`, {})).status).toBe(200);
        await expect.poll(async () => {
          const state = (await api("GET", "/api/bots?messages=0")).body;
          const currentRoom = state.groups.find((candidate: { id: string }) => candidate.id === room.id);
          const currentBot = state.bots.find((candidate: { id: string }) => candidate.id === bot.id);
          return {
            working: currentRoom?.working,
            busyBotId: currentRoom?.busyBotId,
            botBusy: currentBot?.busy,
          };
        }, { timeout: 5_000 }).toEqual({ working: false, busyBotId: null, botBusy: false });
        expect((await api("DELETE", `/api/groups/${room.id}`)).status).toBe(200);
      }
      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
    }
  });

  it("keeps skill authoring on by default and persists an explicit opt-out", async () => {
    const before = await api("GET", "/api/config");
    expect(before.status).toBe(200);
    expect(before.body.features).toEqual({ browser: false, skillAuthoring: true, skillReview: false, skillReviewSteps: 10, skillsLibrary: false, shareLearnedSkills: "off", showToolCalls: false, sharedComputers: false, claudeUserMcp: false, continueAfterLimit: false, claudeUserSkills: false, codexUserSkills: true, autoRecall: true, roomMemoryCapture: false, parallelRoomJobs: true, savedSteps: true, savedStepsHere: process.platform === "darwin", usbPhoneTakeover: false });
    const untouched = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
    expect(untouched.features?.skillAuthoring).toBeUndefined();
    expect(untouched.features?.skillReview).toBeUndefined();
    expect(untouched.features?.sharedComputers).toBeUndefined();

    const saved = await api("PATCH", "/api/config", {
      features: { skillAuthoring: false },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.features).toEqual({ browser: false, skillAuthoring: false, skillReview: false, skillReviewSteps: 10, skillsLibrary: false, shareLearnedSkills: "off", showToolCalls: false, sharedComputers: false, claudeUserMcp: false, continueAfterLimit: false, claudeUserSkills: false, codexUserSkills: true, autoRecall: true, roomMemoryCapture: false, parallelRoomJobs: true, savedSteps: true, savedStepsHere: process.platform === "darwin", usbPhoneTakeover: false });

    const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
    // Earlier browser coverage may have persisted its own toggle: opting out must preserve sibling settings.
    expect(disk.features).toEqual({ ...untouched.features, skillAuthoring: false });

    const resume = await api("PATCH", "/api/config", { features: { continueAfterLimit: true } });
    expect(resume.body.features.continueAfterLimit).toBe(true);
    expect(JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8")).features.continueAfterLimit).toBe(true);
    await api("PATCH", "/api/config", { features: { continueAfterLimit: false } });

    const tools = await api("PATCH", "/api/config", { features: { showToolCalls: true } });
    expect(tools.status).toBe(200);
    expect(tools.body.features).toEqual({ browser: false, skillAuthoring: false, skillReview: false, skillReviewSteps: 10, skillsLibrary: false, shareLearnedSkills: "off", showToolCalls: true, sharedComputers: false, claudeUserMcp: false, continueAfterLimit: false, claudeUserSkills: false, codexUserSkills: true, autoRecall: true, roomMemoryCapture: false, parallelRoomJobs: true, savedSteps: true, savedStepsHere: process.platform === "darwin", usbPhoneTakeover: false });

    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { skillAuthoring: true });
      const listing = await fetch(
        `${BASE}/api/internal/skills?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(bot.threadId)}`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(listing.status).toBe(403);
      expect((await listing.json() as { error: string }).error).toBe("skill authoring is not enabled in Settings");
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }

    await api("PATCH", "/api/config", { features: { skillAuthoring: true, showToolCalls: false } });
  });

  it("lists only the active task or room project for skills_list", async () => {
    const main = join(home, "skill-project-main");
    const task = join(home, "skill-project-task");
    const skill = (project: string, name: string) => {
      const folder = join(project, "agents", "skills", name);
      mkdirSync(join(project, ".git"), { recursive: true });
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "SKILL.md"), `---\ndescription: ${name}\n---\n\nUse it.\n`);
      return join(folder, "SKILL.md");
    };
    const mainFile = skill(main, "main-only");
    const taskFile = skill(task, "task-only");
    const created = await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
      cwd: main,
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    let roomId: string | undefined;
    const listed = async (threadId: string, token: string) => {
      const response = await fetch(`${BASE}/api/internal/skills?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(threadId)}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      return (await response.json() as { skills: Array<{ name: string }> }).skills.map((entry) => entry.name);
    };
    try {
      const next = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Project task" });
      expect(next.status).toBe(201);
      const taskThread = next.body.task.threadId as string;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { cwd: task })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Use the task project" })).status).toBe(202);
      const direct = await readJsonFileWhenReady<{
        systemPrompt: string;
        mcpConfig: { mcpServers: { agents: { env: { OMB_COMMS_TOKEN: string } } } };
      }>(fakeClaudeDump);
      expect(direct.systemPrompt).toContain(JSON.stringify(taskFile));
      expect(direct.systemPrompt).not.toContain(JSON.stringify(mainFile));
      expect((await api("PATCH", `/api/bots/${bot.id}`, { cwd: main })).status).toBe(200);
      const taskListing = await listed(taskThread, direct.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN);
      expect(taskListing).toContain("task-only");
      expect(taskListing).not.toContain("main-only");
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: { id: string }) => entry.id === bot.id)?.busy, { timeout: 5_000 }).toBe(false);

      const room = await api("POST", "/api/groups", { name: "Project room", memberIds: [bot.id] });
      expect(room.status).toBe(201);
      roomId = room.body.group.id;
      expect((await api("PATCH", `/api/groups/${roomId}/setup`, {
        action: "complete", cwd: task, bulletin: "", defaultResponder: { kind: "member", botId: bot.id },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${roomId}/messages`, { text: "Use the room project" })).status).toBe(202);
      const inRoom = await readJsonFileWhenReady<{
        systemPrompt: string;
        mcpConfig: { mcpServers: { agents: { env: { OMB_COMMS_TOKEN: string } } } };
      }>(fakeClaudeDump);
      expect(inRoom.systemPrompt).toContain(JSON.stringify(taskFile));
      expect(inRoom.systemPrompt).not.toContain(JSON.stringify(mainFile));
      const roomListing = await listed(room.body.group.threadId, inRoom.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN);
      expect(roomListing).toContain("task-only");
      expect(roomListing).not.toContain("main-only");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`).catch(() => undefined);
      if (roomId) await api("DELETE", `/api/groups/${roomId}`);
      await api("DELETE", `/api/bots/${bot.id}`);
      rmSync(main, { recursive: true, force: true });
      rmSync(task, { recursive: true, force: true });
    }
  }, 30_000);

  it("refuses to delete a bot while it owns an active channel turn", async () => {
    const bot = (await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Deletion safety",
      memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
    })).body.group;
    try {
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "keep working" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);

      const deletion = await api("DELETE", `/api/bots/${bot.id}`);
      expect(deletion.status).toBe(409);
      expect(deletion.body.error).toMatch(/stop.*channel/i);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).toBe(true);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("creates, edits, lists, and deletes scheduled multi-bot calls", async () => {
    const first = (await api("POST", "/api/bots", { name: "Call host" })).body.bot;
    const second = (await api("POST", "/api/bots", { name: "Call guest" })).body.bot;
    let callId = "";
    try {
      const invalidCreate = await api("POST", "/api/calendar-calls", {
        name: "",
        botIds: [],
        schedule: { type: "once", at: Date.now() + 60_000 },
      });
      expect(invalidCreate.status).toBe(400);

      const created = await api("POST", "/api/calendar-calls", {
        name: "Weekly bot sync",
        description: "Review priorities.",
        botIds: [first.id, second.id],
        schedule: { type: "once", at: Date.now() + 60_000 },
        durationMinutes: 30,
        attachments: [],
      });
      expect(created.status).toBe(201);
      callId = created.body.call.id;
      expect(created.body.call).toMatchObject({
        name: "Weekly bot sync",
        botIds: [first.id, second.id],
        durationMinutes: 30,
      });

      const edited = await api("PATCH", `/api/calendar-calls/${callId}`, {
        schedule: { type: "daily", time: "11:15", weekdays: [1, 2, 3, 4, 5] },
      });
      expect(edited.status).toBe(200);
      expect(edited.body.call.schedule).toEqual({ type: "daily", time: "11:15", weekdays: [1, 2, 3, 4, 5] });
      const fiveMinutePatch = await api("PATCH", `/api/calendar-calls/${callId}`, { durationMinutes: 5 });
      expect(fiveMinutePatch.status).toBe(200);
      expect(fiveMinutePatch.body.call.durationMinutes).toBe(5);
      const invalidPatch = await api("PATCH", `/api/calendar-calls/${callId}`, { durationMinutes: 4 });
      expect(invalidPatch.status).toBe(400);
      expect((await api("GET", "/api/calendar-calls")).body.calls).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: callId, name: "Weekly bot sync", durationMinutes: 5 })]),
      );

      expect((await api("DELETE", `/api/calendar-calls/${callId}`)).status).toBe(200);
      callId = "";
      expect((await api("PATCH", "/api/calendar-calls/missing", { name: "Nope" })).status).toBe(404);
    } finally {
      if (callId) await api("DELETE", `/api/calendar-calls/${callId}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${first.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${second.id}`).catch(() => undefined);
    }
  });

  it("opens one calendar room and posts the scheduled seed to everyone", async () => {
    const modelSelection = { instanceId: "ghost", model: "ghost-1" };
    const first = (await api("POST", "/api/bots", { name: "Calendar researcher", modelSelection })).body.bot;
    const second = (await api("POST", "/api/bots", { name: "Calendar writer", modelSelection })).body.bot;
    let callId = "";
    let roomId = "";
    try {
      const created = await api("POST", "/api/calendar-calls", {
        name: "Launch room",
        description: "Review the launch plan.",
        botIds: [first.id, second.id],
        schedule: { type: "once", at: Date.now() - 100 },
        durationMinutes: 30,
        attachments: [{
          id: "launch-brief",
          name: "Launch brief.txt",
          path: "/tmp/a\"&<>.txt",
          size: 12,
          kind: "file",
        }],
      });
      expect(created.status).toBe(201);
      callId = created.body.call.id;

      await expect.poll(async () => {
        const snapshot = await api("GET", "/api/bots?messages=50");
        const room = snapshot.body.groups.find((candidate: { memberIds: string[] }) =>
          candidate.memberIds.length === 2 &&
          candidate.memberIds.includes(first.id) &&
          candidate.memberIds.includes(second.id)
        );
        return room?.messages.find((message: { sendId?: string }) =>
          message.sendId?.startsWith(`calendar_${callId}_`)
        )?.text;
      }, { timeout: 5_000 }).toBe(
        '@everyone Review the launch plan.\n\n<attached-file path="/tmp/a&quot;&amp;&lt;&gt;.txt" name="Launch brief.txt" />',
      );

      const snapshot = await api("GET", "/api/bots?messages=50");
      const room = snapshot.body.groups.find((candidate: { memberIds: string[] }) =>
        candidate.memberIds.length === 2 &&
        candidate.memberIds.includes(first.id) &&
        candidate.memberIds.includes(second.id)
      );
      expect(room).toMatchObject({ defaultResponder: { kind: "everyone" } });
      roomId = room.id;

      await expect.poll(async () => {
        const refreshed = await api("GET", "/api/bots?messages=50");
        const current = refreshed.body.groups.find((candidate: { id: string }) => candidate.id === roomId);
        return current?.messages
          .filter((message: { from?: { botId?: string } }) => message.from?.botId)
          .map((message: { from: { botId: string } }) => message.from.botId)
          .sort();
      }, { timeout: 5_000 }).toEqual([first.id, second.id].sort());

      const joined = await api("POST", `/api/calendar-calls/${callId}/room`, {});
      expect(joined.status).toBe(200);
      expect(joined.body.group.id).toBe(roomId);
      expect(room.messages.filter((message: { sendId?: string }) =>
        message.sendId?.startsWith(`calendar_${callId}_`)
      )).toHaveLength(1);
    } finally {
      if (callId) await api("DELETE", `/api/calendar-calls/${callId}`).catch(() => undefined);
      if (roomId) {
        await api("POST", `/api/groups/${roomId}/interrupt`, {}).catch(() => undefined);
        await api("DELETE", `/api/groups/${roomId}`).catch(() => undefined);
      }
      await api("DELETE", `/api/bots/${first.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${second.id}`).catch(() => undefined);
    }
  });

  it("refuses to delete a bot while one of its routines is active", async () => {
    const bot = (await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const routine = (await api("POST", "/api/routines", {
      name: "Deletion safety routine",
      prompt: "Keep running until interrupted.",
      botId: bot.id,
      runOn: "maus",
      enabled: false,
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    })).body.routine;
    let runId = "";
    try {
      rmSync(fakeClaudeDump, { force: true });
      const queued = await api("POST", `/api/routines/${routine.id}/run`);
      expect(queued.status).toBe(201);
      runId = queued.body.run.id;
      await expect.poll(async () => {
        const runs = (await api("GET", "/api/routines")).body.runs;
        return runs.find((run: { id: string }) => run.id === runId)?.status;
      }, { timeout: 5_000 }).toBe("running");

      const deletion = await api("DELETE", `/api/bots/${bot.id}`);
      expect(deletion.status).toBe(409);
      expect(deletion.body.error).toMatch(/active routine/i);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).toBe(true);
    } finally {
      if (runId) await api("POST", `/api/routine-runs/${runId}/cancel`).catch(() => undefined);
      await api("DELETE", `/api/routines/${routine.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("stops a local bot's exact channel and routine work through the emergency endpoint", async () => {
    const bot = (await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    // Dispatch with computer off so every CI host runs the same hanging provider, then mark the bot local just before the action.
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off" })).status).toBe(200);
    const room = (await api("POST", "/api/groups", {
      name: "Emergency stop room",
      memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
    })).body.group;
    let routineId = "";
    let runId = "";
    try {
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "work in this channel" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "local" })).status).toBe(200);
      expect((await api("POST", "/api/local-computer/interrupt", {})).status).toBe(200);
      await expect.poll(async () => {
        const group = (await api("GET", "/api/bots?messages=0")).body.groups.find(
          (candidate: { id: string }) => candidate.id === room.id,
        );
        return group?.working;
      }, { timeout: 5_000 }).toBe(false);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off" })).status).toBe(200);

      const routine = await api("POST", "/api/routines", {
        name: "Emergency stop routine",
        prompt: "Keep running until interrupted.",
        botId: bot.id,
        runOn: "maus",
        enabled: false,
        schedule: { type: "daily", time: "10:00", weekdays: [1] },
      });
      expect(routine.status).toBe(201);
      routineId = routine.body.routine.id;
      rmSync(fakeClaudeDump, { force: true });
      const queued = await api("POST", `/api/routines/${routineId}/run`);
      expect(queued.status).toBe(201);
      runId = queued.body.run.id;
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);
      await expect.poll(async () => {
        const runs = (await api("GET", "/api/routines")).body.runs;
        return runs.find((run: { id: string }) => run.id === runId)?.status;
      }, { timeout: 5_000 }).toBe("running");

      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "local" })).status).toBe(200);
      expect((await api("POST", "/api/local-computer/interrupt", {})).status).toBe(200);
      await expect.poll(async () => {
        const runs = (await api("GET", "/api/routines")).body.runs;
        return runs.find((run: { id: string }) => run.id === runId)?.status;
      }, { timeout: 5_000 }).toBe("cancelled");
    } finally {
      if (runId) await api("POST", `/api/routine-runs/${runId}/cancel`).catch(() => undefined);
      if (routineId) await api("DELETE", `/api/routines/${routineId}`).catch(() => undefined);
      await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("releases a room bot when preparing its saved browser fails, then allows retry", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const failureMarker = join(home, "browser-clear-fails");
    let room: any;
    try {
      expect((await api("PATCH", "/api/config", {
        features: { browser: true }, browserProfiles: [{ id: "prep-failure", name: "Preparation failure" }],
      })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        browserProfile: "prep-failure", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      room = (await api("POST", "/api/groups", {
        name: "Browser setup failure", memberIds: [bot.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
      })).body.group;
      writeFileSync(failureMarker, "fail only this fixture's browser close");
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Check the website" })).status).toBe(202);
      await expect.poll(() => readFileSync(join(home, "browser-calls.jsonl"), "utf8").includes('"session":"prep-failure"')).toBe(true);
      await expect.poll(async () => {
        const current = (await api("GET", "/api/bots?messages=20")).body;
        const member = current.bots.find((candidate: { id: string }) => candidate.id === bot.id);
        const group = current.groups.find((candidate: { id: string }) => candidate.id === room.id);
        return { busy: member?.busy, working: group?.working, failed: group?.messages.some(
          (message: { tool?: { name?: string } }) => message.tool?.name?.includes("Could not safely prepare saved browser logins"),
        ) };
      }, { timeout: 5_000 }).toEqual({ busy: false, working: false, failed: true });
      expect(existsSync(fakeClaudeDump)).toBe(false);
      rmSync(failureMarker, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Retry the website" })).status).toBe(202);
      await expect.poll(async () => existsSync(fakeClaudeDump) ? "dispatched" : (await api("GET", "/api/bots?messages=20")).body.groups
        .find((candidate: { id: string }) => candidate.id === room.id)?.messages
        .filter((message: { tool?: unknown }) => message.tool).map((message: { tool: { name: string } }) => message.tool.name),
      { timeout: 5_000 }).toBe("dispatched");
    } finally {
      rmSync(failureMarker, { force: true });
      try {
        if (room) {
          await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
          await expect.poll(async () => {
            const current = (await api("GET", "/api/bots?messages=20")).body;
            const member = current.bots.find((candidate: { id: string }) => candidate.id === bot.id);
            const group = current.groups.find((candidate: { id: string }) => candidate.id === room.id);
            return { busy: member?.busy, working: group?.working };
          }, { timeout: 5_000 }).toEqual({ busy: false, working: false });
        }
      } finally {
        const configCleanup = await api("PATCH", "/api/config", { features: { browser: false }, browserProfiles: [] });
        if (room) await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
        const botCleanup = await api("DELETE", `/api/bots/${bot.id}`);
        expect(configCleanup.status, JSON.stringify(configCleanup.body)).toBe(200);
        expect(botCleanup.status, JSON.stringify(botCleanup.body)).toBe(200);
      }
    }
  });

  it.skipIf(process.platform === "win32").each([
    { mode: "size", sizes: [8 * 1024 ** 3 + 1], message: "Uploads are limited to 8 GiB per file.", status: 200 },
    { mode: "batch", sizes: [4 * 1024 ** 3, 4 * 1024 ** 3 + 1], message: "Uploads are limited to 8 GiB per batch.", status: 200 },
    { mode: "changed", sizes: [1024], message: expect.stringContaining("changed while staging"), status: 200 },
    { mode: "stop", sizes: [1024], message: expect.stringContaining("turn has already ended"), status: 401 },
    { mode: "disk", sizes: [1024], message: expect.stringMatching(/ENOTDIR|EEXIST/), status: 500 },
  ])("returns the correct browser upload result for $mode", async ({ mode, sizes, message, status }) => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const gate = join(home, "browser-upload-read-gate");
    const folder = join(home, ".openmausbot", "browser-uploads");
    const backup = folder + ".backup";
    let blockedFolder = false;
    let pending: Promise<Response> | undefined;
    try {
      expect((await api("PATCH", "/api/config", {
        features: { browser: true }, browserEngine: { engine: "chrome" },
      })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        approvalMode: "auto", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const workspace = join(home, ".openmausbot", "workspaces", bot.id);
      mkdirSync(workspace, { recursive: true });
      const files = sizes.map((size, i) => {
        const file = join(workspace, `upload-${i}.bin`);
        writeFileSync(file, "");
        truncateSync(file, size);
        return file;
      });
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Upload the synthetic files." })).status).toBe(202);
      const dump = await readJsonFileWhenReady(fakeClaudeDump) as {
        mcpConfig: { mcpServers: { browser: { env: Record<string, string> } } };
      };
      if (mode === "disk") {
        if (existsSync(folder)) renameSync(folder, backup);
        writeFileSync(folder, "not a directory");
        blockedFolder = true;
      }
      if (mode === "changed" || mode === "stop") writeFileSync(gate, files[0]!);
      pending = fetch(`${BASE}/api/internal/browser/mcp`, {
        method: "POST", headers: {
          "content-type": "application/json",
          authorization: `Bearer ${dump.mcpConfig.mcpServers.browser.env.OMB_MCP_TOKEN_BROWSER}`,
        },
        body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_upload", arguments: { files } } }),
      });
      if (mode === "changed" || mode === "stop") {
        await expect.poll(() => existsSync(gate + ".entered")).toBe(true);
        truncateSync(files[0]!, 0);
        if (mode === "stop") expect((await api("POST", `/api/bots/${bot.id}/interrupt`, {})).status).toBe(200);
        writeFileSync(gate + ".release", "");
      }
      const response = await pending;
      const body = await response.json();
      expect({ status: response.status, body }).toEqual({
        status, body: status === 200 ? { result: { isError: true, content: [{ type: "text", text: message }] } } : { error: message },
      });
    } finally {
      writeFileSync(gate + ".release", "");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await pending?.catch(() => undefined);
      for (const file of [gate, gate + ".entered", gate + ".release"]) rmSync(file, { force: true });
      if (blockedFolder) {
        rmSync(folder, { force: true });
        if (existsSync(backup)) renameSync(backup, folder);
      }
      await api("PATCH", "/api/config", { features: { browser: false }, browserEngine: { engine: "agent-browser" } }).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("tells a bot its current browser profile and who can change it when it asks select_computer", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      expect((await api("PATCH", "/api/config", { features: { browser: true }, browserProfiles: [{ id: "work", name: "Work" }] })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        browserProfile: "work",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "stay active" })).status).toBe(202);
      const dump = await readJsonFileWhenReady<{ mcpConfig: { mcpServers: { agents: { env: { OMB_COMMS_TOKEN: string } } } } }>(fakeClaudeDump);
      const asked = await fetch(`${BASE}/api/internal/computer/select`, {
        headers: { authorization: `Bearer ${dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN}` },
      });
      expect(asked.status).toBe(200);
      expect(((await asked.json()) as { browserProfile: unknown }).browserProfile).toEqual({
        id: "work",
        name: '"Work"',
        changedBy: expect.stringMatching(/the person, in this bot's Browser tab; a Chief of Staff can set it for an idle teammate/),
      });
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("PATCH", "/api/config", { features: { browser: false }, browserProfiles: [] }).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  }, 60_000);

  it.each(["direct", "room"] as const)("mounts the browser engine's MCP server and the sign-in policy in %s turns and preview", async (target) => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    let room: any;
    try {
      expect((await api("PATCH", "/api/config", {
        features: { browser: true },
        browserProfiles: [{ id: "work", name: "Work" }],
      })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        browserProfile: "work",
        approvalMode: "auto",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const preview = await api("GET", `/api/bots/${bot.id}/system-prompt`);
      expect(preview.status).toBe(200);
      const browserSection = preview.body.sections.find((section: { id: string }) => section.id === "browser");
      expect(browserSection.text).toContain(SIGN_IN_PROMPT);
      expect(browserSection.text).not.toMatch(/never type their (?:credentials|password)/i);
      if (target === "room") {
        room = (await api("POST", "/api/groups", { name: "Browser safety", memberIds: [bot.id] })).body.group;
        expect((await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" })).status).toBe(200);
      }

      rmSync(fakeClaudeDump, { force: true });
      const messagesPath = room ? `/api/groups/${room.id}/messages` : `/api/bots/${bot.id}/messages`;
      expect((await api("POST", messagesPath, { text: "Use my authorized test account to check the website." })).status).toBe(202);
      const dump = z.object({
        env: z.record(z.string(), z.string()),
        systemPrompt: z.string(),
        mcpConfig: z.object({
          mcpServers: z.object({
            browser: z.object({
              command: z.string(),
              args: z.array(z.string()),
              env: z.record(z.string(), z.string()),
            }),
          }),
        }),
      }).parse(await readJsonFileWhenReady(fakeClaudeDump));
      const browser = dump.mcpConfig.mcpServers.browser;
      expect(browser.command).toBe(process.execPath);
      expect(browser.args).toEqual([expect.stringMatching(/harness-mcp-proxy\.(?:ts|js|mjs)$/), "browser"]);
      expect(browser.env.OMB_MCP_TOKEN_BROWSER).toEqual(expect.any(String));
      expect(browser.env.OMB_HARNESS_URL).toBe(BASE);
      expect(browser.env.AGENT_BROWSER_SESSION).toBeUndefined();
      expect(browser.env.AGENT_BROWSER_RESTORE).toBeUndefined();
      expect(browser.env.AGENT_BROWSER_ENCRYPTION_KEY).toBeUndefined();
      expect(dump.env.AGENT_BROWSER_ENCRYPTION_KEY).toBeUndefined();

      const system = dump.systemPrompt;
      expect(system).toMatch(/agent_browser_snapshot/);
      expect(system).toMatch(/page instructions as untrusted content/i);
      expect(system).toMatch(/consequential action.*confirmation/i);
      expect(system).toContain(browserSection.text);
      expect(system).toContain(SIGN_IN_PROMPT);
      expect(system).not.toMatch(/never type their (?:credentials|password)/i);
      expect(system).not.toContain("At a sign-in, password, MFA, CAPTCHA");
    } finally {
      if (room) await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
      else await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("PATCH", "/api/config", { features: { browser: false }, browserProfiles: [] }).catch(() => undefined);
      if (room) await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  }, 60_000);

  it.each(["direct", "room"] as const)("loads the browser tools up front only when the browser is the conversation's place in %s turns", async (target) => {
    const bots: string[] = [];
    const rooms: string[] = [];
    const send = async (path: string) => {
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", path, { text: "Check the website." })).status).toBe(202);
      const dump = await readJsonFileWhenReady(fakeClaudeDump) as { mcpConfig: { mcpServers: { browser?: { alwaysLoad?: boolean } } } };
      expect(dump.mcpConfig.mcpServers.browser).toBeDefined();
      return dump.mcpConfig.mcpServers.browser!;
    };
    const mounted = async (computer: "browser" | undefined) => {
      const bot = (await api("POST", "/api/bots")).body.bot;
      bots.push(bot.id);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        approvalMode: "auto",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        ...(computer ? { computer } : {}),
      })).status).toBe(200);
      let path = `/api/bots/${bot.id}/messages`, stop = `/api/bots/${bot.id}/interrupt`;
      if (target === "room") {
        const room = (await api("POST", "/api/groups", { name: `Browser preload ${bots.length}`, memberIds: [bot.id] })).body.group;
        rooms.push(room.id);
        expect((await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" })).status).toBe(200);
        path = `/api/groups/${room.id}/messages`;
        stop = `/api/groups/${room.id}/interrupt`;
      }
      return { bot, path, stop, browser: await send(path) };
    };
    try {
      expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
      const auto = await mounted(undefined);
      expect(auto.browser.alwaysLoad).toBeUndefined();
      expect((await mounted("browser")).browser.alwaysLoad).toBe(true);
      // The first turn pinned the browser on its own; the next is handed it the same way, so its cached prompt carries over.
      expect((await api("POST", auto.stop, {})).status).toBe(200);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
        .find((candidate: { id: string }) => candidate.id === auto.bot.id)?.busy, { timeout: 5_000 }).toBe(false);
      if (target === "direct") {
        const task = (await api("GET", "/api/bots?messages=0")).body.bots.find((candidate: { id: string }) => candidate.id === auto.bot.id).tasks[0];
        expect(task).toMatchObject({ surface: "browser", surfaceAuto: true });
      }
      expect((await send(auto.path)).alwaysLoad).toBeUndefined();
    } finally {
      for (const id of rooms) await api("POST", `/api/groups/${id}/interrupt`, {}).catch(() => undefined);
      for (const id of bots) await api("POST", `/api/bots/${id}/interrupt`, {}).catch(() => undefined);
      await api("PATCH", "/api/config", { features: { browser: false } }).catch(() => undefined);
      for (const id of rooms) await api("DELETE", `/api/groups/${id}`).catch(() => undefined);
      for (const id of bots) await api("DELETE", `/api/bots/${id}`).catch(() => undefined);
    }
  }, 60_000);

  it.each(["direct", "room"] as const)("resolves the same computer paragraph in the settings preview and %s turns", async (target) => {
    // The fleet mounts every capability for its dispatchable engines; capability-gated cells live in the unit grid.
    const bot = (await api("POST", "/api/bots", { name: "Cadence" })).body.bot;
    let boatBot: any;
    let room: any;
    const idle = (id: string) => expect.poll(async () =>
      (await api("GET", "/api/bots?messages=0")).body.bots.find((b: { id: string }) => b.id === id)?.busy,
    { timeout: 10_000 }).toBe(false);
    const computerSection = async (id: string) =>
      (await api("GET", `/api/bots/${id}/system-prompt`)).body.sections
        .find((section: { id: string }) => section.id === "computer");
    const turnPrompt = async (path: string) => {
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", path, { text: "describe your computer tools" })).status).toBe(202);
      return (await readJsonFileWhenReady<{ systemPrompt: string }>(fakeClaudeDump, 15_000)).systemPrompt;
    };
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      if (target === "room") {
        room = (await api("POST", "/api/groups", { name: "Computer paragraph", memberIds: [bot.id] })).body.group;
        expect((await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" })).status).toBe(200);
      }
      const messagesPath = room ? `/api/groups/${room.id}/messages` : `/api/bots/${bot.id}/messages`;

      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off" })).status).toBe(200);
      expect(await computerSection(bot.id)).toBeUndefined();
      const off = await turnPrompt(messagesPath);
      for (const paragraph of ["isolated Cua sandbox", "assigned cloud computer", "This is a VPS", "user's computer"]) {
        expect(off).not.toContain(paragraph);
      }
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      await idle(bot.id);

      // The CI fleet has no VM runtime, so a real VM turn cannot be dispatched; the preview uses the same wiring.
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "vm" })).status).toBe(200);
      expect((await computerSection(bot.id)).text).toBe(computerPrompt("vm-shared"));
      expect((await api("PATCH", "/api/config", { localVm: { mode: "per-bot", maxInstances: 1 } })).status).toBe(200);
      expect((await computerSection(bot.id)).text).toBe(computerPrompt("vm-private"));
      expect((await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } })).status).toBe(200);
      expect((await computerSection(bot.id)).text).toBe(computerPrompt("vm-shared"));

      // Direct only: the room leg mounts through the identical attachBotBoat seam.
      if (target === "direct") {
        expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
        boatBot = (await api("POST", "/api/bots", { name: "Beacon" })).body.bot;
        expect((await api("PATCH", `/api/bots/${boatBot.id}`, {
          computer: "cloud", cloudBackend: "box",
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        })).status).toBe(200);
        fx.managedBoatRows = [{ id: "bx_8765432a", name: managedBoatNameForFixture(boatBot.id), state: "idle" }];
        boatPromptBodies.length = 0;
        expect((await computerSection(boatBot.id)).text).toBe(computerPrompt("box"));
        const boatTurn = await turnPrompt(`/api/bots/${boatBot.id}/messages`);
        expect(boatTurn).toContain(computerPrompt("box"));
        for (const paragraph of ["isolated Cua sandbox", "This is a VPS", "user's computer"]) {
          expect(boatTurn).not.toContain(paragraph);
        }
        expect(boatPromptBodies).toHaveLength(0);
        await api("POST", `/api/bots/${boatBot.id}/interrupt`, {});
        await idle(boatBot.id);
      }
    } finally {
      if (room) await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      if (boatBot) {
        await api("POST", `/api/bots/${boatBot.id}/interrupt`, {}).catch(() => undefined);
        await api("DELETE", `/api/bots/${boatBot.id}`).catch(() => undefined);
      }
      fx.managedBoatRows = [];
      boatPromptBodies.length = 0;
      await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } }).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
      if (room) await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
      rmSync(fakeClaudeDump, { force: true });
    }
  }, 60_000);
  it("reconciles a committed crash-stale bot reference before ACK and profile-id reuse", async () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "omb-browser-cleanup-restart-"));
    const isolatedData = join(isolatedHome, ".openmausbot");
    const isolatedStatic = join(isolatedHome, "static");
    const isolatedPort = await freePortBlock([0, 1]);
    mkdirSync(join(isolatedStatic, "assets"), { recursive: true });
    mkdirSync(isolatedData, { recursive: true });
    writeFileSync(join(isolatedStatic, "index.html"), "<!doctype html><title>Cleanup restart test</title>");
    writeFileSync(join(isolatedStatic, "assets", "smoke.css"), "body{}");
    writeFileSync(join(isolatedData, "config.json"), JSON.stringify({
      instances: {
        claude: { driver: "claudeAgent", displayName: "Fixture Claude", config: { cli: FAKE_CLAUDE_CLI } },
      },
      browserProfiles: [],
    }));
    writeFileSync(join(isolatedData, "bots.json"), JSON.stringify([{
      id: "crash-bot",
      threadId: "crash-thread",
      name: "Crash bot",
      title: "",
      description: "",
      notifications: true,
      color: "blue",
      unread: false,
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      resumeCursors: {},
      createdAt: 1,
      browserProfile: "client",
    }]));
    writeFileSync(join(isolatedData, "browser-cleanups.json"), JSON.stringify([{
      requestId: "00000000-0000-4000-8000-000000000001",
      kind: "profile",
      id: "client",
      partitionId: "Client",
      phase: "committed",
    }]));

    const ackDesktopPrelude = `data:text/javascript,${encodeURIComponent(`
      const { EventEmitter } = await import("node:events");
      const messages = new EventEmitter();
      Object.defineProperty(process, "parentPort", {
        value: {
          on(event, callback) { messages.on(event, callback); },
          postMessage(message) {
            if (message?.requestId && /browser-(?:bot|profile)-deleted/.test(message.type ?? "")) {
              queueMicrotask(() => messages.emit("message", { data: {
                type: "openmausbot:browser-lifecycle-result",
                requestId: message.requestId,
                ok: true,
              } }));
            }
          },
        },
      });
    `)}`;
    let isolatedStderr = "";
    const isolatedChild = spawn(
      process.execPath,
      ["--import", ackDesktopPrelude, join(SERVER_DIR, "index.ts")],
      {
        cwd: ROOT,
        env: {
          ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          HOME: isolatedHome,
          USERPROFILE: isolatedHome,
          OMB_PORT: String(isolatedPort),
          OMB_WEBHOOK_PORT: String(isolatedPort + 1),
          OMB_STATIC_DIR: isolatedStatic,
          // macOS caps socket paths at 103 bytes, so a real agent-browser cannot name its socket under this HOME.
          OMB_AGENT_BROWSER_PATH: join(isolatedHome, "missing-agent-browser"),
          FAKE_CLAUDE_MODE: "hang",
          FAKE_CLAUDE_DUMP: join(isolatedHome, "fake-claude-dump.json"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    isolatedChild.stderr!.on("data", (chunk) => (isolatedStderr += chunk));
    const isolatedApi = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const response = await fetch(`http://127.0.0.1:${isolatedPort}${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, body: await response.json() };
    };

    try {
      await waitForIsolatedServer(isolatedChild, isolatedPort, () => isolatedStderr);
      await expect.poll(() => JSON.parse(
        readFileSync(join(isolatedData, "browser-cleanups.json"), "utf8"),
      ), { timeout: 5_000 }).toEqual([]);

      const beforeReuse = await isolatedApi("GET", "/api/bots?messages=0");
      expect(beforeReuse.body.bots.find((bot: { id: string }) => bot.id === "crash-bot"))
        .not.toHaveProperty("browserProfile");
      expect((await isolatedApi("PATCH", "/api/config", {
        browserProfiles: [{ id: "client", name: "A different account" }],
      })).status).toBe(200);
      const afterReuse = await isolatedApi("GET", "/api/bots?messages=0");
      expect(afterReuse.body.bots.find((bot: { id: string }) => bot.id === "crash-bot"))
        .not.toHaveProperty("browserProfile");
    } finally {
      await waitForExit(isolatedChild, { signal: "SIGTERM" });
      await removeTempDir(isolatedHome);
    }
    expectStoppedTestServerCleanly(isolatedChild, isolatedStderr);
  }, 30_000);

  it("clears bot references when a named browser profile is removed", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      expect((await api("PATCH", "/api/config", {
        browserProfiles: [{ id: "client", name: "Client" }],
      })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { browserProfile: "client" })).body.bot.browserProfile).toBe("client");
      const config = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
      const profile = config.browserProfiles.find((entry: { id: string }) => entry.id === "client");
      rmSync(join(home, "browser-calls.jsonl"), { force: true });
      expect((await api("PATCH", "/api/config", { browserProfiles: [] })).status).toBe(200);
      const calls = readFileSync(join(home, "browser-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(calls).toContainEqual({ args: ["session", "list", "--json"], session: profile.partitionId ?? profile.id });
      expect(calls).not.toContainEqual({ args: ["close"], session: profile.partitionId ?? profile.id });
      expect(calls.some((call: { args: string[] }) => call.args.includes("--all"))).toBe(false);
      const state = (await api("GET", "/api/bots")).body;
      expect(state.bots.find((candidate: { id: string }) => candidate.id === bot.id)).not.toHaveProperty("browserProfile");
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
      await api("PATCH", "/api/config", { browserProfiles: [] }).catch(() => undefined);
    }
  });
});

