import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireLocalTestSlot } from "./local-concurrency.mjs";

const compiler = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
export const TYPECHECK_CONFIGS = {
  ui: "tsconfig.json",
  server: "tsconfig.server.json",
  "phone-protocol": "packages/phone-protocol/tsconfig.json",
};

const SERVER_TS_PREFIXES = ["server/", "companion/", "enterprise/", "connector/"];
const UI_TS_PREFIXES = ["src/"];
const PHONE_PROTOCOL_PREFIXES = ["packages/phone-protocol/"];
const SHARED_TS_PREFIXES = ["shared/"];
const TS_CODE_EXT = /\.[cm]?[jt]sx?$/;

/** Map a list of changed repo-relative paths to the minimal TypeScript projects that validate them. */
export function typecheckProjectsForFiles(files) {
  const selected = new Set();
  for (const raw of files) {
    if (typeof raw !== "string" || !raw) continue;
    const file = raw.replace(/\\/g, "/");
    if (file === "tsconfig.json" || file === "vite.config.ts" || file === "electron/desktop-notifications.d.mts") {
      selected.add("ui");
      continue;
    }
    if (file === "tsconfig.server.json") {
      selected.add("server");
      continue;
    }
    if (file === "packages/phone-protocol/tsconfig.json") {
      selected.add("phone-protocol");
      continue;
    }
    if (file === "package.json" || file === "pnpm-lock.yaml") {
      selected.add("ui");
      selected.add("server");
      selected.add("phone-protocol");
      continue;
    }
    if (!TS_CODE_EXT.test(file) && !file.endsWith(".json")) continue;
    if (PHONE_PROTOCOL_PREFIXES.some((prefix) => file.startsWith(prefix))) {
      selected.add("phone-protocol");
      selected.add("server");
      continue;
    }
    if (SHARED_TS_PREFIXES.some((prefix) => file.startsWith(prefix))) {
      selected.add("ui");
      selected.add("server");
      continue;
    }
    if (UI_TS_PREFIXES.some((prefix) => file.startsWith(prefix))) {
      selected.add("ui");
      continue;
    }
    if (SERVER_TS_PREFIXES.some((prefix) => file.startsWith(prefix))) {
      selected.add("server");
      continue;
    }
    if (file.startsWith("electron/") && file.endsWith(".d.mts")) {
      selected.add("ui");
    }
  }
  return Object.keys(TYPECHECK_CONFIGS).filter((name) => selected.has(name));
}

function changedFilesAgainst(base, cwd) {
  if (!base || base.startsWith("-")) throw new Error("Invalid base revision");
  const git = (args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const nul = (value) => (value ? value.replace(/\0$/, "").split("\0") : []);
  const head = git(["rev-parse", "HEAD"]).trim();
  const mergeBase = git(["merge-base", base, head]).trim();
  const diffFiles = nul(git(["diff", "--name-only", "--no-renames", "-z", mergeBase, "--"]));
  const untracked = nul(git(["ls-files", "--others", "--exclude-standard", "-z"]));
  return [...new Set([...diffFiles, ...untracked])].sort();
}

export function parseTypecheckArgs(argv, env = process.env) {
  const ci = Boolean(env.CI && env.CI !== "false");
  const incremental = env.OMB_TYPECHECK_INCREMENTAL === "1" && !argv.includes("--fresh");
  let fresh = ci && !incremental;
  let changed = false;
  let base = "origin/main";
  const explicitProjects = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--fresh") fresh = true;
    else if (argv[i] === "--changed") changed = true;
    else if (argv[i] === "--base" && argv[i + 1]) base = argv[++i];
    else if (argv[i] === "--project" && Object.hasOwn(TYPECHECK_CONFIGS, argv[i + 1])) explicitProjects.push(argv[++i]);
    else throw new Error("Use typecheck [--project ui|server|phone-protocol] [--changed [--base rev]] [--fresh]");
  }
  if (changed && explicitProjects.length > 0) {
    throw new Error("Cannot combine --changed with --project");
  }
  return { ci, fresh, changed, base, explicitProjects };
}

function runProjectCheck(project, { directory, fresh, cwd }) {
  const state = join(directory, `${project}.tsbuildinfo`);
  if (fresh) rmSync(state, { force: true });
  const started = Date.now();
  return new Promise((resolveExit) => {
    const child = spawn(process.execPath, [compiler, "--project", TYPECHECK_CONFIGS[project],
      "--incremental", "--tsBuildInfoFile", state], { cwd, stdio: "inherit" });
    child.once("error", (error) => console.error(error.message));
    child.once("close", (code) => {
      const exitCode = code !== null && code >= 0 ? code : 1;
      console.log(`Typecheck ${project}: ${((Date.now() - started) / 1000).toFixed(1)}s; ${fresh ? "fresh" : "incremental"}; exit ${exitCode}`);
      resolveExit(exitCode);
    });
  });
}

async function main() {
  const cwd = process.cwd();
  const { ci, fresh, changed, base, explicitProjects } = parseTypecheckArgs(process.argv.slice(2), process.env);
  let projects;
  if (changed) {
    const files = changedFilesAgainst(base, cwd);
    projects = typecheckProjectsForFiles(files);
    if (projects.length === 0) {
      console.log(`Typecheck --changed (${base}): 0 affected TypeScript projects; exit 0`);
      return;
    }
  } else if (explicitProjects.length > 0) {
    projects = [...new Set(explicitProjects)];
  } else {
    projects = Object.keys(TYPECHECK_CONFIGS);
  }

  const directory = join(cwd, ".omb-scratch", "typecheck");
  mkdirSync(directory, { recursive: true });

  if (ci) {
    const results = await Promise.all(projects.map((project) => runProjectCheck(project, { directory, fresh, cwd })));
    process.exitCode = results.find((code) => code !== 0) ?? 0;
    return;
  }

  const slot = acquireLocalTestSlot({
    label: `typecheck:${projects.join(",")}`,
    cwd,
    detectBuildProcess: process.env.OMB_LOCAL_LOCK_DIR ? () => false : undefined,
  });
  try {
    for (const project of projects) {
      const code = await runProjectCheck(project, { directory, fresh, cwd });
      if (code !== 0) {
        process.exitCode = code;
        break;
      }
    }
  } finally {
    slot.release();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
