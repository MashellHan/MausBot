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

export function resetPwaSwForTests(): void {}

export async function registerPwaServiceWorker(
  env: PwaSwEnvironment = {},
): Promise<ServiceWorkerRegistration | null> {
  if (!shouldRegisterPwaServiceWorker(env)) return null;
  const sw = env.serviceWorker ?? navigator.serviceWorker;
  try {
    // Do not force location.reload() on controllerchange: on iOS standalone PWAs, calling
    // location.reload() during startup or SW takeover can trigger WebKit's "A problem repeatedly occurred" error.
    // The next natural launch activates any waiting SW cleanly.
    const registration = await sw.register("/sw.js", { scope: "/", updateViaCache: "none" });
    if (registration && typeof registration.update === "function") {
      void registration.update().catch(() => undefined);
    }
    return registration;
  } catch {
    return null;
  }
}
