// Lightweight synchronous Web Push permission helper for user-gesture handlers without bundling `web-push.ts`.

export const WEB_PUSH_OPT_OUT_KEY = "omb.webPush.optOut.v1";

export interface WebPushGestureEnvironment {
  navigator?: Partial<Navigator> & { standalone?: boolean } | null;
  window?: (Partial<Window> & { PushManager?: unknown }) | null;
  location?: Partial<Location> | null;
  isSecureContext?: boolean;
}

let optOutFallback = false;

export function isWebPushOptedOut(): boolean {
  try {
    if (typeof globalThis.localStorage?.getItem === "function") {
      return globalThis.localStorage.getItem(WEB_PUSH_OPT_OUT_KEY) === "1";
    }
  } catch {
    return optOutFallback;
  }
  return optOutFallback;
}

export function setWebPushOptOut(optedOut: boolean): void {
  optOutFallback = optedOut;
  try {
    if (optedOut) {
      if (typeof globalThis.localStorage?.setItem === "function") {
        globalThis.localStorage.setItem(WEB_PUSH_OPT_OUT_KEY, "1");
      }
    } else if (typeof globalThis.localStorage?.removeItem === "function") {
      globalThis.localStorage.removeItem(WEB_PUSH_OPT_OUT_KEY);
    }
  } catch {}
}

function resolveEnv(env: WebPushGestureEnvironment = {}): {
  nav: (Partial<Navigator> & { standalone?: boolean }) | null;
  win: (Partial<Window> & { PushManager?: unknown }) | null;
  loc: Partial<Location> | null;
  secure: boolean;
} {
  const win = env.window === undefined
    ? (typeof window !== "undefined" ? (window as Partial<Window> & { PushManager?: unknown }) : null)
    : env.window;
  const nav = env.navigator === undefined
    ? (typeof navigator !== "undefined" ? (navigator as Partial<Navigator> & { standalone?: boolean }) : null)
    : env.navigator;
  const loc = env.location === undefined
    ? (typeof location !== "undefined" ? location : null)
    : env.location;
  const secure = env.isSecureContext ?? (typeof isSecureContext === "boolean" ? isSecureContext : true);
  return { nav, win, loc, secure };
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

export function isSecurePushOrigin(env: WebPushGestureEnvironment = {}): boolean {
  const { loc, secure } = resolveEnv(env);
  if (!secure) return false;
  if (!loc || typeof loc.protocol !== "string" || !loc.protocol) return true;
  if (loc.protocol === "https:") return true;
  return loc.protocol === "http:" && typeof loc.hostname === "string" && isLoopbackHost(loc.hostname);
}

export function isWebPushSupported(env: WebPushGestureEnvironment = {}): boolean {
  const { nav, win } = resolveEnv(env);
  if (!nav || !win) return false;
  if (!isSecurePushOrigin(env)) return false;
  const hasSw = "serviceWorker" in nav && Boolean(nav.serviceWorker);
  const hasPushManager = "PushManager" in win && Boolean(win.PushManager);
  const hasNotification = typeof Notification !== "undefined";
  return hasSw && hasPushManager && hasNotification;
}

/** Must run synchronously before any await so iOS WebKit accepts the user gesture. */
export function requestWebPushPermissionOnGesture(): void {
  if (!isWebPushSupported() || isWebPushOptedOut()) return;
  if (typeof Notification === "undefined" || Notification.permission !== "default") return;
  if (typeof Notification.requestPermission !== "function") return;
  try {
    void Promise.resolve(Notification.requestPermission()).catch(() => {});
  } catch {}
}
