export const LEGACY_MINI_APP_IDS = {
  mojo: "01d8d54b-5b1c-4e8d-be21-e60aa6e42fc7",
  x_ai_digest: "5a22c351-114d-4b01-bf2d-216f187ae79b",
  github_activity: "0643df6c-24ea-4076-87b6-572d3637a4d9",
} as const;

const packages = {
  "agent-team": { releaseSlug: "agent-team", capability: "agent-team-v1" },
  usage: { releaseSlug: "work-tracker", capability: "usage-v1" },
  hongguo: { releaseSlug: "hongguo", capability: "hongguo-v1" },
  mojo: { releaseSlug: "mojo", capability: "mojo-poetry-v1" },
  x_ai_digest: { releaseSlug: "x-ai-digest", capability: "daily-x-site-v1" },
  github_activity: { releaseSlug: "github-activity", capability: "github-activity-site-v1" },
  bookkeeping: { releaseSlug: "bookkeeping", capability: null },
} as const;

export const AI_DAILY_MINI_APP_SLUG = "ai-daily";
export const AI_DAILY_MINI_APP_PACKAGE_ID = `mashellhan.${AI_DAILY_MINI_APP_SLUG}`;

export const PUBLISHED_CUSTOM_MINI_APP_RELEASE_SLUGS = [
  "boji-health-history",
  "ashare-paper-portfolio",
  "knowledge-base",
  AI_DAILY_MINI_APP_SLUG,
] as const;

export type MiniAppReleaseKind = keyof typeof packages;

export function miniAppReleasePackage(kind: MiniAppReleaseKind) {
  const { releaseSlug, capability } = packages[kind];
  return { packageId: `mashellhan.${releaseSlug}`, releaseSlug, capability };
}

export const MINI_APP_RELEASE_PACKAGE_PREFIX = "mashellhan.";
export const MINI_APP_LOCAL_HUB_PACKAGE_PREFIX = "local.";
export const MINI_APP_RELEASE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

const BUILT_IN_RELEASE_SLUGS = new Set<string>(Object.values(packages).map((entry) => entry.releaseSlug));
const PUBLISHED_CUSTOM_RELEASE_SLUGS = new Set<string>(PUBLISHED_CUSTOM_MINI_APP_RELEASE_SLUGS);

export function isValidMiniAppReleaseSlug(slug: string): boolean {
  return MINI_APP_RELEASE_SLUG_RE.test(slug);
}

/**
 * Parses a trusted custom release packageId (`mashellhan.<slug>`) belonging to
 * `MashellHan/mymausbotminiapps`. Built-in slugs must still resolve via their
 * explicit built-in identity rather than custom package provenance.
 */
export function parseTrustedCustomReleasePackageId(packageId: string): { packageId: string; releaseSlug: string } | null {
  if (!packageId.startsWith(MINI_APP_RELEASE_PACKAGE_PREFIX)) return null;
  const releaseSlug = packageId.slice(MINI_APP_RELEASE_PACKAGE_PREFIX.length);
  if (!isValidMiniAppReleaseSlug(releaseSlug) || BUILT_IN_RELEASE_SLUGS.has(releaseSlug)) return null;
  return { packageId, releaseSlug };
}

/**
 * Resolves a known published custom release package in `MashellHan/mymausbotminiapps`
 * by exact safe slug for first-time adoption when no `release` provenance is recorded yet.
 */
export function publishedCustomMiniAppReleasePackage(slug: string): { packageId: string; releaseSlug: string } | null {
  if (!isValidMiniAppReleaseSlug(slug) || !PUBLISHED_CUSTOM_RELEASE_SLUGS.has(slug)) return null;
  return { packageId: `${MINI_APP_RELEASE_PACKAGE_PREFIX}${slug}`, releaseSlug: slug };
}

/**
 * Parses a local Docker hub release packageId (`local.<slug>`) for custom Mini Apps
 * published without a GitHub repository.
 */
export function parseLocalHubReleasePackageId(packageId: string): { packageId: string; releaseSlug: string } | null {
  if (!packageId.startsWith(MINI_APP_LOCAL_HUB_PACKAGE_PREFIX)) return null;
  const releaseSlug = packageId.slice(MINI_APP_LOCAL_HUB_PACKAGE_PREFIX.length);
  if (!isValidMiniAppReleaseSlug(releaseSlug) || BUILT_IN_RELEASE_SLUGS.has(releaseSlug)) return null;
  return { packageId, releaseSlug };
}

export function isBuiltInMiniAppReleaseSlug(slug: string): boolean {
  return BUILT_IN_RELEASE_SLUGS.has(slug);
}

export function matchesCustomMiniAppReleasePackage(expectedPackageId: string, release: {
  packageId: string;
  requires: readonly string[];
} | null | undefined): boolean {
  const valid = parseTrustedCustomReleasePackageId(expectedPackageId) !== null
    || parseLocalHubReleasePackageId(expectedPackageId) !== null;
  return valid
    && release?.packageId === expectedPackageId
    && release.requires.length === 0;
}

export function matchesMiniAppReleasePackage(kind: MiniAppReleaseKind, release: {
  packageId: string;
  requires: readonly string[];
} | null | undefined): boolean {
  const { packageId, capability } = miniAppReleasePackage(kind);
  return release?.packageId === packageId && (capability === null
    ? release.requires.length === 0 : release.requires.length === 1 && release.requires[0] === capability);
}

export function isAiDailyMiniApp(app: {
  status: string;
  slug: string;
  dashboard?: unknown;
  dashboardIdentity?: unknown;
  nativeKind?: unknown;
  nativeIdentity?: unknown;
  shippedTemplateKind?: unknown;
  release?: { packageId: string; requires: readonly string[] } | null;
} | null | undefined): boolean {
  if (!app || app.status !== "active" || app.dashboard || app.dashboardIdentity
    || app.nativeKind || app.nativeIdentity || app.shippedTemplateKind) {
    return false;
  }
  if (app.release) {
    return matchesCustomMiniAppReleasePackage(AI_DAILY_MINI_APP_PACKAGE_ID, app.release);
  }
  return app.slug === AI_DAILY_MINI_APP_SLUG;
}
