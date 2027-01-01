import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../", import.meta.url);

const MINIMUM: Record<string, readonly [number, number, number]> = {
  tar: [8, 1, 9],
  "cross-spawn": [7, 1, 2],
  dompurify: [3, 5, 1],
  papaparse: [5, 7, 1],
  parse5: [8, 1, 1],
  domutils: [4, 1, 0],
  "es-toolkit": [1, 53, 1],
  vite: [8, 4, 6],
  "better-auth": [1, 7, 16],
  ws: [8, 23, 2],
  "js-yaml": [4, 3, 3],
};

function supported(version: string, minimum: readonly number[]) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const parts = version.split(".").map(Number);
  const index = minimum.findIndex((part, i) => part !== parts[i]);
  return index < 0 || parts[index]! > minimum[index]!;
}

/** Every version of every package the lockfile resolves. */
function lockedVersions(): Map<string, Set<string>> {
  const text = readFileSync(new URL("pnpm-lock.yaml", ROOT), "utf8");
  const found = new Map<string, Set<string>>();
  // The lockfile writes a package as "<name>@<version>:" in packages and "<name>@<version>(<peers>):" in snapshots.
  // Strip peer-dependency suffixes while keeping prerelease suffixes intact so supported() still rejects prereleases.
  for (const line of text.split(/\r?\n/)) {
    const match = /^ {2}'?((?:@[^/\s]+\/)?[^@\s']+)@(\d[^:('\s]*)(?:\(.+\))?'?:\s*$/u.exec(line);
    if (!match) continue;
    const [, name, version] = match;
    if (!name || !version) continue;
    const versions = found.get(name) ?? new Set<string>();
    versions.add(version);
    found.set(name, versions);
  }
  return found;
}

describe("the dependencies the app ships with", () => {
  it("meet the minimum patched versions", () => {
    const locked = lockedVersions();
    const problems: string[] = [];
    for (const [name, minimum] of Object.entries(MINIMUM)) {
      const versions = locked.get(name);
      if (!versions) continue;
      for (const version of versions) {
        if (!supported(version, minimum)) problems.push(`${name}@${version}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("checks the whole range and rejects prereleases", () => {
    expect(supported("7.5.1", MINIMUM.tar!)).toBe(false);
    expect(supported("8.1.9-beta", MINIMUM.tar!)).toBe(false);
    expect(supported("8.1.10", MINIMUM.tar!)).toBe(true);
  });

  it("keeps the advisory list honest: a listed version is one the lockfile could still resolve", () => {
    // A package that left the tree entirely makes its entry dead weight, so the list is trimmed with it.
    const locked = lockedVersions();
    for (const name of Object.keys(MINIMUM)) {
      expect(locked.has(name), name).toBe(true);
    }
  });
});
