import { homedir } from "node:os";
import { join } from "node:path";

/** How this CLI was started, so every command it prints can be pasted as is: `npx openmausbot`, `pnpm omb` in a
 * checkout, the Docker image's `docker compose exec omb openmausbot` (OMB_CLI_PREFIX), or plain `openmausbot`. */
export function cliPrefix(env: NodeJS.ProcessEnv = process.env, script = process.argv[1] ?? ""): string {
  const fixed = env.OMB_CLI_PREFIX?.trim();
  if (fixed) return fixed;
  if (env.npm_lifecycle_event === "omb") return "pnpm omb";
  // npm 7+ runs an `npx` package from its cache's `_npx` folder (npm_command=exec alone also marks `npx vitest`).
  if (/[\\/]_npx[\\/]/.test(script)) return "npx openmausbot";
  return "openmausbot";
}

/** `openmausbot <rest>` the way this CLI was started. */
export function cliCommand(rest: string, env?: NodeJS.ProcessEnv, script?: string): string {
  return `${cliPrefix(env, script)} ${rest}`;
}

/** The command that makes a sign-in link on this server's own machine. `docker compose` finds the server only from its
 * folder, which is the installer's here, as in the licence card's command. */
export function pairCommand(server: ServerPlace, prefix?: string): string {
  const command = commandFor(server, { prefix })("pair");
  return command.startsWith("docker compose ") ? `cd /opt/openmausbot && sudo ${command}` : command;
}

/** One argument for a shell on `platform`: unquoted when plain, single-quoted on POSIX, double-quoted on Windows. */
function shellWord(text: string, platform: NodeJS.Platform): string {
  if (platform === "win32") return /^[\w./:\\-]+$/.test(text) ? text : `"${text.replaceAll('"', '\\"')}"`;
  return /^[\w./:-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

export type CommandWriter = (name?: string) => string;

/** These start a server or read its files, so they take the folder; every other command asks the server that runs on the port. */
const TAKES_FOLDER = /^(?:--|(?:setup|serve|service|access|account|login)\b)/;

/** `tokenFile`: this server answers pairing commands only to an admin's token. */
export interface ServerPlace { port: number; dataDir: string; tokenFile?: string | undefined }

/** Writes a command for the server on this port and data folder, to be pasted as it is; without a name, the one that starts it. */
export function commandFor({ port, dataDir, tokenFile }: ServerPlace, { platform = process.platform, prefix = cliPrefix() }: { platform?: NodeJS.Platform; prefix?: string | undefined } = {}): CommandWriter {
  const folder = dataDir === join(homedir(), ".openmausbot") ? "" : ` --data-dir ${shellWord(dataDir, platform)}`;
  return (name = "") => {
    const takesFolder = !name || TAKES_FOLDER.test(name);
    const at = port !== 8799 || (folder && !takesFolder) ? ` --port ${port}` : "";
    const token = tokenFile && /^(?:pair|devices)\b/.test(name) ? ` --token-file ${shellWord(tokenFile, platform)}` : "";
    return `${prefix}${name ? ` ${name}` : ""}${token}${at}${takesFolder ? folder : ""}`;
  };
}

export function serviceTrustHelp(command: CommandWriter): string {
  const access = command("access add you@example.com");
  return `This server does not treat commands on this computer as its owner (OMB_LOOPBACK_TRUST=service, or a hosted workspace), so it will not pair devices or list sessions for them. Sign in as an admin and use Settings → Phone & devices, let people sign in with their email (${access}${access.includes(" --data-dir ") ? "" : "; if the server has its own data folder, add its --data-dir"}), or restart the server with OMB_LOOPBACK_TRUST=owner.`;
}
