import { describe, expect, it } from "vitest";
import { SKIN_IDS } from "./app-settings-ids.ts";
import { themeFileSchema } from "./theme.ts";
import {
  LOADS_BY_NAME,
  LOOK_CHANGE_KINDS,
  LOOK_HISTORY_LIMIT,
  parseThemeFile,
  SAFE_LOOK_PARAM,
  THEME_ASSET_NAME,
  THEME_ASSET_PREFIX,
  THEME_ASSET_TYPES,
  THEME_COLOR_ROLES,
  THEME_EXPORT_VERSION,
  THEME_ID,
  THEME_LIMITS,
  THEME_ROLE_HELP,
  themeAssetType,
  themeAssetUrl,
  themeUrlAllowed,
  themeValueLoads,
  urlTargets,
} from "./theme-tokens.ts";

describe("theme-tokens", () => {
  describe("constants and asset helpers", () => {
    it("exports coherent limits, role help entries, and identifier patterns", () => {
      expect(THEME_ASSET_PREFIX).toBe("/api/theme-assets/");
      expect(SAFE_LOOK_PARAM).toBe("safe-look");
      expect(LOOK_HISTORY_LIMIT).toBeGreaterThan(0);
      expect(THEME_EXPORT_VERSION).toBe(1);
      expect(LOOK_CHANGE_KINDS).toContain("made");
      expect(LOOK_CHANGE_KINDS).toContain("undid");
      expect(THEME_LIMITS.cssChars).toBe(100_000);
      expect(THEME_LIMITS.assetBytes).toBeLessThan(THEME_LIMITS.themeBytes);

      for (const role of THEME_COLOR_ROLES) {
        expect(typeof THEME_ROLE_HELP[role]).toBe("string");
        expect(THEME_ROLE_HELP[role].length).toBeGreaterThan(0);
      }
      expect(Object.keys(THEME_ROLE_HELP).sort()).toEqual([...THEME_COLOR_ROLES].sort());

      expect(THEME_ID.test("ocean-2")).toBe(true);
      expect(THEME_ID.test("a")).toBe(true);
      expect(THEME_ID.test("a".repeat(48))).toBe(true);
      expect(THEME_ID.test("a".repeat(49))).toBe(false);
      expect(THEME_ID.test("-bad")).toBe(false);
      expect(THEME_ID.test("Upper")).toBe(false);

      expect(THEME_ASSET_NAME.test("bg_1-hero.webp")).toBe(true);
      expect(THEME_ASSET_NAME.test("font.woff2")).toBe(true);
      expect(THEME_ASSET_NAME.test("bad.js")).toBe(false);
      expect(THEME_ASSET_NAME.test("../escape.png")).toBe(false);
      expect(THEME_ASSET_NAME.test("Upper.png")).toBe(false);
    });

    it("builds asset URLs and maps extensions case-insensitively", () => {
      expect(themeAssetUrl("sunset", "bg.png")).toBe("/api/theme-assets/sunset/bg.png");
      expect(themeAssetType("photo.PNG")).toBe("image/png");
      expect(themeAssetType("photo.jpg")).toBe("image/jpeg");
      expect(themeAssetType("photo.JPEG")).toBe("image/jpeg");
      expect(themeAssetType("font.woff2")).toBe("font/woff2");
      expect(themeAssetType("vector.svg")).toBe("image/svg+xml");
      expect(themeAssetType("unknown.bin")).toBeUndefined();
      expect(themeAssetType("noextension")).toBeUndefined();
      expect(Object.keys(THEME_ASSET_TYPES)).toContain("avif");
    });
  });

  describe("URL and CSS value safety checks", () => {
    it("allows only data:, fragment, and same-origin theme asset URLs", () => {
      expect(themeUrlAllowed("data:image/png;base64,AAAA")).toBe(true);
      expect(themeUrlAllowed("DATA:image/svg+xml;utf8,<svg/>")).toBe(true);
      expect(themeUrlAllowed("#clip-path")).toBe(true);
      expect(themeUrlAllowed("/api/theme-assets/nord-dark/bg_1.webp")).toBe(true);

      expect(themeUrlAllowed("https://example.com/bg.png")).toBe(false);
      expect(themeUrlAllowed("//example.com/bg.png")).toBe(false);
      expect(themeUrlAllowed("/api/theme-assets/nord/../../secret.png")).toBe(false);
      expect(themeUrlAllowed("/api/theme-assets/nord/sub/bg.png")).toBe(false);
      expect(themeUrlAllowed("/api/theme-assets/nord/bg.png?x=1")).toBe(false);
      expect(themeUrlAllowed("/api/other/bg.png")).toBe(false);
      expect(themeUrlAllowed("")).toBe(false);
    });

    it("extracts url() targets and rejects malformed or unclosed forms", () => {
      expect(urlTargets("none")).toEqual([]);
      expect(urlTargets("url('/api/theme-assets/a/b.png'), URL( \"data:image/png;base64,AA\" )")).toEqual([
        "/api/theme-assets/a/b.png",
        "data:image/png;base64,AA",
      ]);
      expect(urlTargets("url( /api/theme-assets/a/b.png )")).toEqual(["/api/theme-assets/a/b.png"]);
      expect(urlTargets("url(#mask-1)")).toEqual(["#mask-1"]);

      expect(urlTargets("url('unterminated)")).toBeNull();
      expect(urlTargets("url('a.png' extra)")).toBeNull();
      expect(urlTargets("url(no-close")).toBeNull();
      expect(urlTargets("url(a b.png)")).toBeNull();
      expect(urlTargets("url(a(b).png)")).toBeNull();
      expect(urlTargets("url(a'b.png)")).toBeNull();
    });

    it("detects external loads, backslash escapes, and alternative loader functions", () => {
      expect(LOADS_BY_NAME.test("image-set('a.png' 1x)")).toBe(true);
      expect(LOADS_BY_NAME.test("image('a.png')")).toBe(true);
      expect(LOADS_BY_NAME.test("src('a.png')")).toBe(true);

      expect(themeValueLoads("#112233")).toBe(false);
      expect(themeValueLoads("url('/api/theme-assets/my-theme/bg.webp')")).toBe(false);
      expect(themeValueLoads("url('data:image/png;base64,AAAA')")).toBe(false);
      expect(themeValueLoads("url(#glow)")).toBe(false);

      expect(themeValueLoads("url('https://evil.example/a.png')")).toBe(true);
      expect(themeValueLoads("url('/api/theme-assets/a/b.png'), url('https://evil.example/c.png')")).toBe(true);
      expect(themeValueLoads("\\75rl('https://evil.example/a.png')")).toBe(true);
      expect(themeValueLoads("image-set('/api/theme-assets/a/b.png' 1x)")).toBe(true);
      expect(themeValueLoads("image('/api/theme-assets/a/b.png')")).toBe(true);
      expect(themeValueLoads("src('/api/theme-assets/a/b.png')")).toBe(true);
      expect(themeValueLoads("url('unclosed")).toBe(true);
    });
  });

  describe("parseThemeFile", () => {
    it("parses valid full themes with light/dark variants and trims values", () => {
      const input = {
        name: "  Nordic Slate  ",
        skin: "system" as const,
        canvas: " #1e2430 ",
        accent: "#abc",
        colors: {
          app: " rgb(30, 36, 48) ",
          "accent-text": "color-mix(in oklab, #abc 80%, white)",
        },
        light: {
          canvas: "#fff",
          accent: "#2255aa",
          colors: { ink: "#111111", card: "hsl(0 0% 98% / 95%)" },
        },
        dark: {
          canvas: "#10141c",
          accent: "#6699ff",
          colors: { ink: "#f5f7fa" },
        },
        font: ' "Inter Variable", system-ui, sans-serif ',
        css: "body { letter-spacing: 0.01em; }",
      };

      const parsed = parseThemeFile(input);
      expect(parsed).toEqual({
        name: "Nordic Slate",
        skin: "system",
        canvas: "#1e2430",
        accent: "#abc",
        colors: {
          app: "rgb(30, 36, 48)",
          "accent-text": "color-mix(in oklab, #abc 80%, white)",
        },
        light: {
          canvas: "#fff",
          accent: "#2255aa",
          colors: { ink: "#111111", card: "hsl(0 0% 98% / 95%)" },
        },
        dark: {
          canvas: "#10141c",
          accent: "#6699ff",
          colors: { ink: "#f5f7fa" },
        },
        font: '"Inter Variable", system-ui, sans-serif',
        css: "body { letter-spacing: 0.01em; }",
      });
      expect(themeFileSchema.parse(input)).toEqual(parsed);
      expect(parseThemeFile({ name: "Skip Undefined", colors: { app: "#111", warning: undefined } })).toEqual({
        name: "Skip Undefined",
        colors: { app: "#111" },
      });
    });

    it("accepts every built-in SKIN_ID and minimal name-only themes", () => {
      expect(parseThemeFile({ name: "Minimal" })).toEqual({ name: "Minimal" });
      for (const skin of SKIN_IDS) {
        expect(parseThemeFile({ name: `Skin ${skin}`, skin })).toEqual({ name: `Skin ${skin}`, skin });
      }
      expect(parseThemeFile({ name: "Empty Font", font: "" })).toEqual({ name: "Empty Font", font: "" });
    });

    it("rejects non-records, unknown keys, and invalid top-level fields", () => {
      expect(parseThemeFile(null)).toBeNull();
      expect(parseThemeFile(undefined)).toBeNull();
      expect(parseThemeFile([])).toBeNull();
      expect(parseThemeFile("theme")).toBeNull();

      expect(parseThemeFile({ name: "   " })).toBeNull();
      expect(parseThemeFile({ name: "a".repeat(61) })).toBeNull();
      expect(parseThemeFile({ name: 123 })).toBeNull();
      expect(parseThemeFile({ name: "Extra", unknownKey: true })).toBeNull();

      expect(parseThemeFile({ name: "Bad Skin", skin: "nonexistent-skin" })).toBeNull();
      expect(parseThemeFile({ name: "Bad Skin Type", skin: 1 })).toBeNull();
      expect(parseThemeFile({ name: "Bad Canvas", canvas: "#12345" })).toBeNull();
      expect(parseThemeFile({ name: "Bad Canvas Type", canvas: 0x112233 })).toBeNull();
      expect(parseThemeFile({ name: "Bad Accent", accent: "red" })).toBeNull();
      expect(parseThemeFile({ name: "Bad Font Chars", font: "Inter; background: url(x)" })).toBeNull();
      expect(parseThemeFile({ name: "Long Font", font: "a".repeat(301) })).toBeNull();
      expect(parseThemeFile({ name: "Bad Font Type", font: 42 })).toBeNull();
      expect(parseThemeFile({ name: "Bad CSS Type", css: 42 })).toBeNull();
      expect(parseThemeFile({ name: "Long CSS", css: "a".repeat(THEME_LIMITS.cssChars + 1) })).toBeNull();
    });

    it("rejects invalid color roles, unsafe color values, and malformed light/dark variants", () => {
      expect(parseThemeFile({ name: "Bad Colors", colors: [] })).toBeNull();
      expect(parseThemeFile({ name: "Unknown Role", colors: { notARole: "#fff" } })).toBeNull();
      expect(parseThemeFile({ name: "Empty Color", colors: { app: "   " } })).toBeNull();
      expect(parseThemeFile({ name: "Long Color", colors: { app: "a".repeat(121) } })).toBeNull();
      expect(parseThemeFile({ name: "NonString Color", colors: { app: 123 } })).toBeNull();
      expect(parseThemeFile({ name: "Bad Color Chars", colors: { app: "#fff; color: red" } })).toBeNull();
      expect(parseThemeFile({ name: "Url In Color", colors: { app: "url(a)" } })).toBeNull();
      expect(parseThemeFile({ name: "Image In Color", colors: { app: "image(a)" } })).toBeNull();
      expect(parseThemeFile({ name: "Src In Color", colors: { app: "src(a)" } })).toBeNull();
      expect(parseThemeFile({ name: "Attr In Color", colors: { app: "attr(data-c)" } })).toBeNull();

      expect(parseThemeFile({ name: "Bad Light", light: "invalid" })).toBeNull();
      expect(parseThemeFile({ name: "Light Extra Key", light: { font: "Inter" } })).toBeNull();
      expect(parseThemeFile({ name: "Light Bad Canvas", light: { canvas: "#12" } })).toBeNull();
      expect(parseThemeFile({ name: "Light Bad Accent", light: { accent: "#12345678" } })).toBeNull();
      expect(parseThemeFile({ name: "Light Bad Colors", light: { colors: { nope: "#fff" } } })).toBeNull();
      expect(parseThemeFile({ name: "Dark Bad Colors", dark: { colors: { ink: "url(x)" } } })).toBeNull();
    });
  });
});
