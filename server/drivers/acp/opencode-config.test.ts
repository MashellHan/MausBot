import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_CONTEXT_WINDOW_TOKENS,
  MIN_CONTEXT_WINDOW_TOKENS,
} from "../../../shared/model-selection.ts";
import type { ModelCatalog } from "../../contracts.ts";
import {
  applyOpenCodeContextWindow,
  enrichOpenCodeCatalog,
  opencodeConfigDir,
  parseJsonc,
  readOpenCodeConfiguredProviders,
} from "./opencode-config.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "opencode-config-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("opencode-config", () => {
  describe("opencodeConfigDir", () => {
    it("prefers XDG_CONFIG_HOME and falls back to HOME or USERPROFILE", () => {
      expect(opencodeConfigDir({ XDG_CONFIG_HOME: "/xdg", HOME: "/home/u" })).toBe(join("/xdg", "opencode"));
      expect(opencodeConfigDir({ HOME: "/home/u" })).toBe(join("/home/u", ".config", "opencode"));
      expect(opencodeConfigDir({ USERPROFILE: "/users/win" })).toBe(join("/users/win", ".config", "opencode"));
    });
  });

  describe("parseJsonc", () => {
    it("strips line comments, block comments, and trailing commas while preserving comment-like strings", () => {
      const parsed = parseJsonc(`{
        // line comment
        "url": "https://example.com/v1/*not-a-comment*/",
        "escaped": "quote \\" // still string",
        /* multi-line
           block comment */
        "items": [1, 2, ],
      }`);
      expect(parsed).toEqual({
        url: "https://example.com/v1/*not-a-comment*/",
        escaped: 'quote " // still string',
        items: [1, 2],
      });
    });

    it("returns undefined for invalid JSONC", () => {
      expect(parseJsonc("{ broken:")).toBeUndefined();
      expect(parseJsonc("")).toBeUndefined();
    });
  });

  describe("readOpenCodeConfiguredProviders", () => {
    it("merges global, explicit, home, config-dir, and inline configs across v1 and v2 schemas in precedence order", () => {
      const root = makeTempDir();
      const home = join(root, "home");
      const xdg = join(root, "xdg");
      const customDir = join(root, "custom-dir");
      const explicitFile = join(root, "explicit.jsonc");

      mkdirSync(join(xdg, "opencode"), { recursive: true });
      mkdirSync(join(home, ".opencode"), { recursive: true });
      mkdirSync(customDir, { recursive: true });

      writeFileSync(
        join(xdg, "opencode", "config.json"),
        JSON.stringify({
          provider: {
            acme: {
              name: "Acme Global",
              options: { baseURL: "http://127.0.0.1:4000/v1" },
              models: {
                alpha: {
                  limit: { context: 65536.9 },
                  variants: {
                    fast: {},
                    slow: { disabled: true },
                    deep: { reasoning: true },
                  },
                },
              },
            },
          },
        }),
      );

      writeFileSync(
        explicitFile,
        `{
          // Explicit config overrides provider name and adds reasoning effort variants
          "providers": {
            "acme": {
              "name": "Acme Explicit",
              "settings": { "baseURL": "http://127.0.0.1:4001/v1" },
              "models": {
                "beta": {
                  "limit": { "context": 128000 },
                  "capabilities": { "reasoning": { "effort": ["low", " high ", "low", ""] } },
                },
              },
            },
          },
        }`,
      );

      writeFileSync(
        join(home, ".opencode", "opencode.jsonc"),
        `{
          "provider": {
            "home-only": {
              "name": "Home Provider",
              "models": { "m1": { "limit": { "context": 32768 } } }
            }
          }
        }`,
      );

      writeFileSync(
        join(customDir, "opencode.json"),
        JSON.stringify({
          providers: {
            acme: {
              models: {
                alpha: { limit: { context: 96000 } },
              },
            },
          },
        }),
      );

      const providers = readOpenCodeConfiguredProviders({
        HOME: home,
        XDG_CONFIG_HOME: xdg,
        OPENCODE_CONFIG: explicitFile,
        OPENCODE_CONFIG_DIR: customDir,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          provider: {
            acme: { name: "Acme Inline" },
            __proto__: { name: "Polluted" },
            constructor: { name: "Polluted" },
          },
        }),
      });

      expect(providers.has("__proto__")).toBe(false);
      expect(providers.has("constructor")).toBe(false);
      expect(providers.get("home-only")?.models.get("m1")).toEqual({ contextWindow: 32768 });

      const acme = providers.get("acme")!;
      expect(acme.name).toBe("Acme Inline");
      expect(acme.baseUrl).toBe("http://127.0.0.1:4001/v1");
      expect(acme.models.get("alpha")).toEqual({
        contextWindow: 96000,
        variants: [
          { id: "fast", label: "Fast" },
          { id: "deep", label: "Deep" },
        ],
      });
      expect(acme.models.get("beta")).toEqual({
        contextWindow: 128000,
        variants: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
      });
    });

    it("ignores non-positive context windows and forbidden model keys", () => {
      const root = makeTempDir();
      const providers = readOpenCodeConfiguredProviders({
        HOME: root,
        XDG_CONFIG_HOME: root,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          providers: {
            local: {
              models: {
                prototype: { limit: { context: 16384 } },
                zero: { limit: { context: 0 } },
                neg: { limit: { context: -100 } },
              },
            },
          },
        }),
      });

      const local = providers.get("local")!;
      expect(local.models.size).toBe(0);
    });
  });

  describe("enrichOpenCodeCatalog", () => {
    it("enriches matching provider/model options without overwriting existing fields", () => {
      const root = makeTempDir();
      const env = {
        HOME: root,
        XDG_CONFIG_HOME: root,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          providers: {
            local: {
              name: "Local Proxy",
              settings: { baseURL: "http://127.0.0.1:11434/v1" },
              models: {
                qwen: {
                  limit: { context: 131072 },
                  variants: { fast: {}, thorough: {} },
                },
              },
            },
          },
        }),
      };

      const catalog: ModelCatalog = {
        source: "live",
        defaultModel: "local/qwen",
        options: [
          { id: "local/qwen", label: "Qwen" },
          {
            id: "local/qwen",
            label: "Qwen Preset",
            providerRoute: { id: "native:preset", label: "Preset", provenance: "native" },
            contextWindow: 32000,
            variants: [{ id: "existing", label: "Existing" }],
          },
          { id: "unslashed", label: "Bare" },
          { id: "other/model", label: "Other" },
        ],
      };

      const enriched = enrichOpenCodeCatalog(catalog, env);
      expect(enriched).not.toBe(catalog);

      expect(enriched.options[0]).toMatchObject({
        id: "local/qwen",
        contextWindow: 131072,
        providerRoute: expect.objectContaining({
          label: "Local Proxy",
          provenance: "configured",
        }),
        loopbackOrigin: expect.stringMatching(/^origin:[0-9a-f]{16}$/),
        variants: [
          { id: "fast", label: "Fast" },
          { id: "thorough", label: "Thorough" },
        ],
      });

      // Existing route, contextWindow, and variants are preserved verbatim (and loopbackOrigin is not added when providerRoute was already set).
      expect(enriched.options[1]).toBe(catalog.options[1]);
      expect(enriched.options[2]).toBe(catalog.options[2]);
      expect(enriched.options[3]).toBe(catalog.options[3]);
    });

    it("returns the original catalog reference when empty or unchanged", () => {
      const root = makeTempDir();
      const empty: ModelCatalog = { source: "live", defaultModel: "", options: [] };
      expect(enrichOpenCodeCatalog(empty, { HOME: root, XDG_CONFIG_HOME: root })).toBe(empty);

      const unchanged: ModelCatalog = {
        source: "live",
        defaultModel: "a/b",
        options: [{ id: "a/b", label: "AB" }],
      };
      expect(enrichOpenCodeCatalog(unchanged, { HOME: root, XDG_CONFIG_HOME: root })).toBe(unchanged);
    });
  });

  describe("applyOpenCodeContextWindow", () => {
    it("merges per-model context window into both providers (v2) and provider (v1) while preserving existing keys", () => {
      const env: Record<string, string | undefined> = {
        OPENCODE_CONFIG_CONTENT: `{
          // existing config
          "theme": "dark",
          "providers": {
            "local": {
              "settings": { "baseURL": "http://127.0.0.1:8080/v1" },
              "models": {
                "m1": { "limit": { "output": 4096 } }
              }
            }
          },
        }`,
      };

      applyOpenCodeContextWindow(env, "local/m1", 65536);

      const written = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
      expect(written.theme).toBe("dark");
      expect(written.providers.local.settings).toEqual({ baseURL: "http://127.0.0.1:8080/v1" });
      expect(written.providers.local.models.m1.limit).toEqual({ output: 4096, context: 65536 });
      expect(written.provider.local.models.m1.limit).toEqual({ context: 65536 });
    });

    it("ignores invalid bounds, non-integers, malformed model ids, forbidden keys, and non-object inline configs", () => {
      const env: Record<string, string | undefined> = {};

      applyOpenCodeContextWindow(env, "local/m1", MIN_CONTEXT_WINDOW_TOKENS - 1);
      applyOpenCodeContextWindow(env, "local/m1", MAX_CONTEXT_WINDOW_TOKENS + 1);
      applyOpenCodeContextWindow(env, "local/m1", 16384.5);
      applyOpenCodeContextWindow(env, "no-slash", 16384);
      applyOpenCodeContextWindow(env, "/leading", 16384);
      applyOpenCodeContextWindow(env, "trailing/", 16384);
      applyOpenCodeContextWindow(env, "__proto__/m1", 16384);
      applyOpenCodeContextWindow(env, "local/constructor", 16384);
      expect(env.OPENCODE_CONFIG_CONTENT).toBeUndefined();

      const badEnv: Record<string, string | undefined> = { OPENCODE_CONFIG_CONTENT: "[1, 2, 3]" };
      applyOpenCodeContextWindow(badEnv, "local/m1", 16384);
      expect(badEnv.OPENCODE_CONFIG_CONTENT).toBe("[1, 2, 3]");
    });
  });
});
