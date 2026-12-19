// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({
  api: vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>(),
  dispatch: vi.fn(),
  config: null as Record<string, unknown> | null,
}));

vi.mock("@/state/store", () => ({
  api: (path: string, init?: RequestInit) => fixture.api(path, init),
  useStore: () => ({ state: { config: fixture.config, instances: [] }, dispatch: fixture.dispatch }),
}));

vi.mock("@/lib/live-events", () => ({
  listenLiveFrames: () => () => {},
}));

const { BotOverviewMcpPage, BotOverviewSkillsPage } = await import("./BotOverviewMcpSkills");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const makeBot = (overrides: Partial<Bot> = {}): Bot => ({
  id: "bot-1",
  name: "Helper",
  color: "cobalt",
  modelSelection: { instanceId: "claude", model: "sonnet" },
  mcpServers: ["alpha"],
  ...overrides,
} as Bot);

const sampleServers = [
  { name: "alpha", command: "npx", args: ["-y", "alpha"], envKeys: [], enabled: true, bot: "bot-1" },
  { name: "shared-off", command: "npx", args: [], envKeys: [], enabled: false },
];

const sampleSkills = [
  { name: "helper", description: "Helper skill", enabled: true, source: "/tmp/helper", warnings: [], origin: "private" as const, canUseOnAllBots: true },
];

let host: HTMLDivElement;
let root: Root;
const flush = () => act(async () => { await Promise.resolve(); });
const q = <T extends Element>(selector: string) => host.querySelector<T>(selector);
const btnByText = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text);
const writeMethods = () => fixture.api.mock.calls.filter(([, init]) => ["POST", "PUT", "PATCH", "DELETE"].includes(init?.method ?? "GET"));

beforeEach(() => {
  setLocale("en");
  fixture.api.mockReset();
  fixture.dispatch.mockReset();
  fixture.config = null;
  vi.stubGlobal("confirm", vi.fn(() => true));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

describe("BotOverviewMcpPage", () => {
  it("does not submit on editor cancel or declined uninstall confirm", async () => {
    fixture.api.mockResolvedValue({ servers: sampleServers });
    await act(async () => { root.render(createElement(BotOverviewMcpPage, { bot: makeBot() })); });
    await flush();

    await act(async () => { q<HTMLButtonElement>('[data-panel-action="add-mcp"]')!.click(); });
    expect(q("[data-mcp-editor]")).not.toBeNull();
    await act(async () => { btnByText("Cancel")!.click(); });
    expect(q("[data-mcp-editor]")).toBeNull();

    await act(async () => { q<HTMLButtonElement>('[data-panel-action="edit-mcp:alpha"]')!.click(); });
    expect(q("[data-mcp-editor]")).not.toBeNull();
    await act(async () => { btnByText("Cancel")!.click(); });
    expect(q("[data-mcp-editor]")).toBeNull();

    vi.stubGlobal("confirm", vi.fn(() => false));
    await act(async () => { q<HTMLButtonElement>('[data-panel-action="remove-mcp:alpha"]')!.click(); });
    expect(writeMethods()).toEqual([]);
    expect(q('[data-panel-row="mcp:alpha"]')).not.toBeNull();
  });

  it("enforces disabled states for bot.busy, disabled shared server, restricted policy, and in-flight busy", async () => {
    fixture.config = { managedPolicy: { mcp: { allowCustom: false, allowlist: [] } } };
    const pendingTest = deferred<{ ok: boolean }>();
    fixture.api.mockImplementation(async (path, init) => {
      if (path === "/api/mcp/servers" && (init?.method ?? "GET") === "GET") return { servers: sampleServers };
      if (path === "/api/mcp/servers/alpha/test") return pendingTest.promise;
      return { servers: sampleServers };
    });

    await act(async () => { root.render(createElement(BotOverviewMcpPage, { bot: makeBot({ busy: true }) })); });
    await flush();

    const alphaSwitch = q<HTMLButtonElement>('[aria-label="Let this bot use alpha"]')!;
    const sharedSwitch = q<HTMLButtonElement>('[aria-label="Let this bot use shared-off"]')!;
    const useAllBtn = btnByText("Use every enabled server")!;
    const addBtn = q<HTMLButtonElement>('[data-panel-action="add-mcp"]')!;
    expect(alphaSwitch.disabled).toBe(true);
    expect(sharedSwitch.disabled).toBe(true);
    expect(useAllBtn.disabled).toBe(true);
    expect(addBtn.disabled).toBe(true);

    await act(async () => { alphaSwitch.click(); useAllBtn.click(); });
    expect(writeMethods()).toEqual([]);
    expect(fixture.dispatch).not.toHaveBeenCalled();

    // Re-render idle bot without policy restriction and start an in-flight probe to verify busy disables actions.
    fixture.config = null;
    await act(async () => { root.render(createElement(BotOverviewMcpPage, { bot: makeBot({ busy: false }) })); });
    await flush();
    await act(async () => { q<HTMLButtonElement>('[data-panel-action="test-mcp:alpha"]')!.click(); });

    expect(q<HTMLButtonElement>('[data-panel-action="test-mcp:alpha"]')!.disabled).toBe(true);
    expect(q<HTMLButtonElement>('[data-panel-action="edit-mcp:alpha"]')!.disabled).toBe(true);
    expect(q<HTMLButtonElement>('[data-panel-action="remove-mcp:alpha"]')!.disabled).toBe(true);
    expect(q<HTMLButtonElement>('[aria-label="Let this bot use alpha"]')!.disabled).toBe(true);
    expect(q<HTMLButtonElement>('[data-panel-action="add-mcp"]')!.disabled).toBe(true);
    expect(btnByText("Use every enabled server")!.disabled).toBe(true);

    await act(async () => { pendingTest.resolve({ ok: true }); });
    await flush();
    expect(q<HTMLButtonElement>('[data-panel-action="edit-mcp:alpha"]')!.disabled).toBe(false);
  });

  it("keeps MCP server row and clears busy when DELETE fails", async () => {
    fixture.api.mockImplementation(async (path, init) => {
      if (path === "/api/mcp/servers" && (init?.method ?? "GET") === "GET") return { servers: sampleServers };
      if (path === "/api/mcp/servers/alpha" && init?.method === "DELETE") throw new Error("Server delete denied");
      return { servers: sampleServers };
    });

    await act(async () => { root.render(createElement(BotOverviewMcpPage, { bot: makeBot() })); });
    await flush();
    await act(async () => { q<HTMLButtonElement>('[data-panel-action="remove-mcp:alpha"]')!.click(); });
    await flush();

    expect(q('[data-panel-row="mcp:alpha"]')).not.toBeNull();
    expect(host.textContent).toContain("Server delete denied");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(q<HTMLButtonElement>('[data-panel-action="remove-mcp:alpha"]')!.disabled).toBe(false);
  });
});

describe("BotOverviewSkillsPage", () => {
  it("skips DELETE when confirm returns false, disables controls while working, and retains skill on DELETE failure", async () => {
    const pendingDelete = deferred<unknown>();
    fixture.api.mockImplementation(async (path, init) => {
      if (path === "/api/bots/bot-1/skills") return { skills: sampleSkills };
      if (path.startsWith("/api/org-library/skills")) return { organization: null, skills: [] };
      if (path === "/api/bots/bot-1/skills/helper" && init?.method === "DELETE") return pendingDelete.promise;
      return {};
    });

    await act(async () => { root.render(createElement(BotOverviewSkillsPage, { bot: makeBot() })); });
    await flush();

    vi.stubGlobal("confirm", vi.fn(() => false));
    await act(async () => { q<HTMLButtonElement>('[data-panel-action="remove-skill:helper"]')!.click(); });
    expect(writeMethods()).toEqual([]);
    expect(q('[data-panel-row="skill:helper"]')).not.toBeNull();

    // Confirm removal: controls disable while DELETE is in flight, then recover cleanly on failure.
    vi.stubGlobal("confirm", vi.fn(() => true));
    await act(async () => { q<HTMLButtonElement>('[data-panel-action="remove-skill:helper"]')!.click(); });
    expect(q<HTMLButtonElement>('[data-panel-row="skill:helper"] [role="switch"]')!.disabled).toBe(true);
    expect(q<HTMLButtonElement>('[data-panel-action="all-bots-skill:helper"]')!.disabled).toBe(true);
    expect(q<HTMLButtonElement>('[data-panel-action="remove-skill:helper"]')!.disabled).toBe(true);

    await act(async () => { pendingDelete.reject(new Error("Skill removal failed")); });
    await flush();

    expect(q('[data-panel-row="skill:helper"]')).not.toBeNull();
    expect(host.textContent).toContain("Skill removal failed");
    expect(q<HTMLButtonElement>('[data-panel-action="remove-skill:helper"]')!.disabled).toBe(false);
  });
});
