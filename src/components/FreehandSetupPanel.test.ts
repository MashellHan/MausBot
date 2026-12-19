// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const fixture = vi.hoisted(() => ({
  apiImpl: vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>(),
  dispatch: vi.fn(),
  refreshInstances: vi.fn(async () => {}),
}));

vi.mock("@/state/store", () => ({
  api: (path: string, init?: RequestInit) => fixture.apiImpl(path, init),
  useStore: () => ({
    state: { config: {}, instances: [], bots: [] },
    dispatch: fixture.dispatch,
    refreshInstances: fixture.refreshInstances,
  }),
}));

const { FreehandSetupPanel } = await import("./FreehandSetupPanel");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const makeInstance = (instanceId: string): InstanceInfo => ({
  instanceId,
  driverKind: "freehandAgent",
  displayName: `Freehand (${instanceId})`,
  access: "custom",
  models: { default: "", options: [] },
  snapshot: { state: "available", version: "freehand 0.1.5", authenticated: false },
});

const flush = () => act(async () => { await Promise.resolve(); });

async function setInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function getPanelInputs(panel: Element) {
  const inputs = [...panel.querySelectorAll<HTMLInputElement>("input")];
  return { apiBase: inputs[0]!, apiKey: inputs[1]!, apiKeyEnv: inputs[2]!, model: inputs[3]! };
}

function getButtons(panel: Element) {
  const buttons = [...panel.querySelectorAll<HTMLButtonElement>("button")];
  return { refreshBtn: buttons[0]!, saveBtn: buttons[1]! };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  fixture.apiImpl.mockReset();
  fixture.dispatch.mockReset();
  fixture.refreshInstances.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

describe("FreehandSetupPanel", () => {
  it("resets form state on instance switch and ignores stale PATCH and refresh responses", async () => {
    const getA = deferred<{ settings: Record<string, unknown> }>();
    const patchA = deferred<{ settings: Record<string, unknown>; instances: unknown[] }>();
    const refreshA = deferred<unknown>();
    const getB = deferred<{ settings: Record<string, unknown> }>();

    fixture.apiImpl.mockImplementation((path, init) => {
      const method = init?.method ?? "GET";
      if (path === "/api/instances/freehand-a/freehand-config" && method === "GET") return getA.promise;
      if (path === "/api/instances/freehand-a/freehand-config" && method === "PATCH") return patchA.promise;
      if (path === "/api/instances/freehand-a/refresh-models" && method === "POST") return refreshA.promise;
      if (path === "/api/instances/freehand-b/freehand-config" && method === "GET") return getB.promise;
      return Promise.resolve({ instances: [] });
    });

    await act(async () => { root.render(createElement(FreehandSetupPanel, { instance: makeInstance("freehand-a") })); });
    await act(async () => {
      getA.resolve({ settings: { apiBase: "http://a.local/v1", apiKeyEnv: "KEY_A", model: "model-a", hasSavedKey: true, hasGateway: true } });
    });

    const panelA = host.querySelector('[data-freehand-setup="freehand-a"]')!;
    await setInput(getPanelInputs(panelA).apiKey, "draft-secret-a");
    await act(async () => { getButtons(panelA).refreshBtn.click(); });
    expect(getButtons(panelA).refreshBtn.disabled).toBe(true);
    await act(async () => { getButtons(panelA).saveBtn.click(); });
    expect(getButtons(panelA).saveBtn.disabled).toBe(true);

    // Switch to instance B while PATCH and refresh-models for A are still in flight.
    await act(async () => { root.render(createElement(FreehandSetupPanel, { instance: makeInstance("freehand-b") })); });
    const panelB = host.querySelector('[data-freehand-setup="freehand-b"]')!;
    const inputsB = getPanelInputs(panelB);
    expect(inputsB.apiBase.value).toBe("");
    expect(inputsB.apiKey.value).toBe("");
    expect(inputsB.apiKeyEnv.value).toBe("FREEHAND_API_KEY");
    expect(inputsB.model.value).toBe("");
    expect(inputsB.apiBase.disabled).toBe(true);
    expect(getButtons(panelB).saveBtn.disabled).toBe(true);
    expect(getButtons(panelB).refreshBtn.disabled).toBe(false);
    expect(panelB.textContent).not.toContain("Key saved under");

    await act(async () => {
      getB.resolve({ settings: { apiBase: "http://b.local/v1", apiKeyEnv: "KEY_B", model: "model-b", hasSavedKey: false, hasGateway: true } });
    });
    expect(inputsB.apiBase.value).toBe("http://b.local/v1");
    expect(inputsB.apiKeyEnv.value).toBe("KEY_B");
    expect(inputsB.model.value).toBe("model-b");

    // Stale PATCH and refresh completions from A must not overwrite B or trigger fresh instance fetch.
    await act(async () => {
      patchA.resolve({
        settings: { apiBase: "http://a-overwritten/v1", apiKeyEnv: "KEY_A", model: "model-a-saved", hasSavedKey: true, hasGateway: true },
        instances: [{ instanceId: "stale" }],
      });
      refreshA.resolve({ ok: true });
    });
    await flush();

    expect(inputsB.apiBase.value).toBe("http://b.local/v1");
    expect(inputsB.apiKeyEnv.value).toBe("KEY_B");
    expect(inputsB.model.value).toBe("model-b");
    expect(panelB.querySelector('[role="alert"]')).toBeNull();
    expect(panelB.textContent).not.toContain("Saved");
    expect(panelB.textContent).not.toContain("Key saved under");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(fixture.apiImpl).not.toHaveBeenCalledWith("/api/instances?fresh=1", expect.anything());
  });

  it("ignores stale GET and stale PATCH rejections when switching instances", async () => {
    const getA = deferred<{ settings: Record<string, unknown> }>();
    const getB = deferred<{ settings: Record<string, unknown> }>();
    const patchB = deferred<{ settings: Record<string, unknown> }>();
    const getC = deferred<{ settings: Record<string, unknown> }>();

    fixture.apiImpl.mockImplementation((path, init) => {
      const method = init?.method ?? "GET";
      if (path === "/api/instances/freehand-a/freehand-config" && method === "GET") return getA.promise;
      if (path === "/api/instances/freehand-b/freehand-config" && method === "GET") return getB.promise;
      if (path === "/api/instances/freehand-b/freehand-config" && method === "PATCH") return patchB.promise;
      if (path === "/api/instances/freehand-c/freehand-config" && method === "GET") return getC.promise;
      return Promise.resolve({});
    });

    await act(async () => { root.render(createElement(FreehandSetupPanel, { instance: makeInstance("freehand-a") })); });
    await act(async () => { root.render(createElement(FreehandSetupPanel, { instance: makeInstance("freehand-b") })); });
    await act(async () => {
      getA.resolve({ settings: { apiBase: "http://stale-a.local/v1", apiKeyEnv: "STALE_A", model: "stale-model", hasSavedKey: true, hasGateway: true } });
    });

    const panelB = host.querySelector('[data-freehand-setup="freehand-b"]')!;
    expect(getPanelInputs(panelB).apiBase.value).toBe("");
    expect(getButtons(panelB).saveBtn.disabled).toBe(true);

    await act(async () => {
      getB.resolve({ settings: { apiBase: "http://b.local/v1", apiKeyEnv: "KEY_B", model: "model-b", hasSavedKey: false, hasGateway: true } });
    });
    await act(async () => { getButtons(panelB).saveBtn.click(); });

    await act(async () => { root.render(createElement(FreehandSetupPanel, { instance: makeInstance("freehand-c") })); });
    await act(async () => {
      patchB.reject(new Error("stale patch failure"));
      getC.resolve({ settings: { apiBase: "http://fresh-c.local/v1", apiKeyEnv: "FRESH_C", model: "fresh-model", hasSavedKey: false, hasGateway: true } });
    });
    await flush();

    const panelC = host.querySelector('[data-freehand-setup="freehand-c"]')!;
    const inputsC = getPanelInputs(panelC);
    expect(inputsC.apiBase.value).toBe("http://fresh-c.local/v1");
    expect(inputsC.apiKeyEnv.value).toBe("FRESH_C");
    expect(inputsC.model.value).toBe("fresh-model");
    expect(panelC.querySelector('[role="alert"]')).toBeNull();
    expect(getButtons(panelC).saveBtn.disabled).toBe(false);
  });

  it("preserves user input on save failure and clears error on retry", async () => {
    let patchAttempt = 0;
    fixture.apiImpl.mockImplementation(async (path, init) => {
      if (path.endsWith("/freehand-config") && (init?.method ?? "GET") === "GET") {
        return { settings: { apiBase: "http://127.0.0.1:7024/v1", apiKeyEnv: "FREEHAND_API_KEY", model: "gemini-4-hydrogen", hasSavedKey: false, hasGateway: true } };
      }
      if (path.endsWith("/freehand-config") && init?.method === "PATCH") {
        patchAttempt += 1;
        if (patchAttempt === 1) throw new Error("Gateway unreachable");
        const body = JSON.parse(String(init.body));
        return { settings: { apiBase: body.apiBase, apiKeyEnv: body.apiKeyEnv, model: body.model, hasSavedKey: true, hasGateway: true }, instances: [] };
      }
      return {};
    });

    await act(async () => { root.render(createElement(FreehandSetupPanel, { instance: makeInstance("freehand") })); });
    const panel = host.querySelector('[data-freehand-setup="freehand"]')!;
    const inputs = getPanelInputs(panel);
    const { saveBtn } = getButtons(panel);

    await setInput(inputs.apiKey, "sk-retry-me");
    await setInput(inputs.model, "gemini-4-neon");
    await act(async () => { saveBtn.click(); });

    expect(panel.querySelector('[role="alert"]')?.textContent).toBe("Gateway unreachable");
    expect(inputs.apiKey.value).toBe("sk-retry-me");
    expect(inputs.model.value).toBe("gemini-4-neon");
    expect(saveBtn.disabled).toBe(false);
    expect(panel.textContent).not.toContain("Saved");

    await act(async () => { saveBtn.click(); });

    expect(panel.querySelector('[role="alert"]')).toBeNull();
    expect(inputs.apiKey.value).toBe("");
    expect(panel.textContent).toContain("Saved");
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "instances", instances: [] });
  });

  it("omits whitespace-only apiKey, preserves saved key, and falls back blank apiKeyEnv", async () => {
    const patches: Array<Record<string, unknown>> = [];
    fixture.apiImpl.mockImplementation(async (path, init) => {
      if (path.endsWith("/freehand-config") && (init?.method ?? "GET") === "GET") {
        return { settings: { apiBase: "http://127.0.0.1:7024/v1", apiKeyEnv: "CUSTOM_KEY", model: "gemini-4-neon", hasSavedKey: true, hasGateway: true } };
      }
      if (path.endsWith("/freehand-config") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patches.push(body);
        return { settings: { apiBase: body.apiBase, apiKeyEnv: body.apiKeyEnv, model: body.model, hasSavedKey: true, hasGateway: true } };
      }
      return {};
    });

    await act(async () => { root.render(createElement(FreehandSetupPanel, { instance: makeInstance("freehand") })); });
    const panel = host.querySelector('[data-freehand-setup="freehand"]')!;
    const inputs = getPanelInputs(panel);
    const { saveBtn } = getButtons(panel);

    await setInput(inputs.apiBase, "  http://127.0.0.1:8080/v1  ");
    await setInput(inputs.apiKey, "   ");
    await setInput(inputs.apiKeyEnv, "   ");
    await setInput(inputs.model, "  gemini-4-hydrogen  ");
    await act(async () => { saveBtn.click(); });

    expect(patches).toEqual([{ apiBase: "http://127.0.0.1:8080/v1", apiKeyEnv: "FREEHAND_API_KEY", model: "gemini-4-hydrogen" }]);
    expect("apiKey" in patches[0]!).toBe(false);
    expect(inputs.apiKey.placeholder).toBe("Saved (enter new key to replace)");

    // Editing a field clears the transient Saved badge so the persisted key indicator is visible.
    await setInput(inputs.model, "gemini-4-hydrogen-v2");
    expect(panel.textContent).toContain("Key saved under FREEHAND_API_KEY");
  });
});
