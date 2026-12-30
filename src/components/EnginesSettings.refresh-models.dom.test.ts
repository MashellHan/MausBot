// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { setLocale, t } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({
  state: { instances: [] as InstanceInfo[], bots: [] as Bot[], config: {} as Record<string, unknown> },
  refreshModels: vi.fn<(instanceId: string, discover?: boolean) => Promise<void>>(async () => {}),
}));

vi.mock("@/state/store", async (original) => ({
  ...(await original<typeof import("@/state/store")>()),
  useStore: () => ({
    state: fixture.state,
    dispatch: vi.fn(),
    flushBotPatches: async () => null,
    refreshInstances: async () => {},
    refreshModels: fixture.refreshModels,
  }),
  api: async (path: string) => {
    if (path.endsWith("/freehand-config")) {
      return {
        settings: { apiBase: "http://127.0.0.1:7024/v1", apiKeyEnv: "FREEHAND_API_KEY", model: "", hasSavedKey: true, hasGateway: true },
      };
    }
    return {};
  },
}));

import { EnginesSettings } from "./EnginesSettings";

function readyEngine(instanceId: string, driverKind: string, displayName: string, extra: Partial<InstanceInfo> = {}): InstanceInfo {
  return {
    instanceId,
    driverKind,
    displayName,
    cliDefault: instanceId,
    access: "subscription",
    snapshot: { state: "available", authenticated: true, version: "1.0.0" },
    models: { default: "m-1", options: [{ id: "m-1", label: "Model 1" }] },
    ...extra,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.refreshModels.mockReset();
  fixture.refreshModels.mockResolvedValue(undefined);
  fixture.state = { instances: [], bots: [], config: {} };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

const renderSimple = async () => {
  await act(async () => {
    root.render(createElement(EnginesSettings, { simple: true, more: { id: "ai-more", open: true, onToggle: () => {} } }));
  });
};

const openManage = async (instanceId: string) => {
  const row = container.querySelector(`[data-simple-engine="${instanceId}"]`);
  expect(row).not.toBeNull();
  const toggle = row!.querySelector<HTMLButtonElement>("button");
  expect(toggle).not.toBeNull();
  await act(async () => { toggle!.click(); });
};

const fold = (instanceId: string) => container.querySelector(`[data-provider-fold="${instanceId}"]`);

describe("Settings → AI → Refresh models", () => {
  it("shows Refresh models for Ready non-Freehand engines, passes discover for Claude endpoints, handles loading and errors, and avoids duplicates on Freehand", async () => {
    let resolveRefresh!: () => void;
    fixture.refreshModels.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveRefresh = resolve; }));

    fixture.state.instances = [
      readyEngine("opencode", "opencodeGo", "OpenCode"),
      readyEngine("freehand", "freehandAgent", "Freehand", { access: "custom" }),
      readyEngine("claude-gw", "claudeAgent", "Claude Gateway", {
        access: "custom",
        claudeEndpoint: {
          baseUrl: "https://gw.example",
          models: ["claude-sonnet"],
          tokenSaved: true,
          cacheKeepWarm: false,
          opusModel: "",
          sonnetModel: "",
          haikuModel: "",
          smallFastModel: "",
        },
      }),
      readyEngine("readonly-engine", "opencodeGo", "Managed OpenCode", { readOnly: true }),
      readyEngine("trial-engine", "opencodeGo", "Trial OpenCode", { trialCredit: "active" }),
      {
        ...readyEngine("unready-engine", "opencodeGo", "Unready OpenCode"),
        snapshot: { state: "unavailable", authenticated: false },
      },
    ];

    await renderSimple();

    // OpenCode: has exactly one Refresh models button, disables while busy, invokes refreshModels("opencode", false).
    await openManage("opencode");
    const opencodeFold = fold("opencode")!;
    const refreshBtn = opencodeFold.querySelector<HTMLButtonElement>('[data-engine-refresh-models="opencode"] button')!;
    expect(refreshBtn).not.toBeNull();
    expect(refreshBtn.textContent).toContain(t("model.refreshTitle"));

    await act(async () => { refreshBtn.click(); });
    expect(fixture.refreshModels).toHaveBeenCalledWith("opencode", false);
    expect(refreshBtn.disabled).toBe(true);

    await act(async () => { resolveRefresh(); });
    expect(refreshBtn.disabled).toBe(false);
    expect(opencodeFold.querySelector('[data-engine-refresh-models="opencode"] [role="status"]')).not.toBeNull();

    // Error state renders inline role="alert".
    fixture.refreshModels.mockRejectedValueOnce(new Error("Catalog timeout"));
    await act(async () => { refreshBtn.click(); });
    const alert = opencodeFold.querySelector('[data-engine-refresh-models="opencode"] [role="alert"]');
    expect(alert?.textContent).toContain("Catalog timeout");

    // Claude custom endpoint passes discover=true.
    await openManage("claude-gw");
    const gwBtn = fold("claude-gw")!.querySelector<HTMLButtonElement>('[data-engine-refresh-models="claude-gw"] button')!;
    await act(async () => { gwBtn.click(); });
    expect(fixture.refreshModels).toHaveBeenLastCalledWith("claude-gw", true);

    // Freehand keeps only its built-in Refresh models button inside FreehandSetupPanel (no duplicate).
    await openManage("freehand");
    const freehandFold = fold("freehand")!;
    expect(freehandFold.querySelector("[data-engine-refresh-models]")).toBeNull();
    const freehandRefreshButtons = [...freehandFold.querySelectorAll("button")].filter((btn) =>
      btn.textContent?.includes(t("model.refreshTitle")),
    );
    expect(freehandRefreshButtons).toHaveLength(1);

    // Read-only, trialCredit, and unready engines do not show Refresh models.
    for (const id of ["readonly-engine", "trial-engine", "unready-engine"]) {
      await openManage(id);
      expect(fold(id)!.querySelector("[data-engine-refresh-models]")).toBeNull();
    }
  });

  it("offers Refresh models inside grouped AccountsCard for Ready accounts only", async () => {
    fixture.state.instances = [
      readyEngine("claude", "claudeAgent", "Personal", {
        claudeAccount: { configDir: "/p1", signInCommand: "claude auth login", signInShell: "sh", isDefault: true },
      }),
      {
        ...readyEngine("claude-work", "claudeAgent", "Work", {
          claudeAccount: { configDir: "/p2", signInCommand: "claude auth login", signInShell: "sh", isDefault: false },
        }),
        snapshot: { state: "available", authenticated: false },
      },
    ];

    await renderSimple();
    await openManage("claude");
    const claudeFold = fold("claude")!;
    const refreshBtn = claudeFold.querySelector<HTMLButtonElement>('[data-engine-refresh-models="claude"] button')!;
    expect(refreshBtn).not.toBeNull();

    await act(async () => { refreshBtn.click(); });
    expect(fixture.refreshModels).toHaveBeenCalledTimes(1);
    expect(fixture.refreshModels).toHaveBeenCalledWith("claude", false);
  });
});
