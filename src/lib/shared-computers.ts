import { useEffect, useState } from "react";
import { productName } from "@/lib/brand";
import { t } from "@/lib/i18n";
import { api, type Bot } from "@/state/store";

export interface SharedComputerItem {
  id: string;
  name: string;
  platform: "darwin" | "win32" | "linux" | null;
  online: boolean;
  busy: boolean;
  lent: boolean;
  lastSeenAt: number;
}

interface RawSharedComputerStatus {
  id: string;
  name: string;
  online: boolean;
  busy?: boolean;
  lastSeenAt?: number;
}

interface RawKnownLentComputer {
  id: string;
  name: string;
  platform?: "darwin" | "win32" | "linux" | null;
  online: boolean;
  busy?: boolean;
  lent?: boolean;
  lastSeenAt?: number;
}

interface SharedComputersApiResponse {
  computers?: RawSharedComputerStatus[];
  known?: RawKnownLentComputer[];
}

export function normalizeSharedComputers(
  response: SharedComputersApiResponse | null | undefined,
  pinned?: { id?: string; name?: string },
): SharedComputerItem[] {
  const byId = new Map<string, SharedComputerItem>();
  for (const known of response?.known ?? []) {
    if (!known?.id || !known?.name) continue;
    byId.set(known.id, {
      id: known.id,
      name: known.name,
      platform: known.platform ?? null,
      online: Boolean(known.online),
      busy: Boolean(known.busy),
      lent: known.lent !== false,
      lastSeenAt: known.lastSeenAt ?? 0,
    });
  }
  for (const live of response?.computers ?? []) {
    if (!live?.id || !live?.name) continue;
    const existing = byId.get(live.id);
    byId.set(live.id, {
      id: live.id,
      name: live.name,
      platform: existing?.platform ?? null,
      online: Boolean(live.online),
      busy: Boolean(live.busy ?? existing?.busy),
      lent: true,
      lastSeenAt: Math.max(live.lastSeenAt ?? 0, existing?.lastSeenAt ?? 0),
    });
  }
  if (pinned?.id && !byId.has(pinned.id)) {
    byId.set(pinned.id, {
      id: pinned.id,
      name: pinned.name?.trim() || "Shared computer",
      platform: null,
      online: false,
      busy: false,
      lent: false,
      lastSeenAt: 0,
    });
  }
  return [...byId.values()].sort(
    (a, b) => Number(b.online) - Number(a.online) || Number(b.lent) - Number(a.lent) || b.lastSeenAt - a.lastSeenAt,
  );
}

export function sharedComputerStatusKind(computer: Pick<SharedComputerItem, "online" | "lent">): "online" | "offline" | "paused" {
  if (computer.online) return "online";
  return computer.lent ? "offline" : "paused";
}

export function sharedComputerSummaryLine(computer: Pick<SharedComputerItem, "name" | "online" | "lent">): string {
  const kind = sharedComputerStatusKind(computer);
  return t(
    kind === "online"
      ? "computer.shared.lineOnline"
      : kind === "offline"
        ? "computer.shared.lineOffline"
        : "computer.shared.linePaused",
    { computer: computer.name, app: productName() },
  );
}

export function useBotSharedComputers(
  bot: Pick<Bot, "sharedComputerId" | "sharedComputerName">,
  enabled = true,
): { computers: SharedComputerItem[]; pinned: SharedComputerItem | undefined; summaryLine: string | null } {
  const live = useSharedComputers(enabled);
  const computers = normalizeSharedComputers(
    { known: live },
    bot.sharedComputerId ? { id: bot.sharedComputerId, name: bot.sharedComputerName } : undefined,
  );
  const pinned = bot.sharedComputerId
    ? computers.find((candidate) => candidate.id === bot.sharedComputerId)
    : undefined;
  return { computers, pinned, summaryLine: pinned ? sharedComputerSummaryLine(pinned) : null };
}

export function useSharedComputers(enabled = true): SharedComputerItem[] {
  const [computers, setComputers] = useState<SharedComputerItem[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const load = () => {
      void api<SharedComputersApiResponse>("/api/shared-computers", { background: true })
        .then((response) => {
          if (alive) setComputers(normalizeSharedComputers(response));
        })
        .catch(() => undefined);
    };
    load();
    const timer = typeof window !== "undefined" ? window.setInterval(load, 15_000) : undefined;
    return () => {
      alive = false;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [enabled]);
  return computers;
}
