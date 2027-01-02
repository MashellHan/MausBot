// Which file of the built page each module goes into.
import { posix as pathPosix } from "node:path";
import type { Plugin, Rolldown } from "vite";

type ModuleInfo = (id: string) => Rolldown.ModuleInfo | null;

const LIBRARIES: ReadonlyArray<readonly [file: string, packages: RegExp]> = [
  ["vendor-react", /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/],
  ["vendor-icons", /[\\/]node_modules[\\/]lucide-react[\\/]/],
  ["vendor-markdown", /[\\/]node_modules[\\/](react-markdown|unified|vfile)[\\/]/],
];
/** Loaded only when a page of the app needs them. */
const LAZY_LIBRARIES: ReadonlyArray<readonly [file: string, packages: RegExp]> = [
  ["vendor-ag-grid", /[\\/]node_modules[\\/]ag-grid-(community|react)[\\/]/],
  ["vendor-codemirror", /[\\/]node_modules[\\/](codemirror|@codemirror|@lezer)[\\/]/],
  ["vendor-novnc", /[\\/]node_modules[\\/]@novnc[\\/]/],
];
const VIRTUAL_LOCALE_BOOT_PREFIX = "\0virtual:locale-boot/";
const VIRTUAL_LOCALE_CORE_PREFIX = "\0virtual:locale-core/";
const VIRTUAL_LOCALE_REST_PREFIX = "\0virtual:locale-rest/";
const ENGLISH_FULL_FILE = "src/locales/en.json";
/** Lists of all that the app opens on demand. A small page has them whole and draws next to nothing of them. */
const APP_LISTS = /[\\/]src[\\/]components[\\/]lazy-[a-z]+\.tsx$/;
const RESOLVE_SUFFIXES = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.mts",
  "/index.js",
  "/index.jsx",
  "/index.mjs",
] as const;

const toPosix = (id: string) => id.replaceAll("\\", "/");
const isAt = (id: string, path: string) => toPosix(id).endsWith(`/${path}`);
const stripComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");

function resolveRelativeSpecCandidates(importerId: string, specifier: string): Set<string> | null {
  const cleanSpec = toPosix(specifier);
  if (!cleanSpec.startsWith(".") && !cleanSpec.startsWith("/")) return null;
  // Use pathPosix.join rather than resolve so Windows drive prefixes (e.g. C:/repo/src) never gain a leading "/".
  const base = cleanSpec.startsWith("/")
    ? pathPosix.normalize(cleanSpec)
    : pathPosix.join(pathPosix.dirname(toPosix(importerId)), cleanSpec);
  const candidates = new Set<string>();
  for (const suffix of RESOLVE_SUFFIXES) candidates.add(`${base}${suffix}`);
  return candidates;
}

interface GraphCache {
  info: ModuleInfo;
  importedIds: (module: Rolldown.ModuleInfo) => readonly string[];
}

function createGraphCache(rawInfo: ModuleInfo): GraphCache {
  const infoCache = new Map<string, Rolldown.ModuleInfo | null>();
  const info: ModuleInfo = (id) => {
    let cached = infoCache.get(id);
    if (cached === undefined) {
      cached = rawInfo(id);
      infoCache.set(id, cached);
    }
    return cached;
  };

  // Cache parsed named imports/re-exports per importer so barrel checks stay O(N).
  const importerNamesCache = new Map<string, Set<string> | null>();
  const getImporterNames = (importerId: string): Set<string> | null => {
    let cached = importerNamesCache.get(importerId);
    if (cached !== undefined) return cached;
    const rawCode = info(importerId)?.code;
    if (!rawCode) {
      importerNamesCache.set(importerId, null);
      return null;
    }
    const cleanCode = stripComments(rawCode);
    if (/\bimport\s*\*\s*as\b|\bexport\s*\*/.test(cleanCode)) {
      importerNamesCache.set(importerId, null);
      return null;
    }
    const names = new Set<string>();
    for (const m of cleanCode.matchAll(/\b(?:import|export)\s*\{([^}]+)\}\s*from\s*["'][^"']+["']/g)) {
      for (const part of m[1]!.split(",")) {
        const cleaned = part.trim().replace(/^type\s+/, "");
        const name = cleaned.split(/\s+as\s+/)[0]?.trim();
        if (name) names.add(name);
      }
    }
    importerNamesCache.set(importerId, names);
    return names;
  };

  // Rolldown's ModuleInfo omits Rollup's isIncluded/exportedBindings flags; filter pure named re-export
  // barrels in app code so unused re-exported subtrees stay lazy instead of pulling into entry chunks.
  const targetsCache = new Map<string, readonly string[]>();
  const importedIds = (module: Rolldown.ModuleInfo): readonly string[] => {
    const cached = targetsCache.get(module.id);
    if (cached) return cached;
    let targets: readonly string[] = module.importedIds;
    const rawCode = module.code;
    if (rawCode && !module.id.includes("node_modules") && module.importers.length > 0 && module.importedIds.length > 1) {
      const cleanCode = stripComments(rawCode);
      const stripped = cleanCode
        .replace(/\bexport\s*\{[^}]+\}\s*from\s*["'][^"']+["']\s*;?/g, "")
        .trim();
      if (stripped.length === 0) {
        const reexports = [...cleanCode.matchAll(/\bexport\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/g)];
        if (reexports.length > 0) {
          const allImported = new Set<string>();
          let wildcard = false;
          for (const imp of module.importers) {
            const names = getImporterNames(imp);
            if (!names) {
              wildcard = true;
              break;
            }
            for (const name of names) allImported.add(name);
          }
          if (!wildcard) {
            const unusedTargets = new Set<string>();
            for (const [, names, spec] of reexports) {
              const exported = names!
                .split(",")
                .map((part) => {
                  const pieces = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
                  return (pieces[1] ?? pieces[0])?.trim() ?? "";
                })
                .filter(Boolean);
              if (exported.length > 0 && exported.every((name) => !allImported.has(name))) {
                const resolved = resolveRelativeSpecCandidates(module.id, spec!);
                if (resolved) {
                  for (const candidate of resolved) unusedTargets.add(candidate);
                }
              }
            }
            if (unusedTargets.size > 0) {
              targets = module.importedIds.filter((targetId) => !unusedTargets.has(toPosix(targetId)));
            }
          }
        }
      }
    }
    targetsCache.set(module.id, targets);
    return targets;
  };

  return { info, importedIds };
}

function follow(roots: readonly string[], graph: GraphCache, next: (module: Rolldown.ModuleInfo) => readonly string[]): Set<string> {
  const seen = new Set<string>(), left = [...roots];
  for (let id = left.pop(); id !== undefined; id = left.pop()) {
    const module = graph.info(id);
    if (seen.has(id) || !module) continue;
    seen.add(id);
    left.push(...next(module));
  }
  return seen;
}
const loadedWith = (roots: readonly string[], graph: GraphCache) => follow(roots, graph, graph.importedIds);

/** What the built page opens with, by the module each start begins at. A crash report names a file by this name. */
export interface PageStarts { app: Record<string, string>; pages: Record<string, string> }
export const PAGE_STARTS: PageStarts = {
  app: { App: "src/App.tsx" },
  /** Pages that begin without the app. */
  pages: { index: "index.html", rail: "rail.html" },
};

interface Start { name: string; page: boolean; modules: Set<string>; /** What a start opens later. */ later: Set<string> }

/** Null in a build of other pages. */
function startsOf({ app, pages }: PageStarts, ids: readonly string[], graph: GraphCache): { appRoots: Set<string>; entryIds: Set<string>; starts: Start[]; opens: (id: string) => string[] } | null {
  const rootsAt = (path: string) => ids.filter((id) => isAt(id, path));
  const appRoots = new Set(Object.values(app).flatMap(rootsAt));
  const entryIds = new Set<string>();
  const opens = (id: string) => (APP_LISTS.test(id) ? [] : graph.info(id)!.dynamicallyImportedIds.filter((part) => !appRoots.has(part)));
  const withoutApp = Object.entries(pages).map(([name, path]): Start => {
    const roots = rootsAt(path);
    for (const root of roots) {
      entryIds.add(root);
      if (root.endsWith(".html")) for (const next of graph.info(root)?.importedIds ?? []) entryIds.add(next);
    }
    const modules = loadedWith(roots, graph);
    return { name, page: true, modules, later: follow([...modules].flatMap(opens), graph, (module) => [...graph.importedIds(module), ...opens(module.id)]) };
  });
  const apart = new Set(withoutApp.flatMap(({ later }) => [...later]));
  const starts = [
    ...Object.entries(app).map(([name, path]): Start => {
      const modules = withSmallShared(loadedWith(rootsAt(path), graph), apart, graph);
      const later = follow(
        [...modules].flatMap((id) => graph.info(id)!.dynamicallyImportedIds),
        graph,
        (module) => [...graph.importedIds(module), ...module.dynamicallyImportedIds],
      );
      return { name, page: false, modules, later };
    }),
    ...withoutApp,
  ];
  return starts.every(({ modules }) => modules.size > 0) ? { appRoots, entryIds, starts, opens } : null;
}

const SMALL = 20_000;
/** The app's start with the small pieces that several of its on-demand parts share: as files of their own, one settings
 * page would ask for thirty. Those `apart` are also opened without the app. */
function withSmallShared(start: Set<string>, apart: Set<string>, graph: GraphCache): Set<string> {
  const own = (id: string) => !id.includes("node_modules");
  const everything = follow([...start], graph, (module) => [...graph.importedIds(module), ...(own(module.id) ? module.dynamicallyImportedIds.filter(own) : [])]);
  const parts = new Set([...everything].filter(own).flatMap((id) => graph.info(id)!.dynamicallyImportedIds.filter((part) => own(part) && !start.has(part))));
  const usedBy = new Map<string, string[]>();
  for (const part of parts) for (const id of loadedWith([part], graph)) if (!start.has(id) && !apart.has(id) && !parts.has(id)) usedBy.set(id, [...(usedBy.get(id) ?? []), part]);
  const pieces = Map.groupBy([...usedBy.keys()].filter((id) => usedBy.get(id)!.length > 1), (id) => usedBy.get(id)!.join());
  const small = new Set([...pieces.values()].filter((piece) => piece.reduce((size, id) => size + (graph.info(id)!.code?.length ?? 0), 0) < SMALL).flat());
  // A piece that needs a larger file stays with it: the start would load that file too.
  const needsMore = (id: string) => graph.importedIds(graph.info(id)!).some((next) => !start.has(next) && !small.has(next) && Boolean(graph.info(next)));
  for (let left = small.size + 1; small.size < left;) {
    left = small.size;
    for (const id of small) if (needsMore(id)) small.delete(id);
  }
  return start.union(small);
}

function plan(at: PageStarts, ids: readonly string[], graph: GraphCache): Map<string, string> {
  const planned = new Map<string, string>();
  const put = (id: string, file: string) => { if (!planned.has(id)) planned.set(id, file); };
  for (const id of ids) {
    if (id.startsWith(VIRTUAL_LOCALE_BOOT_PREFIX)) {
      put(id, `locale-${id.slice(VIRTUAL_LOCALE_BOOT_PREFIX.length)}-boot`);
    } else if (id.startsWith(VIRTUAL_LOCALE_CORE_PREFIX)) {
      put(id, `locale-${id.slice(VIRTUAL_LOCALE_CORE_PREFIX.length)}-core`);
    } else if (id.startsWith(VIRTUAL_LOCALE_REST_PREFIX)) {
      put(id, `locale-${id.slice(VIRTUAL_LOCALE_REST_PREFIX.length)}-rest`);
    } else if (isAt(id, ENGLISH_FULL_FILE)) {
      put(id, "locale-en");
    }
  }
  // With all it needs, or its file and a file of the app would import each other.
  const putLibraries = (libraries: typeof LIBRARIES) => { for (const [file, packages] of libraries) for (const id of loadedWith(ids.filter((id) => packages.test(id)), graph)) put(id, file); };
  putLibraries(LIBRARIES);
  const found = startsOf(at, ids, graph);
  const starts = found?.starts ?? [];
  const entryIds = found?.entryIds ?? new Set<string>();
  const names = (some: Start[]) => some.map(({ name }) => name).join("-");
  for (const id of new Set(starts.flatMap(({ modules }) => [...modules]))) {
    const owners = starts.filter(({ modules }) => modules.has(id));
    const pageOnly = owners.length === 1 && owners[0]!.page && !entryIds.has(id);
    const later = names(starts.filter((start) => start.later.has(id) && (pageOnly || !start.modules.has(id))));
    put(id, names(owners) + (later && `-for-${later}`));
  }
  putLibraries(LAZY_LIBRARIES);
  return planned;
}

/** Chunks that import a page entry chunk (which re-runs that entry's top-level bootstrap side effects). */
function importsOfEntryChunks(at: PageStarts, bundle: Rolldown.OutputBundle, ids: readonly string[], graph: GraphCache): string[] {
  const found = startsOf(at, ids, graph);
  if (!found) return [];
  const entries = new Set(
    Object.values(bundle)
      .filter((file): file is Rolldown.OutputChunk => file.type === "chunk" && file.isEntry && file.moduleIds.some((id) => found.entryIds.has(id)))
      .map((file) => file.fileName),
  );
  const bad: string[] = [];
  for (const file of Object.values(bundle)) {
    if (file.type !== "chunk") continue;
    for (const target of [...file.imports, ...file.dynamicImports]) {
      if (entries.has(target) && target !== file.fileName) bad.push(`${file.fileName} -> ${target}`);
    }
  }
  return bad;
}

/** What pages without the app open, now or later, whose files bring the app along. */
function partsWithTheApp(at: PageStarts, bundle: Rolldown.OutputBundle, ids: readonly string[], graph: GraphCache): string[] {
  const found = startsOf(at, ids, graph);
  if (!found) return [];
  const fileOf = new Map(Object.values(bundle).flatMap((file) => (file.type === "chunk" ? file.moduleIds.map((id) => [id, file.fileName] as const) : [])));
  const bringsApp = (id: string) => {
    const files = new Set([fileOf.get(id)]);
    for (const name of files) {
      const file = name && bundle[name];
      if (!file || file.type !== "chunk") continue;
      if (file.moduleIds.some((module) => found.appRoots.has(module))) return true;
      for (const next of file.imports) files.add(next);
    }
    return false;
  };
  return Object.entries(at.pages).flatMap(([name, path]) => {
    const { modules, later } = found.starts.find((start) => start.name === name)!;
    const opened = new Set([...ids.filter((id) => isAt(id, path)), ...[...modules, ...later].flatMap(found.opens)]);
    return [...opened].filter(bringsApp).map((id) => `${name}: ${id}`);
  });
}

/**
 * Everything a start needs comes in a few files: one for each set of starts that load the same modules at once. Over
 * HTTP/1.1 a browser asks a server for six files at a time, so a hundred small ones are a queue of round trips.
 * What a page without the app opens later has files apart from the app's own, and the build fails if it loads the app.
 */
export function pageFiles(at = PAGE_STARTS): Plugin {
  let planned: Map<string, string> | undefined;
  let graph: GraphCache | undefined;
  let moduleIds: string[] = [];
  return {
    name: "page-files",
    apply: "build",
    buildEnd() {
      moduleIds = [...this.getModuleIds()];
      graph = createGraphCache((id) => this.getModuleInfo(id));
      planned = plan(at, moduleIds, graph);
    },
    outputOptions(options) {
      return {
        ...options,
        codeSplitting: {
          groups: [
            {
              debugName: "page-files",
              name: (id) => planned?.get(id) ?? null,
              // Keep each planned chunk explicit; Rolldown otherwise pulls transitive dependencies into the group.
              includeDependenciesRecursively: false,
            },
          ],
        },
      };
    },
    generateBundle(_options, bundle) {
      const ids = moduleIds.length ? moduleIds : [...this.getModuleIds()];
      const activeGraph = graph ?? createGraphCache((id) => this.getModuleInfo(id));
      const parts = partsWithTheApp(at, bundle, ids, activeGraph);
      if (parts.length) this.error(`These open without the app, but their files load it:\n${parts.join("\n")}`);
      const entryImports = importsOfEntryChunks(at, bundle, ids, activeGraph);
      if (entryImports.length) this.error(`Chunks must not import a page entry chunk:\n${entryImports.join("\n")}`);
    },
  };
}
