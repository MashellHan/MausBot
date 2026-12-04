import type { TailscalePeer } from "./tailnet.mjs";

export interface DiscoveredTailnetPeer {
  status: "ready" | "unshared";
  environmentId: string | null;
  label: string;
  version: string | null;
  origin: string;
  https: boolean;
  dnsName: string;
  hostName: string;
  os: string | null;
  online: boolean;
  sameAccount?: true;
}

export interface TailnetPeersSnapshot {
  peers: DiscoveredTailnetPeer[];
  scannedAt: number;
  tailnetReady: boolean;
}

export type TailnetOriginProbeResult =
  | { status: "ready"; environmentId: string; label: string | null; version: string | null }
  | { status: "unshared" }
  | null;

export declare function probeTailnetOrigin(
  origin: string,
  options?: { fetch?: typeof fetch; timeoutMs?: number },
): Promise<TailnetOriginProbeResult>;

export declare function createTailnetPeerDiscovery(deps: {
  listPeers: () => Promise<TailscalePeer[]>;
  probe?: (origin: string, peer: TailscalePeer) => Promise<TailnetOriginProbeResult>;
  fetch?: typeof fetch;
  ownEnvironmentId?: () => Promise<string | null>;
  savedOrigins?: () => Iterable<string>;
  tailnet?: (() => boolean) | null;
  port?: number;
  concurrency?: number;
  timeoutMs?: number;
  ttlMs?: number;
  now?: () => number;
  onChange?: ((snapshot: TailnetPeersSnapshot) => void) | null;
}): {
  scan: (options?: { force?: boolean; sameAccountOnly?: boolean; includeSaved?: boolean }) => Promise<TailnetPeersSnapshot>;
  cached: () => TailnetPeersSnapshot | null;
  invalidate: () => void;
};
