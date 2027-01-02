// The window's own preferences, as the server's app_settings tool reaches them: a `window-pref` frame is applied with
// the preference's setter, and every setter reports the current values back so a bot can read them. Some live behind the
// desktop app's bridge; where that bridge is absent they read as undefined, which the server takes as "not here".
import {
  CHAT_WIDTH_IDS,
  COMPOSER_BUTTONS,
  FONT_IDS,
  PLACE_SWATCHES,
  SEND_KEYS,
  SKIN_IDS,
  TALK_KEYS,
  USAGE_INDICATORS,
} from "../../shared/app-settings-ids";
import type { WindowPrefFrame, WindowPrefId, WindowPrefValue } from "../../shared/app-settings";
import { analyticsEnabled, setAnalyticsEnabled } from "./analytics";
import { applyChatWidth, readChatWidth } from "./chat-width";
import { readComposerOrder, readUsageIndicator, setComposerOrder, setUsageIndicator } from "./composer-layout";
import { companionBridge, pageIsThisComputer } from "./companion-bridge";
import type { CompanionRoute } from "./companion-types";
import { applyFont, readFont } from "./fonts";
import { readFollowUpDefault, setFollowUpDefault, subscribeFollowUpDefault } from "./follow-up";
import { readAdvancedMode, readInterfaceMode, setInterfaceMode } from "./interface-mode";
import { finishedNotificationsEnabled, notificationFeedEnabled, notificationSoundsEnabled, setFinishedNotifications, setNotificationFeed, setNotificationSounds } from "./notification-preferences";
import { requestNotificationPermission } from "./notify";
import { choosePlaceColor } from "./place-look";
import { setShowRunCard, showRunCard } from "./run-card-preferences";
import { readSendKey, setSendKey } from "./send-key";
import { loadPinnedCircles, loadUniversalPins, readSidebarToolsLayout, setPinnedCircles, setSidebarToolsLayout, setUniversalPins, subscribePinnedCircles, subscribeSidebarToolsLayout, subscribeUniversalPins } from "./sidebar-preferences";
import { applySkinChoice, readSkinChoice } from "./skins";
import { readShowThreadsChoice, setShowThreads, threadsChosenOn } from "./thread-preferences";
import { readColorUserBubbles, setColorUserBubbles } from "./user-bubble-preference";
import { latestWebPanels, setWebPanels } from "./web-panel-preferences";
import { newWebPanelId, validateWebPanel, type WebPanel } from "./web-panels";
import { onWindowPrefChanged } from "./window-pref-changes";
import { isRemotePwaMode, isStaticPwaHost } from "./pwa-config";

type Pref<I extends WindowPrefId> = { read(): unknown; write(value: WindowPrefValue<I>): unknown };
const ogb = () => (typeof window === "undefined" ? undefined : window.ogb);
const companion = () => (pageIsThisComputer() ? companionBridge() : null);
const route = (name: CompanionRoute): { read(): unknown; write(on: boolean): unknown } => ({
  read: async () => (await companion()?.state())?.routes?.[name]?.on,
  write: (on) => {
    const bridge = companion();
    if (!bridge) return;
    if (name === "tailscale") return bridge.setTailscale ? bridge.setTailscale(on) : on ? bridge.refreshTailscale() : bridge.state();
    return bridge.setRoute ? bridge.setRoute(name, on) : on ? bridge.start([name]) : bridge.state();
  },
});

// Called, never referenced at load: many tests mock these modules with only the exports they use.
const PREFS: { [I in WindowPrefId]: Pref<I> } = {
  "appearance.skin": { read: () => readSkinChoice(), write: (choice) => applySkinChoice(choice) },
  "appearance.mode": { read: () => readInterfaceMode(), write: (mode) => setInterfaceMode(mode) },
  "appearance.advanced": {
    read: () => readInterfaceMode() === "advanced",
    write: (on) => {
      if (on) setInterfaceMode("advanced");
      else if (readInterfaceMode() === "advanced") setInterfaceMode("raw");
    },
  },
  "appearance.font": { read: () => readFont(), write: (font) => applyFont(font) },
  "appearance.chatWidth": { read: () => readChatWidth(), write: (width) => applyChatWidth(width) },
  "general.sendKey": { read: () => readSendKey(), write: (key) => setSendKey(key) },
  "general.notificationSounds": { read: () => notificationSoundsEnabled(), write: (on) => setNotificationSounds(on) },
  "appearance.userBubbles": { read: () => readColorUserBubbles(), write: (on) => setColorUserBubbles(on) },
  "appearance.runCard": { read: () => showRunCard(), write: (on) => setShowRunCard(on) },
  "appearance.showThreads": { read: () => (readAdvancedMode() ? readShowThreadsChoice() : threadsChosenOn()), write: (on) => setShowThreads(on) },
  "appearance.toolsLayout": { read: () => readSidebarToolsLayout(), write: (layout) => setSidebarToolsLayout(layout) },
  "appearance.pinnedCircles": { read: () => loadPinnedCircles(), write: (on) => setPinnedCircles(on) },
  "appearance.usageIndicator": { read: () => readUsageIndicator(), write: (choice) => setUsageIndicator(choice) },
  "appearance.composerOrder": { read: () => readComposerOrder(), write: (order) => setComposerOrder(order) },
  "appearance.universalPins": { read: () => loadUniversalPins(), write: (on) => setUniversalPins(on) },
  "appearance.pinnedPages": {
    read: () => latestWebPanels().flatMap((panel) => (panel.url === undefined ? [] : [{ name: panel.name, url: panel.url }])),
    write: (pages) => {
      // Chat pages pinned from a conversation stay; only the web pages are replaced.
      const next: WebPanel[] = latestWebPanels().filter((panel) => panel.url === undefined);
      for (const page of pages) {
        const check = validateWebPanel(page, window.location.origin);
        if (!check.ok) return;
        next.push({ id: newWebPanelId(next), name: check.name, url: check.url });
      }
      setWebPanels(next);
    },
  },
  "appearance.showComputers": {
    read: async () => { const state = await ogb()?.rail?.state?.(); return state?.available ? !state.hidden : undefined; },
    write: (on) => ogb()?.rail?.setHidden?.(!on),
  },
  "appearance.windowFrame": { read: async () => (await ogb()?.windowFrame?.state())?.on, write: (on) => ogb()?.windowFrame?.set(on) },
  "appearance.sidebarColor": {
    read: async () => {
      const workspaces = ogb()?.remoteClient?.active ? undefined : ogb()?.workspaces;
      const look = await workspaces?.look?.();
      return look?.change ? look.swatch ?? "none" : undefined;
    },
    write: (swatch) => choosePlaceColor(swatch === "none" ? null : swatch),
  },
  "general.followUp": { read: () => readFollowUpDefault(), write: (choice) => setFollowUpDefault(choice) },
  "general.finishedNotifications": {
    read: () => finishedNotificationsEnabled(),
    // As the row does: turning it on asks the system for permission first.
    write: async (on) => { if (!on) return setFinishedNotifications(false); if ((await requestNotificationPermission()) === "granted") setFinishedNotifications(true); },
  },
  "general.notificationFeed": { read: () => notificationFeedEnabled(), write: (on) => setNotificationFeed(on) },
  "general.analytics": { read: () => analyticsEnabled(), write: (on) => setAnalyticsEnabled(on) },
  "general.openAtLogin": { read: async () => { const state = await ogb()?.openAtLogin?.state(); return state?.available ? state.on : undefined; }, write: (on) => ogb()?.openAtLogin?.set(on) },
  "general.talkShortcut": {
    read: async () => { const state = await ogb()?.talkShortcut?.state(); return state?.available ? { enabled: state.enabled, key: state.key } : undefined; },
    write: (change) => ogb()?.talkShortcut?.set(change),
  },
  "account.productEmails": {
    read: async () => { const state = await ogb()?.updatesConsent?.state(); return state?.available ? state.status === "opted_in" : undefined; },
    write: (on) => ogb()?.updatesConsent?.choose({ status: on ? "opted_in" : "withdrawn" }),
  },
  "remote.wifi": route("wifi"),
  "remote.relay": route("relay"),
  "remote.tailscale": route("tailscale"),
  "remote.keepAwake": { read: async () => (await companion()?.state())?.keepAwake, write: (on) => companion()?.keepAwake(on) },
};

const isStringIn = <T extends string>(allowed: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (allowed as readonly string[]).includes(value);

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";

const SKIN_CHOICES = [...SKIN_IDS, "system"] as const;
const INTERFACE_MODES = ["raw", "simple", "advanced"] as const;
const TOOLS_LAYOUTS = ["rows", "toolbar"] as const;
const SIDEBAR_COLORS = [...PLACE_SWATCHES, "none"] as const;
const FOLLOW_UP_MODES = ["steer", "queue"] as const;
const HTTP_URL_RE = /^https?:\/\/\S+$/;

function parsePinnedPages(value: unknown): Array<{ name: string; url: string }> | undefined {
  if (!Array.isArray(value) || value.length > 6) return undefined;
  const out: Array<{ name: string; url: string }> = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const keys = Object.keys(item);
    if (keys.length !== 2 || !Object.hasOwn(item, "name") || !Object.hasOwn(item, "url")) return undefined;
    const rawName = (item as { name?: unknown }).name;
    const rawUrl = (item as { url?: unknown }).url;
    if (typeof rawName !== "string" || typeof rawUrl !== "string") return undefined;
    const name = rawName.trim();
    const url = rawUrl.trim();
    if (name.length < 1 || name.length > 40 || url.length > 2048 || !HTTP_URL_RE.test(url)) return undefined;
    out.push({ name, url });
  }
  return out;
}

function parseComposerOrder(value: unknown): WindowPrefValue<"appearance.composerOrder"> | undefined {
  if (!Array.isArray(value) || value.length > COMPOSER_BUTTONS.length) return undefined;
  const seen = new Set<string>();
  const out: Array<(typeof COMPOSER_BUTTONS)[number]> = [];
  for (const item of value) {
    if (!isStringIn(COMPOSER_BUTTONS, item) || seen.has(item)) return undefined;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function parseTalkShortcut(value: unknown): WindowPrefValue<"general.talkShortcut"> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.hasOwn(value, "enabled") || !Object.hasOwn(value, "key")) return undefined;
  const { enabled, key } = value as { enabled?: unknown; key?: unknown };
  if (typeof enabled !== "boolean" || !isStringIn(TALK_KEYS, key)) return undefined;
  return { enabled, key };
}

function parseWindowPrefValue<I extends WindowPrefId>(id: I, value: unknown): { ok: true; data: WindowPrefValue<I> } | { ok: false } {
  const accept = (data: unknown) => ({ ok: true as const, data: data as WindowPrefValue<I> });
  switch (id) {
    case "appearance.skin": return isStringIn(SKIN_CHOICES, value) ? accept(value) : { ok: false };
    case "appearance.mode": return isStringIn(INTERFACE_MODES, value) ? accept(value) : { ok: false };
    case "appearance.font": return isStringIn(FONT_IDS, value) ? accept(value) : { ok: false };
    case "appearance.chatWidth": return isStringIn(CHAT_WIDTH_IDS, value) ? accept(value) : { ok: false };
    case "general.sendKey": return isStringIn(SEND_KEYS, value) ? accept(value) : { ok: false };
    case "appearance.toolsLayout": return isStringIn(TOOLS_LAYOUTS, value) ? accept(value) : { ok: false };
    case "appearance.usageIndicator": return isStringIn(USAGE_INDICATORS, value) ? accept(value) : { ok: false };
    case "appearance.sidebarColor": return isStringIn(SIDEBAR_COLORS, value) ? accept(value) : { ok: false };
    case "general.followUp": return isStringIn(FOLLOW_UP_MODES, value) ? accept(value) : { ok: false };
    case "appearance.pinnedPages": {
      const parsed = parsePinnedPages(value);
      return parsed ? accept(parsed) : { ok: false };
    }
    case "appearance.composerOrder": {
      const parsed = parseComposerOrder(value);
      return parsed ? accept(parsed) : { ok: false };
    }
    case "general.talkShortcut": {
      const parsed = parseTalkShortcut(value);
      return parsed ? accept(parsed) : { ok: false };
    }
    case "appearance.advanced":
    case "general.notificationSounds":
    case "appearance.userBubbles":
    case "appearance.runCard":
    case "appearance.showThreads":
    case "appearance.pinnedCircles":
    case "appearance.universalPins":
    case "appearance.showComputers":
    case "appearance.windowFrame":
    case "general.finishedNotifications":
    case "general.notificationFeed":
    case "general.analytics":
    case "general.openAtLogin":
    case "account.productEmails":
    case "remote.wifi":
    case "remote.relay":
    case "remote.tailscale":
    case "remote.keepAwake":
      return isBoolean(value) ? accept(value) : { ok: false };
    default:
      return { ok: false };
  }
}

export function applyWindowPref(frame: WindowPrefFrame): void {
  if (!Object.hasOwn(PREFS, frame.id)) return;
  const parsed = parseWindowPrefValue(frame.id, frame.value);
  if (!parsed.ok) return;
  void Promise.resolve((PREFS[frame.id] as Pref<WindowPrefId>).write(parsed.data as never)).catch(() => undefined).finally(reportWindowPrefs);
}

export async function windowPrefValues(): Promise<Partial<Record<WindowPrefId, unknown>>> {
  const ids = Object.keys(PREFS) as WindowPrefId[];
  const values = await Promise.all(ids.map((id) => Promise.resolve().then(() => PREFS[id].read()).catch(() => undefined)));
  return Object.fromEntries(ids.flatMap((id, index) => (values[index] === undefined ? [] : [[id, values[index]]])));
}

let report: ReturnType<typeof setTimeout> | null = null;
let toolsLayoutObserved = false;
let pinnedCirclesObserved = false;
let universalPinsObserved = false;
let followUpObserved = false;
function windowPrefsReportBlocked(): boolean {
  if (isRemotePwaMode()) return true;
  const host = typeof window !== "undefined" ? window.location?.hostname : undefined;
  return isStaticPwaHost(host);
}

/** Tells the server the window's values, once the burst of setters at start-up has settled. */
export function reportWindowPrefs(): void {
  if (typeof fetch !== "function" || typeof window === "undefined" || windowPrefsReportBlocked()) return;
  if (!toolsLayoutObserved && typeof window.addEventListener === "function") {
    subscribeSidebarToolsLayout(() => undefined);
    toolsLayoutObserved = true;
  }
  if (!pinnedCirclesObserved && typeof window.addEventListener === "function") {
    subscribePinnedCircles(() => undefined);
    pinnedCirclesObserved = true;
  }
  if (!universalPinsObserved && typeof window.addEventListener === "function") {
    subscribeUniversalPins(() => undefined);
    universalPinsObserved = true;
  }
  if (!followUpObserved && typeof window.addEventListener === "function") {
    subscribeFollowUpDefault(() => undefined);
    followUpObserved = true;
  }
  if (report) clearTimeout(report);
  report = setTimeout(() => {
    report = null;
    if (windowPrefsReportBlocked()) return;
    void windowPrefValues()
      .then((values) => fetch("/api/window-prefs", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ values }) }))
      .catch(() => undefined);
  }, 200);
}

onWindowPrefChanged(reportWindowPrefs);
