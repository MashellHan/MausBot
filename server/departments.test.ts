import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  canAutoDelegateAcrossDepartments,
  canCoordinateAcrossDepartments,
  departmentsAllLinked,
  departmentsLinked,
  filterDepartmentMeta,
  normalizeDepartmentCoordination,
  normalizeDepartmentPeople,
  type DepartmentMetaSnapshot,
} from "../shared/departments.ts";
import { frameForMember, sameAudience, VisibleSet } from "./bot-visibility.ts";
import { ATTACHMENTS_DIR, saveFile } from "./attachments.ts";
import { DATA_DIR } from "./config.ts";
import {
  createCrossDepartmentGroup,
  ensureDepartmentDefaultGroup,
  ensureTeamDefaultGroup,
  syncExistingDefaultGroups,
  type DefaultGroupsDeps,
} from "./default-groups.ts";
import { json, readBody } from "./harness/http.ts";
import { createPersonalReach } from "./host/personal-reach.ts";
import { closeMessageDb, readMessage } from "./message-db.ts";
import type { RosterMember } from "./peer-roster.ts";
import { CLIENT_ALLOW, type RequestAuth } from "./request-auth.ts";
import { createGroupRoutes } from "./routes/groups.ts";
import { createSidebarSectionRoutes, type SidebarSectionRouteDeps } from "./routes/sidebar-sections.ts";
import { dispatchRoutes, type RouteHandler } from "./routes/table.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./routes/threads.ts";
import {
  changeEmptySection,
  departmentDirectoryPrompt,
  readDepartmentCoordination,
  readDepartmentMembers,
  readDepartmentMeta,
  writeDepartmentCoordination,
  writeDepartmentMembers,
  writeEveryoneRemoved,
  SECTION_CONTEXTS_FILE,
} from "./section-context.ts";
import { Store, type BotRecord, type GroupRecord } from "./store.ts";

const servers: Server[] = [];

beforeEach(() => {
  closeMessageDb();
  rmSync(SECTION_CONTEXTS_FILE, { force: true });
  rmSync(DATA_DIR, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  closeMessageDb();
  rmSync(SECTION_CONTEXTS_FILE, { force: true });
  rmSync(DATA_DIR, { recursive: true, force: true });
});

function fakeBot(overrides: Partial<BotRecord> & { id: string; name: string }): BotRecord {
  return {
    threadId: `thread-${overrides.id}`,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    provider: "anthropic",
    model: "claude",
    ...overrides,
  } as BotRecord;
}

function makeFakeStore(initialBots: BotRecord[], initialSections: string[]) {
  const bots = [...initialBots];
  const groups: GroupRecord[] = [];
  const sections = [...initialSections];
  let seq = 1;
  const store = {
    bots,
    groups,
    sections,
    bot: (id: string) => bots.find((b) => b.id === id),
    group: (id: string) => groups.find((g) => g.id === id),
    createGroup: (
      name: string,
      memberIds: string[],
      dm?: boolean,
      section?: string,
      setup?: { bulletin?: string; defaultResponder?: GroupRecord["defaultResponder"]; completed?: boolean; defaultKind?: GroupRecord["defaultKind"]; crossDepartment?: boolean },
    ) => {
      const id = `grp-${seq++}`;
      const record: GroupRecord = {
        id,
        threadId: `thread-${id}`,
        name,
        memberIds: [...memberIds],
        defaultResponder: setup?.defaultResponder ?? { kind: "mentions" },
        bulletin: setup?.bulletin ?? "",
        unread: false,
        createdAt: Date.now(),
        ...(dm ? { dm: true } : {}),
        ...(section ? { section } : {}),
        ...(setup?.defaultKind ? { defaultKind: setup.defaultKind } : {}),
        ...(setup?.crossDepartment ? { crossDepartment: true } : {}),
      };
      groups.push(record);
      return record;
    },
    patchGroup: (id: string, patch: Partial<GroupRecord>) => {
      const idx = groups.findIndex((g) => g.id === id);
      if (idx === -1) return null;
      groups[idx] = { ...groups[idx], ...patch };
      return groups[idx];
    },
  } as unknown as Store;
  return { store, bots, groups, sections };
}

function audienceConflictFor(store: Store) {
  return (memberIds: string[]) => {
    const coordination = readDepartmentCoordination();
    const members = memberIds.map((id) => store.bot(id)).filter((b): b is BotRecord => Boolean(b));
    for (const a of members) {
      const bad = members.find((b) => b.id !== a.id && !sameAudience(a.visibility, b.visibility) && !canCoordinateAcrossDepartments(a, b, coordination));
      if (bad) return "Bots in one room must be visible to the same people.";
    }
    return null;
  };
}

async function serveRoutes(routes: RouteHandler[], authFor: (req: { headers: Record<string, string | string[] | undefined> }) => RequestAuth): Promise<string> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: authFor(req), json, readBody });
    if (!handled) json(res, 404, { error: "unhandled" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("per-department people & coordination helpers", () => {
  it("normalizes, persists, renames, and cleans up department people", () => {
    const saved = writeDepartmentMembers("Engineering", [
      { name: "Maya Chen", email: "MAYA@acme.com", role: "Tech Lead", lead: true },
      { name: "Maya Duplicate", email: "maya@acme.com", role: "Ignored" },
      { name: "Dev Patel", role: "Backend Engineer" },
      { name: "   " },
    ]);
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ id: "maya@acme.com", name: "Maya Chen", email: "maya@acme.com", role: "Tech Lead", lead: true });
    expect(saved[1]).toMatchObject({ name: "Dev Patel", role: "Backend Engineer" });
    expect(readDepartmentMembers("Engineering")).toEqual(saved);

    // Rename Engineering -> Platform preserves roster
    changeEmptySection("Engineering", "Platform");
    expect(readDepartmentMembers("Engineering")).toEqual([]);
    expect(readDepartmentMembers("Platform")).toEqual(saved);

    // Delete Platform cleans up roster
    changeEmptySection("Platform", null);
    expect(readDepartmentMembers("Platform")).toEqual([]);
  });

  it("enforces inter-department coordination policy (off by default, all, chiefs, links, personal bots stay private)", () => {
    const engLead = fakeBot({ id: "eng-chief", name: "Eng Chief", section: "Engineering", chiefOfStaff: true });
    const engDev = fakeBot({ id: "eng-dev", name: "Eng Dev", section: "Engineering" });
    const desLead = fakeBot({ id: "des-chief", name: "Design Chief", section: "Design", chiefOfStaff: true });
    const desBot = fakeBot({ id: "des-bot", name: "Designer Bot", section: "Design" });
    const salesBot = fakeBot({ id: "sales-bot", name: "Sales Bot", section: "Sales" });
    const personal = fakeBot({ id: "personal", name: "My MausBot", section: "Engineering", defaultBot: { person: "maya@acme.com", at: Date.now() } as BotRecord["defaultBot"] });

    // Off by default
    expect(canCoordinateAcrossDepartments(engLead, desLead, readDepartmentCoordination())).toBe(false);
    expect(canAutoDelegateAcrossDepartments(engLead, desLead, readDepartmentCoordination())).toBe(false);

    // Enabled for all bots (autoDelegate stays OFF by default)
    const allPolicy = writeDepartmentCoordination({ enabled: true, mode: "all" });
    expect(allPolicy.autoDelegate).toBeUndefined();
    expect(canCoordinateAcrossDepartments(engDev, desBot, allPolicy)).toBe(true);
    expect(canCoordinateAcrossDepartments(engDev, engLead, allPolicy)).toBe(false); // same department
    expect(canCoordinateAcrossDepartments(personal, desBot, allPolicy)).toBe(false); // personal bot never bridged
    expect(canAutoDelegateAcrossDepartments(engDev, desBot, allPolicy)).toBe(false);

    // Explicitly enabling autoDelegate opts into automatic cross-department delegation
    const autoPolicy = writeDepartmentCoordination({ enabled: true, mode: "all", autoDelegate: true });
    expect(canAutoDelegateAcrossDepartments(engDev, desBot, autoPolicy)).toBe(true);
    expect(canAutoDelegateAcrossDepartments(personal, desBot, autoPolicy)).toBe(false);

    // Chiefs-only mode (either side being a chief bridges across departments; two non-chiefs do not)
    const chiefsPolicy = writeDepartmentCoordination({ enabled: true, mode: "chiefs" });
    expect(canCoordinateAcrossDepartments(engLead, desLead, chiefsPolicy)).toBe(true);
    expect(canCoordinateAcrossDepartments(engDev, desBot, chiefsPolicy)).toBe(false);

    // Specific links only (Engineering <-> Design, not Sales)
    const linkedPolicy = writeDepartmentCoordination({
      enabled: true,
      mode: "all",
      links: [["Design", "Engineering"]],
    });
    expect(departmentsLinked(linkedPolicy, "Engineering", "Design")).toBe(true);
    expect(departmentsLinked(linkedPolicy, "Engineering", "Sales")).toBe(false);
    expect(departmentsAllLinked(linkedPolicy, ["Engineering", "Design"])).toBe(true);
    expect(departmentsAllLinked(linkedPolicy, ["Engineering", "Design", "Sales"])).toBe(false);
    expect(canCoordinateAcrossDepartments(engDev, desBot, linkedPolicy)).toBe(true);
    expect(canCoordinateAcrossDepartments(engDev, salesBot, linkedPolicy)).toBe(false);
  });

  it("generates departmentDirectoryPrompt with own people and reachable departments", () => {
    writeDepartmentMembers("Engineering", [{ name: "Maya", role: "Tech Lead", lead: true }]);
    writeDepartmentMembers("Design", [{ name: "Alex", role: "Product Designer" }]);
    writeDepartmentMembers("Sales", [{ name: "Sam", role: "AE" }]);
    writeDepartmentCoordination({ enabled: true, mode: "all", links: [["Engineering", "Design"]] });

    const engBot = fakeBot({ id: "e1", name: "CodeBot", section: "Engineering" });
    const desBot = fakeBot({ id: "d1", name: "FigmaBot", section: "Design" });
    const salesBot = fakeBot({ id: "s1", name: "CrmBot", section: "Sales" });

    const prompt = departmentDirectoryPrompt(engBot, [engBot, desBot], ["Engineering", "Design", "Sales"]);
    expect(prompt).toContain("People in your department (Engineering): Maya (Lead, Tech Lead).");
    expect(prompt).toContain("- Design: people: Alex (Product Designer); bots: FigmaBot");
    expect(prompt).not.toContain("Sales");
    expect(prompt).not.toContain("CrmBot");
    void salesBot;
  });

  it("filters departmentMeta for restricted members", () => {
    const meta: DepartmentMetaSnapshot = {
      members: {
        Engineering: normalizeDepartmentPeople([{ name: "Maya" }]),
        Finance: normalizeDepartmentPeople([{ name: "Pat" }]),
      },
      coordination: normalizeDepartmentCoordination({
        enabled: true,
        mode: "all",
        links: [["Engineering", "Finance"], ["Engineering", "Design"]],
      }),
    };
    const filtered = filterDepartmentMeta(meta, new Set(["Engineering", "Design"]));
    expect(Object.keys(filtered.members)).toEqual(["Engineering"]);
    expect(filtered.coordination.links).toEqual([["Design", "Engineering"]]);
  });
});

describe("default groups & cross-department sync groups", () => {
  it("materializes department & team default groups idempotently and syncs members on changes", () => {
    const engChief = fakeBot({ id: "eng-chief", name: "Eng Chief", section: "Engineering", chiefOfStaff: true });
    const engDev = fakeBot({ id: "eng-dev", name: "Eng Dev", section: "Engineering" });
    const desBot = fakeBot({ id: "des-bot", name: "Design Bot", section: "Design" });
    const personal = fakeBot({ id: "my-bot", name: "Personal", defaultBot: { person: "maya@acme.com", at: Date.now() } as BotRecord["defaultBot"] });

    const { store, bots } = makeFakeStore([engChief, engDev, desBot, personal], ["Engineering", "Design"]);
    const deps: DefaultGroupsDeps = { store, roomAudienceConflict: () => null };

    const first = ensureDepartmentDefaultGroup(deps, "Engineering");
    expect("group" in first && first.created).toBe(true);
    if (!("group" in first)) throw new Error("expected group");
    expect(first.group.defaultKind).toBe("department");
    expect(first.group.section).toBe("Engineering");
    expect(first.group.memberIds).toEqual(["eng-chief", "eng-dev"]);
    expect(first.group.defaultResponder).toEqual({ kind: "member", botId: "eng-chief" });

    // Second call returns existing group without recreating
    const second = ensureDepartmentDefaultGroup(deps, "Engineering");
    expect("group" in second && second.created).toBe(false);
    if ("group" in second) expect(second.group.id).toBe(first.group.id);

    // Adding a new bot to Engineering auto-syncs into the default group
    bots.push(fakeBot({ id: "eng-qa", name: "QA Bot", section: "Engineering" }));
    syncExistingDefaultGroups(deps, "Engineering");
    expect(store.group(first.group.id)?.memberIds).toEqual(["eng-chief", "eng-dev", "eng-qa"]);

    // The "Everyone" default group excludes personal bots and includes team bots across departments
    const hub = ensureTeamDefaultGroup(deps);
    expect("group" in hub && hub.created).toBe(true);
    if ("group" in hub) {
      expect(hub.group.defaultKind).toBe("team");
      expect(hub.group.name).toBe("Everyone");
      expect(hub.group.memberIds).toEqual(["eng-chief", "eng-dev", "des-bot", "eng-qa"]);
    }
  });

  it("never widens a previously narrowed Everyone group: retires it as Everyone (earlier) and creates a clean Everyone", () => {
    const openBot = fakeBot({ id: "open-1", name: "Open Bot", section: "Engineering", visibility: "everyone" });
    const restrictedBot = fakeBot({ id: "priv-1", name: "Finance Bot", section: "Finance", visibility: { people: ["ceo@acme.com"] } });
    const { store, groups } = makeFakeStore([openBot, restrictedBot], ["Engineering", "Finance"]);
    const narrowed = store.createGroup("Everyone", [restrictedBot.id], false, undefined, {
      completed: true,
      defaultKind: "team",
    });
    store.patchGroup(narrowed.id, { audienceFloor: { people: ["ceo@acme.com"] } });

    const deps: DefaultGroupsDeps = { store, roomAudienceConflict: audienceConflictFor(store) };
    const result = ensureTeamDefaultGroup(deps);
    expect("group" in result && result.created).toBe(true);
    if (!("group" in result)) throw new Error("expected clean Everyone group");
    expect(result.group.id).not.toBe(narrowed.id);
    expect(result.group.name).toBe("Everyone");
    expect(result.group.defaultKind).toBe("team");
    expect(result.group.memberIds).toEqual(["open-1"]);
    expect(result.group.audienceFloor).toBeUndefined();

    const retired = groups.find((g) => g.id === narrowed.id)!;
    expect(retired.name).toBe("Everyone (earlier)");
    expect(retired.defaultKind).toBeUndefined();
    expect(retired.audienceFloor).toEqual({ people: ["ceo@acme.com"] });
    expect(retired.memberIds).toEqual(["priv-1"]);
  });

  it("remembers a deleted Everyone until someone opens it again on purpose", () => {
    const atlas = fakeBot({ id: "atlas", name: "Atlas", section: "Engineering", chiefOfStaff: true, visibility: "everyone" });
    const helper = fakeBot({ id: "helper", name: "Helper", section: "Support" });
    const { store } = makeFakeStore([atlas, helper], ["Engineering", "Support"]);
    expect(readDepartmentMeta().everyoneRemoved).toBeUndefined();

    expect(writeEveryoneRemoved(true)).toBe(true);
    expect(writeEveryoneRemoved(true)).toBe(false);
    expect(readDepartmentMeta().everyoneRemoved).toBe(true);
    expect(readDepartmentMeta(["Engineering"]).everyoneRemoved).toBe(true);

    // Opening a department's own room, new or existing, leaves the team's choice alone.
    for (let i = 0; i < 2; i++) expect("group" in ensureDepartmentDefaultGroup({ store, roomAudienceConflict: () => null }, "Engineering")).toBe(true);
    expect(readDepartmentMeta().everyoneRemoved).toBe(true);

    syncExistingDefaultGroups({ store, roomAudienceConflict: () => null });
    expect(store.groups.some((group) => group.defaultKind === "team")).toBe(false);
    expect(readDepartmentMeta().everyoneRemoved).toBe(true);

    let restored = 0;
    const hub = ensureTeamDefaultGroup({ store, roomAudienceConflict: () => null, everyoneRestored: () => { restored += 1; } });
    if (!("group" in hub)) throw new Error(hub.error);
    expect(hub.created).toBe(true);
    expect(restored).toBe(1);
    expect(readDepartmentMeta().everyoneRemoved).toBeUndefined();

    ensureTeamDefaultGroup({ store, roomAudienceConflict: () => null, everyoneRestored: () => { restored += 1; } });
    expect(restored).toBe(1);
  });

  it("enforces Q2 cross-department group creation authorization for members vs admins", async () => {
    const engBot = fakeBot({ id: "eng-1", name: "Eng Bot", section: "Engineering", visibility: "everyone" });
    const desBot = fakeBot({ id: "des-1", name: "Design Bot", section: "Design", visibility: "everyone" });
    const privBot = fakeBot({ id: "fin-1", name: "Finance Bot", section: "Finance", visibility: { people: ["ceo@acme.com"] } });
    const { store } = makeFakeStore([engBot, desBot, privBot], ["Engineering", "Design", "Finance"]);
    const defaultGroupsDeps: DefaultGroupsDeps = { store, roomAudienceConflict: audienceConflictFor(store) };

    const route = createGroupRoutes({
      store,
      cloudHome: false,
      visibleFor: (auth) => {
        const viewer = auth.scopes.includes("admin")
          ? { kind: "all" as const, email: "admin@acme.com" }
          : { kind: "member" as const, email: "member@acme.com" };
        return new VisibleSet(store.bots, store.groups, viewer);
      },
      actorKey: () => "member",
      threadStarters: { set: () => {} },
      createChannel: (value) => {
        const body = value as { name?: string; memberIds?: string[]; crossDepartment?: boolean };
        return store.createGroup(body.name ?? "Custom", body.memberIds ?? [], false, undefined, body.crossDepartment ? { crossDepartment: true } : undefined);
      },
      publicGroupState: (g) => g as unknown as ReturnType<Parameters<typeof createGroupRoutes>[0]["publicGroupState"]>,
      createCrossDepartmentGroup: (input) => createCrossDepartmentGroup(defaultGroupsDeps, input),
    });

    const base = await serveRoutes([route], (req) => ({
      kind: "loopback",
      scopes: req.headers["x-role"] === "admin" ? ["admin", "client"] : ["client"],
    }));

    const post = async (path: string, body: unknown, role: "admin" | "member" = "member") => {
      const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-role": role },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() as { group?: GroupRecord; error?: string } };
    };

    // Member cannot create a cross-department room while coordination is off (even when all bots are "everyone").
    const deniedOff = await post("/api/groups/cross-department", { sections: ["Engineering", "Design"] }, "member");
    expect(deniedOff.status).toBe(403);
    const deniedGeneric = await post("/api/groups", { name: "Mixed", memberIds: ["eng-1", "des-1"], crossDepartment: true }, "member");
    expect(deniedGeneric.status).toBe(403);

    // Admin cannot bridge mixed audiences while coordination is off, either.
    const adminMixedOff = await post("/api/groups/cross-department", { sections: ["Engineering", "Finance"] }, "admin");
    expect(adminMixedOff.status).toBe(409);

    // Admin can create an everyone cross-department room directly if needed.
    const adminDirect = await post("/api/groups/cross-department", { sections: ["Engineering", "Design"], name: "Admin Sync" }, "admin");
    expect(adminDirect.status).toBe(201);

    // Linking Engineering <-> Finance allows member access ONLY for linked pairs (not unlinked Design <-> Finance).
    writeDepartmentCoordination({ enabled: true, mode: "all", links: [["Engineering", "Design"]] });
    const memberLinked = await post("/api/groups/cross-department", { sections: ["Engineering", "Design"] }, "member");
    expect(memberLinked.status).toBe(201);
    expect(memberLinked.body.group?.crossDepartment).toBe(true);

    // Switching links to Engineering <-> Finance hides Design link and rejects member cross-department request on unlinked pair.
    writeDepartmentCoordination({ enabled: true, mode: "all", links: [["Engineering", "Finance"]] });
    const memberUnlinked = await post("/api/groups/cross-department", { sections: ["Engineering", "Design"] }, "member");
    expect(memberUnlinked.status).toBe(403);

    // Requesting a hidden bot fails cleanly (no existence/permission bypass).
    const hiddenBotDenied = await post("/api/groups/cross-department", { sections: ["Engineering", "Finance"], botIds: ["eng-1", "fin-1"] }, "member");
    expect(hiddenBotDenied.status).toBe(400);
  });
});

describe("Q2 cross-department visibility & zero-leakage filtering", () => {
  it("strips hidden bots' messages, tool outputs, search hits, exports, and metadata while keeping SSE & REST clean", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const engBot = store.createBot({ name: "Eng Bot", section: "Engineering", visibility: "everyone" }, { seedMessages: false });
    const desBot = store.createBot({ name: "Design Bot", section: "Design", visibility: { people: ["bob@acme.com"] } }, { seedMessages: false });
    const room = store.createGroup("Eng <-> Design", [engBot.id, desBot.id], false, undefined, {
      completed: true,
      crossDepartment: true,
    });
    store.patchGroup(room.id, { busyBotId: desBot.id, audienceFloor: { people: ["alice@acme.com", "bob@acme.com"] } });

    const engMsg = store.appendMessage(room.threadId, {
      role: "bot", kind: "text", text: "shared secret-token update from eng",
      from: { botId: engBot.id, name: engBot.name, color: engBot.color },
      png: Buffer.from("eng-png").toString("base64"),
      mime: "image/png",
    });
    const desMsg = store.appendMessage(room.threadId, {
      role: "bot", kind: "text", text: "confidential secret-token plan from des",
      from: { botId: desBot.id, name: desBot.name, color: desBot.color },
      png: Buffer.from("des-png").toString("base64"),
      mime: "image/png",
    });
    const desSaved = await saveFile(Readable.from([Buffer.from("secret design attachment")]), "des-plan.txt", "text/plain");
    const engSaved = await saveFile(Readable.from([Buffer.from("shared eng attachment")]), "eng-plan.txt", "text/plain");
    const desFileMsg = store.appendMessage(room.threadId, {
      role: "bot", kind: "text", text: "Here is [des-plan.txt](" + desSaved.path + ")",
      from: { botId: desBot.id, name: desBot.name, color: desBot.color },
      attachments: [{ kind: "file", path: desSaved.path, name: "des-plan.txt", mime: "text/plain" }],
    });
    const engFileMsg = store.appendMessage(room.threadId, {
      role: "bot", kind: "text", text: "Here is [eng-plan.txt](" + engSaved.path + ")",
      from: { botId: engBot.id, name: engBot.name, color: engBot.color },
      attachments: [{ kind: "file", path: engSaved.path, name: "eng-plan.txt", mime: "text/plain" }],
    });
    const desTool = store.appendMessage(room.threadId, {
      role: "bot", kind: "activity",
      from: { botId: desBot.id, name: desBot.name, color: desBot.color },
      tool: { name: "Bash", ok: true, input: "{}", output: "TOP_SECRET_TOOL_OUTPUT" },
    });

    const aliceVisible = new VisibleSet(store.bots, store.groups, { kind: "member", email: "alice@acme.com" });
    const adminVisible = new VisibleSet(store.bots, store.groups, { kind: "all", email: "owner@acme.com" });
    expect(aliceVisible.group(room.id)).toBe(true);
    expect(aliceVisible.bot(engBot.id)).toBe(true);
    expect(aliceVisible.bot(desBot.id)).toBe(false);
    // audienceFloor that excludes a member still blocks visibility even in a crossDepartment room
    const flooredOut = new VisibleSet(store.bots, [{ ...room, audienceFloor: { people: ["bob@acme.com"] } }], { kind: "member", email: "alice@acme.com" });
    expect(flooredOut.group(room.id)).toBe(false);

    // SSE frame filtering drops invisible bot's message & patch, sanitizes group payload, and filters departmentMeta
    const ctx = (visible: VisibleSet) => ({ visible, webhook: () => undefined, freshBot: () => undefined, freshGroup: () => undefined });
    const droppedDesMsg = frameForMember(
      { kind: "message", threadId: room.threadId, message: { id: desMsg.id, from: { botId: desBot.id } } },
      ctx(aliceVisible), { bots: new Set(), groups: new Set() },
    );
    expect(droppedDesMsg).toBeUndefined();

    const droppedDesPatch = frameForMember(
      { kind: "message.patch", threadId: room.threadId, message: { id: desTool.id, from: { botId: desBot.id } } },
      ctx(aliceVisible), { bots: new Set(), groups: new Set() },
    );
    expect(droppedDesPatch).toBeUndefined();

    const keptEngMsg = frameForMember(
      { kind: "message", threadId: room.threadId, message: { id: engMsg.id, from: { botId: engBot.id } } },
      ctx(aliceVisible), { bots: new Set(), groups: new Set() },
    );
    expect(keptEngMsg).toBeDefined();

    const groupFrame = frameForMember(
      { kind: "group", group: { id: room.id, threadId: room.threadId, memberIds: [engBot.id, desBot.id], busyBotId: desBot.id, audienceFloor: { people: ["alice@acme.com", "bob@acme.com"] }, memberContext: { [engBot.id]: { busy: false }, [desBot.id]: { busy: true } } } },
      ctx(aliceVisible), { bots: new Set(), groups: new Set() },
    );
    expect((groupFrame?.group as Record<string, unknown>)?.memberIds).toEqual([engBot.id]);
    expect((groupFrame?.group as Record<string, unknown>)?.busyBotId).toBeNull();
    expect((groupFrame?.group as Record<string, unknown>)?.audienceFloor).toBeUndefined();
    expect(Object.keys(((groupFrame?.group as Record<string, unknown>)?.memberContext as Record<string, unknown>) ?? {})).toEqual([engBot.id]);

    // Admin keeps audienceFloor and full memberIds
    const adminGroupFrame = frameForMember(
      { kind: "group", group: { id: room.id, threadId: room.threadId, memberIds: [engBot.id, desBot.id], busyBotId: desBot.id, audienceFloor: { people: ["alice@acme.com", "bob@acme.com"] } } },
      ctx(adminVisible), { bots: new Set(), groups: new Set() },
    );
    expect((adminGroupFrame?.group as Record<string, unknown>)?.memberIds).toEqual([engBot.id, desBot.id]);
    expect((adminGroupFrame?.group as Record<string, unknown>)?.audienceFloor).toEqual({ people: ["alice@acme.com", "bob@acme.com"] });

    // REST endpoints via createThreadRoutes enforce zero leakage for Alice
    const meta = readDepartmentMeta();
    const metaFrame = frameForMember(
      { kind: "departmentMeta", departmentMeta: { ...meta, members: { Engineering: normalizeDepartmentPeople([{ name: "Maya" }]), Design: normalizeDepartmentPeople([{ name: "Alex" }]) } } },
      ctx(aliceVisible), { bots: new Set(), groups: new Set() },
    );
    expect(Object.keys((metaFrame?.departmentMeta as DepartmentMetaSnapshot | undefined)?.members ?? {})).toEqual(["Engineering"]);

    const memberSession = {
      id: "sess-member",
      tokenHash: "0".repeat(64),
      label: "Alice",
      scopes: ["client"] as const,
      createdAt: 1,
      lastSeenAt: 1,
      expiresAt: Date.now() + 60_000,
      email: "alice@acme.com",
      membershipAuthority: "team" as const,
      teamRole: "member" as const,
    };
    const adminSession = {
      id: "sess-admin",
      tokenHash: "1".repeat(64),
      label: "Owner",
      scopes: ["admin", "client"] as const,
      createdAt: 1,
      lastSeenAt: 1,
      expiresAt: Date.now() + 60_000,
      email: "owner@acme.com",
    };

    const threadDeps = {
      store,
      userName: () => "Alice",
      sessions: {
        isLive: () => true,
        authenticate: (token: string) =>
          token === "omb_sess_member" ? memberSession : token === "omb_sess_admin" ? adminSession : null,
        redeemStreamTicket: () => null,
        renew: () => {},
      } as unknown as ThreadRouteDeps["sessions"],
      groupThreadIsWorking: () => false,
      coordinator: { job: () => undefined } as unknown as ThreadRouteDeps["coordinator"],
      groupUsageReader: { refresh: () => {} },
      hostedWorkspace: false,
      sessionCookie: "sid",
      loopback: { trust: "owner" as const, localBrowsers: true },
      lendingEnabled: () => false,
      workspaceAccess: () => null,
      desktopMutationToken: () => undefined,
      companionMutationToken: () => undefined,
      cliOwnerToken: () => undefined,
      defaultPage: 50,
      pageSize: (raw: string | null) => raw === null ? undefined : /^\d+$/.test(raw) ? Number(raw) : null,
      messagePage: (threadId: string, limit = 200, before?: string | null) => {
        const all = store.messagesFor(threadId);
        const end = before ? all.findIndex((m) => m.id === before) : all.length;
        const slice = end === -1 ? [] : all.slice(Math.max(0, end - limit), end);
        return { messages: slice, hasMore: false, activeLeafId: store.activeLeaf(threadId) };
      },
      messageWindow: (threadId: string, messageId: string, limit: number) => {
        const all = store.messagesFor(threadId);
        const idx = all.findIndex((m) => m.id === messageId);
        if (idx === -1) return null;
        return { messages: all.slice(Math.max(0, idx - limit), idx + limit + 1), hasMore: false, activeLeafId: store.activeLeaf(threadId) };
      },
      publicBotQueuedMessages: () => ({}),
      publicGroupState: (g: GroupRecord) => g as unknown as ReturnType<ThreadRouteDeps["publicGroupState"]>,
      wireBot: (b: BotRecord) => ({ id: b.id, threadId: b.threadId, name: b.name, section: b.section, tasks: [] }) as unknown as ReturnType<ThreadRouteDeps["wireBot"]>,
      botComputerControlSnapshot: () => ({ held: false, helpReason: null, heldSinceMs: null }),
      messageFileRootsForThread: () => [ATTACHMENTS_DIR],
      viewerFor: (auth: RequestAuth) => auth.scopes.includes("admin")
        ? { kind: "all" as const, email: "owner@acme.com" }
        : { kind: "member" as const, email: "alice@acme.com" },
      visibleTo: (viewer: Parameters<ThreadRouteDeps["visibleTo"]>[0]) => new VisibleSet(store.bots, store.groups, viewer),
      uploads: { note: () => {}, owns: () => true },
      attachmentInUse: () => false,
    } satisfies ThreadRouteDeps;

    const base = await serveRoutes([createThreadRoutes(threadDeps)], (req) => {
      const authHeader = String(req.headers.authorization ?? "");
      if (authHeader === "Bearer omb_sess_admin") {
        return { kind: "session", session: adminSession as unknown as Extract<RequestAuth, { kind: "session" }>["session"], via: "bearer", scopes: ["admin", "client"] };
      }
      return { kind: "session", session: memberSession as unknown as Extract<RequestAuth, { kind: "session" }>["session"], via: "bearer", scopes: ["client"] };
    });
    const getJson = async (path: string, role: "admin" | "member" = "member") => {
      const res = await fetch(`${base}${path}`, {
        headers: { authorization: `Bearer ${role === "admin" ? "omb_sess_admin" : "omb_sess_member"}` },
      });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };

    // /api/bots strips desBot from group.memberIds, busyBotId, audienceFloor, and messages
    const listRes = await getJson("/api/bots?messages=50", "member");
    expect(listRes.status).toBe(200);
    const listedGroup = (listRes.body.groups as Array<Record<string, unknown>>)[0]!;
    expect(listedGroup.memberIds).toEqual([engBot.id]);
    expect(listedGroup.busyBotId).toBeNull();
    expect(listedGroup.audienceFloor).toBeUndefined();
    expect((listedGroup.messages as Array<{ id: string }>).map((m) => m.id)).toEqual([engMsg.id, engFileMsg.id]);

    // /api/threads/:id/messages drops desMsg & desTool, and rejects cursors pointing at hidden bot messages
    const msgsRes = await getJson(`/api/threads/${room.threadId}/messages`, "member");
    expect((msgsRes.body.messages as Array<{ id: string }>).map((m) => m.id)).toEqual([engMsg.id, engFileMsg.id]);
    expect((await getJson(`/api/threads/${room.threadId}/messages?around=${desMsg.id}`, "member")).status).toBe(404);
    expect((await getJson(`/api/threads/${room.threadId}/messages?before=${desMsg.id}`, "member")).status).toBe(404);
    expect(readMessage(room.threadId, desTool.id)?.tool?.output).toBe("TOP_SECRET_TOOL_OUTPUT");

    // /api/threads/:id/messages/:msgId/tool hides invisible bot's tool output from member, but allows admin
    expect((await getJson(`/api/threads/${room.threadId}/messages/${desTool.id}/tool`, "member")).status).toBe(404);
    expect((await getJson(`/api/threads/${room.threadId}/messages/${desTool.id}/tool`, "admin")).status).toBe(200);

    // /api/threads/:id/messages/:msgId/image hides invisible bot's image from member, while allowing visible bot & admin
    const memberDesImg = await fetch(`${base}/api/threads/${room.threadId}/messages/${desMsg.id}/image`, {
      headers: { authorization: "Bearer omb_sess_member" },
    });
    expect(memberDesImg.status).toBe(404);
    const adminDesImg = await fetch(`${base}/api/threads/${room.threadId}/messages/${desMsg.id}/image`, {
      headers: { authorization: "Bearer omb_sess_admin" },
    });
    expect(adminDesImg.status).toBe(200);
    const memberEngImg = await fetch(`${base}/api/threads/${room.threadId}/messages/${engMsg.id}/image`, {
      headers: { authorization: "Bearer omb_sess_member" },
    });
    expect(memberEngImg.status).toBe(200);

    // /api/threads/:id/messages/:msgId/file hides invisible bot's file from member, while allowing visible bot & admin
    const postFile = async (msgId: string, filePath: string, role: "admin" | "member") =>
      fetch(`${base}/api/threads/${room.threadId}/messages/${msgId}/file`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${role === "admin" ? "omb_sess_admin" : "omb_sess_member"}`,
        },
        body: JSON.stringify({ path: filePath }),
      });
    expect((await postFile(desFileMsg.id, desSaved.path, "member")).status).toBe(404);
    expect((await postFile(desFileMsg.id, desSaved.path, "admin")).status).toBe(200);
    expect((await postFile(engFileMsg.id, engSaved.path, "member")).status).toBe(200);

    // /api/search excludes desMsg from search results for Alice
    const searchRes = await getJson("/api/search?q=secret-token", "member");
    const hitIds = ((searchRes.body.hits as Array<{ messageId: string }>) ?? []).map((h) => h.messageId);
    expect(hitIds).toEqual([engMsg.id]);

    // /api/threads/:id/export excludes desMsg & desTool for Alice
    const exportRes = await getJson(`/api/threads/${room.threadId}/export?format=json`, "member");
    expect((exportRes.body.messages as Array<{ id: string }>).map((m) => m.id)).toEqual([engMsg.id, engFileMsg.id]);
  });

  it("filters hidden-bot messages and checks freshVisible.group on POST /api/groups/default", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const engBot = store.createBot({ name: "Eng Bot", section: "Engineering", visibility: "everyone" }, { seedMessages: false });
    const desBot = store.createBot({ name: "Design Bot", section: "Design", visibility: { people: ["bob@acme.com"] } }, { seedMessages: false });
    const deptGroup = store.createGroup("Engineering", [engBot.id, desBot.id], false, "Engineering", {
      completed: true,
      defaultKind: "department",
      crossDepartment: true,
    });
    store.patchGroup(deptGroup.id, { audienceFloor: { people: ["bob@acme.com"] } });
    const teamGroup = store.createGroup("Everyone", [engBot.id, desBot.id], false, undefined, {
      completed: true,
      defaultKind: "team",
      crossDepartment: true,
    });
    store.patchGroup(teamGroup.id, { audienceFloor: { people: ["alice@acme.com", "bob@acme.com"] } });

    const engMsg = store.appendMessage(teamGroup.threadId, {
      role: "bot", kind: "text", text: "visible engineering update",
      from: { botId: engBot.id, name: engBot.name, color: engBot.color },
    });
    store.appendMessage(teamGroup.threadId, {
      role: "bot", kind: "text", text: "hidden design secret",
      from: { botId: desBot.id, name: desBot.name, color: desBot.color },
    });

    const visibleFor = (auth: RequestAuth) => {
      const viewer = auth.scopes.includes("admin")
        ? { kind: "all" as const, email: "owner@acme.com" }
        : { kind: "member" as const, email: "alice@acme.com" };
      return new VisibleSet(store.bots, store.groups, viewer);
    };
    const route = createGroupRoutes({
      store,
      cloudHome: false,
      visibleFor,
      actorKey: () => "member",
      threadStarters: { set: () => {} },
      createChannel: (v) => store.createGroup(String((v as { name?: string }).name ?? "Custom"), []),
      publicGroupState: (g) => g as unknown as ReturnType<Parameters<typeof createGroupRoutes>[0]["publicGroupState"]>,
      ensureDefaultGroup: (target) =>
        target.kind === "team" ? { group: store.group(teamGroup.id)!, created: false } : { group: store.group(deptGroup.id)!, created: false },
    });

    const base = await serveRoutes([route], (req) => {
      const authHeader = String(req.headers.authorization ?? "");
      if (authHeader === "Bearer omb_sess_admin") {
        return { kind: "session", session: { email: "owner@acme.com" } as unknown as Extract<RequestAuth, { kind: "session" }>["session"], via: "bearer", scopes: ["admin", "client"] };
      }
      return { kind: "session", session: { email: "alice@acme.com" } as unknown as Extract<RequestAuth, { kind: "session" }>["session"], via: "bearer", scopes: ["client"] };
    });

    const postDefault = async (body: unknown, role: "admin" | "member") => {
      const res = await fetch(`${base}/api/groups/default`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${role === "admin" ? "omb_sess_admin" : "omb_sess_member"}`,
        },
        body: JSON.stringify(body),
      });
    return {
      status: res.status,
      body: await res.json() as { group?: { id: string; memberIds: string[]; messages: Array<{ id: string }> }; error?: string },
    };
  };

    // Team default group filters hidden bot's message for member while admin receives all messages
    const memberTeam = await postDefault({ kind: "team" }, "member");
    expect(memberTeam.status).toBe(200);
    expect(memberTeam.body.group?.messages.map((m) => m.id)).toEqual([engMsg.id]);

    const adminTeam = await postDefault({ kind: "team" }, "admin");
    expect(adminTeam.status).toBe(200);
    expect(adminTeam.body.group?.messages.length).toBe(2);

    // Department default group checks freshVisible.group and refuses member excluded by audienceFloor
    const memberDept = await postDefault({ kind: "department", section: "Engineering" }, "member");
    expect(memberDept.status).toBe(403);
    const adminDept = await postDefault({ kind: "department", section: "Engineering" }, "admin");
    expect(adminDept.status).toBe(200);
  });
});

describe("Q3 conservative defaults & Q4 companion route gating", () => {
  it("keeps cross-department auto-delegation OFF unless opt-in autoDelegate is true", () => {
    const engBot: RosterMember = { id: "eng-1", name: "Eng Bot", section: "Engineering", visibility: "everyone" };
    const desBot: RosterMember = { id: "des-1", name: "Design Bot", section: "Design", visibility: { people: ["des@acme.com"] } };
    const makeReach = () => createPersonalReach({
      privateTo: () => null,
      personKey: (email) => email,
      level: () => "none",
      personBehind: () => true,
      actingFor: () => null,
      crossDepartment: (from, target) => canAutoDelegateAcrossDepartments(from, target, readDepartmentCoordination()),
    });

    // Coordination enabled WITHOUT autoDelegate must NOT bypass reachability / approval
    writeDepartmentCoordination({ enabled: true, mode: "all" });
    expect(makeReach().crossDepartment(engBot, desBot)).toBe(false);
    expect(makeReach().listed(engBot, desBot, "t-1")).toBe(false);

    // Enabling autoDelegate explicitly activates the bridge between non-personal linked bots
    writeDepartmentCoordination({ enabled: true, mode: "all", autoDelegate: true });
    expect(makeReach().crossDepartment(engBot, desBot)).toBe(true);
    expect(makeReach().listed(engBot, desBot, "t-1")).toBe(true);
  });

  it("does NOT silently grant bot chat access on department moves or creates unless syncBotAccess: true", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const syncedCalls: Array<{ section: string; emails: string[]; level: string }> = [];

    writeDepartmentMembers("Engineering", [{ name: "Maya", email: "maya@acme.com", lead: true }]);
    store.setBotsSection([bot.id], "Engineering");

    const deps: SidebarSectionRouteDeps = {
      store,
      teamComputers: { forSection: () => undefined, renameSection: () => false } as unknown as SidebarSectionRouteDeps["teamComputers"],
      maxBots: 100,
      assertTeamComputerChangeIdle: () => {},
      wireBot: (b) => ({ id: b.id, threadId: b.threadId, name: b.name, section: b.section }) as unknown as ReturnType<SidebarSectionRouteDeps["wireBot"]>,
      visibleFor: () => ({ everything: true, member: false, sections: (all) => [...all] }),
      syncDepartmentBotAccess: (section, people, level) => {
        syncedCalls.push({ section, emails: people.map((p) => p.email ?? "").filter(Boolean), level });
      },
    };
    const base = await serveRoutes([createSidebarSectionRoutes(deps)], () => ({ kind: "loopback", scopes: ["admin"] }));

    const moverBot = store.createBot({ name: "Mover" }, { seedMessages: false });
    const putDefault = await fetch(`${base}/api/sidebar-sections?section=Engineering`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ addBotIds: [moverBot.id], removeBotIds: [] }),
    });
    expect(putDefault.status).toBe(200);
    expect(syncedCalls).toEqual([]);

    const createDefault = await fetch(`${base}/api/sidebar-sections`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Design", botIds: [], people: [{ name: "Alex", email: "alex@acme.com" }] }),
    });
    expect(createDefault.status).toBe(200);
    expect(syncedCalls).toEqual([]);

    const mover2 = store.createBot({ name: "Mover 2" }, { seedMessages: false });
    const putOptIn = await fetch(`${base}/api/sidebar-sections?section=Engineering`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ addBotIds: [mover2.id], removeBotIds: [], syncBotAccess: true }),
    });
    expect(putOptIn.status).toBe(200);
    expect(syncedCalls).toEqual([{ section: "Engineering", emails: ["maya@acme.com"], level: "chat" }]);
  });

  it("allows member reads on GET /api/sidebar-sections/meta and POST /api/groups/(default|cross-department) without /order route", async () => {
    const allowed = (method: string, path: string) =>
      CLIENT_ALLOW.some((rule) => rule.methods.includes(method) && rule.path.test(path));
    expect(allowed("GET", "/api/sidebar-sections/meta")).toBe(true);
    expect(allowed("POST", "/api/groups/default")).toBe(true);
    expect(allowed("POST", "/api/groups/cross-department")).toBe(true);
    expect(allowed("PUT", "/api/sidebar-sections/members")).toBe(false);
    expect(allowed("PUT", "/api/sidebar-sections/coordination")).toBe(false);

    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const deps: SidebarSectionRouteDeps = {
      store,
      teamComputers: { forSection: () => undefined, renameSection: () => false } as unknown as SidebarSectionRouteDeps["teamComputers"],
      maxBots: 100,
      assertTeamComputerChangeIdle: () => {},
      wireBot: (b) => ({ id: b.id, threadId: b.threadId, name: b.name }) as unknown as ReturnType<SidebarSectionRouteDeps["wireBot"]>,
      visibleFor: () => ({ everything: true, member: false, sections: (all) => [...all] }),
    };
    const base = await serveRoutes([createSidebarSectionRoutes(deps)], () => ({ kind: "loopback", scopes: ["admin"] }));
    const orderRes = await fetch(`${base}/api/sidebar-sections/order`, { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" });
    expect(orderRes.status).toBe(404);
  });
});
