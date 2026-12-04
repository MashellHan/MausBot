import type { InterfaceMode } from "../../src/lib/interface-mode";

export function parseFixtureMode(value: string | null): InterfaceMode | null {
  return value === "raw" || value === "simple" || value === "advanced" ? value : null;
}

export function resolvePreviewMode(value: string | null, fallback: InterfaceMode): InterfaceMode {
  return parseFixtureMode(value) ?? fallback;
}
