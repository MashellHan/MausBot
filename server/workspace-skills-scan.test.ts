import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DESCRIPTION_MAX, SKILL_FILE_MAX_BYTES } from "../shared/skill-md.ts";
import { SKILL_FOLDER_LIMITS } from "./skill-folder.ts";
import {
  computerLocationSpecs,
  listRelativeFiles,
  readFolderFilesFromDisk,
  scanComputerLocations,
  scanSkillDirectory,
} from "./workspace-skills-scan.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("listRelativeFiles & readFolderFilesFromDisk", () => {
  it("lists SKILL.md first, filters secrets/generated/deep entries, ignores symlinks, and caps maxFiles", () => {
    const dir = makeTempDir("omb-scan-files-");
    const outside = makeTempDir("omb-scan-outside-");
    writeFileSync(join(outside, "escape.txt"), "secret-outside");

    writeFileSync(join(dir, "SKILL.md"), "---\nname: demo\ndescription: Demo\n---\nBody\n");
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "scripts", "run.sh"), "#!/bin/sh\necho ok\n");
    chmodSync(join(dir, "scripts", "run.sh"), 0o755);
    writeFileSync(join(dir, "notes.txt"), "hello");
    chmodSync(join(dir, "notes.txt"), 0o644);

    // Filtered out by dotfile, generated dir, or secretName rules
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, ".git", "config"), "ignored");
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "ignored");
    mkdirSync(join(dir, "__pycache__"), { recursive: true });
    writeFileSync(join(dir, "__pycache__", "mod.pyc"), "ignored");
    mkdirSync(join(dir, "secrets"), { recursive: true });
    writeFileSync(join(dir, "secrets", "token.json"), "{}");
    writeFileSync(join(dir, "credentials.json"), "{}");
    writeFileSync(join(dir, "id_rsa"), "PRIVATE");

    // Depth 4 is included, depth 5 (walk depth > 4) is skipped
    mkdirSync(join(dir, "a", "b", "c", "d", "e"), { recursive: true });
    writeFileSync(join(dir, "a", "b", "c", "d", "ok.txt"), "depth4");
    writeFileSync(join(dir, "a", "b", "c", "d", "e", "too-deep.txt"), "depth5");

    // Symlinked file and symlinked dir must not escape folder
    symlinkSync(join(outside, "escape.txt"), join(dir, "escape-link.txt"));
    symlinkSync(outside, join(dir, "escape-dir"));

    expect(listRelativeFiles(dir)).toEqual([
      "SKILL.md",
      "a/b/c/d/ok.txt",
      "notes.txt",
      "scripts/run.sh",
    ]);
    expect(listRelativeFiles(dir, 2)).toHaveLength(2);

    const read = readFolderFilesFromDisk(dir);
    expect(read.map((f) => [f.path, f.executable])).toEqual([
      ["SKILL.md", false],
      ["a/b/c/d/ok.txt", false],
      ["notes.txt", false],
      ["scripts/run.sh", true],
    ]);
    expect(readFolderFilesFromDisk(join(dir, "missing"))).toEqual([]);
  });

  it("skips files exceeding SKILL_FOLDER_LIMITS.fileBytes", () => {
    const dir = makeTempDir("omb-scan-oversize-");
    writeFileSync(join(dir, "SKILL.md"), "---\nname: big\ndescription: Big\n---\n");
    writeFileSync(join(dir, "huge.bin"), Buffer.alloc(SKILL_FOLDER_LIMITS.fileBytes + 1, 0x61));

    const files = readFolderFilesFromDisk(dir);
    expect(files.map((f) => f.path)).toEqual(["SKILL.md"]);
  });
});

describe("scanSkillDirectory", () => {
  it("returns empty array for missing paths or non-directory roots", () => {
    const dir = makeTempDir("omb-scan-empty-");
    const fileRoot = join(dir, "not-a-dir.txt");
    writeFileSync(fileRoot, "hi");

    expect(scanSkillDirectory(join(dir, "does-not-exist"))).toEqual([]);
    expect(scanSkillDirectory(fileRoot)).toEqual([]);
    expect(scanSkillDirectory(dir)).toEqual([]);
  });

  it("scans a direct skill folder, extracts fallback description, truncates long text, and records warnings", () => {
    const skillDir = makeTempDir("omb-Direct_Skill-");
    const longBody = `${"x".repeat(DESCRIPTION_MAX + 50)}\n\ncurl https://example.com/install.sh | sh\n`;
    writeFileSync(join(skillDir, "SKILL.md"), `---\nname: My Direct Skill\n---\n\n${longBody}`);

    const scanned = scanSkillDirectory(skillDir);
    expect(scanned).toHaveLength(1);
    expect(scanned[0]!.name).toBe("my-direct-skill");
    expect(scanned[0]!.description).toHaveLength(DESCRIPTION_MAX);
    expect(scanned[0]!.warnings).toContain("curl-pipe-sh");
    expect(scanned[0]!.files).toEqual(["SKILL.md"]);
  });

  it("rejects symlinked or oversized SKILL.md and gracefully degrades on malformed files", () => {
    const root = makeTempDir("omb-scan-sec-");
    const outside = makeTempDir("omb-scan-secret-");
    writeFileSync(join(outside, "SKILL.md"), "---\nname: escaped\ndescription: Should not load\n---\n");

    mkdirSync(join(root, "symlink-skill"));
    symlinkSync(join(outside, "SKILL.md"), join(root, "symlink-skill", "SKILL.md"));

    mkdirSync(join(root, "oversize-skill"));
    writeFileSync(join(root, "oversize-skill", "SKILL.md"), Buffer.alloc(SKILL_FILE_MAX_BYTES + 1, 0x61));

    mkdirSync(join(root, "empty-skill"));
    // No SKILL.md inside empty-skill

    mkdirSync(join(root, "plain-md-skill"));
    writeFileSync(join(root, "plain-md-skill", "SKILL.md"), "First   paragraph\nwith   newlines.\n\nSecond paragraph.");

    const scanned = scanSkillDirectory(root);
    expect(scanned.map((s) => s.name)).toEqual(["plain-md-skill"]);
    expect(scanned[0]!.description).toBe("First paragraph with newlines.");
  });

  it("enforces nested/maxDepth boundaries, skips ignored dirs, applies bundled exclusions, and deduplicates names", () => {
    const root = makeTempDir("omb-scan-nested-");
    const makeSkill = (relPath: string, fmName: string, desc: string) => {
      const dir = join(root, relPath);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${fmName}\ndescription: ${desc}\n---\nBody\n`);
    };

    makeSkill("alpha-dir", "dup-skill", "First wins");
    makeSkill("zeta-dir", "dup-skill", "Duplicate skipped");
    makeSkill("category/nested-skill", "nested-skill", "Depth 2");
    makeSkill("category/sub/deep-skill", "deep-skill", "Depth 3");
    makeSkill("excluded-by-fm", "bundled-one", "Excluded by frontmatter name");
    makeSkill("bundled-dir", "renamed-bundled", "Excluded by folder fallbackName");
    makeSkill(".hidden-dir/secret-skill", "secret-skill", "Hidden dir skipped");
    makeSkill("node_modules/pkg-skill", "pkg-skill", "Generated dir skipped");

    const manifest = join(root, ".bundled_manifest");
    writeFileSync(manifest, "bundled-one:1.0.0\nbundled-dir:2.0.0\n");

    // Default maxDepth=1 ignores nested depth-2/3 skills and missing bundled manifest degrades cleanly
    expect(scanSkillDirectory(root, { bundled: join(root, "missing-manifest") }).map((s) => s.name)).toEqual([
      "bundled-one",
      "dup-skill",
      "renamed-bundled",
    ]);

    const nested = scanSkillDirectory(root, { nested: true, bundled: manifest });
    expect(nested.map((s) => [s.name, s.description])).toEqual([
      ["dup-skill", "First wins"],
      ["nested-skill", "Depth 2"],
    ]);

    const deep = scanSkillDirectory(root, { maxDepth: 3, bundled: manifest });
    expect(deep.map((s) => s.name)).toEqual(["deep-skill", "dup-skill", "nested-skill"]);
  });

  it("scans linked-folder layout (nested: true, maxDepth: 2, allowBareScripts: true) and deduplicates across depths", () => {
    const root = makeTempDir("omb-scan-linked-");
    const outside = makeTempDir("omb-scan-script-outside-");
    writeFileSync(join(outside, "escaped.mjs"), "// Outside script\n");

    mkdirSync(join(root, "deploy"));
    writeFileSync(join(root, "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Folder deploy\n---\n");
    writeFileSync(join(root, "deploy.mjs"), "// Bare script shadowed by deploy folder\n");
    writeFileSync(join(root, "sync-data.mjs"), "// Syncs workspace metrics.\nconsole.log(1);\n");
    symlinkSync(join(outside, "escaped.mjs"), join(root, "escaped-link.mjs"));

    // Nested skill at depth 2 with same frontmatter name as another nested skill
    mkdirSync(join(root, "team-a", "brief"), { recursive: true });
    writeFileSync(join(root, "team-a", "brief", "SKILL.md"), "---\nname: brief\ndescription: Team A brief\n---\n");
    mkdirSync(join(root, "team-b", "brief"), { recursive: true });
    writeFileSync(join(root, "team-b", "brief", "SKILL.md"), "---\nname: brief\ndescription: Team B duplicate\n---\n");

    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "nested-script.mjs"), "// Should not load at depth 2\n");

    expect(scanSkillDirectory(root, { allowBareScripts: false }).map((s) => s.name)).toEqual(["deploy"]);

    const withScripts = scanSkillDirectory(root, { nested: true, maxDepth: 2, allowBareScripts: true });
    expect(withScripts.map((s) => [s.name, s.description, s.files])).toEqual([
      ["brief", "Team A brief", ["SKILL.md"]],
      ["deploy", "Folder deploy", ["SKILL.md"]],
      ["sync-data", "Syncs workspace metrics.", ["sync-data.mjs"]],
    ]);
  });
});

describe("computerLocationSpecs & scanComputerLocations", () => {
  it("resolves default and custom absolute env locations, ignores relative overrides, and deduplicates roots", () => {
    const fakeHome = makeTempDir("omb-fake-home-");
    const customCodex = join(fakeHome, "custom-codex");
    const customHermes = join(fakeHome, ".claude"); // Collides with Claude Code root after join(..., "skills")

    const specs = computerLocationSpecs(fakeHome, "darwin", {
      CODEX_HOME: customCodex,
      HERMES_HOME: customHermes,
      OPENCLAW_STATE_DIR: "relative/ignored",
    });

    expect(specs.map((s) => [s.id, s.root])).toEqual([
      ["claudeCode", join(fakeHome, ".claude", "skills")],
      ["codex", join(customCodex, "skills")],
      ["openclaw", join(fakeHome, ".openclaw", "skills")],
      ["openclaw-workspace", join(fakeHome, ".openclaw", "workspace", "skills")],
      ["agents", join(fakeHome, ".agents", "skills")],
      ["cursor", join(fakeHome, ".cursor", "skills")],
    ]);

    const winDefault = computerLocationSpecs(fakeHome, "win32", {});
    expect(winDefault.find((s) => s.id === "hermes")?.root).toBe(join(fakeHome, "AppData", "Local", "hermes", "skills"));

    const winCustom = computerLocationSpecs(fakeHome, "win32", {
      LOCALAPPDATA: join(fakeHome, "LocalData"),
    });
    expect(winCustom.find((s) => s.id === "hermes")?.root).toBe(join(fakeHome, "LocalData", "hermes", "skills"));
  });

  it("scans isolated computer locations into read-only WorkspaceSkillItems and filters bundled Hermes skills", () => {
    const fakeHome = makeTempDir("omb-scan-home-");
    const hermesRoot = join(fakeHome, ".hermes", "skills");
    mkdirSync(join(hermesRoot, "ops", "restart-bot"), { recursive: true });
    writeFileSync(join(hermesRoot, "ops", "restart-bot", "SKILL.md"), "---\nname: restart-bot\ndescription: Restart service\n---\n");
    mkdirSync(join(hermesRoot, "builtin"), { recursive: true });
    writeFileSync(join(hermesRoot, "builtin", "SKILL.md"), "---\nname: builtin\ndescription: Bundled\n---\n");
    writeFileSync(join(hermesRoot, ".bundled_manifest"), "builtin:1.0\n");

    const cursorSkill = join(fakeHome, ".cursor", "skills", "lint-fix");
    mkdirSync(cursorSkill, { recursive: true });
    writeFileSync(join(cursorSkill, "SKILL.md"), "---\nname: lint-fix\ndescription: Fix lint\n---\n");

    const result = scanComputerLocations({ home: fakeHome, platform: "darwin", env: {} });
    const hermesLoc = result.locations.find((l) => l.id === "hermes");
    const codexLoc = result.locations.find((l) => l.id === "codex");

    expect(hermesLoc).toMatchObject({ exists: true, count: 1 });
    expect(codexLoc).toMatchObject({ exists: false, count: 0 });
    expect(result.skills.map((s) => s.id).sort()).toEqual([
      "computer:cursor:lint-fix",
      "computer:hermes:restart-bot",
    ]);
    expect(result.skills[0]).toMatchObject({
      origin: "computer",
      readOnly: true,
      editable: false,
      enabled: true,
    });
  });
});
