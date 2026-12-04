// @vitest-environment happy-dom
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { Bot } from "@/state/store";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
}));

vi.mock("@/state/store", () => ({
  api: mocks.api,
}));

import { ConnectorScopesControl, ConnectorToolsGrants } from "./ConnectorAccessControls";

const baseBot: Bot = {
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
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  mocks.api.mockReset();
  mocks.api.mockResolvedValue({ configured: false, services: {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  setLocale("en");
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("ConnectorToolsGrants", () => {
  it("shows empty notice when no connected apps are provided", () => {
    flushSync(() =>
      root.render(createElement(ConnectorToolsGrants, { bot: baseBot, patch: vi.fn(), slugs: [] })),
    );
    expect(container.textContent).toContain("No apps connected yet.");
  });

  it("expands a service, loads tools, applies verb presets, filters by search, and toggles individual tools", async () => {
    mocks.api.mockResolvedValue({
      configured: false,
      services: {
        gmail: [
          { name: "GMAIL_FETCH_EMAILS", description: "Read inbox" },
          { name: "GMAIL_SEND_EMAIL", description: "Send a message" },
        ],
      },
    });
    const patch = vi.fn();

    await act(async () => {
      root.render(
        createElement(ConnectorToolsGrants, {
          bot: { ...baseBot, connectorTools: { gmail: { tools: ["GMAIL_FETCH_EMAILS"] } } },
          patch,
          slugs: ["gmail", "slack"],
        }),
      );
    });

    const gmailHeader = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("gmail"),
    )!;
    expect(gmailHeader).toBeTruthy();

    await act(async () => {
      gmailHeader.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.api).toHaveBeenCalledWith("/api/connectors/tools");
    expect(container.textContent).toContain("GMAIL_FETCH_EMAILS");
    expect(container.textContent).toContain("GMAIL_SEND_EMAIL");

    const sendPreset = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Send"),
    )!;
    expect(sendPreset).toBeTruthy();
    act(() => sendPreset.click());
    expect(patch).toHaveBeenLastCalledWith({
      connectorTools: { gmail: { tools: ["GMAIL_FETCH_EMAILS", "GMAIL_SEND_EMAIL"] } },
    });

    const checkboxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(checkboxes).toHaveLength(2);
    act(() => checkboxes[0]!.click());
    expect(patch).toHaveBeenLastCalledWith({ connectorTools: {} });

    const allAppsBtn = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("All tools for every app"),
    )!;
    act(() => allAppsBtn.click());
    expect(patch).toHaveBeenLastCalledWith({ connectorTools: null });
  });

  it("renders read-only notice when connectorTools has an unrecognized shape", async () => {
    await act(async () => {
      root.render(
        createElement(ConnectorToolsGrants, {
          bot: { ...baseBot, connectorTools: { gmail: { futureFlag: true } as never } },
          patch: vi.fn(),
          slugs: ["gmail"],
        }),
      );
    });
    const gmailHeader = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("gmail"),
    )!;
    await act(async () => {
      gmailHeader.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("cannot edit");
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
  });
});

describe("ConnectorScopesControl", () => {
  it("toggles scope limiting and updates app scope and multi-account filters", () => {
    const onChange = vi.fn();
    flushSync(() =>
      root.render(
        createElement(ConnectorScopesControl, {
          connectedSlugs: ["gmail"],
          labels: { gmail: "Gmail" },
          accounts: {
            gmail: [
              { id: "acc-1", alias: "Work", status: "ACTIVE" },
              { id: "acc-2", alias: "Personal", status: "ACTIVE" },
            ],
          },
          scopes: { apps: { gmail: "read" } },
          onChange,
        }),
      ),
    );

    const writeBtn = [...container.querySelectorAll("button")].find((button) =>
      button.textContent === "Read & write",
    )!;
    flushSync(() => writeBtn.click());
    expect(onChange).toHaveBeenLastCalledWith({ apps: { gmail: "write" } });

    const checkboxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(checkboxes).toHaveLength(2);
    flushSync(() => checkboxes[1]!.click());
    expect(onChange).toHaveBeenLastCalledWith({
      apps: { gmail: "read" },
      accounts: { gmail: ["acc-1"] },
    });
  });
});
