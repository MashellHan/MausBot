import type { ServerFrame } from "../../shared/wire";
import { parsePeerBotStoreId, setActivePeerId } from "@/lib/active-peer";
import { mergePeerBots, namespacePeerBotPayload, namespacePeerFrame, peerBotHasConversation, shouldIncludePeerBot, type PeerBotSummary } from "@/lib/peer-bots";
import { openLiveEvents } from "@/lib/live-events";
import type { Action, AppState, Bot, ConfigStatus, InstanceInfo } from "./store";

type HydratePeerAware = Extract<Action, { type: "hydrate" }>;

export function preservePeerBotsOnHydrate(currentBots: readonly Bot[], hydratedBots: readonly Bot[]): Bot[] {
  const peerBots = currentBots.filter((bot) => Boolean(bot.peerId));
  return peerBots.length > 0 ? [...hydratedBots, ...peerBots] : [...hydratedBots];
}

export function reducePeerAction(
  state: AppState,
  action: Extract<Action, { type: "peerBotsLoaded" | "peerBotHydrated" | "peerConfigLoaded" | "peerInstancesLoaded" }>,
): AppState {
  switch (action.type) {
    case "peerBotsLoaded":
      return { ...state, bots: mergePeerBots(state.bots, action.peerBots) };
    case "peerBotHydrated": {
      const namespaced = namespacePeerBotPayload(action.peerId, action.peerName, action.bot);
      const exists = state.bots.some((bot) => bot.id === namespaced.id);
      const isSelected = state.selectedId === namespaced.id;
      if (!exists && !isSelected && !shouldIncludePeerBot({
        defaultBot: Boolean(namespaced.defaultBot),
        hasConversation: peerBotHasConversation(namespaced),
      })) {
        return state;
      }
      const bots = exists
        ? state.bots.map((bot) => (bot.id === namespaced.id ? { ...bot, ...namespaced } : bot))
        : [...state.bots, namespaced];
      return { ...state, bots };
    }
    case "peerConfigLoaded":
      return { ...state, peerConfigs: { ...state.peerConfigs, [action.peerId]: action.config } };
    case "peerInstancesLoaded":
      return { ...state, peerInstances: { ...state.peerInstances, [action.peerId]: action.instances } };
  }
}

export function syncActivePeerFromSelection(state: AppState): AppState {
  const peer = state.activeView === "chat" ? parsePeerBotStoreId(state.selectedId) : null;
  const nextPeerId = peer?.peerId ?? null;
  setActivePeerId(nextPeerId);
  return (state.activePeerId ?? null) === nextPeerId ? state : { ...state, activePeerId: nextPeerId };
}

export function applyPeerSelectionOnAction(state: AppState, action: Action): AppState {
  if (action.type === "select" || action.type === "hydrate" || action.type === "deleteBot" || action.type === "groupDeleted" || action.type === "botAdded") {
    return syncActivePeerFromSelection(state);
  }
  return state;
}

export function peerHydrateArgs(action: HydratePeerAware): HydratePeerAware {
  return action;
}

export interface PeerLiveSyncOptions {
  peerId: string;
  peerName: string;
  read: <T>(path: string) => Promise<T>;
  onBot: (bot: Bot) => void;
  onConfig: (config: ConfigStatus | null) => void;
  onInstances: (instances: InstanceInfo[]) => void;
  onFrame: (frame: ServerFrame) => void;
}

export function startActivePeerSync(options: PeerLiveSyncOptions): () => void {
  const { peerId, peerName, read, onBot, onConfig, onInstances, onFrame } = options;
  let alive = true;
  const hydratePeer = async (): Promise<boolean> => {
    try {
      const [botsRes, configRes, instancesRes] = await Promise.all([
        read<{ bots?: Bot[] }>("/api/bots?messages=200&tail=20"),
        read<ConfigStatus>("/api/config").catch(() => null),
        read<{ instances?: InstanceInfo[] }>("/api/instances").catch(() => null),
      ]);
      if (!alive) return false;
      if (configRes) onConfig(configRes);
      if (Array.isArray(instancesRes?.instances)) onInstances(instancesRes.instances);
      for (const bot of botsRes?.bots ?? []) {
        onBot(bot);
      }
      return true;
    } catch {
      return false;
    }
  };
  void hydratePeer();
  const stopLive = openLiveEvents({
    peerId,
    onSnapshotRequired: hydratePeer,
    onFrame: (frame) => {
      if (!alive) return;
      onFrame(namespacePeerFrame(peerId, peerName, frame as ServerFrame));
    },
  });
  return () => {
    alive = false;
    stopLive();
  };
}

export function extractPeerSummariesFromBots(bots: readonly Bot[]): PeerBotSummary[] {
  return bots
    .filter((bot) => Boolean(bot.peerId))
    .map((bot) => ({
      id: bot.peerBotId ?? bot.id,
      peerId: bot.peerId!,
      peerName: bot.peerName ?? bot.peerId!,
      name: bot.name,
      section: bot.section ?? null,
      title: bot.title,
      unread: bot.unread ? 1 : 0,
      busy: bot.busy,
      activity: bot.activity ?? null,
      defaultBot: Boolean(bot.defaultBot),
      hasConversation: peerBotHasConversation(bot),
    }));
}
