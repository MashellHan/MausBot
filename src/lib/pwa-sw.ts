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
  bootMounted?: boolean;
  serviceWorker?:
    | (Pick<ServiceWorkerContainer, "register">
        & Partial<Pick<ServiceWorkerContainer, "addEventListener" | "controller" | "getRegistrations">>)
    | null;
  documentTarget?: PwaSwDocumentTarget | null;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  now?: () => number;
  reload?: () => void;
}

const boundRegistrations = new WeakSet<object>();
let activeVisibilityCleanup: (() => void) | null = null;

/** Returns false while pre-React boot-theme.js has started the page but React has not mounted yet. */
export function isPwaBootMountedForSw(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  if (typeof window === "undefined") return true;
  const win = window as unknown as {
    __ombBootMounted?: boolean;
    __ombBootTs?: number;
    __ombBootId?: string;
  };
  if (win.__ombBootMounted === true) return true;
  if (win.__ombBootMounted === false) return false;
  if (win.__ombBootTs !== undefined || win.__ombBootId !== undefined) return false;
  return true;
}

export function shouldRegisterPwaServiceWorker(env: PwaSwEnvironment = {}): boolean {
  if (!isPwaBootMountedForSw(env.bootMounted)) return false;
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

/** Sends SKIP_WAITING to a waiting worker only after boot has mounted, avoiding mid-boot chunk aborts. */
export function activateWaitingServiceWorker(
  registration: Pick<ServiceWorkerRegistration, "waiting"> | null | undefined,
  options: { bootMounted?: boolean } = {},
): boolean {
  if (!isPwaBootMountedForSw(options.bootMounted)) return false;
  const waiting = registration?.waiting;
  if (!waiting || typeof waiting.postMessage !== "function") return false;
  try {
    waiting.postMessage(SW_SKIP_WAITING_MESSAGE);
    return true;
  } catch {
    return false;
  }
}

/** Best-effort SW refresh and unregistration for manual cache recovery; never touches IndexedDB auth stores. */
export async function resetPwaServiceWorkersForRecovery(
  serviceWorker?: Pick<ServiceWorkerContainer, "getRegistrations"> | null,
  timeoutMs = 2_000,
): Promise<void> {
  const sw = serviceWorker === undefined
    ? (typeof navigator !== "undefined" && "serviceWorker" in navigator ? navigator.serviceWorker : null)
    : serviceWorker;
  if (!sw || typeof sw.getRegistrations !== "function") return;
  const work = (async () => {
    const regs = await sw.getRegistrations();
    await Promise.all(
      regs.map(async (reg) => {
        if (typeof reg.update === "function") {
          await reg.update().catch(() => undefined);
        }
        if (typeof reg.unregister === "function") {
          await reg.unregister().catch(() => false);
        }
      }),
    );
  })().catch(() => undefined);
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    }),
  ]);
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
    // Instead, promote any waiting worker via SKIP_WAITING only after boot has mounted and when returning to visible,
    // so new assets and caches activate cleanly without interrupting in-flight dynamic module imports.
    const registration = await sw.register("/sw.js", { scope: "/", updateViaCache: "none" });
    if (registration) {
      activateWaitingServiceWorker(registration, { bootMounted: env.bootMounted });
      if (typeof registration.update === "function") {
        void registration.update().catch(() => undefined);
      }
      if (!boundRegistrations.has(registration)) {
        boundRegistrations.add(registration);
        let lastUpdateAt = now();
        const promoteIfWaiting = () => {
          activateWaitingServiceWorker(registration, { bootMounted: env.bootMounted });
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
