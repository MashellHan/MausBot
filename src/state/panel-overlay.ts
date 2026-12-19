import type { Action, AppState } from "./store";
import { threadReveal } from "./thread-navigation";

export type PanelOverlayAction = Extract<
  Action,
  | { type: "showRoutines" }
  | { type: "showChat" }
  | { type: "showTeamMap" }
  | { type: "showFiles" }
  | { type: "showWebPanel" }
  | { type: "showPublishedApps" }
  | { type: "showTeamFiles" }
  | { type: "showAnnouncements" }
  | { type: "showMiniApps" }
  | { type: "showSkills" }
  | { type: "toggleSettings" }
  | { type: "togglePlugins" }
  | { type: "botCreationPending" }
  | { type: "notice" }
  | { type: "revealThread" }
  | { type: "focusMessage" }
  | { type: "focusMessageConsumed" }
  | { type: "unreadDividerDone" }
  | { type: "dataResultFocusConsumed" }
  | { type: "signInFocusConsumed" }
  | { type: "toggleComputer" }
  | { type: "toggleInspector" }
  | { type: "toggleActivity" }
  | { type: "toggleNotifications" }
  | { type: "toggleNotificationsPinned" }
  | { type: "toggleAppSettings" }
  | { type: "toggleShortcuts" }
  | { type: "openCloudAdd" }
  | { type: "closeCloudAdd" }
  | { type: "cloudHowTo" }
  | { type: "toggleTour" }
  | { type: "toggleWelcome" }
>;

const PANEL_OVERLAY_ACTIONS: ReadonlySet<string> = new Set<PanelOverlayAction["type"]>([
  "showRoutines",
  "showChat",
  "showTeamMap",
  "showFiles",
  "showWebPanel",
  "showPublishedApps",
  "showTeamFiles",
  "showAnnouncements",
  "showMiniApps",
  "showSkills",
  "toggleSettings",
  "togglePlugins",
  "botCreationPending",
  "notice",
  "revealThread",
  "focusMessage",
  "focusMessageConsumed",
  "unreadDividerDone",
  "dataResultFocusConsumed",
  "signInFocusConsumed",
  "toggleComputer",
  "toggleInspector",
  "toggleActivity",
  "toggleNotifications",
  "toggleNotificationsPinned",
  "toggleAppSettings",
  "toggleShortcuts",
  "openCloudAdd",
  "closeCloudAdd",
  "cloudHowTo",
  "toggleTour",
  "toggleWelcome",
]);

export function isPanelOverlayAction(action: { type: string }): action is PanelOverlayAction {
  return PANEL_OVERLAY_ACTIONS.has(action.type);
}

export function reducePanelOverlay(state: AppState, action: PanelOverlayAction): AppState {
  switch (action.type) {
    case "showRoutines":
      return {
        ...state,
        activeView: "routines",
        routinesFocus: { section: action.section, view: action.view, botId: action.botId, routineId: action.routineId, runStatus: action.runStatus, nonce: state.routinesFocus.nonce + 1 },
        settingsOpen: false,
        computerOpen: false,
        inspectorOpen: false,
        activityOpen: false,
        notificationsOpen: false,
        appSettingsOpen: false,
        pluginsOpen: false,
      };
    case "showChat":
      return state.activeView === "chat" ? state : { ...state, activeView: "chat" };
    case "showTeamMap":
    case "showFiles":
    case "showWebPanel":
    case "showPublishedApps":
    case "showTeamFiles":
    case "showAnnouncements":
    case "showMiniApps":
    case "showSkills":
      return {
        ...state,
        activeView: action.type === "showFiles" ? "files" : action.type === "showWebPanel" ? "web-panel" : action.type === "showPublishedApps" ? "published-apps" : action.type === "showTeamFiles" ? "team-files" : action.type === "showAnnouncements" ? "announcements" : action.type === "showMiniApps" ? "mini-apps" : action.type === "showSkills" ? "skills" : "team-map",
        requestedMiniAppId: action.type === "showMiniApps" ? (action.appId ?? null) : null,
        filesSuggest: action.type === "showFiles" && action.suggest?.length ? action.suggest : null,
        webPanelId: action.type === "showWebPanel" ? action.id : state.webPanelId,
        skillsFocusBotId: action.type === "showSkills" ? (action.botId ?? null) : state.skillsFocusBotId,
        skillsFocusTab: action.type === "showSkills" ? (action.tab ?? null) : state.skillsFocusTab,
        settingsOpen: false,
        computerOpen: false,
        inspectorOpen: false,
        activityOpen: false,
        appSettingsOpen: false,
        pluginsOpen: false,
      };
    case "toggleSettings": {
      if (action.botId !== undefined && !state.bots.some((bot) => bot.id === action.botId && !bot.hidden)) return state;
      const selectedId = action.botId ?? state.selectedId;
      const open = action.open ?? (action.botId !== undefined || !state.settingsOpen);
      const freshOpen = open && !state.settingsOpen;
      const named = action.section !== undefined;
      return {
        ...state,
        selectedId,
        settingsOpen: open,
        activityOpen: open ? false : state.activityOpen,
        botSettingsSection: action.section ?? state.botSettingsSection,
        botSettingsExpandAccordion: open ? named || (freshOpen && state.botSettingsSectionStored) : false,
        botSettingsExpandRemembered: open ? !named && freshOpen && state.botSettingsSectionStored : false,
        botSettingsSectionStored: named || state.botSettingsSectionStored,
        appSettingsOpen: open ? false : state.appSettingsOpen,
      };
    }
    case "togglePlugins": {
      const open = action.open ?? !state.pluginsOpen;
      return {
        ...state,
        pluginsOpen: open,
        pluginsSurface: action.surface ?? state.pluginsSurface,
        ...(open ? { settingsOpen: false, appSettingsOpen: false, shortcutsOpen: false } : {}),
      };
    }
    case "botCreationPending":
      return { ...state, botCreationPending: action.on };
    case "notice":
      return { ...state, notice: action.notice };
    case "revealThread":
      return { ...state, appSettingsOpen: false, shortcutsOpen: false, pluginsOpen: false, ...threadReveal(state, action.threadId) };
    case "focusMessage":
      return {
        ...state,
        focusMessage: {
          threadId: action.threadId,
          messageId: action.messageId,
          matchText: action.matchText,
          nonce: (state.focusMessage?.nonce ?? 0) + 1,
          consumed: false,
        },
      };
    case "focusMessageConsumed":
      if (!state.focusMessage || state.focusMessage.nonce !== action.nonce) return state;
      return { ...state, focusMessage: { ...state.focusMessage, consumed: true } };
    case "unreadDividerDone":
      return state.unreadDivider?.threadId === action.threadId ? { ...state, unreadDivider: null } : state;
    case "dataResultFocusConsumed":
      return state.dataResultFocus?.requestId === action.requestId
        ? { ...state, dataResultFocus: { ...state.dataResultFocus, consumed: true } }
        : state;
    case "signInFocusConsumed":
      return state.signInFocus?.requestId === action.requestId
        ? { ...state, signInFocus: { ...state.signInFocus, consumed: true } }
        : state;
    case "toggleComputer": {
      const open = action.open ?? !state.computerOpen;
      return {
        ...state,
        selectedId: action.botId !== undefined && state.bots.some((bot) => bot.id === action.botId) ? action.botId : state.selectedId,
        computerOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        inspectorOpen: open ? false : state.inspectorOpen,
        activityOpen: open ? false : state.activityOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
        notificationsOpen: open && !state.notificationsPinned ? false : state.notificationsOpen,
      };
    }
    case "toggleInspector": {
      const open = action.open ?? !state.inspectorOpen;
      return {
        ...state,
        inspectorOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        computerOpen: open ? false : state.computerOpen,
        activityOpen: open ? false : state.activityOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
        notificationsOpen: open && !state.notificationsPinned ? false : state.notificationsOpen,
      };
    }
    case "toggleActivity": {
      const open = action.open ?? !state.activityOpen;
      return {
        ...state,
        activityOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        computerOpen: open ? false : state.computerOpen,
        inspectorOpen: open ? false : state.inspectorOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
        notificationsOpen: open && !state.notificationsPinned ? false : state.notificationsOpen,
      };
    }
    case "toggleNotifications": {
      const open = action.open ?? !state.notificationsOpen;
      return {
        ...state,
        notificationsOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        computerOpen: open ? false : state.computerOpen,
        inspectorOpen: open ? false : state.inspectorOpen,
        activityOpen: open ? false : state.activityOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
      };
    }
    case "toggleNotificationsPinned":
      return { ...state, notificationsPinned: action.pinned ?? !state.notificationsPinned };
    case "toggleAppSettings": {
      const open = action.open ?? !state.appSettingsOpen;
      return {
        ...state,
        appSettingsOpen: open,
        activityOpen: open ? false : state.activityOpen,
        appSettingsSection: action.section ?? (open ? "overview" : state.appSettingsSection),
        appSettingsCloudLink: action.cloudLink && open ? state.appSettingsCloudLink + 1 : 0,
        appSettingsPhonePairing: action.phonePairing && open ? state.appSettingsPhonePairing + 1 : 0,
        settingsOpen: open ? false : state.settingsOpen,
        computerOpen: open ? false : state.computerOpen,
        inspectorOpen: open ? false : state.inspectorOpen,
        pluginsOpen: open ? false : state.pluginsOpen,
        notificationsOpen: open && !state.notificationsPinned ? false : state.notificationsOpen,
      };
    }
    case "toggleShortcuts": {
      const open = action.open ?? !state.shortcutsOpen;
      return {
        ...state,
        shortcutsOpen: open,
      };
    }
    case "openCloudAdd":
      return { ...state, cloudAdd: state.cloudAdd ?? { source: action.source, ...(action.signIn ? { signIn: true as const } : {}) }, cloudHowTo: false };
    case "closeCloudAdd":
      return state.cloudAdd ? { ...state, cloudAdd: null } : state;
    case "cloudHowTo":
      return state.cloudHowTo === action.open ? state : { ...state, cloudHowTo: action.open };
    case "toggleTour": {
      const open = action.open ?? !state.tourOpen;
      return { ...state, tourOpen: open, appSettingsOpen: open ? false : state.appSettingsOpen };
    }
    case "toggleWelcome": {
      const open = action.open ?? !state.welcomeOpen;
      return {
        ...state,
        welcomeOpen: open,
        appSettingsOpen: open ? false : state.appSettingsOpen,
        shortcutsOpen: open ? false : state.shortcutsOpen,
      };
    }
  }
}
