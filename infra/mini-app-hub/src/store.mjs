import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const RELEASE_BOUNDS = {
  manifestBytes: 16 * 1024,
  htmlBytes: 512 * 1024,
  queriesBytes: 64 * 1024,
};

export const RELEASE_ASSETS = ["manifest.json", "index.html", "queries.json"];
const ALLOWED_ASSETS = new Set(RELEASE_ASSETS);
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SEMVER_3_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PACKAGE_ID_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

export class HubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

export function releaseTagFor(slug, version) {
  if (!SLUG_RE.test(slug)) throw new HubError(400, "Invalid Mini App slug.");
  if (!SEMVER_3_RE.test(version)) throw new HubError(400, "Invalid semantic version (expected x.y.z).");
  return `mini-app/${slug}/v${version}`;
}

export function compareSemver3(a, b) {
  const pa = SEMVER_3_RE.exec(a);
  const pb = SEMVER_3_RE.exec(b);
  if (!pa || !pb) return 0;
  for (const idx of [1, 2, 3]) {
    if (pa[idx] !== pb[idx]) {
      return pa[idx].length - pb[idx].length || (pa[idx] > pb[idx] ? 1 : -1);
    }
  }
  return 0;
}

function defaultQueriesJson() {
  return `${JSON.stringify({ contractVersion: "1", dataSlots: [] }, null, 2)}\n`;
}

/**
 * Deterministic 40-hex commit identifier derived from artifact contents when a
 * local Docker release has no external git repository commit SHA.
 */
export function deterministicSourceCommit(packageId, appVersion, htmlSha256, queriesSha256, requires) {
  return sha256Hex(
    JSON.stringify({ packageId, appVersion, htmlSha256, queriesSha256, requires }),
  ).slice(0, 40);
}

/**
 * File-backed release store implementing the exact v1 manifest/artifact contract
 * used by MausBot's GitHub Release transport (`manifest.json`, `index.html`, `queries.json`).
 */
export class LocalHubReleaseStore {
  constructor(dataDir) {
    this.dataDir = resolve(dataDir);
    this.releasesDir = join(this.dataDir, "releases");
    mkdirSync(this.releasesDir, { recursive: true });
  }

  slugDir(slug) {
    if (!SLUG_RE.test(slug)) throw new HubError(400, "Invalid Mini App slug.");
    return join(this.releasesDir, slug);
  }

  versionDir(slug, version) {
    if (!SEMVER_3_RE.test(version)) throw new HubError(400, "Invalid semantic version (expected x.y.z).");
    return join(this.slugDir(slug), version);
  }

  listApps() {
    if (!existsSync(this.releasesDir)) return [];
    const entries = readdirSync(this.releasesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && SLUG_RE.test(entry.name))
      .map((entry) => {
        const slug = entry.name;
        const versions = this.listVersions(slug);
        if (versions.length === 0) return null;
        const latestVersion = versions[0];
        const manifest = this.readManifest(slug, latestVersion);
        return {
          slug,
          packageId: manifest.packageId,
          latestVersion,
          releaseCount: versions.length,
          sourceCommit: manifest.sourceCommit,
          requires: manifest.requires,
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.slug.localeCompare(b.slug));
    return entries;
  }

  listVersions(slug) {
    const dir = this.slugDir(slug);
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && SEMVER_3_RE.test(entry.name))
      .filter((entry) => existsSync(join(dir, entry.name, "manifest.json")))
      .map((entry) => entry.name)
      .sort((a, b) => compareSemver3(b, a));
  }

  listReleases(slug) {
    return this.listVersions(slug).map((version) => ({
      tagName: releaseTagFor(slug, version),
      appVersion: version,
      isDraft: false,
      isPrerelease: false,
    }));
  }

  readManifest(slug, version) {
    const file = join(this.versionDir(slug, version), "manifest.json");
    if (!existsSync(file)) throw new HubError(404, "Release not found.");
    return JSON.parse(readFileSync(file, "utf8"));
  }

  viewRelease(slug, version) {
    const dir = this.versionDir(slug, version);
    if (!existsSync(join(dir, "manifest.json"))) return null;
    const manifest = this.readManifest(slug, version);
    const assets = RELEASE_ASSETS.map((name) => {
      const assetPath = join(dir, name);
      if (!existsSync(assetPath)) throw new HubError(500, `Release asset ${name} is missing on disk.`);
      return { name, size: statSync(assetPath).size };
    });
    return {
      tagName: releaseTagFor(slug, version),
      tagCommitSha: manifest.sourceCommit,
      targetCommitish: manifest.sourceCommit,
      isDraft: false,
      isPrerelease: false,
      assets,
      manifest,
    };
  }

  readAsset(slug, version, assetName) {
    if (!ALLOWED_ASSETS.has(assetName)) throw new HubError(400, "Invalid release asset name.");
    const assetPath = join(this.versionDir(slug, version), assetName);
    if (!existsSync(assetPath)) throw new HubError(404, `Release asset ${assetName} not found.`);
    return readFileSync(assetPath);
  }

  publishRelease(slug, payload) {
    if (!SLUG_RE.test(slug)) throw new HubError(400, "Invalid Mini App slug.");
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new HubError(400, "Release payload must be a JSON object.");
    }
    const appVersion = typeof payload.appVersion === "string" ? payload.appVersion.trim() : "";
    if (!SEMVER_3_RE.test(appVersion)) {
      throw new HubError(400, "appVersion must be a 3-component semantic version (e.g. 1.0.0).");
    }
    const packageId = typeof payload.packageId === "string" && payload.packageId.trim()
      ? payload.packageId.trim()
      : `local.${slug}`;
    if (!PACKAGE_ID_RE.test(packageId) || packageId.length > 128) {
      throw new HubError(400, "Invalid packageId.");
    }
    const requires = Array.isArray(payload.requires)
      ? payload.requires.filter((item) => typeof item === "string" && item.length > 0 && item.length <= 64)
      : [];
    if (requires.length > 16) throw new HubError(400, "Too many required capabilities.");

    if (typeof payload.html !== "string" || payload.html.length === 0) {
      throw new HubError(400, "html must be a non-empty UTF-8 string.");
    }
    const htmlBuf = Buffer.from(payload.html, "utf8");
    if (htmlBuf.byteLength > RELEASE_BOUNDS.htmlBytes) {
      throw new HubError(413, "index.html exceeds 512 KiB limit.");
    }

    let queriesText;
    if (payload.queries === undefined || payload.queries === null) {
      queriesText = defaultQueriesJson();
    } else if (typeof payload.queries === "string") {
      try { JSON.parse(payload.queries); } catch { throw new HubError(400, "queries must be valid JSON."); }
      queriesText = payload.queries;
    } else if (typeof payload.queries === "object" && !Array.isArray(payload.queries)) {
      queriesText = `${JSON.stringify(payload.queries, null, 2)}\n`;
    } else {
      throw new HubError(400, "queries must be a JSON object or JSON string.");
    }
    const queriesBuf = Buffer.from(queriesText, "utf8");
    if (queriesBuf.byteLength > RELEASE_BOUNDS.queriesBytes) {
      throw new HubError(413, "queries.json exceeds 64 KiB limit.");
    }

    const htmlSha256 = sha256Hex(htmlBuf);
    const queriesSha256 = sha256Hex(queriesBuf);
    let sourceCommit;
    if (typeof payload.sourceCommit === "string" && payload.sourceCommit.trim()) {
      sourceCommit = payload.sourceCommit.trim().toLowerCase();
      if (!COMMIT_SHA_RE.test(sourceCommit)) {
        throw new HubError(400, "sourceCommit must be a 40-character lowercase hex SHA.");
      }
    } else {
      sourceCommit = deterministicSourceCommit(packageId, appVersion, htmlSha256, queriesSha256, requires);
    }

    const manifest = {
      formatVersion: 1,
      packageId,
      appVersion,
      sourceCommit,
      requires,
      artifacts: {
        "index.html": { bytes: htmlBuf.byteLength, sha256: htmlSha256 },
        "queries.json": { bytes: queriesBuf.byteLength, sha256: queriesSha256 },
      },
    };
    const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    if (manifestBuf.byteLength > RELEASE_BOUNDS.manifestBytes) {
      throw new HubError(413, "manifest.json exceeds 16 KiB limit.");
    }

    const finalDir = this.versionDir(slug, appVersion);
    if (existsSync(finalDir)) {
      throw new HubError(409, `Release ${releaseTagFor(slug, appVersion)} already exists. Bump appVersion to publish a new release.`);
    }

    const parentDir = this.slugDir(slug);
    mkdirSync(parentDir, { recursive: true });
    const tmpDir = join(parentDir, `.staging-${appVersion}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    mkdirSync(tmpDir, { recursive: true });
    try {
      writeFileSync(join(tmpDir, "manifest.json"), manifestBuf);
      writeFileSync(join(tmpDir, "index.html"), htmlBuf);
      writeFileSync(join(tmpDir, "queries.json"), queriesBuf);
      writeFileSync(join(tmpDir, "meta.json"), `${JSON.stringify({
        publishedAt: new Date().toISOString(),
        notes: typeof payload.notes === "string" ? payload.notes.slice(0, 2000) : undefined,
      }, null, 2)}\n`);
      renameSync(tmpDir, finalDir);
    } catch (error) {
      rmSync(tmpDir, { recursive: true, force: true });
      throw error;
    }

    return {
      tagName: releaseTagFor(slug, appVersion),
      manifest,
    };
  }
}
