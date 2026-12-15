// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { ApiError, type Bot } from "@/state/store";
import { BotOverviewDocuments } from "./BotOverviewDocuments";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  fetch: vi.fn(),
  flush: vi.fn(),
  dispatch: vi.fn(),
  team: false,
  instances: [] as Array<{ instanceId: string; driverKind: string; displayName: string; capabilities?: { customMcp?: boolean } }>,
}));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: { team: fixture.team }, instances: fixture.instances }, dispatch: fixture.dispatch, flushBotPatches: fixture.flush }),
  ApiError: class ApiError extends Error {
    constructor(message: string, readonly status: number, readonly body?: Record<string, unknown>) { super(message); }
  },
}));

function bot(id = "atlas", patch: Partial<Bot> = {}): Bot {
  return {
    id, threadId: `${id}-thread`, name: id, title: "", description: "", color: "green", notifications: true,
    unread: false, messages: [], modelSelection: { instanceId: "fixture", model: "model" }, ...patch,
  };
}

const file = (text: string, hash = "hash-initial") => ({ text, hash });
const memory = (text: string, hash = "empty-hash") => ({ path: "MEMORY.md", text, hash, exists: text !== "" });
const response = (data: object, status = 200) => new Response(JSON.stringify(data), { status });
let host: HTMLDivElement;
let root: Root;

const render = (selected = bot()) => act(async () => root.render(createElement(BotOverviewDocuments, {
  key: selected.id, bot: selected, intro: createElement("section", { "data-suggested": "" }, "Suggested"),
  children: createElement("section", { "data-computer": "" }, "Computer"),
})));
const switcher = (kind: "documents" | "extensions") => host.querySelector<HTMLElement>(`[data-subpage-switcher="${kind}"]`)!;
const switchPage = (id: string) => host.querySelector<HTMLButtonElement>(`[data-subpage-switch="${id}"]`)!;
const entry = (kind: string) => host.querySelector<HTMLButtonElement>(`[data-panel-page="${kind}"]`)!;
const page = () => host.querySelector<HTMLElement>("[data-bot-document]");
const editor = () => page()?.querySelector<HTMLTextAreaElement>("textarea");
const backButton = () => page()!.querySelector<HTMLButtonElement>("[data-panel-back]")!;
const button = (label: string) => [...page()!.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === label)!;
const click = (item: HTMLElement) => act(async () => item.click());
const type = (text: string) => act(async () => {
  const field = editor()!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fixture.fetch);
  fixture.team = false;
  fixture.instances = [];
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("Bot overview documents", () => {
  it("places the file entries between Suggested and Computer and saves Soul only on Save", async () => {
    const saved = file("# Instructions", "hash-saved");
    fixture.api.mockResolvedValueOnce(file("")).mockResolvedValueOnce(saved).mockResolvedValueOnce(saved);
    await render();
    expect([...host.firstElementChild!.children].map((node) => node.textContent)).toEqual([
      "Suggested",
      "Agent configsSoulMemoryAgent MDMCP & SkillsMCP serversSkills",
      "Computer",
    ]);
    expect(host.querySelector("[data-overview-config-tabs]")).toBeNull();
    expect(host.querySelector('[data-panel-page="soul"]')).not.toBeNull();
    expect(host.querySelector('[data-panel-page="memory"]')).not.toBeNull();
    expect(host.querySelector('[data-panel-page="agents"]')).not.toBeNull();
    expect(host.querySelector('[data-panel-page="mcp"]')).not.toBeNull();
    expect(host.querySelector('[data-panel-page="skills"]')).not.toBeNull();
    await click(entry("soul"));
    expect(document.activeElement).toBe(backButton());
    expect(backButton().getAttribute("aria-label")).toBe("Back to Back");
    expect(fixture.api).toHaveBeenNthCalledWith(1, "/api/bots/atlas/documents/soul", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(editor()?.getAttribute("aria-label")).toBe("SOUL.md");
    expect(editor()?.value).toBe("");
    expect(button("Save").disabled).toBe(true);
    await type(saved.text);
    expect(fixture.api).toHaveBeenCalledTimes(1);
    await click(button("Save"));
    expect(fixture.api).toHaveBeenNthCalledWith(2, "/api/bots/atlas/documents/soul", {
      method: "PUT", body: JSON.stringify({ text: saved.text, expectedHash: "hash-initial" }),
    });
    expect(page()).toBeNull();
    expect(document.activeElement).toBe(entry("soul"));
    await click(entry("soul"));
    expect(editor()?.value).toBe(saved.text);
  });

  it("keeps a Soul draft through a save error and stale basis, then saves on the reloaded basis", async () => {
    const saved = file("Merged", "hash-saved");
    const reason = "The document changed since you opened it.";
    fixture.api.mockResolvedValueOnce(file("Before"))
      .mockRejectedValueOnce(new Error("Cannot save this bot"))
      .mockRejectedValueOnce(new ApiError(reason, 409, {
        code: "conflict", current: "Other edit", currentHash: "hash-new", error: reason,
      }))
      .mockResolvedValueOnce(saved);
    await render();
    await click(entry("soul"));
    await type("Draft");
    await click(button("Save"));
    expect(page()?.querySelector('[role="alert"]')?.textContent).toBe("Cannot save this bot");
    expect(editor()?.value).toBe("Draft");
    await click(button("Save"));
    expect(editor()?.value).toBe("Draft");
    expect(button("Save").disabled).toBe(true);
    expect(page()?.querySelector('[role="alert"]')?.textContent).toBe(reason);
    expect(button("Overwrite with mine")).toBeDefined();
    expect(fixture.api).toHaveBeenCalledTimes(3);
    await click(button("Reload"));
    expect(editor()?.value).toBe("Other edit");
    expect(document.activeElement).toBe(editor());
    expect(page()?.querySelector("[data-memory-draft]")?.textContent).toContain("Draft");
    await type(saved.text);
    await click(button("Save"));
    expect(fixture.api).toHaveBeenNthCalledWith(4, "/api/bots/atlas/documents/soul", {
      method: "PUT", body: JSON.stringify({ text: saved.text, expectedHash: "hash-new" }),
    });
    expect(fixture.api.mock.calls.some(([, options]) => options?.method === "PATCH")).toBe(false);
    expect(page()).toBeNull();
  });

  it("shows the competing Agent MD mirror bytes and uses their basis for an explicit overwrite", async () => {
    const saved = file("# Standing instructions", "agent-saved");
    const mirror = "# External edit\n\n  This came from disk.\n";
    const reason = "The document changed since you opened it.";
    fixture.api.mockResolvedValueOnce(file("# Approved instructions", "agent-initial"))
      .mockRejectedValueOnce(new ApiError(reason, 409, {
        code: "conflict", current: mirror, currentHash: "agent-new", error: reason,
      }))
      .mockResolvedValueOnce(saved)
      .mockResolvedValueOnce(saved);
    await render();
    await click(entry("agents"));
    expect(editor()?.getAttribute("aria-label")).toBe("AGENTS.md");
    expect(editor()?.value).toBe("# Approved instructions");
    expect(fixture.api).toHaveBeenNthCalledWith(1, "/api/bots/atlas/documents/agents", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    await type(saved.text);
    await click(button("Save"));
    expect(fixture.api).toHaveBeenNthCalledWith(2, "/api/bots/atlas/documents/agents", {
      method: "PUT", body: JSON.stringify({ text: saved.text, expectedHash: "agent-initial" }),
    });
    expect(editor()?.value).toBe(saved.text);
    expect(page()?.querySelector('[role="alert"]')?.textContent).toBe(reason);
    expect(page()?.querySelector('pre[aria-label="Current file"]')?.textContent).toBe(mirror);
    expect(button("Save").disabled).toBe(true);
    await click(button("Overwrite with mine"));
    expect(fixture.api).toHaveBeenNthCalledWith(3, "/api/bots/atlas/documents/agents", {
      method: "PUT", body: JSON.stringify({ text: saved.text, expectedHash: "agent-new" }),
    });
    expect(document.activeElement).toBe(entry("agents"));
    await click(entry("agents"));
    expect(editor()?.value).toBe(saved.text);
  });

  it("retains a Soul draft when the server directs the user to resolve external edits in settings", async () => {
    const message = "SOUL.md has external edits. Resolve them in Bot settings before saving.";
    fixture.api.mockResolvedValueOnce(file("Before"))
      .mockRejectedValueOnce(new ApiError(message, 409, {
        code: "conflict", current: "Before", currentHash: "hash-drifted", mirrorDrift: true, error: message,
      }));
    await render();
    await click(entry("soul"));
    await type("Keep this draft");
    await click(button("Save"));
    expect(page()?.querySelector('[role="alert"]')?.textContent).toBe(message);
    expect(editor()?.value).toBe("Keep this draft");
    expect(button("Save").disabled).toBe(true);
    expect(button("Overwrite with mine")).toBeUndefined();
    expect(button("Reload")).toBeUndefined();
  });

  it("reuses personal Memory permissions and hash conflicts for a missing file", async () => {
    fixture.team = true;
    fixture.api.mockResolvedValue(memory(""));
    fixture.fetch
      .mockResolvedValueOnce(response({ current: "Bot note", currentHash: "bot-hash" }, 409))
      .mockResolvedValueOnce(response({ error: "Write denied" }, 403))
      .mockResolvedValueOnce(response(memory("My edited note", "saved-hash")));
    await render();
    await click(entry("memory"));
    expect(editor()?.getAttribute("aria-label")).toBe("MEMORY.md");
    expect(editor()?.value).toBe("");
    expect(fixture.api).toHaveBeenCalledWith("/api/bots/atlas/memory/mine/file?path=MEMORY.md");
    await type("My draft");
    await click(button("Save"));
    expect(fixture.fetch).toHaveBeenNthCalledWith(1, "/api/bots/atlas/memory/mine/file", expect.objectContaining({
      method: "PUT", body: JSON.stringify({ path: "MEMORY.md", text: "My draft", expectedHash: "empty-hash" }),
    }));
    await click(button("Reload"));
    expect(editor()?.value).toBe("Bot note");
    expect(page()?.querySelector("[data-memory-draft]")?.textContent).toContain("My draft");
    await type("My edited note");
    await click(button("Save"));
    expect(page()?.querySelector('[role="alert"]')?.textContent).toBe("Write denied");
    expect(editor()?.value).toBe("My edited note");
    await click(button("Save"));
    expect(fixture.fetch).toHaveBeenNthCalledWith(3, "/api/bots/atlas/memory/mine/file", expect.objectContaining({
      body: JSON.stringify({ path: "MEMORY.md", text: "My edited note", expectedHash: "bot-hash" }),
    }));
    expect(page()).toBeNull();
    expect(document.activeElement).toBe(entry("memory"));
  });

  it("opens a new bot's document independently during an older read", async () => {
    let finish!: (value: ReturnType<typeof file>) => void;
    fixture.api.mockImplementationOnce(() => new Promise<ReturnType<typeof file>>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(file("New bot"));
    await render();
    await click(entry("soul"));
    expect(page()?.querySelector('[role="status"]')?.textContent).toContain("Loading");
    await render(bot("scout"));
    expect(page()).toBeNull();
    await click(entry("soul"));
    expect(editor()?.value).toBe("New bot");
    await act(async () => finish(file("Old bot")));
    expect(editor()?.value).toBe("New bot");
    expect(fixture.api.mock.calls[0]![1].signal.aborted).toBe(true);
  });

  it("keeps the active editor open when a Save for a previous bot finishes", async () => {
    const saved = file("Atlas changes", "atlas-saved");
    let finish!: (value: ReturnType<typeof file>) => void;
    fixture.api.mockResolvedValueOnce(file(""))
      .mockImplementationOnce(() => new Promise<ReturnType<typeof file>>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(file("Scout's file"));
    await render();
    await click(entry("soul"));
    await type(saved.text);
    await click(button("Save"));
    expect(button("Saving…").disabled).toBe(true);
    await render(bot("scout"));
    await click(entry("soul"));
    await act(async () => finish(saved));
    expect(editor()?.value).toBe("Scout's file");
    expect(fixture.api.mock.calls.map(([path]) => path)).toEqual([
      "/api/bots/atlas/documents/soul", "/api/bots/atlas/documents/soul", "/api/bots/scout/documents/soul",
    ]);
  });

  it("shows a retryable load error and respects the existing disabled Memory state", async () => {
    fixture.api.mockRejectedValueOnce(new Error("Cannot read this bot")).mockResolvedValueOnce(file(""));
    await render(bot("atlas", { memoryEnabled: false }));
    await click(entry("memory"));
    expect(editor()).toBeNull();
    expect(fixture.api).not.toHaveBeenCalled();
    await click(backButton());
    await click(entry("soul"));
    expect(page()?.querySelector('[role="alert"]')?.textContent).toBe("Cannot read this bot");
    expect(editor()).toBeNull();
    await click(button("Try again"));
    expect(editor()?.value).toBe("");
  });

  it("hides Soul, Memory, and AGENTS.md document entries in remote PWA mode", async () => {
    const { setActivePwaAuth } = await import("@/lib/pwa-transport");
    setActivePwaAuth({
      ownerKey: "https://relay.mxhan.com::env::s1",
      relayUrl: "https://relay.mxhan.com",
      token: "omb_sess_1",
      deviceId: "d1",
      environmentId: "env",
      sessionId: "s1",
      serverName: "Mac",
      scopes: ["client"],
      pairedAt: 1,
    });
    try {
      await render();
      expect(host.querySelector("[data-overview-config-tabs]")).toBeNull();
      expect(host.querySelector('[data-panel-page="soul"]')).toBeNull();
      expect(host.querySelector('[data-panel-page="memory"]')).toBeNull();
      expect(host.querySelector('[data-panel-page="agents"]')).toBeNull();
      expect(host.querySelector('[data-panel-page="mcp"]')).toBeNull();
      expect(host.querySelector('[data-panel-page="skills"]')).toBeNull();
      expect(fixture.api).not.toHaveBeenCalled();
    } finally {
      setActivePwaAuth(null);
    }
  });

  it("lists, toggles, shows hover tooltips, installs bot-scoped, and removes MCP servers from the overview MCP sub-page", async () => {
    const confirmMock = vi.fn(() => true);
    vi.stubGlobal("confirm", confirmMock);
    fixture.instances = [{ instanceId: "fixture", driverKind: "claudeAgent", displayName: "Claude", capabilities: { customMcp: true } }];
    const initialServers = [
      { name: "shared-docs", type: "http", url: "https://docs.example.com/mcp", headerKeys: [], enabled: true, apps: true },
      { name: "managed-corp", type: "http", url: "https://corp.example.com/mcp", headerKeys: [], enabled: true, apps: true, managedBy: "org" },
      { name: "atlas-own", command: "npx", args: ["-y", "atlas-mcp"], envKeys: [], enabled: true, apps: true, bot: "atlas" },
      { name: "other-own", command: "npx", args: ["other"], envKeys: [], enabled: true, apps: true, bot: "scout" },
    ];
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/mcp/servers" && !init?.method) return { servers: initialServers };
      if (path === "/api/mcp/servers" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        return { servers: [...initialServers, { name: body.name, type: "http", url: body.url, headerKeys: [], enabled: false, apps: true, bot: body.bot }] };
      }
      if (path === "/api/mcp/servers/my-bot-mcp/test") return { ok: true, tools: ["ping"], total: 1 };
      if (path === "/api/mcp/servers/my-bot-mcp" && init?.method === "PATCH") {
        return { servers: [...initialServers, { name: "my-bot-mcp", type: "http", url: "https://bot.example.com/mcp", headerKeys: [], enabled: true, apps: true, bot: "atlas" }] };
      }
      if (path === "/api/mcp/servers/atlas-own" && init?.method === "DELETE") {
        return { servers: initialServers.filter((item) => item.name !== "atlas-own") };
      }
      if (path === "/api/mcp/servers/shared-docs" && init?.method === "DELETE") {
        return { servers: initialServers.filter((item) => item.name !== "atlas-own" && item.name !== "shared-docs") };
      }
      return {};
    });

    await render();
    await click(entry("mcp"));
    expect(page()?.getAttribute("data-bot-document")).toBe("mcp");
    expect(switcher("extensions")).not.toBeNull();
    expect(switchPage("mcp").getAttribute("aria-current")).toBe("page");
    expect(page()?.textContent).toContain("shared-docs");
    expect(page()?.textContent).toContain("atlas-own");
    expect(page()?.textContent).not.toContain("other-own");
    // Unmanaged shared and bot-owned servers can be removed; org-managed servers cannot
    expect(page()?.querySelector('[data-panel-action="remove-mcp:shared-docs"]')).not.toBeNull();
    expect(page()?.querySelector('[data-panel-action="remove-mcp:atlas-own"]')).not.toBeNull();
    expect(page()?.querySelector('[data-panel-action="remove-mcp:managed-corp"]')).toBeNull();

    // Hovering icon-only actions immediately renders a visible portal tooltip
    const testBtn = page()!.querySelector<HTMLButtonElement>('[data-panel-action="test-mcp:shared-docs"]')!;
    const editBtn = page()!.querySelector<HTMLButtonElement>('[data-panel-action="edit-mcp:shared-docs"]')!;
    const removeSharedBtn = page()!.querySelector<HTMLButtonElement>('[data-panel-action="remove-mcp:shared-docs"]')!;
    expect(document.querySelector("[data-action-tooltip]")).toBeNull();
    await act(async () => { testBtn.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    expect(document.querySelector('[role="tooltip"][data-action-tooltip]')?.textContent).toBe("Test");
    await act(async () => { testBtn.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); });
    expect(document.querySelector("[data-action-tooltip]")).toBeNull();
    await act(async () => { editBtn.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    expect(document.querySelector('[role="tooltip"][data-action-tooltip]')?.textContent).toBe("Edit shared-docs");
    await act(async () => { editBtn.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); });
    await act(async () => { removeSharedBtn.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    expect(document.querySelector('[role="tooltip"][data-action-tooltip]')?.textContent).toBe("Remove shared-docs");
    await act(async () => { removeSharedBtn.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); });

    // Toggling shared-docs off writes explicit per-bot mcpServers list excluding shared-docs
    const sharedSwitch = page()!.querySelector<HTMLButtonElement>('[data-panel-row="mcp:shared-docs"] [role="switch"]')!;
    await click(sharedSwitch);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "atlas", patch: { mcpServers: ["managed-corp", "atlas-own"] } });

    // Adding a bot-scoped MCP server posts with bot: "atlas"
    await click(page()!.querySelector<HTMLButtonElement>('[data-panel-action="add-mcp"]')!);
    const pasteBox = page()!.querySelector<HTMLTextAreaElement>('[data-mcp-editor] textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(pasteBox, JSON.stringify({ mcpServers: { "my-bot-mcp": { url: "https://bot.example.com/mcp" } } }));
      pasteBox.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button("Add"));
    const postCall = fixture.api.mock.calls.find(([path, init]) => path === "/api/mcp/servers" && init?.method === "POST");
    expect(postCall).toBeDefined();
    expect(JSON.parse(String(postCall![1].body))).toMatchObject({ name: "my-bot-mcp", url: "https://bot.example.com/mcp", bot: "atlas" });

    // Uninstalling bot-owned MCP calls DELETE with bot-scoped confirmation
    await click(page()!.querySelector<HTMLButtonElement>('[data-panel-action="remove-mcp:atlas-own"]')!);
    expect(confirmMock).toHaveBeenLastCalledWith("Uninstall “atlas-own” from atlas? This removes its saved configuration.");
    expect(fixture.api).toHaveBeenCalledWith("/api/mcp/servers/atlas-own", { method: "DELETE" });

    // Removing shared MCP calls DELETE with shared confirmation
    await click(page()!.querySelector<HTMLButtonElement>('[data-panel-action="remove-mcp:shared-docs"]')!);
    expect(confirmMock).toHaveBeenLastCalledWith("Remove the “shared-docs” MCP server?");
    expect(fixture.api).toHaveBeenCalledWith("/api/mcp/servers/shared-docs", { method: "DELETE" });

    // Manage all link opens global MCPs & Tools tab
    await click(page()!.querySelector<HTMLButtonElement>('[data-panel-link="manage-all-mcp"]')!);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showSkills", botId: "atlas", tab: "mcp-tools" });
  });

  it("warns on the MCP sub-page when the bot uses an engine without custom MCP support", async () => {
    fixture.instances = [{ instanceId: "fh", driverKind: "freehandAgent", displayName: "Freehand", capabilities: { customMcp: false } }];
    fixture.api.mockResolvedValue({ servers: [] });
    await render(bot("atlas", { modelSelection: { instanceId: "fh", model: "gemini" } }));
    await click(entry("mcp"));
    expect(page()?.textContent).toContain("Freehand does not mount custom MCP servers.");
  });

  it("opens the Skills sub-page and lists, toggles, and removes skills", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    const list = [{ name: "triage", description: "Triages bugs", enabled: true, source: "local", warnings: [], origin: "private" }];
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots/atlas/skills" && !init?.method) return { skills: list, staged: [], library: [], assignedSkills: [] };
      if (path.startsWith("/api/org-library/skills")) return { organization: null, skills: [] };
      return {};
    });
    await render();
    await click(entry("skills"));
    expect(page()?.getAttribute("data-bot-document")).toBe("skills");
    expect(page()?.textContent).toContain("triage");
    await click(page()!.querySelector<HTMLButtonElement>('[data-panel-action="remove-skill:triage"]')!);
    expect(fixture.api).toHaveBeenCalledWith("/api/bots/atlas/skills/triage", { method: "DELETE" });
    await click(page()!.querySelector<HTMLButtonElement>('[data-panel-link="browse-skills"]')!);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showSkills", botId: "atlas", tab: "skills" });
  });

  it("switches directly between MCP and Skills or between Soul, Memory, and Agent MD while guarding unsaved drafts", async () => {
    const confirmMock = vi.fn(() => false);
    vi.stubGlobal("confirm", confirmMock);
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/mcp/servers") return { servers: [] };
      if (path === "/api/bots/atlas/skills") return { skills: [], staged: [], library: [], assignedSkills: [] };
      if (path.startsWith("/api/org-library/skills")) return { organization: null, skills: [] };
      if (path === "/api/bots/atlas/documents/soul") return file("Soul text");
      if (path === "/api/bots/atlas/documents/agents") return file("Agents text");
      return {};
    });

    await render();
    await click(entry("mcp"));
    expect(page()?.getAttribute("data-bot-document")).toBe("mcp");
    await click(switchPage("skills"));
    expect(page()?.getAttribute("data-bot-document")).toBe("skills");
    expect(switchPage("skills").getAttribute("aria-current")).toBe("page");
    await click(switchPage("mcp"));
    expect(page()?.getAttribute("data-bot-document")).toBe("mcp");
    await click(backButton());
    expect(page()).toBeNull();

    await click(entry("soul"));
    expect(switcher("documents")).not.toBeNull();
    expect(editor()?.value).toBe("Soul text");
    await type("Unsaved soul edit");
    await click(switchPage("agents"));
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(page()?.getAttribute("data-bot-document")).toBe("soul");
    expect(editor()?.value).toBe("Unsaved soul edit");

    confirmMock.mockReturnValue(true);
    await click(switchPage("agents"));
    expect(confirmMock).toHaveBeenCalledTimes(2);
    expect(page()?.getAttribute("data-bot-document")).toBe("agents");
    expect(editor()?.value).toBe("Agents text");
  });
});
