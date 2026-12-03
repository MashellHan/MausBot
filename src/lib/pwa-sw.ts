import { isPwaPairingInFlight, whenPwaStorageIdle } from "./pwa-config";
import { isElectronDesktop } from "./pwa-transport";

export const SW_RELOAD_COOLDOWN_MS = 180_000;
const SW_RELOAD_AT_KEY = "omb-sw-controller-reload-at";

export interface PwaSwEnvironment {
  protocol?: string;
  isDev?: boolean;
  isElectron?: boolean;
  serviceWorker?:
    | (Pick<ServiceWorkerContainer, "register">
        & Partial<Pick<ServiceWorkerContainer, "addEventListener" | "controller">>)
    | null;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  now?: () => number;
  reload?: () => void;
}

const boundControllerTargets = new WeakSet<object>();
let pendingControllerReload = false;

export function shouldRegisterPwaServiceWorker(env: PwaSwEnvironment = {}): boolean {
  const isElectron = env.isElectron ?? isElectronDesktop();
  if (isElectron) return false;
  const isDev = env.isDev ?? Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
  if (isDev) return false;
  const protocol = env.protocol ?? (typeof location !== "undefined" ? location.protocol : "");
  if (protocol !== "https:") return false;
  const sw = env.serviceWorker === undefined
    ? (typeof navigator !== "undefined" && "serviceWorker" in navigator ? navigator.serviceWorker : null)
    : env.serviceWorker;
  return Boolean(sw && typeof sw.register === "function");
}

export function canTriggerSwControllerReload(
  options: { now?: number; storage?: Pick<Storage, "getItem" | "setItem"> | null } = {},
): boolean {
  const now = options.now ?? Date.now();
  const storage = options.storage === undefined
    ? (typeof sessionStorage !== "undefined" ? sessionStorage : null)
    : options.storage;
  try {
    const last = Number(storage?.getItem(SW_RELOAD_AT_KEY) ?? 0);
    if (Number.isFinite(last) && last > 0 && now - last < SW_RELOAD_COOLDOWN_MS) {
      return false;
    }
    storage?.setItem(SW_RELOAD_AT_KEY, String(now));
  } catch {
  }
  return true;
}

function triggerSafeSwReload(env: Pick<PwaSwEnvironment, "storage" | "now" | "reload"> = {}): void {
  if (pendingControllerReload) return;
  if (!canTriggerSwControllerReload({ now: env.now?.(), storage: env.storage })) return;
  pendingControllerReload = true;
  const doReload = env.reload ?? (() => {
    try { globalThis.location?.reload(); } catch {}
  });
  const performReload = () => {
    if (isPwaPairingInFlight()) {
      setTimeout(performReload, 500);
      return;
    }
    void whenPwaStorageIdle(2000).then(() => {
      if (isPwaPairingInFlight()) {
        setTimeout(performReload, 500);
        return;
      }
      doReload();
    });
  };
  // Avoid interrupting an active hidden/backgrounding cycle on iOS WebKit; reload on next visible resume instead.
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", onVisible);
      setTimeout(performReload, 150);
    };
    document.addEventListener("visibilitychange", onVisible);
    return;
  }
  setTimeout(performReload, 150);
}

export function resetPwaSwForTests(): void {
  pendingControllerReload = false;
}

export async function registerPwaServiceWorker(
  env: PwaSwEnvironment = {},
): Promise<ServiceWorkerRegistration | null> {
  if (!shouldRegisterPwaServiceWorker(env)) return null;
  const sw = env.serviceWorker ?? navigator.serviceWorker;
  try {
    const registration = await sw.register("/sw.js", { scope: "/", updateViaCache: "none" });
    if (typeof sw.addEventListener === "function" && !boundControllerTargets.has(sw)) {
      boundControllerTargets.add(sw);
      const hadController = Boolean(sw.controller);
      sw.addEventListener("controllerchange", () => {
        if (!hadController) return;
        triggerSafeSwReload(env);
      });
    }
    if (registration && typeof registration.update === "function") {
      void registration.update().catch(() => undefined);
    }
    return registration;
  } catch {
    return null;
  }
}
