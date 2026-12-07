import { describe, expect, it, vi } from "vitest";
import type { PackageDocument } from "../shared/package-format.ts";
import type { OrgInstall, OrgLibraryDeps, OrgLibraryEntry } from "./org-library.ts";
import { applyUpdates, handleWithdrawn, type ReleaseContext } from "./org-library-releases.ts";
import {
  agentReleaseValues,
  pair,
  partHash,
  playbookValues,
  roomReleaseValues,
  routineReleaseValues,
  scheduleValue,
} from "./package-parts.ts";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const PKG_ID = "22222222-2222-4222-8222-222222222222";
const INSTALL_ID = "a".repeat(32);
const OTHER_INSTALL_ID = "b".repeat(32);
const SHA_V1 = "1".repeat(64);
const SHA_V2 = "2".repeat(64);

function makePlaybook(key: string, instructions: string) {
  return {
    key,
    name: `Playbook ${key}`,
    summary: "Summary",
    triggers: ["when asked"],
    instructions,
  };
}

function makeDoc(overrides: {
  release?: string;
  agentName?: string;
  agentTitle?: string;
  agentDescription?: string;
  agentSoul?: string;
  approval?: string;
  connections?: string[];
  playbookInstructions?: string;
  skills?: string[];
  skillBody?: string;
  roomName?: string;
  bulletin?: string;
  routineName?: string;
  routinePrompt?: string;
  routineEveryMinutes?: number;
  routineTimeoutMinutes?: number;
  brief?: string;
} = {}): PackageDocument {
  const skillNames = overrides.skills ?? ["triage"];
  const playbook = makePlaybook("pb1", overrides.playbookInstructions ?? "v1 playbook");
  return {
    format: "openmaus.package",
    version: 2,
    package: {
      id: "team-alpha",
      name: "Team Alpha",
      tagline: "Tagline",
      release: overrides.release ?? "1.0.0",
      team: {
        name: "Team Alpha",
        brief: overrides.brief ?? "v1 brief",
        leader: "lead",
      },
      playbooks: [playbook],
      skills: {
        entries: skillNames.map((name) => ({
          name,
          description: `${name} desc`,
          instructions: `---\nname: ${name}\ndescription: ${name} desc\n---\n${overrides.skillBody ?? `${name} body v1`}`,
        })),
      },
      agents: [
        {
          key: "lead",
          name: overrides.agentName ?? "Lead",
          title: overrides.agentTitle ?? "Lead Title",
          description: overrides.agentDescription ?? "Lead Desc",
          soul: overrides.agentSoul ?? "Lead Soul",
          appearance: { color: "amber" },
          playbooks: ["pb1"],
          skills: skillNames,
          connections: overrides.connections ?? [],
          ...(overrides.approval ? { approval: overrides.approval as never } : {}),
        },
      ],
      rooms: [
        {
          key: "main",
          name: overrides.roomName ?? "Main Room",
          bulletin: overrides.bulletin ?? "v1 bulletin",
          members: ["lead"],
          defaultResponder: { kind: "agent", agent: "lead" },
        },
      ],
      routines: [
        {
          key: "daily",
          name: overrides.routineName ?? "Daily Check",
          prompt: overrides.routinePrompt ?? "Run daily check",
          agent: "lead",
          runOn: "maus",
          schedule: { type: "interval", everyMinutes: overrides.routineEveryMinutes ?? 60 },
          durationMinutes: 15,
          ...(overrides.routineTimeoutMinutes !== undefined ? { timeoutMinutes: overrides.routineTimeoutMinutes } : {}),
        },
      ],
    } as unknown as PackageDocument["package"],
  };
}

function makeEntry(overrides: Partial<OrgLibraryEntry> = {}): OrgLibraryEntry {
  return {
    packageId: PKG_ID,
    ref: "acme/team-alpha",
    name: "Team Alpha",
    tagline: "Tagline",
    kind: "team",
    publisher: { organizationId: ORG_ID, name: "Acme", self: false },
    mode: "available",
    offAction: "keep",
    release: {
      version: "2.0.0",
      sha256: SHA_V2,
      sizeBytes: 1024,
      formatVersion: 2,
      publishedAt: 100,
      notes: "",
    },
    withdrawnReleases: [],
    contents: { bots: 1, skills: 1, presets: 0, rooms: 1, routines: 1, connections: 0, botNames: ["Lead"] },
    scanFindings: 0,
    ...overrides,
  };
}

function createHarness(v1Doc: PackageDocument) {
  const v1Pkg = v1Doc.package;
  const playbookMap = new Map((v1Pkg.playbooks ?? []).map((p) => [p.key, p]));
  const v1Agent = v1Pkg.agents[0]!;
  const v1AgentValues = agentReleaseValues(v1Agent, playbookMap);
  const v1Room = v1Pkg.rooms![0]!;
  const v1RoomValues = roomReleaseValues(v1Room);
  const v1Routine = v1Pkg.routines![0]!;
  const v1RoutineValues = routineReleaseValues(v1Routine);

  const botRecord: any = {
    id: "bot-1",
    name: v1Agent.name,
    title: v1Agent.title,
    description: v1Agent.description,
    soul: v1Agent.soul,
    approval: "strict",
    connections: { existing: { type: "http", url: "https://existing.invalid" } },
    playbooks: (v1Pkg.playbooks ?? []).map((p) => ({ ...p })),
    packageBase: Object.fromEntries(
      (["name", "title", "description", "soul", "playbooks", "skills"] as const).map((k) => [
        k,
        pair(v1AgentValues[k], v1AgentValues[k]),
      ]),
    ),
    installedPackage: {
      source: "org",
      installId: INSTALL_ID,
      ref: "acme/team-alpha",
      release: v1Pkg.release,
      sha256: SHA_V1,
    },
  };
  const extraBot: any = { id: "bot-other", name: "TakenName" };

  const groupRecord: any = {
    id: "room-1",
    name: v1Room.name,
    bulletin: v1Room.bulletin,
    installedPackage: {
      installId: INSTALL_ID,
      parts: {
        name: pair(v1RoomValues.name, v1RoomValues.name),
        bulletin: pair(v1RoomValues.bulletin, v1RoomValues.bulletin),
      },
    },
  };

  const routineRecord: any = {
    id: "routine-1",
    name: v1Routine.name,
    prompt: v1Routine.prompt,
    runOn: v1Routine.runOn,
    schedule: v1Routine.schedule,
    durationMinutes: v1Routine.durationMinutes,
    enabled: false,
  };
  let routineStamp: any = {
    installId: INSTALL_ID,
    parts: {
      name: pair(v1RoutineValues.name, v1RoutineValues.name),
      prompt: pair(v1RoutineValues.prompt, v1RoutineValues.prompt),
      schedule: pair(v1RoutineValues.schedule, scheduleValue(routineRecord)),
    },
  };

  const skillTexts = new Map<string, string>();
  const skillEnabled = new Map<string, boolean>();
  const skillSources = new Map<string, string>();
  const skillStamps = new Map<string, any>();
  for (const entry of v1Pkg.skills?.entries ?? []) {
    skillTexts.set(entry.name, entry.instructions);
    skillEnabled.set(entry.name, true);
    skillSources.set(entry.name, `org:acme/team-alpha@${v1Pkg.release}`);
    skillStamps.set(entry.name, {
      installId: INSTALL_ID,
      key: entry.name,
      release: v1Pkg.release,
      ...pair(entry.instructions, entry.instructions),
    });
  }

  let briefText = v1Pkg.team?.brief ?? "";
  const install: OrgInstall = {
    packageId: PKG_ID,
    ref: "acme/team-alpha",
    publisher: { organizationId: ORG_ID, slug: "acme", name: "Acme" },
    release: v1Pkg.release,
    sha256: SHA_V1,
    status: "installed",
    kind: "team",
    name: "Team Alpha",
    section: "sec-1",
    team: {
      parts: {
        brief: pair(briefText, briefText),
      },
    },
    bots: { lead: "bot-1" },
    rooms: { main: "room-1" },
    routines: { daily: "routine-1" },
    connections: {},
    presets: {},
    removedLocally: [],
    addedAt: 10,
    updatedAt: 10,
  };

  const patchBotCalls: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const patchProfileCalls: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const routineUpdateCalls: Array<{ id: string; patch: Record<string, unknown> }> = [];

  const deps: OrgLibraryDeps = {
    dataDir: "/tmp/unused",
    store: {
      bots: [botRecord, extraBot],
      bot: (id: string) => (id === botRecord.id ? botRecord : id === extraBot.id ? extraBot : undefined),
      group: (id: string) => (id === groupRecord.id ? groupRecord : undefined),
      patchBotProfile: (id: string, patch: Record<string, unknown>) => {
        patchProfileCalls.push({ id, patch });
        if (id === botRecord.id) Object.assign(botRecord, patch);
        return botRecord;
      },
      patchBot: (id: string, patch: Record<string, unknown>) => {
        patchBotCalls.push({ id, patch });
        if (id === botRecord.id) Object.assign(botRecord, patch);
      },
      patchGroup: (id: string, patch: Record<string, unknown>) => {
        if (id === groupRecord.id) Object.assign(groupRecord, patch);
      },
    } as any,
    routines: {
      packageStamps: () => (routineStamp ? [{ routineId: routineRecord.id, botId: botRecord.id, enabled: routineRecord.enabled, stamp: routineStamp }] : []),
      listRoutines: () => [routineRecord],
      update: (id: string, patch: Record<string, unknown>) => {
        routineUpdateCalls.push({ id, patch });
        if (id !== routineRecord.id) return null;
        Object.assign(routineRecord, patch);
        return routineRecord;
      },
      remove: () => false,
      stampInstalledPackage: (_id: string, nextStamp: any) => {
        routineStamp = nextStamp;
        return true;
      },
    },
    skills: {
      list: () =>
        [...skillTexts.keys()].map((name) => ({
          name,
          description: "",
          enabled: skillEnabled.get(name) ?? true,
          source: skillSources.get(name) ?? "org:acme/team-alpha@1.0.0",
        })) as any,
      stamps: () =>
        [...skillStamps.entries()].map(([name, stamp]) => ({
          name,
          enabled: skillEnabled.get(name) ?? true,
          stamp,
        })),
      setEnabled: (_botId: string, name: string, enabled: boolean) => {
        skillEnabled.set(name, enabled);
        return { name, enabled } as any;
      },
      installOrg: (_botId: string, source: string, skillMd: string, stamp: any) => {
        skillTexts.set(stamp.key, skillMd);
        skillSources.set(stamp.key, source);
        skillStamps.set(stamp.key, stamp);
        skillEnabled.set(stamp.key, true);
        return { name: stamp.key, enabled: true } as any;
      },
      read: (_botId: string, name: string) => skillTexts.get(name) ?? null,
      remove: (_botId: string, name: string) => {
        skillTexts.delete(name);
        skillStamps.delete(name);
        return { removed: true };
      },
    },
    sections: {
      read: () => briefText,
      write: (_section: string, text: string) => {
        briefText = text;
      },
    },
  };

  return {
    install,
    botRecord,
    groupRecord,
    routineRecord,
    skillTexts,
    skillEnabled,
    skillStamps,
    getBrief: () => briefText,
    setBrief: (next: string) => {
      briefText = next;
    },
    patchBotCalls,
    patchProfileCalls,
    routineUpdateCalls,
    deps,
  };
}

describe("org-library-releases", () => {
  it("scopes handleWithdrawn strictly to currentInstallId and switches off only that install", () => {
    const h = createHarness(makeDoc());
    h.routineRecord.enabled = true;
    const otherInstall: OrgInstall = {
      ...structuredClone(h.install),
      status: "installed",
      bots: {},
      rooms: {},
      routines: {},
    };
    const otherSkillEnabled = vi.fn();
    const origSetEnabled = h.deps.skills.setEnabled;
    h.deps.skills.setEnabled = (botId, name, enabled) => {
      if (botId !== "bot-1") otherSkillEnabled();
      return origSetEnabled(botId, name, enabled);
    };

    const context: ReleaseContext = {
      installs: {
        [OTHER_INSTALL_ID]: otherInstall,
        [INSTALL_ID]: h.install,
      },
      entries: [makeEntry({ withdrawnReleases: [{ version: "1.0.0", sha256: SHA_V1 }] })],
      currentInstallId: () => INSTALL_ID,
      releaseDocument: () => null,
      installedDocument: () => null,
      deps: h.deps,
      now: () => 999,
    };

    expect(handleWithdrawn(context)).toBe(true);
    expect(h.install.status).toBe("withdrawn");
    expect(h.install.updatedAt).toBe(999);
    expect(h.skillEnabled.get("triage")).toBe(false);
    expect(h.routineRecord.enabled).toBe(false);

    // Another organization's install of the same packageId/sha256 is untouched.
    expect(otherInstall.status).toBe("installed");
    expect(otherInstall.updatedAt).toBe(10);
    expect(otherSkillEnabled).not.toHaveBeenCalled();

    // Re-running is idempotent.
    expect(handleWithdrawn(context)).toBe(false);

    // Removed installs record withdrawnHandled without flipping status to withdrawn.
    const removedInstall: OrgInstall = { ...structuredClone(h.install), status: "removed" };
    delete removedInstall.withdrawnHandled;
    const removedCtx: ReleaseContext = { ...context, installs: { [INSTALL_ID]: removedInstall }, now: () => 1234 };
    expect(handleWithdrawn(removedCtx)).toBe(true);
    expect(removedInstall.status).toBe("removed");
    expect(removedInstall.withdrawnHandled).toBe(SHA_V1);
    expect(handleWithdrawn(removedCtx)).toBe(false);
  });

  it("updates publisher-changed unmodified parts via r/w stamps while preserving user-edited parts", () => {
    const v1 = makeDoc({ skills: ["triage", "removed-by-user"] });
    const h = createHarness(v1);

    // User edited bot title, room bulletin, routine prompt, and brief; removed "removed-by-user" skill.
    h.botRecord.title = "My Custom Title";
    h.groupRecord.bulletin = "My Custom Bulletin";
    h.routineRecord.prompt = "My Custom Prompt";
    h.setBrief("My Custom Brief");
    h.skillTexts.delete("removed-by-user");
    h.skillStamps.delete("removed-by-user");
    h.skillEnabled.set("triage", false); // user disabled triage skill; update must keep it disabled.

    const v2 = makeDoc({
      release: "2.0.0",
      agentName: "Lead V2",
      agentTitle: "Lead Title V2",
      agentDescription: "Lead Desc V2",
      playbookInstructions: "v2 playbook",
      skills: ["triage", "removed-by-user", "brand-new"],
      skillBody: "triage body v2",
      roomName: "Main Room V2",
      bulletin: "v2 bulletin",
      routineName: "Daily Check V2",
      routinePrompt: "Run daily check v2",
      routineEveryMinutes: 120,
      routineTimeoutMinutes: 500, // clamped to 240
      brief: "v2 brief",
    });

    const context: ReleaseContext = {
      installs: { [INSTALL_ID]: h.install },
      entries: [makeEntry()],
      currentInstallId: () => INSTALL_ID,
      releaseDocument: () => v2,
      installedDocument: () => v1,
      deps: h.deps,
      now: () => 2000,
    };

    expect(applyUpdates(context)).toEqual([INSTALL_ID]);
    expect(h.install.release).toBe("2.0.0");
    expect(h.install.sha256).toBe(SHA_V2);
    expect(h.install.updatedAt).toBe(2000);

    // Unedited parts updated and stamped.
    expect(h.botRecord.name).toBe("Lead V2");
    expect(h.botRecord.description).toBe("Lead Desc V2");
    expect(h.botRecord.playbooks[0].instructions).toBe("v2 playbook");
    expect(h.botRecord.packageBase.description).toEqual(pair("Lead Desc V2", "Lead Desc V2"));
    expect(h.botRecord.packageBase.playbooks).toEqual(
      pair(playbookValues(v2.package.playbooks!), playbookValues(v2.package.playbooks!)),
    );

    // User-edited parts preserved with original stamps.
    expect(h.botRecord.title).toBe("My Custom Title");
    expect(h.botRecord.packageBase.title).toEqual(pair("Lead Title", "Lead Title"));
    expect(h.groupRecord.name).toBe("Main Room V2");
    expect(h.groupRecord.bulletin).toBe("My Custom Bulletin");
    expect(h.routineRecord.name).toBe("Daily Check V2");
    expect(h.routineRecord.prompt).toBe("My Custom Prompt");
    expect(h.routineRecord.schedule).toEqual({ type: "interval", everyMinutes: 120 });
    expect(h.routineRecord.timeoutMinutes).toBe(240);
    expect(h.getBrief()).toBe("My Custom Brief");

    // Skills: updated "triage" keeps disabled state, "brand-new" added, "removed-by-user" NOT re-added.
    expect(h.skillTexts.get("triage")).toContain("triage body v2");
    expect(h.skillEnabled.get("triage")).toBe(false);
    expect(h.skillTexts.has("brand-new")).toBe(true);
    expect(h.skillTexts.has("removed-by-user")).toBe(false);
  });

  it("enforces security invariants and skips taken bot names or partial update failures", () => {
    const v1 = makeDoc();
    const h = createHarness(v1);

    const v2 = makeDoc({
      release: "2.0.0",
      agentName: "TakenName", // collides with bot-other -> must be skipped
      approval: "never", // must never be applied
      connections: ["new-mcp"], // must never be added
      routineName: "Daily Check V2",
    });
    // Simulate publisher attempting to set routine enabled: true in release payload.
    (v2.package.routines![0] as unknown as Record<string, unknown>).enabled = true;

    const context: ReleaseContext = {
      installs: { [INSTALL_ID]: h.install },
      entries: [makeEntry()],
      currentInstallId: () => INSTALL_ID,
      releaseDocument: () => v2,
      installedDocument: () => v1,
      deps: h.deps,
      now: () => 3000,
    };

    expect(applyUpdates(context)).toEqual([INSTALL_ID]);

    // Name collision skipped.
    expect(h.botRecord.name).toBe("Lead");
    // Approval never lowered/raised or touched.
    expect(h.botRecord.approval).toBe("strict");
    expect(h.patchBotCalls.every((c) => !("approval" in c.patch) && !("connections" in c.patch))).toBe(true);
    expect(h.patchProfileCalls.every((c) => !("approval" in c.patch))).toBe(true);
    expect(Object.keys(h.botRecord.connections)).toEqual(["existing"]);
    // Routine remains disabled; update never passes `enabled: true`.
    expect(h.routineRecord.enabled).toBe(false);
    expect(h.routineUpdateCalls.every((c) => !("enabled" in c.patch))).toBe(true);
    expect(partHash(h.routineRecord.name)).toBe(partHash("Daily Check V2"));
  });

  it("keeps install release unchanged when a step throws mid-update", () => {
    const v1 = makeDoc();
    const h = createHarness(v1);
    const v2 = makeDoc({ release: "2.0.0", brief: "v2 brief" });
    h.deps.sections = {
      read: () => "v1 brief",
      write: () => {
        throw new Error("disk full");
      },
    };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const updated = applyUpdates({
        installs: { [INSTALL_ID]: h.install },
        entries: [makeEntry()],
        currentInstallId: () => INSTALL_ID,
        releaseDocument: () => v2,
        installedDocument: () => v1,
        deps: h.deps,
        now: () => 4000,
      });
      expect(updated).toEqual([]);
      expect(h.install.release).toBe("1.0.0");
      expect(h.install.sha256).toBe(SHA_V1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
