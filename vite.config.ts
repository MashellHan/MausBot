import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Connect, Plugin } from "vite";
import { configDefaults, defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { localeCorePlugin } from "./scripts/locale-core-plugin.mjs";
import { pageFiles } from "./scripts/page-files.ts";
import { DurationSequencer } from "./scripts/testing/duration-sequencer.ts";
import { hostE2eOnly, portableE2eFiles } from "./scripts/testing/host-e2e.ts";
import { hostTimeout } from "./server/testing/host-timeout.ts";

// The About dialog's version, inlined at build time: the preload bridge is
// absent in dev.
const { version } = JSON.parse(
  readFileSync(fileURLToPath(new URL("./package.json", import.meta.url)), "utf8"),
) as { version: string };

const root = fileURLToPath(new URL(".", import.meta.url));
const workers = Number(process.env.OMB_VITEST_WORKERS) || 1;
const page = (file: string) => fileURLToPath(new URL(file, import.meta.url));

/** The window's rail of places loads /rail: rail.html, its own small page, in development as from the server. */
function railPage(): Plugin {
  const rewrite: Connect.NextHandleFunction = (req, _res, next) => {
    if (req.url === "/rail" || req.url?.startsWith("/rail?")) req.url = `/rail.html${req.url.slice("/rail".length)}`;
    else if (/^\/[^/?]+-preview\.html(?:\?|$)/.test(req.url ?? "")) req.url = `/src/previews${req.url}`;
    next();
  };
  return {
    name: "rail-page",
    configureServer: (server) => void server.middlewares.use(rewrite),
    configurePreviewServer: (server) => void server.middlewares.use(rewrite),
  };
}

function pwaCloudflareHeaders(): Plugin {
  return {
    name: "pwa-cloudflare-headers",
    apply: "build",
    writeBundle(options) {
      const source = fileURLToPath(new URL("./infra/deploy/pwa-cf/public/_headers", import.meta.url));
      if (!existsSync(source)) return;
      const outDir = options.dir ? resolve(options.dir) : fileURLToPath(new URL("./dist", import.meta.url));
      mkdirSync(outDir, { recursive: true });
      copyFileSync(source, join(outDir, "_headers"));
    },
  };
}

const include = [
  "evals/**/*.test.ts",
  "server/**/*.test.ts",
  "electron/**/*.test.mjs",
  "src/**/*.test.ts",
  "shared/**/*.test.ts",
  "packages/**/*.test.ts",
  "companion/**/*.test.ts",
  "enterprise/**/*.test.ts",
  "infra/connector/**/*.test.ts",
  "scripts/**/*.test.mjs",
  "scripts/**/*.test.ts",
];

export default defineConfig({
  plugins: [localeCorePlugin(), react(), tailwindcss(), railPage(), pwaCloudflareHeaders(), pageFiles()],
  build: {
    // Vite 8 defaults cssMinify to LightningCSS with Safari 16.4 targets, which lowers
    // light-dark() into undefined --lightningcss-light/--lightningcss-dark variables
    // under dynamic `color-scheme: var(--code-color-scheme)` and duplicates vendor
    // prefixes already emitted by @tailwindcss/vite. esbuild preserves native
    // light-dark() and deduplicates repeated declarations.
    cssMinify: "esbuild",
    // Keep CSS preloading while avoiding <link rel="modulepreload" crossorigin=""> bursts for large
    // dynamic JS chunks, which trigger concurrent HTTP/3 stream aborts on iOS standalone WebKit.
    modulePreload: {
      resolveDependencies: (_filename, deps) => deps.filter((dep) => dep.endsWith(".css")),
    },
    reportCompressedSize: false,
    rolldownOptions: {
      input: { index: page("./index.html"), rail: page("./rail.html") },
      // Skip loading unused re-exported modules from large side-effect-free barrels (e.g., lucide-react, lodash-es, es-toolkit).
      experimental: { lazyBarrel: true },
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  test: {
    environment: "node",
    include,
    // OMB_VITEST_E2E=host selects targeted host files; OMB_VITEST_SKIP leaves out source guards already run in static.
    exclude: [...configDefaults.exclude, ...(hostE2eOnly() ? portableE2eFiles(root, include) : []),
      ...(process.env.OMB_VITEST_SKIP ?? "").split(/\s+/).filter(Boolean)],
    setupFiles: ["server/testing/setup.ts", "src/testing/all-locales.ts"],
    // One file at a time by default: the suite spawns fake provider CLIs and real
    // harness servers, which a laptop feels. CI sets its runner's count (scripts/ci-scope.mjs).
    fileParallelism: workers > 1,
    maxWorkers: workers,
    // --shard splits the files by recorded CI seconds, not count
    sequence: { sequencer: DurationSequencer },
    // In CI only (CI=true, as retriesInCi in scripts/testing/ci-retry-list.mjs
    // reads it), a failed test runs once more, and the known flakes in
    // scripts/testing/ci-retry-list.json twice more. A test that passed on a
    // retry is reported as a warning in its job's summary.
    retry: /^(1|true)$/i.test(process.env.CI ?? "") ? 1 : 0,
    runner: "./scripts/testing/ci-retry-runner.ts",
    // Doubled on Windows, whose runners are about 1.45x slower.
    testTimeout: hostTimeout(20_000),
    hookTimeout: hostTimeout(30_000),
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    // IPv4 explicitly — a bare ::1 bind makes localhost a coin-flip for
    // clients that resolve IPv4 first
    host: "127.0.0.1",
    port: Number(process.env.OMB_UI_PORT) || 5199,
    // packager output lands inside the repo — its HTML files must never
    // trigger dev full-page reloads
    watch: {
      ignored: ["**/release/**", "**/build/**", "**/dist/**", "**/electron/resources/**"],
    },
    // the harness server owns every provider process; the app only ever
    // talks to /api — clients hold no transports
    proxy: {
      "/api": {
        ws: true,
        target: `http://127.0.0.1:${process.env.OMB_PORT || process.env.OGB_PORT || 8799}`,
      },
      "/.well-known/openmausbot/environment": {
        target: `http://127.0.0.1:${process.env.OMB_PORT || process.env.OGB_PORT || 8799}`,
      },
    },
  },
});
