// Reading an engine CLI's `--version` probe and comparing dotted versions.
import { execCliProbe } from "../../cli-probe-cache.ts";
import { inconclusiveMark } from "../../harness/probe-hold.ts";
import type { AcpConfig, AcpSupport } from "./core.ts";
import type { EngineCliReason } from "../../../shared/engine-cli-reason.ts";

type AcpVersionProbe = { version?: string; reason?: string; reasonCode?: EngineCliReason; other?: true; busy?: true };

export function probeAcpVersion(
  { cli, versionCommand }: Pick<AcpConfig, "cli" | "versionCommand">,
  env: NodeJS.ProcessEnv,
  { displayName, cliVersion }: Pick<AcpSupport, "displayName" | "cliVersion">,
): Promise<AcpVersionProbe> {
  const label = versionCommand === undefined ? `\`${cli}\`` : "The executable in `config.versionCommand`";
  const checkOverride = "Check the configured version command in a terminal on the server, then try again.";
  return new Promise((resolve) => {
    execCliProbe(versionCommand ?? cli, versionCommand === undefined ? ["--version"] : [], { timeout: 8000, env }, (err, stdout, stderr) => {
      if (err) {
        const failure = err as NodeJS.ErrnoException & { killed?: boolean };
        const reason = failure.code === "ENOENT"
          ? `${label} isn't installed, or isn't on this app's PATH. ${versionCommand === undefined ? "Install it for the user running OpenMausBot or use Set CLI, then check again." : checkOverride}`
          : failure.code === "EACCES" || failure.code === "EPERM"
            ? `${label} isn't executable. Check its file permissions, then check again.`
            : failure.killed && failure.code == null
              ? `${label} version check timed out after 8 seconds. Check it in a terminal on the server, then try again.`
              : `${label} version check failed. ${versionCommand === undefined ? "Run it with --version on the server to diagnose the installation, then check again." : checkOverride}`;
        // A code beside the English lets the app say it in the person's language; a custom version command keeps English.
        const reasonCode: EngineCliReason | undefined = versionCommand !== undefined ? undefined
          : failure.code === "ENOENT" ? { code: "cli-not-installed-recheck", params: { cli } }
          : failure.code === "EACCES" || failure.code === "EPERM" ? { code: "cli-not-executable-recheck", params: { cli } }
          : failure.killed && failure.code == null ? { code: "cli-version-timeout", params: { cli, seconds: 8 } }
          : { code: "cli-version-check-failed", params: { cli } };
        // Do not echo arbitrary CLI output or its environment into Settings.
        resolve({ reason, ...(reasonCode ? { reasonCode } : {}), ...inconclusiveMark(err) });
        return;
      }
      const version = versionFromProbe(stdout, stderr);
      if (!version) {
        resolve({ reason: `${label} returned no version. ${versionCommand === undefined ? "Check the configured executable with --version, then try again." : checkOverride}`, ...(versionCommand === undefined ? { reasonCode: { code: "cli-version-empty-recheck", params: { cli } } } : {}) });
        return;
      }
      if (cliVersion && !cliVersion.test(version)) {
        const reason = versionCommand === undefined
          ? notThisCli(cli, displayName)
          : `The configured \`config.versionCommand\` reported a version for another program. ${checkOverride}`;
        resolve({ reason, ...(versionCommand === undefined ? { reasonCode: notThisCliCode(cli, displayName) } : {}), other: true });
        return;
      }
      resolve({ version });
    });
  });
}

/** Hermes writes its whole `--version` banner to stderr with an empty stdout. */
export function versionFromProbe(stdout: string | undefined, stderr: string | undefined): string | null {
  const out = (stdout ?? "").trim();
  if (out) return out;
  const err = (stderr ?? "").trim().split(/\r\n|\n|\r/, 1)[0]?.trim() ?? "";
  return err || null;
}

/** A CLI path that runs another program answers --version as that program: an install command pasted as the path
 * (`curl https://cursor.com/install -fsS | bash`) runs curl, whose `--version` wins over its other arguments. The
 * registry drops such a path once the engine's own CLI is installed, so the person never has to. */
export function notThisCli(cli: string, name: string): string {
  return `\`${cli}\` is not ${name}'s CLI: it answered --version as another program.`;
}

/** `notThisCli` as a code the desktop app translates. */
export function notThisCliCode(cli: string, name: string): EngineCliReason {
  return { code: "cli-not-engine", params: { cli, engineName: name } };
}

export type VersionTriple = readonly [number, number, number];

export function parseVersionTriple(value: string): VersionTriple | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(value);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function versionAtLeast(installed: VersionTriple, floor: VersionTriple): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (installed[i] !== floor[i]) return installed[i] > floor[i];
  }
  return true;
}
