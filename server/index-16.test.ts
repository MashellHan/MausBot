import { describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BASE, mintTestCapability, api, readJsonFileWhenReady, home, fakeClaudeDump, useIndexServer } from "./testing/index-fixture.ts";
useIndexServer();
describe("section context API", () => {
  it("keeps user-managed briefs isolated by live section and clears them explicitly", async () => {
    const work = (await api("POST", "/api/bots")).body.bot;
    const personal = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${work.id}`, { section: "Work" });
      await api("PATCH", `/api/bots/${personal.id}`, { section: "Personal" });

      const saved = await api("PUT", "/api/section-context?section=Work", { text: "# Goals\n- Ship Friday" });
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({ section: "Work", label: "Work", text: "# Goals\n- Ship Friday" });
      expect(saved.body.updatedAt).toEqual(expect.any(Number));

      const read = await api("GET", "/api/section-context?section=%20Work%20");
      expect(read.body.text).toBe("# Goals\n- Ship Friday");
      expect((await api("GET", "/api/section-context?section=Personal")).body.text).toBe("");
      expect((await api("GET", "/api/section-context?section=")).body.label).toBe("General");

      const cleared = await api("PUT", "/api/section-context?section=Work", { text: "  " });
      expect(cleared.body).toMatchObject({ text: "", updatedAt: null });
      expect((await api("GET", "/api/section-context?section=Work")).body.text).toBe("");
    } finally {
      await api("DELETE", `/api/bots/${work.id}`);
      await api("DELETE", `/api/bots/${personal.id}`);
    }
  });

  it("rejects missing, unknown, invalid, and oversized section context writes", async () => {
    expect((await api("GET", "/api/section-context")).status).toBe(400);
    expect((await api("PUT", "/api/section-context?section=Missing", { text: "x" })).status).toBe(404);
    expect((await api("PUT", "/api/section-context?section=", { text: 7 })).status).toBe(400);
    const oversized = await api("PUT", "/api/section-context?section=", { text: "x".repeat(24_001) });
    expect(oversized.status).toBe(400);
    expect(oversized.body.error).toContain("24KB");
  });
});


describe("bot memory API", () => {
  const workspaceOf = (botId: string) => join(home, ".openmausbot", "workspaces", botId);

  it("lets a bot attach a file it made, and serves it only through that message", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const workspace = workspaceOf(bot.id);
      mkdirSync(workspace, { recursive: true });
      const xlsx = Buffer.from("PK-fake-workbook-bytes");
      writeFileSync(join(workspace, "budget.xlsx"), xlsx);
      writeFileSync(join(workspace, "song.mp3"), "ID3-fake-audio");
      writeFileSync(join(workspace, "page.html"), "<script>alert(1)</script>");
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const attach = (body: unknown) => fetch(`${BASE}/api/internal/attach-file`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      const attached = await attach({ path: "budget.xlsx", name: "Q3 budget.xlsx" });
      expect(attached.status).toBe(200);
      expect(await attached.json()).toMatchObject({ ok: true, name: "Q3 budget.xlsx", bytes: xlsx.byteLength });
      expect((await attach({ path: "song.mp3" })).status).toBe(200);

      const dump = await api("GET", `/api/threads/${bot.threadId}/export?format=json`);
      const exported = (dump.body.messages as Array<{ id: string; role: string; kind: string; text?: string; attachments?: Array<{ kind: string; path?: string; mime: string; name?: string }> }>)
        .filter((message) => message.attachments?.length);
      expect(exported).toHaveLength(2);
      expect(exported[0]).toMatchObject({
        role: "bot",
        kind: "text",
        attachments: [{
          kind: "file",
          name: "Q3 budget.xlsx",
          mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        }],
      });
      expect(exported[0]!.attachments![0]).not.toHaveProperty("path");
      expect(exported[1]!.attachments![0]).toMatchObject({ kind: "file", name: "song.mp3", mime: "audio/mpeg" });
      expect(exported[1]!.attachments![0]).not.toHaveProperty("path");

      const live = await api("GET", `/api/threads/${bot.threadId}/messages`);
      const messages = (live.body.messages as Array<{ id: string; role: string; kind: string; text?: string; attachments?: Array<{ kind: string; path: string; mime: string; name?: string }> }>)
        .filter((message) => message.attachments?.length);
      expect(messages).toHaveLength(2);

      const serve = (messageId: string, path: string) => fetch(`${BASE}/api/threads/${bot.threadId}/messages/${messageId}/file`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path }),
      });
      const first = messages[0]!;
      const served = await serve(first.id, first.attachments![0]!.path);
      expect(served.status).toBe(200);
      expect(served.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      expect(served.headers.get("content-disposition")).toContain("Q3 budget.xlsx");
      expect(Buffer.from(await served.arrayBuffer())).toEqual(xlsx);
      const audio = await serve(messages[1]!.id, messages[1]!.attachments![0]!.path);
      expect(audio.status).toBe(200);
      expect(audio.headers.get("content-type")).toBe("audio/mpeg");

      expect((await serve(messages[1]!.id, first.attachments![0]!.path)).status).toBe(403);
      expect((await serve(first.id, join(workspace, "budget.xlsx"))).status).toBe(403);

      const missing = await attach({ path: "/home/cua/workspace/none.pdf" });
      expect(missing.status).toBe(404);
      expect(((await missing.json()) as { error: string }).error).toContain("/home/cua/workspace");
      const unsupported = await attach({ path: "page.html" });
      expect(unsupported.status).toBe(415);
      expect(((await unsupported.json()) as { error: string }).error).toContain("Supported:");
      expect((await attach({ path: "" })).status).toBe(400);
      expect((await attach({ path: join(home, "outside.pdf") })).status).toBeGreaterThanOrEqual(403);

      // A link inside the roots: a junction on Windows (no privilege needed), a symlink elsewhere.
      mkdirSync(join(home, "outside-dir"), { recursive: true });
      writeFileSync(join(home, "outside.pdf"), "%PDF-outside");
      writeFileSync(join(home, "outside-dir", "secret.pdf"), "%PDF-secret");
      expect((await attach({ path: "../../../outside.pdf" })).status).toBeGreaterThanOrEqual(403);
      symlinkSync(join(home, "outside-dir"), join(workspace, "escape"), "junction");
      expect(readFileSync(join(workspace, "escape", "secret.pdf"), "utf8")).toBe("%PDF-secret");
      expect((await attach({ path: "escape/secret.pdf" })).status).toBeGreaterThanOrEqual(403);
      const afterRefusals = await api("GET", `/api/threads/${bot.threadId}/export?format=json`);
      expect((afterRefusals.body.messages as Array<{ attachments?: unknown[] }>).filter((message) => message.attachments?.length)).toHaveLength(2);

      const exec = await fetch(`${BASE}/api/internal/vm-exec`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ command: "ls" }),
      });
      expect(exec.status).toBe(409);
      expect(((await exec.json()) as { error: string }).error).toContain("no Local VM or Self-hosted VPS desktop");

      for (let count = 2; count < 10; count += 1) expect((await attach({ path: "song.mp3" })).status).toBe(200);
      const flooded = await attach({ path: "song.mp3" });
      expect(flooded.status).toBe(429);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("lets a bot send an archive, served only as a download", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const workspace = workspaceOf(bot.id);
      mkdirSync(workspace, { recursive: true });
      const tarball = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e]);
      writeFileSync(join(workspace, "Site.TAR.GZ"), tarball);
      writeFileSync(join(workspace, "bundle.cab"), "MSCF");
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const attach = (body: unknown) => fetch(`${BASE}/api/internal/attach-file`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      const attached = await attach({ path: "Site.TAR.GZ" });
      expect(attached.status).toBe(200);
      expect(await attached.json()).toMatchObject({ ok: true, name: "Site.TAR.gz", bytes: tarball.byteLength });
      expect((await attach({ path: "bundle.cab" })).status).toBe(415);

      const dump = await api("GET", `/api/threads/${bot.threadId}/export?format=json`);
      const [exported] = (dump.body.messages as Array<{ id: string; attachments?: Array<{ kind: string; path?: string; mime: string; name?: string }> }>)
        .filter((entry) => entry.attachments?.length);
      expect(exported!.attachments).toEqual([expect.objectContaining({ kind: "file", name: "Site.TAR.gz", mime: "application/gzip" })]);
      expect(exported!.attachments![0]).not.toHaveProperty("path");

      const live = await api("GET", `/api/threads/${bot.threadId}/messages`);
      const [message] = (live.body.messages as Array<{ id: string; attachments?: Array<{ kind: string; path: string; mime: string; name?: string }> }>)
        .filter((entry) => entry.attachments?.length);

      const served = await fetch(`${BASE}/api/threads/${bot.threadId}/messages/${message!.id}/file`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: message!.attachments![0]!.path }),
      });
      expect(served.status).toBe(200);
      expect(served.headers.get("content-type")).toBe("application/gzip");
      expect(served.headers.get("content-disposition")).toMatch(/^attachment; filename="Site\.TAR\.gz"/);
      expect(served.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await served.arrayBuffer())).toEqual(tarball);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("delivers a file a host engine's turn saved outside its folders by copy, and nothing else from there", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const attachWith = (token: string, path: string) => fetch(`${BASE}/api/internal/attach-file`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ path }),
      });
      // A real turn has made its folders before the engine starts.
      mkdirSync(workspaceOf(bot.id), { recursive: true });
      const designs = join(home, "Desktop", "designs", "2026-10-08_News");
      mkdirSync(designs, { recursive: true });
      const old = join(designs, "last-week.jpg");
      writeFileSync(old, "jpeg-old");
      utimesSync(old, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
      // Full access may send any readable file; below it, only a file saved this turn.
      expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" })).status).toBe(200);

      const plain = await mintTestCapability(BASE, bot.id, bot.threadId);
      writeFileSync(join(designs, "PREVIEW.jpg"), "jpeg-new");
      expect((await attachWith(plain, join(designs, "PREVIEW.jpg"))).status).toBe(403);

      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { deliversSavedFiles: true });
      writeFileSync(join(designs, "PREVIEW.jpg"), "jpeg-this-turn");
      const attached = await attachWith(token, join(designs, "PREVIEW.jpg"));
      expect(attached.status).toBe(200);
      const old403 = await attachWith(token, old);
      expect(old403.status).toBe(403);
      expect(((await old403.json()) as { error: string }).error).toContain("not saved during this turn");
      expect((await attachWith(token, designs)).status).toBe(400);

      const live = await api("GET", `/api/threads/${bot.threadId}/messages`);
      const delivered = (live.body.messages as Array<{ id: string; attachments?: Array<{ path: string }> }>)
        .filter((message) => message.attachments?.length);
      expect(delivered).toHaveLength(1);
      const copy = delivered[0]!.attachments![0]!.path;
      expect(readFileSync(join(designs, "PREVIEW.jpg"), "utf8")).toBe("jpeg-this-turn");
      const served = await fetch(`${BASE}/api/threads/${bot.threadId}/messages/${delivered[0]!.id}/file`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: copy }),
      });
      expect(served.status).toBe(200);
      expect(Buffer.from(await served.arrayBuffer()).toString()).toBe("jpeg-this-turn");
      expect((await fetch(`${BASE}/api/threads/${bot.threadId}/messages/${delivered[0]!.id}/file`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: join(designs, "PREVIEW.jpg") }),
      })).status).toBe(403);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("delivers any readable file at Full access on a self-hosted install, and only there", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const attachWith = (token: string, path: string) => fetch(`${BASE}/api/internal/attach-file`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ path }),
      });
      mkdirSync(workspaceOf(bot.id), { recursive: true });
      const shared = join(home, "Team", "Shared");
      mkdirSync(shared, { recursive: true });
      const old = join(shared, "report.pdf");
      writeFileSync(old, "%PDF-shared");
      utimesSync(old, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
      writeFileSync(join(shared, ".env"), "TOKEN=x");

      expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" })).status).toBe(200);
      const asking = await mintTestCapability(BASE, bot.id, bot.threadId, { deliversSavedFiles: true });
      expect((await attachWith(asking, old)).status).toBe(403);

      expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "full" })).status).toBe(200);
      const hosted = await mintTestCapability(BASE, bot.id, bot.threadId);
      expect((await attachWith(hosted, old)).status).toBe(403);
      const full = await mintTestCapability(BASE, bot.id, bot.threadId, { deliversSavedFiles: true });
      expect((await attachWith(full, old)).status).toBe(200);
      expect((await attachWith(full, join(shared, ".env"))).status).toBe(403);
      expect(readFileSync(old, "utf8")).toBe("%PDF-shared");
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps a turn to its attachment limit when the calls arrive at the same time", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const workspace = workspaceOf(bot.id);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, "song.mp3"), "ID3-fake-audio");
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const attach = () => fetch(`${BASE}/api/internal/attach-file`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ path: "song.mp3" }),
      });
      const statuses = (await Promise.all(Array.from({ length: 16 }, attach))).map((response) => response.status);
      expect(statuses.filter((status) => status === 200)).toHaveLength(10);
      expect(statuses.filter((status) => status === 429)).toHaveLength(6);
      const dump = await api("GET", `/api/threads/${bot.threadId}/export?format=json`);
      expect((dump.body.messages as Array<{ attachments?: unknown[] }>).filter((message) => message.attachments?.length)).toHaveLength(10);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("serves an image the bot attached through its message, and only that message's own attachments", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const workspace = workspaceOf(bot.id);
      mkdirSync(workspace, { recursive: true });
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("chart-pixels")]);
      writeFileSync(join(workspace, "chart.png"), png);
      writeFileSync(join(workspace, "notes.txt"), "not an attachment of that message");
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const attached = await fetch(`${BASE}/api/internal/attach-file`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ path: "chart.png" }),
      });
      expect(attached.status).toBe(200);
      const live = await api("GET", `/api/threads/${bot.threadId}/messages`);
      const message = (live.body.messages as Array<{ id: string; attachments?: Array<{ kind: string; path: string; mime: string }> }>)
        .find((candidate) => candidate.attachments?.length)!;
      const image = message.attachments![0]!;
      expect(image).toMatchObject({ kind: "image", mime: "image/png" });

      const serve = (path: string) => fetch(`${BASE}/api/threads/${bot.threadId}/messages/${message.id}/file`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path }),
      });
      const served = await serve(image.path);
      expect(served.status).toBe(200);
      expect(served.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await served.arrayBuffer())).toEqual(png);
      expect((await serve(join(workspace, "chart.png"))).status).toBe(403);
      expect((await serve(join(workspace, "notes.txt"))).status).toBe(403);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("tells a room when a bot recalls from its private chat, once per source thread", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Ops", memberIds: [bot.id] })).body.group;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const privateThreadId = bot.threadId as string;
      const roomThreadId = room.threadId as string;

      expect((await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "The pricing page audit found three broken links",
      })).status).toBe(202);
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBe(false);

      const searchFrom = async (fromThreadId: string, q = "audit broken links") =>
        fetch(
          `${BASE}/api/internal/session-search?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(fromThreadId)}&q=${encodeURIComponent(q)}`,
          { headers: { authorization: `Bearer ${await mintTestCapability(BASE, bot.id, fromThreadId)}` } },
        );
      const roomActivity = async () => {
        const dump = await api("GET", `/api/threads/${roomThreadId}/export?format=json`);
        const messages = (dump.body.messages ?? []) as Array<{ kind?: string; tool?: { name?: string } }>;
        return messages.filter((message) => message.kind === "activity" && /recalled/.test(message.tool?.name ?? ""));
      };

      const first = await searchFrom(roomThreadId);
      expect(first.status).toBe(200);
      const firstHits = ((await first.json()) as { hits: Array<Record<string, unknown>> }).hits;
      expect(firstHits).toHaveLength(1);
      expect(firstHits[0]).toMatchObject({ threadId: privateThreadId, current: false, crossed: true });

      const announced = await roomActivity();
      expect(announced).toHaveLength(1);
      expect(announced[0]!.tool?.name).toContain("recalled 1 message from its private chat with you");

      expect((await searchFrom(roomThreadId)).status).toBe(200);
      expect(await roomActivity()).toHaveLength(1);

      const read = await fetch(
        `${BASE}/api/internal/session-read?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(roomThreadId)}&threadId=${encodeURIComponent(privateThreadId)}&messageId=${encodeURIComponent(String(firstHits[0]!.messageId))}`,
        { headers: { authorization: `Bearer ${await mintTestCapability(BASE, bot.id, roomThreadId)}` } },
      );
      expect(read.status).toBe(200);
      expect(await read.json()).toMatchObject({ crossed: true });
      expect(await roomActivity()).toHaveLength(1);

      const own = await searchFrom(privateThreadId);
      expect(own.status).toBe(200);
      const ownHits = ((await own.json()) as { hits: Array<Record<string, unknown>> }).hits;
      expect(ownHits[0]).toMatchObject({ current: true, crossed: false });
      expect(await roomActivity()).toHaveLength(1);

      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "The deploy checklist was signed off" })).status).toBe(202);
      await api("POST", `/api/groups/${room.id}/interrupt`, {});
      const roomHits = ((await (await searchFrom(privateThreadId, "deploy checklist signed")).json()) as { hits: Array<Record<string, unknown>> }).hits;
      expect(roomHits[0]).toMatchObject({ threadId: roomThreadId, room: "Ops" });
      const roomRead = await fetch(
        `${BASE}/api/internal/session-read?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(privateThreadId)}&threadId=${encodeURIComponent(roomThreadId)}&messageId=${encodeURIComponent(String(roomHits[0]!.messageId))}`,
        { headers: { authorization: `Bearer ${await mintTestCapability(BASE, bot.id, privateThreadId)}` } },
      );
      expect(roomRead.status).toBe(200);
      expect(await roomRead.json()).toMatchObject({ text: "The deploy checklist was signed off", crossed: false });

      const otherRoom = (await api("POST", "/api/groups", { name: "Launch", memberIds: [bot.id] })).body.group;
      try {
        const otherThreadId = otherRoom.threadId as string;
        const fromOther = ((await (await searchFrom(otherThreadId, "deploy checklist signed")).json()) as { hits: Array<Record<string, unknown>> }).hits;
        expect(fromOther[0]).toMatchObject({ threadId: roomThreadId, crossed: false });
        const across = await fetch(
          `${BASE}/api/internal/session-read?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(otherThreadId)}&threadId=${encodeURIComponent(roomThreadId)}&messageId=${encodeURIComponent(String(fromOther[0]!.messageId))}`,
          { headers: { authorization: `Bearer ${await mintTestCapability(BASE, bot.id, otherThreadId)}` } },
        );
        expect(across.status).toBe(200);
        expect(await across.json()).toMatchObject({ crossed: false });
        const otherDump = await api("GET", `/api/threads/${otherThreadId}/export?format=json`);
        expect(((otherDump.body.messages ?? []) as Array<{ kind?: string; tool?: { name?: string } }>)
          .filter((message) => message.kind === "activity" && /recalled/.test(message.tool?.name ?? ""))).toEqual([]);
      } finally {
        await api("DELETE", `/api/groups/${otherRoom.id}`);
      }
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("session_search recalls the bot's own earlier task from a later one, and only its own", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    const other = (await api("POST", "/api/bots", {})).body.bot;
    try {
      for (const b of [bot, other]) {
        expect((await api("PATCH", `/api/bots/${b.id}`, {
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        })).status).toBe(200);
      }
      const firstThreadId = bot.threadId;

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "The site audit found three broken links on the pricing page",
      })).status).toBe(202);
      const dump = await readJsonFileWhenReady<{
        systemPrompt?: string;
        mcpConfig: { mcpServers: { agents: { env: { OMB_COMMS_TOKEN: string } } } };
      }>(fakeClaudeDump);
      expect(dump.systemPrompt ?? "").toContain("session_search");
      // A capability is bound to one bot and thread, minted per turn: each search mints its own.
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBe(false);

      expect((await api("POST", `/api/bots/${other.id}/messages`, {
        text: "my own audit found broken links as well",
      })).status).toBe(202);
      await api("POST", `/api/bots/${other.id}/interrupt`);

      const next = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Follow-up" });
      expect(next.status).toBe(201);
      const laterThreadId = next.body.task.threadId as string;
      const search = async (q: string, fromThreadId = laterThreadId, fromBotId = bot.id) =>
        fetch(
          `${BASE}/api/internal/session-search?fromBotId=${encodeURIComponent(fromBotId)}&fromThreadId=${encodeURIComponent(fromThreadId)}&q=${encodeURIComponent(q)}`,
          { headers: { authorization: `Bearer ${await mintTestCapability(BASE, fromBotId, fromThreadId)}` } },
        );

      const found = await search("audit broken links");
      expect(found.status).toBe(200);
      const { hits } = (await found.json()) as { hits: Array<Record<string, unknown>> };
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({ threadId: firstThreadId, role: "user", current: false });
      expect(String(hits[0]!.snippet)).toContain("[broken] [links]");
      expect(hits[0]!.task).toBeTypeOf("string");

      const theirs = (await (await search("audit broken links", other.threadId, other.id)).json()) as { hits: Array<{ threadId: string; messageId: string }> };
      expect(theirs.hits.map((hit) => hit.threadId)).toEqual([other.threadId]);

      const read = async (threadId: string, messageId: string, fromBotId = bot.id, fromThreadId = laterThreadId) =>
        fetch(
          `${BASE}/api/internal/session-read?fromBotId=${encodeURIComponent(fromBotId)}&fromThreadId=${encodeURIComponent(fromThreadId)}&threadId=${encodeURIComponent(threadId)}&messageId=${encodeURIComponent(messageId)}`,
          { headers: { authorization: `Bearer ${await mintTestCapability(BASE, fromBotId, fromThreadId)}` } },
        );
      const whole = await read(firstThreadId, String(hits[0]!.messageId));
      expect(whole.status).toBe(200);
      expect(await whole.json()).toMatchObject({
        threadId: firstThreadId,
        role: "user",
        text: "The site audit found three broken links on the pricing page",
      });
      expect((await read(other.threadId, theirs.hits[0]!.messageId)).status).toBe(404);
      expect((await read(firstThreadId, "")).status).toBe(400);

      expect((await search("audit", other.threadId)).status).toBe(403);
      expect((await search("")).status).toBe(400);
      expect((await fetch(`${BASE}/api/internal/session-search?fromBotId=${bot.id}&q=audit`)).status).toBe(401);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("POST", `/api/bots/${other.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("DELETE", `/api/bots/${other.id}`);
    }
  });

  it("tells the desktop whether to hold the computer awake for a routine due within the hour", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    let routineId: string | null = null;
    try {
      const idle = await api("GET", "/api/routines/wake");
      expect(idle.status).toBe(200);
      expect(typeof idle.body.hold).toBe("boolean");
      const at = Date.now() + 10 * 60_000;
      const created = await api("POST", "/api/routines", {
        name: "Inbox digest", prompt: "Summarise the inbox", botId: bot.id,
        schedule: { type: "once", at },
      });
      expect(created.status).toBe(201);
      routineId = created.body.routine.id as string;
      const soon = await api("GET", "/api/routines/wake");
      expect(soon.body).toEqual({ hold: true, reason: "due", at });
    } finally {
      if (routineId) await api("DELETE", `/api/routines/${routineId}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("marks every unseen routine failure seen through one client endpoint", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    let missedRoutineId: string | null = null;
    let failingRoutineId: string | null = null;
    const mine = (snapshot: { runs: Array<{ id: string; routineId: string; status: string; seenAt?: number }> }, id: string | null) =>
      id ? snapshot.runs.filter((run) => run.routineId === id) : [];
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "ghost", model: "unavailable-fixture" },
      })).status).toBe(200);
      const missed = await api("POST", "/api/routines", {
        name: "Long-stale digest", prompt: "Summarise the week", botId: bot.id,
        schedule: { type: "once", at: Date.now() - 13 * 3_600_000 },
      });
      expect(missed.status).toBe(201);
      missedRoutineId = missed.body.routine.id as string;
      const failing = await api("POST", "/api/routines", {
        name: "Doomed brief", prompt: "Try the work", botId: bot.id,
        schedule: { type: "once", at: Date.now() + 3_600_000 },
      });
      expect(failing.status).toBe(201);
      failingRoutineId = failing.body.routine.id as string;
      expect((await api("POST", `/api/routines/${failingRoutineId}/run`)).status).toBe(201);

      await expect.poll(async () => {
        const snapshot = (await api("GET", "/api/routines")).body;
        return [mine(snapshot, missedRoutineId).some((run) => run.status === "missed"),
          mine(snapshot, failingRoutineId).some((run) => run.status === "failed")];
      }, { timeout: 20_000 }).toEqual([true, true]);

      const sweep = await api("POST", "/api/routine-runs/seen-all");
      expect(sweep.status).toBe(200);
      const stampedIds = new Set<string>();
      for (const run of sweep.body.runs as Array<{ id: string; routineId: string; seenAt?: number }>) {
        if ([missedRoutineId, failingRoutineId].includes(run.routineId)) {
          stampedIds.add(run.id);
          expect(run.seenAt).toBeTypeOf("number");
        }
      }
      const snapshot = (await api("GET", "/api/routines")).body;
      const problems = [...mine(snapshot, missedRoutineId), ...mine(snapshot, failingRoutineId)]
        .filter((run) => ["failed", "missed"].includes(run.status));
      expect(problems).toHaveLength(2);
      for (const run of problems) expect(stampedIds.has(run.id)).toBe(true);

      const again = await api("POST", "/api/routine-runs/seen-all");
      expect(again.status).toBe(200);
      expect((again.body.runs as Array<{ id: string }>).filter((run) => stampedIds.has(run.id))).toEqual([]);
    } finally {
      if (missedRoutineId) await api("DELETE", `/api/routines/${missedRoutineId}`).catch(() => undefined);
      if (failingRoutineId) await api("DELETE", `/api/routines/${failingRoutineId}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("session_search by time lists the bot's recent messages, its rooms included, and only its own", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    const other = (await api("POST", "/api/bots", {})).body.bot;
    let groupId: string | null = null;
    try {
      for (const b of [bot, other]) {
        expect((await api("PATCH", `/api/bots/${b.id}`, {
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        })).status).toBe(200);
      }
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Please reconcile the September invoices" })).status).toBe(202);
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      expect((await api("POST", `/api/bots/${other.id}/messages`, { text: "Not this bot's business" })).status).toBe(202);
      await api("POST", `/api/bots/${other.id}/interrupt`);
      // mentions-only: the room line is stored without starting a turn
      const created = await api("POST", "/api/groups", {
        name: "Standup", memberIds: [bot.id, other.id],
        setup: { bulletin: "", defaultResponder: { kind: "mentions" } },
      });
      expect(created.status).toBe(201);
      groupId = created.body.group.id as string;
      const roomThreadId = created.body.group.threadId as string;
      expect((await api("POST", `/api/groups/${groupId}/messages`, { text: "Standup: what did everyone do yesterday?" })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.some((candidate: { id: string; busy?: boolean }) => [bot.id, other.id].includes(candidate.id) && candidate.busy);
      }, { timeout: 5_000 }).toBe(false);

      const search = async (params: Record<string, string>, fromBotId = bot.id, fromThreadId = bot.threadId) =>
        fetch(
          `${BASE}/api/internal/session-search?${new URLSearchParams({ fromBotId, fromThreadId, ...params })}`,
          { headers: { authorization: `Bearer ${await mintTestCapability(BASE, fromBotId, fromThreadId)}` } },
        );

      const recent = await search({ since: "1d" });
      expect(recent.status).toBe(200);
      const { hits } = (await recent.json()) as { hits: Array<Record<string, unknown>> };
      const texts = hits.map((hit) => String(hit.snippet));
      expect(texts.some((text) => text.includes("Standup: what did everyone do yesterday?"))).toBe(true);
      expect(texts.some((text) => text.includes("Please reconcile the September invoices"))).toBe(true);
      expect(texts.some((text) => text.includes("Not this bot's business"))).toBe(false);
      const roomHit = hits.find((hit) => hit.threadId === roomThreadId)!;
      expect(roomHit).toMatchObject({ room: "Standup", crossed: false, current: false });
      expect(hits.find((hit) => hit.threadId === bot.threadId)).toMatchObject({ current: true });
      for (let index = 1; index < hits.length; index += 1) expect(Number(hits[index - 1]!.at)).toBeGreaterThanOrEqual(Number(hits[index]!.at));

      const worded = (await (await search({ q: "reconcile invoices", since: "1d" })).json()) as { hits: Array<{ threadId: string }> };
      expect(worded.hits.map((hit) => hit.threadId)).toEqual([bot.threadId]);
      const future = (await (await search({ since: String(Date.now() + 60_000) })).json()) as { hits: unknown[] };
      expect(future.hits).toEqual([]);

      const oneDay = (await (await search({ since: "today", until: "today" })).json()) as { hits: Array<{ snippet: string }> };
      expect(oneDay.hits.map((hit) => String(hit.snippet)).some((text) => text.includes("Please reconcile the September invoices"))).toBe(true);

      const fromRoom = (await (await search({ since: "1d" }, bot.id, roomThreadId)).json()) as { hits: Array<Record<string, unknown>> };
      expect(fromRoom.hits.find((hit) => hit.threadId === bot.threadId)).toMatchObject({ crossed: true });
      expect(fromRoom.hits.find((hit) => hit.threadId === roomThreadId)).toMatchObject({ crossed: false, current: true });

      expect((await search({ since: "soon" })).status).toBe(400);
      expect((await search({ q: "x", until: "later" })).status).toBe(400);
      expect((await search({})).status).toBe(400);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("POST", `/api/bots/${other.id}/interrupt`);
      if (groupId) await api("DELETE", `/api/groups/${groupId}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("DELETE", `/api/bots/${other.id}`);
    }
  });

  it("reads empty memory for a fresh bot and 404s a bot that does not exist", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const fresh = await api("GET", `/api/bots/${bot.id}/memory`);
      expect(fresh.status).toBe(200);
      expect(fresh.body).toMatchObject({ text: "", truncated: false, topics: [], logs: [] });
      expect((await api("GET", "/api/bots/does-not-exist/memory")).status).toBe(404);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("round-trips a MEMORY.md edit and rejects non-string or oversized text", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const saved = await api("PUT", `/api/bots/${bot.id}/memory`, { text: "# Memory\n- prefers pnpm\n" });
      expect(saved.status).toBe(200);
      expect(saved.body.truncated).toBe(false);
      const read = await api("GET", `/api/bots/${bot.id}/memory`);
      expect(read.body.text).toBe("# Memory\n- prefers pnpm\n");
      expect(readFileSync(join(workspaceOf(bot.id), "MEMORY.md"), "utf8")).toContain("prefers pnpm");

      expect((await api("PUT", `/api/bots/${bot.id}/memory`, { text: 7 })).status).toBe(400);
      expect((await api("PUT", `/api/bots/${bot.id}/memory`, {})).status).toBe(400);
      const big = await api("PUT", `/api/bots/${bot.id}/memory`, { text: "x".repeat(256 * 1024 + 1) });
      expect(big.status).toBe(400);
      expect(big.body.error).toContain("256KB");
      expect((await api("GET", `/api/bots/${bot.id}/memory`)).body.text).toBe("# Memory\n- prefers pnpm\n");
      expect((await api("PUT", "/api/bots/does-not-exist/memory", { text: "x" })).status).toBe(404);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

});
