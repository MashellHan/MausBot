import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QUIET_MS } from "./cloud-sync-rules.mjs";
import { caseInsensitive, scanPc, sha256File, watchFolder } from "./cloud-sync-scan.mjs";

const tempDirs = [];

function makeDir(prefix = "omb-cloud-sync-scan-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeAged(file, content, ageMs = QUIET_MS + 5_000, nowMs = 1_800_000_000_000) {
  writeFileSync(file, content);
  const when = new Date(nowMs - ageMs);
  utimesSync(file, when, when);
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("electron/cloud-sync-scan", () => {
  it("hashes files with sha256File and rejects missing files", async () => {
    const root = makeDir();
    const file = join(root, "note.txt");
    writeFileSync(file, "hello sync");
    const expected = createHash("sha256").update("hello sync").digest("hex");

    await expect(sha256File(file)).resolves.toBe(expected);
    await expect(sha256File(join(root, "missing.txt"))).rejects.toThrow();
  });

  it("handles missing roots as empty and rethrows non-ENOENT root errors", async () => {
    const root = makeDir();
    const missing = join(root, "does-not-exist");
    const empty = await scanPc(missing, new Map());
    expect(empty.entries.size).toBe(0);
    expect(empty.temps).toEqual([]);
    expect(empty.keptDirs).toEqual([]);

    const notADir = join(root, "plain-file.txt");
    writeFileSync(notADir, "x");
    await expect(scanPc(notADir, new Map())).rejects.toThrow();
  });

  it("reuses base hashes for unchanged files, skips excluded paths, and protects symlinks, hardlinks, and sync temps", async () => {
    const nowMs = 1_800_000_000_000;
    const root = makeDir();
    mkdirSync(join(root, "docs"));
    mkdirSync(join(root, "node_modules"));
    mkdirSync(join(root, ".openmausbot-secrets"));
    mkdirSync(join(root, "real-dir"));

    const stablePath = join(root, "docs", "stable.txt");
    const changedPath = join(root, "docs", "changed.txt");
    const tempPath = join(root, "docs", "partial.txt.omb-sync-a1b2c3");
    const hardA = join(root, "hard-a.txt");
    const hardB = join(root, "hard-b.txt");
    const linkFile = join(root, "link-file.txt");
    const linkDir = join(root, "link-dir");

    writeAged(stablePath, "same", QUIET_MS + 10_000, nowMs);
    writeAged(changedPath, "updated-body", QUIET_MS + 10_000, nowMs);
    writeAged(tempPath, "half-written", QUIET_MS + 10_000, nowMs);
    writeAged(join(root, ".DS_Store"), "mac-meta", QUIET_MS + 10_000, nowMs);
    writeAged(join(root, "draft.tmp"), "tmp-data", QUIET_MS + 10_000, nowMs);
    writeAged(join(root, "node_modules", "pkg.js"), "ignored", QUIET_MS + 10_000, nowMs);
    writeAged(join(root, ".openmausbot-secrets", "key.pem"), "secret", QUIET_MS + 10_000, nowMs);
    writeAged(join(root, "invoice\u202Efdp.exe"), "bidi-bad", QUIET_MS + 10_000, nowMs);
    writeAged(hardA, "shared-inode", QUIET_MS + 10_000, nowMs);
    linkSync(hardA, hardB);
    symlinkSync(stablePath, linkFile);
    symlinkSync(join(root, "real-dir"), linkDir);

    const { lstatSync } = await import("node:fs");
    const stableStat = lstatSync(stablePath);
    const base = new Map([
      ["docs/stable.txt", { sha256: "cached-sha-stable", size: stableStat.size, mtimeMs: stableStat.mtimeMs }],
    ]);
    const hashSpy = vi.fn((file) => sha256File(file));

    const result = await scanPc(root, base, { now: () => nowMs, hash: hashSpy });

    expect(result.entries.get("docs/stable.txt")).toMatchObject({ sha256: "cached-sha-stable", size: 4 });
    expect(result.entries.get("docs/changed.txt")?.sha256).toBe(createHash("sha256").update("updated-body").digest("hex"));
    expect(hashSpy).toHaveBeenCalledTimes(1);
    expect(hashSpy).toHaveBeenCalledWith(changedPath);

    expect(result.entries.get("hard-a.txt")).toEqual({ kept: true });
    expect(result.entries.get("hard-b.txt")).toEqual({ kept: true });
    expect(result.entries.get("link-file.txt")).toEqual({ kept: true });
    expect(result.keptDirs).toEqual(["link-dir"]);
    expect(result.temps).toHaveLength(1);
    expect(result.temps[0].file).toBe(tempPath);

    expect(result.entries.has(".DS_Store")).toBe(false);
    expect(result.entries.has("draft.tmp")).toBe(false);
    expect(result.entries.has("node_modules/pkg.js")).toBe(false);
    expect(result.entries.has(".openmausbot-secrets/key.pem")).toBe(false);
    expect(result.entries.has("invoice\u202Efdp.exe")).toBe(false);
  });

  it("marks fresh, Office-locked, hash-failing, and mid-hash mutated files as unsettled", async () => {
    const nowMs = 1_800_000_000_000;
    const root = makeDir();

    const freshFile = join(root, "fresh.txt");
    const officeDoc = join(root, "report.docx");
    const officeOwner = join(root, "~$port.docx");
    const failingFile = join(root, "unreadable.txt");
    const mutatingFile = join(root, "mutating.txt");

    writeAged(freshFile, "just-written", 500, nowMs);
    writeAged(officeDoc, "docx-bytes", QUIET_MS + 5_000, nowMs);
    writeAged(officeOwner, "lock", QUIET_MS + 5_000, nowMs);
    writeAged(failingFile, "boom", QUIET_MS + 5_000, nowMs);
    writeAged(mutatingFile, "v1", QUIET_MS + 5_000, nowMs);

    const hash = vi.fn(async (file) => {
      if (file === failingFile) throw new Error("EACCES");
      if (file === mutatingFile) {
        writeFileSync(mutatingFile, "v2-longer-content");
        return "stale-hash";
      }
      return sha256File(file);
    });

    const result = await scanPc(root, new Map(), { now: () => nowMs, hash });
    expect(result.entries.get("fresh.txt")).toEqual({ unsettled: true });
    expect(result.entries.get("report.docx")).toEqual({ unsettled: true });
    expect(result.entries.has("~$port.docx")).toBe(false);
    expect(result.entries.get("unreadable.txt")).toEqual({ unsettled: true });
    expect(result.entries.get("mutating.txt")).toEqual({ unsettled: true });
    expect(hash).toHaveBeenCalledTimes(2);
  });

  it("detects case sensitivity rules across platforms and debounces watchFolder with .git and drop-guard rules", () => {
    vi.useFakeTimers();
    const root = makeDir("omb-case-");
    expect(caseInsensitive(root, "win32")).toBe(true);
    expect(caseInsensitive("/12345", "darwin")).toBe(true);
    expect(caseInsensitive("/12345", "linux")).toBe(false);

    // Failed watchImpl returns safe no-op cleanup
    const noopStop = watchFolder(root, vi.fn(), {
      watchImpl: () => {
        throw new Error("ENOSPC");
      },
    });
    expect(() => noopStop()).not.toThrow();

    let clock = 10_000;
    let listener;
    const close = vi.fn();
    const onChange = vi.fn();
    let gitHeadMoved = false;

    const stop = watchFolder(root, onChange, {
      debounceMs: 500,
      now: () => clock,
      gitMoved: () => gitHeadMoved,
      watchImpl: (_dir, _opts, cb) => {
        listener = cb;
        return { close, on: vi.fn() };
      },
    });

    // Burst of seen changes collapses into one debounced callback
    listener("rename", "docs/a.txt");
    clock += 100;
    listener("change", "docs/b.txt");
    clock += 500;
    vi.advanceTimersByTime(500);
    expect(onChange).toHaveBeenCalledTimes(1);

    // Once QUIET_MS has passed since last seen change, unseen events inside node_modules are ignored
    clock += QUIET_MS + 100;
    listener("change", "docs/c.txt");
    clock += QUIET_MS + 500;
    vi.advanceTimersByTime(500);
    expect(onChange).toHaveBeenCalledTimes(2);

    listener("change", "node_modules/pkg/index.js");
    vi.advanceTimersByTime(500);
    expect(onChange).toHaveBeenCalledTimes(2);

    // .git changes while settled fire only when gitMoved() is true
    listener("change", ".git/HEAD");
    vi.advanceTimersByTime(500);
    expect(onChange).toHaveBeenCalledTimes(2);

    gitHeadMoved = true;
    listener("change", ".git/HEAD");
    vi.advanceTimersByTime(500);
    expect(onChange).toHaveBeenCalledTimes(3);

    // 1,000 unseen changes in a single burst trigger drop-guard fallback
    gitHeadMoved = false;
    for (let i = 0; i < 1_000; i++) {
      listener("change", `node_modules/p/f${i}.js`);
    }
    vi.advanceTimersByTime(500);
    expect(onChange).toHaveBeenCalledTimes(4);

    stop();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
