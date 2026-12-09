import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { encodeCodexSelection } from "./codex-catalog.ts";
import { codexConfigProviderArgs } from "./codex-config-provider.ts";

const tempDirs: string[] = [];

function makeCodexHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "codex-config-provider-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("codexConfigProviderArgs guard paths", () => {
  it("returns empty args for nullish, bare official, built-in, non-bare-key, or invalid home inputs", () => {
    const home = makeCodexHome();
    writeFileSync(
      join(home, "config.toml"),
      '[model_providers.openai]\nbase_url = "https://example.invalid/v1"\n',
      "utf8",
    );

    expect(codexConfigProviderArgs({ CODEX_HOME: home }, null)).toEqual([]);
    expect(codexConfigProviderArgs({ CODEX_HOME: home }, undefined)).toEqual([]);
    expect(codexConfigProviderArgs({ CODEX_HOME: home }, "gpt-5.6-sol")).toEqual([]);
    for (const builtin of ["openai", "oss", "ollama", "lmstudio"]) {
      expect(codexConfigProviderArgs({ CODEX_HOME: home }, encodeCodexSelection(builtin, "m1"))).toEqual([]);
    }
    expect(codexConfigProviderArgs({ CODEX_HOME: home }, encodeCodexSelection("bad.provider", "m1"))).toEqual([]);
    expect(codexConfigProviderArgs({ CODEX_HOME: "relative/codex" }, encodeCodexSelection("custom", "m1"))).toEqual([]);
    expect(codexConfigProviderArgs({}, encodeCodexSelection("custom", "m1"))).toEqual([]);
    expect(codexConfigProviderArgs({ CODEX_HOME: join(home, "missing") }, encodeCodexSelection("custom", "m1"))).toEqual([]);
  });
});

describe("codexConfigProviderArgs TOML parsing and profile ordering", () => {
  it("reads config.toml before sorted *.config.toml profiles and stops at the first matching provider", () => {
    const home = makeCodexHome();
    writeFileSync(
      join(home, "a.config.toml"),
      '[model_providers.acme]\nbase_url = "https://a.example/v1"\n',
      "utf8",
    );
    writeFileSync(
      join(home, "b.config.toml"),
      '[model_providers.acme]\nbase_url = "https://b.example/v1"\n[model_providers.beta]\nbase_url = "https://beta.example/v1"\n',
      "utf8",
    );
    writeFileSync(
      join(home, "config.toml"),
      '[model_providers.gamma]\nbase_url = "https://gamma.example/v1"\n',
      "utf8",
    );

    expect(codexConfigProviderArgs({ CODEX_HOME: home }, encodeCodexSelection("acme", "m1"))).toEqual([
      "-c",
      'model_providers.acme.base_url="https://a.example/v1"',
    ]);
    expect(codexConfigProviderArgs({ CODEX_HOME: home }, encodeCodexSelection("beta", "m1"))).toEqual([
      "-c",
      'model_providers.beta.base_url="https://beta.example/v1"',
    ]);
    expect(codexConfigProviderArgs({ CODEX_HOME: home }, encodeCodexSelection("gamma", "m1"))).toEqual([
      "-c",
      'model_providers.gamma.base_url="https://gamma.example/v1"',
    ]);
  });

  it("collects keys from dotted root keys, parent tables, subtables, inline tables, and multiline arrays", () => {
    const home = makeCodexHome();
    writeFileSync(
      join(home, "config.toml"),
      [
        'model_providers.my-proxy.name = "My Proxy" # trailing comment',
        "",
        "[model_providers]",
        'my-proxy.wire_api = "responses"',
        'my-proxy.retry = { count = 2, nested = { jitter = true } }',
        "",
        "[model_providers.my-proxy]",
        "tags = [",
        '  "fast", # inner comment',
        '  "private"',
        "]",
      ].join("\n"),
      "utf8",
    );

    const args = codexConfigProviderArgs({ CODEX_HOME: home }, encodeCodexSelection("my-proxy", "m1"));
    expect(args).toEqual([
      "-c", 'model_providers.my-proxy.name="My Proxy"',
      "-c", 'model_providers.my-proxy.wire_api="responses"',
      "-c", "model_providers.my-proxy.retry.count=2",
      "-c", "model_providers.my-proxy.retry.nested.jitter=true",
      "-c", 'model_providers.my-proxy.tags=[ "fast", "private" ]',
    ]);
  });
});

describe("codexConfigProviderArgs secret handling and malformed input degradation", () => {
  it("moves bearer tokens and string http_headers into env while omitting non-string headers and non-bare keys", () => {
    const home = makeCodexHome();
    const env: Record<string, string | undefined> = { CODEX_HOME: home };
    writeFileSync(
      join(home, "config.toml"),
      [
        "[model_providers.sec-gw]",
        'base_url = "https://gw.example/v1"',
        'env_key = "OLD_SHOULD_BE_REPLACED"',
        'experimental_bearer_token = "tok-secret-123"',
        '"bad.key" = "ignored"',
        "",
        "[model_providers.sec-gw.http_headers]",
        'X-Tenant = "acme"',
        "X-Literal = 'lit-val'",
        "X-Numeric = 123",
      ].join("\n"),
      "utf8",
    );

    const args = codexConfigProviderArgs(env, encodeCodexSelection("sec-gw", "m1"));
    expect(args).toEqual([
      "-c", 'model_providers.sec-gw.base_url="https://gw.example/v1"',
      "-c", 'model_providers.sec-gw.env_http_headers.X-Tenant="OPENMAUSBOT_CODEX_SEC_GW_HEADER_1"',
      "-c", 'model_providers.sec-gw.env_http_headers.X-Literal="OPENMAUSBOT_CODEX_SEC_GW_HEADER_2"',
      "-c", 'model_providers.sec-gw.env_key="OPENMAUSBOT_CODEX_SEC_GW_TOKEN"',
    ]);
    expect(env.OPENMAUSBOT_CODEX_SEC_GW_TOKEN).toBe("tok-secret-123");
    expect(env.OPENMAUSBOT_CODEX_SEC_GW_HEADER_1).toBe("acme");
    expect(env.OPENMAUSBOT_CODEX_SEC_GW_HEADER_2).toBe("lit-val");
    expect(args.join(" ")).not.toContain("tok-secret-123");
    expect(args.join(" ")).not.toContain("OLD_SHOULD_BE_REPLACED");
    expect(args.join(" ")).not.toContain("X-Numeric");
    expect(args.join(" ")).not.toContain("bad.key");
  });

  it("degrades safely on multiline triple-quoted strings, malformed inline tables, and unclosed values", () => {
    const home = makeCodexHome();
    writeFileSync(
      join(home, "config.toml"),
      [
        "[model_providers.degraded]",
        'notes = """',
        "line 1",
        "line 2",
        '"""',
        "broken_inline = { a = 1, b = ",
        'unclosed_quote = "never closes',
        'valid_after = "still-parsed"',
      ].join("\n"),
      "utf8",
    );

    const args = codexConfigProviderArgs({ CODEX_HOME: home }, encodeCodexSelection("degraded", "m1"));
    expect(args).toEqual([
      "-c", 'model_providers.degraded.valid_after="still-parsed"',
    ]);
  });
});
