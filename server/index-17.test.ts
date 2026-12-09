import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SIGN_IN_PROMPT } from "./system-prompt.ts";
import { api, delayedJsonBody, home, useIndexServer } from "./testing/index-fixture.ts";
useIndexServer();
describe("bot memory API (part 2)", () => {
  const workspaceOf = (botId: string) => join(home, ".openmausbot", "workspaces", botId);
  it("lists memory/ topic files", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const memDir = join(workspaceOf(bot.id), "memory");
      mkdirSync(memDir, { recursive: true });
      writeFileSync(join(memDir, "deploys.md"), "- deploy = pnpm ship\n");
      writeFileSync(join(memDir, "my notes.md"), "spaced");
      writeFileSync(join(memDir, "notes.txt"), "not a topic");
      const listed = await api("GET", `/api/bots/${bot.id}/memory`);
      // newest first, but both were written in the same instant: compare as a set
      expect(listed.body.topics.map((t: { name: string; bytes: number }) => [t.name, t.bytes]).sort()).toEqual([
        ["deploys.md", 21],
        ["my notes.md", 6],
      ]);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  const soulFileOf = (botId: string) => join(home, ".openmausbot", "bots", botId, "SOUL.md");

  it("round-trips soul through both PATCH routes and mirrors it to SOUL.md", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      expect(bot.soul).toBe("");
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe("");

      const broad = await api("PATCH", `/api/bots/${bot.id}`, { soul: "Be brief." });
      expect(broad.status).toBe(200);
      expect(broad.body.bot.soul).toBe("Be brief.");
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe("Be brief.");

      const paired = await api("PATCH", `/api/bots/${bot.id}/profile`, { soul: "Be kind." });
      expect(paired.status).toBe(200);
      expect(paired.body.bot.soul).toBe("Be kind.");
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe("Be kind.");

      const over = await api("PATCH", `/api/bots/${bot.id}`, { soul: "x".repeat(24_001) });
      expect(over).toEqual({ status: 400, body: { error: "standing instructions must be at most 24000 bytes" } });
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
    expect(existsSync(join(home, ".openmausbot", "bots", bot.id))).toBe(false);
  });

  it("keeps mixed-request runtime revocations effective when profile persistence fails", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Mixed profile safety" })).body.bot;
    const botsFile = join(home, ".openmausbot", "bots.json");
    let saved: string | undefined;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { soul: "old", browser: true, browserProfile: "guest" })).status).toBe(200);
      saved = readFileSync(botsFile, "utf8");
      rmSync(botsFile);
      mkdirSync(botsFile);
      const failed = await api("PATCH", `/api/bots/${bot.id}`, { soul: "new", browser: false, browserProfile: null });
      expect(failed.status).toBe(500);
      const current = (await api("GET", "/api/bots?messages=0")).body.bots.find((candidate: any) => candidate.id === bot.id);
      expect(current.browser).toBe(false);
      expect(current.browserProfile).toBeUndefined();
      expect(current.soul).toBe("old");
      expect(current.soulHash).toBe(createHash("sha256").update("old").digest("hex"));
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe("old");
    } finally {
      if (saved !== undefined) {
        rmSync(botsFile, { recursive: true, force: true });
        writeFileSync(botsFile, saved);
      }
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("reads the soul with its file path, and reports, applies, or discards drift", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "Be brief." });
      const clean = await api("GET", `/api/bots/${bot.id}/soul`);
      expect(clean.status).toBe(200);
      expect(clean.body).toEqual({
        soul: "Be brief.",
        revision: expect.any(String),
        bytes: 9,
        limit: 24_000,
        file: soulFileOf(bot.id),
        drift: false,
      });
      expect((await api("POST", `/api/bots/${bot.id}/soul/apply-file`)).status).toBe(409);

      writeFileSync(soulFileOf(bot.id), "Be verbose.");
      const drifted = await api("GET", `/api/bots/${bot.id}/soul`);
      expect(drifted.body.drift).toBe(true);
      expect(drifted.body.fileText).toBe("Be verbose.");
      expect(drifted.body.soul).toBe("Be brief.");

      const discarded = await api("POST", `/api/bots/${bot.id}/soul/discard-file`, { fileText: drifted.body.fileText, expectedRevision: drifted.body.revision });
      expect(discarded.status).toBe(200);
      expect(discarded.body.bot.soul).toBe("Be brief.");
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe("Be brief.");

      writeFileSync(soulFileOf(bot.id), "Be thorough.");
      const reviewed = (await api("GET", `/api/bots/${bot.id}/soul`)).body;
      const applied = await api("POST", `/api/bots/${bot.id}/soul/apply-file`, { fileText: reviewed.fileText, expectedRevision: reviewed.revision });
      expect(applied.status).toBe(200);
      expect(applied.body.bot.soul).toBe("Be thorough.");
      expect(applied.body.bot.soulDrift).toBe(false);
      expect((await api("GET", `/api/bots/${bot.id}/soul`)).body.drift).toBe(false);
      const historyAfterApply = await api("GET", `/api/bots/${bot.id}/history`);
      expect(historyAfterApply.body.rows).toContainEqual(
        expect.objectContaining({ field: "soul", actor: "file", via: "ui" }),
      );

      const current = (await api("GET", `/api/bots/${bot.id}/soul`)).body;
      writeFileSync(soulFileOf(bot.id), "x".repeat(24_001));
      expect((await api("GET", `/api/bots/${bot.id}/soul`)).status).toBe(400);
      expect((await api("POST", `/api/bots/${bot.id}/soul/apply-file`, { fileText: "x".repeat(24_001), expectedRevision: current.revision })).status).toBe(400);
      expect((await api("GET", "/api/bots/does-not-exist/soul")).status).toBe(404);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("apply-file refuses to apply text the client did not actually see", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "Be brief." });
      writeFileSync(soulFileOf(bot.id), "A");
      const seen = (await api("GET", `/api/bots/${bot.id}/soul`)).body;
      expect(seen.fileText).toBe("A");

      writeFileSync(soulFileOf(bot.id), "B");
      const stale = await api("POST", `/api/bots/${bot.id}/soul/apply-file`, { fileText: "A", expectedRevision: seen.revision });
      expect(stale.status).toBe(409);
      expect(stale.body.error).toBe("SOUL.md changed since you read it; reload and look again");
      expect((await api("GET", `/api/bots/${bot.id}/soul`)).body.soul).toBe("Be brief.");

      const fresh = await api("POST", `/api/bots/${bot.id}/soul/apply-file`, { fileText: "B", expectedRevision: seen.revision });
      expect(fresh.status).toBe(200);
      expect(fresh.body.bot.soul).toBe("B");
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("pins rollback to a unique row and refuses stale or bodyless undo", async () => {
    const bot = (await api("POST", "/api/bots", { name: "History safety" })).body.bot;
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "one" });
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "two" });
      const seen = (await api("GET", `/api/bots/${bot.id}/history`)).body;
      const first = seen.rows.find((row: any) => row.field === "soul");
      expect(first.id).toEqual(expect.any(String));
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "three" });
      expect((await api("POST", `/api/bots/${bot.id}/history/rollback`, { id: first.id, expectedRevision: seen.revision })).status).toBe(409);
      expect((await api("POST", `/api/bots/${bot.id}/history/rollback`, { at: first.at })).status).toBe(409);
      const current = (await api("GET", `/api/bots/${bot.id}/history`)).body;
      const restored = await api("POST", `/api/bots/${bot.id}/history/rollback`, { id: first.id, expectedRevision: current.revision });
      expect(restored.status).toBe(200);
      expect(restored.body.bot.soul).toBe("one");
    } finally { await api("DELETE", `/api/bots/${bot.id}`); }
  });

  it("lists instruction changes in the Changes list's shape, and its Undo puts the old text back", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Soul changes" })).body.bot;
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "Be brief." });
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "Be brief.\nUse metric units." });
      const list = (await api("GET", `/api/bots/${bot.id}/history?view=changes`)).body;
      expect(list.rows.map((row: any) => [row.path, row.actor, row.via, row.added, row.removed])).toEqual([["SOUL.md", "person", "api", 1, 0], ["SOUL.md", "person", "api", 1, 0]]);
      expect(list.rows[0].diff).toContain("+Use metric units.");
      const undone = await api("POST", `/api/bots/${bot.id}/history/rollback`, { id: list.rows[0].id, expectedRevision: list.revision });
      expect(undone.body.bot.soul).toBe("Be brief.");
      expect((await api("GET", `/api/bots/${bot.id}/history?view=changes`)).body.rows[0]).toMatchObject({ via: "revert", removed: 1, canRevert: true });
    } finally { await api("DELETE", `/api/bots/${bot.id}`); }
  });

  it("puts rules for every bot ahead of a bot's own instructions, counted in what it loads every turn", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Rules reader" })).body.bot;
    try {
      expect((await api("PUT", "/api/config", { everyBotRules: "Answer in British English." })).body.everyBotRules).toBe("Answer in British English.");
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "Be brief." });
      const preview = (await api("GET", `/api/bots/${bot.id}/system-prompt`)).body;
      const ids = preview.sections.map((section: any) => section.id);
      expect(ids.indexOf("every-bot-rules")).toBe(ids.indexOf("soul") - 1);
      expect(preview.sections.find((section: any) => section.id === "every-bot-rules").text).toContain("Answer in British English.");
      expect(preview.totalBytes).toBe(preview.sections.reduce((n: number, section: any) => n + section.bytes, 0));
      expect(preview.heavy).toBe(false);
    } finally {
      await api("PUT", "/api/config", { everyBotRules: "" });
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("refuses redacted history restores without changing SOUL and still restores exact safe text", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Redacted history" })).body.bot;
    const file = join(home, ".openmausbot", "bots", bot.id, "history.ndjson");
    const exact = "  Be brief.\n\nKeep this whitespace.  \n";
    const current = "Current instructions.";
    try {
      for (const soul of [exact, "Use sk-ant-api03-SECRETSECRETSECRETSECRET privately.", current]) {
        expect((await api("PATCH", `/api/bots/${bot.id}`, { soul })).status).toBe(200);
      }
      const history = (await api("GET", `/api/bots/${bot.id}/history`)).body;
      const unsafe = history.rows[0];
      expect(unsafe).toMatchObject({ field: "soul", canRestore: false });
      expect(unsafe.before).toBeUndefined();
      expect(unsafe.restoreUnavailableReason).toMatch(/redacted.*cannot be restored/);
      const full = (await api("GET", `/api/bots/${bot.id}/history?full=1`)).body;
      expect(JSON.stringify(full)).not.toContain("SECRETSECRET");
      expect(readFileSync(file, "utf8")).not.toContain("SECRETSECRET");
      const safe = full.rows.find((row: any) => row.before === exact);
      expect(safe.canRestore).toBe(true);

      // Logs written before eligibility metadata existed must also fail safe.
      writeFileSync(file, JSON.stringify({ at: 1, actor: "user", field: "soul", before: "Use «redacted 40 chars».", after: current }) + "\n", { flag: "a" });
      const legacyHistory = (await api("GET", `/api/bots/${bot.id}/history`)).body;
      const legacy = legacyHistory.rows[0];
      expect(legacy.canRestore).toBe(false);
      for (const row of [unsafe, legacy]) {
        const rejected = await api("POST", `/api/bots/${bot.id}/history/rollback`, { id: row.id, expectedRevision: history.revision });
        expect(rejected.status).toBe(400);
        expect(rejected.body.error).toMatch(/redacted.*cannot be restored/);
        const unchanged = (await api("GET", `/api/bots/${bot.id}/soul`)).body;
        expect(unchanged.soul).toBe(current);
        expect(unchanged.revision).toBe(history.revision);
        expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe(current);
      }
      const restored = await api("POST", `/api/bots/${bot.id}/history/rollback`, { id: safe.id, expectedRevision: history.revision });
      expect(restored.status).toBe(200);
      expect(restored.body.bot.soul).toBe(exact);
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe(exact);
    } finally { await api("DELETE", `/api/bots/${bot.id}`); }
  });

  it("guards file actions against new profile/file edits and reports unreadable mirrors", async () => {
    const bot = (await api("POST", "/api/bots", { name: "File safety" })).body.bot;
    let held: Awaited<ReturnType<typeof delayedJsonBody>> | undefined;
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "canonical" });
      writeFileSync(soulFileOf(bot.id), "reviewed");
      const seen = (await api("GET", `/api/bots/${bot.id}/soul`)).body;
      held = await delayedJsonBody("POST", `/api/bots/${bot.id}/soul/apply-file`, { fileText: seen.fileText, expectedRevision: seen.revision });
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "new canonical" });
      expect((await held.finish()).status).toBe(409);
      writeFileSync(soulFileOf(bot.id), "reviewed again");
      const next = (await api("GET", `/api/bots/${bot.id}/soul`)).body;
      writeFileSync(soulFileOf(bot.id), "unseen edit");
      expect((await api("POST", `/api/bots/${bot.id}/soul/discard-file`, { fileText: next.fileText, expectedRevision: next.revision })).status).toBe(409);
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe("unseen edit");
      rmSync(soulFileOf(bot.id));
      mkdirSync(soulFileOf(bot.id));
      expect((await api("GET", `/api/bots/${bot.id}/soul`)).status).toBe(500);
      expect((await api("POST", `/api/bots/${bot.id}/soul/discard-file`, { fileText: "unseen edit", expectedRevision: next.revision })).status).toBe(500);
    } finally {
      held?.close();
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("previews the system prompt the model will see, section by section", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Kiwi", title: "Tracker", description: "Files bugs." })).body.bot;
    try {
      const before = await api("GET", `/api/bots/${bot.id}/system-prompt`);
      expect(before.status).toBe(200);
      expect(before.body.sections[0]).toEqual({
        id: "persona",
        label: "Identity",
        text: "You are Kiwi, a personal bot in OpenMausBot. Role: Tracker. About: Files bugs.",
        bytes: 78,
      });
      expect(before.body.sections.map((s: { id: string }) => s.id)).not.toContain("soul");
      // A new bot has no memory yet: the preview shows how memory works, and the notes section once there is something in it.
      expect(before.body.sections.map((s: { id: string }) => s.id)).toContain("memory-rules");
      expect(before.body.sections.map((s: { id: string }) => s.id)).not.toContain("cloud-home");
      expect((await api("GET", "/api/config")).body).not.toHaveProperty("cloudHome");
      expect(before.body.totalBytes).toBe(
        before.body.sections.reduce((n: number, s: { bytes: number }) => n + s.bytes, 0),
      );
      expect(before.body.approxTokens).toBe(Math.ceil(before.body.totalBytes / 4));
      expect(typeof before.body.note).toBe("string");

      await api("PATCH", `/api/bots/${bot.id}`, { soul: "Never file noise." });
      const after = await api("GET", `/api/bots/${bot.id}/system-prompt`);
      expect(after.body.sections[1].id).toBe("soul");
      expect(after.body.sections[1].text).toContain("Never file noise.");
      expect(after.body.sections[1].bytes).toBe(Buffer.byteLength(after.body.sections[1].text, "utf8"));
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        computer: "vm",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const withComputer = await api("GET", `/api/bots/${bot.id}/system-prompt`);
      expect(withComputer.body.sections.find((section: { id: string }) => section.id === "plan").text).toContain("Local VM is an isolated desktop");
      const computerSection = withComputer.body.sections.find((section: { id: string }) => section.id === "computer");
      expect(computerSection.text).toContain(SIGN_IN_PROMPT);
      expect(computerSection.text).not.toMatch(/never type their (?:credentials|password)/i);
      expect(computerSection.text).not.toContain("At a sign-in, password, MFA, CAPTCHA");
      expect((await api("GET", "/api/bots/does-not-exist/system-prompt")).status).toBe(404);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("builds a plain-language overview from a bot's real settings and history", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Kiwi", title: "Tracker", description: "Files bugs." })).body.bot;
    try {
      // Pin the settings-dependent sentences a fresh record would not guarantee (composio false whatever the connector reports).
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", composio: false });

      const fresh = await api("GET", `/api/bots/${bot.id}/overview`);
      expect(fresh.status).toBe(200);
      expect(fresh.body.who.name).toBe("Kiwi");
      expect(fresh.body.wont).toEqual([
        "Has no connected apps.",
        "Can't use a computer.",
        "Won't act on a schedule.",
      ]);
      expect(fresh.body.recent).toEqual([]);

      expect((await api("PATCH", `/api/bots/${bot.id}`, { peers: [], approvePeerComms: true, approvalMode: "ask" })).status).toBe(200);
      const peerless = await api("GET", `/api/bots/${bot.id}/overview`);
      expect(peerless.body.wont).toContain("Cannot initiate contact with other bots.");
      expect(peerless.body.wont).not.toContain("Asks before contacting other bots.");
      expect((await api("PATCH", `/api/bots/${bot.id}`, { peers: null, acknowledgePeerScope: true })).status).toBe(200);
      const approval = await api("GET", `/api/bots/${bot.id}/overview`);
      expect(approval.body.wont).toContain("Asks before contacting other bots.");

      await api("PATCH", `/api/bots/${bot.id}`, { soul: "Never file noise.\n\nSecond paragraph." });
      const after = await api("GET", `/api/bots/${bot.id}/overview`);
      expect(after.body.who.soulLead).toBe("Never file noise.");
      expect(after.body.recent[0].summary).toMatch(/^soul:/);

      expect((await api("GET", "/api/bots/does-not-exist/overview")).status).toBe(404);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });
});

