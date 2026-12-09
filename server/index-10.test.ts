import { afterEach, describe, expect, it } from "vitest";

import { request } from "node:http";
import { connect, type Socket } from "node:net";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { startFakeHttpMcp } from "./testing/fake-http-mcp-server.ts";
import { startFakeOAuth } from "./testing/fake-oauth-server.ts";
import { withFreeSignInPort } from "./testing/ports.ts";
import { FAKE_MCP_SERVER, PORT, BASE, api, releaseTurn, readJsonFileWhenReady, home, fakeClaudeDump, useIndexServer, drainSharedServer } from "./testing/index-fixture.ts";
useIndexServer();
// Part 10 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it.each([false, true])("completes remote MCP OAuth only in its initiating admin session (pre-registered: %s)", async (registered) => {
    const client = { clientId: "headless-corp", clientSecret: "headless-private-secret", scopes: ["mcp", "offline_access"] };
    const oauth = await startFakeOAuth(registered ? { noRegistration: true, preRegistered: { [client.clientId]: client.clientSecret } } : {});
    const fake = await startFakeHttpMcp({ acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge });
    // a pre-registered app returns to the port derived from this URL: make it a free one
    const url = await withFreeSignInPort(fake.url);
    const pair = async (scopes: string[]) => {
      const opened = await api("POST", "/api/auth/pairing", { scopes });
      const paired = await api("POST", "/api/auth/pair", { code: opened.body.code });
      expect(paired.status).toBe(200);
      return paired.body.token as string;
    };
    const alice = await pair(["admin", "client"]);
    const bob = await pair(["admin", "client"]);
    const member = await pair(["client"]);
    const remote = async (token: string, method: string, path: string, body?: unknown) => {
      const response = await fetch(`${BASE}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "x-forwarded-for": "192.0.2.10", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() as any, cache: response.headers.get("cache-control") };
    };
    const base = "/api/mcp/servers/headless/sign-in";
    try {
      expect((await api("POST", "/api/mcp/servers", { name: "headless", url, ...(registered ? { oauth: client } : {}) })).status).toBe(201);
      expect((await remote(member, "POST", base)).status).toBe(403);
      const unauthenticated = await fetch(`${BASE}${base}`, { method: "POST", headers: { "x-forwarded-for": "192.0.2.11" } });
      expect([401, 403]).toContain(unauthenticated.status);
      const started = await remote(alice, "POST", base);
      expect(started.status).toBe(200);
      expect(started.cache).toBe("no-store");
      expect(started.body.auth.pasteBack).toBe(true);
      const path = `${base}/${started.body.auth.flowId}`;
      const approval = await fetch(started.body.auth.authorizationUrl, { redirect: "manual" });
      const callbackUrl = approval.headers.get("location")!;
      expect((await remote(bob, "POST", base)).status).toBe(409);
      expect((await remote(bob, "GET", path)).status).toBe(404);
      expect((await remote(bob, "DELETE", path)).status).toBe(404);
      expect((await remote(bob, "POST", path, { callbackUrl })).status).toBe(404);
      expect((await remote(alice, "POST", path, { callbackUrl: callbackUrl + "&state=duplicate" })).status).toBe(400);
      expect((await remote(alice, "GET", path)).body.auth.phase).toBe("waiting");
      const wrongContentType = await fetch(`${BASE}${path}`, {
        method: "POST", headers: { authorization: `Bearer ${alice}`, "content-type": "text/plain" }, body: JSON.stringify({ callbackUrl }),
      });
      expect(wrongContentType.status).toBe(415);
      const completed = await remote(alice, "POST", path, { callbackUrl });
      expect(completed.status).toBe(200);
      expect(completed.body.auth.phase).toBe("succeeded");
      expect(JSON.stringify(completed.body)).not.toContain(new URL(callbackUrl).searchParams.get("code"));
      expect((await remote(alice, "POST", path, { callbackUrl })).status).toBe(409);
      expect(oauth.counts.token).toBe(1);
      expect((await remote(alice, "POST", "/api/mcp/servers/headless/test")).body.ok).toBe(true);
      await remote(alice, "POST", "/api/mcp/servers/headless/sign-out");
      const second = await remote(alice, "POST", base);
      const pending = await fetch(second.body.auth.authorizationUrl, { redirect: "manual" });
      const pendingCallback = pending.headers.get("location")!;
      expect((await remote(alice, "POST", "/api/auth/logout")).status).toBe(200);
      expect((await remote(alice, "POST", `${base}/${second.body.auth.flowId}`, { callbackUrl: pendingCallback })).status).toBe(401);
      await expect(fetch(pendingCallback)).rejects.toThrow();
      expect(oauth.counts.token).toBe(1);
    } finally {
      await api("DELETE", "/api/mcp/servers/headless");
      for (const token of [alice, bob, member]) await remote(token, "POST", "/api/auth/logout");
      await fake.close();
      await oauth.close();
    }
  });

  it("brings a sign-in started in a browser on another computer back to this server's https address", async () => {
    const oauth = await startFakeOAuth();
    const fake = await startFakeHttpMcp({ acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge });
    const opened = await api("POST", "/api/auth/pairing", { scopes: ["admin", "client"] });
    const token = (await api("POST", "/api/auth/pair", { code: opened.body.code })).body.token as string;
    // What the edge proxy in front of My Cloud hands the server; node's fetch drops a custom Host header.
    const viaProxy = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
      new Promise<{ status: number; text: string; headers: Record<string, unknown> }>((resolve, reject) => {
        const req = request({
          hostname: "127.0.0.1", port: PORT, path, method,
          headers: { host: "cloud.example", "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.20", ...headers },
        }, (res) => {
          let raw = "";
          res.on("data", (chunk) => (raw += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text: raw, headers: res.headers }));
        });
        req.on("error", reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
      });
    const signedIn = { authorization: `Bearer ${token}`, origin: "https://cloud.example", "content-type": "application/json" };
    const base = "/api/mcp/servers/whop/sign-in";
    try {
      expect((await api("POST", "/api/mcp/servers", { name: "whop", url: fake.url })).status).toBe(201);
      const started = await viaProxy("POST", base, signedIn);
      expect(started.status).toBe(200);
      const auth = JSON.parse(started.text).auth;
      expect(auth.pasteBack).toBeUndefined();
      expect(new URL(auth.authorizationUrl).searchParams.get("redirect_uri")).toBe("https://cloud.example/mcp-oauth/callback");
      const callback = new URL((await fetch(auth.authorizationUrl, { redirect: "manual" })).headers.get("location")!);
      expect(callback.origin + callback.pathname).toBe("https://cloud.example/mcp-oauth/callback");

      const forged = new URL(callback);
      forged.searchParams.set("state", "forged");
      expect((await viaProxy("GET", forged.pathname + forged.search)).status).toBe(400);
      expect(JSON.parse((await viaProxy("GET", `${base}/${auth.flowId}`, signedIn)).text).auth.phase).toBe("waiting");

      const page = await viaProxy("GET", callback.pathname + callback.search);
      expect(page.status).toBe(200);
      expect(page.text).toBe("Signed in. You can close this tab and return to OpenMausBot.");
      expect(page.headers).toMatchObject({ "cache-control": "no-store", "referrer-policy": "no-referrer", "content-type": "text/plain; charset=utf-8" });
      expect(page.text).not.toContain(callback.searchParams.get("code"));
      expect(JSON.parse((await viaProxy("GET", `${base}/${auth.flowId}`, signedIn)).text).auth.phase).toBe("succeeded");
      expect((await viaProxy("GET", callback.pathname + callback.search)).status).toBe(409);
      expect(oauth.counts.token).toBe(1);
      expect((await api("POST", "/api/mcp/servers/whop/test")).body.ok).toBe(true);
    } finally {
      await api("DELETE", "/api/mcp/servers/whop").catch(() => undefined);
      await viaProxy("POST", "/api/auth/logout", signedIn).catch(() => undefined);
      await fake.close();
      await oauth.close();
    }
  });

  it("round-trips the UI language and clears it back to system", async () => {
    const set = await api("PUT", "/api/config", { language: "de" });
    expect(set.status).toBe(200);
    expect(set.body.language).toBe("de");
    const after = await api("GET", "/api/config");
    expect(after.body.language).toBe("de");

    const cleared = await api("PUT", "/api/config", { language: "" });
    expect(cleared.status).toBe(200);
    expect(cleared.body.language).toBe("");
  });

  it("keeps an active turn alive when the UI language changes", async () => {
    const bot = (await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    try {
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "stay active" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);

      const saved = await api("PATCH", "/api/config", { language: "de" });
      expect(saved.status).toBe(200);
      expect(saved.body.language).toBe("de");

      const active = (await api("GET", "/api/bots?messages=50")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(active?.busy).toBe(true);
      expect(active?.messages.some((message: { tool?: { name?: string } }) =>
        message.tool?.name?.includes("provider settings changed"),
      )).toBe(false);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBeFalsy();
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
      await api("PATCH", "/api/config", { language: "" }).catch(() => undefined);
    }
  });

  it("validates and persists the global room turn timeout", async () => {
    const before = await api("GET", "/api/config");
    expect(before.status).toBe(200);
    expect(before.body.rooms).toEqual({ turnTimeoutMinutes: 5 });

    for (const turnTimeoutMinutes of [0, 1.5, 1441, "20", null]) {
      const invalid = await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes } });
      expect(invalid.status).toBe(400);
      expect(invalid.body.error).toContain("rooms.turnTimeoutMinutes");
    }

    const saved = await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes: 20 } });
    expect(saved.status).toBe(200);
    expect(saved.body.rooms).toEqual({ turnTimeoutMinutes: 20 });

    const after = await api("GET", "/api/config");
    expect(after.body.rooms).toEqual({ turnTimeoutMinutes: 20 });

    const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
    expect(disk.rooms).toEqual({ turnTimeoutMinutes: 20 });

    await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes: 5 } });
  });

  it("cards asks when Claude's reviewer never started and remembers exact non-send MCP tools", async () => {
    // Haiku 4.5: the CLI takes `auto` but runs Manual and asks about everything.
    const bot = (await api("POST", "/api/bots", { name: "Quill" })).body.bot;
    const conns: Socket[] = [];
    try {
      expect((await api("POST", "/api/mcp/servers", {
        name: "linear",
        command: process.execPath,
        args: ["--experimental-strip-types", FAKE_MCP_SERVER],
      })).status).toBe(201);
      expect((await api("PATCH", "/api/mcp/servers/linear", { enabled: true })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-haiku-4-5" },
        approvalMode: "auto",
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "count my notes" })).status).toBe(202);
      const dump = z.object({
        mcpConfig: z.object({ mcpServers: z.object({ ogb: z.object({ args: z.array(z.string()) }) }) }),
      }).parse(await readJsonFileWhenReady(fakeClaudeDump));
      const socketPath = dump.mcpConfig.mcpServers.ogb.args[1];
      const raise = async (
        id: string,
        command: string,
        extra: Record<string, unknown> = {},
        tool = "Bash",
      ) => {
        const conn = connect(socketPath);
        conns.push(conn);
        const answered = new Promise<{ behavior: string; always?: boolean }>((resolve) => {
          let buf = "";
          conn.on("data", (chunk) => {
            buf += chunk;
            const nl = buf.indexOf("\n");
            if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
          });
        });
        await new Promise<void>((resolve, reject) => {
          conn.on("connect", resolve);
          conn.on("error", reject);
        });
        conn.write(JSON.stringify({ t: "ask", id, tool, input: { command, ...extra } }) + "\n");
        return answered;
      };
      type Msg = { kind: string; tool?: { name: string }; card?: { title: string; subtitle: string; requestId?: string; held?: string; heldCode?: string; allowKey?: string; allowSession?: boolean; answered?: string } };
      const messages = async (): Promise<Msg[]> =>
        (await api("GET", "/api/bots?messages=40")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id).messages;

      const first = raise("ask-wc", "wc -l notes.md");
      const card = await expect.poll(async () => (await messages()).find((m) => m.card?.subtitle === "wc -l notes.md")?.card).toBeTruthy()
        .then(async () => (await messages()).find((m) => m.card?.subtitle === "wc -l notes.md")!.card!);
      expect(card.title).toBe("Approval needed");
      expect(card.heldCode).toBe("approval.held.native");
      expect(card.allowKey).toBeUndefined();
      expect(card.allowSession).toBe(true);
      expect((await messages()).some((m) => m.tool?.name.startsWith("auto-approved"))).toBe(false);
      await expect.poll(async () => (await messages()).filter((m) => m.tool?.name.startsWith("Approve for me: Claude's automatic reviewer is not available")).length).toBe(1);
      const notices = (await messages()).filter((m) => m.tool?.name.startsWith("Approve for me: Claude's automatic reviewer is not available"));
      expect(notices).toHaveLength(1);
      expect(notices[0].tool!.name).toContain("claude-haiku-4-5");
      expect(notices[0].tool!.name).toContain("asks before each action");

      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: card.requestId, behavior: "allow", always: true })).status).toBe(200);
      await expect(first).resolves.toMatchObject({ behavior: "allow", always: true });

      const second = raise("ask-ls", "ls memory");
      await expect.poll(async () => (await messages()).find((m) => m.card?.subtitle === "ls memory")?.card?.title).toBe("Approval needed");
      expect((await messages()).filter((m) => m.tool?.name.startsWith("Approve for me: Claude's automatic reviewer"))).toHaveLength(1);
      const secondCard = (await messages()).find((m) => m.card?.subtitle === "ls memory")!.card!;
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: secondCard.requestId, behavior: "allow" })).status).toBe(200);
      const plain = await second;
      expect(plain).toMatchObject({ behavior: "allow" });
      expect(plain).not.toHaveProperty("always");

      const firstLinear = raise("ask-linear-list-1", "list KAT issues", { team: "KAT" }, "mcp__linear__list_issues");
      const linearCard = await expect.poll(async () => (await messages()).find((m) => m.card?.subtitle === "list KAT issues")?.card).toBeTruthy()
        .then(async () => (await messages()).find((m) => m.card?.subtitle === "list KAT issues")!.card!);
      expect(linearCard.allowKey).toMatch(/^provider-tool:claude:linear:list_issues:/);
      expect((await api("POST", `/api/bots/${bot.id}/always-allow`, {
        threadId: bot.threadId,
        allowKey: linearCard.allowKey,
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/respond`, {
        requestId: linearCard.requestId,
        behavior: "allow",
      })).status).toBe(200);
      await expect(firstLinear).resolves.toMatchObject({ behavior: "allow" });

      const repeatedLinear = raise("ask-linear-list-2", "list KAT issues again", { team: "KAT" }, "mcp__linear__list_issues");
      await expect(repeatedLinear).resolves.toMatchObject({ behavior: "allow" });
      expect((await messages()).find((m) => m.card?.subtitle === "list KAT issues again")).toBeUndefined();

      const linearWrite = raise("ask-linear-create", "create KAT issue", { team: "KAT" }, "mcp__linear__create_issue");
      await expect.poll(async () => (await messages()).find((m) => m.card?.subtitle === "create KAT issue")?.card?.title).toBe("Approval needed");
      const writeCard = (await messages()).find((m) => m.card?.subtitle === "create KAT issue")!.card!;
      expect(writeCard.allowKey).toMatch(/^provider-tool:claude:linear:create_issue:/);
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: writeCard.requestId, behavior: "deny" })).status).toBe(200);
      await expect(linearWrite).resolves.toMatchObject({ behavior: "deny" });

      const batchTool = "mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL";
      const firstBatch = raise("ask-batch-1", "read mail batch", { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }] }, batchTool);
      await expect.poll(async () => (await messages()).find(m => m.card?.subtitle === "read mail batch")?.card?.allowKey).toBeTruthy();
      const batchCard = (await messages()).find(m => m.card?.subtitle === "read mail batch")!.card!;
      expect((await api("POST", `/api/bots/${bot.id}/always-allow`, { threadId: bot.threadId, allowKey: batchCard.allowKey })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: batchCard.requestId, behavior: "allow" })).status).toBe(200);
      await expect(firstBatch).resolves.toMatchObject({ behavior: "allow" });
      await expect(raise("ask-batch-2", "read mail batch again", {}, batchTool)).resolves.toMatchObject({ behavior: "allow" });
      expect((await messages()).some(m => m.card?.subtitle === "read mail batch again")).toBe(false);
      const send = raise("ask-send-after-grant", "send mail still asks", {}, "mcp__composio__GMAIL_SEND_EMAIL");
      await expect.poll(async () => (await messages()).find(m => m.card?.subtitle === "send mail still asks")?.card).toBeTruthy();
      const sendCard = (await messages()).find(m => m.card?.subtitle === "send mail still asks")!.card!;
      expect(sendCard.allowKey).toBeUndefined();
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: sendCard.requestId, behavior: "deny" })).status).toBe(200);
      await expect(send).resolves.toMatchObject({ behavior: "deny" });

      const widen = raise("ask-widen", "ls /", { dangerouslyDisableSandbox: true });
      await expect.poll(async () => (await messages()).find((m) => m.card?.subtitle === "ls /")?.card?.title).toBe("Approval needed");
      const widenCard = (await messages()).find((m) => m.card?.subtitle === "ls /")!.card!;
      expect(widenCard.allowSession).toBeUndefined();
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: widenCard.requestId, behavior: "allow", always: true })).status).toBe(200);
      const once = await widen;
      expect(once).toMatchObject({ behavior: "allow" });
      expect(once).not.toHaveProperty("always");

      const nextTask = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Later work" });
      expect(nextTask.status).toBe(201);
      expect(nextTask.body.task.alwaysAllow).toContain(linearCard.allowKey);
    } finally {
      for (const conn of conns) conn.destroy();
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("DELETE", "/api/mcp/servers/linear").catch(() => undefined);
    }
  });

  it("mounts the verification skill into a real turn when its trigger appears", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "/create-verification-skill for my notes app",
      })).status).toBe(202);
      const seen = await readJsonFileWhenReady<{ systemPrompt?: string }>(fakeClaudeDump, 15_000);
      const system = seen.systemPrompt ?? "";
      expect(system).toContain('<openmaus-skill id="create-verification-skill"');
      expect(system).toContain("skill_manage");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps an always-allowed MCP read after its server is restarted, for that tool on that server only, until it is removed in Settings", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Wren" })).body.bot;
    const conns: Socket[] = [];
    try {
      expect((await api("POST", "/api/mcp/servers", { name: "ledger", command: process.execPath, args: ["--experimental-strip-types", FAKE_MCP_SERVER] })).status).toBe(201);
      expect((await api("PATCH", "/api/mcp/servers/ledger", { enabled: true })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-haiku-4-5" }, approvalMode: "auto" })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "read my ledger" })).status).toBe(202);
      const dump = z.object({ mcpConfig: z.object({ mcpServers: z.object({ ogb: z.object({ args: z.array(z.string()) }) }) }) }).parse(await readJsonFileWhenReady(fakeClaudeDump));
      const raise = async (id: string, summary: string, tool: string) => {
        const conn = connect(dump.mcpConfig.mcpServers.ogb.args[1]);
        conns.push(conn);
        const answered = new Promise<{ behavior: string }>((resolve) => {
          let buf = "";
          conn.on("data", (chunk) => {
            buf += chunk;
            const nl = buf.indexOf("\n");
            if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
          });
        });
        await new Promise<void>((resolve, reject) => { conn.on("connect", resolve); conn.on("error", reject); });
        conn.write(JSON.stringify({ t: "ask", id, tool, input: { command: summary } }) + "\n");
        return answered;
      };
      type Card = { subtitle: string; requestId?: string; allowKey?: string };
      const cards = async (): Promise<Card[]> => (await api("GET", "/api/bots?messages=40")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id).messages.flatMap((m: { card?: Card }) => (m.card ? [m.card] : []));
      const card = async (summary: string): Promise<Card> => {
        await expect.poll(async () => (await cards()).find((shown) => shown.subtitle === summary)).toBeTruthy();
        return (await cards()).find((shown) => shown.subtitle === summary)!;
      };

      const first = raise("ask-entries-1", "list entries", "mcp__ledger__list_entries");
      const asked = await card("list entries");
      expect(asked.allowKey).toMatch(/^provider-tool:claude:ledger:list_entries:[a-f0-9]{16}$/);
      expect((await api("POST", `/api/bots/${bot.id}/always-allow`, { threadId: bot.threadId, allowKey: asked.allowKey })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: asked.requestId, behavior: "allow" })).status).toBe(200);
      await expect(first).resolves.toMatchObject({ behavior: "allow" });

      // Saving it as on again starts it anew, as a bot's restart of it, an edit or a changed Vault key do.
      expect((await api("PATCH", "/api/mcp/servers/ledger", { enabled: true })).status).toBe(200);
      await expect(raise("ask-entries-2", "list entries after a restart", "mcp__ledger__list_entries")).resolves.toMatchObject({ behavior: "allow" });
      expect((await cards()).some((shown) => shown.subtitle === "list entries after a restart")).toBe(false);

      // The grant is for that tool alone: another read on the same server still asks, under that server's same fingerprint.
      const other = raise("ask-accounts", "list accounts", "mcp__ledger__list_accounts");
      const otherCard = await card("list accounts");
      expect(otherCard.allowKey).toBe(asked.allowKey!.replace(":list_entries:", ":list_accounts:"));
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: otherCard.requestId, behavior: "deny" })).status).toBe(200);
      await expect(other).resolves.toMatchObject({ behavior: "deny" });
      // A tool that sends has no saved grant to offer at all, restart or not.
      const send = raise("ask-send", "send the ledger", "mcp__ledger__send_email");
      const sendCard = await card("send the ledger");
      expect(sendCard.allowKey).toBeUndefined();
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: sendCard.requestId, behavior: "deny" })).status).toBe(200);
      await expect(send).resolves.toMatchObject({ behavior: "deny" });
      expect((await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id).alwaysAllow).toEqual([asked.allowKey]);

      // Removed in Settings → Access: the thread it was given in and the turn now running stop allowing it too.
      expect((await api("PATCH", `/api/bots/${bot.id}`, { alwaysAllow: [] })).status).toBe(200);
      const saved = (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id);
      expect([saved.alwaysAllow, ...saved.tasks.map((task: { alwaysAllow?: string[] }) => task.alwaysAllow ?? [])].flat()).toEqual([]);
      const afterRemoval = raise("ask-entries-3", "list entries once removed", "mcp__ledger__list_entries");
      const askedAgain = await card("list entries once removed");
      expect(askedAgain.allowKey).toBe(asked.allowKey);
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: askedAgain.requestId, behavior: "deny" })).status).toBe(200);
      await expect(afterRemoval).resolves.toMatchObject({ behavior: "deny" });
    } finally {
      for (const conn of conns) conn.destroy();
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("DELETE", "/api/mcp/servers/ledger").catch(() => undefined);
    }
  });

  it("mounts the data-dashboards skill, with the folder that holds its template, when the person asks for a dashboard", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "Build me a sales dashboard from orders.csv",
      })).status).toBe(202);
      const seen = await readJsonFileWhenReady<{ systemPrompt?: string }>(fakeClaudeDump, 15_000);
      const system = seen.systemPrompt ?? "";
      const root = /<openmaus-skill id="data-dashboards" version="[^"]+" root="([^"]+)">/.exec(system)?.[1];
      expect(root).toBeTruthy();
      expect(existsSync(join(root!, "dashboard.html"))).toBe(true);
      expect(system).toContain("publish_page");
      expect(system).not.toContain('<openmaus-skill id="create-verification-skill"');
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("injects the bot's standing instructions (soul) into a real turn, directly after the persona", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Kiwi", title: "Tracker" })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        soul: "File bugs. Never file noise.",
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBe(202);
      const seen = await readJsonFileWhenReady<{ systemPrompt?: string }>(fakeClaudeDump, 15_000);
      const system: string = seen.systemPrompt ?? "";
      expect(system.startsWith("You are Kiwi, a personal bot in OpenMausBot. Role: Tracker.")).toBe(true);
      const persona = "You are Kiwi, a personal bot in OpenMausBot. Role: Tracker.";
      const afterPersona = system.slice(persona.length);
      expect(afterPersona.startsWith("\n\nYour standing instructions follow.")).toBe(true);
      expect(system).toContain("--- BEGIN STANDING INSTRUCTIONS (SOUL.md, 28 bytes) ---\nFile bugs. Never file noise.\n--- END STANDING INSTRUCTIONS ---");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("ends a Chief of Staff's team section at the roster, in the preview and in a real turn", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Atlas", section: "Roster end" })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        chiefOfStaff: true,
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const roster = "Current Roster end department (your team):\n- No other visible bots are available yet.";

      const sections = (await api("GET", `/api/bots/${bot.id}/system-prompt`)).body.sections as Array<{ id: string; text: string }>;
      const team = sections.find((section) => section.id === "coordination")?.text ?? "";
      expect(team).toContain("the Chief of Staff for the Roster end department: their one point of contact.");
      expect(team).toContain(roster);
      expect(team.split("\n").at(-1)).toMatch(/^- /);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBe(202);
      const system = (await readJsonFileWhenReady<{ systemPrompt: string }>(fakeClaudeDump, 15_000)).systemPrompt;
      expect(system).toContain(roster);
      expect(system).not.toContain("OPENMAUSBOT STATUS");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("saves Record browser steps as a true-or-false bot setting, shown to the app", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Visitor" })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { recordBrowserSteps: "yes" })).status).toBe(400);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { recordBrowserSteps: true })).status).toBe(200);
      const listed = async () => (await api("GET", "/api/bots")).body.bots.find((entry: { id: string }) => entry.id === bot.id);
      expect((await listed()).recordBrowserSteps).toBe(true);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { recordBrowserSteps: false })).status).toBe(200);
      expect((await listed()).recordBrowserSteps).toBe(false);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("Works on: Off withholds the browser and tells the model why", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Orbit" })).body.bot;
    try {
      expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);

      const previewIds = async () =>
        (await api("GET", `/api/bots/${bot.id}/system-prompt`)).body.sections
          .map((section: { id: string }) => section.id);
      const previewText = async () =>
        (await api("GET", `/api/bots/${bot.id}/system-prompt`)).body.sections
          .map((section: { text: string }) => section.text).join("");

      expect(await previewIds()).not.toContain("plan");

      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off" })).status).toBe(200);
      const ids = await previewIds();
      expect(ids).toContain("plan");
      expect(ids).not.toContain("browser");
      const text = await previewText();
      expect(text).toContain("\"Works on\" setting is Off");
      expect(text).toContain("no computer and no built-in browser");

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "open a browser and check my calendar" })).status).toBe(202);
      const dispatched = (await readJsonFileWhenReady<{ systemPrompt: string }>(fakeClaudeDump, 15_000)).systemPrompt;
      expect(dispatched).toContain("\"Works on\" setting is Off");
      expect(dispatched).not.toContain("browser_navigate");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("PATCH", "/api/config", { features: { browser: false } });
    }
  });

  it("does not coach an ordinary request even when the bot profile is blank", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Blank" })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBe(202);
      let system = (await readJsonFileWhenReady<{ systemPrompt: string }>(fakeClaudeDump, 15_000)).systemPrompt;
      expect(system.startsWith("You are Blank, a personal bot in OpenMausBot.")).toBe(true);
      expect(system).not.toContain("at most four questions");
      expect(system).toContain("propose_profile");

      const preview = await api("GET", `/api/bots/${bot.id}/system-prompt`);
      expect(preview.body.sections.map((s: { id: string }) => s.id)).not.toContain("setup");

      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      // Interrupt only requests a stop; the child can still be shutting down.
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBe(false);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { description: "Files bugs." })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello again" })).status).toBe(202);
      system = (await readJsonFileWhenReady<{ systemPrompt: string }>(fakeClaudeDump, 15_000)).systemPrompt;
      expect(system).not.toContain("at most four questions");
      expect((await api("GET", `/api/bots/${bot.id}/system-prompt`)).body.sections.map((s: { id: string }) => s.id)).not.toContain("setup");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("mounts the USB phone server on every turn, whatever its words: they pick only the phone skill's instructions", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Phone words" })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
      for (const [text, instructed] of [["hello", false], ["open the Uber app on my Android", true], ["thanks", false]] as const) {
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text })).status).toBe(202);
        const seen = await readJsonFileWhenReady<{ systemPrompt: string; mcpConfig: { mcpServers: Record<string, unknown> } }>(fakeClaudeDump, 15_000);
        expect(seen.mcpConfig.mcpServers.phone, text).toBeDefined();
        expect(seen.systemPrompt.includes('<openmaus-skill id="phone-harness"'), text).toBe(instructed);
        expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
        await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
          .find((candidate: { id: string }) => candidate.id === bot.id)?.busy, { timeout: 5_000 }).toBe(false);
      }
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("re-enters setup mode for a configured bot when the user sends /setup, and rewrites the turn text", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Kiwi", description: "Files bugs." })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        soul: "Never file noise.",
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "/setup watch Discord too" })).status).toBe(202);
      const seen = await readJsonFileWhenReady<{ systemPrompt?: string; prompt?: { message?: { content?: unknown } } }>(fakeClaudeDump, 15_000);
      const system: string = seen.systemPrompt ?? "";
      const soulEnd = system.indexOf("--- END STANDING INSTRUCTIONS ---") + "--- END STANDING INSTRUCTIONS ---".length;
      expect(soulEnd).toBeGreaterThan(0);
      expect(system.slice(soulEnd).startsWith("\n\nThe user explicitly asked you to set yourself up")).toBe(true);
      // Extract the user text the way fake-claude-cli.ts promptText() does.
      const content: unknown = seen.prompt?.message?.content;
      const userText: string = typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .filter((block: { type?: string }) => block?.type === "text")
              .map((block: { text?: string }) => block.text ?? "")
              .join("")
          : "";
      expect(userText).toContain("Set yourself up for this job: watch Discord too");
      expect(userText).not.toContain("/setup");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  describe("Set me up under a new bot's greeting", () => {
    type Seen = { systemPrompt?: string; prompt?: { message?: { content?: unknown } } };
    const userText = (seen: Seen): string => {
      const content: unknown = seen.prompt?.message?.content;
      return typeof content === "string" ? content : Array.isArray(content)
        ? content.filter((block: { type?: string }) => block?.type === "text").map((block: { text?: string }) => block.text ?? "").join("") : "";
    };
    const blankBot = async (name: string) => {
      const bot = (await api("POST", "/api/bots", { name })).body.bot;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
      return bot;
    };
    const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages as any[];
    const task = async (botId: string, threadId: string) => (await api("GET", "/api/bots?messages=0")).body.bots
      .find((candidate: { id: string }) => candidate.id === botId)?.tasks?.find((one: { threadId: string }) => one.threadId === threadId);
    const turn = async (botId: string, text: string, threadId?: string) => {
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${botId}/messages`, { text, ...(threadId ? { threadId } : {}) })).status).toBe(202);
      const seen = await readJsonFileWhenReady<Seen>(fakeClaudeDump, 15_000);
      await releaseTurn(botId);
      return seen;
    };

    it("answers the press at once with the bot's own line and no model, and keeps the waiting mark on the server", async () => {
      const bot = await blankBot("Press");
      try {
        expect(bot.messages[0]).toMatchObject({ role: "bot", kind: "text", text: "Hi, I'm Press. What would you like me to do?", setupOffer: true });
        rmSync(fakeClaudeDump, { force: true });
        const pressed = await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId });
        expect(pressed.status).toBe(200);
        const rows = await messages(bot.threadId);
        expect(rows.map((row) => [row.role, row.setupOffer ?? null])).toEqual([["bot", true], ["bot", null]]);
        expect(rows[1].text).toMatch(/^Great\. Tell me what you'd like help with/);
        expect(await task(bot.id, bot.threadId)).toMatchObject({ setupRequest: { at: rows[1].at } });
        expect((await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).body).toEqual({ ok: true, already: true });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(existsSync(fakeClaudeDump)).toBe(false);
      } finally {
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("runs the person's next line as setup while the chat keeps their words; other conversations and a cancel leave it alone", async () => {
      const bot = await blankBot("Next line");
      try {
        expect((await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).status).toBe(200);
        const other = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Elsewhere" })).body.task;
        const elsewhere = await turn(bot.id, "hello over here", other.threadId);
        expect(elsewhere.systemPrompt).not.toContain("The user explicitly asked you to set yourself up");
        expect(await task(bot.id, bot.threadId)).toMatchObject({ setupRequest: expect.any(Object) });

        const setup = await turn(bot.id, "sort my inbox every morning", bot.threadId);
        expect(setup.systemPrompt).toContain("The user explicitly asked you to set yourself up");
        expect(userText(setup)).toContain("Set yourself up for this job: sort my inbox every morning");
        expect(userText(setup)).not.toContain("/setup");
        const line = (await messages(bot.threadId)).find((row) => row.role === "user");
        expect(line).toMatchObject({ text: "sort my inbox every morning", setupRequest: true });
        expect((await task(bot.id, bot.threadId))?.setupRequest).toBeUndefined();

        const after = await turn(bot.id, "thanks", bot.threadId);
        expect(after.systemPrompt).not.toContain("The user explicitly asked you to set yourself up");
      } finally {
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("forgets the request when its chip is closed", async () => {
      const bot = await blankBot("Cancelled");
      try {
        expect((await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).status).toBe(200);
        expect((await api("DELETE", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).status).toBe(200);
        expect((await task(bot.id, bot.threadId))?.setupRequest).toBeUndefined();
        const plain = await turn(bot.id, "sort my inbox every morning", bot.threadId);
        expect(plain.systemPrompt).not.toContain("The user explicitly asked you to set yourself up");
        expect(userText(plain)).not.toContain("Set yourself up for this job");
      } finally {
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("reads a queued line the same way, once the bot has a free slot", async () => {
      const bot = await blankBot("Queued setup");
      try {
        expect((await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 1 } })).status).toBe(200);
        expect((await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).status).toBe(200);
        const holder = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Hold the slot" })).body.task;
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hold the one slot", threadId: holder.threadId })).status).toBe(202);
        await readJsonFileWhenReady<Seen>(fakeClaudeDump, 15_000);
        const queued = await api("POST", `/api/bots/${bot.id}/messages`, { text: "sort my inbox", threadId: bot.threadId, dataContext: { cardId: "c_2" } });
        expect(queued.body).toMatchObject({ queued: true, reason: "capacity" });
        rmSync(fakeClaudeDump, { force: true });
        await releaseTurn(bot.id);
        await expect.poll(() => existsSync(fakeClaudeDump) && userText(JSON.parse(readFileSync(fakeClaudeDump, "utf8")) as Seen).includes("sort my inbox"),
          { timeout: 15_000 }).toBe(true);
        const seen = JSON.parse(readFileSync(fakeClaudeDump, "utf8")) as Seen;
        await releaseTurn(bot.id);
        expect(seen.systemPrompt).toContain("The user explicitly asked you to set yourself up");
        expect(userText(seen)).toContain("Set yourself up for this job: sort my inbox\n\n<data-context>");
        expect(userText(seen)).toContain('"cardId":"c_2"');
      } finally {
        await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 3 } });
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("tells a Chief that sets itself up to stay the Chief", async () => {
      const bot = await blankBot("Chief setup");
      try {
        expect((await api("PATCH", `/api/bots/${bot.id}`, { chiefOfStaff: true })).status).toBe(200);
        expect((await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).status).toBe(200);
        const setup = await turn(bot.id, "keep an eye on my inbox", bot.threadId);
        expect(setup.systemPrompt).toContain("You are also the Chief of Staff, and setting yourself up does not change that");
      } finally {
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("never offers it to a bot made with a description", async () => {
      const bot = (await api("POST", "/api/bots", { name: "Described", description: "Files bugs." })).body.bot;
      try {
        expect(bot.messages[0].setupOffer).toBeUndefined();
        expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
        expect(await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).toEqual({
          status: 409, body: { error: "This bot already has instructions. To change its job, type /setup and what you'd like it to do.", errorKey: "serverError.setup.hasInstructions" },
        });
      } finally {
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("refuses the press when the bot's AI cannot set it up", async () => {
      const bot = (await api("POST", "/api/bots", { name: "No tools" })).body.bot;
      try {
        // A plain chat model with its tools off cannot propose a profile.
        expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "plainApi", model: "fixture-plain-model" } })).status).toBe(200);
        expect(await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).toEqual({
          status: 409, body: { error: "This bot's AI can't set it up by itself. Tell the bot what you'd like it to do instead.", errorKey: "serverError.setup.noTools" },
        });
        expect(await messages(bot.threadId)).toHaveLength(1);
      } finally {
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("reads the line as a typed /setup would, with the Data tab's context after the words, and an edit of it sets up again", async () => {
      const bot = await blankBot("Edited setup");
      try {
        expect((await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).status).toBe(200);
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "sort my inbox", threadId: bot.threadId, dataContext: { cardId: "c_1" } })).status).toBe(202);
        const first = await readJsonFileWhenReady<Seen>(fakeClaudeDump, 15_000);
        await releaseTurn(bot.id);
        expect(userText(first)).toContain("Set yourself up for this job: sort my inbox\n\n<data-context>");
        expect(userText(first)).toContain('"cardId":"c_1"');
        const line = (await messages(bot.threadId)).find((row) => row.role === "user");
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages/${line.id}/edit`, { text: "sort my inbox and my calendar", threadId: bot.threadId })).status).toBe(202);
        const edited = await readJsonFileWhenReady<Seen>(fakeClaudeDump, 15_000);
        await releaseTurn(bot.id);
        expect(edited.systemPrompt).toContain("The user explicitly asked you to set yourself up");
        expect(userText(edited)).toContain("Set yourself up for this job: sort my inbox and my calendar");
        expect((await messages(bot.threadId)).find((row) => row.role === "user" && row.text === "sort my inbox and my calendar")).toMatchObject({ setupRequest: true });
      } finally {
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });
  });

  it("tells a /setup turn to connect an app itself when its connected-apps tools are mounted, and names the switch when they are off", async () => {
    // This suite's server has the managed connected-apps service (the stub broker).
    type Dump = { systemPrompt: string; mcpConfig: { mcpServers: Record<string, unknown> } };
    const setupTurn = async (botId: string) => {
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${botId}/messages`, { text: "/setup set up my Gmail" })).status).toBe(202);
      return readJsonFileWhenReady<Dump>(fakeClaudeDump, 15_000);
    };
    const on = (await api("POST", "/api/bots", { name: "Inbox" })).body.bot;
    const off = (await api("POST", "/api/bots", { name: "Quiet inbox" })).body.bot;
    try {
      for (const bot of [on, off]) {
        expect((await api("PATCH", `/api/bots/${bot.id}`, {
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        })).status).toBe(200);
      }
      const mounted = await setupTurn(on.id);
      expect(mounted.mcpConfig.mcpServers.composio).toBeDefined();
      expect(mounted.systemPrompt).toContain("make COMPOSIO_MANAGE_CONNECTIONS for its toolkit (for example gmail) your last tool call");
      expect(mounted.systemPrompt).toContain("The user gets a Connect card in this chat");
      expect(mounted.systemPrompt).not.toContain("point them to the Access section");

      expect((await api("PATCH", `/api/bots/${off.id}`, { composio: false })).status).toBe(200);
      const switchedOff = await setupTurn(off.id);
      expect(switchedOff.mcpConfig.mcpServers.composio).toBeUndefined();
      expect(switchedOff.systemPrompt).toContain("ask the user to turn on Connected apps in your settings under Access");
      expect(switchedOff.systemPrompt).not.toContain("COMPOSIO_MANAGE_CONNECTIONS");
    } finally {
      for (const bot of [on, off]) {
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    }
  });

  it("never lets an out-of-band SOUL.md edit reach the prompt, and surfaces it as drift instead", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Kiwi", title: "Tracker" })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        soul: "Record text.",
      })).status).toBe(200);
      // An edit made directly to the mirror file, bypassing the app entirely.
      writeFileSync(join(home, ".openmausbot", "bots", bot.id, "SOUL.md"), "File text.");
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBe(202);
      const seen = await readJsonFileWhenReady<{ systemPrompt?: string }>(fakeClaudeDump, 15_000);
      const systemPrompt: string = seen.systemPrompt ?? "";
      expect(systemPrompt).toContain("Record text.");
      expect(systemPrompt).not.toContain("File text.");
      const bots = (await api("GET", "/api/bots")).body.bots;
      expect(bots.find((candidate: { id: string }) => candidate.id === bot.id)?.soulDrift).toBe(true);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  describe("a browser pick sent while the bot works", () => {
    const pick = { kind: "browser", what: "element", pageUrl: "https://example.com/checkout", title: "Checkout", viewport: { width: 1280, height: 800 },
      rect: { x: 10, y: 20, width: 80, height: 30 }, element: { tag: "button", role: "button", text: "Place order", selector: "#go", html: "<button id=\"go\">Place order</button>" } };
    const chip = [{ appId: "", label: "“Place order” on example.com" }];
    const lines = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages as any[];
    const newBot = async (name: string) => {
      const bot = (await api("POST", "/api/bots", { name })).body.bot;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
      return bot;
    };

    it("keeps its chip on the line when the words are steered into the running turn", async () => {
      const bot = await newBot("Steered pick");
      try {
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "start working", threadId: bot.threadId })).status).toBe(202);
        await readJsonFileWhenReady(fakeClaudeDump, 15_000);
        const steered = await api("POST", `/api/bots/${bot.id}/messages`, { text: "make this green", threadId: bot.threadId, pointed: [pick] });
        expect(steered.status, JSON.stringify(steered.body)).toBe(202);
        expect(steered.body.message).toMatchObject({ steered: true, text: "make this green", pointed: chip });
        expect((await lines(bot.threadId)).find((row) => row.text === "make this green")).toMatchObject({ pointed: chip });
        await releaseTurn(bot.id);
      } finally {
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("keeps its chip on the line when the words wait in the queue for a free slot", async () => {
      const bot = await newBot("Queued pick");
      try {
        expect((await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 1 } })).status).toBe(200);
        const holder = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Hold the slot" })).body.task;
        expect((await api("PATCH", `/api/bots/${bot.id}`, { mainThreadChoice: holder.threadId })).status).toBe(200);
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hold the one slot", threadId: holder.threadId })).status).toBe(202);
        await readJsonFileWhenReady(fakeClaudeDump, 15_000);
        const queued = await api("POST", `/api/bots/${bot.id}/messages`, { text: "make this green", threadId: bot.threadId, pointed: [pick] });
        expect(queued.body).toMatchObject({ queued: true, reason: "capacity" });
        rmSync(fakeClaudeDump, { force: true });
        await releaseTurn(bot.id);
        await expect.poll(async () => (await lines(bot.threadId)).find((row) => row.text === "make this green") ?? null, { timeout: 15_000 })
          .toMatchObject({ role: "user", pointed: chip });
        await readJsonFileWhenReady(fakeClaudeDump, 15_000);
        await releaseTurn(bot.id);
      } finally {
        await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 3 } });
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });
  });

  describe("a line that @-tags connected apps", () => {
    type Seen = { prompt?: { message?: { content?: unknown } } };
    const userText = (seen: Seen): string => {
      const content: unknown = seen.prompt?.message?.content;
      return typeof content === "string" ? content : Array.isArray(content)
        ? content.filter((block: { type?: string }) => block?.type === "text").map((block: { text?: string }) => block.text ?? "").join("") : "";
    };
    const NOTE = "[The person tagged a connected app in this message. For this message, use its tools first, and other tools only for what it cannot do. Gmail: call gmail.search_emails";

    it("tells the turn to use the tagged app first, for that line only", async () => {
      const bot = (await api("POST", "/api/bots", { name: "Tagger" })).body.bot;
      try {
        expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "@Gmail find the invoice", apps: ["gmail"] })).status).toBe(202);
        const tagged = await readJsonFileWhenReady<Seen>(fakeClaudeDump, 15_000);
        await releaseTurn(bot.id);
        expect(userText(tagged)).toContain(NOTE);
        expect(userText(tagged).indexOf(NOTE)).toBeLessThan(userText(tagged).indexOf("@Gmail find the invoice"));
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "and the receipt" })).status).toBe(202);
        const next = await readJsonFileWhenReady<Seen>(fakeClaudeDump, 15_000);
        await releaseTurn(bot.id);
        expect(userText(next)).not.toContain("The person tagged");
      } finally {
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("keeps the note with a line that waits for a free slot", async () => {
      const bot = (await api("POST", "/api/bots", { name: "Queued tagger" })).body.bot;
      try {
        expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
        expect((await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 1 } })).status).toBe(200);
        const holder = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Hold the slot" })).body.task;
        expect((await api("PATCH", `/api/bots/${bot.id}`, { mainThreadChoice: holder.threadId })).status).toBe(200);
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hold the one slot", threadId: holder.threadId })).status).toBe(202);
        await readJsonFileWhenReady<Seen>(fakeClaudeDump, 15_000);
        const queued = await api("POST", `/api/bots/${bot.id}/messages`, { text: "@Gmail find the invoice", threadId: bot.threadId, apps: ["gmail"] });
        expect(queued.body).toMatchObject({ queued: true, reason: "capacity" });
        rmSync(fakeClaudeDump, { force: true });
        await releaseTurn(bot.id);
        await expect.poll(() => existsSync(fakeClaudeDump) && userText(JSON.parse(readFileSync(fakeClaudeDump, "utf8")) as Seen).includes("find the invoice"),
          { timeout: 15_000 }).toBe(true);
        const seen = JSON.parse(readFileSync(fakeClaudeDump, "utf8")) as Seen;
        await releaseTurn(bot.id);
        expect(userText(seen)).toContain(NOTE);
      } finally {
        await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 3 } });
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });
  });
});

