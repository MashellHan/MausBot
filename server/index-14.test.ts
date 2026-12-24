import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";

import { EMAIL_TOOLS } from "./email/tools.ts";
import { ICLOUD_CALENDAR_TOOLS } from "./icloud-calendar/tools.ts";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openSse } from "./testing/sse.ts";
import { fx, SERVER_DIR, BASE, mintTestCapability, deferredGate, connectorLinkRequests, connectorSessionAuthConfigs, connectorAuthConfigEdits, connectorRelayCalls, api, delayedJsonBody, readJsonFileWhenReady, home, fakeClaudeDump, useIndexServer, drainSharedServer, waitForConnectorRows } from "./testing/index-fixture.ts";
useIndexServer();
// Part 14 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("applies a bot's own learned skill at once and undoes it from its receipt", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        approvalMode: "ask",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "prepare a skill" })).status).toBe(202);
      const dump = await readJsonFileWhenReady<{
        mcpConfig: { mcpServers: { agents: { env: { OMB_COMMS_TOKEN: string } } } };
      }>(fakeClaudeDump);
      expect(dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN).toMatch(/^[a-f0-9]{48}$/);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { skillAuthoring: true });
      const internalHeaders = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };

      const stage = async (
        name: string,
        extraInstructions = "",
        action: "create" | "update" = "create",
        description = `Use ${name} safely.`,
      ) => {
        const response = await fetch(`${BASE}/api/internal/skills/stage`, {
          method: "POST",
          headers: internalHeaders,
          body: JSON.stringify({
            fromBotId: bot.id,
            fromThreadId: bot.threadId,
            action,
            skill_name: action === "update" ? name : undefined,
            source: "conversation",
            gist: description,
            skill_md: `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nDo the reviewed thing.\n${extraInstructions}`,
          }),
        });
        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({ state: "applied", name, action });
        const state = (await api("GET", "/api/bots")).body;
        const cards = state.bots
          .find((candidate: { id: string }) => candidate.id === bot.id)
          ?.messages.filter((message: { card?: { skillRequest?: { name?: string; action?: string } } }) =>
            message.card?.skillRequest?.name === name && message.card.skillRequest.action === action,
          );
        const card = cards?.[cards.length - 1]?.card;
        expect(card).toMatchObject({ answered: "allow", autoApplied: true, options: [] });
        expect(card?.title).toBe(action === "create" ? `Skill "${name}" enabled` : `Skill "${name}" updated`);
        expect(card?.skillRequest?.preview).toContain(`# ${name}`);
        expect(createHash("sha256").update(card.skillRequest.preview).digest("hex"))
          .toBe(card.skillRequest.sha256);
        return card as {
          requestId: string;
          skillRequest: { action: "create" | "update"; preview: string; sha256: string; previous?: { preview: string } };
        };
      };
      const undo = (requestId: string, threadId = bot.threadId) => api("POST", `/api/threads/${threadId}/undo`, { requestId });
      const skillText = async (name: string) => (await api("GET", `/api/bots/${bot.id}/skills/${name}`)).body.text;

      const stagedSecret = `Bearer ${"a".repeat(24)}`;
      const first = await stage("reviewed-skill-one", `Use ${stagedSecret} when calling the API.\n`);
      expect(first.skillRequest.preview).not.toContain(stagedSecret);
      expect(first.skillRequest.preview).toContain("redacted");
      expect(await skillText("reviewed-skill-one")).toBe(first.skillRequest.preview);
      expect((await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId: first.requestId, behavior: "deny" })).body)
        .toMatchObject({ outcome: "allowed-once", alreadySettled: true });

      const updated = await stage("reviewed-skill-one", "Use only the newly reviewed workflow.\n", "update", "Uses the revised reviewed workflow.");
      expect(updated.skillRequest.previous?.preview).toBe(first.skillRequest.preview);
      expect(await skillText("reviewed-skill-one")).toBe(updated.skillRequest.preview);
      expect(await undo(first.requestId)).toMatchObject({ status: 409, body: { code: "changed-since" } });
      expect(await undo(updated.requestId)).toMatchObject({ status: 200, body: { ok: true, undone: true } });
      expect(await skillText("reviewed-skill-one")).toBe(first.skillRequest.preview);
      expect(await undo(updated.requestId)).toMatchObject({ status: 200, body: { alreadyUndone: true } });

      const edited = await stage("reviewed-skill-one", "This version is edited by hand next.\n", "update", "A version edited by hand.");
      const skillPath = join(home, ".openmausbot", "workspaces", bot.id, ".agents", "skills", "reviewed-skill-one", "SKILL.md");
      const handEdit = edited.skillRequest.preview.replace("edited by hand next", "changed by hand");
      writeFileSync(skillPath, handEdit);
      expect(await undo(edited.requestId)).toMatchObject({ status: 409, body: { code: "changed-since" } });
      expect(readFileSync(skillPath, "utf8")).toBe(handEdit);

      const second = await stage("reviewed-skill-two");
      expect(await undo(second.requestId)).toMatchObject({ status: 200, body: { undone: true } });
      expect((await api("GET", `/api/bots/${bot.id}/skills/reviewed-skill-two`)).status).toBe(404);
      await expect.poll(async () => {
        const decisions = (await api("GET", "/api/decisions")).body.decisions;
        return decisions.filter((d: any) => d.requestId === second.requestId).map((d: any) => `${d.decision}:${d.source}`).sort();
      }).toEqual(["auto-approved:level", "user-undone:user"]);

      const nextToken = await mintTestCapability(BASE, bot.id, bot.threadId, { skillAuthoring: true });
      const listing = await fetch(
        `${BASE}/api/internal/skills?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(bot.threadId)}`,
        { headers: { authorization: `Bearer ${nextToken}` } },
      );
      expect(listing.status).toBe(200);
      const inventory = await listing.json() as {
        skills: Array<{ name: string; enabled: boolean }>;
        staged: Array<{ name: string }>;
      };
      expect(inventory.skills.map((skill) => skill.name)).toEqual(["reviewed-skill-one"]);
      expect(inventory.staged).toEqual([]);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("rejects oversized Boat console commands instead of executing a truncated prefix", async () => {
    const bot = (await api("GET", "/api/bots?messages=0")).body.bots[0];
    const response = await api("POST", `/api/bots/${bot.id}/computer/exec`, {
      command: "x".repeat(4001),
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toContain("maximum 4000 characters");
  });

  it("validates the non-secret VPS alias and keeps old bots on Boat by default", async () => {
    const before = await api("GET", "/api/bots");
    const bot = before.body.bots[0];
    expect(bot.cloudBackend).toBeUndefined();

    const bad = await api("PUT", "/api/config", { vps: { sshAlias: "prod; reboot" } });
    expect(bad.status).toBe(400);

    const saved = await api("PUT", "/api/config", { vps: { sshAlias: "production-vps" } });
    expect(saved.status).toBe(200);
    expect(saved.body.vps).toEqual({ configured: true, sshAlias: "production-vps", servers: [] });
    expect(JSON.stringify(saved.body)).not.toContain("privateKey");

    // Named servers are their own list: saving it leaves the default server alone.
    const named = await api("PUT", "/api/config", { vpsServers: [{ name: "Home lab", sshAlias: "home-lab" }] });
    expect(named.status, JSON.stringify(named.body)).toBe(200);
    expect(named.body.vps).toEqual({ configured: true, sshAlias: "production-vps", servers: [{ name: "Home lab", sshAlias: "home-lab" }] });
    expect((await api("PUT", "/api/config", { vpsServers: [{ name: "Bad", sshAlias: "prod; reboot" }] })).status).toBe(400);

    const patched = await api("PATCH", `/api/bots/${bot.id}`, { cloudBackend: "vps" });
    expect(patched.status).toBe(200);
    expect(patched.body.bot.cloudBackend).toBe("vps");
    const autoStart = await api("PATCH", `/api/bots/${bot.id}`, { autoStartVps: true });
    expect(autoStart.status).toBe(200);
    expect(autoStart.body.bot.autoStartVps).toBe(true);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { autoStartVps: "yes" })).status).toBe(400);
    const invalid = await api("PATCH", `/api/bots/${bot.id}`, { cloudBackend: "daytona" });
    expect(invalid.status).toBe(400);

    // A bot can be pointed at its own server; with none of its containers anywhere, the empty scan lets it move.
    const perBot = await api("PATCH", `/api/bots/${bot.id}`, { vpsAlias: "alpha-vps" });
    expect(perBot.status, JSON.stringify(perBot.body)).toBe(200);
    expect(perBot.body.bot.vpsAlias).toBe("alpha-vps");
    expect((await api("PATCH", `/api/bots/${bot.id}`, { vpsAlias: "prod; reboot" })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { vpsAlias: "bad alias" })).status).toBe(400);

    // A member's session learns a bot's own server as it learns the default one: configured, never the name.
    const window = await api("POST", "/api/auth/pairing", { scopes: ["client"] });
    const paired = await fetch(`${BASE}/api/auth/pair`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: window.body.code }),
    });
    const memberToken = ((await paired.json()) as any).token as string;
    const asMember = async (method: string, path: string, payload?: unknown) => {
      const res = await fetch(`${BASE}${path}`, {
        method, headers: { authorization: `Bearer ${memberToken}`, ...(payload ? { "content-type": "application/json" } : {}) },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      return { status: res.status, body: await res.json() as any };
    };
    const memberStream = await openSse(`${BASE}/api/events`, { authorization: `Bearer ${memberToken}` });
    const ownerStream = await openSse(`${BASE}/api/events`);
    try {
      expect((await asMember("GET", "/api/config")).body.vps).toEqual({ configured: true, sshAlias: "", servers: [] });
      const listed = (await asMember("GET", "/api/bots?messages=0")).body.bots.find((candidate: any) => candidate.id === bot.id);
      expect(listed).toMatchObject({ id: bot.id, cloudBackend: "vps" });
      expect(listed).not.toHaveProperty("vpsAlias");
      expect((await api("GET", "/api/bots?messages=0")).body.bots.find((candidate: any) => candidate.id === bot.id).vpsAlias).toBe("alpha-vps");
      const display = await asMember("PATCH", `/api/bots/${bot.id}`, { pinned: true });
      expect(display.status, JSON.stringify(display.body)).toBe(200);
      expect(display.body.bot).not.toHaveProperty("vpsAlias");
      expect((await asMember("PATCH", `/api/bots/${bot.id}`, { vpsAlias: "member-vps" })).status).toBe(403);
      // The live frame for that same change: the owner's carries the alias, the member's does not.
      const ownerFrame = await ownerStream.until((frame) => frame.kind === "bot" && frame.bot?.id === bot.id && frame.bot.pinned === true);
      expect(ownerFrame.bot.vpsAlias).toBe("alpha-vps");
      const memberFrame = await memberStream.until((frame) => frame.kind === "bot" && frame.bot?.id === bot.id && frame.bot.pinned === true);
      expect(memberFrame.bot.cloudBackend).toBe("vps");
      expect(memberFrame.bot).not.toHaveProperty("vpsAlias");
      expect(JSON.stringify(memberStream.frames)).not.toContain("alpha-vps");
      expect((await api("PATCH", `/api/bots/${bot.id}`, { pinned: false })).status).toBe(200);
    } finally {
      memberStream.close();
      ownerStream.close();
    }
    // Clearing the field falls back to the default server.
    const cleared = await api("PATCH", `/api/bots/${bot.id}`, { vpsAlias: null });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.bot.vpsAlias).toBeUndefined();
    expect((await api("PATCH", "/api/config", { vps: { sshAlias: "" } })).status).toBe(200);
    const emptied = await api("PUT", "/api/config", { vpsServers: [] });
    expect(emptied.body.vps.servers).toEqual([]);
  });

  it("validates a Composio project key, creates a Session, and keeps externally stored secrets off disk", async () => {
    const oldKey = await api("PUT", "/api/config", { composio: { apiKey: "old_key" } });
    expect(oldKey.status).toBe(400);
    expect(oldKey.body.error).toMatch(/start with ak_/i);

    const rejected = await api("PUT", "/api/config", { composio: { apiKey: "ak_wrong" } });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toMatch(/invalid project key/i);

    const saved = await api("PUT", "/api/config?secretStorage=external", {
      composio: { apiKey: "ak_good" },
      opencodeGo: { apiKey: "opencode-external" },
      profile: { name: "External Store" },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.composio).toEqual({ configured: true, mode: "self-hosted" });
    expect(saved.body.opencodeGo).toEqual({ configured: true, last4: "rnal", providerKeys: [] });
    expect(saved.body.profile).toEqual({ name: "External Store", email: "", aboutMe: "" });
    expect(JSON.stringify(saved.body)).not.toContain("ak_good");

    const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
    expect(disk.composio).toMatchObject({ apiKey: "", sessionId: "trs_config_test" });
    expect(disk.opencodeGo).toEqual({ apiKey: "" });
    expect(disk.profile).toEqual({ name: "External Store" });
    expect(JSON.stringify(disk)).not.toContain("ak_good");
    expect(JSON.stringify(disk)).not.toContain("opencode-external");

    expect((await api("PUT", "/api/config", { profile: { name: "Grace" } })).status).toBe(200);
    expect((await api("GET", "/api/config")).body.composio).toEqual({ configured: true, mode: "self-hosted" });

    const kiwi = (await api("POST", "/api/bots", { name: "Kiwi" })).body.bot;
    try {
      const overview = await api("GET", `/api/bots/${kiwi.id}/overview`);
      expect(overview.status).toBe(200);
      const claimsApps = overview.body.reaches.some((line: string) => line.startsWith("Can use"));
      const deniesApps = overview.body.wont.includes("Has no connected apps.");
      expect(claimsApps && deniesApps).toBe(false);
    } finally {
      await api("DELETE", `/api/bots/${kiwi.id}`);
    }
  });

  it("answers a bot's search of the catalog, and suggests what it looked for first, through the real routes", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const found = await fetch(`${BASE}/api/internal/connectors/find`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, query: "something for spreadsheets" }),
      });
      expect(found.status).toBe(200);
      expect(((await found.json()) as { text: string }).text).toContain("- googlesheets: Google Sheets (not connected).");
      const suggested = await api("GET", `/api/connectors/suggestions?botId=${bot.id}&for=notion&limit=3`);
      expect(suggested.status).toBe(200);
      expect(suggested.body.cards.map((card: { slug: string }) => card.slug)).toEqual(["googlesheets", "slack", "googledrive"]);
      expect(suggested.body.pick).toBe("needs-key");
      expect((await api("POST", "/api/connectors/suggestions/pick")).body.pick).toBe("needs-key");
    } finally {
      await api("PUT", "/api/config", { composio: { apiKey: "" } });
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps connecting an app from its card an admin's, though members reach the card's authorize for MCP sign-ins", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const requested = await fetch(`${BASE}/api/internal/connectors/request`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, resumeKey: "member-authorize-fixture", items: [{ slug: "gmail" }] }),
      });
      const [cardId] = ((await requested.json()) as { messageIds: string[] }).messageIds;
      const window = await api("POST", "/api/auth/pairing", { scopes: ["client"] });
      const paired = await fetch(`${BASE}/api/auth/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: window.body.code }) });
      const memberToken = ((await paired.json()) as { token: string }).token;
      const cardNow = async () => ((await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[]).find((message) => message.id === cardId).connector;
      const untouched = await cardNow();
      const before = connectorLinkRequests.length;
      const asMember = await fetch(`${BASE}/api/bots/${bot.id}/connector-cards/${cardId}/authorize`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${memberToken}` }, body: JSON.stringify({ threadId: bot.threadId }),
      });
      expect({ status: asMember.status, body: await asMember.json() }).toEqual({
        status: 403,
        body: { error: "forbidden: this session lacks the admin scope", errorKey: "serverError.auth.lacksScope", errorParams: { scope: "admin" } },
      });
      expect(connectorLinkRequests).toHaveLength(before);
      expect(await cardNow()).toEqual(untouched);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps second-account cards separate and waits for the requested alias, not an existing account", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    fx.connectorAccounts = [{ id: "ca_personal", alias: "personal", status: "ACTIVE", toolkit: { slug: "gmail" } }];
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const create = async (items: unknown[], resumeKey = "alias-fixture-123") => {
        const response = await fetch(`${BASE}/api/internal/connectors/request`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, resumeKey, items }),
        });
        return { status: response.status, body: await response.json() as any };
      };
      expect((await create([{ slug: "gmail", alias: "x".repeat(65) }])).status).toBe(400);
      const requested = await create([
        { slug: "gmail", alias: "work" }, { slug: "gmail", alias: "other" }, { slug: "gmail", alias: "WORK" },
      ]);
      expect(requested.status).toBe(200);
      const [work, other, duplicate] = requested.body.messageIds;
      expect(work).toBe(duplicate);
      expect(other).not.toBe(work);
      // Older phones draw an unknown kind by its text, so each card carries a plain line.
      const stored = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[];
      const workCard = stored.find((message) => message.id === work);
      expect(workCard).toMatchObject({ kind: "connector", connector: { alias: "work", status: "required" } });
      expect(workCard.text).toBe(`Connect ${workCard.connector.label} as “work” to continue.`);
      expect((await create([{ slug: "gmail", alias: "work" }])).body.messageIds).toEqual([work]);
      const card = (id: string, action: string) => `/api/bots/${bot.id}/connector-cards/${id}/${action}`;
      expect((await api("POST", card(work, "authorize"), { threadId: bot.threadId })).body.url).toBe("https://connect.composio.dev/fixture-only");
      expect(connectorLinkRequests.at(-1)).toEqual({ toolkit: "gmail", alias: "work" });
      const poll = () => api("GET", `${card(work, "status")}?threadId=${bot.threadId}`);
      expect((await poll()).body.connected).toBe(false);
      expect((await api("POST", card(work, "resume"), { threadId: bot.threadId })).status).toBe(409);
      const pending = { id: "ca_work", alias: "Work", status: "INITIATED", toolkit: { slug: "gmail" } };
      fx.connectorAccounts.push(pending);
      expect((await poll()).body).toMatchObject({ connected: false, pending: true });
      pending.status = "FAILED";
      expect((await poll()).body).toMatchObject({ connected: false, status: "FAILED" });
      pending.status = "ACTIVE";
      expect((await poll()).body.connected).toBe(true);
      expect((await api("POST", card(work, "resume"), { threadId: bot.threadId })).status).toBe(409);
      expect((await api("GET", `${card(other, "status")}?threadId=${bot.threadId}`)).body.connected).toBe(false);
    } finally {
      fx.connectorAccounts = [];
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("tells the bot an app it asked to connect without an alias already has an account, and how to add another", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    fx.connectorAccounts = [{ id: "ca_personal", alias: "personal", status: "ACTIVE", toolkit: { slug: "gmail" } }];
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const request = async (items: unknown[], resumeKey: string) => {
        const response = await fetch(`${BASE}/api/internal/connectors/request`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, resumeKey, items }),
        });
        return { status: response.status, body: await response.json() as any };
      };
      const plain = await request([{ slug: "gmail" }, { slug: "slack" }], "connected-note-plain");
      expect(plain.status).toBe(200);
      const stored = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[];
      const gmailCard = stored.find((message) => message.id === plain.body.messageIds[0]);
      expect(gmailCard.connector.status).toBe("connected");
      expect(plain.body.connectedNote).toBe(
        `${gmailCard.connector.label} is already connected (it has an account, or needs no sign-in), so its card shows it connected and no new account was added. `
        + `To add another ${gmailCard.connector.label} account, call COMPOSIO_MANAGE_CONNECTIONS again with toolkits: [{"name": "gmail", "alias": "<a short name for the new account>"}].`,
      );
      expect(plain.body.nothingToSignIn).toBeUndefined();
      expect(gmailCard.connector.resumed).toBeUndefined();
      const only = await request([{ slug: "gmail" }], "connected-note-only");
      expect(only.status).toBe(200);
      expect(only.body.nothingToSignIn).toBe(true);
      const onlyCard = ((await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[]).find((message) => message.id === only.body.messageIds[0]);
      expect(onlyCard.connector).toMatchObject({ status: "connected", resumed: true });
      const withAlias = await request([{ slug: "gmail", alias: "work" }], "connected-note-alias");
      expect(withAlias.status).toBe(200);
      expect(withAlias.body.connectedNote).toBeUndefined();
      expect(withAlias.body.nothingToSignIn).toBeUndefined();
      const fresh = await request([{ slug: "notion" }], "connected-note-fresh");
      expect(fresh.status).toBe(200);
      expect(fresh.body.connectedNote).toBeUndefined();
    } finally {
      fx.connectorAccounts = [];
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("checks a bot's auth_config_id in the person's Composio project before its card shows, and connects with it", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    fx.connectorAuthConfigs = [{ id: "ac_xero_e2e", status: "ENABLED", is_composio_managed: false, toolkit: { slug: "xero" } }];
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const request = async (authConfigId: string) => {
        const response = await fetch(`${BASE}/api/internal/connectors/request`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, resumeKey: "auth-config-fixture", items: [{ slug: "xero", authConfigId }] }),
        });
        return { status: response.status, body: await response.json() as any };
      };
      const cards = async () => ((await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[])
        .filter((message) => message.kind === "connector");
      const missing = await request("ac_missing_e2e");
      expect(missing).toMatchObject({ status: 400, body: { error: expect.stringMatching(/has no auth config ac_missing_e2e/) } });
      expect(await cards()).toEqual([]);

      const requested = await request("ac_xero_e2e");
      expect(requested.status).toBe(200);
      expect(requested.body.authConfigNote).toBe("xero connects with the person's own Composio auth config ac_xero_e2e, the one asked for.");
      expect(connectorAuthConfigEdits).toEqual([{ id: "ac_xero_e2e", body: { type: "custom", is_enabled_for_tool_router: true } }]);
      const authorized = await api("POST", `/api/bots/${bot.id}/connector-cards/${requested.body.messageIds[0]}/authorize`, { threadId: bot.threadId });
      expect(authorized.status).toBe(200);
      expect(connectorLinkRequests.at(-1)).toEqual({ toolkit: "xero" });
      expect(connectorSessionAuthConfigs).toContainEqual({ xero: "ac_xero_e2e" });
    } finally {
      fx.connectorAuthConfigs = [];
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("retries abandoned connector OAuth through Settings and in-chat cards without replacing an active account", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    fx.connectorAccounts = [
      { id: "ca_abandoned", alias: "original", status: "INITIALIZING", toolkit: { slug: "slack" } },
      { id: "ca_expired", alias: "expired", status: "EXPIRED", toolkit: { slug: "slack" } },
    ];
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const response = await fetch(`${BASE}/api/internal/connectors/request`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, resumeKey: "retry-oauth-fixture", items: [{ slug: "slack" }] }),
      });
      expect(response.status).toBe(200);
      const { messageIds } = await response.json() as { messageIds: string[] };
      const stored = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[];
      const slackCard = stored.find((message) => message.id === messageIds[0]);
      expect(slackCard.text).toBe(`Connect ${slackCard.connector.label} to continue.`);
      const card = `/api/bots/${bot.id}/connector-cards/${messageIds[0]}/authorize`;
      const paths = ["/api/connectors/slack/authorize", card, card];
      const before = connectorLinkRequests.length;
      for (const path of paths) {
        const linked = await api("POST", path, { threadId: bot.threadId });
        expect(linked.status).toBe(200);
        expect(linked.body.url).toBe("https://connect.composio.dev/fixture-only");
      }
      const requests = connectorLinkRequests.slice(before);
      expect(requests).toHaveLength(3);
      for (const request of requests) expect(request).toEqual({ toolkit: "slack", alias: expect.stringMatching(/^omb-retry-[0-9a-f-]{36}$/) });
      expect(new Set(requests.map((request) => request.alias)).size).toBe(3);
      expect(fx.connectorAccounts.map((account) => account.alias)).toEqual(["original", "expired"]);

      fx.connectorAccounts.push({ id: "ca_active", alias: "work", status: "ACTIVE", toolkit: { slug: "slack" } });
      for (const path of paths.slice(0, 2)) {
        const refused = await api("POST", path, { threadId: bot.threadId });
        expect(refused.status).toBe(400);
        expect(refused.body.error).toMatch(/add an account alias/i);
      }
      expect(connectorLinkRequests).toHaveLength(before + 3);
      expect((await api("POST", card, { threadId: "wrong-thread" })).status).toBe(404);
      expect(connectorLinkRequests).toHaveLength(before + 3);
      const labelled = await api("POST", card, { threadId: bot.threadId, alias: " personal " });
      expect(labelled.status).toBe(200);
      expect(connectorLinkRequests.at(-1)).toEqual({ toolkit: "slack", alias: "personal" });
      const relabelled = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages.find((message: any) => message.id === messageIds[0]);
      expect(relabelled.connector).toMatchObject({ alias: "personal", status: "authorizing" });
      expect((await api("POST", card, { threadId: bot.threadId, alias: "x".repeat(65) })).status).toBe(400);
    } finally {
      fx.connectorAccounts = [];
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("PUT", "/api/config", { composio: { apiKey: "" } });
    }
  });

  it("does not relay a slow connector request after Connected Apps is disabled", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    let held: Awaited<ReturnType<typeof delayedJsonBody>> | undefined;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: true })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      held = await delayedJsonBody(
        "POST",
        "/api/internal/connectors/mcp",
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { authorization: `Bearer ${token}` },
      );

      expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: false })).status).toBe(200);
      const rejected = await held.finish();
      expect(rejected.status).toBe(403);
      expect(rejected.body.error).toMatch(/connected apps are not enabled/i);
    } finally {
      held?.close();
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("preserves HTTP 401/403 project-session refusals on /api/internal/connectors/mcp so the bridge lists no fallback tools", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    let proxy: ChildProcess | undefined;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: true })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      for (const expectedStatus of [401, 403] as const) {
        fx.connectorSessionStatusOverride = expectedStatus;
        const direct = await fetch(`${BASE}/api/internal/connectors/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        });
        expect(direct.status).toBe(expectedStatus);

        proxy = spawn(process.execPath, [join(SERVER_DIR, "connector-proxy.ts")], {
          env: {
            ...process.env,
            OMB_CONNECTOR_UPSTREAM_URL: `${BASE}/api/internal/connectors/mcp`,
            OMB_CONNECTOR_UPSTREAM_HEADERS: JSON.stringify({ authorization: `Bearer ${token}` }),
            OMB_HARNESS_URL: BASE,
            OMB_CONNECTOR_TOKEN: token,
            OMB_BOT_ID: bot.id,
            OMB_THREAD_ID: bot.threadId,
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        const answer = await new Promise<Record<string, any>>((resolve, reject) => {
          let stdout = "";
          const timer = setTimeout(() => reject(new Error(`connector-proxy timed out (${stdout})`)), 10_000);
          proxy!.stdout!.on("data", (chunk: Buffer) => {
            stdout += chunk.toString();
            const nl = stdout.indexOf("\n");
            if (nl >= 0) {
              clearTimeout(timer);
              resolve(JSON.parse(stdout.slice(0, nl)) as Record<string, any>);
            }
          });
          proxy!.once("exit", (code) => {
            clearTimeout(timer);
            reject(new Error(`connector-proxy exited early (${code}): ${stdout}`));
          });
          proxy!.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list", params: {} })}\n`);
        });
        expect(answer).toEqual({ jsonrpc: "2.0", id: 11, result: { tools: [] } });
        proxy.kill("SIGKILL");
        proxy = undefined;
      }
    } finally {
      proxy?.kill("SIGKILL");
      fx.connectorSessionStatusOverride = null;
      await api("PUT", "/api/config", { composio: { apiKey: "" } });
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  /** Decision rows are appended fire-and-forget, so wait for a match. */

  it("explains a missing Google permission instead of passing the bare 403 to the bot", async () => {
    // GMAIL_CREATE_FILTER needs gmail.settings.basic, which the default Composio Gmail connection never asks for.
    expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: true })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const response = await fetch(`${BASE}/api/internal/connectors/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "GMAIL_CREATE_FILTER", arguments: {} } }),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { result: { content: Array<{ text: string }>; isError?: boolean } };
      const texts = body.result.content.map((item) => item.text);
      expect(texts[0]).toContain("ACCESS_TOKEN_SCOPE_INSUFFICIENT");
      expect(body.result.isError).toBe(true);
      const hint = texts.slice(1).join("\n");
      expect(hint).toContain("https://www.googleapis.com/auth/gmail.settings.basic");
      expect(hint).toContain("Reconnecting");
      expect(hint).toContain("Do not retry");
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("enforces per-bot connector tool grants on relayed tool calls", async () => {
    // Clear any project key an earlier test left, so the relay uses the stubbed managed broker.
    expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    connectorRelayCalls.length = 0;
    const relayed = () => connectorRelayCalls.map((entry) => entry.body);
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        composio: true,
        connectorTools: { gmail: { tools: ["GMAIL_SEND_EMAIL"] } },
        outbound: { policy: "allow" },
      })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const call = async (frame: unknown, bearer = token) => {
        const response = await fetch(`${BASE}/api/internal/connectors/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
          body: JSON.stringify(frame),
        });
        return { status: response.status, body: await response.json() as any };
      };
      const direct = (name: string) => call({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name, arguments: {} } });
      const multi = (tools: unknown[]) => call({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools, sync_response_to_workbench: false } },
      });

      const allowed = await direct("GMAIL_SEND_EMAIL");
      expect(allowed.status).toBe(200);
      expect(allowed.body.result.content[0].text).toBe("relay-ok");
      expect(relayed().at(-1)).toEqual({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "GMAIL_SEND_EMAIL", arguments: {} },
      });

      const batched = await multi([{ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} }]);
      expect(batched.body.result.content[0].text).toBe("relay-ok");

      const held = relayed().length;
      const refused = await direct("GMAIL_FETCH_EMAILS");
      expect(refused.status).toBe(200);
      expect(refused.body.id).toBe(11);
      expect(refused.body.result.isError).toBe(true);
      expect(refused.body.result.content[0].text).toContain("GMAIL_FETCH_EMAILS");
      expect(refused.body.result.content[0].text).toContain("Ask the person");
      expect(relayed().length).toBe(held);

      const other = await direct("SLACK_POST_MESSAGE");
      expect(other.body.result.isError).toBe(true);
      expect(other.body.result.content[0].text).toContain("SLACK_POST_MESSAGE");

      const mixed = await multi([
        { tool_slug: "GMAIL_SEND_EMAIL", arguments: {} },
        { tool_slug: "SLACK_POST_MESSAGE", arguments: {} },
      ]);
      expect(mixed.body.result.isError).toBe(true);
      expect(mixed.body.result.content[0].text).toContain("SLACK_POST_MESSAGE");
      expect(relayed().length).toBe(held);

      await direct("COMPOSIO_SEARCH_TOOLS");
      await direct("GMAIL_MANAGE_CONNECTIONS");
      expect(relayed().length).toBe(held + 2);

      expect(JSON.stringify(refused.body)).not.toContain("GMAIL_SEND_EMAIL");

      const legacy = (await api("POST", "/api/bots")).body.bot;
      try {
        expect((await api("PATCH", `/api/bots/${legacy.id}`, {
          composio: true,
          approvalMode: "ask",
          outbound: { policy: "allow" },
        })).status).toBe(200);
        const legacyToken = await mintTestCapability(BASE, legacy.id, legacy.threadId, { kind: "connectors" });
        const legacyCall = await call(
          { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "SLACK_POST_MESSAGE", arguments: {} } },
          legacyToken,
        );
        expect(legacyCall.body.result.content[0].text).toBe("relay-ok");
        const beforeOpaque = relayed().length;
        const legacyMalformed = call(
          { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ arguments: {} }] } } },
          legacyToken,
        );
        let card: any;
        await expect.poll(async () => {
          const messages: any[] = (await api("GET", `/api/threads/${legacy.threadId}/messages?limit=100`)).body.messages;
          card = messages.findLast((row) => row.card?.outboundRequest && !row.card.answered);
          return Boolean(card);
        }, { timeout: 5_000 }).toBe(true);
        expect(relayed()).toHaveLength(beforeOpaque);
        expect((await api("POST", `/api/threads/${legacy.threadId}/respond`, {
          requestId: card.card.requestId, behavior: "deny",
        })).status).toBe(200);
        expect((await legacyMalformed).body.result.isError).toBe(true);
        expect(relayed()).toHaveLength(beforeOpaque);
      } finally {
        await api("DELETE", `/api/bots/${legacy.id}`);
      }

      const rows = await waitForConnectorRows(
        (row) => row.botId === legacy.id && row.source === "connector-scope" && row.decision === "auto-approved",
      );
      const allowRows = rows.filter((row) => row.source === "connector-scope" && row.decision === "auto-approved");
      expect(allowRows.some((row) => row.botId === bot.id && row.tool === "GMAIL_SEND_EMAIL" && row.rule === "connectorTools.gmail")).toBe(true);
      expect(allowRows.some((row) => row.botId === legacy.id && row.tool === "SLACK_POST_MESSAGE" && row.rule === "composio")).toBe(true);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("refuses MULTI_EXECUTE shapes it cannot read and writes connector-scope denial rows", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    connectorRelayCalls.length = 0;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        composio: true,
        connectorTools: { gmail: { tools: "*" } },
      })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const call = async (frame: unknown) => {
        const response = await fetch(`${BASE}/api/internal/connectors/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify(frame),
        });
        return { status: response.status, body: await response.json() as any };
      };

      const malformed = await call({
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ arguments: {} }], sync_response_to_workbench: false } },
      });
      expect(malformed.status).toBe(200);
      expect(malformed.body.result.isError).toBe(true);
      expect(malformed.body.result.content[0].text).toContain("COMPOSIO_MULTI_EXECUTE_TOOL");

      const missing = await call({
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { sync_response_to_workbench: true } },
      });
      expect(missing.body.result.isError).toBe(true);
      // A name that is not a tool name at all cannot be read; a lower-case one is read as Composio reads it, so an app
      // the bot was not granted is refused under its usual name.
      const unreadable = await call({ jsonrpc: "2.0", id: 33, method: "tools/call", params: { name: "gmail send email", arguments: {} } });
      expect(unreadable.body.result.isError).toBe(true);
      const lowercase = await call({ jsonrpc: "2.0", id: 34, method: "tools/call", params: { name: "slack_post_message", arguments: {} } });
      expect(lowercase.body.result.isError).toBe(true);

      expect(connectorRelayCalls).toHaveLength(0);
      expect(malformed.body.result.content[0].text).toContain("Ask the person");

      const rows = await waitForConnectorRows(
        (row) => row.botId === bot.id && row.source === "connector-scope" && row.decision === "auto-denied" && row.tool === "SLACK_POST_MESSAGE",
      );
      const denyRows = rows.filter((row) => row.botId === bot.id && row.source === "connector-scope" && row.decision === "auto-denied");
      expect(denyRows.some((row) => row.tool === "COMPOSIO_MULTI_EXECUTE_TOOL" && (row.summary ?? "").includes("tool_slug"))).toBe(true);
      expect(denyRows.some((row) => row.tool === "COMPOSIO_MULTI_EXECUTE_TOOL" && (row.summary ?? "").includes("no tools"))).toBe(true);
      expect(denyRows.some((row) => row.tool === "gmail send email")).toBe(true);
      expect(denyRows.some((row) => row.tool === "SLACK_POST_MESSAGE"), "refused as the tool Composio would run").toBe(true);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("validates connector grant patches against connected services and the catalog", async () => {
    // Project mode: the stub serves gmail and slack (active accounts) and a catalog of exactly those two.
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    fx.connectorAccounts = [
      { id: "ca_gmail", status: "ACTIVE", toolkit: { slug: "gmail" } },
      { id: "ca_slack", status: "ACTIVE", toolkit: { slug: "slack" } },
      { id: "ca_customcrm", status: "ACTIVE", toolkit: { slug: "customcrm" } },
    ];
    fx.connectorCatalogToolkits = [
      { slug: "gmail", name: "Gmail" },
      { slug: "slack", name: "Slack" },
    ];
    const patch = (connectorTools: unknown) => api("PATCH", "/api/bots/" + bot.id, { connectorTools });
    try {
      expect((await patch({ gmail: { tools: ["GMAIL_SEND_EMAIL"] }, slack: { tools: "*" } })).status).toBe(200);
      expect((await patch({ notion: { tools: ["NOTION_CREATE_PAGE"] } })).body.error).toMatch(/not connected: notion/);
      expect((await patch({ gmail: { tools: ["SLACK_POST_MESSAGE"] } })).body.error).toMatch(
        /another service: SLACK_POST_MESSAGE/,
      );
      // customcrm is connected but absent from the live catalog walk.
      expect((await patch({ customcrm: { tools: ["CUSTOMCRM_LOG_CALL"] } })).body.error).toMatch(
        /missing from the connected-apps catalog: customcrm/,
      );
      expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
      expect((await patch({ linear: { tools: ["LINEAR_CREATE_TICKET"] } })).status).toBe(200);
    } finally {
      fx.connectorAccounts = [];
      fx.connectorCatalogToolkits = [];
      await api("PUT", "/api/config", { composio: { apiKey: "" } });
      await api("DELETE", "/api/bots/" + bot.id);
    }
  });

  it.each([
    ["direct", false], ["room", false], ["direct", true], ["room", true],
  ] as const)("rechecks memory policy after connector validation when a %s turn starts (enabled=%s)", async (kind, enabled) => {
    const gate = deferredGate();
    let botId = "";
    let roomId = "";
    let pending: ReturnType<typeof api> | undefined;
    try {
      expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
      const created = await api("POST", "/api/bots", { name: "Memory policy race", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
      expect(created.status).toBe(201);
      botId = created.body.bot.id;
      expect((await api("PATCH", `/api/bots/${botId}`, { computer: "off", composio: false, memoryEnabled: !enabled })).status).toBe(200);
      if (kind === "room") {
        const room = await api("POST", "/api/groups", { name: "Memory policy race", memberIds: [botId] });
        expect(room.status).toBe(201);
        roomId = room.body.group.id;
        expect((await api("PATCH", `/api/groups/${roomId}/setup`, { action: "skip" })).status).toBe(200);
      }
      fx.connectorAccountsGate = gate;
      pending = api("PATCH", `/api/bots/${botId}`, { memoryEnabled: enabled, connectorTools: { gmail: { tools: "*" } } });
      await Promise.race([
        gate.entered,
        pending.then(({ status }) => { throw new Error(`memory patch returned ${status} before connector validation was held`); }),
      ]);
      rmSync(fakeClaudeDump, { force: true });
      const route = kind === "room" ? `/api/groups/${roomId}/messages` : `/api/bots/${botId}/messages`;
      expect((await api("POST", route, { text: "hold the memory policy turn" })).status).toBe(202);
      await readJsonFileWhenReady(fakeClaudeDump);
      gate.release();
      const blocked = await pending;
      pending = undefined;
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toMatch(/stop this bot's turn before changing its memory setting/);
      const current = (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: { id: string }) => bot.id === botId);
      expect(current.memoryEnabled).toBe(!enabled);
      expect(current.connectorTools).toBeUndefined();
      expect((await api("PATCH", `/api/bots/${botId}`, { memoryEnabled: !enabled })).status).toBe(200);
    } finally {
      gate.release();
      fx.connectorAccountsGate = null;
      await pending?.catch(() => undefined);
      if (roomId) await api("POST", `/api/groups/${roomId}/interrupt`, {}).catch(() => undefined);
      if (botId) {
        await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
        await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: { id: string }) => bot.id === botId)?.busy,
          { timeout: 5_000 }).toBe(false).catch(() => undefined);
      }
      if (roomId) await api("DELETE", `/api/groups/${roomId}`).catch(() => undefined);
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { composio: { apiKey: "" } });
      rmSync(fakeClaudeDump, { force: true });
    }
  });

  it("tells the person when an oversized connector allowlist leaves tools/list unfiltered", async () => {
    let botId = "";
    try {
      expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
      const created = await api("POST", "/api/bots", { name: "Oversized app grants", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
      expect(created.status).toBe(201);
      const bot = created.body.bot;
      botId = bot.id;
      const names = Array.from({ length: 500 }, (_, index) => "GMAIL_TOOL_" + String(index).padStart(3, "0") + "_WITH_" + "A_LONG_DESCRIPTOR_".repeat(6));
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", composio: true, connectorTools: { gmail: { tools: names } } })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBe(202);
      await expect.poll(async () => {
        const messages = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages;
        return messages.filter((message: { tool?: { name?: string } }) => message.tool?.name?.includes("app allowlist is too large"));
      }, { timeout: 15_000 }).toHaveLength(1);
      const messages = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages;
      const warning = messages.find((message: { tool?: { name?: string } }) => message.tool?.name?.includes("app allowlist is too large"));
      expect(warning.tool).toMatchObject({ ok: true, nameCode: "chat.notice.appAllowlistOversized" });
      expect(warning.tool.name).toContain(bot.name);
      expect(warning.tool.name).toContain("permissions are still enforced on every call");
    } finally {
      if (botId) {
        await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
        await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      }
      await api("PUT", "/api/config", { composio: { apiKey: "" } });
    }
  });

  it("says nothing about an oversized allowlist when the tool selection refuses the app server", async () => {
    let botId = "";
    try {
      expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
      const created = await api("POST", "/api/bots", { name: "Refused app grants", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
      expect(created.status).toBe(201);
      const bot = created.body.bot;
      botId = bot.id;
      const names = Array.from({ length: 500 }, (_, index) => "GMAIL_TOOL_" + String(index).padStart(3, "0") + "_WITH_" + "A_LONG_DESCRIPTOR_".repeat(6));
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", composio: true, connectorTools: { gmail: { tools: names } }, toolScope: { deny: ["mcp:composio:*", "mcp:own_apps:*"] } })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBe(202);
      // The engine is launched after the notice is written, so its launch settles the question.
      const launched = await readJsonFileWhenReady<{ mcpConfig?: { mcpServers?: Record<string, unknown> } }>(fakeClaudeDump, 15_000);
      expect(Object.keys(launched.mcpConfig?.mcpServers ?? {})).not.toContain("composio");
      const messages = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages;
      expect(messages.filter((message: { tool?: { name?: string } }) => message.tool?.name?.includes("app allowlist is too large"))).toEqual([]);
    } finally {
      if (botId) {
        await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
        await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      }
      rmSync(fakeClaudeDump, { force: true });
      await api("PUT", "/api/config", { composio: { apiKey: "" } });
    }
  });

  it("serves the grant editor's tool inventory grouped by service", async () => {
    // Broker mode: clear any project key an earlier test left behind.
    expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
    const response = await api("GET", "/api/connectors/tools");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      configured: true,
      services: {
        gmail: [
          { name: "GMAIL_FETCH_EMAILS", description: "Fetch emails" },
          { name: "GMAIL_SEND_EMAIL", description: "Send an email" },
        ],
        slack: [{ name: "SLACK_POST_MESSAGE", description: "a".repeat(240) }],
        // Email's and iCloud Calendar's tools are listed wherever they can be connected here, so grants can be set before connecting.
        email: EMAIL_TOOLS.map(({ name, description }) => ({ name, description })),
        icloudcalendar: ICLOUD_CALENDAR_TOOLS.map(({ name, description }) => ({ name, description })),
      },
    });
  });

  it.skipIf(process.platform === "win32")("stores the credentials file with owner-only permissions", () => {
    expect(statSync(join(home, ".openmausbot", "config.json")).mode & 0o777).toBe(0o600);
  });

  it("stores and echoes the user profile (not write-only, unlike keys)", async () => {
    const put = await api("PUT", "/api/config", { profile: { name: "Ada Lovelace", email: "Ada@Example.com" } });
    expect(put.status).toBe(200);
    expect(put.body.profile).toEqual({ name: "Ada Lovelace", email: "Ada@Example.com", aboutMe: "" });

    const after = await api("GET", "/api/config");
    expect(after.body.profile).toEqual({ name: "Ada Lovelace", email: "Ada@Example.com", aboutMe: "" });
  });
});

