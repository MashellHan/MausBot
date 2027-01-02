const CACHE_PREFIX = "omb-pwa-shell-";
const CACHE_NAME = `${CACHE_PREFIX}v39`;
const MINI_APP_FRAME_SHELL_KEY = "/mini-app-frame";
const ASSET_CACHE_PREFIX = "omb-pwa-assets-";
const ASSET_CACHE_NAME = `${ASSET_CACHE_PREFIX}v9`;
const SW_SKIP_WAITING_TYPE = "SKIP_WAITING";
const MAX_CACHED_ASSETS = 192;
const NAV_NETWORK_TIMEOUT_MS = 3_000;
const STALE_ASSET_HEAL_COOLDOWN_MS = 30_000;
let lastStaleAssetHealAt = 0;
let assetPruneInFlight = null;
const APP_SHELL_URLS = [
  "/",
  "/mini-app-frame",
  "/boot-theme.js",
  "/manifest.webmanifest",
  "/app-icon.svg",
  "/app-icon-192.png",
  "/app-icon-512.png",
  "/apple-touch-icon.png",
];

function isFontAssetPath(rawPathname) {
  return /\.(?:woff2|woff|ttf|otf)$/i.test(String(rawPathname || ""));
}

function isBypassedImmutableAssetPath(rawPathname) {
  return /\.(?:m?js|css|json)$/i.test(String(rawPathname || ""));
}

function pruneAssetCache(cache) {
  if (!cache || typeof cache.keys !== "function" || typeof cache.delete !== "function") {
    return Promise.resolve();
  }
  if (assetPruneInFlight) return assetPruneInFlight;
  assetPruneInFlight = cache
    .keys()
    .then(async (requests) => {
      const overflow = requests.length - MAX_CACHED_ASSETS;
      if (overflow <= 0) return;
      const nonFonts = [];
      const fonts = [];
      for (const req of requests) {
        const pathname = (() => {
          try {
            return new URL(req.url).pathname;
          } catch {
            return String(req.url || "");
          }
        })();
        if (isFontAssetPath(pathname)) fonts.push(req);
        else nonFonts.push(req);
      }
      const evictOrder = nonFonts.concat(fonts).slice(0, overflow);
      await Promise.all(evictOrder.map((req) => cache.delete(req).catch(() => false)));
    })
    .catch(() => {})
    .finally(() => {
      assetPruneInFlight = null;
    });
  return assetPruneInFlight;
}

function isHtmlResponse(response) {
  const contentType = response && response.headers ? response.headers.get("content-type") || "" : "";
  return /^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType);
}

function isMiniAppFrameShellPath(rawPathname) {
  const pathname = String(rawPathname || "").toLowerCase();
  return pathname === "/mini-app-frame" || pathname === "/mini-app-frame.html";
}

function hasIsolatedMiniAppFrameCsp(response) {
  const csp = response && response.headers ? String(response.headers.get("content-security-policy") || "") : "";
  return /(?:^|;)\s*default-src\s+'none'(?:\s*;|$)/i.test(csp)
    && /(?:^|;)\s*connect-src\s+'none'(?:\s*;|$)/i.test(csp);
}

function isValidCachedMiniAppFrameShell(response) {
  return Boolean(
    response
    && response.ok
    && isHtmlResponse(response)
    && hasIsolatedMiniAppFrameCsp(response),
  );
}

function isCacheableMiniAppFrameShell(response) {
  return Boolean(response && response.type === "basic" && isValidCachedMiniAppFrameShell(response));
}

function isApiOrDynamicPath(rawPathname) {
  const pathname = String(rawPathname || "").toLowerCase();
  return (
    pathname === "/sw.js" ||
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/.well-known/") ||
    pathname.startsWith("/@vite") ||
    pathname.startsWith("/@react-refresh") ||
    pathname.startsWith("/src/") ||
    pathname.startsWith("/node_modules/")
  );
}

// Safari/WebKit rejects navigation responses with `.redirected === true`
// ("Response served by service worker has redirections"); Cloudflare Pages
// redirects `/index.html` -> `/` with 308.
async function cleanResponse(response) {
  if (!response || !response.redirected) return response;
  const body = await response.arrayBuffer();
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
  });
}

async function precacheShell() {
  const cache = await caches.open(CACHE_NAME);
  await Promise.all(
    APP_SHELL_URLS.map(async (path) => {
      const response = await fetch(path, { cache: "no-cache" });
      if (!response || !response.ok || response.type !== "basic") {
        throw new Error(`Failed to precache ${path}: ${response ? response.status : "network error"}`);
      }
      if (isMiniAppFrameShellPath(path)) {
        if (!isCacheableMiniAppFrameShell(response)) return;
        await cache.put(MINI_APP_FRAME_SHELL_KEY, await cleanResponse(response));
        return;
      }
      await cache.put(path, await cleanResponse(response));
    }),
  );
}

// Wait until all existing clients navigate away rather than calling skipWaiting()+clients.claim()
// mid-load, which triggers iOS standalone WebKit's "A problem repeatedly occurred" reload trap.
self.addEventListener("install", (event) => {
  event.waitUntil(precacheShell());
});

// Only prune old shell caches and obsolete asset cache versions; preserve current non-module assets & IndexedDB (omb-pwa-v1).
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                (key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME) ||
                (key.startsWith(ASSET_CACHE_PREFIX) && key !== ASSET_CACHE_NAME),
            )
            .map((key) => caches.delete(key).catch(() => false)),
        ),
      )
      .catch(() => {}),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isApiOrDynamicPath(url.pathname)) return;

  // Dedicated sandbox shell cache: never fall back to "/" SPA shell, and preserve the isolated CSP + X-Frame-Options headers verbatim.
  if (isMiniAppFrameShellPath(url.pathname)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(MINI_APP_FRAME_SHELL_KEY);
        const networkUpdate = fetch(MINI_APP_FRAME_SHELL_KEY, { cache: "no-cache" })
          .then(async (response) => {
            if (isCacheableMiniAppFrameShell(response)) {
              const clean = await cleanResponse(response);
              void cache.put(MINI_APP_FRAME_SHELL_KEY, clean.clone());
              return clean;
            }
            return response ? cleanResponse(response) : null;
          })
          .catch(() => null);
        if (cached && isValidCachedMiniAppFrameShell(cached)) {
          event.waitUntil(networkUpdate);
          return cached.redirected ? cleanResponse(cached) : cached;
        }
        return (await networkUpdate) || Response.error();
      }),
    );
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match("/");
        const networkTarget = url.pathname === "/index.html" ? "/" : request;
        const networkUpdate = fetch(networkTarget, { cache: "no-cache" })
          .then(async (response) => {
            if (response && response.ok && response.type === "basic") {
              const clean = await cleanResponse(response);
              if (isHtmlResponse(clean)) {
                void cache.put("/", clean.clone());
              }
              return clean;
            }
            return cleanResponse(response);
          })
          .catch(() => null);
        if (cached) {
          event.waitUntil(networkUpdate);
          const fresh = await Promise.race([
            networkUpdate,
            new Promise((resolve) => setTimeout(() => resolve(null), NAV_NETWORK_TIMEOUT_MS)),
          ]);
          if (fresh && fresh.ok) return fresh;
          return cached.redirected ? cleanResponse(cached) : cached;
        }
        return (await networkUpdate) || Response.error();
      }),
    );
    return;
  }

  if (url.pathname.startsWith("/assets/")) {
    // Let browser-native HTTP Cache-Control (public, max-age=31536000, immutable) serve hashed JS/CSS modules
    // directly: iOS WebKit aborts or corrupts large gzip/HTTP3 module streams when a Service Worker tees
    // response.clone() into CacheStorage while streaming to <script type="module">.
    if (isBypassedImmutableAssetPath(url.pathname)) return;
    event.respondWith(
      caches.open(ASSET_CACHE_NAME).then(async (assetCache) => {
        const cached = await assetCache.match(request);
        if (cached && !isHtmlResponse(cached)) return cached;
        const response = await fetch(request).catch(() => null);
        if (!response) return Response.error();
        // Cloudflare Pages and Caddy return 200 text/html (SPA fallback) for pruned /assets/* hashes;
        // never cache it under an asset URL, drop stale cached "/", and notify clients once so the fresh shell takes over.
        if (isHtmlResponse(response)) {
          const shellCache = await caches.open(CACHE_NAME);
          if (typeof shellCache.delete === "function") await shellCache.delete("/");
          const now = Date.now();
          if (
            now - lastStaleAssetHealAt > STALE_ASSET_HEAL_COOLDOWN_MS &&
            self.clients &&
            typeof self.clients.matchAll === "function"
          ) {
            lastStaleAssetHealAt = now;
            event.waitUntil(
              self.clients
                .matchAll({ type: "window" })
                .then((clients) =>
                  Promise.all(
                    clients.map((client) => {
                      if (typeof client.postMessage === "function") {
                        try {
                          client.postMessage({ type: "omb:stale-asset-reload" });
                          return null;
                        } catch {}
                      }
                      return null;
                    }),
                  ),
                )
                .catch(() => {}),
            );
          }
          return new Response("", { status: 404, statusText: "Not Found" });
        }
        if (response && response.ok && response.type === "basic" && !response.redirected) {
          const putAndPrune = assetCache
            .put(request, response.clone())
            .then(() => pruneAssetCache(assetCache))
            .catch(() => {});
          event.waitUntil(putAndPrune);
        }
        return response;
      }),
    );
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request);
      const networkUpdate = fetch(request)
        .then((response) => {
          if (response && response.ok && response.type === "basic" && !response.redirected && !isHtmlResponse(response)) {
            void cache.put(request, response.clone());
          }
          return response;
        })
        .catch(() => null);
      if (cached) {
        event.waitUntil(networkUpdate);
        return cached;
      }
      return (await networkUpdate) || Response.error();
    }),
  );
});

const DEFAULT_PUSH_TITLE = "MausBot";
const SW_NOTIFICATION_CLICK_TYPE = "omb:notification-click";
const SW_PUSH_SUBSCRIPTION_CHANGE_TYPE = "omb:pushsubscriptionchange";
const SW_SET_BADGE_TYPE = "omb:set-app-badge";
const PUSH_ICON_URL = "/app-icon-192.png";
const ACTIVITY_TAG_PREFIX = "omb:activity:";

function cleanString(value, limit) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  return limit ? trimmed.slice(0, limit) : trimmed;
}

function buildDeepLinkUrl(raw) {
  const origin = self.location && self.location.origin ? self.location.origin : "https://localhost";
  let url = new URL("/", origin);
  const candidate = cleanString(raw && raw.url);
  if (candidate) {
    try {
      const parsed = new URL(candidate, origin);
      if (parsed.origin === origin) {
        url = parsed;
      }
    } catch {}
  }
  const botId = cleanString(raw && raw.botId, 120);
  const groupId = cleanString(raw && raw.groupId, 120);
  const threadId = cleanString(raw && raw.threadId, 120);
  const notificationId = cleanString(raw && (raw.notificationId || raw.id), 120);
  if (botId && !url.searchParams.has("bot")) url.searchParams.set("bot", botId);
  if (groupId && !url.searchParams.has("group")) url.searchParams.set("group", groupId);
  if (threadId && !url.searchParams.has("thread")) url.searchParams.set("thread", threadId);
  if (notificationId && !url.searchParams.has("notificationId")) url.searchParams.set("notificationId", notificationId);
  return url.toString();
}

function parsePushPayload(event) {
  if (!event || !event.data) return null;
  let raw = null;
  if (typeof event.data.json === "function") {
    try {
      raw = event.data.json();
    } catch {}
  }
  if (!raw && typeof event.data.text === "function") {
    try {
      const text = event.data.text();
      if (text) raw = JSON.parse(text);
    } catch {}
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw;
}

const SW_BADGE_LOG_MAX = 50;
let lastSwBadgeCount = null;

function recordSwBadgeTransition(entry) {
  const log = Array.isArray(self.__ombBadgeLog) ? self.__ombBadgeLog : [];
  log.push(entry);
  if (log.length > SW_BADGE_LOG_MAX) log.splice(0, log.length - SW_BADGE_LOG_MAX);
  self.__ombBadgeLog = log;
}

async function syncSwBadge(unreadCount, source = "sw-msg", reason = "sw-sync") {
  if (typeof unreadCount !== "number" || !Number.isFinite(unreadCount)) return;
  const safeCount = Math.max(0, Math.floor(unreadCount));
  const prev = lastSwBadgeCount;
  lastSwBadgeCount = safeCount;
  const entry = { ts: Date.now(), source, reason, prev, next: safeCount };
  recordSwBadgeTransition(entry);
  if (prev !== safeCount) {
    console.debug("[badge]", entry);
  }
  const nav = self.navigator;
  if (!nav) return;
  try {
    if (safeCount > 0 && typeof nav.setAppBadge === "function") {
      await nav.setAppBadge(safeCount);
    } else if (safeCount <= 0 && typeof nav.clearAppBadge === "function") {
      await nav.clearAppBadge();
    }
  } catch {}
}

function serializePushSubscription(subscription) {
  if (!subscription) return null;
  if (typeof subscription.toJSON === "function") {
    try {
      const json = subscription.toJSON();
      if (json && typeof json.endpoint === "string" && json.keys && json.keys.p256dh && json.keys.auth) {
        return {
          endpoint: json.endpoint,
          keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
        };
      }
    } catch {}
  }
  return null;
}

self.addEventListener("push", (event) => {
  const payload = parsePushPayload(event);
  const kind = cleanString(payload && payload.kind, 40) || "notice";
  const threadId = cleanString(payload && payload.threadId, 120);
  const botId = cleanString(payload && payload.botId, 120);
  const groupId = cleanString(payload && payload.groupId, 120);
  const id = cleanString(payload && payload.id, 120);
  const notificationId = cleanString(payload && (payload.notificationId || payload.id), 120);
  const title = cleanString(payload && payload.title, 160) || DEFAULT_PUSH_TITLE;
  const body = cleanString(payload && payload.body, 140);
  const fallbackTag =
    kind === "activity" && threadId
      ? `${ACTIVITY_TAG_PREFIX}${threadId}`
      : threadId
        ? `omb:${kind}:${threadId}`
        : id
          ? `omb:${kind}:${id}`
          : "omb:fallback";
  const tag = cleanString(payload && payload.tag, 160) || fallbackTag;
  const activity = kind === "activity";
  const url = buildDeepLinkUrl(payload);
  const data = {
    url,
    kind,
    ...(id ? { id } : {}),
    ...(notificationId ? { notificationId } : {}),
    ...(botId ? { botId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(groupId ? { groupId } : {}),
    ...(cleanString(payload && payload.phase, 32) ? { phase: cleanString(payload.phase, 32) } : {}),
  };
  const options = {
    body,
    tag,
    icon: PUSH_ICON_URL,
    badge: PUSH_ICON_URL,
    data,
    renotify: !activity,
  };

  const tasks = [];
  if (self.registration && typeof self.registration.showNotification === "function") {
    tasks.push(
      (async () => {
        // iOS Notification Center can stack notifications with the same tag unless prior ones are closed first.
        if (typeof self.registration.getNotifications === "function") {
          try {
            const tagsToClose = new Set();
            if (tag) tagsToClose.add(tag);
            if (botId) tagsToClose.add(`openmausbot:${botId}`);
            if (kind === "spend") tagsToClose.add("openmausbot:spend");
            for (const closeTag of tagsToClose) {
              const existing = await self.registration.getNotifications({ tag: closeTag });
              for (const item of existing || []) {
                if (item && typeof item.close === "function") item.close();
              }
            }
          } catch {}
        }
        await self.registration.showNotification(title, options);
      })(),
    );
  }
  if (payload && typeof payload.unreadCount === "number") {
    tasks.push(syncSwBadge(payload.unreadCount, "sw-push", `push:${kind}`));
  }
  event.waitUntil(Promise.all(tasks));
});

self.addEventListener("notificationclick", (event) => {
  if (event.notification && typeof event.notification.close === "function") {
    event.notification.close();
  }
  const raw = (event.notification && event.notification.data) || {};
  const targetUrl = buildDeepLinkUrl(raw);
  const notificationId = cleanString(raw.notificationId || raw.id, 120);
  const id = cleanString(raw.id, 120);
  const target = {
    ...(cleanString(raw.botId, 120) ? { botId: cleanString(raw.botId, 120) } : {}),
    ...(cleanString(raw.threadId, 120) ? { threadId: cleanString(raw.threadId, 120) } : {}),
    ...(cleanString(raw.groupId, 120) ? { groupId: cleanString(raw.groupId, 120) } : {}),
    ...(notificationId ? { notificationId } : {}),
    ...(id ? { id } : {}),
    ...(cleanString(raw.kind, 40) ? { kind: cleanString(raw.kind, 40) } : {}),
    url: targetUrl,
  };

  event.waitUntil(
    (async () => {
      if (!self.clients || typeof self.clients.matchAll !== "function") return;
      const origin = self.location && self.location.origin ? self.location.origin : "";
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const sameOrigin = all.filter((client) => {
        if (!origin || !client || typeof client.url !== "string") return true;
        try {
          return new URL(client.url).origin === origin;
        } catch {
          return false;
        }
      });
      const chosen =
        sameOrigin.find((client) => client.focused) ||
        sameOrigin.find((client) => client.visibilityState === "visible") ||
        sameOrigin[0];
      if (chosen) {
        if (typeof chosen.focus === "function") {
          await chosen.focus().catch(() => null);
        }
        if (typeof chosen.postMessage === "function") {
          chosen.postMessage({ type: SW_NOTIFICATION_CLICK_TYPE, target });
        }
        return;
      }
      if (typeof self.clients.openWindow === "function") {
        await self.clients.openWindow(targetUrl).catch(() => null);
      }
    })(),
  );
});

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      let nextSub = event && event.newSubscription ? event.newSubscription : null;
      if (
        !nextSub &&
        self.registration &&
        self.registration.pushManager &&
        typeof self.registration.pushManager.subscribe === "function"
      ) {
        const oldOptions = event && event.oldSubscription && event.oldSubscription.options;
        if (oldOptions && oldOptions.applicationServerKey) {
          try {
            nextSub = await self.registration.pushManager.subscribe({
              userVisibleOnly: oldOptions.userVisibleOnly !== false,
              applicationServerKey: oldOptions.applicationServerKey,
            });
          } catch {}
        }
      }
      const serialized = serializePushSubscription(nextSub);
      if (!self.clients || typeof self.clients.matchAll !== "function") return;
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of clients) {
        if (typeof client.postMessage === "function") {
          client.postMessage({
            type: SW_PUSH_SUBSCRIPTION_CHANGE_TYPE,
            subscription: serialized,
          });
        }
      }
    })(),
  );
});

self.addEventListener("message", (event) => {
  const data = event && event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === SW_SKIP_WAITING_TYPE) {
    if (typeof self.skipWaiting === "function") {
      const task = Promise.resolve(self.skipWaiting()).catch(() => undefined);
      if (typeof event.waitUntil === "function") {
        event.waitUntil(task);
      }
    }
    return;
  }
  if (data.type === SW_SET_BADGE_TYPE) {
    const reason = typeof data.reason === "string" && data.reason ? data.reason : "sw-msg";
    const task = syncSwBadge(data.unreadCount, "sw-msg", reason);
    if (typeof event.waitUntil === "function") {
      event.waitUntil(task);
    }
  }
});
