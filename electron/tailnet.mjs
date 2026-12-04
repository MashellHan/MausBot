// What Tailscale says about this computer, and the exact names and addresses a share on the tailnet answers to. Runs
// nothing and imports nothing, so the window's bundle can read it too.

const TAILSCALE_V6 = /^fd7a:115c:a1e0:/i;
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const TAILNET_NAME = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})*\\.ts\\.net$`);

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

/** A host only a tailnet reaches: a MagicDNS name or an address in Tailscale's ranges. */
export const isTailnetHost = (host) => isTailnetName(host) || inTailscaleRange(host);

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

/**
 * One `tailscale status --json`, read: `state` is "ready" (signed in and connected), "signed-out", "not-running" or
 * "needs-approval"; `name` this computer's MagicDNS name; `addresses` its tailnet addresses; `https` whether the tailnet
 * hands out certificates (`CertDomains`, or the `https` capability in `Self.CapMap`), without which `tailscale serve`
 * waits on an enablement link. Null when the text is not that JSON.
 */
export function readTailscaleStatusJson(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout ?? ""));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const self = parsed.Self && typeof parsed.Self === "object" ? parsed.Self : {};
  const dns = typeof self.DNSName === "string" ? self.DNSName.trim().toLowerCase().replace(/\.$/, "") : "";
  const backend = typeof parsed.BackendState === "string" ? parsed.BackendState : "";
  const state = backend === "Running" ? "ready" : backend === "NeedsMachineAuth" ? "needs-approval" : backend === "Stopped" || backend === "Starting" || backend === "NoState" ? "not-running" : "signed-out";
  const addresses = (Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : []).map(bareAddress).filter(inTailscaleRange);
  const certDomains = Array.isArray(parsed.CertDomains) && parsed.CertDomains.some((domain) => typeof domain === "string" && domain);
  const capability = self.CapMap && typeof self.CapMap === "object" && Object.hasOwn(self.CapMap, "https");
  return { state, name: isTailnetName(dns) ? dns : null, addresses: addresses.sort((a, b) => Number(a.includes(":")) - Number(b.includes(":"))), https: Boolean(certDomains || capability) };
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
 */
export function tailnetHosts({ name, addresses = [], port }) {
  const hosts = new Set();
  if (isTailnetName(name)) {
    const bare = name.toLowerCase().replace(/\.$/, "");
    hosts.add(authority(bare, port));
  }
  for (const address of addresses) {
    const value = bareAddress(address);
    if (value) hosts.add(authority(value, port));
  }
  return hosts;
}
