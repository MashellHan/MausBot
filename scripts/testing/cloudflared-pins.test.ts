import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLOUDFLARED_ASSETS, CLOUDFLARED_VERSION } from "../prepare-cloudflared.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const assets = Object.values(CLOUDFLARED_ASSETS);
const knownDigests = new Set(assets.flatMap((asset) => [asset.sha256, asset.binarySha256]));
const SHA256_RE = /\b[0-9a-f]{64}\b/gi;
const CLOUDFLARED_CONTEXT_LINES = 8;

describe("cloudflared pins have one source", () => {
  it("no workflow hard-codes a cloudflared digest; they read scripts/prepare-cloudflared.mjs", () => {
    const dir = join(ROOT, ".github", "workflows");
    const pinned = readdirSync(dir).filter((name) => /\.ya?ml$/.test(name)).flatMap((name) => {
      const lines = readFileSync(join(dir, name), "utf8").split("\n");
      return lines.flatMap((line, index) => {
        if (/^\s*-?\s*uses:/.test(line)) return [];
        const matches = line.match(SHA256_RE);
        if (!matches) return [];
        const hitsKnownDigest = matches.some((digest) => knownDigests.has(digest.toLowerCase()));
        const start = Math.max(0, index - CLOUDFLARED_CONTEXT_LINES);
        const end = Math.min(lines.length, index + CLOUDFLARED_CONTEXT_LINES + 1);
        const nearCloudflared = lines.slice(start, end).some((ctx) => /cloudflared/i.test(ctx));
        return hitsKnownDigest || nearCloudflared ? [`${name}: ${line.trim()}`] : [];
      });
    });
    expect(pinned).toEqual([]);
  });

  it("the third-party README lists the version and every asset's digests", () => {
    const readme = readFileSync(join(ROOT, "third_party", "cloudflared", "README.md"), "utf8");
    expect(readme).toContain(`\`cloudflared\` ${CLOUDFLARED_VERSION}`);
    for (const asset of assets) {
      const row = readme.split("\n").find((line) => line.includes(`\`${asset.name}\``));
      expect(row, asset.name).toBeDefined();
      expect(row).toContain(asset.sha256);
      if (asset.binarySha256 !== asset.sha256) expect(row).toContain(asset.binarySha256);
    }
  });
});
