import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_BUSY_BOTS_FOR_SWITCH,
  ELECTRON_PACK_LOCALES,
  checkSwitchBusyThreshold,
  collectActiveLiveWork,
  buildDeliverySigningFields,
  buildElectronBuilderArgs,
  buildElectronBuilderEnv,
  buildVerifyPlan,
  collectAsarFiles,
  computeAsarHeaderSha256,
  inspectInstalledAppSigning,
  isElectronFullBuildInput,
  parseCodesignAuthority,
  readInstalledElectronVersion,
  rebuildAppAsar,
  resolveAsarPath,
  runStepsInParallel,
  shouldIncludeInAsar,
  stripPackageJsonForAsar,
  updateInfoPlistAsarIntegrity,
} from "./desktop-delivery-fast.mjs";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("desktop delivery fast helpers", () => {
  it("forces CSC_IDENTITY_AUTO_DISCOVERY=false and prunes electronLanguages on electron-builder invocations", () => {
    expect(buildElectronBuilderEnv({ PATH: "/usr/bin", CSC_IDENTITY_AUTO_DISCOVERY: "true" })).toEqual({
      PATH: "/usr/bin",
      CSC_IDENTITY_AUTO_DISCOVERY: "false",
    });

    const args = buildElectronBuilderArgs({ pkgOut: "/tmp/pkg-out" });
    expect(args.slice(0, 8)).toEqual([
      "exec", "electron-builder", "--mac", "--arm64", "--dir", "--publish", "never",
      "-c.directories.output=/tmp/pkg-out",
    ]);
    expect(args).toContain("-c.electronLanguages=en");
    expect(args).toContain("-c.electronLanguages=zh_CN");
    expect(args).toContain("-c.electronLanguages=zh_TW");
    expect(args.filter((arg) => arg.startsWith("-c.electronLanguages="))).toHaveLength(ELECTRON_PACK_LOCALES.length);
  });

  it("matches electron-builder.yml ASAR inclusion and exclusion rules", () => {
    expect(shouldIncludeInAsar("package.json")).toBe(true);
    expect(shouldIncludeInAsar("electron/main.mjs")).toBe(true);
    expect(shouldIncludeInAsar("electron/preload.cjs")).toBe(true);
    expect(shouldIncludeInAsar("electron/vendor/electron-updater.cjs")).toBe(true);
    expect(shouldIncludeInAsar("src/locales/en.json")).toBe(true);
    expect(shouldIncludeInAsar("src/locales/zh.json")).toBe(true);

    expect(shouldIncludeInAsar("src/locales/source-hashes.json")).toBe(false);
    expect(shouldIncludeInAsar("electron/menu.test.mjs")).toBe(false);
    expect(shouldIncludeInAsar("electron/resources/speech-helper.swift")).toBe(false);
    expect(shouldIncludeInAsar("electron/resources/OpenMausBot Speech.app/Contents/Info.plist")).toBe(false);
    expect(shouldIncludeInAsar("electron/resources/recorder-helper")).toBe(false);
    expect(shouldIncludeInAsar("electron/node_modules/pkg/index.js")).toBe(false);
    expect(shouldIncludeInAsar("server/index.ts")).toBe(false);

    expect(isElectronFullBuildInput("electron/build/entitlements.mac.plist")).toBe(true);
    expect(isElectronFullBuildInput("electron/resources/speech-helper.swift")).toBe(true);
    expect(isElectronFullBuildInput("electron/main.mjs")).toBe(false);
  });

  it("strips dev-only keys from package.json for app.asar", () => {
    const stripped = JSON.parse(
      stripPackageJsonForAsar(
        JSON.stringify({
          name: "openmausbot",
          version: "0.1.169",
          main: "electron/boot.mjs",
          dependencies: { zod: "4.6.7" },
          devDependencies: { vitest: "4.1.11" },
          scripts: { build: "vite build" },
          pnpm: { overrides: {} },
          build: { appId: "x" },
        }),
      ),
    );
    expect(stripped).toEqual({
      name: "openmausbot",
      version: "0.1.169",
      main: "electron/boot.mjs",
      dependencies: { zod: "4.6.7" },
    });
  });

  it("rebuilds a real app.asar archive and updates ElectronAsarIntegrity in Info.plist", async () => {
    const root = mkdtempSync(join(tmpdir(), "omb-asar-rebuild-"));
    tempDirs.push(root);
    const worktree = join(root, "wt");
    const stagedApp = join(root, "MausBot.app");
    const jobDir = join(root, "job");
    mkdirSync(join(worktree, "electron", "resources", "OpenMausBot Speech.app", "Contents"), { recursive: true });
    mkdirSync(join(worktree, "src", "locales"), { recursive: true });
    mkdirSync(join(stagedApp, "Contents", "Resources"), { recursive: true });
    mkdirSync(jobDir, { recursive: true });

    writeFileSync(
      join(worktree, "package.json"),
      JSON.stringify({ name: "openmausbot", version: "0.1.169", main: "electron/boot.mjs", scripts: { x: "1" } }),
    );
    writeFileSync(join(worktree, "electron", "boot.mjs"), "export const booted = true;\n");
    writeFileSync(join(worktree, "electron", "boot.test.mjs"), "export const testOnly = true;\n");
    writeFileSync(join(worktree, "electron", "resources", "speech-helper.swift"), "// swift\n");
    writeFileSync(join(worktree, "electron", "resources", "OpenMausBot Speech.app", "Contents", "Info.plist"), "<plist/>");
    writeFileSync(join(worktree, "src", "locales", "en.json"), '{"hello":"world"}\n');
    writeFileSync(join(worktree, "src", "locales", "source-hashes.json"), '{"version":1}\n');

    const infoPlist = join(stagedApp, "Contents", "Info.plist");
    writeFileSync(
      infoPlist,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleVersion</key>
  <string>0.1.169</string>
  <key>ElectronAsarIntegrity</key>
  <dict>
    <key>Resources/app.asar</key>
    <dict>
      <key>algorithm</key>
      <string>SHA256</string>
      <key>hash</key>
      <string>0000000000000000000000000000000000000000000000000000000000000000</string>
    </dict>
  </dict>
</dict>
</plist>
`,
    );

    expect(collectAsarFiles(worktree)).toEqual(["electron/boot.mjs", "package.json", "src/locales/en.json"]);

    const repoRoot = join(import.meta.dirname, "..");
    const asarModule = createRequire(import.meta.url)(resolveAsarPath(repoRoot));
    const result = await rebuildAppAsar({ worktree, stagedApp, tempDir: jobDir, asarModule });

    expect(existsSync(result.asarPath)).toBe(true);
    expect(result.fileCount).toBe(3);
    expect(result.headerSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.headerSha256).toBe(computeAsarHeaderSha256(result.asarPath, asarModule));

    const packedFiles = asarModule.listPackage(result.asarPath).map((p: string) => p.replace(/^\//, ""));
    expect(packedFiles).toContain("electron/boot.mjs");
    expect(packedFiles).toContain("src/locales/en.json");
    expect(packedFiles).not.toContain("electron/boot.test.mjs");
    expect(packedFiles).not.toContain("src/locales/source-hashes.json");

    const packedPkg = JSON.parse(asarModule.extractFile(result.asarPath, "package.json").toString("utf8"));
    expect(packedPkg.scripts).toBeUndefined();
    expect(packedPkg.main).toBe("electron/boot.mjs");

    if (process.platform === "darwin") {
      expect(result.integrityUpdated).toBe(true);
      const writtenHash = execFileSync(
        "/usr/libexec/PlistBuddy",
        ["-c", "Print :ElectronAsarIntegrity:Resources/app.asar:hash", infoPlist],
        { encoding: "utf8" },
      ).trim();
      expect(writtenHash).toBe(result.headerSha256);

      const fwPlist = join(
        stagedApp, "Contents", "Frameworks", "Electron Framework.framework",
        "Versions", "Current", "Resources", "Info.plist",
      );
      mkdirSync(join(stagedApp, "Contents", "Frameworks", "Electron Framework.framework", "Versions", "Current", "Resources"), { recursive: true });
      writeFileSync(
        fwPlist,
        `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleVersion</key><string>43.8.13</string></dict></plist>`,
      );
      expect(readInstalledElectronVersion(stagedApp)).toBe("43.8.13");
    }

    expect(updateInfoPlistAsarIntegrity(join(root, "missing.plist"), result.headerSha256)).toBe(false);
    expect(readInstalledElectronVersion(join(root, "missing.app"))).toBeNull();
  });

  it("builds parallel verify plans and runs steps concurrently", async () => {
    const plan = buildVerifyPlan({
      stagedApp: "/tmp/job/stage/MausBot.app",
      jobDir: "/tmp/job",
      baseEnv: { PATH: "/usr/bin" },
    });
    expect(plan.map((s) => s.name)).toEqual(["smoke-packaged-server", "verify-private-file-credentials"]);
    expect(plan[0].env.OMB_SMOKE_DIST).toBe("/tmp/job/stage/MausBot.app/Contents/Resources/server");
    expect(plan[1].args).toEqual([
      "scripts/verify-private-file-credentials.mjs",
      "--app", "/tmp/job/stage/MausBot.app",
      "--evidence", "/tmp/job/private-file-evidence",
    ]);

    let active = 0;
    let peak = 0;
    const results = await runStepsInParallel(
      [
        { name: "a", cmd: "node", args: ["-e", ""] },
        { name: "b", cmd: "node", args: ["-e", ""] },
        { name: "c", cmd: "node", args: ["-e", ""] },
      ],
      {
        cwd: process.cwd(),
        runner: async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 25));
          active -= 1;
          return { stdout: "ok", stderr: "" };
        },
      },
    );
    expect(peak).toBe(3);
    expect(results.map((r) => r.name)).toEqual(["a", "b", "c"]);
  });

  it("allows immediate switch regardless of busy bot count by default while still honoring explicit --max-busy-bots thresholds", () => {
    expect(DEFAULT_MAX_BUSY_BOTS_FOR_SWITCH).toBe(Number.POSITIVE_INFINITY);

    const twoBusy = {
      bots: [
        { id: "b1", name: "MausBot", busy: true, activity: "working", tasks: [{ title: "Subtask", busy: true }] },
        { id: "b2", name: "Scout", busy: false, activity: "idle", tasks: [{ title: "Parallel", working: true }] },
        { id: "b3", name: "IdleBot", busy: false, activity: "idle", tasks: [] },
      ],
      groups: [],
    };
    const sameBotRoutine = [{ id: "r1", botId: "b1", status: "running" }];
    expect(collectActiveLiveWork(twoBusy, { activeRoutineRuns: sameBotRoutine }).busyCount).toBe(2);
    expect(checkSwitchBusyThreshold(twoBusy, { activeRoutineRuns: sameBotRoutine })).toMatchObject({
      ok: true,
      busyCount: 2,
      reason: null,
    });

    const threeBusy = {
      ...twoBusy,
      bots: [
        ...twoBusy.bots.slice(0, 2),
        { id: "b3", name: "ThirdBot", busy: true, activity: "working", tasks: [] },
      ],
    };
    expect(checkSwitchBusyThreshold(threeBusy)).toMatchObject({
      ok: true,
      busyCount: 3,
      reason: null,
    });

    const blocked = checkSwitchBusyThreshold(threeBusy, { maxBusyBots: 2 });
    expect(blocked.ok).toBe(false);
    expect(blocked.busyCount).toBe(3);
    expect(blocked.reason).toContain("exceed switch threshold (2)");
    expect(checkSwitchBusyThreshold(twoBusy, { maxBusyBots: 0 })).toMatchObject({
      ok: false,
      busyCount: 2,
    });
  });

  it("parses codesign -dv authority output, inspects installed app signing, and formats delivery signing fields", () => {
    const stableOutput = "Identifier=com.openmausbot.app\nAuthority=mymausbot Local Sign\nSignature size=4800\n";
    expect(parseCodesignAuthority(stableOutput)).toEqual({ stable: true, authority: "mymausbot Local Sign", adhoc: false });

    const adhocOutput = "Identifier=com.openmausbot.app\nSignature=adhoc\n";
    expect(parseCodesignAuthority(adhocOutput)).toEqual({ stable: false, authority: null, adhoc: true });
    expect(parseCodesignAuthority("")).toEqual({ stable: false, authority: null, adhoc: false });

    expect(inspectInstalledAppSigning("/Applications/Missing.app", { fileExists: () => false }))
      .toEqual({ exists: false, stable: false, authority: null, adhoc: false });

    const spawnCalls: Array<{ cmd: string; args: string[] }> = [];
    const stableInspect = inspectInstalledAppSigning("/Applications/MausBot.app", {
      fileExists: () => true,
      spawn: (cmd, args) => {
        spawnCalls.push({ cmd, args: [...args] });
        return { status: 0, stderr: stableOutput, stdout: "", error: undefined } as never;
      },
    });
    expect(spawnCalls).toEqual([{ cmd: "/usr/bin/codesign", args: ["-dv", "--verbose=2", "/Applications/MausBot.app"] }]);
    expect(stableInspect).toEqual({ exists: true, stable: true, authority: "mymausbot Local Sign", adhoc: false });

    expect(inspectInstalledAppSigning("/Applications/MausBot.app", {
      fileExists: () => true,
      spawn: () => ({ status: 0, stderr: adhocOutput, stdout: "", error: undefined }) as never,
    })).toEqual({ exists: true, stable: false, authority: null, adhoc: true });

    expect(inspectInstalledAppSigning("/Applications/MausBot.app", {
      fileExists: () => true,
      spawn: () => ({ status: 1, stderr: "code object is not signed at all", stdout: "", error: undefined }) as never,
    })).toEqual({ exists: true, stable: false, authority: null, adhoc: false });

    expect(buildDeliverySigningFields(
      { identity: "mymausbot Local Sign", stable: true, source: "dedicated-keychain", keychain: "/tmp/local.keychain-db" },
      stableInspect,
    )).toEqual({
      signingIdentity: "mymausbot Local Sign",
      signingSource: "dedicated-keychain",
      signingKeychain: "/tmp/local.keychain-db",
      tccPreserved: true,
      installedSigningStable: true,
    });
    expect(buildDeliverySigningFields({ identity: "-", stable: false, source: "adhoc-fallback" }, { stable: false })).toEqual({
      signingIdentity: "-",
      signingSource: "adhoc-fallback",
      tccPreserved: false,
      installedSigningStable: false,
    });
  });
});
