import { describe, expect, it, vi } from "vitest";
import type { TeamComputers } from "./team-computers.ts";
import type { BotRecord, GroupRecord, StoreChange } from "./store.ts";
import {
  changeEmptyStoreSection,
  deleteStoreSection,
  renameStoreSection,
  sectionKey,
  setStoreBotsSection,
  setStoreChiefOfStaff,
  updateStoreTeamMembers,
  type SectionStoreHost,
} from "./store-sections.ts";

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: "bot-1",
    threadId: "thread-1",
    name: "Pepper",
    title: "Assistant",
    description: "",
    soul: "",
    notifications: true,
    color: "blue",
    unread: false,
    modelSelection: { instanceId: "inst-1", model: "model-1" },
    resumeCursors: {},
    createdAt: 1000,
    ...overrides,
  };
}

function makeGroup(overrides: Partial<GroupRecord> = {}): GroupRecord {
  return {
    id: "group-1",
    threadId: "gthread-1",
    name: "Design",
    memberIds: ["bot-1"],
    defaultResponder: { kind: "mentions" },
    bulletin: "",
    unread: false,
    createdAt: 2000,
    busyBotId: null,
    ...overrides,
  };
}

function makeHost(opts: { bots?: BotRecord[]; groups?: GroupRecord[]; sections?: string[] } = {}) {
  const bots = opts.bots ?? [];
  const groups = opts.groups ?? [];
  const sections = [...(opts.sections ?? [])];
  const events: StoreChange[] = [];
  const saveBots = vi.fn();
  const saveGroups = vi.fn();
  const rememberSections = vi.fn();
  const changeSectionContext = vi.fn((name: string, nextName: string | null) => {
    const idx = sections.indexOf(name);
    if (idx !== -1) {
      if (nextName === null) sections.splice(idx, 1);
      else sections[idx] = nextName;
    }
  });

  const host: SectionStoreHost = {
    bots,
    groups,
    sections: () => [...sections],
    own: (id) => bots.find((b) => b.id === id) ?? null,
    saveBots,
    saveGroups,
    rememberSections,
    emit: (change) => { events.push(change); },
    changeSectionContext,
  };

  return { host, bots, groups, sections, events, saveBots, saveGroups, rememberSections, changeSectionContext };
}

describe("store-sections helpers", () => {
  it("normalizes section keys via sectionKey", () => {
    expect(sectionKey("  Design  ")).toBe("Design");
    expect(sectionKey("   ")).toBe("");
    expect(sectionKey(undefined)).toBe("");
    expect(sectionKey(null)).toBe("");
  });

  it("renames a populated department across bots, managedSections, department room, and computers, and rolls back on failure", () => {
    const member = makeBot({ id: "b1", section: "Design" });
    const chief = makeBot({ id: "b2", chiefOfStaff: true, managedSections: ["Design", "Ops"] });
    const room = makeGroup({ id: "g1", name: "Design", section: "Design", defaultKind: "department" });
    const { host, events, saveBots, saveGroups, changeSectionContext } = makeHost({
      bots: [member, chief],
      groups: [room],
      sections: ["Design", "Ops"],
    });
    const computers = {
      forSection: vi.fn((s: string) => (s === "Design" ? { id: "c1" } : undefined)),
      renameSection: vi.fn(() => true),
    } as unknown as TeamComputers;

    expect(renameStoreSection(host, "Missing", "Brand")).toBe("No such department");
    expect(renameStoreSection(host, "Design", "Bad\u0007Name")).toMatch(/control characters/);
    expect(renameStoreSection(host, "Design", "Ops")).toBe("A department with that name already exists");

    // Busy member blocks rename.
    member.busy = true;
    expect(renameStoreSection(host, "Design", "Brand", computers)).toMatch(/active work/);
    member.busy = false;

    // Rollback when section context persistence throws after computers.renameSection.
    changeSectionContext.mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => renameStoreSection(host, "Design", "Brand", computers)).toThrow("disk full");
    expect(computers.renameSection).toHaveBeenCalledWith("Design", "Brand");
    expect(computers.renameSection).toHaveBeenCalledWith("Brand", "Design");
    expect(member.section).toBe("Design");
    expect(saveBots).toHaveBeenCalledWith(host.bots, false);
    expect(saveGroups).toHaveBeenCalledWith(host.groups, false);

    // Succeeds cleanly on retry.
    expect(renameStoreSection(host, "Design", "Brand", computers)).toBeUndefined();
    expect(member.section).toBe("Brand");
    expect(chief.managedSections).toEqual(["Brand", "Ops"]);
    expect(room.section).toBe("Brand");
    expect(room.name).toBe("Brand");
    expect(events).toEqual([
      { type: "bot", botId: "b1" },
      { type: "bot", botId: "b2" },
      { type: "group", groupId: "g1" },
      { type: "sections" },
    ]);
  });

  it("revokes managedSections grants when changing or removing an empty department", () => {
    const chief = makeBot({ id: "c1", chiefOfStaff: true, managedSections: ["Empty", "Keep"] });
    const { host, events, saveBots, changeSectionContext } = makeHost({
      bots: [chief],
      sections: ["Empty", "Keep"],
    });

    expect(changeEmptyStoreSection(host, "Empty", "Keep")).toBe("A department with that name already exists");
    expect(changeEmptyStoreSection(host, "Empty", null)).toBeUndefined();

    expect(saveBots).toHaveBeenCalledTimes(1);
    expect(chief.managedSections).toEqual(["Keep"]);
    expect(changeSectionContext).toHaveBeenCalledWith("Empty", null);
    expect(events).toEqual([{ type: "bot", botId: "c1" }, { type: "sections" }]);
  });

  it("deletes a department, moves members to General, strips grants, and blocks Chief conflicts", () => {
    const generalChief = makeBot({ id: "g-chief", chiefOfStaff: true });
    const deptChief = makeBot({ id: "d-chief", section: "Sales", chiefOfStaff: true });
    const deptRoom = makeGroup({ id: "r1", section: "Sales" });
    const { host } = makeHost({
      bots: [generalChief, deptChief],
      groups: [deptRoom],
      sections: ["Sales"],
    });

    expect(deleteStoreSection(host, "Sales")).toMatch(/General already has a Chief of Staff/);

    // Remove General chief so deletion succeeds.
    generalChief.chiefOfStaff = false;
    expect(deleteStoreSection(host, "Sales")).toBeUndefined();
    expect(deptChief.section).toBeUndefined();
    expect(deptRoom.section).toBeUndefined();
  });

  it("moves bots in batch via setStoreBotsSection and updates team members via updateStoreTeamMembers", () => {
    const b1 = makeBot({ id: "b1" });
    const b2 = makeBot({ id: "b2", section: "Eng" });
    const hidden = makeBot({ id: "b3", hidden: true });
    const { host, rememberSections } = makeHost({
      bots: [b1, b2, hidden],
      sections: ["Eng", "Product"],
    });

    expect(setStoreBotsSection(host, ["b3"], "Eng")).toEqual({ ok: false, reason: "unavailable" });
    expect(setStoreBotsSection(host, ["b1"], "Eng")).toEqual({ ok: true, bots: [b1] });
    expect(b1.section).toBe("Eng");
    expect(rememberSections).toHaveBeenCalledWith(["Eng"]);

    // Overlapping add/remove or stale removal returns membership-changed.
    expect(updateStoreTeamMembers(host, "Eng", ["b1"], ["b1"])).toEqual({ ok: false, reason: "membership-changed" });
    expect(updateStoreTeamMembers(host, "Product", [], ["b2"])).toEqual({ ok: false, reason: "membership-changed" });

    const moved = updateStoreTeamMembers(host, "Eng", [], ["b2"]);
    expect(moved).toEqual({ ok: true, bots: [b2] });
    expect(b2.section).toBeUndefined();
  });

  it("assigns and clears Chief of Staff within one scope via setStoreChiefOfStaff", () => {
    const b1 = makeBot({ id: "b1", section: "Eng", chiefOfStaff: true, managedSections: ["Ops"] });
    const b2 = makeBot({ id: "b2", section: "Eng", hidden: true });
    const otherDept = makeBot({ id: "b3", section: "Sales", chiefOfStaff: true });
    const { host, events } = makeHost({ bots: [b1, b2, otherDept], sections: ["Eng", "Sales"] });

    expect(setStoreChiefOfStaff(host, "missing")).toBeNull();

    const changed = setStoreChiefOfStaff(host, "b2");
    expect(changed).toEqual([b1, b2]);
    expect(b1.chiefOfStaff).toBe(false);
    expect(b1.managedSections).toBeUndefined();
    expect(b2.chiefOfStaff).toBe(true);
    expect(b2.hidden).toBe(false);
    expect(otherDept.chiefOfStaff).toBe(true);
    expect(events).toEqual([{ type: "bot", botId: "b1" }, { type: "bot", botId: "b2" }]);

    // Clearing Chief for Eng only affects Eng.
    expect(setStoreChiefOfStaff(host, null, "Eng")).toEqual([b2]);
    expect(b2.chiefOfStaff).toBe(false);
    expect(otherDept.chiefOfStaff).toBe(true);
  });
});
