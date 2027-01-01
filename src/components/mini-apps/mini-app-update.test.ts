import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MiniAppSummary } from "../../../shared/mini-apps";
import {
  MINI_APP_RUNTIME_READY_TIMEOUT_MS,
  PENDING_UPDATE_INTENT_TTL_MS,
  clearPendingUpdateRecovery,
  clearSessionDismissedUpdateVersions,
  hasDismissedUpdateVersion,
  isPendingUpdateApplied,
  matchesAppliedUpdateIntent,
  parseMiniAppUpdateInfo,
  pendingUpdateRecoveryStorageKey,
  readAppPackageId,
  readAppReleaseMeta,
  readDismissedUpdateVersions,
  readPendingUpdate,
  readPendingUpdateRecovery,
  reconcilePendingUpdateWithSummary,
  rememberDismissedUpdateVersion,
  shortCommit,
  updateDismissedStorageKey,
  updateProfileKey,
  writePendingUpdate,
  writePendingUpdateRecovery,
  type PendingMiniAppUpdateIntent,
  type PendingMiniAppUpdateRecovery,
} from "./mini-app-update";

function makeSummary(overrides: Partial<Omit<MiniAppSummary, "release">> & { release?: unknown } = {}): MiniAppSummary {
  return {
    id: "app-1",
    slug: "tracker",
    title: "Tracker",
    description: "",
    status: "active",
    revision: 4,
    templateVersion: 2,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  } as unknown as MiniAppSummary;
}

function makeIntent(overrides: Partial<PendingMiniAppUpdateIntent> = {}): PendingMiniAppUpdateIntent {
  return {
    phase: "intent",
    appId: "app-1",
    expectedRevision: 4,
    previousTemplateVersion: 2,
    packageId: "pkg-tracker",
    appVersion: "2.0.0",
    sourceCommit: "abcdef1234567",
    requestKey: "req-1",
    rollbackRequestKey: "rb-1",
    createdAt: 1_000_000,
    ...overrides,
  };
}

function makeRecovery(overrides: Partial<PendingMiniAppUpdateRecovery> = {}): PendingMiniAppUpdateRecovery {
  return {
    phase: "applied",
    appId: "app-1",
    previousTemplateVersion: 2,
    candidateRevision: 5,
    candidateTemplateVersion: 3,
    rollbackRequestKey: "rb-1",
    deadlineAt: 1_010_000,
    ...overrides,
  };
}

describe("mini-app-update storage fallbacks", () => {
  const storage = new Map<string, string>();

  beforeEach(() => {
    storage.clear();
    clearSessionDismissedUpdateVersions();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    });
  });

  afterEach(() => {
    clearSessionDismissedUpdateVersions();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("warns without throwing and keeps session dismissal when storage writes fail", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    vi.spyOn(localStorage, "removeItem").mockImplementation(() => {
      throw new Error("remove blocked");
    });

    expect(() => rememberDismissedUpdateVersion("profile-1", "app-1", "1.2.0")).not.toThrow();
    expect(hasDismissedUpdateVersion("profile-1", "app-1", "1.2.0")).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith("[mini-app-update] Failed to persist dismissed update version.", expect.any(Error));

    expect(() => clearPendingUpdateRecovery("profile-1", "app-1")).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith("[mini-app-update] Failed to clear pending update recovery.", expect.any(Error));
  });

  it("parses valid MiniAppUpdateInfo payloads across all statuses and rejects malformed candidates", () => {
    expect(parseMiniAppUpdateInfo(null)).toBeNull();
    expect(parseMiniAppUpdateInfo({ status: "bogus" })).toBeNull();
    expect(parseMiniAppUpdateInfo({ status: "current", installedVersion: "   " })).toBeNull();
    expect(parseMiniAppUpdateInfo({ status: "available", available: null })).toBeNull();
    expect(parseMiniAppUpdateInfo({ status: "available", available: { appVersion: "1.0.0", sourceCommit: "  " } })).toBeNull();
    expect(parseMiniAppUpdateInfo({
      status: "current",
      installedVersion: "1.0.0",
      available: { appVersion: "1.1.0", sourceCommit: "abc1234" },
    })).toBeNull();

    expect(parseMiniAppUpdateInfo({
      status: "available",
      installedVersion: " 1.0.0 ",
      available: { appVersion: " 1.1.0 ", sourceCommit: " abc1234567 " },
    })).toEqual({
      installedVersion: "1.0.0",
      status: "available",
      available: { appVersion: "1.1.0", sourceCommit: "abc1234567" },
    });

    expect(parseMiniAppUpdateInfo({ status: "incompatible", installedVersion: null })).toEqual({
      installedVersion: null,
      status: "incompatible",
      available: null,
    });
    expect(parseMiniAppUpdateInfo({
      status: "incompatible",
      available: { appVersion: "2.0.0", sourceCommit: "deadbeef" },
    })).toEqual({
      installedVersion: null,
      status: "incompatible",
      available: { appVersion: "2.0.0", sourceCommit: "deadbeef" },
    });
    expect(parseMiniAppUpdateInfo({ status: "incompatible", available: { appVersion: "2.0.0" } })).toBeNull();
    expect(parseMiniAppUpdateInfo({ status: "custom" })).toEqual({
      installedVersion: null,
      status: "custom",
      available: null,
    });
  });

  it("reads legacy scalar dismissal values, deduplicates, caps history at 20, and defaults null storageKey", () => {
    expect(updateProfileKey(null)).toBe("default");
    expect(updateDismissedStorageKey(null, "app-1")).toBe("omb-mini-app-update-dismissed:default:app-1");

    storage.set(updateDismissedStorageKey(null, "app-1"), "0.9.0");
    expect(readDismissedUpdateVersions(null, "app-1")).toEqual(["0.9.0"]);

    storage.set(updateDismissedStorageKey(null, "app-1"), JSON.stringify(["0.9.0", "", 42, "1.0.0"]));
    expect(readDismissedUpdateVersions(null, "app-1")).toEqual(["0.9.0", "1.0.0"]);

    storage.set(updateDismissedStorageKey(null, "app-1"), "[invalid");
    expect(readDismissedUpdateVersions(null, "app-1")).toEqual([]);

    for (let i = 1; i <= 25; i++) {
      rememberDismissedUpdateVersion("p1", "app-1", `1.0.${i}`);
    }
    rememberDismissedUpdateVersion("p1", "app-1", "1.0.25");
    const kept = readDismissedUpdateVersions("p1", "app-1");
    expect(kept).toHaveLength(20);
    expect(kept[0]).toBe("1.0.6");
    expect(kept[19]).toBe("1.0.25");
  });

  it("round-trips intent and applied pending updates while rejecting corrupt or mismatched records", () => {
    const intent = makeIntent();
    expect(writePendingUpdate("p1", intent)).toBe(true);
    expect(readPendingUpdate("p1", "app-1")).toEqual(intent);
    expect(readPendingUpdateRecovery("p1", "app-1")).toBeNull();
    expect(isPendingUpdateApplied(intent)).toBe(false);

    const recovery = makeRecovery({ phase: undefined });
    writePendingUpdateRecovery("p1", recovery);
    const loaded = readPendingUpdateRecovery("p1", "app-1");
    expect(loaded).toEqual({ ...recovery, phase: "applied" });
    expect(isPendingUpdateApplied(loaded)).toBe(true);

    const key = pendingUpdateRecoveryStorageKey("p1", "app-1");
    // Mismatched appId, negative expectedRevision, blank packageId, invalid phase, non-positive deadlineAt
    for (const bad of [
      JSON.stringify({ ...intent, appId: "other-app" }),
      JSON.stringify({ ...intent, expectedRevision: -1 }),
      JSON.stringify({ ...intent, packageId: "   " }),
      JSON.stringify({ ...intent, createdAt: 0 }),
      JSON.stringify({ ...recovery, phase: "weird" }),
      JSON.stringify({ ...recovery, deadlineAt: 0 }),
      "{not-json",
    ]) {
      storage.set(key, bad);
      expect(readPendingUpdate("p1", "app-1")).toBeNull();
    }

    // Fallback when removeItem is absent clears via empty string
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
    });
    clearPendingUpdateRecovery("p1", "app-1");
    expect(storage.get(key)).toBe("");
    expect(readPendingUpdate("p1", "app-1")).toBeNull();
  });

  it("reconciles intent and applied pending updates across older reads, TTL expiry, promotion, and divergence", () => {
    const intent = makeIntent();
    const now = intent.createdAt + 5_000;

    expect(reconcilePendingUpdateWithSummary(intent, undefined, now)).toEqual({ action: "clear" });
    expect(reconcilePendingUpdateWithSummary(intent, makeSummary({ revision: 3 }), now)).toEqual({
      action: "keep",
      record: intent,
      olderRead: true,
    });
    expect(reconcilePendingUpdateWithSummary(intent, makeSummary({ revision: 4, templateVersion: 2 }), now)).toEqual({
      action: "keep",
      record: intent,
      olderRead: false,
    });

    const expiredNow = intent.createdAt + PENDING_UPDATE_INTENT_TTL_MS + 1;
    expect(reconcilePendingUpdateWithSummary(intent, makeSummary(), expiredNow, false)).toEqual({ action: "clear" });
    expect(reconcilePendingUpdateWithSummary(intent, makeSummary(), expiredNow, true)).toEqual({
      action: "keep",
      record: intent,
      olderRead: false,
    });

    const appliedEntry = makeSummary({
      revision: 5,
      templateVersion: 3,
      release: {
        packageId: "pkg-tracker",
        appVersion: "2.0.0",
        sourceCommit: "abcdef1234567",
        updateRequestKey: "req-1",
      },
    });
    expect(matchesAppliedUpdateIntent(appliedEntry, intent)).toBe(true);
    expect(matchesAppliedUpdateIntent(appliedEntry, makeIntent({ packageId: "other-pkg" }))).toBe(false);
    expect(matchesAppliedUpdateIntent(appliedEntry, makeIntent({ packageId: null }))).toBe(true);
    expect(matchesAppliedUpdateIntent(makeSummary({ ...appliedEntry, templateVersion: 2 }), intent)).toBe(false);

    const promoted = reconcilePendingUpdateWithSummary(intent, appliedEntry, now);
    expect(promoted).toEqual({
      action: "promote",
      record: {
        phase: "applied",
        appId: "app-1",
        previousTemplateVersion: 2,
        candidateRevision: 5,
        candidateTemplateVersion: 3,
        rollbackRequestKey: "rb-1",
        deadlineAt: now + MINI_APP_RUNTIME_READY_TIMEOUT_MS,
      },
    });

    const recovery = makeRecovery();
    expect(reconcilePendingUpdateWithSummary(recovery, undefined, now)).toEqual({ action: "clear" });
    expect(reconcilePendingUpdateWithSummary(recovery, makeSummary({ revision: 4 }), now)).toEqual({
      action: "keep",
      record: recovery,
      olderRead: true,
    });
    expect(reconcilePendingUpdateWithSummary(recovery, makeSummary({ revision: 5, templateVersion: 3 }), now)).toEqual({
      action: "keep",
      record: recovery,
      olderRead: false,
    });
    expect(reconcilePendingUpdateWithSummary(recovery, makeSummary({ revision: 6, templateVersion: 4 }), now)).toEqual({
      action: "clear",
    });
  });

  it("extracts packageId, shortCommit, and release metadata with explicit null-release guard", () => {
    expect(shortCommit("abcdef1234567890")).toBe("abcdef1");
    expect(readAppPackageId(makeSummary({ release: { packageId: " pkg-1 " } }))).toBe("pkg-1");
    expect(readAppPackageId(makeSummary({ release: null }))).toBeNull();

    expect(
      readAppReleaseMeta(makeSummary({ release: null }), {
        installedVersion: "9.9.9",
        status: "current",
        available: null,
      }),
    ).toEqual({ version: null, sourceCommit: null });

    expect(
      readAppReleaseMeta(makeSummary({ release: { appVersion: "  ", sourceCommit: " 123456789 " } }), {
        installedVersion: "1.4.0",
        status: "current",
        available: null,
      }),
    ).toEqual({ version: "1.4.0", sourceCommit: "123456789" });
  });
});
