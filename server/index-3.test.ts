import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openSse } from "./testing/sse.ts";
import { fx, BASE, boatRouteCalls, deferredGate, managedBoatCreateBodies, managedBoatCreatedIds, managedBoatDeleteConfirmations, managedBoatNameForFixture, api, claudePrompts, reachForComputer, readJsonFileWhenReady, home, child, fakeClaudeDump, useIndexServer, drainSharedServer } from "./testing/index-fixture.ts";
useIndexServer();
// Part 3 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("rejects working-folder changes after a room has pinned its first turn", async () => {
    const attempted = await api("PATCH", "/api/groups/test-pinned-room", { cwd: home });
    expect(attempted.status).toBe(409);
    expect(attempted.body.error).toMatch(/fixed after its first turn/i);
    const state = await api("GET", "/api/bots");
    expect(state.body.groups.find((group: { id: string }) => group.id === "test-pinned-room")).not.toHaveProperty("cwd");
    expect((await api("DELETE", "/api/groups/test-pinned-room")).status).toBe(200);
  });

  it("renames rooms through a bounded non-empty name", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Old room", memberIds: [bot.id] })).body.group;
    try {
      const renamed = await api("PATCH", `/api/groups/${room.id}`, { name: "  Project Atlas  " });
      expect(renamed.status).toBe(200);
      expect(renamed.body.group.name).toBe("Project Atlas");

      for (const name of ["", "   ", 42, "x".repeat(101)]) {
        expect((await api("PATCH", `/api/groups/${room.id}`, { name })).status).toBe(400);
      }

      const state = (await api("GET", "/api/bots")).body;
      expect(state.groups.find((group: { id: string }) => group.id === room.id).name).toBe("Project Atlas");
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("describes the configured fleet, shadows included", async () => {
    const { status, body } = await api("GET", "/api/instances");
    expect(status).toBe(200);
    const ghost = body.instances.find((instance: { instanceId: string }) => instance.instanceId === "ghost");
    expect(ghost).toMatchObject({
      instanceId: "ghost",
      driverKind: "not-a-real-driver",
      displayName: "Ghost",
      snapshot: { state: "unavailable" },
    });
    expect(ghost.snapshot.reason).toContain("not-a-real-driver");
    expect(body.instances).toContainEqual(expect.objectContaining({
      instanceId: "claude",
      driverKind: "claudeAgent",
      displayName: "Fixture Claude",
    }));
  });

  it("searches transcripts and exports a conversation", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    // every new bot opens with a seeded greeting — a known searchable string
    const hits = await api("GET", "/api/search?q=what%20would%20you%20like");
    expect(hits.status).toBe(200);
    const hit = hits.body.hits.find((h: { botId?: string }) => h.botId === bot.id);
    expect(hit).toMatchObject({
      botId: bot.id,
      threadId: bot.threadId,
      name: bot.name,
      kind: "text",
      onActivePath: true,
    });
    expect(hit.snippet.toLowerCase()).toContain("what would you like");
    expect(hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength).toLowerCase()).toBe("what would you like");
    expect((await api("GET", "/api/search?q=")).body.hits).toEqual([]);
    const scoped = await api("GET", `/api/search?q=what%20would%20you%20like&threadId=${bot.threadId}`);
    expect(scoped.status).toBe(200);
    expect(scoped.body.hits.every((candidate: { threadId: string }) => candidate.threadId === bot.threadId)).toBe(true);
    expect((await api("GET", "/api/search?q=hello&threadId=missing-thread")).status).toBe(404);

    const markdown = await fetch(`${BASE}/api/threads/${bot.threadId}/export`);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toContain("text/markdown");
    expect(markdown.headers.get("content-disposition")).toContain("attachment");
    const text = await markdown.text();
    expect(text).toContain("What would you like");

    const asJson = await api("GET", `/api/threads/${bot.threadId}/export?format=json`);
    expect(asJson.status).toBe(200);
    expect(asJson.body.messages.length).toBeGreaterThan(0);
    expect(JSON.stringify(asJson.body)).not.toContain('"png"');
    expect((await api("GET", `/api/threads/${bot.threadId}/export?format=pdf`)).status).toBe(400);
    expect((await api("GET", "/api/threads/nope/export")).status).toBe(404);

    const pin = await api("PATCH", `/api/bots/${bot.id}`, { pinnedMessageId: "msg-abc_123" });
    expect(pin.status).toBe(200);
    expect(pin.body.bot).toMatchObject({ pinnedMessageId: "msg-abc_123" });
    const repin = await api("PATCH", `/api/bots/${bot.id}`, { pinnedMessageId: "msg-second" });
    expect(repin.body.bot).toMatchObject({ pinnedMessageId: "msg-second" });
    expect((await api("PATCH", `/api/bots/${bot.id}`, { pinnedMessageId: "not an id!" })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { pinnedMessageId: 42 })).status).toBe(400);
    const unpinned = await api("PATCH", `/api/bots/${bot.id}`, { pinnedMessageId: null });
    expect(unpinned.status).toBe(200);
    expect(unpinned.body.bot).not.toHaveProperty("pinnedMessageId");

    const room = (await api("POST", "/api/groups", { name: "Pins", memberIds: [bot.id] })).body.group;
    const roomPin = await api("PATCH", `/api/groups/${room.id}`, { pinnedMessageId: "msg-room_1" });
    expect(roomPin.status).toBe(200);
    expect(roomPin.body.group).toMatchObject({ pinnedMessageId: "msg-room_1" });
    const roomRepin = await api("PATCH", `/api/groups/${room.id}`, { pinnedMessageId: "msg-room_2" });
    expect(roomRepin.body.group).toMatchObject({ pinnedMessageId: "msg-room_2" });
    expect((await api("PATCH", `/api/groups/${room.id}`, { pinnedMessageId: "not an id!" })).status).toBe(400);
    expect((await api("PATCH", `/api/groups/${room.id}`, { pinnedMessageId: 42 })).status).toBe(400);
    const roomCleared = await api("PATCH", `/api/groups/${room.id}`, { pinnedMessageId: "" });
    expect(roomCleared.status).toBe(200);
    expect(roomCleared.body.group).not.toHaveProperty("pinnedMessageId");

    await api("DELETE", `/api/bots/${bot.id}`);
    const after = await api("GET", "/api/search?q=nice%20to%20meet");
    expect(after.body.hits.find((h: { botId?: string }) => h.botId === bot.id)).toBeUndefined();
  });

  it("stores a room reply as a flat reference and rejects foreign targets", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const foreign = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Reply room", memberIds: [bot.id] })).body.group;
    try {
      await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" });
      await api("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "mentions" } });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "First thought" })).status).toBe(202);
      let current = (await api("GET", "/api/bots?messages=20")).body.groups.find(
        (candidate: { id: string }) => candidate.id === room.id,
      );
      const original = current.messages.at(-1);
      expect((await api("POST", `/api/groups/${room.id}/messages`, {
        text: "Following up",
        replyToId: original.id,
      })).status).toBe(202);
      current = (await api("GET", "/api/bots?messages=20")).body.groups.find(
        (candidate: { id: string }) => candidate.id === room.id,
      );
      expect(current.messages.at(-1)).toMatchObject({ text: "Following up", replyToId: original.id });
      expect((await api("POST", `/api/groups/${room.id}/messages`, {
        text: "Wrong conversation",
        replyToId: foreign.messages[0].id,
      })).status).toBe(404);
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("DELETE", `/api/bots/${foreign.id}`);
    }
  });

  it("retains a bot PATCH from an older computer that sets a peers list or peer approval", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const patched = await api("PATCH", `/api/bots/${bot.id}`, { name: "From an older computer", peers: ["nobody"], approvePeerComms: true });
      expect(patched.status).toBe(200);
      expect(patched.body.bot).toMatchObject({ name: "From an older computer", peers: ["nobody"], approvePeerComms: true });
      const listed = (await api("GET", "/api/bots?messages=0")).body.bots.find((item: { id: string }) => item.id === bot.id);
      expect(listed).toMatchObject({ peers: ["nobody"], approvePeerComms: true });
    } finally { await api("DELETE", `/api/bots/${bot.id}`); }
  });

  it("creates, patches, and deletes a bot", async () => {
    const created = await api("POST", "/api/bots");
    expect(created.status).toBe(201);
    const bot = created.body.bot;

    const patched = await api("PATCH", `/api/bots/${bot.id}`, { name: "Renamed", pinned: true });
    expect(patched.status).toBe(200);
    expect(patched.body.bot).toMatchObject({ name: "Renamed", pinned: true });

    const missing = await api("PATCH", "/api/bots/does-not-exist", { name: "x" });
    expect(missing.status).toBe(404);

    expect((await api("PATCH", `/api/bots/${bot.id}`, { name: "N".repeat(101) })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { name: "   " })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { title: "T".repeat(201) })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { description: "D".repeat(4001) })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { description: 7 })).status).toBe(400);

    expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: "yes" })).status).toBe(400);
    const gated = await api("PATCH", `/api/bots/${bot.id}`, { composio: false });
    expect(gated.status).toBe(200);

    const granted = await api("PATCH", `/api/bots/${bot.id}`, {
      connectorTools: { gmail: { tools: ["GMAIL_SEND_EMAIL", "GMAIL_SEND_EMAIL"] }, github: { tools: "*" } },
    });
    expect(granted.status).toBe(200);
    expect(granted.body.bot.connectorTools).toEqual({ gmail: { tools: ["GMAIL_SEND_EMAIL"] }, github: { tools: "*" } });
    expect((await api("PATCH", `/api/bots/${bot.id}`, { connectorTools: { gmail: { tools: [] } } })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { connectorTools: { Gmail: { tools: "*" } } })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { connectorTools: { gmail: { tools: "*", accountId: "x" } } })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { connectorTools: "gmail" })).status).toBe(400);
    const grantsCleared = await api("PATCH", `/api/bots/${bot.id}`, { connectorTools: null });
    expect(grantsCleared.status).toBe(200);
    expect(grantsCleared.body.bot.connectorTools).toBeUndefined();

    const sectioned = await api("PATCH", `/api/bots/${bot.id}`, { section: "  Research  " });
    expect(sectioned.status).toBe(200);
    expect(sectioned.body.bot).toMatchObject({ section: "Research" });
    expect((await api("PATCH", `/api/bots/${bot.id}`, { section: 7 })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "S".repeat(61) })).status).toBe(400);
    const cleared = await api("PATCH", `/api/bots/${bot.id}`, { section: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.bot).not.toHaveProperty("section");
    const clearedEmpty = await api("PATCH", `/api/bots/${bot.id}`, { section: "   " });
    expect(clearedEmpty.status).toBe(200);
    expect(clearedEmpty.body.bot).not.toHaveProperty("section");

    const createdInContext = await api("POST", "/api/groups", {
      name: "Filed",
      memberIds: [bot.id, bot.id],
      section: "  Work  ",
    });
    expect(createdInContext.status).toBe(201);
    expect(createdInContext.body.group).toMatchObject({ section: "Work", memberIds: [bot.id] });
    expect((await api("POST", "/api/groups", { name: 7, memberIds: [bot.id] })).status).toBe(400);
    expect((await api("POST", "/api/groups", { name: "N".repeat(101), memberIds: [bot.id] })).status).toBe(400);
    expect((await api("POST", "/api/groups", { name: "Bad context", memberIds: [bot.id], section: 7 })).status).toBe(400);
    expect((await api("POST", "/api/groups", { name: "Long context", memberIds: [bot.id], section: "S".repeat(61) })).status).toBe(400);
    const sectionRoom = createdInContext.body.group;
    const roomSectioned = await api("PATCH", `/api/groups/${sectionRoom.id}`, { section: "  Clients  " });
    expect(roomSectioned.status).toBe(200);
    expect(roomSectioned.body.group).toMatchObject({ section: "Clients" });
    expect((await api("PATCH", `/api/groups/${sectionRoom.id}`, { section: 7 })).status).toBe(400);
    expect((await api("PATCH", `/api/groups/${sectionRoom.id}`, { section: "S".repeat(61) })).status).toBe(400);
    const roomSectionCleared = await api("PATCH", `/api/groups/${sectionRoom.id}`, { section: null });
    expect(roomSectionCleared.status).toBe(200);
    expect(roomSectionCleared.body.group).not.toHaveProperty("section");
    const roomSectionEmpty = await api("PATCH", `/api/groups/${sectionRoom.id}`, { section: "   " });
    expect(roomSectionEmpty.status).toBe(200);
    expect(roomSectionEmpty.body.group).not.toHaveProperty("section");
    expect((await api("DELETE", `/api/groups/${sectionRoom.id}`)).status).toBe(200);
    expect(gated.body.bot.composio).toBe(false);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: true })).body.bot.composio).toBe(true);

    const deleted = await api("DELETE", `/api/bots/${bot.id}`);
    expect(deleted.status).toBe(200);
    const after = await api("GET", "/api/bots");
    expect(after.body.bots.find((b: { id: string }) => b.id === bot.id)).toBeUndefined();
  });

  it("broadcasts browser install start, Chrome failure, and a clean retry with the binary present", async () => {
    const failureMarker = join(home, "browser-clear-fails");
    const stream = await openSse(`${BASE}/api/events`);
    try {
      writeFileSync(failureMarker, "fail");
      for (const headers of [{ "content-type": "application/x-www-form-urlencoded" }, { "content-type": "text/plain" }, { "content-type": "application/jsonp" }, undefined]) {
        const refused = await fetch(`${BASE}/api/browser-engine/install`, { method: "POST", headers, body: headers ? "x=1" : undefined });
        expect(refused.status).toBe(415);
      }
      expect(stream.frames.some((frame) => frame.kind === "config" && frame.browserEngine?.installing === true)).toBe(false);
      expect((await api("POST", "/api/browser-engine/install", {})).status).toBe(202);
      const start = await stream.until((frame) => frame.kind === "config" && frame.browserEngine?.installing === true);
      expect(start.browserEngine).toMatchObject({ kind: "engine", installing: true });
      expect(start.browserEngine).not.toHaveProperty("installError");
      const failed = await stream.until((frame) => frame.kind === "config" && frame.browserEngine?.installError);
      expect(failed.browserEngine).toMatchObject({ kind: "engine", installError: expect.stringMatching(/install exited 1/) });
      expect(failed.browserEngine.installing).not.toBe(true);
      rmSync(failureMarker);
      stream.frames.splice(0);
      expect((await api("POST", "/api/browser-engine/install", {})).status).toBe(202);
      const retry = await stream.until((frame) => frame.kind === "config" && frame.browserEngine?.installing === true);
      expect(retry.browserEngine).not.toHaveProperty("installError");
      await stream.until((frame) => frame.kind === "config" && frame.browserEngine?.kind === "engine" && !frame.browserEngine.installing && !frame.browserEngine.installError);
    } finally {
      rmSync(failureMarker, { force: true });
      stream.close();
    }
  });

  it.each([
    ["bot", "key-write"], ["bot", "engine-exit"],
    ["profile", "key-write"], ["profile", "key-write-retryable"], ["profile", "engine-exit"],
  ])("keeps failed browser %s cleanup pending without crashing (%s)", async (target, failure) => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const id = target === "bot" ? bot.id : `cleanup-${failure}`;
    if (target === "profile") {
      expect((await api("PATCH", "/api/config", { browserProfiles: [{ id, name: "Cleanup fixture" }] })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { browserProfile: id })).status).toBe(200);
    }
    const key = join(home, ".openmausbot", "browser-engine-key");
    const backup = `${key}.fixture-backup`;
    const failureMarker = join(home, "browser-clear-fails");
    const keyFaultOnce = join(home, "browser-key-write-fails-once");
    const keyFaultObserved = `${keyFaultOnce}.observed`;
    const retryableRename = join(home, "browser-key-rename-retryable");
    const keyWrite = failure.startsWith("key-write");
    const hadKey = existsSync(key);
    if (keyWrite) {
      if (hadKey) renameSync(key, backup);
      mkdirSync(key);
      writeFileSync(keyFaultOnce, "");
      if (failure === "key-write-retryable") writeFileSync(retryableRename, "");
    } else {
      writeFileSync(failureMarker, "fail");
    }
    const journal = () => JSON.parse(readFileSync(join(home, ".openmausbot", "browser-cleanups.json"), "utf8")) as Array<{ id: string; phase: string }>;
    try {
      const deleted = target === "bot"
        ? await api("DELETE", `/api/bots/${bot.id}`)
        : await api("PATCH", "/api/config", { browserProfiles: [] });
      expect(deleted.status).toBe(503);
      expect(deleted.body.error).toMatch(/could not confirm.*browser data was erased/i);
      if (failure === "key-write-retryable") expect(readFileSync(`${retryableRename}.attempts`, "utf8")).toHaveLength(6);
      const pendingAtFailure = keyWrite
        ? JSON.parse(readFileSync(keyFaultObserved, "utf8")) as Array<{ id: string; phase: string }>
        : journal();
      expect(pendingAtFailure).toContainEqual(expect.objectContaining({ id, phase: "committed" }));
      expect((await api("GET", "/api/health")).status).toBe(200);
      expect(child.exitCode).toBeNull();
    } finally {
      if (keyWrite) {
        if (!existsSync(keyFaultObserved)) {
          rmSync(key, { recursive: true });
          if (hadKey) renameSync(backup, key);
        }
        rmSync(keyFaultOnce, { force: true });
        rmSync(keyFaultObserved, { force: true });
        rmSync(retryableRename, { force: true });
        rmSync(`${retryableRename}.attempts`, { force: true });
      } else {
        rmSync(failureMarker);
      }
    }
    await expect.poll(() => journal().some((request) => request.id === id), { timeout: 8_000 }).toBe(false);
    if (target === "profile") expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
  });

  it("clears an explicit computer to Auto and refuses passive Auto Boat provisioning", async () => {
    let botId: string | undefined;
    try {
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud" })).body.bot.computer).toBe("cloud");

      const auto = await api("PATCH", `/api/bots/${bot.id}`, { computer: null });
      expect(auto.status).toBe(200);
      expect(auto.body.bot).not.toHaveProperty("computer");
      const malformed = await api("PATCH", `/api/bots/${bot.id}`, { computer: ["cloud"] });
      expect(malformed.status).toBe(400);
      expect(malformed.body.error).toMatch(/computer must be null/);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).not.toHaveProperty("computer");

      boatRouteCalls.length = 0;
      const passiveStatus = await api("GET", `/api/bots/${bot.id}/computer`);
      expect(passiveStatus).toMatchObject({ status: 200, body: { backend: "box", configured: true } });
      expect(boatRouteCalls).toEqual([{ method: "GET", path: "/sandboxes?limit=200&namePrefix=ogb-" }]);

      const before = [...boatRouteCalls];
      for (const action of ["provision", "join", "sleep", "exec", "screenshot", "remove"]) {
        const blocked = await api("POST", `/api/bots/${bot.id}/computer/${action}`, {});
        expect(blocked.status, action).toBe(409);
        expect(blocked.body.error, action).toMatch(/Choose Cloud/);
      }
      expect(boatRouteCalls).toEqual(before);

      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud" })).status).toBe(200);
      const provisioned = await api("POST", `/api/bots/${bot.id}/computer/provision`, {});
      expect(provisioned.status).toBe(500);
      expect(provisioned.body.error).toMatch(/fixture refused create/);
      expect(boatRouteCalls).toContainEqual({ method: "POST", path: "/sandboxes" });
    } finally {
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      await api("PUT", "/api/config", { box: { token: "" } });
      boatRouteCalls.length = 0;
    }
  });

  it("refuses a room Works-on Local VM turn for an engine without computer tools", async () => {
    let roomId: string | undefined;
    let botId: string | undefined;
    try {
      const member = (await api("POST", "/api/bots", {
        name: "Room VM refusal",
        modelSelection: { instanceId: "plainApi", model: "fixture-plain-model" },
      })).body.bot;
      botId = member.id;
      expect((await api("PATCH", `/api/bots/${member.id}`, { computer: "vm" })).status).toBe(200);
      const room = (await api("POST", "/api/groups", {
        name: "Plain model VM refusal",
        memberIds: [member.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } },
      })).body.group;
      roomId = room.id;
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "work in the virtual machine" })).status).toBe(202);
      await expect.poll(async () => JSON.stringify((await api("GET", `/api/threads/${room.threadId}/messages`)).body),
        { timeout: 5_000 }).toMatch(/fixture-plain-model can't use a private desktop\. Choose a model that can, such as Claude or ChatGPT\. Choose another model in Room VM refusal's settings\./);
      expect(JSON.stringify((await api("GET", `/api/threads/${room.threadId}/messages`)).body)).not.toContain("Works on to Auto");
    } finally {
      if (roomId) await api("POST", `/api/groups/${roomId}/interrupt`, {}).catch(() => undefined);
      if (roomId) await api("DELETE", `/api/groups/${roomId}`).catch(() => undefined);
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
    }
  });

  it("creates team computers only with consent, retains failed creates, and assigns safely", async () => {
    const requestId = randomUUID();
    const section = `Computer fixture ${requestId.slice(0, 8)}`;
    let botId = "";
    let pendingCreate: Promise<{ status: number; body: any }> | undefined;
    const record = async () => (await api("GET", "/api/team-computers")).body.computers.find(
      (computer: { id: string }) => computer.id === requestId,
    );
    try {
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots", { name: "Computer fixture bot", section,
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off" })).status).toBe(200);
      boatRouteCalls.length = 0;
      expect((await api("GET", "/api/team-computers")).body.configured).toBe(true);
      expect(boatRouteCalls.every(call => call.method === "GET")).toBe(true);
      for (const body of [
        { requestId, name: "Build machine" },
        { requestId, name: "Build machine", acknowledgeCost: false },
        { requestId, name: "Build machine", acknowledgeCost: true, section },
      ]) expect((await api("POST", "/api/team-computers", body)).status).toBe(400);
      expect(await record()).toBeUndefined();
      expect(boatRouteCalls.every(call => call.method === "GET")).toBe(true);

      const denied = await fetch(`${BASE}/api/team-computers`, {
        method: "POST", headers: { "content-type": "application/json", origin: "https://untrusted.invalid" },
        body: JSON.stringify({ requestId, name: "Build machine", acknowledgeCost: true }),
      });
      expect(denied.status).toBe(403);
      expect(await record()).toBeUndefined();
      expect(boatRouteCalls.every(call => call.method === "GET")).toBe(true);

      fx.managedBoatCreateMode = "refuse";
      fx.managedBoatCreateId = "bx_pqrstuvw";
      fx.managedBoatCreateName = "";
      managedBoatCreateBodies.length = 0;
      const failed = await api("POST", "/api/team-computers", { requestId, name: "Build machine", acknowledgeCost: true });
      expect(failed.status).toBe(500);
      expect(failed.body.error).toMatch(/fixture refused create/);
      expect(await record()).toMatchObject({ id: requestId, name: "Build machine", section: null, problem: expect.stringMatching(/fixture refused create/) });
      expect(managedBoatCreateBodies).toHaveLength(1);
      expect(managedBoatCreateBodies[0]).toMatchObject({ noEnv: true });
      const persisted = JSON.parse(readFileSync(join(home, ".openmausbot", "team-computers.json"), "utf8"));
      expect(persisted.computers).toContainEqual(expect.objectContaining({ id: requestId, name: "Build machine", section: null }));
      expect((await api("POST", "/api/team-computers", { requestId, name: "Different machine", acknowledgeCost: true })).status).toBe(409);
      expect((await api("POST", `/api/team-computers/${requestId}/provision`, {})).status).toBe(400);
      expect(managedBoatCreateBodies).toHaveLength(1);

      fx.managedBoatCreateMode = "success";
      fx.managedBoatCreateGate = deferredGate();
      pendingCreate = api("POST", `/api/team-computers/${requestId}/provision`, { acknowledgeCost: true });
      await Promise.race([fx.managedBoatCreateGate.entered, pendingCreate.then(({ status }) => {
        throw new Error(`team computer retry returned ${status} before reaching the provider create gate`);
      })]);
      expect(await record()).toMatchObject({ id: requestId, name: "Build machine", section: null });
      expect((await api("POST", `/api/team-computers/${requestId}/provision`, { acknowledgeCost: true })).status).toBe(409);
      fx.managedBoatCreateGate.release();
      expect((await pendingCreate).status).toBe(200);
      fx.managedBoatCreateGate = null;
      pendingCreate = undefined;
      expect(await record()).toMatchObject({ id: requestId, name: "Build machine", section: null, state: "idle" });
      expect((await record()).problem).toBeUndefined();
      expect(fx.managedBoatRows.find(row => row.id === fx.managedBoatCreateId)?.name).toBe(managedBoatNameForFixture(`computer_${requestId}`));
      const creates = managedBoatCreateBodies.length;
      expect([200, 201]).toContain((await api("POST", "/api/team-computers", { requestId, name: "Build machine", acknowledgeCost: true })).status);
      expect(managedBoatCreateBodies).toHaveLength(creates);

      expect((await api("PATCH", `/api/team-computers/${requestId}`, { section })).status).toBe(400);
      expect((await api("PATCH", `/api/team-computers/${requestId}`, { section: "No such fixture team", acknowledgeSharedAccess: true })).status).toBe(404);
      expect((await record()).section).toBeNull();
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hold assignment until this turn stops" })).status).toBe(202);
      await readJsonFileWhenReady(fakeClaudeDump);
      boatRouteCalls.length = 0;
      expect((await api("PATCH", `/api/team-computers/${requestId}`, { section, acknowledgeSharedAccess: true })).status).toBe(409);
      expect((await record()).section).toBeNull();
      expect(boatRouteCalls.every(call => call.method === "GET")).toBe(true);
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, {})).status).toBe(200);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: { id: string }) => entry.id === bot.id)?.busy,
        { timeout: 5_000 }).toBe(false);
      expect((await api("PATCH", `/api/team-computers/${requestId}`, { section, acknowledgeSharedAccess: true })).status).toBe(200);
      expect(await record()).toMatchObject({ id: requestId, section, state: "idle" });
      expect((await api("GET", "/api/bots?messages=0")).body.bots.find((entry: { id: string }) => entry.id === bot.id)).toMatchObject({ computer: "off", section });
      const saved = JSON.parse(readFileSync(join(home, ".openmausbot", "team-computers.json"), "utf8"));
      expect(saved.computers).toContainEqual(expect.objectContaining({ id: requestId, section }));
      expect((await api("POST", `/api/team-computers/${requestId}/join`, {})).status).toBe(409);
      expect((await api("POST", `/api/team-computers/${requestId}/control`, { action: "take" })).status).toBe(200);
      expect((await api("POST", `/api/team-computers/${requestId}/join`, {})).body.joinUrl).toBe(`https://desktop.invalid/${fx.managedBoatCreateId}`);
      expect((await api("POST", `/api/team-computers/${requestId}/control`, { action: "release" })).status).toBe(200);
      expect((await api("POST", `/api/team-computers/${requestId}/sleep`, {})).status).toBe(200);
      expect((await record()).state).toBe("archived");

      const sharedBoatId = fx.managedBoatCreateId;
      expect((await api("DELETE", `/api/bots/${bot.id}`))).toMatchObject({ status: 200, body: { ok: true } });
      botId = "";
      expect(managedBoatDeleteConfirmations.some(({ boxId }) => boxId === sharedBoatId)).toBe(false);
      expect(fx.managedBoatRows).toContainEqual(expect.objectContaining({ id: sharedBoatId, state: "archived" }));
      expect(await record()).toMatchObject({ id: requestId, section, state: "archived" });
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).toBe(false);
    } finally {
      fx.managedBoatCreateGate?.release();
      await pendingCreate?.catch(() => undefined);
      fx.managedBoatCreateGate = null;
      if (botId) await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
      await api("POST", `/api/team-computers/${requestId}/control`, { action: "release" }).catch(() => undefined);
      await api("PATCH", `/api/team-computers/${requestId}`, { section: null, acknowledgeSharedAccess: true }).catch(() => undefined);
      fx.managedBoatRows = [];
      managedBoatCreatedIds.clear();
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
      fx.managedBoatCreateMode = "refuse";
      fx.managedBoatCreateId = "bx_cdefghjk";
      fx.managedBoatCreateName = "";
      managedBoatCreateBodies.length = 0;
      boatRouteCalls.length = 0;
      rmSync(fakeClaudeDump, { force: true });
    }
  }, 30_000);

  it("shares one team computer across direct and room turns without overriding explicit destinations", async () => {
    const requestId = randomUUID();
    const section = `Shared machine ${requestId.slice(0, 8)}`;
    const botIds: string[] = [];
    let roomId = "";
    const idle = async (botId: string) => {
      try {
        await expect.poll(async () =>
          (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: { id: string }) => bot.id === botId)?.busy,
        { timeout: 10_000 }).toBe(false);
      } catch (error) {
        const bot = (await api("GET", "/api/bots?messages=6")).body.bots.find((candidate: { id: string }) => candidate.id === botId);
        throw new Error(`${(error as Error).message}\nbox calls: ${JSON.stringify(boatRouteCalls.slice(-6))}\nthread: ${JSON.stringify(bot?.messages ?? null).slice(0, 1500)}`);
      }
    };
    type ComputerDump = { mcpConfig: { mcpServers: { computer?: { args?: string[] } } } };
    const promptsOnBoat = () => boatRouteCalls.filter(call => call.method === "POST" && call.path === `/sandboxes/${fx.managedBoatCreateId}/prompt`).length;
    let promptBaseline = 0;
    const promptedOnTeamComputer = async (count: number, botId: string) => {
      try {
        await expect.poll(() => claudePrompts().length - promptBaseline, { timeout: 5_000 }).toBe(count);
        expect(promptsOnBoat()).toBe(0);
      } catch (error) {
        const bot = (await api("GET", "/api/bots?messages=5")).body.bots.find((candidate: { id: string }) => candidate.id === botId);
        const kinds = (await api("GET", "/api/instances")).body.instances
          .map((i: { instanceId: string; driverKind: string; snapshot: { state: string } }) => `${i.instanceId}:${i.driverKind}:${i.snapshot.state}`);
        throw new Error(`${(error as Error).message}\nbox calls: ${JSON.stringify(boatRouteCalls.slice(-8))}\nthread: ${JSON.stringify(bot?.messages ?? null)}\ninstances: ${kinds.join(" ")}\nclaude dump: ${existsSync(fakeClaudeDump)}`);
      }
    };
    try {
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      for (const name of ["Direct shared", "Room shared", "Explicit off"]) {
        const bot = (await api("POST", "/api/bots", { name, section,
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot;
        botIds.push(bot.id);
      }
      expect((await api("PATCH", `/api/bots/${botIds[2]}`, { computer: "off" })).status).toBe(200);
      fx.managedBoatCreateMode = "success";
      fx.managedBoatCreateId = "bx_qrstuvwx";
      fx.managedBoatCreateName = "";
      expect((await api("POST", "/api/team-computers", { requestId, name: "Shared desktop", acknowledgeCost: true })).status).toBe(201);
      expect((await api("PATCH", `/api/team-computers/${requestId}`, { section, acknowledgeSharedAccess: true })).status).toBe(200);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.find((bot: { id: string }) => bot.id === botIds[0])).not.toHaveProperty("computer");
      expect((await api("GET", "/api/bots?messages=0")).body.bots.find((bot: { id: string }) => bot.id === botIds[2]).computer).toBe("off");
      const room = (await api("POST", "/api/groups", { name: "Shared computer room", memberIds: [botIds[1]], section,
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: botIds[1] } } })).body.group;
      roomId = room.id;
      const createCount = boatRouteCalls.filter(call => call.method === "POST" && call.path === "/sandboxes").length;

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${botIds[2]}/messages`, { text: "explicitly no desktop" })).status).toBe(202);
      expect((await readJsonFileWhenReady<ComputerDump>(fakeClaudeDump)).mcpConfig.mcpServers.computer).toBeUndefined();
      expect((await api("POST", `/api/bots/${botIds[2]}/interrupt`, {})).status).toBe(200);
      await idle(botIds[2]);
      promptBaseline = claudePrompts().length;

      expect((await api("POST", `/api/bots/${botIds[0]}/computer/control`, { action: "take" })).status).toBe(200);
      expect((await api("GET", `/api/bots/${botIds[1]}/computer/control`)).body.held).toBe(true);
      expect((await api("POST", `/api/team-computers/${requestId}/sleep`, {})).status).toBe(409);
      expect((await api("PATCH", `/api/team-computers/${requestId}`, { section: null, acknowledgeSharedAccess: true })).status).toBe(409);
      expect((await api("POST", `/api/bots/${botIds[0]}/computer/control`, { action: "release" })).status).toBe(200);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${botIds[0]}/messages`, { text: "hold the shared desktop" })).status).toBe(202);
      await promptedOnTeamComputer(1, botIds[0]);
      expect((await readJsonFileWhenReady<ComputerDump>(fakeClaudeDump)).mcpConfig.mcpServers.computer?.args)
        .toEqual([expect.stringMatching(/harness-mcp-proxy\.(?:ts|js)$/), "computer"]);
      await reachForComputer();
      const firstThread = (await api("GET", "/api/bots?messages=0")).body.bots.find((b: { id: string }) => b.id === botIds[0]).threadId;
      const sibling = (await api("POST", `/api/bots/${botIds[0]}/tasks`, { title: "Waiting sibling" })).body.task;
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${botIds[0]}/messages`, { text: "wait then cancel", threadId: sibling.threadId })).status).toBe(202);
      void reachForComputer();
      await expect.poll(async () => JSON.stringify((await api("GET", `/api/threads/${sibling.threadId}/messages`)).body),
        { timeout: 5_000 }).toMatch(/Waiting for its turn on this computer/);
      expect((await api("POST", `/api/bots/${botIds[0]}/interrupt`, { threadId: sibling.threadId })).status).toBe(200);
      await expect.poll(async () => JSON.stringify((await api("GET", `/api/threads/${sibling.threadId}/messages`)).body),
        { timeout: 5_000 }).toMatch(/Stopped waiting for the computer after /);
      const siblingMessages: Array<{ tool?: { name?: string; ok?: boolean } }> =
        (await api("GET", `/api/threads/${sibling.threadId}/messages`)).body.messages;
      expect(siblingMessages.some((message) => (message.tool?.name ?? "").startsWith("Waiting for its turn on this computer"))).toBe(true);
      const stoppedChip = siblingMessages.find((message) => (message.tool?.name ?? "").startsWith("Stopped waiting for the computer after "));
      expect(stoppedChip?.tool?.ok).toBe(true);
      let siblingEvents: any[] = [];
      await expect.poll(async () => {
        siblingEvents = ((await api("GET", `/api/threads/${sibling.threadId}/events`)).body.entries as Array<{ kind: string; data: any }>)
          .filter((entry) => entry.kind === "runtime").map((entry) => entry.data);
        return siblingEvents.some((event) => event.type === "turn.wait_ended");
      }, { timeout: 5_000, interval: 100 }).toBe(true);
      expect(siblingEvents.find((event) => event.type === "turn.wait_started")).toMatchObject({
        holder: { name: "Direct shared" },
        resource: expect.stringMatching(/^computer:/),
      });
      expect(siblingEvents.find((event) => event.type === "turn.wait_ended")).toMatchObject({
        holder: { name: "Direct shared" },
        outcome: "stopped",
      });
      expect(siblingEvents.find((event) => event.type === "turn.wait_ended").waitedMs).toBeGreaterThanOrEqual(0);
      expect(claudePrompts().length - promptBaseline, "the sibling ran from the start").toBe(2);
      expect((await api("POST", `/api/bots/${botIds[0]}/tasks/${firstThread}`, {})).status).toBe(200);
      for (const action of ["sleep", "provision"]) {
        expect((await api("POST", `/api/team-computers/${requestId}/${action}`, { acknowledgeCost: true })).status).toBe(409);
      }
      expect((await api("PATCH", `/api/team-computers/${requestId}`, { section: null, acknowledgeSharedAccess: true })).status).toBe(409);
      expect((await api("PATCH", `/api/bots/${botIds[0]}`, { computer: "off" })).status).toBe(409);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${roomId}/messages`, { text: "use the occupied shared desktop" })).status).toBe(202);
      void reachForComputer();
      await expect.poll(async () => JSON.stringify((await api("GET", "/api/bots?messages=30")).body.groups.find(
        (group: { id: string }) => group.id === roomId,
      )), { timeout: 5_000 }).toMatch(/Waiting for its turn on this computer/);
      expect(claudePrompts().length - promptBaseline, "the room's speaker ran from the start too").toBe(3);
      expect((await api("POST", `/api/bots/${botIds[0]}/interrupt`, {})).status).toBe(200);
      await idle(botIds[0]);

      await expect.poll(async () => JSON.stringify((await api("GET", "/api/bots?messages=30")).body.groups.find(
        (group: { id: string }) => group.id === roomId,
      )), { timeout: 5_000 }).toMatch(/Computer free — continuing after waiting /);
      const roomMessages: Array<{ tool?: { name?: string } }> = (await api("GET", "/api/bots?messages=30")).body.groups.find(
        (group: { id: string }) => group.id === roomId,
      ).messages;
      expect(roomMessages.some((message) => (message.tool?.name ?? "").startsWith("Waiting for its turn on this computer"))).toBe(true);
      let roomEvents: any[] = [];
      await expect.poll(async () => {
        roomEvents = ((await api("GET", `/api/threads/${room.threadId}/events`)).body.entries as Array<{ kind: string; data: any }>)
          .filter((entry) => entry.kind === "runtime").map((entry) => entry.data);
        return roomEvents.some((event) => event.type === "turn.wait_ended");
      }, { timeout: 5_000, interval: 100 }).toBe(true);
      expect(roomEvents.find((event) => event.type === "turn.wait_started")).toMatchObject({
        resource: expect.stringMatching(/^computer:/),
      });
      expect(roomEvents.find((event) => event.type === "turn.wait_ended")).toMatchObject({
        outcome: "acquired",
      });
      expect(promptsOnBoat()).toBe(0);
      expect((await api("POST", `/api/team-computers/${requestId}/sleep`, {})).status).toBe(409);
      expect((await api("POST", `/api/groups/${roomId}/interrupt`, {})).status).toBe(200);
      await idle(botIds[1]);

      fx.managedBoatRows = [];
      managedBoatCreatedIds.clear();
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${botIds[0]}/messages`, { text: "do not create a replacement" })).status).toBe(202);
      void reachForComputer();
      await expect.poll(async () => JSON.stringify((await api("GET", "/api/bots?messages=30")).body.bots.find(
        (bot: { id: string }) => bot.id === botIds[0],
      )), { timeout: 5_000 }).toMatch(/team's cloud computer is missing/);
      await idle(botIds[0]);
      expect(boatRouteCalls.filter(call => call.method === "POST" && call.path === "/sandboxes")).toHaveLength(createCount);
    } finally {
      if (roomId) await api("POST", `/api/groups/${roomId}/interrupt`, {}).catch(() => undefined);
      for (const botId of botIds) await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
      await api("POST", `/api/team-computers/${requestId}/control`, { action: "release" }).catch(() => undefined);
      await api("PATCH", `/api/team-computers/${requestId}`, { section: null, acknowledgeSharedAccess: true }).catch(() => undefined);
      fx.managedBoatRows = [];
      managedBoatCreatedIds.clear();
      if (roomId) await api("DELETE", `/api/groups/${roomId}`).catch(() => undefined);
      for (const botId of botIds) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
      fx.managedBoatCreateMode = "refuse";
      fx.managedBoatCreateId = "bx_cdefghjk";
      fx.managedBoatCreateName = "";
      boatRouteCalls.length = 0;
      rmSync(fakeClaudeDump, { force: true });
    }
  }, 30_000);

  it("queues computer waiters in arrival order and estimates the wait only from history", async () => {
    const requestId = randomUUID();
    const section = `Queue machine ${requestId.slice(0, 8)}`;
    let botId = "";
    let holderThread = "";
    const waiterThreads: string[] = [];
    try {
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      // Four live threads on one bot: on a small machine's default of 3 the fourth would park in the send queue instead.
      expect((await api("PUT", "/api/config", { threads: { maxConcurrentPerBot: 6 } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots", { name: "Queue probe", section,
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot;
      botId = bot.id;
      // Each task message moves the active-thread pointer, so Stop must name the holder's thread.
      holderThread = bot.threadId;
      fx.managedBoatCreateMode = "success";
      fx.managedBoatCreateId = "bx_queuedsk";
      fx.managedBoatCreateName = "";
      expect((await api("POST", "/api/team-computers", { requestId, name: "Queue desktop", acknowledgeCost: true })).status).toBe(201);
      expect((await api("PATCH", `/api/team-computers/${requestId}`, { section, acknowledgeSharedAccess: true })).status).toBe(200);
      const queueBaseline = claudePrompts().length;
      const promptsOnBox = () => claudePrompts().length - queueBaseline;
      const threadMessages = async (threadId: string) =>
        ((await api("GET", `/api/threads/${threadId}/messages`)).body.messages as Array<{ tool?: { name?: string } }>);
      const threadEvents = async (threadId: string) =>
        (((await api("GET", `/api/threads/${threadId}/events`)).body.entries as Array<{ kind: string; data: any }>)
          .filter(entry => entry.kind === "runtime").map(entry => entry.data));

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${botId}/messages`, { text: "hold the queue desktop" })).status).toBe(202);
      await expect.poll(promptsOnBox, { timeout: 5_000 }).toBe(1);
      await reachForComputer();

      for (const [index, title] of ["First waiter", "Second waiter", "Third waiter"].entries()) {
        const task = (await api("POST", `/api/bots/${botId}/tasks`, { title })).body.task;
        waiterThreads.push(task.threadId);
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${botId}/messages`, { text: `arrival ${index + 1} of the queue`, threadId: task.threadId })).status).toBe(202);
        void reachForComputer();
        await expect.poll(async () => JSON.stringify(await threadMessages(task.threadId)), { timeout: 5_000 })
          .toMatch(new RegExp(`${index + 1}(st|nd|rd) in queue`));
        expect((await threadMessages(task.threadId)).some(message => (message.tool?.name ?? "").includes("recent waits here"))).toBe(false);
        await expect.poll(async () => (await threadEvents(task.threadId)).find(event => event.type === "turn.wait_started"), { timeout: 5_000 })
          .toMatchObject({ position: index + 1 });
      }

      expect(promptsOnBox(), "every waiter ran from the start").toBe(4);
      expect((await api("POST", `/api/bots/${botId}/interrupt`, { threadId: holderThread })).status).toBe(200);
      await expect.poll(async () => JSON.stringify(await threadMessages(waiterThreads[0]!)), { timeout: 5_000 })
        .toMatch(/Computer free — continuing after waiting /);
      expect(JSON.stringify(await threadMessages(waiterThreads[1]!))).not.toMatch(/Computer free/);

      const fourth = (await api("POST", `/api/bots/${botId}/tasks`, { title: "Fourth waiter" })).body.task;
      waiterThreads.push(fourth.threadId);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${botId}/messages`, { text: "arrival 4 wants an estimate", threadId: fourth.threadId })).status).toBe(202);
      void reachForComputer();
      await expect.poll(async () => JSON.stringify(await threadMessages(fourth.threadId)), { timeout: 5_000 }).toMatch(/3rd in queue/);
      await expect.poll(async () => JSON.stringify(await threadMessages(fourth.threadId)), { timeout: 5_000 }).toMatch(/recent waits here have taken /);
      for (const threadId of waiterThreads.slice(0, 3)) {
        const chips = (await threadMessages(threadId)).map(message => message.tool?.name ?? "");
        expect(chips.some(name => name.includes("recent waits here"))).toBe(false);
      }

      expect((await api("POST", `/api/bots/${botId}/interrupt`, { threadId: waiterThreads[0] })).status).toBe(200);
      await expect.poll(async () => JSON.stringify(await threadMessages(waiterThreads[1]!)), { timeout: 10_000 })
        .toMatch(/Computer free — continuing after waiting /);
    } finally {
      if (holderThread) await api("POST", `/api/bots/${botId}/interrupt`, { threadId: holderThread }).catch(() => undefined);
      for (const threadId of waiterThreads) await api("POST", `/api/bots/${botId}/interrupt`, { threadId }).catch(() => undefined);
      await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
      await api("POST", `/api/team-computers/${requestId}/control`, { action: "release" }).catch(() => undefined);
      await api("PATCH", `/api/team-computers/${requestId}`, { section: null, acknowledgeSharedAccess: true }).catch(() => undefined);
      fx.managedBoatRows = [];
      managedBoatCreatedIds.clear();
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
      await api("PUT", "/api/config", { threads: { maxConcurrentPerBot: 3 } }).catch(() => undefined);
      fx.managedBoatCreateMode = "refuse";
      fx.managedBoatCreateId = "bx_cdefghjk";
      fx.managedBoatCreateName = "";
      boatRouteCalls.length = 0;
      rmSync(fakeClaudeDump, { force: true });
    }
  }, 60_000);

  // The computer wait ceiling the two parking tests' own servers run (OMB_COMPUTER_WAIT_MAX_MS); the server's least.
});

