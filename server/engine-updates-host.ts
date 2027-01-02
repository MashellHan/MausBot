import { join } from "node:path";

import { DATA_DIR } from "./config.ts";
import { currentDisabledEngines } from "./disabled-engines.ts";
import type { AnyProviderDriver } from "./contracts.ts";
import { validateAntigravityRuntime } from "./drivers/antigravity-acp.ts";
import { ANTIGRAVITY_CLI_FIRST } from "./drivers/antigravity-cli-install.ts";
import { antigravityCliTarget } from "./drivers/antigravity-cli-release.ts";
import {
  antigravityCliUpdate, antigravityManagedInstallAvailable, antigravityNothingInstalled, antigravityOlderRuntime,
  foundAntigravityCli, foundCliServes, installAntigravityRuntime, type AntigravityInstallOptions,
} from "./drivers/antigravity-runtime.ts";
import { resolveAntigravityReleaseAsset } from "./drivers/antigravity-release.ts";
import { antigravityRuntimesRoot } from "./engine-roots.ts";
import { createEngineUpdater, enginePlans, type EngineUpdater, type ManagedRuntime } from "./engine-updates.ts";

type AntigravityManagedOptions = Pick<AntigravityInstallOptions, "baseDir" | "fetchImpl" | "cliRelease" | "validate"> & {
  latest?: NonNullable<Parameters<typeof antigravityCliUpdate>[0]>["latest"];
  wanted?: () => boolean;
  cliFirst?: boolean;
  foundCli?: () => Promise<boolean>;
};

/** The channel whose copy is older is the one installed, and what it installed is reported by that copy's own version. */
export function antigravityManagedRuntime(
  configuredClisOrOptions: (() => readonly string[]) | AntigravityManagedOptions = () => [],
  maybeOptions: AntigravityManagedOptions = {},
): ManagedRuntime {
  const configuredClis = typeof configuredClisOrOptions === "function" ? configuredClisOrOptions : () => [];
  const options = typeof configuredClisOrOptions === "function" ? maybeOptions : configuredClisOrOptions;
  const firstInstall = async (): Promise<boolean> =>
    antigravityCliTarget(process.platform, process.arch) !== null
    && ((options.cliFirst ?? ANTIGRAVITY_CLI_FIRST) || options.wanted?.() === true)
    && await antigravityNothingInstalled(options.baseDir)
    && !(await (options.foundCli ?? (async () => foundCliServes(await foundAntigravityCli())))());
  return {
    older: async (skip = []) => {
      if (!skip.includes("native") && await firstInstall()) return { version: "none", channel: "native", first: true };
      const cli = skip.includes("native") ? null : await antigravityCliUpdate({ configuredClis: configuredClis(), baseDir: options.baseDir, latest: options.latest });
      if (cli) return { version: cli, channel: "native" };
      const pinned = skip.includes("pinned") ? null : await antigravityOlderRuntime(options.baseDir);
      return pinned ? { version: pinned, channel: "pinned" } : null;
    },
    install: async (channel) => (await installAntigravityRuntime({
      validate: options.validate ?? validateAntigravityRuntime,
      baseDir: options.baseDir,
      fetchImpl: options.fetchImpl,
      ...(channel === "native" ? { native: true, cliRelease: options.cliRelease } : channel === "pinned" ? { asset: resolveAntigravityReleaseAsset() } : {}),
    })).version ?? undefined,
    folder: antigravityRuntimesRoot(options.baseDir ?? DATA_DIR),
  };
}

function managedRuntimes(configuredClis: () => readonly string[], wanted?: () => boolean): Record<string, ManagedRuntime> {
  if (!antigravityManagedInstallAvailable()) return {};
  return { antigravityAgent: antigravityManagedRuntime(configuredClis, wanted ? { wanted } : {}) };
}

/** The server's engine updater; `start()` it once the server is up. */
export function engineUpdatesFor(deps: {
  drivers: readonly AnyProviderDriver[];
  turnRunning(): boolean;
  configuredClis(): readonly string[];
  /** Antigravity is in use on this server (antigravityInUse). */
  antigravityWanted?(): boolean;
  /** Disabled driver kinds: skipped by checks, installs and update listings. */
  disabled?(): ReadonlySet<string>;
  updated(): void;
}): EngineUpdater {
  const disabled = deps.disabled ?? currentDisabledEngines;
  return createEngineUpdater({
    plans: enginePlans(deps.drivers, managedRuntimes(deps.configuredClis, () => !disabled().has("antigravityAgent") && deps.antigravityWanted?.() === true)),
    statePath: join(DATA_DIR, "providers", "engine-updates.json"),
    turnRunning: deps.turnRunning,
    configuredClis: deps.configuredClis,
    disabled,
    updated: deps.updated,
  });
}
