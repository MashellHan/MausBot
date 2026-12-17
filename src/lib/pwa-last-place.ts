import type { Bot, Group } from "@/state/store";

export type PwaLastPlace =
  | { kind: "home" }
  | { kind: "chat"; selectedId: string; threadId?: string }
  | { kind: "mini-apps"; appId?: string | null }
  | { kind: "notifications" }
  | { kind: "profile" };

export interface StoredPwaLastPlace {
  ownerKey: string;
  place: PwaLastPlace;
  updatedAt: number;
}

export const PWA_LAST_PLACE_STORAGE_PREFIX = "omb.pwa.lastPlace.v1:";

const PLACE_ID_LIMIT = 256;

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= PLACE_ID_LIMIT;
}

export function normalizePwaLastPlace(value: unknown): PwaLastPlace | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  switch (candidate.kind) {
    case "home":
      return { kind: "home" };
    case "notifications":
      return { kind: "notifications" };
    case "profile":
      return { kind: "profile" };
    case "chat": {
      if (!validId(candidate.selectedId)) return null;
      return validId(candidate.threadId)
        ? { kind: "chat", selectedId: candidate.selectedId, threadId: candidate.threadId }
        : { kind: "chat", selectedId: candidate.selectedId };
    }
    case "mini-apps": {
      if (candidate.appId === undefined || candidate.appId === null || candidate.appId === "") {
        return { kind: "mini-apps", appId: null };
      }
      return validId(candidate.appId)
        ? { kind: "mini-apps", appId: candidate.appId }
        : { kind: "mini-apps", appId: null };
    }
    default:
      return null;
  }
}

export function samePwaLastPlace(a: PwaLastPlace | null | undefined, b: PwaLastPlace | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "chat" && b.kind === "chat") {
    return a.selectedId === b.selectedId && (a.threadId ?? undefined) === (b.threadId ?? undefined);
  }
  if (a.kind === "mini-apps" && b.kind === "mini-apps") {
    return (a.appId ?? null) === (b.appId ?? null);
  }
  return true;
}

export function pwaLastPlaceStorageKey(ownerKey: string): string {
  return `${PWA_LAST_PLACE_STORAGE_PREFIX}${ownerKey}`;
}

export function readPwaLastPlaceSync(
  ownerKey: string,
  storage?: Pick<Storage, "getItem"> | null,
): StoredPwaLastPlace | null {
  if (!ownerKey) return null;
  try {
    const ls = storage ?? globalThis.localStorage;
    if (!ls || typeof ls.getItem !== "function") return null;
    const raw = ls.getItem(pwaLastPlaceStorageKey(ownerKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPwaLastPlace> | null;
    if (!parsed || parsed.ownerKey !== ownerKey || typeof parsed.updatedAt !== "number" || !Number.isFinite(parsed.updatedAt)) {
      return null;
    }
    const place = normalizePwaLastPlace(parsed.place);
    if (!place) return null;
    return { ownerKey, place, updatedAt: parsed.updatedAt };
  } catch {
    return null;
  }
}

export function writePwaLastPlaceSync(
  ownerKey: string,
  place: PwaLastPlace,
  updatedAt: number = Date.now(),
  storage?: Pick<Storage, "setItem"> | null,
): StoredPwaLastPlace | null {
  if (!ownerKey) return null;
  const normalized = normalizePwaLastPlace(place);
  if (!normalized) return null;
  const record: StoredPwaLastPlace = { ownerKey, place: normalized, updatedAt };
  try {
    const ls = storage ?? globalThis.localStorage;
    if (ls && typeof ls.setItem === "function") {
      ls.setItem(pwaLastPlaceStorageKey(ownerKey), JSON.stringify(record));
    }
  } catch {
    // Restricted storage contexts may block localStorage writes; IDB still persists asynchronously.
  }
  return record;
}

export function deletePwaLastPlaceSync(
  ownerKey: string,
  storage?: Pick<Storage, "removeItem"> | null,
): void {
  if (!ownerKey) return;
  try {
    const ls = storage ?? globalThis.localStorage;
    if (ls && typeof ls.removeItem === "function") {
      ls.removeItem(pwaLastPlaceStorageKey(ownerKey));
    }
  } catch {
    // Restricted storage contexts may block localStorage removal; ignore benign sync errors.
  }
}

export function clearAllPwaLastPlacesSync(
  storage?: Pick<Storage, "length" | "key" | "removeItem"> | null,
): void {
  try {
    const ls = storage ?? globalThis.localStorage;
    if (!ls || typeof ls.removeItem !== "function") return;
    if (typeof ls.length === "number" && typeof ls.key === "function") {
      const keys: string[] = [];
      for (let i = 0; i < ls.length; i += 1) {
        const key = ls.key(i);
        if (typeof key === "string" && key.startsWith(PWA_LAST_PLACE_STORAGE_PREFIX)) {
          keys.push(key);
        }
      }
      for (const key of keys) {
        ls.removeItem(key);
      }
    }
  } catch {
    // Restricted storage contexts may block localStorage removal; ignore benign sync errors.
  }
}

export function hasPwaDeepLinkInLocation(search?: string): boolean {
  const rawSearch = search ?? (typeof location !== "undefined" ? location.search : "");
  if (!rawSearch) return false;
  const params = new URLSearchParams(rawSearch);
  return Boolean(
    params.get("bot")?.trim() ||
    params.get("thread")?.trim() ||
    params.get("group")?.trim() ||
    params.get("notificationId")?.trim(),
  );
}

export interface PwaPlaceResolutionInput {
  queryBotId?: string | null;
  hasDeepLink?: boolean;
  lastPlace?: PwaLastPlace | null;
  lastBotId?: string | null;
  lastThreadId?: string | null;
  defaultBotId?: string | null;
  bots?: readonly Pick<Bot, "id" | "hidden" | "threadId" | "tasks">[];
  groups?: readonly Pick<Group, "id" | "threadId" | "tasks">[];
  phoneLayout?: boolean;
}

export type ResolvedPwaLaunchPlace =
  | { kind: "home"; selectedId: string; threadId?: string; source: "last-place" | "fallback-home" }
  | { kind: "chat"; selectedId: string; threadId?: string; source: "query" | "last-place" | "last" | "default" | "first" }
  | { kind: "mini-apps"; appId: string | null; selectedId: string; threadId?: string; source: "last-place" }
  | { kind: "notifications"; selectedId: string; threadId?: string; source: "last-place" }
  | { kind: "profile"; selectedId: string; threadId?: string; source: "last-place" };

function resolveFallbackConversation(input: {
  lastBotId?: string | null;
  lastThreadId?: string | null;
  defaultBotId?: string | null;
  bots: readonly Pick<Bot, "id" | "hidden" | "threadId" | "tasks">[];
  groups: readonly Pick<Group, "id" | "threadId" | "tasks">[];
}): { selectedId: string; threadId?: string; source: "last" | "default" | "first" } {
  const hasVisibleBot = (id: string | undefined | null): id is string =>
    Boolean(id && input.bots.some((b) => b.id === id && !b.hidden));
  const hasConversation = (id: string | undefined | null): id is string =>
    Boolean(id && (input.bots.some((b) => b.id === id && !b.hidden) || input.groups.some((g) => g.id === id)));
  const validThreadFor = (ownerId: string, wantedThread: string | undefined | null): string | undefined => {
    if (!wantedThread) return undefined;
    const bot = input.bots.find((b) => b.id === ownerId);
    if (bot && (bot.threadId === wantedThread || bot.tasks?.some((t) => t.threadId === wantedThread))) {
      return wantedThread;
    }
    const group = input.groups.find((g) => g.id === ownerId);
    if (group && (group.threadId === wantedThread || group.tasks?.some((t) => t.threadId === wantedThread))) {
      return wantedThread;
    }
    return undefined;
  };

  if (hasConversation(input.lastBotId)) {
    const threadId = validThreadFor(input.lastBotId, input.lastThreadId);
    return { selectedId: input.lastBotId, ...(threadId ? { threadId } : {}), source: "last" };
  }
  if (hasVisibleBot(input.defaultBotId)) {
    return { selectedId: input.defaultBotId, source: "default" };
  }
  const first = input.bots.find((b) => !b.hidden)?.id ?? input.bots[0]?.id ?? input.groups[0]?.id ?? "";
  return { selectedId: first, source: "first" };
}

export function resolvePwaLaunchPlace(input: PwaPlaceResolutionInput): ResolvedPwaLaunchPlace {
  const bots = input.bots ?? [];
  const groups = input.groups ?? [];
  const phoneLayout = input.phoneLayout ?? true;
  const hasConversation = (id: string | undefined | null): id is string =>
    Boolean(id && (bots.some((b) => b.id === id && !b.hidden) || groups.some((g) => g.id === id)));
  const validThreadFor = (ownerId: string, wantedThread: string | undefined | null): string | undefined => {
    if (!wantedThread) return undefined;
    const bot = bots.find((b) => b.id === ownerId);
    if (bot && (bot.threadId === wantedThread || bot.tasks?.some((t) => t.threadId === wantedThread))) {
      return wantedThread;
    }
    const group = groups.find((g) => g.id === ownerId);
    if (group && (group.threadId === wantedThread || group.tasks?.some((t) => t.threadId === wantedThread))) {
      return wantedThread;
    }
    return undefined;
  };
  const fallback = resolveFallbackConversation({
    lastBotId: input.lastBotId,
    lastThreadId: input.lastThreadId,
    defaultBotId: input.defaultBotId,
    bots,
    groups,
  });

  if (hasConversation(input.queryBotId)) {
    return { kind: "chat", selectedId: input.queryBotId, source: "query" };
  }
  if (input.hasDeepLink) {
    return {
      kind: "chat",
      selectedId: fallback.selectedId,
      ...(fallback.threadId ? { threadId: fallback.threadId } : {}),
      source: fallback.source,
    };
  }

  const place = normalizePwaLastPlace(input.lastPlace);
  if (place) {
    switch (place.kind) {
      case "home":
        if (phoneLayout) {
          return {
            kind: "home",
            selectedId: fallback.selectedId,
            ...(fallback.threadId ? { threadId: fallback.threadId } : {}),
            source: "last-place",
          };
        }
        return {
          kind: "chat",
          selectedId: fallback.selectedId,
          ...(fallback.threadId ? { threadId: fallback.threadId } : {}),
          source: fallback.source,
        };
      case "mini-apps":
        return {
          kind: "mini-apps",
          appId: place.appId ?? null,
          selectedId: fallback.selectedId,
          ...(fallback.threadId ? { threadId: fallback.threadId } : {}),
          source: "last-place",
        };
      case "notifications":
        return {
          kind: "notifications",
          selectedId: fallback.selectedId,
          ...(fallback.threadId ? { threadId: fallback.threadId } : {}),
          source: "last-place",
        };
      case "profile":
        if (phoneLayout) {
          return {
            kind: "profile",
            selectedId: fallback.selectedId,
            ...(fallback.threadId ? { threadId: fallback.threadId } : {}),
            source: "last-place",
          };
        }
        return {
          kind: "chat",
          selectedId: fallback.selectedId,
          ...(fallback.threadId ? { threadId: fallback.threadId } : {}),
          source: fallback.source,
        };
      case "chat": {
        if (hasConversation(place.selectedId)) {
          const threadId = validThreadFor(place.selectedId, place.threadId);
          return {
            kind: "chat",
            selectedId: place.selectedId,
            ...(threadId ? { threadId } : {}),
            source: "last-place",
          };
        }
        if (bots.length === 0 && groups.length === 0) {
          // Network boot before snapshot arrives: keep the requested chat target until live hydrate validates it.
          return {
            kind: "chat",
            selectedId: place.selectedId,
            ...(place.threadId ? { threadId: place.threadId } : {}),
            source: "last-place",
          };
        }
        // Saved chat target was deleted/hidden: gracefully fall back to Home on phones or default conversation.
        if (phoneLayout) {
          return {
            kind: "home",
            selectedId: fallback.selectedId,
            ...(fallback.threadId ? { threadId: fallback.threadId } : {}),
            source: "fallback-home",
          };
        }
        return {
          kind: "chat",
          selectedId: fallback.selectedId,
          ...(fallback.threadId ? { threadId: fallback.threadId } : {}),
          source: fallback.source,
        };
      }
    }
  }

  return {
    kind: "chat",
    selectedId: fallback.selectedId,
    ...(fallback.threadId ? { threadId: fallback.threadId } : {}),
    source: fallback.source,
  };
}
