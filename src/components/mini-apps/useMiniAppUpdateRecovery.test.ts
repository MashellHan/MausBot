// @vitest-environment happy-dom
import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import type { MiniAppDocument, MiniAppState, MiniAppSummary } from "../../../shared/mini-apps";
import {
  MINI_APP_RUNTIME_READY_TIMEOUT_MS,
  readPendingUpdate,
  writePendingUpdate,
  type MiniAppUpdateCandidate,
  type PendingMiniAppUpdateRecovery,
} from "./mini-app-update";

const mockApi = vi.hoisted(() => vi.fn());

vi.mock("@/state/store", () => ({
  api: mockApi,
  ApiError: class ApiError extends Error {
    constructor(message: string, readonly status: number) {
      super(message);
    }
  },
}));

import { ApiError } from "@/state/store";
import { ROLLBACK_RETRY_MS, useMiniAppUpdateRecovery } from "./useMiniAppUpdateRecovery";

const STORAGE_KEY = "omb-mini-app:test-env";

function makeSummary(overrides: Partial<MiniAppSummary> = {}): MiniAppSummary {
  return {
    id: "app-1",
    slug: "test-app",
    title: "App One",
    description: "",
    status: "active",
    revision: 1,
    templateVersion: 1,
    publisherBotIds: [],
    capabilities: [],
    createdAt: 1,
    updatedAt: 1,
    release: {
      packageId: "pkg-1",
      appVersion: "1.0.0",
      sourceCommit: "aaaaaaa",
      tag: "v1.0.0",
      requires: [],
      htmlSha256: "h1",
      htmlBytes: 10,
      queriesSha256: "q1",
      queriesBytes: 10,
    },
    ...overrides,
  };
}

function makeDoc(app: MiniAppSummary, html = "<html>ok</html>"): MiniAppDocument {
  return { app, html, bindings: [], versions: [] };
}

function makeState(app: MiniAppSummary): MiniAppState {
  return {
    appId: app.id,
    revision: app.revision,
    templateVersion: app.templateVersion,
    status: app.status,
    data: [],
  };
}

interface HarnessProps {
  initialApp: MiniAppSummary;
  storageKey?: string | null;
  environmentResolved?: boolean;
  owner?: boolean | null;
  nativeGuard?: boolean;
  previousReleaseTemplate?: number;
}

type HookValue = ReturnType<typeof useMiniAppUpdateRecovery>;

let latest: HookValue;
let harnessErrors: string[];
let harnessRefreshes: number;
let harnessFrameEpochs: Record<string, number>;
let harnessLibraryOpen: boolean;
let harnessDocument: MiniAppDocument | null;
let harnessState: MiniAppState | null;
let harnessInventory: MiniAppSummary[];

function Harness({
  initialApp,
  storageKey = STORAGE_KEY,
  environmentResolved = true,
  owner = true,
  nativeGuard = true,
  previousReleaseTemplate,
}: HarnessProps) {
  const [inventory, setInventory] = useState<MiniAppSummary[]>([initialApp]);
  const [document, setDocument] = useState<MiniAppDocument | null>(() => makeDoc(initialApp));
  const [appState, setAppState] = useState<MiniAppState | null>(() => makeState(initialApp));
  const [, setStale] = useState(false);
  const [, setErrorState] = useState("");
  const [libraryOpen, setLibraryOpen] = useState(true);
  const [frameEpochByApp, setFrameEpochByApp] = useState<Record<string, number>>({});
  const [, setRefreshKeyState] = useState(0);

  const mountedRef = useRef(true);
  const ownerRef = useRef(owner);
  const storageKeyRef = useRef(storageKey);
  const environmentResolvedRef = useRef(environmentResolved);
  const selectedRef = useRef<string | null>(initialApp.id);
  const documentRef = useRef<MiniAppDocument | null>(document);
  const stateRef = useRef<MiniAppState | null>(appState);
  const focusAfterRef = useRef<string | null>(null);
  const mutationEpochRef = useRef(0);
  const updateCheckSeqRef = useRef(0);

  ownerRef.current = owner;
  storageKeyRef.current = storageKey;
  environmentResolvedRef.current = environmentResolved;
  documentRef.current = document;
  stateRef.current = appState;

  const selected = inventory.find((entry) => entry.id === initialApp.id) ?? null;

  latest = useMiniAppUpdateRecovery({
    owner,
    nativeGuard,
    environmentResolved,
    storageKey,
    selected,
    document,
    inventory,
    busyKind: null,
    previousReleaseTemplate,
    mountedRef,
    ownerRef,
    storageKeyRef,
    environmentResolvedRef,
    selectedRef,
    documentRef,
    stateRef,
    focusAfterRef,
    mutationEpochRef,
    updateCheckSeqRef,
    updateInventoryEntry: (nextApp) => {
      setInventory((current) => {
        const next = current.map((entry) => entry.id === nextApp.id ? nextApp : entry);
        harnessInventory = next;
        return next;
      });
    },
    setDocument: (next) => {
      setDocument((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        harnessDocument = value;
        return value;
      });
    },
    setAppState: (next) => {
      setAppState((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        harnessState = value;
        return value;
      });
    },
    setStale,
    setError: (next) => {
      setErrorState((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        if (value) harnessErrors.push(value);
        return value;
      });
    },
    setLibraryOpen: (next) => {
      setLibraryOpen((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        harnessLibraryOpen = value;
        return value;
      });
    },
    setFrameEpochByApp: (next) => {
      setFrameEpochByApp((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        harnessFrameEpochs = value;
        return value;
      });
    },
    setRefreshKey: (next) => {
      setRefreshKeyState((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        harnessRefreshes = value;
        return value;
      });
    },
  });

  harnessLibraryOpen = libraryOpen;
  harnessFrameEpochs = frameEpochByApp;
  harnessDocument = document;
  harnessState = appState;
  harnessInventory = inventory;

  return null;
}

let host: HTMLDivElement;
let root: Root;
let stored: Map<string, string>;

async function mount(props: HarnessProps) {
  await act(async () => {
    root.render(createElement(Harness, props));
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stored = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
    clear: () => void stored.clear(),
  });
  setLocale("en");
  mockApi.mockReset();
  harnessErrors = [];
  harnessRefreshes = 0;
  harnessFrameEpochs = {};
  harnessLibraryOpen = true;
  harnessDocument = null;
  harnessState = null;
  harnessInventory = [];

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  host?.remove();
  stored?.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("useMiniAppUpdateRecovery", () => {
  it("applies an update, clears recovery on matching runtime-ready, and closes library popover", async () => {
    const initialApp = makeSummary();
    const candidate: MiniAppUpdateCandidate = { appVersion: "1.1.0", sourceCommit: "bbbbbbb" };
    let capturedRequestKey = "";

    mockApi.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/mini-apps/app-1/update") {
        const body = JSON.parse(String(init?.body)) as { requestKey: string };
        capturedRequestKey = body.requestKey;
        return {
          app: makeSummary({
            revision: 2,
            templateVersion: 2,
            release: {
              ...initialApp.release!,
              appVersion: candidate.appVersion,
              sourceCommit: candidate.sourceCommit,
              updateRequestKey: capturedRequestKey,
              previousTemplateVersion: 1,
            },
          }),
        };
      }
      const updated = makeSummary({
        revision: 2,
        templateVersion: 2,
        release: {
          ...initialApp.release!,
          appVersion: candidate.appVersion,
          sourceCommit: candidate.sourceCommit,
          updateRequestKey: capturedRequestKey,
          previousTemplateVersion: 1,
        },
      });
      if (url === "/api/mini-apps/app-1/state") return makeState(updated);
      if (url === "/api/mini-apps/app-1") return makeDoc(updated, "<html>v2</html>");
      throw new Error(`Unexpected call: ${url}`);
    });

    await mount({ initialApp });
    await act(async () => {
      await latest.performUpdate(initialApp, candidate, "library");
    });

    expect(harnessLibraryOpen).toBe(false);
    expect(harnessDocument?.app.revision).toBe(2);
    expect(harnessState?.revision).toBe(2);
    expect(harnessFrameEpochs["app-1"]).toBe(1);
    expect(latest.updateByApp["app-1"]).toEqual({ installedVersion: "1.1.0", status: "current", available: null });
    expect(readPendingUpdate(STORAGE_KEY, "app-1")).toMatchObject({
      phase: "applied",
      candidateRevision: 2,
      candidateTemplateVersion: 2,
      previousTemplateVersion: 1,
    });

    await act(async () => {
      latest.handleRuntimeReady({ appId: "app-1", revision: 2, templateVersion: 2 });
      vi.advanceTimersByTime(MINI_APP_RUNTIME_READY_TIMEOUT_MS + 1_000);
    });

    expect(readPendingUpdate(STORAGE_KEY, "app-1")).toBeNull();
    expect(mockApi.mock.calls.some(([url]) => String(url).includes("/rollback"))).toBe(false);
  });

  it("auto-rolls back after runtime-ready timeout and retries on transient rollback errors", async () => {
    const initialApp = makeSummary();
    const candidate: MiniAppUpdateCandidate = { appVersion: "1.1.0", sourceCommit: "bbbbbbb" };
    let rollbackAttempts = 0;

    mockApi.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/mini-apps/app-1/update") {
        const body = JSON.parse(String(init?.body)) as { requestKey: string };
        return {
          app: makeSummary({
            revision: 2,
            templateVersion: 2,
            release: {
              ...initialApp.release!,
              appVersion: candidate.appVersion,
              sourceCommit: candidate.sourceCommit,
              updateRequestKey: body.requestKey,
              previousTemplateVersion: 1,
            },
          }),
        };
      }
      if (url === "/api/mini-apps/app-1/rollback") {
        rollbackAttempts += 1;
        if (rollbackAttempts === 1) throw new Error("transient network error");
        return { app: makeSummary({ revision: 3, templateVersion: 1 }) };
      }
      if (url === "/api/mini-apps/app-1/state") {
        return makeState(makeSummary({ revision: rollbackAttempts >= 2 ? 3 : 2, templateVersion: rollbackAttempts >= 2 ? 1 : 2 }));
      }
      if (url === "/api/mini-apps/app-1") {
        return makeDoc(makeSummary({ revision: rollbackAttempts >= 2 ? 3 : 2, templateVersion: rollbackAttempts >= 2 ? 1 : 2 }));
      }
      throw new Error(`Unexpected call: ${url}`);
    });

    await mount({ initialApp });
    await act(async () => {
      await latest.performUpdate(initialApp, candidate, "toast");
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MINI_APP_RUNTIME_READY_TIMEOUT_MS);
    });
    expect(rollbackAttempts).toBe(1);
    expect(latest.rollbackNotice).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(ROLLBACK_RETRY_MS);
    });
    expect(rollbackAttempts).toBe(2);
    expect(latest.rollbackNotice).toEqual({
      appId: "app-1",
      message: t("computer.miniApps.update.rolledBack"),
    });
    expect(readPendingUpdate(STORAGE_KEY, "app-1")).toBeNull();
    expect(harnessInventory[0]?.revision).toBe(3);
    expect(harnessRefreshes).toBeGreaterThan(0);
  });

  it("pauses scheduled recovery timers on 401 and supports manual restorePreviousRelease", async () => {
    const appliedApp = makeSummary({
      revision: 2,
      templateVersion: 2,
      release: { ...makeSummary().release!, previousTemplateVersion: 1 },
    });
    const pending: PendingMiniAppUpdateRecovery = {
      phase: "applied",
      appId: "app-1",
      previousTemplateVersion: 1,
      candidateRevision: 2,
      candidateTemplateVersion: 2,
      rollbackRequestKey: "rb-key-1",
      deadlineAt: Date.now() + 2_000,
    };
    writePendingUpdate(STORAGE_KEY, pending);

    mockApi.mockImplementation(async (url: string) => {
      if (url === "/api/mini-apps/app-1/rollback") {
        return { app: makeSummary({ revision: 3, templateVersion: 1 }) };
      }
      if (url === "/api/mini-apps/app-1/state") return makeState(makeSummary({ revision: 3, templateVersion: 1 }));
      if (url === "/api/mini-apps/app-1") return makeDoc(makeSummary({ revision: 3, templateVersion: 1 }));
      throw new Error(`Unexpected call: ${url}`);
    });

    await mount({ initialApp: appliedApp, previousReleaseTemplate: 1 });
    expect(latest.isStaleStateRead("app-1", makeState(makeSummary({ revision: 1, templateVersion: 1 })))).toBe(true);
    expect(latest.isStaleStateRead("app-1", makeState(appliedApp))).toBe(false);

    await act(async () => {
      latest.pauseRecovery();
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(mockApi).not.toHaveBeenCalled();

    await act(async () => {
      await latest.restorePreviousRelease();
    });
    expect(mockApi).toHaveBeenCalledWith(
      "/api/mini-apps/app-1/rollback",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ requestKey: "rb-key-1", expectedRevision: 2, templateVersion: 1 }),
      }),
    );
    expect(latest.rollbackNotice).toEqual({
      appId: "app-1",
      message: t("computer.miniApps.update.restored"),
    });
  });

  it("clears pending intent and triggers refresh on 409 conflict, and rejects missing storageKey", async () => {
    const initialApp = makeSummary();
    const candidate: MiniAppUpdateCandidate = { appVersion: "1.1.0", sourceCommit: "bbbbbbb" };

    await mount({ initialApp, storageKey: null });
    await act(async () => {
      await latest.performUpdate(initialApp, candidate, "toast");
    });
    expect(latest.updateError).toBe(t("computer.miniApps.update.recoveryUnavailable"));
    expect(mockApi).not.toHaveBeenCalled();

    mockApi.mockRejectedValueOnce(new ApiError("revision conflict", 409));
    await mount({ initialApp, storageKey: STORAGE_KEY });
    await act(async () => {
      await latest.performUpdate(initialApp, candidate, "toast");
    });
    expect(latest.updateError).toBe("revision conflict");
    expect(readPendingUpdate(STORAGE_KEY, "app-1")).toBeNull();
    expect(harnessRefreshes).toBeGreaterThan(0);
  });

  it("shows update toast only when available and not dismissed, and clears on non-available status", async () => {
    const initialApp = makeSummary();
    await mount({ initialApp });

    await act(async () => {
      latest.setUpdateByApp({
        "app-1": {
          installedVersion: "1.0.0",
          status: "available",
          available: { appVersion: "1.2.0", sourceCommit: "ccccccc" },
        },
      });
    });
    expect(latest.toast).toEqual({ appId: "app-1", appVersion: "1.2.0", sourceCommit: "ccccccc" });

    await act(async () => {
      latest.setUpdateByApp({
        "app-1": { installedVersion: "1.2.0", status: "current", available: null },
      });
    });
    expect(latest.toast).toBeNull();
  });
});
