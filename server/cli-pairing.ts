// What `openmausbot serve` and `openmausbot pair` print for a pairing code. A browser on this computer is no longer the
// owner just by being here, so it signs in once with the link printed for it.
import qrcode from "qrcode-terminal";

import { phoneAppAcceptsLink } from "../packages/phone-protocol/src/pairing-code.ts";
import { cliCommand, commandFor, type CommandWriter, type ServerPlace } from "./cli-invocation.ts";
import { checkReach } from "./cli-reach.ts";
import { readListenUrl } from "./listen-url.ts";
import type { PhoneRelayStatus } from "./phone-relay.ts";

/** If the server for this data folder is already running on another port, point at that port. */
export async function atRunningServer<T extends { port: number; dataDir: string }>(options: T, answers: (port: number) => Promise<boolean>): Promise<T> {
  const recorded = readListenUrl(options.dataDir);
  const port = recorded ? Number(recorded.slice(recorded.lastIndexOf(":") + 1)) : options.port;
  return port !== options.port && Number.isInteger(port) && await answers(port) ? { ...options, port } : options;
}

/** For a named port where nothing answers: this folder's server on the port where it does answer, if any, and what to tell the person. */
export async function runningElsewhere<T extends ServerPlace>(options: T, answers: (port: number) => Promise<boolean>): Promise<{ running: T | null; text: string }> {
  const running = await atRunningServer(options, answers), nobody = `No MausBot server answers on port ${options.port}`;
  if (running.port !== options.port) return { running, text: `${nobody}. The one in this data folder runs on port ${running.port}` };
  return { running: null, text: `${nobody} or from the data folder ${options.dataDir}. If yours runs on another port or in another folder, add its --port or --data-dir. To start one: ${commandFor(options)("serve")}` };
}

/** The request went through a proxy, so the server took it for another machine's. */
export function refusedAsRemote(status: number, body: unknown): boolean {
  const error = (body as { error?: unknown } | null)?.error;
  return status === 403 && typeof error === "string" && error.includes("pair this device to use the server remotely");
}

/** For a named port that is a proxy: this folder's server at its own port, unless the proxy leads to another one, and what to tell the person. */
export async function runningBehindProxy<T extends ServerPlace>(options: T, isFolders: (port: number) => Promise<boolean>): Promise<{ running: T | null; text: string }> {
  const running = await atRunningServer(options, isFolders), proxy = `Port ${options.port} is a proxy in front of a MausBot server, which makes codes only on its own port`;
  if (running.port === options.port) return { running: null, text: `${proxy}. No server answers from the data folder ${options.dataDir}. Use the server's own --port, or add its --data-dir.` };
  const reach = await checkReach(running.port, `http://127.0.0.1:${options.port}`);
  if (!reach.ok && reach.kind === "other-server") return { running: null, text: `${proxy}. This data folder's server is a different one, on port ${running.port}. Use the --port of the one behind the proxy, or add its --data-dir.` };
  return { running, text: `${proxy}. The one in this data folder runs on port ${running.port}` };
}

/** The desktop app owns this server, so only the app (or a paired device) may mint a code: say where pairing works instead. */
export function desktopOwnedRefusal(status: number, body: unknown): string | null {
  const error = (body as { error?: unknown } | null)?.error;
  if (status !== 403 || typeof error !== "string" || !error.includes("must come from the desktop app")) return null;
  return "The MausBot desktop app runs this server, so it only pairs devices from the app itself: open MausBot on this computer and use Settings → Phone & devices.";
}

/** A clock time a code works until: "11:22", or "tomorrow 11:22" / a date when it runs past today. */
export function untilText(expiresAt: number, now = Date.now()): string {
  const end = new Date(expiresAt);
  const time = end.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const today = new Date(now);
  if (end.toDateString() === today.toDateString()) return time;
  const tomorrow = new Date(now + 86_400_000);
  return end.toDateString() === tomorrow.toDateString() ? `tomorrow ${time}` : `${end.toLocaleDateString()} ${time}`;
}

/**
 * What `serve` and `pair` print for one pairing code. `link`: the address other devices reach this server at, with the
 * code (null when it has no way in); `localLink`: a browser on this machine (or the Docker host, `localPlace`);
 * `inviteUrl`: the phone-app link only Android's scanner needs; `command` writes the ones to paste.
 */
export function pairingBlock(input: {
  code: string;
  expiresAt: number;
  chatOnly: boolean;
  link: string | null;
  localLink?: string | null;
  localPlace?: "machine" | "docker";
  inviteUrl?: string | null;
  phone?: "ios" | "android";
  command: CommandWriter;
  now?: number;
}): string {
  const scope = input.chatOnly ? "chat and approvals" : "everything";
  const lines = [`Pairing code   ${input.code}   works once, until ${untilText(input.expiresAt, input.now)} · ${scope}`];
  if (!input.link) {
    lines.push("This server is reachable from this machine only, so there's no link for other devices.");
    if (input.localLink) lines.push(`  ${input.localPlace === "docker" ? "Browser on the Docker host" : "Browser on this machine  "}   ${input.localLink}`);
    lines.push(`  Other devices               pick a way in first: ${cliCommand("serve --help")}`);
    return lines.join("\n");
  }
  const scanInvite = input.phone === "android" && Boolean(input.inviteUrl);
  const appRefuses = !scanInvite && !phoneAppAcceptsLink(input.link);
  if (input.phone === "ios" && appRefuses) {
    lines.push(`The MausBot app can't connect to ${new URL(input.link).host}. It needs HTTPS, a home Wi-Fi address or a .ts.net name.`,
      "A browser scan would pair the browser and use up this code.",
      `Run ${input.command("pair --phone")} with --public-url set to a supported address that reaches this server.`);
    return lines.join("\n");
  }
  lines.push(`Link           ${input.link}`);
  lines.push("");
  lines.push("  Desktop app   ＋ → Connect to a server, paste the link");
  if (scanInvite || input.phone === "ios") lines.push("  Phone         scan this with the MausBot app");
  else lines.push(appRefuses ? "  Phone         scan with your camera to open it in the browser" : "  Phone         scan with your camera or the MausBot app");
  lines.push("");
  lines.push(qrToString(scanInvite ? input.inviteUrl! : input.link));
  if (appRefuses) {
    lines.push(`The MausBot app can't connect to ${new URL(input.link).host}. It needs HTTPS, a home Wi-Fi address or a .ts.net name:`);
    lines.push(`give this server an https:// address, or use ${input.command("serve --lan")} or ${input.command("serve --tailscale")} in place of this one.`);
  }
  if (!input.chatOnly) lines.push(`For a phone (chat and approvals only)   ${input.command("pair --phone")}`);
  return lines.join("\n");
}

/** The guided start's one sign-in, for the browser it opens on this computer. */
export function browserSignInLines(localUrl: string, code: string, expiresAt: number, command: CommandWriter = (name = "") => cliCommand(name)): string {
  return [
    "Sign in from a browser on this computer with this link (single use, until",
    `${new Date(expiresAt).toLocaleTimeString()}): ${localUrl}`,
    `or type the code ${code} on the sign-in page. Later: ${command("pair")}`,
  ].join("\n");
}

export function qrToString(text: string): string {
  let out = "";
  qrcode.generate(text, { small: true }, (rendered: string) => {
    out = rendered;
  });
  return out;
}

export function formatSessions(sessions: Array<{ id: string; label: string; scopes: string[]; lastSeenAt: number; expiresAt: number; token?: true }>, command: CommandWriter, now = Date.now()): string {
  const age = (ms: number) => {
    const m = Math.max(0, Math.floor((now - ms) / 60_000));
    return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
  };
  const rows = sessions.map((s) => [s.id, `${s.label || "(unnamed)"}${s.token ? " (token)" : ""}`, s.scopes.includes("admin") ? "admin" : "client", age(s.lastSeenAt), new Date(s.expiresAt).toISOString().slice(0, 10)]);
  const head = ["id", "device", "scope", "last seen", "expires"];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r: string[]) => r.map((c, i) => c.padEnd(widths[i])).join("  ");
  return [line(head), ...rows.map(line), "", `sign one out with: ${command("devices revoke <id>")}`].join("\n");
}

const isStatus = (value: unknown): value is PhoneRelayStatus =>
  typeof value === "object" && value !== null && typeof (value as PhoneRelayStatus).grant === "string" && typeof (value as PhoneRelayStatus).relay === "string";

/** Until the control plane tells a server from a desktop, a machine that takes a relay token gives back its tunnel. */
export const RELAY_NOT_WITH_TUNNEL = "--relay cannot be used on a machine whose saved choice is a tunnel address: a relay token would make the tunnel go for good. Start with --local, or use the relay on a machine signed in with `openmausbot login --relay`.";

/** Why phones cannot pair through the relay yet, in words for the person at the terminal; empty when they can. */
export function relayProblemLines(status: PhoneRelayStatus | null, command: CommandWriter): string[] {
  if (!status) return [`MausBot Relay is off on this server. Start it with: ${command("serve --relay")}`];
  if (status.grant === "tunnel") return [`MausBot Relay stays off here: ${status.reason ?? "this machine holds a tunnel address"}. A relay token would make that tunnel go for good; use the relay on a machine signed in with ${cliCommand("login --relay")}.`];
  if (status.grant === "signed-out") return [`MausBot Relay needs this machine signed in to a MausBot account: ${command("login --relay")} (then leave the server running; it connects within a minute).`];
  if (status.grant === "unavailable") return ["MausBot Relay is not available for this machine right now. The server keeps working here; it asks again every half hour."];
  if (status.grant === "failed") return ["The MausBot account service did not answer. The server keeps working here and keeps trying."];
  if (status.grant === "waiting") return ["Still asking the MausBot account service for a relay pass…"];
  if (status.relay !== "connected") return ["Can't reach MausBot Relay yet. The server keeps working here and keeps trying; phones pair once it connects."];
  return [];
}

/** The relay block for a phone code, or null when the server did not answer with a relay link. */
export function relayPairingBlock(body: Record<string, unknown>, chatOnly: boolean, command: CommandWriter, now = Date.now()): string | null {
  const invite = typeof body.inviteUrl === "string" && body.inviteUrl.includes("&e2e=") ? body.inviteUrl : null;
  if (!chatOnly || !isStatus(body.relay) || !invite || typeof body.expiresAt !== "number") return null;
  const lines = [
    `Phone pairing   works once, until ${untilText(body.expiresAt, now)} · chat and approvals`,
    "  Scan with the MausBot app. It connects through MausBot Relay, end-to-end encrypted: no address, open port or VPN needed.",
    "",
    qrToString(invite),
    ...relayProblemLines(body.relay, command),
    `Paired phones: ${body.relay.phones} of ${body.relay.maxPhones}. Remove one: ${command("devices revoke ID")}`,
  ];
  return lines.join("\n");
}

/** Waits for the relay to connect, then prints a phone code; otherwise says why not. True when it printed a code. A
 * service's output lands in its log on every start, so the one-time credential is printed only at a terminal. */
export async function showRelayPairing(input: {
  tty: boolean;
  status: () => Promise<unknown>;
  mint: () => Promise<string>;
  log: (line: string) => void;
  command: CommandWriter;
  waitMs?: number;
}): Promise<boolean> {
  if (!input.tty) {
    input.log(`Pair a phone: ${input.command("pair --phone")}`);
    return false;
  }
  const deadline = Date.now() + (input.waitMs ?? 20_000);
  let status: PhoneRelayStatus | null = null;
  for (;;) {
    const read = await input.status().catch(() => null);
    status = isStatus(read) ? read : null;
    if (!status || (status.grant === "ok" && status.relay === "connected") || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (status?.grant === "ok") {
    input.log(await input.mint());
    return true;
  }
  for (const line of relayProblemLines(status, input.command)) input.log(line);
  if (status?.grant !== "tunnel") input.log(`Then: ${input.command("pair --phone")}`);
  return false;
}
