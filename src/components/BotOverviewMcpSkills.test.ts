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

  it("resets busy/error/probe on bot switch and drops stale toggleForBot, testServer, and uninstallServer settlements", async () => {
    const bot1Servers = [
      { name: "alpha-off", command: "npx", args: ["-y", "alpha"], envKeys: [], enabled: false, bot: "bot-1" },
      { name: "alpha-on", command: "npx", args: ["-y", "alpha-on"], envKeys: [], enabled: true, bot: "bot-1" },
    ];
    const bot2Servers = [
      { name: "beta", command: "npx", args: ["-y", "beta"], envKeys: [], enabled: true, bot: "bot-2" },
    ];
    const all = [...bot1Servers, ...bot2Servers];
    const pendingToggle = deferred<{ servers: typeof all }>();
    const pendingTest = deferred<{ ok: boolean; error?: string; reason?: string }>();
    const pendingDelete = deferred<{ servers: typeof all }>();

    fixture.api.mockImplementation(async (path, init) => {
      if (path === "/api/mcp/servers" && (init?.method ?? "GET") === "GET") return { servers: all };
      if (path === "/api/mcp/servers/alpha-off" && init?.method === "PATCH") return pendingToggle.promise;
      if (path === "/api/mcp/servers/alpha-on/test" && init?.method === "POST") return pendingTest.promise;
      if (path === "/api/mcp/servers/alpha-on" && init?.method === "DELETE") return pendingDelete.promise;
      return { servers: all };
    });

    const bot1 = makeBot({ id: "bot-1", name: "Bot One", mcpServers: ["alpha-on"] });
    const bot2 = makeBot({ id: "bot-2", name: "Bot Two", mcpServers: ["beta"] });

    // 1) toggleForBot in flight when switching from bot-1 to bot-2: bot-2 stays interactive and stale resolve neither errors nor dispatches updateBot.
    await act(async () => { root.render(createElement(BotOverviewMcpPage, { bot: bot1 })); });
    await flush();
    await act(async () => { q<HTMLButtonElement>('[aria-label="Let this bot use alpha-off"]')!.click(); });
    expect(q<HTMLButtonElement>('[data-panel-action="add-mcp"]')!.disabled).toBe(true);

    await act(async () => { root.render(createElement(BotOverviewMcpPage, { bot: bot2 })); });
    await flush();
    expect(q<HTMLButtonElement>('[data-panel-action="add-mcp"]')!.disabled).toBe(false);
    expect(q<HTMLButtonElement>('[data-panel-action="test-mcp:beta"]')!.disabled).toBe(false);

    await act(async () => { pendingToggle.resolve({ servers: all }); });
    await flush();
    expect(fixture.dispatch).not.toHaveBeenCalled();

    // 2) testServer in flight when switching from bot-1 to bot-2: stale probe failure does not render on bot-2.
    await act(async () => { root.render(createElement(BotOverviewMcpPage, { bot: bot1 })); });
    await flush();
    await act(async () => { q<HTMLButtonElement>('[data-panel-action="test-mcp:alpha-on"]')!.click(); });
    expect(q<HTMLButtonElement>('[data-panel-action="test-mcp:alpha-on"]')!.disabled).toBe(true);

    await act(async () => { root.render(createElement(BotOverviewMcpPage, { bot: bot2 })); });
    await flush();
    expect(q<HTMLButtonElement>('[data-panel-action="test-mcp:beta"]')!.disabled).toBe(false);

    await act(async () => { pendingTest.reject(new Error("Stale probe crash")); });
    await flush();
    expect(host.textContent).not.toContain("Stale probe crash");
    expect(q('[role="status"]')).toBeNull();

    // 3) uninstallServer in flight when switching from bot-1 to bot-2: stale reject does not overwrite bot-2 error or dispatch updateBot.
    await act(async () => { root.render(createElement(BotOverviewMcpPage, { bot: bot1 })); });
    await flush();
    await act(async () => { q<HTMLButtonElement>('[data-panel-action="remove-mcp:alpha-on"]')!.click(); });
    expect(q<HTMLButtonElement>('[data-panel-action="remove-mcp:alpha-on"]')!.disabled).toBe(true);

    await act(async () => { root.render(createElement(BotOverviewMcpPage, { bot: bot2 })); });
    await flush();
    expect(q<HTMLButtonElement>('[data-panel-action="remove-mcp:beta"]')!.disabled).toBe(false);

    await act(async () => { pendingDelete.reject(new Error("Stale delete failure")); });
    await flush();
    expect(host.textContent).not.toContain("Stale delete failure");
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("drops stale uninstallServer success without dispatching updateBot or closing bot-2 editor", async () => {
    const all = [
      { name: "alpha", command: "npx", args: [], envKeys: [], enabled: true, bot: "bot-1" },
      { name: "beta", command: "npx", args: [], envKeys: [], enabled: true, bot: "bot-2" },
    ];
    const pendingDelete = deferred<{ servers: typeof all }>();
    fixture.api.mockImplementation(async (path, init) => {
      if (path === "/api/mcp/servers" && (init?.method ?? "GET") === "GET") return { servers: all };
      if (path === "/api/mcp/servers/alpha" && init?.method === "DELETE") return pendingDelete.promise;
      return { servers: all };
    });

    const bot1 = makeBot({ id: "bot-1", mcpServers: ["alpha"] });
    const bot2 = makeBot({ id: "bot-2", mcpServers: ["beta"] });

    await act(async () => { root.render(createElement(BotOverviewMcpPage, { bot: bot1 })); });
    await flush();
    await act(async () => { q<HTMLButtonElement>('[data-panel-action="remove-mcp:alpha"]')!.click(); });

    await act(async () => { root.render(createElement(BotOverviewMcpPage, { bot: bot2 })); });
    await flush();
    await act(async () => { q<HTMLButtonElement>('[data-panel-action="add-mcp"]')!.click(); });
    expect(q("[data-mcp-editor]")).not.toBeNull();

    await act(async () => { pendingDelete.resolve({ servers: [all[1]!] }); });
    await flush();
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(q("[data-mcp-editor]")).not.toBeNull();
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

  it("clears working on bot switch and drops stale DELETE resolve/reject without overwriting new bot skills or error", async () => {
    const bot1Skills = [
      { name: "helper-one", description: "Bot 1 skill", enabled: true, source: "/tmp/helper-one", warnings: [], origin: "private" as const, canUseOnAllBots: true },
    ];
    const bot2Skills = [
      { name: "helper-two", description: "Bot 2 skill", enabled: true, source: "/tmp/helper-two", warnings: [], origin: "private" as const, canUseOnAllBots: true },
    ];
    const pendingDeleteResolve = deferred<unknown>();
    const pendingDeleteReject = deferred<unknown>();
    let bot1DeleteCount = 0;
    let bot1SkillsGetCount = 0;

    fixture.api.mockImplementation(async (path, init) => {
      if (path === "/api/bots/bot-1/skills" && (init?.method ?? "GET") === "GET") {
        bot1SkillsGetCount += 1;
        return { skills: bot1Skills };
      }
      if (path === "/api/bots/bot-2/skills" && (init?.method ?? "GET") === "GET") {
        return { skills: bot2Skills };
      }
      if (path.startsWith("/api/org-library/skills")) return { organization: null, skills: [] };
      if (path === "/api/bots/bot-1/skills/helper-one" && init?.method === "DELETE") {
        bot1DeleteCount += 1;
        return bot1DeleteCount === 1 ? pendingDeleteResolve.promise : pendingDeleteReject.promise;
      }
      return {};
    });

    const bot1 = makeBot({ id: "bot-1", name: "Bot One" });
    const bot2 = makeBot({ id: "bot-2", name: "Bot Two" });

    // Case A: DELETE resolves after switching to bot-2 -> must not stay disabled or call stale bot-1 skills.refresh().
    await act(async () => { root.render(createElement(BotOverviewSkillsPage, { bot: bot1 })); });
    await flush();
    const initialBot1Gets = bot1SkillsGetCount;
    await act(async () => { q<HTMLButtonElement>('[data-panel-action="remove-skill:helper-one"]')!.click(); });
    expect(q<HTMLButtonElement>('[data-panel-action="remove-skill:helper-one"]')!.disabled).toBe(true);

    await act(async () => { root.render(createElement(BotOverviewSkillsPage, { bot: bot2 })); });
    await flush();
    expect(q('[data-panel-row="skill:helper-two"]')).not.toBeNull();
    expect(q<HTMLButtonElement>('[data-panel-action="remove-skill:helper-two"]')!.disabled).toBe(false);

    await act(async () => { pendingDeleteResolve.resolve({}); });
    await flush();
    expect(bot1SkillsGetCount).toBe(initialBot1Gets);
    expect(q('[data-panel-row="skill:helper-two"]')).not.toBeNull();
    expect(q('[data-panel-row="skill:helper-one"]')).toBeNull();

    // Case B: DELETE rejects after switching to bot-2 -> must not leak error onto bot-2.
    await act(async () => { root.render(createElement(BotOverviewSkillsPage, { bot: bot1 })); });
    await flush();
    await act(async () => { q<HTMLButtonElement>('[data-panel-action="remove-skill:helper-one"]')!.click(); });

    await act(async () => { root.render(createElement(BotOverviewSkillsPage, { bot: bot2 })); });
    await flush();
    expect(q<HTMLButtonElement>('[data-panel-action="remove-skill:helper-two"]')!.disabled).toBe(false);

    await act(async () => { pendingDeleteReject.reject(new Error("Stale skill delete error")); });
    await flush();
    expect(host.textContent).not.toContain("Stale skill delete error");
    expect(q('[data-panel-row="skill:helper-two"]')).not.toBeNull();
    expect(q<HTMLButtonElement>('[data-panel-action="remove-skill:helper-two"]')!.disabled).toBe(false);
  });
});
