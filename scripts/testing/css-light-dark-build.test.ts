import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { describe, expect, it } from "vitest";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

describe("Vite production CSS build preserves native light-dark() and deduplicates vendor prefixes", () => {
  it("emits zero --lightningcss-light/--lightningcss-dark fallbacks, keeps raw light-dark() tokens, and avoids duplicate mask/decoration prefixes", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "omb-css-build-"));
    try {
      await build({
        configFile: join(ROOT, "vite.config.ts"),
        logLevel: "silent",
        build: {
          outDir,
          emptyOutDir: true,
        },
      });

      const assetsDir = join(outDir, "assets");
      const cssFiles = readdirSync(assetsDir).filter((file) => file.endsWith(".css"));
      expect(cssFiles.length).toBeGreaterThan(0);

      let combinedCss = "";
      const duplicatePrefixRules: Array<{ file: string; selector: string; maskCount: number; decoCount: number }> = [];

      for (const file of cssFiles) {
        const css = readFileSync(join(assetsDir, file), "utf8");
        combinedCss += `\n${css}`;

        const blockRe = /([^{}]+)\{([^{}]+)\}/g;
        let match: RegExpExecArray | null;
        while ((match = blockRe.exec(css)) !== null) {
          const selector = match[1].trim();
          const body = match[2];
          const maskCount = (body.match(/-webkit-mask-image\s*:/g) || []).length;
          const decoCount = (body.match(/-webkit-text-decoration-color\s*:/g) || []).length;
          if (maskCount > 1 || decoCount > 1) {
            duplicatePrefixRules.push({ file, selector: selector.slice(0, 120), maskCount, decoCount });
          }
        }
      }

      expect(combinedCss).not.toContain("--lightningcss-light");
      expect(combinedCss).not.toContain("--lightningcss-dark");
      expect(duplicatePrefixRules).toEqual([]);

      const rawBlock = combinedCss.match(/\[data-interface-mode=(?:"raw"|raw)\]\{([^}]+)\}/)?.[1] ?? "";
      expect(rawBlock).toContain("--color-app:light-dark(");
      expect(rawBlock).toContain("--color-composer:light-dark(");
      expect(rawBlock).toContain("--color-ink:light-dark(");
      expect(rawBlock).toContain("--color-ink-tertiary:light-dark(");
      expect(rawBlock).toContain("color-scheme:var(--code-color-scheme)");

      const topFadeBlock = combinedCss.match(/\.glass-scroller\[data-top-fade\]\{([^}]+)\}/)?.[1] ?? "";
      expect((topFadeBlock.match(/-webkit-mask-image\s*:/g) || []).length).toBe(1);
      expect(topFadeBlock).toContain("mask-image:var(--scroller-top-mask)");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 60_000);
});
