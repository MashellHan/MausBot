import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse } from "./testing/sse.ts";
import { type PhoneSecretContext } from "./phone-secret.ts";
import { SERVER_DIR, ROOT, FAKE_CLAUDE_CLI, BASE, TEST_CAPABILITY_KEY, mintTestCapability, PHONE_SECRET_TEST_IDENTITY, sealPhoneSecretForTest, expectStoppedTestServerCleanly, waitForIsolatedServer, api, releaseTurn, chiefRoomRequest, readJsonFileWhenReady, home, fakeClaudeDump, useIndexServer, drainSharedServer } from "./testing/index-fixture.ts";
useIndexServer();
// Part 7 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("shows a card continuation that cannot start as the root's failed turn, without buzzing twice", async () => {
    let botId: string | undefined;
    let stream: Awaited<ReturnType<typeof openSse>> | undefined;
    try {
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      stream = await openSse(`${BASE}/api/events`);
      await stream.until((frame) => frame.kind === "hello");

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "stay active" })).status).toBe(202);
      const dump = await readJsonFileWhenReady<{
        mcpConfig: { mcpServers: { agents: { env: { OMB_COMMS_TOKEN: string } } } };
      }>(fakeClaudeDump);
      const token = dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const requested = await fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          credentialId: "openaiImageApiKey",
          reason: "needed for the task",
        }),
      });
      expect(requested.status).toBe(201);
      const { messageId } = (await requested.json()) as { messageId: string };
      const directState = (await api("GET", "/api/bots?messages=20")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id);
      const directCard = directState?.messages
        .find((message: { id: string }) => message.id === messageId);
      expect(directCard).toMatchObject({
        kind: "secret",
        text: "Securely provide the OpenAI API key from OpenMausBot on your phone or computer. It is never added to chat.",
      });
      expect(directCard.secret.description).toContain(
        `${bot.name} can use it but never read it back.`,
      );
      expect(directCard).not.toHaveProperty("from");

      const encryptedEnvelope = {
        version: 1,
        threadId: bot.threadId,
        keyId: "A".repeat(22),
        deviceId: "phone-1",
        target: "openaiImageApiKey",
        requestKey: directCard.secret.requestKey,
        encapsulatedKey: "A".repeat(87),
        ciphertext: "A".repeat(23),
      };
      const directProvision = await fetch(
        `${BASE}/api/bots/${bot.id}/secret-cards/${messageId}/provide`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(encryptedEnvelope),
        },
      );
      expect(directProvision.status).toBe(403);

      const developmentProvision = await fetch(
        `${BASE}/api/bots/${bot.id}/secret-cards/${messageId}/provide`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-openmausbot-companion": "1",
            "x-openmausbot-companion-device": "phone-1",
          },
          body: JSON.stringify(encryptedEnvelope),
        },
      );
      expect(developmentProvision.status).toBe(503);

      await releaseTurn(bot.id);
      const originalUserMessage = directState?.messages.find(
        (message: { role?: string; kind?: string; text?: string }) =>
          message.role === "user" && message.kind === "text" && message.text === "stay active",
      );
      expect(originalUserMessage?.id).toEqual(expect.any(String));
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages/${originalUserMessage.id}/edit`, {
        text: "take another branch",
      })).status).toBe(202);
      await readJsonFileWhenReady(fakeClaudeDump);
      expect((await api("POST", `/api/bots/${bot.id}/secret-cards/${messageId}/dismiss`, {
        threadId: bot.threadId,
      })).status).toBe(404);
      await releaseTurn(bot.id);
      expect((await api("POST", `/api/bots/${bot.id}/active-branch`, {
        messageId,
      })).status).toBe(200);

      // The bot now works on a cloud computer with no Box account connected, so the execution cannot start.
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud" })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/secret-cards/${messageId}/dismiss`, {
        threadId: bot.threadId,
      })).status).toBe(200);
      const thread = async () => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as Array<{
        id: string; tool?: { name?: string; ok?: boolean }; secret?: { dismissed?: boolean; resumed?: boolean };
      }>;
      await expect.poll(async () => (await thread()).filter((message) => message.tool?.ok === false)
        .map((message) => message.tool!.name).join("\n"), { timeout: 10_000 }).toMatch(/box|cloud/i);
      expect((await thread()).find((message) => message.id === messageId)?.secret).toMatchObject({ dismissed: true, resumed: true });
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)?.busy).toBe(false);
      expect(existsSync(fakeClaudeDump)).toBe(false);
      expect(stream.frames.some(
        (frame) => frame.kind === "notify" && frame.notification?.kind === "turn-failed",
      )).toBe(false);
    } finally {
      if (botId) await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
      stream?.close();
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      await api("PUT", "/api/config", { box: { token: "" } });
      rmSync(fakeClaudeDump, { force: true });
    }
  });

  it("asks the person to sign in with one card and one notification, supersedes the older card, and resumes the bot on Done or Cancel", async () => {
    let botId: string | undefined;
    let stream: Awaited<ReturnType<typeof openSse>> | undefined;
    try {
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        computer: "browser",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      stream = await openSse(`${BASE}/api/events`);
      await stream.until((frame) => frame.kind === "hello");
      const turn = async (text: string) => {
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text })).status).toBe(202);
        await readJsonFileWhenReady(fakeClaudeDump);
        rmSync(fakeClaudeDump, { force: true });
        return mintTestCapability(BASE, bot.id, bot.threadId);
      };
      let token = await turn("get the monthly report");
      const request = (site: unknown, reason?: string) => fetch(`${BASE}/api/internal/request-sign-in`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, site, ...(reason ? { reason } : {}) }),
      });
      const notices = () => stream!.frames.filter((frame) => frame.kind === "notify" && frame.notification?.kind === "sign-in");
      for (const site of ["javascript:alert(1)", "file:///etc/passwd", "https://user:pw@example.com/", "example", ""]) {
        expect((await request(site)).status, site).toBe(400);
      }
      expect(notices()).toHaveLength(0);

      const first = await request("https://example.com/login", "The monthly report is behind a login.");
      expect(first.status).toBe(201);
      const firstCard = await first.json() as { messageId: string; site: string; place: string };
      expect(firstCard).toMatchObject({ site: "example.com", place: "browser" });
      const notice = await stream.until((frame) => frame.kind === "notify" && frame.notification?.kind === "sign-in");
      expect(notice.notification).toMatchObject({
        botId: bot.id, threadId: bot.threadId,
        title: `${bot.name} needs you to sign in to example.com`,
        body: "The monthly report is behind a login.",
      });
      await stream.until((frame) => frame.kind === "computer-control" && frame.botId === bot.id && frame.help?.messageId === firstCard.messageId);
      expect(notices()).toHaveLength(1);

      const second = await request("www.example.com", "Still behind a login.");
      expect(second.status).toBe(201);
      const secondCard = await second.json() as { messageId: string };
      await stream.until((frame) => frame.kind === "computer-control" && frame.help?.messageId === secondCard.messageId);
      await expect.poll(() => notices().length).toBe(2);
      const card = async (id: string) => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .find((message: { id: string }) => message.id === id);
      expect((await card(firstCard.messageId)).signIn).toMatchObject({ site: "example.com", superseded: true });
      expect(await card(secondCard.messageId)).toMatchObject({
        kind: "signin",
        text: `${bot.name} needs you to sign in to example.com. Open this conversation in OpenMausBot to sign in, then press Done.`,
        signIn: { url: "https://www.example.com/", site: "example.com", place: "browser", reason: "Still behind a login." },
      });
      expect((await card(secondCard.messageId)).signIn.superseded).toBeUndefined();
      const answer = (id: string, choice: "done" | "cancel") => api("POST", `/api/bots/${bot.id}/sign-in-cards/${id}/${choice}`, { threadId: bot.threadId });
      expect((await answer(firstCard.messageId, "done")).status).toBe(409);

      await releaseTurn(bot.id);
      expect(await answer(secondCard.messageId, "done")).toMatchObject({ status: 200, body: { done: true, resumed: true } });
      const resumed = await readJsonFileWhenReady<{ prompt: unknown }>(fakeClaudeDump, 10_000);
      expect(JSON.stringify(resumed.prompt)).toContain("the person finished signing in to example.com. Check you are signed in, then continue");
      expect((await card(secondCard.messageId)).signIn).toMatchObject({ done: true, resumed: true });
      await stream.until((frame) => frame.kind === "computer-control" && frame.botId === bot.id && frame.helpReason === null && !frame.help);
      expect(await answer(secondCard.messageId, "done")).toMatchObject({ status: 200, body: { done: true, resumed: true } });
      expect((await answer(secondCard.messageId, "cancel")).status).toBe(409);
      // This suite's engine hangs every turn; stop the resumed one.
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)?.busy, { timeout: 10_000 }).toBe(false);

      token = await turn("check the mail archive");
      const thirdResponse = await request("mail.example.org");
      const third = await thirdResponse.json() as { messageId: string };
      expect(thirdResponse.status, JSON.stringify(third)).toBe(201);
      await releaseTurn(bot.id);
      expect(await answer(third.messageId, "cancel")).toMatchObject({ status: 200, body: { cancelled: true, resumed: true } });
      const declined = await readJsonFileWhenReady<{ prompt: unknown }>(fakeClaudeDump, 10_000);
      expect(JSON.stringify(declined.prompt)).toContain("the person declined to sign in to mail.example.org");
      expect((await card(third.messageId)).signIn).toMatchObject({ cancelled: true, resumed: true });
      await expect.poll(() => notices().length).toBe(3);
    } finally {
      if (botId) await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
      stream?.close();
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      rmSync(fakeClaudeDump, { force: true });
    }
  }, 60_000);

  it("answers a sign-in finished while its turn still runs once that turn ends, and never after a Stop", async () => {
    let botId: string | undefined;
    try {
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        computer: "browser",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const busy = () => api("GET", "/api/bots?messages=0").then(({ body }) => body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)?.busy);
      const card = async (id: string) => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .find((message: { id: string }) => message.id === id)?.signIn;
      const turn = async (text: string) => {
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text })).status).toBe(202);
        await readJsonFileWhenReady(fakeClaudeDump);
        rmSync(fakeClaudeDump, { force: true });
        const token = await mintTestCapability(BASE, bot.id, bot.threadId);
        const requested = await fetch(`${BASE}/api/internal/request-sign-in`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, site: "example.com" }),
        });
        expect(requested.status).toBe(201);
        return ((await requested.json()) as { messageId: string }).messageId;
      };
      const done = (id: string) => api("POST", `/api/bots/${bot.id}/sign-in-cards/${id}/done`, { threadId: bot.threadId });

      const messageId = await turn("keep working on the dashboard");
      expect(await done(messageId)).toMatchObject({ status: 200, body: { done: true, resumed: false } });
      await new Promise((resolve) => setTimeout(resolve, 750));
      expect(existsSync(fakeClaudeDump)).toBe(false);
      expect(await card(messageId)).toMatchObject({ done: true });
      expect((await card(messageId)).resumed).toBeUndefined();
      await releaseTurn(bot.id);
      const resumed = await readJsonFileWhenReady<{ prompt: unknown }>(fakeClaudeDump, 10_000);
      expect(JSON.stringify(resumed.prompt)).toContain("the person finished signing in to example.com");
      await expect.poll(async () => (await card(messageId)).resumed).toBe(true);
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      await expect.poll(busy, { timeout: 10_000 }).toBe(false);

      const stoppedId = await turn("keep working on the dashboard again");
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      await expect.poll(busy, { timeout: 10_000 }).toBe(false);
      expect(await done(stoppedId)).toMatchObject({ status: 200, body: { done: true, resumed: false } });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(existsSync(fakeClaudeDump)).toBe(false);
      expect(await busy()).toBe(false);
      expect(await card(stoppedId)).toMatchObject({ done: true });
      expect((await card(stoppedId)).resumed).toBeUndefined();
    } finally {
      if (botId) await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      rmSync(fakeClaudeDump, { force: true });
    }
  }, 60_000);

  it("saves a login from the sign-in card for its site, resumes the bot to fill it, and never hands the password back", async () => {
    // Obvious fakes only.
    const password = "fake-card-Passw0rd!";
    const twoFactorKey = "JBSWY3DPEHPK3PXP";
    let botId: string | undefined;
    let loginId: string | undefined;
    const answers: string[] = [];
    try {
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        computer: "browser",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "fetch the invoices" })).status).toBe(202);
      await readJsonFileWhenReady(fakeClaudeDump);
      rmSync(fakeClaudeDump, { force: true });
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const requested = await fetch(`${BASE}/api/internal/request-sign-in`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, site: "https://accounts.example.com/login", reason: "The invoices are behind a login." }),
      });
      expect(requested.status).toBe(201);
      const { messageId } = await requested.json() as { messageId: string };
      await releaseTurn(bot.id);
      const save = async (body: unknown) => {
        const response = await api("POST", `/api/bots/${bot.id}/sign-in-cards/${messageId}/save-login`, body);
        answers.push(JSON.stringify(response.body));
        return response;
      };
      const card = async () => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .find((message: { id: string }) => message.id === messageId);

      expect(await save({ threadId: bot.threadId, username: "alice@example.com", password, totp: "not a key" }))
        .toMatchObject({ status: 400, body: { error: expect.stringContaining("2FA key is not valid") } });
      expect(await save({ threadId: bot.threadId, username: "alice@example.com", password: "" })).toMatchObject({ status: 400 });
      expect((await card()).signIn.done).toBeUndefined();
      expect((await api("GET", "/api/logins")).body.logins).toEqual([]);

      rmSync(fakeClaudeDump, { force: true });
      expect(await save({ threadId: bot.threadId, username: "alice@example.com", password, totp: twoFactorKey }))
        .toMatchObject({ status: 200, body: { done: true, resumed: true, saved: true, site: "example.com" } });
      const resumed = await readJsonFileWhenReady<{ prompt: unknown }>(fakeClaudeDump);
      expect(JSON.stringify(resumed.prompt)).toContain("the person saved a login for example.com. Open its login page in your browser and call fill_login there");
      expect((await card()).signIn).toMatchObject({ done: true, savedLogin: "example.com", resumed: true });
      expect((await save({ threadId: bot.threadId, username: "bob", password: "fake-other-pass" })).status).toBe(409);

      const listed = await api("GET", "/api/logins");
      answers.push(JSON.stringify(listed.body));
      expect(listed.body.logins).toEqual([expect.objectContaining({
        site: "example.com", hosts: ["accounts.example.com"], exactHost: false, username: "alice@example.com", hasTotp: true, source: "card", bots: [bot.id],
      })]);
      loginId = listed.body.logins[0].id;
      expect(listed.body.onePassword).toEqual({ connected: false });

      const transcript = JSON.stringify((await api("GET", `/api/threads/${bot.threadId}/messages`)).body);
      const sealed = readFileSync(join(home, ".openmausbot", "logins.json.enc"));
      for (const secret of [password, twoFactorKey]) {
        for (const answer of answers) expect(answer).not.toContain(secret);
        expect(transcript).not.toContain(secret);
        expect(JSON.stringify(resumed.prompt)).not.toContain(secret);
        expect(sealed.includes(Buffer.from(secret))).toBe(false);
      }
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
    } finally {
      if (loginId) await api("DELETE", `/api/logins/${loginId}`);
      if (botId) await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      rmSync(fakeClaudeDump, { force: true });
    }
  }, 60_000);

  it("fill_login answers where it cannot reach with a status that sends the bot to request_sign_in", async () => {
    let botId: string | undefined;
    try {
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      const fill = async () => {
        const token = await mintTestCapability(BASE, bot.id, bot.threadId);
        const response = await fetch(`${BASE}/api/internal/fill-login`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId }),
        });
        expect(response.status).toBe(200);
        return await response.json() as { ok: boolean; text: string };
      };
      expect(await fill()).toEqual({ ok: false, text: "fill_login works in the built-in browser, and this conversation has none. Call request_sign_in instead." });
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "local" })).status).toBe(200);
      const onScreen = await fill();
      expect(onScreen.ok).toBe(false);
      expect(onScreen.text).toContain("On the screen of this computer it cannot prove which site a box belongs to, so it never types one there");
      expect(onScreen.text).toContain("Call request_sign_in so the person signs in on this computer.");
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "browser" })).status).toBe(200);
      const inBrowser = await fill();
      expect(inBrowser.ok).toBe(false);
      expect(inBrowser.text).toContain("request_sign_in");
    } finally {
      if (botId) await api("DELETE", `/api/bots/${botId}`);
    }
  });

  it("refuses a sign-in request where nothing names a place to sign in", async () => {
    let botId: string | undefined;
    try {
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const response = await fetch(`${BASE}/api/internal/request-sign-in`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, site: "example.com" }),
      });
      expect(response.status).toBe(409);
      expect((await response.json() as { error: string }).error).toMatch(/no browser or computer/);
      const messages = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages;
      expect(messages.some((message: { kind: string }) => message.kind === "signin")).toBe(false);
    } finally {
      if (botId) await api("DELETE", `/api/bots/${botId}`);
    }
  });

  it("supersedes an earlier pending credential card when the same key is asked for again", async () => {
    let botId: string | undefined;
    try {
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const request = (reason: string) => fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          credentialId: "openaiImageApiKey",
          reason,
        }),
      });

      const first = await request("needed for the first task");
      expect(first.status).toBe(201);
      const firstCard = (await first.json()) as { messageId: string };
      const second = await request("needed for the second task");
      expect(second.status).toBe(201);
      const secondCard = (await second.json()) as { messageId: string };
      expect(secondCard.messageId).not.toBe(firstCard.messageId);

      const state = (await api("GET", "/api/bots?messages=20")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id);
      const card = (id: string) => state?.messages
        .find((message: { id: string }) => message.id === id);
      expect(card(firstCard.messageId)?.secret).toMatchObject({ superseded: true });
      expect(card(secondCard.messageId)?.secret?.superseded).toBeUndefined();

      const stale = await api("POST", `/api/bots/${bot.id}/secret-cards/${firstCard.messageId}/dismiss`, {
        threadId: bot.threadId,
      });
      expect(stale.status).toBe(409);
      expect(stale.body.error).toMatch(/superseded by a newer one/i);
      const fresh = await api("POST", `/api/bots/${bot.id}/secret-cards/${secondCard.messageId}/dismiss`, {
        threadId: bot.threadId,
      });
      expect(fresh).toMatchObject({ status: 200, body: { dismissed: true } });
    } finally {
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      await api("PUT", "/api/config", { box: { token: "" } });
    }
  });

  it("leaves the earlier pending credential card actionable when the fresh card append fails", async () => {
    let botId: string | undefined;
    try {
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const request = (reason: string) => fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          credentialId: "openaiImageApiKey",
          reason,
        }),
      });

      const first = await request("needed for the first task");
      expect(first.status).toBe(201);
      const firstCard = (await first.json()) as { messageId: string };

      // A second connection holds the database write lock, so the fresh card's append fails mid-request.
      const acquisitionTimeoutMs = 5_000;
      const lockDb = new DatabaseSync(join(home, ".openmausbot", "messages.db"), { timeout: acquisitionTimeoutMs });
      let lockHeld = false;
      const acquisitionStartedAt = Date.now();
      try {
        try {
          lockDb.exec("BEGIN IMMEDIATE");
          lockHeld = true;
        } catch (error) {
          throw new Error(`Could not acquire the deliberate message write lock after ${Date.now() - acquisitionStartedAt} ms (limit ${acquisitionTimeoutMs} ms): ${String(error)}`, { cause: error });
        }
        const failed = await request("needed for the second task");
        expect(failed.status).toBeGreaterThanOrEqual(500);
      } finally {
        try {
          if (lockHeld) lockDb.exec("ROLLBACK");
        } finally {
          lockDb.close();
        }
      }

      const card = async (id: string) => (await api("GET", "/api/bots?messages=20")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)?.messages
        .find((message: { id: string }) => message.id === id);
      expect((await card(firstCard.messageId))?.secret?.superseded).toBeUndefined();

      const third = await request("needed for the third task");
      expect(third.status).toBe(201);
      const thirdCard = (await third.json()) as { messageId: string };
      expect((await card(firstCard.messageId))?.secret).toMatchObject({ superseded: true });
      expect((await card(thirdCard.messageId))?.secret?.superseded).toBeUndefined();
    } finally {
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      await api("PUT", "/api/config", { box: { token: "" } });
    }
  }, 45_000);

  it("keeps credential-card ownership stable while an encrypted phone save is in flight", async () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "omb-phone-secret-races-"));
    const isolatedData = join(isolatedHome, ".openmausbot");
    const isolatedStatic = join(isolatedHome, "static");
    const isolatedGate = join(isolatedHome, "credential-gate");
    const isolatedPort = await freePortBlock([0, 1]);
    const isolatedDump = join(isolatedHome, "fake-claude-dump.json");
    const releaseFile = join(isolatedGate, "release");
    mkdirSync(join(isolatedStatic, "assets"), { recursive: true });
    mkdirSync(isolatedData, { recursive: true });
    mkdirSync(isolatedGate, { recursive: true });
    writeFileSync(join(isolatedStatic, "index.html"), "<!doctype html><title>Phone secret race test</title>");
    writeFileSync(join(isolatedStatic, "assets", "smoke.css"), "body{}");
    writeFileSync(join(isolatedData, "config.json"), JSON.stringify({
      instances: {
        claude: { driver: "claudeAgent", displayName: "Fixture Claude", config: { cli: FAKE_CLAUDE_CLI } },
      },
    }));

    // Models Electron's private utility-process bridge: both saves pause after decryption, before the config commit.
    const desktopPrelude = `data:text/javascript,${encodeURIComponent(`
      const { existsSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const identity = ${JSON.stringify(PHONE_SECRET_TEST_IDENTITY)};
      const gate = ${JSON.stringify(isolatedGate)};
      const release = ${JSON.stringify(releaseFile)};
      const { EventEmitter } = await import("node:events");
      const messages = new EventEmitter();
      let saves = Promise.resolve();
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      Object.defineProperty(process, "parentPort", {
        value: {
          on(event, callback) {
            if (event !== "message") return;
            messages.on(event, callback);
            queueMicrotask(() => callback({ data: identity }));
          },
          postMessage(message) {
            if (message?.type !== "openmausbot:phone-secret-save") return;
            writeFileSync(join(gate, message.requestId + ".started"), message.target);
            saves = saves.then(async () => {
              while (!existsSync(release)) await delay(10);
              try {
                const patch = message.target === "openaiImageApiKey"
                  ? { imageGen: { key: message.value } }
                  : null;
                if (!patch) throw new Error("unsupported test credential target");
                const response = await fetch(
                  "http://127.0.0.1:" + process.env.OMB_PORT + "/api/config?secretStorage=external",
                  {
                    method: "PUT",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(patch),
                  },
                );
                const body = await response.json().catch(() => null);
                if (!response.ok) throw new Error(body?.error || "credential config failed");
                messages.emit("message", { data: {
                  type: "openmausbot:phone-secret-save-result",
                  requestId: message.requestId,
                  ok: true,
                } });
              } catch (error) {
                messages.emit("message", { data: {
                  type: "openmausbot:phone-secret-save-result",
                  requestId: message.requestId,
                  ok: false,
                  error: error instanceof Error ? error.message : String(error),
                } });
              }
            });
          },
        },
      });
    `)}`;
    let isolatedStderr = "";
    const isolatedChild = spawn(
      process.execPath,
      ["--import", desktopPrelude, join(SERVER_DIR, "index.ts")],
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
          FAKE_CLAUDE_MODE: "hang",
          FAKE_CLAUDE_DUMP: isolatedDump,
          OMB_TEST_INTERNAL_CAPABILITY_KEY: TEST_CAPABILITY_KEY,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    isolatedChild.stderr!.on("data", (chunk) => (isolatedStderr += chunk));
    const isolatedApi = async (method: string, path: string, body?: unknown): Promise<{
      status: number;
      body: any;
    }> => {
      const response = await fetch(`http://127.0.0.1:${isolatedPort}${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, body: await response.json() };
    };
    const requestCredential = async (
      botId: string,
      threadId: string,
    ): Promise<{ messageId: string }> => {
      const token = await mintTestCapability(`http://127.0.0.1:${isolatedPort}`, botId, threadId);
      const response = await fetch(`http://127.0.0.1:${isolatedPort}/api/internal/request-credential`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          fromBotId: botId,
          fromThreadId: threadId,
          credentialId: "openaiImageApiKey",
          reason: "needed for this task",
        }),
      });
      expect(response.status).toBe(201);
      return response.json() as Promise<{ messageId: string }>;
    };
    const provideRequests: Array<Promise<Response>> = [];
    const earlyProvisionStatuses: number[] = [];

    try {
      await waitForIsolatedServer(isolatedChild, isolatedPort, () => isolatedStderr);
      const createBot = async () => (await isolatedApi("POST", "/api/bots", {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        requireAvailableModel: true,
      })).body.bot;
      const direct = await createBot();
      const channelOwner = await createBot();
      const channelPeer = await createBot();
      expect((await isolatedApi("PATCH", `/api/bots/${channelPeer.id}`, { chiefOfStaff: true })).status).toBe(200);
      const roomChiefToken = await mintTestCapability(`http://127.0.0.1:${isolatedPort}`, channelPeer.id, channelPeer.threadId);

      const directOriginalThread = direct.threadId as string;
      const directAlternate = await isolatedApi("POST", `/api/bots/${direct.id}/tasks`, { title: "Alternate" });
      expect(directAlternate.status).toBe(201);
      expect((await isolatedApi(
        "POST",
        `/api/bots/${direct.id}/tasks/${directOriginalThread}`,
      )).status).toBe(200);

      const group = (await isolatedApi("POST", "/api/groups", {
        name: "Credential ownership",
        memberIds: [channelOwner.id, channelPeer.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: channelOwner.id } },
      })).body.group;
      const groupOriginalThread = group.threadId as string;
      const groupAlternate = await isolatedApi("POST", `/api/groups/${group.id}/tasks`, { title: "Alternate" });
      expect(groupAlternate.status).toBe(201);
      expect((await isolatedApi(
        "POST",
        `/api/groups/${group.id}/tasks/${groupOriginalThread}`,
      )).status).toBe(200);

      expect((await isolatedApi(
        "POST",
        `/api/bots/${direct.id}/messages`,
        { text: "request a private key" },
      )).status).toBe(202);
      await readJsonFileWhenReady(isolatedDump);
      const directRequest = await requestCredential(direct.id, directOriginalThread);
      expect((await isolatedApi("POST", `/api/bots/${direct.id}/interrupt`, {})).status).toBe(200);
      await expect.poll(async () => {
        const state = (await isolatedApi("GET", "/api/bots?messages=0")).body;
        return state.bots.find((bot: { id: string }) => bot.id === direct.id)?.busy;
      }).toBe(false);
      expect((await isolatedApi("POST", `/api/groups/${group.id}/messages`, { text: "request a private key in the room" })).status).toBe(202);
      await expect.poll(async () => (await isolatedApi("GET", "/api/bots?messages=0")).body.groups
        .find((candidate: { id: string }) => candidate.id === group.id)?.busyBotId, { timeout: 10_000 }).toBe(channelOwner.id);
      const groupRequest = await requestCredential(channelOwner.id, groupOriginalThread);
      expect((await isolatedApi("POST", `/api/groups/${group.id}/interrupt`, {})).status).toBe(200);
      await expect.poll(async () => {
        const state = (await isolatedApi("GET", "/api/bots?messages=0")).body;
        return {
          working: state.groups.find((candidate: { id: string }) => candidate.id === group.id)?.working,
          busy: state.bots.find((bot: { id: string }) => bot.id === channelOwner.id)?.busy,
        };
      }, { timeout: 10_000 }).toEqual({ working: false, busy: false });

      const state = (await isolatedApi("GET", "/api/bots?messages=20")).body;
      const directState = state.bots.find((bot: { id: string }) => bot.id === direct.id);
      const directCard = directState.messages.find(
        (message: { id: string }) => message.id === directRequest.messageId,
      );
      const directUser = directState.messages.find(
        (message: { role: string; text?: string }) => message.role === "user" && message.text === "request a private key",
      );
      const groupCard = state.groups
        .find((candidate: { id: string }) => candidate.id === group.id).messages
        .find((message: { id: string }) => message.id === groupRequest.messageId);
      expect(directCard?.secret?.requestKey).toEqual(expect.any(String));
      expect(directUser?.id).toEqual(expect.any(String));
      expect(groupCard).toMatchObject({ from: { botId: channelOwner.id } });

      const deviceId = "paired-phone";
      const directEnvelope = await sealPhoneSecretForTest({
        version: 1,
        keyId: PHONE_SECRET_TEST_IDENTITY.keyId,
        deviceId,
        botId: direct.id,
        threadId: directOriginalThread,
        messageId: directRequest.messageId,
        target: "openaiImageApiKey",
        requestKey: directCard.secret.requestKey,
      }, "sk-test-direct");
      const groupEnvelope = await sealPhoneSecretForTest({
        version: 1,
        keyId: PHONE_SECRET_TEST_IDENTITY.keyId,
        deviceId,
        botId: channelOwner.id,
        threadId: groupOriginalThread,
        messageId: groupRequest.messageId,
        target: "openaiImageApiKey",
        requestKey: groupCard.secret.requestKey,
      }, "sk-test-channel");
      const provide = (botId: string, messageId: string, envelope: PhoneSecretContext) => fetch(
        `http://127.0.0.1:${isolatedPort}/api/bots/${botId}/secret-cards/${messageId}/provide`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-openmausbot-companion": "1",
            "x-openmausbot-companion-device": deviceId,
          },
          body: JSON.stringify(Object.fromEntries(
            Object.entries(envelope).filter(([key]) => key !== "botId" && key !== "messageId"),
          )),
        },
      );
      // On a third bot, before any credential is configured, so the ownership fixtures below keep their cards.
      const raceBot = await createBot();
      const raceThread = raceBot.threadId as string;
      const supersededRequest = await requestCredential(raceBot.id, raceThread);
      const raceCard = async (messageId: string) => (await isolatedApi("GET", "/api/bots?messages=20")).body.bots
        .find((bot: { id: string }) => bot.id === raceBot.id).messages
        .find((message: { id: string }) => message.id === messageId);
      const supersededEnvelope = await sealPhoneSecretForTest({
        version: 1,
        keyId: PHONE_SECRET_TEST_IDENTITY.keyId,
        deviceId,
        botId: raceBot.id,
        threadId: raceThread,
        messageId: supersededRequest.messageId,
        target: "openaiImageApiKey",
        requestKey: (await raceCard(supersededRequest.messageId)).secret.requestKey,
      }, "sk-test-superseded");
      const supersededProvide = provide(raceBot.id, supersededRequest.messageId, supersededEnvelope);
      await expect.poll(() => readdirSync(isolatedGate).filter((name) => name.endsWith(".started")).length).toBe(1);
      const freshRequest = await requestCredential(raceBot.id, raceThread);
      writeFileSync(releaseFile, "release");
      const rejected = await supersededProvide;
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toMatchObject({ error: expect.stringMatching(/superseded by a newer one/i) });
      expect((await raceCard(supersededRequest.messageId)).secret).toMatchObject({ superseded: true });
      expect((await raceCard(supersededRequest.messageId)).secret.provided).not.toBe(true);
      const freshEnvelope = await sealPhoneSecretForTest({
        version: 1,
        keyId: PHONE_SECRET_TEST_IDENTITY.keyId,
        deviceId,
        botId: raceBot.id,
        threadId: raceThread,
        messageId: freshRequest.messageId,
        target: "openaiImageApiKey",
        requestKey: (await raceCard(freshRequest.messageId)).secret.requestKey,
      }, "sk-test-fresh-card");
      const freshProvide = await provide(raceBot.id, freshRequest.messageId, freshEnvelope);
      expect(freshProvide.status).toBe(200);
      expect(await freshProvide.json()).toEqual({ provided: true, resumed: false });
      // Hand the gate back: the ownership fixtures' saves must start held, with no started markers.
      for (const name of readdirSync(isolatedGate)) rmSync(join(isolatedGate, name));
      provideRequests.push(...[
        provide(direct.id, directRequest.messageId, directEnvelope),
        provide(channelOwner.id, groupRequest.messageId, groupEnvelope),
      ].map((request) => request.then((response) => {
        earlyProvisionStatuses.push(response.status);
        return response;
      })));
      await expect.poll(
        () => ({
          started: readdirSync(isolatedGate).filter((name) => name.endsWith(".started")).length,
          earlyProvisionStatuses,
        }),
        { timeout: 20_000 },
      ).toEqual({ started: 2, earlyProvisionStatuses: [] });

      const expectLocked = async (result: Promise<{ status: number; body: any }>) => {
        const response = await result;
        expect(response.status).toBe(409);
        expect(response.body.error).toMatch(/securely saving a credential/i);
      };
      await expectLocked(isolatedApi("POST", `/api/bots/${direct.id}/messages/${directUser.id}/edit`, {
        text: "rewind under the save",
      }));
      await expectLocked(isolatedApi("POST", `/api/bots/${direct.id}/active-branch`, {
        messageId: directRequest.messageId,
      }));
      await expectLocked(isolatedApi("POST", `/api/bots/${direct.id}/tasks`, { title: "Race" }));
      await expectLocked(isolatedApi(
        "POST",
        `/api/bots/${direct.id}/tasks/${directAlternate.body.task.threadId}`,
      ));
      await expectLocked(isolatedApi("DELETE", `/api/bots/${direct.id}/tasks/${directOriginalThread}`));
      await expectLocked(isolatedApi("DELETE", `/api/bots/${direct.id}`));

      await expectLocked(isolatedApi("POST", `/api/groups/${group.id}/tasks`, { title: "Race" }));
      await expectLocked(isolatedApi(
        "POST",
        `/api/groups/${group.id}/tasks/${groupAlternate.body.task.threadId}`,
      ));
      await expectLocked(isolatedApi("DELETE", `/api/groups/${group.id}/tasks/${groupOriginalThread}`));
      await expectLocked(isolatedApi("PATCH", `/api/groups/${group.id}`, {
        memberIds: [channelPeer.id],
      }));
      const chiefRosterChange = await chiefRoomRequest(`http://127.0.0.1:${isolatedPort}`, roomChiefToken, "manage-room", {
        roomId: group.id, action: "set_members", memberIds: [channelOwner.id, channelPeer.id],
      });
      expect(chiefRosterChange.status).toBe(409);
      expect(chiefRosterChange.body.error).toMatch(/securely saving a credential/i);
      await expectLocked(isolatedApi("DELETE", `/api/groups/${group.id}`));
      await expectLocked(isolatedApi("DELETE", `/api/bots/${channelOwner.id}`));
      await expectLocked(isolatedApi("DELETE", `/api/bots/${channelPeer.id}`));

      writeFileSync(releaseFile, "release");
      const completed = await Promise.all(provideRequests);
      for (const response of completed) expect(response.status).toBe(200);
      expect(await completed[0]!.json()).toEqual({ provided: true, resumed: false });
      expect(await completed[1]!.json()).toEqual({ provided: true, resumed: false });

      const exactRetry = await provide(direct.id, directRequest.messageId, directEnvelope);
      expect(exactRetry.status).toBe(200);
      expect(await exactRetry.json()).toEqual({ provided: true, resumed: false });
      const replacementEnvelope = await sealPhoneSecretForTest({
        version: 1,
        keyId: PHONE_SECRET_TEST_IDENTITY.keyId,
        deviceId,
        botId: direct.id,
        threadId: directOriginalThread,
        messageId: directRequest.messageId,
        target: "openaiImageApiKey",
        requestKey: directCard.secret.requestKey,
      }, "sk-test-replacement");
      const replacement = await provide(direct.id, directRequest.messageId, replacementEnvelope);
      expect(replacement.status).toBe(409);
      expect(await replacement.json()).toMatchObject({ error: expect.stringMatching(/already completed/i) });
    } finally {
      writeFileSync(releaseFile, "release");
      await Promise.allSettled(provideRequests);
      await waitForExit(isolatedChild, { signal: "SIGTERM" });
      await removeTempDir(isolatedHome);
    }
    expectStoppedTestServerCleanly(isolatedChild, isolatedStderr);
  }, 45_000);
});

