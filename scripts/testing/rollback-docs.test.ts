// The public self-hosting pages say how to go back after an update, that the old version is not started on data the new one has written, and what a stopped folder copy includes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("self-hosting rollback docs", () => {
  it("says how to go back and to restore the copy from before the update", () => {
    const doc = read("docs/self-hosting.md");
    expect(doc).toContain("update.sh --rollback");
    expect(doc).toContain("copy from before the\nupdate");
    expect(doc).toContain("Do not start the older version on data the newer one");
    expect(doc).toContain("was written by a newer OpenMausBot");
  });
});
