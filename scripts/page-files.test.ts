import { existsSync } from "node:fs";

import { build, type Plugin, type Rolldown } from "vite";
import { describe, expect, it } from "vitest";

import { crashArea } from "../src/lib/crash-area.ts";
import { PAGE_STARTS, pageFiles } from "./page-files.ts";

const STARTS = { app: { App: "src/App.tsx" }, pages: { index: "src/main.tsx", rail: "src/rail.tsx" } };
const say = (what: string) => `globalThis.said = (globalThis.said ?? "") + ${JSON.stringify(what)};`;
const MODULES: Record<string, string> = {
  "/src/main.tsx": `import "/src/skin.ts"; import "/src/pair.tsx"; import("/src/App.tsx"); import("/src/window.tsx"); ${say("main")}`,
  "/src/window.tsx": `import "/src/chat.tsx"; import "/src/frame.tsx"; ${say("window")}`,
  "/src/frame.tsx": say("frame"),
  "/src/pair.tsx": say("pair"),
  "/src/skin.ts": say("skin"),
  "/src/App.tsx": `import "/src/skin.ts"; import "/src/chat.tsx"; import "/src/avatar.tsx"; import "/src/frame.tsx"; import "/src/menu.tsx"; import("/src/settings.tsx"); import("/src/people.tsx"); import("/src/report.tsx"); import("/src/places-rail.tsx"); ${say("app")}`,
  "/src/places-rail.tsx": `export const placesRail = "places-rail"; ${say("places-rail")}`,
  "/src/report.tsx": `import "/src/table.tsx"; ${say("report")}`,
  "/src/people.tsx": `import "/src/row.tsx"; import "/src/table.tsx"; ${say("people")}`,
  "/src/row.tsx": say("row"),
  "/src/table.tsx": say("table".repeat(5_000)),
  "/src/menu.tsx": say("menu"),
  "/src/chat.tsx": `import "/x/node_modules/react-markdown/index.js"; import { bold } from "/src/words.ts"; globalThis.show = (text) => text.includes("$") ? import("/src/math.ts").then((math) => math.typeset(text)) : bold(text);`,
  "/src/avatar.tsx": say("avatar"),
  "/src/words.ts": `export { bold } from "/src/bold.ts"; export { formula } from "/src/formula.ts";`,
  "/src/bold.ts": `export const bold = (text) => "<b>" + text + "</b>";`,
  "/src/formula.ts": `import { typeset } from "/src/math.ts"; export const formula = (text) => typeset(text);`,
  "/src/math.ts": `export const typeset = (text) => "<math>" + text + "</math>";`,
  "/src/settings.tsx": `import "/src/avatar.tsx"; import "/src/pair.tsx"; import "/src/row.tsx"; import "/src/table.tsx"; ${say("settings")}`,
  "/src/rail.tsx": `import "/src/skin.ts"; import "/src/avatar.tsx"; import { placesRail } from "/src/places-rail.tsx"; globalThis.railPlace = placesRail; ${say("rail")}`,
  "/x/node_modules/react-markdown/index.js": `import "/x/node_modules/react/index.js"; import "/x/node_modules/comma/index.js"; ${say("markdown")}`,
  "/x/node_modules/react/index.js": say("react"),
  "/x/node_modules/comma/index.js": say("comma"),
};

/** The files a build makes, each with the files it loads at once and the modules whose code is in it. */
async function filesOf(input: Record<string, string>, more: Plugin[] = [], overrides: Record<string, string> = {}) {
  const modules = { ...MODULES, ...overrides };
  const resolveVirtual = (id: string, importer?: string) => {
    if (id in modules) return id;
    if (importer && id.startsWith(".")) {
      const dir = importer.slice(0, importer.lastIndexOf("/") + 1);
      const base = new URL(id, `file://${dir}`).pathname;
      for (const suffix of ["", ".ts", ".tsx", "/index.ts"]) {
        if (`${base}${suffix}` in modules) return `${base}${suffix}`;
      }
    }
    return null;
  };
  const { output } = await build({
    configFile: false, logLevel: "silent",
    plugins: [{ name: "modules", enforce: "pre", resolveId: resolveVirtual, load: (id) => modules[id] ?? null }, pageFiles(STARTS), ...more],
    build: {
      write: false, minify: false, modulePreload: false,
      rolldownOptions: { input, output: { chunkFileNames: "[name].js", entryFileNames: "[name].js" } },
    },
  }) as Rolldown.RolldownOutput;
  return Object.fromEntries(output.filter((file) => file.type === "chunk").map((file) => [file.name, { loads: file.imports.map((name) => name.replace(".js", "")).sort(), has: Object.keys(modules).filter((id) => file.modules[id]?.renderedLength).sort() }]));
}

function forceChunk(name: string, targetId: string, chunkName: string): Plugin {
  return {
    name,
    outputOptions(options) {
      const current = typeof options.codeSplitting === "object" && options.codeSplitting ? options.codeSplitting : {};
      const [first, ...rest] = current.groups ?? [];
      const baseName = typeof first?.name === "function" ? first.name : () => null;
      return {
        ...options,
        codeSplitting: {
          ...current,
          groups: [
            { ...first, name: (id, ctx) => (id === targetId ? chunkName : baseName(id, ctx)) },
            ...rest,
          ],
        },
      };
    },
  };
}
const PAGES = { index: "/src/main.tsx", rail: "/src/rail.tsx" };

describe("the files of the built page", () => {
  it("are one for each set of starts that load the same modules", async () => {
    const files = await filesOf(PAGES);
    expect(files.App?.has).toEqual(["/src/App.tsx", "/src/menu.tsx", "/src/row.tsx"]);
    expect(files["App-index-rail"]?.has).toEqual(["/src/skin.ts"]);
    expect(files["App-rail"]?.has).toEqual(["/src/avatar.tsx"]);
    expect(files.index?.has).toEqual(["/src/main.tsx"]);
    expect(files["index-for-App"]?.has).toEqual(["/src/pair.tsx"]);
    expect(files.rail?.has).toEqual(["/src/rail.tsx"]);
    expect(files["rail-for-App"]?.has).toEqual(["/src/places-rail.tsx"]);
    expect(files.settings?.has).toEqual(["/src/settings.tsx"]);
  });

  it("bring small pieces that parts of the app share, and leave larger ones to the parts", async () => {
    const files = await filesOf(PAGES);
    expect(files.App?.has).toContain("/src/row.tsx");
    expect(files.settings?.loads).toContain("table");
    expect(files.table?.has).toEqual(["/src/table.tsx"]);
    expect(files.App?.loads).not.toContain("table");
  });

  it("leave the app out of the sign-in page and the rail", async () => {
    const files = await filesOf(PAGES);
    expect(files.index?.loads).not.toContain("App");
    expect(files.rail?.loads).toEqual(["App-index-rail", "App-rail", "rail-for-App"]);
  });

  it("keep page entry chunks isolated from lazy app chunks", async () => {
    const files = await filesOf(PAGES);
    for (const [name, chunk] of Object.entries(files)) {
      if (name === "index" || name === "rail") continue;
      expect(chunk.loads, `${name} must not import index entry`).not.toContain("index");
      expect(chunk.loads, `${name} must not import rail entry`).not.toContain("rail");
    }
    expect(files.settings?.loads).toContain("index-for-App");
  });

  it("stop the build when any chunk imports a page entry chunk", async () => {
    const glued = forceChunk("glued-entry", "/src/places-rail.tsx", "rail");
    await expect(filesOf(PAGES, [glued])).rejects.toThrow(/must not import a page entry chunk[^]*App\.js -> rail\.js/);
  });

  it("keep what a page without the app opens later apart from the app's own", async () => {
    const files = await filesOf(PAGES);
    expect(files["App-for-index"]?.has).toEqual(["/src/bold.ts", "/src/chat.tsx", "/src/frame.tsx"]);
    expect(files.window?.loads).toContain("App-for-index");
    expect(files.window?.loads).not.toContain("App");
  });

  it("stop the build when such a part loads the app after all", async () => {
    const glued = forceChunk("glued", "/src/frame.tsx", "App");
    await expect(filesOf(PAGES, [glued])).rejects.toThrow(/open without the app[^]*index: \/src\/window\.tsx/);
  });

  it("leave out what only an unused module imports, which stays loaded on demand", async () => {
    const files = await filesOf(PAGES);
    expect(files.math?.has).toEqual(["/src/math.ts"]);
    expect(files.App?.loads).not.toContain("math");
  });

  it("preserve chained re-exports and prune unused extensionless relative barrel targets without colliding on sibling paths", async () => {
    const files = await filesOf(PAGES, [], {
      "/src/chat.tsx": `import "/x/node_modules/react-markdown/index.js"; import { bold } from "/src/words-outer.ts"; globalThis.show = (text) => text.includes("$") ? import("/src/math.ts").then((math) => math.typeset(text)) : bold(text);`,
      "/src/words-outer.ts": `export { bold } from "./words";`,
      "/src/words.ts": `// export { bold } from "./unused-commented";\nexport { bold } from "./bold"; export { formula } from "./formula"; export { helper } from "./nested";`,
      "/src/nested/index.ts": `export const helper = () => "nested";`,
      "/src/other/index.ts": `export const other = () => "other";`,
    });
    expect(files["App-for-index"]?.has).toContain("/src/bold.ts");
    expect(files.math?.has).toEqual(["/src/math.ts"]);
    expect(files.App?.loads).not.toContain("math");
    expect(files["App-for-index"]?.has).not.toContain("/src/formula.ts");
    expect(files["App-for-index"]?.has).not.toContain("/src/nested/index.ts");
  });

  it("keep what a library needs beside it, so it loads nothing of the app", async () => {
    const files = await filesOf(PAGES);
    expect(files["vendor-markdown"]).toEqual({ loads: ["vendor-react"], has: ["/x/node_modules/comma/index.js", "/x/node_modules/react-markdown/index.js"] });
  });

  it("plans dedicated locale-<lang>-core and locale-<lang>-rest chunks for virtual locale modules", async () => {
    const virtualMap: Record<string, string> = {
      "virtual:locale-boot/en": "\0virtual:locale-boot/en",
      "virtual:locale-core/en": "\0virtual:locale-core/en",
      "virtual:locale-core/zh": "\0virtual:locale-core/zh",
      "virtual:locale-rest/en": "\0virtual:locale-rest/en",
    };
    const resolver: Plugin = {
      name: "virtual-locale-test",
      enforce: "pre",
      resolveId: (id) => virtualMap[id] ?? null,
    };
    const files = await filesOf(PAGES, [resolver], {
      "/src/main.tsx": `globalThis.loadEnBoot = () => import("virtual:locale-boot/en"); globalThis.loadEnCore = () => import("virtual:locale-core/en"); globalThis.loadZh = () => import("virtual:locale-core/zh"); globalThis.loadEnRest = () => import("virtual:locale-rest/en"); import("/src/App.tsx"); ${say("main")}`,
      "\0virtual:locale-boot/en": `export default { "pair.title": "Pair" };`,
      "\0virtual:locale-core/en": `export default { "sidebar.nav.apps": "Apps" };`,
      "\0virtual:locale-core/zh": `export default { "sidebar.nav.apps": "应用" };`,
      "\0virtual:locale-rest/en": `export default { "settings.title": "Settings" };`,
    });
    expect(files["locale-en-boot"]?.has).toEqual(["\0virtual:locale-boot/en"]);
    expect(files["locale-en-core"]?.has).toEqual(["\0virtual:locale-core/en"]);
    expect(files["locale-zh-core"]?.has).toEqual(["\0virtual:locale-core/zh"]);
    expect(files["locale-en-rest"]?.has).toEqual(["\0virtual:locale-rest/en"]);
    expect(files.index?.loads).not.toContain("locale-en-boot");
    expect(files.index?.loads).not.toContain("locale-en-core");
    expect(files.index?.loads).not.toContain("locale-en-rest");
    expect(files.index?.loads).not.toContain("locale-zh-core");
  });

  it("stay the page's own in a build of other pages", async () => {
    const files = await filesOf({ preview: "/src/App.tsx" });
    expect(files.preview?.has).toEqual(["/src/App.tsx", "/src/avatar.tsx", "/src/bold.ts", "/src/chat.tsx", "/src/frame.tsx", "/src/menu.tsx", "/src/skin.ts"]);
    expect(Object.keys(files)).toContain("vendor-markdown");
  });
});

describe("the starts of the built page", () => {
  it.each(Object.entries({ ...PAGE_STARTS.app, ...PAGE_STARTS.pages }))("%s begins at a file of the repo", (_name, path) => {
    expect(existsSync(new URL(`../${path}`, import.meta.url))).toBe(true);
  });

  it.each(["App", "index", "rail"])("%s is a name a crash report knows", (name) => {
    expect(Object.keys({ ...PAGE_STARTS.app, ...PAGE_STARTS.pages })).toContain(name);
    expect(crashArea(`\n    at Xt (http://127.0.0.1:8799/assets/${name}-Bq3x_9aZ.js:3:1204)`)).toBe(name);
  });

  it("leave a crash in a file they share to the component around it", () => {
    expect(crashArea("\n    at Xt (http://127.0.0.1:8799/assets/App-rail-Bq3x_9aZ.js:3:1204)\n    at Ve (http://127.0.0.1:8799/assets/SettingsModal-BM6OOWwA.js:12:345)")).toBe("SettingsModal");
  });
});
