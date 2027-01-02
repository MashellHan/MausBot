// @vitest-environment happy-dom
import { createElement, useEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetPwaCrashLogStateForTests } from "@/lib/pwa-crash-log";
import { setActivePwaAuth, type PwaAuthRecord } from "@/lib/pwa-transport";
import { PageBoundary } from "./PageBoundary";

const REMOTE_AUTH: PwaAuthRecord = {
  ownerKey: "https://relay.mxhan.com|env-1|sess-1",
  relayUrl: "https://relay.mxhan.com",
  token: "omb_sess_boundarytest12345",
  deviceId: "dev-1",
  environmentId: "env-1",
  sessionId: "sess-1",
  serverName: "My Mac",
  scopes: ["client"],
  pairedAt: 1_735_300_000_000,
};

function Broken() {
  useEffect(() => {
    throw new TypeError("desktop.shown is not a function");
  }, []);
  return createElement("p", null, "the page");
}

describe("PageBoundary", () => {
  afterEach(() => {
    setActivePwaAuth(null);
    resetPwaCrashLogStateForTests();
    try {
      globalThis.localStorage?.clear?.();
    } catch {}
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps the page up, with the error and a reload, when a part of it throws in an effect", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    flushSync(() => root.render(createElement(PageBoundary, null, createElement(Broken))));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.textContent).toContain("This page hit an error.");
    expect(host.textContent).toContain("desktop.shown is not a function");
    // Where it broke: the fixed area and the failing component's name, and no address of its file.
    const where = host.querySelector("[data-crash-where]")?.textContent ?? "";
    expect(where).toMatch(/^Where: \S+ · Broken$/);
    expect(where).not.toMatch(/[/\\:]\S/);
    expect(host.querySelector("button")?.textContent).toBe("Reload");
    root.unmount();
    host.remove();
  });

  it("auto-uploads redacted crash logs in Remote PWA mode, offers one-click retry on failure, and shows pairing-preserving cache recovery button", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    setActivePwaAuth(REMOTE_AUTH);

    let attempt = 0;
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        attempt += 1;
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        if (attempt === 1) {
          return new Response(JSON.stringify({ error: "offline" }), { status: 503, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 202, headers: { "content-type": "application/json" } });
      }),
    );

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    flushSync(() => root.render(createElement(PageBoundary, null, createElement(Broken))));
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.kind).toBe("react_error_boundary");
    expect(bodies[0]!.crashComponent).toBe("Broken");
    expect(host.querySelector("[data-crash-upload-status='failed']")).not.toBeNull();
    expect(host.querySelector("[data-crash-clear-cache]")).not.toBeNull();

    const retryBtn = host.querySelector<HTMLButtonElement>("[data-crash-upload-retry]")!;
    expect(retryBtn).not.toBeNull();
    retryBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(bodies.length).toBeGreaterThanOrEqual(2);
    expect(host.querySelector("[data-crash-upload-status='sent']")).not.toBeNull();

    root.unmount();
    host.remove();
  });

  it("keeps the workspace frame around the reload action when the main page fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const host = document.createElement("div");
    const root = createRoot(host);
    flushSync(() => root.render(createElement(PageBoundary, {
      children: createElement(Broken),
      frameError: page => createElement("section", null, page),
    })));
    await vi.waitFor(() => expect(host.querySelector("section [role=alert] button")?.textContent).toBe("Reload"));
    root.unmount();
  });

  it("shows the page itself while nothing throws", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    flushSync(() => root.render(createElement(PageBoundary, null, createElement("p", null, "the page"))));
    expect(host.textContent).toBe("the page");
    root.unmount();
    host.remove();
  });

  it("clears both omb-pwa-shell-* and omb-pwa-assets-* caches and recovery locks when manual Reload is clicked", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const deletedCaches: string[] = [];
    vi.stubGlobal("caches", {
      keys: async () => ["omb-pwa-shell-v38", "omb-pwa-assets-v8", "keep-other"],
      delete: async (k: string) => {
        deletedCaches.push(k);
        return true;
      },
    });
    const storageMap = new Map<string, string>();
    const storageMock: Storage = {
      get length() { return storageMap.size; },
      clear: () => storageMap.clear(),
      getItem: (key: string) => storageMap.get(key) ?? null,
      key: (index: number) => [...storageMap.keys()][index] ?? null,
      removeItem: (key: string) => { storageMap.delete(key); },
      setItem: (key: string, value: string) => { storageMap.set(key, value); },
    };
    vi.stubGlobal("localStorage", storageMock);
    const reload = vi.fn();
    const prevLoc = Object.getOwnPropertyDescriptor(window, "location");
    Object.defineProperty(window, "location", {
      configurable: true,
      get: () => ({ origin: "https://mymausbot.pages.dev", pathname: "/", href: "https://mymausbot.pages.dev/", reload }),
    });
    localStorage.setItem("omb-stale-module-reload-at", "9999");
    localStorage.setItem("omb.pwa.reload.guard.v1", '{"lastReloadAt":9999}');
    localStorage.setItem("omb.pwa.boot.sentinel.v1", '{"status":"dirty"}');
    localStorage.setItem("omb.pwa.auth.v1", "keep-pairing");

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      flushSync(() => root.render(createElement(PageBoundary, null, createElement(Broken))));
      await new Promise((resolve) => setTimeout(resolve, 10));
      const reloadBtn = host.querySelector<HTMLButtonElement>("button")!;
      expect(reloadBtn.textContent).toBe("Reload");
      reloadBtn.click();
      await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      expect(deletedCaches).toEqual(["omb-pwa-shell-v38", "omb-pwa-assets-v8"]);
      expect(localStorage.getItem("omb-stale-module-reload-at")).toBeNull();
      expect(localStorage.getItem("omb.pwa.reload.guard.v1")).toBeNull();
      expect(localStorage.getItem("omb.pwa.boot.sentinel.v1")).toBeNull();
      expect(localStorage.getItem("omb.pwa.auth.v1")).toBe("keep-pairing");
    } finally {
      root.unmount();
      host.remove();
      if (prevLoc) Object.defineProperty(window, "location", prevLoc);
    }
  });
});
