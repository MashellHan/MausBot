import type { InlineConfig } from "vite";

/** Vite 8 Rolldown overrides that preserve React component names for bench-desktop profiling builds. */
export function profilingBuildOverrides(): InlineConfig {
  return {
    resolve: {
      alias: [{ find: /^react-dom\/client$/, replacement: "react-dom/profiling" }],
    },
    build: {
      rolldownOptions: {
        output: {
          keepNames: true,
          minify: {
            compress: { keepNames: { function: true, class: true } },
            mangle: { keepNames: true },
          },
        },
      },
    },
  };
}
