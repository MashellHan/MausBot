import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openSse } from "./testing/sse.ts";
import { FILE_MAX_BYTES, IMAGE_MAX_BYTES } from "./attachments.ts";
import { fx, BASE, boatRouteCalls, managedBoatRejectedTokens, managedBoatCreatedIds, managedBoatDeleteConfirmations, managedBoatNameForFixture, api, releaseTurn, readJsonFileWhenReady, uploadAvatar, home, fakeClaudeDump, useIndexServer, drainSharedServer, imagePromptText } from "./testing/index-fixture.ts";
useIndexServer();
// Part 5 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("keeps the bot owner while Boat creation recovery is unresolved", async () => {
    let ambiguousBotId = "";
    let rememberedBotId = "";
    try {
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);

      const ambiguousBot = (await api("POST", "/api/bots")).body.bot;
      ambiguousBotId = ambiguousBot.id;
      expect((await api("PATCH", `/api/bots/${ambiguousBot.id}`, {
        computer: "cloud",
        cloudBackend: "box",
      })).status).toBe(200);
      fx.managedBoatCreateId = "bx_cdefghjk";
      fx.managedBoatCreateName = managedBoatNameForFixture(ambiguousBot.id);
      fx.managedBoatCreateMode = "ambiguous";
      const ambiguousCreate = await api("POST", `/api/bots/${ambiguousBot.id}/computer/provision`, {});
      expect(ambiguousCreate.status).toBe(500);
      expect(ambiguousCreate.body.error).toMatch(/provider outcome is unknown/i);
      const ambiguousDelete = await api("DELETE", `/api/bots/${ambiguousBot.id}`);
      expect(ambiguousDelete.status).toBe(409);
      expect(ambiguousDelete.body.error).toMatch(/pending cloud computer creation.*boat\.dev/i);

      fx.managedBoatCreateMode = "success";
      expect((await api("POST", `/api/bots/${ambiguousBot.id}/computer/provision`, {})).status).toBe(200);
      expect((await api("POST", `/api/computers/boxes/${fx.managedBoatCreateId}/delete`, {
        confirmName: fx.managedBoatCreateName,
      })).status).toBe(202);
      expect((await api("DELETE", `/api/bots/${ambiguousBot.id}`)).status).toBe(200);
      ambiguousBotId = "";

      const rememberedBot = (await api("POST", "/api/bots")).body.bot;
      rememberedBotId = rememberedBot.id;
      expect((await api("PATCH", `/api/bots/${rememberedBot.id}`, {
        computer: "cloud",
        cloudBackend: "box",
      })).status).toBe(200);
      fx.managedBoatCreateId = "bx_defghjkm";
      fx.managedBoatCreateName = managedBoatNameForFixture(rememberedBot.id);
      fx.managedBoatCreateMode = "fail-rename";
      const rememberedCreate = await api("POST", `/api/bots/${rememberedBot.id}/computer/provision`, {});
      expect(rememberedCreate.status).toBe(500);
      expect(rememberedCreate.body.error).toMatch(/rename unavailable/i);
      const rememberedDelete = await api("DELETE", `/api/bots/${rememberedBot.id}`);
      expect(rememberedDelete.status).toBe(409);
      expect(rememberedDelete.body.error).toMatch(/pending cloud computer creation.*boat\.dev/i);

      managedBoatRejectedTokens.add("Bearer box_route");
      expect((await api("PUT", "/api/config", {
        box: { token: "box_route_rotated" },
      })).status).toBe(200);

      fx.managedBoatCreateMode = "success";
      const cleanupRetry = await api("POST", `/api/bots/${rememberedBot.id}/computer/provision`, {});
      expect(cleanupRetry.status).toBe(409);
      expect(cleanupRetry.body.error).toMatch(/previous cloud computer deletion finished.*retry/i);
      expect((await api("POST", `/api/bots/${rememberedBot.id}/computer/provision`, {})).status).toBe(200);
      expect((await api("POST", `/api/computers/boxes/${fx.managedBoatCreateId}/delete`, {
        confirmName: fx.managedBoatCreateName,
      })).status).toBe(202);
      expect((await api("DELETE", `/api/bots/${rememberedBot.id}`)).status).toBe(200);
      rememberedBotId = "";
    } finally {
      fx.managedBoatCreateMode = "success";
      fx.managedBoatRows = [];
      managedBoatCreatedIds.clear();
      if (ambiguousBotId) await api("DELETE", `/api/bots/${ambiguousBotId}`).catch(() => undefined);
      if (rememberedBotId) await api("DELETE", `/api/bots/${rememberedBotId}`).catch(() => undefined);
      fx.managedBoatCreateMode = "refuse";
      fx.managedBoatCreateId = "bx_cdefghjk";
      fx.managedBoatCreateName = "";
      managedBoatRejectedTokens.clear();
      await api("PUT", "/api/config", { box: { token: "" } });
      boatRouteCalls.length = 0;
    }
  });

  it("finds and deletes a remembered Boat even while account LIST omits it", async () => {
    let botId = "";
    try {
      fx.managedBoatRows = [];
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", cloudBackend: "box" })).status).toBe(200);
      fx.managedBoatCreateMode = "success";
      fx.managedBoatCreateId = "bx_ghjkmnpq";
      fx.managedBoatCreateName = managedBoatNameForFixture(bot.id);
      expect((await api("POST", `/api/bots/${bot.id}/computer/provision`, {})).status).toBe(200);

      fx.managedBoatListRowsOverride = [];
      boatRouteCalls.length = 0;
      const inventory = await api("GET", "/api/computers/boxes");
      expect(inventory.status).toBe(200);
      expect(inventory.body.instances).toContainEqual(expect.objectContaining({
        boxId: fx.managedBoatCreateId,
        name: fx.managedBoatCreateName,
        ownerBotId: bot.id,
      }));

      const deletion = await api("DELETE", `/api/bots/${bot.id}`);
      expect(deletion).toMatchObject({ status: 200, body: { ok: true } });
      expect(boatRouteCalls).toContainEqual({ method: "GET", path: `/sandboxes/${fx.managedBoatCreateId}` });
      expect(managedBoatDeleteConfirmations).toContainEqual({
        boxId: fx.managedBoatCreateId,
        confirmation: fx.managedBoatCreateId,
      });
      botId = "";
    } finally {
      fx.managedBoatListRowsOverride = null;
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

  it("elects one Chief of Staff per section and preserves other section Chiefs", async () => {
    const workA = (await api("POST", "/api/bots")).body.bot;
    const workB = (await api("POST", "/api/bots")).body.bot;
    const personal = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${workA.id}`, { section: "Work", chiefOfStaff: true });
      await api("PATCH", `/api/bots/${workB.id}`, { section: "Work" });
      await api("PATCH", `/api/bots/${personal.id}`, { section: "Personal", chiefOfStaff: true });

      let bots = (await api("GET", "/api/bots")).body.bots;
      expect(bots.find((bot: { id: string }) => bot.id === workA.id).chiefOfStaff).toBe(true);
      expect(bots.find((bot: { id: string }) => bot.id === personal.id).chiefOfStaff).toBe(true);

      await api("PATCH", `/api/bots/${workB.id}`, { chiefOfStaff: true });
      bots = (await api("GET", "/api/bots")).body.bots;
      expect(bots.find((bot: { id: string }) => bot.id === workA.id).chiefOfStaff).toBe(false);
      expect(bots.find((bot: { id: string }) => bot.id === workB.id).chiefOfStaff).toBe(true);
      expect(bots.find((bot: { id: string }) => bot.id === personal.id).chiefOfStaff).toBe(true);

      await api("PATCH", `/api/bots/${workB.id}`, { section: "Personal" });
      bots = (await api("GET", "/api/bots")).body.bots;
      expect(bots.find((bot: { id: string }) => bot.id === workB.id).chiefOfStaff).toBe(true);
      expect(bots.find((bot: { id: string }) => bot.id === personal.id).chiefOfStaff).toBe(false);
    } finally {
      for (const bot of [workA, workB, personal]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("files a sidebar section atomically, trims and dedupes, and preserves its Chief", async () => {
    const incumbent = (await api("POST", "/api/bots")).body.bot;
    const incoming = (await api("POST", "/api/bots")).body.bot;
    const teammate = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${incumbent.id}`, { section: "Launch", chiefOfStaff: true });
      await api("PATCH", `/api/bots/${incoming.id}`, { section: "Research" });
      await api("PATCH", `/api/bots/${teammate.id}`, { section: "Personal" });

      const stream = await openSse(`${BASE}/api/events`);
      try {
        await stream.until((frame) => frame.kind === "hello");
        const created = await api("POST", "/api/sidebar-sections", {
          name: "  Launch  ",
          botIds: [incoming.id, teammate.id, incoming.id],
        });
        expect(created.status).toBe(200);
        expect(created.body.section).toBe("Launch");
        expect(created.body.bots.map((bot: { id: string }) => bot.id)).toEqual([
          incoming.id,
          teammate.id,
        ]);
        expect(created.body.bots.find((bot: { id: string }) => bot.id === incoming.id))
          .toMatchObject({ section: "Launch" });
        expect(Boolean(created.body.bots.find((bot: { id: string }) => bot.id === incoming.id)?.chiefOfStaff))
          .toBe(false);

        for (const id of [incoming.id, teammate.id]) {
          const frame = await stream.until(
            (candidate) => candidate.kind === "bot" && candidate.bot?.id === id,
          );
          expect(frame.bot.section).toBe("Launch");
        }

        const bots = (await api("GET", "/api/bots")).body.bots;
        expect(bots.find((bot: { id: string }) => bot.id === incumbent.id))
          .toMatchObject({ section: "Launch", chiefOfStaff: true });
      } finally {
        stream.close();
      }
    } finally {
      for (const bot of [incumbent, incoming, teammate]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("stores the fleet order: a partial, stable reorder every client reads back", async () => {
    // POST /api/bots puts the newest bot first, so the four read [fourth, third, second, first].
    const first = (await api("POST", "/api/bots")).body.bot;
    const second = (await api("POST", "/api/bots")).body.bot;
    const third = (await api("POST", "/api/bots")).body.bot;
    const fourth = (await api("POST", "/api/bots")).body.bot;
    const mine = new Set([first.id, second.id, third.id, fourth.id]);
    const ours = (ids: string[]) => ids.filter((id) => mine.has(id));
    const listed = async () => ours((await api("GET", "/api/bots?messages=0")).body.bots.map((bot: { id: string }) => bot.id));
    try {
      expect(await listed()).toEqual([fourth.id, third.id, second.id, first.id]);

      const stream = await openSse(`${BASE}/api/events`);
      try {
        await stream.until((frame) => frame.kind === "hello");
        const full = await api("PUT", "/api/bots/order", { botIds: [first.id, second.id, third.id, fourth.id] });
        expect(full.status).toBe(200);
        expect(ours(full.body.botIds)).toEqual([first.id, second.id, third.id, fourth.id]);
        expect(full.body.botIds).toEqual((await api("GET", "/api/bots?messages=0")).body.bots.map((bot: { id: string }) => bot.id));
        const frame = await stream.until((candidate) => candidate.kind === "bots.order");
        expect(frame.botIds).toEqual(full.body.botIds);
      } finally {
        stream.close();
      }

      // Listing two bots moves only those two, into the positions they already share.
      const partial = await api("PUT", "/api/bots/order", { botIds: [fourth.id, second.id] });
      expect(partial.status).toBe(200);
      expect(ours(partial.body.botIds)).toEqual([first.id, fourth.id, third.id, second.id]);
      expect(await listed()).toEqual([first.id, fourth.id, third.id, second.id]);

      expect(await api("PUT", "/api/bots/order", { botIds: [first.id, first.id] })).toMatchObject({ status: 400, body: { error: "botIds must be a non-empty array of distinct bot ids" } });
      expect(await api("PUT", "/api/bots/order", { botIds: [] })).toMatchObject({ status: 400 });
      expect(await api("PUT", "/api/bots/order", { botIds: "nope" })).toMatchObject({ status: 400 });
      expect(await api("PUT", "/api/bots/order", { botIds: [first.id], extra: true })).toMatchObject({ status: 400 });
      expect(await api("PUT", "/api/bots/order", { botIds: [first.id, "bot-nope"] })).toMatchObject({ status: 400, body: { error: "unknown bot: bot-nope" } });
      expect(await listed()).toEqual([first.id, fourth.id, third.id, second.id]);
    } finally {
      for (const bot of [first, second, third, fourth]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("stores the room order: a partial, stable reorder every client reads back", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = async (name: string) => (await api("POST", "/api/groups", { name, memberIds: [bot.id] })).body.group;
    const first = await room("Room one"), second = await room("Room two"), third = await room("Room three");
    const mine = new Set([first.id, second.id, third.id]);
    const listed = async () => ((await api("GET", "/api/bots?messages=0")).body.groups as { id: string }[]).map((group) => group.id).filter((id) => mine.has(id));
    try {
      const start = await listed();
      expect(start).toHaveLength(3);
      const wanted = [...start].reverse();

      const stream = await openSse(`${BASE}/api/events`);
      try {
        await stream.until((frame) => frame.kind === "hello");
        const full = await api("PUT", "/api/groups/order", { groupIds: wanted });
        expect(full.status).toBe(200);
        expect(full.body.groupIds.filter((id: string) => mine.has(id))).toEqual(wanted);
        const frame = await stream.until((candidate) => candidate.kind === "groups.order");
        expect(frame.groupIds).toEqual(full.body.groupIds);
      } finally {
        stream.close();
      }
      expect(await listed()).toEqual(wanted);

      // Listing two rooms moves only those two, into the positions they already share.
      const partial = await api("PUT", "/api/groups/order", { groupIds: [wanted[2], wanted[0]] });
      expect(partial.status).toBe(200);
      expect(await listed()).toEqual([wanted[2], wanted[1], wanted[0]]);

      expect(await api("PUT", "/api/groups/order", { groupIds: [first.id, first.id] })).toMatchObject({ status: 400, body: { error: "groupIds must be a non-empty array of distinct room ids" } });
      expect(await api("PUT", "/api/groups/order", { groupIds: [] })).toMatchObject({ status: 400 });
      expect(await api("PUT", "/api/groups/order", { groupIds: "nope" })).toMatchObject({ status: 400 });
      expect(await api("PUT", "/api/groups/order", { groupIds: [first.id], extra: true })).toMatchObject({ status: 400 });
      expect(await api("PUT", "/api/groups/order", { groupIds: [first.id, "room-nope"] })).toMatchObject({ status: 400, body: { error: "unknown room: room-nope" } });
      expect(await listed()).toEqual([wanted[2], wanted[1], wanted[0]]);
    } finally {
      for (const group of [first, second, third]) await api("DELETE", `/api/groups/${group.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("words a new bot's refused department access by key, keeping its English", async () => {
    expect(await api("POST", "/api/bots", { settings: { managedSections: ["Nowhere"] } })).toEqual({ status: 400,
      body: { error: "Only a Chief may manage existing additional departments", errorKey: "serverError.department.chiefOnlyExtra" } });
    expect(await api("POST", "/api/bots", { settings: { chiefOfStaff: true, managedSections: [""] } })).toEqual({ status: 400,
      body: { error: "Confirm additional department access (acknowledgePeerScope)", errorKey: "serverError.department.confirmExtra" } });
  });

  it("requires explicit authorization after a new department is registered", async () => {
    const chief = (await api("POST", "/api/bots")).body.bot;
    const made: string[] = [];
    const department = async (name: string) => {
      made.push(name);
      expect((await api("POST", "/api/sidebar-sections", { name, botIds: [] })).status).toBe(200);
    };
    const managed = async () => ((await api("GET", "/api/bots?messages=0")).body.bots
      .find((entry: { id: string }) => entry.id === chief.id).managedSections ?? []) as string[];
    try {
      await department("Chief fixture");
      expect((await api("PATCH", `/api/bots/${chief.id}`, { section: "Chief fixture" })).status).toBe(200);
      const existing = ((await api("GET", "/api/sidebar-sections")).body.sections as string[]).filter((name) => name !== "Chief fixture");
      expect((await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, managedSections: ["", ...existing], acknowledgePeerScope: true })).status).toBe(200);
      await department("New fixture A");
      expect(await managed()).toEqual(["", ...existing]);
      expect((await api("PATCH", `/api/bots/${chief.id}`, { managedSections: ["", ...existing, "New fixture A"], acknowledgePeerScope: true })).status).toBe(200);
      expect(await managed()).toEqual(["", ...existing, "New fixture A"]);
      await department("New fixture B");
      expect(await managed()).toEqual(["", ...existing, "New fixture A"]);
    } finally {
      await api("DELETE", `/api/bots/${chief.id}`);
      for (const name of made) await api("DELETE", `/api/sidebar-sections?section=${encodeURIComponent(name)}`);
    }
  });

  it("rejects a sidebar section Chief collision without changing any bot", async () => {
    const incumbent = (await api("POST", "/api/bots")).body.bot;
    const incoming = (await api("POST", "/api/bots")).body.bot;
    const teammate = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${incumbent.id}`, { section: "Launch", chiefOfStaff: true });
      await api("PATCH", `/api/bots/${incoming.id}`, { section: "Research", chiefOfStaff: true });
      await api("PATCH", `/api/bots/${teammate.id}`, { section: "Personal" });

      const response = await api("POST", "/api/sidebar-sections", {
        name: "Launch",
        botIds: [incoming.id, teammate.id],
      });
      expect(response).toEqual({
        status: 409,
        body: {
          error: "A department can have only one Chief of Staff. Choose one Chief or use a department without one.",
          errorKey: "serverError.department.oneChief",
        },
      });

      const bots = (await api("GET", "/api/bots")).body.bots;
      expect(bots.find((bot: { id: string }) => bot.id === incumbent.id))
        .toMatchObject({ section: "Launch", chiefOfStaff: true });
      expect(bots.find((bot: { id: string }) => bot.id === incoming.id))
        .toMatchObject({ section: "Research", chiefOfStaff: true });
      expect(bots.find((bot: { id: string }) => bot.id === teammate.id))
        .toMatchObject({ section: "Personal" });
      expect(Boolean(bots.find((bot: { id: string }) => bot.id === teammate.id)?.chiefOfStaff))
        .toBe(false);
    } finally {
      for (const bot of [incumbent, incoming, teammate]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("rejects malformed or unavailable sidebar section targets without partially filing bots", async () => {
    const visible = (await api("POST", "/api/bots")).body.bot;
    const hidden = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${visible.id}`, { section: "Original" });
      await api("PATCH", `/api/bots/${hidden.id}`, { hidden: true, chiefOfStaff: false });

      for (const body of [
        { name: "S".repeat(61), botIds: [visible.id] },
        { name: "", botIds: [] },
        { name: "Work", botIds: ["not/an/id"] },
        { name: "Work", botIds: [visible.id], extra: true },
      ]) {
        expect((await api("POST", "/api/sidebar-sections", body)).status).toBe(400);
      }
      expect((await api("POST", "/api/sidebar-sections", {
        name: "Work",
        botIds: [visible.id, "missing"],
      })).status).toBe(404);
      expect((await api("POST", "/api/sidebar-sections", {
        name: "Work",
        botIds: [visible.id, hidden.id],
      })).status).toBe(404);

      const bots = (await api("GET", "/api/bots")).body.bots;
      expect(bots.find((bot: { id: string }) => bot.id === visible.id)?.section).toBe("Original");
    } finally {
      await api("DELETE", `/api/bots/${visible.id}`);
      await api("DELETE", `/api/bots/${hidden.id}`);
    }
  });

  it("explains when archived room members cannot respond", async () => {
    const archived = (await api("POST", "/api/bots")).body.bot;
    const active = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Archived member feedback",
      memberIds: [archived.id, active.id],
    })).body.group;

    try {
      expect((await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" })).status).toBe(200);
      const archivedBot = await api("PATCH", `/api/bots/${archived.id}`, {
        name: "Quill",
        hidden: true,
        chiefOfStaff: false,
      });
      expect(archivedBot.status).toBe(200);
      await api("PATCH", `/api/bots/${active.id}`, {
        name: "Atlas",
        modelSelection: { instanceId: "ghost", model: "ghost-1" },
      });
      await api("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "mentions" } });

      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "@Quill take this" })).status).toBe(202);
      let state = (await api("GET", "/api/bots?messages=20")).body;
      let messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
      expect(messages.at(-1)).toMatchObject({
        kind: "activity",
        tool: {
          name: "Quill is archived and can't respond — restore it or mention an active room member.",
          ok: false,
        },
      });

      const archivedError = "Quill is archived and can't respond — restore it or mention an active room member.";
      const beforeMixedMention = messages.filter((message: { tool?: { name?: string } }) =>
        message.tool?.name === archivedError
      ).length;
      await api("POST", `/api/groups/${room.id}/messages`, { text: "@Quill and @Atlas take this" });
      await expect.poll(async () => {
        state = (await api("GET", "/api/bots?messages=20")).body;
        messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
        return {
          archivedErrors: messages.filter((message: { tool?: { name?: string } }) =>
            message.tool?.name === archivedError
          ).length,
          activeDispatched: messages.some((message: { tool?: { name?: string } }) =>
            message.tool?.name === "error: Atlas's model is unavailable"
          ),
        };
      }).toEqual({ archivedErrors: beforeMixedMention + 1, activeDispatched: true });

      await api("PATCH", `/api/groups/${room.id}`, {
        defaultResponder: { kind: "member", botId: archived.id },
      });
      await api("POST", `/api/groups/${room.id}/messages`, { text: "use the default responder" });
      state = (await api("GET", "/api/bots?messages=20")).body;
      messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
      expect(messages.at(-1)?.tool).toEqual({ name: archivedError, ok: false });

      await api("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "mentions" } });

      const beforeUnmentioned = messages.length;
      await api("POST", `/api/groups/${room.id}/messages`, { text: "no mention" });
      state = (await api("GET", "/api/bots?messages=20")).body;
      messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
      expect(messages).toHaveLength(beforeUnmentioned + 1);
      expect(messages.at(-1)).toMatchObject({ kind: "text", role: "user", text: "no mention" });

      await api("PATCH", `/api/bots/${active.id}`, { hidden: true });
      await api("POST", `/api/groups/${room.id}/messages`, { text: "hello everyone" });
      state = (await api("GET", "/api/bots?messages=20")).body;
      messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
      expect(messages.at(-1)).toMatchObject({
        kind: "activity",
        tool: {
          name: "No active room members can respond — restore an archived bot or add an active member.",
          ok: false,
        },
      });
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${archived.id}`);
      await api("DELETE", `/api/bots/${active.id}`);
    }
  });

  it("saves, serves, and guards image attachments", async () => {
    // a real 1x1 PNG so the bytes round-trip intact
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );

    const wrongType = await fetch(`${BASE}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "not an image",
    });
    expect(wrongType.status).toBe(400);

    const saved = await fetch(`${BASE}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(png),
    });
    expect(saved.status).toBe(201);
    const { path: savedPath, mime, bytes } = (await saved.json()) as { path: string; mime: string; bytes: number };
    expect(mime).toBe("image/png");
    expect(bytes).toBe(png.byteLength);
    expect(savedPath).toContain("attachments");

    const name = savedPath.split(/[\\/]/).pop();
    const served = await fetch(`${BASE}/api/attachments/${name}`);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await served.arrayBuffer()).equals(png)).toBe(true);

    const traversal = await fetch(`${BASE}/api/attachments/..%2F..%2Fconfig.json`);
    expect(traversal.status).toBe(404);
    const unknown = await fetch(`${BASE}/api/attachments/00000000-0000-0000-0000-000000000000.png`);
    expect(unknown.status).toBe(404);

    const tooBig = await fetch(`${BASE}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: Buffer.alloc(IMAGE_MAX_BYTES + 1),
    });
    expect(tooBig.status).toBe(413);

    const uploadId = "11111111-1111-4111-8111-111111111111";
    const idempotent = await fetch(`${BASE}/api/attachments?uploadId=${uploadId}`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(png),
    });
    expect(idempotent.status).toBe(201);
    const idempotentResult = (await idempotent.json()) as { path: string };
    const retry = await fetch(`${BASE}/api/attachments?uploadId=${uploadId}`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(png),
    });
    expect(retry.status).toBe(201);
    expect((await retry.json() as { path: string }).path).toBe(idempotentResult.path);

    const conflictingRetry = await fetch(`${BASE}/api/attachments?uploadId=${uploadId}`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(conflictingRetry.status).toBe(409);

    const malformedId = await fetch(`${BASE}/api/attachments?uploadId=..%2Fescape`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(png),
    });
    expect(malformedId.status).toBe(400);
  });

  it("serves audio attachments with single-range 206s and keeps images full", async () => {
    // Seeded the way the voice-note route saves one, under a generated-style name.
    const audio = Buffer.from("0123456789abcdefghij");
    const audioName = "voice-note-range-fixture.mp3";
    mkdirSync(join(home, ".openmausbot", "attachments"), { recursive: true });
    writeFileSync(join(home, ".openmausbot", "attachments", audioName), audio);
    const size = audio.byteLength;

    const bounded = await fetch(`${BASE}/api/attachments/${audioName}`, { headers: { range: "bytes=2-7" } });
    expect(bounded.status).toBe(206);
    expect(bounded.headers.get("content-type")).toBe("audio/mpeg");
    expect(bounded.headers.get("content-range")).toBe(`bytes 2-7/${size}`);
    expect(bounded.headers.get("content-length")).toBe("6");
    expect(Buffer.from(await bounded.arrayBuffer()).equals(audio.subarray(2, 8))).toBe(true);

    const openEnded = await fetch(`${BASE}/api/attachments/${audioName}`, { headers: { range: "bytes=12-" } });
    expect(openEnded.status).toBe(206);
    expect(openEnded.headers.get("content-range")).toBe(`bytes 12-${size - 1}/${size}`);
    expect(Buffer.from(await openEnded.arrayBuffer()).equals(audio.subarray(12))).toBe(true);

    const suffix = await fetch(`${BASE}/api/attachments/${audioName}`, { headers: { range: "bytes=-4" } });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe(`bytes ${size - 4}-${size - 1}/${size}`);
    expect(Buffer.from(await suffix.arrayBuffer()).equals(audio.subarray(size - 4))).toBe(true);

    const pastEof = await fetch(`${BASE}/api/attachments/${audioName}`, { headers: { range: `bytes=${size}-` } });
    expect(pastEof.status).toBe(416);
    expect(pastEof.headers.get("content-range")).toBe(`bytes */${size}`);

    for (const bad of ["bytes=0-1,3-4", "bytes=x-y", "chunks=0-9"]) {
      const ignored = await fetch(`${BASE}/api/attachments/${audioName}`, { headers: { range: bad } });
      expect(ignored.status).toBe(200);
      expect(Buffer.from(await ignored.arrayBuffer()).equals(audio)).toBe(true);
    }

    const plain = await fetch(`${BASE}/api/attachments/${audioName}`);
    expect(plain.status).toBe(200);
    expect(Buffer.from(await plain.arrayBuffer()).equals(audio)).toBe(true);

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const saved = await fetch(`${BASE}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(png),
    });
    const imageName = ((await saved.json()) as { path: string }).path.split(/[\\/]/).pop()!;
    const imageWithRange = await fetch(`${BASE}/api/attachments/${imageName}`, { headers: { range: "bytes=0-4" } });
    expect(imageWithRange.status).toBe(200);
    expect(imageWithRange.headers.get("content-range")).toBeNull();
    expect(Buffer.from(await imageWithRange.arrayBuffer()).equals(png)).toBe(true);
  });

  it("keeps a channel image in its transcript while sending native pixels to the responder", async () => {
    const created = await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    let room: any;
    try {
      room = (await api("POST", "/api/groups", {
        name: "Native image room",
        memberIds: [bot.id],
        setup: {
          bulletin: "",
          defaultResponder: { kind: "member", botId: bot.id },
        },
      })).body.group;
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const uploaded = await fetch(`${BASE}/api/attachments`, {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: new Uint8Array(png),
      });
      expect(uploaded.status).toBe(201);
      const { path: imagePath } = await uploaded.json() as { path: string };
      const text = `Describe this image\n\n<attached-image path="${imagePath}" name="tiny.png" />`;

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text })).status).toBe(202);
      const dump = await readJsonFileWhenReady<{
        prompt: { message: { content: Array<{ type: string; text?: string; source?: { data?: string } }> } };
      }>(fakeClaudeDump);
      expect(dump.prompt.message.content[0]).toMatchObject({
        type: "image",
        source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
      });
      expect(dump.prompt.message.content.at(-1)).toMatchObject({
        type: "text",
        text: expect.stringContaining("Describe this image"),
      });
      expect(JSON.stringify(dump.prompt)).not.toContain("attached-image");
      const channelMessage = imagePromptText(dump.prompt).split("\n").find((line) => line.startsWith("User: "));
      expect(channelMessage).toBeDefined();
      expect(JSON.parse(channelMessage!.slice("User: ".length))).toContain(`<attached-file path="${imagePath}" name="tiny.png" />`);

      const current = (await api("GET", "/api/bots?messages=20")).body.groups.find(
        (candidate: { id: string }) => candidate.id === room.id,
      );
      expect(current.messages.find((message: { role: string }) => message.role === "user")?.text)
        .toBe(text);
    } finally {
      if (room) await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
      if (room) await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("sends an earlier image as native pixels again when an edit rewinds the chat", async () => {
    const created = await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    try {
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const uploaded = await fetch(`${BASE}/api/attachments`, {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: new Uint8Array(png),
      });
      expect(uploaded.status).toBe(201);
      const { path: imagePath } = await uploaded.json() as { path: string };
      type Dump = { prompt: { message: { content: string | Array<{ type: string; text?: string; source?: { data?: string } }> } } };
      const imageBlocks = (dump: Dump) => {
        const { content } = dump.prompt.message;
        return typeof content === "string" ? [] : content.filter((part) => part.type === "image");
      };

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, {
        text: `Describe this screenshot\n\n<attached-image path="${imagePath}" name="tiny.png" />`,
      })).status).toBe(202);
      expect(imageBlocks(await readJsonFileWhenReady<Dump>(fakeClaudeDump, 20_000))).toHaveLength(1);
      await releaseTurn(bot.id);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "what colour is it" })).status).toBe(202);
      await readJsonFileWhenReady(fakeClaudeDump);
      await releaseTurn(bot.id);
      const followUp = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .find((message: { role: string; text?: string }) => message.role === "user" && message.text === "what colour is it");

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages/${followUp.id}/edit`, { text: "what shape is it" })).status)
        .toBe(202);
      const rewound = await readJsonFileWhenReady<Dump>(fakeClaudeDump);
      expect(JSON.stringify(rewound.prompt)).toContain("Describe this screenshot");
      expect(imageBlocks(rewound)).toEqual([
        expect.objectContaining({ source: expect.objectContaining({ data: png.toString("base64") }) }),
      ]);
      expect(JSON.stringify(rewound.prompt)).not.toContain("attached-image");
      expect(imagePromptText(rewound.prompt)).toContain(`<attached-file path="${imagePath}" name="tiny.png" />`);
      await releaseTurn(bot.id);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("streams shared documents safely into the local attachments directory", async () => {
    const contents = Buffer.from("name,score\nAda,10\n");
    const saved = await fetch(`${BASE}/api/files?name=${encodeURIComponent("scores.exe")}`, {
      method: "POST",
      headers: { "content-type": "text/csv; charset=utf-8" },
      body: contents,
    });
    expect(saved.status).toBe(201);
    const result = (await saved.json()) as { path: string; name: string; mime: string; bytes: number };
    expect(result).toMatchObject({ name: "scores.csv", mime: "text/csv", bytes: contents.byteLength });
    expect(result.path).toMatch(/[\\/]attachments[\\/][0-9a-f-]+\.csv$/);
    expect(readFileSync(result.path).equals(contents)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(dirname(result.path)).mode & 0o777).toBe(0o700);
      expect(statSync(result.path).mode & 0o777).toBe(0o600);
    }

    const archive = Buffer.from("archive");
    const zip = await fetch(`${BASE}/api/files?name=payload.zip`, {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: archive,
    });
    expect(zip.status).toBe(201);
    const zipResult = (await zip.json()) as { path: string; name: string; mime: string; bytes: number };
    expect(zipResult).toMatchObject({ name: "payload.zip", mime: "application/zip", bytes: archive.byteLength });
    expect(zipResult.path).toMatch(/\.zip$/);

    const binary = await fetch(`${BASE}/api/files?name=payload.exe`, {
      method: "POST",
      headers: { "content-type": "application/x-msdownload" },
      body: Buffer.from("binary"),
    });
    expect(binary.status).toBe(201);
    const binaryResult = await binary.json() as { path: string; name: string; mime: string };
    expect(binaryResult).toMatchObject({ name: "payload.exe", mime: "application/octet-stream" });
    expect(binaryResult.path).toMatch(/[\\/]attachments[\\/][0-9a-f-]+\.bin$/);
    const served = await fetch(`${BASE}/api/attachments/${binaryResult.path.split(/[\\/]/).at(-1)}`);
    expect(served.status).toBe(404);

    const missingName = await fetch(`${BASE}/api/files`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: Buffer.from("hello"),
    });
    expect(missingName.status).toBe(400);

    for (const name of ["..%2F..%2Fsecret.txt", "..%5C..%5Csecret.txt", "..%252F..%252Fsecret.txt"]) {
      const traversal = await fetch(`${BASE}/api/files?name=${name}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: Buffer.from("hello"),
      });
      expect(traversal.status, name).toBe(400);
    }

    const empty = await fetch(`${BASE}/api/files?name=empty.pdf`, {
      method: "POST",
      headers: { "content-type": "application/pdf" },
      body: Buffer.alloc(0),
    });
    expect(empty.status).toBe(400);

    const tooBig = await fetch(`${BASE}/api/files?name=large.pdf`, {
      method: "POST",
      headers: { "content-type": "application/pdf" },
      body: Buffer.alloc(FILE_MAX_BYTES + 1),
    });
    expect(tooBig.status).toBe(413);

    const uploadId = "22222222-2222-4222-8222-222222222222";
    const first = await fetch(`${BASE}/api/files?name=notes.txt&uploadId=${uploadId}`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: Buffer.from("retry-safe"),
    });
    expect(first.status).toBe(201);
    const firstResult = (await first.json()) as { path: string };
    const retry = await fetch(`${BASE}/api/files?name=notes.txt&uploadId=${uploadId}`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: Buffer.from("retry-safe"),
    });
    expect(retry.status).toBe(201);
    expect((await retry.json() as { path: string }).path).toBe(firstResult.path);

    const conflictingRetry = await fetch(`${BASE}/api/files?name=notes.txt&uploadId=${uploadId}`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: Buffer.from("different"),
    });
    expect(conflictingRetry.status).toBe(409);

    const malformedId = await fetch(`${BASE}/api/files?name=notes.txt&uploadId=not-a-uuid`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: Buffer.from("hello"),
    });
    expect(malformedId.status).toBe(400);
  });

  it("persists only app-owned bot avatars and supported crop shapes", async () => {
    const created = await api("POST", "/api/bots");
    const bot = created.body.bot;
    const avatarUrl = await uploadAvatar("image/webp");

    const saved = await api("PATCH", `/api/bots/${bot.id}`, { avatarUrl, avatarCrop: "rounded" });
    expect(saved.status).toBe(200);
    expect(saved.body.bot).toMatchObject({ avatarUrl, avatarCrop: "rounded" });

    expect((await api("PATCH", `/api/bots/${bot.id}`, {
      avatarUrl: "https://tracker.example/avatar.png",
    })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, {
      avatarUrl: "/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp",
    })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { avatarCrop: "hexagon" })).status).toBe(400);

    const cleared = await api("PATCH", `/api/bots/${bot.id}`, { avatarUrl: null, avatarCrop: "mascot" });
    expect(cleared.status).toBe(200);
    expect(cleared.body.bot.avatarUrl).toBeNull();
    expect(cleared.body.bot.avatarCrop).toBe("mascot");
  });

  it("limits paired profile writes to validated profile fields and broadcasts the result", async () => {
    const created = await api("POST", "/api/bots");
    const bot = created.body.bot;
    const avatarUrl = await uploadAvatar();
    const stream = await openSse(`${BASE}/api/events`);
    try {
      await stream.until((frame) => frame.kind === "hello");
      const saved = await api("PATCH", `/api/bots/${bot.id}/profile`, {
        name: "Paired Profile",
        title: "Mobile-safe agent",
        description: "Only profile data crosses this boundary.",
        notifications: false,
        avatarUrl,
        avatarCrop: "circle",
        voice: "voice_fixture",
        speakReplies: true,
      });
      expect(saved.status).toBe(200);
      expect(saved.body.bot).toMatchObject({
        name: "Paired Profile",
        title: "Mobile-safe agent",
        description: "Only profile data crosses this boundary.",
        notifications: false,
        avatarUrl,
        avatarCrop: "circle",
        voice: "voice_fixture",
        speakReplies: true,
      });
      const frame = await stream.until(
        (candidate) => candidate.kind === "bot" && candidate.bot?.id === bot.id,
      );
      expect(frame.bot).toMatchObject({ id: bot.id, avatarUrl, avatarCrop: "circle" });

      for (const invalid of [
        { color: "red" },
        { avatarUrl: "https://tracker.example/avatar.png" },
        { avatarUrl: "/api/attachments/123e4567-e89b-12d3-a456-426614174000.png" },
        { avatarCrop: "hexagon" },
        { name: 42 },
        { notifications: "yes" },
        { voice: null },
        { speakReplies: 1 },
      ]) {
        expect((await api("PATCH", `/api/bots/${bot.id}/profile`, invalid)).status).toBe(400);
      }

      const cleared = await api("PATCH", `/api/bots/${bot.id}/profile`, {
        avatarUrl: null,
        avatarCrop: "mascot",
        voice: "",
        speakReplies: false,
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body.bot).toMatchObject({
        avatarUrl: null,
        avatarCrop: "mascot",
        voice: "",
        speakReplies: false,
      });
    } finally {
      stream.close();
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });
});

