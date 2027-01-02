import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_LOCALES_DIR = join(SCRIPT_DIR, "..", "src", "locales");

export const VIRTUAL_LOCALE_CORE_PREFIX = "virtual:locale-core/";
export const VIRTUAL_LOCALE_REST_PREFIX = "virtual:locale-rest/";
export const RESOLVED_LOCALE_CORE_PREFIX = `\0${VIRTUAL_LOCALE_CORE_PREFIX}`;
export const RESOLVED_LOCALE_REST_PREFIX = `\0${VIRTUAL_LOCALE_REST_PREFIX}`;

const SAFE_LOCALE_CODE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/;

/** Key prefixes required on initial render across PairPage, PageBoundary, HomeScreen, Rail, Mobile Home, Sidebar,
 * ChatView, Composer, and PwaBottomNav so cold boot paints in the user's language without pulling full catalogs. */
export const CORE_LOCALE_PREFIXES = [
  "common.",
  "page.",
  "pair.",
  "pwa.",
  "pwaBanner.",
  "rail.",
  "place.",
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
  "signIn.",
  "app.",
  "simpleModePrompt.",
];

/** Sub-prefixes under a core prefix that belong to server/background notices rather than cold-boot shell copy. */
export const CORE_EXCLUDED_PREFIXES = [
  "chat.notice.",
];

/** Individual keys from larger non-core namespaces referenced directly on first-screen boot surfaces. */
export const CORE_LOCALE_EXACT_KEYS = new Set([
  "serverError.auth.teamLeft",
  "serverError.chat.ownerOrAdmin",
  "serverError.pair.emailCode",
  "serverError.pair.oldCode",
  "serverError.pair.scriptKey",
  "settings.section.cloudAccount",
  "settings.followUp.steer",
  "settings.followUp.queue",
  "settings.profile.title",
  "engines.local",
  "engines.defaultName.claudeApi",
  "engines.defaultName.chatgpt",
  "engines.defaultName.openaiCompat",
  "engines.trialCreditPaused",
  "engines.trialCreditTooLow",
  "onboarding.spot.gotIt",
  "onboarding.meet.connectAi",
  "onboarding.shell.noBots",
  "cloudSetup.myCloud",
  "cloudAccount.manageInBrowser",
  "cloudAccount.actionFailed",
  "cloudBuy.signIn.email",
  "cloudBuy.signIn.send",
  "phone.signIn.newestCode",
  "accounts.needsSignIn",
  "accounts.add",
  "accounts.claude.codePlaceholder",
  "devices.reach.short.asleep",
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

export function isCoreLocaleKey(key) {
  if (CORE_LOCALE_EXACT_KEYS.has(key)) return true;
  if (!CORE_LOCALE_PREFIXES.some((prefix) => key.startsWith(prefix))) return false;
  return !CORE_EXCLUDED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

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

export function localeCorePlugin(options = {}) {
  const localesDir = options.localesDir ?? DEFAULT_LOCALES_DIR;
  return {
    name: "locale-core",
    enforce: "pre",
    resolveId(id) {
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
      if (id.startsWith(RESOLVED_LOCALE_CORE_PREFIX)) {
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
      const subset = mode === "core" ? extractCoreLocalePack(source) : extractRestLocalePack(source);
      return `export default ${JSON.stringify(subset)};`;
    },
  };
}
