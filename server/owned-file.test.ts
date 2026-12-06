// OwnedFile tracks the last text it wrote so unchanged saves are skipped without re-reading disk.
// If writeFileAtomic throws (including after its rename took effect), the disk state is unknown, so
// OwnedFile clears its cached text and the next save writes even if its text equals the earlier value.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { OwnedFile } from "./atomic.ts";

describe("OwnedFile write failure recovery", () => {
  const root = mkdtempSync(join(tmpdir(), "omb-owned-file-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("skips unchanged writes when the prior write succeeded", () => {
    const filePath = join(root, "unchanged.json");
    const file = new OwnedFile(filePath, { durable: false });
    expect(file.write("v1")).toBe(true);
    expect(readFileSync(filePath, "utf8")).toBe("v1");
    expect(file.write("v1")).toBe(false);

    const loaded = new OwnedFile(join(root, "loaded.json"), { durable: false });
    loaded.loaded("same");
    expect(loaded.write("same"), "unchanged text after loaded() is skipped").toBe(false);
  });

  it("forgets its cached text when write throws so the next save writes the original text to disk", () => {
    const missingDir = join(root, "missing-dir");
    const filePath = join(missingDir, "state.json");
    const file = new OwnedFile(filePath, { durable: false });
    file.loaded("original");
    expect(() => file.write("failed-change")).toThrow();

    mkdirSync(missingDir, { recursive: true });
    expect(file.write("original"), "after a failed write, even the previous text is written").toBe(true);
    expect(readFileSync(filePath, "utf8")).toBe("original");
    expect(file.write("original"), "once the rewrite succeeds, unchanged text is skipped again").toBe(false);
  });

  it("clears its cached text after a failed write over an existing file so a rollback save overwrites disk", () => {
    const blockedPath = join(root, "existing-file.json");
    const file = new OwnedFile(blockedPath, { durable: false });
    expect(file.write("before")).toBe(true);
    expect(readFileSync(blockedPath, "utf8")).toBe("before");

    // Simulate a rename/write error by replacing the target with a directory so rename fails.
    rmSync(blockedPath);
    mkdirSync(blockedPath);
    expect(() => file.write("attempted")).toThrow();

    // Restore a file path with stale disk contents (as if a fault happened right after rename).
    rmSync(blockedPath, { recursive: true, force: true });
    const stale = new OwnedFile(blockedPath, { durable: false });
    stale.write("stale-on-disk");
    expect(readFileSync(blockedPath, "utf8")).toBe("stale-on-disk");

    // The next save with the rolled-back text ("before") must still write to disk instead of skipping.
    expect(file.write("before")).toBe(true);
    expect(readFileSync(blockedPath, "utf8")).toBe("before");
  });
});
