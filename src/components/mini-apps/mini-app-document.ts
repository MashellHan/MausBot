import type { AppDocument } from "../../../shared/app";
import { APP_PROTOCOL_VERSION } from "../../../shared/app";
import { buildSrcdoc, stripDocumentPreamble } from "../../../shared/app-frame/document";
import { APP_THEME_STYLE } from "../../../shared/app-frame/helper";
import { hasMausUiOptIn, MAUS_MINI_APP_UI_CSS, MAUS_UI_SDK_HELPERS_SOURCE } from "../../../shared/mini-app-ui-kit";
import type { MiniAppDocument } from "../../../shared/mini-apps";
import { miniAppExtensionRegistry } from "./extensions/registry";
import "./extensions/bridge-builtin";
import { isEligibleGithubActivityDocument } from "./github-activity-host";
import { HONGGUO_FRAME_SDK_SOURCE } from "./hongguo-frame-sdk";
import { normalizeManagedMiniAppSites, type MiniAppSite } from "./mini-app-site";
import { isEligibleSignpostMiniApp } from "./signpost-host";

export const MINI_APP_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "font-src data:",
  "img-src data: blob:",
  "media-src data: blob:",
  "connect-src 'none'",
  "worker-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

interface MiniAppSdkActionsMeta {
  capabilities: string[];
  responsibleBotId: string | null;
  bindings: Array<{ id: string; datasetId: string; schema: string; table: string }>;
}

const DEFAULT_CUSTOM_ACTION_CAPABILITIES = [
  "action:dataset-write",
  "action:dataset-append",
  "action:bot-task",
  "action:routine-run",
] as const;

const DEFAULT_ACTIONS_META: MiniAppSdkActionsMeta = {
  capabilities: [],
  responsibleBotId: null,
  bindings: [],
};

function buildMiniAppSdkSource(
  githubActivity: boolean,
  managedRelease: boolean,
  sites: readonly MiniAppSite[],
  hongguo: boolean,
  roleEditor: boolean,
  actionsMeta: MiniAppSdkActionsMeta = DEFAULT_ACTIONS_META,
  vault = false,
  signpost = false,
): string {
  return `(function () {
  "use strict";
  var parent = window.parent;
  var root = document.documentElement;
  var pending = new Map();
  var queuedQueries = [];
  var queryFlushScheduled = false;
  var listeners = new Set();
  var selectionListeners = new Set();
  var githubViewListeners = new Set();
  var siteListeners = new Set();
  var siteTargets = ${JSON.stringify(sites)};
  var createdBlobUrls = new Set();
  var currentHostSelection = null;
  var currentHostGithubView = null;
  var sequence = 0;
  var closed = false;
  var markedReady = false;
  var canOpenSources = false;
  var actionCapabilities = Object.freeze(${JSON.stringify(actionsMeta.capabilities)});
  var actionResponsibleBotId = ${JSON.stringify(actionsMeta.responsibleBotId)};
  var actionBindings = Object.freeze(${JSON.stringify(actionsMeta.bindings)}.map(function (b) { return Object.freeze(b); }));
  var ACTION_CAPABILITY_MAP = {
    "run-routine": "action:routine-run",
    "action:routine-run": "action:routine-run",
    "send-bot-message": "action:bot-task",
    "action:bot-task": "action:bot-task",
    "append-record": "action:dataset-append",
    "action:dataset-append": "action:dataset-append",
    "update-record": "action:dataset-write",
    "delete-record": "action:dataset-write",
    "action:dataset-write": "action:dataset-write"
  };
  function hasMatchingBinding(target) {
    if (!actionBindings.length) return false;
    if (target === undefined || target === null || target === "") return true;
    if (typeof target === "string") {
      for (var i = 0; i < actionBindings.length; i++) {
        var b = actionBindings[i];
        if (b.datasetId === target || b.table === target || b.id === target) return true;
      }
      return false;
    }
    if (target && typeof target === "object") {
      var targetDatasetId = typeof target.bindingDatasetId === "string" && target.bindingDatasetId
        ? target.bindingDatasetId
        : (typeof target.datasetId === "string" && target.datasetId ? target.datasetId : "");
      var targetBindingId = typeof target.bindingId === "string" && target.bindingId
        ? target.bindingId
        : (typeof target.id === "string" && target.id ? target.id : "");
      var targetTable = typeof target.table === "string" && target.table ? target.table : "";
      if (!targetBindingId && !targetDatasetId && !targetTable) return true;
      for (var m = 0; m < actionBindings.length; m++) {
        var entry = actionBindings[m];
        if ((!targetBindingId || entry.id === targetBindingId)
          && (!targetDatasetId || entry.datasetId === targetDatasetId)
          && (!targetTable || entry.table === targetTable)) {
          return true;
        }
      }
      return false;
    }
    return false;
  }
  function canInvokeAction(kindOrCap, target) {
    var required = Object.prototype.hasOwnProperty.call(ACTION_CAPABILITY_MAP, kindOrCap) ? ACTION_CAPABILITY_MAP[kindOrCap] : null;
    if (!required) return false;
    if (required === "action:routine-run" || required === "action:bot-task") {
      return Boolean(actionResponsibleBotId);
    }
    return hasMatchingBinding(target);
  }
  var appMeta = Object.freeze({
    capabilities: actionCapabilities,
    responsibleBotId: actionResponsibleBotId,
    bindings: actionBindings
  });
  function makeAppError(message, code, status) {
    var err = new Error(String(message || "The host refused this request."));
    err.name = "MausAppError";
    if (code) err.code = String(code);
    if (typeof status === "number") err.status = status;
    return err;
  }
  function post(message) { parent.postMessage(message, "*"); }
  function request(message) {
    if (closed) return Promise.reject(makeAppError("This app was closed.", "CLOSED"));
    return new Promise(function (resolve, reject) {
      var id = "mini:" + (++sequence);
      pending.set(id, { resolve: resolve, reject: reject });
      post(Object.assign({ id: id }, message));
    });
  }
  function rpc(method, params) {
    return ready.then(function () {
      return request({ jsonrpc: "2.0", method: method, params: params || {} });
    });
  }
  function apply(context) {
    if (!context || typeof context !== "object") return;
    if (context.theme === "light" || context.theme === "dark") {
      root.style.colorScheme = context.theme;
      root.setAttribute("data-theme", context.theme);
    }
    if (typeof context.locale === "string" && context.locale) root.lang = context.locale;
    var variables = context.styles && context.styles.variables;
    if (!variables || typeof variables !== "object") return;
    Object.keys(variables).forEach(function (name) {
      if (name.slice(0, 2) === "--" && typeof variables[name] === "string") root.style.setProperty(name, variables[name]);
    });
  }
  function flushQueuedQueries() {
    queryFlushScheduled = false;
    var items = queuedQueries;
    queuedQueries = [];
    if (!items.length) return;
    if (closed) {
      items.forEach(function (entry) { entry.reject(makeAppError("This app was closed.", "CLOSED")); });
      return;
    }
    if (items.length === 1) {
      var single = items[0];
      request({
        mausMiniApp: 1,
        type: "query",
        queryId: single.queryId,
        parameters: single.parameters,
        options: single.options
      }).then(single.resolve, single.reject);
      return;
    }
    for (var start = 0; start < items.length; start += 16) {
      (function (slice) {
        if (slice.length === 1) {
          var solo = slice[0];
          request({
            mausMiniApp: 1,
            type: "query",
            queryId: solo.queryId,
            parameters: solo.parameters,
            options: solo.options
          }).then(solo.resolve, solo.reject);
          return;
        }
        request({
          mausMiniApp: 1,
          type: "query-batch",
          queries: slice.map(function (entry) {
            return {
              queryId: entry.queryId,
              parameters: entry.parameters !== undefined ? entry.parameters : {},
              options: entry.options
            };
          })
        }).then(function (results) {
          if (!Array.isArray(results)) {
            var invalid = new Error("The data read failed. Try again.");
            slice.forEach(function (entry) { entry.reject(invalid); });
            return;
          }
          slice.forEach(function (entry, idx) {
            var row = results[idx];
            if (row && typeof row === "object" && row.ok === false && typeof row.error === "string") {
              entry.reject(new Error(row.error));
            } else if (row && typeof row === "object" && row.ok === true && "result" in row) {
              entry.resolve(row.result);
            } else if (row === undefined) {
              entry.reject(new Error("The data read failed. Try again."));
            } else {
              entry.resolve(row);
            }
          });
        }, function (err) {
          slice.forEach(function (entry) { entry.reject(err); });
        });
      })(items.slice(start, start + 16));
    }
  }
  function enqueueQuery(queryId, parameters, options) {
    if (closed) return Promise.reject(makeAppError("This app was closed.", "CLOSED"));
    return new Promise(function (resolve, reject) {
      queuedQueries.push({ queryId: queryId, parameters: parameters, options: options, resolve: resolve, reject: reject });
      if (!queryFlushScheduled) {
        queryFlushScheduled = true;
        Promise.resolve().then(flushQueuedQueries);
      }
    });
  }
  function close() {
    if (closed) return;
    closed = true;
    var dropped = queuedQueries;
    queuedQueries = [];
    queryFlushScheduled = false;
    dropped.forEach(function (entry) { entry.reject(new Error("This app was closed.")); });
    pending.forEach(function (entry) { entry.reject(new Error("This app was closed.")); });
    pending.clear();
    listeners.clear();
    selectionListeners.clear();
    siteListeners.clear();
    createdBlobUrls.forEach(function (url) {
      try {
        URL.revokeObjectURL(url);
      } catch (e) {
        if (typeof console !== "undefined" && typeof console.warn === "function") console.warn("[mausApp] Failed to revoke media blob URL:", e);
      }
    });
    createdBlobUrls.clear();
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("click", onExternalLinkClick);
      document.removeEventListener("pointerdown", onTrustedGesture, true);
      document.removeEventListener("pointerup", onTrustedGesture, true);
      document.removeEventListener("click", onTrustedGesture, true);
      document.removeEventListener("keydown", onTrustedGesture, true);
      document.removeEventListener("pointerdown", onSelectGuardPointerDown, true);
      document.removeEventListener("pointermove", onSelectGuardPointerMove, true);
      document.removeEventListener("click", onSelectGuardClick, true);
    }
  }
  window.addEventListener("message", function (event) {
    if (event.source !== parent || !event.data || typeof event.data !== "object") return;
    var message = event.data;
    if (message.jsonrpc === "2.0") {
      if (message.method === "ui/notifications/host-context-changed") apply(message.params);
      else if (message.method === "maus/notifications/data-changed") {
        var info = message.params && typeof message.params === "object" ? message.params : undefined;
        listeners.forEach(function (listener) { listener(info); });
      } else if (message.method === "ui/resource-teardown" && message.id !== undefined) {
        post({ jsonrpc: "2.0", id: message.id, result: {} });
        close();
      } else if (message.method === undefined && pending.has(message.id)) {
        var waiting = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) {
          var errData = message.error.data && typeof message.error.data === "object" ? message.error.data : null;
          waiting.reject(makeAppError(message.error.message || "The host refused this request.", errData && errData.errorCode, errData && errData.status));
        } else waiting.resolve(message.result);
      }
      return;
    }
    if (message.mausMiniApp !== 1) return;
    if (message.type === "data-changed") listeners.forEach(function (listener) { listener(); });
    else if (message.type === "host-selection") {
      currentHostSelection = {
        editionKey: typeof message.editionKey === "string" ? message.editionKey : null,
        repo: typeof message.repo === "string" ? message.repo : null
      };
      selectionListeners.forEach(function (listener) {
        listener({ editionKey: currentHostSelection.editionKey, repo: currentHostSelection.repo });
      });
    } else if (message.type === "host-github-view" && (message.view === "videos" || message.view === "saved")) {
      currentHostGithubView = message.view;
      githubViewListeners.forEach(function (listener) {
        listener(currentHostGithubView);
      });
    } else if (message.type === "media-result" && pending.has(message.id)) {
      var mediaAnswer = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) mediaAnswer.reject(new Error(String(message.error)));
      else if (!message.bytes || (!(message.bytes instanceof ArrayBuffer) && !ArrayBuffer.isView(message.bytes) && Object.prototype.toString.call(message.bytes) !== "[object ArrayBuffer]") || typeof message.mimeType !== "string" || typeof message.sha256 !== "string") {
        mediaAnswer.reject(new Error("Invalid media response."));
      } else {
        var blobUrl = URL.createObjectURL(new Blob([message.bytes], { type: message.mimeType }));
        createdBlobUrls.add(blobUrl);
        mediaAnswer.resolve({ blobUrl: blobUrl, mimeType: message.mimeType, sha256: message.sha256 });
      }
    } else if (message.type === "site-status" && siteTargets.length > 0 && siteTargets.indexOf(message.site) >= 0) {
      siteListeners.forEach(function (listener) {
        listener({ site: message.site, opening: message.opening, phase: message.phase });
      });
    } else if (message.type === "clipboard-result" && pending.has(message.id)) {
      var clipAnswer = pending.get(message.id);
      pending.delete(message.id);
      if (message.ok) clipAnswer.resolve(true);
      else clipAnswer.reject(makeAppError(message.error || "Clipboard write failed.", "CLIPBOARD_FAILED"));
    } else if (message.type === "action-result" && pending.has(message.id)) {
      var actionAnswer = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) actionAnswer.reject(makeAppError(message.error, message.code, message.status));
      else actionAnswer.resolve(message.result);
    } else if (message.type === "signpost-result" && pending.has(message.id)) {
      var signpostAnswer = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) signpostAnswer.reject(makeAppError(message.error, message.code, message.status));
      else signpostAnswer.resolve(message.result);
    } else if ((message.type === "query-result" || message.type === "query-batch-result" || message.type === "dashboard-result" || message.type === "site-result" || message.type === "kv-result" || message.type === "vault-result") && pending.has(message.id)) {
      var answer = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) answer.reject(new Error(String(message.error)));
      else answer.resolve(message.result);
    }
  });
  window.addEventListener("pagehide", close);
  var ready = request({ jsonrpc: "2.0", method: "ui/initialize", params: {
    appInfo: { name: "mausbot-mini-app", version: "1" }, appCapabilities: {}, protocolVersion: "${APP_PROTOCOL_VERSION}"
  }}).then(function (answer) {
    canOpenSources = !!(answer && answer.hostCapabilities && answer.hostCapabilities.openLinks);
    apply(answer && answer.hostContext);
    post({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
  });
  var visibilityListeners = new Set();
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var msg = event.data;
    if (msg && msg.jsonrpc === "2.0" && msg.method === "ui/notifications/visibility-changed" && msg.params && typeof msg.params.visible === "boolean") {
      visibilityListeners.forEach(function (fn) {
        try {
          fn({ visible: msg.params.visible });
        } catch (e) {
          if (typeof console !== "undefined" && typeof console.warn === "function") console.warn("[mausApp] Visibility listener failed:", e);
        }
      });
    }
  });
  function openSource(url) {
    return ready.then(function () { return request({ jsonrpc: "2.0", method: "ui/open-link", params: { url: url } }); }).then(function () {});
  }
  function onExternalLinkClick(event) {
    if (closed || !canOpenSources || event.defaultPrevented || !event.isTrusted || event.button !== 0 || event.altKey) return;
    var anchor = event.target && event.target.closest ? event.target.closest("a[href]") : null;
    if (!anchor || anchor.hasAttribute("download")) return;
    var rawHref = (anchor.getAttribute("href") || "").trim();
    if (!rawHref || rawHref.charAt(0) === "#") return;
    var parsed;
    try { parsed = new URL(rawHref); } catch (e) { return; }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) return;
    event.preventDefault();
    openSource(parsed.href).catch(function (e) {
      // Teardown cancellation is benign; surface unexpected host rejections when the frame is still open.
      if (closed || (e && e.code === "CLOSED")) return;
      if (typeof console !== "undefined" && typeof console.warn === "function") {
        console.warn("[mausApp] Failed to open external link:", e);
      }
    });
  }
  var lastTrustedGestureAt = -1;
  function onTrustedGesture(event) {
    if (event && event.isTrusted) lastTrustedGestureAt = Date.now();
  }
  function hasUserGesture() {
    var nav = typeof navigator !== "undefined" ? navigator : null;
    if (nav && nav.userActivation && nav.userActivation.isActive) return true;
    return lastTrustedGestureAt >= 0 && (Date.now() - lastTrustedGestureAt) <= 5000;
  }
  var dragStart = null;
  var dragged = false;
  function isInteractiveTarget(target) {
    return !!(target && typeof target.closest === "function" && target.closest("button, a[href], input, textarea, select, label, [data-action], [data-copy]"));
  }
  function isPointModeActive() {
    return !!(root && typeof root.getAttribute === "function" && root.getAttribute("data-maus-point-active") === "1")
      || !!(document && typeof document.querySelector === "function" && document.querySelector("[data-mausbot-point]"));
  }
  function onSelectGuardPointerDown(event) {
    if (closed || isPointModeActive()) { dragStart = null; dragged = false; return; }
    if (event.button !== undefined && event.button !== 0) { dragStart = null; dragged = false; return; }
    dragStart = { x: Number(event.clientX) || 0, y: Number(event.clientY) || 0 };
    dragged = false;
  }
  function onSelectGuardPointerMove(event) {
    if (!dragStart || dragged) return;
    var dx = (Number(event.clientX) || 0) - dragStart.x;
    var dy = (Number(event.clientY) || 0) - dragStart.y;
    if (dx * dx + dy * dy > 16) dragged = true;
  }
  function onSelectGuardClick(event) {
    var wasDragged = dragged;
    dragStart = null;
    dragged = false;
    if (closed || !wasDragged || isPointModeActive() || isInteractiveTarget(event.target)) return;
    var sel = typeof window.getSelection === "function" ? window.getSelection() : null;
    if (sel && !sel.isCollapsed && String(sel).trim().length > 0) {
      event.stopPropagation();
      event.preventDefault();
    }
  }
  function copyViaHost(text) {
    if (closed) return Promise.reject(makeAppError("This app was closed.", "CLOSED"));
    if (typeof text !== "string" || !text.length) return Promise.resolve(false);
    if (!hasUserGesture()) return Promise.reject(makeAppError("Clipboard write requires user interaction.", "USER_GESTURE_REQUIRED"));
    return ready.then(function () {
      return request({ mausMiniApp: 1, type: "clipboard-write", text: text });
    });
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("click", onExternalLinkClick);
    document.addEventListener("pointerdown", onTrustedGesture, true);
    document.addEventListener("pointerup", onTrustedGesture, true);
    document.addEventListener("click", onTrustedGesture, true);
    document.addEventListener("keydown", onTrustedGesture, true);
    document.addEventListener("pointerdown", onSelectGuardPointerDown, true);
    document.addEventListener("pointermove", onSelectGuardPointerMove, true);
    document.addEventListener("click", onSelectGuardClick, true);
  }
  if (window.origin === "null" || (typeof location !== "undefined" && location.protocol === "about:")) {
    try {
      var clip = typeof navigator !== "undefined" ? navigator.clipboard : null;
      var nativeWrite = clip && typeof clip.writeText === "function" ? clip.writeText.bind(clip) : null;
      var bridgedWrite = function (text) {
        var str = typeof text === "string" ? text : String(text == null ? "" : text);
        if (nativeWrite) {
          return nativeWrite(str).catch(function () {
            return copyViaHost(str).then(function () {});
          });
        }
        return copyViaHost(str).then(function () {});
      };
      if (clip && typeof clip.writeText === "function") {
        try {
          Object.defineProperty(clip, "writeText", { value: bridgedWrite, configurable: true, writable: true });
        } catch (e) {
          try {
            clip.writeText = bridgedWrite;
          } catch (e2) {
            // Non-fatal: hardened WebViews may freeze navigator.clipboard; mausApp.copyText remains available.
            if (typeof console !== "undefined" && typeof console.warn === "function") {
              console.warn("[mausApp] Failed to bridge clipboard.writeText:", e2);
            }
          }
        }
      } else if (typeof navigator !== "undefined") {
        try {
          Object.defineProperty(navigator, "clipboard", {
            value: Object.freeze({ writeText: bridgedWrite }),
            configurable: true
          });
        } catch (e) {
          // Non-fatal: navigator.clipboard can be non-configurable in locked-down sandboxes; mausApp.copyText remains available.
          if (typeof console !== "undefined" && typeof console.warn === "function") {
            console.warn("[mausApp] Failed to define navigator.clipboard bridge:", e);
          }
        }
      }
    } catch (e) {
      // SecurityError when reading navigator.clipboard in strict opaque sandboxes is expected; warn on unexpected failures.
      if (!(e && e.name === "SecurityError") && typeof console !== "undefined" && typeof console.warn === "function") {
        console.warn("[mausApp] Failed to initialize clipboard bridge:", e);
      }
    }
  }
  var base = {
    version: 2,
    sdkVersion: 2,
    rpc: rpc,
    query: function (queryId, parameters, options) {
      return ready.then(function () { return enqueueQuery(queryId, parameters, options); });
    },
    queryBatch: function (items) {
      if (!Array.isArray(items)) return Promise.reject(new TypeError("An array of queries is required."));
      return ready.then(function () {
        return request({ mausMiniApp: 1, type: "query-batch", queries: items.map(function (item) {
          return {
            queryId: item && item.queryId,
            parameters: (item && item.parameters) || {},
            options: item && item.options
          };
        }) });
      });
    },
    dashboard: Object.freeze({ read: function (selection) {
      return ready.then(function () { return request({ mausMiniApp: 1, type: "dashboard-read", selection: selection }); });
    }${roleEditor ? ', openAgentEditor: function (selection) { return ready.then(function () { return request({ mausMiniApp: 1, type: "agent-md-edit", selection: selection }); }); }' : ""} }),
    storage: Object.freeze({
      get: function (keys, namespace) {
        return ready.then(function () { return request({ mausMiniApp: 1, type: "kv-get", keys: Array.isArray(keys) ? keys : undefined, namespace: namespace || "prefs" }); });
      },
      set: function (entries, namespace) {
        return ready.then(function () { return request({ mausMiniApp: 1, type: "kv-set", entries: entries || {}, namespace: namespace || "prefs" }); });
      },
      delete: function (keys, namespace) {
        return ready.then(function () { return request({ mausMiniApp: 1, type: "kv-delete", keys: Array.isArray(keys) ? keys : [], namespace: namespace || "prefs" }); });
      }
    }),
    meta: appMeta,
    actions: Object.freeze({
      capabilities: actionCapabilities,
      responsibleBotId: actionResponsibleBotId,
      bindings: actionBindings,
      can: canInvokeAction,
      invoke: function (action, requestKey) {
        return ready.then(function () {
          return request({ mausMiniApp: 1, type: "action-invoke", action: action, requestKey: requestKey });
        });
      }
    }),
    onDataChanged: function (listener) {
      if (typeof listener !== "function") throw new TypeError("A listener is required.");
      listeners.add(listener);
      return function () { listeners.delete(listener); };
    },
    onVisibilityChanged: function (listener) {
      if (typeof listener !== "function") throw new TypeError("A listener is required.");
      visibilityListeners.add(listener);
      return function () { visibilityListeners.delete(listener); };
    },
    copyText: function (text) {
      return copyViaHost(text).catch(function () { return false; });
    },
    get openSource() { return canOpenSources ? openSource : undefined; }
  };
  if (${vault ? "true" : "false"}) {
    base.vault = Object.freeze({
      read: function () {
        return ready.then(function () { return request({ mausMiniApp: 1, type: "vault-read" }); });
      },
      write: function (doc) {
        return ready.then(function () { return request({ mausMiniApp: 1, type: "vault-write", doc: doc || {} }); });
      },
      delete: function (filePath) {
        return ready.then(function () { return request({ mausMiniApp: 1, type: "vault-delete", filePath: filePath }); });
      }
    });
  }
  if (${signpost ? "true" : "false"}) {
    base.signpost = Object.freeze({
      snapshot: function () {
        return ready.then(function () { return request({ mausMiniApp: 1, type: "signpost-snapshot" }); });
      },
      run: function (payload) {
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          return Promise.reject(makeAppError("Signpost request payload must be an object.", "signpost_invalid_request", 400));
        }
        return ready.then(function () { return request({ mausMiniApp: 1, type: "signpost-run", payload: payload }); });
      }
    });
  }
  if (${githubActivity ? "true" : "false"}) {
    base.setSelection = function (selection) {
      return ready.then(function () {
        post({
          mausMiniApp: 1,
          type: "selection",
          editionKey: selection && typeof selection.editionKey === "string" ? selection.editionKey : null,
          repo: selection && typeof selection.repo === "string" ? selection.repo : null
        });
      });
    };
    base.onSelectionChanged = function (listener) {
      if (typeof listener !== "function") throw new TypeError("A listener is required.");
      selectionListeners.add(listener);
      if (currentHostSelection) {
        Promise.resolve().then(function () {
          if (!closed && selectionListeners.has(listener) && currentHostSelection) {
            listener({ editionKey: currentHostSelection.editionKey, repo: currentHostSelection.repo });
          }
        });
      }
      return function () { selectionListeners.delete(listener); };
    };
    base.onGithubViewChanged = function (listener) {
      if (typeof listener !== "function") throw new TypeError("A listener is required.");
      githubViewListeners.add(listener);
      if (currentHostGithubView) {
        Promise.resolve().then(function () {
          if (!closed && githubViewListeners.has(listener) && currentHostGithubView) {
            listener(currentHostGithubView);
          }
        });
      }
      return function () { githubViewListeners.delete(listener); };
    };
    base.readMedia = function (input) {
      if (!input || typeof input !== "object" || typeof input.url !== "string" || typeof input.sha256 !== "string") {
        return Promise.reject(new TypeError("Media url and sha256 are required."));
      }
      return ready.then(function () {
        return request({ mausMiniApp: 1, type: "media-read", url: input.url, sha256: input.sha256 });
      });
    };
  }
  if (${managedRelease ? "true" : "false"}) {
    base.markReady = function () {
      if (markedReady) return ready;
      markedReady = true;
      return ready.then(function () {
        if (!closed) post({ mausMiniApp: 1, type: "runtime-ready" });
      });
    };
  }
  if (siteTargets.length > 0) {
    base.site = Object.freeze({
      show: function (target, viewport, options) {
        if (siteTargets.indexOf(target) < 0) return Promise.reject(new Error("This site is unavailable."));
        var message = { mausMiniApp: 1, type: "site-show", site: target, viewport: viewport };
        if (target !== "mojo-poetry") {
          message.opening = options && options.opening;
          if (options && options.retry === true) message.retry = true;
        }
        return ready.then(function () { return request(message); });
      },
      onStatusChanged: function (listener) {
        if (typeof listener !== "function") throw new TypeError("A listener is required.");
        siteListeners.add(listener);
        return function () { siteListeners.delete(listener); };
      }
    });
  }

  var navBackHandler = null;
  var customCanGoBack = false;
  var currentLocationKey = function () {
    return (window.location ? (String(window.location.pathname || "") + String(window.location.search || "") + String(window.location.hash || "")) : "");
  };
  var navStack = [currentLocationKey()];
  var steppingBack = false;
  var lastReportedCanGoBack = false;
  function reportNavState() {
    var next = Boolean((navBackHandler && customCanGoBack) || navStack.length > 1);
    if (next === lastReportedCanGoBack || closed) return;
    lastReportedCanGoBack = next;
    post({ mausMiniApp: 1, type: "nav-state", canGoBack: next });
  }
  function pushNavEntry(entry) {
    if (navStack[navStack.length - 1] === entry) return;
    navStack.push(entry);
    if (navStack.length > 30) navStack.shift();
    reportNavState();
  }
  function handleBrowserBackEvent() {
    var key = currentLocationKey();
    if (steppingBack) {
      steppingBack = false;
      if (navStack.length > 1 && navStack[navStack.length - 1] !== key) {
        navStack.pop();
      }
      reportNavState();
      return;
    }
    if (navStack.length > 1 && navStack[navStack.length - 2] === key) {
      navStack.pop();
      reportNavState();
      return;
    }
    if (navStack[navStack.length - 1] !== key) {
      pushNavEntry(key);
    }
  }
  if (typeof window.addEventListener === "function") {
    var origPushState = window.history && typeof window.history.pushState === "function" ? window.history.pushState.bind(window.history) : null;
    if (origPushState) {
      window.history.pushState = function (state, title, url) {
        var res = origPushState(state, title, url);
        pushNavEntry(typeof url === "string" && url ? url : currentLocationKey() + "#" + navStack.length);
        return res;
      };
    }
    window.addEventListener("popstate", handleBrowserBackEvent);
    window.addEventListener("hashchange", handleBrowserBackEvent);
    window.addEventListener("message", function (event) {
      if (event.source !== window.parent) return;
      var msg = event.data;
      if (!msg || msg.mausMiniApp !== 1 || msg.type !== "nav-back") return;
      if (navBackHandler && customCanGoBack) {
        try {
          navBackHandler();
        } catch (e) {
          // Surface errors from app-supplied back handlers without falling through to browser history.back().
          if (typeof console !== "undefined" && typeof console.warn === "function") {
            console.warn("[mausApp] Back navigation handler failed:", e);
          }
        }
        return;
      }
      if (navStack.length > 1 && window.history && typeof window.history.back === "function") {
        steppingBack = true;
        window.history.back();
      }
    });
  }
  base.navigation = Object.freeze({
    onBack: function (handler) {
      if (typeof handler !== "function") throw new TypeError("A back handler function is required.");
      navBackHandler = handler;
      reportNavState();
      return function () {
        if (navBackHandler === handler) {
          navBackHandler = null;
          reportNavState();
        }
      };
    },
    setCanGoBack: function (canGoBack) {
      customCanGoBack = Boolean(canGoBack);
      reportNavState();
    }
  });

  ${hongguo ? HONGGUO_FRAME_SDK_SOURCE : ""}
  ${MAUS_UI_SDK_HELPERS_SOURCE}
  var api = Object.freeze(base);
  Object.defineProperty(window, "mausApp", { value: api, enumerable: true });
})();`;
}

export function isCustomLocalMiniApp(app: Pick<MiniAppDocument["app"], "dashboardIdentity" | "nativeIdentity" | "shippedTemplateKind">): boolean {
  return !app.dashboardIdentity && !app.nativeIdentity && !app.shippedTemplateKind;
}

export function miniAppFrameDocument(document: MiniAppDocument, desktopOpenerAvailable: boolean, scope: { site?: MiniAppSite; sites?: readonly MiniAppSite[]; hongguo?: boolean; roleEditor?: boolean } = {}): AppDocument {
  const managedRelease = document.app.status === "active" && Boolean((document.app as { release?: unknown }).release);
  const customLocal = isCustomLocalMiniApp(document.app);
  const capabilities = customLocal
    ? [...new Set([...DEFAULT_CUSTOM_ACTION_CAPABILITIES, ...(document.app.capabilities ?? [])])]
    : [...(document.app.capabilities ?? [])];
  const responsibleBotId = document.app.responsibleBotId
    ?? document.app.publisherBotIds?.find((id): id is string => typeof id === "string" && id.length > 0)
    ?? null;
  const actionsMeta: MiniAppSdkActionsMeta = {
    capabilities,
    responsibleBotId,
    bindings: document.bindings.map((binding) => ({
      id: binding.id,
      datasetId: binding.datasetId,
      schema: binding.source.schema,
      table: binding.source.table,
    })),
  };
  const vaultEnabled = document.app.status === "active" && document.app.slug === "knowledge-base";
  const signpostEnabled = isEligibleSignpostMiniApp(document.app);
  const allowedSites = normalizeManagedMiniAppSites(scope);
  const sdk = buildMiniAppSdkSource(isEligibleGithubActivityDocument(document), managedRelease, allowedSites, scope.hongguo === true, scope.roleEditor === true, actionsMeta, vaultEnabled, signpostEnabled);
  const bridgeScripts = miniAppExtensionRegistry.documentScripts({ document })
    .map((script) => `<script>${script}</script>`)
    .join("");
  const uiStyle = hasMausUiOptIn(document.html) ? `<style>${MAUS_MINI_APP_UI_CSS}</style>` : "";
  const html = `<style>${APP_THEME_STYLE}</style>${uiStyle}<script>${sdk}</script>${bridgeScripts}${stripDocumentPreamble(document.html)}`;
  return {
    v: 1,
    messageId: document.app.id,
    rev: document.app.templateVersion,
    srcdoc: buildSrcdoc({ html, csp: MINI_APP_CSP }),
    csp: MINI_APP_CSP,
    network: { connect: [], resources: [] },
    can: { serverTools: false, serverResources: false, message: false,
      openLinks: desktopOpenerAvailable && document.app.status === "active"
        && (document.app.shippedTemplateKind === "x_ai_digest"
          || document.app.shippedTemplateKind === "github_activity"
          || (document.app.dashboardIdentity === "agent-team" && document.app.dashboard?.kind === "agent-team" && document.app.dashboard.renderer === "html")
          || isCustomLocalMiniApp(document.app)),
      modelContext: false },
  };
}
