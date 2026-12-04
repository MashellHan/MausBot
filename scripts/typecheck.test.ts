import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseTypecheckArgs, typecheckProjectsForFiles } from "./typecheck.mjs";

describe("typecheck project selection & args", () => {
  it("maps changed paths to only the affected TypeScript projects", () => {
    expect(typecheckProjectsForFiles(["README.md", "docs/ci.md"])).toEqual([]);
    expect(typecheckProjectsForFiles(["src/lib/notify.test.ts"])).toEqual(["ui"]);
    expect(typecheckProjectsForFiles(["server/web-push.ts"])).toEqual(["server"]);
    expect(typecheckProjectsForFiles(["shared/wire.ts"])).toEqual(["ui", "server"]);
    expect(typecheckProjectsForFiles(["packages/phone-protocol/src/index.ts"])).toEqual(["server", "phone-protocol"]);
    expect(typecheckProjectsForFiles(["electron/desktop-notifications.d.mts"])).toEqual(["ui"]);
    expect(typecheckProjectsForFiles(["package.json"])).toEqual(["ui", "server", "phone-protocol"]);
  });

  it("parses --changed, --base, --project, and --fresh options", () => {
    expect(parseTypecheckArgs(["--changed"], {})).toEqual({
      ci: false, fresh: false, changed: true, base: "origin/main", explicitProjects: [],
    });
    expect(parseTypecheckArgs(["--changed", "--base", "HEAD~1"], {})).toEqual({
      ci: false, fresh: false, changed: true, base: "HEAD~1", explicitProjects: [],
    });
    expect(parseTypecheckArgs(["--project", "ui", "--project", "server"], {})).toEqual({
      ci: false, fresh: false, changed: false, base: "origin/main", explicitProjects: ["ui", "server"],
    });
    expect(() => parseTypecheckArgs(["--changed", "--project", "ui"], {})).toThrow(/Cannot combine/);
  });
});

it("rechecks changed source and imported types while keeping independent compiler state for each project", () => {
  const root = mkdtempSync(join(tmpdir(), "mausbot-typecheck-"));
  const lockDir = mkdtempSync(join(tmpdir(), "mausbot-typecheck-locks-"));
  const script = fileURLToPath(new URL("./typecheck.mjs", import.meta.url));
  const run = (ci = "", args: string[] = []) => spawnSync(process.execPath, [script, ...args], {
    cwd: root, encoding: "utf8", env: { ...process.env, CI: ci, OMB_LOCAL_LOCK_DIR: lockDir },
  });
  const write = (file: string, value: string) => writeFileSync(join(root, file), value);
  try {
    const options = { strict: true, noEmit: true, types: [], target: "ES2023", module: "ESNext", moduleResolution: "bundler", skipLibCheck: true };
    write("tsconfig.json", JSON.stringify({ compilerOptions: options, files: ["ui.ts"] }));
    write("tsconfig.server.json", JSON.stringify({ compilerOptions: options, files: ["server.ts"] }));
    mkdirSync(join(root, "packages/phone-protocol"), { recursive: true });
    write("packages/phone-protocol/tsconfig.json", JSON.stringify({ compilerOptions: options, files: ["phone.ts"] }));
    write("packages/phone-protocol/phone.ts", "export const version: number = 1;\n");
    write("ui.ts", "export const value: number = 1;\n");
    write("model.ts", "export type Count = number;\n");
    write("server.ts", "import type { Count } from './model'; export const count: Count = 1;\n");
    const cold = run();
    expect(cold.status, cold.stdout + cold.stderr).toBe(0);
    for (const project of ["ui", "server", "phone-protocol"]) {
      const state = JSON.parse(readFileSync(join(root, ".omb-scratch/typecheck", `${project}.tsbuildinfo`), "utf8"));
      expect(state.fileNames.length).toBeGreaterThan(0);
    }
    const warm = run();
    expect(warm.status, warm.stdout + warm.stderr).toBe(0);
    expect(warm.stdout).toContain("Typecheck server:");
    write("ui.ts", "export const value: number = 'wrong';\n");
    const brokenUi = run();
    expect(brokenUi.status).toBe(1);
    expect(brokenUi.stdout).toContain("TS2322");
    write("ui.ts", "export const value: number = 1;\n");
    write("model.ts", "export type Count = string;\n");
    const brokenImport = run();
    expect(brokenImport.status).toBe(1);
    expect(brokenImport.stdout).toContain("server.ts");
    write("model.ts", "export type Count = number;\n");
    const recovered = run("true");
    expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
    expect(recovered.stdout.match(/fresh/g)).toHaveLength(3);
    for (const project of ["ui", "server", "phone-protocol"]) {
      const selected = run("true", ["--project", project, "--fresh"]);
      expect(selected.status, selected.stdout + selected.stderr).toBe(0);
      expect(selected.stdout).toContain(`Typecheck ${project}:`);
      expect(selected.stdout).not.toContain(`Typecheck ${project === "ui" ? "server" : "ui"}:`);
      expect(selected.stdout).toContain("fresh; exit 0");
    }
    write("ui.ts", "export const value: number = 'wrong';\n");
    write("model.ts", "export type Count = string;\n");
    write("packages/phone-protocol/phone.ts", "export const version: number = 'wrong';\n");
    const bothBroken = run("true");
    expect(bothBroken.status).toBe(1);
    expect(bothBroken.stdout).toContain("ui.ts");
    expect(bothBroken.stdout).toContain("server.ts");
    expect(bothBroken.stdout).toContain("phone.ts");
    expect(bothBroken.stdout.match(/fresh; exit 1/g)).toHaveLength(3);

    write("ui.ts", "export const value: number = 1;\n");
    write("model.ts", "export type Count = number;\n");
    write("packages/phone-protocol/phone.ts", "export const version: number = 1;\n");
    const ciIncremental = spawnSync(process.execPath, [script], {
      cwd: root, encoding: "utf8", env: { ...process.env, CI: "true", OMB_TYPECHECK_INCREMENTAL: "1" },
    });
    expect(ciIncremental.status, ciIncremental.stdout + ciIncremental.stderr).toBe(0);
    expect(ciIncremental.stdout).not.toContain("fresh; exit");
    const ciForcedFresh = spawnSync(process.execPath, [script, "--fresh"], {
      cwd: root, encoding: "utf8", env: { ...process.env, CI: "true", OMB_TYPECHECK_INCREMENTAL: "1" },
    });
    expect(ciForcedFresh.status, ciForcedFresh.stdout + ciForcedFresh.stderr).toBe(0);
    expect(ciForcedFresh.stdout.match(/fresh; exit 0/g)).toHaveLength(3);

    // --changed runs only the projects touched since --base and skips cleanly when only docs changed.
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "commit.gpgsign", "false");
    write(".gitignore", ".omb-scratch\n");
    mkdirSync(join(root, "src"), { recursive: true });
    write("src/app.ts", "export const ok = true;\n");
    git("add", ".");
    git("commit", "-qm", "base");
    write("README.md", "docs only\n");
    const docsOnly = run("", ["--changed", "--base", "HEAD"]);
    expect(docsOnly.status, docsOnly.stdout + docsOnly.stderr).toBe(0);
    expect(docsOnly.stdout).toContain("0 affected TypeScript projects");
    write("src/app.ts", "export const ok = false;\n");
    const uiChanged = run("", ["--changed", "--base", "HEAD"]);
    expect(uiChanged.status, uiChanged.stdout + uiChanged.stderr).toBe(0);
    expect(uiChanged.stdout).toContain("Typecheck ui:");
    expect(uiChanged.stdout).not.toContain("Typecheck server:");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(lockDir, { recursive: true, force: true });
  }
}, 30_000);
