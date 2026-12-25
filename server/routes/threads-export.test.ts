import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { WIDGET_SAMPLES } from "../../shared/widget-samples.ts";
import { ATTACHMENTS_DIR } from "../attachments.ts";
import { createAgentCard, prepareWidgetPress } from "../chat-widgets.ts";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store } from "../store.ts";
import { dispatchRoutes } from "./table.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./threads.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const servers: Server[] = [];

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serve(store: Store): Promise<string> {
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
    try {
      const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      if (!handled) json(res, 404, { from: "inline routes" });
    } catch (error) {
      json(res, 500, { error: String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("GET /api/threads/:id/export", () => {
  it("exports a widget as its text fallback, between the lines around it", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "What is open?" });
    const shown = createAgentCard({ store, bot, threadId: bot.threadId, input: { tool: "show_widget", widget: WIDGET_SAMPLES.pullRequests } });
    if (!shown.ok) throw new Error(shown.error);
    const press = prepareWidgetPress(store, bot.threadId, { messageId: shown.messageId, ref: "confirm" }, undefined);
    if (!press.ok) throw new Error(press.error);
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: press.text, replyToId: press.messageId });
    press.settle();
    const base = await serve(store);

    const markdown = await fetch(`${base}/api/threads/${bot.threadId}/export`);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(markdown.headers.get("x-content-type-options")).toBe("nosniff");
    expect(markdown.headers.get("cache-control")).toBe("private, no-store");
    expect((await markdown.text()).split("\n").slice(2)).toEqual([
      "**Milind:**", "", "What is open?", "",
      "**Scout:**", "",
      "**Pull requests** · mausbot-mobile · 3 open",
      "- iOS: mid-turn steer · #750 · 4 files · passed 2h ago · Ready",
      "- Android: thread pin parity · #739 · 2 files · passed 5h ago · Ready",
      "- iOS: file links, send, attach · #719 · 9 files · 1 test failing · Failing",
      "[Merge the two ready] [Fix #719 first]",
      "",
      "**Milind:**", "", "Merge the two ready", "",
    ]);

    const jsonRes = await fetch(`${base}/api/threads/${bot.threadId}/export?format=json`);
    expect(jsonRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(jsonRes.headers.get("cache-control")).toBe("private, no-store");
    const exported = await jsonRes.json() as { messages: Array<Record<string, any>> };
    expect(exported.messages.map((message) => message.kind)).toEqual(["text", "widget", "text"]);
    expect(exported.messages[1]).toMatchObject({ id: shown.messageId, widget: { v: 1, root: { type: "ListView", title: "Pull requests" }, settled: { ref: "confirm", label: "Merge the two ready", tone: "confirm" } } });
    expect(exported.messages[2]).toMatchObject({ replyToId: shown.messageId });
  });

  it("allowlists inline image MIME types and hardens response headers on /api/threads/:tid/messages/:mid/image", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const pngId = store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: Buffer.from("png").toString("base64"), mime: "image/png" }).id;
    const svgId = store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: Buffer.from("<svg/>").toString("base64"), mime: "image/svg+xml" }).id;
    const base = await serve(store);

    const pngRes = await fetch(`${base}/api/threads/${bot.threadId}/messages/${pngId}/image`);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-type")).toBe("image/png");
    expect(pngRes.headers.get("content-disposition")).toBeNull();
    expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pngRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(pngRes.headers.get("cross-origin-resource-policy")).toBe("same-origin");

    const svgRes = await fetch(`${base}/api/threads/${bot.threadId}/messages/${svgId}/image`);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(svgRes.headers.get("content-disposition")).toBe("attachment");
    expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(svgRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(svgRes.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });

  it("redacts secrets and strips private storage paths in both markdown and json exports", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const apiKey = "sk-proj-ExportSecretKey1234567890abcd";
    const bearer = "Bearer ExportBearerToken9876543210xyz";
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.SignaturePart1234567890";
    const audioSecret = "ghp_VoiceTranscriptSecret1234567890";
    const cardSecret = "sk-ant-CardSecret1234567890abcdef";
    const toolSecret = "xoxb-ToolSummarySecret1234567890";
    const secretCardVal = "sk-live-SecretCardField1234567890";

    store.appendMessage(bot.threadId, {
      role: "user",
      kind: "text",
      sender: { id: "ada", name: "Ada" },
      text: [
        `Use ${apiKey}, ${bearer}, and ${jwt}.`,
        "```ts",
        "const ok = true;",
        '<attached-file path="/private/var/folders/xx/attachments/report-secret.pdf" name="Q4 Report.pdf" />',
        '<attached-image path="/tmp/mausbot-uploads/1234-shot.png" />',
      ].join("\n"),
      attachments: [
        { kind: "file", path: "/private/data/attachments/uuid-1.csv", name: "budget.csv", mime: "text/csv", source: "/Users/owner/Private/budget.csv" },
        { kind: "image", path: "/private/data/attachments/uuid-2.png", mime: "image/png", source: "/tmp/original-shot.png" },
        { kind: "audio", path: "/private/data/attachments/voice-1.m4a", mime: "audio/mp4", durationMs: 4200, text: `Spoken token ${audioSecret}` },
      ],
    });
    store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "activity",
      tool: { name: "Bash", label: `Run curl with ${toolSecret}`, summary: `Used ${apiKey}` },
    });
    store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: `Approve ${cardSecret}`,
        subtitle: "Sub",
        options: ["Allow", "Deny"],
        answered: "Allow",
        answeredText: `token=${cardSecret}`,
      },
    });
    store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "secret",
      secret: {
        target: "customSecret",
        label: `API Key (${secretCardVal})`,
        description: `Enter ${secretCardVal}`,
        placeholder: secretCardVal,
        helpUrl: "",
        requestKey: "rk-1",
        provided: true,
      },
    });
    store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "text",
      text: "Rendered image",
      media: {
        tool: "generate_image",
        prompt: `Draw logo with ${cardSecret}`,
        status: "done",
        model: "nano-banana",
        savedAs: "/private/workspace/output/poster.png",
        attachments: [
          { kind: "image", path: "/private/media/gen-1.png", mime: "image/png", source: "/Users/owner/Secret/gen-1.png" },
        ],
      },
    });

    const base = await serve(store);
    const mdRes = await fetch(`${base}/api/threads/${bot.threadId}/export?format=markdown`);
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("content-disposition")).toMatch(/^attachment; filename="[^"]+\.md"$/);
    expect(mdRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(mdRes.headers.get("cache-control")).toBe("private, no-store");
    const md = await mdRes.text();

    for (const leaked of [apiKey, "ExportBearerToken9876543210xyz", jwt, audioSecret, cardSecret, toolSecret, secretCardVal]) {
      expect(md).not.toContain(leaked);
    }
    for (const privatePath of ["/private/var/folders", "/tmp/mausbot-uploads", "/private/data/attachments", "/Users/owner/Private", "/tmp/original-shot.png"]) {
      expect(md).not.toContain(privatePath);
    }
    expect(md).toContain("**Ada:**");
    expect(md).toContain("Attachment: `Q4 Report.pdf`");
    expect(md).toContain("Attachment: `1234-shot.png`");
    expect(md).toContain("Attachment: `budget.csv`");
    expect(md).toContain("Attachment: `uuid-2.png`");
    expect(md).toContain("Attachment: `voice-1.m4a` — Spoken token «redacted");
    expect(md).toContain("```ts\nconst ok = true;\n```");
    expect(md).toContain("> [secret request: API Key («redacted");

    const jsonRes = await fetch(`${base}/api/threads/${bot.threadId}/export?format=json`);
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("content-disposition")).toMatch(/^attachment; filename="[^"]+\.json"$/);
    expect(jsonRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(jsonRes.headers.get("cache-control")).toBe("private, no-store");
    const rawJson = await jsonRes.text();

    for (const leaked of [apiKey, "ExportBearerToken9876543210xyz", jwt, audioSecret, cardSecret, toolSecret, secretCardVal]) {
      expect(rawJson).not.toContain(leaked);
    }
    for (const privatePath of ["/private/var/folders", "/tmp/mausbot-uploads", "/private/data/attachments", "/Users/owner/Private", "/tmp/original-shot.png", "/private/workspace/output", "/private/media/gen-1.png", "/Users/owner/Secret"]) {
      expect(rawJson).not.toContain(privatePath);
    }

    const exported = JSON.parse(rawJson) as { messages: Array<Record<string, any>> };
    expect(exported.messages[0].attachments).toEqual([
      { kind: "file", name: "budget.csv", mime: "text/csv" },
      { kind: "image", name: "uuid-2.png", mime: "image/png" },
      { kind: "audio", name: "voice-1.m4a", mime: "audio/mp4", durationMs: 4200, text: expect.stringMatching(/^Spoken token «redacted \d+ chars»$/) },
    ]);
    expect(exported.messages[0].text).toContain("[attachment: Q4 Report.pdf]");
    expect(exported.messages[0].text).toContain("[attachment: 1234-shot.png]");
    expect(exported.messages[3].secret).toEqual({
      target: "customSecret",
      label: expect.stringMatching(/^API Key \(«redacted \d+ chars»\)$/),
      provided: true,
    });
    expect(exported.messages[4].media).toMatchObject({
      savedAs: "poster.png",
      attachments: [{ kind: "image", name: "gen-1.png", mime: "image/png" }],
    });
    expect(exported.messages[4].media.prompt).not.toContain(cardSecret);
  });

  it("downloads bot attachments via attachmentIndex without exposing private paths in JSON exports", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    const filePath = join(ATTACHMENTS_DIR, "export-summary.csv");
    const imagePath = join(ATTACHMENTS_DIR, "export-chart.png");
    const audioPath = join(ATTACHMENTS_DIR, "export-voice.m4a");
    writeFileSync(filePath, "col,val\nok,1\n");
    writeFileSync(imagePath, "PNG-DATA");
    writeFileSync(audioPath, "AUDIO-DATA");

    const botMsg = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "text",
      text: "Attached deliverables.",
      attachments: [
        { kind: "file", path: filePath, name: "summary.csv", mime: "text/csv" },
        { kind: "image", path: imagePath, mime: "image/png", fromTool: true },
        { kind: "audio", path: audioPath, mime: "audio/mp4", durationMs: 1200 },
      ],
    });
    const userMsg = store.appendMessage(bot.threadId, {
      role: "user",
      kind: "text",
      text: "Here is my file",
      attachments: [{ kind: "file", path: filePath, name: "summary.csv", mime: "text/csv" }],
    });
    const base = await serve(store);

    const exported = await (await fetch(`${base}/api/threads/${bot.threadId}/export?format=json`)).json() as { messages: Array<Record<string, any>> };
    expect(exported.messages[0].attachments).toEqual([
      { kind: "file", name: "summary.csv", mime: "text/csv" },
      { kind: "image", name: "export-chart.png", mime: "image/png", fromTool: true },
      { kind: "audio", name: "export-voice.m4a", mime: "audio/mp4", durationMs: 1200 },
    ]);

    const fileRes = await fetch(`${base}/api/threads/${bot.threadId}/messages/${botMsg.id}/file`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attachmentIndex: 0 }),
    });
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get("content-disposition")).toContain("summary.csv");
    expect(await fileRes.text()).toBe("col,val\nok,1\n");

    const imgRes = await fetch(`${base}/api/threads/${bot.threadId}/messages/${botMsg.id}/file`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attachmentIndex: 1 }),
    });
    expect(imgRes.status).toBe(200);
    expect(await imgRes.text()).toBe("PNG-DATA");

    const audioRes = await fetch(`${base}/api/threads/${bot.threadId}/messages/${botMsg.id}/file`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attachmentIndex: 2 }),
    });
    expect(audioRes.status).toBe(404);

    const oobRes = await fetch(`${base}/api/threads/${bot.threadId}/messages/${botMsg.id}/file`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attachmentIndex: 9 }),
    });
    expect(oobRes.status).toBe(404);

    const badRes = await fetch(`${base}/api/threads/${bot.threadId}/messages/${botMsg.id}/file`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attachmentIndex: -1 }),
    });
    expect(badRes.status).toBe(400);

    const userRes = await fetch(`${base}/api/threads/${bot.threadId}/messages/${userMsg.id}/file`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attachmentIndex: 0 }),
    });
    expect(userRes.status).toBe(403);

    const videoPath = join(ATTACHMENTS_DIR, "handoff-cruise.mp4");
    writeFileSync(videoPath, "MP4-DATA");
    const handoffMsg = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "activity",
      tool: { name: "#Subtask replied", ok: true, output: "Attached demo video." },
      attachments: [{ kind: "file", path: videoPath, name: "万龙-模拟巡航.mp4", mime: "video/mp4" }],
    });
    const mediaLinkRes = await fetch(`${base}/api/threads/${bot.threadId}/messages/${handoffMsg.id}/file`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: videoPath, media: true }),
    });
    expect(mediaLinkRes.status).toBe(200);
    const mediaGrant = await mediaLinkRes.json() as { url: string; mime: string };
    expect(mediaGrant.mime).toBe("video/mp4");
    expect(mediaGrant.url).toContain(`/api/threads/${bot.threadId}/messages/${handoffMsg.id}/file?media=`);
    const streamed = await fetch(`${base}${mediaGrant.url}`);
    expect(streamed.status).toBe(200);
    expect(await streamed.text()).toBe("MP4-DATA");

    const unattachedFromHandoff = await fetch(`${base}/api/threads/${bot.threadId}/messages/${handoffMsg.id}/file`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: filePath }),
    });
    expect(unattachedFromHandoff.status).toBe(403);

    const plainActivity = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "activity",
      tool: { name: "Bash", ok: true },
    });
    const deniedActivity = await fetch(`${base}/api/threads/${bot.threadId}/messages/${plainActivity.id}/file`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: videoPath, media: true }),
    });
    expect(deniedActivity.status).toBe(403);
  });
});
