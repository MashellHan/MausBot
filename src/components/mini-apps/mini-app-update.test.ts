import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingUpdateRecovery,
  hasAnnouncedUpdateVersion,
  rememberAnnouncedUpdateVersion,
} from "./mini-app-update";

describe("mini-app-update storage fallbacks", () => {
  const storage = new Map<string, string>();

  beforeEach(() => {
    storage.clear();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("warns without throwing when remembering announced versions or clearing recovery fails", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    vi.spyOn(localStorage, "removeItem").mockImplementation(() => {
      throw new Error("remove blocked");
    });

    expect(() => rememberAnnouncedUpdateVersion("profile-1", "app-1", "1.2.0")).not.toThrow();
    expect(hasAnnouncedUpdateVersion("profile-1", "app-1", "1.2.0")).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith("[mini-app-update] Failed to persist announced update version.", expect.any(Error));

    expect(() => clearPendingUpdateRecovery("profile-1", "app-1")).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith("[mini-app-update] Failed to clear pending update recovery.", expect.any(Error));
  });
});
