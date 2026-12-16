// @vitest-environment happy-dom
// A saved server's sign-in page in the app: its way back to This computer goes there on the person's click.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";

const pwaConfigMocks = vi.hoisted(() => ({ initPwaAuth: vi.fn() }));
vi.mock("../lib/session", async original => ({ ...await original<typeof import("../lib/session")>(), readSessionState: vi.fn().mockResolvedValue({ kind: "unauthenticated", error: "" }) }));
vi.mock("../lib/pwa-config", async original => ({ ...await original<typeof import("../lib/pwa-config")>(), initPwaAuth: pwaConfigMocks.initPwaAuth }));
vi.mock("../components/DesktopWorkspaceSwitcher", () => ({ DesktopWorkspaceSwitcher: () => null }));
const { PairPage } = await import("./PairPage");

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  setLocale("en");
  pwaConfigMocks.initPwaAuth.mockReset().mockResolvedValue(null);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  delete (window as { ogb?: unknown }).ogb;
  vi.unstubAllGlobals();
});

it("the pairing page of a saved server, in the app, goes back to This computer on click", () => {
  const thisComputer = vi.fn().mockResolvedValue(undefined);
  (window as { ogb?: unknown }).ogb = { app: { version: "1", ownPage: false }, workspaces: { thisComputer } };
  flushSync(() => root.render(createElement(PairPage, { initialCode: null })));
  const back = host.querySelector<HTMLButtonElement>("[data-pair-this-computer]");
  expect(back?.textContent).toBe("Back to This computer");
  back!.click();
  expect(thisComputer).toHaveBeenCalledOnce();
});

const descriptor = (fields: object) => ({ ok: true, json: async () => ({ environmentId: "e1", version: "0.1.200", capabilities: { remoteSessions: true, selfUpdate: "operator", emailSignIn: true }, ...fields }) });

it("tells a signed-out visitor of an unnamed server no host name, version or OS", async () => {
  // What the server sends a visitor not signed in: an unnamed server's label is "", and no platform.
  const fetch = vi.fn().mockResolvedValue(descriptor({ label: "" }));
  vi.stubGlobal("fetch", fetch);
  flushSync(() => root.render(createElement(PairPage, { initialCode: null })));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  await new Promise((settled) => setTimeout(settled, 20));
  expect(host.querySelector("h1")?.textContent).toBe("Connect to this MausBot");
  expect(host.textContent).not.toContain("0.1.200");
  expect(host.textContent).not.toMatch(/Version /);
});

it("says the version and OS, as before, when the server sends them", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(descriptor({ label: "studio-box", platform: "linux" })));
  flushSync(() => root.render(createElement(PairPage, { initialCode: null })));
  await vi.waitFor(() => expect(host.textContent).toContain("Version 0.1.200 on linux."));
  expect(host.querySelector("h1")?.textContent).toBe("Connect to studio-box");
});

it("auto-recovers out of storageRetry PairPage on visibilitychange and pageshow once initPwaAuth succeeds", async () => {
  const replace = vi.fn();
  vi.stubGlobal("location", { ...window.location, search: "", replace });
  flushSync(() => root.render(createElement(PairPage, { initialCode: null, reason: "Browser storage is temporarily busy.", storageRetry: true })));

  // Still failing -> stays on PairPage.
  pwaConfigMocks.initPwaAuth.mockResolvedValueOnce(null);
  window.dispatchEvent(new Event("pageshow"));
  await vi.waitFor(() => expect(pwaConfigMocks.initPwaAuth).toHaveBeenCalledTimes(1));
  expect(replace).not.toHaveBeenCalled();

  // Recovery on foreground visibilitychange -> navigates straight back into app.
  pwaConfigMocks.initPwaAuth.mockResolvedValueOnce({ token: "tok-recovered" });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
});
