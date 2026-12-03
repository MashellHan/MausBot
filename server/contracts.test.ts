import { describe, expect, it } from "vitest";

import {
  clientInstall,
  isModelVariant,
  newEventId,
  newId,
  ProviderError,
  qualifiedModelLabel,
  titleCaseModelId,
  TurnAuthenticationRefusedError,
  TurnNotStartedError,
  TurnUsageLimitRefusedError,
  type EngineInstall,
} from "./contracts.ts";

describe("provider and turn error classes", () => {
  it("constructs ProviderError with code, message, name, and optional cause", () => {
    const cause = new Error("ENOENT");
    const err = new ProviderError("missing_cli", "CLI not found", { cause });

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.name).toBe("ProviderError");
    expect(err.code).toBe("missing_cli");
    expect(err.message).toBe("CLI not found");
    expect(err.cause).toBe(cause);

    const noCause = new ProviderError("upstream_outage", "503 Service Unavailable");
    expect(noCause.code).toBe("upstream_outage");
    expect(noCause.cause).toBeUndefined();
  });

  it("constructs TurnNotStartedError with turnId and message", () => {
    const err = new TurnNotStartedError("turn-1", "process exited early");

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(TurnNotStartedError);
    expect(err.name).toBe("TurnNotStartedError");
    expect(err.turnId).toBe("turn-1");
    expect(err.message).toBe("process exited early");
  });

  it("preserves TurnAuthenticationRefusedError inheritance and known flag", () => {
    const fresh = new TurnAuthenticationRefusedError("turn-2", "Sign in required");
    expect(fresh).toBeInstanceOf(Error);
    expect(fresh).toBeInstanceOf(TurnNotStartedError);
    expect(fresh).toBeInstanceOf(TurnAuthenticationRefusedError);
    expect(fresh.name).toBe("TurnAuthenticationRefusedError");
    expect(fresh.turnId).toBe("turn-2");
    expect(fresh.message).toBe("Sign in required");
    expect(fresh.known).toBe(false);

    const known = new TurnAuthenticationRefusedError("turn-3", "Already signed out", true);
    expect(known.known).toBe(true);
    expect(known.turnId).toBe("turn-3");
  });

  it("sets TurnUsageLimitRefusedError defaults, scope, resetsAt, and known flag", () => {
    const defaults = new TurnUsageLimitRefusedError("turn-4", "Rate limit reached");
    expect(defaults).toBeInstanceOf(Error);
    expect(defaults).toBeInstanceOf(TurnNotStartedError);
    expect(defaults).toBeInstanceOf(TurnUsageLimitRefusedError);
    expect(defaults.name).toBe("TurnUsageLimitRefusedError");
    expect(defaults.turnId).toBe("turn-4");
    expect(defaults.message).toBe("Rate limit reached");
    expect(defaults.resetsAt).toBeUndefined();
    expect(defaults.scope).toBe("engine");
    expect(defaults.known).toBe(false);

    const modelScoped = new TurnUsageLimitRefusedError("turn-5", "Model window full", 1_700_000_000_000, "model", true);
    expect(modelScoped.resetsAt).toBe(1_700_000_000_000);
    expect(modelScoped.scope).toBe("model");
    expect(modelScoped.known).toBe(true);

    const creditScoped = new TurnUsageLimitRefusedError("turn-6", "Out of credits", 0, "credits", false);
    expect(creditScoped.resetsAt).toBe(0);
    expect(creditScoped.scope).toBe("credits");
    expect(creditScoped.known).toBe(false);
  });
});

describe("isModelVariant", () => {
  it("accepts non-empty trimmed strings up to 256 chars without control characters", () => {
    expect(isModelVariant("thinking")).toBe(true);
    expect(isModelVariant("high-2026:fast/v2")).toBe(true);
    expect(isModelVariant("a")).toBe(true);
    expect(isModelVariant("x".repeat(256))).toBe(true);
    expect(isModelVariant("middle space")).toBe(true);
  });

  it("rejects non-strings, empty/oversized strings, surrounding whitespace, and control chars", () => {
    expect(isModelVariant("")).toBe(false);
    expect(isModelVariant("   ")).toBe(false);
    expect(isModelVariant(" leading")).toBe(false);
    expect(isModelVariant("trailing ")).toBe(false);
    expect(isModelVariant("x".repeat(257))).toBe(false);
    expect(isModelVariant("line\nbreak")).toBe(false);
    expect(isModelVariant("tab\there")).toBe(false);
    expect(isModelVariant("null\u0000byte")).toBe(false);
    expect(isModelVariant("del\u007fchar")).toBe(false);
    expect(isModelVariant("c1\u0085ctrl")).toBe(false);
    expect(isModelVariant(null)).toBe(false);
    expect(isModelVariant(undefined)).toBe(false);
    expect(isModelVariant(42)).toBe(false);
    expect(isModelVariant({})).toBe(false);
  });
});

describe("clientInstall", () => {
  it("returns undefined for undefined input", () => {
    expect(clientInstall(undefined)).toBeUndefined();
  });

  it("strips standalone release pins while preserving client-visible fields", () => {
    const install: EngineInstall = {
      platform: "darwin",
      command: { darwin: "brew install tool" },
      docsUrl: "https://example.test/docs",
      signInCommand: "tool login",
      needsNode: false,
      npmPackage: "@example/tool",
      managed: { label: "Managed runtime", downloadBytes: 12_345 },
      server: { standalone: { version: "1.2.3", downloadBytes: 12_345 } },
      appCopy: true,
      standalone: {
        name: "Tool",
        engine: "tool",
        version: "1.2.3",
        hosts: ["downloads.example.test"],
        assets: {
          "darwin-arm64": {
            url: "https://downloads.example.test/tool.tar.gz",
            sha256: "a".repeat(64),
            archive: "tar.gz",
            executable: "bin/tool",
            executableSha256: "b".repeat(64),
            approxBytes: 12_345,
          },
        },
      },
    };

    const shown = clientInstall(install);
    expect(shown).toBeDefined();
    expect("standalone" in shown!).toBe(false);
    expect(shown).toEqual({
      platform: "darwin",
      command: { darwin: "brew install tool" },
      docsUrl: "https://example.test/docs",
      signInCommand: "tool login",
      needsNode: false,
      npmPackage: "@example/tool",
      managed: { label: "Managed runtime", downloadBytes: 12_345 },
      server: { standalone: { version: "1.2.3", downloadBytes: 12_345 } },
      appCopy: true,
    });
    expect(install.standalone).toBeDefined();
  });
});

describe("titleCaseModelId", () => {
  it("splits on caller-provided word breaks and capitalizes each non-empty segment", () => {
    expect(titleCaseModelId("gpt-5.4-mini", /-/g)).toBe("Gpt 5.4 Mini");
    expect(titleCaseModelId("claude_sonnet_4-6", /[-_]+/g)).toBe("Claude Sonnet 4 6");
    expect(titleCaseModelId("--leading--and--trailing--", /-/g)).toBe("Leading And Trailing");
    expect(titleCaseModelId("", /-/g)).toBe("");
    expect(titleCaseModelId("AlreadyCaps", /-/g)).toBe("AlreadyCaps");
  });
});

describe("qualifiedModelLabel", () => {
  it("appends the default em-dash qualifier when present", () => {
    expect(qualifiedModelLabel("gpt-5.4", "OpenAI")).toBe("gpt-5.4 — OpenAI");
  });

  it("returns the bare id when qualifier is empty, null, or undefined", () => {
    expect(qualifiedModelLabel("gpt-5.4", undefined)).toBe("gpt-5.4");
    expect(qualifiedModelLabel("gpt-5.4", null)).toBe("gpt-5.4");
    expect(qualifiedModelLabel("gpt-5.4", "")).toBe("gpt-5.4");
  });

  it("honors redundantWhen and custom decorate options", () => {
    expect(
      qualifiedModelLabel("openai/gpt-5.4", "openai", {
        redundantWhen: (id, q) => id.toLowerCase().startsWith(`${q.toLowerCase()}/`),
      }),
    ).toBe("openai/gpt-5.4");

    expect(
      qualifiedModelLabel("gpt-5.4", "openrouter", {
        redundantWhen: (id, q) => id.includes(q),
        decorate: (q) => ` (${q})`,
      }),
    ).toBe("gpt-5.4 (openrouter)");
  });
});

describe("ID generators", () => {
  it("newEventId produces unique base-36 monotonic event ids", () => {
    const first = newEventId();
    const second = newEventId();
    const third = newEventId();

    expect(first).toMatch(/^ev-[0-9a-z]+-[0-9a-z]+$/);
    expect(second).toMatch(/^ev-[0-9a-z]+-[0-9a-z]+$/);
    expect(new Set([first, second, third]).size).toBe(3);

    const counter = (id: string) => Number.parseInt(id.split("-")[2]!, 36);
    expect(counter(second)).toBe(counter(first) + 1);
    expect(counter(third)).toBe(counter(second) + 1);
  });

  it("newId produces distinct RFC 4122 v4 UUIDs", () => {
    const a = newId();
    const b = newId();
    const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    expect(a).toMatch(uuidV4);
    expect(b).toMatch(uuidV4);
    expect(a).not.toBe(b);
  });
});
