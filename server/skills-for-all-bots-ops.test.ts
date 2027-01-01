import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SkillLibraryEntry } from "./skill-library.ts";
import type { SkillManifestEntry } from "./skills.ts";
import type { AllBotsBot } from "./skills-for-all-bots.ts";

const {
  installLibrarySkillMock,
  readLibrarySkillFileMock,
  readSkillLibraryIndexMock,
  retireLibrarySkillMock,
  updateLibrarySkillMock,
  librarySkillFilesMock,
  ownSkillFilesMock,
  installSkillMock,
  listSkillsMock,
  readManifestMock,
  readSkillFileMock,
  removeSkillMock,
  setSharedSkillMarkMock,
  setSharedSkillsMock,
  setSkillEnabledMock,
  allBotsRootMock,
  allBotsScopeOfBotMock,
  allBotsStoreMock,
  botsInAllBotsScopeMock,
  ensureAllBotsStoreMock,
  forgetAllBotsStoreMock,
  wireSkillsForAllBotsMock,
} = vi.hoisted(() => ({
  installLibrarySkillMock: vi.fn(),
  readLibrarySkillFileMock: vi.fn(),
  readSkillLibraryIndexMock: vi.fn(),
  retireLibrarySkillMock: vi.fn(),
  updateLibrarySkillMock: vi.fn(),
  librarySkillFilesMock: vi.fn(),
  ownSkillFilesMock: vi.fn(),
  installSkillMock: vi.fn(),
  listSkillsMock: vi.fn(),
  readManifestMock: vi.fn(),
  readSkillFileMock: vi.fn(),
  removeSkillMock: vi.fn(),
  setSharedSkillMarkMock: vi.fn(),
  setSharedSkillsMock: vi.fn(),
  setSkillEnabledMock: vi.fn(),
  allBotsRootMock: vi.fn((scope: string) => `/tmp/all-bots/${scope}`),
  allBotsScopeOfBotMock: vi.fn(),
  allBotsStoreMock: vi.fn(),
  botsInAllBotsScopeMock: vi.fn(),
  ensureAllBotsStoreMock: vi.fn(),
  forgetAllBotsStoreMock: vi.fn(),
  wireSkillsForAllBotsMock: vi.fn(),
}));

vi.mock("./skill-library.ts", () => ({
  installLibrarySkill: installLibrarySkillMock,
  readLibrarySkillFile: readLibrarySkillFileMock,
  readSkillLibraryIndex: readSkillLibraryIndexMock,
  retireLibrarySkill: retireLibrarySkillMock,
  updateLibrarySkill: updateLibrarySkillMock,
}));

vi.mock("./skill-side-files.ts", () => ({
  librarySkillFiles: librarySkillFilesMock,
  ownSkillFiles: ownSkillFilesMock,
}));

vi.mock("./skills.ts", () => ({
  installSkill: installSkillMock,
  listSkills: listSkillsMock,
  readManifest: readManifestMock,
  readSkillFile: readSkillFileMock,
  removeSkill: removeSkillMock,
  setSharedSkillMark: setSharedSkillMarkMock,
  setSharedSkills: setSharedSkillsMock,
  setSkillEnabled: setSkillEnabledMock,
}));

vi.mock("./skills-for-all-bots.ts", () => ({
  allBotsRoot: allBotsRootMock,
  allBotsScopeOfBot: allBotsScopeOfBotMock,
  allBotsStore: allBotsStoreMock,
  botsInAllBotsScope: botsInAllBotsScopeMock,
  ensureAllBotsStore: ensureAllBotsStoreMock,
  entryKey: (entry: Pick<SkillLibraryEntry, "sha256" | "filesSha256">) => `${entry.sha256}:${entry.filesSha256 ?? ""}`,
  forgetAllBotsStore: forgetAllBotsStoreMock,
  sharedMarkCurrent: vi.fn(),
  wireSkillsForAllBots: wireSkillsForAllBotsMock,
}));

import {
  copyDigest,
  ownCopy,
  putOnAllBots,
  removeFromAllBots,
  restoreSwitches,
  sharedCopy,
  syncBotCopies,
  syncInScope,
  wireAllBotsSkills,
} from "./skills-for-all-bots-ops.ts";

function makeLibEntry(name: string, sha256: string, files?: Array<{ path: string; sha256: string }>): SkillLibraryEntry {
  return {
    name,
    sha256,
    source: "local",
    ...(files ? { files } : {}),
  } as unknown as SkillLibraryEntry;
}

function makeManifestEntry(overrides: Partial<SkillManifestEntry> = {}): SkillManifestEntry {
  return {
    name: "s1",
    sha256: "sha-1",
    source: "local",
    enabled: true,
    ...overrides,
  } as unknown as SkillManifestEntry;
}

describe("server/skills-for-all-bots-ops", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readManifestMock.mockReturnValue({});
    readSkillLibraryIndexMock.mockReturnValue({});
    readSkillFileMock.mockReturnValue(null);
    readLibrarySkillFileMock.mockReturnValue(null);
    ownSkillFilesMock.mockReturnValue([]);
    librarySkillFilesMock.mockReturnValue([]);
    allBotsStoreMock.mockReturnValue({ id: "store-1", entries: {} });
    botsInAllBotsScopeMock.mockReturnValue([]);
    installSkillMock.mockReturnValue({ ok: true });
    removeSkillMock.mockReturnValue({ ok: true });
    setSkillEnabledMock.mockReturnValue({ ok: true });
  });

  it("copyDigest is order-independent over side files and detects content or path changes; ownCopy/sharedCopy require verified files", () => {
    const a = copyDigest({
      skillMd: "# Skill",
      files: [
        { path: "refs/b.md", content: "B" },
        { path: "refs/a.md", content: new Uint8Array([65]) },
      ],
    });
    const b = copyDigest({
      skillMd: "# Skill",
      files: [
        { path: "refs/a.md", content: "A" },
        { path: "refs/b.md", content: "B" },
      ],
    });
    const c = copyDigest({
      skillMd: "# Skill",
      files: [
        { path: "refs/a.md", content: "A!" },
        { path: "refs/b.md", content: "B" },
      ],
    });
    expect(a).toBe(b);
    expect(a).not.toBe(c);

    readManifestMock.mockReturnValue({ alpha: makeManifestEntry({ name: "alpha", source: "git" }) });
    readSkillFileMock.mockReturnValue("# Alpha");
    ownSkillFilesMock.mockReturnValueOnce(null).mockReturnValueOnce([{ path: "x.md", content: "1" }]);
    expect(ownCopy("bot-1", "alpha")).toBeNull();
    expect(ownCopy("bot-1", "alpha")).toEqual({
      skillMd: "# Alpha",
      files: [{ path: "x.md", content: "1" }],
      source: "git",
    });

    readSkillLibraryIndexMock.mockReturnValue({ alpha: makeLibEntry("alpha", "h1") });
    readLibrarySkillFileMock.mockReturnValue("# Shared");
    librarySkillFilesMock.mockReturnValue([{ path: "r.md", content: "R" }]);
    expect(sharedCopy("mine", "alpha")).toEqual({
      skillMd: "# Shared",
      files: [{ path: "r.md", content: "R" }],
      source: "local",
    });
  });

  it("syncInScope installs missing skills, rewrites changed ones preserving switch, removes/un-adopts retired ones, and adopts identical own copies while caching differing ones", () => {
    const storeEntries = {
      "add-me": makeLibEntry("add-me", "sha-add"),
      "update-me": makeLibEntry("update-me", "sha-new"),
      "adopt-me": makeLibEntry("adopt-me", "sha-adopt"),
      "conflict-me": makeLibEntry("conflict-me", "sha-shared-diff"),
    };
    allBotsStoreMock.mockReturnValue({ id: "store-1", entries: storeEntries });
    readSkillLibraryIndexMock.mockReturnValue(storeEntries);

    readManifestMock.mockReturnValue({
      "retired-owned": makeManifestEntry({
        name: "retired-owned",
        allBots: { store: "store-1", sha256: "old:", adopted: true },
      }),
      "retired-managed": makeManifestEntry({
        name: "retired-managed",
        allBots: { store: "store-1", sha256: "old:" },
      }),
      "update-me": makeManifestEntry({
        name: "update-me",
        enabled: false,
        allBots: { store: "store-1", sha256: "sha-old:", adopted: true },
      }),
      "adopt-me": makeManifestEntry({ name: "adopt-me", sha256: "sha-adopt" }),
      "conflict-me": makeManifestEntry({ name: "conflict-me", sha256: "sha-bot-own" }),
    });

    readLibrarySkillFileMock.mockImplementation((name: string) => `# ${name}`);
    readSkillFileMock.mockImplementation((_botId: string, name: string) =>
      name === "adopt-me" ? "# adopt-me" : "# different-bot-copy",
    );

    const failed = syncInScope("bot-1", "mine");
    expect(failed).toEqual([]);
    // Adopted retired skill keeps its copy as bot's own (mark cleared, not removed)
    expect(setSharedSkillMarkMock).toHaveBeenCalledWith("bot-1", "retired-owned", undefined);
    expect(removeSkillMock).toHaveBeenCalledWith("bot-1", "retired-managed");
    // Updated skill preserves enabled: false (does not re-enable) and adopted mark
    expect(removeSkillMock).toHaveBeenCalledWith("bot-1", "update-me");
    expect(setSkillEnabledMock).not.toHaveBeenCalledWith("bot-1", "update-me", true);
    expect(setSharedSkillMarkMock).toHaveBeenCalledWith("bot-1", "update-me", {
      store: "store-1",
      sha256: "sha-new:",
      adopted: true,
    });
    // Missing skill installed and enabled
    expect(installSkillMock).toHaveBeenCalledWith("bot-1", "local", [{ path: "SKILL.md", content: "# add-me" }]);
    expect(setSkillEnabledMock).toHaveBeenCalledWith("bot-1", "add-me", true);
    // Identical own copy adopted without reinstalling
    expect(setSharedSkillMarkMock).toHaveBeenCalledWith("bot-1", "adopt-me", {
      store: "store-1",
      sha256: "sha-adopt:",
      adopted: true,
    });
    // Differing own copy kept untouched and cached on second sync (no repeat readSkillFile for conflict-me)
    readSkillFileMock.mockClear();
    syncInScope("bot-1", "mine");
    expect(readSkillFileMock).not.toHaveBeenCalledWith("bot-1", "conflict-me");
  });

  it("putOnAllBots updates in place when file-less, rolls back on replacement install failure, and reports kept/failed bots", () => {
    const existingEntry = makeLibEntry("deploy", "sha-v1");
    readSkillLibraryIndexMock.mockReturnValue({ deploy: existingEntry });
    readLibrarySkillFileMock.mockReturnValue("# v1");
    updateLibrarySkillMock.mockReturnValue({ stale: true });

    expect(putOnAllBots("mine", "deploy", { skillMd: "# v2", files: [], source: "local" })).toEqual({
      error: '"deploy" changed while it was being updated; try again',
    });
    expect(forgetAllBotsStoreMock).toHaveBeenCalledWith("mine");

    // Replacement with side files retires old copy and rolls back if installLibrarySkill fails
    retireLibrarySkillMock.mockReturnValue({ retired: true });
    installLibrarySkillMock
      .mockReturnValueOnce({ error: "quota exceeded" })
      .mockReturnValueOnce({ ok: true });

    const failedReplace = putOnAllBots("mine", "deploy", {
      skillMd: "# v2",
      files: [{ path: "refs/guide.md", content: "hi" }],
      source: "local",
    });
    expect(failedReplace).toEqual({ error: "quota exceeded" });
    expect(retireLibrarySkillMock).toHaveBeenCalledWith("deploy", "sha-v1", "/tmp/all-bots/mine");
    expect(installLibrarySkillMock).toHaveBeenCalledTimes(2);
    expect(installLibrarySkillMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "deploy", instructions: "# v1", reviewState: "approved", root: "/tmp/all-bots/mine" }),
    );

    // Tampered on-disk shared copy refuses update before mutating
    readLibrarySkillFileMock.mockReturnValueOnce(null);
    expect(putOnAllBots("mine", "deploy", { skillMd: "# v2", files: [], source: "local" })).toEqual({
      error: 'the copy of "deploy" on all your bots changed outside OpenMausBot; remove it and add it again',
    });
  });

  it("removeFromAllBots captures switches, retires library entry, fans out, and restoreSwitches reports failed bots", () => {
    const entry = makeLibEntry("notes", "sha-notes");
    readSkillLibraryIndexMock.mockReturnValueOnce({}).mockReturnValue({ notes: entry });
    expect(removeFromAllBots("mine", "notes")).toEqual({
      error: 'no skill named "notes" is on all your bots',
    });

    readLibrarySkillFileMock.mockReturnValue("# Notes");
    allBotsStoreMock
      .mockReturnValueOnce({ id: "store-1", entries: { notes: entry } })
      .mockReturnValue({ id: "store-1", entries: {} });
    botsInAllBotsScopeMock.mockReturnValue([{ id: "bot-a" }, { id: "bot-b" }] as AllBotsBot[]);
    readManifestMock.mockImplementation((botId: string) =>
      botId === "bot-a"
        ? { notes: makeManifestEntry({ name: "notes", enabled: false, allBots: { store: "store-1", sha256: "sha-notes:" } }) }
        : { notes: makeManifestEntry({ name: "notes", enabled: true }) },
    );
    retireLibrarySkillMock.mockReturnValue({ retired: true });

    const res = removeFromAllBots("mine", "notes");
    expect("error" in res).toBe(false);
    if (!("error" in res)) {
      expect(res.switches).toEqual([{ botId: "bot-a", enabled: false }]);
      expect(res.removed).toEqual({ skillMd: "# Notes", files: [], source: "local" });
      expect(res.failed).toEqual([]);
      expect(res.kept).toEqual([]);
    }

    // restoreSwitches fails when bot lacks allBots mark or setSkillEnabled returns error
    listSkillsMock
      .mockReturnValueOnce([{ name: "notes", allBots: { store: "store-1", sha256: "x" } }])
      .mockReturnValueOnce([{ name: "notes" }])
      .mockReturnValueOnce([{ name: "notes", allBots: { store: "store-1", sha256: "x" } }]);
    setSkillEnabledMock
      .mockReturnValueOnce({ ok: true })
      .mockReturnValueOnce({ error: "write failed" });

    expect(
      restoreSwitches("notes", [
        { botId: "bot-ok", enabled: false },
        { botId: "bot-unmarked", enabled: true },
        { botId: "bot-err", enabled: true },
      ]),
    ).toEqual(["bot-unmarked", "bot-err"]);
  });

  it("wireAllBotsSkills wires shared skills hooks and syncBotCopies returns empty when bot has no scope", () => {
    allBotsScopeOfBotMock.mockReturnValue(null);
    expect(syncBotCopies({ id: "bot-standin" } as AllBotsBot)).toEqual([]);

    const botLookup = vi.fn(() => ({ id: "bot-1" } as AllBotsBot));
    wireAllBotsSkills({ team: false, bot: botLookup, bots: () => [] });
    expect(wireSkillsForAllBotsMock).toHaveBeenCalledTimes(1);
    const hook = setSharedSkillsMock.mock.calls[0]?.[0] as { list: (id: string) => void } | null;
    expect(hook).not.toBeNull();
    hook?.list("bot-1");
    expect(botLookup).toHaveBeenCalledWith("bot-1");

    wireAllBotsSkills(null);
    expect(setSharedSkillsMock).toHaveBeenLastCalledWith(null);
  });
});
