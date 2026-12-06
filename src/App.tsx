import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, Loader2, Menu } from "lucide-react";
import { CLOUD_LINK_SETTINGS, openBot, StoreProvider, useStore } from "@/state/store";
import { nextShortcutBot, shortcutBots, shownBotIds } from "@/lib/sidebar-shortcut-order";
import { useShowThreads } from "@/lib/thread-preferences";
import { useWelcomeViewer } from "@/components/onboarding/WelcomeGate";
import { NewBotNameHost } from "@/components/NewBotName";
import { cloudSignInDue, noEnginesDue, workedEarlier, type WelcomeViewer } from "@/lib/onboarding";
import { ThreadRefsProvider } from "@/components/ThreadRefs";
import { initAnalytics } from "@/lib/analytics";
import { parseComputerHelp } from "@/lib/computer-control";
import { COMPUTER_PANEL_DEFAULT_WIDTH } from "@/components/computer-panel-resize";
import { writeComputerPanelView } from "@/lib/computer-panel-view";
import { useAutoOpenPinnedMiniApp } from "@/components/mini-apps/mini-app-bot-pin";
import { useFilePreviewScope } from "@/lib/file-preview";
import { viewerClosedRelease } from "@/components/computer-takeover";
import { Sidebar } from "@/components/Sidebar";
import { ChatView } from "@/components/ChatView";
import { HandoffExchangeHost } from "@/components/HandoffExchange";
import { GroupView, MemberApps, NoEngines } from "@/components/lazy-views";
import { SIDEBAR_AND_PANEL_FIT, SIDEBAR_INLINE, TWO_SIDE_PANELS_FIT, useMediaQuery } from "@/lib/use-media-query";
import { preloadConnectedApps } from "@/lib/connected-apps";
import {
  ActivityPanel, AnnouncementsPage, BotSettingsDialog, CloudAddDialog, ComputerPanel, FilesView, GroupComputerPanel, InboxPanel, InspectorPanel, KeyboardShortcutsModal, LocalVmWorkspace,
  PluginsPanel, preloadScreens, PublishedAppsPage, PwaMiniAppsView, RemoteAgentSettingsPanel, RemoteDesktopPanel, RoomPanel, SettingsModal, TeamFilesPage, TeamMapPage, TriggersPage,
} from "@/components/lazy-screens";
import {
  DeferredMiniAppsHost,
  DesktopAndCloudHosts,
  LazyAppPreviewPanel,
  LazyCloudEngineSignIn,
  LazyCloudHowTo,
  LazyCloudIntent,
  LazyCloudSetup,
  LazyCloudWelcome,
  LazyCommandPalette,
  LazyConversationShareDialogs,
  LazyEmptyChatShell,
  LazyForkPanel,
  LazyNewLocalFromMenu,
  LazyPlacesRail,
  LazyTeamWelcome,
  LazyWebPanelPage,
  LazyWelcomeKeeper,
  LazyWindowCaptionButtons,
  LazyWindowFrameBar,
  LazyWorkspaceBackupRecovery,
} from "@/components/DesktopAndCloudChrome";
import {
  shouldMountAppPreviewPanel,
  shouldMountDesktopCloudChrome,
  shouldMountDesktopRecoveryWrapper,
  shouldMountPlacesRail,
} from "@/lib/pwa-shell-gate";
import { hasPendingWorkspaceRestore } from "@/lib/workspace-backup-client";
import { useInterfaceMode } from "@/lib/interface-mode";
import { RawPresentation } from "@/lib/raw-presentation";
import { useRoomPanelShown } from "@/lib/room-panel";
import { NotificationBell, NotificationRail, NotificationsPanel } from "@/components/NotificationsPanel";
import { useNotificationFeed } from "@/lib/notification-preferences";
import { PwaNotificationBanner } from "@/components/PwaNotificationBanner";
import { installWebPushSwSync, syncAppBadge, syncPushSubscriptionOnForeground } from "@/lib/web-push";
import { PHONE_TOP_BUTTON } from "@/components/SidebarSimpleTop";
import { UpdateBanner } from "@/components/UpdateBanner";
import { AppNotices } from "@/components/AppNotices";
import { SystemPermissionsModal } from "@/components/SystemPermissionsModal";
import { AppGrantNotice } from "@/components/AppGrantPrompt";
import { BotLimitPopup } from "@/components/BotLimitPopup";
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
import { engineReady } from "@/components/EngineLibrary";
import { t } from "@/lib/i18n";
import { botCycleStep, isFocusComposerShortcut, isNewThreadShortcut, shouldOpenKeyboardShortcuts } from "@/lib/keyboard-shortcuts";
import { isStartFreshShortcut, startFreshRefusal } from "@/lib/start-fresh";
import { effectiveLanguage, useLanguageChoice, usePageLanguage } from "@/lib/language-preference";
import { botUnreadCount, showBrowserUnread, titleWithUnread } from "@/lib/bot-unread";
import { phonePairingSettingsAction, takePhonePairingRequest } from "@/lib/phone-pairing"; import { useConnectLink } from "@/lib/use-connect-link";
import { isSettingsPage } from "@/components/settings/settings-pages";
import { useBotListDrawer } from "@/hooks/use-bot-list-drawer";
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
import { useSessionEnded } from "@/lib/session-ended";
import { PairPage } from "./pair/PairPage";
import { refreshPublishedApps } from "@/lib/own-published-apps";
import { isRemoteClientSession, isRemotePwaMode } from "@/lib/pwa-transport";
import { usePwaViewportVars } from "@/lib/pwa-viewport";
import { MOBILE_DRAWER_TRIGGER_CLASS } from "@/lib/pwa-header-status";
import { api } from "@/state/api";

function Shell({ viewer }: { viewer: WelcomeViewer | null }) {
  usePwaViewportVars();
  const remoteClient = isRemoteClientSession();
  const remotePwa = isRemotePwaMode();
  const { state, dispatch } = useStore();
  useTeamChats(state.config);
  const needsYou = needsYouVersion(state.bots, state.groups, state.notifications);
  useTeamPeopleLoader(state.config, needsYou);
  useInboxLoader(`${inboxVersion(state.bots) ?? ""}|${needsYou}`);
  useEffect(() => { if (!remoteClient) refreshPublishedApps(); }, [remoteClient]);
  const inboxReady = useInboxReady();
  // A Switch AI pick lands once its stopped turn's chat is idle, wherever the person is by then.
  useAiSwitchKeeper({ bots: state.bots, dispatch });
  const showThreads = useShowThreads();
  const { capabilities } = useDesktopCapabilities();
  const captionChrome = useCaptionChrome();
  const unreadCount =
    state.bots.filter((bot) => !bot.hidden).reduce((sum, bot) => sum + botUnreadCount(bot), 0) +
    state.groups.filter((group) => group.unread).length;
  const twoSidePanelsFit = useMediaQuery(TWO_SIDE_PANELS_FIT, true);
  const sidebarAndPanelFit = useMediaQuery(SIDEBAR_AND_PANEL_FIT, true);
  const sidebarInline = useMediaQuery(SIDEBAR_INLINE, false);
  useEffect(() => {
    if (!sidebarInline && state.forkPanel) dispatch({ type: "closeForkPanel" });
  }, [sidebarInline, state.forkPanel, dispatch]);
  useRememberedSidePanel(state, dispatch, { enabled: sidebarInline, inspector: !remoteClient });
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
  useConnectLink(dispatch, Boolean(state.config?.team));
  useExternalChatLinks(state, dispatch); useDesktopNotificationOpens(state, dispatch); useNewBotFromOtherPlace(state.hydrated === true, useCallback(() => dispatch({ type: "newBot" }), [dispatch]));
  usePresence(state, dispatch); useTeamPresence(state);
  usePageLanguage(effectiveLanguage(useLanguageChoice(), state.config?.language), true);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Stays mounted once opened: a Cloud bought in it can arrive after the sheet is closed.
  const cloudAddOpened = useRef(false);
  cloudAddOpened.current ||= Boolean(state.cloudAdd);
  const [localVmWorkspaceBotId, setLocalVmWorkspaceBotId] = useState<string | null>(null);
  const [computerPanelWidth, setComputerPanelWidth] = useState(COMPUTER_PANEL_DEFAULT_WIDTH);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const previousViewRef = useRef(state.activeView);
  const freshPending = useRef(new Set<string>());
  const calendarOriginRef = useRef<"chat" | "web-panel">("chat");
  const loading = loadingLine({ connected: state.connected, hydrated: state.hydrated === true, developer: import.meta.env.DEV });
  const group = state.groups.find((g) => g.id === state.selectedId);
  const chiefStep = useChiefStepOpen();
  const bot = group || chiefStep ? undefined : (state.bots.find((b) => b.id === state.selectedId) ?? state.bots[0]);
  const chatBot = useMemo(() => bot && newChatBot(bot, state.newChat), [bot, state.newChat]);
  useAutoOpenPinnedMiniApp({
    botId: bot?.id,
    activeView: state.activeView,
    hydrated: state.hydrated === true,
    enabled: sidebarInline && !remotePwa && !remoteClient,
    blocked: Boolean(state.appSettingsOpen || state.pluginsOpen || state.settingsOpen || state.forkPanel || localVmWorkspaceBotId),
    computerOpen: state.computerOpen,
    dispatch,
  });
  useFilePreviewScope(bot?.id, chatBot?.threadId ?? bot?.threadId, state.computerOpen);
  // A switch to a conversation still being read keeps the chat on screen until it lands (hooks/use-switch-hold).
  const drawnChat = usePrefetchedSwitch(chatBot);
  useReadAhead(state);
  const shownChat = useSwitchHold(state.activeView === "chat" ? drawnChat : undefined, (id) => state.bots.find((held) => held.id === id)) ?? drawnChat;
  const { open: drawerOpen, show: openDrawer, hide: hideDrawer, noteAction: noteDrawerAction } = useBotListDrawer({ selectedId: state.selectedId, botThread: chatBot?.threadId, groupThread: group?.threadId,
    view: state.activeView, pluginsOpen: state.pluginsOpen, settingsOpen: state.settingsOpen });
  useSwNotificationOpens(state, dispatch, hideDrawer);
  const closeDrawer = useCallback(() => { hideDrawer(); menuButtonRef.current?.focus(); }, [hideDrawer]);
  const notificationFeedPref = useNotificationFeed();
  const notificationFeed = remotePwa || (notificationFeedPref && !remoteClient);
  const interfaceMode = useInterfaceMode();
  const advanced = interfaceMode === "advanced";
  const inboxShown = useInboxPanel().open && inboxReady && interfaceMode !== "raw";
  const roomPanelOpen = useRoomPanelShown({ group, state, simple: !advanced && !remoteClient });
  const sidePanelOpen = (Boolean(bot) && (state.settingsOpen || (!remotePwa && state.computerOpen) || (!remoteClient && state.inspectorOpen) || ((remotePwa || !remoteClient) && state.activityOpen))) || (Boolean(group) && !remoteClient && state.computerOpen) || Boolean(state.forkPanel) || roomPanelOpen || (notificationFeed && state.notificationsOpen) || inboxShown;
  const collapseSidebar = sidePanelOpen && !sidebarAndPanelFit;
  const calendarFocus = state.activeView === "routines" && state.routinesFocus.view === "calendar";
  const miniAppRunnerFocus = state.activeView === "mini-apps" && Boolean(state.requestedMiniAppId);
  const notificationTray = notificationFeed && !calendarFocus;

  // Only engines truly absent, never status checks that could not finish on a busy machine (onboarding.ts).
  const noEngines = noEnginesDue(state);
  const cloudSignIn = cloudSignInDue(viewer, state, (instance) => engineReady(instance) || instance.snapshot.busy === true || (workedEarlier(instance) && instance.snapshot.authenticated !== false));
  const cloudIntent = useCloudIntent();
  const cloudAsk = cloudIntentShown(cloudIntentDue({
    viewer, connected: state.connected, enginesKnown: state.instances.length > 0,
    onboarding: state.config?.onboarding, reopened: false,
  }), cloudIntent);
  const cloudJobWaiting = Boolean(viewer?.cloudHome && viewer.canSave && cloudIntent.pending);
  const welcome = useCloudWelcome();
  const welcomeOnScreen = cloudWelcomeVisible({ viewer, connected: state.connected, enginesKnown: state.instances.length > 0, onboarding: state.config?.onboarding }, welcome)
    && state.activeView === "chat" && !(!remoteClient && localVmWorkspaceBotId);
  const firstRun = cloudFirstRun({ welcome: welcomeOnScreen, intent: cloudAsk, signIn: cloudSignIn || cloudJobWaiting });
  const team = state.config?.team ?? null;
  const invited = invitedToTeam(viewer);
  const teamWelcomeRecord = useTeamWelcomeRecord(team && invited ? team.id : null);
  const teamWelcomeOn = teamWelcomeDue({ team, invited, record: teamWelcomeRecord }) && state.activeView === "chat";
  useSystemPermissionsPrompt({
    enabled: Boolean(state.connected && state.hydrated && !remoteClient && !firstRun && !teamWelcomeOn),
    bot: chatBot ?? bot,
    config: state.config,
    activeView: state.activeView,
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || state.shortcutsOpen) return;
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

      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const bots = shortcutBots(state.bots.filter((b) => !b.hidden), shownBotIds(document.querySelector("[data-sidebar-root]")));
      const step = e.shiftKey ? botCycleStep(e) : null;
      if (isStartFreshShortcut(e)) {
        const selected = state.bots.find((bot) => bot.id === state.selectedId && !bot.hidden);
        if (
          !e.repeat && selected && chatBot && state.activeView === "chat"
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
          const selected = state.bots.find((bot) => bot.id === state.selectedId && !bot.hidden);
          if (!e.repeat && selected && selected.yourAccess !== "view") dispatch({ type: "newTask", botId: selected.id });
        } else {
          dispatch({ type: "newBot" });
        }
      } else if (isNewThreadShortcut(e)) {
        const selected = state.bots.find((bot) => bot.id === state.selectedId && !bot.hidden);
        const supported = state.activeView === "chat"
          && !group && !chiefStep && !firstRun && !(teamWelcomeOn && team)
          && !(!remoteClient && localVmWorkspaceBotId)
          && !state.appSettingsOpen && !state.pluginsOpen && !state.cloudAdd && !paletteOpen
          && selected && selected.yourAccess !== "view";
        if (supported) {
          e.preventDefault();
          if (!e.repeat) dispatch({ type: "newTask", botId: selected.id });
        }
      } else if (/^[1-9]$/.test(e.key)) {
        const target = bots[Number(e.key) - 1];
        if (target) {
          e.preventDefault();
          openBot(dispatch, target, showThreads);
        }
      } else if (step !== null) {
        const next = nextShortcutBot(bots, state.selectedId, step);
        if (next) {
          e.preventDefault();
          openBot(dispatch, next, showThreads);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [state.bots, state.selectedId, state.shortcutsOpen, state.activeView, state.appSettingsOpen, state.pluginsOpen, state.cloudAdd, group, chiefStep, firstRun, teamWelcomeOn, team, remoteClient, localVmWorkspaceBotId, paletteOpen, chatBot, showThreads, dispatch]);

  useReadShownChatOnFocus();
  useEffect(() => {
    if (window.ogb?.setUnreadCount) window.ogb.setUnreadCount(unreadCount);
    else if (remotePwa) {
      document.title = titleWithUnread(document.title, unreadCount);
      syncAppBadge(unreadCount);
    } else {
      showBrowserUnread(unreadCount);
    }
  }, [unreadCount, remotePwa]);

  useEffect(() => {
    if (!remotePwa) return;
    const stopSwSync = installWebPushSwSync();
    // Defer foreground Web Push subscription verification past initial paint so iOS standalone boot
    // does not overlap PushManager/SW IPC with hydration and DPoP signing.
    const bootTimer = setTimeout(() => {
      void syncPushSubscriptionOnForeground();
    }, 2_500);
    const resync = () => {
      if (document.visibilityState === "visible") void syncPushSubscriptionOnForeground();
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
    if (!state.connected || remotePwa) return;
    void preloadConnectedApps(false, true).catch(() => {}); // a background read: a reconnect is nobody using a Cloud home
  }, [state.connected, remotePwa]);
  useUsageSnapshot();

  useEffect(() => preloadScreens(), []);

  useEffect(() => {
    if (state.activeView === "routines" && previousViewRef.current !== "routines") {
      calendarOriginRef.current = previousViewRef.current === "web-panel" ? "web-panel" : "chat";
    }
    previousViewRef.current = state.activeView;
  }, [state.activeView]);

  useEffect(() => {
    if (
      localVmWorkspaceBotId &&
      (state.activeView !== "chat" || state.selectedId !== localVmWorkspaceBotId)
    ) {
      setLocalVmWorkspaceBotId(null);
    }
  }, [localVmWorkspaceBotId, state.activeView, state.selectedId]);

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
    if (calendarOriginRef.current === "web-panel" && state.webPanelId) {
      dispatch({ type: "showWebPanel", id: state.webPanelId });
      return;
    }
    dispatch({ type: "select", id: state.selectedId });
  }, [dispatch, state.selectedId, state.webPanelId]);
  const openCalendarRoom = useCallback((id: string) => {
    dispatch({ type: "select", id });
  }, [dispatch]);

  const blockingModalOpen =
    paletteOpen ||
    state.settingsOpen ||
    state.computerOpen ||
    state.inspectorOpen ||
    state.activityOpen ||
    state.appSettingsOpen ||
    state.pluginsOpen;
  const nativeViewOverlayOpen = drawerOpen || blockingModalOpen;
  const drawerSwipe = useMobileDrawerSwipe({
    enabled: !sidebarInline && !calendarFocus && !blockingModalOpen,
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
  // The sidebar is on screen, so its update button is too. In Simple that button is the one; the top bar leaves its own out.
  const sidebarShown = !calendarFocus && (sidebarInline || drawerOpen);
  const strips = <>
    <UpdateBanner sidebarIndicator={framed || sidebarShown} />
    <CloudAsleepStrip />
    <LiveConnectionStrip connected={state.connected} hydrated={state.hydrated === true} cachedHydrated={state.cachedHydrated === true} />
    <CloudSendStrip cloudHome={state.config?.cloudHome === true} />
    <HomeLine />
    <AppNotices quiet={paletteOpen || drawerOpen || Boolean(localVmWorkspaceBotId)} viewer={viewer} />
  </>;
  const shellBody = (
    <div data-look="app" data-interface-mode={interfaceMode} data-raw-mac-frame={interfaceMode === "raw" && framed && capabilities.windowChrome === "mac-inset" ? "" : undefined} className={cn("flex h-full flex-col", framed && "bg-frame")} onClickCapture={drawerOpen ? noteDrawerAction : undefined} onKeyDownCapture={drawerOpen ? noteDrawerAction : undefined}>
      {desktopCloudChrome && <LazyWindowFrameBar notifications={notificationTray} sidebarUpdate={!advanced && sidebarShown} />}
      <BotLimitPopup />
      {desktopCloudChrome && <LazyConversationShareDialogs />}
      {!framed && strips}
      <div className="relative flex min-h-0 flex-1 overflow-x-clip" {...drawerSwipe.touchHandlers}>
      {!calendarFocus && !miniAppRunnerFocus && <button
        type="button"
        ref={menuButtonRef}
        aria-label={t("app.openBotList")}
        aria-expanded={drawerOpen}
        onClick={openDrawer}
        className={MOBILE_DRAWER_TRIGGER_CLASS}
      >
        <Menu size={18} className="max-md:hidden" />
        <ChevronLeft size={20} aria-hidden="true" className="hidden max-md:block" />
      </button>}
      {!calendarFocus && (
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
      {desktopCloudChrome && <LazyNewLocalFromMenu />}
      {/* A framed window shows the app, its sidebar and the chat or page, in a rounded card under the top bar and beside
          the window's rail: its top corners and its bottom-left corner are round, and it runs to the window's right and
          bottom edges. */}
      <div data-window-card={framed ? "" : undefined}
        className={framed ? "relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-t-[12px] rounded-bl-[12px] bg-app" : "contents"}>
      {framed && strips}
      <div className={framed ? "relative flex min-h-0 flex-1 overflow-x-clip" : "contents"}>
      {!calendarFocus && <Sidebar
        collapseToIcons={collapseSidebar}
        open={drawerOpen}
        onClose={closeDrawer}
        dragProgress={drawerSwipe.dragProgress}
      />}
      <div
        key={state.activeView !== "chat" ? state.activeView : !remoteClient && localVmWorkspaceBotId ? `vm:${localVmWorkspaceBotId}` : teamWelcomeOn && team ? "team-welcome" : firstRun ? `first-run:${firstRun}` : chiefStep ? "chief-step" : group ? `group:${group.id}` : bot ? `bot:${bot.id}` : noEngines ? "no-engines" : "loading"}
        className="flex h-full min-h-0 min-w-0 flex-1 animate-view-enter"
      >
      {state.activeView === "team-map" ? (
        <TeamMapPage />
      ) : state.activeView === "mini-apps" ? (
        <PwaMiniAppsView />
      ) : state.activeView === "files" ? (
        <FilesView />
      ) : state.activeView === "web-panel" ? (
        <LazyWebPanelPage />
      ) : !remoteClient && state.activeView === "published-apps" ? (
        <PublishedAppsPage />
      ) : state.activeView === "announcements" ? (
        <AnnouncementsPage />
      ) : state.activeView === "team-files" && state.config?.team ? (
        <TeamFilesPage />
      ) : state.activeView === "routines" ? (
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
          <div className="w-full max-w-md"><ChatNotice notice={state.notice} /></div>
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
      {state.settingsOpen && bot && (
        remoteClient
          ? <RemoteAgentSettingsPanel bot={bot} overlay={state.computerOpen && !twoSidePanelsFit} />
          : <BotSettingsDialog key="settings" bot={bot} overlay={(state.inspectorOpen || state.computerOpen || (notificationFeed && state.notificationsOpen)) && !twoSidePanelsFit} />
      )}
      {state.computerOpen && bot && !remotePwa && (
        remoteClient ? (
          <RemoteDesktopPanel key={`computer:${bot.id}`} bot={bot} />
        ) : (
          <ComputerPanel
            key={`computer:${bot.id}`}
            bot={bot}
            panelWidth={computerPanelWidth}
            onPanelWidthChange={setComputerPanelWidth}
            onOpenVmWorkspace={openLocalVmWorkspace}
          />
        )
      )}
      {state.computerOpen && group && !remoteClient && (
        <GroupComputerPanel
          key={`computer:group:${group.id}`}
          groupId={group.id}
          panelWidth={computerPanelWidth}
          onPanelWidthChange={setComputerPanelWidth}
          onOpenVmWorkspace={openLocalVmWorkspace}
        />
      )}
      {shouldMountAppPreviewPanel({ remoteClient, remotePwa }) && <LazyAppPreviewPanel />}
      {desktopCloudChrome && state.forkPanel && sidebarInline && <LazyForkPanel />}
      {!state.forkPanel && roomPanelOpen && group && (
        <RoomPanel key={`room:${group.id}`} group={group} overlay={notificationFeed && state.notificationsOpen && !twoSidePanelsFit} />
      )}
      {!remoteClient && !state.forkPanel && state.inspectorOpen && bot && <InspectorPanel key={bot.threadId} bot={bot} />}
      {(remotePwa || !remoteClient) && state.activityOpen && bot && <ActivityPanel key={`activity:${bot.id}`} bot={bot} />}
      {inboxShown && <InboxPanel />}
      {notificationTray && state.notificationsOpen && <NotificationsPanel />}
      {notificationTray && !framed && <NotificationRail />}
      {remotePwa && !calendarFocus && state.activeView !== "chat" && state.activeView !== "mini-apps" && (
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
          activeView={state.activeView}
          activeThreadId={bot?.threadId ?? group?.threadId ?? null}
          drawerOpen={drawerOpen}
          onJump={hideDrawer}
        />
      )}
      </div>
      </div>
      {state.appSettingsOpen && <SettingsModal />}
      {cloudAddOpened.current && <CloudAddDialog />}
      {desktopCloudChrome && <LazyCloudHowTo />}
      {desktopCloudChrome && <LazyCloudSetup viewer={viewer} welcomeShown={welcomeOnScreen} />}
      {desktopCloudChrome && <LazyWelcomeKeeper viewer={viewer} />}
      {state.pluginsOpen && (team && viewer?.canSave === false ? <MemberApps /> : <PluginsPanel />)}
      <AppGrantNotice />
      <SystemPermissionsModal />
      {state.shortcutsOpen && (
        <KeyboardShortcutsModal
          open={state.shortcutsOpen}
          onClose={() => dispatch({ type: "toggleShortcuts", open: false })}
        />
      )}
      {/* After the modals: same z-50 tier, so DOM order keeps the palette on top. */}
      {desktopCloudChrome && <LazyCommandPalette onOpenChange={setPaletteOpen} />}
      {/* Blink resolves -webkit-app-region in DOM order, so this no-drag twin after the headers cuts the drawer button back out. */}
      {!calendarFocus && !miniAppRunnerFocus && <span
        aria-hidden
        data-drawer-button-no-drag
        style={captionChrome.noDragStyle}
        className="pointer-events-none absolute left-3 top-3 size-[30px] md:hidden"
      />}
      </div>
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
      <DeferredMiniAppsHost enabled={state.computerOpen && (!!bot || !!group) && !remoteClient}>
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
  const viewer = useWelcomeViewer();
  return (
    <DesktopCapabilitiesProvider>
      <StoreProvider>
        <ThreadRefsProvider>
          <Shell viewer={viewer} />
        </ThreadRefsProvider>
        <NewBotNameHost />
        {shouldMountDesktopCloudChrome({ remotePwa }) && <DesktopAndCloudHosts viewer={viewer} />}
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
