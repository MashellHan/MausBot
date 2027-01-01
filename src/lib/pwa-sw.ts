import { isElectronDesktop } from "./pwa-transport";

export const SW_RELOAD_COOLDOWN_MS = 180_000;
export const SW_SKIP_WAITING_MESSAGE = { type: "SKIP_WAITING" } as const;
const SW_RELOAD_AT_KEY = "omb-sw-controller-reload-at";
const SW_UPDATE_MIN_INTERVAL_MS = 60_000;

export interface PwaSwDocumentTarget {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener: (type: "visibilitychange", listener: () => void) => void;
  removeEventListener: (type: "visibilitychange", listener: () => void) => void;
}

export interface PwaSwEnvironment {
  protocol?: string;
  isDev?: boolean;
  isElectron?: boolean;
  serviceWorker?:
    | (Pick<ServiceWorkerContainer, "register">
        & Partial<Pick<ServiceWorkerContainer, "addEventListener" | "controller">>)
    | null;
  documentTarget?: PwaSwDocumentTarget | null;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  now?: () => number;
  reload?: () => void;
}

const boundRegistrations = new WeakSet<object>();
let activeVisibilityCleanup: (() => void) | null = null;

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

/** Sends SKIP_WAITING to a waiting worker without reloading the page (avoids iOS WebKit reload traps). */
export function activateWaitingServiceWorker(
  registration: Pick<ServiceWorkerRegistration, "waiting"> | null | undefined,
): boolean {
  const waiting = registration?.waiting;
  if (!waiting || typeof waiting.postMessage !== "function") return false;
  try {
    waiting.postMessage(SW_SKIP_WAITING_MESSAGE);
    return true;
  } catch {
    return false;
  }
}

export function resetPwaSwForTests(): void {
  activeVisibilityCleanup?.();
  activeVisibilityCleanup = null;
}

export async function registerPwaServiceWorker(
  env: PwaSwEnvironment = {},
): Promise<ServiceWorkerRegistration | null> {
  if (!shouldRegisterPwaServiceWorker(env)) return null;
  const sw = env.serviceWorker ?? navigator.serviceWorker;
  const now = env.now ?? Date.now;
  const docTarget = env.documentTarget === undefined
    ? (typeof document !== "undefined" ? document : null)
    : env.documentTarget;
  try {
    // Do not force location.reload() on controllerchange: on iOS standalone PWAs, calling
    // location.reload() during startup or SW takeover can trigger WebKit's "A problem repeatedly occurred" error.
    // Instead, promote any waiting worker via SKIP_WAITING on registration and when returning to visible,
    // so new assets and caches activate cleanly without a mid-boot reload loop.
    const registration = await sw.register("/sw.js", { scope: "/", updateViaCache: "none" });
    if (registration) {
      activateWaitingServiceWorker(registration);
      if (typeof registration.update === "function") {
        void registration.update().catch(() => undefined);
      }
      if (!boundRegistrations.has(registration)) {
        boundRegistrations.add(registration);
        let lastUpdateAt = now();
        const promoteIfWaiting = () => {
          activateWaitingServiceWorker(registration);
        };
        if (typeof registration.addEventListener === "function") {
          registration.addEventListener("updatefound", () => {
            const installing = registration.installing;
            if (!installing || typeof installing.addEventListener !== "function") return;
            installing.addEventListener("statechange", () => {
              if (installing.state === "installed") {
                promoteIfWaiting();
              }
            });
          });
        }
        if (docTarget && typeof docTarget.addEventListener === "function") {
          const onVisibilityChange = () => {
            if (docTarget.visibilityState !== "visible") return;
            promoteIfWaiting();
            const current = now();
            if (typeof registration.update === "function" && current - lastUpdateAt >= SW_UPDATE_MIN_INTERVAL_MS) {
              lastUpdateAt = current;
              void registration.update().catch(() => undefined);
            }
          };
          docTarget.addEventListener("visibilitychange", onVisibilityChange);
          activeVisibilityCleanup?.();
          activeVisibilityCleanup = () => {
            docTarget.removeEventListener("visibilitychange", onVisibilityChange);
          };
        }
      }
    }
    return registration;
  } catch {
    return null;
  }
}
