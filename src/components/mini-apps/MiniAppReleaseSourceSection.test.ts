// @vitest-environment happy-dom
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const apiMock = vi.fn();

vi.mock("@/state/store", () => ({
  api: (...args: unknown[]) => apiMock(...args),
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
}));

import { MiniAppReleaseSourceSection, suggestNextReleaseVersion } from "./MiniAppReleaseSourceSection";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => { root?.unmount(); });
    root = null;
  }
  container?.remove();
  container = null;
  apiMock.mockReset();
});

function renderSection(props: Parameters<typeof MiniAppReleaseSourceSection>[0] = {}) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(createElement(MiniAppReleaseSourceSection, props));
  });
  return container;
}

describe("MiniAppReleaseSourceSection", () => {
  it("suggests next patch semver version", () => {
    expect(suggestNextReleaseVersion(null)).toBe("1.0.0");
    expect(suggestNextReleaseVersion("1.2.3")).toBe("1.2.4");
    expect(suggestNextReleaseVersion("bad")).toBe("1.0.0");
  });

  it("loads config on expand, tests local hub connection, saves mode, and publishes selected app", async () => {
    const onSourceSaved = vi.fn();
    const onPublished = vi.fn();
    const selectedApp = {
      id: "11111111-1111-4111-8111-111111111111",
      slug: "my-tracker",
      title: "My Tracker",
      description: "",
      status: "active" as const,
      revision: 1,
      templateVersion: 1,
      publisherBotIds: [],
      createdAt: 1,
      updatedAt: 1,
      release: {
        packageId: "local.my-tracker",
        appVersion: "1.0.0",
        sourceCommit: "a".repeat(40),
        tag: "mini-app/my-tracker/v1.0.0",
        requires: [],
        htmlSha256: "b".repeat(64),
        htmlBytes: 100,
        queriesSha256: "c".repeat(64),
        queriesBytes: 40,
      },
    };

    apiMock.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path === "/api/mini-apps/release-source" && (!init?.method || init.method === "GET")) {
        return { mode: "github", hubUrl: null, hasToken: false };
      }
      if (path === "/api/mini-apps/release-source/health" && init?.method === "POST") {
        return { ok: true, hubUrl: "http://127.0.0.1:8788", appCount: 2 };
      }
      if (path === "/api/mini-apps/release-source" && init?.method === "PUT") {
        return { mode: "local-hub", hubUrl: "http://127.0.0.1:8788", hasToken: true };
      }
      if (path === `/api/mini-apps/${selectedApp.id}/publish-release` && init?.method === "POST") {
        return {
          tagName: "mini-app/my-tracker/v1.0.1",
          manifest: { appVersion: "1.0.1" },
          app: { ...selectedApp, revision: 2 },
        };
      }
      throw new Error(`Unexpected API call: ${init?.method ?? "GET"} ${path}`);
    });

    const host = renderSection({ selectedApp, onSourceSaved, onPublished });
    expect(host.querySelector("[data-release-source-mode]")).toBeNull();

    // Expand section -> loads current config
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-mini-app-release-source-toggle]")!.click();
    });
    expect(apiMock).toHaveBeenCalledWith("/api/mini-apps/release-source", expect.any(Object));

    await vi.waitFor(() => {
      expect(host.querySelector('[data-release-source-mode="local-hub"]')).not.toBeNull();
    });

    // Switch to Local Docker Hub
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-release-source-mode="local-hub"]')!.click();
    });

    // Test connection
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-release-source-test]")!.click();
    });
    expect(host.querySelector("[data-release-source-health]")?.textContent).toContain("2");

    // Save config
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-release-source-save]")!.click();
    });
    expect(onSourceSaved).toHaveBeenCalledTimes(1);

    // Publish box appears after saving local-hub mode; default version is bumped to 1.0.1
    const versionInput = host.querySelector<HTMLInputElement>("[data-release-source-publish-version]")!;
    expect(versionInput.value).toBe("1.0.1");

    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-release-source-publish]")!.click();
    });
    expect(onPublished).toHaveBeenCalledTimes(1);
    expect(host.querySelector("[data-release-source-status]")?.textContent).toContain("mini-app/my-tracker/v1.0.1");
  });
});
