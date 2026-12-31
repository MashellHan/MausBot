// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { setActivePwaAuth } from "@/lib/pwa-transport";
import { initialState, StoreContext } from "@/state/store";
import { PwaProfileView } from "./PwaProfileView";

let container: HTMLDivElement;
let root: Root;

const PWA_AUTH = {
  ownerKey: "https://relay.mxhan.com::env::s1",
  relayUrl: "https://relay.mxhan.com",
  token: "omb_sess_1",
  deviceId: "d1",
  environmentId: "env",
  sessionId: "s1",
  serverName: "Mac Studio",
  scopes: ["client"],
  pairedAt: 1,
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/auth/session")) {
        return new Response(
          JSON.stringify({
            kind: "session",
            id: "s1",
            label: "Phone",
            email: "menha@example.com",
            scopes: ["admin"],
            expiresAt: 9_999_999_999_999,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/announcements")) {
        return new Response(JSON.stringify({ announcements: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  setLocale("en");
  setActivePwaAuth(PWA_AUTH);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setActivePwaAuth(null);
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("PwaProfileView", () => {
  it("renders account/connection status, theme, home layout, push notifications, settings, about, and sign-out", async () => {
    const dispatch = vi.fn();
    const onOpenAnnouncements = vi.fn();
    const state = {
      ...initialState,
      connected: true,
      config: {
        ...initialState.config,
        profile: { name: "Menha", email: "menha@example.com" },
      },
    };

    await act(async () =>
      root.render(
        createElement(
          StoreContext.Provider,
          { value: { state, dispatch } as never },
          createElement(PwaProfileView, { onOpenAnnouncements }),
        ),
      ),
    );

    const view = container.querySelector('[data-testid="pwa-profile-view"]');
    expect(view).not.toBeNull();
    expect(view?.textContent).toContain("Menha");
    expect(view?.textContent).toContain("Mac Studio");
    expect(view?.textContent).toContain("Connected");
    expect(view?.textContent).toContain("Bot home layout");
    expect(view?.textContent).toContain("Push notifications");
    expect(view?.textContent).not.toContain("Choose how bots appear on mobile.");
    expect(view?.textContent).not.toContain("Follows your computer");
    expect(view?.querySelector('[data-settings-look="simple"][data-pwa-profile-content][data-pwa-scroll-container]')).not.toBeNull();
    const layoutSelect = view?.querySelector<HTMLSelectElement>('select[aria-label="Bot home layout"]');
    expect(layoutSelect?.className.split(/\s+/)).not.toContain("w-full");
    expect(layoutSelect?.className).toContain("bg-transparent");
    const styles = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
    expect(styles).not.toMatch(/:has\([^)]*:has\(/);
    expect(styles).toContain('[data-testid="pwa-profile-view"] [data-settings-control]:has(select)');

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-pwa-profile-themes]")?.click();
    });
    expect(container.querySelector("[data-pwa-profile-skin-picker]")).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-pwa-profile-settings]")?.click();
    });
    expect(dispatch).toHaveBeenCalledWith({
      type: "toggleAppSettings",
      open: true,
      section: "overview",
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-pwa-profile-announcements]")?.click();
    });
    expect(onOpenAnnouncements).toHaveBeenCalledTimes(1);

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-pwa-profile-about]")?.click();
    });
    expect(container.querySelector("#about-dialog-title")).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-pwa-profile-sign-out]")?.click();
    });
    expect(document.body.querySelector("[data-sign-out-confirm]")).not.toBeNull();
  });
});
