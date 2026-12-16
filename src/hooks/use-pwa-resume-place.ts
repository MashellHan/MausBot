import { useEffect, useRef } from "react";
import {
  getActivePwaPrefs,
  hasPwaDeepLinkInLocation,
  readQueryBotFromLocation,
  rememberPwaLastPlace,
  resolvePwaLaunchPlaceFromPrefs,
  type PwaLastPlace,
  type ResolvedPwaLaunchPlace,
} from "@/lib/pwa-cache";
import { getPwaAuth } from "@/lib/pwa-config";
import type { Bot, Group } from "@/state/store";

export interface PwaInitialShellState {
  drawerOpen: boolean;
  profileOpen: boolean;
}

export function resolveInitialPwaShellState(input: {
  remotePwa: boolean;
  phoneLayout: boolean;
  bots: readonly Pick<Bot, "id" | "hidden" | "threadId" | "tasks">[];
  groups: readonly Pick<Group, "id" | "threadId" | "tasks">[];
  search?: string;
}): PwaInitialShellState {
  if (!input.remotePwa || !input.phoneLayout) {
    return { drawerOpen: false, profileOpen: false };
  }
  const auth = getPwaAuth();
  const prefs = getActivePwaPrefs();
  if (!auth || !prefs?.lastPlace) {
    return { drawerOpen: false, profileOpen: false };
  }
  const resolved: ResolvedPwaLaunchPlace = resolvePwaLaunchPlaceFromPrefs({
    queryBotId: readQueryBotFromLocation(input.search),
    hasDeepLink: hasPwaDeepLinkInLocation(input.search),
    prefs,
    defaultBotId: auth.defaultBotId,
    bots: input.bots,
    groups: input.groups,
    phoneLayout: input.phoneLayout,
  });
  return {
    drawerOpen: resolved.kind === "home",
    profileOpen: resolved.kind === "profile",
  };
}

export function deriveCurrentPwaLastPlace(input: {
  phoneLayout: boolean;
  activeView: string;
  requestedMiniAppId?: string | null;
  drawerOpen: boolean;
  notificationsOpen: boolean;
  profileOpen: boolean;
  selectedId: string;
  selectedThreadId?: string;
}): PwaLastPlace | null {
  if (input.phoneLayout && input.profileOpen) {
    return { kind: "profile" };
  }
  if (input.notificationsOpen && input.phoneLayout) {
    return { kind: "notifications" };
  }
  if (input.activeView === "mini-apps") {
    return { kind: "mini-apps", appId: input.requestedMiniAppId ?? null };
  }
  if (input.activeView === "chat") {
    if (input.phoneLayout && input.drawerOpen) {
      return { kind: "home" };
    }
    if (input.selectedId) {
      return input.selectedThreadId
        ? { kind: "chat", selectedId: input.selectedId, threadId: input.selectedThreadId }
        : { kind: "chat", selectedId: input.selectedId };
    }
    if (input.phoneLayout) {
      return { kind: "home" };
    }
  }
  if (input.notificationsOpen) {
    return { kind: "notifications" };
  }
  return null;
}

export function usePwaResumePlace(input: {
  remotePwa: boolean;
  phoneLayout: boolean;
  hydrated: boolean;
  cachedHydrated: boolean;
  bots: readonly Pick<Bot, "id" | "hidden" | "threadId" | "tasks">[];
  groups: readonly Pick<Group, "id" | "threadId" | "tasks">[];
  activeView: string;
  requestedMiniAppId?: string | null;
  drawerOpen: boolean;
  notificationsOpen: boolean;
  profileOpen: boolean;
  selectedId: string;
  selectedThreadId?: string;
  openDrawer: () => void;
}): void {
  const ownerKey = input.remotePwa ? (getPwaAuth()?.ownerKey ?? "") : "";
  const initialPlaceRef = useRef<PwaLastPlace | null>(null);
  const initialOwnerRef = useRef<string>("");
  const userNavigatedRef = useRef(false);
  const prevViewSignatureRef = useRef<string | null>(null);
  const prevHydrationRef = useRef<{ hydrated: boolean; cachedHydrated: boolean }>({
    hydrated: input.hydrated,
    cachedHydrated: input.cachedHydrated,
  });
  if (initialOwnerRef.current !== ownerKey) {
    initialOwnerRef.current = ownerKey;
    initialPlaceRef.current = ownerKey ? (getActivePwaPrefs()?.lastPlace ?? null) : null;
    userNavigatedRef.current = false;
    prevViewSignatureRef.current = null;
    prevHydrationRef.current = { hydrated: input.hydrated, cachedHydrated: input.cachedHydrated };
  }

  const currentPlace = deriveCurrentPwaLastPlace({
    phoneLayout: input.phoneLayout,
    activeView: input.activeView,
    requestedMiniAppId: input.requestedMiniAppId,
    drawerOpen: input.drawerOpen,
    notificationsOpen: input.notificationsOpen,
    profileOpen: input.profileOpen,
    selectedId: input.selectedId,
    selectedThreadId: input.selectedThreadId,
  });

  const isLiveHydrateTransition =
    (!prevHydrationRef.current.hydrated && input.hydrated) ||
    (prevHydrationRef.current.cachedHydrated && !input.cachedHydrated);
  prevHydrationRef.current = { hydrated: input.hydrated, cachedHydrated: input.cachedHydrated };

  const viewSignature = currentPlace ? JSON.stringify(currentPlace) : "";
  if (prevViewSignatureRef.current === null) {
    if (input.hydrated) prevViewSignatureRef.current = viewSignature;
  } else if (prevViewSignatureRef.current !== viewSignature && input.hydrated) {
    if (!isLiveHydrateTransition) {
      userNavigatedRef.current = true;
    }
    prevViewSignatureRef.current = viewSignature;
  }

  // If the saved chat target was deleted/hidden before live hydrate landed, fall back to Home on phone layout
  // unless the user already navigated away or launched via deep link.
  const checkedLiveRemovalRef = useRef(false);
  useEffect(() => {
    if (!ownerKey || !input.hydrated || input.cachedHydrated || checkedLiveRemovalRef.current) return;
    checkedLiveRemovalRef.current = true;
    if (userNavigatedRef.current) return;
    const saved = initialPlaceRef.current;
    if (!saved || saved.kind !== "chat") return;
    if (hasPwaDeepLinkInLocation()) return;
    const stillExists =
      input.bots.some((b) => b.id === saved.selectedId && !b.hidden) ||
      input.groups.some((g) => g.id === saved.selectedId);
    if (!stillExists && input.phoneLayout && input.activeView === "chat" && !input.drawerOpen && !input.notificationsOpen && !input.profileOpen) {
      input.openDrawer();
    }
  }, [
    ownerKey,
    input.hydrated,
    input.cachedHydrated,
    input.bots,
    input.groups,
    input.phoneLayout,
    input.activeView,
    input.drawerOpen,
    input.notificationsOpen,
    input.profileOpen,
    input.openDrawer,
  ]);

  const latestRef = useRef<{ ownerKey: string; hydrated: boolean; place: PwaLastPlace | null }>({
    ownerKey,
    hydrated: input.hydrated,
    place: currentPlace,
  });
  latestRef.current = { ownerKey, hydrated: input.hydrated, place: currentPlace };

  useEffect(() => {
    const snap = latestRef.current;
    if (!ownerKey || !input.hydrated || !snap.place) return;
    rememberPwaLastPlace(ownerKey, snap.place);
  }, [ownerKey, input.hydrated, viewSignature]);

  useEffect(() => {
    if (!ownerKey) return;
    const flushSync = () => {
      const snap = latestRef.current;
      if (!snap.ownerKey || !snap.hydrated || !snap.place) return;
      rememberPwaLastPlace(snap.ownerKey, snap.place, { syncOnly: true });
    };
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        flushSync();
      }
    };
    const onPageHide = () => {
      flushSync();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", onPageHide);
    }
    return () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", onPageHide);
      }
    };
  }, [ownerKey]);
}
