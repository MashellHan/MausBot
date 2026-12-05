// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, setLocale, t } from "@/lib/i18n";
import type { McpServerListing } from "./mcp-draft";

const mocked = vi.hoisted(() => ({
  advanced: false,
  copyState: "idle" as "idle" | "copied" | "failed",
  copyFn: vi.fn(),
}));

vi.mock("@/lib/interface-mode", () => ({
  useAdvancedMode: () => mocked.advanced,
}));

vi.mock("@/lib/copy-text", () => ({
  useCopyFeedback: () => ({ state: mocked.copyState, copy: mocked.copyFn }),
}));

import { McpServerEditor, type McpServerSubmission } from "./McpServerEditor";

function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("McpServerEditor", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await loadLocale("en");
    setLocale("en");
    mocked.advanced = false;
    mocked.copyState = "idle";
    mocked.copyFn.mockReset();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  async function render(
    props: Omit<Partial<Parameters<typeof McpServerEditor>[0]>, "onCancel" | "onSubmit"> & {
      onCancel?: ReturnType<typeof vi.fn<() => void>>;
      onSubmit?: ReturnType<typeof vi.fn<(items: McpServerSubmission[]) => void>>;
    } = {},
  ) {
    const onCancel = props.onCancel ?? vi.fn<() => void>();
    const onSubmit = props.onSubmit ?? vi.fn<(items: McpServerSubmission[]) => void>();
    await act(async () => {
      root.render(createElement(McpServerEditor, {
        taken: [],
        team: false,
        busy: false,
        onCancel,
        onSubmit,
        ...props,
      }));
    });
    return { onCancel, onSubmit };
  }

  function buttonByText(text: string): HTMLButtonElement {
    const buttons = [...host.querySelectorAll<HTMLButtonElement>("button")];
    const exact = buttons.find((btn) => btn.textContent?.trim() === text);
    if (exact) return exact;
    const partial = buttons.find((btn) => btn.textContent?.includes(text));
    if (!partial) throw new Error(`Button "${text}" not found`);
    return partial;
  }

  it("handles paste parsing (valid single URL, invalid paste error, multi-server JSON, and gap prompts) plus cancel/busy states", async () => {
    const { onCancel, onSubmit } = await render({ taken: ["taken-srv"] });
    const pasteBox = host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${t("mcp.paste.label")}"]`)!;
    const addBtn = buttonByText(t("mcp.add"));
    expect(addBtn.disabled).toBe(true);

    // Valid remote URL populates a single draft and shows foundOne status.
    await act(async () => { setValue(pasteBox, "https://mcp.linear.app/mcp"); });
    expect(host.querySelector('[role="status"]')?.textContent).toContain("mcp.linear.app");
    expect(addBtn.disabled).toBe(false);

    await act(async () => { addBtn.click(); });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const [firstBatch] = onSubmit.mock.calls[0]!;
    expect(firstBatch).toHaveLength(1);
    expect(firstBatch[0]!.body).toMatchObject({ type: "http", url: "https://mcp.linear.app/mcp", headers: {} });

    // Unrecognized paste surfaces alert and disables submit.
    await act(async () => { setValue(pasteBox, "not valid mcp config at all"); });
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(addBtn.disabled).toBe(true);

    // Multi-server JSON paste with a header placeholder gap renders gap input and submits both servers once filled.
    const multiJson = JSON.stringify({
      mcpServers: {
        alpha: { url: "https://alpha.example/mcp", headers: { Authorization: "Bearer YOUR_API_KEY" } },
        beta: { command: "npx", args: ["-y", "@example/beta"] },
      },
    });
    await act(async () => { setValue(pasteBox, multiJson); });
    expect(host.querySelector('[role="status"]')?.textContent).toContain("alpha, beta");
    // Details toggle is hidden when pasting >1 server.
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes(t("mcp.details")))).toBe(false);

    // Submitting with unfilled placeholder gap shows validation error.
    await act(async () => { addBtn.click(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("mcp.err.missingValue", { name: "Authorization" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);

    // Fill the missing Authorization value and submit both servers.
    const authInput = host.querySelector<HTMLInputElement>('input[aria-label="Authorization"]')!;
    await act(async () => { setValue(authInput, "sk-live-123"); });
    await act(async () => { addBtn.click(); });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    const [secondBatch] = onSubmit.mock.calls[1]!;
    expect(secondBatch.map((item) => item.name)).toEqual(["alpha", "beta"]);
    expect(secondBatch[0]!.body).toMatchObject({
      url: "https://alpha.example/mcp",
      headers: { Authorization: "Bearer sk-live-123" },
    });
    expect(secondBatch[1]!.body).toMatchObject({
      command: "npx",
      args: ["-y", "@example/beta"],
      env: {},
    });

    await act(async () => { buttonByText(t("mcp.cancel")).click(); });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("supports manual details form for remote (SSE + Team 'Only for me' ownKey + result budget validation) and stdio transport", async () => {
    const { onSubmit } = await render({ team: true });

    // Expanding details creates an empty draft and shows transport radiogroup.
    await act(async () => { buttonByText(t("mcp.details")).click(); });
    const nameInput = host.querySelector<HTMLInputElement>('input[placeholder="github"]')!;
    const urlInput = host.querySelector<HTMLInputElement>('input[placeholder="https://mcp.example.com/mcp"]')!;
    const typeSelect = host.querySelector<HTMLSelectElement>("select")!;
    const headerName = host.querySelector<HTMLInputElement>(`input[aria-label="${t("mcp.row.headerName")}"]`)!;
    const headerVal = host.querySelector<HTMLInputElement>(`input[aria-label="${t("mcp.row.value")}"]`)!;
    const budgetInput = host.querySelector<HTMLInputElement>('input[placeholder="8000"]')!;

    await act(async () => {
      setValue(nameInput, "MyAPI");
      setValue(urlInput, "https://api.example.com/sse");
      typeSelect.value = "sse";
      typeSelect.dispatchEvent(new Event("change", { bubbles: true }));
      setValue(headerName, "X-Api-Key");
    });
    const keyedVal = host.querySelector<HTMLInputElement>('input[aria-label="X-Api-Key"]') ?? headerVal;
    await act(async () => { setValue(keyedVal, "secret-token"); });

    // Team scope defaults to "Only for me" when a single key is present and can toggle to everyone.
    const teamScope = host.querySelector("[data-mcp-team-scope]")!;
    expect(teamScope.textContent).toContain(t("mcp.team.onlyMeOn"));
    const onlyMeBox = teamScope.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(onlyMeBox.checked).toBe(true);
    await act(async () => { onlyMeBox.click(); });
    expect(onlyMeBox.checked).toBe(false);
    expect(teamScope.textContent).toContain(t("mcp.team.everyone"));

    // Invalid result budget blocks submission with alert.
    await act(async () => { setValue(budgetInput, "99999999"); });
    await act(async () => { buttonByText(t("mcp.add")).click(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("mcp.err.resultBudget"));
    expect(onSubmit).not.toHaveBeenCalled();

    // Valid budget with "Only for me" unchecked submits normalized lowercase name, SSE type, forTeam, and resultBudget.
    await act(async () => { setValue(budgetInput, "12000"); });
    await act(async () => { buttonByText(t("mcp.add")).click(); });
    expect(onSubmit).toHaveBeenLastCalledWith([
      {
        name: "myapi",
        forTeam: true,
        body: {
          type: "sse",
          url: "https://api.example.com/sse",
          headers: { "X-Api-Key": "secret-token" },
          resultBudget: 12000,
        },
      },
    ]);

    // Re-checking "Only for me" submits ownKey instead of forTeam.
    await act(async () => { onlyMeBox.click(); });
    expect(onlyMeBox.checked).toBe(true);
    expect(teamScope.textContent).toContain(t("mcp.team.onlyMeOn"));
    await act(async () => { buttonByText(t("mcp.add")).click(); });
    expect(onSubmit).toHaveBeenLastCalledWith([
      {
        name: "myapi",
        ownKey: "secret-token",
        body: {
          type: "sse",
          url: "https://api.example.com/sse",
          headers: { "X-Api-Key": "secret-token" },
          resultBudget: 12000,
        },
      },
    ]);

    // Switch transport to stdio, verify validation error when command missing, then submit stdio config.
    const stdioRadio = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
      .find((btn) => btn.textContent?.includes(t("mcp.transport.stdio")))!;
    await act(async () => { stdioRadio.click(); });
    await act(async () => { buttonByText(t("mcp.add")).click(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("mcp.err.nameAndCommand"));

    const cmdInput = host.querySelector<HTMLInputElement>('input[placeholder="npx"]')!;
    const argsBox = host.querySelector<HTMLTextAreaElement>('textarea[placeholder*="server-github"]')!;
    await act(async () => {
      setValue(cmdInput, "uvx");
      setValue(argsBox, "mcp-server-git\n--repo\n/tmp/repo");
    });
    await act(async () => { buttonByText(t("mcp.add")).click(); });
    expect(onSubmit).toHaveBeenLastCalledWith([
      {
        name: "myapi",
        body: {
          command: "uvx",
          args: ["mcp-server-git", "--repo", "/tmp/repo"],
          env: {},
          resultBudget: 12000,
        },
      },
    ]);
  });

  it("edits an existing remote server with saved OAuth secret removal, advanced redirect copy/override, and fixKeys mode", async () => {
    mocked.advanced = true;
    const existingRemote: McpServerListing = {
      name: "figma",
      type: "http",
      url: "https://mcp.figma.com/mcp",
      headerKeys: ["Authorization"],
      enabled: true,
      oauth: {
        clientId: "cid-1",
        scopes: ["mcp:read"],
        clientSecretConfigured: true,
        redirectUri: "https://app.example/callback",
        redirectUriDefault: false,
      },
    };

    const { onSubmit } = await render({ server: existingRemote });
    const nameInput = host.querySelector<HTMLInputElement>('input[placeholder="github"]')!;
    expect(nameInput.disabled).toBe(true);
    expect(nameInput.value).toBe("figma");

    // Copy redirect URI button calls copy handler in advanced mode.
    await act(async () => { buttonByText(t("mcp.oauth.copy")).click(); });
    expect(mocked.copyFn).toHaveBeenCalledTimes(1);

    // Removing saved OAuth secret sets oauthForgetSecret so clientSecret is omitted on save.
    await act(async () => { buttonByText(t("mcp.oauth.removeSecret")).click(); });
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes(t("mcp.oauth.removeSecret")))).toBe(false);

    // Clear redirect URI to revert back to default loopback (empty string signal in payload).
    const redirectInput = host.querySelector<HTMLInputElement>('input[placeholder="https://app.example/callback"]')!;
    await act(async () => { setValue(redirectInput, ""); });

    await act(async () => { buttonByText(t("mcp.save")).click(); });
    expect(onSubmit).toHaveBeenCalledWith([
      {
        name: "figma",
        body: {
          type: "http",
          url: "https://mcp.figma.com/mcp",
          headers: { Authorization: true },
          oauth: {
            clientId: "cid-1",
            scopes: ["mcp:read"],
            redirectUri: "",
          },
        },
      },
    ]);

    // fixKeys mode starts collapsed on fresh mount showing only named header inputs and re-saves new secret value.
    const onFixSubmit = vi.fn();
    await act(async () => {
      root.render(createElement(McpServerEditor, {
        key: "fix-keys-fresh",
        server: existingRemote,
        fixKeys: true,
        taken: [],
        team: false,
        busy: false,
        onCancel: vi.fn(),
        onSubmit: onFixSubmit,
      }));
    });
    expect(host.textContent).toContain(t("mcp.fixKeys.title", { name: "figma" }));
    expect(host.querySelector('input[placeholder="github"]')).toBeNull();
    const fixHeaderInput = host.querySelector<HTMLInputElement>('input[aria-label="Authorization"]')!;
    await act(async () => { setValue(fixHeaderInput, "Bearer new-secret"); });
    await act(async () => { buttonByText(t("mcp.save")).click(); });
    expect(onFixSubmit).toHaveBeenCalledWith([
      {
        name: "figma",
        body: {
          type: "http",
          url: "https://mcp.figma.com/mcp",
          headers: { Authorization: "Bearer new-secret" },
          oauth: {
            clientId: "cid-1",
            clientSecret: true,
            scopes: ["mcp:read"],
            redirectUri: "https://app.example/callback",
          },
        },
      },
    ]);
  });

  it("edits an existing stdio server and disables Save when busy", async () => {
    const existingStdio: McpServerListing = {
      name: "local-fs",
      command: "node",
      args: ["server.js"],
      envKeys: ["FS_TOKEN"],
      enabled: true,
      resultBudget: 4000,
    };
    const { onSubmit } = await render({ server: existingStdio, busy: true });
    expect(buttonByText(t("mcp.save")).disabled).toBe(true);

    await render({ server: existingStdio, busy: false, onSubmit });
    await act(async () => { buttonByText(t("mcp.save")).click(); });
    expect(onSubmit).toHaveBeenCalledWith([
      {
        name: "local-fs",
        body: {
          command: "node",
          args: ["server.js"],
          env: { FS_TOKEN: true },
          resultBudget: 4000,
        },
      },
    ]);
  });
});
