import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BOT_PROFILE_LIMITS } from "../../shared/bot-profile.ts";
import { botFolder, soulFile, soulHash, writeSoulMirror } from "../bot-folder.ts";
import type { BotOverview } from "../bot-overview.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { json, readBody } from "../harness/http.ts";
import { profileRevision, profileSnapshot } from "../profile-revision.ts";
import { flushProfileHistory, recordProfileChange } from "../profile-versions.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import { createBotProfileRoutes } from "./bot-profile.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

function uniqueBotId(prefix: string): string {
  const id = `test-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  dirs.push(botFolder(id));
  return id;
}

const AUTH = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;

function makeBot(id: string, soul = "Initial standing instructions"): BotRecord {
  return {
    id,
    name: "Scout",
    title: "Researcher",
    description: "Finds answers",
    soul,
    soulHash: soulHash(soul),
    soulDrift: false,
    threadId: `thread-${id}`,
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    createdAt: 1,
  } as unknown as BotRecord;
}

async function createFixture(initialBot: BotRecord | null, overrides: {
  visible?: { bot?: (id: string) => boolean; group?: (id: string) => boolean; thread?: (id: string) => boolean };
  previewSystemPrompt?: (bot: BotRecord) => unknown;
  botOverview?: (bot: BotRecord, shown: { routine(r: unknown): boolean; run(r: unknown): boolean }) => Promise<BotOverview>;
} = {}) {
  let bot: BotRecord | null = initialBot ? { ...initialBot } : null;
  const broadcasts: unknown[] = [];

  const store = {
    bot: (id: string) => (bot && bot.id === id ? bot : null),
    setSoul: (id: string, soul: string) => {
      if (!bot || bot.id !== id) return null;
      bot.soul = soul;
      bot.soulHash = soulHash(soul);
      bot.soulDrift = false;
      writeSoulMirror(id, soul);
      return bot;
    },
    patchBot: (id: string, patch: Partial<BotRecord>) => {
      if (!bot || bot.id !== id) return null;
      Object.assign(bot, patch);
      return bot;
    },
  };

  const routes = [createBotProfileRoutes({
    store,
    wireBot: (record) => ({ id: record.id, soul: record.soul, soulDrift: record.soulDrift }),
    botChanged: (record) => broadcasts.push({ id: record.id, soul: record.soul, soulDrift: record.soulDrift }),
    previewSystemPrompt: overrides.previewSystemPrompt ?? ((record) => ({ prompt: `prompt:${record.id}`, bytes: 12 })),
    botOverview: overrides.botOverview ?? (async (record) => ({
      botId: record.id,
      routines: [],
      runs: [],
    } as unknown as BotOverview)),
    visibleFor: () => ({
      everything: false,
      filtersThreads: false,
      bot: overrides.visible?.bot ?? (() => true),
      group: overrides.visible?.group ?? (() => true),
      thread: overrides.visible?.thread ?? (() => true),
      hides: () => false,
      routineShown: () => true,
    } as unknown as VisibleSet),
  })];

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: AUTH, json, readBody })
      .then((answered) => {
        if (!answered) json(res, 404, { error: "not routed" });
      });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method,
      ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  return { call, broadcasts, getBot: () => bot };
}

describe("createBotProfileRoutes", () => {
  it("reads soul state including drift detection and rejects missing bots", async () => {
    const botId = uniqueBotId("soul-read");
    const bot = makeBot(botId, "Be concise.");
    writeSoulMirror(botId, "Be concise.");
    const { call } = await createFixture(bot);

    const clean = await call("GET", `/api/bots/${botId}/soul`);
    expect(clean.status).toBe(200);
    expect(clean.body).toEqual({
      soul: "Be concise.",
      revision: profileRevision(bot),
      bytes: Buffer.byteLength("Be concise.", "utf8"),
      limit: BOT_PROFILE_LIMITS.soul,
      file: soulFile(botId),
      drift: false,
    });

    writeFileSync(soulFile(botId), "Be extra thorough.", "utf8");
    const drifted = await call("GET", `/api/bots/${botId}/soul`);
    expect(drifted.status).toBe(200);
    expect(drifted.body.drift).toBe(true);
    expect(drifted.body.fileText).toBe("Be extra thorough.");

    expect(await call("GET", "/api/bots/missing/soul")).toEqual({ status: 404, body: { error: "no such bot" } });
  });

  it("applies external SOUL.md drift with optimistic concurrency checks and broadcasts the updated bot", async () => {
    const botId = uniqueBotId("soul-apply");
    const bot = makeBot(botId, "Original soul");
    writeSoulMirror(botId, "Original soul");
    const { call, broadcasts, getBot } = await createFixture(bot);

    // No drift yet -> 409
    const noDrift = await call("POST", `/api/bots/${botId}/soul/apply-file`, {
      expectedRevision: profileRevision(bot),
      fileText: "Original soul",
    });
    expect(noDrift.status).toBe(409);

    // Introduce drift
    writeFileSync(soulFile(botId), "Updated from disk", "utf8");

    // Stale revision -> 409
    const staleRev = await call("POST", `/api/bots/${botId}/soul/apply-file`, {
      expectedRevision: "stale",
      fileText: "Updated from disk",
    });
    expect(staleRev.status).toBe(409);

    // Mismatched fileText -> 409
    const staleText = await call("POST", `/api/bots/${botId}/soul/apply-file`, {
      expectedRevision: profileRevision(bot),
      fileText: "Different text",
    });
    expect(staleText.status).toBe(409);

    // Valid apply -> 200 and broadcast
    const applied = await call("POST", `/api/bots/${botId}/soul/apply-file`, {
      expectedRevision: profileRevision(bot),
      fileText: "Updated from disk",
    });
    expect(applied.status).toBe(200);
    expect(applied.body.bot).toEqual({ id: botId, soul: "Updated from disk", soulDrift: false });
    expect(getBot()?.soul).toBe("Updated from disk");
    expect(broadcasts).toEqual([{ id: botId, soul: "Updated from disk", soulDrift: false }]);
    await flushProfileHistory(botId);
  });

  it("discards external SOUL.md drift and restores the disk mirror", async () => {
    const botId = uniqueBotId("soul-discard");
    const bot = makeBot(botId, "Approved soul");
    bot.soulDrift = true;
    mkdirSync(botFolder(botId), { recursive: true });
    writeFileSync(soulFile(botId), "Unapproved edit", "utf8");
    const { call, broadcasts } = await createFixture(bot);

    const stale = await call("POST", `/api/bots/${botId}/soul/discard-file`, {
      expectedRevision: "wrong",
      fileText: "Unapproved edit",
    });
    expect(stale.status).toBe(409);

    const mismatched = await call("POST", `/api/bots/${botId}/soul/discard-file`, {
      expectedRevision: profileRevision(bot),
      fileText: "Other text",
    });
    expect(mismatched.status).toBe(409);

    const discarded = await call("POST", `/api/bots/${botId}/soul/discard-file`, {
      expectedRevision: profileRevision(bot),
      fileText: "Unapproved edit",
    });
    expect(discarded.status).toBe(200);
    expect(discarded.body.bot).toEqual({ id: botId, soul: "Approved soul", soulDrift: false });
    expect(broadcasts).toEqual([{ id: botId, soul: "Approved soul", soulDrift: false }]);

    const after = await call("GET", `/api/bots/${botId}/soul`);
    expect(after.body.drift).toBe(false);
  });

  it("serves system-prompt preview and overview with routine visibility filters", async () => {
    const botId = uniqueBotId("overview");
    const bot = makeBot(botId);
    const botOverview = vi.fn(async (_record: BotRecord, shown: { routine(r: unknown): boolean; run(r: unknown): boolean }) => ({
      botVisible: shown.routine({ botId, targetKind: "bot" }),
      hiddenBotVisible: shown.routine({ botId: "hidden-bot", targetKind: "bot" }),
      runVisible: shown.run({ botId }),
    } as unknown as BotOverview));
    const { call } = await createFixture(bot, {
      visible: { bot: (id) => id === botId },
      botOverview,
    });

    const prompt = await call("GET", `/api/bots/${botId}/system-prompt`);
    expect(prompt).toEqual({ status: 200, body: { prompt: `prompt:${botId}`, bytes: 12 } });
    expect(await call("GET", "/api/bots/missing/system-prompt")).toEqual({ status: 404, body: { error: "no such bot" } });

    const overview = await call("GET", `/api/bots/${botId}/overview`);
    expect(overview.status).toBe(200);
    expect(overview.body).toEqual({ botVisible: true, hiddenBotVisible: false, runVisible: true });
    expect(botOverview).toHaveBeenCalledTimes(1);
    expect(await call("GET", "/api/bots/missing/overview")).toEqual({ status: 404, body: { error: "no such bot" } });
  });

  it("reads profile history (redacted vs full) and rolls back SOUL.md entries", async () => {
    const botId = uniqueBotId("history");
    const bot = makeBot(botId, "Version 1");
    writeSoulMirror(botId, "Version 1");
    const before = profileSnapshot(bot);
    bot.soul = "Version 2";
    bot.soulHash = soulHash("Version 2");
    writeSoulMirror(botId, "Version 2");
    recordProfileChange(botId, "user", "ui", before, profileSnapshot(bot));
    await flushProfileHistory(botId);

    const { call, broadcasts, getBot } = await createFixture(bot);

    const redacted = await call("GET", `/api/bots/${botId}/history`);
    expect(redacted.status).toBe(200);
    const redactedRows = redacted.body.rows as Array<Record<string, unknown>>;
    expect(redactedRows.length).toBeGreaterThanOrEqual(1);
    const soulRow = redactedRows.find((r) => r.field === "soul");
    expect(soulRow).toBeDefined();
    expect(soulRow?.before).toBeUndefined();
    expect(soulRow?.after).toBeUndefined();

    const full = await call("GET", `/api/bots/${botId}/history?full=1`);
    expect(full.status).toBe(200);
    const fullRow = (full.body.rows as Array<Record<string, unknown>>).find((r) => r.field === "soul");
    expect(fullRow?.before).toBe("Version 1");
    expect(fullRow?.after).toBe("Version 2");

    // Stale revision -> 409
    const stale = await call("POST", `/api/bots/${botId}/history/rollback`, {
      id: fullRow?.id,
      expectedRevision: "wrong",
    });
    expect(stale.status).toBe(409);

    // Unknown row id -> 400
    const missingRow = await call("POST", `/api/bots/${botId}/history/rollback`, {
      id: "nonexistent",
      expectedRevision: full.body.revision,
    });
    expect(missingRow.status).toBe(400);

    // Valid rollback -> 200
    const rolled = await call("POST", `/api/bots/${botId}/history/rollback`, {
      id: fullRow?.id,
      expectedRevision: full.body.revision,
    });
    expect(rolled.status).toBe(200);
    expect(rolled.body.bot).toEqual({ id: botId, soul: "Version 1", soulDrift: false });
    expect(getBot()?.soul).toBe("Version 1");
    expect(broadcasts).toEqual([{ id: botId, soul: "Version 1", soulDrift: false }]);

    await flushProfileHistory(botId);
  });

  it("passes through unrelated routes and unsupported HTTP methods", async () => {
    const botId = uniqueBotId("passthrough");
    const { call } = await createFixture(makeBot(botId));

    expect(await call("POST", `/api/bots/${botId}/soul`, {})).toEqual({ status: 404, body: { error: "not routed" } });
    expect(await call("GET", `/api/bots/${botId}/soul/apply-file`)).toEqual({ status: 404, body: { error: "not routed" } });
    expect(await call("GET", `/api/bots/${botId}/history/rollback`)).toEqual({ status: 404, body: { error: "not routed" } });
    expect(await call("GET", `/api/bots/${botId}/other`)).toEqual({ status: 404, body: { error: "not routed" } });
  });
});
