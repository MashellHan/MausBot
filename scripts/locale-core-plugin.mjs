import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_LOCALES_DIR = join(SCRIPT_DIR, "..", "src", "locales");

export const VIRTUAL_LOCALE_BOOT_PREFIX = "virtual:locale-boot/";
export const VIRTUAL_LOCALE_CORE_PREFIX = "virtual:locale-core/";
export const VIRTUAL_LOCALE_REST_PREFIX = "virtual:locale-rest/";
export const RESOLVED_LOCALE_BOOT_PREFIX = `\0${VIRTUAL_LOCALE_BOOT_PREFIX}`;
export const RESOLVED_LOCALE_CORE_PREFIX = `\0${VIRTUAL_LOCALE_CORE_PREFIX}`;
export const RESOLVED_LOCALE_REST_PREFIX = `\0${VIRTUAL_LOCALE_REST_PREFIX}`;
export const LOCALE_BOOT_META_NAME = "omb-locale-boot";

const SAFE_LOCALE_CODE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/;

/** Minimal key prefixes required on cold boot before the main App chunk loads (PairPage, BrowserSignInPage,
 * PageBoundary, PageFrameBar, HomeScreen, CloudSetupSteps, Rail, and connection/error notices). */
export const BOOT_LOCALE_PREFIXES = [
  "common.",
  "page.",
  "pair.",
  "pwa.",
  "pwaBanner.",
  "rail.",
  "homeScreen.",
  "homeLine.",
  "cloudHome.",
  "cloudWork.",
  "cloudPower.",
  "connect.",
  "connectionDetail.",
  "liveConnection.",
  "error.",
  "screenLoad.",
  "signIn.",
];

/** Exact keys from larger namespaces referenced directly on cold-boot entry surfaces. */
export const BOOT_LOCALE_EXACT_KEYS = new Set([
  "accounts.claude.codePlaceholder",
  "cloudAccount.actionFailed",
  "cloudAccount.manageInBrowser",
  "cloudBuy.signIn.email",
  "cloudBuy.signIn.send",
  "cloudSetup.myCloud",
  "devices.reach.short.asleep",
  "engines.local",
  "phone.signIn.newestCode",
  "place.local",
  "serverError.auth.browserNotSignedIn",
  "serverError.auth.crossOrigin",
  "serverError.auth.loopbackPair",
  "serverError.auth.proxyPair",
  "serverError.auth.teamLeft",
  "serverError.pair.emailCode",
  "serverError.pair.oldCode",
  "serverError.pair.scriptKey",
  "settings.section.cloudAccount",
  "sidebar.menu.connectPhone.cloud",
  "sidebar.menu.connectPhone.cloudAlwaysOn",
  "sidebar.menu.connectPhone.cloudNotReady",
  "sidebar.menu.connectPhone.computer",
  "sidebar.menu.connectPhone.server",
  "sidebar.menu.connectPhone.team",
]);

/** Key prefixes required on initial render across PairPage, PageBoundary, HomeScreen, Rail, Mobile Home, Sidebar,
 * ChatView, Composer, and PwaBottomNav so cold boot and App shell paint in the user's language without full catalogs. */
export const CORE_LOCALE_PREFIXES = [
  ...BOOT_LOCALE_PREFIXES,
  "place.",
  "sidebar.",
  "folder.",
  "pause.",
  "attention.",
  "thread.",
  "task.",
  "composer.",
  "attach.",
  "chat.",
  "contextWarning.",
  "contextMenu.",
  "notifications.",
  "approvalMode.",
  "question.",
  "sideQuestion.",
  "code.",
  "markdown.",
  "links.",
  "file.",
  "media.",
  "table.",
  "html.",
  "time.",
  "toolStep.",
  "toolDetail.",
  "subagents.",
  "rename.",
  "star.",
  "notice.",
  "presence.",
  "avatar.",
  "viewHistory.",
  "palette.",
  "commandPalette.",
  "needsYou.",
  "placeLook.",
  "announcements.",
  "conversationShare.",
  "app.",
  "simpleModePrompt.",
];

/** Sub-prefixes under a core prefix that belong to server/background notices rather than cold-boot shell copy. */
export const CORE_EXCLUDED_PREFIXES = [
  "chat.notice.",
];

/** Individual keys from larger non-core namespaces referenced directly on first-screen boot or App shell surfaces. */
export const CORE_LOCALE_EXACT_KEYS = new Set([
  ...BOOT_LOCALE_EXACT_KEYS,
  "serverError.chat.ownerOrAdmin",
  "settings.followUp.steer",
  "settings.followUp.queue",
  "settings.profile.title",
  "engines.defaultName.claudeApi",
  "engines.defaultName.chatgpt",
  "engines.defaultName.openaiCompat",
  "engines.trialCreditPaused",
  "engines.trialCreditTooLow",
  "onboarding.spot.gotIt",
  "onboarding.meet.connectAi",
  "onboarding.shell.noBots",
  "accounts.needsSignIn",
  "accounts.add",
  "devices.reach.short.offline",
  "devices.reach.short.online",
  "cloudAdd.close",
  "activity.panel.title",
  "apps.connected",
  "changes.title",
  "brief.row.finished",
  "teamSettings.menu",
  "botPanel.tab.computer",
  "commandAllowlist.title",
  "call.live.badge",
  "team.coordination.title",
  "team.manageBotsIn",
  "team.addBotsTo",
  "team.manageBots",
  "routines.editor.roomMessageAttachments",
  "routines.executionDetails",
  "routines.results.back",
  "routines.logs",
  "computer.mac.permission.driverDetail",
  "systemPermissions.settings.manage",
  "chat.notice.cutOffByRestart",
  "approval.held.undelivered",
  "team.defaultGroup.teamHub",
  "room.fallbackBot",
  "room.viaApi",
]);

export function isBootLocaleKey(key) {
  if (BOOT_LOCALE_EXACT_KEYS.has(key)) return true;
  return BOOT_LOCALE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function isCoreLocaleKey(key) {
  if (isBootLocaleKey(key) || CORE_LOCALE_EXACT_KEYS.has(key)) return true;
  if (!CORE_LOCALE_PREFIXES.some((prefix) => key.startsWith(prefix))) return false;
  return !CORE_EXCLUDED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function extractBootLocalePack(pack) {
  const boot = {};
  for (const [key, value] of Object.entries(pack)) {
    if (isBootLocaleKey(key)) boot[key] = value;
  }
  return boot;
}

/** Extracts the App-shell core delta (`core - boot`) so boot keys are never transmitted twice over the wire. */
export function extractCoreDeltaLocalePack(pack) {
  const core = {};
  for (const [key, value] of Object.entries(pack)) {
    if (isCoreLocaleKey(key) && !isBootLocaleKey(key)) core[key] = value;
  }
  return core;
}

/** Extracts the full core pack (`boot ∪ coreDelta`). */
export function extractCoreLocalePack(pack) {
  const core = {};
  for (const [key, value] of Object.entries(pack)) {
    if (isCoreLocaleKey(key)) core[key] = value;
  }
  return core;
}

export function extractRestLocalePack(pack) {
  const rest = {};
  for (const [key, value] of Object.entries(pack)) {
    if (!isCoreLocaleKey(key)) rest[key] = value;
  }
  return rest;
}

function parseLocalePackCode(raw) {
  if (!SAFE_LOCALE_CODE.test(raw)) return null;
  return raw;
}

function listLocaleCodes(localesDir) {
  if (!existsSync(localesDir)) return [];
  return readdirSync(localesDir)
    .filter((name) => name.endsWith(".json") && name !== "source-hashes.json")
    .map((name) => basename(name, ".json"))
    .filter((code) => SAFE_LOCALE_CODE.test(code))
    .sort();
}

export function buildBootLocaleAssets(localesDir = DEFAULT_LOCALES_DIR) {
  const assets = [];
  const manifest = {};
  for (const code of listLocaleCodes(localesDir)) {
    const jsonPath = join(localesDir, `${code}.json`);
    const source = JSON.parse(readFileSync(jsonPath, "utf8"));
    const body = JSON.stringify(extractBootLocalePack(source));
    const hash = createHash("sha256").update(body).digest("hex").slice(0, 8);
    const fileName = `assets/locale-boot-${code}-${hash}.json`;
    assets.push({ code, fileName, source: body, jsonPath });
    manifest[code] = `/${fileName}`;
  }
  return { assets, manifest };
}

function escapeHtmlAttr(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function injectBootLocaleMeta(html, manifest) {
  if (!manifest || Object.keys(manifest).length === 0) return html;
  const metaTag = `<meta name="${LOCALE_BOOT_META_NAME}" content='${escapeHtmlAttr(JSON.stringify(manifest))}' />`;
  const bootScriptRe = /<script\b[^>]*\bsrc=["']\/boot-theme\.js["'][^>]*><\/script>/i;
  if (bootScriptRe.test(html)) {
    return html.replace(bootScriptRe, (match) => `${metaTag}\n    ${match}`);
  }
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `    ${metaTag}\n  </head>`);
  }
  return `${metaTag}\n${html}`;
}

export function localeCorePlugin(options = {}) {
  const localesDir = options.localesDir ?? DEFAULT_LOCALES_DIR;
  let bootAssetsCache = null;

  const ensureBootAssets = () => {
    if (!bootAssetsCache) bootAssetsCache = buildBootLocaleAssets(localesDir);
    return bootAssetsCache;
  };

  return {
    name: "locale-core",
    enforce: "pre",
    buildStart() {
      bootAssetsCache = null;
    },
    resolveId(id) {
      if (id.startsWith(VIRTUAL_LOCALE_BOOT_PREFIX)) {
        const code = parseLocalePackCode(id.slice(VIRTUAL_LOCALE_BOOT_PREFIX.length));
        if (!code || !existsSync(join(localesDir, `${code}.json`))) return null;
        return `${RESOLVED_LOCALE_BOOT_PREFIX}${code}`;
      }
      if (id.startsWith(VIRTUAL_LOCALE_CORE_PREFIX)) {
        const code = parseLocalePackCode(id.slice(VIRTUAL_LOCALE_CORE_PREFIX.length));
        if (!code || !existsSync(join(localesDir, `${code}.json`))) return null;
        return `${RESOLVED_LOCALE_CORE_PREFIX}${code}`;
      }
      if (id.startsWith(VIRTUAL_LOCALE_REST_PREFIX)) {
        const code = parseLocalePackCode(id.slice(VIRTUAL_LOCALE_REST_PREFIX.length));
        if (!code || !existsSync(join(localesDir, `${code}.json`))) return null;
        return `${RESOLVED_LOCALE_REST_PREFIX}${code}`;
      }
      return null;
    },
    load(id) {
      let mode = null;
      let code = null;
      if (id.startsWith(RESOLVED_LOCALE_BOOT_PREFIX)) {
        mode = "boot";
        code = parseLocalePackCode(id.slice(RESOLVED_LOCALE_BOOT_PREFIX.length));
      } else if (id.startsWith(RESOLVED_LOCALE_CORE_PREFIX)) {
        mode = "core";
        code = parseLocalePackCode(id.slice(RESOLVED_LOCALE_CORE_PREFIX.length));
      } else if (id.startsWith(RESOLVED_LOCALE_REST_PREFIX)) {
        mode = "rest";
        code = parseLocalePackCode(id.slice(RESOLVED_LOCALE_REST_PREFIX.length));
      }
      if (!mode || !code) return null;
      const jsonPath = join(localesDir, `${code}.json`);
      if (!existsSync(jsonPath)) return null;
      if (typeof this?.addWatchFile === "function") this.addWatchFile(jsonPath);
      const source = JSON.parse(readFileSync(jsonPath, "utf8"));
      const subset =
        mode === "boot"
          ? extractBootLocalePack(source)
          : mode === "core"
            ? extractCoreDeltaLocalePack(source)
            : extractRestLocalePack(source);
      return `export default ${JSON.stringify(subset)};`;
    },
    generateBundle() {
      const { assets } = ensureBootAssets();
      for (const asset of assets) {
        if (typeof this?.emitFile === "function") {
          this.emitFile({
            type: "asset",
            fileName: asset.fileName,
            source: asset.source,
          });
        }
      }
    },
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        // Only inject the static hashed asset manifest during production builds where generateBundle emits them.
        if (!ctx?.bundle) return html;
        const { manifest } = ensureBootAssets();
        return injectBootLocaleMeta(html, manifest);
      },
    },
  };
}
