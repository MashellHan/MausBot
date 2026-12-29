import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SKILL_FILE_MAX_BYTES } from "../shared/skill-md.ts";
import {
  directoryEntryState,
  entryExistsWithoutFollowing,
  formatKb,
  isSkillReferencePath,
  learnedSkillDirectoryMatches,
  MAX_SKILL_REFERENCES,
  publishReviewedRevision,
  readReferenceFiles,
  readReviewedSkillMd,
  REFERENCES_ADVICE,
  referenceLimitError,
  referencePathError,
  skillReferencesSha256,
  STAGED_SKILL_FILE_MAX_BYTES,
  STAGED_SKILL_REFERENCE_MAX_BYTES,
} from "./skill-storage.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "omb-skill-storage-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function makeSkillFixture() {
  const skillMd = "---\nname: demo-skill\ndescription: Demo skill\n---\n\nFollow the core steps.\n";
  const refs = [
    { path: "references/edge-cases.md", content: "# Edge Cases\n\nHandle empty input.\n" },
    { path: "references/lookup-table.md", content: "# Lookup Table\n\n- a: 1\n- b: 2\n" },
  ];
  const files = [{ path: "SKILL.md", content: skillMd }, ...refs];
  return {
    skillMd,
    refs,
    files,
    sha256: sha256Hex(skillMd),
    referencesSha256: skillReferencesSha256(files),
  };
}

function writeSkillDir(
  dir: string,
  skillMd: string,
  refs?: Array<{ path: string; content: string }>,
): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), skillMd, "utf8");
  if (refs && refs.length > 0) {
    mkdirSync(join(dir, "references"), { recursive: true });
    for (const ref of refs) {
      writeFileSync(join(dir, ref.path), ref.content, "utf8");
    }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("constants, path validation, and formatting", () => {
  it("exports expected storage limits and advice text", () => {
    expect(STAGED_SKILL_FILE_MAX_BYTES).toBe(64 * 1024);
    expect(STAGED_SKILL_REFERENCE_MAX_BYTES).toBe(32 * 1024);
    expect(MAX_SKILL_REFERENCES).toBe(8);
    expect(REFERENCES_ADVICE).toContain("SKILL.md");
    expect(REFERENCES_ADVICE).toContain("references/<topic>.md");
  });

  it("accepts valid reference paths including 1-char, numeric, and 64-char hyphenated stems", () => {
    const stem64 = `${"a-".repeat(31)}ab`;
    expect(stem64).toHaveLength(64);
    const validPaths = [
      "references/a.md",
      "references/0.md",
      "references/9-rules-v2.md",
      "references/edge-cases.md",
      `references/${stem64}.md`,
    ];
    for (const path of validPaths) {
      expect(isSkillReferencePath(path), path).toBe(true);
    }
  });

  it("rejects invalid reference paths", () => {
    const stem65 = "a".repeat(65);
    const invalidPaths = [
      "",
      "SKILL.md",
      "references/.md",
      "references/Uppercase.md",
      "references/a.MD",
      "REFERENCES/a.md",
      "references/edge_cases.md",
      "references/-leading-hyphen.md",
      `references/${stem65}.md`,
      "references/nested/topic.md",
      "references/../SKILL.md",
      "../references/a.md",
      "references/..md",
      "references/topic.txt",
      "references/topic.mdx",
      "references/topic",
      "references/has space.md",
      "references\\topic.md",
    ];
    for (const path of invalidPaths) {
      expect(isSkillReferencePath(path), path).toBe(false);
    }
  });

  it("formats referencePathError with the offending path", () => {
    expect(referencePathError("references/Bad_Name.md")).toBe(
      'learned skill files must be SKILL.md or references/<topic>.md (lowercase letters, digits, and hyphens), not "references/Bad_Name.md"',
    );
  });

  it("formats byte counts as one-decimal KB strings", () => {
    expect(formatKb(0)).toBe("0.0KB");
    expect(formatKb(512)).toBe("0.5KB");
    expect(formatKb(1024)).toBe("1.0KB");
    expect(formatKb(STAGED_SKILL_REFERENCE_MAX_BYTES)).toBe("32.0KB");
    expect(formatKb(33 * 1024 + 512)).toBe("33.5KB");
  });
});

describe("skillReferencesSha256", () => {
  it("returns undefined for empty input or SKILL.md only", () => {
    expect(skillReferencesSha256([])).toBeUndefined();
    expect(skillReferencesSha256([{ path: "SKILL.md", content: "# skill" }])).toBeUndefined();
  });

  it("produces deterministic, order-independent SHA-256 across string and Buffer content", () => {
    const a = { path: "references/alpha.md", content: "αβγ — alpha\n" };
    const b = { path: "references/beta.md", content: "beta-body\n" };

    const hashStrings = skillReferencesSha256([a, b]);
    const hashReversedWithSkill = skillReferencesSha256([
      { path: "SKILL.md", content: "ignored content v1" },
      b,
      a,
    ]);
    const hashBuffers = skillReferencesSha256([
      { path: b.path, content: Buffer.from(b.content, "utf8") },
      { path: "SKILL.md", content: Buffer.from("ignored content v2", "utf8") },
      { path: a.path, content: Buffer.from(a.content, "utf8") },
    ]);

    expect(hashStrings).toMatch(/^[0-9a-f]{64}$/);
    expect(hashReversedWithSkill).toBe(hashStrings);
    expect(hashBuffers).toBe(hashStrings);

    const expected = createHash("sha256")
      .update(`${a.path}\0${sha256Hex(a.content)}\n`)
      .update(`${b.path}\0${sha256Hex(b.content)}\n`)
      .digest("hex");
    expect(hashStrings).toBe(expected);
  });

  it("changes when either reference path or content changes", () => {
    const base = skillReferencesSha256([{ path: "references/a.md", content: "same" }]);
    const renamed = skillReferencesSha256([{ path: "references/b.md", content: "same" }]);
    const edited = skillReferencesSha256([{ path: "references/a.md", content: "different" }]);

    expect(base).toBeDefined();
    expect(renamed).not.toBe(base);
    expect(edited).not.toBe(base);
    expect(renamed).not.toBe(edited);
  });
});

describe("directoryEntryState & entryExistsWithoutFollowing", () => {
  it("classifies missing paths, real directories, regular files, and symlinks without following them", () => {
    const root = makeTempDir();
    const missingPath = join(root, "does-not-exist");
    const realDir = join(root, "real-dir");
    const regularFile = join(root, "regular.txt");
    const symlinkToDir = join(root, "link-to-dir");
    const symlinkToFile = join(root, "link-to-file");
    const danglingSymlink = join(root, "dangling-link");

    mkdirSync(realDir);
    writeFileSync(regularFile, "hello", "utf8");
    symlinkSync(realDir, symlinkToDir);
    symlinkSync(regularFile, symlinkToFile);
    symlinkSync(join(root, "no-such-target"), danglingSymlink);

    expect(directoryEntryState(missingPath)).toBe("missing");
    expect(entryExistsWithoutFollowing(missingPath)).toBe(false);

    expect(directoryEntryState(realDir)).toBe("directory");
    expect(entryExistsWithoutFollowing(realDir)).toBe(true);

    expect(directoryEntryState(regularFile)).toBe("unsafe");
    expect(entryExistsWithoutFollowing(regularFile)).toBe(true);

    expect(directoryEntryState(symlinkToDir)).toBe("unsafe");
    expect(entryExistsWithoutFollowing(symlinkToDir)).toBe(true);

    expect(directoryEntryState(symlinkToFile)).toBe("unsafe");
    expect(entryExistsWithoutFollowing(symlinkToFile)).toBe(true);

    expect(directoryEntryState(danglingSymlink)).toBe("unsafe");
    expect(entryExistsWithoutFollowing(danglingSymlink)).toBe(true);
  });
});

describe("referenceLimitError", () => {
  it("accepts up to MAX_SKILL_REFERENCES at exact STAGED_SKILL_REFERENCE_MAX_BYTES and ignores SKILL.md", () => {
    const exactMaxAscii = "x".repeat(STAGED_SKILL_REFERENCE_MAX_BYTES);
    // 10922 3-byte UTF-8 chars (32766 bytes) + 2 ASCII bytes = exact 32768 bytes
    const exactMaxUtf8 = `${"中".repeat(10922)}aa`;
    expect(Buffer.byteLength(exactMaxUtf8, "utf8")).toBe(STAGED_SKILL_REFERENCE_MAX_BYTES);

    const files = [
      { path: "SKILL.md", content: "s".repeat(STAGED_SKILL_REFERENCE_MAX_BYTES + 100) },
      { path: "references/ref-0.md", content: exactMaxUtf8 },
      ...Array.from({ length: MAX_SKILL_REFERENCES - 1 }, (_, i) => ({
        path: `references/ref-${i + 1}.md`,
        content: exactMaxAscii,
      })),
    ];

    expect(referenceLimitError(files)).toBeNull();
    expect(referenceLimitError([])).toBeNull();
    expect(referenceLimitError([{ path: "SKILL.md", content: "only skill" }])).toBeNull();
  });

  it("rejects invalid reference paths", () => {
    const badPath = "references/Invalid_Path.md";
    expect(
      referenceLimitError([
        { path: "SKILL.md", content: "ok" },
        { path: badPath, content: "ok" },
      ]),
    ).toBe(referencePathError(badPath));
  });

  it("rejects files over 32KB including UTF-8 multi-byte overflow", () => {
    // 10923 chars (< 32768 code units) but 32769 UTF-8 bytes (> 32KB)
    const multiByteOverflow = "中".repeat(10923);
    expect(multiByteOverflow.length).toBeLessThan(STAGED_SKILL_REFERENCE_MAX_BYTES);
    const bytes = Buffer.byteLength(multiByteOverflow, "utf8");
    expect(bytes).toBe(STAGED_SKILL_REFERENCE_MAX_BYTES + 1);

    const err = referenceLimitError([{ path: "references/unicode.md", content: multiByteOverflow }]);
    expect(err).toBe(
      `references/unicode.md must be at most ${STAGED_SKILL_REFERENCE_MAX_BYTES / 1024}KB; it is ${formatKb(bytes)}. Split it into more references/<topic>.md files.`,
    );
  });

  it("rejects duplicate reference paths", () => {
    expect(
      referenceLimitError([
        { path: "references/dup.md", content: "first" },
        { path: "references/dup.md", content: "second" },
      ]),
    ).toBe("each references/<topic>.md file may appear only once");
  });

  it("rejects more than MAX_SKILL_REFERENCES files", () => {
    const files = Array.from({ length: MAX_SKILL_REFERENCES + 1 }, (_, i) => ({
      path: `references/topic-${i}.md`,
      content: `content ${i}`,
    }));
    expect(referenceLimitError(files)).toBe(
      `a learned skill may have at most ${MAX_SKILL_REFERENCES} references/<topic>.md files; it would have ${MAX_SKILL_REFERENCES + 1}. Merge related topics.`,
    );
  });
});

describe("readReferenceFiles", () => {
  it("returns sorted reference files for a valid references directory up to the size and count limits", () => {
    const dir = makeTempDir();
    const refsDir = join(dir, "references");
    mkdirSync(refsDir);

    const maxBody = "m".repeat(STAGED_SKILL_REFERENCE_MAX_BYTES);
    writeFileSync(join(refsDir, "z-last.md"), "last", "utf8");
    writeFileSync(join(refsDir, "a-first.md"), maxBody, "utf8");
    writeFileSync(join(refsDir, "m-mid.md"), "middle — 日本語", "utf8");

    expect(readReferenceFiles(dir)).toEqual([
      { path: "references/a-first.md", content: maxBody },
      { path: "references/m-mid.md", content: "middle — 日本語" },
      { path: "references/z-last.md", content: "last" },
    ]);
  });

  it("returns null when references is missing, a regular file, a symlink, or empty", () => {
    const missingDir = makeTempDir();
    expect(readReferenceFiles(missingDir)).toBeNull();

    const fileDir = makeTempDir();
    writeFileSync(join(fileDir, "references"), "not-a-dir", "utf8");
    expect(readReferenceFiles(fileDir)).toBeNull();

    const targetDir = makeTempDir();
    writeFileSync(join(targetDir, "a.md"), "content", "utf8");
    const symlinkDir = makeTempDir();
    symlinkSync(targetDir, join(symlinkDir, "references"));
    expect(readReferenceFiles(symlinkDir)).toBeNull();

    const emptyDir = makeTempDir();
    mkdirSync(join(emptyDir, "references"));
    expect(readReferenceFiles(emptyDir)).toBeNull();
  });

  it("returns null when references has too many files, invalid filename, subdirectory, symlink file, or oversized file", () => {
    const tooManyDir = makeTempDir();
    mkdirSync(join(tooManyDir, "references"));
    for (let i = 0; i < MAX_SKILL_REFERENCES + 1; i += 1) {
      writeFileSync(join(tooManyDir, "references", `ref-${i}.md`), "ok", "utf8");
    }
    expect(readReferenceFiles(tooManyDir)).toBeNull();

    const badNameDir = makeTempDir();
    mkdirSync(join(badNameDir, "references"));
    writeFileSync(join(badNameDir, "references", "Valid.md"), "bad uppercase", "utf8");
    expect(readReferenceFiles(badNameDir)).toBeNull();

    const subDir = makeTempDir();
    mkdirSync(join(subDir, "references", "nested.md"), { recursive: true });
    expect(readReferenceFiles(subDir)).toBeNull();

    const outsideDir = makeTempDir();
    const outsideFile = join(outsideDir, "real.md");
    writeFileSync(outsideFile, "from outside", "utf8");
    const symlinkFileDir = makeTempDir();
    mkdirSync(join(symlinkFileDir, "references"));
    symlinkSync(outsideFile, join(symlinkFileDir, "references", "linked.md"));
    expect(readReferenceFiles(symlinkFileDir)).toBeNull();

    const oversizedDir = makeTempDir();
    mkdirSync(join(oversizedDir, "references"));
    writeFileSync(
      join(oversizedDir, "references", "big.md"),
      "x".repeat(STAGED_SKILL_REFERENCE_MAX_BYTES + 1),
      "utf8",
    );
    expect(readReferenceFiles(oversizedDir)).toBeNull();
  });
});

describe("readReviewedSkillMd", () => {
  it("returns the exact text when SKILL.md is a regular file matching SHA-256 (up to SKILL_FILE_MAX_BYTES)", () => {
    const dir = makeTempDir();
    const content = "---\nname: reviewed\ndescription: Reviewed skill — 日本語\n---\nBody\n";
    writeFileSync(join(dir, "SKILL.md"), content, "utf8");
    expect(readReviewedSkillMd(dir, sha256Hex(content))).toBe(content);

    const exactLimitDir = makeTempDir();
    const exactLimitContent = "a".repeat(SKILL_FILE_MAX_BYTES);
    writeFileSync(join(exactLimitDir, "SKILL.md"), exactLimitContent, "utf8");
    expect(readReviewedSkillMd(exactLimitDir, sha256Hex(exactLimitContent))).toBe(exactLimitContent);
  });

  it("returns null on missing file, SHA mismatch, directory, symlink to valid SKILL.md, or file exceeding SKILL_FILE_MAX_BYTES", () => {
    const missingDir = makeTempDir();
    expect(readReviewedSkillMd(missingDir, sha256Hex("anything"))).toBeNull();

    const mismatchDir = makeTempDir();
    writeFileSync(join(mismatchDir, "SKILL.md"), "actual", "utf8");
    expect(readReviewedSkillMd(mismatchDir, sha256Hex("expected"))).toBeNull();

    const dirEntry = makeTempDir();
    mkdirSync(join(dirEntry, "SKILL.md"));
    expect(readReviewedSkillMd(dirEntry, sha256Hex(""))).toBeNull();

    const outsideDir = makeTempDir();
    const validText = "---\nname: real\ndescription: Real\n---\nBody\n";
    const outsideSkill = join(outsideDir, "SKILL.md");
    writeFileSync(outsideSkill, validText, "utf8");
    const symlinkDir = makeTempDir();
    symlinkSync(outsideSkill, join(symlinkDir, "SKILL.md"));
    expect(readReviewedSkillMd(symlinkDir, sha256Hex(validText))).toBeNull();

    const oversizedDir = makeTempDir();
    const oversized = "z".repeat(SKILL_FILE_MAX_BYTES + 1);
    writeFileSync(join(oversizedDir, "SKILL.md"), oversized, "utf8");
    expect(readReviewedSkillMd(oversizedDir, sha256Hex(oversized))).toBeNull();
  });
});

describe("learnedSkillDirectoryMatches", () => {
  it("matches SKILL.md-only and SKILL.md + references directories", () => {
    const fixture = makeSkillFixture();

    const skillOnlyDir = makeTempDir();
    writeSkillDir(skillOnlyDir, fixture.skillMd);
    expect(learnedSkillDirectoryMatches(skillOnlyDir, fixture.sha256)).toBe(true);

    const withRefsDir = makeTempDir();
    writeSkillDir(withRefsDir, fixture.skillMd, fixture.refs);
    expect(
      learnedSkillDirectoryMatches(withRefsDir, fixture.sha256, fixture.referencesSha256),
    ).toBe(true);
  });

  it("rejects symlink directories, extra files, missing/extra references dir, symlink SKILL.md, and SHA mismatches", () => {
    const fixture = makeSkillFixture();

    const validDir = makeTempDir();
    writeSkillDir(validDir, fixture.skillMd, fixture.refs);
    const parent = makeTempDir();
    const linkedDir = join(parent, "linked-skill");
    symlinkSync(validDir, linkedDir);
    expect(
      learnedSkillDirectoryMatches(linkedDir, fixture.sha256, fixture.referencesSha256),
    ).toBe(false);

    const extraFileDir = makeTempDir();
    writeSkillDir(extraFileDir, fixture.skillMd, fixture.refs);
    writeFileSync(join(extraFileDir, "extra.txt"), "unexpected", "utf8");
    expect(
      learnedSkillDirectoryMatches(extraFileDir, fixture.sha256, fixture.referencesSha256),
    ).toBe(false);

    const missingRefsDir = makeTempDir();
    writeSkillDir(missingRefsDir, fixture.skillMd);
    expect(
      learnedSkillDirectoryMatches(missingRefsDir, fixture.sha256, fixture.referencesSha256),
    ).toBe(false);

    const extraRefsDir = makeTempDir();
    writeSkillDir(extraRefsDir, fixture.skillMd, fixture.refs);
    expect(learnedSkillDirectoryMatches(extraRefsDir, fixture.sha256, undefined)).toBe(false);

    const outside = makeTempDir();
    const realSkillFile = join(outside, "SKILL.md");
    writeFileSync(realSkillFile, fixture.skillMd, "utf8");
    const symlinkSkillDir = makeTempDir();
    symlinkSync(realSkillFile, join(symlinkSkillDir, "SKILL.md"));
    expect(learnedSkillDirectoryMatches(symlinkSkillDir, fixture.sha256)).toBe(false);

    const wrongSkillShaDir = makeTempDir();
    writeSkillDir(wrongSkillShaDir, fixture.skillMd, fixture.refs);
    expect(
      learnedSkillDirectoryMatches(wrongSkillShaDir, sha256Hex("other"), fixture.referencesSha256),
    ).toBe(false);

    const wrongRefsShaDir = makeTempDir();
    writeSkillDir(wrongRefsShaDir, fixture.skillMd, fixture.refs);
    expect(
      learnedSkillDirectoryMatches(wrongRefsShaDir, fixture.sha256, sha256Hex("other-refs")),
    ).toBe(false);
  });
});

describe("publishReviewedRevision", () => {
  it("publishes SKILL.md + references atomically with 0o600/0o700 permissions and cleans up prepared dir on idempotent re-publish", () => {
    const root = makeTempDir();
    const state = join(root, "state");
    const skillsRoot = join(root, "skills");
    mkdirSync(skillsRoot, { mode: 0o700 });

    const fixture = makeSkillFixture();
    const stageId = "stage-demo-001";
    const expectedRevision = sha256Hex(stageId);
    const dirs = { state, ensureSkillsRoot: () => skillsRoot };

    const revision = publishReviewedRevision(
      dirs,
      stageId,
      fixture.files,
      fixture.sha256,
      fixture.referencesSha256,
    );

    expect(revision).toBe(expectedRevision);

    const revisionsDir = join(skillsRoot, ".revisions");
    const targetDir = join(revisionsDir, expectedRevision);
    const preparedRoot = join(state, "reviewed-revisions");
    const preparedDir = join(preparedRoot, expectedRevision);

    expect(
      learnedSkillDirectoryMatches(targetDir, fixture.sha256, fixture.referencesSha256),
    ).toBe(true);
    expect(readFileSync(join(targetDir, "SKILL.md"), "utf8")).toBe(fixture.skillMd);
    expect(readFileSync(join(targetDir, "references", "edge-cases.md"), "utf8")).toBe(
      fixture.refs[0]!.content,
    );
    expect(entryExistsWithoutFollowing(preparedDir)).toBe(false);
    expect(readdirSync(preparedRoot)).toEqual([]);

    if (process.platform !== "win32") {
      expect(statSync(state).mode & 0o777).toBe(0o700);
      expect(statSync(preparedRoot).mode & 0o777).toBe(0o700);
      expect(statSync(revisionsDir).mode & 0o777).toBe(0o700);
      expect(statSync(targetDir).mode & 0o777).toBe(0o700);
      expect(statSync(join(targetDir, "references")).mode & 0o777).toBe(0o700);
      expect(statSync(join(targetDir, "SKILL.md")).mode & 0o777).toBe(0o600);
      expect(statSync(join(targetDir, "references", "edge-cases.md")).mode & 0o777).toBe(0o600);
    }

    // Re-publishing the exact same reviewed revision is idempotent and cleans up the prepared dir
    const targetInoBefore = lstatSync(targetDir).ino;
    const secondRevision = publishReviewedRevision(
      dirs,
      stageId,
      fixture.files,
      fixture.sha256,
      fixture.referencesSha256,
    );
    expect(secondRevision).toBe(expectedRevision);
    expect(lstatSync(targetDir).ino).toBe(targetInoBefore);
    expect(entryExistsWithoutFollowing(preparedDir)).toBe(false);
    expect(readdirSync(preparedRoot)).toEqual([]);
  });

  it("replaces a stale mismatched prepared directory and refuses a non-directory prepared entry", () => {
    const root = makeTempDir();
    const state = join(root, "state");
    const skillsRoot = join(root, "skills");
    const preparedRoot = join(state, "reviewed-revisions");
    mkdirSync(skillsRoot);
    mkdirSync(preparedRoot, { recursive: true });

    const fixture = makeSkillFixture();
    const dirs = { state, ensureSkillsRoot: () => skillsRoot };

    const staleStageId = "stage-stale";
    const staleRevision = sha256Hex(staleStageId);
    const stalePrepared = join(preparedRoot, staleRevision);
    writeSkillDir(stalePrepared, "stale-content");

    const published = publishReviewedRevision(
      dirs,
      staleStageId,
      fixture.files,
      fixture.sha256,
      fixture.referencesSha256,
    );
    expect(published).toBe(staleRevision);
    expect(
      learnedSkillDirectoryMatches(
        join(skillsRoot, ".revisions", staleRevision),
        fixture.sha256,
        fixture.referencesSha256,
      ),
    ).toBe(true);

    const filePreparedStageId = "stage-file-prepared";
    const filePreparedPath = join(preparedRoot, sha256Hex(filePreparedStageId));
    writeFileSync(filePreparedPath, "not a directory", "utf8");
    expect(() =>
      publishReviewedRevision(
        dirs,
        filePreparedStageId,
        fixture.files,
        fixture.sha256,
        fixture.referencesSha256,
      ),
    ).toThrow("the protected reviewed revision is not a real directory");

    const linkPreparedStageId = "stage-link-prepared";
    const linkTarget = makeTempDir();
    symlinkSync(linkTarget, join(preparedRoot, sha256Hex(linkPreparedStageId)));
    expect(() =>
      publishReviewedRevision(
        dirs,
        linkPreparedStageId,
        fixture.files,
        fixture.sha256,
        fixture.referencesSha256,
      ),
    ).toThrow("the protected reviewed revision is not a real directory");
  });

  it("rejects unsafe state path (file or symlink) and unsafe preparedRoot (file or symlink)", () => {
    const root = makeTempDir();
    const skillsRoot = join(root, "skills");
    mkdirSync(skillsRoot);
    const fixture = makeSkillFixture();

    const stateFile = join(root, "state-file");
    writeFileSync(stateFile, "not-a-dir", "utf8");
    expect(() =>
      publishReviewedRevision(
        { state: stateFile, ensureSkillsRoot: () => skillsRoot },
        "stage-state-file",
        fixture.files,
        fixture.sha256,
        fixture.referencesSha256,
      ),
    ).toThrow();

    const realStateTarget = join(root, "real-state-target");
    mkdirSync(realStateTarget);
    const stateSymlink = join(root, "state-link");
    symlinkSync(realStateTarget, stateSymlink);
    expect(() =>
      publishReviewedRevision(
        { state: stateSymlink, ensureSkillsRoot: () => skillsRoot },
        "stage-state-link",
        fixture.files,
        fixture.sha256,
        fixture.referencesSha256,
      ),
    ).toThrow("the protected skill state path is not a real directory");

    const stateWithFilePreparedRoot = join(root, "state-bad-prepared-file");
    mkdirSync(stateWithFilePreparedRoot);
    writeFileSync(join(stateWithFilePreparedRoot, "reviewed-revisions"), "file", "utf8");
    expect(() =>
      publishReviewedRevision(
        { state: stateWithFilePreparedRoot, ensureSkillsRoot: () => skillsRoot },
        "stage-prep-file",
        fixture.files,
        fixture.sha256,
        fixture.referencesSha256,
      ),
    ).toThrow("the protected revision path is not a real directory");

    const stateWithLinkPreparedRoot = join(root, "state-bad-prepared-link");
    mkdirSync(stateWithLinkPreparedRoot);
    const externalPrepared = join(root, "external-prepared");
    mkdirSync(externalPrepared);
    symlinkSync(externalPrepared, join(stateWithLinkPreparedRoot, "reviewed-revisions"));
    expect(() =>
      publishReviewedRevision(
        { state: stateWithLinkPreparedRoot, ensureSkillsRoot: () => skillsRoot },
        "stage-prep-link",
        fixture.files,
        fixture.sha256,
        fixture.referencesSha256,
      ),
    ).toThrow("the protected revision path is not a real directory");
  });

  it("rejects null or unsafe ensureSkillsRoot(), unsafe .revisions, and existing target with different content", () => {
    const root = makeTempDir();
    const state = join(root, "state");
    const fixture = makeSkillFixture();

    expect(() =>
      publishReviewedRevision(
        { state, ensureSkillsRoot: () => null },
        "stage-null-root",
        fixture.files,
        fixture.sha256,
        fixture.referencesSha256,
      ),
    ).toThrow("the workspace skills path must be a real directory, not a symlink or file");

    const realRoot = join(root, "real-skills-root");
    mkdirSync(realRoot);
    const linkedRoot = join(root, "linked-skills-root");
    symlinkSync(realRoot, linkedRoot);
    expect(() =>
      publishReviewedRevision(
        { state, ensureSkillsRoot: () => linkedRoot },
        "stage-link-root",
        fixture.files,
        fixture.sha256,
        fixture.referencesSha256,
      ),
    ).toThrow("the workspace skills path changed during update");

    const skillsWithFileRevisions = join(root, "skills-file-revisions");
    mkdirSync(skillsWithFileRevisions);
    writeFileSync(join(skillsWithFileRevisions, ".revisions"), "file", "utf8");
    expect(() =>
      publishReviewedRevision(
        { state, ensureSkillsRoot: () => skillsWithFileRevisions },
        "stage-rev-file",
        fixture.files,
        fixture.sha256,
        fixture.referencesSha256,
      ),
    ).toThrow("the skill revisions path is not a real directory");

    const skillsWithLinkRevisions = join(root, "skills-link-revisions");
    mkdirSync(skillsWithLinkRevisions);
    const externalRevisions = join(root, "external-revisions");
    mkdirSync(externalRevisions);
    symlinkSync(externalRevisions, join(skillsWithLinkRevisions, ".revisions"));
    expect(() =>
      publishReviewedRevision(
        { state, ensureSkillsRoot: () => skillsWithLinkRevisions },
        "stage-rev-link",
        fixture.files,
        fixture.sha256,
        fixture.referencesSha256,
      ),
    ).toThrow("the skill revisions path is not a real directory");

    const skillsWithConflict = join(root, "skills-conflict");
    const conflictStageId = "stage-conflict";
    const conflictTarget = join(skillsWithConflict, ".revisions", sha256Hex(conflictStageId));
    writeSkillDir(conflictTarget, "different-content");
    expect(() =>
      publishReviewedRevision(
        { state, ensureSkillsRoot: () => skillsWithConflict },
        conflictStageId,
        fixture.files,
        fixture.sha256,
        fixture.referencesSha256,
      ),
    ).toThrow("the reviewed revision path already exists with different content");
  });

  it("rejects approval-card SHA mismatch and cleans up temporary .prepare-* directory on failure", () => {
    const root = makeTempDir();
    const state = join(root, "state");
    const skillsRoot = join(root, "skills");
    mkdirSync(skillsRoot);

    const fixture = makeSkillFixture();
    const dirs = { state, ensureSkillsRoot: () => skillsRoot };

    expect(() =>
      publishReviewedRevision(
        dirs,
        "stage-bad-skill-sha",
        fixture.files,
        sha256Hex("wrong-skill-md"),
        fixture.referencesSha256,
      ),
    ).toThrow("the protected reviewed bytes do not match the approval card");

    expect(() =>
      publishReviewedRevision(
        dirs,
        "stage-bad-refs-sha",
        fixture.files,
        fixture.sha256,
        sha256Hex("wrong-references"),
      ),
    ).toThrow("the protected reviewed bytes do not match the approval card");

    const preparedRoot = join(state, "reviewed-revisions");
    expect(readdirSync(preparedRoot)).toEqual([]);
    expect(entryExistsWithoutFollowing(join(skillsRoot, ".revisions"))).toBe(false);
  });
});
