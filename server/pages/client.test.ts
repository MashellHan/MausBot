import { describe, expect, it, vi } from "vitest";
import { pagesHomeSignature, type PagesAccess } from "./access.ts";
import { createPagesClient, SELF_HOSTED_MESSAGE, SIGN_IN_MESSAGE } from "./client.ts";

const PAGE_ID = "page0000000000000001";
const OTHER_PAGE_ID = "page0000000000000002";
const PAGE_URL = `https://${PAGE_ID}.pages.example.test/`;
const UNAVAILABLE_MSG = "Publishing isn't available right now. Try again in a few minutes.";
const NOT_TURNED_ON_MSG = "Publishing pages isn't turned on for this account yet.";
const DESKTOP_ACCESS: PagesAccess = { kind: "desktop", url: "https://admin.example.test/api/cloud/pages/token", token: "omb_pd_desktop_secret_token" };
const HOME_ACCESS: PagesAccess = { kind: "home", url: "https://admin.example.test/api/cloud/pages/token", machineId: "machine-42", secret: "bootstrap-secret-xyz" };
const FILES = [
  { path: "index.html", data: Buffer.from("<h1>Hi</h1>", "utf8") },
  { path: "app.js", data: Buffer.from("console.log(1);", "utf8") },
];

type FetchCall = { url: string; init: RequestInit | undefined };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function mintPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    token: "upload-token-123", pageId: PAGE_ID, uploadUrl: "https://worker.example.test///", pageUrl: PAGE_URL,
    limits: { pages: 5, bytes: 1024, files: 10, perHour: 20 }, ...overrides,
  };
}

function mockFetch(handlers: Array<(url: string, init: RequestInit | undefined) => Response | Promise<Response>>) {
  const calls: FetchCall[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const index = calls.length;
    calls.push({ url, init });
    const handler = handlers[index];
    if (!handler) throw new Error(`Unexpected fetch #${index}: ${url}`);
    return handler(url, init);
  });
  return { fetch: fn as unknown as typeof fetch, spy: fn, calls };
}

function headerValue(init: RequestInit | undefined, name: string): string | undefined {
  const headers = init?.headers;
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const target = name.toLowerCase();
  if (Array.isArray(headers)) return headers.find(([k]) => k.toLowerCase() === target)?.[1];
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === target) return v;
  return undefined;
}

describe("createPagesClient missing access", () => {
  it("returns unavailable when notOffered or selfHosted, and sign_in by default, with zero fetch calls", async () => {
    const http = mockFetch([]);
    const notOfferedClient = createPagesClient({ access: () => null, notOffered: () => true, selfHosted: true, fetch: http.fetch });
    expect(await notOfferedClient.publish({ title: "Demo", files: FILES, beforeUpload: vi.fn() }))
      .toEqual({ ok: false, reason: "unavailable", message: NOT_TURNED_ON_MSG });
    expect(await createPagesClient({ access: () => null, selfHosted: true, fetch: http.fetch }).unpublish(PAGE_ID))
      .toEqual({ ok: false, reason: "unavailable", message: SELF_HOSTED_MESSAGE });
    expect(await createPagesClient({ access: () => null, fetch: http.fetch }).confirmCreatedPage(PAGE_ID))
      .toEqual({ ok: false, reason: "sign_in", message: SIGN_IN_MESSAGE });
    expect(http.spy).not.toHaveBeenCalled();
  });
});

describe("createPagesClient mint auth and payloads", () => {
  it("sends desktop Bearer header and POST redirect:error for create/update/delete payloads", async () => {
    const http = mockFetch([() => jsonResponse(404, {}), () => jsonResponse(404, {}), () => jsonResponse(404, {})]);
    const client = createPagesClient({ access: () => DESKTOP_ACCESS, fetch: http.fetch });
    await client.publish({ title: "A", files: FILES, beforeUpload: vi.fn() });
    await client.publish({ title: "B", files: FILES, pageId: PAGE_ID, beforeUpload: vi.fn() });
    await client.unpublish(PAGE_ID);

    expect(http.calls.map((c) => ({
      url: c.url, method: c.init?.method, redirect: c.init?.redirect,
      auth: headerValue(c.init, "authorization"), body: JSON.parse(String(c.init?.body)),
    }))).toEqual([
      { url: DESKTOP_ACCESS.url, method: "POST", redirect: "error", auth: `Bearer ${DESKTOP_ACCESS.token}`, body: { action: "create" } },
      { url: DESKTOP_ACCESS.url, method: "POST", redirect: "error", auth: `Bearer ${DESKTOP_ACCESS.token}`, body: { action: "update", pageId: PAGE_ID } },
      { url: DESKTOP_ACCESS.url, method: "POST", redirect: "error", auth: `Bearer ${DESKTOP_ACCESS.token}`, body: { action: "delete", pageId: PAGE_ID } },
    ]);
  });

  it("signs cloud home mint requests with pagesHomeSignature using injected now()", async () => {
    const fixedNow = 1_735_000_123_987;
    const http = mockFetch([() => jsonResponse(500, {})]);
    await createPagesClient({ access: () => HOME_ACCESS, fetch: http.fetch, now: () => fixedNow }).unpublish(PAGE_ID);

    const call = http.calls[0]!;
    const body = String(call.init?.body);
    const timestamp = headerValue(call.init, "x-omb-cloud-timestamp");
    const nonce = headerValue(call.init, "x-omb-cloud-nonce");
    expect(headerValue(call.init, "authorization")).toBeUndefined();
    expect(headerValue(call.init, "x-omb-cloud-machine")).toBe(HOME_ACCESS.machineId);
    expect(timestamp).toBe(String(Math.floor(fixedNow / 1000)));
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(headerValue(call.init, "x-omb-cloud-signature"))
      .toBe(`v1=${pagesHomeSignature(HOME_ACCESS.secret, HOME_ACCESS.machineId, timestamp!, nonce!, body)}`);
  });
});

describe("createPagesClient mint status and security validation", () => {
  it("handles network errors, 401 desktop vs home message split, 429, 404, and 500", async () => {
    const errHttp = mockFetch([() => { throw new Error("ECONNRESET"); }]);
    expect(await createPagesClient({ access: () => DESKTOP_ACCESS, fetch: errHttp.fetch }).unpublish(PAGE_ID))
      .toEqual({ ok: false, reason: "unavailable", message: UNAVAILABLE_MSG });
    expect(await createPagesClient({ access: () => DESKTOP_ACCESS, fetch: mockFetch([() => jsonResponse(401, {})]).fetch }).unpublish(PAGE_ID))
      .toEqual({ ok: false, reason: "sign_in", message: "Your MausBot sign-in has ended. Sign in to MausBot again in the app's Settings, then ask again." });
    expect(await createPagesClient({ access: () => HOME_ACCESS, fetch: mockFetch([() => jsonResponse(401, {})]).fetch }).unpublish(PAGE_ID))
      .toEqual({ ok: false, reason: "sign_in", message: UNAVAILABLE_MSG });

    const statusHttp = mockFetch([() => jsonResponse(429, { message: "  Slow down  " }), () => jsonResponse(404, {}), () => jsonResponse(500, {})]);
    const client = createPagesClient({ access: () => DESKTOP_ACCESS, fetch: statusHttp.fetch });
    expect(await client.unpublish(PAGE_ID)).toEqual({ ok: false, reason: "rate_limited", message: "Slow down" });
    expect(await client.unpublish(PAGE_ID)).toEqual({ ok: false, reason: "unavailable", message: NOT_TURNED_ON_MSG });
    expect(await client.unpublish(PAGE_ID)).toEqual({ ok: false, reason: "unavailable", message: UNAVAILABLE_MSG });
  });

  it("validates 402 limit usage integers, upgrade boolean, plan regex, and message trim/500-char cap", async () => {
    const http = mockFetch([
      () => jsonResponse(402, { message: `   ${"a".repeat(540)}   `, usage: { pages: 5, limit: 5 }, upgrade: true, plan: "pro-2" }),
      () => jsonResponse(402, { message: "   ", usage: { pages: 1.5, limit: 5 }, upgrade: "yes", plan: "BAD_PLAN" }),
    ]);
    const client = createPagesClient({ access: () => DESKTOP_ACCESS, fetch: http.fetch });
    expect(await client.unpublish(PAGE_ID)).toEqual({
      ok: false, reason: "limit", message: "a".repeat(500), usage: { pages: 5, limit: 5 }, upgrade: true, plan: "pro-2",
    });
    expect(await client.unpublish(PAGE_ID)).toEqual({
      ok: false, reason: "limit", message: "This account's pages are used up.", upgrade: false,
    });
  });

  it("rejects unsafe URLs, invalid PAGE_ID, and mismatched pageId on update/delete; accepts loopback http and strips slash", async () => {
    const badPayloads = [
      mintPayload({ uploadUrl: "http://evil.example.test" }),
      mintPayload({ pageUrl: "http://evil.example.test/page" }),
      mintPayload({ pageUrl: "javascript:alert(1)" }),
      mintPayload({ pageId: "BAD_ID" }),
      mintPayload({ pageId: OTHER_PAGE_ID }),
      mintPayload({ pageId: OTHER_PAGE_ID }),
    ];
    const badHttp = mockFetch(badPayloads.map((p) => () => jsonResponse(200, p)));
    const badClient = createPagesClient({ access: () => DESKTOP_ACCESS, fetch: badHttp.fetch });
    for (let i = 0; i < 5; i++) expect(await badClient.unpublish(PAGE_ID)).toMatchObject({ ok: false, reason: "unavailable" });
    expect(await badClient.publish({ title: "U", files: FILES, pageId: PAGE_ID, beforeUpload: vi.fn() })).toMatchObject({ ok: false, reason: "unavailable" });
    expect(badHttp.spy).toHaveBeenCalledTimes(badPayloads.length);

    const loopbackHttp = mockFetch([
      () => jsonResponse(200, mintPayload({ uploadUrl: "http://127.0.0.1:8787///", pageUrl: "http://127.0.0.1:8787/p" })),
      () => jsonResponse(200, { usage: { pages: 1, limit: 5 } }),
      () => jsonResponse(200, mintPayload({ uploadUrl: "http://[::1]:8787/", pageUrl: "http://[::1]:8787/p" })),
      () => jsonResponse(200, { usage: { pages: 0, limit: 5 } }),
    ]);
    const loopbackClient = createPagesClient({ access: () => DESKTOP_ACCESS, fetch: loopbackHttp.fetch });
    expect(await loopbackClient.unpublish(PAGE_ID)).toEqual({ ok: true, pageId: PAGE_ID, usage: { pages: 1, limit: 5 } });
    expect(await loopbackClient.unpublish(PAGE_ID)).toEqual({ ok: true, pageId: PAGE_ID, usage: { pages: 0, limit: 5 } });
    expect(loopbackHttp.calls[1]!.url).toBe(`http://127.0.0.1:8787/v1/pages/${PAGE_ID}`);
    expect(loopbackHttp.calls[3]!.url).toBe(`http://[::1]:8787/v1/pages/${PAGE_ID}`);
  });
});

describe("createPagesClient publish", () => {
  it("refuses files or bytes exceeding minted limits before beforeUpload or PUT", async () => {
    const http = mockFetch([
      () => jsonResponse(200, mintPayload({ limits: { pages: 5, bytes: 1024, files: 1, perHour: 20 } })),
      () => jsonResponse(200, mintPayload({ limits: { pages: 5, bytes: 5, files: 10, perHour: 20 } })),
    ]);
    const beforeUpload = vi.fn();
    const client = createPagesClient({ access: () => DESKTOP_ACCESS, fetch: http.fetch });
    expect(await client.publish({ title: "Too many", files: FILES, beforeUpload }))
      .toEqual({ ok: false, reason: "refused", message: "A page can have at most 1 files." });
    expect(await client.publish({ title: "Too big", files: FILES, beforeUpload }))
      .toEqual({ ok: false, reason: "refused", message: "A page can be at most 5 bytes." });
    expect(beforeUpload).not.toHaveBeenCalled();
    expect(http.spy).toHaveBeenCalledTimes(2);
  });

  it("uploads FormData with manifest and f0/f1 blobs, invokes beforeUpload before PUT, and handles usage/badge fallbacks", async () => {
    const order: string[] = [];
    const http = mockFetch([
      () => jsonResponse(200, mintPayload()),
      async () => { order.push("put"); return jsonResponse(200, { usage: { pages: 2, limit: 5 }, badge: true }); },
      () => jsonResponse(200, mintPayload()),
      async () => jsonResponse(200, { badge: "nope" }),
    ]);
    const client = createPagesClient({ access: () => DESKTOP_ACCESS, fetch: http.fetch });
    const first = await client.publish({
      title: "Launch", files: FILES,
      beforeUpload: (page) => { order.push(`before:${page.pageId}:${page.url}`); },
    });
    expect(first).toEqual({ ok: true, pageId: PAGE_ID, url: PAGE_URL, usage: { pages: 2, limit: 5 }, badge: true });
    expect(order).toEqual([`before:${PAGE_ID}:${PAGE_URL}`, "put"]);

    const putCall = http.calls[1]!;
    expect(putCall.url).toBe(`https://worker.example.test/v1/pages/${PAGE_ID}`);
    expect(putCall.init?.method).toBe("PUT");
    expect(putCall.init?.redirect).toBe("error");
    expect(headerValue(putCall.init, "authorization")).toBe("Bearer upload-token-123");
    const form = putCall.init?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(JSON.parse(String(form.get("manifest")))).toEqual({
      title: "Launch",
      files: [{ path: "index.html", size: FILES[0]!.data.byteLength }, { path: "app.js", size: FILES[1]!.data.byteLength }],
    });
    expect(await (form.get("f0") as Blob).text()).toBe("<h1>Hi</h1>");
    expect(await (form.get("f1") as Blob).text()).toBe("console.log(1);");
    expect(await client.publish({ title: "Fallback", files: FILES, beforeUpload: vi.fn() }))
      .toEqual({ ok: true, pageId: PAGE_ID, url: PAGE_URL, usage: { pages: 0, limit: 5 }, badge: false });
  });

  it("enforces assertActive before mint and before PUT, and skips beforeUpload/PUT when signal aborts before PUT", async () => {
    const http = mockFetch([() => jsonResponse(200, mintPayload()), () => jsonResponse(200, mintPayload())]);
    const client = createPagesClient({ access: () => DESKTOP_ACCESS, fetch: http.fetch });
    const beforeUpload = vi.fn();

    await expect(client.publish({ title: "A", files: FILES, beforeUpload }, {
      assertActive: () => { throw new Error("ended-before-mint"); },
    })).rejects.toThrow("ended-before-mint");
    expect(http.spy).toHaveBeenCalledTimes(0);

    let checks = 0;
    await expect(client.publish({ title: "B", files: FILES, beforeUpload }, {
      assertActive: () => { if (++checks === 2) throw new Error("ended-before-put"); },
    })).rejects.toThrow("ended-before-put");

    const controller = new AbortController();
    expect(await client.publish({ title: "C", files: FILES, beforeUpload }, {
      assertActive: () => { if (http.calls.length === 2) controller.abort(); },
      signal: controller.signal,
    })).toEqual({ ok: false, reason: "unavailable", message: UNAVAILABLE_MSG });
    expect(beforeUpload).not.toHaveBeenCalled();
    expect(http.spy).toHaveBeenCalledTimes(2);
  });

  it("returns uncertain on PUT throw, post-response abort, or 5xx, and maps 402/404/410/429/400/413/415 without uncertain", async () => {
    const abortCtrl = new AbortController();
    const mintedWithLimit = mintPayload({ plan: "starter", limit: { message: "Mint cap reached", upgrade: true } });
    const uncertain = { pageId: PAGE_ID, url: PAGE_URL };
    const http = mockFetch([
      () => jsonResponse(200, mintPayload()), () => { throw new Error("socket closed"); },
      () => jsonResponse(200, mintPayload()), () => { abortCtrl.abort(); return jsonResponse(200, {}); },
      () => jsonResponse(200, mintPayload()), () => jsonResponse(503, {}),
      () => jsonResponse(200, mintedWithLimit), () => jsonResponse(402, { usage: { pages: 5, limit: 5 } }),
      () => jsonResponse(200, mintPayload()), () => jsonResponse(404, {}),
      () => jsonResponse(200, mintPayload()), () => jsonResponse(410, { message: "Taken down" }),
      () => jsonResponse(200, mintPayload()), () => jsonResponse(429, {}),
      () => jsonResponse(200, mintPayload()), () => jsonResponse(400, { message: "Bad manifest" }),
      () => jsonResponse(200, mintPayload()), () => jsonResponse(413, {}),
      () => jsonResponse(200, mintPayload()), () => jsonResponse(415, {}),
    ]);
    const client = createPagesClient({ access: () => DESKTOP_ACCESS, fetch: http.fetch });
    const run = (signal?: AbortSignal) => client.publish({ title: "T", files: FILES, beforeUpload: vi.fn() }, signal ? { signal } : {});

    expect(await run()).toMatchObject({ ok: false, reason: "unavailable", uncertain });
    expect(await run(abortCtrl.signal)).toMatchObject({ ok: false, reason: "unavailable", uncertain });
    expect(await run()).toMatchObject({ ok: false, reason: "unavailable", uncertain });
    expect(await run()).toEqual({ ok: false, reason: "limit", message: "Mint cap reached", usage: { pages: 5, limit: 5 }, upgrade: true, plan: "starter" });
    expect(await run()).toEqual({ ok: false, reason: "gone", message: "That page no longer exists." });
    expect(await run()).toEqual({ ok: false, reason: "gone", message: "Taken down" });
    expect(await run()).toEqual({ ok: false, reason: "rate_limited", message: "You've published a lot this hour. Try again in a few minutes." });
    expect(await run()).toEqual({ ok: false, reason: "refused", message: "Bad manifest" });
    expect(await run()).toEqual({ ok: false, reason: "refused", message: "The pages service couldn't take this page." });
    expect(await run()).toEqual({ ok: false, reason: "refused", message: "The pages service couldn't take this page." });
  });
});

describe("createPagesClient confirmCreatedPage and unpublish", () => {
  it("confirmCreatedPage mints update, GETs pageUrl without authorization, cancels body, and handles 200/non-200/abort/throw", async () => {
    const cancelSpy = vi.fn(async () => undefined);
    const makeGetResponse = (status: number) => ({ status, body: { cancel: cancelSpy } }) as unknown as Response;
    const abortCtrl = new AbortController();
    const http = mockFetch([
      () => jsonResponse(200, mintPayload()), () => makeGetResponse(200),
      () => jsonResponse(200, mintPayload()), () => makeGetResponse(404),
      () => jsonResponse(200, mintPayload()), () => { abortCtrl.abort(); return makeGetResponse(200); },
      () => jsonResponse(200, mintPayload()), () => { throw new Error("network"); },
    ]);
    const client = createPagesClient({ access: () => DESKTOP_ACCESS, fetch: http.fetch });

    expect(await client.confirmCreatedPage(PAGE_ID)).toEqual({ ok: true, pageId: PAGE_ID, url: PAGE_URL });
    expect(JSON.parse(String(http.calls[0]!.init?.body))).toEqual({ action: "update", pageId: PAGE_ID });
    const getCall = http.calls[1]!;
    expect(getCall.url).toBe(PAGE_URL);
    expect(getCall.init?.method).toBe("GET");
    expect(getCall.init?.redirect).toBe("error");
    expect(getCall.init?.cache).toBe("no-store");
    expect(headerValue(getCall.init, "authorization")).toBeUndefined();

    expect(await client.confirmCreatedPage(PAGE_ID)).toMatchObject({ ok: false, reason: "unavailable" });
    expect(await client.confirmCreatedPage(PAGE_ID, { signal: abortCtrl.signal })).toMatchObject({ ok: false, reason: "unavailable" });
    expect(await client.confirmCreatedPage(PAGE_ID)).toMatchObject({ ok: false, reason: "unavailable" });
    expect(cancelSpy).toHaveBeenCalledTimes(3);
  });

  it("unpublish mints delete, sends DELETE with Bearer token, handles usage/null, errors, and assertActive", async () => {
    const http = mockFetch([
      () => jsonResponse(200, mintPayload()), () => jsonResponse(200, { usage: { pages: 1, limit: 5 } }),
      () => jsonResponse(200, mintPayload()), () => jsonResponse(200, {}),
      () => jsonResponse(200, mintPayload()), () => { throw new Error("reset"); },
      () => jsonResponse(200, mintPayload()), () => jsonResponse(404, {}),
      () => jsonResponse(200, mintPayload()), () => jsonResponse(410, {}),
      () => jsonResponse(200, mintPayload()), () => jsonResponse(429, {}),
      () => jsonResponse(200, mintPayload()),
    ]);
    const client = createPagesClient({ access: () => DESKTOP_ACCESS, fetch: http.fetch });

    expect(await client.unpublish(PAGE_ID)).toEqual({ ok: true, pageId: PAGE_ID, usage: { pages: 1, limit: 5 } });
    const delCall = http.calls[1]!;
    expect(delCall.url).toBe(`https://worker.example.test/v1/pages/${PAGE_ID}`);
    expect(delCall.init?.method).toBe("DELETE");
    expect(delCall.init?.redirect).toBe("error");
    expect(headerValue(delCall.init, "authorization")).toBe("Bearer upload-token-123");

    expect(await client.unpublish(PAGE_ID)).toEqual({ ok: true, pageId: PAGE_ID, usage: null });
    expect(await client.unpublish(PAGE_ID)).toMatchObject({ ok: false, reason: "unavailable" });
    expect(await client.unpublish(PAGE_ID)).toMatchObject({ ok: false, reason: "gone" });
    expect(await client.unpublish(PAGE_ID)).toMatchObject({ ok: false, reason: "gone" });
    expect(await client.unpublish(PAGE_ID)).toMatchObject({ ok: false, reason: "rate_limited" });

    let checks = 0;
    await expect(client.unpublish(PAGE_ID, {
      assertActive: () => { if (++checks === 2) throw new Error("stopped"); },
    })).rejects.toThrow("stopped");
    expect(http.spy).toHaveBeenCalledTimes(13);
  });
});
