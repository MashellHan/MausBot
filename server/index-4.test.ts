import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";
import { fx, SERVER_DIR, ROOT, FAKE_CLAUDE_CLI, BASE, mintTestCapability, boatRouteCalls, deferredGate, managedBoatRejectedTokens, managedBoatCreatedIds, managedBoatDeleteConfirmations, managedBoatNameForFixture, expectStoppedTestServerCleanly, waitForIsolatedServer, api, claudePrompts, COMPUTER_FREE_NOTE, readJsonFileWhenReady, fakeClaudeDump, boatStubPort, useIndexServer, drainSharedServer, COMPUTER_WAIT_CEILING_MS } from "./testing/index-fixture.ts";
useIndexServer();
// Part 4 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("parks the turn at the wait ceiling and resumes when the computer frees", async () => {
    const requestId = randomUUID();
    const section = `Park machine ${requestId.slice(0, 8)}`;
    // The main fixture runs the production ceiling (minutes); this test boots its own server with a seconds-scale cap.
    const isolatedHome = mkdtempSync(join(tmpdir(), "omb-computer-wait-park-"));
    const isolatedData = join(isolatedHome, ".openmausbot");
    const isolatedStatic = join(isolatedHome, "static");
    const isolatedPort = await freePortBlock([0, 1]);
    mkdirSync(join(isolatedStatic, "assets"), { recursive: true });
    mkdirSync(join(isolatedData), { recursive: true });
    writeFileSync(join(isolatedStatic, "index.html"), "<!doctype html><title>Computer wait park test</title>");
    writeFileSync(join(isolatedStatic, "assets", "smoke.css"), "body{}");
    writeFileSync(join(isolatedData, "config.json"), JSON.stringify({
      instances: {
        claude: { driver: "claudeAgent", displayName: "Fixture Claude", config: { cli: FAKE_CLAUDE_CLI } },
      },
    }));
    let isolatedStderr = "";
    const isolatedChild = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: ROOT,
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        OMB_PORT: String(isolatedPort),
        OMB_WEBHOOK_PORT: String(isolatedPort + 1),
        OMB_STATIC_DIR: isolatedStatic,
        OMB_BOAT_API: `http://127.0.0.1:${boatStubPort}`,
        FAKE_CLAUDE_MODE: "hang",
        FAKE_CLAUDE_USES_CLOUD_COMPUTER: "1",
        FAKE_CLAUDE_PROMPTS: join(isolatedHome, "desktop-prompts.jsonl"),
        // seconds, not minutes: the point of this test is the computer cap firing (one second is the least it takes)
        OMB_COMPUTER_WAIT_MAX_MS: String(COMPUTER_WAIT_CEILING_MS),
        OMB_COMPUTER_CALL_WAIT_MS: "500",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    isolatedChild.stderr!.on("data", (chunk) => (isolatedStderr += chunk));
    const isolatedApi = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const response = await fetch(`http://127.0.0.1:${isolatedPort}${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, body: await response.json() };
    };
    const promptsOnParkBox = () => {
      expect(boatRouteCalls.filter((call) => call.method === "POST" && call.path === "/sandboxes/bx_parkdskt/prompt")).toHaveLength(0);
      return claudePrompts(join(isolatedHome, "desktop-prompts.jsonl")).length;
    };
    let botId = "";
    let holderThreadId = "";
    let siblingThreadId = "";
    let stoppedThreadId = "";
    let roomBotId = "";
    let roomId = "";
    try {
      await waitForIsolatedServer(isolatedChild, isolatedPort, () => isolatedStderr);
      fx.managedBoatCreateMode = "success";
      fx.managedBoatCreateId = "bx_parkdskt";
      expect((await isolatedApi("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await isolatedApi("POST", "/api/bots", {
        name: "Park holder", section,
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).body.bot;
      botId = bot.id;
      holderThreadId = bot.threadId;
      expect((await isolatedApi("POST", "/api/team-computers", { requestId, name: "Park desktop", acknowledgeCost: true })).status).toBe(201);
      expect((await isolatedApi("PATCH", `/api/team-computers/${requestId}`, { section, acknowledgeSharedAccess: true })).status).toBe(200);
      expect((await isolatedApi("POST", `/api/bots/${botId}/messages`, { text: "hold the desktop forever" })).status).toBe(202);
      await expect.poll(promptsOnParkBox, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
      const sibling = (await isolatedApi("POST", `/api/bots/${botId}/tasks`, { title: "Waiting sibling" })).body.task;
      siblingThreadId = sibling.threadId;
      expect((await isolatedApi("POST", `/api/bots/${botId}/messages`, { text: "wait past the ceiling", threadId: sibling.threadId })).status).toBe(202);
      await expect.poll(async () => JSON.stringify((await isolatedApi("GET", `/api/threads/${sibling.threadId}/messages`)).body),
        { timeout: 5_000 }).toMatch(/Waiting for its turn on this computer/);
      await expect.poll(async () => JSON.stringify((await isolatedApi("GET", `/api/threads/${sibling.threadId}/messages`)).body),
        { timeout: 8_000 }).toMatch(/Parked — it continues automatically when the computer is free/);
      const siblingMessages: Array<{ tool?: { name?: string; ok?: boolean } }> =
        (await isolatedApi("GET", `/api/threads/${sibling.threadId}/messages`)).body.messages;
      expect(siblingMessages.some((message) => (message.tool?.name ?? "").startsWith("Waiting for its turn on this computer"))).toBe(true);
      const parkedChip = siblingMessages.find((message) => (message.tool?.name ?? "").startsWith("Computer still busy after "));
      expect(parkedChip?.tool?.ok).toBe(true);
      let waitEvents: any[] = [];
      await expect.poll(async () => {
        waitEvents = ((await isolatedApi("GET", `/api/threads/${sibling.threadId}/events`)).body.entries as Array<{ kind: string; data: any }>)
          .filter((entry) => entry.kind === "runtime").map((entry) => entry.data);
        return waitEvents.some((event) => event.type === "turn.wait_ended");
      }, { timeout: 5_000, interval: 100 }).toBe(true);
      expect(waitEvents.find((event) => event.type === "turn.wait_started")).toMatchObject({
        holder: { name: "Park holder" },
        resource: expect.stringMatching(/^computer:/),
      });
      expect(waitEvents.find((event) => event.type === "turn.wait_ended")).toMatchObject({
        holder: { name: "Park holder" },
        outcome: "parked",
      });
      expect(waitEvents.find((event) => event.type === "turn.wait_ended").waitedMs).toBeGreaterThanOrEqual(0);
      await expect.poll(async () => {
        const task = (await isolatedApi("GET", "/api/bots?messages=0")).body.bots
          .find((entry: any) => entry.id === botId)?.tasks.find((task: any) => task.threadId === sibling.threadId);
        return task ? `${task.busy}:${task.activity}` : "";
      }, { timeout: 5_000 }).toBe("false:parked.computer");
      const settledMessages = (await isolatedApi("GET", `/api/threads/${sibling.threadId}/messages`)).body.messages;
      expect(settledMessages.filter((message: any) => message.tool?.ok === false && /Computer still busy|Parked/.test(message.tool.name))).toHaveLength(0);

      expect((await isolatedApi("POST", `/api/bots/${botId}/interrupt`, { threadId: holderThreadId })).status).toBe(200);
      await expect.poll(promptsOnParkBox, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);

      const roomBot = (await isolatedApi("POST", "/api/bots", {
        name: "Park room speaker", section,
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).body.bot;
      roomBotId = roomBot.id;
      const room = (await isolatedApi("POST", "/api/groups", {
        name: "Park room", memberIds: [roomBot.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: roomBot.id } },
      })).body.group;
      roomId = room.id;
      // The room thread's rows in runtime.db: [bot, parent, status, executions, continuation note].
      const roomRows = () => readHandoffs(isolatedData).filter((node) => node.threadId === room.threadId)
        .map((node) => [node.botId, node.parentId ?? null, node.status, node.executions, node.continuation?.note ?? null]);
      expect((await isolatedApi("POST", `/api/groups/${room.id}/messages`, { text: "wait for the same occupied desktop" })).status).toBe(202);
      await expect.poll(async () => JSON.stringify((await isolatedApi("GET", `/api/threads/${room.threadId}/messages`)).body),
        { timeout: 8_000 }).toMatch(/Parked — it continues automatically when the computer is free/);
      await expect.poll(roomRows, { timeout: 5_000 }).toEqual([[roomBot.id, null, "queued", 1, COMPUTER_FREE_NOTE]]);
      const roomMessages = (await isolatedApi("GET", `/api/threads/${room.threadId}/messages`)).body.messages;
      expect(roomMessages.filter((message: any) => message.tool?.ok === false && /Computer still busy|Parked/.test(message.tool.name))).toHaveLength(0);
      await expect.poll(async () => {
        const roomEvents = (await isolatedApi("GET", `/api/threads/${room.threadId}/events`)).body.entries;
        return roomEvents.filter((entry: any) => entry.kind === "runtime" && entry.data.type === "turn.wait_ended");
      }, { timeout: 5_000 }).toMatchObject([{ data: { outcome: "parked" } }]);

      expect((await isolatedApi("POST", `/api/bots/${botId}/interrupt`, { threadId: sibling.threadId })).status).toBe(200);
      await expect.poll(promptsOnParkBox, { timeout: 10_000 }).toBeGreaterThanOrEqual(5);
      await expect.poll(roomRows, { timeout: 5_000 }).toEqual([[roomBot.id, null, "running", 2, null]]);
      expect(claudePrompts(join(isolatedHome, "desktop-prompts.jsonl")).at(-1)).toContain("Continue the task that parked waiting for it");

      // Every turn counts once as it starts, and a resume once more: a stale resume would show as one prompt too many.
      expect((await isolatedApi("POST", `/api/bots/${botId}/messages`, { text: "wait past the ceiling a second time", threadId: siblingThreadId })).status).toBe(202);
      await expect.poll(async () => JSON.stringify((await isolatedApi("GET", `/api/threads/${siblingThreadId}/messages`)).body),
        { timeout: 8_000 }).toMatch(/wait past the ceiling a second time[\s\S]*Parked — it continues automatically when the computer is free/);
      // Parked once its engine has gone: until then a message would go into the turn that is being stopped.
      await expect.poll(async () => (await isolatedApi("GET", "/api/bots?messages=0")).body.bots
        .find((entry: any) => entry.id === botId)?.tasks.find((task: any) => task.threadId === siblingThreadId)?.activity,
      { timeout: 8_000 }).toBe("parked.computer");
      expect((await isolatedApi("POST", `/api/bots/${botId}/messages`, { text: "newer work replaces the parked wait", threadId: siblingThreadId })).status).toBe(202);
      expect((await isolatedApi("POST", `/api/groups/${roomId}/interrupt`, {})).status).toBe(200);
      await expect.poll(promptsOnParkBox, { timeout: 10_000 }).toBeGreaterThanOrEqual(7);
      // Room for a stale resume, or a park that comes round again each ceiling, to show.
      await new Promise((resolve) => setTimeout(resolve, COMPUTER_WAIT_CEILING_MS * 1.5));
      expect(promptsOnParkBox()).toBe(7);
      expect(roomRows()).toEqual([[roomBot.id, null, "cancelled", 2, null]]);
      await expect.poll(async () => {
        const task = (await isolatedApi("GET", "/api/bots?messages=0")).body.bots
          .find((entry: any) => entry.id === botId)?.tasks.find((task: any) => task.threadId === siblingThreadId);
        return task ? task.busy : "";
      }, { timeout: 5_000 }).toBe(true);

      const stoppedTask = (await isolatedApi("POST", `/api/bots/${botId}/tasks`, { title: "Stopped parked wait" })).body.task;
      stoppedThreadId = stoppedTask.threadId;
      expect((await isolatedApi("POST", `/api/bots/${botId}/messages`, { text: "park then stop this direct task", threadId: stoppedThreadId })).status).toBe(202);
      await expect.poll(async () => (await isolatedApi("GET", "/api/bots?messages=0")).body.bots
        .find((entry: any) => entry.id === botId)?.tasks.find((task: any) => task.threadId === stoppedThreadId)?.activity,
      { timeout: 8_000 }).toBe("parked.computer");
      expect((await isolatedApi("POST", `/api/bots/${botId}/interrupt`, { threadId: stoppedThreadId })).status).toBe(200);
      expect((await isolatedApi("GET", "/api/bots?messages=0")).body.bots
        .find((entry: any) => entry.id === botId)?.tasks.find((task: any) => task.threadId === stoppedThreadId)?.activity).toBe("idle");
      expect((await isolatedApi("POST", `/api/groups/${roomId}/messages`, { text: "park then stop this room" })).status).toBe(202);
      await expect.poll(async () => JSON.stringify((await isolatedApi("GET", `/api/threads/${room.threadId}/messages`)).body),
        { timeout: 8_000 }).toMatch(/park then stop this room[\s\S]*Parked — it continues automatically when the computer is free/);
      await expect.poll(roomRows, { timeout: 5_000 }).toEqual([[roomBot.id, null, "cancelled", 2, null], [roomBot.id, null, "queued", 1, COMPUTER_FREE_NOTE]]);
      expect((await isolatedApi("POST", `/api/groups/${roomId}/interrupt`, {})).status).toBe(200);
      await expect.poll(roomRows, { timeout: 5_000 }).toEqual([[roomBot.id, null, "cancelled", 2, null], [roomBot.id, null, "cancelled", 1, COMPUTER_FREE_NOTE]]);
      const beforeFreed = promptsOnParkBox();
      expect((await isolatedApi("POST", `/api/bots/${botId}/interrupt`, { threadId: siblingThreadId })).status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, COMPUTER_WAIT_CEILING_MS * 1.5));
      expect(promptsOnParkBox(), `nothing stopped resumes once the computer frees: ${claudePrompts(join(isolatedHome, "desktop-prompts.jsonl")).slice(beforeFreed).join("\n").slice(-1_500)}`).toBe(beforeFreed);
      expect((await isolatedApi("GET", "/api/bots?messages=0")).body.bots
        .find((entry: any) => entry.id === botId)?.tasks.find((task: any) => task.threadId === stoppedThreadId)?.busy).toBe(false);

    } finally {
      await isolatedApi("POST", `/api/groups/${roomId}/interrupt`, {}).catch(() => undefined);
      await isolatedApi("POST", `/api/bots/${roomBotId}/interrupt`, {}).catch(() => undefined);
      await isolatedApi("POST", `/api/bots/${botId}/interrupt`, { threadId: holderThreadId }).catch(() => undefined);
      await isolatedApi("POST", `/api/bots/${botId}/interrupt`, { threadId: siblingThreadId }).catch(() => undefined);
      if (stoppedThreadId) await isolatedApi("POST", `/api/bots/${botId}/interrupt`, { threadId: stoppedThreadId }).catch(() => undefined);
      await isolatedApi("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await isolatedApi("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
      fx.managedBoatRows = [];
      managedBoatCreatedIds.clear();
      fx.managedBoatCreateMode = "refuse";
      fx.managedBoatCreateId = "bx_cdefghjk";
      await waitForExit(isolatedChild, { signal: "SIGTERM" });
      await removeTempDir(isolatedHome);
    }
    expectStoppedTestServerCleanly(isolatedChild, isolatedStderr);
  }, 75_000);

  it("routes a goal run around a member parked at the computer wait ceiling and never runs that step again", async () => {
    const requestId = randomUUID();
    const section = `Park goal machine ${requestId.slice(0, 8)}`;
    // An isolated server with a seconds-scale computer wait ceiling, plus scripted coordinator replies.
    const isolatedHome = mkdtempSync(join(tmpdir(), "omb-computer-wait-goal-"));
    const isolatedData = join(isolatedHome, ".openmausbot");
    const isolatedStatic = join(isolatedHome, "static");
    const isolatedPort = await freePortBlock([0, 1]);
    const leadReplies = [
      [
        "Parker should do the desktop work.",
        '<openmaus-goal>{"status":"continue",',
        '"next":"Parker","instruction":"Use the shared desktop","detail":"Delegated to Parker"}</openmaus-goal>',
      ].join("\n"),
      [
        "The desktop stayed busy, so I finished without it.",
        '<openmaus-goal>{"status":"completed",',
        '"detail":"Parker parked at the computer; the lead finished the goal directly."}</openmaus-goal>',
      ].join("\n"),
    ];
    mkdirSync(join(isolatedStatic, "assets"), { recursive: true });
    mkdirSync(isolatedData, { recursive: true });
    writeFileSync(join(isolatedStatic, "index.html"), "<!doctype html><title>Computer wait goal test</title>");
    writeFileSync(join(isolatedStatic, "assets", "smoke.css"), "body{}");
    writeFileSync(join(isolatedData, "config.json"), JSON.stringify({
      instances: {
        holder: {
          driver: "claudeAgent",
          displayName: "Fixture holder",
          environment: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_USES_CLOUD_COMPUTER: "1", FAKE_CLAUDE_PROMPTS: join(isolatedHome, "desktop-prompts.jsonl") },
          config: { cli: FAKE_CLAUDE_CLI },
        },
        lead: {
          driver: "claudeAgent",
          displayName: "Fixture lead",
          environment: {
            FAKE_CLAUDE_MODE: "happy",
            FAKE_CLAUDE_REPLIES: JSON.stringify(leadReplies),
            FAKE_CLAUDE_REPLY_STATE: join(isolatedHome, "lead-replies.txt"),
          },
          config: { cli: FAKE_CLAUDE_CLI },
        },
        worker: {
          driver: "claudeAgent",
          displayName: "Fixture worker",
          environment: {
            FAKE_CLAUDE_PROMPTS: join(isolatedHome, "desktop-prompts.jsonl"),
            FAKE_CLAUDE_USES_CLOUD_COMPUTER: "1",
            FAKE_CLAUDE_MODE: "hang",
          },
          config: { cli: FAKE_CLAUDE_CLI },
        },
      },
    }));
    let isolatedStderr = "";
    const isolatedChild = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: ROOT,
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        OMB_PORT: String(isolatedPort),
        OMB_WEBHOOK_PORT: String(isolatedPort + 1),
        OMB_STATIC_DIR: isolatedStatic,
        OMB_BOAT_API: `http://127.0.0.1:${boatStubPort}`,
        OMB_COMPUTER_WAIT_MAX_MS: String(COMPUTER_WAIT_CEILING_MS),
        OMB_COMPUTER_CALL_WAIT_MS: "500",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    isolatedChild.stderr!.on("data", (chunk) => (isolatedStderr += chunk));
    const isolatedApi = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const response = await fetch(`http://127.0.0.1:${isolatedPort}${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, body: await response.json() };
    };
    const promptsOnGoalBox = () => {
      expect(boatRouteCalls.filter((call) => call.method === "POST" && call.path === "/sandboxes/bx_parkedsk/prompt")).toHaveLength(0);
      return claudePrompts(join(isolatedHome, "desktop-prompts.jsonl")).length;
    };
    const goalCard = async () => {
      const state = (await isolatedApi("GET", "/api/bots?messages=40")).body;
      const room = state.groups.find((group: any) => group.id === roomId);
      const card = room?.messages.find((message: any) => message.kind === "goal.run");
      return { working: room?.working, card };
    };
    const parkedChips = async () => {
      const state = (await isolatedApi("GET", "/api/bots?messages=40")).body;
      const room = state.groups.find((group: any) => group.id === roomId);
      return (room?.messages ?? []).filter((message: any) =>
        typeof message.tool?.name === "string" && message.tool.name.startsWith("Computer still busy after "),
      );
    };
    let holderBotId = "";
    let holderThreadId = "";
    let leadId = "";
    let workerId = "";
    let roomId = "";
    try {
      await waitForIsolatedServer(isolatedChild, isolatedPort, () => isolatedStderr);
      fx.managedBoatCreateMode = "success";
      fx.managedBoatCreateId = "bx_parkedsk";
      expect((await isolatedApi("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const holder = (await isolatedApi("POST", "/api/bots", {
        name: "Goal park holder", section,
        modelSelection: { instanceId: "holder", model: "claude-sonnet-5" },
      })).body.bot;
      holderBotId = holder.id;
      holderThreadId = holder.threadId;
      const lead = (await isolatedApi("POST", "/api/bots", {
        name: "Goal lead", section,
        modelSelection: { instanceId: "lead", model: "claude-sonnet-5" },
      })).body.bot;
      leadId = lead.id;
      // Patched before the section gains the team computer, which otherwise locks computer changes for its bots.
      expect((await isolatedApi("PATCH", `/api/bots/${leadId}`, { computer: "off" })).status).toBe(200);
      expect((await isolatedApi("POST", "/api/team-computers", { requestId, name: "Goal park desktop", acknowledgeCost: true })).status).toBe(201);
      expect((await isolatedApi("PATCH", `/api/team-computers/${requestId}`, { section, acknowledgeSharedAccess: true })).status).toBe(200);
      expect((await isolatedApi("POST", `/api/bots/${holderBotId}/messages`, { text: "hold the desktop forever" })).status).toBe(202);
      await expect.poll(promptsOnGoalBox, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
      const worker = (await isolatedApi("POST", "/api/bots", {
        name: "Parker", section,
        modelSelection: { instanceId: "worker", model: "claude-sonnet-5" },
      })).body.bot;
      workerId = worker.id;
      const room = (await isolatedApi("POST", "/api/groups", {
        name: "Goal park room", memberIds: [leadId, workerId], section,
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: leadId } },
      })).body.group;
      roomId = room.id;
      expect((await isolatedApi("POST", `/api/groups/${roomId}/messages`, {
        text: "Finish the report using the shared desktop",
        mode: "goal",
      })).status).toBe(202);

      // Every goal step is a runtime root: [bot, parent, status, executions, continuation note].
      const goalRows = () => readHandoffs(isolatedData).filter((node) => node.threadId === room.threadId)
        .map((node) => [node.botId, node.parentId ?? null, node.status, node.executions, node.continuation?.note ?? null]);
      await expect.poll(async () => {
        const { working, card } = await goalCard();
        return { working, status: card?.goalRun?.status, detail: card?.goalRun?.detail, turnCount: card?.goalRun?.turnCount, rows: goalRows() };
      }, { timeout: 15_000 }).toEqual({
        working: false,
        status: "completed",
        detail: "Parker parked at the computer; the lead finished the goal directly.",
        turnCount: 3,
        rows: [[leadId, null, "completed", 1, null], [workerId, null, "failed", 1, null], [leadId, null, "completed", 1, null]],
      });
      expect((await parkedChips()).length).toBe(1);
      expect((await parkedChips()).every((message: any) => message.tool?.ok === true)).toBe(true);
      // A retry loop would park again roughly every ceiling: give it room to fail.
      await new Promise((resolve) => setTimeout(resolve, COMPUTER_WAIT_CEILING_MS * 1.5));
      expect((await parkedChips()).length).toBe(1);

      expect((await isolatedApi("POST", `/api/bots/${holderBotId}/interrupt`, { threadId: holderThreadId })).status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, COMPUTER_WAIT_CEILING_MS * 1.5));
      expect(promptsOnGoalBox(), "the holder, and the worker's one start: its parked step never runs again").toBe(2);
      expect(goalRows()).toHaveLength(3);
      expect((await goalCard()).working).toBe(false);
    } finally {
      await isolatedApi("POST", `/api/groups/${roomId}/interrupt`, {}).catch(() => undefined);
      await isolatedApi("POST", `/api/bots/${holderBotId}/interrupt`, {}).catch(() => undefined);
      await isolatedApi("POST", `/api/bots/${leadId}/interrupt`, {}).catch(() => undefined);
      await isolatedApi("POST", `/api/bots/${workerId}/interrupt`, {}).catch(() => undefined);
      await isolatedApi("DELETE", `/api/groups/${roomId}`).catch(() => undefined);
      for (const botId of [holderBotId, leadId, workerId]) await isolatedApi("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await isolatedApi("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
      fx.managedBoatRows = [];
      managedBoatCreatedIds.clear();
      fx.managedBoatCreateMode = "refuse";
      fx.managedBoatCreateId = "bx_cdefghjk";
      await waitForExit(isolatedChild, { signal: "SIGTERM" });
      await removeTempDir(isolatedHome);
    }
    expectStoppedTestServerCleanly(isolatedChild, isolatedStderr);
  }, 75_000);

  it("blocks bot-scoped Boat lifecycle changes after a direct turn claims the bot", async () => {
    let botId = "";
    try {
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        computer: "off",
        cloudBackend: "box",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hold the direct turn" })).status).toBe(202);
      await readJsonFileWhenReady(fakeClaudeDump);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud" })).status).toBe(200);
      fx.managedBoatRows = [{
        id: "bx_3456789a",
        name: managedBoatNameForFixture(bot.id),
        state: "idle",
      }];

      boatRouteCalls.length = 0;
      for (const action of ["provision", "sleep"]) {
        const blocked = await api("POST", `/api/bots/${bot.id}/computer/${action}`, {});
        expect(blocked.status, action).toBe(409);
        expect(blocked.body.error, action).toMatch(/active turn.*interrupt/i);
      }
      expect(boatRouteCalls).toEqual([]);

      const joined = await api("POST", `/api/bots/${bot.id}/computer/join`, {});
      expect(joined).toMatchObject({
        status: 200,
        body: { joinUrl: "https://desktop.invalid/bx_3456789a", state: "idle" },
      });
      expect(boatRouteCalls.some((call) => call.path.endsWith("/resume"))).toBe(false);
      expect(boatRouteCalls.some((call) => call.path.endsWith("/commands"))).toBe(false);

      fx.managedBoatRows = fx.managedBoatRows.map((row) => ({ ...row, state: "archived" }));
      boatRouteCalls.length = 0;
      const sleepingJoin = await api("POST", `/api/bots/${bot.id}/computer/join`, {});
      expect(sleepingJoin.status).toBe(409);
      expect(sleepingJoin.body.error).toMatch(/sleeping or starting.*interrupt/i);
      expect(boatRouteCalls.some((call) => call.path.endsWith("/resume"))).toBe(false);
      expect(boatRouteCalls.some((call) => call.path.includes("/desktop"))).toBe(false);

      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
      await expect.poll(async () => {
        const current = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        return current?.busy;
      }, { timeout: 5_000 }).toBe(false);
    } finally {
      if (botId) await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
      fx.managedBoatRows = [];
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } });
      boatRouteCalls.length = 0;
      rmSync(fakeClaudeDump, { force: true });
    }
  });

  it("blocks bot-scoped Boat lifecycle changes while the bot owns a room turn", async () => {
    let botId = "";
    let roomId = "";
    try {
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        computer: "off",
        cloudBackend: "box",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const room = (await api("POST", "/api/groups", {
        name: "Boat lifecycle race",
        memberIds: [bot.id],
      })).body.group;
      roomId = room.id;
      expect((await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" })).status).toBe(200);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "hold the room turn" })).status).toBe(202);
      await readJsonFileWhenReady(fakeClaudeDump);
      await expect.poll(async () => {
        const group = (await api("GET", "/api/bots?messages=0")).body.groups.find(
          (candidate: { id: string }) => candidate.id === room.id,
        );
        return group?.busyBotId;
      }, { timeout: 5_000 }).toBe(bot.id);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud" })).status).toBe(200);

      boatRouteCalls.length = 0;
      for (const action of ["provision", "sleep"]) {
        const blocked = await api("POST", `/api/bots/${bot.id}/computer/${action}`, {});
        expect(blocked.status, action).toBe(409);
        expect(blocked.body.error, action).toMatch(/active turn.*interrupt/i);
      }
      expect(boatRouteCalls).toEqual([]);

      expect((await api("POST", `/api/groups/${room.id}/interrupt`, {})).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return {
          botBusy: state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy,
          roomBusyBotId: state.groups.find((candidate: { id: string }) => candidate.id === room.id)?.busyBotId,
        };
      }, { timeout: 5_000 }).toEqual({ botBusy: false, roomBusyBotId: null });
    } finally {
      if (roomId) await api("POST", `/api/groups/${roomId}/interrupt`, {}).catch(() => undefined);
      fx.managedBoatRows = [];
      if (roomId) await api("DELETE", `/api/groups/${roomId}`).catch(() => undefined);
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } });
      boatRouteCalls.length = 0;
      rmSync(fakeClaudeDump, { force: true });
    }
  });

  it("lists sanitized cloud computers and requires explicit safe lifecycle actions", async () => {
    let botId = "";
    try {
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      const managedName = managedBoatNameForFixture(bot.id);
      const orphanName = managedBoatNameForFixture("deleted-orphan-bot");
      fx.managedBoatRows = [
        {
          id: "bx_23456789",
          name: managedName,
          state: "idle",
          desktopUrl: "https://desktop.invalid/?token=provider-secret",
          ip: "203.0.113.9",
        },
        { id: "bx_abcdefgh", name: orphanName, state: "idle", desktopUrl: "secret-orphan-url" },
        { id: "bx_jkmnpqrs", name: "someone-elses-box", state: "idle", desktopUrl: "secret-foreign-url" },
      ];

      const listed = await fetch(`${BASE}/api/computers/boxes`);
      expect(listed.status).toBe(200);
      expect(listed.headers.get("cache-control")).toBe("private, no-store");
      const inventory = await listed.json() as any;
      expect(inventory.instances).toEqual([
        expect.objectContaining({
          boxId: "bx_23456789",
          name: managedName,
          ownerBotId: bot.id,
          ownerName: bot.name,
          orphaned: false,
          inUse: false,
        }),
        expect.objectContaining({
          boxId: "bx_abcdefgh",
          name: orphanName,
          ownerBotId: null,
          ownerName: null,
          orphaned: true,
        }),
      ]);
      expect(JSON.stringify(inventory)).not.toMatch(/provider-secret|secret-orphan-url|secret-foreign-url|desktopUrl|203\.0\.113\.9/);

      expect((await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "take" })).status).toBe(200);
      const held = await api("GET", "/api/computers/boxes");
      expect(held.body.instances.find((instance: { ownerBotId: string }) => instance.ownerBotId === bot.id).inUse).toBe(true);
      expect((await api("POST", "/api/computers/boxes/bx_23456789/sleep", {})).status).toBe(409);
      expect((await api("POST", "/api/computers/boxes/bx_23456789/delete", { confirmName: managedName })).status).toBe(409);
      expect((await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "release" })).status).toBe(200);

      const noJson = await fetch(`${BASE}/api/computers/boxes/bx_23456789/sleep`, { method: "POST" });
      expect(noJson.status).toBe(415);
      const nullConfirmation = await fetch(`${BASE}/api/computers/boxes/bx_23456789/delete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "null",
      });
      expect(nullConfirmation.status).toBe(400);
      boatRouteCalls.length = 0;
      fx.managedBoatStopDelayMs = 1_000;
      const sleeping = api("POST", "/api/computers/boxes/bx_23456789/sleep", {});
      await expect.poll(() => boatRouteCalls.some(
        (call) => call.method === "POST" && call.path === "/sandboxes/bx_23456789/stop",
      )).toBe(true);
      const racedTurn = await api("POST", `/api/bots/${bot.id}/messages`, { text: "do not race deletion" });
      expect(racedTurn.status).toBe(409);
      expect(racedTurn.body.error).toMatch(/cloud computer is being changed/i);
      expect((await api("POST", `/api/bots/${bot.id}/computer/provision`, {})).status).toBe(409);
      expect((await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "take" })).status).toBe(409);
      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(409);
      expect((await sleeping).status).toBe(200);
      fx.managedBoatStopDelayMs = 0;
      expect(boatRouteCalls).toContainEqual({ method: "POST", path: "/sandboxes/bx_23456789/stop" });

      boatRouteCalls.length = 0;
      fx.managedBoatStopDelayMs = 1_000;
      const orphanSleep = api("POST", "/api/computers/boxes/bx_abcdefgh/sleep", {});
      await expect.poll(() => boatRouteCalls.some(
        (call) => call.method === "POST" && call.path === "/sandboxes/bx_abcdefgh/stop",
      )).toBe(true);
      const racedOrphanDelete = await api("POST", "/api/computers/boxes/bx_abcdefgh/delete", {
        confirmName: orphanName,
      });
      expect(racedOrphanDelete.status).toBe(409);
      expect(racedOrphanDelete.body.error).toMatch(/cloud computer is being changed/i);
      expect(managedBoatDeleteConfirmations.some(({ boxId }) => boxId === "bx_abcdefgh")).toBe(false);
      expect((await orphanSleep).status).toBe(200);
      fx.managedBoatStopDelayMs = 0;

      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", cloudBackend: "box" })).status).toBe(200);
      fx.managedBoatRows = fx.managedBoatRows.map((row) => row.id === "bx_23456789" ? { ...row, state: "idle" } : row);
      fx.managedBoatStopDelayMs = 1_000;
      boatRouteCalls.length = 0;
      const botScopedSleep = api("POST", `/api/bots/${bot.id}/computer/sleep`, {});
      await expect.poll(() => boatRouteCalls.some(
        (call) => call.method === "POST" && call.path === "/sandboxes/bx_23456789/stop",
      )).toBe(true);
      expect((await api("POST", "/api/computers/boxes/bx_23456789/delete", {
        confirmName: managedName,
      })).status).toBe(409);
      expect((await botScopedSleep).status).toBe(200);
      fx.managedBoatStopDelayMs = 0;

      const removed = await api("POST", "/api/computers/boxes/bx_23456789/delete", { confirmName: managedName });
      expect(removed.status).toBe(202);
      expect(managedBoatDeleteConfirmations).toContainEqual({
        boxId: "bx_23456789",
        confirmation: "bx_23456789",
      });
      expect(fx.managedBoatRows.some((row) => row.id === "bx_23456789")).toBe(false);
    } finally {
      fx.managedBoatListStatus = 200;
      fx.managedBoatListGate?.release();
      fx.managedBoatListGate = null;
      fx.managedBoatStopDelayMs = 0;
      fx.managedBoatRows = [];
      managedBoatDeleteConfirmations.length = 0;
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } });
      boatRouteCalls.length = 0;
    }
  });

  it("resets only the bot's own stuck cloud computer from its Computer panel, never while it is in use", async () => {
    let botId = "";
    try {
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", cloudBackend: "box" })).status).toBe(200);
      const managedName = managedBoatNameForFixture(bot.id);
      const orphanName = managedBoatNameForFixture("deleted-orphan-bot");
      fx.managedBoatRows = [
        { id: "bx_23456789", name: managedName, state: "starting" },
        { id: "bx_abcdefgh", name: orphanName, state: "starting" },
      ];

      expect((await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "take" })).status).toBe(200);
      const inUse = await api("POST", `/api/bots/${bot.id}/computer/remove`, {});
      expect(inUse.status).toBe(409);
      expect(inUse.body.error).toMatch(/in use/i);
      expect(managedBoatDeleteConfirmations).toEqual([]);
      expect((await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "release" })).status).toBe(200);

      const reset = await api("POST", `/api/bots/${bot.id}/computer/remove`, {});
      expect(reset).toMatchObject({ status: 202, body: { ok: true } });
      expect(managedBoatDeleteConfirmations).toEqual([{ boxId: "bx_23456789", confirmation: "bx_23456789" }]);
      expect(fx.managedBoatRows.map((row) => row.id)).toEqual(["bx_abcdefgh"]);
      expect(await api("POST", `/api/bots/${bot.id}/computer/remove`, {})).toMatchObject({ status: 202, body: { ok: true, missing: true } });
    } finally {
      fx.managedBoatRows = [];
      managedBoatDeleteConfirmations.length = 0;
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } });
      boatRouteCalls.length = 0;
    }
  });

  it("deletes a bot-owned Boat automatically even after the bot changes destination", async () => {
    let botId = "";
    try {
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      const managedName = managedBoatNameForFixture(bot.id);
      fx.managedBoatRows = [{ id: "bx_23456789", name: managedName, state: "archived" }];
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: null, cloudBackend: "vps" })).status).toBe(200);

      const deleted = await api("DELETE", `/api/bots/${bot.id}`);

      expect(deleted).toMatchObject({ status: 200, body: { ok: true } });
      expect(managedBoatDeleteConfirmations).toContainEqual({
        boxId: "bx_23456789",
        confirmation: "bx_23456789",
      });
      expect(fx.managedBoatRows).toEqual([]);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).toBe(false);
      botId = "";
    } finally {
      fx.managedBoatListStatus = 200;
      fx.managedBoatRows = [];
      managedBoatDeleteConfirmations.length = 0;
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
      boatRouteCalls.length = 0;
    }
  });

  it("keeps a deletion target that changes during slow cloud cleanup", async () => {
    const chief = (await api("POST", "/api/bots", { name: "Deletion Chief", section: "Deletion race" })).body.bot;
    const target = (await api("POST", "/api/bots", { name: "Deletion Target", section: "Deletion race" })).body.bot;
    let targetDeleted = false;
    try {
      expect((await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, approvalMode: "ask" })).status).toBe(200);
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      fx.managedBoatRows = [{
        id: "bx_456789ab",
        name: managedBoatNameForFixture(target.id),
        state: "archived",
      }];

      // Applies at Ask too: the Chief's own deletion request runs the guarded lifecycle, with no card.
      const token = await mintTestCapability(BASE, chief.id, chief.threadId);
      fx.managedBoatDeleteGate = deferredGate();
      const deleting = fetch(`${BASE}/api/internal/bot-deletion-requests`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          fromBotId: chief.id,
          fromThreadId: chief.threadId,
          targetBotId: target.id,
          reason: "Verify a deletion stays bound to the exact target profile",
        }),
      });
      await fx.managedBoatDeleteGate.entered;
      const changed = await api("PATCH", `/api/bots/${target.id}`, {
        title: "Changed while cloud cleanup was pending",
      });
      expect(changed.status).toBe(200);
      fx.managedBoatDeleteGate.release();
      fx.managedBoatDeleteGate = null;

      const response = await deleting;
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        applied: false,
        state: "cancelled",
        result: { state: "cancelled", error: expect.stringMatching(/deletion target changed/i) },
      });
      const fleet = (await api("GET", "/api/bots?messages=0")).body.bots;
      expect(fleet.find((candidate: { id: string }) => candidate.id === target.id)).toMatchObject({
        title: "Changed while cloud cleanup was pending",
      });
      expect(managedBoatDeleteConfirmations).toHaveLength(1);
    } finally {
      fx.managedBoatDeleteGate?.release();
      fx.managedBoatDeleteGate = null;
      fx.managedBoatRows = [];
      managedBoatDeleteConfirmations.length = 0;
      await api("POST", `/api/bots/${chief.id}/interrupt`, {}).catch(() => undefined);
      const removed = await api("DELETE", `/api/bots/${target.id}`).catch(() => undefined);
      targetDeleted = removed?.status === 200 || removed?.status === 404;
      if (!targetDeleted) await api("DELETE", `/api/bots/${target.id}`).catch(() => undefined);
      // Clear the Boat token before deleting the Chief: with a token set, a busy bot's delete is refused with 409.
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
      // interruptTurn is asynchronous: wait for the Chief to settle, or the delete guards refuse it.
      await expect.poll(async () =>
        (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: { id: string }) => bot.id === chief.id)?.busy !== true,
      { timeout: 15_000 }).toBe(true);
      await api("DELETE", `/api/bots/${chief.id}`).catch(() => undefined);
      expect((await api("GET", "/api/bots")).body.bots.some((bot: { id: string }) => bot.id === chief.id)).toBe(false);
      boatRouteCalls.length = 0;
    }
  });

  it("keeps the bot while an owned Boat deletion is pending and finishes on retry", async () => {
    let botId = "";
    try {
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      const managedName = managedBoatNameForFixture(bot.id);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        computer: "cloud",
        cloudBackend: "box",
      })).status).toBe(200);
      fx.managedBoatCreateMode = "success";
      fx.managedBoatCreateId = "bx_3456789a";
      fx.managedBoatCreateName = managedName;
      expect((await api("POST", `/api/bots/${bot.id}/computer/provision`, {})).status).toBe(200);
      fx.managedBoatDeleteRemovesRow = false;
      fx.managedBoatDeletionStatuses = ["pending"];

      const pending = await api("DELETE", `/api/bots/${bot.id}`);
      expect(pending.status).toBe(409);
      expect(pending.body.error).toMatch(/deletion has started.*bot was kept/i);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).toBe(true);
      expect(managedBoatDeleteConfirmations).toHaveLength(1);

      managedBoatRejectedTokens.add("Bearer box_route");
      fx.managedBoatDeletionStatuses = ["completed"];
      const tokenChange = await api("PUT", "/api/config", { box: { token: "box_route_rotated" } });
      expect(tokenChange.status).toBe(200);
      expect(managedBoatDeleteConfirmations).toHaveLength(1);

      const completed = await api("DELETE", `/api/bots/${bot.id}`);
      expect(completed).toMatchObject({ status: 200, body: { ok: true } });
      expect(managedBoatDeleteConfirmations).toHaveLength(1);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).toBe(false);
      botId = "";
    } finally {
      fx.managedBoatDeleteRemovesRow = true;
      fx.managedBoatCreateMode = "refuse";
      fx.managedBoatCreateId = "bx_cdefghjk";
      fx.managedBoatCreateName = "";
      managedBoatCreatedIds.clear();
      fx.managedBoatDeletionStatuses = [];
      fx.managedBoatLastDeletionStatus = "completed";
      fx.managedBoatDeletionTarget = "";
      managedBoatRejectedTokens.clear();
      fx.managedBoatRows = [];
      managedBoatDeleteConfirmations.length = 0;
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
      boatRouteCalls.length = 0;
    }
  });

  it("keeps a bot when its Boat provider is unavailable and fences deletion races", async () => {
    let botId = "";
    let guardBotId = "";
    let roomId = "";
    try {
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      fx.managedBoatRows = [{ id: "bx_23456789", name: managedBoatNameForFixture(bot.id), state: "archived" }];
      fx.managedBoatListStatus = 503;
      const unavailable = await api("DELETE", `/api/bots/${bot.id}`);
      expect(unavailable.status).toBe(503);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).toBe(true);

      fx.managedBoatListStatus = 200;
      fx.managedBoatRows = [];
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        name: "Target",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        composio: false,
        browser: false,
      })).status).toBe(200);
      const guardBot = (await api("POST", "/api/bots")).body.bot;
      guardBotId = guardBot.id;
      const room = (await api("POST", "/api/groups", {
        name: "Deletion race",
        memberIds: [bot.id, guardBot.id],
      })).body.group;
      roomId = room.id;
      expect((await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" })).status).toBe(200);
      expect((await api("PATCH", `/api/groups/${room.id}`, {
        defaultResponder: { kind: "mentions" },
      })).status).toBe(200);
      expect((await api("PATCH", "/api/config", {
        localVm: { mode: "per-bot", maxInstances: 2 },
      })).status).toBe(200);
      const listGate = deferredGate();
      fx.managedBoatListGate = listGate;
      boatRouteCalls.length = 0;
      const deletion = api("DELETE", `/api/bots/${bot.id}`);
      // Deletion first probes local runtimes, which can outlast poll's 1 s default on CI.
      await Promise.race([
        listGate.entered,
        deletion.then(({ status }) => {
          throw new Error(`bot deletion returned ${status} before reaching the Boat list gate`);
        }),
      ]);
      expect(boatRouteCalls.some(
        (call) => call.method === "GET" && call.path.startsWith("/sandboxes?limit="),
      )).toBe(true);
      const racedTurn = await api("POST", `/api/bots/${bot.id}/messages`, { text: "do not provision during deletion" });
      expect(racedTurn.status).toBe(409);
      expect(racedTurn.body.error).toMatch(/cloud computer is being changed/i);
      const racedLocalVm = await api("POST", `/api/bots/${bot.id}/local-computer/run`, {});
      expect(racedLocalVm.status).toBe(409);
      expect(racedLocalVm.body.error).toMatch(/computer is being changed or deleted/i);
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "@Target do not race deletion" })).status).toBe(202);
      await expect.poll(async () => {
        const snapshot = (await api("GET", "/api/bots?messages=30")).body;
        const currentRoom = snapshot.groups.find((candidate: { id: string }) => candidate.id === room.id);
        return currentRoom?.messages.some((message: { tool?: { name?: string } }) =>
          message.tool?.name === "Target's cloud computer is being changed — skipped this round"
        ) ?? false;
      }, { timeout: 5_000 }).toBe(true);
      listGate.release();
      expect((await deletion).status).toBe(200);
      fx.managedBoatListGate = null;
      botId = "";
    } finally {
      fx.managedBoatListStatus = 200;
      fx.managedBoatListGate?.release();
      fx.managedBoatListGate = null;
      fx.managedBoatRows = [];
      if (roomId) await api("DELETE", `/api/groups/${roomId}`).catch(() => undefined);
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      if (guardBotId) await api("DELETE", `/api/bots/${guardBotId}`).catch(() => undefined);
      await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } }).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } });
      boatRouteCalls.length = 0;
    }
  });
});

