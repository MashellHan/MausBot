import "./styles.css";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ChevronLeft, Loader2, Menu } from "lucide-react";
import { CLOUD_LINK_SETTINGS, openBot, StoreProvider } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { nextShortcutBot, shortcutBots, shownBotIds } from "@/lib/sidebar-shortcut-order";
import { useShowThreads } from "@/lib/thread-preferences";
import { PageViewerContext, useWelcomeViewer } from "@/components/onboarding/welcome-viewer";
import { NewBotNameHost } from "@/components/NewBotName";
import { cloudSignInDue, noEnginesDue, workedEarlier, type WelcomeViewer } from "@/lib/onboarding";
import { ThreadRefsProvider } from "@/components/ThreadRefs";
import { initAnalytics } from "@/lib/analytics";
import { parseComputerHelp } from "@/lib/computer-control";
import { readComputerPanelWidth, writeComputerPanelWidth } from "@/lib/computer-panel-prefs";
import { writeComputerPanelView } from "@/lib/computer-panel-view";
import { useAutoOpenPinnedMiniApp } from "@/components/mini-apps/mini-app-bot-pin";
import {
  currentPwaSplitPreview,
  setPwaSplitPreviewActive,
  subscribePwaSplitPreview,
  useFilePreviewScope,
} from "@/lib/file-preview";
import { viewerClosedRelease } from "@/components/viewer-lease";
import { Sidebar } from "@/components/Sidebar";
import { ChatView } from "@/components/ChatView";
import { HandoffExchangeHost } from "@/components/HandoffExchangeHost";
import { GroupView, MemberApps, NoEngines } from "@/components/lazy-views";
import { PHONE_LAYOUT, SIDEBAR_AND_PANEL_FIT, SIDEBAR_INLINE, TWO_SIDE_PANELS_FIT, WIDE_TABLET_SPLIT, useMediaQuery } from "@/lib/use-media-query";
import { sidebarCorner } from "@/components/SidebarSimpleTop";
import { useSidebarDensity } from "@/lib/sidebar-preferences";
import { preloadConnectedApps } from "@/lib/connected-apps";
import {
  ActivityPanel, AnnouncementsPage, BotSettingsDialog, CloudAddDialog, ComputerPanel, FilesView, GroupComputerPanel, InboxPanel, InspectorPanel, KeyboardShortcutsModal, LocalVmWorkspace,
  PluginsPanel, preloadScreens, PublishedAppsPage, PwaMiniAppsView, RemoteAgentSettingsPanel, RemoteDesktopPanel, RoomPanel, SettingsModal, SkillsFinderPage, TeamFilesPage, TeamMapPage, TriggersPage,
} from "@/components/lazy-screens";
import {
  DeferredMiniAppsHost,
  DesktopAndCloudHosts,
  LazyAppNotices,
  LazyAppPreviewPanel,
  LazyBotLimitPopup,
  LazyCloudEngineSignIn,
  LazyCloudHowTo,
  LazyCloudIntent,
  LazyCloudSetup,
  LazyCloudWelcome,
  LazyCommandPalette,
  LazyConversationShareDialogs,
  LazyEmptyChatShell,
  LazyExtensionLoginCard,
  LazyForkPanel,
  LazyNewLocalFromMenu,
  LazyNotificationsPanel,
  LazyPlacesRail,
  LazyPwaProfileView,
  LazyPwaSplitPreviewPane,
  LazyRailFootRelay,
  LazySystemPermissionsModal,
  LazyTeamWelcome,
  LazyUpdateBanner,
  LazyWebPanelPage,
  LazyWelcomeKeeper,
  LazyWindowCaptionButtons,
  LazyWindowFrameBar,
  LazyWorkspaceBackupRecovery,
} from "@/components/DesktopAndCloudChrome";
import {
  isPwaTabletSplit,
  resolvePwaSplitMode,
  shouldMountAppPreviewPanel,
  shouldMountDesktopCloudChrome,
  shouldMountDesktopRecoveryWrapper,
  shouldMountPlacesRail,
  shouldMountPwaSplitPreview,
} from "@/lib/pwa-shell-gate";
import { PwaTabletSidebarToggle, usePwaTabletSidebarCollapsed } from "@/components/PwaTabletSidebarToggle";
import { hasPendingWorkspaceRestore } from "@/lib/workspace-backup-client";
import { useInterfaceMode } from "@/lib/interface-mode";
import { RawPresentation } from "@/lib/raw-presentation";
import { useRoomPanelShown } from "@/lib/room-panel";
import { NotificationBell, NotificationRail } from "@/components/NotificationBell";
import { PwaBottomNav, resolvePwaBottomTab, unreadNotificationCount, type PwaBottomTab } from "@/components/PwaBottomNav";
import { useNotificationFeed } from "@/lib/notification-preferences";
import { shareNotificationChoices } from "@/lib/notify";
import { PwaNotificationBanner } from "@/components/PwaNotificationBanner";
import { installWebPushSwSync, syncAppBadge, syncPushSubscriptionOnForeground } from "@/lib/web-push";
import { PHONE_TOP_BUTTON } from "@/components/SidebarSimpleTop";
import { AppGrantNotice } from "@/components/AppGrantPrompt";
import { useSystemPermissionsModal } from "@/lib/system-permissions-modal";
import { useBotLimitReason, usePlanRefusalWatcher } from "@/lib/bot-limit";
import { useUpdaterState } from "@/lib/updater";
import { CloudAsleepStrip } from "@/components/CloudAsleepStrip";
import { LiveConnectionStrip } from "@/components/LiveConnectionStrip";
import { CloudSendStrip } from "@/components/CloudSendStrip";
import { HomeLine } from "@/components/HomeLine";
import { useTeamChats } from "@/state/team-chats";
import { needsYouVersion, useTeamPeopleLoader } from "@/state/team-people";
import { newChatBot } from "@/state/new-chat";
import { useTeamPresence } from "@/state/team-presence";
import { inboxVersion, useInboxLoader, useInboxPanel, useInboxReady } from "@/state/inbox";
import { DesktopCapabilitiesProvider, useCaptionChrome, useDesktopCapabilities, WindowDragStrip, windowFramed } from "@/components/DesktopCapabilities";
import { cn } from "@/lib/cn";
import { cloudIntentDue, cloudIntentShown, useCloudIntent } from "@/lib/cloud-intent";
import { invitedToTeam, teamWelcomeDue, useTeamWelcomeRecord } from "@/lib/team-welcome";
import { cloudFirstRun, cloudWelcomeVisible, useCloudWelcome } from "@/lib/cloud-welcome";
import { engineReady } from "@/lib/engine-ready";
import { t } from "@/lib/i18n";
import { botCycleStep, isFocusComposerShortcut, isNewThreadShortcut, shouldOpenKeyboardShortcuts, viewHistoryStep } from "@/lib/keyboard-shortcuts"; import { stepViewHistory, useRecordViewHistory } from "@/hooks/use-view-history";
import { isStartFreshShortcut, startFreshRefusal } from "@/lib/start-fresh";
import { usePanelKeys } from "@/hooks/use-panel-keys";
import { effectiveLanguage, useLanguageChoice, usePageLanguage } from "@/lib/language-preference";
import { botUnreadCount, showBrowserUnread, titleWithUnread } from "@/lib/bot-unread";
import { phonePairingSettingsAction, takePhonePairingRequest } from "@/lib/phone-pairing"; import { useConnectLink } from "@/lib/use-connect-link";
import { isSettingsPage } from "@/components/settings/settings-pages";
import { useBotListDrawer } from "@/hooks/use-bot-list-drawer";
import { resolveInitialPwaShellState, usePwaResumePlace } from "@/hooks/use-pwa-resume-place";
import { useMobileDrawerSwipe } from "@/hooks/use-mobile-drawer-swipe";
import { useSwitchHold } from "@/hooks/use-switch-hold";
import { usePrefetchedSwitch, useReadAhead } from "@/state/use-thread-prefetch";
import { useRememberedSidePanel } from "@/hooks/use-remembered-side-panel";
import { useSwNotificationOpens, useDesktopNotificationOpens, useExternalChatLinks } from "@/hooks/use-external-chat-links";
import { useNewBotFromOtherPlace } from "@/lib/places-together";
import { useUsageSnapshot } from "@/hooks/use-usage-snapshot";
import { useReadShownChatOnFocus } from "@/hooks/use-read-shown-chat";
import { usePresence } from "@/hooks/use-presence";
import { useSystemPermissionsPrompt } from "@/hooks/use-system-permissions-prompt";
import { ChatNotice } from "@/components/ChatErrorBanner";
import { loadingLine } from "@/lib/app-loading";
import { useAiSwitchKeeper } from "@/lib/ai-switch";
import { useChiefStepOpen } from "@/lib/default-bot";
import { followKeptAnswers } from "@/lib/kept-answers";
import { useSessionEnded } from "@/lib/session-ended";
import { PairPage } from "./pair/PairPage";
import { refreshPublishedApps } from "@/lib/own-published-apps";
import { isRemoteClientSession, isRemotePwaMode } from "@/lib/pwa-transport";
import { usePwaViewportVars } from "@/lib/pwa-viewport";
import { MOBILE_DRAWER_TRIGGER_CLASS } from "@/lib/pwa-header-status";
import { followUnsentSender } from "@/lib/unsent-sender";
import { ownChatFailedToOpen, ownChatWaitEnded, popoutAddress, popoutChat } from "@/lib/chat-popout";
import { productName } from "@/lib/brand";
import { api } from "@/state/api";

function Shell({ viewer }: { viewer: WelcomeViewer | null }) {
  usePwaViewportVars();
  const remoteClient = isRemoteClientSession();
  const remotePwa = isRemotePwaMode();
  const store = useStoreRef();
  const dispatch = store.dispatch;
  const popout = popoutAddress();
  const {
    config, bots, groups, notifications, notificationUnreadCount, forkPanel, hydrated, connected, cachedHydrated, cloudAdd,
    activeView, selectedId, newChat, pluginsOpen, settingsOpen, notificationsOpen,
    computerOpen, inspectorOpen, activityOpen, routinesFocus, instances,
    shortcutsOpen, webPanelId, appSettingsOpen, notice, requestedMiniAppId,
    skillsFocusBotId, skillsFocusTab,
  } = useStoreSelector((s) => ({
    config: s.config,
    bots: s.bots,
    groups: s.groups,
    notifications: s.notifications,
    notificationUnreadCount: s.notificationUnreadCount,
    forkPanel: s.forkPanel,
    hydrated: s.hydrated,
    connected: s.connected,
    cachedHydrated: s.cachedHydrated,
    cloudAdd: s.cloudAdd,
    activeView: s.activeView,
    skillsFocusBotId: s.skillsFocusBotId,
    skillsFocusTab: s.skillsFocusTab,
    selectedId: s.selectedId,
    newChat: s.newChat,
    pluginsOpen: s.pluginsOpen,
    settingsOpen: s.settingsOpen,
    notificationsOpen: s.notificationsOpen,
    computerOpen: s.computerOpen,
    inspectorOpen: s.inspectorOpen,
    activityOpen: s.activityOpen,
    routinesFocus: s.routinesFocus,
    instances: s.instances,
    shortcutsOpen: s.shortcutsOpen,
    webPanelId: s.webPanelId,
    appSettingsOpen: s.appSettingsOpen,
    notice: s.notice,
    requestedMiniAppId: s.requestedMiniAppId,
  }), sameFields);
  useRecordViewHistory({ activeView, selectedId, bots, groups, webPanelId, newChat, forkPanel }, dispatch);
  useTeamChats(config);
  const needsYou = needsYouVersion(bots, groups, notifications);
  useTeamPeopleLoader(config, needsYou);
  useInboxLoader(`${inboxVersion(bots) ?? ""}|${needsYou}`);
  useEffect(() => { if (!remoteClient) refreshPublishedApps(); }, [remoteClient]);
  const inboxReady = useInboxReady();
  // A Switch AI pick lands once its stopped turn's chat is idle, wherever the person is by then.
  useAiSwitchKeeper({ bots, groups, sidePanel: forkPanel, dispatch });
  const showThreads = useShowThreads();
  const { capabilities } = useDesktopCapabilities();
  const captionChrome = useCaptionChrome();
  const botUnread = bots.filter((bot) => !bot.hidden).reduce((sum, bot) => sum + botUnreadCount(bot), 0);
  const groupUnread = groups.filter((group) => group.unread).length;
  const unreadCount = botUnread + groupUnread;
  const notifUnread = notificationUnreadCount ?? unreadNotificationCount(notifications);
  const twoSidePanelsFit = useMediaQuery(TWO_SIDE_PANELS_FIT, true);
  const sidebarAndPanelFit = useMediaQuery(SIDEBAR_AND_PANEL_FIT, true);
  const wideTabletSplit = useMediaQuery(WIDE_TABLET_SPLIT, false);
  const sidebarInline = useMediaQuery(SIDEBAR_INLINE, false);
  const pwaSplitMode = resolvePwaSplitMode({ remotePwa, sidebarInline, wideTablet: wideTabletSplit });
  const pwaTabletSplit = isPwaTabletSplit({ remotePwa, sidebarInline });
  const [pwaTabletSidebarCollapsed, togglePwaTabletSidebar] = usePwaTabletSidebarCollapsed(pwaTabletSplit);
  useEffect(() => {
    if (!sidebarInline && forkPanel) dispatch({ type: "closeForkPanel" });
  }, [sidebarInline, forkPanel, dispatch]);
  useRememberedSidePanel({ activeView, computerOpen, inspectorOpen, appSettingsOpen }, dispatch, { enabled: sidebarInline, inspector: !remoteClient });
  useEffect(() => {
    if (!window.ogb?.environments) return;
    const open = (computerId?: string | null) => {
      if (computerId) {
        const target = new URL(window.location.href);
        target.searchParams.set("share-computer", computerId);
        window.history.replaceState(null, "", `${target.pathname}${target.search}${target.hash}`);
      }
      dispatch({ type: "toggleAppSettings", open: true, section: "desktopWorkspaces" });
    };
    const url = new URL(window.location.href);
    const requestedSettings = url.searchParams.get("desktop-settings");
    const cloud = ["cloud", "cloud-settings", "cloud-add", "cloud-add-howto"].includes(requestedSettings ?? "");
    if (requestedSettings === "workspaces" || (requestedSettings === "organization" && window.ogb.organization && !remoteClient) ||
      (cloud && window.ogb.cloudAccount && !remoteClient)) {
      url.searchParams.delete("desktop-settings");
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
      if (requestedSettings === "organization") dispatch({ type: "toggleAppSettings", open: true, section: "organization" });
      else if (requestedSettings === "cloud") dispatch(CLOUD_LINK_SETTINGS);
      else if (requestedSettings === "cloud-settings") dispatch({ type: "toggleAppSettings", open: true, section: "cloudAccount" });
      else if (requestedSettings === "cloud-add" || requestedSettings === "cloud-add-howto") dispatch({ type: "openCloudAdd", source: requestedSettings === "cloud-add" ? "app_menu" : "app_howto" });
      else open();
    }
    return window.ogb.environments.onOpenSettings?.(open);
  }, [dispatch]);
  useEffect(() => {
    const rest = takePhonePairingRequest(window.location.href);
    if (rest === null) return;
    window.history.replaceState(null, "", rest);
    dispatch(phonePairingSettingsAction());
  }, [dispatch]);
  useConnectLink(dispatch, Boolean(config?.team));
  useExternalChatLinks({ hydrated, read: store.state }, dispatch);
  useDesktopNotificationOpens({ hydrated, read: store.state }, dispatch);
  useEffect(() => shareNotificationChoices(), []);
  useNewBotFromOtherPlace(hydrated === true, useCallback(() => dispatch({ type: "newBot" }), [dispatch]));
  usePresence({ hydrated, language: config?.language, read: store.state }, dispatch);
  useTeamPresence({ activeView, selectedId, bots, groups, newChat });
  usePageLanguage(effectiveLanguage(useLanguageChoice(), config?.language), true);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Stays mounted once opened: a Cloud bought in it can arrive after the sheet is closed.
  const cloudAddOpened = useRef(false);
  cloudAddOpened.current ||= Boolean(cloudAdd);
  const [localVmWorkspaceBotId, setLocalVmWorkspaceBotId] = useState<string | null>(null);
  const [computerPanelWidth, setComputerPanelWidth] = useState(() => readComputerPanelWidth());
  const handleComputerPanelWidthChange = useCallback((width: number) => {
    setComputerPanelWidth(width);
    writeComputerPanelWidth(width);
  }, []);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const previousViewRef = useRef(activeView);
  const freshPending = useRef(new Set<string>());
  const calendarOriginRef = useRef<"chat" | "web-panel">("chat");
  const loading = loadingLine({ connected, hydrated: hydrated === true, developer: import.meta.env.DEV });
  const group = groups.find((g) => g.id === selectedId);
  const chiefStep = useChiefStepOpen();
  const bot = group || chiefStep ? undefined : (bots.find((b) => b.id === selectedId) ?? bots[0]);
  // A chat's own window is named for the chat it was opened for, from its first moment.
  const ownChat = popout ? popoutChat() : null;
  const ownBot = ownChat ? bots.find((candidate) => candidate.id === ownChat.bot) : undefined;
  const chatBot = useMemo(() => bot && newChatBot(bot, newChat), [bot, newChat]);
  useAutoOpenPinnedMiniApp({
    botId: bot?.id,
    activeView,
    hydrated: hydrated === true,
    enabled: sidebarInline && !remotePwa && !remoteClient,
    blocked: Boolean(appSettingsOpen || pluginsOpen || settingsOpen || forkPanel || localVmWorkspaceBotId),
    computerOpen,
    dispatch,
  });
  useFilePreviewScope(bot?.id, chatBot?.threadId ?? bot?.threadId, computerOpen);
  // A switch to a conversation still being read keeps the chat on screen until it lands (hooks/use-switch-hold).
  const drawnChat = usePrefetchedSwitch(chatBot);
  useReadAhead(store.state);
  const shownChat = useSwitchHold(activeView === "chat" ? drawnChat : undefined, (id) => bots.find((held) => held.id === id)) ?? drawnChat;
  // Until a chat's own window shows the chat it was opened for, it draws no other chat: not the one the page loaded on,
  // nor the one a switch still being read keeps on screen. The chat ends the wait, and so does its bot saying it is gone,
  // or the page's switch to it failing: the window then shows the chat its bot has, with what went wrong.
  const drawn = shownChat ?? bot;
  const reachedOwnChat = useRef(false);
  const switching = (ownBot ?? bot)?.switchingTo;
  const ownChatUnreachable = notice?.kind === "thread-gone" || notice?.kind === "bot-gone" || (ownChatFailedToOpen() && switching === undefined);
  const waitingForOwnChat = ownChat !== null && !reachedOwnChat.current && !ownChatUnreachable && !(drawn?.threadId === ownChat.thread && drawn.switchingTo === undefined);
  useEffect(() => {
    if (waitingForOwnChat) return;
    reachedOwnChat.current = true;
    if (ownChat !== null) ownChatWaitEnded();
  }, [waitingForOwnChat, ownChat]);
  // A chat's own window is named for the chat it was opened for from its first moment, then for the chat it shows.
  useEffect(() => {
    if (popout) document.title = [waitingForOwnChat ? ownBot?.name : (group?.name ?? bot?.name), productName()].filter(Boolean).join(" · ");
  }, [popout, waitingForOwnChat, group?.name, ownBot?.name, bot?.name]);
  const phoneLayout = useMediaQuery(PHONE_LAYOUT, false);
  const initialPwaShellRef = useRef<ReturnType<typeof resolveInitialPwaShellState> | null>(null);
  if (initialPwaShellRef.current === null) {
    initialPwaShellRef.current = resolveInitialPwaShellState({ remotePwa, phoneLayout, bots, groups });
  }
  const initialPwaShell = initialPwaShellRef.current;
  const { open: drawerOpen, show: openDrawer, hide: hideDrawer, noteAction: noteDrawerAction } = useBotListDrawer(
    {
      selectedId,
      botThread: chatBot?.threadId,
      groupThread: group?.threadId,
      view: activeView,
      pluginsOpen,
      settingsOpen,
    },
    {
      initialOpen: initialPwaShell.drawerOpen,
      holdOpenOnSelectionChange: remotePwa,
    },
  );
  const [pwaProfileOpen, setPwaProfileOpen] = useState(() => initialPwaShell.profileOpen);
  const pendingHomeTabOpenRef = useRef(false);
  usePwaResumePlace({
    remotePwa,
    phoneLayout,
    hydrated: hydrated === true,
    cachedHydrated: Boolean(cachedHydrated),
    bots,
    groups,
    activeView,
    requestedMiniAppId: requestedMiniAppId ?? null,
    drawerOpen,
    notificationsOpen,
    profileOpen: pwaProfileOpen,
    selectedId,
    selectedThreadId: group?.threadId ?? chatBot?.threadId ?? bot?.threadId,
    openDrawer,
  });
  useEffect(() => {
    if (!remotePwa || !phoneLayout) {
      setPwaProfileOpen(false);
      pendingHomeTabOpenRef.current = false;
      return;
    }
    if (pendingHomeTabOpenRef.current && activeView === "chat") {
      pendingHomeTabOpenRef.current = false;
      openDrawer();
    }
  }, [remotePwa, phoneLayout, activeView, openDrawer]);
  useEffect(() => {
    if (activeView !== "chat") setPwaProfileOpen(false);
  }, [activeView]);
  const leaveOverlayTabs = useCallback(() => {
    hideDrawer();
    setPwaProfileOpen(false);
    if (remotePwa && phoneLayout && notificationsOpen) {
      dispatch({ type: "toggleNotifications", open: false });
    }
  }, [hideDrawer, remotePwa, phoneLayout, notificationsOpen, dispatch]);
  useSwNotificationOpens({ hydrated, read: store.state }, dispatch, leaveOverlayTabs);
  const closeDrawer = useCallback(() => { hideDrawer(); menuButtonRef.current?.focus(); }, [hideDrawer]);
  const notificationFeedPref = useNotificationFeed();
  const notificationFeed = remotePwa || (notificationFeedPref && !remoteClient);
  const interfaceMode = useInterfaceMode();
  const advanced = interfaceMode === "advanced";
  const inboxShown = useInboxPanel().open && inboxReady && interfaceMode !== "raw";
  const roomPanelOpen = useRoomPanelShown({ group, state: { selectedId, activeView, settingsOpen, computerOpen }, simple: !advanced && !remoteClient });
  const sidePanelOpen = (Boolean(bot) && (settingsOpen || (!remotePwa && computerOpen) || (!remoteClient && inspectorOpen) || ((remotePwa || !remoteClient) && activityOpen))) || (Boolean(group) && !remoteClient && computerOpen) || Boolean(forkPanel) || roomPanelOpen || (notificationFeed && notificationsOpen) || inboxShown;
  const sidebarDensity = useSidebarDensity();
  const collapseSidebar = sidePanelOpen && !sidebarAndPanelFit;
  const calendarFocus = activeView === "routines" && routinesFocus.view === "calendar";
  const miniAppRunnerFocus = activeView === "mini-apps" && Boolean(requestedMiniAppId);
  const notificationTray = notificationFeed && !calendarFocus;
  const pwaProfileActive = remotePwa && phoneLayout && pwaProfileOpen;
  const pwaNotificationsPage = remotePwa && phoneLayout && notificationsOpen && !pwaProfileOpen;
  const pwaBottomNav = resolvePwaBottomTab({
    remotePwa,
    phoneLayout,
    activeView,
    requestedMiniAppId: requestedMiniAppId ?? null,
    drawerOpen,
    notificationsOpen,
    profileOpen: pwaProfileActive,
    calendarFocus,
  });
  const handleSelectPwaTab = useCallback((tab: PwaBottomTab) => {
    if (tab === "home") {
      setPwaProfileOpen(false);
      if (notificationsOpen) dispatch({ type: "toggleNotifications", open: false });
      if (activeView !== "chat") {
        pendingHomeTabOpenRef.current = true;
        dispatch({ type: "showChat" });
      } else {
        openDrawer();
      }
      return;
    }
    if (tab === "mini-apps") {
      setPwaProfileOpen(false);
      hideDrawer();
      if (notificationsOpen) dispatch({ type: "toggleNotifications", open: false });
      dispatch({ type: "showMiniApps", appId: null });
      return;
    }
    if (tab === "notifications") {
      setPwaProfileOpen(false);
      hideDrawer();
      if (!notificationsOpen) dispatch({ type: "toggleNotifications", open: true });
      return;
    }
    hideDrawer();
    if (notificationsOpen) dispatch({ type: "toggleNotifications", open: false });
    if (activeView !== "chat") dispatch({ type: "showChat" });
    setPwaProfileOpen(true);
  }, [activeView, dispatch, hideDrawer, notificationsOpen, openDrawer]);

  // Only engines truly absent, never status checks that could not finish on a busy machine (onboarding.ts).
  const noEngines = noEnginesDue({ connected, instances });
  const cloudSignIn = cloudSignInDue(viewer, { connected, instances }, (instance) => engineReady(instance) || instance.snapshot.busy === true || (workedEarlier(instance) && instance.snapshot.authenticated !== false));
  const cloudIntent = useCloudIntent();
  const cloudAsk = cloudIntentShown(cloudIntentDue({
    viewer, connected, enginesKnown: instances.length > 0,
    onboarding: config?.onboarding, reopened: false,
  }), cloudIntent);
  const cloudJobWaiting = Boolean(viewer?.cloudHome && viewer.canSave && cloudIntent.pending);
  const welcome = useCloudWelcome();
  const welcomeOnScreen = cloudWelcomeVisible({ viewer, connected, enginesKnown: instances.length > 0, onboarding: config?.onboarding }, welcome)
    && activeView === "chat" && !(!remoteClient && localVmWorkspaceBotId);
  const firstRun = cloudFirstRun({ welcome: welcomeOnScreen, intent: cloudAsk, signIn: cloudSignIn || cloudJobWaiting });
  const team = config?.team ?? null;
  const invited = invitedToTeam(viewer);
  const teamWelcomeRecord = useTeamWelcomeRecord(team && invited ? team.id : null);
  const teamWelcomeOn = teamWelcomeDue({ team, invited, record: teamWelcomeRecord }) && activeView === "chat";
  useSystemPermissionsPrompt({
    enabled: Boolean(connected && hydrated && !remoteClient && !firstRun && !teamWelcomeOn),
    bot: chatBot ?? bot,
    config,
    activeView,
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || shortcutsOpen) return;
      if (shouldOpenKeyboardShortcuts(e)) {
        e.preventDefault();
        dispatch({ type: "toggleShortcuts", open: true });
        return;
      }
      if (isFocusComposerShortcut(e)) {
        // Only when there is a composer to go to: anywhere else the key stays the browser's.
        const composer = document.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea:not([disabled])');
        if (composer) { e.preventDefault(); requestAnimationFrame(() => composer.focus()); }
        return;
      }

      const historyStep = viewHistoryStep(e);
      if (historyStep !== null) {
        e.preventDefault();
        if (historyStep !== 0 && !e.repeat) stepViewHistory(historyStep);
        return;
      }
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const visibleBots = shortcutBots(bots.filter((b) => !b.hidden), shownBotIds(document.querySelector("[data-sidebar-root]")));
      const step = e.shiftKey ? botCycleStep(e) : null;
      if (isStartFreshShortcut(e)) {
        const selected = bots.find((candidate) => candidate.id === selectedId && !candidate.hidden);
        if (
          !e.repeat && selected && chatBot && activeView === "chat"
          && selected.yourAccess !== "view" && !chatBot.switchingTo && startFreshRefusal(chatBot) === null
          && !freshPending.current.has(selected.id)
        ) {
          e.preventDefault();
          freshPending.current.add(selected.id);
          void api(`/api/bots/${selected.id}/start-fresh`, {
            method: "POST",
            body: JSON.stringify({ threadId: chatBot.threadId }),
          })
            .catch((cause: unknown) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }))
            .finally(() => freshPending.current.delete(selected.id));
        }
        return;
      }
      if (e.key.toLowerCase() === "n" && !e.altKey) {
        e.preventDefault();
        if (e.shiftKey) {
          const selected = bots.find((candidate) => candidate.id === selectedId && !candidate.hidden);
          if (!e.repeat && selected && selected.yourAccess !== "view") dispatch({ type: "newTask", botId: selected.id });
        } else {
          dispatch({ type: "newBot" });
        }
      } else if (isNewThreadShortcut(e)) {
        const selected = bots.find((candidate) => candidate.id === selectedId && !candidate.hidden);
        const supported = activeView === "chat"
          && !group && !chiefStep && !firstRun && !(teamWelcomeOn && team)
          && !(!remoteClient && localVmWorkspaceBotId)
          && !appSettingsOpen && !pluginsOpen && !cloudAdd && !paletteOpen
          && selected && selected.yourAccess !== "view";
        if (supported) {
          e.preventDefault();
          if (!e.repeat) dispatch({ type: "newTask", botId: selected.id });
        }
      } else if (/^[1-9]$/.test(e.key)) {
        const target = visibleBots[Number(e.key) - 1];
        if (target) {
          e.preventDefault();
          openBot(dispatch, target, showThreads);
        }
      } else if (step !== null) {
        const next = nextShortcutBot(visibleBots, selectedId, step);
        if (next) {
          e.preventDefault();
          openBot(dispatch, next, showThreads);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [bots, selectedId, shortcutsOpen, activeView, appSettingsOpen, pluginsOpen, cloudAdd, group, chiefStep, firstRun, teamWelcomeOn, team, remoteClient, localVmWorkspaceBotId, paletteOpen, chatBot, showThreads, dispatch]);

  usePanelKeys({ notifications: notificationTray, uncover: drawerOpen ? closeDrawer : hideDrawer });
  useReadShownChatOnFocus();
  const badgeSnapshotRef = useRef({ unreadCount, hydrated: Boolean(hydrated), cachedHydrated: Boolean(cachedHydrated), botUnread, groupUnread, notifUnread });
  badgeSnapshotRef.current = { unreadCount, hydrated: Boolean(hydrated), cachedHydrated: Boolean(cachedHydrated), botUnread, groupUnread, notifUnread };
  useEffect(() => {
    if (window.ogb?.setUnreadCount) window.ogb.setUnreadCount(unreadCount);
    else if (remotePwa) {
      if (!hydrated || cachedHydrated) return;
      document.title = titleWithUnread(document.title, unreadCount);
      syncAppBadge(unreadCount, {
        reason: "state-sync",
        hydrated: true,
        cachedHydrated: false,
        botUnread,
        groupUnread,
        notifUnread,
      });
    } else {
      showBrowserUnread(unreadCount);
    }
  }, [unreadCount, remotePwa, hydrated, cachedHydrated, botUnread, groupUnread, notifUnread]);

  useEffect(() => {
    if (!remotePwa) return;
    const stopSwSync = installWebPushSwSync();
    // Defer foreground Web Push subscription verification past initial paint so iOS standalone boot
    // does not overlap PushManager/SW IPC with hydration and DPoP signing.
    const bootTimer = setTimeout(() => {
      void syncPushSubscriptionOnForeground();
    }, 2_500);
    const resync = () => {
      if (document.visibilityState === "visible") {
        void syncPushSubscriptionOnForeground();
        const snap = badgeSnapshotRef.current;
        if (snap.hydrated && !snap.cachedHydrated) {
          syncAppBadge(snap.unreadCount, {
            force: true,
            reason: "foreground-resume",
            hydrated: snap.hydrated,
            cachedHydrated: snap.cachedHydrated,
            botUnread: snap.botUnread,
            groupUnread: snap.groupUnread,
            notifUnread: snap.notifUnread,
          });
        }
      }
    };
    window.addEventListener("focus", resync);
    document.addEventListener("visibilitychange", resync);
    return () => {
      clearTimeout(bootTimer);
      stopSwSync();
      window.removeEventListener("focus", resync);
      document.removeEventListener("visibilitychange", resync);
    };
  }, [remotePwa]);

  useEffect(() => {
    if (!connected || remotePwa) return;
    void preloadConnectedApps(false, true).catch(() => {}); // a background read: a reconnect is nobody using a Cloud home
  }, [connected, remotePwa]);
  useUsageSnapshot();

  useEffect(() => preloadScreens(), []);

  useEffect(() => {
    if (activeView === "routines" && previousViewRef.current !== "routines") {
      calendarOriginRef.current = previousViewRef.current === "web-panel" ? "web-panel" : "chat";
    }
    previousViewRef.current = activeView;
  }, [activeView]);

  useEffect(() => {
    if (
      localVmWorkspaceBotId &&
      (activeView !== "chat" || selectedId !== localVmWorkspaceBotId)
    ) {
      setLocalVmWorkspaceBotId(null);
    }
  }, [localVmWorkspaceBotId, activeView, selectedId]);

  const openLocalVmWorkspace = (botId: string) => {
    dispatch({ type: "toggleComputer", open: false });
    setLocalVmWorkspaceBotId(botId);
  };

  const openComputerFromWorkspace = (botId: string) => {
    writeComputerPanelView(botId, "computer");
    setLocalVmWorkspaceBotId(null);
    dispatch({ type: "select", id: botId });
    dispatch({ type: "toggleComputer", open: true });
  };

  const closeCalendar = useCallback(() => {
    if (calendarOriginRef.current === "web-panel" && webPanelId) {
      dispatch({ type: "showWebPanel", id: webPanelId });
      return;
    }
    dispatch({ type: "select", id: selectedId });
  }, [dispatch, selectedId, webPanelId]);
  const openCalendarRoom = useCallback((id: string) => {
    dispatch({ type: "select", id });
  }, [dispatch]);

  const blockingModalOpen =
    paletteOpen ||
    settingsOpen ||
    computerOpen ||
    inspectorOpen ||
    activityOpen ||
    appSettingsOpen ||
    pluginsOpen;
  const nativeViewOverlayOpen = drawerOpen || blockingModalOpen;
  const drawerSwipe = useMobileDrawerSwipe({
    enabled:
      !sidebarInline &&
      !calendarFocus &&
      !blockingModalOpen &&
      !miniAppRunnerFocus &&
      !pwaProfileActive &&
      !pwaNotificationsPage,
    drawerOpen,
    onOpen: openDrawer,
    onClose: hideDrawer,
  });

  useEffect(() => {
    return window.ogb?.onOpenAppSettings?.(section => dispatch(section === "phone" ? phonePairingSettingsAction() : (section === "cloud-add" || section === "cloud-add-howto") && window.ogb?.cloudAccount && !remoteClient
      ? { type: "openCloudAdd", source: section === "cloud-add" ? "app_menu" : "app_howto" }
      : section === "cloud" && window.ogb?.cloudAccount && !remoteClient
        ? CLOUD_LINK_SETTINGS
        : section === "cloud-settings" && (window.ogb?.cloudAccount || window.ogb?.cloudPlan) && !remoteClient
          ? { type: "toggleAppSettings", open: true, section: "cloudAccount" }
          : { type: "toggleAppSettings", open: true, ...((section === "organization" && window.ogb?.organization && !remoteClient) || isSettingsPage(section) ? { section } : {}) }));
  }, [dispatch]);

  useEffect(() => {
    return window.ogb?.desktopViewer?.onState((viewer) => {
      if (viewer.open || !viewer.contextId) return;
      const botId = viewer.contextId, release = viewerClosedRelease(botId);
      if (release) void fetch(`/api/bots/${botId}/computer/control`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(release),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((snap) => {
          if (snap) dispatch({ type: "computerControl", botId, held: snap.held === true, helpReason: snap.helpReason ?? null, help: parseComputerHelp(snap.help) });
        })
        .catch(() => {});
      void fetch(`/api/bots/${botId}/computer/viewer-close`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }).catch(() => {});
    });
  }, [dispatch]);

  const desktopCloudChrome = shouldMountDesktopCloudChrome({ remotePwa });
  const framed = windowFramed(capabilities);
  const updaterState = useUpdaterState();
  const showUpdateBanner = Boolean(
    desktopCloudChrome &&
    updaterState &&
    (updaterState.updated ||
      (updaterState.status !== "idle" &&
        updaterState.status !== "checking" &&
        updaterState.status !== "downloading" &&
        updaterState.status !== "preparing")),
  );
  const extensionLoginAvailable = Boolean(desktopCloudChrome && window.ogb?.extensionLogin?.connect);
  usePlanRefusalWatcher(Boolean(config), config?.planTurns);
  const botLimitReason = useBotLimitReason();
  const showBotLimitPopup = botLimitReason !== null;
  const systemPermissionsOpen = useSystemPermissionsModal().open;
  const pwaSplitPreviewEnabled = shouldMountPwaSplitPreview({ remotePwa, sidebarInline, wideTablet: wideTabletSplit, activeView }) && Boolean(bot);
  useEffect(() => {
    setPwaSplitPreviewActive(pwaSplitPreviewEnabled);
    return () => setPwaSplitPreviewActive(false);
  }, [pwaSplitPreviewEnabled]);
  const pwaSplitPreviewFile = useSyncExternalStore(
    subscribePwaSplitPreview,
    currentPwaSplitPreview,
    () => null,
  );
  // The sidebar is on screen, so its update button is too. In Simple that button is the one; the top bar leaves its own out.
  const sidebarShown = !popout && !calendarFocus && ((sidebarInline && !pwaTabletSidebarCollapsed) || drawerOpen);
  const railInSidebar = sidebarShown && sidebarCorner({ framed, advanced, phone: phoneLayout, icons: collapseSidebar || sidebarDensity === "icons", raw: interfaceMode === "raw" });
  const strips = <>
    {showUpdateBanner && <LazyUpdateBanner sidebarIndicator={framed || sidebarShown} />}
    <CloudAsleepStrip />
    <LiveConnectionStrip connected={connected} hydrated={hydrated === true} cachedHydrated={cachedHydrated === true} />
    <CloudSendStrip cloudHome={config?.cloudHome === true} />
    <HomeLine />
    {desktopCloudChrome && <LazyAppNotices quiet={paletteOpen || drawerOpen || Boolean(localVmWorkspaceBotId)} viewer={viewer} />}
    {extensionLoginAvailable && <LazyExtensionLoginCard />}
  </>;
  const shellBody = (
    <div data-look="app" data-interface-mode={interfaceMode} data-pwa-split-mode={remotePwa ? pwaSplitMode : undefined} data-pwa-tablet-split={pwaTabletSplit ? "" : undefined} data-raw-mac-frame={interfaceMode === "raw" && framed && capabilities.windowChrome === "mac-inset" ? "" : undefined} className={cn("flex h-full flex-col", framed && "bg-frame")} onClickCapture={drawerOpen ? noteDrawerAction : undefined} onKeyDownCapture={drawerOpen ? noteDrawerAction : undefined}>
      {desktopCloudChrome && <LazyWindowFrameBar notifications={notificationTray} sidebarUpdate={!advanced && sidebarShown} railInSidebar={railInSidebar} />}
      {showBotLimitPopup && <LazyBotLimitPopup watchPlanRefusal={false} />}
      {desktopCloudChrome && <LazyConversationShareDialogs />}
      {!framed && strips}
      <div className="relative flex min-h-0 flex-1 overflow-x-clip" {...drawerSwipe.touchHandlers}>
      {!popout && !calendarFocus && !miniAppRunnerFocus && !(remotePwa && phoneLayout && pwaBottomNav.visible) && <button
        type="button"
        ref={menuButtonRef}
        data-under-panels=""
        aria-label={t("app.openBotList")}
        aria-expanded={drawerOpen}
        onClick={openDrawer}
        className={MOBILE_DRAWER_TRIGGER_CLASS}
      >
        <Menu size={18} className="max-md:hidden" />
        <ChevronLeft size={20} aria-hidden="true" className="hidden max-md:block" />
      </button>}
      {!popout && !calendarFocus && (
        <div
          aria-hidden
          onMouseDown={(e) => e.target === e.currentTarget && hideDrawer()}
          style={drawerSwipe.dragProgress !== null ? { opacity: drawerSwipe.dragProgress } : undefined}
          className={cn(
            "absolute inset-0 z-30 bg-black/50 transition-opacity duration-[220ms] ease-out motion-reduce:transition-none md:hidden",
            drawerOpen ? "opacity-100" : "pointer-events-none opacity-0",
            drawerSwipe.dragProgress !== null && "transition-none",
          )}
        />
      )}
      {shouldMountPlacesRail({ remotePwa, remoteClient, calendarFocus, interfaceMode }) && <LazyPlacesRail />}
      {desktopCloudChrome && <LazyRailFootRelay />}
      {desktopCloudChrome && <LazyNewLocalFromMenu />}
      {/* A framed window shows the app, its sidebar and the chat or page, in a rounded card under the top bar and beside
          the window's rail: its top corners and its bottom-left corner are round, and it runs to the window's right and
          bottom edges. */}
      <div data-window-card={framed ? "" : undefined}
        className={framed ? "relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-t-[12px] rounded-bl-[12px] bg-app" : "contents"}>
      {framed && strips}
      <div className={framed ? "relative flex min-h-0 flex-1 overflow-x-clip" : "contents"}>
      {!popout && !calendarFocus && !pwaTabletSidebarCollapsed && <Sidebar
        collapseToIcons={collapseSidebar}
        open={drawerOpen}
        onClose={closeDrawer}
        dragProgress={drawerSwipe.dragProgress}
        tabletToggle={pwaTabletSplit ? <PwaTabletSidebarToggle collapsed={false} onToggle={togglePwaTabletSidebar} /> : undefined}
      />}
      {!popout && !calendarFocus && pwaTabletSplit && pwaTabletSidebarCollapsed && (
        <PwaTabletSidebarToggle collapsed onToggle={togglePwaTabletSidebar} />
      )}
      <div
        key={pwaProfileActive ? "pwa-profile" : pwaNotificationsPage ? "pwa-notifications" : activeView !== "chat" ? activeView : !remoteClient && localVmWorkspaceBotId ? `vm:${localVmWorkspaceBotId}` : teamWelcomeOn && team ? "team-welcome" : firstRun ? `first-run:${firstRun}` : chiefStep ? "chief-step" : group ? `group:${group.id}` : bot ? "chat" : noEngines ? "no-engines" : "loading"}
        className="flex h-full min-h-0 min-w-0 flex-1 animate-view-enter"
      >
      {pwaProfileActive ? (
        <LazyPwaProfileView onOpenAnnouncements={() => { setPwaProfileOpen(false); dispatch({ type: "showAnnouncements" }); }} />
      ) : pwaNotificationsPage ? (
        <LazyNotificationsPanel mode="page" />
      ) : activeView === "team-map" ? (
        <TeamMapPage />
      ) : activeView === "mini-apps" ? (
        <PwaMiniAppsView />
      ) : activeView === "files" ? (
        <FilesView />
      ) : activeView === "web-panel" ? (
        <LazyWebPanelPage />
      ) : activeView === "skills" ? (
        <SkillsFinderPage initialBotId={skillsFocusBotId} initialTab={skillsFocusTab} />
      ) : !remoteClient && activeView === "published-apps" ? (
        <PublishedAppsPage />
      ) : activeView === "announcements" ? (
        <AnnouncementsPage />
      ) : activeView === "team-files" && config?.team ? (
        <TeamFilesPage />
      ) : activeView === "routines" ? (
        <TriggersPage onBack={closeCalendar} onOpenRoom={openCalendarRoom} />
      ) : !remoteClient && localVmWorkspaceBotId ? (
        <LocalVmWorkspace
          primaryBotId={localVmWorkspaceBotId}
          overlayOpen={nativeViewOverlayOpen}
          onClose={() => setLocalVmWorkspaceBotId(null)}
          onOpenComputer={openComputerFromWorkspace}
        />
      ) : teamWelcomeOn && team ? (
        <LazyTeamWelcome team={team} invitedBy={teamWelcomeRecord?.invitedBy ?? null} />
      ) : firstRun === "welcome" ? (
        <LazyCloudWelcome />
      ) : firstRun === "intent" ? (
        <LazyCloudIntent />
      ) : firstRun === "sign-in" ? (
        <LazyCloudEngineSignIn />
      ) : waitingForOwnChat ? (
        <main data-own-chat-waiting className="relative flex h-full min-w-0 flex-1 flex-col bg-app" />
      ) : chiefStep ? (
        <LazyEmptyChatShell />
      ) : group ? (
        <GroupView key={group.id} group={group} />
      ) : bot ? (
        <HandoffExchangeHost bot={shownChat ?? bot}>
          <ChatView bot={shownChat ?? bot} />
        </HandoffExchangeHost>
      ) : noEngines ? (
        <NoEngines />
      ) : (
        <main data-app-loading={loading.text} className="relative flex h-full min-w-0 flex-1 flex-col items-center justify-center gap-3 bg-app text-ink-secondary">
          <WindowDragStrip />
          <div className="w-full max-w-md"><ChatNotice notice={notice} /></div>
          {loading.busy && <Loader2 size={20} className="animate-spin" />}
          <div className="text-[14px]">{t(loading.text)}</div>
          {loading.command && (
            <div className="text-[12px]">
            {t("app.loading.startServer")} <code className="rounded bg-raised px-1.5 py-0.5">pnpm dev:server</code>
            </div>
          )}
        </main>
      )}
      </div>
      {/* Sibling panels need distinct keys: two keyed `bot.id` collide in React's keyed reconciliation. */}
      {settingsOpen && bot && (
        remoteClient
          ? <RemoteAgentSettingsPanel key={`remote-settings:${bot.id}`} bot={bot} overlay={computerOpen && !twoSidePanelsFit} />
          : <BotSettingsDialog key="settings" bot={bot} overlay={(inspectorOpen || computerOpen || (notificationFeed && notificationsOpen)) && !twoSidePanelsFit} />
      )}
      {computerOpen && bot && !remotePwa && (
        remoteClient ? (
          <RemoteDesktopPanel key={`computer:${bot.id}`} bot={bot} />
        ) : (
          <ComputerPanel
            key={`computer:${bot.id}`}
            bot={bot}
            panelWidth={computerPanelWidth}
            onPanelWidthChange={handleComputerPanelWidthChange}
            onOpenVmWorkspace={openLocalVmWorkspace}
          />
        )
      )}
      {computerOpen && group && !remoteClient && (
        <GroupComputerPanel
          key={`computer:group:${group.id}`}
          groupId={group.id}
          panelWidth={computerPanelWidth}
          onPanelWidthChange={handleComputerPanelWidthChange}
          onOpenVmWorkspace={openLocalVmWorkspace}
        />
      )}
      {shouldMountAppPreviewPanel({ remoteClient, remotePwa }) && <LazyAppPreviewPanel />}
      {pwaSplitPreviewEnabled && pwaSplitPreviewFile && (
        <LazyPwaSplitPreviewPane
          enabled
          manageActive={false}
          botId={bot?.id}
          threadId={shownChat?.threadId ?? bot?.threadId}
        />
      )}
      {desktopCloudChrome && forkPanel && sidebarInline && <LazyForkPanel />}
      {!forkPanel && roomPanelOpen && group && (
        <RoomPanel key={`room:${group.id}`} group={group} overlay={notificationFeed && notificationsOpen && !twoSidePanelsFit} />
      )}
      {!remoteClient && !forkPanel && inspectorOpen && bot && <InspectorPanel key={bot.threadId} bot={bot} />}
      {(remotePwa || !remoteClient) && activityOpen && bot && <ActivityPanel key={`activity:${bot.id}`} bot={bot} />}
      {inboxShown && <InboxPanel />}
      {notificationTray && notificationsOpen && !pwaNotificationsPage && <LazyNotificationsPanel />}
      {notificationTray && !framed && <NotificationRail />}
      {remotePwa && !calendarFocus && !phoneLayout && activeView !== "chat" && activeView !== "mini-apps" && (
        <div className="hidden max-md:block absolute right-3 top-3 z-30">
          <NotificationBell
            bar={PHONE_TOP_BUTTON}
            iconSize={18}
            badgeClassName="-right-1 -top-1 min-w-4 h-4 px-1 text-[10px] font-semibold tabular-nums ring-2 ring-app"
          />
        </div>
      )}
      {remotePwa && (
        <PwaNotificationBanner
          activeView={activeView}
          activeThreadId={bot?.threadId ?? group?.threadId ?? null}
          drawerOpen={drawerOpen}
          onJump={leaveOverlayTabs}
        />
      )}
      </div>
      </div>
      {appSettingsOpen && <SettingsModal />}
      {cloudAddOpened.current && <CloudAddDialog />}
      {desktopCloudChrome && <LazyCloudHowTo />}
      {desktopCloudChrome && <LazyCloudSetup viewer={viewer} welcomeShown={welcomeOnScreen} />}
      {desktopCloudChrome && <LazyWelcomeKeeper viewer={viewer} />}
      {pluginsOpen && (team && viewer?.canSave === false ? <MemberApps /> : <PluginsPanel />)}
      <AppGrantNotice />
      {systemPermissionsOpen && <LazySystemPermissionsModal />}
      {shortcutsOpen && (
        <KeyboardShortcutsModal
          open={shortcutsOpen}
          onClose={() => dispatch({ type: "toggleShortcuts", open: false })}
        />
      )}
      {/* After the modals: same z-50 tier, so DOM order keeps the palette on top. */}
      {desktopCloudChrome && <LazyCommandPalette onOpenChange={setPaletteOpen} />}
      {/* Blink resolves -webkit-app-region in DOM order, so this no-drag twin after the headers cuts the drawer button back out. */}
      {!popout && !calendarFocus && !miniAppRunnerFocus && !(remotePwa && phoneLayout && pwaBottomNav.visible) && <span
        aria-hidden
        data-drawer-button-no-drag
        style={captionChrome.noDragStyle}
        className="pointer-events-none absolute left-3 top-3 size-[30px] md:hidden"
      />}
      </div>
      {pwaBottomNav.visible && (
        <PwaBottomNav
          activeTab={pwaBottomNav.activeTab}
          unreadNotifications={notifUnread}
          onSelectTab={handleSelectPwaTab}
        />
      )}
      {/* Last child on purpose: Blink resolves -webkit-app-region in DOM order, so no-drag buttons must follow every drag region. */}
      {desktopCloudChrome && (
        <LazyWindowCaptionButtons
          visible={capabilities.windowChrome === "win-caption" && Boolean(window.ogb?.windowControls)}
        />
      )}
    </div>
  );
  return (
    <RawPresentation value={interfaceMode === "raw"}>
    {desktopCloudChrome ? (
      <DeferredMiniAppsHost enabled={computerOpen && (!!bot || !!group) && !remoteClient}>
        {shellBody}
      </DeferredMiniAppsHost>
    ) : (
      shellBody
    )}
    </RawPresentation>
  );
}

function Application() {
  const remotePwa = isRemotePwaMode();
  useEffect(() => {
    initAnalytics();
  }, []);
  useEffect(followUnsentSender, []);
  useEffect(followKeptAnswers, []);
  const viewer = useWelcomeViewer();
  return (
    <DesktopCapabilitiesProvider>
      <StoreProvider>
        <PageViewerContext value={viewer}>
          <ThreadRefsProvider>
            <Shell viewer={viewer} />
          </ThreadRefsProvider>
          <NewBotNameHost />
          {shouldMountDesktopCloudChrome({ remotePwa }) && <DesktopAndCloudHosts viewer={viewer} />}
        </PageViewerContext>
      </StoreProvider>
    </DesktopCapabilitiesProvider>
  );
}

export default function App() {
  const ended = useSessionEnded();
  if (ended) return <PairPage initialCode={null} reason={t("pair.sessionEnded")} />;
  if (!shouldMountDesktopRecoveryWrapper({ remotePwa: isRemotePwaMode() }) || !hasPendingWorkspaceRestore()) {
    return <Application />;
  }
  return <LazyWorkspaceBackupRecovery><Application /></LazyWorkspaceBackupRecovery>;
}
