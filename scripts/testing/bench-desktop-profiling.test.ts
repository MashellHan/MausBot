import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, loadConfigFromFile, mergeConfig } from "vite";
import { describe, expect, it } from "vitest";
import { profilingBuildOverrides } from "../bench-desktop-profiling.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

describe("bench-desktop Vite 8 profiling overrides", () => {
  it("preserves component function names in Vite 8 Rolldown minified output", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omb-bench-profiling-"));
    try {
      const entryPath = join(tempDir, "entry.ts");
      writeFileSync(
        entryPath,
        [
          "export function ChatView(props: { x: number }) { return props.x + 1; }",
          "const SidebarItem = (props: { y: number }) => props.y * 2;",
          "console.log(ChatView.name, SidebarItem.name, ChatView({ x: 1 }), SidebarItem({ y: 2 }));",
        ].join("\n"),
        "utf8",
      );

      const defaultOut = await build({
        configFile: false,
        logLevel: "silent",
        build: { write: false, rolldownOptions: { input: entryPath } },
      });
      const defaultChunks = (Array.isArray(defaultOut) ? defaultOut : [defaultOut])
        .flatMap((result) => ("output" in result ? result.output : []))
        .filter((item): item is { type: "chunk"; code: string } => item.type === "chunk");
      const defaultCode = defaultChunks.map((chunk) => chunk.code).join("\n");
      expect(defaultCode).not.toContain("function ChatView(");

      const profilingOut = await build(
        mergeConfig(
          {
            configFile: false,
            logLevel: "silent",
            build: { write: false, rolldownOptions: { input: entryPath } },
          },
          profilingBuildOverrides(),
        ),
      );
      const profilingChunks = (Array.isArray(profilingOut) ? profilingOut : [profilingOut])
        .flatMap((result) => ("output" in result ? result.output : []))
        .filter((item): item is { type: "chunk"; code: string } => item.type === "chunk");
      const profilingCode = profilingChunks.map((chunk) => chunk.code).join("\n");
      expect(profilingCode).toContain("function ChatView(");
      expect(profilingCode).toContain("SidebarItem");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("merges cleanly with vite.config.ts without clobbering rolldownOptions.input or experimental.lazyBarrel", async () => {
    const loaded = await loadConfigFromFile({ command: "build", mode: "production" }, join(ROOT, "vite.config.ts"), ROOT);
    expect(loaded?.config).toBeDefined();
    const merged = mergeConfig(loaded!.config, profilingBuildOverrides());
    const rolldownOptions = merged.build?.rolldownOptions as {
      input?: Record<string, string>;
      experimental?: { lazyBarrel?: boolean };
      output?: {
        keepNames?: boolean;
        minify?: {
          compress?: { keepNames?: { function?: boolean; class?: boolean } };
          mangle?: { keepNames?: boolean };
        };
      };
    };

    expect(rolldownOptions?.input?.index).toMatch(/index\.html$/);
    expect(rolldownOptions?.input?.rail).toMatch(/rail\.html$/);
    expect(rolldownOptions?.experimental?.lazyBarrel).toBe(true);
    expect(rolldownOptions?.output?.keepNames).toBe(true);
    expect(rolldownOptions?.output?.minify?.mangle?.keepNames).toBe(true);
    expect(rolldownOptions?.output?.minify?.compress?.keepNames).toEqual({
      function: true,
      class: true,
    });

    const aliases = merged.resolve?.alias as Array<{ find: string | RegExp; replacement: string }>;
    expect(aliases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          find: /^react-dom\/client$/,
          replacement: "react-dom/profiling",
        }),
        expect.objectContaining({ find: "@" }),
      ]),
    );
  });
});
