import { createHash } from "node:crypto";
import { createReadStream, mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { afterEach, describe, expect, it } from "vitest";

import {
  attachmentStreamOptions,
  digestContainedFile,
  isContainedRegularFile,
  readContainedBytes,
  readContainedBytesSync,
  resolveContainedAttachment,
  resolveContainedAttachmentSync,
} from "./attachment-containment.ts";

const tempDirs: string[] = [];

function makeSandbox() {
  const root = mkdtempSync(join(tmpdir(), "omb-attach-contain-"));
  tempDirs.push(root);
  const dir = join(root, "attachments");
  const outsideDir = join(root, "outside");
  mkdirSync(dir);
  mkdirSync(outsideDir);
  return { root, dir, outsideDir };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("attachment containment", () => {
  it("resolves regular files inside dir and rejects directories, subdirs, symlinks, and missing paths", async () => {
    const { dir, outsideDir } = makeSandbox();
    const file = join(dir, "note.txt");
    const sub = join(dir, "nested");
    const nestedFile = join(sub, "deep.txt");
    const outsideFile = join(outsideDir, "secret.txt");
    const link = join(dir, "escape.txt");
    const missing = join(dir, "missing.txt");

    writeFileSync(file, "hello");
    mkdirSync(sub);
    writeFileSync(nestedFile, "deep");
    writeFileSync(outsideFile, "secret");
    symlinkSync(outsideFile, link);

    const syncMeta = resolveContainedAttachmentSync(dir, file);
    const asyncMeta = await resolveContainedAttachment(dir, file);
    expect(syncMeta).toMatchObject({ size: 5 });
    expect(asyncMeta).toEqual(syncMeta);

    for (const bad of [sub, nestedFile, link, missing]) {
      expect(resolveContainedAttachmentSync(dir, bad)).toBeNull();
      expect(await resolveContainedAttachment(dir, bad)).toBeNull();
    }
  });

  it("reads contained bytes sync and async only for valid contained regular files", async () => {
    const { dir, outsideDir } = makeSandbox();
    const file = join(dir, "payload.bin");
    const sub = join(dir, "folder");
    const outsideFile = join(outsideDir, "secret.bin");
    const link = join(dir, "link.bin");

    writeFileSync(file, Buffer.from([1, 2, 3, 4]));
    mkdirSync(sub);
    writeFileSync(outsideFile, "nope");
    symlinkSync(outsideFile, link);

    expect(readContainedBytesSync(dir, file)).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(await readContainedBytes(dir, file)).toEqual(Buffer.from([1, 2, 3, 4]));

    for (const bad of [sub, link, join(dir, "absent.bin")]) {
      expect(readContainedBytesSync(dir, bad)).toBeNull();
      expect(await readContainedBytes(dir, bad)).toBeNull();
    }
  });

  it("computes sha256 digest and returns null sha256 on expectedBytes mismatch", async () => {
    const { dir, outsideDir } = makeSandbox();
    const file = join(dir, "digest.txt");
    const outsideFile = join(outsideDir, "outside.txt");
    const link = join(dir, "link.txt");
    const payload = "contained-digest-body";
    const expectedHex = createHash("sha256").update(payload).digest("hex");

    writeFileSync(file, payload);
    writeFileSync(outsideFile, "outside");
    symlinkSync(outsideFile, link);

    expect(await digestContainedFile(dir, file)).toEqual({ size: payload.length, sha256: expectedHex });
    expect(await digestContainedFile(dir, file, payload.length)).toEqual({ size: payload.length, sha256: expectedHex });
    expect(await digestContainedFile(dir, file, payload.length + 1)).toEqual({ size: payload.length, sha256: null });
    expect(await digestContainedFile(dir, link)).toBeNull();
    expect(await digestContainedFile(dir, join(dir, "missing.txt"))).toBeNull();
  });

  it("validates single-segment regular filenames in isContainedRegularFile", async () => {
    const { dir, outsideDir } = makeSandbox();
    writeFileSync(join(dir, "ok.png"), "img");
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "inner.png"), "img");
    writeFileSync(join(outsideDir, "out.png"), "out");
    symlinkSync(join(outsideDir, "out.png"), join(dir, "sym.png"));

    expect(await isContainedRegularFile(dir, "ok.png")).toBe(true);
    for (const invalid of ["", ".", "..", "sub/inner.png", "sub\\inner.png", "sub", "sym.png", "missing.png"]) {
      expect(await isContainedRegularFile(dir, invalid)).toBe(false);
    }
  });

  it("streams full and byte-range reads and rejects TOCTOU replacement and symlink escape on open", async () => {
    const { dir, outsideDir } = makeSandbox();
    const file = join(dir, "stream.txt");
    writeFileSync(file, "0123456789");
    const expected = resolveContainedAttachmentSync(dir, file)!;
    expect(expected).not.toBeNull();

    const full = await buffer(createReadStream(file, attachmentStreamOptions(dir, expected)));
    expect(full.toString("utf8")).toBe("0123456789");

    const ranged = await buffer(createReadStream(file, attachmentStreamOptions(dir, expected, 2, 5)));
    expect(ranged.toString("utf8")).toBe("2345");

    // In-place content length change triggers size/stat mismatch on stream open.
    writeFileSync(file, "0123456789-mutated");
    await expect(buffer(createReadStream(file, attachmentStreamOptions(dir, expected)))).rejects.toThrow(/changed/i);

    // File replacement (new inode) triggers TOCTOU rejection on stream open.
    unlinkSync(file);
    writeFileSync(file, "replaced!!");
    await expect(buffer(createReadStream(file, attachmentStreamOptions(dir, expected)))).rejects.toThrow(/changed/i);

    // Symlink swap outside dir is rejected on stream open.
    const outsideFile = join(outsideDir, "leak.txt");
    writeFileSync(outsideFile, "secret-data");
    unlinkSync(file);
    symlinkSync(outsideFile, file);
    await expect(buffer(createReadStream(file, attachmentStreamOptions(dir, expected)))).rejects.toThrow();
  });
});
