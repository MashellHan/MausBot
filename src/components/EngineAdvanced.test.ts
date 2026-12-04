// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstanceInfo } from "@/state/store";
import { setLocale, t } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  refreshInstances: vi.fn<() => Promise<void>>(),
  showInstances: vi.fn<(answer: unknown) => Promise<void>>(),
}));

vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: fixture.api,
  useStore: () => ({
    refreshInstances: fixture.refreshInstances,
  }),
}));

vi.mock("@/state/use-show-instances", () => ({
  useShowInstances: () => fixture.showInstances,
}));

import { CustomPicker, EngineAdvanced } from "./EngineAdvanced";

function makeInstance(overrides: Partial<InstanceInfo> = {}): InstanceInfo {
  return {
    instanceId: "claude-default",
    driverKind: "claudeAgent",
    displayName: "Claude Code",
    cliDefault: "claude",
    snapshot: { state: "available", authenticated: true, version: "1.2.3" },
    models: { default: "claude-sonnet", options: [] },
    ...overrides,
  } as InstanceInfo;
}

let host: HTMLDivElement;
let root: Root;

const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};

const button = (label: string) =>
  [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);

const click = async (target: Element | undefined) => {
  expect(target).toBeTruthy();
  await act(async () => { (target as HTMLElement).click(); });
};

const setInput = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.api.mockReset();
  fixture.refreshInstances.mockReset().mockResolvedValue(undefined);
  fixture.showInstances.mockReset().mockResolvedValue(undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("CustomPicker", () => {
  it("loads detected candidates, probes a selected binary, persists on ok, and closes", async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    fixture.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/api/cli-candidates?name=claude") return { candidates: ["/usr/local/bin/claude", "/opt/bin/claude"] };
      if (path === "/api/cli-test" && init?.method === "POST") return { ok: true, version: "2.0.0" };
      if (path === "/api/instances/claude-default" && init?.method === "PATCH") return { ok: true };
      return {};
    });

    await act(async () => {
      root.render(createElement(CustomPicker, {
        instance: makeInstance(),
        cliDefault: "claude",
        onClose,
        onSaved,
      }));
    });
    await settle();

    const select = host.querySelector<HTMLSelectElement>("select")!;
    expect(select).toBeTruthy();
    expect([...select.options].map((option) => option.value)).toEqual(["", "/usr/local/bin/claude", "/opt/bin/claude"]);

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "/opt/bin/claude");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(button(t("common.save")));
    await settle();

    expect(fixture.api).toHaveBeenCalledWith("/api/cli-test", {
      method: "POST",
      body: JSON.stringify({ cli: "/opt/bin/claude", driver: "claudeAgent" }),
    });
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/claude-default", {
      method: "PATCH",
      body: JSON.stringify({ cli: "/opt/bin/claude" }),
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows a failed probe warning and lets the user save anyway or edit the path", async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    fixture.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path.startsWith("/api/cli-candidates")) return { candidates: [] };
      if (path === "/api/cli-test" && init?.method === "POST") return { ok: false, message: "Exit code 127" };
      if (path === "/api/instances/claude-default" && init?.method === "PATCH") return { ok: true };
      return {};
    });

    await act(async () => {
      root.render(createElement(CustomPicker, {
        instance: makeInstance(),
        cliDefault: "claude",
        onClose,
        onSaved,
      }));
    });
    await settle();

    const input = host.querySelector<HTMLInputElement>('input[type="text"]')!;
    await setInput(input, "/custom/claude");
    await click(button(t("common.save")));
    await settle();

    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Exit code 127");
    expect(onClose).not.toHaveBeenCalled();

    await click(button(t("engines.editPath")));
    expect(host.querySelector('[role="alert"]')).toBeNull();

    await click(button(t("common.save")));
    await settle();
    await click(button(t("engines.saveAnyway")));
    await settle();

    expect(fixture.api).toHaveBeenCalledWith("/api/instances/claude-default", {
      method: "PATCH",
      body: JSON.stringify({ cli: "/custom/claude" }),
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("EngineAdvanced", () => {
  it("runs Claude update, reset, and hide actions with status/error feedback", async () => {
    fixture.api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path === "/api/instances/claude-default/claude-update") return { version: "2.1.0" };
      if (path === "/api/instances/claude-default" && init?.method === "PATCH") {
        const body = init.body ? JSON.parse(init.body) as Record<string, unknown> : {};
        if (body.hidden === true) return { instances: [] };
        return { ok: true };
      }
      return {};
    });

    await act(async () => {
      root.render(createElement(EngineAdvanced, {
        instance: makeInstance({ cli: "/custom/claude" }),
      }));
    });

    await click(button(t("engines.updateClaude")));
    await settle();
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/claude-default/claude-update", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(host.querySelector('[role="status"]')?.textContent).toContain("2.1.0");
    expect(fixture.refreshInstances).toHaveBeenCalledTimes(1);

    await click(button(t("engines.reset")));
    await settle();
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/claude-default", {
      method: "PATCH",
      body: JSON.stringify({ cli: "" }),
    });
    expect(fixture.refreshInstances).toHaveBeenCalledTimes(2);

    await click(host.querySelector('[data-hide-engine="claude-default"]') ?? undefined);
    await settle();
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/claude-default", {
      method: "PATCH",
      body: JSON.stringify({ hidden: true }),
    });
    expect(fixture.showInstances).toHaveBeenCalledWith({ instances: [] });
  });

  it("toggles the custom CLI picker and surfaces hide errors", async () => {
    fixture.api.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/cli-candidates")) return { candidates: [] };
      throw new Error("In use by a bot");
    });

    await act(async () => {
      root.render(createElement(EngineAdvanced, {
        instance: makeInstance({ driverKind: "codexAgent", cliDefault: "codex" }),
      }));
    });

    expect(button(t("engines.updateClaude"))).toBeUndefined();
    expect(button(t("engines.reset"))).toBeUndefined();

    const setCliButton = button(t("engines.setCli"))!;
    expect(setCliButton.getAttribute("aria-expanded")).toBe("false");
    await click(setCliButton);
    await settle();
    expect(setCliButton.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector('input[type="text"]')).toBeTruthy();

    await click(host.querySelector('[data-hide-engine="claude-default"]') ?? undefined);
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("In use by a bot");
  });
});
