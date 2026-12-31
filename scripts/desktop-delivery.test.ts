import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  APP_BUNDLE_ID,
  CLOSED_SNAPSHOT_EXCLUDED_DIRS,
  DEFAULT_LOCAL_CODESIGN_IDENTITY,
  assertDedicatedWorktreeForReset,
  buildCodesignVerifyArgs,
  buildCompilePlan,
  buildCompileStepEnv,
  buildFullPackageSignOptions,
  buildOuterCodesignArgs,
  buildStableDesignatedRequirement,
  canReuseResidentWorktree,
  classifyDeliveryChanges,
  copyClosedWorkspaceSnapshot,
  findActiveLiveWork,
  isPackageJsonDependencySame,
  matchTargetAppPids,
  parseDeliveryArgs,
  prepareCodesignSigning,
  pruneOldDeliveryDirs,
  readElectronVersion,
  readInstalledLockfileSha,
  resolveCodesignIdentity,
  resolveDefaultDeliveryWorktree,
  resolveDefaultTargetApp,
  resolveOsxSignPath,
  shouldSwitchAfterBuild,
  syncResidentWorktree,
  unlockDedicatedCodesignKeychain,
} from "./desktop-delivery.mjs";
import { assertClosedSqliteCopy } from "./closed-sqlite-snapshot.mjs";
import { acquireDesktopBuildLock, inspectLocalConcurrency, releaseDesktopBuildLock } from "./local-concurrency.mjs";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("fast desktop delivery orchestration", () => {
  it("selects fast-patch and only affected layers for server/ui/shared/scripts diffs", () => {
    expect(classifyDeliveryChanges(["server/web-push.ts"])).toEqual({
      mode: "fast-patch",
      reasons: [],
      layers: { ui: false, server: true, companion: false, skills: false, usageHelpers: false, asar: false },
    });

    expect(classifyDeliveryChanges(["src/components/ChatView.tsx"])).toEqual({
      mode: "fast-patch",
      reasons: [],
      layers: { ui: true, server: false, companion: false, skills: false, usageHelpers: false, asar: false },
    });

    expect(classifyDeliveryChanges(["shared/wire.ts"])).toEqual({
      mode: "fast-patch",
      reasons: [],
      layers: { ui: true, server: true, companion: true, skills: false, usageHelpers: false, asar: false },
    });

    expect(classifyDeliveryChanges(["scripts/refresh-local-usage.py", "skills/pdf/SKILL.md"])).toEqual({
      mode: "fast-patch",
      reasons: [],
      layers: { ui: false, server: false, companion: false, skills: true, usageHelpers: true, asar: false },
    });
  });

  it("hot-patches electron JS, locales, phone-protocol, and repo metadata while falling back to full-build on native/packager/version changes", () => {
    const electronChange = classifyDeliveryChanges(["electron/main.mjs", "electron/menu.test.mjs", "server/index.ts"]);
    expect(electronChange.mode).toBe("fast-patch");
    expect(electronChange.layers).toEqual({
      ui: false, server: true, companion: false, skills: false, usageHelpers: false, asar: true,
    });

    const electronBuildAsset = classifyDeliveryChanges(["electron/build/entitlements.mac.plist"]);
    expect(electronBuildAsset.mode).toBe("full-build");
    expect(electronBuildAsset.reasons).toContain("packager-input:electron/build/entitlements.mac.plist");

    const localeChange = classifyDeliveryChanges(["src/locales/zh.json", "src/locales/source-hashes.json", "server/web-push.ts"]);
    expect(localeChange.mode).toBe("fast-patch");
    expect(localeChange.layers).toEqual({
      ui: true, server: true, companion: false, skills: false, usageHelpers: false, asar: true,
    });

    const protocolAndMeta = classifyDeliveryChanges([
      "packages/phone-protocol/src/wire.ts",
      ".agents/team/upstream-sync-state.json",
      ".github/workflows/ci.yml",
      ".dockerignore",
      "Dockerfile",
      "infra/mini-app-hub/Dockerfile",
      "infra/mini-app-hub/src/server.mjs",
    ]);
    expect(protocolAndMeta.mode).toBe("fast-patch");
    expect(protocolAndMeta.layers).toEqual({
      ui: true, server: true, companion: true, skills: false, usageHelpers: false, asar: false,
    });

    const electronUpgrade = classifyDeliveryChanges(["electron/main.mjs"], {
      installedElectronVersion: "43.8.13",
      targetElectronVersion: "44.0.0",
    });
    expect(electronUpgrade.mode).toBe("full-build");
    expect(electronUpgrade.reasons).toContain("electron-version-mismatch:43.8.13->44.0.0");

    const lockChange = classifyDeliveryChanges(["pnpm-lock.yaml"]);
    expect(lockChange.mode).toBe("full-build");
    expect(lockChange.reasons).toContain("packager-input:pnpm-lock.yaml");

    const depChange = classifyDeliveryChanges(["package.json"], { packageJsonDepUnchanged: false });
    expect(depChange.mode).toBe("full-build");
    expect(depChange.reasons).toContain("package-json-dependencies");

    const scriptOnlyPkg = classifyDeliveryChanges(["package.json"], { packageJsonDepUnchanged: true });
    expect(scriptOnlyPkg.mode).toBe("fast-patch");

    expect(
      isPackageJsonDependencySame(
        JSON.stringify({ version: "0.1.169", dependencies: { zod: "4.6.7" }, scripts: { a: "1" } }),
        JSON.stringify({ version: "0.1.169", dependencies: { zod: "4.6.7" }, scripts: { a: "2" } }),
      ),
    ).toBe(true);
    expect(
      isPackageJsonDependencySame(
        JSON.stringify({ version: "0.1.169", dependencies: { zod: "4.6.7" } }),
        JSON.stringify({ version: "0.1.170", dependencies: { zod: "4.6.7" } }),
      ),
    ).toBe(false);
    expect(
      isPackageJsonDependencySame(
        JSON.stringify({ version: "0.1.169", dependencies: { zod: "4.6.7" } }),
        JSON.stringify({ version: "0.1.169", dependencies: { zod: "4.6.8" } }),
      ),
    ).toBe(false);
  });

  it("reuses resident worktree node_modules when lockfile sha matches and skips redundant tsc on CI-green builds", () => {
    expect(
      canReuseResidentWorktree({
        exists: true,
        hasNodeModules: true,
        lockfileSha: "abc",
        installedLockfileSha: "abc",
        expectedLockfileSha: "abc",
      }),
    ).toEqual({ reuse: true, reason: "persistent-node-modules-valid" });

    expect(
      canReuseResidentWorktree({
        exists: true,
        hasNodeModules: true,
        lockfileSha: "abc",
        installedLockfileSha: "stale",
        expectedLockfileSha: "abc",
      }),
    ).toEqual({ reuse: false, reason: "installed-lockfile-hash-mismatch" });

    expect(
      canReuseResidentWorktree({
        exists: true,
        hasNodeModules: true,
        lockfileSha: "abc",
        installedLockfileSha: null,
        expectedLockfileSha: "abc",
      }),
    ).toEqual({ reuse: false, reason: "installed-lockfile-hash-mismatch" });

    expect(
      canReuseResidentWorktree({
        exists: true,
        hasNodeModules: true,
        lockfileSha: "old",
        expectedLockfileSha: "new",
      }),
    ).toEqual({ reuse: false, reason: "lockfile-hash-mismatch" });

    const lockProbeDir = mkdtempSync(join(tmpdir(), "omb-delivery-lockprobe-"));
    tempDirs.push(lockProbeDir);
    expect(readInstalledLockfileSha(lockProbeDir)).toBeNull();
    mkdirSync(join(lockProbeDir, "node_modules", ".pnpm"), { recursive: true });
    writeFileSync(join(lockProbeDir, "node_modules", ".pnpm", "lock.yaml"), "lockfileVersion: '9.0'\n");
    expect(readInstalledLockfileSha(lockProbeDir)).toMatch(/^[0-9a-f]{64}$/);

    expect(
      buildCompilePlan({
        mode: "fast-patch",
        layers: { ui: false, server: true, companion: false, skills: false, usageHelpers: false, asar: false },
        skipTsc: true,
      }),
    ).toEqual([{ name: "build-server", cmd: "pnpm", args: ["build:server:fast"] }]);

    expect(
      buildCompilePlan({
        mode: "full-build",
        layers: { ui: true, server: true, companion: true, skills: false, usageHelpers: false, asar: false },
        skipTsc: true,
      }).map((step) => step.args),
    ).toEqual([["build:ui:fast"], ["build:server:fast"], ["build:companion:fast"], ["build:cua"]]);

    expect(
      buildCompilePlan({
        mode: "full-build",
        layers: { ui: true, server: true, companion: true, skills: false, usageHelpers: false, asar: false },
        skipTsc: false,
      }).map((step) => step.args),
    ).toEqual([["check:electron"], ["build"], ["build:server"], ["build:companion"], ["build:cua"]]);

    expect(buildCompileStepEnv({ PATH: "/usr/bin" })).toEqual({
      PATH: "/usr/bin",
      OMB_LOCAL_LOCK_BYPASS: "1",
    });
  });

  it("constructs outer-only codesign commands, resolves dynamic electron/@electron/osx-sign paths, and guards worktree resets", () => {
    expect(
      buildOuterCodesignArgs({ appPath: "/tmp/stage/MausBot.app", entitlementsPath: "/tmp/entitlements.mac.plist" }),
    ).toEqual([
      "--force",
      "--sign",
      "-",
      "--entitlements",
      "/tmp/entitlements.mac.plist",
      "--options",
      "runtime",
      "--timestamp=none",
      "/tmp/stage/MausBot.app",
    ]);
    expect(buildCodesignVerifyArgs({ appPath: "/tmp/stage/MausBot.app" })).toEqual([
      "--verify",
      "--deep",
      "--strict",
      "--verbose=2",
      "/tmp/stage/MausBot.app",
    ]);

    expect(shouldSwitchAfterBuild({ noSwitch: false, buildOk: true })).toBe(true);
    expect(shouldSwitchAfterBuild({ noSwitch: true, buildOk: true })).toBe(false);

    const parsed = parseDeliveryArgs([
      "deliver", "--no-switch", "--skip-verify", "--full-tsc", "--worktree", "/tmp/wt",
      "--sign-identity", "Custom Sign Cert", "--allow-adhoc-fallback",
    ]);
    expect(parsed.noSwitch).toBe(true);
    expect(parsed.skipVerify).toBe(true);
    expect(parsed.skipTsc).toBe(false);
    expect(parsed.worktree).toBe("/tmp/wt");
    expect(parsed.signIdentity).toBe("Custom Sign Cert");
    expect(parsed.allowAdhocFallback).toBe(true);

    const parsedDefault = parseDeliveryArgs(["deliver"]);
    expect(parsedDefault.signIdentity).toBeNull();
    expect(parsedDefault.allowAdhocFallback).toBe(false);

    const siblingDefault = resolveDefaultDeliveryWorktree("/workspace/OpenMausBot", {});
    expect(siblingDefault).toBe(join(dirname("/workspace/OpenMausBot"), `${basename("/workspace/OpenMausBot")}-desktop-delivery-worktree`));
    expect(resolveDefaultDeliveryWorktree("/workspace/OpenMausBot", { OMB_DELIVERY_WORKTREE: "/custom/wt" })).toBe("/custom/wt");

    const psSample = [
      "101 /Applications/OpenMausBot.app/Contents/MacOS/OpenMausBot",
      "202 /Users/tester/Applications/MausBot.app/Contents/MacOS/MausBot",
      "303 /Users/tester/Applications/MausBot.app/Contents/Frameworks/MausBot Helper.app/Contents/MacOS/MausBot Helper",
    ].join("\n");
    expect(matchTargetAppPids(psSample, "/Users/tester/Applications/MausBot.app")).toEqual([202]);

    const fakeWt = mkdtempSync(join(tmpdir(), "omb-delivery-wt-guard-"));
    tempDirs.push(fakeWt);
    const fakeRepo = mkdtempSync(join(tmpdir(), "omb-delivery-repo-guard-"));
    tempDirs.push(fakeRepo);
    expect(() => assertDedicatedWorktreeForReset(fakeRepo, fakeWt)).toThrow(/\.git/);
    expect(() => syncResidentWorktree({ repo: fakeRepo, worktree: fakeRepo, targetCommit: "a".repeat(40) })).toThrow(/must differ/);

    const osxSignTarget = join(fakeWt, "node_modules", ".pnpm", "@electron+osx-sign@1.9.0", "node_modules", "@electron", "osx-sign");
    mkdirSync(osxSignTarget, { recursive: true });
    mkdirSync(join(fakeWt, "node_modules", "electron"), { recursive: true });
    writeFileSync(join(fakeWt, "node_modules", "electron", "package.json"), JSON.stringify({ name: "electron", version: "44.0.1" }));
    expect(resolveOsxSignPath(fakeWt)).toBe(realpathSync(osxSignTarget).replace(realpathSync(fakeWt), fakeWt));
    expect(readElectronVersion(fakeWt)).toBe("44.0.1");

    const lockDir = mkdtempSync(join(tmpdir(), "omb-delivery-lock-"));
    tempDirs.push(lockDir);
    const lock = acquireDesktopBuildLock({ label: "desktop-delivery:test", lockDir, env: { OMB_BUILD_LOCK: "1", CI: "true" } });
    expect(lock.bypassed).toBe(false);
    expect(lock.acquired).toBe(true);
    expect(inspectLocalConcurrency({ lockDir, env: {}, detectBuildProcess: () => false }).buildActive).toBe(true);
    lock.release();
    releaseDesktopBuildLock({ lockDir });

    const scratch = mkdtempSync(join(tmpdir(), "omb-delivery-prune-"));
    tempDirs.push(scratch);
    for (let i = 1; i <= 5; i += 1) {
      const dir = join(scratch, `main-000000${i}-delivery-20261126`);
      mkdirSync(dir);
      writeFileSync(join(dir, "stamp"), String(i));
    }
    const removed = pruneOldDeliveryDirs(scratch, 3);
    expect(removed).toHaveLength(2);
  });

  it("resolves codesign identity priority (cli > env > detected local cert > adhoc) and fails safe", () => {
    expect(DEFAULT_LOCAL_CODESIGN_IDENTITY).toBe("mymausbot Local Sign");
    expect(APP_BUNDLE_ID).toBe("com.openmausbot.app");

    let detectCalled = false;
    expect(
      resolveCodesignIdentity({
        cliIdentity: "  CLI Cert  ",
        env: { MAUSBOT_CODESIGN_IDENTITY: "Env Cert", CSC_NAME: "Csc Cert" },
        findIdentities: () => {
          detectCalled = true;
          return [DEFAULT_LOCAL_CODESIGN_IDENTITY];
        },
      }),
    ).toEqual({ identity: "CLI Cert", stable: true, source: "cli" });
    expect(detectCalled).toBe(false);

    expect(
      resolveCodesignIdentity({
        cliIdentity: "-",
        env: { MAUSBOT_CODESIGN_IDENTITY: "Env Cert" },
        findIdentities: () => [DEFAULT_LOCAL_CODESIGN_IDENTITY],
      }),
    ).toEqual({ identity: "-", stable: false, source: "cli" });

    expect(
      resolveCodesignIdentity({
        cliIdentity: "   ",
        env: { MAUSBOT_CODESIGN_IDENTITY: "  Env Cert  ", CSC_NAME: "Csc Cert" },
        findIdentities: () => [DEFAULT_LOCAL_CODESIGN_IDENTITY],
      }),
    ).toEqual({ identity: "Env Cert", stable: true, source: "env" });

    expect(
      resolveCodesignIdentity({
        env: { MAUSBOT_CODESIGN_IDENTITY: "   ", CSC_NAME: "  Csc Cert  " },
        findIdentities: () => [DEFAULT_LOCAL_CODESIGN_IDENTITY],
      }),
    ).toEqual({ identity: "Csc Cert", stable: true, source: "env" });

    expect(
      resolveCodesignIdentity({
        env: { CSC_NAME: "-" },
        findIdentities: () => [DEFAULT_LOCAL_CODESIGN_IDENTITY],
      }),
    ).toEqual({ identity: "-", stable: false, source: "env" });

    expect(
      resolveCodesignIdentity({
        env: {},
        fileExists: (p) => p === "/tmp/custom.keychain-db" || p === "/tmp/custom.pass",
        dedicatedKeychainPath: "/tmp/custom.keychain-db",
        dedicatedPassFile: "/tmp/custom.pass",
        findIdentities: (kc) => (kc === "/tmp/custom.keychain-db" ? [DEFAULT_LOCAL_CODESIGN_IDENTITY] : []),
      }),
    ).toEqual({
      identity: DEFAULT_LOCAL_CODESIGN_IDENTITY,
      stable: true,
      source: "dedicated-keychain",
      keychain: "/tmp/custom.keychain-db",
      passFile: "/tmp/custom.pass",
    });

    expect(
      resolveCodesignIdentity({
        env: {},
        fileExists: () => false,
        findIdentities: () => ["Other Cert", DEFAULT_LOCAL_CODESIGN_IDENTITY],
      }),
    ).toEqual({ identity: DEFAULT_LOCAL_CODESIGN_IDENTITY, stable: true, source: "detected" });

    expect(
      resolveCodesignIdentity({
        env: {},
        fileExists: () => false,
        findIdentities: () => ["Other Cert"],
      }),
    ).toEqual({ identity: "-", stable: false, source: "adhoc" });

    expect(
      resolveCodesignIdentity({
        env: {},
        fileExists: () => false,
        findIdentities: () => {
          throw new Error("security failed");
        },
      }),
    ).toEqual({ identity: "-", stable: false, source: "adhoc" });

    expect(() =>
      resolveCodesignIdentity({
        cliKeychain: "/Users/tester/Library/Keychains/login.keychain-db",
      }),
    ).toThrow(/login\.keychain-db/);
    expect(() =>
      resolveCodesignIdentity({
        env: { MAUSBOT_CODESIGN_KEYCHAIN: "/Users/tester/Library/Keychains/login.keychain" },
      }),
    ).toThrow(/login\.keychain/);
    expect(() =>
      resolveCodesignIdentity({
        dedicatedKeychainPath: "/Users/tester/Library/Keychains/login.keychain-db",
      }),
    ).toThrow(/login\.keychain-db/);
  });

  it("refuses login keychains and sanitizes unlock errors without leaking passwords", () => {
    expect(() =>
      unlockDedicatedCodesignKeychain({
        keychain: "/Users/tester/Library/Keychains/login.keychain-db",
        passFile: "/tmp/unused.pass",
      }),
    ).toThrow(/login\.keychain-db/);
    expect(() =>
      unlockDedicatedCodesignKeychain({
        keychain: "/Users/tester/Library/Keychains/login.keychain",
      }),
    ).toThrow(/login\.keychain/);

    const dir = mkdtempSync(join(tmpdir(), "omb-unlock-keychain-"));
    tempDirs.push(dir);
    const keychainPath = join(dir, "local-codesign.keychain-db");
    const passFile = join(dir, "local-codesign.pass");
    const secret = "super-secret-codesign-passphrase-123";
    writeFileSync(keychainPath, "");
    writeFileSync(passFile, secret);

    let thrown: unknown = null;
    try {
      unlockDedicatedCodesignKeychain(
        { keychain: keychainPath, passFile },
        {
          spawn: () => ({
            status: 50,
            stderr: `security: failed with -p ${secret}`,
            stdout: "",
            error: undefined,
          }) as never,
        },
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain(`Failed to unlock dedicated codesign keychain ${keychainPath} (exit 50)`);
    expect(message).not.toContain(secret);
    expect(String(thrown)).not.toContain(secret);

    for (const rawPass of [`${secret}\n`, `${secret}\r\n`]) {
      writeFileSync(passFile, rawPass);
      const passedArgs: string[][] = [];
      unlockDedicatedCodesignKeychain(
        { keychain: keychainPath, passFile },
        {
          spawn: (_cmd, args) => {
            passedArgs.push([...args]);
            return { status: 0, stderr: "", stdout: "", error: undefined } as never;
          },
        },
      );
      expect(passedArgs).toEqual([["unlock-keychain", "-p", secret, keychainPath]]);
    }
  });

  it("falls back to ad-hoc signing with a sanitized warning when auto-selected dedicated keychain unlock fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-unlock-fallback-"));
    tempDirs.push(dir);
    const keychainPath = join(dir, "local-codesign.keychain-db");
    const passFile = join(dir, "local-codesign.pass");
    const secret = "auto-dedicated-secret-51";
    writeFileSync(keychainPath, "");
    writeFileSync(passFile, secret);

    const resolved = resolveCodesignIdentity({
      env: {},
      dedicatedKeychainPath: keychainPath,
      dedicatedPassFile: passFile,
      findIdentities: (kc) => (kc === keychainPath ? [DEFAULT_LOCAL_CODESIGN_IDENTITY] : []),
    });
    expect(resolved).toEqual({
      identity: DEFAULT_LOCAL_CODESIGN_IDENTITY,
      stable: true,
      source: "dedicated-keychain",
      keychain: keychainPath,
      passFile,
    });

    const warnings: string[] = [];
    const spawnCalls: Array<{ cmd: string; args: string[] }> = [];
    const effective = prepareCodesignSigning(resolved, {
      warn: (msg) => warnings.push(msg),
      spawn: (cmd, args) => {
        spawnCalls.push({ cmd, args: [...args] });
        return {
          status: 51,
          stderr: `security: SecKeychainUnlock failed with -p ${secret}`,
          stdout: "",
          error: undefined,
        } as never;
      },
    });

    expect(effective).toEqual({
      identity: "-",
      stable: false,
      source: "adhoc-fallback",
    });
    expect("keychain" in effective).toBe(false);
    expect("passFile" in effective).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`Failed to unlock dedicated codesign keychain ${keychainPath} (exit 51)`);
    expect(warnings[0]).toContain("ad-hoc");
    expect(warnings[0]).not.toContain(secret);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.args.join(" ")).not.toContain("login.keychain");

    const outerArgs = buildOuterCodesignArgs({
      appPath: "/tmp/stage/MausBot.app",
      entitlementsPath: "/tmp/entitlements.mac.plist",
      identity: effective.identity,
      keychain: effective.keychain,
    });
    expect(outerArgs).not.toContain("--keychain");
    expect(outerArgs).not.toContain("--requirements");
    expect(outerArgs).toContain("--sign");
    expect(outerArgs[outerArgs.indexOf("--sign") + 1]).toBe("-");

    const fullSignOpts = buildFullPackageSignOptions({
      osxSignPath: "/tmp/osx-sign",
      appPath: "/tmp/stage/MausBot.app",
      electronVersion: "44.0.1",
      entitlementsPath: "/tmp/entitlements.mac.plist",
      signing: effective,
    });
    expect(fullSignOpts).toEqual({
      osxSignPath: "/tmp/osx-sign",
      app: "/tmp/stage/MausBot.app",
      electronVersion: "44.0.1",
      entitlements: "/tmp/entitlements.mac.plist",
      identity: "-",
    });
    expect("keychain" in fullSignOpts).toBe(false);
    expect(buildCodesignVerifyArgs({ appPath: "/tmp/stage/MausBot.app" })).toEqual([
      "--verify",
      "--deep",
      "--strict",
      "--verbose=2",
      "/tmp/stage/MausBot.app",
    ]);
  });

  it("fails fast without fallback when --sign-keychain, MAUSBOT_CODESIGN_KEYCHAIN, or explicit identity unlock fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-unlock-failfast-"));
    tempDirs.push(dir);
    const keychainPath = join(dir, "explicit-codesign.keychain-db");
    const passFile = join(dir, "local-codesign.pass");
    const secret = "explicit-secret-51";
    writeFileSync(keychainPath, "");
    writeFileSync(passFile, secret);

    const failSpawnCalls: string[][] = [];
    const failSpawn = (_cmd: string, args: readonly string[]) => {
      failSpawnCalls.push([...args]);
      return { status: 51, stderr: `unlock denied ${secret}`, stdout: "", error: undefined } as never;
    };

    const cases = [
      resolveCodesignIdentity({
        cliKeychain: keychainPath,
        env: {},
        dedicatedPassFile: passFile,
        findIdentities: (kc) => (kc === keychainPath ? [DEFAULT_LOCAL_CODESIGN_IDENTITY] : []),
      }),
      resolveCodesignIdentity({
        env: { MAUSBOT_CODESIGN_KEYCHAIN: keychainPath },
        dedicatedPassFile: passFile,
        findIdentities: (kc) => (kc === keychainPath ? [DEFAULT_LOCAL_CODESIGN_IDENTITY] : []),
      }),
      resolveCodesignIdentity({
        cliIdentity: DEFAULT_LOCAL_CODESIGN_IDENTITY,
        cliKeychain: keychainPath,
        env: {},
        dedicatedPassFile: passFile,
      }),
      resolveCodesignIdentity({
        env: { MAUSBOT_CODESIGN_IDENTITY: DEFAULT_LOCAL_CODESIGN_IDENTITY, MAUSBOT_CODESIGN_KEYCHAIN: keychainPath },
        dedicatedPassFile: passFile,
      }),
    ];

    for (const signing of cases) {
      const warnings: string[] = [];
      let thrown: unknown = null;
      try {
        prepareCodesignSigning(signing, { spawn: failSpawn, warn: (msg) => warnings.push(msg) });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain(`Failed to unlock dedicated codesign keychain ${keychainPath} (exit 51)`);
      expect((thrown as Error).message).not.toContain(secret);
      expect(warnings).toEqual([]);
    }

    expect(failSpawnCalls).toHaveLength(cases.length);
    for (const args of failSpawnCalls) {
      expect(args.join(" ")).not.toContain("login.keychain");
    }

    // Even if a forged dedicated-keychain record points at login.keychain-db, prepareCodesignSigning refuses immediately.
    const loginWarnings: string[] = [];
    expect(() =>
      prepareCodesignSigning(
        {
          identity: DEFAULT_LOCAL_CODESIGN_IDENTITY,
          stable: true,
          source: "dedicated-keychain",
          keychain: "/Users/tester/Library/Keychains/login.keychain-db",
          passFile,
        },
        { warn: (msg) => loginWarnings.push(msg) },
      ),
    ).toThrow(/login\.keychain-db/);
    expect(loginWarnings).toEqual([]);
  });

  it("refuses silent ad-hoc downgrade when installed app has a stable certificate unless explicitly opted in", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-downgrade-guard-"));
    tempDirs.push(dir);
    const keychainPath = join(dir, "local-codesign.keychain-db");
    const passFile = join(dir, "local-codesign.pass");
    const secret = "downgrade-guard-secret-51";
    writeFileSync(keychainPath, "");
    writeFileSync(passFile, secret);

    const resolved = resolveCodesignIdentity({
      env: {},
      dedicatedKeychainPath: keychainPath,
      dedicatedPassFile: passFile,
      findIdentities: (kc) => (kc === keychainPath ? [DEFAULT_LOCAL_CODESIGN_IDENTITY] : []),
    });
    const failUnlock = () => ({
      status: 51,
      stderr: `security: failed with -p ${secret}`,
      stdout: "",
      error: undefined,
    }) as never;

    const blockedWarnings: string[] = [];
    let blockedErr: unknown = null;
    try {
      prepareCodesignSigning(resolved, {
        spawn: failUnlock,
        warn: (msg) => blockedWarnings.push(msg),
        targetApp: "/Applications/MausBot.app",
        inspectAppSigning: () => ({ exists: true, stable: true, authority: DEFAULT_LOCAL_CODESIGN_IDENTITY, adhoc: false }),
      });
    } catch (error) {
      blockedErr = error;
    }
    expect(blockedErr).toBeInstanceOf(Error);
    expect((blockedErr as Error).message).toContain("TCC");
    expect((blockedErr as Error).message).toContain("--allow-adhoc-fallback");
    expect((blockedErr as Error).message).not.toContain(secret);
    expect(blockedWarnings).toEqual([]);

    const optInWarnings: string[] = [];
    expect(prepareCodesignSigning(resolved, {
      spawn: failUnlock,
      warn: (msg) => optInWarnings.push(msg),
      installedAppStable: true,
      allowAdhocFallback: true,
    })).toEqual({ identity: "-", stable: false, source: "adhoc-fallback" });
    expect(optInWarnings).toHaveLength(1);
    expect(optInWarnings[0]).toContain("tccPreserved=false");
    expect(optInWarnings[0]).not.toContain(secret);

    const missingKeychainAdhoc = { identity: "-", stable: false, source: "adhoc" };
    expect(() => prepareCodesignSigning(missingKeychainAdhoc, { installedAppStable: true, targetApp: "/Applications/MausBot.app" }))
      .toThrow(/--allow-adhoc-fallback/);
    expect(prepareCodesignSigning(missingKeychainAdhoc, { installedAppStable: true, allowAdhocFallback: true }))
      .toEqual(missingKeychainAdhoc);

    const explicitCliAdhoc = { identity: "-", stable: false, source: "cli" };
    expect(prepareCodesignSigning(explicitCliAdhoc, { installedAppStable: true })).toEqual(explicitCliAdhoc);
  });

  it("builds stable designated requirements and outer codesign args safely", () => {
    expect(buildStableDesignatedRequirement(DEFAULT_LOCAL_CODESIGN_IDENTITY)).toBe(
      `=designated => identifier "${APP_BUNDLE_ID}" and certificate leaf[subject.CN] = "${DEFAULT_LOCAL_CODESIGN_IDENTITY}"`,
    );
    expect(buildStableDesignatedRequirement("Custom Cert", "com.example.app")).toBe(
      '=designated => identifier "com.example.app" and certificate leaf[subject.CN] = "Custom Cert"',
    );
    expect(buildStableDesignatedRequirement("-")).toBeNull();
    expect(buildStableDesignatedRequirement("")).toBeNull();
    expect(buildStableDesignatedRequirement("0123456789abcdef0123456789abcdef01234567")).toBeNull();
    expect(buildStableDesignatedRequirement("ABCDEF0123456789ABCDEF0123456789ABCDEF01")).toBeNull();
    expect(buildStableDesignatedRequirement('Bad "Quoted" Cert')).toBeNull();
    expect(buildStableDesignatedRequirement("Bad\\Slash Cert")).toBeNull();
    expect(buildStableDesignatedRequirement("Bad\nControl")).toBeNull();

    expect(
      buildOuterCodesignArgs({
        appPath: "/tmp/stage/MausBot.app",
        entitlementsPath: "/tmp/entitlements.mac.plist",
        identity: DEFAULT_LOCAL_CODESIGN_IDENTITY,
        keychain: "/tmp/local-codesign.keychain-db",
      }),
    ).toEqual([
      "--force",
      "--keychain",
      "/tmp/local-codesign.keychain-db",
      "--sign",
      DEFAULT_LOCAL_CODESIGN_IDENTITY,
      "--requirements",
      `=designated => identifier "${APP_BUNDLE_ID}" and certificate leaf[subject.CN] = "${DEFAULT_LOCAL_CODESIGN_IDENTITY}"`,
      "--entitlements",
      "/tmp/entitlements.mac.plist",
      "--options",
      "runtime",
      "--timestamp=none",
      "/tmp/stage/MausBot.app",
    ]);

    expect(
      buildOuterCodesignArgs({
        appPath: "/tmp/stage/MausBot.app",
        entitlementsPath: "/tmp/entitlements.mac.plist",
        identity: DEFAULT_LOCAL_CODESIGN_IDENTITY,
      }),
    ).toEqual([
      "--force",
      "--sign",
      DEFAULT_LOCAL_CODESIGN_IDENTITY,
      "--requirements",
      `=designated => identifier "${APP_BUNDLE_ID}" and certificate leaf[subject.CN] = "${DEFAULT_LOCAL_CODESIGN_IDENTITY}"`,
      "--entitlements",
      "/tmp/entitlements.mac.plist",
      "--options",
      "runtime",
      "--timestamp=none",
      "/tmp/stage/MausBot.app",
    ]);

    const sha1Identity = "0123456789abcdef0123456789abcdef01234567";
    expect(
      buildOuterCodesignArgs({
        appPath: "/tmp/stage/MausBot.app",
        entitlementsPath: "/tmp/entitlements.mac.plist",
        identity: sha1Identity,
      }),
    ).toEqual([
      "--force",
      "--sign",
      sha1Identity,
      "--entitlements",
      "/tmp/entitlements.mac.plist",
      "--options",
      "runtime",
      "--timestamp=none",
      "/tmp/stage/MausBot.app",
    ]);

    expect(
      buildOuterCodesignArgs({
        appPath: "/tmp/stage/MausBot.app",
        entitlementsPath: "/tmp/entitlements.mac.plist",
        identity: 'Unsafe "Cert"',
      }),
    ).toEqual([
      "--force",
      "--sign",
      'Unsafe "Cert"',
      "--entitlements",
      "/tmp/entitlements.mac.plist",
      "--options",
      "runtime",
      "--timestamp=none",
      "/tmp/stage/MausBot.app",
    ]);
    expect(resolveDefaultTargetApp({ fileExists: (p) => p === "/Applications/MausBot.app" }))
      .toBe("/Applications/MausBot.app");
    expect(resolveDefaultTargetApp({ fileExists: (p) => p.endsWith("/Applications/MausBot.app") && p !== "/Applications/MausBot.app" }))
      .toMatch(/\/Applications\/MausBot\.app$/);
    expect(resolveDefaultTargetApp({ fileExists: () => false }))
      .toBe("/Applications/MausBot.app");
  });

  it("treats empty queue arrays as idle while catching queued messages, non-empty group queues, and active group tasks", () => {
    expect(
      findActiveLiveWork({
        botQueuedMessages: { b1: 0, b2: [] },
        bots: [{ id: "b1", name: "Scout", busy: false, working: false, activity: "idle", queue: [], tasks: [] }],
        groups: [
          {
            id: "g1",
            name: "Everyone",
            working: false,
            busyBotId: null,
            queue: [],
            tasks: [{ threadId: "t1", title: "Room thread", working: false, busyBotId: null }],
          },
        ],
      }),
    ).toBeNull();

    expect(
      findActiveLiveWork({
        botQueuedMessages: { b1: 1 },
        bots: [],
        groups: [],
      }),
    ).toMatch(/Bot messages are queued.*b1/);

    expect(
      findActiveLiveWork({
        botQueuedMessages: { b2: ["hello"] },
        bots: [],
        groups: [],
      }),
    ).toMatch(/Bot messages are queued.*b2/);

    expect(
      findActiveLiveWork({
        bots: [],
        groups: [{ id: "g1", name: "Everyone", working: false, busyBotId: null, queue: [{ botId: "b1" }] }],
      }),
    ).toBe("Active work on Everyone");

    expect(
      findActiveLiveWork({
        bots: [],
        groups: [
          {
            id: "g1",
            name: "Everyone",
            working: false,
            busyBotId: null,
            queue: [],
            tasks: [{ threadId: "t2", title: "Parallel room thread", working: true, busyBotId: "b1" }],
          },
        ],
      }),
    ).toBe("Active work on Parallel room thread");
  });

  it("snapshots closed-workspace DB/WAL/routines/state while skipping heavy bulk directories and passes closed-sqlite verification", () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "omb-closed-snap-")));
    tempDirs.push(parent);
    const src = join(parent, "src");
    const dest = join(parent, "dest");
    mkdirSync(src, { mode: 0o700 });
    writeFileSync(join(src, "messages.db"), "sqlite-messages-bytes");
    writeFileSync(join(src, "messages.db-wal"), "wal-pending-bytes");
    writeFileSync(join(src, "runtime.db"), "sqlite-runtime-bytes");
    writeFileSync(join(src, "routines.json"), JSON.stringify({ version: 1, routines: [], runs: [] }));
    writeFileSync(join(src, "config.json"), JSON.stringify({ ok: true }));
    mkdirSync(join(src, "bots"), { mode: 0o700 });
    writeFileSync(join(src, "bots", "scout.json"), "{}");
    mkdirSync(join(src, "task-workspaces", "huge"), { recursive: true, mode: 0o700 });
    writeFileSync(join(src, "task-workspaces", "huge", "blob.bin"), "heavy-workspace-data");
    mkdirSync(join(src, "cache"), { mode: 0o700 });
    writeFileSync(join(src, "cache", "tmp.bin"), "cache-data");
    mkdirSync(join(src, "signing"), { mode: 0o700 });
    writeFileSync(join(src, "signing", "local-codesign.pass"), "secret");
    symlinkSync(join(src, "config.json"), join(src, "dangling-or-link"));

    expect(CLOSED_SNAPSHOT_EXCLUDED_DIRS.has("task-workspaces")).toBe(true);
    expect(CLOSED_SNAPSHOT_EXCLUDED_DIRS.has("cache")).toBe(true);
    expect(CLOSED_SNAPSHOT_EXCLUDED_DIRS.has("providers")).toBe(true);
    expect(CLOSED_SNAPSHOT_EXCLUDED_DIRS.has("signing")).toBe(true);

    const result = copyClosedWorkspaceSnapshot(src, dest);
    expect(result.copied).toEqual(
      expect.arrayContaining(["messages.db", "messages.db-wal", "runtime.db", "routines.json", "config.json", "bots"]),
    );
    expect(result.skipped).toEqual(expect.arrayContaining(["task-workspaces", "cache", "signing", "dangling-or-link"]));
    expect(existsSync(join(dest, "task-workspaces"))).toBe(false);
    expect(existsSync(join(dest, "cache"))).toBe(false);
    expect(existsSync(join(dest, "signing"))).toBe(false);
    expect(existsSync(join(dest, "bots", "scout.json"))).toBe(true);

    const verification = assertClosedSqliteCopy(src, dest);
    expect(verification.complete).toBe(true);
    expect(verification.files["messages.db"]?.copy?.size).toBe("sqlite-messages-bytes".length);
    expect(verification.files["messages.db-wal"]?.copy?.size).toBe("wal-pending-bytes".length);
    expect(verification.files["runtime.db"]?.copy?.size).toBe("sqlite-runtime-bytes".length);
    expect(verification.files["routines.json"]?.copy?.size).toBeGreaterThan(0);
  });
});
