import { describe, expect, it } from "vitest";
import type { InstanceInfo } from "@/state/store";
import { AGENT_TYPE_LABELS, agentTypeLabel, cleanModelOptionLabel, formatModelDisplay } from "./model-display";
import { modelName, variantSuffix } from "./simple-model-menu";

type Option = InstanceInfo["models"]["options"][number];

const engine = (
  instanceId: string,
  driverKind: string,
  displayName: string,
  options: Option[],
  extra: Partial<InstanceInfo> = {},
): InstanceInfo => ({
  instanceId,
  driverKind,
  displayName,
  access: "subscription",
  snapshot: { state: "available", version: "1.0.0", authenticated: true },
  models: { default: options[0]?.id ?? "", options },
  ...extra,
});

const THINKING_TIERS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
];

describe("formatModelDisplay — unified route, model, and reasoning tier", () => {
  it("formats Raven-routed models identically across antigravity, opencodeGo, codex, and pi", () => {
    const antigravity = engine("antigravity", "antigravityAgent", "Google Gemini", [
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        custom: true,
        variants: THINKING_TIERS,
        providerRoute: { id: "configured:raven", label: "Raven (Local)", provenance: "configured" },
      },
    ], { capabilities: { modelVariants: true } });

    const opencode = engine("opencode", "opencodeGo", "OpenCode", [
      {
        id: "raven/gemini-4-neon",
        label: "Raven · Gemini 4 Neon",
        custom: true,
        variants: THINKING_TIERS,
        providerRoute: { id: "configured:raven", label: "Raven (Local)", provenance: "configured" },
      },
    ], { capabilities: { modelVariants: true } });

    const pi = engine("pi", "piAgent", "pi", [
      {
        id: "raven/gemini-4-neon",
        label: "Gemini 4 Neon via Raven",
        custom: true,
        provider: "raven",
        variants: THINKING_TIERS,
        providerRoute: { id: "configured:raven", label: "raven", provenance: "configured" },
      },
    ], { capabilities: { modelVariants: true } });

    const codexLocal = engine("codex", "codex", "Codex", [
      {
        id: "raven::gpt-6.3-astra",
        label: "gpt-6.3-astra (Raven (Local))",
        custom: true,
        effortLevels: ["high", "xhigh", "max"],
        providerRoute: { id: "configured:raven", label: "Raven (Local)", provenance: "configured" },
      },
      {
        id: "raven::gpt-6.2-sol",
        label: "gpt-6.2-sol (Raven)",
        custom: true,
        effortLevels: ["high", "xhigh"],
      },
    ], { capabilities: { effortLevels: ["low", "medium", "high", "xhigh", "max"] } });

    expect(formatModelDisplay(antigravity, { model: "gemini-4-neon", variant: "high" })).toEqual({
      route: "Raven",
      model: "Gemini 4 Neon",
      base: "Raven · Gemini 4 Neon",
      tier: "High",
      text: "Raven · Gemini 4 Neon · High",
    });
    expect(formatModelDisplay(opencode, { model: "raven/gemini-4-neon", variant: "high" })).toEqual({
      route: "Raven",
      model: "Gemini 4 Neon",
      base: "Raven · Gemini 4 Neon",
      tier: "High",
      text: "Raven · Gemini 4 Neon · High",
    });
    expect(formatModelDisplay(pi, { model: "raven/gemini-4-neon", variant: "high" })).toEqual({
      route: "Raven",
      model: "Gemini 4 Neon",
      base: "Raven · Gemini 4 Neon",
      tier: "High",
      text: "Raven · Gemini 4 Neon · High",
    });

    expect(formatModelDisplay(codexLocal, { model: "raven::gpt-6.3-astra", effort: "max" })).toEqual({
      route: "Raven",
      model: "gpt-6.3-astra",
      base: "Raven · gpt-6.3-astra",
      tier: "Max",
      text: "Raven · gpt-6.3-astra · Max",
    });
    expect(formatModelDisplay(codexLocal, { model: "raven::gpt-6.2-sol", effort: "xhigh" })).toEqual({
      route: "Raven",
      model: "gpt-6.2-sol",
      base: "Raven · gpt-6.2-sol",
      tier: "X-High",
      text: "Raven · gpt-6.2-sol · X-High",
    });
  });

  it("strips driver route wrappers for option lists without mangling non-route parentheses", () => {
    expect(cleanModelOptionLabel({
      id: "raven/gemini-4-neon",
      label: "Raven · Gemini 4 Neon",
      providerRoute: { id: "configured:raven", label: "Raven (Local)", provenance: "configured" },
    })).toBe("Gemini 4 Neon");
    expect(cleanModelOptionLabel({
      id: "raven::gpt-6.3-astra",
      label: "gpt-6.3-astra (Raven (Local))",
      providerRoute: { id: "configured:raven", label: "Raven (Local)", provenance: "configured" },
    })).toBe("gpt-6.3-astra");
    expect(cleanModelOptionLabel({
      id: "raven/gemini-4-neon",
      label: "Gemini 4 Neon via Raven",
    })).toBe("Gemini 4 Neon");
    expect(cleanModelOptionLabel({
      id: "claude-opus-5-5[1m]",
      label: "Claude Opus 5.5 (1M)",
    })).toBe("Claude Opus 5.5 (1M)");
    expect(cleanModelOptionLabel({
      id: "ollama::qwen3",
      label: "qwen3 (Ollama)",
    })).toBe("qwen3 (Ollama)");
  });

  it("shows explicit and default variant tiers across every engine that declares variants", () => {
    const antigravity = engine("antigravity", "antigravityAgent", "Google Gemini", [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", variants: THINKING_TIERS },
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", variants: THINKING_TIERS },
    ], { capabilities: { modelVariants: true } });

    const opencode = engine("opencode", "opencodeGo", "OpenCode", [
      {
        id: "raven/gemini-4-neon",
        label: "Raven · Gemini 4 Neon",
        variants: THINKING_TIERS,
        providerRoute: { id: "configured:raven", label: "Raven", provenance: "configured" },
      },
      {
        id: "github-copilot/gpt-5.3-codex",
        label: "Github Copilot · GPT-5.3 Codex",
        variants: [{ id: "low", label: "Low" }, { id: "high", label: "High" }, { id: "default", label: "Default" }],
      },
    ], { capabilities: { modelVariants: true } });

    const copilot = engine("copilot", "copilotAgent", "GitHub Copilot", [
      { id: "gpt-5.6-luna", label: "GPT-5.6 Luna", variants: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }] },
    ], { capabilities: { modelVariants: true } });

    expect(formatModelDisplay(antigravity, { model: "gemini-4-neon" }).text).toBe("Gemini 4 Neon · Medium");
    expect(formatModelDisplay(antigravity, { model: "gemini-3.8-flash" }).text).toBe("Gemini 3.8 Flash · Medium");
    expect(formatModelDisplay(antigravity, { model: "gemini-4-neon", variant: "high" }).text).toBe("Gemini 4 Neon · High");
    expect(formatModelDisplay(opencode, { model: "raven/gemini-4-neon" }).text).toBe("Raven · Gemini 4 Neon · Medium");
    expect(formatModelDisplay(opencode, { model: "raven/gemini-4-neon", variant: "high" }).text).toBe("Raven · Gemini 4 Neon · High");
    expect(formatModelDisplay(opencode, { model: "github-copilot/gpt-5.3-codex" }).text).toBe("Github Copilot · GPT-5.3 Codex · OpenCode default");
    expect(formatModelDisplay(copilot, { model: "gpt-5.6-luna" }).text).toBe("GPT-5.6 Luna · Medium");
    expect(formatModelDisplay(copilot, { model: "gpt-5.6-luna", variant: "high" }).text).toBe("GPT-5.6 Luna · High");
    expect(variantSuffix(opencode, "raven/gemini-4-neon", "medium")).toBe(" · Medium");
    expect(variantSuffix(copilot, "gpt-5.6-luna")).toBe(" · Medium");
    expect(modelName(opencode, "raven/gemini-4-neon")).toBe("Raven · Gemini 4 Neon · Medium");
  });

  it("handles standard non-routed models, effort levels, and missing instances cleanly", () => {
    const claude = engine("claude", "claudeAgent", "Claude", [
      { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
    ], { capabilities: { effortLevels: ["low", "medium", "high", "xhigh", "max"] } });
    const cursor = engine("cursor", "cursorAgent", "Cursor", [
      { id: "auto", label: "Auto" },
    ]);

    expect(formatModelDisplay(claude, { model: "claude-opus-5-5" }).text).toBe("Claude Opus 5.5");
    expect(formatModelDisplay(claude, { model: "claude-opus-5-5", effort: "xhigh" }).text).toBe("Claude Opus 5.5 · X-High");
    expect(formatModelDisplay(claude, { model: "claude-opus-5-5", effort: "none" }).text).toBe("Claude Opus 5.5 · None (unavailable)");
    expect(formatModelDisplay(claude, { model: "claude-opus-5-5" }, { includeDefaultEffort: true }).text).toBe("Claude Opus 5.5 · Provider default");
    expect(formatModelDisplay(cursor, { model: "auto" }).text).toBe("Cursor Auto");
    expect(formatModelDisplay(undefined, { model: "missing-model" }).text).toBe("missing-model");
    const partial = { instanceId: "codex", driverKind: "codex", displayName: "Codex" } as InstanceInfo;
    expect(formatModelDisplay(partial, { model: "thread-model" })).toEqual({
      model: "thread-model",
      base: "thread-model",
      text: "thread-model",
    });
    const withoutOptions = { ...partial, models: {} } as InstanceInfo;
    expect(formatModelDisplay(withoutOptions, { model: "thread-model" })).toEqual({
      model: "thread-model",
      base: "thread-model",
      text: "thread-model",
    });
  });

  it("does not leak generic local route labels like Antigravity (Local) as a custom route prefix", () => {
    const localAgy = engine("antigravity", "antigravityAgent", "Antigravity", [
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        custom: true,
        variants: THINKING_TIERS,
        providerRoute: { id: "local:antigravity", label: "Antigravity (Local)", provenance: "local" },
      },
    ], { capabilities: { modelVariants: true } });

    expect(formatModelDisplay(localAgy, { model: "gemini-4-neon" })).toEqual({
      model: "Gemini 4 Neon",
      base: "Gemini 4 Neon",
      tier: "Medium",
      text: "Gemini 4 Neon · Medium",
    });
  });

  it("prefixes Agent Type when includeAgentType is true and deduplicates redundant prefixes case-insensitively", () => {
    const ravenRoute = { id: "configured:raven", label: "Raven (Local)", provenance: "configured" as const };
    const antigravity = engine("antigravity", "antigravityAgent", "Google Gemini", [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", custom: true, variants: THINKING_TIERS, providerRoute: ravenRoute },
    ], { capabilities: { modelVariants: true } });
    const opencode = engine("opencode", "opencodeGo", "OpenCode", [
      { id: "raven/gemini-4-neon", label: "Raven · Gemini 4 Neon", custom: true, variants: THINKING_TIERS, providerRoute: ravenRoute },
    ], { capabilities: { modelVariants: true } });
    const codex = engine("codex", "codex", "Codex", [
      { id: "raven::gpt-6.2-sol", label: "GPT 6.2 Sol", custom: true, effortLevels: ["high", "xhigh"], providerRoute: ravenRoute },
    ], { capabilities: { effortLevels: ["high", "xhigh"] } });
    const claude = engine("claude", "claudeAgent", "Claude", [
      { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
      { id: "raven/claude-opus-5-5", label: "Claude Opus 5.5", custom: true, providerRoute: ravenRoute },
    ], { capabilities: { effortLevels: ["high", "xhigh"] } });
    const cursor = engine("cursor", "cursorAgent", "Cursor", [
      { id: "auto", label: "Auto" },
    ]);
    const copilotViaOpenCode = engine("copilot", "copilotAgent", "GitHub Copilot", [
      { id: "github-copilot/gpt-5", label: "GitHub Copilot · GPT-5", custom: true, providerRoute: { id: "configured:gh", label: "github copilot", provenance: "configured" } },
    ]);

    expect(formatModelDisplay(antigravity, { model: "gemini-4-neon" }, { includeAgentType: true })).toEqual({
      agentType: "Antigravity",
      route: "Raven",
      model: "Gemini 4 Neon",
      base: "Antigravity · Raven · Gemini 4 Neon",
      tier: "Medium",
      text: "Antigravity · Raven · Gemini 4 Neon · Medium",
    });
    expect(formatModelDisplay(opencode, { model: "raven/gemini-4-neon", variant: "high" }, { includeAgentType: true }).text)
      .toBe("OpenCode · Raven · Gemini 4 Neon · High");
    expect(formatModelDisplay(codex, { model: "raven::gpt-6.2-sol", effort: "xhigh" }, { includeAgentType: true }).text)
      .toBe("Codex · Raven · GPT 6.2 Sol · X-High");
    // Direct Claude/Cursor models already begin with the Agent Type name: never duplicate.
    expect(formatModelDisplay(claude, { model: "claude-opus-5-5" }, { includeAgentType: true }).text).toBe("Claude Opus 5.5");
    expect(formatModelDisplay(cursor, { model: "auto" }, { includeAgentType: true }).text).toBe("Cursor Auto");
    // Routed Claude model has route "Raven" before model, so Agent Type still clarifies the harness.
    expect(formatModelDisplay(claude, { model: "raven/claude-opus-5-5" }, { includeAgentType: true }).text)
      .toBe("Claude · Raven · Claude Opus 5.5");
    // Case-insensitive route match avoids repeating Agent Type.
    expect(formatModelDisplay(copilotViaOpenCode, { model: "github-copilot/gpt-5" }, { includeAgentType: true }).text)
      .toBe("GitHub Copilot · GPT-5");
    // Missing instance degrades safely without "Unknown" noise.
    expect(formatModelDisplay(undefined, { model: "missing-model" }, { includeAgentType: true })).toEqual({
      model: "missing-model",
      base: "missing-model",
      text: "missing-model",
    });
    // Newly added ACP / API driver kinds resolve cleanly via shared agentTypeLabel.
    expect(agentTypeLabel("ompAgent")).toBe("OMP");
    expect(agentTypeLabel("minimaxCodeAgent")).toBe("MiniMax Code");
    expect(agentTypeLabel("qoderAgent")).toBe("Qoder");
    expect(agentTypeLabel("mistralVibeAgent")).toBe("Mistral (Vibe)");
    expect(agentTypeLabel("devinAgent")).toBe("Devin");
    expect(agentTypeLabel("modelgo")).toBe("ModelGo (API)");
    expect(agentTypeLabel("unknownDriver")).toBeUndefined();
    expect(AGENT_TYPE_LABELS.antigravityAgent).toBe("Antigravity");
  });
});
