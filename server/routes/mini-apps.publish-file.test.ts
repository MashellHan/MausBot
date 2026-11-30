import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMiniAppsInternalRoutes } from "./mini-apps.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeContext(body: unknown, folders: { roots: string[]; vmWorkspace: string | null }) {
  let status = 0;
  let payload: unknown;
  const publish = vi.fn(async (_actor: unknown, publication: unknown, appId?: string) => ({
    app: { id: appId ?? "app-1", revision: 2 },
    publication,
  }));
  const handler = createMiniAppsInternalRoutes({
    apps: { publish } as never,
    data: { promoteForBot: vi.fn(async () => ({ datasetId: "ds-1" })) } as never,
    reports: {} as never,
    routines: () => null,
    localEnabled: () => true,
    bots: () => [{ id: "bot-1", name: "Bot", toolScope: undefined }],
  });
  const run = () => handler({
    method: "POST",
    path: "/api/internal/mini-apps/publish",
    res: {} as never,
    json: (_res, code, data) => { status = code; payload = data; },
    botId: "bot-1",
    threadId: "thread-1",
    readBody: async () => body,
    requireActive: () => {},
    writeAllowed: () => true,
    folders: async () => folders,
  });
  return { run, publish, result: () => ({ status, payload }) };
}

describe("mini_app_publish file-backed loading", () => {
  it("loads publication.html_file from inside the bot workspace", async () => {
    const root = mkdtempSync(join(tmpdir(), "omb-miniapp-pub-"));
    tempDirs.push(root);
    const htmlPath = join(root, "dashboard.html");
    writeFileSync(htmlPath, "<!doctype html><html><body><h1>ECharts</h1></body></html>", "utf8");

    const ctx = makeContext({
      publication: {
        requestKey: "pub-html-file-1",
        expectedRevision: 0,
        slug: "health-echarts",
        title: "健康",
        description: "File-backed HTML",
        html_file: "dashboard.html",
        bindings: [],
      },
    }, { roots: [root], vmWorkspace: null });
    await ctx.run();

    expect(ctx.result().status).toBe(200);
    expect(ctx.publish).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "bot-1" }),
      expect.objectContaining({
        slug: "health-echarts",
        title: "健康",
        html: "<!doctype html><html><body><h1>ECharts</h1></body></html>",
      }),
      undefined,
    );
  });

  it("loads publication.publication_file JSON and allows inline overrides", async () => {
    const root = mkdtempSync(join(tmpdir(), "omb-miniapp-pub-"));
    tempDirs.push(root);
    const jsonPath = join(root, "payload.json");
    writeFileSync(jsonPath, JSON.stringify({
      requestKey: "pub-json-1",
      expectedRevision: 3,
      slug: "boji-health-history",
      title: "健康",
      description: "Full bundle",
      html: "<!doctype html><main>Bundle</main>",
      bindings: [],
      icon: { kind: "preset", name: "activity", tone: "#10b981" },
    }), "utf8");

    const ctx = makeContext({
      app_id: "8ef63607-efc9-40f6-8ef9-bed75663daac",
      publication: {
        publication_file: jsonPath,
        requestKey: "pub-json-override-2",
      },
    }, { roots: [root], vmWorkspace: null });
    await ctx.run();

    expect(ctx.result().status).toBe(200);
    expect(ctx.publish).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "bot-1" }),
      expect.objectContaining({
        requestKey: "pub-json-override-2",
        expectedRevision: 3,
        title: "健康",
        html: "<!doctype html><main>Bundle</main>",
        icon: { kind: "preset", name: "activity", tone: "#10b981" },
      }),
      "8ef63607-efc9-40f6-8ef9-bed75663daac",
    );
  });

  it("refuses files outside the bot working folders", async () => {
    const root = mkdtempSync(join(tmpdir(), "omb-miniapp-pub-"));
    const outside = mkdtempSync(join(tmpdir(), "omb-miniapp-outside-"));
    tempDirs.push(root, outside);
    const secretHtml = join(outside, "leak.html");
    writeFileSync(secretHtml, "<p>outside</p>", "utf8");

    const ctx = makeContext({
      publication: {
        requestKey: "pub-outside-1",
        expectedRevision: 0,
        slug: "outside-test",
        title: "Outside",
        description: "",
        html_file: secretHtml,
        bindings: [],
      },
    }, { roots: [root], vmWorkspace: null });
    await ctx.run();

    expect(ctx.result().status).toBe(403);
    expect(ctx.publish).not.toHaveBeenCalled();
  });

  it("rejects non-html extensions for html_file", async () => {
    const root = mkdtempSync(join(tmpdir(), "omb-miniapp-pub-"));
    tempDirs.push(root);
    mkdirSync(join(root, "sub"), { recursive: true });
    const txtPath = join(root, "sub", "notes.txt");
    writeFileSync(txtPath, "plain text", "utf8");

    const ctx = makeContext({
      publication: {
        requestKey: "pub-ext-1",
        expectedRevision: 0,
        slug: "ext-test",
        title: "Ext",
        description: "",
        html_file: "sub/notes.txt",
        bindings: [],
      },
    }, { roots: [root], vmWorkspace: null });
    await ctx.run();

    expect(ctx.result().status).toBe(400);
    expect(ctx.publish).not.toHaveBeenCalled();
  });
});
