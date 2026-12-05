import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GrantedLevel } from "../shared/bot-access.ts";
import { canCoordinateAcrossDepartments } from "../shared/departments.ts";
import { sameAudience } from "./bot-visibility.ts";
import { DATA_DIR } from "./config.ts";
import {
  createCrossDepartmentGroup,
  crossDepartmentAuthorized,
  ensureDepartmentDefaultGroup,
  ensureTeamDefaultGroup,
  syncDepartmentBotAccess,
  syncExistingDefaultGroups,
  type DefaultGroupsDeps,
} from "./default-groups.ts";
import {
  readDepartmentCoordination,
  SECTION_CONTEXTS_FILE,
  writeDepartmentCoordination,
} from "./section-context.ts";
import type { BotRecord, GroupRecord, Store } from "./store.ts";

beforeEach(() => {
  rmSync(SECTION_CONTEXTS_FILE, { force: true });
  rmSync(DATA_DIR, { recursive: true, force: true });
});

afterEach(() => {
  rmSync(SECTION_CONTEXTS_FILE, { force: true });
  rmSync(DATA_DIR, { recursive: true, force: true });
});

function fakeBot(overrides: Partial<BotRecord> & { id: string; name: string }): BotRecord {
  return {
    threadId: `thread-${overrides.id}`,
    createdAt: 1,
    updatedAt: 1,
    provider: "anthropic",
    model: "claude",
    ...overrides,
  } as BotRecord;
}

function makeFakeStore(initialBots: BotRecord[] = [], initialGroups: GroupRecord[] = []) {
  const bots = [...initialBots];
  const groups = [...initialGroups];
  let seq = 1;
  const store = {
    bots,
    groups,
    bot: (id: string) => bots.find((b) => b.id === id),
    group: (id: string) => groups.find((g) => g.id === id),
    createGroup: (
      name: string,
      memberIds: string[],
      dm?: boolean,
      section?: string,
      setup?: {
        bulletin?: string;
        defaultResponder?: GroupRecord["defaultResponder"];
        completed?: boolean;
        defaultKind?: GroupRecord["defaultKind"];
        crossDepartment?: boolean;
      },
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
        createdAt: 1,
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
      groups[idx] = { ...groups[idx]!, ...patch };
      return groups[idx]!;
    },
  } as unknown as Store;
  return { store, bots, groups };
}

function audienceConflictFor(store: Store) {
  return (memberIds: string[]) => {
    const coordination = readDepartmentCoordination();
    const members = memberIds.map((id) => store.bot(id)).filter((b): b is BotRecord => Boolean(b));
    for (const a of members) {
      const bad = members.find(
        (b) => b.id !== a.id && !sameAudience(a.visibility, b.visibility) && !canCoordinateAcrossDepartments(a, b, coordination),
      );
      if (bad) return "Bots in one room must be visible to the same people.";
    }
    return null;
  };
}

describe("ensureDepartmentDefaultGroup", () => {
  it("validates blank section names and empty departments", () => {
    const { store } = makeFakeStore([
      fakeBot({ id: "hidden", name: "Hidden", section: "Design", hidden: true }),
      fakeBot({ id: "def", name: "Personal", section: "Design", defaultBot: {} }),
    ]);
    const deps: DefaultGroupsDeps = { store, roomAudienceConflict: audienceConflictFor(store) };

    expect(ensureDepartmentDefaultGroup(deps, "   ")).toEqual({
      error: "Department name is required",
      status: 400,
    });
    expect(ensureDepartmentDefaultGroup(deps, "Design")).toEqual({
      error: "Add at least one bot to Design before opening its default group",
      status: 400,
    });
  });

  it("creates a department group with chief default responder, audienceFloor, unique naming, and afterChange", () => {
    const existingCollision: GroupRecord = {
      id: "grp-existing",
      threadId: "thread-existing",
      name: "Engineering",
      memberIds: ["other"],
      defaultResponder: { kind: "auto" },
      bulletin: "",
      unread: false,
      createdAt: 1,
    };
    const existingGroupSuffix: GroupRecord = {
      id: "grp-existing-2",
      threadId: "thread-existing-2",
      name: "Engineering Group",
      memberIds: ["other"],
      defaultResponder: { kind: "auto" },
      bulletin: "",
      unread: false,
      createdAt: 1,
    };
    const { store } = makeFakeStore(
      [
        fakeBot({ id: "eng-1", name: "Builder", section: "Engineering", visibility: { people: ["a@co.com"] } }),
        fakeBot({ id: "eng-chief", name: "Eng Chief", section: "Engineering", chiefOfStaff: true, visibility: { people: ["a@co.com"] } }),
      ],
      [existingCollision, existingGroupSuffix],
    );
    const afterChange = vi.fn();
    const deps: DefaultGroupsDeps = { store, afterChange, roomAudienceConflict: audienceConflictFor(store) };

    const result = ensureDepartmentDefaultGroup(deps, "  Engineering ");
    expect("group" in result).toBe(true);
    if (!("group" in result)) return;
    expect(result.created).toBe(true);
    expect(result.group.name).toBe("Engineering 2");
    expect(result.group.section).toBe("Engineering");
    expect(result.group.defaultKind).toBe("department");
    expect(result.group.defaultResponder).toEqual({ kind: "member", botId: "eng-chief" });
    expect(result.group.audienceFloor).toEqual({ people: ["a@co.com"] });
    expect(result.group.memberIds).toEqual(["eng-1", "eng-chief"]);
    expect(afterChange).toHaveBeenCalledWith(result.group, true);
  });

  it("falls back to the largest same-audience cluster when department bots have incompatible visibility", () => {
    const { store } = makeFakeStore([
      fakeBot({ id: "b1", name: "AdminsOnly", section: "Finance", visibility: "admins" }),
      fakeBot({ id: "b2", name: "Open1", section: "Finance", visibility: "everyone" }),
      fakeBot({ id: "b3", name: "Open2", section: "Finance", visibility: "everyone" }),
    ]);
    const deps: DefaultGroupsDeps = { store, roomAudienceConflict: audienceConflictFor(store) };

    const result = ensureDepartmentDefaultGroup(deps, "Finance");
    expect("group" in result).toBe(true);
    if (!("group" in result)) return;
    expect(result.group.memberIds).toEqual(["b2", "b3"]);
    expect(result.group.defaultResponder).toEqual({ kind: "auto" });
    expect(result.group.audienceFloor).toBeUndefined();
  });

  it("syncs newly added department bots into an existing group and preserves an existing group when department becomes empty", () => {
    const { store, bots } = makeFakeStore([
      fakeBot({ id: "b1", name: "One", section: "Ops", visibility: "everyone" }),
    ]);
    const afterChange = vi.fn();
    const deps: DefaultGroupsDeps = { store, afterChange, roomAudienceConflict: audienceConflictFor(store) };

    const created = ensureDepartmentDefaultGroup(deps, "Ops");
    expect("group" in created && created.created).toBe(true);
    afterChange.mockClear();

    // No-op when unchanged.
    const repeat = ensureDepartmentDefaultGroup(deps, "Ops");
    expect("group" in repeat && !repeat.created).toBe(true);
    expect(afterChange).not.toHaveBeenCalled();

    // Adds new member when department grows.
    bots.push(fakeBot({ id: "b2", name: "Two", section: "Ops", visibility: "everyone" }));
    const synced = ensureDepartmentDefaultGroup(deps, "Ops");
    expect("group" in synced).toBe(true);
    if ("group" in synced) {
      expect(synced.created).toBe(false);
      expect(synced.group.memberIds).toEqual(["b1", "b2"]);
      expect(afterChange).toHaveBeenCalledWith(synced.group, false);
    }

    // Keeps existing group when all bots leave the department.
    bots.length = 0;
    const emptyRes = ensureDepartmentDefaultGroup(deps, "Ops");
    expect("group" in emptyRes && !emptyRes.created).toBe(true);
  });
});

describe("ensureTeamDefaultGroup", () => {
  it("creates an empty mentions-only Everyone room when there are no team-wide bots", () => {
    const { store } = makeFakeStore([
      fakeBot({ id: "p", name: "Default", defaultBot: {} }),
      fakeBot({ id: "r", name: "Restricted", section: "Eng", visibility: { people: ["eng@co.com"] } }),
    ]);
    const deps: DefaultGroupsDeps = { store, roomAudienceConflict: audienceConflictFor(store) };

    const result = ensureTeamDefaultGroup(deps);
    expect("group" in result).toBe(true);
    if (!("group" in result)) return;
    expect(result.created).toBe(true);
    expect(result.group.name).toBe("Everyone");
    expect(result.group.defaultKind).toBe("team");
    expect(result.group.memberIds).toEqual([]);
    expect(result.group.defaultResponder).toEqual({ kind: "mentions" });
  });

  it("picks department chiefs (or up to 2 bots per section without chiefs) once workspace exceeds 8 bots", () => {
    const bots: BotRecord[] = [
      fakeBot({ id: "eng-chief", name: "Eng Chief", section: "Eng", chiefOfStaff: true }),
      fakeBot({ id: "eng-1", name: "Eng 1", section: "Eng" }),
      fakeBot({ id: "eng-2", name: "Eng 2", section: "Eng" }),
      fakeBot({ id: "eng-3", name: "Eng 3", section: "Eng" }),
      fakeBot({ id: "sales-1", name: "Sales 1", section: "Sales" }),
      fakeBot({ id: "sales-2", name: "Sales 2", section: "Sales" }),
      fakeBot({ id: "sales-3", name: "Sales 3", section: "Sales" }),
      fakeBot({ id: "gen-1", name: "Gen 1" }),
      fakeBot({ id: "gen-2", name: "Gen 2" }),
      fakeBot({ id: "gen-3", name: "Gen 3" }),
    ];
    const { store } = makeFakeStore(bots);
    const deps: DefaultGroupsDeps = { store, roomAudienceConflict: audienceConflictFor(store) };

    const result = ensureTeamDefaultGroup(deps);
    expect("group" in result).toBe(true);
    if (!("group" in result)) return;
    expect(result.created).toBe(true);
    expect(result.group.name).toBe("Everyone");
    expect(result.group.defaultKind).toBe("team");
    expect(result.group.memberIds).toEqual(["eng-chief", "sales-1", "sales-2", "gen-1", "gen-2"]);
    expect(result.group.defaultResponder).toEqual({ kind: "member", botId: "eng-chief" });
  });

  it("seats only everyone-visible bots in Everyone even when restricted departments coordinate", () => {
    writeDepartmentCoordination({ enabled: true, mode: "all", links: [["Eng", "Sales"]] });
    const { store } = makeFakeStore([
      fakeBot({ id: "e1", name: "Eng", section: "Eng", visibility: { people: ["eng@co.com"] } }),
      fakeBot({ id: "s1", name: "Sales", section: "Sales", visibility: { people: ["sales@co.com"] } }),
      fakeBot({ id: "open-1", name: "Open", section: "Ops", visibility: "everyone" }),
    ]);
    const deps: DefaultGroupsDeps = { store, roomAudienceConflict: audienceConflictFor(store) };

    const result = ensureTeamDefaultGroup(deps);
    expect("group" in result).toBe(true);
    if (!("group" in result)) return;
    expect(result.created).toBe(true);
    expect(result.group.memberIds).toEqual(["open-1"]);
    expect(result.group.crossDepartment).toBeUndefined();
    expect(result.group.audienceFloor).toBeUndefined();
  });

  it("retires an earlier narrowed team group instead of widening it, and strips restricted members from an unnarrowed one", () => {
    const narrowed: GroupRecord = {
      id: "grp-narrowed",
      threadId: "thread-narrowed",
      name: "Everyone",
      memberIds: ["e1"],
      defaultResponder: { kind: "auto" },
      defaultKind: "team",
      audienceFloor: { people: ["eng@co.com"] },
      bulletin: "",
      unread: false,
      createdAt: 1,
    };
    const { store, groups } = makeFakeStore(
      [
        fakeBot({ id: "e1", name: "Eng", section: "Eng", visibility: { people: ["eng@co.com"] } }),
        fakeBot({ id: "open-1", name: "Open", section: "Ops", visibility: "everyone" }),
      ],
      [narrowed],
    );
    const afterChange = vi.fn();
    const deps: DefaultGroupsDeps = { store, afterChange, roomAudienceConflict: audienceConflictFor(store) };

    const replaced = ensureTeamDefaultGroup(deps);
    expect("group" in replaced).toBe(true);
    if (!("group" in replaced)) return;
    expect(replaced.created).toBe(true);
    expect(replaced.group.id).not.toBe("grp-narrowed");
    expect(replaced.group.name).toBe("Everyone");
    expect(replaced.group.defaultKind).toBe("team");
    expect(replaced.group.memberIds).toEqual(["open-1"]);

    const retired = groups.find((g) => g.id === "grp-narrowed");
    expect(retired?.name).toBe("Everyone (earlier)");
    expect(retired?.defaultKind).toBeUndefined();
    expect(retired?.audienceFloor).toEqual({ people: ["eng@co.com"] });

    // An unnarrowed Everyone room containing a restricted bot drops it and clears crossDepartment.
    store.patchGroup(replaced.group.id, {
      memberIds: ["open-1", "e1"],
      crossDepartment: true,
      defaultResponder: { kind: "member", botId: "e1" },
    });
    const cleaned = ensureTeamDefaultGroup(deps);
    expect("group" in cleaned).toBe(true);
    if (!("group" in cleaned)) return;
    expect(cleaned.created).toBe(false);
    expect(cleaned.group.memberIds).toEqual(["open-1"]);
    expect(cleaned.group.crossDepartment).toBe(false);
    expect(cleaned.group.defaultResponder).toEqual({ kind: "auto" });
  });
});

describe("syncExistingDefaultGroups", () => {
  it("does not create default groups that do not exist yet, and syncs ones that do", () => {
    const { store, bots } = makeFakeStore([
      fakeBot({ id: "e1", name: "Eng1", section: "Eng" }),
    ]);
    const afterChange = vi.fn();
    const deps: DefaultGroupsDeps = { store, afterChange, roomAudienceConflict: audienceConflictFor(store) };

    syncExistingDefaultGroups(deps, "Eng");
    expect(store.groups).toHaveLength(0);

    ensureDepartmentDefaultGroup(deps, "Eng");
    ensureTeamDefaultGroup(deps);
    afterChange.mockClear();

    bots.push(fakeBot({ id: "e2", name: "Eng2", section: "Eng" }));
    syncExistingDefaultGroups(deps, "Eng");

    expect(store.groups.find((g) => g.defaultKind === "department")?.memberIds).toEqual(["e1", "e2"]);
    expect(store.groups.find((g) => g.defaultKind === "team")?.memberIds).toEqual(["e1", "e2"]);
    expect(afterChange).toHaveBeenCalledTimes(2);
  });
});

describe("crossDepartmentAuthorized & createCrossDepartmentGroup", () => {
  it("authorizes admins unconditionally and non-admins only when all sections are linked", () => {
    expect(crossDepartmentAuthorized(["Eng", "Sales"], true)).toBe(true);
    expect(crossDepartmentAuthorized(["Eng", "Sales"], false)).toBe(false);

    writeDepartmentCoordination({ enabled: true, mode: "all", links: [["Eng", "Sales"]] });
    expect(crossDepartmentAuthorized(["Eng", "Sales"], false)).toBe(true);
    expect(crossDepartmentAuthorized(["Eng", "Sales", "Ops"], false)).toBe(false);
  });

  it("enforces section count, bot count, authorization, and audience conflicts", () => {
    const { store } = makeFakeStore([
      fakeBot({ id: "e1", name: "Eng", section: "Eng", visibility: { people: ["e@co.com"] } }),
      fakeBot({ id: "s1", name: "Sales", section: "Sales", visibility: { people: ["s@co.com"] } }),
    ]);
    const deps: DefaultGroupsDeps = { store, roomAudienceConflict: audienceConflictFor(store) };

    expect(createCrossDepartmentGroup(deps, { sections: ["Eng", " Eng "] })).toEqual({
      error: "Pick at least two departments to coordinate",
      status: 400,
    });
    expect(createCrossDepartmentGroup(deps, { sections: ["Eng", "Sales"], botIds: ["e1"] })).toEqual({
      error: "Select at least two bots across the chosen departments",
      status: 400,
    });
    expect(createCrossDepartmentGroup(deps, { sections: ["Eng", "Sales"], isAdmin: false })).toEqual({
      error: "Inter-department coordination is not enabled for those departments.",
      status: 403,
    });
    expect(createCrossDepartmentGroup(deps, { sections: ["Eng", "Sales"], isAdmin: true })).toEqual({
      error: "Bots in one room must be visible to the same people.",
      status: 409,
    });
  });

  it("creates a named cross-department group with custom bulletin or defaults and sets audienceFloor only for uniform restricted visibility", () => {
    writeDepartmentCoordination({ enabled: true, mode: "all", links: [["Eng", "Sales"]] });
    const { store } = makeFakeStore([
      fakeBot({ id: "e1", name: "Eng", section: "Eng", visibility: "admins" }),
      fakeBot({ id: "s1", name: "Sales", section: "Sales", visibility: "admins", chiefOfStaff: true }),
      fakeBot({ id: "o1", name: "Open", section: "Sales", visibility: "everyone" }),
    ]);
    const afterChange = vi.fn();
    const deps: DefaultGroupsDeps = { store, afterChange, roomAudienceConflict: audienceConflictFor(store) };

    const uniform = createCrossDepartmentGroup(deps, {
      sections: ["Eng", "Sales"],
      botIds: ["e1", "s1"],
      isAdmin: false,
    });
    expect("group" in uniform).toBe(true);
    if ("group" in uniform) {
      expect(uniform.group.name).toBe("Eng ↔ Sales");
      expect(uniform.group.crossDepartment).toBe(true);
      expect(uniform.group.audienceFloor).toBe("admins");
      expect(uniform.group.defaultResponder).toEqual({ kind: "member", botId: "s1" });
      expect(uniform.group.bulletin).toBe("Inter-department coordination between Eng, Sales.");
      expect(afterChange).toHaveBeenCalledWith(uniform.group, true);
    }

    const mixed = createCrossDepartmentGroup(deps, {
      sections: ["Eng", "Sales"],
      botIds: ["e1", "o1"],
      name: "Launch Sync",
      bulletin: "Weekly launch coordination",
      isAdmin: false,
    });
    expect("group" in mixed).toBe(true);
    if ("group" in mixed) {
      expect(mixed.group.name).toBe("Launch Sync");
      expect(mixed.group.bulletin).toBe("Weekly launch coordination");
      expect(mixed.group.audienceFloor).toBeUndefined();
      expect(mixed.group.crossDepartment).toBe(true);
    }
  });
});

describe("syncDepartmentBotAccess", () => {
  it("grants missing normalized emails on matching restricted bots without overwriting existing levels or open bots", () => {
    const bots = [
      fakeBot({
        id: "restricted",
        name: "Restricted",
        section: "Eng",
        access: { everyone: "none", people: { "alice@co.com": "edit" } },
      }),
      fakeBot({
        id: "open",
        name: "Open",
        section: "Eng",
        access: { everyone: "chat", people: {} },
      }),
      fakeBot({ id: "other-sec", name: "SalesBot", section: "Sales" }),
      fakeBot({ id: "hidden", name: "Hidden", section: "Eng", hidden: true }),
      fakeBot({ id: "default", name: "Default", section: "Eng", defaultBot: {} }),
      fakeBot({ id: "no-access-field", name: "Unset", section: "Eng" }),
    ];

    const grants: Array<{ botId: string; everyone: string; people: Record<string, GrantedLevel> }> = [];
    syncDepartmentBotAccess(
      bots,
      "Eng",
      [
        { id: "1", name: "Alice", email: "  ALICE@CO.COM " },
        { id: "2", name: "Bob", email: "Bob@Co.com" },
        { id: "3", name: "Bob Dup", email: "bob@co.com" },
        { id: "4", name: "No Email" },
        { id: "5", name: "Invalid", email: "not-an-email" },
      ],
      "chat",
      (bot, next) => {
        grants.push({ botId: bot.id, everyone: next.everyone, people: next.people });
      },
    );

    expect(grants).toEqual([
      {
        botId: "restricted",
        everyone: "none",
        people: { "alice@co.com": "edit", "bob@co.com": "chat" },
      },
      {
        botId: "no-access-field",
        everyone: "none",
        people: { "alice@co.com": "chat", "bob@co.com": "chat" },
      },
    ]);
  });

  it("no-ops when no valid email addresses are present or when all people already have access", () => {
    const grant = vi.fn();
    const bots = [
      fakeBot({
        id: "b1",
        name: "Bot",
        section: "Eng",
        access: { everyone: "none", people: { "alice@co.com": "view" } },
      }),
    ];

    syncDepartmentBotAccess(bots, "Eng", [{ id: "1", name: "No Email" }], "chat", grant);
    syncDepartmentBotAccess(bots, "Eng", [{ id: "1", name: "Alice", email: "alice@co.com" }], "edit", grant);
    expect(grant).not.toHaveBeenCalled();
  });
});
