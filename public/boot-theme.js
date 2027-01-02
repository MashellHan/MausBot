(function () {
  var SKIN_HEX = {
    midnight: "#121212",
    atelier: "#f5f1eb",
    foundry: "#100e0b",
    lagoon: "#dfeceb",
    graphite: "#111214",
    linen: "#eceff3",
    dusk: "#121014",
    daylight: "#fcfcfc",
    meadow: "#ffffff",
    pop: "#fdf5ea",
    halloween: "#110d16",
    diwali: "#100d1f",
    aurora: "#0b0c0b",
  };
  var DARK = {
    midnight: 1,
    foundry: 1,
    graphite: 1,
    dusk: 1,
    halloween: 1,
    diwali: 1,
    aurora: 1,
  };
  try {
    window.__ombBootTs =
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
  } catch {}

  var choice = null;
  try {
    choice = window.localStorage.getItem("omb-skin");
  } catch {}

  var prefersDark = true;
  try {
    if (typeof window.matchMedia === "function") {
      prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    }
  } catch {}

  var skin =
    choice && choice !== "system" && Object.prototype.hasOwnProperty.call(SKIN_HEX, choice)
      ? choice
      : prefersDark
        ? "midnight"
        : "daylight";
  var bg = SKIN_HEX[skin] || "#121212";
  var isDark = Boolean(DARK[skin]);

  var root = document.documentElement;
  root.dataset.skin = skin;
  root.style.colorScheme = isDark ? "dark" : "light";
  root.style.setProperty("--boot-bg", bg);
  root.style.setProperty("--boot-card", isDark ? "#1a1a1a" : "#f2f2f2");
  root.style.setProperty("--boot-line", isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)");

  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", bg);

  // Start fetching the active language's tiny static boot JSON immediately in <head>, in parallel with
  // the entry JS/CSS downloads, eliminating the post-DCL locale waterfall on slow mobile links.
  (function preloadBootLocale() {
    try {
      if (typeof fetch !== "function" || typeof document.querySelector !== "function") return;
      var manifestMeta = document.querySelector('meta[name="omb-locale-boot"]');
      var rawManifest = manifestMeta && typeof manifestMeta.getAttribute === "function"
        ? manifestMeta.getAttribute("content")
        : null;
      if (!rawManifest) return;
      var manifest = JSON.parse(rawManifest);
      if (!manifest || typeof manifest !== "object") return;
      var savedLang = null;
      try {
        if (window.ogb && window.ogb.desktopLanguage && typeof window.ogb.desktopLanguage.choice === "function") {
          savedLang = window.ogb.desktopLanguage.choice();
        }
      } catch {}
      if (savedLang === null || savedLang === undefined) {
        try { savedLang = window.localStorage.getItem("omb-language"); } catch {}
      }
      var rawTag = (savedLang && String(savedLang).trim())
        || (typeof navigator !== "undefined" && navigator && typeof navigator.language === "string" ? navigator.language : "")
        || "en";
      var norm = String(rawTag).trim().replace(/_/g, "-").toLowerCase();
      var ALIASES = {
        en: "en", de: "de", es: "es", fr: "fr", hi: "hi", ja: "ja",
        pt: "pt-br", "pt-br": "pt-br",
        zh: "zh", "zh-hant": "zh-tw", "zh-hk": "zh-tw", "zh-mo": "zh-tw", "zh-tw": "zh-tw",
        uk: "uk", vi: "vi", tr: "tr", pl: "pl", ru: "ru", it: "it", ko: "ko",
      };
      var code = "en";
      var candidate = norm;
      while (candidate) {
        if (Object.prototype.hasOwnProperty.call(ALIASES, candidate)) {
          code = ALIASES[candidate];
          break;
        }
        var sep = candidate.lastIndexOf("-");
        if (sep < 0) break;
        candidate = candidate.slice(0, sep);
      }
      var url = Object.prototype.hasOwnProperty.call(manifest, code) ? manifest[code] : null;
      if (typeof url !== "string" || url.indexOf("/assets/") !== 0) return;
      var promise = fetch(url, { credentials: "same-origin" })
        .then(function (res) { return res && res.ok ? res.json() : null; })
        .catch(function () { return null; });
      window.__ombLocaleBoot = { code: code, url: url, promise: promise };
    } catch {}
  })();

  // Pre-React recovery guard: heals stale cached HTML -> 404 /assets/* deadlocks before main.tsx runs.
  var RELOAD_KEY = "omb-stale-module-reload-at", RELOAD_GUARD_KEY = "omb.pwa.reload.guard.v1";
  var BOOT_SENTINEL_KEY = "omb.pwa.boot.sentinel.v1", CRASH_QUEUE_KEY = "omb.pwa.crash.queue.v1";
  var LAST_PLACE_PREFIX = "omb.pwa.lastPlace.v1:";
  var COOLDOWN_MS = 90000, CRASH_LOOP_WINDOW_MS = 120000, CRASH_LOOP_THRESHOLD = 2, WATCHDOG_MS = 25000, MAX_CRASH_QUEUE = 5;
  var reloadScheduled = false, disarmed = false, watchdogTimer = null;
  var pendingRecoveryMessage = null, domReadyBound = false;
  var bootPreviousDirty = false, bootSafeMode = false;
  var isMounted = function () { try { return Boolean(window.__ombBootMounted); } catch { return false; } };

  function detectBundleName() {
    try {
      var scripts = document.querySelectorAll('script[type="module"][src]');
      for (var i = 0; i < scripts.length; i += 1) {
        var src = scripts[i].getAttribute("src") || "";
        var m = /\/assets\/([A-Za-z0-9._-]+\.js)(?:[?#]|$)/.exec(src);
        if (m && m[1]) return "assets/" + m[1];
      }
    } catch {}
    return undefined;
  }

  function listStorages() {
    var list = [];
    try { if (window.localStorage) list.push(window.localStorage); } catch {}
    try { if (window.sessionStorage) list.push(window.sessionStorage); } catch {}
    return list;
  }

  function enqueueBootCrash(kind, code, message, extraEvents, explicitId) {
    try {
      var storages = listStorages();
      var ls = storages.length > 0 ? storages[0] : null;
      if (!ls || typeof ls.getItem !== "function" || typeof ls.setItem !== "function") return;
      var now = Date.now();
      var raw = ls.getItem(CRASH_QUEUE_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      var list = Array.isArray(parsed) ? parsed : [];
      var id = explicitId || (kind + ":" + Math.floor(now / 1000) + ":" + String(code || "boot").replace(/[^A-Za-z0-9]/g, "").slice(0, 32));
      for (var i = 0; i < list.length; i += 1) {
        if (list[i] && list[i].id === id) return;
      }
      var payload = {
        kind: kind,
        occurredAt: now,
        origin: window.location && window.location.origin ? window.location.origin : undefined,
        pathname: window.location && window.location.pathname ? window.location.pathname : undefined,
        bundle: detectBundleName(),
        errorName: code || "BootRecovery",
        errorMessage: String(message || "Pre-React boot recovery triggered").slice(0, 400),
        source: "boot",
      };
      if (extraEvents && extraEvents.length) payload.recentEvents = extraEvents.slice(-25);
      list.push({ id: id, payload: payload });
      ls.setItem(CRASH_QUEUE_KEY, JSON.stringify(list.slice(-MAX_CRASH_QUEUE)));
    } catch {}
  }

  function clearShellCaches() {
    try {
      var c = typeof caches !== "undefined" ? caches : window.caches;
      if (!c || typeof c.keys !== "function" || typeof c.delete !== "function") return Promise.resolve();
      return c.keys().then(function (keys) {
        return Promise.all(
          keys
            .filter(function (k) {
              return typeof k === "string" && (k.indexOf("omb-pwa-shell-") === 0 || k.indexOf("omb-pwa-assets-") === 0);
            })
            .map(function (k) { return c.delete(k).catch(function () { return false; }); })
        );
      }).catch(function () {});
    } catch { return Promise.resolve(); }
  }

  function clearReloadGuards() {
    var storages = listStorages();
    for (var i = 0; i < storages.length; i += 1) {
      if (typeof storages[i].removeItem !== "function") continue;
      try { storages[i].removeItem(RELOAD_KEY); } catch {}
      try { storages[i].removeItem(RELOAD_GUARD_KEY); } catch {}
      try { storages[i].removeItem(BOOT_SENTINEL_KEY); } catch {}
    }
  }

  function resetServiceWorkersForRecovery() {
    try {
      if (!sw || typeof sw.getRegistrations !== "function") return Promise.resolve();
      return new Promise(function (resolve) {
        var done = false;
        var finish = function () { if (done) return; done = true; resolve(); };
        var timer = typeof setTimeout === "function" ? setTimeout(finish, 2000) : null;
        var settled = function () { if (timer !== null) { try { clearTimeout(timer); } catch {} } finish(); };
        sw.getRegistrations().then(function (regs) {
          if (!Array.isArray(regs) || !regs.length) return settled();
          Promise.all(regs.map(function (reg) {
            var upd = reg && typeof reg.update === "function" ? reg.update().catch(function () {}) : Promise.resolve();
            return upd.then(function () {
              return reg && typeof reg.unregister === "function" ? reg.unregister().catch(function () { return false; }) : false;
            });
          })).then(settled, settled);
        }).catch(settled);
      });
    } catch { return Promise.resolve(); }
  }

  // Strictly preserves omb-pwa-auth-v1 (pairing session and DPoP signing keys).
  function clearLocalPwaCachePreservingAuth() {
    try {
      var ls = window.localStorage;
      if (ls && typeof ls.length === "number" && typeof ls.key === "function" && typeof ls.removeItem === "function") {
        var toRemove = [];
        for (var k = 0; k < ls.length; k += 1) {
          var name = ls.key(k);
          if (typeof name === "string" && name.indexOf(LAST_PLACE_PREFIX) === 0) toRemove.push(name);
        }
        for (var r = 0; r < toRemove.length; r += 1) {
          try { ls.removeItem(toRemove[r]); } catch {}
        }
      }
    } catch {}
    clearReloadGuards();
    var idbPromise = new Promise(function (resolve) {
      var done = false;
      var finish = function () { if (done) return; done = true; resolve(); };
      try {
        var factory = typeof indexedDB !== "undefined" ? indexedDB : window.indexedDB;
        if (!factory) return finish();
        var timer = typeof setTimeout === "function" ? setTimeout(finish, 3000) : null;
        var settled = function () { if (timer !== null) { try { clearTimeout(timer); } catch {} } finish(); };
        if (typeof factory.deleteDatabase === "function") {
          var delReq = factory.deleteDatabase("omb-pwa-v1");
          delReq.onsuccess = settled;
          delReq.onerror = settled;
          delReq.onblocked = settled;
          return;
        }
        if (typeof factory.open === "function") {
          var req = factory.open("omb-pwa-v1");
          req.onerror = settled;
          req.onblocked = settled;
          req.onsuccess = function () {
            var db = req.result;
            try {
              var names = [];
              if (db.objectStoreNames && typeof db.objectStoreNames.contains === "function") {
                if (db.objectStoreNames.contains("snapshot")) names.push("snapshot");
                if (db.objectStoreNames.contains("prefs")) names.push("prefs");
              }
              if (!names.length) { db.close(); settled(); return; }
              var tx = db.transaction(names, "readwrite");
              for (var idx = 0; idx < names.length; idx += 1) tx.objectStore(names[idx]).clear();
              tx.oncomplete = function () { db.close(); settled(); };
              tx.onerror = function () { db.close(); settled(); };
              tx.onabort = function () { db.close(); settled(); };
            } catch { try { db.close(); } catch {} settled(); }
          };
          return;
        }
        settled();
      } catch { finish(); }
    });
    return Promise.all([clearShellCaches(), resetServiceWorkersForRecovery(), idbPromise]).then(function () {}, function () {});
  }

  function recordBootSentinel() {
    var now = Date.now();
    var storages = listStorages();
    var primary = storages.length > 0 ? storages[0] : null;
    var prev = null;
    if (primary && typeof primary.getItem === "function") {
      try {
        var raw = primary.getItem(BOOT_SENTINEL_KEY);
        if (raw) prev = JSON.parse(raw);
      } catch {}
    }
    var prevStartedAt = prev && typeof prev.startedAt === "number" ? prev.startedAt : 0;
    var prevDirty = Boolean(
      prev &&
      prevStartedAt > 0 &&
      now >= prevStartedAt &&
      now - prevStartedAt <= CRASH_LOOP_WINDOW_MS &&
      typeof prev.mountedAt !== "number" &&
      typeof prev.cleanExitAt !== "number" &&
      prev.status !== "mounted" &&
      prev.status !== "clean"
    );
    var prevDirtyCount = prev && typeof prev.dirtyCount === "number" && prev.dirtyCount >= 0 ? Math.floor(prev.dirtyCount) : 0;
    var prevDirtySince = prev && typeof prev.dirtySince === "number"
      ? prev.dirtySince
      : (prev && typeof prev.dirtyWindowStart === "number" ? prev.dirtyWindowStart : 0);
    var withinWindow = prevDirtySince > 0 && now >= prevDirtySince && now - prevDirtySince <= CRASH_LOOP_WINDOW_MS;
    var dirtyCount = prevDirty ? (withinWindow ? prevDirtyCount : 0) + 1 : (withinWindow ? prevDirtyCount : 0);
    var dirtySince = dirtyCount > 0 ? (withinWindow ? prevDirtySince : (prevStartedAt || now)) : undefined;
    bootSafeMode = dirtyCount >= CRASH_LOOP_THRESHOLD;
    bootPreviousDirty = prevDirty || dirtyCount >= 1;
    var bootId = "b_" + now + "_" + Math.random().toString(36).slice(2, 8);
    var bundle = detectBundleName();
    var priorEvents = prev && Array.isArray(prev.recentEvents) ? prev.recentEvents.slice(-24) : [];
    if (prevDirty && prev && typeof prev.bootId === "string" && prev.bootId) {
      var eventsForReport = bootSafeMode
        ? priorEvents.concat([{ at: now, type: "safe_mode_entered", count: dirtyCount }])
        : priorEvents;
      enqueueBootCrash(
        "unclean_exit_recovered",
        "UncleanExit",
        "Previous boot did not complete (phase=" + String(prev.phase || "boot") + ", dirtyCount=" + dirtyCount + ")",
        eventsForReport,
        "unclean:" + prev.bootId
      );
      if (bootSafeMode) {
        enqueueBootCrash(
          "safe_mode_entered",
          "CrashLoopSafeMode",
          "Entered crash-loop safe mode after " + dirtyCount + " dirty boots",
          eventsForReport,
          "safe_mode:" + prev.bootId
        );
      }
    }
    var next = {
      bootId: bootId,
      startedAt: now,
      updatedAt: now,
      phase: "boot_theme",
      status: "dirty",
      reloadCount: 0,
      dirtyCount: dirtyCount,
      recentEvents: [{ at: now, type: "boot_milestone", code: "boot_theme" }],
    };
    if (window.location && window.location.origin) next.origin = window.location.origin;
    if (bundle) next.bundle = bundle;
    if (dirtySince !== undefined) next.dirtySince = dirtySince;
    if (bootSafeMode) {
      next.safeMode = true;
      next.safeModeEnteredAt = now;
      next.reason = "safe_mode_entered";
    }
    if (primary && typeof primary.setItem === "function") {
      try { primary.setItem(BOOT_SENTINEL_KEY, JSON.stringify(next)); } catch {}
    }
    try {
      window.__ombBootId = bootId;
      window.__ombBootSafeMode = bootSafeMode;
      window.__ombBootPreviousDirty = bootPreviousDirty;
      window.__ombBootDirtyCount = dirtyCount;
    } catch {}
  }

  recordBootSentinel();

  function readGuardTs(raw) {
    if (!raw) return 0;
    if (raw.charAt(0) === "{") {
      try {
        var parsed = JSON.parse(raw);
        return parsed && typeof parsed.lastReloadAt === "number" ? parsed.lastReloadAt : 0;
      } catch { return 0; }
    }
    var n = Number(raw);
    return isFinite(n) ? n : 0;
  }

  function claimReloadCooldown(now) {
    if (bootSafeMode || bootPreviousDirty) return false;
    var storages = listStorages();
    for (var i = 0; i < storages.length; i += 1) {
      try {
        if (typeof storages[i].getItem === "function") {
          var lastLegacy = Number(storages[i].getItem(RELOAD_KEY) || 0);
          if (lastLegacy > 0 && lastLegacy < Infinity && now - lastLegacy >= 0 && now - lastLegacy < COOLDOWN_MS) return false;
          var lastGuard = readGuardTs(storages[i].getItem(RELOAD_GUARD_KEY));
          if (lastGuard > 0 && lastGuard < Infinity && now - lastGuard >= 0 && now - lastGuard < COOLDOWN_MS) return false;
        }
      } catch {}
    }
    var encoded = JSON.stringify({ lastReloadAt: now, source: "boot-theme" });
    for (var j = 0; j < storages.length; j += 1) {
      try {
        if (typeof storages[j].getItem === "function" && typeof storages[j].setItem === "function") {
          storages[j].setItem(RELOAD_GUARD_KEY, encoded);
          storages[j].setItem(RELOAD_KEY, String(now));
          return true;
        }
      } catch {}
    }
    return false;
  }

  function clearAndReload(manual) {
    if (manual) clearReloadGuards();
    var go = function () { try { if (window.location && typeof window.location.reload === "function") window.location.reload(); } catch {} };
    clearShellCaches().then(go, go);
  }

  function clearCacheAndRecoverHome() {
    var go = function () {
      try {
        if (window.location && typeof window.location.assign === "function") window.location.assign("/");
        else if (window.location && typeof window.location.reload === "function") window.location.reload();
      } catch {}
    };
    clearLocalPwaCachePreservingAuth().then(go, go);
  }

  function unbindDomReady() {
    if (!domReadyBound) return;
    domReadyBound = false;
    try { if (typeof document.removeEventListener === "function") document.removeEventListener("DOMContentLoaded", onDomReady); } catch {}
  }

  function onDomReady() {
    unbindDomReady();
    var msg = pendingRecoveryMessage;
    pendingRecoveryMessage = null;
    if (msg && !disarmed && !isMounted()) showRecoveryUi(msg);
  }

  function showRecoveryUi(message) {
    if (disarmed || isMounted()) return;
    try {
      var shell = (typeof document.querySelector === "function" && document.querySelector("[data-boot-shell]"))
        || (typeof document.getElementById === "function" && document.getElementById("root"));
      if (!shell) {
        pendingRecoveryMessage = message;
        if (!domReadyBound && typeof document.addEventListener === "function") {
          document.addEventListener("DOMContentLoaded", onDomReady);
          domReadyBound = true;
        }
        return;
      }
      pendingRecoveryMessage = null;
      unbindDomReady();
      if (typeof document.createElement !== "function") return;
      if (typeof shell.querySelector === "function" && shell.querySelector("[data-boot-recovery]")) return;
      if (typeof shell.removeAttribute === "function") shell.removeAttribute("aria-hidden");
      var box = document.createElement("div");
      box.setAttribute("data-boot-recovery", "");
      box.setAttribute("role", "alert");
      box.style.cssText = "margin:auto;max-width:360px;padding:16px 20px;border-radius:16px;text-align:center;font-family:system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.5;color:" + (isDark ? "#f2f2f2" : "#18181b") + ";background:var(--boot-card," + (isDark ? "#1a1a1a" : "#f2f2f2") + ");border:1px solid var(--boot-line," + (isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.12)") + ");";
      var text = document.createElement("p");
      text.style.cssText = "margin:0 0 12px;";
      text.textContent = message;
      var actions = document.createElement("div");
      actions.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;justify-content:center;";
      var btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("data-boot-reload", "");
      btn.textContent = "Reload";
      btn.style.cssText = "padding:8px 16px;border-radius:9999px;font-size:13px;font-weight:500;cursor:pointer;color:inherit;background:transparent;border:1px solid currentColor;";
      btn.onclick = function () { btn.disabled = true; clearAndReload(true); };
      var clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.setAttribute("data-boot-clear-cache", "");
      clearBtn.textContent = "Clear cache & recover (keeps pairing)";
      clearBtn.style.cssText = "padding:8px 14px;border-radius:9999px;font-size:12px;font-weight:500;cursor:pointer;color:inherit;background:transparent;border:1px solid currentColor;opacity:0.85;";
      clearBtn.onclick = function () { clearBtn.disabled = true; btn.disabled = true; clearCacheAndRecoverHome(); };
      actions.appendChild(btn);
      actions.appendChild(clearBtn);
      box.appendChild(text);
      box.appendChild(actions);
      if (typeof shell.appendChild === "function") shell.appendChild(box);
    } catch {}
  }

  function attemptRecovery(reason, detail) {
    if (disarmed || isMounted() || reloadScheduled) return;
    enqueueBootCrash(
      "boot_recovery",
      detail || "AssetLoadError",
      reason || "The app could not finish loading.",
      [{ at: Date.now(), type: "asset_error", code: detail || "asset" }]
    );
    if (!claimReloadCooldown(Date.now())) {
      showRecoveryUi(reason || "The app could not finish loading. Tap Reload to refresh.");
      return;
    }
    reloadScheduled = true;
    clearAndReload();
  }

  function isSameOriginAssetUrl(raw) {
    if (typeof raw !== "string" || !raw) return false;
    if (raw.indexOf("/assets/") === 0) return true;
    try {
      var origin = window.location && window.location.origin;
      if (!origin) return false;
      var parsed = new URL(raw, origin);
      return parsed.origin === origin && parsed.pathname.indexOf("/assets/") === 0;
    } catch { return false; }
  }

  function onAssetError(event) {
    if (disarmed || isMounted() || !event || !event.target) return;
    var target = event.target, tag = typeof target.tagName === "string" ? target.tagName.toUpperCase() : "";
    if (tag !== "SCRIPT" && tag !== "LINK") return;
    if (tag === "LINK") {
      var rel = String((typeof target.getAttribute === "function" ? target.getAttribute("rel") : "") || target.rel || "").toLowerCase().trim();
      if (rel !== "stylesheet") return;
    }
    var rawUrl = (typeof target.getAttribute === "function" && (target.getAttribute("src") || target.getAttribute("href"))) || target.src || target.href || "";
    if (isSameOriginAssetUrl(rawUrl)) {
      var assetName = String(rawUrl).split(/[?#]/)[0].split("/").pop() || "asset";
      attemptRecovery("A newer version of MausBot is available. Tap Reload to update.", assetName);
    }
  }

  function onSwMessage(event) {
    if (disarmed || isMounted() || !event || !event.data || typeof event.data !== "object") return;
    if (event.data.type === "omb:stale-asset-reload") attemptRecovery("A newer version of MausBot is available. Tap Reload to update.", "sw_stale_asset");
  }

  var sw = null;
  try { sw = typeof navigator !== "undefined" && navigator && navigator.serviceWorker ? navigator.serviceWorker : null; } catch {}

  function disarm() {
    disarmed = true;
    pendingRecoveryMessage = null;
    unbindDomReady();
    if (watchdogTimer !== null) { try { clearTimeout(watchdogTimer); } catch {} watchdogTimer = null; }
    try { if (typeof window.removeEventListener === "function") window.removeEventListener("error", onAssetError, true); } catch {}
    try { if (sw && typeof sw.removeEventListener === "function") sw.removeEventListener("message", onSwMessage); } catch {}
  }

  try { window.__ombDisarmBootRecovery = disarm; } catch {}
  try { if (typeof window.addEventListener === "function") window.addEventListener("error", onAssetError, true); } catch {}
  try { if (sw && typeof sw.addEventListener === "function") sw.addEventListener("message", onSwMessage); } catch {}
  try {
    if (typeof setTimeout === "function") {
      watchdogTimer = setTimeout(function () {
        watchdogTimer = null;
        if (disarmed || isMounted()) return;
        try { if (typeof document.querySelector !== "function" || !document.querySelector("[data-boot-shell]")) return; } catch { return; }
        enqueueBootCrash(
          "boot_recovery",
          "BootWatchdogTimeout",
          "Pre-React boot watchdog exceeded " + WATCHDOG_MS + "ms",
          [{ at: Date.now(), type: "boot_watchdog", ms: WATCHDOG_MS }]
        );
        showRecoveryUi("Taking longer than expected to load. Check your connection or tap Reload.");
      }, WATCHDOG_MS);
    }
  } catch {}
})();
