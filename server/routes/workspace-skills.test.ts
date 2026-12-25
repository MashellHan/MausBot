import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../config.ts";
import { DATA_DIR } from "../config.ts";
import { provideGithubSignIn } from "../github/token.ts";
import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { zipFolder } from "../share-zip.ts";
import { SKILL_FOLDER_LIMITS } from "../skill-folder.ts";
import { installSkill, listSkills } from "../skills.ts";
import type { Store } from "../store.ts";
import { fakeGitHub } from "../testing/fake-github.ts";
import { callRoute } from "./call-route.ts";
import { dispatchRoutes, PASS } from "./table.ts";
import { createWorkspaceSkillsRoutes, type WorkspaceSkillsRouteDeps } from "./workspace-skills.ts";

const OWNER_AUTH = { kind: "loopback", scopes: ["admin", "client"] } as unknown as RequestAuth;
const CLIENT_AUTH = { kind: "session", scopes: ["client"], session: { id: "s1", email: "user@acme.test" } } as unknown as RequestAuth;
const SKILL_MD = "---\nname: route-helper\ndescription: Helps test workspace skill routes.\n---\n\nRun checks.\n";

const servers: Server[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  provideGithubSignIn(null);
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  rmSync(join(DATA_DIR, "workspaces"), { recursive: true, force: true });
});

async function startFixture(options: Partial<WorkspaceSkillsRouteDeps> & { auth?: RequestAuth } = {}) {
  const dataDir = options.dataDir ?? makeTempDir("omb-ws-routes-");
  const bots = options.store?.bots ?? [{ id: "bot-eng", name: "Maya", section: "Engineering" }] as Store["bots"];
  const store = options.store ?? ({
    bots,
    bot: (id: string) => bots.find((b) => b.id === id),
  } as unknown as Store);
  let activeAuth = options.auth ?? OWNER_AUTH;
  const route = createWorkspaceSkillsRoutes({
    store,
    team: options.team ?? false,
    localAvailable: options.localAvailable ?? true,
    cloudHome: options.cloudHome,
    cfg: options.cfg,
    teamComputers: options.teamComputers,
    dataDir,
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void dispatchRoutes([route], { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: activeAuth, json, readBody })
      .then((answered) => {
        if (!answered) json(res, 404, { error: "not routed" });
      }, (error: { status?: number; message: string }) => json(res, error.status ?? 500, { error: error.message }));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method,
      ...(body === undefined ? {} : {
        headers: { "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  return { dataDir, route, call, setAuth: (next: RequestAuth) => { activeAuth = next; } };
}

describe("workspace-skills routes", () => {
  it("requires admin scope and passes through unrelated paths and unsupported methods", async () => {
    for (const [method, path] of [
      ["GET", "/api/workspace-skills"],
      ["POST", "/api/workspace-skills/create"],
      ["POST", "/api/workspace-skills/import"],
      ["PATCH", "/api/workspace-skills/item/ws:demo"],
      ["DELETE", "/api/workspace-skills/linked-folders/f1"],
    ] as const) {
      expect(requiredScope(method, path), `${method} ${path}`).toBe("admin");
    }

    const { route, call } = await startFixture({ localAvailable: false });
    expect(await route({
      path: "/api/bots",
      method: "GET",
      url: new URL("http://127.0.0.1/api/bots"),
    } as Parameters<typeof route>[0])).toBe(PASS);

    for (const [method, path] of [
      ["POST", "/api/workspace-skills"],
      ["GET", "/api/workspace-skills/create"],
      ["GET", "/api/workspace-skills/linked-folders/f1"],
      ["GET", "/api/workspace-skills/item/ws:demo/duplicate"],
      ["POST", "/api/workspace-skills/item/ws:demo"],
      ["POST", "/api/workspace-skills/unknown"],
    ] as const) {
      expect(await call(method, path), `${method} ${path}`).toEqual({ status: 404, body: { error: "not routed" } });
    }
  });

  it("serves GET snapshot with device discovery and tolerates throwing teamComputers", async () => {
    const failing = await startFixture({
      localAvailable: false,
      cloudHome: true,
      cfg: { computerName: "Desk", vpsServers: [{ sshAlias: "edge-vps", name: "Edge VPS" }] } as AppConfig,
      teamComputers: () => { throw new Error("boom"); },
      store: {
        bots: [{ id: "b1", name: "Ava", section: "Ops", cloudBackend: "vps", vpsAlias: "edge-vps" }],
        bot: () => undefined,
      } as unknown as Store,
    });
    const res = await failing.call("GET", "/api/workspace-skills");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      localAvailable: false,
      linkedFolders: [],
      devices: [
        { id: "cloud", kind: "cloud" },
        { id: "vps:edge-vps", kind: "vps", label: "Edge VPS" },
      ],
    });
  });

  it("validates create payloads, rejects duplicate skills, and creates skills", async () => {
    const { call } = await startFixture({ localAvailable: false });

    for (const bad of [{}, { name: "" }, { name: "x".repeat(65) }, { name: "ok", scope: { allBots: "yes" } }]) {
      expect((await call("POST", "/api/workspace-skills/create", bad)).status).toBe(400);
    }

    const created = await call("POST", "/api/workspace-skills/create", {
      name: "code-review",
      description: "Review PRs",
      instructions: "Check invariants.",
      scope: { allBots: false, departments: ["Engineering"], bots: [] },
    });
    expect(created.status).toBe(201);
    expect(created.body.skill).toMatchObject({
      id: "ws:code-review",
      name: "code-review",
      scope: { allBots: false, departments: ["Engineering"], bots: [] },
    });

    const dup = await call("POST", "/api/workspace-skills/create", { name: "code-review" });
    expect(dup.status).toBe(422);
    expect(String(dup.body.error)).toContain("already exists");
  });

  it("handles POST import for text, files, archives, GitHub sources, size caps, and auth audiences", async () => {
    const { call, setAuth } = await startFixture({ localAvailable: false });

    expect((await call("POST", "/api/workspace-skills/import", {})).status).toBe(400);
    expect((await call("POST", "/api/workspace-skills/import", { files: [{ path: "", base64: "" }] })).status).toBe(400);

    // Raw upload body limit enforcement (UPLOAD_BODY_MAX).
    const maxBody = Math.ceil((SKILL_FOLDER_LIMITS.bytes * 2) / 3) * 4 + 512 * 1024;
    const oversized = await call("POST", "/api/workspace-skills/import", `{"text":"${"a".repeat(maxBody + 64)}"}`);
    expect(oversized.status).toBe(413);

    // Pasted text import (valid + malformed frontmatter).
    const pasted = await call("POST", "/api/workspace-skills/import", {
      text: "# Triage\nSort bugs cleanly.",
      filename: "triage.md",
    });
    expect(pasted.status).toBe(201);
    expect(pasted.body.skills).toHaveLength(1);
    expect((await call("POST", "/api/workspace-skills/import", { text: "---\nname: BAD NAME!\n---\nhi" })).status).toBe(422);

    // File upload import (valid bundle, unsafe path skipped, and unsupported file rejection).
    const uploaded = await call("POST", "/api/workspace-skills/import", {
      files: [
        { path: "SKILL.md", base64: Buffer.from(SKILL_MD).toString("base64") },
        { path: "scripts/check.sh", base64: Buffer.from("#!/bin/sh\necho ok\n").toString("base64"), executable: true },
        { path: "../escape.txt", base64: Buffer.from("ignored").toString("base64") },
      ],
    });
    expect(uploaded.status).toBe(201);
    expect(uploaded.body.skills).toHaveLength(1);
    expect((uploaded.body.skills as Array<{ files: string[] }>)[0]!.files).not.toContain("../escape.txt");
    expect((await call("POST", "/api/workspace-skills/import", {
      files: [{ path: "image.png", base64: Buffer.from("png").toString("base64") }],
    })).status).toBe(422);

    // Archive upload import (valid .skill zip + corrupt archive).
    const archive = zipFolder("bundle", { "zipped/SKILL.md": SKILL_MD.replace("route-helper", "zipped") });
    const archived = await call("POST", "/api/workspace-skills/import", {
      filename: "bundle.skill",
      archiveBase64: archive.toString("base64"),
    });
    expect(archived.status).toBe(201);
    expect(archived.body.skills).toHaveLength(1);
    expect((await call("POST", "/api/workspace-skills/import", {
      filename: "broken.zip",
      archiveBase64: Buffer.from("not-a-zip").toString("base64"),
    })).status).toBe(422);

    // GitHub source import: ownerOrAdmin requests owner token, non-admin client stays anonymous.
    const github = fakeGitHub({
      "acme/skills": { "skills/gh-skill/SKILL.md": SKILL_MD.replace("route-helper", "gh-skill") },
    }, { passThrough: fetch });
    vi.stubGlobal("fetch", github.fetch);
    const tokenSpy = vi.fn(async () => null);
    provideGithubSignIn({ token: tokenSpy, reportAuthFailure: vi.fn(), signedIn: () => true });

    setAuth(CLIENT_AUTH);
    const anonImport = await call("POST", "/api/workspace-skills/import", { source: "https://skills.sh/acme/skills/gh-skill" });
    expect(anonImport.status).toBe(201);
    expect(tokenSpy).not.toHaveBeenCalled();

    setAuth(OWNER_AUTH);
    const ownerImport = await call("POST", "/api/workspace-skills/import", { source: "https://skills.sh/acme/skills/gh-skill" });
    expect(ownerImport.status).toBe(201);
    expect(tokenSpy).toHaveBeenCalledWith("owner");

    expect((await call("POST", "/api/workspace-skills/import", { source: "acme/missing-repo" })).status).toBe(422);
  });

  it("manages linked folders and enforces localAvailable and path validation boundaries", async () => {
    const remote = await startFixture({ localAvailable: false });
    expect((await remote.call("POST", "/api/workspace-skills/linked-folders", { path: "/tmp" })).status).toBe(403);

    const { call } = await startFixture({ localAvailable: true });
    expect((await call("POST", "/api/workspace-skills/linked-folders", { path: "" })).status).toBe(400);
    const notAFolder = join(makeTempDir("omb-not-dir-"), "file.txt");
    writeFileSync(notAFolder, "hello");
    for (const invalidPath of ["relative/path", join(tmpdir(), "does-not-exist-xyz"), notAFolder]) {
      expect((await call("POST", "/api/workspace-skills/linked-folders", { path: invalidPath })).status).toBe(422);
    }

    const folderDir = makeTempDir("omb-linked-dir-");
    mkdirSync(join(folderDir, "ext-skill"), { recursive: true });
    writeFileSync(join(folderDir, "ext-skill", "SKILL.md"), SKILL_MD.replace("route-helper", "ext-skill"));

    const added = await call("POST", "/api/workspace-skills/linked-folders", { path: folderDir });
    expect(added.status).toBe(201);
    const folder = added.body.folder as { id: string; count: number };
    expect(folder.count).toBe(1);

    expect((await call("PATCH", `/api/workspace-skills/linked-folders/${folder.id}`, { label: "" })).status).toBe(400);
    expect((await call("PATCH", "/api/workspace-skills/linked-folders/missing-id", { label: "Nope" })).status).toBe(404);

    const patched = await call("PATCH", `/api/workspace-skills/linked-folders/${folder.id}`, {
      label: "Team Skills",
      scope: { allBots: false, departments: ["Engineering"], bots: [] },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.folder).toMatchObject({ id: folder.id, label: "Team Skills" });

    expect((await call("DELETE", "/api/workspace-skills/linked-folders/missing-id")).status).toBe(404);
    expect(await call("DELETE", `/api/workspace-skills/linked-folders/${folder.id}`)).toEqual({ status: 200, body: { ok: true } });
  });

  it("reads, writes, deletes, duplicates, patches, and deletes workspace, linked, and bot skills safely", async () => {
    const { call } = await startFixture({ localAvailable: true });

    // Set up workspace skill, linked folder skill, and bot skill.
    await call("POST", "/api/workspace-skills/create", { name: "ws-one", description: "One", instructions: "Step 1." });
    const folderDir = makeTempDir("omb-linked-item-");
    mkdirSync(join(folderDir, "ext-one"), { recursive: true });
    writeFileSync(join(folderDir, "ext-one", "SKILL.md"), SKILL_MD.replace("route-helper", "ext-one"));
    const linkedRes = await call("POST", "/api/workspace-skills/linked-folders", { path: folderDir });
    const linkedId = `linked:${(linkedRes.body.folder as { id: string }).id}:ext-one`;

    const installed = installSkill("bot-eng", "Local", [{ path: "SKILL.md", content: SKILL_MD.replace("route-helper", "bot-one") }]);
    expect("error" in installed).toBe(false);

    // Item file GET / PUT / DELETE boundaries.
    expect((await call("GET", "/api/workspace-skills/item/ws%3Aws-one/file")).body).toMatchObject({ path: "SKILL.md" });
    expect((await call("GET", "/api/workspace-skills/item/ws%3Aws-one/file?path=..%2Fsecret")).status).toBe(404);
    expect((await call("PUT", `/api/workspace-skills/item/${encodeURIComponent(linkedId)}/file`, { path: "a.md", content: "x" })).status).toBe(403);
    expect((await call("PUT", "/api/workspace-skills/item/ws%3Aws-one/file", { path: "", content: "x" })).status).toBe(400);
    expect((await call("PUT", "/api/workspace-skills/item/ws%3Aws-one/file", { path: "../escape.md", content: "x" })).status).toBe(422);
    expect((await call("PUT", "/api/workspace-skills/item/ws%3Aws-one/file", { path: "scripts/run.sh", content: "echo ok\n" })).status).toBe(200);
    expect((await call("GET", "/api/workspace-skills/item/ws%3Aws-one/file?path=scripts/run.sh")).body).toMatchObject({ content: "echo ok\n" });

    expect((await call("DELETE", `/api/workspace-skills/item/${encodeURIComponent(linkedId)}/file?path=SKILL.md`)).status).toBe(403);
    expect((await call("DELETE", "/api/workspace-skills/item/ws%3Aws-one/file?path=SKILL.md")).status).toBe(422);
    expect((await call("DELETE", "/api/workspace-skills/item/ws%3Aws-one/file?path=scripts/run.sh")).status).toBe(200);

    // Duplicate workspace & external skills (including malformed/empty body fallback).
    const dupWs = await call("POST", "/api/workspace-skills/item/ws%3Aws-one/duplicate", "{bad-json");
    expect(dupWs.status).toBe(201);
    expect((dupWs.body.skill as { name: string }).name).toBe("ws-one-copy");
    expect((await call("POST", "/api/workspace-skills/item/ws%3Amissing/duplicate")).status).toBe(422);
    expect((await call("POST", `/api/workspace-skills/item/${encodeURIComponent(linkedId)}/duplicate`, {})).status).toBe(201);
    expect((await call("POST", "/api/workspace-skills/item/computer%3Ahermes%3Anope/duplicate", {})).status).toBe(422);

    // Copy-external validation and bot move semantics.
    expect((await call("POST", "/api/workspace-skills/copy-external", { sourceId: "" })).status).toBe(400);
    expect((await call("POST", "/api/workspace-skills/copy-external", { sourceId: "unknown:x", scope: { allBots: true } })).status).toBe(422);
    const moved = await call("POST", "/api/workspace-skills/copy-external", {
      sourceId: "bot:bot-eng:bot-one",
      scope: { allBots: true },
      move: true,
    });
    expect(moved.status).toBe(201);
    expect(listSkills("bot-eng")).toEqual([]);

    // Re-install bot skill to test PATCH & DELETE for ws / linked / bot / read-only items.
    installSkill("bot-eng", "Local", [{ path: "SKILL.md", content: SKILL_MD.replace("route-helper", "bot-two") }]);
    expect((await call("PATCH", "/api/workspace-skills/item/ws%3Aws-one", { rename: "" })).status).toBe(400);
    expect((await call("PATCH", "/api/workspace-skills/item/ws%3Amissing", { enabled: false })).status).toBe(422);
    expect((await call("PATCH", "/api/workspace-skills/item/ws%3Aws-one", { enabled: false, rename: "ws-renamed" })).status).toBe(200);
    expect(await call("PATCH", `/api/workspace-skills/item/${encodeURIComponent(linkedId)}`, { enabled: false })).toEqual({ status: 200, body: { ok: true } });
    expect((await call("PATCH", "/api/workspace-skills/item/bot%3Anope%3Abot-two", { enabled: true })).status).toBe(404);
    expect((await call("PATCH", "/api/workspace-skills/item/bot%3Abot-eng%3Ano-skill", { enabled: true })).status).toBe(422);
    expect(await call("PATCH", "/api/workspace-skills/item/bot%3Abot-eng%3Abot-two", {
      enabled: true,
      botToggle: { botId: "bot-eng", enabled: false },
    })).toEqual({ status: 200, body: { ok: true } });
    expect((await call("PATCH", "/api/workspace-skills/item/computer%3Ahermes%3Ax", { enabled: false })).status).toBe(403);

    expect(await call("DELETE", "/api/workspace-skills/item/ws%3Aws-renamed")).toEqual({ status: 200, body: { ok: true } });
    expect((await call("DELETE", "/api/workspace-skills/item/ws%3Aws-renamed")).status).toBe(404);
    expect((await call("DELETE", "/api/workspace-skills/item/bot%3Abot-eng")).status).toBe(404);
    expect(await call("DELETE", "/api/workspace-skills/item/bot%3Abot-eng%3Abot-two")).toEqual({ status: 200, body: { ok: true } });
    expect((await call("DELETE", "/api/workspace-skills/item/bot%3Abot-eng%3Abot-two")).status).toBe(404);
    expect((await call("DELETE", `/api/workspace-skills/item/${encodeURIComponent(linkedId)}`)).status).toBe(403);
  });
});

// url.pathname keeps the escapes, so a segment that is not valid percent-encoding reaches the handler as typed.
const BAD_PERCENT = "%E0%A4%A";

describe("a workspace skill route and a path segment that is not valid percent-encoding", () => {
  const routes = () => createWorkspaceSkillsRoutes({
    store: { bots: () => [], bot: () => undefined } as never,
    team: false,
    localAvailable: true,
    dataDir: makeTempDir("omb-workspace-skills-route-"),
  });

  it.each([
    ["PATCH", `/api/workspace-skills/item/${BAD_PERCENT}`],
    ["DELETE", `/api/workspace-skills/item/${BAD_PERCENT}`],
    ["GET", `/api/workspace-skills/item/${BAD_PERCENT}/file`],
    ["POST", `/api/workspace-skills/item/${BAD_PERCENT}/duplicate`],
    ["DELETE", `/api/workspace-skills/linked-folders/${BAD_PERCENT}`],
    ["PATCH", `/api/workspace-skills/plugins/${BAD_PERCENT}`],
    ["DELETE", `/api/workspace-skills/plugins/${BAD_PERCENT}`],
  ])("answers %s %s with 400 instead of throwing", async (method, path) => {
    const reply = await callRoute(routes(), { method, path, auth: OWNER_AUTH });
    expect(reply.status).toBe(400);
    expect(String(reply.body.error)).toMatch(/percent-encoding/);
  });

  it("still answers a well-formed id that names no skill", async () => {
    const reply = await callRoute(routes(), { method: "GET", path: "/api/workspace-skills/item/ws%3Amissing/file", auth: OWNER_AUTH });
    expect(reply.status).toBe(404);
  });

  it("still answers a well-formed plugin name that names no plugin", async () => {
    const reply = await callRoute(routes(), { method: "DELETE", path: "/api/workspace-skills/plugins/missing-plugin", auth: OWNER_AUTH });
    expect(reply.status).toBe(404);
  });
});
describe("POST /api/workspace-skills/import collision handling", () => {
  const routes = () => createWorkspaceSkillsRoutes({
    store: { bots: [], bot: () => undefined } as never,
    team: false,
    localAvailable: true,
    dataDir: makeTempDir("omb-workspace-skills-collision-"),
  });

  const skillText = (version: string, body = "Do work.") =>
    `---\nname: check-lists\ndescription: Checklist helper\nmetadata:\n  version: "${version}"\n---\n\n${body}\n`;

  const upload = (version: string, body?: string) => ([{
    path: "check-lists/SKILL.md",
    base64: Buffer.from(skillText(version, body), "utf8").toString("base64"),
  }]);

  it("returns 409 conflicts on ask, then resolves via merge-scope, update, or explicit rename", async () => {
    const handler = routes();
    const first = await callRoute(handler, {
      method: "POST",
      path: "/api/workspace-skills/import",
      auth: OWNER_AUTH,
      body: { files: upload("1.0.0"), scope: { allBots: false, departments: [], bots: ["bot-a"] }, onCollision: "ask" },
    });
    expect(first.status).toBe(201);

    const askIdentical = await callRoute(handler, {
      method: "POST",
      path: "/api/workspace-skills/import",
      auth: OWNER_AUTH,
      body: { files: upload("1.0.0"), scope: { allBots: false, departments: [], bots: ["bot-b"] }, onCollision: "ask" },
    });
    expect(askIdentical.status).toBe(409);
    expect(askIdentical.body.conflicts).toMatchObject([
      { name: "check-lists", identical: true, existingVersion: "1.0.0", incomingVersion: "1.0.0" },
    ]);

    // Pasted text imports also respect onCollision: "ask".
    const askText = await callRoute(handler, {
      method: "POST",
      path: "/api/workspace-skills/import",
      auth: OWNER_AUTH,
      body: { text: skillText("2.0.0", "Updated text."), scope: { allBots: false, departments: [], bots: ["bot-b"] }, onCollision: "ask" },
    });
    expect(askText.status).toBe(409);
    expect(askText.body.conflicts).toMatchObject([
      { name: "check-lists", identical: false, existingVersion: "1.0.0", incomingVersion: "2.0.0" },
    ]);

    const merged = await callRoute(handler, {
      method: "POST",
      path: "/api/workspace-skills/import",
      auth: OWNER_AUTH,
      body: { files: upload("1.0.0"), scope: { allBots: false, departments: [], bots: ["bot-b"] }, onCollision: "merge-scope" },
    });
    expect(merged.status).toBe(201);
    expect((merged.body.skills as Array<{ name: string; scope: { bots: string[] } }>)[0]).toMatchObject({
      name: "check-lists",
      scope: { bots: ["bot-a", "bot-b"] },
    });

    const updated = await callRoute(handler, {
      method: "POST",
      path: "/api/workspace-skills/import",
      auth: OWNER_AUTH,
      body: { files: upload("2.0.0", "New body."), scope: { allBots: false, departments: ["Ops"], bots: [] }, onCollision: "update" },
    });
    expect(updated.status).toBe(201);
    expect((updated.body.skills as Array<{ name: string; scope: { departments: string[]; bots: string[] } }>)[0]).toMatchObject({
      name: "check-lists",
      scope: { departments: ["Ops"], bots: ["bot-a", "bot-b"] },
    });

    // Omitting onCollision keeps legacy rename behavior for older callers.
    const legacy = await callRoute(handler, {
      method: "POST",
      path: "/api/workspace-skills/import",
      auth: OWNER_AUTH,
      body: { files: upload("2.0.0", "Legacy copy.") },
    });
    expect(legacy.status).toBe(201);
    expect((legacy.body.skills as Array<{ name: string }>)[0]!.name).toBe("check-lists-2");
  });
});
