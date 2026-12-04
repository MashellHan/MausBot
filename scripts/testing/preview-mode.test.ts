import { describe, expect, it } from "vitest";
import { parseFixtureMode, resolvePreviewMode } from "./preview-mode.ts";

describe("preview fixture mode parsing", () => {
  it("recognizes explicit raw, simple, and advanced fixture modes and ignores unknown values", () => {
    expect(parseFixtureMode("raw")).toBe("raw");
    expect(parseFixtureMode("simple")).toBe("simple");
    expect(parseFixtureMode("advanced")).toBe("advanced");
    expect(parseFixtureMode(null)).toBeNull();
    expect(parseFixtureMode("")).toBeNull();
    expect(parseFixtureMode("invalid")).toBeNull();
  });

  it("maps ?mode=simple to simple instead of falling back to raw", () => {
    expect(resolvePreviewMode("simple", "advanced")).toBe("simple");
    expect(resolvePreviewMode("simple", "simple")).toBe("simple");
    expect(resolvePreviewMode("advanced", "simple")).toBe("advanced");
    expect(resolvePreviewMode("raw", "advanced")).toBe("raw");
    expect(resolvePreviewMode(null, "advanced")).toBe("advanced");
    expect(resolvePreviewMode(null, "simple")).toBe("simple");
  });
});
