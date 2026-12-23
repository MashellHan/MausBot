import { mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MiniAppDataBinding } from "../shared/mini-app-data.ts";
import { isAiDailyMiniApp } from "../shared/mini-app-release-packages.ts";
import type { MiniAppPublish, MiniAppSummary } from "../shared/mini-apps.ts";
import { AppDocs } from "./app-docs.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { json, readBody } from "./harness/http.ts";
import { applicationDatabase, closeMessageDb } from "./message-db.ts";
import { MiniApps, type MiniAppActor } from "./mini-apps/registry.ts";
import type { RequestAuth } from "./request-auth.ts";
import { dispatchRoutes } from "./routes/table.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./routes/threads.ts";
import { Store } from "./store.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const servers: Server[] = [];

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  closeMessageDb();
});

async function serveThreads(store: Store): Promise<string> {
  const deps = {
    store,
    userName: () => "Milind",
    viewerFor: () => ({}),
    visibleTo: () => ({ bot: () => true, group: () => true }),
    workspaceAccess: () => null,
    desktopMutationToken: () => undefined,
    companionMutationToken: () => undefined,
    cliOwnerToken: () => undefined,
  } as unknown as ThreadRouteDeps;
  const routes = [createThreadRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { error: "not found" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("#3034 server thread export contract boundaries", () => {
  it("strips HTML-entity-encoded & Windows backslash paths, fences backtick names, and masks nested secret keys", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const inlineToken = "sk-proj-InlineExportSecret1234567890ab";
    const nestedApiKey = "sk-live-DeepNestedSecretKey1234567890";

    store.appendMessage(bot.threadId, {
      role: "user", kind: "text", sender: { id: "ada", name: "Ada" },
      text: [
        `Check ${inlineToken}`,
        '<attached-file path="C:\\Users\\owner\\Private&amp;Docs\\q4&quot;report.pdf" name="Q4&lt;draft&gt;`1`.pdf" />',
        '<attached-image path="D:\\temp\\shots\\win`shot.png" />',
      ].join("\n"),
      attachments: [{ kind: "file", path: "C:\\secret\\dir\\``double-backtick``.csv", name: "``double-backtick``.csv", mime: "text/csv" }],
    });
    store.appendMessage(bot.threadId, {
      role: "bot", kind: "text", text: "Nested metadata",
      card: { title: "Card", subtitle: "Sub", options: ["Ok"], answered: "Ok", apiKey: nestedApiKey } as unknown as NonNullable<Parameters<Store["appendMessage"]>[1]["card"]>,
    });

    const base = await serveThreads(store);
    const md = await (await fetch(`${base}/api/threads/${bot.threadId}/export?format=markdown`)).text();
    expect(md).not.toContain(inlineToken);
    expect(md).not.toContain("C:\\Users\\owner");
    expect(md).not.toContain("D:\\temp\\shots");
    expect(md).toContain("Attachment: ``Q4<draft>`1`.pdf``");
    expect(md).toContain("Attachment: ``win`shot.png``");
    expect(md).toContain("Attachment: ``` ``double-backtick``.csv ```");

    const rawJson = await (await fetch(`${base}/api/threads/${bot.threadId}/export?format=json`)).text();
    expect(rawJson).not.toContain(inlineToken);
    expect(rawJson).not.toContain(nestedApiKey);
    expect(rawJson).not.toContain("C:\\Users\\owner");
    expect(rawJson).not.toContain("D:\\temp\\shots");
    const parsed = JSON.parse(rawJson) as { messages: Array<Record<string, unknown>> };
    expect(parsed.messages[0]?.text).toContain("[attachment: Q4<draft>`1`.pdf]");
    expect(parsed.messages[0]?.text).toContain("[attachment: win`shot.png]");
    expect((parsed.messages[1]?.card as Record<string, unknown>)?.apiKey).toMatch(/^«redacted \d+ chars»$/);
  });

  it("exports group threads (botId undefined) with secret redaction, closed unclosed fences, and no private paths", async () => {
    const store = new Store(() => sonnet);
    const ada = store.createBot({ name: "Ada" }, { seedMessages: false });
    const ben = store.createBot({ name: "Ben" }, { seedMessages: false });
    const group = store.createGroup("Ops Room", [ada.id, ben.id], false);
    const groupSecret = "ghp_GroupThreadSecretToken1234567890";

    store.appendMessage(group.threadId, {
      role: "user",
      kind: "text",
      sender: { id: "u1", name: "Milind" },
      text: `\`\`\`ts\nconst token = "${groupSecret}";\n<attached-file path="/private/group/uploads/plan.md" />`,
    });
    store.appendMessage(group.threadId, { role: "bot", kind: "text", from: { botId: ada.id, name: "Ada", color: "blue" }, text: `Handled ${groupSecret}` });

    const base = await serveThreads(store);
    const md = await (await fetch(`${base}/api/threads/${group.threadId}/export?format=markdown`)).text();
    expect(md).not.toContain(groupSecret);
    expect(md).not.toContain("/private/group/uploads");
    expect(md).toContain("```ts\nconst token = \"«redacted");
    expect(md).toContain("\n```");
    expect(md).toContain("Attachment: `plan.md`");
    expect(md).toContain("**Ada:**");

    const rawJson = await (await fetch(`${base}/api/threads/${group.threadId}/export?format=json`)).text();
    expect(rawJson).not.toContain(groupSecret);
    expect(rawJson).not.toContain("/private/group/uploads");
    const parsed = JSON.parse(rawJson) as { name: string; threadId: string; messages: Array<{ text?: string }> };
    expect(parsed).toMatchObject({ name: "New task", threadId: group.threadId });
    expect(parsed.messages[0]?.text).toContain("[attachment: plan.md]");
  });
});

describe("#3050 ai-daily Mini App server contract boundaries", () => {
  const DATASET = "7c39027b-cbb0-461a-aec8-0d7b6e553ec6";
  const binding: MiniAppDataBinding = {
    id: "editions",
    datasetId: DATASET,
    source: { schema: "main", table: "editions" },
    fields: { id: { column: "id", sourceType: "VARCHAR", as: "text" } },
    queries: { latest: { kind: "rows", columns: ["id"], parameters: {}, filters: [], orderBy: [], pageSize: 5 } },
  };
  const owner: MiniAppActor = { writeAllowed: true, assertActive: () => undefined, canBind: () => true };
  const publication = (extra: Partial<MiniAppPublish> = {}): MiniAppPublish => ({
    requestKey: "ai-daily-req",
    expectedRevision: 0,
    slug: "ai-daily",
    title: "AI Daily",
    description: "Digest",
    html: "<p>AI Daily</p>",
    bindings: [binding],
    ...extra,
  });
  const validRelease = {
    packageId: "mashellhan.ai-daily",
    appVersion: "1.0.0",
    sourceCommit: "a".repeat(40),
    tag: "mini-app/ai-daily/v1.0.0",
    requires: [] as string[],
    htmlSha256: "b".repeat(64),
    htmlBytes: 128,
    queriesSha256: "c".repeat(64),
    queriesBytes: 64,
  };

  it("enforces isAiDailyMiniApp & requireGithubActivity eligibility boundaries", async () => {
    const baseApp: MiniAppSummary = {
      id: "app-1", slug: "ai-daily", title: "AI Daily", description: "Digest", status: "active",
      revision: 1, templateVersion: 1, publisherBotIds: [], createdAt: 1, updatedAt: 1,
    };
    expect(isAiDailyMiniApp(baseApp)).toBe(true);
    expect(isAiDailyMiniApp({ ...baseApp, slug: "renamed", release: validRelease })).toBe(true);
    expect(isAiDailyMiniApp({ ...baseApp, status: "archived" })).toBe(false);
    expect(isAiDailyMiniApp({ ...baseApp, dashboard: { kind: "usage", renderer: "native", htmlRole: "fallback-only", editableFields: ["title", "description"], resources: ["usage"] } })).toBe(false);
    expect(isAiDailyMiniApp({ ...baseApp, nativeKind: "hongguo" })).toBe(false);
    expect(isAiDailyMiniApp({ ...baseApp, shippedTemplateKind: "x_ai_digest" })).toBe(false);
    expect(isAiDailyMiniApp({ ...baseApp, release: { ...validRelease, packageId: "mashellhan.spoofed" } })).toBe(false);
    expect(isAiDailyMiniApp({ ...baseApp, release: { ...validRelease, requires: ["daily-x-site-v1"] } })).toBe(false);

    const apps = new MiniApps({
      docs: new AppDocs(join(DATA_DIR, "app-docs")),
      data: {
        validateBinding: vi.fn(async () => undefined),
        readNamed: vi.fn(async () => ({ columns: [], rows: [], revision: 1 })),
        listDatasets: vi.fn(async () => [{ datasetId: DATASET, storeId: "store", revision: 1 }]),
      },
      validPublisher: () => true,
    });
    const created = await apps.publish(owner, publication());
    expect(apps.requireGithubActivity(owner, created.app.id, 1).id).toBe(created.app.id);

    const setRelease = applicationDatabase().prepare("UPDATE mini_apps SET release_provenance = ? WHERE id = ?");
    setRelease.run(JSON.stringify(validRelease), created.app.id);
    expect(apps.requireGithubActivity(owner, created.app.id, 1).id).toBe(created.app.id);
    setRelease.run(JSON.stringify({ ...validRelease, requires: ["github-activity-site-v1"] }), created.app.id);
    expect(() => apps.requireGithubActivity(owner, created.app.id, 1)).toThrow("no GitHub Activity media grant");
    setRelease.run(JSON.stringify({ ...validRelease, packageId: "mashellhan.other" }), created.app.id);
    expect(() => apps.requireGithubActivity(owner, created.app.id, 1)).toThrow("no GitHub Activity media grant");
    setRelease.run(null, created.app.id);
    apps.archive(owner, created.app.id, { requestKey: "arch", expectedRevision: 1 });
    expect(() => apps.requireGithubActivity(owner, created.app.id, 2)).toThrow("archived");
  });
});
