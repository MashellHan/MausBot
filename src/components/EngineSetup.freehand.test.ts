// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; method?: string; body?: unknown }>,
  settings: { apiBase: "", apiKeyEnv: "FREEHAND_API_KEY", model: "", hasSavedKey: false, hasGateway: false },
  refreshInstances: vi.fn(async () => {}),
  dispatch: vi.fn(),
}));

vi.mock("@/state/store", () => ({
  api: async (path: string, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    fixture.calls.push({ path, method: init?.method ?? "GET", body });
    if (path.endsWith("/freehand-config") && (init?.method ?? "GET") === "GET") {
      return { settings: fixture.settings };
    }
    if (path.endsWith("/freehand-config") && init?.method === "PATCH") {
      fixture.settings = {
        apiBase: body.apiBase ?? "",
        apiKeyEnv: body.apiKeyEnv ?? "FREEHAND_API_KEY",
        model: body.model ?? "",
        hasSavedKey: Boolean(body.apiKey || fixture.settings.hasSavedKey),
        hasGateway: Boolean(body.apiBase),
      };
      return { settings: fixture.settings, instances: [] };
    }
    return { instances: [] };
  },
  ApiError: class ApiError extends Error {},
  useStore: () => ({
    state: { config: {}, instances: [], bots: [] },
    dispatch: fixture.dispatch,
    refreshInstances: fixture.refreshInstances,
    refreshModels: vi.fn(),
  }),
}));

vi.mock("@/state/store-select", () => ({
  useStoreSelector: (selector: (s: { config: Record<string, unknown>; instances: InstanceInfo[] }) => unknown) =>
    selector({ config: {}, instances: [] }),
  useStoreActions: () => ({ dispatch: fixture.dispatch, refreshInstances: fixture.refreshInstances, refreshModels: vi.fn() }),
  useStoreDispatch: () => fixture.dispatch,
}));

const { EngineSetup } = await import("./EngineSetup");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const freehand = (snapshot: InstanceInfo["snapshot"]): InstanceInfo => ({
  instanceId: "freehand",
  driverKind: "freehandAgent",
  displayName: "Freehand",
  access: "custom",
  models: { default: "", options: [] },
  snapshot,
  install: {
    command: { darwin: "curl -LsSf https://raw.githubusercontent.com/microsoft/FreeHand/main/install.sh | sh" },
    signInCommand: "freehand login",
    docsUrl: "https://github.com/microsoft/FreeHand",
  },
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  fixture.calls = [];
  fixture.settings = { apiBase: "", apiKeyEnv: "FREEHAND_API_KEY", model: "", hasSavedKey: false, hasGateway: false };
  fixture.dispatch.mockReset();
  fixture.refreshInstances.mockReset();
  vi.stubGlobal("ogb", { platform: "darwin", openInstallTerminal: vi.fn(async () => true), remoteClient: { active: false } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

describe("Freehand setup panel", () => {
  it("shows the install command when Freehand CLI is not installed", async () => {
    await act(async () => {
      root.render(createElement(EngineSetup, { instance: freehand({ state: "unavailable", reason: "`freehand` CLI not found" }) }));
    });
    expect(host.textContent).toContain("install.sh");
    expect(host.querySelector('[data-freehand-setup="freehand"]')).toBeNull();
  });

  it("shows freehand login and gateway configuration when CLI is installed but not signed in", async () => {
    await act(async () => {
      root.render(createElement(EngineSetup, { instance: freehand({ state: "available", version: "freehand 0.1.5", authenticated: false }) }));
    });
    expect(host.textContent).toContain("freehand login");
    const panel = host.querySelector('[data-freehand-setup="freehand"]');
    expect(panel).not.toBeNull();

    const inputs = [...panel!.querySelectorAll<HTMLInputElement>("input")];
    const setInput = async (input: HTMLInputElement, value: string) => {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await setInput(inputs[0]!, "http://127.0.0.1:7024/v1");
    await setInput(inputs[1]!, "sk-test-token");
    await setInput(inputs[2]!, "RAVEN_API_KEY");
    await setInput(inputs[3]!, "gemini-4-neon");

    const saveBtn = [...panel!.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save")!;
    await act(async () => { saveBtn.click(); });

    const patch = fixture.calls.find((call) => call.method === "PATCH" && call.path === "/api/instances/freehand/freehand-config");
    expect(patch?.body).toEqual({
      apiBase: "http://127.0.0.1:7024/v1",
      apiKeyEnv: "RAVEN_API_KEY",
      apiKey: "sk-test-token",
      model: "gemini-4-neon",
    });
  });
});
