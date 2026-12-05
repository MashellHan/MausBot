import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TemplateCard } from "../../shared/share-card.ts";
import { SHARE_FOLDER_MAX_BYTES } from "../../shared/share-folder.ts";
import type { ModelSelection, WireBot, WireGroup } from "../../shared/wire.ts";
import { json, readBody } from "../harness/http.ts";
import type { PackageImportDeps } from "../package-import.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Routine } from "../routines.ts";
import type { SessionRecord } from "../sessions.ts";
import { createShareHost } from "../share.ts";
import { GithubTemplateError } from "../share-github.ts";
import type { GithubConnection } from "../share-github-repo.ts";
import { createCommunityPublisher, type CommunityResult } from "../share-publish.ts";
import type { BotRecord, GroupRecord } from "../store.ts";
import { createTeamTemplates } from "../team-templates.ts";

// config.ts resolves DATA_DIR at import time; isolate into a fresh temp directory before loading Store.
const testDataDir = mkdtempSync(join(tmpdir(), "omb-routes-share-"));
process.env.OMB_DATA_DIR = testDataDir;

const mdb = await import("../message-db.ts");
const { Store } = await import("../store.ts");
const { createShareRoutes, createShareToolRoute, importSource } = await import("./share.ts");
const { dispatchRoutes, PASS } = await import("./table.ts");

type ShareRouteDeps = Parameters<typeof createShareRoutes>[0];
type ShareToolContext = Parameters<ReturnType<typeof createShareToolRoute>>[0];

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const skillText = "---\nname: triage\ndescription: Sort the inbox.\n---\n\n# Triage\n\nNewest first.\n";
const servers: Server[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function memberAuth(scopes: Array<"admin" | "client"> = ["client"]): RequestAuth {
  const session: SessionRecord = {
    id: "sess-1",
    tokenHash: "0".repeat(64),
    label: "Member",
    scopes,
    email: "member@example.com",
    createdAt: 1,
    lastSeenAt: 1,
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
  return { kind: "session", session, via: "bearer", scopes };
}

beforeEach(() => {
  mdb.closeMessageDb();
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  mdb.closeMessageDb();
  rmSync(testDataDir, { recursive: true, force: true });
});

interface SetupOptions {
  localFolders?: boolean;
  withLibrary?: boolean;
  auth?: RequestAuth;
  github?: (person: string | null) => Promise<GithubConnection>;
  submit?: (submission: unknown) => Promise<CommunityResult>;
  signedIn?: boolean;
  fetchTemplate?: ShareRouteDeps["fetchTemplate"];
  who?: string;
}

async function setupHttp(options: SetupOptions = {}) {
  const dataDir = makeTempDir("omb-share-host-");
  const botFolder = makeTempDir("omb-share-bots-");
  const store = new Store(() => sonnet);
  const bot = store.createBot(
    { name: "Helper", title: "Inbox helper", description: "Keeps inbox tidy.", soul: "Be brief.", section: "Ops" },
    { seedMessages: false },
  );
  const hiddenBot = store.createBot({ name: "Hidden", section: "Ops" }, { seedMessages: false });
  store.patchBot(hiddenBot.id, { hidden: true });
  const visibleBots = [bot, hiddenBot];
  const broadcasts: Array<Record<string, unknown>> = [];
  const patches: Array<{ threadId: string; messageId: string; text: string; card: TemplateCard }> = [];

  const publisher = createCommunityPublisher({
    access: () => options.signedIn === false
      ? null
      : { kind: "desktop", url: "https://admin.example.com/api/cloud/pages/token", token: "tok" },
  });

  const host = createShareHost({
    dataDir,
    bots: () => visibleBots,
    groups: () => [],
    routines: () => [],
    brief: () => "Team Ops brief.",
    collectTeamSkills: (list) => ({
      ok: true,
      skipped: [],
      skillsByBot: new Map(list.map((each) => [each.id, [{ name: "triage", description: "Sort the inbox.", instructions: skillText, enabled: true }]])),
    }),
    picture: () => undefined,
    botFolder: (id) => join(botFolder, id),
    publisher: options.submit ? { ...publisher, submit: options.submit } : publisher,
    patch: (threadId, messageId, text, card) => patches.push({ threadId, messageId, text, card }),
  });

  const templates = options.withLibrary ? createTeamTemplates(dataDir) : null;
  const importDepsImpl = async (): Promise<PackageImportDeps> => ({
    store,
    routines: {
      create: () => { throw new Error("unexpected routine create"); },
      remove: () => false,
    },
    skills: {
      install: (_botId, _source, files) => ({
        name: "triage",
        description: "Sort the inbox.",
        enabled: false,
        editable: true,
        source: "file",
        sha256: "0".repeat(64),
        importedAt: "2026-01-01T00:00:00.000Z",
        warnings: [],
        skippedFiles: [],
        files: files.map((file) => file.path),
      }),
      setEnabled: () => ({ error: "unused" }),
    },
    memory: { writeIndex: () => {}, writeTopic: () => {} },
    mcp: { servers: () => ({}), refusal: () => undefined, persist: () => {} },
    sections: { writeBrief: () => {} },
    images: { save: () => "/tmp/img.png" },
    defaultSelection: () => sonnet,
  });

  const deps: ShareRouteDeps = {
    host,
    bots: () => visibleBots,
    routines: () => [] as Routine[],
    localFolders: options.localFolders ?? true,
    importDeps: importDepsImpl,
    publicBot: (record: BotRecord) => ({ ...record } as unknown as WireBot),
    publicGroup: (record: GroupRecord) => ({ ...record, working: false } as WireGroup),
    broadcast: (payload) => broadcasts.push(payload),
    ...(options.fetchTemplate ? { fetchTemplate: options.fetchTemplate } : {}),
    library: templates ? { team: "Acme", templates } : null,
    who: () => options.who ?? "Ada",
    personOf: () => "p_ada",
    ...(options.github ? { github: options.github } : {}),
  };

  const routes = [createShareRoutes(deps)];
  const defaultAuth: RequestAuth = options.auth ?? { kind: "loopback", scopes: ["admin", "client"] };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const handled = await dispatchRoutes(routes, {
        req,
        res,
        url,
        path: url.pathname,
        method: req.method ?? "GET",
        auth: defaultAuth,
        json,
        readBody,
      });
      if (!handled) json(res, 404, { pass: true });
    } catch (error) {
      json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return { base, store, bot, hiddenBot, host, templates, broadcasts, patches, deps, botFolder };
}

describe("importSource", () => {
  it("validates single-source shape, slug rules, absolute path, and file size cap", () => {
    expect(importSource({})).toBe("Paste a GitHub link or choose a folder.");
    expect(importSource({ url: "https://example.com", path: "/tmp" })).toBe("Paste a GitHub link or choose a folder.");
    expect(importSource({ library: "../bad" })).toBe("Choose a template from the team's library.");
    expect(importSource({ library: "ops-helper" })).toEqual({ library: "ops-helper" });
    expect(importSource({ url: "  https://github.com/a/b  " })).toEqual({ url: "https://github.com/a/b" });
    expect(importSource({ url: "   " })).toBe("Paste a GitHub link or choose a folder.");
    expect(importSource({ path: "relative/dir" })).toBe("Choose a folder on this computer.");
    expect(importSource({ path: "/abs/dir" })).toEqual({ path: "/abs/dir" });
    expect(importSource({ files: ["not-object"] })).toBe("Paste a GitHub link or choose a folder.");
    expect(importSource({ files: { "bot.md": 123 } })).toBe("This folder couldn't be read.");
    expect(importSource({ files: { "bot.md": "x".repeat(Math.ceil(SHARE_FOLDER_MAX_BYTES * 1.4) + 1) } })).toBe("This folder is larger than 4 MB.");
    expect(importSource({ files: { "bot.md": "# ok" } })).toEqual({ files: { "bot.md": "# ok" } });
  });
});

describe("createShareRoutes", () => {
  it("returns PASS for unrelated routes and handles export, get, save, download, publish, and delete lifecycle", async () => {
    const submit = vi.fn<NonNullable<SetupOptions["submit"]>>(async () => ({
      ok: true,
      link: "https://github.com/milind-soni/openmausbot-teams/tree/main/teams/helper",
      prUrl: "https://github.com/milind-soni/openmausbot-teams/pull/42",
    }));
    const { base, bot, hiddenBot } = await setupHttp({ submit });

    expect((await fetch(`${base}/api/other`)).status).toBe(404);

    // Export rejects missing department and hidden/missing botId.
    const badDept = await fetch(`${base}/api/share/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ department: "  " }),
    });
    expect(badDept.status).toBe(400);

    const hiddenRes = await fetch(`${base}/api/share/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ botId: hiddenBot.id }),
    });
    expect(hiddenRes.status).toBe(404);

    // Export bot template -> 201 card.
    const exportRes = await fetch(`${base}/api/share/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ botId: bot.id }),
    });
    expect(exportRes.status).toBe(201);
    const card = await exportRes.json() as TemplateCard;
    expect(card.scope).toBe("bot");
    expect(card.name).toBe("Helper");

    // GET template details.
    const getRes = await fetch(`${base}/api/share/${card.id}`);
    expect(getRes.status).toBe(200);
    const got = await getRes.json() as { card: TemplateCard; details: { bots: Array<{ name: string }> } };
    expect(got.details.bots[0]?.name).toBe("Helper");

    // GET /download produces a ZIP archive.
    const zipRes = await fetch(`${base}/api/share/${card.id}/download`);
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("content-type")).toBe("application/zip");
    expect(zipRes.headers.get("cache-control")).toBe("no-store");
    const zipBytes = Buffer.from(await zipRes.arrayBuffer());
    expect(zipBytes.subarray(0, 2).toString("utf8")).toBe("PK");

    // POST /save writes template into chosen target directory.
    const saveTarget = makeTempDir("omb-share-save-");
    const saveRes = await fetch(`${base}/api/share/${card.id}/save`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: saveTarget }),
    });
    expect(saveRes.status).toBe(200);
    const saved = await saveRes.json() as { path: string };
    expect(existsSync(join(saved.path, "bot.md"))).toBe(true);

    // POST /publish submits to community publisher.
    const publishRes = await fetch(`${base}/api/share/${card.id}/publish`, { method: "POST" });
    expect(publishRes.status).toBe(200);
    const published = await publishRes.json() as TemplateCard;
    expect(published.status).toBe("published");
    expect(submit).toHaveBeenCalledTimes(1);

    // DELETE removes the template and subsequent GET returns 404.
    const delRes = await fetch(`${base}/api/share/${card.id}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true });
    expect((await fetch(`${base}/api/share/${card.id}`)).status).toBe(404);
  });

  it("enforces localFolders, GitHub status/refusal codes, team library admin gates, and preview/import flows", async () => {
    // Non-admin member on a Team Cloud with library enabled and disconnected GitHub.
    const memberCtx = await setupHttp({
      localFolders: false,
      withLibrary: true,
      auth: memberAuth(["client"]),
      github: async () => ({ ok: false, reason: "not_connected", message: "Connect GitHub in Apps first." }),
    });

    const ghStatus = await fetch(`${memberCtx.base}/api/share/github`);
    expect(ghStatus.status).toBe(200);
    expect(await ghStatus.json()).toEqual({
      connected: false,
      reason: "not_connected",
      error: "Connect GitHub in Apps first.",
    });

    const exported = await (await fetch(`${memberCtx.base}/api/share/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ botId: memberCtx.bot.id }),
    })).json() as TemplateCard;

    // Non-admin cannot add or remove templates in the team library.
    expect((await fetch(`${memberCtx.base}/api/share/${exported.id}/library`, { method: "POST" })).status).toBe(403);
    expect((await fetch(`${memberCtx.base}/api/share/library/helper`, { method: "DELETE" })).status).toBe(403);

    // Save to disk is refused when localFolders is false.
    expect((await fetch(`${memberCtx.base}/api/share/${exported.id}/save`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/tmp" }),
    })).status).toBe(403);

    // publish-repo validates repo shape and maps GitHub connection refusal to 409.
    expect((await fetch(`${memberCtx.base}/api/share/${exported.id}/publish-repo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo: "not-a-repo" }),
    })).status).toBe(400);
    expect((await fetch(`${memberCtx.base}/api/share/${exported.id}/publish-repo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo: "acme/templates" }),
    })).status).toBe(409);

    // Local folder import is refused when localFolders is false.
    expect((await fetch(`${memberCtx.base}/api/share/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/tmp/some-folder" }),
    })).status).toBe(403);

    // Admin adds to team library, lists it, previews and imports from it, then deletes it.
    const adminCtx = await setupHttp({
      localFolders: true,
      withLibrary: true,
      fetchTemplate: async () => {
        throw new GithubTemplateError("Not found on GitHub.", 404);
      },
      github: async () => ({ ok: false, reason: "not_connected", message: "Connect GitHub in Apps first." }),
    });

    const adminCard = await (await fetch(`${adminCtx.base}/api/share/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ botId: adminCtx.bot.id }),
    })).json() as TemplateCard;

    const addLibRes = await fetch(`${adminCtx.base}/api/share/${adminCard.id}/library`, { method: "POST" });
    expect(addLibRes.status).toBe(201);

    const listLibRes = await fetch(`${adminCtx.base}/api/share/library`);
    expect(listLibRes.status).toBe(200);
    const listBody = await listLibRes.json() as { team: string; templates: Array<{ slug: string }> };
    expect(listBody.team).toBe("Acme");
    expect(listBody.templates.map((t) => t.slug)).toEqual(["helper"]);

    // Preview from library returns details without importing bots.
    const previewRes = await fetch(`${adminCtx.base}/api/share/import?preview=1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ library: "helper" }),
    });
    expect(previewRes.status).toBe(200);
    const previewBody = await previewRes.json() as { details: { bots: Array<{ name: string }> } };
    expect(previewBody.details.bots[0]?.name).toBe("Helper");

    // Import from library adds the bot and broadcasts it.
    const importRes = await fetch(`${adminCtx.base}/api/share/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ library: "helper" }),
    });
    expect(importRes.status).toBe(201);
    const imported = await importRes.json() as { bots: Array<{ name: string }> };
    expect(imported.bots).toHaveLength(1);
    expect(adminCtx.broadcasts.some((event) => event.kind === "bot")).toBe(true);

    // Private GitHub URL 404 falls back to GitHub connection message.
    const gh404 = await fetch(`${adminCtx.base}/api/share/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://github.com/acme/private-repo" }),
    });
    expect(gh404.status).toBe(404);
    expect((await gh404.json() as { error: string }).error).toContain("connect GitHub in Apps first");

    // Delete from team library succeeds for admin.
    expect((await fetch(`${adminCtx.base}/api/share/library/helper`, { method: "DELETE" })).status).toBe(200);
  });
});

describe("createShareToolRoute", () => {
  async function callTool(
    toolRoute: ReturnType<typeof createShareToolRoute>,
    body: unknown,
    extra: Partial<ShareToolContext> = {},
  ) {
    let status = 0;
    let payload: unknown;
    const posted: Array<{ text: string; card: TemplateCard }> = [];
    const result = await toolRoute({
      method: extra.method ?? "POST",
      path: extra.path ?? "/api/internal/share",
      res: {} as ShareToolContext["res"],
      json: (_res, code, data) => {
        status = code;
        payload = data;
      },
      readBody: async () => body,
      bot: extra.bot!,
      threadId: extra.threadId ?? "thread-1",
      personMessage: extra.personMessage !== undefined ? extra.personMessage : null,
      roots: extra.roots ?? [],
      post: (text, card) => {
        posted.push({ text, card });
        return `msg-${posted.length}`;
      },
      actsForAdmin: extra.actsForAdmin,
      githubPerson: extra.githubPerson,
      actingName: extra.actingName,
    });
    return { result, status, payload, posted };
  }

  it("enforces Chief-of-Staff, person-message provenance, root containment, and team library gates", async () => {
    const { bot, deps, botFolder } = await setupHttp({
      localFolders: false,
      withLibrary: true,
      signedIn: false,
    });
    const toolRoute = createShareToolRoute({
      ...deps,
      bots: () => deps.bots({ kind: "loopback", scopes: ["admin"] }),
      routines: () => [],
      importDeps: () => deps.importDeps(null),
    });

    // Unrelated route returns PASS.
    const passCall = await callTool(toolRoute, {}, { bot, path: "/api/internal/other" });
    expect(passCall.result).toBe(PASS);

    // Non-chief cannot share a department.
    const nonChief = await callTool(toolRoute, { action: "export", department: true }, { bot });
    expect(nonChief.status).toBe(403);

    // Publish before export returns 404.
    const pubBeforeExport = await callTool(toolRoute, { action: "publish" }, { bot });
    expect(pubBeforeExport.status).toBe(404);

    // Export posts a card and returns folder guidance.
    const exported = await callTool(toolRoute, { action: "export" }, { bot });
    expect(exported.status).toBe(200);
    expect(exported.posted).toHaveLength(1);
    expect((exported.payload as { text: string }).text).toContain("Made the template folder");

    // Publish without sign-in returns 409 fallback guidance.
    const pubFallback = await callTool(toolRoute, { action: "publish" }, { bot });
    expect(pubFallback.status).toBe(409);

    // Import refuses links/paths absent from the person's own message.
    const unlinkedImport = await callTool(toolRoute, { action: "import", url: "https://github.com/acme/repo" }, {
      bot,
      personMessage: "Please check my email",
    });
    expect(unlinkedImport.status).toBe(403);

    // Import refuses folders outside allowed roots when localFolders is false.
    const outsideDir = makeTempDir("omb-outside-share-");
    writeFileSync(join(outsideDir, "bot.md"), "# not inside root");
    const outsideImport = await callTool(toolRoute, { action: "import", path: outsideDir }, {
      bot,
      personMessage: `Import ${outsideDir}`,
      roots: [botFolder],
    });
    expect(outsideImport.status).toBe(403);

    // Team library actions require admin + person message; admin can list, add, and import.
    const nonAdminLib = await callTool(toolRoute, { action: "list_team_library" }, {
      bot,
      personMessage: "List team templates",
      actsForAdmin: false,
    });
    expect(nonAdminLib.status).toBe(403);

    const emptyLib = await callTool(toolRoute, { action: "list_team_library" }, {
      bot,
      personMessage: "List team templates",
      actsForAdmin: true,
    });
    expect(emptyLib.status).toBe(200);
    expect((emptyLib.payload as { text: string }).text).toContain("has no templates yet");

    const addLib = await callTool(toolRoute, { action: "add_to_team_library" }, {
      bot,
      personMessage: "Add to team library",
      actsForAdmin: true,
      actingName: "Ada",
    });
    expect(addLib.status).toBe(201);

    const listedLib = await callTool(toolRoute, { action: "list_team_library" }, {
      bot,
      personMessage: "List team templates",
      actsForAdmin: true,
    });
    expect(listedLib.status).toBe(200);
    expect((listedLib.payload as { text: string }).text).toContain("- helper: Helper");

    const importMissingSlug = await callTool(toolRoute, { action: "import_from_team_library", slug: "nope" }, {
      bot,
      personMessage: "Import nope",
      actsForAdmin: true,
    });
    expect(importMissingSlug.status).toBe(404);

    // publish_to_repo requires repository named in personMessage.
    const unmentionedRepo = await callTool(toolRoute, { action: "publish_to_repo", repo: "acme/templates" }, {
      bot,
      personMessage: "Publish it somewhere",
      actsForAdmin: true,
    });
    expect(unmentionedRepo.status).toBe(403);

    // Unknown action returns 400.
    const badAction = await callTool(toolRoute, { action: "unknown" }, { bot });
    expect(badAction.status).toBe(400);
  });
});
