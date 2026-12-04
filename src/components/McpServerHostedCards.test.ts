// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HOSTED_MCP_APPS } from "@/lib/hosted-mcp-apps";
import { setLocale } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import type { McpServerListing } from "./mcp-draft";

const mocks = vi.hoisted(() => ({
  openExternalLink: vi.fn(async () => {}),
  openBotSettings: vi.fn(),
}));

vi.mock("@/lib/app-links", () => ({ openExternalLink: mocks.openExternalLink }));
vi.mock("./bot-panel/panel-link", () => ({ openBotSettings: mocks.openBotSettings }));

import {
  HostedMcpAppCard,
  McpSignInProgress,
  OwnMcpServerTile,
  mcpProbeFailureReason,
} from "./McpServerHostedCards";

const remoteServer: McpServerListing = {
  name: "docs",
  type: "http",
  url: "https://mcp.example.test/mcp",
  headerKeys: ["Authorization", "X-Org"],
  enabled: true,
  auth: "needs-sign-in",
};

const stdioServer: McpServerListing = {
  name: "notes",
  command: "npx",
  args: ["-y", "notes-mcp"],
  envKeys: [],
  enabled: true,
};

const bot: Bot = {
  id: "scout",
  threadId: "t1",
  name: "Scout",
  title: "",
  description: "",
  color: "blue",
  notifications: false,
  unread: false,
  busy: false,
  messages: [],
  modelSelection: { instanceId: "claude", model: "test" },
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  mocks.openExternalLink.mockClear();
  mocks.openBotSettings.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  setLocale("en");
  flushSync(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("mcpProbeFailureReason", () => {
  it("names refused header keys without exposing secret values and falls back for non-key errors", () => {
    expect(mcpProbeFailureReason(remoteServer, { ok: false, reason: "keys", status: 401 })).toContain("HTTP 401");
    expect(mcpProbeFailureReason(remoteServer, { ok: false, reason: "keys", status: 401 })).toContain("Authorization");
    expect(mcpProbeFailureReason(remoteServer, { ok: false, reason: "keys", status: 401 })).toContain("X-Org");

    const keyless: McpServerListing = { ...remoteServer, headerKeys: [] };
    expect(mcpProbeFailureReason(keyless, { ok: false, reason: "keys" })).toContain("unauthorized");

    expect(mcpProbeFailureReason(stdioServer, { ok: false, reason: "unreachable", error: "socket closed" })).toBe("socket closed");
  });
});

describe("McpSignInProgress", () => {
  it("renders open-again link, paste-back callback form, and invokes completion handler", () => {
    const onCallbackUrlChange = vi.fn();
    const onCallbackError = vi.fn();
    const onCompleteSignIn = vi.fn();

    flushSync(() =>
      root.render(
        createElement(McpSignInProgress, {
          server: remoteServer,
          signingIn: remoteServer.name,
          signInFlow: {
            phase: "waiting",
            flowId: "flow-1",
            authorizationUrl: "https://auth.example.test/authorize",
            pasteBack: true,
          },
          callbackUrl: "http://127.0.0.1:9000/cb?code=123",
          callbackError: null,
          completingSignIn: false,
          onCallbackUrlChange,
          onCallbackError,
          onCompleteSignIn,
        }),
      ),
    );

    const openAgain = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Open sign-in page"));
    expect(openAgain).toBeTruthy();
    flushSync(() => openAgain!.click());
    expect(mocks.openExternalLink).toHaveBeenCalledWith("https://auth.example.test/authorize");

    const completeBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Complete sign-in"));
    expect(completeBtn).toBeTruthy();
    expect(completeBtn!.disabled).toBe(false);
    flushSync(() => completeBtn!.click());
    expect(onCompleteSignIn).toHaveBeenCalledTimes(1);
  });

  it("renders nothing when another server is signing in", () => {
    flushSync(() =>
      root.render(
        createElement(McpSignInProgress, {
          server: remoteServer,
          signingIn: "other-server",
          signInFlow: null,
          callbackUrl: "",
          callbackError: null,
          completingSignIn: false,
          onCallbackUrlChange: vi.fn(),
          onCallbackError: vi.fn(),
          onCompleteSignIn: vi.fn(),
        }),
      ),
    );
    expect(container.innerHTML).toBe("");
  });
});

describe("HostedMcpAppCard and OwnMcpServerTile", () => {
  it("renders a hosted app card, wires Connect, and opens bot MCP settings from access details", () => {
    const app = HOSTED_MCP_APPS[0]!;
    const dispatch = vi.fn();
    const onConnectHosted = vi.fn();

    flushSync(() =>
      root.render(
        createElement(HostedMcpAppCard, {
          app,
          servers: [],
          connections: null,
          probe: {},
          error: null,
          cardFailure: null,
          busy: null,
          signingIn: null,
          restricted: false,
          allowlistLength: 0,
          apiKeyValue: "",
          bots: [bot, { ...bot, id: "hidden-bot", name: "Hidden", hidden: true }],
          dispatch,
          onKeyChange: vi.fn(),
          onCancelSignIn: vi.fn(),
          onReload: vi.fn(),
          onSignOut: vi.fn(),
          onConnectHosted,
          renderSignIn: () => null,
        }),
      ),
    );

    const connectBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="Connect ${app.label}"]`);
    expect(connectBtn).toBeTruthy();
    flushSync(() => connectBtn!.click());
    expect(onConnectHosted).toHaveBeenCalledWith(app);

    const botBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Scout"));
    expect(botBtn).toBeTruthy();
    expect(container.textContent).not.toContain("Hidden");
    flushSync(() => botBtn!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "togglePlugins", open: false });
    expect(mocks.openBotSettings).toHaveBeenCalledWith(dispatch, "access", { botId: "scout", page: "mcp" });
  });

  it("renders an own MCP server tile for sign-in and manage actions", () => {
    const onSignIn = vi.fn();
    const onManage = vi.fn();

    flushSync(() =>
      root.render(
        createElement(OwnMcpServerTile, {
          server: remoteServer,
          probe: { docs: { ok: false, reason: "keys", status: 403 } },
          busy: null,
          signingIn: null,
          botName: (id) => id,
          onCancelSignIn: vi.fn(),
          onSignIn,
          onManage,
          renderSignIn: () => null,
        }),
      ),
    );

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("HTTP 403");
    const signInBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Sign in");
    expect(signInBtn).toBeTruthy();
    flushSync(() => signInBtn!.click());
    expect(onSignIn).toHaveBeenCalledWith(remoteServer);

    flushSync(() =>
      root.render(
        createElement(OwnMcpServerTile, {
          server: stdioServer,
          probe: {},
          busy: null,
          signingIn: null,
          botName: (id) => id,
          onCancelSignIn: vi.fn(),
          onSignIn,
          onManage,
          renderSignIn: () => null,
        }),
      ),
    );

    const manageBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Manage");
    expect(manageBtn).toBeTruthy();
    flushSync(() => manageBtn!.click());
    expect(onManage).toHaveBeenCalledTimes(1);
  });
});
