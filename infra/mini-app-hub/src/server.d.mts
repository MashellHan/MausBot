import type { Server } from "node:http";

export interface LocalHubPublishedRelease {
  tagName: string;
  manifest: {
    schemaVersion: 1;
    packageId: string;
    appVersion: string;
    sourceCommit: string;
    requires: string[];
    assets: Record<string, { sha256: string; bytes: number }>;
  };
}

export interface LocalHubReleaseStoreHandle {
  publishRelease(
    slug: string,
    payload: {
      appVersion: string;
      packageId?: string;
      html: string;
      queries?: unknown;
      requires?: string[];
      sourceCommit?: string;
      notes?: string;
    },
  ): LocalHubPublishedRelease;
}

export function createMiniAppHubServer(options?: {
  dataDir?: string;
  authToken?: string;
  maxBodyBytes?: number;
}): {
  server: Server;
  store: LocalHubReleaseStoreHandle;
};
