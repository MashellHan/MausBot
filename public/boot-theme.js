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

  // Pre-React recovery guard: heals stale cached HTML -> 404 /assets/* deadlocks before main.tsx runs.
  var RELOAD_KEY = "omb-stale-module-reload-at", COOLDOWN_MS = 60000, WATCHDOG_MS = 12000;
  var reloadScheduled = false, disarmed = false, watchdogTimer = null;
  var pendingRecoveryMessage = null, domReadyBound = false;
  var isMounted = function () { try { return Boolean(window.__ombBootMounted); } catch { return false; } };

  function clearShellCaches() {
    try {
      var c = typeof caches !== "undefined" ? caches : window.caches;
      if (!c || typeof c.keys !== "function" || typeof c.delete !== "function") return Promise.resolve();
      return c.keys().then(function (keys) {
        return Promise.all(keys.filter(function (k) { return typeof k === "string" && k.indexOf("omb-pwa-shell-") === 0; })
          .map(function (k) { return c.delete(k).catch(function () { return false; }); }));
      }).catch(function () {});
    } catch { return Promise.resolve(); }
  }

  function listStorages() {
    var list = [];
    try { if (window.localStorage) list.push(window.localStorage); } catch {}
    try { if (window.sessionStorage) list.push(window.sessionStorage); } catch {}
    return list;
  }

  function claimReloadCooldown(now) {
    var storages = listStorages();
    for (var i = 0; i < storages.length; i += 1) {
      try {
        if (typeof storages[i].getItem === "function") {
          var last = Number(storages[i].getItem(RELOAD_KEY) || 0);
          if (last > 0 && last < Infinity && now - last < COOLDOWN_MS) return false;
        }
      } catch {}
    }
    for (var j = 0; j < storages.length; j += 1) {
      try {
        if (typeof storages[j].getItem === "function" && typeof storages[j].setItem === "function") {
          storages[j].setItem(RELOAD_KEY, String(now));
          return true;
        }
      } catch {}
    }
    return false;
  }

  function clearAndReload() {
    var go = function () { try { if (window.location && typeof window.location.reload === "function") window.location.reload(); } catch {} };
    clearShellCaches().then(go, go);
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
      var btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("data-boot-reload", "");
      btn.textContent = "Reload";
      btn.style.cssText = "padding:8px 16px;border-radius:9999px;font-size:13px;font-weight:500;cursor:pointer;color:inherit;background:transparent;border:1px solid currentColor;";
      btn.onclick = function () { btn.disabled = true; clearAndReload(); };
      box.appendChild(text);
      box.appendChild(btn);
      if (typeof shell.appendChild === "function") shell.appendChild(box);
    } catch {}
  }

  function attemptRecovery(reason) {
    if (disarmed || isMounted() || reloadScheduled) return;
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
    var rawUrl = (typeof target.getAttribute === "function" && (target.getAttribute("src") || target.getAttribute("href"))) || target.src || target.href || "";
    if (isSameOriginAssetUrl(rawUrl)) attemptRecovery("A newer version of MausBot is available. Tap Reload to update.");
  }

  function onSwMessage(event) {
    if (disarmed || isMounted() || !event || !event.data || typeof event.data !== "object") return;
    if (event.data.type === "omb:stale-asset-reload") attemptRecovery("A newer version of MausBot is available. Tap Reload to update.");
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
        showRecoveryUi("Taking longer than expected to load. Check your connection or tap Reload.");
      }, WATCHDOG_MS);
    }
  } catch {}
})();
