import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../package-import.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../package-import.ts")>();
  return {
    ...actual,
    importPackageDocument: vi.fn(actual.importPackageDocument),
    importTeamManifest: vi.fn(actual.importTeamManifest),
  };
});

import type { WireBot, WireGroup } from "../../shared/wire.ts";
import { closeMessageDb } from "../message-db.ts";
import type { OrgLibrary } from "../org-library.ts";
import * as packageImport from "../package-import.ts";
import type { RequestAuth } from "../request-auth.ts";
import { RoutineManager } from "../routines.ts";
import type { SkillListing } from "../skills.ts";
import { Store } from "../store.ts";
import { PASS } from "./table.ts";
import { createTeamRoutes, type TeamRouteDeps } from "./teams.ts";

const FULL_TEAM_PKG = JSON.parse(readFileSync(join(import.meta.dirname, "../../shared/package-fixtures/full-team.v2.json"), "utf8")) as Record<string, unknown>;
const MINI_MANIFEST = {
  format: "openmaus.team",
  version: 2,
  team: { name: "Alpha Team", members: [{ key: "scout", name: "Scout", title: "Lead", description: "Checks things", appearance: { color: "cyan" } }] },
};
const ADMIN_SESSION = { kind: "session", via: "cookie", scopes: ["admin"], session: { id: "s1", email: "ada@example.com", membershipAuthority: "team" } } as unknown as RequestAuth;
const OWNER_LOOPBACK = { kind: "loopback", scopes: ["admin", "client"] } as const satisfies RequestAuth;
const PAIRED_PHONE = { kind: "loopback", scopes: ["admin"], companionDevice: "phone-1" } as const satisfies RequestAuth;

const tempDir = mkdtempSync(join(tmpdir(), "omb-teams-routes-"));
const store = new Store(() => ({ instanceId: "claude", model: "default-model" }));
const routines = new RoutineManager({
  file: join(tempDir, "routines.json"),
  botState: (id) => (store.bot(id) ? "ready" : "missing"),
  goalState: (id, botId) => (store.group(id ?? "")?.memberIds.includes(botId) ? "ready" : "missing"),
  createTask: (id, title) => store.createTask(id, title),
  startTurn: async () => {},
});

function clearState() {
  for (const id of routines.listRoutines().map((r) => r.id)) routines.remove(id);
  for (const id of store.groups.map((g) => g.id)) store.deleteGroup(id);
  for (const id of store.bots.map((b) => b.id)) store.deleteBot(id);
}

beforeEach(() => {
  clearState();
  vi.clearAllMocks();
});

afterAll(() => {
  clearState();
  closeMessageDb();
  rmSync(tempDir, { recursive: true, force: true });
});

function makeRouter(opts: {
  orgLibrary?: Pick<OrgLibrary, "list" | "preview" | "add" | "offeredSkills" | "addOfferedSkill"> | null;
  maxBots?: number;
  botShown?: TeamRouteDeps["botShown"];
  routineShown?: TeamRouteDeps["routineShown"];
  threadShown?: TeamRouteDeps["threadShown"];
} = {}) {
  const broadcasts: Array<Record<string, unknown>> = [];
  const routes = createTeamRoutes({
    store,
    authorName: (auth) => (auth.kind === "session" ? "Ada" : undefined),
    routines: () => routines,
    orgLibrary: () => opts.orgLibrary ?? null,
    broadcast: (payload) => broadcasts.push(payload),
    publicBot: (bot) => ({ id: bot.id, name: bot.name, visibility: bot.visibility }) as unknown as WireBot,
    publicGroupState: (group) => ({ id: group.id, name: group.name }) as unknown as WireGroup,
    groupWithThread: (group) => ({ id: group.id, name: group.name, messages: [] }) as unknown as WireGroup,
    defaultSelection: async () => ({ instanceId: "claude", model: "default-model" }),
    packageImportDeps: (selection) => ({
      store,
      routines,
      skills: {
        install: (_botId, source) => ({ name: source, description: "", source, enabled: true }) as unknown as SkillListing,
        setEnabled: (_botId, name, enabled) => ({ name, description: "", source: "file", enabled }) as unknown as SkillListing,
      },
      memory: { writeIndex: () => {}, writeTopic: () => {} },
      mcp: { servers: () => ({}), refusal: () => undefined, persist: () => {} },
      sections: { writeBrief: () => {} },
      images: { save: () => "/api/attachments/avatar.png" },
      defaultSelection: () => selection,
      ...(opts.maxBots !== undefined ? { maxBots: opts.maxBots } : {}),
    }),
    botShown: opts.botShown,
    routineShown: opts.routineShown,
    threadShown: opts.threadShown,
  });

  const call = async (method: string, target: string, extra: { body?: unknown; auth?: RequestAuth } = {}) => {
    const url = new URL(target, "http://127.0.0.1");
    let reply: { status: number; body: Record<string, unknown> } | null = null;
    const out = await routes({
      req: { headers: {} } as unknown as IncomingMessage,
      res: {} as ServerResponse,
      url,
      path: url.pathname,
      method,
      auth: extra.auth ?? OWNER_LOOPBACK,
      json: (_res, status, data) => { reply = { status, body: data as Record<string, unknown> }; },
      readBody: async () => extra.body ?? {},
    });
    return out === PASS
      ? { pass: true as const, status: 0, body: {} as Record<string, unknown> }
      : { pass: false as const, ...reply! };
  };
  return { call, broadcasts };
}

describe("team routes", () => {
  it("exports backups with validation and botShown/routineShown/threadShown filtering", async () => {
    const { call } = makeRouter();
    expect(await call("POST", "/api/teams/export", { body: { format: "manifest" } })).toMatchObject({ status: 400 });
    expect(await call("POST", "/api/teams/export", { body: { format: "backup" } })).toMatchObject({ status: 400 });

    const visible = store.createBot({ name: "Visible" }, { seedMessages: false });
    const initialThreadId = visible.threadId;
    const hiddenBot = store.createBot({ name: "HiddenBot" }, { seedMessages: false });
    const secretTask = store.createTask(visible.id, "Private task")!;
    const keepRoutine = routines.create({ name: "Keep", prompt: "go", target: "bot", botId: visible.id, runOn: "maus", schedule: { type: "once", at: Date.now() + 60_000 } });
    const dropRoutine = routines.create({ name: "Drop", prompt: "go", target: "bot", botId: visible.id, runOn: "maus", schedule: { type: "once", at: Date.now() + 60_000 } });

    const hiddenByBotShown = makeRouter({ botShown: () => () => false });
    expect(await hiddenByBotShown.call("POST", "/api/teams/export", { body: { format: "backup" } })).toMatchObject({ status: 400 });

    const filtered = makeRouter({
      botShown: () => (id) => id === visible.id,
      routineShown: () => (r) => r.id === keepRoutine.id && r.id !== dropRoutine.id,
      threadShown: () => (tid) => tid !== secretTask.threadId && tid !== hiddenBot.threadId,
    });
    const res = await filtered.call("POST", "/api/teams/export", { body: { format: "backup" }, auth: ADMIN_SESSION });
    expect(res).toMatchObject({ pass: false, status: 200, body: { format: "openmaus.backup", name: "Ada's Team" } });
    const exportedBots = res.body.bots as Array<{ key: string; tasks: Array<{ key: string }> }>;
    expect(exportedBots.map((b) => b.key)).toEqual([visible.id]);
    expect(exportedBots[0]!.tasks.map((t) => t.key)).toEqual([initialThreadId]);
    expect((res.body.routines as Array<{ name: string }>).map((r) => r.name)).toEqual(["Keep"]);

    const failing = makeRouter({ threadShown: () => () => { throw new Error("boom"); } });
    expect(await failing.call("POST", "/api/teams/export", { body: { format: "backup" } })).toMatchObject({ status: 400, body: { error: "boom" } });
  });

  it("handles /api/org-library* null fallback, validation, and success/error outcomes", async () => {
    const pkgId = "11111111-1111-4111-8111-111111111111";
    const installId = "a".repeat(32);
    const none = makeRouter({ orgLibrary: null });
    expect(await none.call("GET", "/api/org-library")).toMatchObject({ status: 200, body: { organization: null, packages: [] } });
    expect(await none.call("GET", `/api/org-library/packages/${pkgId}`)).toMatchObject({ status: 404, body: { code: "not_listed" } });
    expect(await none.call("POST", "/api/org-library/add", { body: { packageId: "bad" } })).toMatchObject({ status: 400 });
    expect(await none.call("POST", "/api/org-library/add", { body: { packageId: pkgId } })).toMatchObject({ status: 404, body: { code: "not_listed" } });
    expect(await none.call("GET", "/api/org-library/skills")).toMatchObject({ status: 200, body: { organization: null, skills: [] } });
    expect(await none.call("POST", "/api/org-library/skills", { body: { botId: "", installId: "bad", name: "" } })).toMatchObject({ status: 400 });
    expect(await none.call("POST", "/api/org-library/skills", { body: { botId: "b1", installId, name: "s1" } })).toMatchObject({ status: 404, body: { code: "not_listed" } });

    const createdBot = store.createBot({ name: "OrgBot" }, { seedMessages: false });
    const stubOrg: Pick<OrgLibrary, "list" | "preview" | "add" | "offeredSkills" | "addOfferedSkill"> = {
      list: () => ({ organization: { id: pkgId, name: "Acme" }, packages: [] }),
      preview: vi.fn()
        .mockReturnValueOnce({ ok: true, status: 200, value: { package: { packageId: pkgId }, document: {} } })
        .mockReturnValueOnce({ ok: false, status: 503, code: "blob_unavailable", error: "not ready" }),
      add: vi.fn()
        .mockReturnValueOnce({ ok: false, status: 422, code: "invalid_package", error: "broken" })
        .mockReturnValueOnce({ ok: true, status: 200, value: { alreadyAdded: true, installId } })
        .mockReturnValueOnce({ ok: true, status: 201, value: { alreadyAdded: false, result: { alreadyAdded: false, installId, name: "Org Team", section: "Ops", bots: [createdBot], groups: [], routines: [], offeredSkills: [], connections: [], skipped: [], brief: false, notes: 0 } } }),
      offeredSkills: vi.fn(() => ({ organization: { id: pkgId, name: "Acme" }, skills: [] })),
      addOfferedSkill: vi.fn()
        .mockReturnValueOnce({ ok: true, status: 201, value: { name: "audit" } })
        .mockReturnValueOnce({ ok: false, status: 409, code: "skill_exists", error: "duplicate" }),
    };
    const active = makeRouter({ orgLibrary: stubOrg });
    expect(await active.call("GET", "/api/org-library")).toMatchObject({ status: 200, body: { organization: { name: "Acme" } } });
    expect(await active.call("GET", `/api/org-library/packages/${pkgId}`)).toMatchObject({ status: 200 });
    expect(await active.call("GET", `/api/org-library/packages/${pkgId}`)).toMatchObject({ status: 503, body: { code: "blob_unavailable" } });
    expect(await active.call("POST", "/api/org-library/add", { body: { packageId: pkgId } })).toMatchObject({ status: 422, body: { code: "invalid_package" } });
    expect(await active.call("POST", "/api/org-library/add", { body: { packageId: pkgId } })).toMatchObject({ status: 200, body: { alreadyAdded: true, installId } });
    expect(await active.call("POST", "/api/org-library/add", { body: { packageId: pkgId } })).toMatchObject({ status: 201, body: { alreadyAdded: false, name: "Org Team", bots: [{ id: createdBot.id }] } });
    expect(await active.call("GET", "/api/org-library/skills?botId=b1")).toMatchObject({ status: 200 });
    expect(stubOrg.offeredSkills).toHaveBeenCalledWith("b1");
    expect(await active.call("POST", "/api/org-library/skills", { body: { botId: createdBot.id, installId, name: "audit" } })).toMatchObject({ status: 201, body: { skill: { name: "audit" } } });
    expect(await active.call("POST", "/api/org-library/skills", { body: { botId: createdBot.id, installId, name: "audit" } })).toMatchObject({ status: 409, body: { code: "skill_exists" } });
  });

  it("enforces /api/teams/import restrictions, parses visibility, restores backups, and imports packages/manifests", async () => {
    const { call, broadcasts } = makeRouter();
    expect(await call("POST", "/api/teams/import?mode=project", { auth: PAIRED_PHONE, body: MINI_MANIFEST })).toMatchObject({ status: 403 });
    expect(await call("POST", "/api/teams/import?mode=add", { auth: PAIRED_PHONE, body: { format: "openmaus.backup" } })).toMatchObject({ status: 403 });
    expect(await call("POST", "/api/teams/import?mode=replace", { body: MINI_MANIFEST })).toMatchObject({ status: 400 });
    expect(await call("POST", "/api/teams/import?mode=weird", { body: MINI_MANIFEST })).toMatchObject({ status: 400 });
    expect(await call("POST", "/api/teams/import?mode=project&cwd=relative/dir", { body: MINI_MANIFEST })).toMatchObject({ status: 400 });
    expect(await call("POST", "/api/teams/import?visibility=bogus", { body: MINI_MANIFEST })).toMatchObject({ status: 400 });
    expect(await call("POST", `/api/teams/import?visibility=${encodeURIComponent("{bad")}`, { body: MINI_MANIFEST })).toMatchObject({ status: 400 });
    expect(await call("POST", "/api/teams/import?mode=project", { body: { format: "openmaus.backup" } })).toMatchObject({ status: 400 });
    expect(await call("POST", "/api/teams/import?mode=add", { body: { format: "openmaus.backup", version: 99 } })).toMatchObject({ status: 400 });
    expect(await call("POST", "/api/teams/import", { body: { format: "unknown" } })).toMatchObject({ status: 400 });

    const seedBot = store.createBot({ name: "BackupBot" }, { seedMessages: false });
    store.createGroup("BackupRoom", [seedBot.id], false, "Ops");
    const exported = await call("POST", "/api/teams/export", { body: { format: "backup", name: "Snap" } });
    expect(exported).toMatchObject({ status: 200 });
    expect(await call("POST", "/api/teams/import?mode=add", { body: exported.body })).toMatchObject({ status: 201, body: { name: "Snap" } });
    expect(broadcasts.some((f) => f.kind === "bot")).toBe(true);
    expect(broadcasts.some((f) => f.kind === "group")).toBe(true);

    const vis = encodeURIComponent(JSON.stringify({ people: ["ada@example.com"] }));
    const manifestRes = await call("POST", `/api/teams/import?mode=add&visibility=${vis}`, { body: MINI_MANIFEST });
    expect(manifestRes).toMatchObject({ status: 201, body: { name: "Alpha Team" } });
    expect((manifestRes.body.bots as Array<{ visibility: unknown }>)[0]!.visibility).toEqual({ people: ["ada@example.com"] });

    expect(await call("POST", "/api/teams/import", { body: FULL_TEAM_PKG })).toMatchObject({ status: 201, body: { name: "Sales desk" } });
    vi.mocked(packageImport.importPackageDocument).mockReturnValueOnce({ alreadyAdded: true, installId: "x".repeat(32) } as never);
    expect(await call("POST", "/api/teams/import", { body: FULL_TEAM_PKG })).toMatchObject({ status: 200, body: { alreadyAdded: true } });

    const limited = makeRouter({ maxBots: 0 });
    expect(await limited.call("POST", "/api/teams/import", { body: MINI_MANIFEST })).toMatchObject({ status: 409, body: { code: "too_many_bots" } });
  });

  it("rejects empty GitHub team-library URLs and returns PASS for unmatched routes", async () => {
    const { call } = makeRouter();
    expect(await call("POST", "/api/team-library/github", { body: { url: "  " } })).toMatchObject({ status: 400 });
    expect((await call("GET", "/api/teams/export")).pass).toBe(true);
    expect((await call("GET", "/api/unmatched-route")).pass).toBe(true);
  });
});
