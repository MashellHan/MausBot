// What Tailscale says about this computer, and the exact names and addresses a share on the tailnet answers to. Runs
// nothing and imports nothing, so the window's bundle can read it too.

const TAILSCALE_V6 = /^fd7a:115c:a1e0:/i;
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const TAILNET_NAME = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})*\\.ts\\.net$`);
const NODE_NAME = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})+$`);

/** Default HTTPS ports `tailscale serve` tries in order when alternate-port fallback is enabled. */
export const DEFAULT_HTTPS_SERVE_PORTS = Object.freeze([443, 8443, 10000]);

/** An address as a socket reports it, without the IPv4-mapped prefix, zone or brackets. */
export const bareAddress = (address) => String(address ?? "").trim().replace(/^\[|\]$/g, "").replace(/^::ffff:(?=\d)/i, "").replace(/%.*$/, "").toLowerCase();

function ipv4(address) {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!parts) return null;
  const octets = parts.slice(1).map(Number);
  return octets.some((octet) => octet > 255) ? null : octets;
}

/** Tailscale's own ranges: 100.64.0.0/10 and fd7a:115c:a1e0::/48. 100.64/10 is RFC 6598 shared space that carrier NAT
 * and other VPNs use too, so on its own it never proves a tailnet. */
export function inTailscaleRange(address) {
  const value = bareAddress(address);
  const v4 = ipv4(value);
  if (v4) return v4[0] === 100 && v4[1] >= 64 && v4[1] <= 127;
  return TAILSCALE_V6.test(value);
}

/** A MagicDNS name, like `macmini.tail1234.ts.net`; a trailing dot is allowed. */
export function isTailnetName(host) {
  return TAILNET_NAME.test(String(host ?? "").trim().toLowerCase().replace(/\.$/, ""));
}

/** The name Tailscale itself gives this computer: a MagicDNS name, or on a tailnet run by a control server such as
 * Headscale, a name under that tailnet's own suffix (`mini.example.internal`). Two labels at least, never an address. */
export function isNodeName(host) {
  const name = String(host ?? "").trim().toLowerCase().replace(/\.$/, "");
  return NODE_NAME.test(name) && !/^[0-9.]+$/.test(name);
}

/** A host only a tailnet reaches: a MagicDNS name or an address in Tailscale's ranges. */
export const isTailnetHost = (host) => isTailnetName(host) || inTailscaleRange(host);

/** Extracts the tailnet DNS suffix (e.g. `tail1234.ts.net` from `macmini.tail1234.ts.net`), or null. */
export function tailnetSuffix(host) {
  const clean = String(host ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!isNodeName(clean)) return null;
  const parts = clean.split(".");
  if (clean.endsWith(".ts.net")) return parts.length >= 4 ? parts.slice(1).join(".") : null;
  return parts.length >= 3 ? parts.slice(1).join(".") : null;
}

/** Whether two tailnet hostnames (or suffixes) belong to the same tailnet. */
export function sameTailnet(hostOrSuffixA, hostOrSuffixB) {
  const normalize = (value) => {
    const clean = String(value ?? "").trim().toLowerCase().replace(/\.$/, "");
    if (!clean) return null;
    if (isTailnetName(clean)) {
      const parts = clean.split(".");
      return parts.length >= 4 ? parts.slice(1).join(".") : clean;
    }
    return clean;
  };
  const a = normalize(hostOrSuffixA);
  const b = normalize(hostOrSuffixB);
  return Boolean(a && b && a === b);
}

const currentPlatform = () => (typeof process !== "undefined" ? process.platform : "linux");

const POSIX_TAILSCALE_PATHS = Object.freeze(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]);

const DEFAULT_WINDOWS_TAILSCALE_DIRS = Object.freeze([
  "C:\\Program Files\\Tailscale",
  "C:\\Program Files (x86)\\Tailscale",
]);

function readEnvCaseInsensitive(env, name) {
  if (!env || typeof env !== "object") return "";
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function joinWindowsPath(base, leaf) {
  return `${String(base).replace(/[\\/]+$/, "")}\\${leaf}`;
}

function dedupePathEntries(entries, caseInsensitive) {
  const seen = new Set();
  const result = [];
  for (const raw of entries) {
    const entry = String(raw ?? "").trim();
    if (!entry) continue;
    const key = caseInsensitive ? entry.replace(/[\\/]+$/, "").toLowerCase() : entry;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
  }
  return result;
}

/** Standard Tailscale installation directories on Windows, honoring env overrides before C: defaults. */
export function windowsTailscaleDirs(env = typeof process !== "undefined" ? process.env : {}) {
  const dirs = [];
  for (const key of ["ProgramFiles", "ProgramFiles(x86)", "LocalAppData"]) {
    const base = readEnvCaseInsensitive(env, key);
    if (base) dirs.push(joinWindowsPath(base, "Tailscale"));
  }
  return dedupePathEntries([...dirs, ...DEFAULT_WINDOWS_TAILSCALE_DIRS], true);
}

/** Platform-appropriate Tailscale CLI candidate paths (never the standalone macOS GUI app). */
export function tailscaleCliCandidates({ env = typeof process !== "undefined" ? process.env : {}, platform = currentPlatform() } = {}) {
  if (platform === "win32") {
    return [
      ...windowsTailscaleDirs(env).map((dir) => joinWindowsPath(dir, "tailscale.exe")),
      "tailscale.exe",
    ];
  }
  return [
    "/opt/homebrew/bin/tailscale",
    "/usr/local/bin/tailscale",
    "/usr/bin/tailscale",
    "/run/current-system/sw/bin/tailscale",
    "tailscale",
  ];
}

/** The macOS app's command-line tool chooses CLI mode from its environment; keep it explicit.
 * https://tailscale.com/docs/reference/tailscale-cli?tab=macos */
export function tailscaleEnvironment(env = typeof process !== "undefined" ? process.env : {}, platform = currentPlatform()) {
  const source = env && typeof env === "object" ? env : {};
  if (platform === "win32") {
    const next = { ...source };
    const existing = [];
    for (const key of Object.keys(next)) {
      if (key.toLowerCase() === "path") {
        if (typeof next[key] === "string" && next[key]) existing.push(...next[key].split(";"));
        delete next[key];
      }
    }
    return {
      ...next,
      PATH: dedupePathEntries([...existing, ...windowsTailscaleDirs(source)], true).join(";"),
      TAILSCALE_BE_CLI: "1",
    };
  }
  const existing = typeof source.PATH === "string" && source.PATH ? source.PATH.split(":") : [];
  return {
    ...source,
    PATH: dedupePathEntries([...existing, ...POSIX_TAILSCALE_PATHS], false).join(":"),
    TAILSCALE_BE_CLI: "1",
  };
}

/** Addresses on Tailscale's own interface: `tailscale0` on Linux, "Tailscale" on Windows, and on macOS the utun that
 * carries a fd7a:115c:a1e0::/48 address. IPv4 first. */
export function tailnetInterfaceAddresses(interfaces) {
  const found = [];
  for (const [name, entries = []] of Object.entries(interfaces ?? {})) {
    const list = entries ?? [];
    if (!/^tailscale/i.test(name) && !list.some((entry) => TAILSCALE_V6.test(entry?.address ?? ""))) continue;
    for (const entry of list) {
      const address = bareAddress(entry?.address);
      if (inTailscaleRange(address) && !found.includes(address)) found.push(address);
    }
  }
  return found.sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
}

export const onTailnet = (interfaces) => tailnetInterfaceAddresses(interfaces).length > 0;

function parseTailscaleObject(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout ?? ""));
  } catch {
    return null;
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
}

const sortAddresses = (ips) =>
  (Array.isArray(ips) ? ips : []).map(bareAddress).filter(inTailscaleRange).sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));

/**
 * One `tailscale status --json`, read: `state` is "ready" (signed in and connected), "signed-out", "not-running" or
 * "needs-approval"; `name` this computer's MagicDNS name; `addresses` its tailnet addresses; `https` whether the tailnet
 * hands out certificates (`CertDomains`, or the `https` capability in `Self.CapMap`), without which `tailscale serve`
 * waits on an enablement link. Null when the text is not that JSON.
 */
export function readTailscaleStatusJson(stdout) {
  const parsed = parseTailscaleObject(stdout);
  if (!parsed) return null;
  const self = parsed.Self && typeof parsed.Self === "object" ? parsed.Self : {};
  const dns = typeof self.DNSName === "string" ? self.DNSName.trim().toLowerCase().replace(/\.$/, "") : "";
  const backend = typeof parsed.BackendState === "string" ? parsed.BackendState : "";
  const state = backend === "Running" ? "ready" : backend === "NeedsMachineAuth" ? "needs-approval" : backend === "Stopped" || backend === "Starting" || backend === "NoState" ? "not-running" : "signed-out";
  const addresses = sortAddresses(self.TailscaleIPs);
  const certDomains = Array.isArray(parsed.CertDomains) && parsed.CertDomains.some((domain) => typeof domain === "string" && domain);
  const capability = self.CapMap && typeof self.CapMap === "object" && Object.hasOwn(self.CapMap, "https");
  return { state, name: isNodeName(dns) ? dns : null, addresses, https: Boolean(certDomains || capability) };
}

/**
 * Richer view of `tailscale status --json` for multi-tailnet and peer discovery: includes the active tailnet identity
 * (`CurrentTailnet` / `MagicDNSSuffix`) and all valid tailnet peers (online first). Null when stdout is not status JSON.
 */
export function readTailscaleNetworkJson(stdout) {
  const parsed = parseTailscaleObject(stdout);
  if (!parsed) return null;
  const base = readTailscaleStatusJson(stdout);
  if (!base) return null;
  const current = parsed.CurrentTailnet && typeof parsed.CurrentTailnet === "object" ? parsed.CurrentTailnet : {};
  const rawSuffix = typeof current.MagicDNSSuffix === "string" && current.MagicDNSSuffix.trim()
    ? current.MagicDNSSuffix
    : typeof parsed.MagicDNSSuffix === "string" ? parsed.MagicDNSSuffix : "";
  const magicDnsSuffix = rawSuffix.trim().toLowerCase().replace(/\.$/, "") || (base.name ? tailnetSuffix(base.name) : null);
  const tailnetName = typeof current.Name === "string" && current.Name.trim() ? current.Name.trim() : magicDnsSuffix;
  const peers = [];
  if (parsed.Peer && typeof parsed.Peer === "object" && !Array.isArray(parsed.Peer)) {
    for (const [key, value] of Object.entries(parsed.Peer)) {
      if (!value || typeof value !== "object") continue;
      const dns = typeof value.DNSName === "string" ? value.DNSName.trim().toLowerCase().replace(/\.$/, "") : "";
      const dnsName = isNodeName(dns) ? dns : null;
      const addresses = sortAddresses(value.TailscaleIPs);
      if (!dnsName && addresses.length === 0) continue;
      const hostName = typeof value.HostName === "string" && value.HostName.trim()
        ? value.HostName.trim()
        : dnsName ? dnsName.split(".")[0] : addresses[0];
      peers.push({
        id: typeof value.ID === "string" && value.ID ? value.ID : key,
        hostName,
        dnsName,
        tailnet: dnsName ? tailnetSuffix(dnsName) : magicDnsSuffix,
        addresses,
        os: typeof value.OS === "string" && value.OS.trim() ? value.OS.trim().toLowerCase() : null,
        online: value.Online === true,
        active: value.Active === true,
      });
    }
  }
  peers.sort((a, b) => Number(b.online) - Number(a.online) || Number(b.active) - Number(a.active) || a.hostName.localeCompare(b.hostName));
  return { ...base, tailnet: { name: tailnetName || null, magicDnsSuffix: magicDnsSuffix || null }, peers };
}

/**
 * Parses `tailscale switch --list` output (ID, Tailnet, Account) so callers can detect multiple Tailscale profiles
 * on the same machine and see which tailnet is currently active (marked with `*`).
 */
export function parseTailscaleProfiles(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const profiles = [];
  for (const line of lines) {
    if (/^id\s+tailnet\s+account$/i.test(line)) continue;
    const match = /^(\S+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const [, id, tailnet, rawAccount] = match;
    const active = rawAccount.endsWith("*");
    const account = active ? rawAccount.slice(0, -1).trim() : rawAccount.trim();
    profiles.push({ id, tailnet, account, active });
  }
  return profiles;
}

/** Whether `tailscale serve status --json` has anything on `port`, foreground sessions included. Unreadable counts as
 * taken: a share the person made themselves is never replaced on a guess. */
export function servePortTaken(stdout, port = 443) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return true;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return true;
  const holds = (config) => Boolean(config?.TCP && Object.hasOwn(config.TCP, String(port)));
  return holds(parsed) || Object.values(parsed.Foreground ?? {}).some(holds);
}

/** Picks the first port from `ports` not currently occupied in `tailscale serve status --json`, or null if none are free. */
export function pickAvailableServePort(stdout, ports = DEFAULT_HTTPS_SERVE_PORTS) {
  for (const port of ports) {
    if (Number.isInteger(port) && port > 0 && port <= 65535 && !servePortTaken(stdout, port)) return port;
  }
  return null;
}

function normalizedTailnetName(value) {
  if (typeof value !== "string") return null;
  const dns = value.trim().toLowerCase().replace(/\.$/, "");
  return isTailnetName(dns) ? dns : null;
}

function tailnetAddresses(values) {
  const unique = [];
  for (const raw of Array.isArray(values) ? values : []) {
    const address = bareAddress(raw);
    if (inTailscaleRange(address) && !unique.includes(address)) unique.push(address);
  }
  return unique.sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
}

function parsedLastSeen(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  // Go's zero time.Time marshals as "0001-01-01T00:00:00Z", which parses negative.
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function normalizeUserId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^\d{1,32}$/.test(value.trim())) return value.trim();
  return null;
}

function isTaggedLogin(rawLogin) {
  return typeof rawLogin === "string" && rawLogin.trim().toLowerCase() === "tagged-devices";
}

function peerOwnedBySelf(peer, selfUserId, selfTagged, users) {
  if (selfTagged || !selfUserId) return false;
  if (peer.ShareeNode === true) return false;
  const tags = Array.isArray(peer.Tags) ? peer.Tags.filter((tag) => typeof tag === "string" && tag.trim()) : [];
  if (tags.length > 0) return false;
  const peerUserId = normalizeUserId(peer.UserID);
  if (!peerUserId || peerUserId !== selfUserId) return false;
  const profile = users[peerUserId];
  if (isTaggedLogin(profile?.LoginName)) return false;
  return true;
}

/**
 * Peers reported by `tailscale status --json`, excluding this computer and any peer lacking a valid MagicDNS name or
 * tailnet address. Null when the text is not that JSON.
 */
export function readTailscalePeersJson(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout ?? ""));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const ready = parsed.BackendState === "Running";
  if (!ready || !parsed.Peer || typeof parsed.Peer !== "object" || Array.isArray(parsed.Peer)) {
    return { ready, peers: [] };
  }
  const self = parsed.Self && typeof parsed.Self === "object" ? parsed.Self : {};
  const users = parsed.User && typeof parsed.User === "object" && !Array.isArray(parsed.User) ? parsed.User : {};
  const selfId = typeof self.ID === "string" && self.ID ? self.ID : null;
  const selfKey = typeof self.PublicKey === "string" && self.PublicKey ? self.PublicKey : null;
  const selfDns = normalizedTailnetName(self.DNSName);
  const selfAddresses = new Set(tailnetAddresses(self.TailscaleIPs));
  const selfUserId = normalizeUserId(self.UserID);
  const selfTags = Array.isArray(self.Tags) ? self.Tags.filter((tag) => typeof tag === "string" && tag.trim()) : [];
  const selfTagged = self.ShareeNode === true || selfTags.length > 0 || (selfUserId !== null && isTaggedLogin(users[selfUserId]?.LoginName));
  const seenDns = new Set();
  const peers = [];
  for (const [key, peer] of Object.entries(parsed.Peer)) {
    if (!peer || typeof peer !== "object" || Array.isArray(peer)) continue;
    if (selfId && peer.ID === selfId) continue;
    if (selfKey && (key === selfKey || peer.PublicKey === selfKey)) continue;
    const dnsName = normalizedTailnetName(peer.DNSName);
    if (!dnsName || dnsName === selfDns || seenDns.has(dnsName)) continue;
    const addresses = tailnetAddresses(peer.TailscaleIPs);
    if (addresses.length === 0 || addresses.some((address) => selfAddresses.has(address))) continue;
    seenDns.add(dnsName);
    const hostName = typeof peer.HostName === "string" && peer.HostName.trim() ? peer.HostName.trim().slice(0, 128) : dnsName.split(".")[0];
    const os = typeof peer.OS === "string" && peer.OS.trim() ? peer.OS.trim().toLowerCase().slice(0, 32) : null;
    const sameAccount = peerOwnedBySelf(peer, selfUserId, selfTagged, users);
    peers.push({
      dnsName,
      hostName,
      os,
      online: peer.Online === true,
      addresses,
      lastSeen: parsedLastSeen(peer.LastSeen),
      ...(sameAccount ? { sameAccount: true } : {}),
    });
  }
  peers.sort((a, b) => Number(b.online) - Number(a.online) || a.dnsName.localeCompare(b.dnsName));
  return { ready, peers };
}

const authority = (host, port) => (host.includes(":") ? `[${host}]` : host) + (port ? `:${port}` : "");

/** The address another computer opens: `https://<name>` when `tailscale serve` fronts this one with HTTPS, else
 * `http://<name>:<port>` (inside WireGuard, so encrypted despite the http). */
export function tailnetOrigin(name, port, https = false) {
  if (https) return port && port !== 443 ? `https://${name}:${port}` : `https://${name}`;
  return `http://${authority(name, port)}`;
}

/**
 * Security: the only Host headers a listener on the tailnet answers, exactly: its MagicDNS name and the addresses it is
 * bound to, each with its port. A page that rebinds its own name to a tailnet address sends that name, so it is refused.
 * Pass `allowCustomDomain: true` for Headscale / custom tailnet suffixes.
 */
export function tailnetHosts({ name, addresses = [], port, allowCustomDomain = false }) {
  const hosts = new Set();
  if (isTailnetName(name) || (allowCustomDomain && isNodeName(name))) {
    const bare = name.toLowerCase().replace(/\.$/, "");
    hosts.add(authority(bare, port));
  }
  for (const address of addresses) {
    const value = bareAddress(address);
    if (value) hosts.add(authority(value, port));
  }
  return hosts;
}
