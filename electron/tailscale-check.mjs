// Runs only when the person presses Turn on or Check again on the Tailscale route (or the app starts with its share for
// other computers on). `checkTailscale` runs only Tailscale's command-line tool — never the macOS app's executable — so
// a stopped app is never opened or signed in. `listTailscalePeers` may query the standalone macOS app's bundled binary
// with `TAILSCALE_BE_CLI=1` only when `onTailnet()` confirms the tailnet interface is already active.
// Never logs Tailscale's raw output (it can carry auth keys and node names).
import { execFile } from "node:child_process";
import { Resolver } from "node:dns/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  isNodeName,
  isTailnetName,
  onTailnet,
  parseTailscaleProfiles,
  readTailscalePeersJson,
  readTailscaleStatusJson,
  tailnetInterfaceAddresses,
  tailscaleCliCandidates,
  tailscaleEnvironment,
} from "./tailnet.mjs";

export { tailscaleCliCandidates, tailscaleEnvironment };

/** Tailscale's command-line tool where its installers put it, then PATH. */
export const TAILSCALE_CLI_PATHS = Object.freeze([
  "/opt/homebrew/bin/tailscale",
  "/usr/local/bin/tailscale",
  "/usr/bin/tailscale",
  "/run/current-system/sw/bin/tailscale",
  "C:\\Program Files\\Tailscale\\tailscale.exe",
  "C:\\Program Files (x86)\\Tailscale\\tailscale.exe",
  "tailscale",
]);

const macApps = (home) => ["/Applications/Tailscale.app", path.join(home, "Applications", "Tailscale.app")];

function readEnvPath(env, platform) {
  if (!env || typeof env !== "object") return "";
  if (platform !== "win32") return env.PATH ?? "";
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "path" && typeof value === "string" && value) return value;
  }
  return "";
}

function onPath(name, env, exists, platform) {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const pathDelimiter = platform === "win32" ? ";" : ":";
  return readEnvPath(env, platform)
    .split(pathDelimiter)
    .map((dir) => dir.trim())
    .filter(Boolean)
    .some((dir) => exists(pathMod.join(dir, name)));
}

/** Looks for files only: nothing is run. "app-only" is the macOS app without its command-line tool. */
export function tailscaleInstall({ exists = fs.existsSync, env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const cli = tailscaleCliCandidates({ env, platform }).some((candidate) => (
    candidate === "tailscale" || candidate === "tailscale.exe"
      ? onPath(candidate, env, exists, platform)
      : exists(candidate)
  ));
  if (cli) return "cli";
  return platform === "darwin" && macApps(home).some((app) => exists(app)) ? "app-only" : "none";
}

const runCli = (cli, args) =>
  new Promise((resolve) => {
    execFile(cli, args, { timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, env: tailscaleEnvironment(), windowsHide: true },
      (error, stdout, stderr) => resolve({ missing: error?.code === "ENOENT", stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
  });

const runStatus = (cli) => runCli(cli, ["status", "--json"]);
const runSwitchList = (cli) => runCli(cli, ["switch", "--list"]);

/** What one `tailscale status --json` says, in the row's words: ready (with this computer's MagicDNS name, its tailnet
 * addresses and whether the tailnet hands out HTTPS certificates), connected but without a MagicDNS name, connected
 * under a name outside .ts.net (a Headscale tailnet's own suffix unless `allowCustomDomain` is opted in),
 * signed out, not running, waiting for the tailnet's admin to approve this computer, or not allowed to ask. */
export function readTailscaleStatus(stdout, stderr = "", { allowCustomDomain = false } = {}) {
  const read = readTailscaleStatusJson(stdout);
  if (!read) {
    const text = stderr.toLowerCase();
    if (/access denied|permission denied|operator|not permitted/.test(text)) return { state: "needs-permission" };
    return { state: "not-running" };
  }
  if (read.state === "not-running" || read.state === "needs-approval") return { state: read.state };
  if (read.state !== "ready") return { state: "signed-out" };
  if (!read.name) return { state: "signed-out" };
  if (!isTailnetName(read.name) && !(allowCustomDomain && isNodeName(read.name))) return { state: "custom-name" };
  return { state: "ready", name: read.name, addresses: read.addresses, https: read.https };
}

/** This computer's MagicDNS name, asked of Tailscale's own resolver (100.100.100.100) for its tailnet address: how a Mac
 * with only the Tailscale app, and no command-line tool, still learns it. Null when MagicDNS doesn't say. */
export async function magicDnsName(address, { resolver = new Resolver({ timeout: 2_000, tries: 1 }) } = {}) {
  if (!address) return null;
  try {
    resolver.setServers(["100.100.100.100"]);
    const names = await resolver.reverse(address);
    const name = names.map((found) => String(found).toLowerCase().replace(/\.$/, "")).find(isTailnetName);
    return name ?? null;
  } catch {
    return null;
  }
}

/** `cli` is the command-line tool that answered, for `tailscale serve`; null when the name came from MagicDNS. */
export async function checkTailscale({
  run = runStatus,
  env = process.env,
  platform = process.platform,
  install = () => tailscaleInstall({ env, platform }),
  candidates = tailscaleCliCandidates({ env, platform }),
  interfaces = () => os.networkInterfaces(),
  reverse = magicDnsName,
  allowCustomDomain = false,
} = {}) {
  const found = install();
  if (found === "none") return { state: "not-installed" };
  if (found === "app-only") {
    const addresses = tailnetInterfaceAddresses(interfaces());
    const name = await reverse(addresses.find((address) => !address.includes(":")));
    return name ? { state: "ready", name, addresses, https: false, cli: null } : { state: addresses.length ? "no-cli" : "not-running" };
  }
  let last = { state: "not-installed" };
  for (const cli of candidates) {
    const result = await run(cli);
    if (result.missing) continue;
    last = readTailscaleStatus(result.stdout, result.stderr, { allowCustomDomain });
    if (last.state === "ready") return { ...last, cli };
    break;
  }
  return last;
}

/** Returns the standalone macOS Tailscale.app CLI path when the tailnet interface is already active, else null. */
export function activeMacTailscaleCli({ exists = fs.existsSync, home = os.homedir(), platform = process.platform, interfaces = () => os.networkInterfaces() } = {}) {
  if (platform !== "darwin" || !onTailnet(interfaces())) return null;
  for (const app of macApps(home)) {
    const cli = path.join(app, "Contents", "MacOS", "Tailscale");
    if (exists(cli)) return cli;
  }
  return null;
}

/** Lists peers from `tailscale status --json`, failing closed to `[]` when Tailscale is absent or not running.
 * For standalone macOS Tailscale.app (`app-only`), only queries the bundled binary when the tailnet interface is already
 * active so a stopped app is never cold-launched. */
export async function listTailscalePeers({
  run = runStatus,
  env = process.env,
  platform = process.platform,
  install = () => tailscaleInstall({ env, platform }),
  candidates = tailscaleCliCandidates({ env, platform }),
  interfaces = () => os.networkInterfaces(),
  home = os.homedir(),
  macAppCandidates = macApps(home).map((app) => path.join(app, "Contents", "MacOS", "Tailscale")),
} = {}) {
  const found = install();
  if (found === "none") return [];
  const targets = found === "cli"
    ? candidates
    : found === "app-only" && onTailnet(interfaces())
      ? macAppCandidates
      : [];
  for (const cli of targets) {
    const result = await run(cli);
    if (result.missing) continue;
    const read = readTailscalePeersJson(result.stdout);
    return read?.ready ? read.peers : [];
  }
  return [];
}

/** Lists Tailscale profiles (`tailscale switch --list`) on this computer so multi-tailnet users can spot account switches. */
export async function listTailscaleProfiles({
  run = runSwitchList,
  env = process.env,
  platform = process.platform,
  install = () => tailscaleInstall({ env, platform }),
  candidates = tailscaleCliCandidates({ env, platform }),
} = {}) {
  if (install() !== "cli") return [];
  for (const cli of candidates) {
    const result = await run(cli);
    if (result.missing) continue;
    return parseTailscaleProfiles(result.stdout);
  }
  return [];
}
