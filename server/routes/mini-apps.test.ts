import * as githubMediaModule from "../github-activity/media.ts";
import { randomUUID } from "node:crypto";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import { resolveRequestAuth, type RequestAuth } from "../request-auth.ts";
import { SessionRegistry } from "../sessions.ts";
import { HongguoCovers } from "../hongguo/cover.ts";
import { appFailure } from "../mini-apps/validation.ts";
import { createMiniAppRoutes, createMiniAppsInternalRoutes } from "./mini-apps.ts";
import { PASS } from "./table.ts";
import { PWA_BRIDGE_SUBPROTOCOL, startPwaBridge } from "../pwa-bridge.ts";
import { savePwaBridgeConfig } from "../pwa-bridge-config.ts";
import { ensureMiniApps, MINI_APPS_OWNER } from "../mini-apps/registry.ts";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "../testing/cleanup.ts";

it("rejects local Mini App writes before reading a write-disallowed turn", async () => {
  const deps = {
    localEnabled: () => true,
    bots: () => [{ id: "producer", name: "Producer" }],
  } as unknown as Parameters<typeof createMiniAppsInternalRoutes>[0];
  const route = createMiniAppsInternalRoutes(deps);
  const response = {} as ServerResponse;
  const json = vi.fn();
  const readBody = vi.fn(async () => ({}));
  const requireActive = vi.fn();
  const writeAllowed = vi.fn(() => false);

  for (const path of ["/api/internal/mini-apps/publish", "/api/internal/mini-apps/report"]) {
    json.mockClear();
    await route({ method: "POST", path, res: response, json, botId: "producer", threadId: "turn",
      readBody, requireActive, writeAllowed });
    expect(json).toHaveBeenCalledWith(response, 403, { error: "This turn may only read Mini Apps." });
  }
  expect(requireActive).toHaveBeenCalledTimes(2);
  expect(writeAllowed).toHaveBeenCalledTimes(2);
  expect(readBody).not.toHaveBeenCalled();
});

it("publishes a metadata-only app without promoting the bot's Data", async () => {
  const publish = vi.fn(async () => ({ app: { id: "installed" }, replayed: false }));
  const promoteForBot = vi.fn(async () => { throw new Error("unrelated Data is unavailable"); });
  const deps = { localEnabled: () => true, bots: () => [{ id: "producer", name: "Producer" }],
    apps: { publish }, data: { promoteForBot } } as unknown as Parameters<typeof createMiniAppsInternalRoutes>[0];
  const route = createMiniAppsInternalRoutes(deps);
  const response = {} as ServerResponse;
  const json = vi.fn();
  const publication = { requestKey: "metadata", expectedRevision: 0, slug: "dashboard", title: "Dashboard",
    description: "Synthetic", html: "<p>Fallback</p>", bindings: [] };
  await route({ method: "POST", path: "/api/internal/mini-apps/publish", res: response, json,
    botId: "producer", threadId: "turn", readBody: async () => ({ publication }), requireActive: () => undefined,
    writeAllowed: () => true });
  expect(json).toHaveBeenCalledWith(response, 200, { app: { id: "installed" }, replayed: false });
  expect(publish).toHaveBeenCalledWith(expect.objectContaining({ botId: "producer" }), publication, undefined);
  expect(promoteForBot).not.toHaveBeenCalled();
  await route({ method: "POST", path: "/api/internal/mini-apps/publish", res: response, json,
    botId: "producer", threadId: "turn", readBody: async () => ({ publication: { ...publication,
      requestKey: "bot-label", shippedTemplateKind: "bookkeeping" } }), requireActive: () => undefined, writeAllowed: () => true });
  expect(json).toHaveBeenLastCalledWith(response, 403, { error: "Only the workspace owner can identify a shipped template." });
  expect(publish).toHaveBeenCalledTimes(1);
  expect(promoteForBot).not.toHaveBeenCalled();
});

it("keeps app-scoped dashboard reads behind the existing local owner gate", async () => {
  const dashboardRead = vi.fn(async () => ({ appId: "fixture", revision: 1, resource: "teams", snapshot: {} }));
  const deps = { localEnabled: () => true, apps: { dashboardRead } } as unknown as Parameters<typeof createMiniAppRoutes>[0];
  const route = createMiniAppRoutes(deps);
  const json = vi.fn();
  const path = "/api/mini-apps/11111111-1111-4111-8111-111111111111/dashboard";
  const readBody = vi.fn(async () => ({ resource: "teams", expectedRevision: 1 }));
  const call = (auth: RequestAuth, peer = "127.0.0.1") => {
    const req = new IncomingMessage(new Socket());
    req.method = "POST";
    req.url = path;
    Object.defineProperty(req.socket, "remoteAddress", { value: peer, configurable: true });
    return route({ method: "POST", path, url: new URL(`http://127.0.0.1${path}`),
      req, res: new ServerResponse(req), auth, json, readBody });
  };
  const denied: Array<[RequestAuth, string]> = [
    [{ kind: "session", via: "bearer", scopes: ["admin"], session: { id: "fixture", tokenHash: "0".repeat(64),
      label: "Fixture phone", scopes: ["admin"], createdAt: 1, lastSeenAt: 1, expiresAt: 2 } }, "127.0.0.1"],
    [{ kind: "loopback", scopes: ["admin"], trust: "service" }, "127.0.0.1"],
    [{ kind: "loopback", scopes: ["admin"], companionDevice: "phone" }, "127.0.0.1"],
    [{ kind: "loopback", scopes: ["admin"] }, "203.0.113.8"],
  ];
  for (const [auth, peer] of denied) await call(auth, peer);
  expect(json).toHaveBeenCalledTimes(4);
  expect(json.mock.calls.every(([, status]) => status === 403)).toBe(true);
  expect(readBody).not.toHaveBeenCalled();
  expect(dashboardRead).not.toHaveBeenCalled();
  await call({ kind: "loopback", scopes: ["admin"] });
  expect(dashboardRead).toHaveBeenCalledWith(expect.objectContaining({ writeAllowed: true }),
    "11111111-1111-4111-8111-111111111111", { resource: "teams", expectedRevision: 1 });
});

it("keeps Agent MD writes bound to the local owner and current granted app revision", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const path = `/api/mini-apps/${id}/agent-md`;
  const selection = { agentId: "w6:p1", occupantId: "o1234567890abcdef", expectedRevision: 3 };
  const draft = { ...selection, documentId: "a".repeat(64), expectedHash: "b".repeat(64), text: "# Next rules" };
  const doc = { text: "# Original", hash: draft.expectedHash, documentId: draft.documentId };
  let revision = 3;
  let resources = ["configuration"];
  const document = () => ({ app: { revision, status: "active", dashboardIdentity: "agent-team",
    release: { packageId: "mashellhan.agent-team" },
    dashboard: { kind: "agent-team", renderer: "html", resources } } });
  const getRoleDocument = vi.fn(async () => doc);
  const saveRoleDocument = vi.fn(async (_input, guard: () => void) => {
    guard();
    return { status: "conflict", doc };
  });
  const route = createMiniAppRoutes({ localEnabled: () => true, apps: { document },
    roleConfiguration: { getRoleDocument, saveRoleDocument } } as unknown as Parameters<typeof createMiniAppRoutes>[0]);
  const json = vi.fn();
  const owner: RequestAuth = { kind: "loopback", scopes: ["admin"] };
  const call = (method: string, body: unknown, auth = owner) => {
    const req = new IncomingMessage(new Socket());
    Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.0.1" });
    return route({ path, method, url: new URL(`http://127.0.0.1${path}`), req, res: new ServerResponse(req),
      auth, json, readBody: async () => body });
  };
  await call("PUT", draft, { ...owner, trust: "service" });
  expect(json.mock.lastCall?.[1]).toBe(403);
  await call("PUT", { ...draft, path: "/tmp/private.md" });
  expect(json.mock.lastCall?.[1]).toBe(400);
  resources = ["teams", "activity"];
  await call("PUT", draft);
  expect(json.mock.lastCall?.[1]).toBe(403);
  resources = ["configuration"];
  revision = 4;
  await call("PUT", draft);
  expect(json.mock.lastCall?.[1]).toBe(409);
  expect(saveRoleDocument).not.toHaveBeenCalled();
  revision = 3;
  await call("POST", selection);
  expect(json.mock.lastCall?.slice(1)).toEqual([200, doc]);
  await call("PUT", draft);
  expect(json.mock.lastCall?.slice(1)).toEqual([409, expect.objectContaining({ code: "conflict", current: doc.text, currentHash: doc.hash })]);
  saveRoleDocument.mockImplementationOnce(async (_input, guard) => {
    revision++;
    guard();
    throw new Error("A stale app reached a write");
  });
  await call("PUT", draft);
  expect(json.mock.lastCall?.slice(1)).toEqual([409, { error: "This Mini App changed. Reopen Agent MD." }]);
});

it("routes only the canonical completed Hongguo media query to the scoped token", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const path = `/api/mini-apps/${id}/hongguo/media/token`;
  const requireHongguo = vi.fn(() => ({ revision: 3, nativeKind: "hongguo", nativeIdentity: "hongguo" }));
  const serveMedia = vi.fn(async () => new Response(null, { status: 404 }));
  const route = createMiniAppRoutes({ localEnabled: () => true, apps: { requireHongguo },
    hongguoProvider: { serveMedia } } as unknown as Parameters<typeof createMiniAppRoutes>[0]);
  const json = vi.fn();
  const call = async (query: string, scopes = ["admin"]) => {
    const req = new IncomingMessage(new Socket());
    Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.0.1", configurable: true });
    req.headers.range = "bytes=0-1";
    const res = new ServerResponse(req);
    await route({ method: "GET", path, url: new URL(`http://127.0.0.1${path}?${query}`), req, res,
      auth: { kind: "loopback", scopes } as RequestAuth, json, readBody: async () => null });
    return res;
  };
  const complete = "expectedRevision=3&completed=1";
  for (const query of [
    "completed=1", "completed=1&expectedRevision=3", "expectedRevision=3&completed=0",
    `${complete}&completed=1`, `${complete}&expectedRevision=3`, `${complete}&extra=1`, `${complete}&`,
    "expectedRevision=3&%63ompleted=1", "expectedRevision=3&completed=%31",
    "expectedRevision=%33&completed=1", "expectedRevision=9007199254740992&completed=1",
  ]) {
    await call(query);
    expect(json.mock.lastCall?.[1], query).toBe(400);
  }
  await call(complete, []);
  expect(json.mock.lastCall?.[1]).toBe(403);
  expect(requireHongguo).not.toHaveBeenCalled();
  expect(serveMedia).not.toHaveBeenCalled();

  await call(complete);
  expect(json.mock.lastCall?.[1]).toBe(404);
  expect(serveMedia).toHaveBeenLastCalledWith("token", "bytes=0-1", expect.any(AbortSignal), { appId: id, revision: 3 }, true);
  expect(requireHongguo.mock.calls).toEqual([[expect.anything(), id, 3], [expect.anything(), id, 3]]);

  serveMedia.mockResolvedValueOnce(new Response(null, { status: 206, headers: {
    "content-length": "2", "content-range": "bytes 0-1/10", "accept-ranges": "bytes",
  } }));
  const response = await call(complete);
  expect(response.statusCode).toBe(206);
  expect(response.getHeader("content-length")).toBe("2");
  expect(response.getHeader("content-range")).toBe("bytes 0-1/10");
  expect(response.getHeader("cache-control")).toBe("private, no-store");
});

it("keeps Hongguo provider and scoped media behind the owner and revision gates", async () => {
  const requireHongguo = vi.fn(() => ({ revision: 3, nativeKind: "hongguo", nativeIdentity: "hongguo" }));
  const catalog = vi.fn(async () => ({ items: [], categories: [], nextCursor: null }));
  const preparePlayback = vi.fn(async (): Promise<unknown> => ({ status: "unavailable", reason: "anonymous-limited" }));
  const serveMedia = vi.fn(async () => new Response(null, { status: 416 }));
  const deps = { localEnabled: () => true, apps: { requireHongguo },
    hongguoProvider: { catalog, preparePlayback, serveMedia } } as unknown as Parameters<typeof createMiniAppRoutes>[0];
  const route = createMiniAppRoutes(deps);
  const json = vi.fn();
  const id = "11111111-1111-4111-8111-111111111111";
  const call = (method: string, suffix: string, auth: RequestAuth, body?: unknown) => {
    const path = `/api/mini-apps/${id}/hongguo/${suffix.split("?")[0]}`;
    const req = new IncomingMessage(new Socket());
    Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.0.1", configurable: true });
    req.method = method;
    req.url = `/api/mini-apps/${id}/hongguo/${suffix}`;
    const res = new ServerResponse(req);
    return route({ method, path, url: new URL(`http://127.0.0.1${req.url}`),
      req, res, auth, json, readBody: async () => body }).then(() => res);
  };
  const ownerAuth: RequestAuth = { kind: "loopback", scopes: ["admin"] };
  await call("POST", "catalog", { kind: "loopback", scopes: [] }, { expectedRevision: 3, mode: "popular" });
  expect(json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 403, expect.objectContaining({ error: expect.any(String) }));
  expect(requireHongguo).not.toHaveBeenCalled();
  await call("POST", "catalog", ownerAuth, { expectedRevision: 3, mode: "popular" });
  expect(catalog).toHaveBeenCalledWith({ expectedRevision: 3, mode: "popular" }, expect.any(AbortSignal));
  expect(requireHongguo).toHaveBeenCalledTimes(2);
  const prefetchBody = { expectedRevision: 3, seriesId: "series", episodeId: "episode", intent: "prefetch" };
  await call("POST", "playback", { kind: "loopback", scopes: [] }, prefetchBody);
  expect(json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 403, expect.objectContaining({ error: expect.any(String) }));
  expect(preparePlayback).not.toHaveBeenCalled();
  const gatedBeforePrefetch = requireHongguo.mock.calls.length;
  await call("POST", "playback", ownerAuth, prefetchBody);
  expect(requireHongguo).toHaveBeenCalledTimes(gatedBeforePrefetch + 2);
  expect(preparePlayback).not.toHaveBeenCalled();
  expect(json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 200,
    { appId: id, revision: 3, status: "unavailable", reason: "provider-unavailable" });
  await call("POST", "playback", ownerAuth, { expectedRevision: 3, seriesId: "series", episodeId: "episode" });
  expect(preparePlayback).toHaveBeenCalledWith("series", "episode", { appId: id, revision: 3 }, undefined);
  expect(json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 200,
    { appId: id, revision: 3, status: "unavailable", reason: "anonymous-limited" });
  await call("POST", "playback", ownerAuth, { expectedRevision: 3, seriesId: "series", episodeId: "episode",
    qualityId: "https://private.example/key" });
  expect(json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 400, expect.objectContaining({ error: expect.any(String) }));
  expect(preparePlayback).toHaveBeenCalledTimes(1);
  for (const intent of ["foreground", "PREFETCH", null, 1]) {
    await call("POST", "playback", ownerAuth, { ...prefetchBody, intent });
    expect(json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 400, expect.objectContaining({ error: expect.any(String) }));
  }
  await call("POST", "playback", ownerAuth, { ...prefetchBody, extra: true });
  expect(json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 400, expect.objectContaining({ error: expect.any(String) }));
  expect(preparePlayback).toHaveBeenCalledTimes(1);
  preparePlayback.mockResolvedValueOnce({ status: "ready", token: "synthetic-token", durationSeconds: 90,
    selectedQualityId: "720p", availableQualityIds: ["1080p", "720p"] });
  await call("POST", "playback", ownerAuth, { expectedRevision: 3, seriesId: "series", episodeId: "episode", qualityId: "720p" });
  expect(preparePlayback).toHaveBeenLastCalledWith("series", "episode", { appId: id, revision: 3 }, "720p");
  expect(json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 200,
    { appId: id, revision: 3, status: "ready", durationSeconds: 90, selectedQualityId: "720p",
      availableQualityIds: ["1080p", "720p"], mediaUrl: `/api/mini-apps/${id}/hongguo/media/synthetic-token?expectedRevision=3` });
  preparePlayback.mockResolvedValueOnce({ status: "ready", token: "synthetic-token", durationSeconds: 90,
    selectedQualityId: "720p", availableQualityIds: ["720p", "https://private.example/key"] });
  await call("POST", "playback", ownerAuth, { expectedRevision: 3, seriesId: "series", episodeId: "episode" });
  expect(json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 503, expect.objectContaining({ error: expect.any(String) }));
  expect(JSON.stringify(json.mock.calls.at(-1))).not.toContain("private.example");
  await call("GET", "media/token?expectedRevision=3", ownerAuth);
  expect(serveMedia).toHaveBeenCalledWith("token", undefined, expect.any(AbortSignal), { appId: id, revision: 3 }, false);
  await call("GET", "media/token?expectedRevision=3&extra=1", ownerAuth);
  expect(json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 400, expect.objectContaining({ error: expect.any(String) }));
  expect(serveMedia).toHaveBeenCalledTimes(1);

  const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const getCover = vi.spyOn(HongguoCovers.prototype, "get").mockResolvedValue(image);
  const cover = `cover?expectedRevision=3&url=${encodeURIComponent("https://p.fqnovelpic.com/poster.heic")}`;
  await call("GET", cover, { kind: "loopback", scopes: [] });
  expect(getCover).not.toHaveBeenCalled();
  await call("GET", "cover?expectedRevision=2&url=https%3A%2F%2Fp.fqnovelpic.com%2Fposter.heic&extra=1", ownerAuth);
  expect(json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 400, expect.objectContaining({ error: expect.any(String) }));
  const response = await call("GET", cover, ownerAuth);
  expect(getCover).toHaveBeenCalledWith("https://p.fqnovelpic.com/poster.heic", expect.any(AbortSignal));
  expect(response.statusCode).toBe(200);
  expect(response.getHeader("content-type")).toBe("image/jpeg");
  expect(response.getHeader("x-content-type-options")).toBe("nosniff");
  expect(response.getHeader("content-length")).toBe(String(image.length));
  expect(requireHongguo).toHaveBeenLastCalledWith(expect.objectContaining({ writeAllowed: true }), id, 3);
  getCover.mockRestore();
});

it.each(["catalog", "series"] as const)("cancels the %s request lifetime on response close without writing after abort", async (action) => {
  const requireHongguo = vi.fn();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const provider = vi.fn(async (_input: unknown, signal?: AbortSignal) => {
    await held;
    signal?.throwIfAborted();
    return { items: [], categories: [], nextCursor: null };
  });
  const deps = { localEnabled: () => true, apps: { requireHongguo }, hongguoProvider: { [action]: provider } } as unknown as Parameters<typeof createMiniAppRoutes>[0];
  const route = createMiniAppRoutes(deps);
  const req = new IncomingMessage(new Socket());
  Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.0.1", configurable: true });
  const res = new ServerResponse(req), json = vi.fn();
  const path = `/api/mini-apps/11111111-1111-4111-8111-111111111111/hongguo/${action}`;
  const pending = route({ method: "POST", path, url: new URL(`http://127.0.0.1${path}`), req, res,
    auth: { kind: "loopback", scopes: ["admin"] }, json,
    readBody: async () => action === "catalog" ? { expectedRevision: 3, mode: "popular" } : { expectedRevision: 3, seriesId: "10" } });
  await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(1));
  const signal = provider.mock.calls[0]![1]!;
  expect(signal.aborted).toBe(false);
  res.emit("close");
  expect(signal.aborted).toBe(true);
  release();
  await pending;
  expect(json).not.toHaveBeenCalled();
  expect(requireHongguo).toHaveBeenCalledTimes(1);
  expect(res.listenerCount("close")).toBe(0);
});

it("does not start a catalog action for an already closed response", async () => {
  const catalog = vi.fn();
  const deps = { localEnabled: () => true, apps: { requireHongguo: vi.fn() }, hongguoProvider: { catalog } } as unknown as Parameters<typeof createMiniAppRoutes>[0];
  const req = new IncomingMessage(new Socket());
  Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.0.1", configurable: true });
  const res = new ServerResponse(req), json = vi.fn();
  Object.defineProperty(res, "destroyed", { value: true });
  const path = "/api/mini-apps/11111111-1111-4111-8111-111111111111/hongguo/catalog";
  await createMiniAppRoutes(deps)({ method: "POST", path, url: new URL(`http://127.0.0.1${path}`), req, res,
    auth: { kind: "loopback", scopes: ["admin"] }, json, readBody: async () => ({ expectedRevision: 3, mode: "popular" }) });
  expect(catalog).not.toHaveBeenCalled();
  expect(json).not.toHaveBeenCalled();
  expect(res.listenerCount("close")).toBe(0);
});

it("keeps suggestions behind the local owner gate and passes only the selected Bot task", async () => {
  const read = vi.fn(() => ({ botId: "bot", threadId: "current", suggestions: [], refreshPending: false, status: "ready" as const }));
  const deps = { localEnabled: () => true, suggestions: { read } } as unknown as Parameters<typeof createMiniAppRoutes>[0];
  const route = createMiniAppRoutes(deps);
  const json = vi.fn();
  const path = "/api/mini-apps/suggestions";
  const readBody = vi.fn(async () => ({ botId: "bot", threadId: "current" }));
  const call = (auth: RequestAuth) => {
    const req = new IncomingMessage(new Socket());
    Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.0.1", configurable: true });
    return route({ method: "POST", path, url: new URL(`http://127.0.0.1${path}`), req, res: new ServerResponse(req),
      auth, json, readBody });
  };
  await call({ kind: "loopback", scopes: [] });
  expect(readBody).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  await call({ kind: "loopback", scopes: ["admin"] });
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ writeAllowed: true }), { botId: "bot", threadId: "current" });
  expect(json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 200,
    { botId: "bot", threadId: "current", suggestions: [], refreshPending: false, status: "ready" });
});

it("gates GitHub Activity media behind owner loopback auth, exact app revision, and strict query validation", async () => {
  const id = "0643df6c-24ea-4076-87b6-572d3637a4d9";
  const mediaBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const digest = "a".repeat(64);
  const requireGithubActivity = vi.fn();
  const fetchMedia = vi.spyOn(githubMediaModule, "fetchGithubActivityMedia")
    .mockResolvedValue({ mimeType: "image/png", bytes: mediaBytes, sha256: digest });
  const deps = { localEnabled: () => true, apps: { requireGithubActivity } } as unknown as Parameters<typeof createMiniAppRoutes>[0];
  const route = createMiniAppRoutes(deps);

  const sendReq = async (rawPath: string, auth: RequestAuth = { kind: "loopback", scopes: ["admin"] }, method = "GET") => {
    const req = new IncomingMessage(new Socket());
    Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.0.1", configurable: true });
    const res = new ServerResponse(req);
    const json = vi.fn();
    await route({ method, path: rawPath.split("?", 1)[0]!, url: new URL(`http://127.0.0.1${rawPath}`), req, res, auth, json,
      readBody: async () => ({}) });
    return { res, json };
  };

  const denied = await sendReq(`/api/mini-apps/${id}/github-activity/media?expectedRevision=6&url=https://mxhan.com/github/media/a.png&sha256=${digest}`,
    { kind: "loopback", scopes: ["admin"], companionDevice: { id: "c1" } } as unknown as RequestAuth);
  expect(denied.json).toHaveBeenCalledWith(expect.any(ServerResponse), 403, { error: "Mini Apps are available only to this local workspace's owner." });
  expect(fetchMedia).not.toHaveBeenCalled();

  requireGithubActivity.mockImplementationOnce(() => { throw appFailure(403, "This Mini App has no GitHub Activity media grant."); });
  const revokedApp = await sendReq(`/api/mini-apps/${id}/github-activity/media?expectedRevision=6&url=https://mxhan.com/github/media/a.png&sha256=${digest}`);
  expect(revokedApp.json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 403, { error: "This Mini App has no GitHub Activity media grant." });

  fetchMedia.mockRejectedValueOnce(appFailure(403, "Redirected GitHub Activity media address is not allowed.", githubMediaModule.GITHUB_MEDIA_POLICY_DENIED));
  const policyDenied = await sendReq(`/api/mini-apps/${id}/github-activity/media?expectedRevision=6&url=https://mxhan.com/github/media/a.png&sha256=${digest}`);
  expect(policyDenied.json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 403, {
    error: "Redirected GitHub Activity media address is not allowed.",
    code: githubMediaModule.GITHUB_MEDIA_POLICY_DENIED,
  });
  requireGithubActivity.mockClear();

  const badQuery = await sendReq(`/api/mini-apps/${id}/github-activity/media?expectedRevision=6&url=https://mxhan.com/github/media/a.png`);
  expect(badQuery.json).toHaveBeenCalledWith(expect.any(ServerResponse), 400, expect.any(Object));

  const ok = await sendReq(`/api/mini-apps/${id}/github-activity/media?expectedRevision=6&url=https://mxhan.com/github/media/a.png&sha256=${digest}`);
  expect(requireGithubActivity).toHaveBeenCalledTimes(2);
  expect(requireGithubActivity).toHaveBeenLastCalledWith(expect.objectContaining({ writeAllowed: true }), id, 6);
  expect(ok.res.statusCode).toBe(200);
  expect(ok.res.getHeader("content-type")).toBe("image/png");
  expect(ok.res.getHeader("x-content-type-options")).toBe("nosniff");
  expect(ok.res.getHeader("content-security-policy")).toBe("default-src 'none'");
  expect(ok.res.getHeader("x-github-activity-sha256")).toBe(digest);
  fetchMedia.mockRestore();
});

it("gates Mini App release update check and apply behind local workspace owner auth and forwards AbortSignal", async () => {
  const id = "0643df6c-24ea-4076-87b6-572d3637a4d9";
  const checkUpdate = vi.fn(async () => ({
    installedVersion: null,
    status: "available" as const,
    available: { appVersion: "0.1.1", sourceCommit: "81253883c34a1d4ca829fa907ee0514156b780d7" },
  }));
  const applyUpdate = vi.fn(async () => ({
    app: { id, revision: 2 },
    replayed: false,
  }));
  const deps = { localEnabled: () => true, apps: { checkUpdate, applyUpdate } } as unknown as Parameters<typeof createMiniAppRoutes>[0];
  const route = createMiniAppRoutes(deps);

  const call = async (method: string, auth: RequestAuth, body: unknown = undefined) => {
    const req = new IncomingMessage(new Socket());
    Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.0.1", configurable: true });
    const res = new ServerResponse(req);
    const json = vi.fn();
    const readBody = vi.fn(async () => body ?? {});
    const path = `/api/mini-apps/${id}/update`;
    await route({ method, path, url: new URL(`http://127.0.0.1${path}`), req, res, auth, json, readBody });
    return { res, json, readBody };
  };

  const companion: RequestAuth = { kind: "loopback", scopes: ["admin"], companionDevice: { id: "c1" } } as unknown as RequestAuth;
  const nonAdmin: RequestAuth = { kind: "loopback", scopes: [] };
  const ownerAuth: RequestAuth = { kind: "loopback", scopes: ["admin"] };

  const deniedGet = await call("GET", companion);
  expect(deniedGet.json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 403, { error: "Mini Apps are available only to this local workspace's owner." });
  expect(checkUpdate).not.toHaveBeenCalled();

  const deniedPost = await call("POST", nonAdmin, { appVersion: "0.1.1", sourceCommit: "81253883c34a1d4ca829fa907ee0514156b780d7", expectedRevision: 1, requestKey: "k1" });
  expect(deniedPost.readBody).not.toHaveBeenCalled();
  expect(applyUpdate).not.toHaveBeenCalled();

  const getOk = await call("GET", ownerAuth);
  expect(checkUpdate).toHaveBeenCalledWith(expect.objectContaining({ writeAllowed: true }), id, expect.any(AbortSignal));
  expect(getOk.json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 200, {
    installedVersion: null,
    status: "available",
    available: { appVersion: "0.1.1", sourceCommit: "81253883c34a1d4ca829fa907ee0514156b780d7" },
  });

  const payload = {
    appVersion: "0.1.1",
    sourceCommit: "81253883c34a1d4ca829fa907ee0514156b780d7",
    expectedRevision: 1,
    requestKey: "apply-1",
  };
  const postOk = await call("POST", ownerAuth, payload);
  expect(applyUpdate).toHaveBeenCalledWith(expect.objectContaining({ writeAllowed: true }), id, payload, expect.any(AbortSignal));
  expect(postOk.json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 200, {
    app: { id, revision: 2 },
    replayed: false,
  });

  const putDenied = await call("PUT", ownerAuth);
  expect(putDenied.json).toHaveBeenLastCalledWith(expect.any(ServerResponse), 405, { error: "Method not allowed." });
});

it("serves ETag / 304 Not Modified on GET /api/mini-apps/:id after owner auth", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const path = `/api/mini-apps/${id}`;
  let revision = 1;
  const docId = "a".repeat(64);
  const documentMeta = vi.fn(() => ({
    app: { id, revision, templateVersion: 1 },
    docId,
    etag: `W/"${id}:${revision}:1:${docId.slice(0, 16)}"`,
  }));
  const document = vi.fn(() => ({ app: { id, revision, templateVersion: 1 }, html: "<h1>App</h1>", bindings: [], versions: [] }));
  const route = createMiniAppRoutes({ localEnabled: () => true, apps: { documentMeta, document } } as unknown as Parameters<typeof createMiniAppRoutes>[0]);
  const ownerAuth: RequestAuth = { kind: "loopback", scopes: ["admin"] };
  const call = async (auth: RequestAuth, ifNoneMatch?: string) => {
    const req = new IncomingMessage(new Socket());
    Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.0.1", configurable: true });
    if (ifNoneMatch) req.headers["if-none-match"] = ifNoneMatch;
    const res = new ServerResponse(req);
    const json = vi.fn();
    await route({ method: "GET", path, url: new URL(`http://127.0.0.1${path}`), req, res, auth, json, readBody: async () => null });
    return { res, json };
  };

  const first = await call(ownerAuth);
  const etag = first.res.getHeader("etag");
  expect(etag).toBe(`W/"${id}:1:1:${docId.slice(0, 16)}"`);
  expect(first.res.getHeader("cache-control")).toBe("private, no-cache");
  expect(first.json).toHaveBeenCalledWith(first.res, 200, expect.objectContaining({ html: "<h1>App</h1>" }));
  expect(document).toHaveBeenCalledTimes(1);

  const hit = await call(ownerAuth, String(etag));
  expect(hit.res.statusCode).toBe(304);
  expect(hit.json).not.toHaveBeenCalled();
  expect(document).toHaveBeenCalledTimes(1);

  const denied = await call({ kind: "loopback", scopes: ["admin"], companionDevice: "phone" }, String(etag));
  expect(denied.json).toHaveBeenCalledWith(denied.res, 403, { error: "Mini Apps are available only to this local workspace's owner." });
  expect(documentMeta).toHaveBeenCalledTimes(2);

  revision = 2;
  const stale = await call(ownerAuth, String(etag));
  expect(stale.res.getHeader("etag")).toBe(`W/"${id}:2:1:${docId.slice(0, 16)}"`);
  expect(stale.json).toHaveBeenCalledWith(stale.res, 200, expect.objectContaining({ html: "<h1>App</h1>" }));
  expect(document).toHaveBeenCalledTimes(2);
});

describe("paired PWA bridge access on Mini App routes", () => {
  it("allows viewer, query, order, KV, action, and media routes for paired PWA sessions over the bridge while denying admin routes and non-PWA sessions", async () => {
    const id = randomUUID();
    const dataDir = mkdtempSync(join(tmpdir(), "omb-mini-app-pwa-route-"));

    const list = vi.fn((_actor: { canBind: (target: string) => boolean; botId?: string }) => [
      { id, slug: "demo", title: "Demo", revision: 1 },
    ]);
    const reorder = vi.fn((_actor: unknown, appIds: string[]) => [{ id: appIds[0] ?? id }]);
    const docId = "a".repeat(64);
    const documentMeta = vi.fn(() => ({ app: { id, revision: 1, templateVersion: 1 }, docId, etag: `W/"${id}:1:1:${docId.slice(0, 16)}"` }));
    const document = vi.fn(() => ({ app: { id, revision: 1, templateVersion: 1 }, html: "<h1>Demo</h1>", bindings: [], versions: [] }));
    const state = vi.fn(async () => ({ appId: id, revision: 1 }));
    const query = vi.fn(async () => ({ columns: [], rows: [], revision: 1 }));
    const queryBatch = vi.fn(async () => ({ results: [] }));
    const dashboardRead = vi.fn(async () => ({ appId: id, revision: 1, resource: "teams", snapshot: {} }));
    const publish = vi.fn(async () => ({ app: { id, revision: 2 }, replayed: false }));
    const updateGrants = vi.fn(() => ({ app: { id, revision: 2 } }));
    const rollback = vi.fn(async () => ({ app: { id, revision: 2 } }));
    const archive = vi.fn(() => ({ app: { id, revision: 2, status: "archived" } }));
    const checkUpdate = vi.fn(async () => ({ installedVersion: "1.0.0", status: "available", available: { appVersion: "1.1.0", sourceCommit: "a".repeat(40) } }));
    const applyUpdate = vi.fn(async () => ({ app: { id, revision: 2 }, replayed: false }));
    const updatePolicy = vi.fn(() => ({ autoUpdate: false }));
    const setUpdatePolicy = vi.fn((_actor: unknown, raw: { autoUpdate: boolean }) => ({ autoUpdate: raw.autoUpdate }));
    const setAppAutoUpdate = vi.fn((_actor: unknown, appId: string, raw: { autoUpdate: boolean | null }) => ({ id: appId, autoUpdate: raw.autoUpdate }));
    const requireGithubActivity = vi.fn();
    const requireHongguo = vi.fn(() => ({ revision: 1, nativeKind: "hongguo", nativeIdentity: "hongguo" }));
    const catalog = vi.fn(async () => ({ items: [], categories: [], nextCursor: null }));
    const series = vi.fn(async () => ({
      id: "s1",
      title: "Series",
      coverUrl: null,
      summary: null,
      episodeCount: 0,
      episodes: [],
    }));
    const preparePlayback = vi.fn(async () => ({ status: "ready", token: "tok_1", durationSeconds: 30, selectedQualityId: "720p", availableQualityIds: ["720p"] }));
    const serveMedia = vi.fn(async () => new Response("video-bytes", { status: 200, headers: { "content-type": "video/mp4", "content-length": "11" } }));
    const hongguoHistory = vi.fn(() => ({ ok: true }));
    const hongguoPreferences = vi.fn(() => ({ ok: true }));
    const runRoutine = vi.fn(async () => ({ runId: "run-1" }));
    const updateRecord = vi.fn(async () => ({ updated: 1 }));
    const getCover = vi.spyOn(HongguoCovers.prototype, "get").mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const fetchMedia = vi.spyOn(githubMediaModule, "fetchGithubActivityMedia")
      .mockResolvedValue({ mimeType: "image/png", bytes: Buffer.from([0x89, 0x50]), sha256: "b".repeat(64) });

    let localEnabled = true;
    const pwaSession: RequestAuth = {
      kind: "session",
      via: "bearer",
      scopes: ["client"],
      session: {
        id: "sess-pwa",
        tokenHash: "0".repeat(64),
        label: "iPhone PWA",
        scopes: ["client"],
        pwa: true,
        createdAt: 1,
        lastSeenAt: 1,
        expiresAt: Date.now() + 60_000,
      },
    };
    let currentAuth: RequestAuth = pwaSession;

    const route = createMiniAppRoutes({
      localEnabled: () => localEnabled,
      bots: () => [{ id: "bot-1", name: "Bot 1" }],
      routines: () => null,
      apps: {
        list, reorder, documentMeta, document, state, query, queryBatch, dashboardRead,
        publish, updateGrants, rollback, archive, checkUpdate, applyUpdate,
        updatePolicy, setUpdatePolicy, setAppAutoUpdate,
        requireGithubActivity, requireHongguo, hongguoHistory, hongguoPreferences,
      } as never,
      data: { listDatasets: vi.fn(async () => []), forDataset: vi.fn(), promoteForBot: vi.fn() } as never,
      reports: { prepare: vi.fn() } as never,
      hongguoProvider: { catalog, series, preparePlayback, serveMedia } as never,
      actionHandlers: { runRoutine, updateRecord },
    });

    const { applicationDatabase } = await import("../message-db.ts");
    const db = applicationDatabase();
    ensureMiniApps(db);
    const datasetId = "22222222-2222-4222-8222-222222222222";
    db.prepare(`
      INSERT INTO mini_apps (id, owner_id, slug, title, description, status, revision, template_version, publishers, responsible_bot_id, capabilities, created_at, updated_at)
      VALUES (?, ?, 'demo', 'Demo', 'desc', 'active', 1, 1, '["bot-1"]', 'bot-1', '["action:routine-run","action:dataset-write:items"]', 1, 1)
    `).run(id, MINI_APPS_OWNER);
    db.prepare(`
      INSERT INTO mini_app_versions (app_id, version, doc, title, description, bindings, created_at)
      VALUES (?, 1, 'sha256:demo', 'Demo', 'desc', ?, 1)
    `).run(id, JSON.stringify([{
      id: "items",
      datasetId,
      source: { schema: "main", table: "items" },
      fields: {
        id: { column: "id", sourceType: "VARCHAR", as: "text" },
        status: { column: "status", sourceType: "VARCHAR", as: "text" },
      },
      queries: {},
    }]));

    const wss = new WebSocketServer({
      port: 0,
      host: "127.0.0.1",
      handleProtocols: (protocols) => (protocols.has(PWA_BRIDGE_SUBPROTOCOL) ? PWA_BRIDGE_SUBPROTOCOL : false),
    });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const relayPort = (wss.address() as { port: number }).port;
    savePwaBridgeConfig(dataDir, {
      enabled: true,
      relayUrl: `http://127.0.0.1:${relayPort}`,
      hostId: "mac-mini",
      bridgeSecret: "omb_bridge_secret",
      pwaOrigin: "https://mausbot.mxhan.com",
      defaultBotId: null,
    });

    let relaySocket: WebSocket | null = null;
    const pending = new Map<string, (resp: { status: number; headers: Record<string, string | string[]>; body: Buffer }) => void>();
    const inflight = new Map<string, { status: number; headers: Record<string, string | string[]>; chunks: Buffer[] }>();
    const hostReady = new Promise<void>((resolve) => {
      wss.on("connection", (ws) => {
        relaySocket = ws;
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
          if (msg.type === "hello") resolve();
          else if (msg.type === "res.head") {
            inflight.set(String(msg.streamId), {
              status: Number(msg.status),
              headers: (msg.headers ?? {}) as Record<string, string | string[]>,
              chunks: [],
            });
          } else if (msg.type === "res.body") {
            const entry = inflight.get(String(msg.streamId));
            if (!entry) return;
            if (msg.chunkB64) entry.chunks.push(Buffer.from(String(msg.chunkB64), "base64"));
            if (msg.eof === true) {
              inflight.delete(String(msg.streamId));
              pending.get(String(msg.streamId))?.({
                status: entry.status,
                headers: entry.headers,
                body: Buffer.concat(entry.chunks),
              });
              pending.delete(String(msg.streamId));
            }
          }
        });
      });
    });

    const bridge = startPwaBridge({
      dataDir,
      reconnectDelaysMs: [50],
      handle: async (req, res) => {
        const url = new URL(req.url ?? "/", "http://pwa-bridge.invalid");
        const handled = await route({
          method: req.method ?? "GET",
          path: url.pathname,
          url,
          req,
          res,
          auth: currentAuth,
          json: (target, status, payload) => {
            target.writeHead(status, { "content-type": "application/json" });
            target.end(JSON.stringify(payload));
          },
          readBody: async (_target, _limit) => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            const text = Buffer.concat(chunks).toString("utf8");
            return text ? JSON.parse(text) : undefined;
          },
        });
        if (handled === PASS) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
        }
      },
    })!;

    const sendViaBridge = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const streamId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const response = new Promise<{ status: number; headers: Record<string, string | string[]>; body: Buffer }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`bridge stream timed out for ${method} ${path}`)), 3_000);
        pending.set(streamId, (value) => {
          clearTimeout(timer);
          resolve(value);
        });
      });
      const buf = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), "utf8");
      const reqHeaders: Record<string, string> = { ...headers };
      if (body !== undefined && !reqHeaders["content-type"]) reqHeaders["content-type"] = "application/json";
      relaySocket!.send(JSON.stringify({ type: "req.open", streamId, method, path, headers: reqHeaders, remoteAddr: "203.0.113.42" }));
      relaySocket!.send(JSON.stringify({ type: "req.body", streamId, chunkB64: buf.toString("base64"), eof: true }));
      const res = await response;
      let parsed: unknown = null;
      try { parsed = res.body.length ? JSON.parse(res.body.toString("utf8")) : null; } catch {}
      return { ...res, json: parsed as Record<string, unknown> | null };
    };

    try {
      await hostReady;

      expect((await sendViaBridge("GET", "/api/mini-apps")).status).toBe(200);
      expect(list).toHaveBeenCalledTimes(1);
      const passedActor = list.mock.calls[0]![0];
      expect(passedActor.botId).toBeUndefined();
      expect(passedActor.canBind("any")).toBe(false);

      expect((await sendViaBridge("PUT", "/api/mini-apps/order", { appIds: [id] })).status).toBe(200);
      expect(reorder).toHaveBeenCalledWith(expect.anything(), [id]);

      const docRes = await sendViaBridge("GET", `/api/mini-apps/${id}`);
      expect(docRes.status).toBe(200);
      expect(docRes.headers["cache-control"]).toBe("private, no-cache");
      const notModified = await sendViaBridge("GET", `/api/mini-apps/${id}`, undefined, { "if-none-match": String(docRes.headers.etag) });
      expect(notModified.status).toBe(304);

      expect((await sendViaBridge("GET", `/api/mini-apps/${id}/state`)).status).toBe(200);
      expect((await sendViaBridge("POST", `/api/mini-apps/${id}/query`, { queryId: "q", expectedRevision: 1 })).status).toBe(200);
      expect((await sendViaBridge("POST", `/api/mini-apps/${id}/query-batch`, { queries: [] })).status).toBe(200);
      expect((await sendViaBridge("POST", `/api/mini-apps/${id}/dashboard`, { resource: "teams" })).status).toBe(200);

      const kvPut = await sendViaBridge("PUT", `/api/mini-apps/${id}/kv`, { entries: { theme: "compact" }, expectedRevision: 1 });
      expect(kvPut.status).toBe(200);
      const kvGet = await sendViaBridge("GET", `/api/mini-apps/${id}/kv`);
      expect(kvGet.status).toBe(200);
      expect(kvGet.json?.entries).toEqual({ theme: "compact" });
      const bootstrapRes = await sendViaBridge("POST", `/api/mini-apps/${id}/bootstrap`, {});
      expect(bootstrapRes.status).toBe(200);
      expect(bootstrapRes.json).toEqual(expect.objectContaining({ notModified: false }));

      const kvDel = await sendViaBridge("DELETE", `/api/mini-apps/${id}/kv`, { keys: ["theme"], expectedRevision: 1 });
      expect(kvDel.status).toBe(200);

      const actionRes = await sendViaBridge("POST", `/api/mini-apps/${id}/action`, {
        expectedRevision: 1,
        requestKey: "pwa-run-routine-1",
        action: { kind: "run-routine", routineId: "routine-1" },
      });
      expect(actionRes.status).toBe(200);
      expect(runRoutine).toHaveBeenCalledWith({ appId: id, responsibleBotId: "bot-1", routineId: "routine-1" });

      const updateRecordRes = await sendViaBridge("POST", `/api/mini-apps/${id}/action`, {
        expectedRevision: 1,
        requestKey: "pwa-update-record-1",
        action: { kind: "update-record", table: "items", where: { id: "row-1" }, set: { status: "resolved" } },
      });
      expect(updateRecordRes.status).toBe(200);
      expect(updateRecord).toHaveBeenCalledTimes(1);

      expect((await sendViaBridge("GET", `/api/mini-apps/${id}/github-activity/media?expectedRevision=1&url=https://mxhan.com/a.png&sha256=${"b".repeat(64)}`)).status).toBe(200);
      expect((await sendViaBridge("GET", `/api/mini-apps/${id}/hongguo/cover?expectedRevision=1&url=https://p.fqnovelpic.com/poster.heic`)).status).toBe(200);
      expect((await sendViaBridge("GET", `/api/mini-apps/${id}/hongguo/media/tok_1?expectedRevision=1`)).status).toBe(200);
      expect((await sendViaBridge("POST", `/api/mini-apps/${id}/hongguo/catalog`, { expectedRevision: 1, mode: "popular" })).status).toBe(200);
      expect((await sendViaBridge("POST", `/api/mini-apps/${id}/hongguo/series`, { expectedRevision: 1, seriesId: "s1" })).status).toBe(200);
      expect((await sendViaBridge("POST", `/api/mini-apps/${id}/hongguo/playback`, { expectedRevision: 1, seriesId: "s1", episodeId: "e1" })).status).toBe(200);
      expect((await sendViaBridge("POST", `/api/mini-apps/${id}/hongguo/history`, { expectedRevision: 1, action: "list" })).status).toBe(200);
      expect((await sendViaBridge("POST", `/api/mini-apps/${id}/hongguo/preferences`, { expectedRevision: 1, autoplayNext: true })).status).toBe(200);

      // Paired owner PWA session may check and apply verified release updates while preserving expectedRevision/requestKey.
      const checkRes = await sendViaBridge("GET", `/api/mini-apps/${id}/update`);
      expect(checkRes.status).toBe(200);
      expect(checkUpdate).toHaveBeenCalledTimes(1);
      const updatePayload = {
        appVersion: "1.1.0",
        sourceCommit: "a".repeat(40),
        expectedRevision: 1,
        requestKey: "pwa-update-1",
      };
      const applyRes = await sendViaBridge("POST", `/api/mini-apps/${id}/update`, updatePayload);
      expect(applyRes.status).toBe(200);
      expect(applyUpdate).toHaveBeenCalledWith(expect.objectContaining({ writeAllowed: true }), id, updatePayload, expect.any(AbortSignal));

      // Admin/destructive/host routes (including auto-update policy toggles) remain 403 for paired PWA clients.
      for (const [method, path, body] of [
        ["POST", "/api/mini-apps", { slug: "evil" }],
        ["POST", `/api/mini-apps/${id}/publish`, { slug: "evil" }],
        ["POST", `/api/mini-apps/${id}/grants`, {}],
        ["POST", `/api/mini-apps/${id}/rollback`, {}],
        ["POST", `/api/mini-apps/${id}/archive`, {}],
        ["GET", "/api/mini-apps/update-policy", undefined],
        ["PUT", "/api/mini-apps/update-policy", { autoUpdate: true }],
        ["PUT", `/api/mini-apps/${id}/auto-update`, { autoUpdate: true }],
        ["POST", `/api/mini-apps/${id}/agent-md`, {}],
        ["PUT", `/api/mini-apps/${id}/agent-md`, {}],
        ["GET", "/api/mini-apps/sources", undefined],
        ["POST", "/api/mini-apps/sources", { botId: "bot-1" }],
        ["POST", `/api/mini-apps/sources/${id}/page`, {}],
        ["POST", "/api/mini-apps/defaults", {}],
        ["POST", "/api/mini-apps/report-source", {}],
        ["POST", "/api/mini-apps/suggestions", {}],
      ] as const) {
        const denied = await sendViaBridge(method, path, body);
        expect(denied.status, `${method} ${path}`).toBe(403);
      }
      expect(publish).not.toHaveBeenCalled();
      expect(updateGrants).not.toHaveBeenCalled();
      expect(rollback).not.toHaveBeenCalled();
      expect(archive).not.toHaveBeenCalled();
      expect(updatePolicy).not.toHaveBeenCalled();
      expect(setUpdatePolicy).not.toHaveBeenCalled();
      expect(setAppAutoUpdate).not.toHaveBeenCalled();

      // Local owner can inspect and toggle workspace and per-app auto-update settings.
      const callAsLocal = async (method: string, path: string, body?: unknown, auth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] }) => {
        const req = new IncomingMessage(new Socket());
        Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.0.1", configurable: true });
        const jsonSpy = vi.fn();
        await route({
          method,
          path,
          url: new URL(path, "http://127.0.0.1"),
          req,
          res: new ServerResponse(req),
          auth,
          json: jsonSpy,
          readBody: async () => body,
        });
        return jsonSpy.mock.calls[0] as [ServerResponse, number, Record<string, unknown>];
      };
      expect((await callAsLocal("GET", "/api/mini-apps/update-policy"))[1]).toBe(200);
      expect((await callAsLocal("PUT", "/api/mini-apps/update-policy", { autoUpdate: true }))[1]).toBe(200);
      expect((await callAsLocal("PUT", `/api/mini-apps/${id}/auto-update`, { autoUpdate: true }))[1]).toBe(200);
      expect(setUpdatePolicy).toHaveBeenCalledWith(expect.anything(), { autoUpdate: true });
      expect(setAppAutoUpdate).toHaveBeenCalledWith(expect.anything(), id, { autoUpdate: true });

      // Companion device loopback callers remain 403 on update and auto-update routes.
      const companionAuth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], companionDevice: "comp-1" };
      expect((await callAsLocal("GET", `/api/mini-apps/${id}/update`, undefined, companionAuth))[1]).toBe(403);
      expect((await callAsLocal("POST", `/api/mini-apps/${id}/update`, updatePayload, companionAuth))[1]).toBe(403);
      expect((await callAsLocal("PUT", "/api/mini-apps/update-policy", { autoUpdate: true }, companionAuth))[1]).toBe(403);

      // Negative auth invariants: non-PWA session, teamRole session, missing client scope, !localEnabled, and non-bridge socket.
      checkUpdate.mockClear();
      applyUpdate.mockClear();
      const { pwa: _pwa, ...nonPwaRecord } = pwaSession.session;
      currentAuth = {
        kind: "session",
        via: "bearer",
        scopes: ["client"],
        session: nonPwaRecord,
      };
      expect((await sendViaBridge("GET", "/api/mini-apps")).status).toBe(403);
      expect((await sendViaBridge("GET", `/api/mini-apps/${id}/update`)).status).toBe(403);
      expect((await sendViaBridge("POST", `/api/mini-apps/${id}/update`, updatePayload)).status).toBe(403);

      currentAuth = {
        kind: "session",
        via: "bearer",
        scopes: ["client"],
        session: { ...pwaSession.session, teamRole: "member" },
      };
      expect((await sendViaBridge("GET", "/api/mini-apps")).status).toBe(403);
      expect((await sendViaBridge("GET", `/api/mini-apps/${id}/update`)).status).toBe(403);
      expect((await sendViaBridge("POST", `/api/mini-apps/${id}/update`, updatePayload)).status).toBe(403);

      currentAuth = {
        kind: "session",
        via: "bearer",
        scopes: [],
        session: { ...pwaSession.session },
      };
      expect((await sendViaBridge("GET", "/api/mini-apps")).status).toBe(403);
      expect((await sendViaBridge("POST", `/api/mini-apps/${id}/update`, updatePayload)).status).toBe(403);

      currentAuth = pwaSession;
      localEnabled = false;
      expect((await sendViaBridge("GET", "/api/mini-apps")).status).toBe(403);
      expect((await sendViaBridge("POST", `/api/mini-apps/${id}/update`, updatePayload)).status).toBe(403);
      localEnabled = true;

      const directReq = new IncomingMessage(new Socket());
      Object.defineProperty(directReq.socket, "remoteAddress", { value: "127.0.0.1", configurable: true });
      const directJson = vi.fn();
      await route({
        method: "GET",
        path: "/api/mini-apps",
        url: new URL("http://127.0.0.1/api/mini-apps"),
        req: directReq,
        res: new ServerResponse(directReq),
        auth: pwaSession,
        json: directJson,
        readBody: async () => null,
      });
      expect(directJson).toHaveBeenCalledWith(expect.any(ServerResponse), 403, {
        error: "Mini Apps are available only to this local workspace's owner.",
      });
      expect((await callAsLocal("POST", `/api/mini-apps/${id}/update`, updatePayload, pwaSession))[1]).toBe(403);
      expect(checkUpdate).not.toHaveBeenCalled();
      expect(applyUpdate).not.toHaveBeenCalled();
    } finally {
      getCover.mockRestore();
      fetchMedia.mockRestore();
      bridge.stop();
      db.prepare("DELETE FROM mini_app_receipts WHERE target = ?").run(id);
      db.prepare("DELETE FROM mini_app_versions WHERE app_id = ?").run(id);
      db.prepare("DELETE FROM mini_app_kv WHERE app_id = ?").run(id);
      db.prepare("DELETE FROM mini_apps WHERE id = ?").run(id);
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await removeTempDir(dataDir);
    }
  });

  it("bridges Mini App viewer, query, dashboard, KV, action, suggestions, and media routes for verified Tailnet peer cookie sessions while keeping host mutations owner-only", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const list = vi.fn((_actor: { canBind(id: string): boolean }) => [{ id, status: "active" }]);
    const reorder = vi.fn(() => [{ id, status: "active" }]);
    const document = vi.fn(() => ({ app: { id, revision: 1, templateVersion: 1, status: "active", slug: "test" }, html: "<p>ok</p>", bindings: [] }));
    const state = vi.fn(async () => ({ appId: id, revision: 1, templateVersion: 1, status: "active", data: [] }));
    const query = vi.fn(async () => ({ rows: [], truncated: false }));
    const dashboardRead = vi.fn(async () => ({ appId: id, revision: 1, resource: "teams", snapshot: {} }));
    const suggestionsRead = vi.fn(() => ({ botId: "bot-1", threadId: "t-1", suggestions: [], refreshPending: false, status: "ready" as const }));
    const publish = vi.fn();
    const archive = vi.fn();
    const checkUpdate = vi.fn();
    const applyUpdate = vi.fn();
    let localEnabled = true;
    let tailnetSharingEnabled = true;
    let tailnetServedOrigin: string | null = "https://macmini-2.tail2fae13.ts.net";

    const route = createMiniAppRoutes({
      localEnabled: () => localEnabled,
      tailnetSharingEnabled: () => tailnetSharingEnabled,
      tailnetServedOrigin: () => tailnetServedOrigin,
      apps: { list, reorder, document, state, query, dashboardRead, publish, archive, checkUpdate, applyUpdate },
      suggestions: { read: suggestionsRead },
    } as unknown as Parameters<typeof createMiniAppRoutes>[0]);

    const tailnetCookieAuth: RequestAuth = {
      kind: "session",
      via: "cookie",
      scopes: ["admin", "client"],
      session: {
        id: "tailnet-session-1",
        tokenHash: "c".repeat(64),
        label: "Alice-MacBook-Pro",
        userId: "tailscale:6388675453746008",
        cookieOnly: true,
        tailnetPeer: true,
        scopes: ["admin", "client"],
        createdAt: 1,
        lastSeenAt: 1,
        expiresAt: Date.now() + 60_000,
      },
    };

    const call = async (
      method: string,
      path: string,
      auth: RequestAuth = tailnetCookieAuth,
      body?: unknown,
      transport: { remoteAddress?: string; headers?: Record<string, string> } = {},
    ) => {
      const req = new IncomingMessage(new Socket());
      Object.defineProperty(req.socket, "remoteAddress", { value: transport.remoteAddress ?? "100.66.4.35", configurable: true });
      if (transport.headers) Object.assign(req.headers, transport.headers);
      const res = new ServerResponse(req);
      const json = vi.fn();
      await route({
        method,
        path,
        url: new URL(`https://macmini-2.tail2fae13.ts.net${path}`),
        req,
        res,
        auth,
        json,
        readBody: async () => body ?? {},
      });
      return { status: json.mock.calls.at(-1)?.[1] as number | undefined, body: json.mock.calls.at(-1)?.[2] };
    };

    expect((await call("GET", "/api/mini-apps")).status).toBe(200);
    expect(list).toHaveBeenCalledTimes(1);
    const passedActor = list.mock.calls[0]?.[0];
    expect(passedActor?.canBind("any")).toBe(false);
    // Verified tailscale serve loopback proxy request is also allowed.
    expect((await call("GET", "/api/mini-apps", tailnetCookieAuth, undefined, {
      remoteAddress: "127.0.0.1",
      headers: {
        host: "macmini-2.tail2fae13.ts.net",
        "tailscale-user-login": "alice@example.com",
        "x-forwarded-for": "100.66.4.35",
      },
    })).status).toBe(200);
    expect((await call("PUT", "/api/mini-apps/order", tailnetCookieAuth, { appIds: [id] })).status).toBe(200);
    expect((await call("GET", `/api/mini-apps/${id}`)).status).toBe(200);
    expect((await call("GET", `/api/mini-apps/${id}/state`)).status).toBe(200);
    expect((await call("POST", `/api/mini-apps/${id}/query`, tailnetCookieAuth, { queryId: "q", expectedRevision: 1 })).status).toBe(200);
    expect((await call("POST", `/api/mini-apps/${id}/dashboard`, tailnetCookieAuth, { resource: "teams", expectedRevision: 1 })).status).toBe(200);
    expect((await call("POST", "/api/mini-apps/suggestions", tailnetCookieAuth, { botId: "bot-1", threadId: "t-1" })).status).toBe(200);
    expect(suggestionsRead).toHaveBeenCalledTimes(1);

    // Host-owner mutations remain 403 for Tailnet peer sessions.
    for (const [method, path, body] of [
      ["POST", "/api/mini-apps", { slug: "evil" }],
      ["POST", "/api/mini-apps/defaults", {}],
      ["POST", `/api/mini-apps/${id}/publish`, {}],
      ["POST", `/api/mini-apps/${id}/archive`, {}],
      ["GET", `/api/mini-apps/${id}/update`, undefined],
      ["POST", `/api/mini-apps/${id}/update`, {}],
      ["GET", "/api/mini-apps/update-policy", undefined],
      ["PUT", "/api/mini-apps/update-policy", { autoUpdate: true }],
      ["PUT", `/api/mini-apps/${id}/auto-update`, { autoUpdate: true }],
      ["POST", `/api/mini-apps/${id}/agent-md`, {}],
      ["GET", "/api/mini-apps/sources", undefined],
    ] as const) {
      expect((await call(method, path, tailnetCookieAuth, body)).status, `${method} ${path}`).toBe(403);
    }
    expect(publish).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
    expect(checkUpdate).not.toHaveBeenCalled();
    expect(applyUpdate).not.toHaveBeenCalled();

    // Negative transport invariants: Funnel header, non-Tailnet LAN IP, loopback without tailscale-serve headers, or disabled sharing stay 403.
    expect((await call("GET", "/api/mini-apps", tailnetCookieAuth, undefined, {
      remoteAddress: "100.66.4.35",
      headers: { "tailscale-funnel-request": "?1" },
    })).status).toBe(403);
    expect((await call("GET", "/api/mini-apps", tailnetCookieAuth, undefined, {
      remoteAddress: "192.168.1.42",
    })).status).toBe(403);
    expect((await call("GET", "/api/mini-apps", tailnetCookieAuth, undefined, {
      remoteAddress: "127.0.0.1",
      headers: { host: "127.0.0.1:8799" },
    })).status).toBe(403);

    tailnetSharingEnabled = false;
    expect((await call("GET", "/api/mini-apps")).status).toBe(403);
    tailnetSharingEnabled = true;

    tailnetServedOrigin = null;
    expect((await call("GET", "/api/mini-apps", tailnetCookieAuth, undefined, {
      remoteAddress: "127.0.0.1",
      headers: {
        host: "macmini-2.tail2fae13.ts.net",
        "tailscale-user-login": "alice@example.com",
        "x-forwarded-for": "100.66.4.35",
      },
    })).status).toBe(403);
    tailnetServedOrigin = "https://macmini-2.tail2fae13.ts.net";

    // Negative session invariants: bearer auth, missing tailnetPeer/cookieOnly flags, email/membershipAuthority, teamRole, missing admin scope, pwa flag, or !localEnabled stay 403.
    const invalidAuths: RequestAuth[] = [
      { ...tailnetCookieAuth, via: "bearer" },
      { ...tailnetCookieAuth, scopes: ["client"] },
      { ...tailnetCookieAuth, session: { ...tailnetCookieAuth.session, tailnetPeer: undefined } },
      { ...tailnetCookieAuth, session: { ...tailnetCookieAuth.session, cookieOnly: undefined } },
      { ...tailnetCookieAuth, session: { ...tailnetCookieAuth.session, email: "alice@example.com" } },
      { ...tailnetCookieAuth, session: { ...tailnetCookieAuth.session, membershipAuthority: "portal" } },
      { ...tailnetCookieAuth, session: { ...tailnetCookieAuth.session, teamRole: "admin" } },
      { ...tailnetCookieAuth, session: { ...tailnetCookieAuth.session, pwa: true } },
    ];
    for (const invalid of invalidAuths) {
      expect((await call("GET", "/api/mini-apps", invalid)).status).toBe(403);
    }

    localEnabled = false;
    expect((await call("GET", "/api/mini-apps")).status).toBe(403);
  });

  it("enforces owner-only access on /vault GET, PUT, and DELETE routes and performs vault CRUD", async () => {
    const id = "22222222-2222-4222-8222-222222222222";
    const vaultDir = mkdtempSync(join(tmpdir(), "omb-route-vault-"));
    const { applicationDatabase } = await import("../message-db.ts");
    const db = applicationDatabase();
    ensureMiniApps(db);
    db.prepare(`
      INSERT INTO mini_apps (id, owner_id, slug, title, description, status, revision, template_version, publishers, created_at, updated_at)
      VALUES (?, ?, 'knowledge-base', 'Knowledge Base', 'Local vault', 'active', 1, 1, '[]', 1, 1)
    `).run(id, MINI_APPS_OWNER);

    try {
      const route = createMiniAppRoutes({
        localEnabled: () => true,
        tailnetSharingEnabled: () => true,
        tailnetServedOrigin: () => "https://macmini-2.tail2fae13.ts.net",
        vaultDir,
      } as unknown as Parameters<typeof createMiniAppRoutes>[0]);

      const call = async (
        method: string,
        path: string,
        auth: RequestAuth,
        body?: unknown,
        peer = "127.0.0.1",
      ) => {
        const req = new IncomingMessage(new Socket());
        req.method = method;
        req.url = path;
        Object.defineProperty(req.socket, "remoteAddress", { value: peer, configurable: true });
        const res = new ServerResponse(req);
        const json = vi.fn();
        await route({
          method,
          path,
          url: new URL(`http://127.0.0.1${path}`),
          req,
          res,
          auth,
          json,
          readBody: async () => body ?? {},
        });
        return { status: json.mock.calls.at(-1)?.[1] as number | undefined, body: json.mock.calls.at(-1)?.[2] as Record<string, unknown> | undefined };
      };

      const ownerAuth: RequestAuth = { kind: "loopback", scopes: ["admin"] };
      const tailnetAuth: RequestAuth = {
        kind: "session",
        via: "cookie",
        scopes: ["admin", "client"],
        session: {
          id: "tailnet-viewer",
          tokenHash: "0".repeat(64),
          label: "Tailnet Peer",
          cookieOnly: true,
          tailnetPeer: true,
          scopes: ["admin", "client"],
          createdAt: 1,
          lastSeenAt: 1,
          expiresAt: Date.now() + 60_000,
        },
      };
      const pwaAuth: RequestAuth = {
        kind: "session",
        via: "bearer",
        scopes: ["client"],
        session: {
          id: "pwa-viewer",
          tokenHash: "1".repeat(64),
          label: "PWA Peer",
          pwa: true,
          scopes: ["client"],
          createdAt: 1,
          lastSeenAt: 1,
          expiresAt: Date.now() + 60_000,
        },
      };

      for (const method of ["GET", "PUT", "DELETE"] as const) {
        const deniedTailnet = await call(method, `/api/mini-apps/${id}/vault`, tailnetAuth, { filePath: "a.md", content: "x" }, "100.66.4.35");
        expect(deniedTailnet.status, `tailnet ${method}`).toBe(403);
        const deniedPwa = await call(method, `/api/mini-apps/${id}/vault`, pwaAuth, { filePath: "a.md", content: "x" });
        expect(deniedPwa.status, `pwa ${method}`).toBe(403);
      }

      const empty = await call("GET", `/api/mini-apps/${id}/vault`, ownerAuth);
      expect(empty.status).toBe(200);
      expect(empty.body?.docs).toEqual([]);

      const putRes = await call("PUT", `/api/mini-apps/${id}/vault`, ownerAuth, {
        filePath: "notes/hello.md",
        title: "Hello",
        tags: ["sec", "vault"],
        content: "# Hello\n\nBody",
      });
      expect(putRes.status).toBe(200);
      expect((putRes.body?.docs as Array<{ file_path: string }>)?.[0]?.file_path).toBe("notes/hello.md");

      const readRes = await call("GET", `/api/mini-apps/${id}/vault`, ownerAuth);
      expect(readRes.status).toBe(200);
      expect(readRes.body?.docs).toHaveLength(1);

      const delRes = await call("DELETE", `/api/mini-apps/${id}/vault`, ownerAuth, { filePath: "notes/hello.md" });
      expect(delRes.status).toBe(200);
      expect(delRes.body?.docs).toEqual([]);
    } finally {
      db.prepare("DELETE FROM mini_apps WHERE id = ?").run(id);
      removeTempDir(vaultDir);
    }
  });

  it("enforces owner-only access on /signpost GET and POST routes and runs whitelisted bridge ops", async () => {
    const id = "33333333-3333-4333-8333-333333333333";
    const cliDir = mkdtempSync(join(tmpdir(), "omb-route-signpost-"));
    mkdirSync(join(cliDir, "src"), { recursive: true });
    writeFileSync(join(cliDir, "src", "cli.mjs"), "// mock\n", "utf8");
    const { applicationDatabase } = await import("../message-db.ts");
    const db = applicationDatabase();
    ensureMiniApps(db);
    db.prepare(`
      INSERT OR REPLACE INTO mini_apps (id, owner_id, slug, title, description, status, revision, template_version, publishers, created_at, updated_at)
      VALUES (?, ?, 'signpost', 'Signpost', 'Local Signpost', 'active', 1, 1, '[]', 1, 1)
    `).run(id, MINI_APPS_OWNER);
    db.prepare(`
      INSERT OR REPLACE INTO mini_app_versions (app_id, version, doc, title, description, bindings, created_at)
      VALUES (?, 1, 'doc-sp', 'Signpost', 'Local Signpost', '[]', 1)
    `).run(id);

    const header = "row_key\tplatform\taccount_no\tconnection\thealth\trenewal\tchecked_at\tsuccess_at\tpending\twaiting\trunning\tunknown_result\tcompleted\talerts\tnext_expiry\tsource_state\tsnapshot_at";
    const row = "github:catalog\tgithub\t\tcatalog\tunchecked\tunsupported\t\t\t0\t0\t0\t0\t0\t0\t\toffline\t2026-12-23T10:00:00.000Z";
    const route = createMiniAppRoutes({
      localEnabled: () => true,
      tailnetSharingEnabled: () => true,
      tailnetServedOrigin: () => "https://mac.tailnet.ts.net",
      signpostLocalDir: cliDir,
      signpostRunner: {
        execFile: async (command: string, args: string[]) => {
          if (command === "gh" && args[0] === "auth") return { ok: true, code: 0, stdout: "ok", stderr: "" };
          if (command === "gh" && args[0] === "api") return { ok: true, code: 0, stdout: "MashellHan\n", stderr: "" };
          if (args[1] === "status") return { ok: true, code: 0, stdout: JSON.stringify({ source: "offline", mode: "local", updatedAt: "2026-12-23T10:00:00.000Z", connectionCount: 0, taskCount: 0, openAlertCount: 0 }), stderr: "" };
          if (args[1] === "dashboard") return { ok: true, code: 0, stdout: `${header}\n${row}\n`, stderr: "" };
          if (args[1] === "task") return { ok: true, code: 0, stdout: JSON.stringify({ tasks: [] }), stderr: "" };
          if (args[1] === "notifications") return { ok: true, code: 0, stdout: JSON.stringify({ notifications: [] }), stderr: "" };
          return { ok: true, code: 0, stdout: JSON.stringify({ connections: [] }), stderr: "" };
        },
        spawnDetachedServe: () => {},
        probeConsoleOverview: async () => ({ online: false }),
        openBrowserUrl: async () => ({ opened: false }),
        sleep: async () => {},
      },
      apps: {} as never,
    } as unknown as Parameters<typeof createMiniAppRoutes>[0]);

    const call = async (method: string, path: string, auth: RequestAuth, body?: unknown, remoteAddress = "127.0.0.1") => {
      let status = 200;
      let payload: Record<string, unknown> | undefined;
      const req = {
        headers: remoteAddress.startsWith("100.") ? { host: "mac.tailnet.ts.net" } : { "x-omb-pwa-bridge": "1" },
        socket: { remoteAddress },
      } as unknown as IncomingMessage;
      const res = { setHeader() {} } as unknown as ServerResponse;
      await route({
        req,
        res,
        url: new URL(`http://127.0.0.1${path}`),
        path,
        method,
        auth,
        json: (_r, code, data) => { status = code; payload = data as Record<string, unknown>; },
        readBody: async () => body,
      });
      return { status, body: payload };
    };

    try {
      const ownerAuth: RequestAuth = { kind: "loopback", scopes: ["admin"] };
      const pwaAuth: RequestAuth = {
        kind: "session",
        via: "cookie",
        scopes: ["client"],
        session: {
          id: "pwa-sp",
          tokenHash: "hash-sp",
          label: "PWA",
          pwa: true,
          scopes: ["client"],
          createdAt: 1,
          lastSeenAt: 1,
          expiresAt: Date.now() + 60_000,
        },
      };

      expect((await call("GET", `/api/mini-apps/${id}/signpost`, pwaAuth)).status).toBe(403);
      expect((await call("POST", `/api/mini-apps/${id}/signpost`, pwaAuth, { op: "sync" })).status).toBe(403);
      expect((await call("DELETE", `/api/mini-apps/${id}/signpost`, ownerAuth)).status).toBe(405);

      const snap = await call("GET", `/api/mini-apps/${id}/signpost`, ownerAuth);
      expect(snap.status).toBe(200);
      expect(snap.body?.rows).toHaveLength(1);

      const probed = await call("POST", `/api/mini-apps/${id}/signpost`, ownerAuth, { op: "probe-local-cli", platform: "github" });
      expect(probed.status).toBe(200);
      expect(probed.body?.probes).toMatchObject([{ platform: "github", installed: true, authenticated: true }]);

      const rejected = await call("POST", `/api/mini-apps/${id}/signpost`, ownerAuth, { op: "connect", platform: "github", adapter: "github-gh", token: "bad" });
      expect(rejected.status).toBe(400);
      expect(rejected.body?.code).toBe("signpost_secret_forbidden");
    } finally {
      db.prepare("DELETE FROM mini_app_versions WHERE app_id = ?").run(id);
      db.prepare("DELETE FROM mini_apps WHERE id = ?").run(id);
      await removeTempDir(cliDir);
    }
  });

  it("handles POST /api/mini-apps/:id/bootstrap with ETag/revision validators, headers, and viewer auth", async () => {
    const id = "44444444-4444-4444-8444-444444444444";
    const etag = `W/"${id}:3:2:0123456789abcdef"`;
    const statePayload = {
      appId: id,
      revision: 3,
      templateVersion: 2,
      status: "active" as const,
      data: [{ datasetId: "55555555-5555-4555-8555-555555555555", revision: 7 }],
    };
    const documentPayload = {
      app: { id, slug: "demo", title: "Demo", description: "", status: "active", revision: 3, templateVersion: 2, publisherBotIds: [], createdAt: 1, updatedAt: 1 },
      html: "<p>hello</p>",
      bindings: [],
      versions: [{ version: 2, createdAt: 1, title: "Demo" }],
    };
    const state = vi.fn(async () => statePayload);
    const documentMeta = vi.fn(() => ({ app: documentPayload.app, docId: "0123456789abcdef", etag }));
    const document = vi.fn(() => documentPayload);
    const route = createMiniAppRoutes({
      localEnabled: () => true,
      apps: { state, documentMeta, document } as never,
    } as unknown as Parameters<typeof createMiniAppRoutes>[0]);

    const call = async (method: string, auth: RequestAuth, body?: unknown, remoteAddress = "127.0.0.1") => {
      let status = 200;
      let payload: Record<string, unknown> | undefined;
      const headers = new Map<string, string>();
      const req = {
        headers: auth.kind === "session" ? { "x-omb-pwa-bridge": "1" } : {},
        socket: { remoteAddress },
      } as unknown as IncomingMessage;
      const res = {
        setHeader(name: string, value: string) { headers.set(name.toLowerCase(), value); },
      } as unknown as ServerResponse;
      const path = `/api/mini-apps/${id}/bootstrap`;
      await route({
        req,
        res,
        url: new URL(`http://127.0.0.1${path}`),
        path,
        method,
        auth,
        json: (_r, code, data) => { status = code; payload = data as Record<string, unknown>; },
        readBody: async () => body,
      });
      return { status, body: payload, headers };
    };

    const ownerAuth: RequestAuth = { kind: "loopback", scopes: ["admin"] };
    const pwaAuth: RequestAuth = {
      kind: "session",
      via: "bearer",
      scopes: ["client"],
      session: {
        id: "pwa-bs",
        tokenHash: "0".repeat(64),
        label: "PWA",
        pwa: true,
        scopes: ["client"],
        createdAt: 1,
        lastSeenAt: 1,
        expiresAt: Date.now() + 60_000,
      },
    };
    const unauthorizedAuth: RequestAuth = {
      kind: "session",
      via: "bearer",
      scopes: ["admin"],
      session: {
        id: "other",
        tokenHash: "1".repeat(64),
        label: "Other",
        scopes: ["admin"],
        createdAt: 1,
        lastSeenAt: 1,
        expiresAt: Date.now() + 60_000,
      },
    };

    // Unauthorized caller is refused 403; direct non-bridge PWA session is also refused 403; GET is refused 405; malformed body is 400.
    expect((await call("POST", unauthorizedAuth, {})).status).toBe(403);
    expect((await call("POST", pwaAuth, {})).status).toBe(403);
    expect((await call("GET", ownerAuth)).status).toBe(405);
    expect((await call("POST", ownerAuth, { extra: true })).status).toBe(400);
    expect((await call("POST", ownerAuth, { knownRevision: 0 })).status).toBe(400);
    expect(state).not.toHaveBeenCalled();

    // Cold open returns state + full document + etag.
    const cold = await call("POST", ownerAuth, {});
    expect(cold.status).toBe(200);
    expect(cold.headers.get("cache-control")).toBe("private, no-cache");
    expect(cold.headers.get("etag")).toBe(etag);
    expect(cold.body).toEqual({ state: statePayload, document: documentPayload, notModified: false, etag });
    expect(document).toHaveBeenCalledTimes(1);

    // Matching knownEtag returns document: null, notModified: true without reading document.
    const hitEtag = await call("POST", ownerAuth, { knownEtag: etag });
    expect(hitEtag.status).toBe(200);
    expect(hitEtag.headers.get("etag")).toBe(etag);
    expect(hitEtag.body).toEqual({ state: statePayload, document: null, notModified: true, etag });
    expect(document).toHaveBeenCalledTimes(1);

    // Mismatched knownEtag forces full document even if knownRevision & knownTemplateVersion match.
    const missEtag = await call("POST", ownerAuth, {
      knownEtag: `W/"${id}:3:2:ffffffffffffffff"`,
      knownRevision: 3,
      knownTemplateVersion: 2,
    });
    expect(missEtag.status).toBe(200);
    expect(missEtag.body).toEqual({ state: statePayload, document: documentPayload, notModified: false, etag });
    expect(document).toHaveBeenCalledTimes(2);

    // Matching knownRevision + knownTemplateVersion (without knownEtag) hits cache.
    const hitRev = await call("POST", ownerAuth, { knownRevision: 3, knownTemplateVersion: 2 });
    expect(hitRev.status).toBe(200);
    expect(hitRev.body).toEqual({ state: statePayload, document: null, notModified: true, etag });
    expect(document).toHaveBeenCalledTimes(2);

    // Changed revision or missing templateVersion misses cache and returns full document.
    const missRev = await call("POST", ownerAuth, { knownRevision: 2, knownTemplateVersion: 2 });
    expect(missRev.status).toBe(200);
    expect(missRev.body).toEqual({ state: statePayload, document: documentPayload, notModified: false, etag });
    expect(document).toHaveBeenCalledTimes(3);

    const partialRev = await call("POST", ownerAuth, { knownRevision: 3 });
    expect(partialRev.status).toBe(200);
    expect(partialRev.body?.notModified).toBe(false);
    expect(document).toHaveBeenCalledTimes(4);

    // Missing app propagates 404.
    state.mockRejectedValueOnce(appFailure(404, "Mini App not found."));
    expect((await call("POST", ownerAuth, {})).status).toBe(404);
  });

  it("piggybacks initialQueries, initialKv, and initialDashboard on POST /bootstrap with revision skipping, budgets, and fail-open guards", async () => {
    const id = randomUUID();
    const datasetA = "55555555-5555-4555-8555-555555555555";
    const datasetB = "66666666-6666-4666-8666-666666666666";
    const etag = `W/"${id}:4:2:0123456789abcdef"`;

    const bindings = [
      {
        id: "bind_a",
        datasetId: datasetA,
        source: { schema: "main", table: "ledger" },
        fields: { id: { column: "id", sourceType: "VARCHAR", as: "text" as const } },
        queries: {
          q_open: { kind: "rows" as const, columns: ["id"], parameters: {}, filters: [], orderBy: [], pageSize: 10 },
          q_param: { kind: "rows" as const, columns: ["id"], parameters: { currency: { type: "text" as const } }, filters: [], orderBy: [], pageSize: 10 },
          q_fail: { kind: "rows" as const, columns: ["id"], parameters: {}, filters: [], orderBy: [], pageSize: 10 },
          q_big: { kind: "rows" as const, columns: ["id"], parameters: {}, filters: [], orderBy: [], pageSize: 10 },
        },
      },
      {
        id: "bind_b",
        datasetId: datasetB,
        source: { schema: "main", table: "summary" },
        fields: { id: { column: "id", sourceType: "VARCHAR", as: "text" as const } },
        queries: {
          q_b: { kind: "rows" as const, columns: ["id"], parameters: {}, filters: [], orderBy: [], pageSize: 10 },
        },
      },
    ];

    let appStatus: "active" | "archived" = "active";
    let dashboardDecl: Record<string, unknown> | null = {
      kind: "usage",
      renderer: "html",
      htmlRole: "primary",
      editableFields: ["title", "description"],
      resources: ["usage"],
    };
    const makeState = () => ({
      appId: id,
      revision: 4,
      templateVersion: 2,
      status: appStatus,
      data: [
        { datasetId: datasetA, revision: 11 },
        { datasetId: datasetB, revision: 22 },
      ],
    });
    const makeApp = () => ({
      id,
      slug: "demo-initial",
      title: "Demo Initial",
      description: "",
      status: appStatus,
      revision: 4,
      templateVersion: 2,
      publisherBotIds: [],
      dashboard: dashboardDecl,
      createdAt: 1,
      updatedAt: 1,
    });
    const makeDoc = () => ({
      app: makeApp(),
      html: "<p>hello</p>",
      bindings,
      versions: [{ version: 2, createdAt: 1, title: "Demo Initial" }],
    });

    const { applicationDatabase } = await import("../message-db.ts");
    const db = applicationDatabase();
    ensureMiniApps(db);
    db.prepare(`
      INSERT OR REPLACE INTO mini_apps (id, owner_id, slug, title, description, status, revision, template_version, publishers, created_at, updated_at)
      VALUES (?, ?, 'demo-initial', 'Demo Initial', '', 'active', 4, 2, '[]', 1, 1)
    `).run(id, MINI_APPS_OWNER);

    const state = vi.fn(async () => makeState());
    const documentMeta = vi.fn(() => ({ app: makeApp(), docId: "0123456789abcdef", etag, bindings }));
    const document = vi.fn(() => makeDoc());
    const queryBatch = vi.fn(async (_actor: unknown, _appId: string, raw: { expectedRevision: number; queries: Array<{ queryId: string }> }) => ({
      appId: id,
      revision: raw.expectedRevision,
      results: raw.queries.map((item) => {
        if (item.queryId === "q_fail") {
          return { ok: false as const, status: 500, error: "transient query error" };
        }
        if (item.queryId === "q_big") {
          return { ok: true as const, result: { columns: [{ name: "id", type: "text" as const }], rows: [["x".repeat(800 * 1024)]], revision: 11 } };
        }
        const rev = item.queryId === "q_b" ? 22 : 11;
        return { ok: true as const, result: { columns: [{ name: "id", type: "text" as const }], rows: [[item.queryId]], revision: rev } };
      }),
    }));
    const dashboardRead = vi.fn(async (_actor: unknown, _appId: string, raw: { resource: string; expectedRevision: number }): Promise<{
      appId: string;
      revision: number;
      resource: string;
      snapshot: Record<string, unknown>;
    }> => ({
      appId: id,
      revision: raw.expectedRevision,
      resource: raw.resource,
      snapshot: { ok: true, resource: raw.resource },
    }));

    const route = createMiniAppRoutes({
      localEnabled: () => true,
      apps: { state, documentMeta, document, queryBatch, dashboardRead } as never,
    } as unknown as Parameters<typeof createMiniAppRoutes>[0]);

    const ownerAuth: RequestAuth = { kind: "loopback", scopes: ["admin"] };
    const unauthorizedAuth: RequestAuth = {
      kind: "session",
      via: "bearer",
      scopes: ["admin"],
      session: {
        id: "other-initial",
        tokenHash: "2".repeat(64),
        label: "Other",
        scopes: ["admin"],
        createdAt: 1,
        lastSeenAt: 1,
        expiresAt: Date.now() + 60_000,
      },
    };

    const call = async (method: string, path: string, auth: RequestAuth, body?: unknown) => {
      let status = 200;
      let payload: Record<string, unknown> | undefined;
      const req = { headers: {}, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
      const res = { setHeader() {} } as unknown as ServerResponse;
      await route({
        req,
        res,
        url: new URL(`http://127.0.0.1${path}`),
        path,
        method,
        auth,
        json: (_r, code, data) => { status = code; payload = data as Record<string, unknown>; },
        readBody: async () => body,
      });
      return { status, body: payload };
    };

    // Seed KV entries in both prefs and view-state namespaces.
    expect((await call("PUT", `/api/mini-apps/${id}/kv`, ownerAuth, { namespace: "prefs", entries: { theme: "dark" }, expectedRevision: 4 })).status).toBe(200);
    expect((await call("PUT", `/api/mini-apps/${id}/kv`, ownerAuth, { namespace: "view-state", entries: { tab: "summary" }, expectedRevision: 4 })).status).toBe(200);

    // 1. Unauthorized caller stays 403; invalid knownDataRevisions (negative or > 64 keys) stays 400.
    expect((await call("POST", `/api/mini-apps/${id}/bootstrap`, unauthorizedAuth, { includeInitialData: true })).status).toBe(403);
    expect((await call("POST", `/api/mini-apps/${id}/bootstrap`, ownerAuth, { knownDataRevisions: { [datasetA]: -1 } })).status).toBe(400);
    const tooManyRevs = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`ds-${i}`, i]));
    expect((await call("POST", `/api/mini-apps/${id}/bootstrap`, ownerAuth, { knownDataRevisions: tooManyRevs })).status).toBe(400);

    // 2. Legacy empty body stays strictly backward-compatible with no new fields.
    const legacy = await call("POST", `/api/mini-apps/${id}/bootstrap`, ownerAuth, {});
    expect(legacy.status).toBe(200);
    expect(legacy.body).not.toHaveProperty("initialQueries");
    expect(legacy.body).not.toHaveProperty("initialKv");
    expect(legacy.body).not.toHaveProperty("initialDashboard");
    expect(queryBatch).not.toHaveBeenCalled();
    expect(dashboardRead).not.toHaveBeenCalled();

    // 3. Cold open with includeInitialData + includeKv + includeDashboard:
    //    - executes parameterless queries only (skips q_param),
    //    - fail-open skips q_fail (error) and q_big (> 768KB budget),
    //    - returns initialKv (both namespaces) and initialDashboard ("usage").
    const full = await call("POST", `/api/mini-apps/${id}/bootstrap`, ownerAuth, {
      includeInitialData: true,
      includeKv: true,
      includeDashboard: true,
    });
    expect(full.status).toBe(200);
    expect(full.body?.notModified).toBe(false);
    expect(queryBatch).toHaveBeenCalledTimes(1);
    expect(queryBatch.mock.calls[0]?.[2]).toEqual({
      expectedRevision: 4,
      queries: [
        { queryId: "q_open", parameters: {} },
        { queryId: "q_fail", parameters: {} },
        { queryId: "q_big", parameters: {} },
        { queryId: "q_b", parameters: {} },
      ],
    });
    expect(full.body?.initialQueries).toEqual([
      { queryId: "q_open", datasetId: datasetA, dataRevision: 11, result: { columns: [{ name: "id", type: "text" }], rows: [["q_open"]], revision: 11 } },
      { queryId: "q_b", datasetId: datasetB, dataRevision: 22, result: { columns: [{ name: "id", type: "text" }], rows: [["q_b"]], revision: 22 } },
    ]);
    expect(full.body?.initialKv).toEqual({
      revision: 4,
      namespaces: { prefs: { theme: "dark" }, "view-state": { tab: "summary" } },
    });
    expect(full.body?.initialDashboard).toEqual({
      resource: "usage",
      revision: 4,
      result: { appId: id, revision: 4, resource: "usage", snapshot: { ok: true, resource: "usage" } },
    });

    // 4. Document ETag hit (notModified: true) + datasetA unchanged + datasetB changed -> still returns datasetB initialQueries in 1 RTT!
    queryBatch.mockClear();
    document.mockClear();
    const warmDelta = await call("POST", `/api/mini-apps/${id}/bootstrap`, ownerAuth, {
      knownEtag: etag,
      includeInitialData: true,
      knownDataRevisions: { [datasetA]: 11, [datasetB]: 21 },
    });
    expect(warmDelta.status).toBe(200);
    expect(warmDelta.body?.notModified).toBe(true);
    expect(warmDelta.body?.document).toBeNull();
    expect(document).not.toHaveBeenCalled();
    expect(queryBatch).toHaveBeenCalledTimes(1);
    expect(queryBatch.mock.calls[0]?.[2]).toEqual({
      expectedRevision: 4,
      queries: [{ queryId: "q_b", parameters: {} }],
    });
    expect(warmDelta.body?.initialQueries).toEqual([
      { queryId: "q_b", datasetId: datasetB, dataRevision: 22, result: { columns: [{ name: "id", type: "text" }], rows: [["q_b"]], revision: 22 } },
    ]);

    // 5. All datasets match knownDataRevisions -> skips queryBatch completely and omits initialQueries.
    queryBatch.mockClear();
    const allFresh = await call("POST", `/api/mini-apps/${id}/bootstrap`, ownerAuth, {
      knownEtag: etag,
      includeInitialData: true,
      knownDataRevisions: { [datasetA]: 11, [datasetB]: 22 },
    });
    expect(allFresh.status).toBe(200);
    expect(queryBatch).not.toHaveBeenCalled();
    expect(allFresh.body).not.toHaveProperty("initialQueries");

    // 6. Fail-open when queryBatch throws or dashboardRead throws / exceeds 1.2MB budget, or native renderer.
    queryBatch.mockRejectedValueOnce(new Error("db busy"));
    dashboardRead.mockResolvedValueOnce({
      appId: id,
      revision: 4,
      resource: "usage",
      snapshot: { blob: "z".repeat(1_250_000) },
    });
    const oversized = await call("POST", `/api/mini-apps/${id}/bootstrap`, ownerAuth, {
      knownEtag: etag,
      includeInitialData: true,
      includeDashboard: true,
    });
    expect(oversized.status).toBe(200);
    expect(oversized.body).not.toHaveProperty("initialQueries");
    expect(oversized.body).not.toHaveProperty("initialDashboard");

    // Native renderer dashboard is not piggybacked even when includeDashboard: true.
    dashboardRead.mockClear();
    dashboardDecl = {
      kind: "agent-team",
      renderer: "native",
      htmlRole: "fallback-only",
      editableFields: ["title", "description"],
      resources: ["teams", "activity"],
    };
    const nativeDash = await call("POST", `/api/mini-apps/${id}/bootstrap`, ownerAuth, {
      knownEtag: etag,
      includeDashboard: true,
    });
    expect(nativeDash.status).toBe(200);
    expect(dashboardRead).not.toHaveBeenCalled();
    expect(nativeDash.body).not.toHaveProperty("initialDashboard");

    // HTML agent-team dashboard selects "teams".
    dashboardDecl = {
      kind: "agent-team",
      renderer: "html",
      htmlRole: "primary",
      editableFields: ["title", "description"],
      resources: ["teams", "activity"],
    };
    const htmlTeam = await call("POST", `/api/mini-apps/${id}/bootstrap`, ownerAuth, {
      knownEtag: etag,
      includeDashboard: true,
    });
    expect(htmlTeam.status).toBe(200);
    expect(htmlTeam.body?.initialDashboard).toEqual({
      resource: "teams",
      revision: 4,
      result: { appId: id, revision: 4, resource: "teams", snapshot: { ok: true, resource: "teams" } },
    });

    // Archived app omits initialQueries, initialKv, and initialDashboard without failing bootstrap.
    queryBatch.mockClear();
    dashboardRead.mockClear();
    appStatus = "archived";
    const archived = await call("POST", `/api/mini-apps/${id}/bootstrap`, ownerAuth, {
      knownEtag: etag,
      includeInitialData: true,
      includeKv: true,
      includeDashboard: true,
    });
    expect(archived.status).toBe(200);
    expect(queryBatch).not.toHaveBeenCalled();
    expect(dashboardRead).not.toHaveBeenCalled();
    expect(archived.body).not.toHaveProperty("initialQueries");
    expect(archived.body).not.toHaveProperty("initialKv");
    expect(archived.body).not.toHaveProperty("initialDashboard");
  });

  it("authenticates paired PWA client-scope sessions end-to-end through resolveRequestAuth and pwa-bridge for POST /bootstrap", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-mini-app-pwa-e2e-auth-"));
    const id = "88888888-8888-4888-8888-888888888888";
    const etag = `W/"${id}:4:2:fedcba9876543210"`;
    const statePayload = {
      appId: id,
      revision: 4,
      templateVersion: 2,
      status: "active" as const,
      data: [{ datasetId: "99999999-9999-4999-8999-999999999999", revision: 2 }],
    };
    const documentPayload = {
      app: {
        id,
        slug: "pwa-e2e",
        title: "PWA E2E",
        description: "",
        status: "active",
        revision: 4,
        templateVersion: 2,
        publisherBotIds: [],
        createdAt: 1,
        updatedAt: 1,
      },
      html: "<main>ok</main>",
      bindings: [],
      versions: [{ version: 2, createdAt: 1, title: "PWA E2E" }],
    };

    const sessions = new SessionRegistry({ file: join(dataDir, "sessions.json") });
    const { credential } = sessions.openPairing({ scopes: ["client"], pwa: true });
    const paired = sessions.exchange({ code: credential, pwa: true, label: "iPhone PWA", source: "203.0.113.42" });
    if (!paired.ok) throw new Error(paired.error);

    const route = createMiniAppRoutes({
      localEnabled: () => true,
      apps: {
        state: vi.fn(async () => statePayload),
        documentMeta: vi.fn(() => ({ app: documentPayload.app, docId: "fedcba9876543210", etag, bindings: [] })),
        document: vi.fn(() => documentPayload),
      } as never,
    } as unknown as Parameters<typeof createMiniAppRoutes>[0]);

    const wss = new WebSocketServer({
      port: 0,
      host: "127.0.0.1",
      handleProtocols: (protocols) => (protocols.has(PWA_BRIDGE_SUBPROTOCOL) ? PWA_BRIDGE_SUBPROTOCOL : false),
    });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const port = (wss.address() as { port: number }).port;
    savePwaBridgeConfig(dataDir, {
      enabled: true,
      relayUrl: `http://127.0.0.1:${port}`,
      hostId: "host-bootstrap-auth",
      bridgeSecret: "omb_bridge_secret",
      pwaOrigin: "https://mymausbot.pages.dev",
      defaultBotId: null,
    });

    let relaySocket: WebSocket | null = null;
    const inflight = new Map<string, { status: number; headers: Record<string, string | string[]>; chunks: Buffer[] }>();
    const pending = new Map<string, (value: { status: number; headers: Record<string, string | string[]>; body: Buffer }) => void>();
    const hostReady = new Promise<void>((resolve) => {
      wss.on("connection", (ws) => {
        relaySocket = ws;
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
          if (msg.type === "hello") {
            resolve();
          } else if (msg.type === "res.head") {
            inflight.set(String(msg.streamId), {
              status: Number(msg.status),
              headers: (msg.headers ?? {}) as Record<string, string | string[]>,
              chunks: [],
            });
          } else if (msg.type === "res.body") {
            const entry = inflight.get(String(msg.streamId));
            if (!entry) return;
            if (msg.chunkB64) entry.chunks.push(Buffer.from(String(msg.chunkB64), "base64"));
            if (msg.eof === true) {
              inflight.delete(String(msg.streamId));
              pending.get(String(msg.streamId))?.({
                status: entry.status,
                headers: entry.headers,
                body: Buffer.concat(entry.chunks),
              });
              pending.delete(String(msg.streamId));
            }
          }
        });
      });
    });

    const bridge = startPwaBridge({
      dataDir,
      reconnectDelaysMs: [50],
      handle: async (req, res) => {
        const url = new URL(req.url ?? "/", "http://pwa-bridge.invalid");
        const gate = resolveRequestAuth(req, {
          sessions,
          cookieName: "omb_session_8799_env",
          streamPath: "/api/events",
          url,
        });
        if (!gate.auth) {
          res.writeHead(gate.status ?? 401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: gate.error ?? "unauthorized" }));
          return;
        }
        const handled = await route({
          method: req.method ?? "GET",
          path: url.pathname,
          url,
          req,
          res,
          auth: gate.auth,
          json: (target, status, payload) => {
            target.writeHead(status, { "content-type": "application/json" });
            target.end(JSON.stringify(payload));
          },
          readBody: async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            const text = Buffer.concat(chunks).toString("utf8");
            return text ? JSON.parse(text) : undefined;
          },
        });
        if (handled === PASS) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
        }
      },
    })!;

    const sendViaBridge = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const streamId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const response = new Promise<{ status: number; headers: Record<string, string | string[]>; body: Buffer }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`bridge stream timed out for ${method} ${path}`)), 3_000);
        pending.set(streamId, (value) => {
          clearTimeout(timer);
          resolve(value);
        });
      });
      const buf = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), "utf8");
      const reqHeaders: Record<string, string> = { ...headers };
      if (body !== undefined && !reqHeaders["content-type"]) reqHeaders["content-type"] = "application/json";
      relaySocket!.send(JSON.stringify({ type: "req.open", streamId, method, path, headers: reqHeaders, remoteAddr: "203.0.113.42" }));
      relaySocket!.send(JSON.stringify({ type: "req.body", streamId, chunkB64: buf.toString("base64"), eof: true }));
      const res = await response;
      let parsed: unknown = null;
      try { parsed = res.body.length ? JSON.parse(res.body.toString("utf8")) : null; } catch {}
      return { ...res, json: parsed as Record<string, unknown> | null };
    };

    try {
      await hostReady;
      const bootstrapPath = `/api/mini-apps/${id}/bootstrap`;

      // Valid paired PWA client-scope bearer token succeeds with HTTP 200 and full document/state.
      const okRes = await sendViaBridge("POST", bootstrapPath, {}, {
        authorization: `Bearer ${paired.token}`,
      });
      expect(okRes.status).toBe(200);
      expect(okRes.json).toEqual({
        state: statePayload,
        document: documentPayload,
        notModified: false,
        etag,
      });

      // Missing token on non-loopback bridge host is rejected with 403; invalid session token is rejected with 401.
      expect((await sendViaBridge("POST", bootstrapPath, {})).status).toBe(403);
      expect((await sendViaBridge("POST", bootstrapPath, {}, { authorization: "Bearer omb_sess_invalid_token" })).status).toBe(401);

      // Admin-only routes remain rejected with 403 at resolveRequestAuth for client-scope PWA tokens.
      expect((await sendViaBridge("POST", `/api/mini-apps/${id}/publish`, {}, { authorization: `Bearer ${paired.token}` })).status).toBe(403);
      expect((await sendViaBridge("GET", `/api/mini-apps/${id}/vault`, undefined, { authorization: `Bearer ${paired.token}` })).status).toBe(403);
    } finally {
      bridge.stop();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await removeTempDir(dataDir);
    }
  });
});
