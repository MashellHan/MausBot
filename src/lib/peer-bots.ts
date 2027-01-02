import { MASCOT_FACE_COLORS, type MascotFaceColor } from "../../shared/bot-avatar-meta";
import { BOT_BODY_IDS, type BotBodyId } from "../../shared/bot-body-meta";
import type { ServerFrame } from "../../shared/wire";
import { MAUS_COLOR_NAMES, type MausColor } from "@/lib/mascot";
import type { Bot } from "@/state/store";
import { getActivePeerId, parsePeerBotStoreId, peerBotStoreId } from "./active-peer";

export interface PeerSummary {
  id: string;
  name: string;
  local: boolean;
  online: boolean;
  platform?: string;
}

export interface PeerBotSummary {
  id: string;
  peerId: string;
  peerName: string;
  name: string;
  section?: string | null;
  title?: string | null;
  color?: string;
  mascotBody?: string;
  mascotFaceColor?: string;
  chiefOfStaff?: boolean;
  threadId?: string | null;
  unread?: number;
  busy?: boolean;
  activity?: string | null;
  defaultBot?: boolean;
  hasConversation?: boolean;
}

function validColor(color?: string): MausColor {
  return (MAUS_COLOR_NAMES as readonly string[]).includes(color ?? "") ? (color as MausColor) : "green";
}

function validBody(body?: string): BotBodyId | null {
  return (BOT_BODY_IDS as readonly string[]).includes(body ?? "") ? (body as BotBodyId) : null;
}

function validFace(face?: string): MascotFaceColor | null {
  return (MASCOT_FACE_COLORS as readonly string[]).includes(face ?? "") ? (face as MascotFaceColor) : null;
}

function validActivity(activity?: string | null): Bot["activity"] {
  if (
    activity === "working" ||
    activity === "waiting-on-you" ||
    activity === "idle" ||
    activity === "no-signal" ||
    activity === "dead" ||
    activity === "parked.computer"
  ) {
    return activity;
  }
  return undefined;
}

/** Omit untouched empty default MausBot entries from remote peers so the sidebar never shows duplicates. */
export function shouldIncludePeerBot(summary: Pick<PeerBotSummary, "defaultBot" | "hasConversation">): boolean {
  return !(summary.defaultBot === true && summary.hasConversation !== true);
}

export function peerBotToStoreBot(summary: PeerBotSummary, existing?: Bot): Bot {
  const storeId = peerBotStoreId(summary.peerId, summary.id);
  const activity = validActivity(summary.activity);
  const section = summary.section?.trim() || undefined;
  return {
    ...existing,
    id: storeId,
    peerId: summary.peerId,
    peerBotId: summary.id,
    peerName: summary.peerName,
    name: summary.name,
    title: summary.title ?? existing?.title ?? "",
    description: existing?.description ?? "",
    section,
    color: validColor(summary.color),
    mascotBody: validBody(summary.mascotBody),
    mascotFaceColor: validFace(summary.mascotFaceColor),
    chiefOfStaff: summary.chiefOfStaff ?? existing?.chiefOfStaff,
    threadId: existing?.threadId || summary.threadId || "",
    unread: Boolean(summary.unread),
    busy: Boolean(summary.busy),
    activity,
    defaultBot: summary.defaultBot ? (existing?.defaultBot ?? {}) : existing?.defaultBot,
    notifications: existing?.notifications ?? true,
    modelSelection: existing?.modelSelection ?? { instanceId: "", model: "" },
    messages: existing?.messages ?? [],
  };
}

export function mergePeerBots(currentBots: readonly Bot[], peerBots: readonly PeerBotSummary[]): Bot[] {
  const localBots = currentBots.filter((bot) => !bot.peerId);
  const existingPeerById = new Map(currentBots.filter((bot) => Boolean(bot.peerId)).map((bot) => [bot.id, bot]));
  const nextPeerBots = peerBots
    .filter(shouldIncludePeerBot)
    .map((summary) => peerBotToStoreBot(summary, existingPeerById.get(peerBotStoreId(summary.peerId, summary.id))));
  return [...localBots, ...nextPeerBots];
}

export function peerBotHasConversation(bot: Pick<Bot, "messages" | "tasks">): boolean {
  return bot.messages.length > 0 || (bot.tasks?.length ?? 0) > 1;
}

export function namespacePeerBotPayload(peerId: string, peerName: string, bot: Bot): Bot {
  const parsed = parsePeerBotStoreId(bot.id);
  const rawBotId = parsed ? parsed.botId : (bot.peerBotId ?? bot.id);
  const targetPeerId = parsed ? parsed.peerId : peerId;
  return {
    ...bot,
    id: peerBotStoreId(targetPeerId, rawBotId),
    peerId: targetPeerId,
    peerBotId: rawBotId,
    peerName,
  };
}

export function namespacePeerFrame(peerId: string, peerName: string, frame: ServerFrame): ServerFrame {
  if (frame.kind === "bot") {
    const rawBotId = parsePeerBotStoreId(frame.bot.id)?.botId ?? frame.bot.id;
    return {
      ...frame,
      bot: {
        ...frame.bot,
        id: peerBotStoreId(peerId, rawBotId),
        peerId,
        peerBotId: rawBotId,
        peerName,
      } as ServerFrame extends { kind: "bot"; bot: infer B } ? B : never,
    };
  }
  if (frame.kind === "bot.deleted" || frame.kind === "screen" || frame.kind === "computer" || frame.kind === "computer-control") {
    const rawBotId = parsePeerBotStoreId(frame.botId)?.botId ?? frame.botId;
    return { ...frame, botId: peerBotStoreId(peerId, rawBotId) };
  }
  return frame;
}

export async function fetchPeerBots(read: <T>(path: string) => Promise<T>): Promise<PeerBotSummary[]> {
  try {
    const res = await read<{ bots?: unknown }>("/api/peers/bots");
    return Array.isArray(res?.bots) ? (res.bots as PeerBotSummary[]) : [];
  } catch {
    return [];
  }
}

export async function fetchOnlinePeers(read: <T>(path: string) => Promise<T>): Promise<PeerSummary[]> {
  try {
    const res = await read<{ peers?: unknown }>("/api/peers");
    if (!Array.isArray(res?.peers)) return [];
    return (res.peers as PeerSummary[]).filter(
      (peer) => Boolean(peer && typeof peer.id === "string" && typeof peer.name === "string" && peer.online),
    );
  } catch {
    return [];
  }
}

export function createPeerScopedRequest<TRequest extends <T>(path: string, init?: RequestInit & { local?: boolean }) => Promise<T>>(
  request: TRequest,
  peerId: string,
): TRequest {
  const prefix = `/api/peers/${encodeURIComponent(peerId)}/proxy`;
  return ((path: string, init?: RequestInit & { local?: boolean }) => {
    const target = path.startsWith("/api/") && !path.startsWith("/api/peers") ? `${prefix}${path}` : path;
    return request(target, { ...init, local: true });
  }) as TRequest;
}

export function createLocalScopedRequest<TRequest extends <T>(path: string, init?: RequestInit & { local?: boolean }) => Promise<T>>(
  request: TRequest,
): TRequest {
  if (!getActivePeerId()) return request;
  return ((path: string, init?: RequestInit & { local?: boolean }) => request(path, { ...init, local: true })) as TRequest;
}
