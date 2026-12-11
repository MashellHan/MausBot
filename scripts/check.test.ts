import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ciOutputs, FULL_SCOPE, readCheckPolicy, selectCheckPlan, selectCiScope } from "./ci-scope.mjs";
import { localChange, localVitestWorkers } from "./check.mjs";
import { holdsFor } from "./qa/contracts.mjs";

const policy = JSON.parse(readFileSync("scripts/testing/check-policy.json", "utf8"));
const allCore = [...policy.core, ...(policy.serverCore ?? [])].sort();
const admitted = { ...policy, areas: policy.areas.map((area: object) => ({ ...area, admitted: true })) };
const temporary: string[] = [];
afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const plan = (files: string[], options: object = {}) => selectCheckPlan({ files, policy: admitted, mode: "tiered", qa: { healthy: true, blockedAreas: [] }, ...options });

describe("shared local and CI check policy", () => {
  it("bounds local ready workers by CPU, memory and load average while edit stays serial", () => {
    const gib = 1024 ** 3;
    expect(localVitestWorkers("edit", 10, 24 * gib, 0)).toBe(1);
    expect(localVitestWorkers("ready", 10, 24 * gib, 0)).toBe(4);
    expect(localVitestWorkers("ready", 10, 24 * gib, 12)).toBe(2);
    expect(localVitestWorkers("ready", 10, 24 * gib, 25)).toBe(1);
    expect(localVitestWorkers("ready", 4, 8 * gib, 0)).toBe(2);
    expect(localVitestWorkers("ready", 2, 4 * gib, 0)).toBe(1);
  });

  it("keeps pilot areas in shadow until admitted and health permits reduction", () => {
    expect(readCheckPolicy()).toEqual(policy);
    const files = ["src/components/LocalUsagePanel.tsx"];
    expect(plan(files, { policy }).reduced).toBe(false);
    for (const mode of ["legacy", "shadow"]) expect(plan(files, { mode }).scope).toEqual(selectCiScope(files));
    const selected = plan(files);
    expect(selected.reduced).toBe(true);
    expect(selected.core).toEqual(expect.arrayContaining(policy.core));
    expect(selected.core).toContain("scripts/testing/local-dashboard-ui.e2e.test.ts");
    expect(ciOutputs(selected.scope, ["ubuntu-latest"]).vitest_matrix.include).toEqual([
      expect.objectContaining({ part: "core + affected", shards: 1, files: selected.core.join(" "), workers: 4 }),
    ]);
    for (const qa of [{ healthy: false }, { healthy: true, blockedAreas: ["usage"] }, { healthy: true, blockedAreas: ["global"] }]) {
      expect(plan(files, { qa }).scope).toEqual(selectCiScope(files));
    }
    expect(plan(files, { qa: { healthy: true, blockedAreas: ["agents"] } }).reduced).toBe(true);
  });

  it("selects the fixed core and at most four affected tests for an ordinary PR in every rollout mode", () => {
    for (const mode of ["legacy", "shadow", "tiered"]) {
      const selected = plan(["src/components/AgentTown.tsx"], { policy, mode, fastPr: true });
      expect(selected).toMatchObject({ fast: true, full: false, reduced: false, candidate: false, admitted: false });
      expect(selected.scope).toEqual({ areas: ["web"], checks: ["build"], files: selected.fastFiles });
      expect(selected.fastFiles).toEqual(expect.arrayContaining(policy.core));
      expect(selected.fastFiles.filter((file: string) => !policy.core.includes(file))).toHaveLength(4);
      expect(selected.deferred).toEqual(["scripts/testing/local-dashboard-ui.e2e.test.ts"]);
      expect(selected.fastFiles).not.toContain(selected.deferred[0]);
    }
    const sensitive = plan(["server/request-auth.ts"], { policy, fastPr: true });
    expect(sensitive.scope.checks).toEqual(["build"]);
    expect(sensitive.holdAreas).toEqual(["global"]);
  });

  it("defers Electron and real-browser fixtures without dropping the fixed core", () => {
    const expensive = ["electron/updater-handoff.electron.test.mjs", "server/browser/cdp/s4-identity.e2e.test.ts"];
    const selected = plan(expensive, { policy, fastPr: true });
    expect(selected.fastFiles).toEqual(allCore);
    expect(selected.deferred).toEqual(expensive.sort());
  });

  it("runs broker tests in their own lane without counting them as root Vitest coverage", () => {
    const broker = "infra/cloudflare/composio-broker/src/app-events.test.ts";
    const portable = "server/forwarded-json.e2e.test.ts";
    const selected = plan([broker, portable], { policy, fastPr: true });
    expect(selected.fastFiles).toEqual([...allCore, portable].sort());
    expect(selected.deferred).toEqual([]);
    for (const files of [selected.edit, selected.ready, selected.core]) expect(files).not.toContain(broker);
    expect(plan(["infra/cloudflare/composio-broker/src/triggers.ts"], { policy, fastPr: true }).fastFiles)
      .toEqual([...policy.core].sort());
    expect(selected.scope.checks).toEqual(["build", "control-plane"]);
    expect(ciOutputs(selected.scope, ["ubuntu-latest"]).jobs).toEqual(["control-plane"]);
    expect(plan(["infra/cloudflare/composio-broker/src/triggers.ts"], { policy, fastPr: true }).scope.checks)
      .toEqual(["build", "control-plane"]);
    const broad = plan([broker, portable, "unknown/runtime.conf"], { policy, fastPr: true });
    expect(broad.areas).toEqual(["everything"]);
    expect(broad.scope.checks).toEqual(["build", "control-plane"]);
    expect(broad.fastFiles).toEqual([...allCore, portable].sort());
    for (const extra of ["package.json", "unknown/runtime.conf"]) {
      const sourceOnly = plan(["infra/cloudflare/composio-broker/src/triggers.ts", extra], { policy, fastPr: true });
      expect(sourceOnly.areas).toEqual(["everything"]);
      expect(sourceOnly.scope.checks).toEqual(["build", "control-plane"]);
      expect(sourceOnly.fastFiles).toEqual(allCore);
      expect(ciOutputs(sourceOnly.scope, ["ubuntu-latest"]).jobs).toEqual(["control-plane"]);
      for (const files of [sourceOnly.edit, sourceOnly.ready, sourceOnly.core]) expect(files).not.toContain(broker);
    }
  });

  it("routes Relay's node:test suite away from Vitest while reporting fast deferral", () => {
    const file = "infra/relay/test/fuzz.test.ts";
    const selected = plan([file], { policy, fastPr: true });
    expect(selected.nativeRelay).toBe(true);
    expect(selected.fastFiles).toEqual([...policy.core].sort());
    expect(selected.deferred).toContain(file);
    expect(selected.edit).not.toContain(file);
    expect(selected.ready).not.toContain(file);
    expect(plan(["infra/relay/src/server.ts"], { policy }).nativeRelay).toBe(true);
  });

  it("routes pwa-relay's node:test suite away from Vitest and requires the pwa-relay job on fast PRs", () => {
    const file = "infra/pwa-relay/test/bridge.test.ts";
    const selected = plan([file], { policy, fastPr: true });
    expect(selected.nativePwaRelay).toBe(true);
    expect(selected.scope.checks).toEqual(["build", "pwa-relay"]);
    expect(selected.fastFiles).toEqual([...policy.core].sort());
    expect(selected.deferred).toContain(file);
    expect(selected.edit).not.toContain(file);
    expect(selected.ready).not.toContain(file);
    expect(plan(["infra/pwa-relay/src/bridge.ts"], { policy, fastPr: true }).scope.checks).toEqual(["build", "pwa-relay"]);
  });

  it("keeps a targeted server regression while deferring the whole entrypoint suite", () => {
    const files = ["docs/verification/tailscale.md", "server/forwarded-json.e2e.test.ts", "server/index.ts"];
    const present = (file: string) => file === "server/forwarded-json.e2e.test.ts" || existsSync(file);
    const selected = plan(files, { policy, fastPr: true, present });
    expect(selected.fastFiles).toEqual([...allCore, "server/forwarded-json.e2e.test.ts"].sort());
    expect(selected.deferred).toEqual(["server/index.test.ts"]);
    expect(selected.core).toContain("server/index.test.ts");
    expect(selected.ready).toContain("server/index.test.ts");
    expect(plan(files, { policy, present }).scope).toEqual(selectCiScope(files));
  });

  it("combines affected areas but preserves the broader checks for known new files and deletions", () => {
    const both = plan(["src/components/LocalUsagePanel.tsx", "src/components/AgentTown.tsx"]);
    expect(both.fastAreas).toEqual(["usage", "agents"]);
    expect(both.holdAreas).toEqual(["usage", "agents"]);
    expect(both.core).toContain("src/components/AgentTeamPanel.auth.test.ts");
    for (const files of [["src/new-helper.ts"], ["src/components/LocalUsagePanel.tsx", "src/new-helper.ts"]]) {
      expect(plan(files)).toMatchObject({ full: false, reduced: false, scope: selectCiScope(files) });
    }
    expect(plan(["src/components/LocalUsagePanel.tsx"], { present: (file: string) => file !== "src/components/LocalUsagePanel.tsx" && existsSync(file) }).reduced).toBe(false);
  });

  it("keeps mixed mapped and unmapped changes subject to every affected hold", () => {
    const hold = [{ number: 1, labels: ["qa:p1", "qa:scope:agents"] }];
    const mixed = plan(["src/components/LocalUsagePanel.tsx", "server/local-agent-activity.ts"]);
    expect(mixed.holdAreas).toEqual(["global"]);
    expect(holdsFor(hold, mixed.holdAreas)).toHaveLength(1);
    expect(holdsFor(hold, plan(["src/components/LocalUsagePanel.tsx"]).holdAreas)).toEqual([]);
  });

  it("makes unsafe, mixed sensitive, forced-full and policy changes require all platforms", () => {
    for (const files of [[], ["unknown/runtime.conf"], ["pnpm-lock.yaml"], ["scripts/testing/check-policy.json"], ["src/components/AgentTown.tsx", "server/request-auth.ts"], ["shared/local-dashboard.ts"]]) {
      expect(plan(files).scope).toEqual(FULL_SCOPE);
    }
    expect(plan(["src/components/AgentTown.tsx"], { labels: ["ci:full"] }).full).toBe(true);
    expect(plan(["src/components/AgentTown.tsx"], { labels: ["qa:repair"] }).full).toBe(true);
    expect(plan(["src/components/AgentTown.tsx"], { lines: ['+fetch("/api/private")'] }).full).toBe(true);
    expect(plan(["src/components/AgentTown.tsx"], { lines: ['-authorize(permission)'] }).full).toBe(true);
  });

  it("fails on missing tests and invalid policies without selecting an empty success", () => {
    expect(() => readCheckPolicy(JSON.stringify({ ...policy, core: [] }))).toThrow();
    expect(() => readCheckPolicy(JSON.stringify({ ...policy, core: ["server/missing.test.ts"] }))).toThrow();
    expect(() => readCheckPolicy(JSON.stringify({ ...policy, core: ["a.test.ts;curl bad"] }))).toThrow();
    expect(() => ciOutputs({ checks: ["core-tests"], files: [] }, ["ubuntu-latest"])).toThrow();
    expect(plan(["docs/verification/local-dashboard.md"]).edit).toContain("scripts/testing/verification-docs.test.ts");
  });

  it("includes the merge-base range, both rename sides, staged/unstaged changes and untracked source", () => {
    const directory = mkdtempSync(join(tmpdir(), "mausbot-check-")); temporary.push(directory);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
    git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid"); git("config", "commit.gpgsign", "false");
    mkdirSync(join(directory, "src"));
    writeFileSync(join(directory, "src/old.ts"), "first\n");
    git("add", "."); git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    renameSync(join(directory, "src/old.ts"), join(directory, "src/new.ts"));
    git("add", "."); git("commit", "-qm", "rename");
    writeFileSync(join(directory, "src/new.ts"), "staged\n"); git("add", ".");
    writeFileSync(join(directory, "src/new.ts"), "dirty\n");
    writeFileSync(join(directory, "src/untracked.ts"), "new\n");
    const before = localChange(base, directory);
    expect(before.files).toEqual(["src/new.ts", "src/old.ts", "src/untracked.ts"]);
    expect(before.dirty).toBe(true);
    writeFileSync(join(directory, "src/untracked.ts"), "changed\n");
    expect(localChange(base, directory).sourceHash).not.toBe(before.sourceHash);
  });

  it("refuses a passing local receipt when source changes during the command", () => {
    const directory = mkdtempSync(join(tmpdir(), "mausbot-check-receipt-")); temporary.push(directory);
    const lockDir = mkdtempSync(join(tmpdir(), "mausbot-check-locks-")); temporary.push(lockDir);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
    git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid"); git("config", "commit.gpgsign", "false");
    for (const dir of ["server", "scripts/testing", "node_modules/vitest"]) mkdirSync(join(directory, dir), { recursive: true });
    writeFileSync(join(directory, ".gitignore"), ".omb-scratch\nnode_modules\n");
    writeFileSync(join(directory, "server/core.test.ts"), "");
    writeFileSync(join(directory, "scripts/guard.test.ts"), "");
    writeFileSync(join(directory, "scripts/testing/check-policy.json"), JSON.stringify({ version: 1, core: ["server/core.test.ts"], guards: ["scripts/guard.test.ts"], areas: [] }));
    writeFileSync(join(directory, "node_modules/vitest/vitest.mjs"), `import { writeFileSync } from "node:fs";
      const path = process.argv.find(arg => arg.startsWith("--outputFile.json=")).slice(18);
      console.log("fixture-workers:" + process.env.OMB_VITEST_WORKERS);
      writeFileSync(path, JSON.stringify({ numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0 }));
      if (process.env.FIXTURE_CHANGE === "1") writeFileSync("server/core.test.ts", "changed");`);
    git("add", "."); git("commit", "-qm", "fixture");
    const script = fileURLToPath(new URL("./check.mjs", import.meta.url));
    const run = (action: string, change: string) => spawnSync(process.execPath, [script, action, "--base", "HEAD", "--test", "server/core.test.ts"], { cwd: directory, encoding: "utf8", env: { ...process.env, FIXTURE_CHANGE: change, OMB_LOCAL_LOCK_DIR: lockDir } });
    const stable = run("edit", "0");
    expect(stable.status, stable.stderr).toBe(0);
    expect(stable.stdout).toContain("fixture-workers:1");
    expect(stable.stdout).toContain("ordinary PR and focused integration CI run the Ubuntu core and bounded affected tests");
    expect(stable.stdout).toContain("scheduled, manual and release lanes retain full validation");
    expect(stable.stdout).not.toContain("full CI required");
    const ready = run("ready", "0");
    expect(ready.status, ready.stderr).toBe(0);
    expect(ready.stdout).toContain(`fixture-workers:${localVitestWorkers("ready")}`);
    const changed = run("edit", "1");
    expect(changed.status, changed.stderr).toBe(1);
    expect(changed.stderr).toContain("Source inputs changed during validation");
  });
});
