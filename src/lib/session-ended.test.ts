import { afterEach, expect, it, vi } from "vitest";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

async function refusedWith(sessionStatus: number) {
  vi.stubGlobal("window", {});
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (path) => path === "/api/auth/session"
    ? new Response(JSON.stringify(sessionStatus === 200 ? { kind: "session", id: "s", scopes: ["client"] } : { error: "forbidden: this request came through a proxy (pair this device to use the server remotely)" }), { status: sessionStatus })
    : new Response(JSON.stringify({ error: "forbidden: this request came through a proxy (pair this device to use the server remotely)" }), { status: 403 })));
  const { api } = await import("@/state/api");
  const { sessionEnded, sessionCheck } = await import("./session-ended");
  await api("/api/notifications", { background: true }).catch(() => {});
  await sessionCheck();
  return sessionEnded();
}

it("learns that the session ended when the server refuses a request and no longer knows this device", async () => {
  expect(await refusedWith(403)).toBe(true);
});

it("stays signed in when only one request was refused", async () => {
  expect(await refusedWith(200)).toBe(false);
});

it("stays signed in when a transient 401/403 on /api/auth/session recovers on confirmation retry", async () => {
  let sessionCalls = 0;
  vi.stubGlobal("window", {});
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (path) => {
    if (path === "/api/auth/session") {
      sessionCalls += 1;
      if (sessionCalls === 1) {
        return new Response(JSON.stringify({ error: "unauthorized: DPoP proof timestamp out of range" }), { status: 401 });
      }
      return new Response(JSON.stringify({ kind: "session", id: "s", scopes: ["client"] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  }));
  const { api } = await import("@/state/api");
  const { sessionEnded, sessionCheck } = await import("./session-ended");
  await api("/api/notifications", { background: true }).catch(() => {});
  await sessionCheck();
  expect(sessionCalls).toBe(2);
  expect(sessionEnded()).toBe(false);
});

it("leaves no list of connected apps in the browser once it ended, and keeps it until then", async () => {
  const kept = new Map([["omb-connected-apps", "{}"], ["omb-skin", "midnight"]]);
  vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) });
  await refusedWith(200);
  expect([...kept.keys()]).toEqual(["omb-connected-apps", "omb-skin"]);
  await refusedWith(403);
  expect([...kept.keys()]).toEqual(["omb-skin"]);
});

it("asks nothing when a request was refused only for lacking the admin scope", async () => {
  const requests = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ error: "forbidden: this session lacks the admin scope" }), { status: 403 }));
  vi.stubGlobal("window", {});
  vi.stubGlobal("fetch", requests);
  const { api } = await import("@/state/api");
  await api("/api/instances", { background: true }).catch(() => {});
  expect(requests.mock.calls.map(([path]) => path)).toEqual(["/api/instances"]);
});

it("deduplicates concurrent verifyActiveSession checks and remembers team sign-in URL", async () => {
  const ls = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => ls.get(k) ?? null,
    setItem: (k: string, v: string) => { ls.set(k, v); },
    removeItem: (k: string) => { ls.delete(k); },
  });
  const requests = vi.fn<typeof fetch>(async () =>
    new Response(
      JSON.stringify({ kind: "session", id: "s1", scopes: ["client"], teamSignIn: "https://cloud.openmausbot.com/team/t1" }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  vi.stubGlobal("window", {});
  vi.stubGlobal("fetch", requests);
  const { verifyActiveSession } = await import("./session-ended");
  const { rememberedTeamSignIn } = await import("./session");
  const [a, b] = await Promise.all([verifyActiveSession(), verifyActiveSession()]);
  expect(requests).toHaveBeenCalledTimes(1);
  expect(a?.kind).toBe("session");
  expect(b?.kind).toBe("session");
  expect(rememberedTeamSignIn()).toBe("https://cloud.openmausbot.com/team/t1");
});

it("silently re-authenticates same-account desktop Tailnet peers before marking the session ended", async () => {
  let authed = false;
  const requests = vi.fn<typeof fetch>(async (path, init) => {
    if (path === "/api/auth/tailnet-peer" && init?.method === "POST") {
      authed = true;
      return new Response(JSON.stringify({ session: { id: "s-new" } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (path === "/api/auth/session") {
      return authed
        ? new Response(JSON.stringify({ kind: "session", id: "s-new", scopes: ["admin", "client"] }), { status: 200, headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify({ error: "unauthorized: session expired or was revoked" }), { status: 401, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  });
  vi.stubGlobal("window", { ogb: { app: { ownPage: false } } });
  vi.stubGlobal("location", { hostname: "macmini-2.tail2fae13.ts.net" });
  vi.stubGlobal("fetch", requests);
  const { verifyActiveSession, sessionEnded } = await import("./session-ended");
  const result = await verifyActiveSession();
  expect(result?.kind).toBe("session");
  expect(sessionEnded()).toBe(false);
  expect(requests.mock.calls.some(([path, init]) => path === "/api/auth/tailnet-peer" && init?.method === "POST")).toBe(true);
});

it("attempts Tailnet peer re-auth at most once per tab when refused or when the session cookie does not persist", async () => {
  const ss = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => ss.get(k) ?? null,
    setItem: (k: string, v: string) => { ss.set(k, v); },
    removeItem: (k: string) => { ss.delete(k); },
  });
  let peerPosts = 0;
  const requests = vi.fn<typeof fetch>(async (path, init) => {
    if (path === "/api/auth/tailnet-peer" && init?.method === "POST") {
      peerPosts += 1;
      return new Response(JSON.stringify({ error: "forbidden" }), { status: 403, headers: { "content-type": "application/json" } });
    }
    if (path === "/api/auth/session") {
      return new Response(JSON.stringify({ error: "unauthorized: session expired or was revoked" }), { status: 401, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  });
  vi.stubGlobal("window", { ogb: { app: { ownPage: false } } });
  vi.stubGlobal("location", { hostname: "macmini-2.tail2fae13.ts.net" });
  vi.stubGlobal("fetch", requests);
  const { verifyActiveSession, tryTailnetPeerReauth, sessionEnded } = await import("./session-ended");
  const result = await verifyActiveSession();
  expect(result?.kind).toBe("unauthenticated");
  expect(sessionEnded()).toBe(true);
  expect(await tryTailnetPeerReauth()).toBe(false);
  expect(peerPosts).toBe(1);

  vi.resetModules();
  const afterReload = await import("./session-ended");
  expect(await afterReload.tryTailnetPeerReauth()).toBe(false);
  expect(peerPosts).toBe(1);

  afterReload.forgetEndedSession();
  expect(await afterReload.tryTailnetPeerReauth()).toBe(false);
  expect(peerPosts).toBe(2);
});

it("clears the Tailnet re-auth attempt guard once a session is confirmed so a later expiry can re-authenticate", async () => {
  const ss = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => ss.get(k) ?? null,
    setItem: (k: string, v: string) => { ss.set(k, v); },
    removeItem: (k: string) => { ss.delete(k); },
  });
  let authed = false;
  let peerPosts = 0;
  const requests = vi.fn<typeof fetch>(async (path, init) => {
    if (path === "/api/auth/tailnet-peer" && init?.method === "POST") {
      peerPosts += 1;
      authed = true;
      return new Response(JSON.stringify({ session: { id: `s-${peerPosts}` } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (path === "/api/auth/session") {
      return authed
        ? new Response(JSON.stringify({ kind: "session", id: `s-${peerPosts}`, scopes: ["admin", "client"] }), { status: 200, headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify({ error: "unauthorized: session expired or was revoked" }), { status: 401, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  });
  vi.stubGlobal("window", { ogb: { app: { ownPage: false } } });
  vi.stubGlobal("location", { hostname: "macmini-2.tail2fae13.ts.net" });
  vi.stubGlobal("fetch", requests);
  const { verifyActiveSession } = await import("./session-ended");
  expect((await verifyActiveSession())?.kind).toBe("session");
  expect(peerPosts).toBe(1);
  authed = false;
  expect((await verifyActiveSession())?.kind).toBe("session");
  expect(peerPosts).toBe(2);
});
