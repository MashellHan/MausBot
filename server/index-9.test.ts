import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startFakeHttpMcp } from "./testing/fake-http-mcp-server.ts";
import { startFakeOAuth } from "./testing/fake-oauth-server.ts";
import { withFreeSignInPort } from "./testing/ports.ts";
import { fx, FAKE_MCP_SERVER, BASE, mintTestCapability, boatRouteCalls, boatPromptBodies, boatSlowRequestCount, managedBoatRejectedTokens, managedBoatCreatedIds, managedBoatNameForFixture, api, readJsonFileWhenReady, home, fakeClaudeDump, useIndexServer, drainSharedServer, signInThroughBrowser, protectedResourceOf, serverListing } from "./testing/index-fixture.ts";
useIndexServer();
// Part 9 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("closes cancelled approvals but preserves unanswered questions", async () => {
    const stopped = await api("POST", "/api/groups/test-cancel-room/interrupt");
    expect(stopped.status).toBe(200);

    const room = (await api("GET", "/api/bots")).body.groups.find(
      (group: { id: string }) => group.id === "test-cancel-room",
    );
    const card = room.messages.find((message: { id: string }) => message.id === "cancel-card").card;
    expect(card.dismissed).toBe(true);
    expect(card.answered).toBe("unavailable");

    const question = room.messages.find((message: { id: string }) => message.id === "cancel-question-card").card;
    expect(question).toMatchObject({ requestType: "question", requestId: "cancel-question-request" });
    expect(question.answered).toBeUndefined();
    expect(question.dismissed).toBeUndefined();

    const dismissed = await api("POST", "/api/threads/test-cancel-room-thread/respond", {
      requestId: "cancel-question-request",
      behavior: "answer",
      message: "The user closed this question without answering. Use your best judgment and continue.",
      dismiss: true,
    });
    expect(dismissed.status).toBe(409);

    const reread = (await api("GET", "/api/bots")).body.groups.find(
      (group: { id: string }) => group.id === "test-cancel-room",
    );
    const stillOpen = reread.messages.find((message: { id: string }) => message.id === "cancel-question-card").card;
    expect(stillOpen.answered).toBeUndefined();
    expect(stillOpen.dismissed).toBeUndefined();

    try {
      const answered = await api("POST", "/api/threads/test-cancel-room-thread/respond", {
        requestId: "cancel-question-request",
        behavior: "answer",
        message: "README",
      });
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      expect(answered.body).toMatchObject({ ok: true, outcome: "answered", late: true });
      await expect.poll(async () => {
        const groups = (await api("GET", "/api/bots")).body.groups;
        return groups.find((group: { id: string }) => group.id === "test-cancel-room")?.working;
      }, { timeout: 5_000 }).toBe(true);
      const afterAnswer = (await api("GET", "/api/bots")).body.groups.find(
        (group: { id: string }) => group.id === "test-cancel-room",
      );
      const settled = afterAnswer.messages.find((message: { id: string }) => message.id === "cancel-question-card");
      expect(settled.card).toMatchObject({ answered: "answer", answeredText: "README", dismissed: false });
      expect(afterAnswer.messages).toContainEqual(expect.objectContaining({
        role: "user",
        kind: "text",
        text: "@Test bot A: README",
        replyToId: "cancel-question-card",
      }));
    } finally {
      expect((await api("POST", "/api/groups/test-cancel-room/interrupt")).status).toBe(200);
      await expect.poll(async () => {
        const groups = (await api("GET", "/api/bots")).body.groups;
        return groups.find((group: { id: string }) => group.id === "test-cancel-room")?.working;
      }, { timeout: 5_000 }).toBe(false);
    }
  });

  it("rejects an empty message and explains an unavailable provider", async () => {
    const { body } = await api("GET", "/api/bots");
    const bot = body.bots.find((candidate: { id: string }) => candidate.id === "test-bot-seed");

    const empty = await api("POST", `/api/bots/${bot.id}/messages`, { text: "   " });
    expect(empty.status).toBe(400);

    const send = await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello?" });
    expect(send.status).toBe(409);
    expect(send.body.error).toContain("unavailable");
    const afterFail = (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id);
    expect(afterFail.messages.some((m: { role: string }) => m.role === "user")).toBe(false);
  });

  it("refuses to fork a message when the provider is unavailable, without mutating", async () => {
    const { body } = await api("GET", "/api/bots");
    const bot = body.bots[0];
    const before = bot.messages.length;

    const greeting = bot.messages.find((m: { role: string }) => m.role === "bot");
    const notUser = await api("POST", `/api/bots/${bot.id}/messages/${greeting.id}/edit`, { text: "x" });
    expect(notUser.status).toBe(404);

    const empty = await api("POST", `/api/bots/${bot.id}/messages/${greeting.id}/edit`, { text: "  " });
    expect(empty.status).toBe(400);

    const after = await api("GET", "/api/bots");
    expect(after.body.bots[0].messages.length).toBe(before);
  });

  it("switches the active branch and reports the new leaf", async () => {
    const { body } = await api("GET", "/api/bots");
    const bot = body.bots[0];
    expect(bot.activeLeafId).toBe(bot.messages.at(-1).id);

    const res = await api("POST", `/api/bots/${bot.id}/active-branch`, { messageId: bot.messages[0].id });
    expect(res.status).toBe(200);
    expect(res.body.activeLeafId).toBe(bot.messages.at(-1).id);

    const missing = await api("POST", `/api/bots/${bot.id}/active-branch`, { messageId: "nope" });
    expect(missing.status).toBe(404);
  });

  it("answers the daily snapshot's computer counts from the real server, without and with a Boat account", async () => {
    let botId = "";
    try {
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
      const teams = (await api("GET", "/api/team-computers")).body.computers.length;
      boatRouteCalls.length = 0;
      const none = await fetch(`${BASE}/api/computers/usage`);
      expect(none.status).toBe(200);
      expect(none.headers.get("cache-control")).toBe("private, no-store");
      expect(await none.json()).toEqual({ cloudComputers: 0, teamComputers: teams });

      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      botId = (await api("POST", "/api/bots")).body.bot.id;
      fx.managedBoatRows = [
        { id: "bx_23456789", name: managedBoatNameForFixture(botId), state: "idle" },
        { id: "bx_jkmnpqrs", name: "someone-elses-box", state: "idle" },
      ];
      boatRouteCalls.length = 0;
      const counted = await fetch(`${BASE}/api/computers/usage`);
      expect(counted.status).toBe(200);
      expect(counted.headers.get("cache-control")).toBe("private, no-store");
      expect(await counted.json()).toEqual({ cloudComputers: 1, teamComputers: teams });
      expect(boatRouteCalls).toEqual([{ method: "GET", path: "/sandboxes?limit=200&namePrefix=ogb-" }]);
    } finally {
      fx.managedBoatRows = [];
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } });
      boatRouteCalls.length = 0;
    }
  });

  it("refuses a box token the provider rejects, at the point of pasting", async () => {
    // the stub answers 401 for anything but the good token
    const bad = await api("PUT", "/api/config", { box: { token: "box_wrong" } });
    expect(bad.status).toBe(400);
    expect(String(bad.body.error)).toMatch(/rejected/i);
    expect(bad.body.code).toBe("key_rejected");
    const unchecked = await api("PUT", "/api/config", { box: { token: "box_unavailable" } });
    expect(unchecked.status).toBe(400);
    expect(unchecked.body).toEqual({ error: "boat.dev returned 500 for that token — try again in a moment." });
    const after = await api("GET", "/api/config");
    expect(after.body.box).toEqual({ configured: false });
  });

  it("saves config keys write-only and reports booleans", async () => {
    const before = await api("GET", "/api/config");
    expect(before.body.box).toEqual({ configured: false });

    const put = await api("PUT", "/api/config", { box: { token: "box_good" } });
    expect(put.status).toBe(200);
    expect(put.body.box).toEqual({ configured: true });
    expect(JSON.stringify(put.body)).not.toContain("box_good");

    const after = await api("GET", "/api/config");
    expect(after.body.box).toEqual({ configured: true });
    expect(JSON.stringify(after.body)).not.toContain("box_good");

    const nothing = await api("PUT", "/api/config", {});
    expect(nothing.status).toBe(400);
  });

  it.each(["fish", "xai"])("clears incompatible default and per-agent voices when switching to %s", async (provider) => {
    let botId = "";
    try {
      expect((await api("PUT", "/api/config", {
        tts: { provider: "elevenlabs", voice: "eleven-default" },
      })).status).toBe(200);
      const created = await api("POST", "/api/bots");
      botId = created.body.bot.id;
      expect((await api("PATCH", `/api/bots/${botId}/profile`, {
        voice: "eleven-agent",
      })).status).toBe(200);

      const changed = await api("PUT", "/api/config", { tts: { provider } });
      expect(changed.status).toBe(200);
      expect(changed.body.tts).toMatchObject({ provider, voice: "", ready: false });
      const bot = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === botId,
      );
      expect(bot).not.toHaveProperty("voice");
      const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
      expect(disk.tts).toMatchObject({ provider, voice: "" });
    } finally {
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { tts: { provider: "elevenlabs", voice: "" } }).catch(() => undefined);
    }
  });

  it("saves the Fish Audio model and keeps it across provider switches", async () => {
    try {
      const fish = await api("PUT", "/api/config", { tts: { provider: "fish" } });
      expect(fish.status).toBe(200);
      expect(fish.body.tts).toMatchObject({ provider: "fish", fishModel: "s2.1-pro" });

      const free = await api("PUT", "/api/config", { tts: { fishModel: "s2.1-pro-free" } });
      expect(free.status).toBe(200);
      expect(free.body.tts).toMatchObject({ provider: "fish", fishModel: "s2.1-pro-free" });
      const s3Free = await api("PUT", "/api/config", { tts: { fishModel: "s3-pro-free" } });
      expect(s3Free.status).toBe(200);
      expect(s3Free.body.tts).toMatchObject({ provider: "fish", fishModel: "s3-pro-free" });
      expect((await api("PUT", "/api/config", { tts: { fishModel: "s1" } })).status).toBe(400);

      const away = await api("PUT", "/api/config", { tts: { provider: "elevenlabs" } });
      expect(away.body.tts).not.toHaveProperty("fishModel");
      const back = await api("PUT", "/api/config", { tts: { provider: "fish" } });
      expect(back.body.tts).toMatchObject({ provider: "fish", fishModel: "s3-pro-free" });
      const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
      expect(disk.tts).toMatchObject({ provider: "fish", fishModel: "s3-pro-free" });
    } finally {
      await api("PUT", "/api/config", { tts: { provider: "elevenlabs", voice: "", fishModel: "s2.1-pro" } }).catch(() => undefined);
    }
  });

  it("does not switch voice providers when per-agent voices cannot be cleared", async () => {
    let botId = "";
    const botsPath = join(home, ".openmausbot", "bots.json");
    const backupPath = `${botsPath}.voice-switch-test`;
    let blocked = false;
    try {
      expect((await api("PUT", "/api/config", {
        tts: { provider: "elevenlabs", voice: "eleven-default" },
      })).status).toBe(200);
      const created = await api("POST", "/api/bots");
      botId = created.body.bot.id;
      expect((await api("PATCH", `/api/bots/${botId}/profile`, {
        voice: "eleven-agent",
      })).status).toBe(200);

      renameSync(botsPath, backupPath);
      mkdirSync(botsPath);
      blocked = true;
      const changed = await api("PUT", "/api/config", { tts: { provider: "fish" } });
      expect(changed.status).toBe(500);
      const config = await api("GET", "/api/config");
      expect(config.body.tts).toMatchObject({ provider: "elevenlabs", voice: "eleven-default" });
      const bot = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === botId,
      );
      expect(bot).toMatchObject({ voice: "eleven-agent" });
    } finally {
      if (blocked) {
        rmSync(botsPath, { recursive: true, force: true });
        renameSync(backupPath, botsPath);
      }
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { tts: { provider: "elevenlabs", voice: "" } }).catch(() => undefined);
    }
  });

  it("keeps Boat resources attached while allowing a proven same-account token rotation", async () => {
    let botId = "";
    try {
      fx.managedBoatRows = [];
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      const name = managedBoatNameForFixture(bot.id);
      fx.managedBoatRows = [{ id: "bx_23456789", name, state: "idle" }];

      const cleared = await api("PUT", "/api/config", { box: { token: "" } });
      expect(cleared.status).toBe(409);
      expect(cleared.body.error).toMatch(/remove.*cloud computers/i);
      const otherAccount = await api("PUT", "/api/config", { box: { token: "box_good" } });
      expect(otherAccount.status).toBe(409);
      expect(otherAccount.body.error).toMatch(/remove.*cloud computers/i);

      const rotated = await api("PUT", "/api/config", { box: { token: " box_route_rotated " } });
      expect(rotated.status).toBe(200);
      expect(rotated.body.box).toEqual({ configured: true, last4: "ated" });
      expect(JSON.stringify(rotated.body)).not.toContain("box_route_rotated");

      expect((await api("POST", "/api/computers/boxes/bx_23456789/delete", { confirmName: name })).status).toBe(202);
      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
      botId = "";
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
    } finally {
      fx.managedBoatRows = [];
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
    }
  });

  it.each([false, true])("replaces a rejected Boat key without losing remembered computers (provisioned=%s)", async (provisioned) => {
    let botId = "";
    try {
      fx.managedBoatRows = [];
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      if (provisioned) {
        await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", cloudBackend: "box" });
        fx.managedBoatCreateMode = "success";
        fx.managedBoatCreateId = "bx_hjkmnpqr";
        fx.managedBoatCreateName = managedBoatNameForFixture(bot.id);
        expect((await api("POST", `/api/bots/${bot.id}/computer/provision`, {})).status).toBe(200);
      }
      managedBoatRejectedTokens.add("Bearer box_route");
      if (provisioned) {
        expect((await api("PUT", "/api/config", { box: { token: "box_good" } })).status).toBe(409);
      }
      managedBoatRejectedTokens.add("Bearer box_route_rotated");
      expect((await api("PUT", "/api/config", { box: { token: "box_route_rotated" } })).status).toBe(400);
      managedBoatRejectedTokens.delete("Bearer box_route_rotated");
      const rotated = await api("PUT", "/api/config", { box: { token: "box_route_rotated" } });
      expect(rotated.status).toBe(200);
      expect(rotated.body.box).toEqual({ configured: true, last4: "ated" });
      if (provisioned) {
        const journal = readFileSync(join(home, ".openmausbot", "box-create-requests.json"), "utf8");
        expect(journal).toContain(fx.managedBoatCreateId);
      }
    } finally {
      managedBoatRejectedTokens.clear();
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      fx.managedBoatCreateMode = "refuse";
      fx.managedBoatCreateId = "bx_cdefghjk";
      fx.managedBoatCreateName = "";
      fx.managedBoatRows = [];
      managedBoatCreatedIds.clear();
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
    }
  });

  it("retires a journaled Boat proven gone before clearing and later restoring credentials", async () => {
    let botId = "";
    try {
      fx.managedBoatRows = [];
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", cloudBackend: "box" })).status).toBe(200);
      fx.managedBoatCreateMode = "success";
      fx.managedBoatCreateId = "bx_hjkmnpqr";
      fx.managedBoatCreateName = managedBoatNameForFixture(bot.id);
      expect((await api("POST", `/api/bots/${bot.id}/computer/provision`, {})).status).toBe(200);

      // The person removed it in boat.dev: LIST and direct GET both prove absence while the credential is active.
      fx.managedBoatRows = [];
      managedBoatCreatedIds.delete(fx.managedBoatCreateId);
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
      const journal = JSON.parse(readFileSync(join(home, ".openmausbot", "box-create-requests.json"), "utf8"));
      expect(journal.requests.some((entry: { botId?: string }) => entry.botId === bot.id)).toBe(false);

      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
      botId = "";
    } finally {
      fx.managedBoatCreateMode = "refuse";
      fx.managedBoatCreateId = "bx_cdefghjk";
      fx.managedBoatCreateName = "";
      fx.managedBoatRows = [];
      managedBoatCreatedIds.clear();
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
      boatRouteCalls.length = 0;
    }
  });

  it("pins where a conversation works from the composer, validates the place, and lets it follow the bot again", async () => {
    const created = await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    const pinned = await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { surface: "browser" });
    expect(pinned.status).toBe(200);
    expect(pinned.body.task.surface).toBe("browser");
    const listed = (await api("GET", "/api/bots?messages=0")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id);
    expect(listed.tasks.find((task: { threadId: string }) => task.threadId === bot.threadId).surface).toBe("browser");
    for (const surface of ["box", "desktop", 42, true]) {
      const rejected = await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { surface });
      expect(rejected.status, String(surface)).toBe(400);
      expect(rejected.body.error).toMatch(/surface must be cloud, vm, local, browser, or null/);
    }
    const cleared = await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { surface: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.task.surface).toBeUndefined();
  });

  it("dispatches the conversation's pinned computer on the bot's own engine, and previews that same surface", async () => {
    const bot = (await api("POST", "/api/bots", {
      name: "Surface routing fixture", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
    })).body.bot;
    const idle = () => expect.poll(async () =>
      (await api("GET", "/api/bots?messages=0")).body.bots.find((b: { id: string }) => b.id === bot.id)?.busy,
    { timeout: 10_000 }).toBe(false);
    try {
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      await api("PATCH", `/api/bots/${bot.id}`, { browser: false, computer: null, cloudBackend: "box" });
      fx.managedBoatRows = [{ id: "bx_3456789a", name: managedBoatNameForFixture(bot.id), state: "idle" }];
      boatRouteCalls.length = 0;
      boatPromptBodies.length = 0;
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Describe your available computer tools" })).status).toBe(202);
      type Dump = { argv: string[]; mcpConfig: { mcpServers: Record<string, { args?: string[] }> }; systemPrompt: string };
      const local = await readJsonFileWhenReady<Dump>(fakeClaudeDump);
      expect(local.mcpConfig.mcpServers.computer).toBeUndefined();
      expect(boatPromptBodies).toHaveLength(0);
      expect(boatRouteCalls).toEqual([]);
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle();

      // The fixture has no ready Local VM: fail there, never click the host or Box.
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud" });
      await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { surface: "vm" });
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on the Local VM" })).status).toBe(202);
      await idle();
      expect(existsSync(fakeClaudeDump)).toBe(false);
      expect(boatPromptBodies).toHaveLength(0);
      const saved = (await api("GET", "/api/bots?messages=0")).body.bots.find((b: { id: string }) => b.id === bot.id);
      expect(saved.tasks.find((task: { threadId: string }) => task.threadId === bot.threadId).surface).toBe("vm");
      expect((await api("GET", `/api/bots/${bot.id}/computer?threadId=${bot.threadId}`)).body.surface).toBe("vm");
      expect((await api("POST", `/api/bots/${bot.id}/computer/join?threadId=${bot.threadId}`, {})).status).toBe(409);

      await api("PATCH", `/api/bots/${bot.id}`, { computer: "vm" });
      await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { surface: "cloud" });
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on the cloud VM" })).status).toBe(202);
      const pinnedCloud = await readJsonFileWhenReady<Dump>(fakeClaudeDump, 10_000);
      expect(pinnedCloud.argv[pinnedCloud.argv.indexOf("--model") + 1]).toBe("claude-sonnet-5");
      expect(pinnedCloud.mcpConfig.mcpServers.computer?.args).toEqual([expect.stringMatching(/harness-mcp-proxy\.(?:ts|js)$/), "computer"]);
      expect(pinnedCloud.systemPrompt).toContain("assigned cloud computer");
      expect(boatPromptBodies).toHaveLength(0);
      expect((await api("GET", `/api/bots/${bot.id}/computer?threadId=${bot.threadId}`)).body.surface).toBe("cloud");
      const joined = await api("POST", `/api/bots/${bot.id}/computer/join?threadId=${bot.threadId}`, {});
      expect(joined).toMatchObject({ status: 200, body: { joinUrl: "https://desktop.invalid/bx_3456789a" } });
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle();
      const before = boatRouteCalls.length;
      expect((await api("POST", `/api/bots/${bot.id}/computer/provision?threadId=${bot.threadId}`, {})).status).toBe(409);
      expect((await api("GET", `/api/bots/${bot.id}/computer?threadId=not-owned`)).status).toBe(404);
      expect(boatRouteCalls).toHaveLength(before);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => {});
      await idle();
      fx.managedBoatRows = [];
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => {});
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => {});
      rmSync(fakeClaudeDump, { force: true });
      boatPromptBodies.length = 0;
    }
  }, 45_000);

  it("excludes new Boat turns, lifecycle actions, and bot deletion while a token change validates", async () => {
    let botId = "";
    // The check stays open until every refusal below is seen: a save that reloads no engine is over in moments.
    let release = () => {};
    fx.boatSlowHold = new Promise<void>((resolve) => { release = resolve; });
    try {
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", cloudBackend: "box" })).status).toBe(200);

      const beforeSlow = boatSlowRequestCount;
      const changing = api("PUT", "/api/config", { box: { token: "box_slow" } });
      await expect.poll(() => boatSlowRequestCount).toBeGreaterThan(beforeSlow);
      const lifecycle = await api("POST", `/api/bots/${bot.id}/computer/provision`, {});
      expect(lifecycle.status).toBe(409);
      expect(lifecycle.body.error).toMatch(/Boat account settings are being updated/i);
      const turn = await api("POST", `/api/bots/${bot.id}/messages`, { text: "do not cross the account change" });
      expect(turn.status).toBe(409);
      expect(turn.body.error).toMatch(/Boat account settings are being updated/i);
      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(409);
      release();
      expect((await changing).status).toBe(200);

      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
      botId = "";
    } finally {
      release();
      fx.boatSlowHold = null;
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
    }
  });

  it("rejects a Boat token change while create and rename own the lifecycle lane", async () => {
    let botId = "";
    try {
      fx.managedBoatRows = [];
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", cloudBackend: "box" })).status).toBe(200);
      fx.managedBoatCreateMode = "success";
      fx.managedBoatCreateId = "bx_fghjkmnp";
      fx.managedBoatCreateName = managedBoatNameForFixture(bot.id);
      fx.managedBoatRenameDelayMs = 1_000;
      boatRouteCalls.length = 0;

      const provisioning = api("POST", `/api/bots/${bot.id}/computer/provision`, {});
      await expect.poll(() => boatRouteCalls.some(
        (call) => call.method === "PATCH" && call.path === `/sandboxes/${fx.managedBoatCreateId}`,
      )).toBe(true);
      const racedChange = await api("PUT", "/api/config", { box: { token: "box_good" } });
      expect(racedChange.status).toBe(409);
      expect(racedChange.body.error).toMatch(/cloud computer actions/i);
      expect((await provisioning).status).toBe(200);
      fx.managedBoatRenameDelayMs = 0;

      expect((await api("POST", `/api/computers/boxes/${fx.managedBoatCreateId}/delete`, {
        confirmName: fx.managedBoatCreateName,
      })).status).toBe(202);
      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
      botId = "";
    } finally {
      fx.managedBoatRenameDelayMs = 0;
      fx.managedBoatCreateMode = "refuse";
      fx.managedBoatCreateId = "bx_cdefghjk";
      fx.managedBoatCreateName = "";
      fx.managedBoatRows = [];
      managedBoatCreatedIds.clear();
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
      boatRouteCalls.length = 0;
    }
  });

  it("manages and probes custom MCP servers without returning secret values", async () => {
    const secret = "mcp-secret-that-must-never-render";
    const created = await api("POST", "/api/mcp/servers", {
      name: "fixture",
      command: process.execPath,
      args: ["--experimental-strip-types", FAKE_MCP_SERVER],
      env: { FIXTURE_TOKEN: secret, REMOVE_ME: "old" },
    });
    expect(created.status).toBe(201);
    expect(created.body.servers).toEqual([expect.objectContaining({
      name: "fixture",
      enabled: false,
      envKeys: ["FIXTURE_TOKEN", "REMOVE_ME"],
    })]);
    expect(JSON.stringify(created.body)).not.toContain(secret);

    const tested = await api("POST", "/api/mcp/servers/fixture/test");
    expect(tested).toEqual({
      status: 200,
      body: { ok: true, tools: [{ name: "read_notes", description: "Read saved notes" }] },
    });

    const updated = await api("PUT", "/api/mcp/servers/fixture", {
      command: process.execPath,
      args: ["--experimental-strip-types", FAKE_MCP_SERVER],
      env: { FIXTURE_TOKEN: true, NEXT: "fresh" },
      enabled: false,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.servers[0].envKeys).toEqual(["FIXTURE_TOKEN", "NEXT"]);
    expect(JSON.stringify(updated.body)).not.toContain(secret);

    const enabled = await api("PATCH", "/api/mcp/servers/fixture", { enabled: true });
    expect(enabled.body.servers[0].enabled).toBe(true);
    const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
    expect(disk.mcpServers.fixture.env).toEqual({ FIXTURE_TOKEN: secret, NEXT: "fresh" });

    const reserved = await api("POST", "/api/mcp/servers", { name: "computer", command: "evil" });
    expect(reserved.status).toBe(400);

    const removed = await api("DELETE", "/api/mcp/servers/fixture");
    expect(removed).toEqual({ status: 200, body: { servers: [] } });
    const after = await api("GET", "/api/mcp/servers");
    expect(after).toEqual({ status: 200, body: { servers: [] } });
  });

  it("lets a bot below Full access file a command server or a URL on the person's network only as a disabled row", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" })).status).toBe(200);
    const token = await mintTestCapability(BASE, bot.id, bot.threadId);
    const secret = "bot-filed-secret-that-must-never-render";
    const headerSecret = "bot-header-secret-that-must-never-render";
    const oauthSecret = "bot-oauth-secret-that-must-never-render";
    const configFile = join(home, ".openmausbot", "config.json");
    const fileServer = (body: unknown) => fetch(`${BASE}/api/internal/mcp-servers`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "add", ...(body as object) }),
    });
    try {
      const filed = await fileServer({ name: "botnotes", command: "npx", args: ["-y", "notes-mcp"], env: { NOTES_TOKEN: secret } });
      const filedBody = await filed.json() as { text: string };
      expect(filed.status).toBe(201);
      expect(filedBody.text).toMatch(/^Saved MCP server botnotes switched off\./);
      expect(JSON.stringify(filedBody)).not.toContain(secret);
      const disk = JSON.parse(readFileSync(configFile, "utf8"));
      expect(disk.mcpServers.botnotes).toEqual({
        command: "npx", args: ["-y", "notes-mcp"], env: { NOTES_TOKEN: secret }, enabled: false,
      });

      const switched = await fileServer({ name: "botother", command: "npx", enabled: true });
      expect(switched.status).toBe(201);
      expect(JSON.parse(readFileSync(configFile, "utf8")).mcpServers.botother).toMatchObject({ command: "npx", enabled: false });
      expect(JSON.parse(readFileSync(configFile, "utf8")).mcpServers.botnotes.env.NOTES_TOKEN).toBe(secret);

      const again = await fileServer({ name: "botnotes", command: "other-command" });
      expect(again.status).toBe(409);
      expect(JSON.parse(readFileSync(configFile, "utf8")).mcpServers.botnotes.command).toBe("npx");

      const remote = await fileServer({
        name: "botdocs",
        url: "https://docs.internal/mcp",
        type: "sse",
        headers: { Authorization: headerSecret },
        oauth: { clientId: "corp-app", clientSecret: oauthSecret },
      });
      const remoteBody = await remote.json() as { text: string };
      expect(remote.status).toBe(201);
      expect(remoteBody.text).toMatch(/^Saved MCP server botdocs switched off\./);
      const remoteText = JSON.stringify(remoteBody);
      expect(remoteText).not.toContain(headerSecret);
      expect(remoteText).not.toContain(oauthSecret);
      const savedRemote = JSON.parse(readFileSync(configFile, "utf8")).mcpServers.botdocs;
      expect(savedRemote).toEqual({
        type: "sse", url: "https://docs.internal/mcp", headers: { Authorization: headerSecret },
        oauth: { clientId: "corp-app", clientSecret: oauthSecret }, enabled: false,
      });

      const listed = await api("GET", "/api/mcp/servers");
      expect(listed.body.servers).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "botnotes", enabled: false, envKeys: ["NOTES_TOKEN"] }),
        expect.objectContaining({ name: "botdocs", enabled: false, headerKeys: ["Authorization"] }),
      ]));
      expect(JSON.stringify(listed.body)).not.toContain(secret);
      expect(JSON.stringify(listed.body)).not.toContain(headerSecret);
      expect(JSON.stringify(listed.body)).not.toContain(oauthSecret);
    } finally {
      await api("DELETE", "/api/mcp/servers/botnotes").catch(() => undefined);
      await api("DELETE", "/api/mcp/servers/botother").catch(() => undefined);
      await api("DELETE", "/api/mcp/servers/botdocs").catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("manages and probes a url MCP server, and the Claude Code servers switch", async () => {
    const secret = "Bearer mcp-header-that-must-never-render";
    const fake = await startFakeHttpMcp({ requireHeader: { name: "Authorization", value: secret } });
    try {
      const created = await api("POST", "/api/mcp/servers", { name: "docs", url: fake.url, headers: { Authorization: secret } });
      expect(created.status).toBe(201);
      expect(created.body.servers).toEqual([{ name: "docs", type: "http", url: fake.url, headerKeys: ["Authorization"], enabled: false, apps: true, scope: "team" }]);
      expect(JSON.stringify(created.body)).not.toContain(secret);

      const tested = await api("POST", "/api/mcp/servers/docs/test");
      expect(tested).toEqual({
        status: 200,
        body: { ok: true, tools: [{ name: "read_notes", description: "Read saved notes" }] },
      });

      const updated = await api("PUT", "/api/mcp/servers/docs", {
        type: "sse",
        url: fake.url,
        headers: { Authorization: true, "X-Org": "acme" },
        enabled: true,
      });
      expect(updated.status).toBe(200);
      expect(updated.body.servers[0]).toMatchObject({ type: "sse", headerKeys: ["Authorization", "X-Org"], enabled: true, apps: true });
      expect(JSON.stringify(updated.body)).not.toContain(secret);
      const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
      expect(disk.mcpServers.docs).toEqual({ type: "sse", url: fake.url, headers: { Authorization: secret, "X-Org": "acme" }, enabled: true });

      const bad = await api("POST", "/api/mcp/servers", { name: "nowhere", url: "docs.example/mcp" });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatch(/full address/);

      const on = await api("PUT", "/api/config", { features: { claudeUserMcp: true } });
      expect(on.status).toBe(200);
      expect(on.body.features.claudeUserMcp).toBe(true);
      const off = await api("PUT", "/api/config", { features: { claudeUserMcp: false } });
      expect(off.body.features.claudeUserMcp).toBe(false);
      const skills = await api("PUT", "/api/config", { features: { claudeUserSkills: true } });
      expect(skills.body.features).toMatchObject({ claudeUserSkills: true, claudeUserMcp: false });
      expect((await api("PUT", "/api/config", { features: { claudeUserSkills: false } })).body.features.claudeUserSkills).toBe(false);
    } finally {
      await fake.close();
      await api("DELETE", "/api/mcp/servers/docs").catch(() => undefined);
    }
  });

  it("signs in to an OAuth URL MCP server, and keeps its token out of every response", async () => {
    const oauth = await startFakeOAuth();
    const fake = await startFakeHttpMcp({ acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge });
    try {
      expect((await api("POST", "/api/mcp/servers", { name: "hf", url: fake.url })).status).toBe(201);
      const first = await api("POST", "/api/mcp/servers/hf/test");
      expect(first.body).toEqual({ ok: false, auth: "required", error: "This server needs you to sign in." });
      expect((await api("GET", "/api/mcp/servers")).body.servers).toEqual([
        { name: "hf", type: "http", url: fake.url, headerKeys: [], enabled: false, apps: true, auth: "needs-sign-in", scope: "team" },
      ]);

      const started = await api("POST", "/api/mcp/servers/hf/sign-in");
      expect(started.status).toBe(200);
      expect(started.body.auth.phase).toBe("waiting");
      await fetch(started.body.auth.authorizationUrl, { redirect: "follow" });
      let auth = started.body.auth;
      for (let i = 0; i < 50 && auth.phase === "waiting"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        auth = (await api("GET", `/api/mcp/servers/hf/sign-in/${auth.flowId}`)).body.auth;
      }
      expect(auth.phase).toBe("succeeded");

      const listed = await api("GET", "/api/mcp/servers");
      expect(listed.body.servers[0]).toMatchObject({ name: "hf", auth: "signed-in", headerKeys: [] });
      const tested = await api("POST", "/api/mcp/servers/hf/test");
      expect(tested.body).toEqual({ ok: true, tools: [{ name: "read_notes", description: "Read saved notes" }] });

      const file = join(home, ".openmausbot", "mcp-oauth.json");
      // Windows has no POSIX permission bits; stat reports 0o666 there.
      if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
      const stored = JSON.parse(readFileSync(file, "utf8")).servers.hf.tokens.access as string;
      expect(oauth.isValid(`Bearer ${stored}`)).toBe(true);
      for (const response of [started, listed, tested]) expect(JSON.stringify(response.body)).not.toContain(stored);
      const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
      expect(JSON.stringify(disk)).not.toContain(stored);

      const out = await api("POST", "/api/mcp/servers/hf/sign-out");
      expect(out.status).toBe(200);
      expect(out.body.servers[0].auth).toBeUndefined();
      expect(oauth.counts.revoke).toBe(1);

      await api("POST", "/api/mcp/servers/hf/test");
      expect((await api("GET", "/api/mcp/servers")).body.servers[0].auth).toBe("needs-sign-in");
      const moved = await api("PUT", "/api/mcp/servers/hf", { type: "http", url: `${fake.url}?v=2`, headers: {} });
      expect(moved.status).toBe(200);
      expect(moved.body.servers[0].auth).toBeUndefined();

      await api("POST", "/api/mcp/servers/hf/test");
      expect((await api("GET", "/api/mcp/servers")).body.servers[0].auth).toBe("needs-sign-in");
      const pasted = await api("PUT", "/api/mcp/servers/hf", { type: "http", url: `${fake.url}?v=2`, headers: { Authorization: `Bearer ${oauth.mint()}` } });
      expect(pasted.body.servers[0].auth).toBeUndefined();
      expect((await api("POST", "/api/mcp/servers/hf/test")).body.ok).toBe(true);

      const local = await api("POST", "/api/mcp/servers/nope/sign-in");
      expect(local.status).toBe(404);
    } finally {
      await api("DELETE", "/api/mcp/servers/hf").catch(() => undefined);
      await fake.close();
      await oauth.close();
    }
  });


  it("asks for a sign-in when a server lists its tools to anyone and refuses to run one", async () => {
    const oauth = await startFakeOAuth();
    const fake = await startFakeHttpMcp({ guard: "tools/call", acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge, wellKnown: protectedResourceOf(oauth), tools: [{ name: "buy", description: "Buy something" }] });
    try {
      expect((await api("POST", "/api/mcp/servers", { name: "shop", url: fake.url })).status).toBe(201);
      const first = await api("POST", "/api/mcp/servers/shop/test");
      expect(first.body).toEqual({ ok: false, auth: "required", error: "This server needs you to sign in." });
      expect(await serverListing("shop")).toMatchObject({ auth: "needs-sign-in", enabled: false });
      expect(fake.refusedCalls).toHaveLength(1);
      expect(fake.calls).toEqual([]);

      await signInThroughBrowser("shop");
      const tested = await api("POST", "/api/mcp/servers/shop/test");
      expect(tested.body).toEqual({ ok: true, tools: [{ name: "buy", description: "Buy something" }] });
      expect(fake.refusedCalls).toHaveLength(1);
      expect(fake.seenHeaders.at(-1)?.authorization).toMatch(/^Bearer /);

      expect((await api("PATCH", "/api/mcp/servers/shop", { enabled: true })).status).toBe(200);
      expect(await serverListing("shop")).toMatchObject({ auth: "signed-in", enabled: true });
    } finally {
      await api("DELETE", "/api/mcp/servers/shop").catch(() => undefined);
      await fake.close();
      await oauth.close();
    }
  });

  it("keeps a sign-in whose refresh failed on the network, and drops one whose token the server refuses", async () => {
    const oauth = await startFakeOAuth({ refreshStatus: 503 });
    const flaky = await startFakeHttpMcp({ guard: "tools/call", acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge, wellKnown: protectedResourceOf(oauth), tools: [{ name: "buy" }] });
    const ending = await startFakeOAuth({ rejectRefresh: true });
    const refusing = await startFakeHttpMcp({ guard: "every-request", acceptBearer: () => false, wwwAuthenticate: ending.challenge });
    const oauthFile = join(home, ".openmausbot", "mcp-oauth.json");
    const tokensOf = (name: string) => JSON.parse(readFileSync(oauthFile, "utf8")).servers[name]?.tokens;
    const expire = (name: string) => {
      const saved = JSON.parse(readFileSync(oauthFile, "utf8"));
      saved.servers[name].tokens.expiresAt = Date.now() - 1_000;
      writeFileSync(oauthFile, JSON.stringify(saved));
    };
    try {
      expect((await api("POST", "/api/mcp/servers", { name: "flaky", url: flaky.url })).status).toBe(201);
      expect((await api("POST", "/api/mcp/servers", { name: "refusing", url: refusing.url })).status).toBe(201);
      await signInThroughBrowser("flaky");
      await signInThroughBrowser("refusing");
      expect(tokensOf("flaky").refresh).toEqual(expect.any(String));
      expire("flaky");

      expect((await api("POST", "/api/mcp/servers/flaky/test")).body).toMatchObject({ ok: false, auth: "required" });
      expect(oauth.counts.refresh).toBeGreaterThan(0);
      expect(await serverListing("flaky")).toMatchObject({ auth: "signed-in" });
      expect(tokensOf("flaky").refresh).toEqual(expect.any(String));

      expect((await api("POST", "/api/mcp/servers/refusing/test")).body).toMatchObject({ ok: false, auth: "required" });
      expect(ending.counts.refresh).toBeGreaterThan(0);
      expect(await serverListing("refusing")).toMatchObject({ auth: "needs-sign-in" });
      expect(tokensOf("refusing")).toBeUndefined();
    } finally {
      await api("DELETE", "/api/mcp/servers/flaky").catch(() => undefined);
      await api("DELETE", "/api/mcp/servers/refusing").catch(() => undefined);
      await flaky.close();
      await refusing.close();
      await oauth.close();
      await ending.close();
    }
  });

  it("signs in as a pre-registered app where self-registration is off, keeping its secret write-only", async () => {
    const secret = "corp-app-secret-that-must-never-render";
    const oauth = await startFakeOAuth({ noRegistration: true, preRegistered: { "corp-app": secret } });
    const fake = await startFakeHttpMcp({ acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge });
    // the app returns to the port derived from this URL: make it a free one
    const url = await withFreeSignInPort(fake.url);
    const configFile = join(home, ".openmausbot", "config.json");
    try {
      const created = await api("POST", "/api/mcp/servers", { name: "corp", url, oauth: { clientId: "corp-app", clientSecret: secret, scopes: ["mcp", "offline_access"] } });
      expect(created.status).toBe(201);
      expect(created.body.servers).toEqual([{
        name: "corp", type: "http", url, headerKeys: [], enabled: false, apps: true, scope: "team",
        oauth: { clientId: "corp-app", scopes: ["mcp", "offline_access"], clientSecretConfigured: true, redirectUri: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp-oauth\/callback$/), redirectUriDefault: true },
      }]);

      expect((await api("POST", "/api/mcp/servers/corp/test")).body.auth).toBe("required");
      const started = await api("POST", "/api/mcp/servers/corp/sign-in");
      expect(started.status).toBe(200);
      expect(new URL(started.body.auth.authorizationUrl).searchParams.get("redirect_uri")).toBe(created.body.servers[0].oauth.redirectUri);
      await fetch(started.body.auth.authorizationUrl, { redirect: "follow" });
      let auth = started.body.auth;
      for (let i = 0; i < 50 && auth.phase === "waiting"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        auth = (await api("GET", `/api/mcp/servers/corp/sign-in/${auth.flowId}`)).body.auth;
      }
      expect(auth.phase).toBe("succeeded");
      expect(oauth.counts.register).toBe(0);
      const tested = await api("POST", "/api/mcp/servers/corp/test");
      expect(tested.body.ok).toBe(true);

      const kept = await api("PUT", "/api/mcp/servers/corp", { type: "http", url, headers: {}, oauth: { clientId: "corp-app", clientSecret: true, scopes: ["mcp", "offline_access"] } });
      expect(kept.status).toBe(200);
      expect(kept.body.servers[0]).toMatchObject({ auth: "signed-in", oauth: { clientSecretConfigured: true } });
      expect(JSON.parse(readFileSync(configFile, "utf8")).mcpServers.corp.oauth.clientSecret).toBe(secret);

      for (const response of [created, started, tested, kept]) expect(JSON.stringify(response.body)).not.toContain(secret);
      expect(readFileSync(join(home, ".openmausbot", "mcp-oauth.json"), "utf8")).not.toContain(secret);

      const other = await api("PUT", "/api/mcp/servers/corp", { type: "http", url, headers: {}, oauth: { clientId: "other-app", clientSecret: true } });
      expect(other.status).toBe(400);
      const moved = await api("PUT", "/api/mcp/servers/corp", { type: "http", url, headers: {}, oauth: { clientId: "other-app" } });
      expect(moved.body.servers[0].auth).toBeUndefined();
      expect(moved.body.servers[0].oauth.clientSecretConfigured).toBe(false);
      expect(readFileSync(configFile, "utf8")).not.toContain(secret);
    } finally {
      await api("DELETE", "/api/mcp/servers/corp").catch(() => undefined);
      await fake.close();
      await oauth.close();
    }
  });
});

