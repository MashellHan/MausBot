import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { AppDocs } from "../app-docs.ts";
import { createMiniAppHubServer } from "../../infra/mini-app-hub/src/server.mjs";
import {
  buildPortableQueriesFile,
  checkLocalHubHealth,
  HttpMiniAppReleaseReader,
  normalizeLocalHubUrl,
} from "./local-hub.ts";
import { MiniApps, type MiniAppActor } from "./registry.ts";
import { MiniAppReleaseSource } from "./release-source.ts";

const OWNER: MiniAppActor = { writeAllowed: true, assertActive: () => undefined, canBind: () => true };
const BOT: MiniAppActor = { botId: "bot-1", writeAllowed: true, assertActive: () => undefined, canBind: () => false };

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function startTestHub(options: { authToken?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-mini-app-hub-test-"));
  const { server, store } = createMiniAppHubServer({ dataDir: dir, authToken: options.authToken ?? "" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const hubUrl = `http://127.0.0.1:${port}`;
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  return { hubUrl, dir, store, server };
}

function createTestRegistry(fallbackReader?: MiniAppReleaseSource) {
  const dir = mkdtempSync(join(tmpdir(), "omb-mini-apps-reg-test-"));
  const db = new DatabaseSync(join(dir, "app.db"));
  const docs = new AppDocs(join(dir, "docs"));
  const apps = new MiniApps({
    docs,
    data: {
      validateBinding: async () => undefined,
      readNamed: async () => ({ rows: [], columns: [], nextCursor: null, truncated: false, totalRows: 0 }),
      listDatasets: async () => [],
    },
    validPublisher: () => true,
    access: {
      database: () => db,
      write: (fn) => fn(db),
    },
    releaseSource: fallbackReader ?? new MiniAppReleaseSource({
      reader: {
        listReleases: async () => [],
        viewRelease: async () => null,
        readAsset: async () => { throw new Error("unexpected github read"); },
      },
    }),
  });
  apps.initialize();
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { apps, db, docs };
}

describe("Local Docker Mini App Release Hub", () => {
  it("validates Local Hub URLs and blocks unsafe hosts or credentials", () => {
    expect(normalizeLocalHubUrl("http://127.0.0.1:8788/")).toBe("http://127.0.0.1:8788");
    expect(normalizeLocalHubUrl("http://localhost:8788/hub/")).toBe("http://localhost:8788/hub");
    expect(normalizeLocalHubUrl("http://192.168.1.42:8788")).toBe("http://192.168.1.42:8788");
    expect(normalizeLocalHubUrl("http://nas.ts.net:8788")).toBe("http://nas.ts.net:8788");
    expect(normalizeLocalHubUrl("https://hub.example.com/releases/")).toBe("https://hub.example.com/releases");

    for (const bad of [
      "ftp://127.0.0.1:8788",
      "http://user:pass@127.0.0.1:8788",
      "http://127.0.0.1:8788/?foo=bar",
      "http://169.254.169.254/latest/meta-data",
      "http://public.example.com:8788",
      "not-a-url",
    ]) {
      expect(() => normalizeLocalHubUrl(bad), bad).toThrow();
    }
  });

  it("enforces Bearer authentication and reports health accurately", async () => {
    const { hubUrl } = await startTestHub({ authToken: "secret-hub-token" });

    const missingAuth = await checkLocalHubHealth({ hubUrl });
    expect(missingAuth.ok).toBe(false);
    expect(missingAuth.authRequired).toBe(true);
    expect(missingAuth.error).toMatch(/Authentication failed/i);

    const wrongAuth = await checkLocalHubHealth({ hubUrl, token: "wrong-token" });
    expect(wrongAuth.ok).toBe(false);

    const validAuth = await checkLocalHubHealth({ hubUrl, token: "secret-hub-token" });
    expect(validAuth).toMatchObject({
      ok: true,
      hubUrl,
      service: "mausbot-mini-app-hub",
      protocolVersion: 1,
      authRequired: true,
      appCount: 0,
    });
  });

  it("supports end-to-end local Docker hub publish, update check, verified upgrade, rollback, and switching back to GitHub", async () => {
    const { hubUrl, store } = await startTestHub({ authToken: "local-dev-token" });
    const { apps } = createTestRegistry();

    // Default release source is GitHub.
    expect(apps.releaseSourceConfig(OWNER)).toEqual({
      mode: "github",
      hubUrl: null,
      hasToken: false,
    });

    // Bot actors cannot read or modify release source config or publish releases.
    expect(() => apps.releaseSourceConfig(BOT)).toThrow(/workspace owner/i);
    expect(() => apps.setReleaseSourceConfig(BOT, { mode: "local-hub", hubUrl })).toThrow(/workspace owner/i);

    // Switch to Local Docker Hub mode.
    const saved = apps.setReleaseSourceConfig(OWNER, {
      mode: "local-hub",
      hubUrl: `${hubUrl}/`,
      token: "local-dev-token",
    });
    expect(saved).toEqual({ mode: "local-hub", hubUrl, hasToken: true });
    expect(apps.releaseSourceConfig(OWNER)).toEqual({ mode: "local-hub", hubUrl, hasToken: true });

    // Health check uses stored URL and token when omitted.
    const health = await apps.checkReleaseHubHealth(OWNER, {});
    expect(health.ok).toBe(true);

    // Create a custom local Mini App (no GitHub repo required).
    const v1Html = "<!doctype html><html><body><h1>Tracker v1</h1></body></html>";
    const created = await apps.publish(OWNER, {
      requestKey: "create-tracker",
      expectedRevision: 0,
      slug: "my-tracker",
      title: "My Tracker",
      description: "Personal local tracker",
      html: v1Html,
      bindings: [],
    });

    // Publish v1.0.0 directly to the Local Docker Hub.
    const pub1 = await apps.publishReleaseToHub(OWNER, created.app.id, { appVersion: "1.0.0", notes: "Initial local release" });
    expect(pub1.tagName).toBe("mini-app/my-tracker/v1.0.0");
    expect(pub1.manifest.packageId).toBe("local.my-tracker");
    expect(pub1.app.release?.appVersion).toBe("1.0.0");
    expect(pub1.app.release?.packageId).toBe("local.my-tracker");

    // Duplicate version publish is rejected (immutable releases).
    await expect(apps.publishReleaseToHub(OWNER, created.app.id, { appVersion: "1.0.0" })).rejects.toMatchObject({ status: 409 });

    // Current version reports up-to-date.
    const checkCurrent = await apps.checkUpdate(OWNER, created.app.id);
    expect(checkCurrent).toEqual({ installedVersion: "1.0.0", status: "current", available: null });

    // Publish v1.1.0 to the hub (simulating local Docker build / CI / CLI release).
    const v2Html = "<!doctype html><html><body><h1>Tracker v1.1</h1></body></html>";
    const pub2 = store.publishRelease("my-tracker", {
      appVersion: "1.1.0",
      packageId: "local.my-tracker",
      html: v2Html,
      queries: buildPortableQueriesFile([]),
    });

    // MausBot detects the new release via the exact same MiniAppReleaseSource verifier.
    const checkAvail = await apps.checkUpdate(OWNER, created.app.id);
    expect(checkAvail).toEqual({
      installedVersion: "1.0.0",
      status: "available",
      available: { appVersion: "1.1.0", sourceCommit: pub2.manifest.sourceCommit },
    });

    // Apply verified upgrade from the Local Docker Hub.
    const upgraded = await apps.applyUpdate(OWNER, created.app.id, {
      requestKey: "upgrade-1-1-0",
      expectedRevision: pub1.app.revision,
      appVersion: "1.1.0",
      sourceCommit: pub2.manifest.sourceCommit,
    });
    expect(upgraded.app.release?.appVersion).toBe("1.1.0");
    expect(apps.document(OWNER, created.app.id).html).toBe(v2Html);

    // Roll back cleanly to v1.0.0 template.
    const rolledBack = await apps.rollback(OWNER, created.app.id, {
      requestKey: "rollback-1-0-0",
      expectedRevision: upgraded.app.revision,
      templateVersion: pub1.app.templateVersion,
    });
    expect(rolledBack.app.release?.appVersion).toBe("1.0.0");
    expect(apps.document(OWNER, created.app.id).html).toBe(v1Html);

    // Switching back to GitHub preserves hubUrl and clears token only when explicitly requested.
    const backToGh = apps.setReleaseSourceConfig(OWNER, { mode: "github" });
    expect(backToGh).toEqual({ mode: "github", hubUrl, hasToken: true });
    const cleared = apps.setReleaseSourceConfig(OWNER, { mode: "github", token: null });
    expect(cleared).toEqual({ mode: "github", hubUrl, hasToken: false });
  });

  it("reads releases through HttpMiniAppReleaseReader and rejects missing assets cleanly", async () => {
    const { hubUrl, store } = await startTestHub();
    store.publishRelease("demo-app", {
      appVersion: "0.2.0",
      packageId: "local.demo-app",
      html: "<!doctype html><html><body>Demo</body></html>",
    });

    const reader = new HttpMiniAppReleaseReader({ hubUrl });
    const list = await reader.listReleases(hubUrl, "demo-app");
    expect(list).toHaveLength(1);
    expect(list[0]?.tagName).toBe("mini-app/demo-app/v0.2.0");

    const view = await reader.viewRelease(hubUrl, "mini-app/demo-app/v0.2.0");
    expect(view?.assets.map((a) => a.name)).toEqual(["manifest.json", "index.html", "queries.json"]);
    expect(await reader.viewRelease(hubUrl, "mini-app/demo-app/v9.9.9")).toBeNull();

    const htmlBytes = await reader.readAsset(hubUrl, "mini-app/demo-app/v0.2.0", "index.html", 64 * 1024);
    expect(Buffer.from(htmlBytes).toString("utf8")).toContain("Demo");
  });
});
