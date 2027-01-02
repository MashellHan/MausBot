import { createAdaptiveScheduler } from "@/lib/adaptive-poll";
import { boatCapableEngine, cloudEngineOf } from "@/lib/remote-desktop";
import { canWorkOnCloud } from "../../shared/cloud-computer";
import { viewerTargetId } from "../../shared/desktop-viewer";
import { Switch } from "./SettingsPrimitives";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { waitForLocalVmReady } from "@/lib/local-vm-readiness";
import { ChevronDown, Columns2, Globe, Hand, Loader2, Maximize2, Monitor, Moon, Power, X } from "lucide-react";
import { api, ApiError, currentTaskBot, useStore, type Bot, type BotSettingsSection, type ConfigStatus } from "@/state/store";
import { setAdvancedMode, useAdvancedMode } from "@/lib/interface-mode";
import { ComputerPanelInfoTab } from "./ComputerPanelInfoTab";
import { effectivePlace, isComputerPlace, liveScreenTool, personPin, placeLabelKey, placeOffered } from "@/lib/place";
import { useLiveToolIds } from "@/hooks/use-live-tool-ids";
import { toolStepLabel } from "@/lib/tool-step-label";
import type { CloudBackend } from "../../shared/wire";
import { KeyRow } from "./keys/KeyRow"; import { openKeySettings } from "./keys/key-focus";
import { cn } from "@/lib/cn";
import { useCaptionChrome } from "@/components/DesktopCapabilities";
import { usePageVisible } from "@/lib/page-visible";
import { listenLiveFrames } from "@/lib/live-events";
import { CloudScreenPreview } from "./CloudScreenPreview"; import { ResetCloudComputerButton } from "./ResetCloudComputerButton"; import { CloudComputerRecoveryRow } from "./CloudComputerRecovery";
import { isActiveTurnRefusal, isRemoteScreenshotContention } from "@/lib/remote-desktop";
import { SimpleVpsChoices } from "./SimpleVpsChoices"; import { placeManagedBy, SharedComputersWorksGrid, worksOnChoices, worksOnHintKey, worksOnSelected } from "./WorksOnGrid";
import { useBotSharedComputers, type SharedComputerItem } from "@/lib/shared-computers";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { RoutinesSection } from "./bot-settings/RoutinesSection";
import { BotOverviewIntro } from "./BotOverviewIntro";
import { BotOverviewDocuments } from "./BotOverviewDocuments";
import { CollapsibleBrowserLogins } from "./bot-panel/browser-logins";
import { openBotSettings } from "./bot-panel/panel-link";
import { renderAdvancedWorks } from "./ComputerWorksAdvanced";
import { AndroidDevicePanel, useAndroidUsbDevices } from "./AndroidDevicePanel";
import { BrowserPanel } from "./BrowserPanel";
import { usePanelPage, type PanelPage } from "@/lib/page-open";
import { usePanelFileRequest, type PanelFilePreview } from "@/lib/file-preview";
const DataPanel = lazy(() => import("./data/DataPanel").then((module) => ({ default: module.DataPanel })));
const loadLiveDesktop = () => import("./LiveDesktop").then((module) => ({ default: module.LiveDesktop }));
const LiveDesktop = lazy(loadLiveDesktop);
import { browserAvailable, browserUnavailableReason, builtInBrowserEnabled, usbPhoneTakeoverEnabled } from "@/lib/feature-flags";
import { transitionComputerControlLease, type ComputerControlAction } from "@/lib/computer-control";
import { computerControlSnapshotSchema, openProviderDesktop, useComputerTakeover } from "./computer-takeover";
import { SignInBanner } from "./SignInRequestCard";
import { FullScreenButton } from "./FullScreenButton"; import { LocalScreenPreview } from "./LocalScreenPreview";
import { LinuxLocalControl } from "./LinuxLocalControl";
import { MacLocalControl } from "./MacLocalControl"; import { WindowsLocalControl } from "./WindowsLocalControl";
import { LocalComputerAutoWarning } from "./LocalComputerAutoWarning";
import {
  busyBoatView,
  instanceSupportsLocalComputer,
  localComputerDisabledReason,
  localComputerSelectable,
  pageOnRemoteServer,
  persistedComputerSelectionMatches,
  isReadyBoatState,
  resolveBoatPanelAction,
  shouldPollCloudPreview,
  type LocalVmStatus,
  type VpsComputerStatus,
} from "@/lib/local-computer";
import { computerTabLiveIndicator, moveBetweenTabs, PANEL_TABS, panelTabProps, revealSelectedTab, scrollTabsWithWheel, TAB_PANEL_FOCUS, tabPanelProps, useAndroidTabFallback } from "./computer-panel-tabs";
import { COMPUTER_PANEL_ID, releaseComputerPanelFocus, useComputerPanelEntry } from "@/lib/computer-panel-focus";
import { COMPUTER_PANEL_DEFAULT_WIDTH, PANEL_MIN_WIDTH, useComputerPanelResize } from "./computer-panel-resize";
import { PanelLeftResizeHandle } from "./PanelLeftResizeHandle";
import { PanelBotSettingsButton, SimplePanelHeading } from "./ComputerPanelHeading";
import { takeComputerPanelBrowserView, useComputerPanelViewRequests } from "@/lib/computer-panel-focus";
import {
  computerPanelTabs,
  resolveComputerPanelView,
  useComputerPanelViewRequest,
  writeComputerPanelView,
  type ComputerPanelView,
} from "@/lib/computer-panel-view";
import { initialBotPanelView } from "./mini-apps/mini-app-bot-pin"; import { useComputerPanelSectionExpanded } from "@/lib/computer-panel-prefs";
import { approvalModeFor } from "../../shared/approval-mode";
import { localComputerName, localPlaceLabel, openPlaceAction, panelCloudRefusal, placeBlocked, placeFacts, placeHasIssue, placeViewFor, usePlaceSeat, worksOnSimpleLabel } from "@/lib/place-view"; import { isRemotePwaMode } from "@/lib/pwa-transport";
import type { PlaceActionId, PlaceFacts, PlaceView } from "../../shared/place-view";
import { t } from "@/lib/i18n";
import { LocalizedPanelError, panelErrorText } from "@/lib/computer-messages";

type Phase =
  | "checking"
  | "unconfigured"
  | "starting"
  | "busy-boat"
  | "ready"
  | "vm"
  | "vm-unavailable"
  | "vps-unconfigured"
  | "vps-incompatible"
  | "vps-stopped"
  | "local"
  | "local-unavailable"
  | "auto-unavailable"
  | "team-boat"
  | "show-ready-boat"
  | "show-sleeping-boat"
  | "show-pending-boat"
  | "cloud-new"
  | "cloud-asleep"
  | "browser"
  | "off"
  | "error";

export function ComputerPanel({ bot: profileBot, onOpenVmWorkspace, panelWidth: sharedPanelWidth, onPanelWidthChange, focusScopeId, viewScopeId, defaultView, showBotSettings = true, groupTarget, ariaLabel }: {
  bot: Bot; onOpenVmWorkspace?: (botId: string) => void; panelWidth?: number; onPanelWidthChange?: (width: number) => void;
  focusScopeId?: string; viewScopeId?: string; defaultView?: ComputerPanelView; showBotSettings?: boolean; groupTarget?: ReactNode; ariaLabel?: string;
}) {
  const { dragProps } = useCaptionChrome();
  const { panelWidth, panelMaxWidth, resizing, separatorRef, separatorWidth, onSeparatorKeyDown, onResizeStart, onResizeMove, onResizeEnd } = useComputerPanelResize({ defaultWidth: COMPUTER_PANEL_DEFAULT_WIDTH, width: sharedPanelWidth, onWidthChange: onPanelWidthChange });
  const { state, dispatch, flushBotPatches } = useStore();
  const liveTask = profileBot.tasks?.find((task) => task.threadId === profileBot.threadId);
  const livePlace = effectivePlace(profileBot, liveTask);
  const livePin = personPin(liveTask);
  const threadBot = currentTaskBot(profileBot);
  const connectionKey = `${profileBot.id}:${profileBot.threadId}:${livePlace}:${profileBot.cloudBackend ?? "box"}:${threadBot.modelSelection.instanceId}`;
  const [autoSurface, setAutoSurface] = useState<{ key: string; surface: Bot["computer"] } | null>(null);
  const autoSurfaceCurrent = autoSurface?.key === connectionKey;
  const surfaceReady = livePlace !== "auto" || autoSurfaceCurrent;
  const bot = { ...threadBot, computer: livePlace === "auto"
    ? autoSurfaceCurrent ? autoSurface.surface : undefined : livePlace };
  const viewerConnectionKey = `${bot.id}:${bot.threadId}:${bot.computer}:${bot.cloudBackend ?? "box"}`;
  const viewerConnection = useRef(viewerConnectionKey);
  viewerConnection.current = viewerConnectionKey;
  const desktopJoin = useRef<AbortController | null>(null);
  useEffect(() => () => desktopJoin.current?.abort(), [viewerConnectionKey]);
  const liveTools = useLiveToolIds(bot.messages, bot);
  const activeScreen = liveScreenTool(bot.messages, liveTools, livePlace);
  const threadPath = useCallback((suffix: string) =>
    `/api/bots/${profileBot.id}/${suffix}?threadId=${encodeURIComponent(profileBot.threadId)}`,
  [profileBot.id, profileBot.threadId]);
  const canManageCloud = profileBot.computer === "cloud" && livePlace === "cloud";
  const canManageVm = profileBot.computer === "vm" && livePlace === "vm";
  const { capabilities, ready: capabilitiesReady } = useDesktopCapabilities();
  const localAvailable = capabilities.localComputer.available;
  const isLinux = capabilities.host.platform === "linux";
  const peerConfig = bot.peerId ? state.peerConfigs?.[bot.peerId] : undefined;
  const effectiveConfig = peerConfig ?? state.config, effectiveInstances = (bot.peerId ? state.peerInstances?.[bot.peerId] : undefined) ?? state.instances;
  const providerSupportsLocal = instanceSupportsLocalComputer(effectiveInstances, bot);
  const localSelectable = placeOffered("local", effectiveConfig) && localComputerSelectable({ capabilities, providerSupportsLocal });
  const [localAutoWarningTarget, setLocalAutoWarningTarget] = useState<string | null>(null);
  const localDisabledReason = localComputerDisabledReason({ capabilities, providerSupportsLocal });
  const placeSeat = usePlaceSeat(effectiveConfig, capabilities);
  const [phase, setPhase] = useState<Phase>("checking");
  const [persistedComputerSelection, setPersistedComputerSelection] = useState<{
    botId: string;
    computer: Bot["computer"];
    cloudBackend: CloudBackend;
    section: string;
  } | null>(null);
  const [resolvedComputerSelection, setResolvedComputerSelection] = useState<{
    botId: string;
    threadId: string;
    computer: Bot["computer"];
    cloudBackend: CloudBackend;
  } | null>(null);
  const [teamComputer, setTeamComputer] = useState<{
    id: string; name: string; botId: string; section: string;
  } | null>(null);
  const cloudBackend = bot.cloudBackend ?? "box";
  const computerSelectionPersisted = Boolean(
    persistedComputerSelection
      && persistedComputerSelection.botId === bot.id
      && persistedComputerSelection.computer === profileBot.computer
      && persistedComputerSelection.cloudBackend === cloudBackend
      && persistedComputerSelection.section === (bot.section?.trim() ?? ""),
  );
  const computerStatusCurrent = Boolean(
    resolvedComputerSelection
      && resolvedComputerSelection.botId === bot.id
      && resolvedComputerSelection.threadId === bot.threadId
      && resolvedComputerSelection.computer === bot.computer
      && resolvedComputerSelection.cloudBackend === cloudBackend,
  );
  const currentTeamComputer = computerStatusCurrent && livePlace === "auto" && cloudBackend === "box"
    && teamComputer?.botId === bot.id && teamComputer.section === (bot.section?.trim() ?? "")
    ? teamComputer : null;
  const cloudPreviewReady = computerStatusCurrent && shouldPollCloudPreview({
    computer: bot.computer,
    cloudBackend,
    phase,
    botId: bot.id,
    resolvedBotId: resolvedComputerSelection?.botId ?? null,
    resolvedComputer: resolvedComputerSelection?.computer ?? null,
    resolvedCloudBackend: resolvedComputerSelection?.cloudBackend ?? null,
  });
  const updateComputerSelection = useCallback((patch: {
    computer?: Bot["computer"] | null; sharedComputerId?: string | null; sharedComputerName?: string | null; cloudBackend?: CloudBackend; browser?: boolean; acknowledgeLocalAuto?: boolean;
  }) => {
    // Clear in the same render as the optimistic profile change; the resolving effect waits for its PATCH.
    setResolvedComputerSelection(null);
    setTeamComputer(null);
    setPhase("checking");
    dispatch({ type: "updateBot", botId: bot.id, patch });
  }, [bot.id, dispatch]);
  useEffect(() => {
    let alive = true;
    setPersistedComputerSelection(null);
    void flushBotPatches(bot.id).then((persistedBot) => {
      if (!alive) return;
      if (persistedBot && !persistedComputerSelectionMatches({
        computer: profileBot.computer,
        cloudBackend,
        persistedBot,
      })) return;
      if (persistedBot && (persistedBot.section?.trim() ?? "") !== (bot.section?.trim() ?? "")) return;
      setPersistedComputerSelection({
        botId: bot.id,
        computer: profileBot.computer,
        cloudBackend,
        section: bot.section?.trim() ?? "",
      });
    });
    return () => {
      alive = false;
    };
  }, [bot.id, profileBot.computer, bot.section, cloudBackend, flushBotPatches]);
  const [boatState, setBoatState] = useState<string | null>(null);
  const [polledFrame, setPolledFrame] = useState<{ png: string; mime: string } | null>(null);
  const [previewError, setPreviewError] = useState<Error | string | null>(null);
  const [previewRefreshing, setPreviewRefreshing] = useState(false);
  const [previewRetry, setPreviewRetry] = useState(0);
  const [vmFrame, setVmFrame] = useState<string | null>(null);
  const [vmStatus, setVmStatus] = useState<LocalVmStatus | null>(null);
  const [vpsStatus, setVpsStatus] = useState<VpsComputerStatus | null>(null);
  const [localFrame, setLocalFrame] = useState<string | null>(null);
  const [pending, setPending] = useState<
    "join" | "sleep" | "provision" | "vps-replace" | "vm-start" | "vm-create" | "vm-recreate" | "vm-delete" | null
  >(null);
  const [controlPending, setControlPending] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [error, setError] = useState<Error | string | null>(null);
  const [computerExpanded, setComputerExpanded] = useComputerPanelSectionExpanded("screen");
  const [worksExpanded, setWorksExpanded] = useComputerPanelSectionExpanded("works");
  const [requestedApp, setRequestedApp] = useState<{ id: string; nonce: number }>();
  const errorText = panelErrorText(error);
  const advanced = useAdvancedMode();
  const focusId = focusScopeId ?? profileBot.id;
  const viewId = viewScopeId ?? bot.id;
  const [storedPanelView, setPanelView] = useState<ComputerPanelView>(() =>
    takeComputerPanelBrowserView(bot.id) ? "browser" : initialBotPanelView(viewId, bot.id, defaultView, isRemotePwaMode()));
  const requestedDataResult = state.dataResultFocus?.botId === bot.id ? state.dataResultFocus : undefined;
  const [dataRequest, setDataRequest] = useState<{ id: string; requestId: number }>();
  const androidStatus = useAndroidUsbDevices(usbPhoneTakeoverEnabled(state.config));
  const androidConnected = androidStatus.devices.length > 0;
  const panelTabs = computerPanelTabs({ advanced, androidConnected });
  const panelView = resolveComputerPanelView(storedPanelView, { advanced, androidConnected });
  const tabListRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (tabListRef.current) revealSelectedTab(tabListRef.current); }, [panelView, advanced, androidConnected, separatorWidth]);
  const panelRef = useComputerPanelEntry(focusId, panelView);
  const browserCanTurnOn = browserAvailable(state.config) || state.config?.browserEngine?.installable === true;
  const browserEnabled = builtInBrowserEnabled(state.config) && bot.browser !== false && browserCanTurnOn;
  const [retry, setRetry] = useState(0);
  const [boatKeyShown, setBoatKeyShown] = useState(false);
  // Auto is the server's decision: never guess host-vs-cloud from desktop capabilities.
  useEffect(() => {
    if (livePlace !== "auto" || !computerSelectionPersisted) return;
    const controller = new AbortController();
    setAutoSurface(null);
    void api(threadPath("computer"), { signal: controller.signal }).then((status) => {
      if (controller.signal.aborted) return;
      const surface = status.surface;
      setAutoSurface({ key: connectionKey, surface:
        surface === "cloud" || surface === "vm" || surface === "local" || surface === "browser" || surface === "off"
          ? surface : undefined });
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      setError(cause instanceof Error ? cause : String(cause));
      setPhase("error");
    });
    return () => controller.abort();
  }, [connectionKey, livePlace, computerSelectionPersisted, threadPath, retry]);
  const vmResumable = phase === "vm-unavailable" && vmStatus?.resumable === true;
  const vmReadinessAttempts = useRef(0);
  const vmActionController = useRef<AbortController | null>(null);
  useEffect(() => {
    if (vmActionController.current?.signal.aborted) {
      vmActionController.current = null;
      setPending(null);
    }
    return () => { vmActionController.current?.abort(); };
  }, [bot.id, bot.threadId, bot.computer, panelView]);
  const selectedInstance = state.instances.find(
    (instance) => instance.instanceId === bot.modelSelection.instanceId,
  );
  const explicitPanelView = useRef(false);
  const selectPanelView = (view: ComputerPanelView) => {
    explicitPanelView.current = true;
    setPanelView(view);
    writeComputerPanelView(viewId, view);
  };
  useComputerPanelViewRequest(bot.id, panelRef, explicitPanelView, setPanelView);
  const [filePreview, setFilePreview] = useState<PanelFilePreview | null>(null);
  usePanelFileRequest(bot.id, bot.threadId, (file) => {
    explicitPanelView.current = true;
    setPanelView("files");
    setFilePreview(file);
  });
  useEffect(() => {
    setFilePreview((file) => file && (panelView !== "files" || file.botId !== bot.id || file.message.threadId !== bot.threadId) ? null : file);
  }, [bot.id, bot.threadId, panelView]);

  const chooseTab = (view: ComputerPanelView) => {
    if (view === "browser") setError(null);
    selectPanelView(view);
  };
  useComputerPanelViewRequests(bot.id, chooseTab);

  const previousPanelTarget = useRef<string | null>(null);
  // Excludes the model and Auto's resolved surface: neither may move the tab.
  const panelTargetKey = `${profileBot.id}:${profileBot.threadId}:${livePlace}:${profileBot.cloudBackend ?? "box"}`;
  useEffect(() => {
    const previous = previousPanelTarget.current;
    const browserHome = advanced && bot.computer === "browser" && browserEnabled;
    if (previous === null) {
      previousPanelTarget.current = panelTargetKey;
      explicitPanelView.current = true;

      return;
    }
    if (previous === panelTargetKey && (explicitPanelView.current || !browserHome)) return;
    if (previous !== panelTargetKey) explicitPanelView.current = false;
    previousPanelTarget.current = panelTargetKey;
    setPanelView(browserHome ? "browser" : "computer");
  }, [panelTargetKey, bot.id, bot.computer, browserEnabled, advanced]);

  useEffect(() => {
    if (!requestedDataResult || requestedDataResult.consumed) return;
    explicitPanelView.current = true;
    setDataRequest(requestedDataResult);
    setPanelView("data");
    writeComputerPanelView(bot.id, "data");
    dispatch({ type: "dataResultFocusConsumed", requestId: requestedDataResult.requestId });
  }, [bot.id, dispatch, requestedDataResult]);

  const requestedSignIn = state.signInFocus?.botId === bot.id ? state.signInFocus : undefined;
  const [signInRequest, setSignInRequest] = useState<{ url: string; site: string; nonce: number }>();
  // A published page's Open (usePageOpener): this bot's browser shows, with the page in a new tab.
  const [pageRequest, setPageRequest] = useState<PanelPage>();
  usePanelPage(bot.id, (page) => { selectPanelView("browser"); setPageRequest(page); });
  useEffect(() => {
    if (!requestedSignIn || requestedSignIn.consumed) return;
    const view = requestedSignIn.place === "browser" ? "browser" : "computer";
    explicitPanelView.current = true;
    setPanelView(view);
    writeComputerPanelView(bot.id, view);
    if (view === "browser") setSignInRequest({ url: requestedSignIn.url, site: requestedSignIn.site, nonce: requestedSignIn.requestId });
    dispatch({ type: "signInFocusConsumed", requestId: requestedSignIn.requestId });
  }, [bot.id, dispatch, requestedSignIn]);

  useEffect(() => {
    let alive = true;
    const dv = window.ogb?.desktopViewer;
    if (dv?.currentState) {
      void dv
        .currentState()
        .then((s) => {
          if (alive) setViewerOpen(s.open && s.contextId === bot.id);
        })
        .catch(() => {});
    }
    const off = dv?.onState((viewer) => {
      if (viewer.contextId === bot.id) setViewerOpen(viewer.open);
    });
    return () => {
      alive = false;
      off?.();
    };
  }, [bot.id]);

  useAndroidTabFallback(bot.id, androidStatus, setPanelView);
  useEffect(() => {
    vmReadinessAttempts.current = 0;
  }, [bot.id, bot.computer]);
  const vmSupported = Boolean(
    selectedInstance?.snapshot.state === "available" &&
      selectedInstance.capabilities?.computerMcp,
  );
  const cloudSupported = canWorkOnCloud(cloudEngineOf(selectedInstance));
  const botRoutines = state.routines
    .filter((routine) => routine.botId === bot.id)
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity));
  const cloudRoutineReady = Boolean(
    state.config?.box.configured &&
      boatCapableEngine(state.instances, bot.modelSelection.instanceId)?.snapshot.state === "available",
  );
  useEffect(() => {
    if (panelView !== "computer") return;
    let alive = true;
    setResolvedComputerSelection(null);
    setTeamComputer(null);
    setPhase("checking");
    setPolledFrame(null);
    setPreviewError(null);
    setVmFrame(null);
    setVmStatus(null);
    setVpsStatus(null);
    setLocalFrame(null);
    setError(null);
    // The selection may be optimistic: never let it choose a provider until the PATCH confirms server state.
    if (!computerSelectionPersisted || !surfaceReady) return;
    if (bot.computer === undefined) {
      setPhase("auto-unavailable");
      return;
    }

    if (bot.computer === "off") {
      setPhase("off");
      return;
    }
    if (bot.computer === "browser") {
      setPhase("browser");
      return;
    }
    if (bot.computer === "local") {
      if (!providerSupportsLocal) {
        setError(new LocalizedPanelError("computer.err.localEngine"));
      }
      setPhase(capabilitiesReady && localAvailable && providerSupportsLocal ? "local" : "local-unavailable");
      setResolvedComputerSelection({ botId: bot.id, threadId: bot.threadId, computer: bot.computer, cloudBackend });
      return;
    }
    if (bot.computer === "vm") {
      if (!vmSupported) {
        setError(new LocalizedPanelError("computer.err.vmEngine"));
        setPhase("vm-unavailable");
        return;
      }
      let retryTimer: number | undefined;
      api(threadPath("local-computer"))
        .then((rawStatus) => {
          if (!alive) return;
          const status: LocalVmStatus = rawStatus;
          setResolvedComputerSelection({ botId: bot.id, threadId: bot.threadId, computer: bot.computer, cloudBackend });
          setVmStatus(status);
          if (status.ready) {
            vmReadinessAttempts.current = 0;
            setPhase("vm");
          } else if (
            status.container === "running" &&
            status.imageMatches &&
            status.managed &&
            status.network === "loopback" &&
            status.security === "hardened" &&
            status.persistence === "durable" &&
            !status.desktopReady &&
            vmReadinessAttempts.current < 15
          ) {
            vmReadinessAttempts.current += 1;
            setError(null);
            setPhase("checking");
            retryTimer = window.setTimeout(() => setRetry((n) => n + 1), 2000);
          }
          else {
            const canCreateHere =
              status.mode === "per-bot" &&
              status.container === "missing" &&
              status.image &&
              status.create_supported;
            setError(canCreateHere || status.resumable ? null : new LocalizedPanelError(
              "computer.err.vmOpenSettings", status.problem, "computer.err.vmNotReady",
            ));
            setPhase("vm-unavailable");
          }
        })
        .catch((e) => {
          if (!alive) return;
          setError(e.message);
          setPhase("vm-unavailable");
        });
      return () => {
        alive = false;
        if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      };
    }
    if (bot.computer === "cloud" && !cloudSupported) {
      setPhase("error");
      return;
    }
    if (bot.computer !== "cloud" && !capabilitiesReady) return;
    if (cloudBackend === "vps") {
      api(threadPath("computer"))
        .then((rawStatus) => {
          if (!alive) return;
          const status: VpsComputerStatus = rawStatus;
          setVpsStatus(status);
          setResolvedComputerSelection({
            botId: bot.id,
            threadId: bot.threadId,
            computer: bot.computer,
            cloudBackend,
          });
          if (!status.configured) {
            setError(new LocalizedPanelError("computer.err.vpsAlias"));
            setPhase("vps-unconfigured");
            return;
          }
          if (status.ready) {
            setBoatState(status.container ?? null);
            setPhase("ready");
            return;
          }
          if (status.managed && status.container !== "missing" && !status.imageMatches) {
            setError(status.problem);
            setPhase("vps-incompatible");
            return;
          }
          if (canManageCloud) {
            setPhase("starting");
            return api(`/api/bots/${bot.id}/computer/provision`, { method: "POST" }).then((result) => {
              if (!alive) return;
              setBoatState(result.container ?? null);
              if (result.ready) {
                setResolvedComputerSelection({
                  botId: bot.id,
                  threadId: bot.threadId,
                  computer: bot.computer,
                  cloudBackend,
                });
                setPhase("ready");
              }
              else {
                setError(result.problem ?? new LocalizedPanelError("computer.err.vpsNotReady"));
                setPhase("error");
              }
            });
          }
          setBoatState(status.container ?? null);
          setError(
            bot.autoStartVps
              ? new LocalizedPanelError("computer.err.vpsAuto", status.problem, "computer.err.vpsNoContainer")
              : new LocalizedPanelError("computer.err.vpsManual", status.problem, "computer.err.vpsNoContainer"),
          );
          setPhase(status.container === "stopped" ? "vps-stopped" : "vps-unconfigured");
        })
        .catch((e) => {
          if (!alive) return;
          setError(e.message);
          setPhase("error");
        });
      return () => {
        alive = false;
      };
    }
    // Opening the panel only looks: it never creates or wakes a Boat.
    api(threadPath("computer"))
      .then((status) => {
        if (!alive) return;
        const action = resolveBoatPanelAction({
          computer: livePlace === "cloud" ? "cloud" : undefined,
          configured: Boolean(status.configured),
          boatState: typeof status.box?.state === "string" ? status.box.state : null,
          canUseCloud: cloudSupported,
          autoLocal: false,
          teamComputer: typeof status.teamComputer?.id === "string" && typeof status.teamComputer?.name === "string",
          busy: profileBot.busy,
        });
        setResolvedComputerSelection({
          botId: bot.id,
          threadId: bot.threadId,
          computer: bot.computer,
          cloudBackend,
        });
        if (!status.configured && bot.computer === "cloud" && !status.teamComputer) {
          setPhase("unconfigured");
          return;
        }
        if (action === "team-boat") {
          setTeamComputer({ id: status.teamComputer.id, name: status.teamComputer.name,
            botId: bot.id, section: bot.section?.trim() ?? "" });
          setBoatState(typeof status.box?.state === "string" ? status.box.state : status.configured ? "missing" : "unavailable");
          setError(typeof status.problem === "string" ? status.problem : null);
          setPhase("team-boat");
          return;
        }
        if (action === "attach-ready-boat" || (bot.computer === "cloud" && action === "show-ready-boat")) {
          setBoatState(typeof status.box?.state === "string" ? status.box.state : null);
          setPhase("ready");
          return;
        }
        setBoatState(typeof status.box?.state === "string" ? status.box.state : null);
        setPhase(action);
      })
      .catch((e) => {
        if (!alive) return;
        setError(e.message);
        setPhase("error");
      });
    return () => {
      alive = false;
    };
  }, [
    bot.id,
    bot.threadId,
    bot.computer,
    bot.section,
    bot.autoStartVps, bot.vpsAlias,
    cloudBackend,
    retry,
    capabilitiesReady,
    localSelectable,
    isLinux,
    providerSupportsLocal,
    selectedInstance?.driverKind,
    vmSupported,
    cloudSupported,
    state.config?.vps?.sshAlias,
    panelView,
    computerSelectionPersisted,
    surfaceReady,
    canManageCloud,
    livePlace,
    threadPath,
  ]);

  const pageVisible = usePageVisible();
  useEffect(() => {
    if (phase !== "busy-boat" || !pageVisible) return;
    let alive = true;
    const check = () => {
      if (!profileBot.busy && livePlace === "cloud") {
        setRetry((n) => n + 1);
        return;
      }
      api(threadPath("computer"), { background: true })
        .then((status) => {
          if (!alive) return;
          const state = typeof status.box?.state === "string" ? status.box.state : null;
          setBoatState(state);
          if (isReadyBoatState(state)) setPhase("ready");
        })
        .catch(() => {});
    };
    const timer = window.setInterval(check, 5_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [phase, threadPath, profileBot.busy, livePlace, pageVisible]);

  const control = state.computerControl[bot.id] ?? { held: false, helpReason: null };
  const liveTarget = !computerStatusCurrent ? null
    : phase === "vm" && vmStatus?.viewer_url && vmStatus.target_key ? viewerTargetId({ key: vmStatus.target_key })
      : cloudPreviewReady && cloudBackend === "vps" ? `vps/${bot.id}` : null;
  const requestControl = useCallback(async (action: ComputerControlAction, controlLeaseId?: string) => {
    const snap = computerControlSnapshotSchema.parse(await api(threadPath("computer/control"), {
      method: "POST",
      body: JSON.stringify({ action, ...(controlLeaseId ? { controlLeaseId } : {}), ...(liveTarget ? { target: liveTarget } : {}) }),
    }));
    dispatch({
      type: "computerControl",
      botId: bot.id,
      held: snap.held === true,
      helpReason: snap.helpReason,
      help: snap.help,
    });
    return snap;
  }, [bot.id, dispatch, threadPath, liveTarget]);
  const takeover = useComputerTakeover({
    botId: bot.id, session: `${viewerConnectionKey}:${panelView}`, held: control.held, request: requestControl,
    viewerClose: liveTarget?.startsWith("vps/") ? threadPath("computer/viewer-close") : null,
  });
  const liveHere = takeover.here && Boolean(liveTarget);
  useEffect(() => { if (liveTarget) void loadLiveDesktop(); }, [liveTarget]);

  const lastLiveAt = useRef(0);
  const previewBusy = useRef(bot.busy);
  const previewReschedule = useRef<(() => void) | null>(null);
  useEffect(() => { previewBusy.current = bot.busy; previewReschedule.current?.(); }, [bot.busy]);
  useEffect(() => {
    lastLiveAt.current = 0;
    if (panelView !== "computer" || !computerExpanded || !cloudPreviewReady) return;
    return listenLiveFrames({ screens: true,
      onFrame: (frame) => {
        if (frame.kind !== "screen" || frame.botId !== bot.id || frame.threadId !== bot.threadId) return;
        lastLiveAt.current = Date.now();
        setPolledFrame({ png: frame.png, mime: frame.mime ?? "image/png" });
        setPreviewError(null);
        setPreviewRefreshing(false);
      },
    });
  }, [panelView, computerExpanded, cloudPreviewReady, bot.id, bot.threadId]);

  useEffect(() => {
    if (panelView !== "computer" || !computerExpanded || !cloudPreviewReady || viewerOpen || liveHere || !pageVisible || pending || controlPending) return;
    let inFlight = false;
    let lastAttemptAt = -Infinity;
    let retryDelay: number | null = null;
    let contentionSince: number | null = null;
    const controller = new AbortController();
    setPreviewError(null);
    setPreviewRefreshing(true);
    const nextWait = () => Math.max(lastAttemptAt + (retryDelay ?? (previewBusy.current ? 4000 : 30_000)) - Date.now(), previewBusy.current ? lastLiveAt.current + 10_000 - Date.now() : 0);
    const scheduler = createAdaptiveScheduler(nextWait, () => void shoot());
    const schedule = () => { if (!controller.signal.aborted && !inFlight) scheduler.schedule(); };
    previewReschedule.current = schedule;
    const shoot = async () => {
      if (inFlight || controller.signal.aborted) return;
      if (nextWait() > 0) { schedule(); return; }
      inFlight = true;
      retryDelay = null;
      const startedAt = Date.now();
      try {
        const { png, format } = await api(threadPath("computer/screenshot"), {
          method: "POST",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]),
        });
        if (!controller.signal.aborted && lastLiveAt.current <= startedAt) {
          if (typeof png !== "string" || !png.trim()) throw new LocalizedPanelError("computer.err.emptyFrame");
          setPolledFrame({ png, mime: format === "jpeg" ? "image/jpeg" : "image/png" });
          setPreviewError(null);
          setPreviewRefreshing(false);
          contentionSince = null;
        }
      } catch (e) {
        if (!controller.signal.aborted && lastLiveAt.current <= startedAt) {
          if (e instanceof ApiError && isRemoteScreenshotContention(e)) {
            retryDelay = 1000;
            contentionSince ??= Date.now();
            const prolonged = Date.now() - contentionSince >= 10_000;
            setPreviewError(prolonged ? e : null);
            setPreviewRefreshing(!prolonged);
          } else {
            contentionSince = null;
            setPreviewRefreshing(false);
            setPreviewError(e instanceof Error && e.name === "TimeoutError"
              ? new LocalizedPanelError("computer.err.frameTimeout")
              : e instanceof Error ? e : new LocalizedPanelError("computer.err.screenUnavailable"));
          }
        }
      } finally {
        inFlight = false;
        lastAttemptAt = Date.now();
        schedule();
      }
    };
    void shoot();
    return () => { if (previewReschedule.current === schedule) previewReschedule.current = null; controller.abort(); scheduler.cancel(); };
  }, [panelView, computerExpanded, cloudPreviewReady, threadPath, cloudBackend, viewerOpen, liveHere, pageVisible, pending, controlPending, previewRetry]);

  useEffect(() => {
    if (panelView !== "computer" || !computerExpanded || phase !== "vm" || !computerStatusCurrent || viewerOpen || liveHere || !pageVisible) return;
    const controller = new AbortController();
    let inFlight = false;
    let lastAttemptAt = -Infinity;
    let retryDelay: number | null = null;
    let initialAttempt = true;
    const shoot = async () => {
      if (inFlight || controller.signal.aborted) return;
      if (Date.now() - lastAttemptAt < (retryDelay ?? (bot.busy ? 3000 : 30_000))) return;
      inFlight = true;
      retryDelay = null;
      try {
        const { image } = await api(threadPath("local-computer/screenshot"), { method: "POST", signal: controller.signal });
        if (!controller.signal.aborted && typeof image === "string") {
          setVmFrame(image);
          setPreviewError(null);
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          retryDelay = 5000;
          if (initialAttempt) setError(e instanceof Error ? e.message : String(e));
          else setPreviewError(e instanceof Error ? e : new LocalizedPanelError("computer.err.screenUnavailable"));
        }
      } finally {
        inFlight = false;
        initialAttempt = false;
        lastAttemptAt = Date.now();
      }
    };
    void shoot();
    const timer = window.setInterval(() => void shoot(), bot.busy ? 3000 : 30_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [panelView, computerExpanded, phase, computerStatusCurrent, threadPath, viewerOpen, liveHere, pageVisible, bot.busy, setError, setPreviewError, setVmFrame]);

  // The first capture attempt is what makes macOS show the Screen Recording prompt (no reliable pre-grant on macOS
  // 15+), so repeated empty frames mean denied.
  const [localMisses, setLocalMisses] = useState(0);
  useEffect(() => {
    if (panelView !== "computer" || !computerExpanded || phase !== "local" || !computerStatusCurrent || !window.ogb || isLinux || !pageVisible) return;
    let alive = true;
    setLocalMisses(0);
    const shoot = async () => {
      try {
        const url = await window.ogb!.screenFrame();
        if (alive && url) setLocalFrame(url);
        else if (alive) setLocalMisses((n) => n + 1);
      } catch {
        if (alive) setLocalMisses((n) => n + 1);
      }
    };
    void shoot();
    const timer = setInterval(shoot, bot.busy ? 3000 : 30_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [panelView, computerExpanded, phase, computerStatusCurrent, isLinux, pageVisible, bot.busy, bot.id, bot.threadId]);

  const frameSrc = !computerStatusCurrent ? null :
    phase === "vm"
      ? vmFrame
      : phase === "local" && !isLinux
      ? localFrame
      : cloudPreviewReady || (bot.computer === "cloud" && phase === "starting")
        ? polledFrame && `data:${polledFrame.mime};base64,${polledFrame.png}`
        : null;
  const previewOpensDesktop = Boolean(frameSrc && (liveTarget || cloudPreviewReady));

  const signInHelp = control.help ?? null;
  const signInAsker = signInHelp ? state.bots.find((candidate) => candidate.id === signInHelp.botId)?.name ?? bot.name : bot.name;
  useEffect(() => {
    let alive = true;
    api(threadPath("computer/control"))
      .then((raw) => {
        if (!alive) return;
        const snap = computerControlSnapshotSchema.parse(raw);
        dispatch({
          type: "computerControl",
          botId: bot.id,
          held: snap.held === true,
          helpReason: snap.helpReason,
          help: snap.help,
        });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot.id, threadPath]);

  const setNativeBrowserControl = useCallback(async (): Promise<boolean> => true, []);

  const transitionControl = useCallback(async (action: ComputerControlAction) => {
    // Security: every computer surface must gate Electron's direct browser host; the server hold is bot-wide, and a
    // shell-capable agent could otherwise bypass the server proxy while the person drives.
    return transitionComputerControlLease({
      action,
      syncNativeBrowser: panelView !== "browser",
      requestControl,
      setNativeBrowserControl,
    });
  }, [panelView, requestControl, setNativeBrowserControl]);

  const controlAction = useCallback(async (action: ComputerControlAction): Promise<boolean> => {
    setControlPending(true);
    setError(null);
    try {
      await transitionControl(action);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setControlPending(false);
    }
  }, [transitionControl]);

  const bannerTakesControl = Boolean(signInHelp && signInHelp.place !== "browser" && signInHelp.place !== "local" &&
    (cloudPreviewReady || phase === "vm" || currentTeamComputer));
  const signInBanner = (take?: () => void) => signInHelp && (
    <SignInBanner
      help={signInHelp}
      askerName={signInAsker}
      takeControl={take && { onClick: take, disabled: controlPending || pending === "join", pending: pending === "join" }}
      onError={setError}
    />
  );

  const openDesktop = async () => {
    const controller = new AbortController();
    desktopJoin.current = controller;
    const ownsConnection = () => !controller.signal.aborted && viewerConnection.current === viewerConnectionKey;
    setPending("join");
    setControlPending(true);
    setError(null);
    try {
      await openProviderDesktop({
        botId: bot.id, title: t("computer.viewerTitle", { name: bot.name }), request: requestControl,
        join: (signal) => api(threadPath("computer/join"), { method: "POST", signal: AbortSignal.any([controller.signal, signal]) }),
        current: ownsConnection,
      });
    } catch (e) {
      if (ownsConnection()) setError(e instanceof Error ? e : String(e));
    } finally {
      if (desktopJoin.current === controller) {
        desktopJoin.current = null;
        setPending(null);
        setControlPending(false);
      }
    }
  };

  const takeBlocked = pending === "join" || (phase === "vm" && !liveTarget);
  const takeControl = async (expand = false) => {
    if (!liveTarget) return cloudPreviewReady ? openDesktop() : undefined;
    if (takeover.here) return takeover.setExpanded(expand || takeover.expanded);
    setControlPending(true);
    setError(null);
    try {
      await takeover.take(expand);
    } catch (cause) {
      setError(cause instanceof Error ? cause : String(cause));
    } finally {
      setControlPending(false);
    }
  };

  const handBack = async () => {
    setError(null);
    void window.ogb?.desktopViewer?.close(bot.id);
    await takeover.handBack().catch((cause) => setError(cause instanceof Error ? cause : String(cause)));
  };

  const run = (kind: "sleep" | "provision") => {
    setPending(kind);
    setError(null);
    api(`/api/bots/${bot.id}/computer/${kind}`, { method: "POST" })
      .then((result) => {
        if (kind === "provision") {
          setBoatState(result.container ?? null);
          if (result.ready) {
            if (bot.computer === "cloud") {
              setResolvedComputerSelection({ botId: bot.id, threadId: bot.threadId, computer: bot.computer, cloudBackend });
            }
            setPhase("ready");
          }
          else {
            setError(result.problem ?? new LocalizedPanelError("computer.err.vpsNotReady"));
            setPhase("error");
          }
        }
        if (kind === "sleep") {
          setResolvedComputerSelection(null);
          setBoatState(cloudBackend === "vps" ? "stopped" : "archived");
          if (cloudBackend === "vps") setPhase("vps-stopped");
          else setPhase(canManageCloud ? "cloud-asleep" : "show-sleeping-boat");
        }
      })
      .catch((e) => {
        setError(e.message);
      })
      .finally(() => setPending(null));
  };

  const startCloudComputer = () => {
    setPending("provision");
    setError(null);
    setPhase("starting");
    api(`/api/bots/${bot.id}/computer/provision`, { method: "POST" })
      .then((result) => {
        setBoatState(result.state ?? null);
        setResolvedComputerSelection({ botId: bot.id, threadId: bot.threadId, computer: bot.computer, cloudBackend });
        setPhase("ready");
      })
      .catch((e) => {
        if (isActiveTurnRefusal(e)) {
          setPhase("busy-boat");
          return;
        }
        setError(e.message);
        setPhase("error");
      })
      .finally(() => setPending(null));
  };

  const runVmAction = async (action: "vm-start" | "vm-create" | "vm-recreate" | "vm-delete") => {
    if (
      (action === "vm-recreate" || action === "vm-delete") &&
      !window.confirm(
        action === "vm-delete"
          ? t("computer.confirm.deleteVm", { name: bot.name })
          : t("computer.confirm.replaceVm", { name: bot.name }),
      )
    ) return;
    if (vmActionController.current) return;
    const controller = new AbortController();
    vmActionController.current = controller;
    setPending(action);
    setError(null);
    vmReadinessAttempts.current = 0;
    try {
      if (action === "vm-recreate" || action === "vm-delete") {
        await api(`/api/bots/${bot.id}/local-computer/remove`, {
          method: "POST",
          body: "{}",
          signal: controller.signal,
        });
      }
      if (action !== "vm-delete") {
        const lifecyclePath = action === "vm-start" && vmStatus?.mode !== "per-bot"
          ? "/api/local-computer/start"
          : `/api/bots/${bot.id}/local-computer/${action === "vm-start" ? "start" : "run"}`;
        const started: LocalVmStatus = await api(lifecyclePath, {
          method: "POST",
          body: "{}",
          signal: controller.signal,
        });
        const status = await waitForLocalVmReady(started, () => api(threadPath("local-computer"), { signal: controller.signal }), controller.signal);
        if (!status.ready) throw new Error(status.problem ?? t("computer.err.vmNotReady"));
        setVmStatus(status);
        setPhase("vm");
      } else {
        setVmStatus((current) => current ? { ...current, container: "missing", ready: false } : current);
        setPhase("vm-unavailable");
      }
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(e instanceof Error ? e.message : String(e));
      setPhase("vm-unavailable");
    } finally {
      if (vmActionController.current === controller && !controller.signal.aborted) {
        vmActionController.current = null;
        setPending(null);
        setRetry((n) => n + 1);
      }
    }
  };

  const replaceVpsComputer = async () => {
    if (!window.confirm(t("computer.confirm.replaceVps", { name: bot.name }))) return;
    setPending("vps-replace");
    setError(null);
    try {
      await api(`/api/bots/${bot.id}/computer/remove`, { method: "POST", body: "{}" });
      const result: VpsComputerStatus = await api(`/api/bots/${bot.id}/computer/provision`, {
        method: "POST",
        body: "{}",
      });
      setVpsStatus(result);
      setBoatState(result.container ?? null);
      if (result.ready && bot.computer === "cloud") {
        setResolvedComputerSelection({ botId: bot.id, threadId: bot.threadId, computer: bot.computer, cloudBackend });
      }
      setPhase(result.ready ? "ready" : "error");
      if (!result.ready) setError(result.problem ?? new LocalizedPanelError("computer.err.vpsReplaceNotReady"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPhase("error");
    } finally {
      setPending(null);
      setRetry((n) => n + 1);
    }
  };

  const openVmSettings = () => {
    window.sessionStorage.setItem("openmausbot.settings.section", "computer");
    dispatch({ type: "toggleAppSettings", open: true });
  };

  const openConnectionSettings = () => dispatch(openKeySettings("vps"));
  const vpsPhase = computerStatusCurrent && (phase === "vps-unconfigured" || phase === "vps-stopped" || phase === "vps-incompatible");
  const canProvisionVps = computerStatusCurrent && canManageCloud && (phase === "vps-stopped" || (phase === "vps-unconfigured" && Boolean(vpsStatus?.configured)));
  const canReplaceVps = computerStatusCurrent && canManageCloud && phase === "vps-incompatible" && Boolean(vpsStatus?.managed);

  const [browserTurningOn, setBrowserTurningOn] = useState(false);
  const turnOnBrowser = async () => {
    if (browserTurningOn) return;
    setBrowserTurningOn(true);
    setError(null);
    try {
      if (!builtInBrowserEnabled(state.config)) {
        const config: ConfigStatus = await api("/api/config", {
          method: "PATCH",
          body: JSON.stringify({ features: { browser: true } }),
        });
        dispatch({ type: "configStatus", config });
      }
      if (profileBot.browser === false) dispatch({ type: "updateBot", botId: profileBot.id, patch: { browser: true } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.experimental.error"));
    } finally {
      setBrowserTurningOn(false);
    }
  };

  const turnOffBrowser = () => {
    setError(null);
    dispatch({ type: "updateBot", botId: profileBot.id, patch: { browser: false } });
  };
  const browserSwitchRow = (
    <div data-testid="browser-switch-row" className="mb-3 flex items-center gap-3 rounded-xl bg-card px-3 py-2.5">
      <Globe size={15} className="shrink-0 text-ink-secondary" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-ink">{t("computer.browserSwitch.title", { name: bot.name })}</div>
        {!browserCanTurnOn && <div className="text-[12px] text-ink-secondary">{browserUnavailableReason(state.config)}</div>}
      </div>
      <Switch
        checked={browserEnabled}
        disabled={browserTurningOn || (!browserEnabled && !browserCanTurnOn)}
        aria-label={t("computer.browserSwitch.title", { name: bot.name })}
        onClick={() => (browserEnabled ? turnOffBrowser() : void turnOnBrowser())}
      />
    </div>
  );

  const managedPolicy = state.config?.managedPolicy;
  const busyBoat = busyBoatView(boatState, profileBot.busy === true);
  const cloudComputer: PlaceFacts["computer"] = !computerStatusCurrent || livePlace !== "cloud" || cloudBackend !== "box" ? undefined
    : phase === "starting" ? "starting"
      : phase === "busy-boat" ? (busyBoat.spinner ? "starting" : busyBoat.line === "computer.cloud.asleep" ? "asleep" : "none")
        : phase === "ready" ? "on"
          : boatState === "archived" || boatState === "stopped" ? "asleep" : undefined;
  const hostName = bot.peerId ? (localComputerName(peerConfig) ?? bot.peerName) : localComputerName(state.config);
  const viewOf = (place: PlaceFacts["place"], refusal?: PlaceFacts["refusal"]): PlaceView => placeViewFor({
    ...placeFacts({
      bot, place, seat: placeSeat, config: effectiveConfig, instances: effectiveInstances,
      local: { ready: localSelectable, reason: localDisabledReason ?? t("computer.unavailableLocal"), ...(hostName ? { computer: hostName } : {}) },
      ...(place === "cloud" ? { computer: cloudComputer } : {}),
      ...(place === "auto" && currentTeamComputer ? { teamComputer: currentTeamComputer.name } : {}),
    }),
    ...(refusal ? { refusal } : {}),
  });
  const cloudRefused = bot.computer === "cloud" && cloudBackend === "box" && phase === "error" && error && !(error instanceof LocalizedPanelError)
    ? panelCloudRefusal(error, errorText ?? "", effectiveConfig?.box?.included === true) : undefined;
  const cloudView = viewOf("cloud", cloudRefused);
  const autoView = viewOf("auto");
  const browserMissing = phase === "browser" && browserEnabled && viewOf("browser").state === "browser-unavailable";
  const { computers: sharedComputers, summaryLine: sharedSummaryLine } = useBotSharedComputers(profileBot, panelView === "computer");
  const localHidden = pageOnRemoteServer(capabilities);
  const placeOptions = worksOnChoices(effectiveConfig, capabilities).map(([mode, labelKey, descriptionKey, Icon]) => {
    const selected = worksOnSelected(mode, profileBot.computer, capabilities, profileBot.sharedComputerId);
    const managedBy = placeManagedBy(mode, profileBot.cloudBackend, managedPolicy);
    const view = mode === null ? autoView : mode === "cloud" ? cloudView : viewOf(mode);
    const disabled = Boolean(managedBy) || placeBlocked(view);
    const issue = !managedBy && placeHasIssue(view);
    const unavailableTitle = managedBy ?? (issue ? view.line : mode === "browser" ? t("computer.browserOnlyTitle") : undefined);
    const label = mode === "local" ? localPlaceLabel(hostName) : undefined;
    return { mode, labelKey, label, descriptionKey, Icon, simpleLabel: worksOnSimpleLabel(mode ?? undefined, capabilities.host.platform, hostName), selected, managedBy, disabled, unavailableTitle, view, issue };
  });
  const worksOnView = placeOptions.find(({ selected }) => selected)?.view ?? autoView;
  const worksSummaryLine = sharedSummaryLine ?? worksOnView.line;
  const runPlaceAction = (id: PlaceActionId) => {
    if (id === "start" || id === "wake") return startCloudComputer();
    if (id === "try-again") return setRetry((n) => n + 1);
    if (id === "turn-on-browser") return void turnOnBrowser();
    if (id === "open-vm-settings") return openVmSettings();
    openPlaceAction(id, { botId: profileBot.id, threadId: profileBot.threadId }, dispatch);
  };
  const panelOffers = (id: PlaceActionId | undefined): id is PlaceActionId => Boolean(id) && id !== "watch" && id !== "open-computer-panel"
    && ((id !== "start" && id !== "wake") || (canManageCloud && !profileBot.busy));
  const placeActionButton = (view: PlaceView, className = "mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover") =>
    view.action && panelOffers(view.action.id) ? (
      <button type="button" data-testid="place-action" onClick={() => runPlaceAction(view.action!.id)} className={className}>
        {view.action.label}
      </button>
    ) : null;
  const selectPlace = (mode: (typeof placeOptions)[number]["mode"]) => {
    if (!profileBot.sharedComputerId && ((mode === null && profileBot.computer === undefined) || mode === profileBot.computer)) return;
    const clearShared = profileBot.sharedComputerId ? { sharedComputerId: null } : {};
    if (mode === "local" && approvalModeFor(profileBot) === "auto") setLocalAutoWarningTarget(bot.id);
    else updateComputerSelection(mode === "browser" ? { computer: mode, browser: true, ...clearShared } : { computer: mode, ...clearShared });
  };
  const selectSharedComputer = (computer: SharedComputerItem) => { if (profileBot.sharedComputerId !== computer.id) updateComputerSelection({ sharedComputerId: computer.id, sharedComputerName: computer.name, computer: null }); };
  const unpinToWorksOn = () => {
    if (profileBot.computer === "local" && localHidden) updateComputerSelection({ computer: null });
    dispatch({ type: "updateTask", botId: profileBot.id, threadId: profileBot.threadId, patch: { surface: null } });
  };
  const heldPin = livePin && profileBot.computer !== "off" && livePin !== profileBot.computer ? livePin : undefined;

  const tabClass = (active: boolean) => cn(
    "flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-[13px] transition-colors @max-[28rem]/paneltabs:[&>svg]:hidden @max-[22rem]/paneltabs:px-2",
    active ? "bg-raised text-ink shadow-sm" : "text-ink-secondary hover:text-ink",
  );

  const leavePanel = (toSettings?: { section?: BotSettingsSection }) => {
    releaseComputerPanelFocus(panelRef.current, bot.id);
    dispatch({ type: "toggleComputer", open: false });
    if (toSettings) dispatch({ type: "toggleSettings", open: true, ...toSettings });
  };

  const emptyState = {
    checking: t("computer.phase.checking"),
    starting: cloudBackend === "vps" ? t("computer.phase.starting") : cloudView.line,
    "busy-boat": cloudView.line,
    unconfigured: cloudView.line,
    "auto-unavailable": autoView.line,
    "team-boat": autoView.line,
    "show-ready-boat": t("computer.phase.showReadyBoat"),
    "show-sleeping-boat": t("computer.phase.showSleepingBoat"),
    "show-pending-boat": t("computer.phase.showPendingBoat"),
    "cloud-new": cloudView.line,
    "cloud-asleep": cloudView.line,
    "vps-unconfigured": t("computer.phase.vpsUnconfigured"),
    "vps-incompatible": t("computer.phase.vpsIncompatible"),
    "vps-stopped": t("computer.phase.vpsStopped"),
    "local-unavailable": localDisabledReason ?? t("computer.phase.localUnavailable"),
    "vm-unavailable": t("computer.phase.vmUnavailable"),
    browser: viewOf("browser").line,
    off: viewOf("off").line,
    error: bot.computer === "cloud" && (cloudRefused || placeBlocked(cloudView)) ? cloudView.line : t("computer.phase.error"),
  } satisfies Record<Exclude<Phase, "ready" | "local" | "vm">, string>;
  const screenSummary = errorText ? t("computer.phase.error")
    : control.held ? t(phase === "vm" && !takeover.here ? "canvasComputers.inUseTitle" : "computer.inControl")
      : signInHelp?.place !== "browser" && signInHelp ? t("signIn.title")
        : phase === "ready" || phase === "vm" || phase === "local" ? worksOnView.line : emptyState[phase];

  const tabStrip = (
    <div ref={tabListRef} className={cn(advanced ? "mx-9" : "max-w-full", "flex min-w-0 touch-pan-x gap-0.5 overflow-x-auto whitespace-nowrap rounded-full bg-inset p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden")} data-tour="computer-tabs" data-testid="computer-tabs" role="tablist" aria-label={t("computer.tabsAria")} onWheel={scrollTabsWithWheel} onKeyDown={(event) => moveBetweenTabs(event, panelTabs, chooseTab)}>
      {panelTabs.map((view) => {
        const { Icon, label, tour } = PANEL_TABS[view];
        const live = computerTabLiveIndicator(view, activeScreen, signInHelp?.place);
        return (
          <button key={view} type="button" data-tour={tour} {...panelTabProps(view, view === panelView)} title={live ? `${t(label)} · ${live.reason}` : t(label)} onClick={() => chooseTab(view)} className={tabClass(view === panelView)}>
            <Icon size={13} /> {t(label)}
            {live && <span className="size-1.5 animate-pulse rounded-full bg-success" role="img" aria-label={live.reason} title={live.reason} data-testid={live.id} />}
          </button>
        );
      })}
    </div>
  );

  return (
    <>
    <aside
      id={COMPUTER_PANEL_ID}
      className={cn(
        "animate-panel-in relative flex h-full shrink-0 flex-col border-l border-hairline/40 bg-panel",
        "max-2xl:absolute max-2xl:inset-y-0 max-2xl:right-0 max-2xl:z-40",
      )}
      ref={panelRef} data-computer-panel aria-label={ariaLabel} style={{ width: panelWidth, maxWidth: panelMaxWidth }}
    >
      <PanelLeftResizeHandle
        separatorRef={separatorRef}
        minWidth={Math.min(PANEL_MIN_WIDTH, panelMaxWidth)}
        maxWidth={panelMaxWidth}
        valueNow={separatorWidth ?? undefined}
        resizing={resizing}
        onKeyDown={onSeparatorKeyDown}
        onPointerDown={onResizeStart}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeEnd}
        onPointerCancel={onResizeEnd}
      />
      {/* ml-1.5 keeps the drag region clear of the resize handle: a later drag region in the DOM wins. */}
      <div {...dragProps} className="@container/paneltabs ml-1.5 py-2.5 pl-2.5 pr-4">
        <div className={cn("relative flex min-h-7 items-center", advanced ? "justify-center" : "gap-2")}>
          {advanced && showBotSettings && <PanelBotSettingsButton onClick={() => leavePanel({ section: "access" })} />}
          {!advanced && <SimplePanelHeading botName={bot.name} view={panelView} onChoose={chooseTab} onPanel={() => leavePanel({})} />}
          {advanced ? tabStrip : <div className="flex min-w-0 flex-1 justify-center">{tabStrip}</div>}
          <button data-computer-panel-close onClick={() => leavePanel()} aria-label={t("computer.close")} title={t("computer.close")}
            className={cn("rounded-md p-1 text-ink-secondary hover:bg-control hover:text-ink", advanced ? "absolute right-0 top-1/2 -translate-y-1/2" : "shrink-0")}>
            <X size={18} />
          </button>
        </div>
      </div>
      {groupTarget}

      {panelView === "routines" ? (
        <div {...tabPanelProps("routines")} className={cn("min-h-0 flex-1 overflow-y-auto px-4 pb-4", TAB_PANEL_FOCUS)}>
          <RoutinesSection key={bot.id} bot={bot} routines={botRoutines} runs={state.routineRuns} defaultRunOn={cloudRoutineReady ? "cloud" : "maus"} />
        </div>
      ) : panelView === "browser" && browserEnabled ? (
        <div {...tabPanelProps("browser")} className={cn("flex min-h-0 flex-1 flex-col px-4 pb-4", TAB_PANEL_FOCUS)}>
          {browserSwitchRow}
          {activeScreen?.place === "browser" && <div data-browser-live-status className="-mt-1 mb-2.5 flex items-center gap-2 rounded-lg border border-success/25 bg-success/8 px-3 py-1.5 text-[12px] text-ink"><span className="size-1.5 shrink-0 animate-pulse rounded-full bg-success" aria-hidden="true" /><span className="min-w-0 truncate">{t("place.live")} · {toolStepLabel(activeScreen.tool)}</span></div>}
          {signInHelp?.place === "browser" && <div className="-mt-1 mb-3">{signInBanner()}</div>}
          <BrowserPanel bot={bot} signIn={signInRequest} page={pageRequest} />
          {errorText && (
            <div role="alert" className="mt-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">
              {errorText}
            </div>
          )}
        </div>
      ) : panelView === "browser" ? (
        <div {...tabPanelProps("browser")} className={cn("flex-1 overflow-y-auto px-5 pb-5", TAB_PANEL_FOCUS)} data-testid="browser-off">
          {browserSwitchRow}
          <div className="mt-2 flex flex-col items-center gap-3 rounded-xl bg-card px-6 py-8 text-center">
            <Globe size={22} className="text-ink-secondary" aria-hidden="true" />
            <div className="text-[14px] font-medium text-ink">{t("computer.browserOff.title")}</div>
            <p className="text-[12px] leading-5 text-ink-secondary">
              {browserCanTurnOn ? t("computer.browserOff.body", { name: bot.name }) : browserUnavailableReason(state.config)}
            </p>
            {errorText && (
              <div role="alert" className="w-full rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">
                {errorText}
              </div>
            )}
          </div>
        </div>
      ) : panelView === "data" ? (
        <div {...tabPanelProps("data")} className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", TAB_PANEL_FOCUS)}>
          <Suspense fallback={<div className="flex flex-1 items-center justify-center text-[13px] text-ink-secondary" role="status">{t("data.loading")}</div>}>
            <DataPanel key={bot.id} bot={bot} requestedCard={dataRequest} />
          </Suspense>
        </div>
      ) : panelView === "files" || (!isRemotePwaMode() && panelView === "mini-apps") ? (
        <ComputerPanelInfoTab view={panelView} bot={bot} filePreview={filePreview} onPreviewClose={() => setFilePreview(null)} requestedApp={requestedApp} allowBotPin={!groupTarget} />
      ) : panelView === "android" && androidConnected ? (
        <div {...tabPanelProps("android")} className={cn("flex-1 overflow-y-auto px-4 pt-2", TAB_PANEL_FOCUS)}>
          <AndroidDevicePanel status={androidStatus} serverPhones={usbPhoneTakeoverEnabled(state.config)} />
        </div>
      ) : (
      <div {...tabPanelProps("computer")} className={cn("@container/botoverview flex-1 overflow-y-auto px-5 pb-5", TAB_PANEL_FOCUS)}>
        <BotOverviewDocuments key={bot.id} bot={profileBot} intro={<BotOverviewIntro bot={bot} routines={botRoutines} runs={state.routineRuns} defaultRunOn={cloudRoutineReady ? "cloud" : "maus"}
          onOpenApps={(id) => { setRequestedApp((current) => id ? { id, nonce: (current?.nonce ?? 0) + 1 } : undefined); selectPanelView("mini-apps"); }}
          onOpenThreads={() => { releaseComputerPanelFocus(panelRef.current, bot.id); dispatch({ type: "toggleComputer", open: false }); openBotSettings(dispatch, "history", { botId: bot.id, page: "threads" }); }} />}>
        <section className="mt-6 border-t border-hairline/50 pt-2" data-testid="bot-overview-computer">
          <button type="button" aria-expanded={computerExpanded} aria-controls="bot-overview-screen" onClick={() => setComputerExpanded((open) => !open)}
            className="flex w-full min-w-0 items-center gap-3 rounded-lg px-1 py-2 text-left hover:bg-inset focus-visible:outline-2 focus-visible:outline-accent">
            <Monitor size={17} className="shrink-0 text-ink-secondary" aria-hidden="true" />
            <span className="min-w-0 flex-1"><span className="block text-[15px] font-semibold text-ink">{t("botPanel.tab.computer")}</span>
              <span className="block truncate text-[12px] text-ink-secondary" title={screenSummary}>{screenSummary}</span></span>
            <ChevronDown size={16} className={cn("shrink-0 text-ink-secondary transition-transform", computerExpanded && "rotate-180")} aria-hidden="true" />
          </button>
          {!computerExpanded && errorText && <p role="alert" className="mt-1 px-1 text-[12px] text-danger">{errorText}</p>}
          {!computerExpanded && control.held && <button type="button" onClick={() => void handBack()} disabled={controlPending || takeover.handingBack} className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] font-medium text-ink hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50">{t("computer.handBack")}</button>}
          {signInHelp?.place !== "browser" && signInBanner(bannerTakesControl && !control.held
            ? () => phase === "vm" || cloudPreviewReady ? void takeControl() : void controlAction("take") : undefined)}
          {activeScreen && isComputerPlace(activeScreen.place) && <div data-computer-live-status className="mt-1.5 flex items-center gap-2 rounded-lg border border-success/25 bg-success/8 px-3 py-1.5 text-[12px] text-ink"><span className="size-1.5 shrink-0 animate-pulse rounded-full bg-success" aria-hidden="true" /><span className="min-w-0 truncate">{t("place.live")} · {toolStepLabel(activeScreen.tool)}</span></div>}
          <div id="bot-overview-screen" hidden={!computerExpanded} className="pt-1">{computerExpanded && <>
          <div className="mb-1.5 mt-2 flex items-center justify-between text-[13px] text-ink-secondary">
            <span>{advanced && t("computer.screenOf", { name: bot.name })}</span>
            {currentTeamComputer && <span className="text-[11px]">{autoView.short}</span>}
            {phase === "local" && <span className="text-[11px]">{t("computer.badge.local")}</span>}
            {liveHere && <span className="flex items-center gap-1.5 text-[11px] font-medium text-ink"><span className="size-1.5 rounded-full bg-success" />{t("computer.inControl")}</span>}
            {phase === "vm" && !liveHere && <span className="text-[11px]">{t("vm.dest.vm")}</span>}
            {(phase === "show-ready-boat" || phase === "show-sleeping-boat" || phase === "show-pending-boat") && (
              <span className="text-[11px]">{t("computer.badge.autoBoat")}</span>
            )}
            {computerStatusCurrent && bot.computer === "cloud" && cloudBackend === "vps" && (phase === "ready" || phase === "starting") && !liveHere && <span className="text-[11px]">{t("computer.badge.vps")}</span>}
        </div>
        <div className={cn("relative flex aspect-[16/10] w-full items-center justify-center overflow-hidden rounded-xl bg-card", liveHere && "ring-2 ring-accent", browserMissing && "aspect-auto")}>
          {liveHere && liveTarget ? (
            <Suspense fallback={<Loader2 size={18} className="animate-spin text-ink-secondary" />}>
              <LiveDesktop
                target={liveTarget} threadId={bot.threadId} name={bot.name} poster={frameSrc}
                expanded={takeover.expanded} onExpandedChange={takeover.setExpanded}
                onHandBack={() => void handBack()} handingBack={takeover.handingBack}
                onUnreachable={() => { takeover.leave(); setError(new LocalizedPanelError("computer.err.openDesktop")); }}
              />
            </Suspense>
          ) : browserMissing ? <BrowserPanel bot={bot} /> : cloudPreviewReady || (bot.computer === "cloud" && phase === "starting") ? (
            <CloudScreenPreview
              key={`${bot.id}:${bot.threadId}:${bot.computer}:${cloudBackend}`}
              src={frameSrc}
              name={bot.name}
              error={panelErrorText(previewError)}
              refreshing={previewRefreshing}
              retry={previewRetry}
              starting={phase === "starting"}
              opening={pending === "join"}
              disabled={controlPending}
              onOpen={() => void takeControl()}
              onRetry={(discardFrame) => {
                lastLiveAt.current = 0;
                if (discardFrame) setPolledFrame(null);
                setPreviewError(null);
                setPreviewRefreshing(true);
                setPreviewRetry((n) => n + 1);
              }}
            />
          ) : frameSrc && previewOpensDesktop ? (
            <button
              type="button"
              onClick={() => void takeControl()}
              disabled={controlPending || pending === "join"}
              className="group relative flex h-full w-full cursor-pointer items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-wait"
              aria-label={t("computer.openLiveDesktopAria", { name: bot.name })}
              title={t("computer.openLiveDesktop")}
            >
              <img
                src={frameSrc}
                alt={t("computer.screenOf", { name: bot.name })}
                className="h-full w-full object-contain transition group-hover:brightness-75 group-focus-visible:brightness-75"
              />
              <span className="pointer-events-none absolute right-2 top-2 flex items-center gap-1 rounded-md bg-black/70 px-2 py-1 text-[11px] font-medium text-white opacity-80 shadow-sm transition group-hover:opacity-100 group-focus-visible:opacity-100">
                {pending === "join" ? <Loader2 size={12} className="animate-spin" /> : <Maximize2 size={12} />}
                {t("computer.open")}
              </span>
            </button>
          ) : frameSrc ? (
            <img
              src={frameSrc}
              alt={t("computer.screenOf", { name: bot.name })}
              className="h-full w-full object-contain"
              title={phase === "vm" ? t("computer.watchOnly") : undefined}
            />
          ) : (
            <div className="flex flex-col items-center gap-2 px-6 text-center text-ink-secondary">
              {phase === "checking" || phase === "starting" || (phase === "busy-boat" && busyBoat.spinner) || phase === "vm" || (phase === "local" && !isLinux) ? (
                <Loader2 size={18} className="animate-spin" />
              ) : phase === "off" ? (
                <Power size={22} />
              ) : (
                <Monitor size={22} />
              )}
              <span className="text-[12px]">
                {currentTeamComputer
                  ? autoView.line
                  : cloudPreviewReady
                  ? t("computer.waitingFrame")
                  : phase === "ready"
                    ? t("computer.autoChooseCloudOpen")
                  : phase === "vm"
                    ? t("computer.capturingVm")
                  : phase === "local"
                    ? isLinux
                      ? t("computer.linuxReady")
                      : localMisses >= 3
                      ? t("computer.needsScreenPerm")
                      : t("computer.capturingLocal")
                    : vmResumable
                      ? t(pending === "vm-start" ? "vm.setup.starting" : "computer.phase.vmStopped")
                      : emptyState[phase]}
              </span>
              {currentTeamComputer && placeActionButton(autoView)}
              {bot.computer === "cloud" && (phase === "unconfigured" || phase === "error") && cloudView.action?.id !== "add-boat-key" && placeActionButton(cloudView)}
              <ResetCloudComputerButton botId={bot.id} botName={bot.name} onReset={() => { setError(null); setRetry((n) => n + 1); }} view={{ computer: bot.computer, cloudBackend, canManage: canManageCloud, busy: profileBot.busy === true, pending: pending !== null, phase, boatState, refusal: cloudRefused?.state }} />
              {phase === "local" && !isLinux && localMisses >= 3 && (
                <button
                  onClick={() => window.ogb?.permOpenSettings?.("screen")}
                  className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
                >
                  {t("computer.openSettings")}
                </button>
              )}
              {phase === "browser" && browserEnabled && (
                <button
                  onClick={() => selectPanelView("browser")}
                  className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
                >
                  {t(advanced ? "computer.openBrowserTab" : "computer.tab.browser")}
                </button>
              )}
              {(phase === "show-ready-boat" || phase === "show-sleeping-boat" || phase === "show-pending-boat") && (
                <button
                  type="button"
                  onClick={() => updateComputerSelection({ computer: "cloud" })}
                  className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
                >
                  {phase === "show-sleeping-boat"
                    ? t("computer.chooseCloudWake")
                    : phase === "show-ready-boat"
                      ? t("computer.chooseCloudOpen")
                      : t("computer.chooseCloudManage")}
                </button>
              )}
              {pending === null && (phase === "cloud-new" || phase === "cloud-asleep") && placeActionButton(cloudView)}
              {vmResumable && pending !== "vm-start" && (
                <p className="text-[12px]">{t(vmStatus?.stop_reason === "idle" ? "vm.stopped.idle" : "vm.stopped.detail")}</p>
              )}
              {phase === "vm-unavailable" && (
                canManageVm && vmResumable && vmStatus.mode !== "pool" ? (
                  <button
                    onClick={() => void runVmAction("vm-start")}
                    disabled={pending !== null}
                    aria-busy={pending === "vm-start"}
                    className="mt-1 flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-50"
                  >
                    {pending === "vm-start" && <Loader2 size={13} className="animate-spin" />}
                    {t(pending === "vm-start" ? "vm.setup.starting" : "vm.setup.start")}
                  </button>
                ) : canManageVm && vmStatus?.mode === "per-bot" && vmStatus.image && vmStatus.create_supported ? (
                  <button
                    onClick={() => void runVmAction(vmStatus.container === "missing" ? "vm-create" : "vm-recreate")}
                    disabled={pending !== null}
                    className="mt-1 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-50"
                  >
                    {(pending === "vm-create" || pending === "vm-recreate") && (
                      <Loader2 size={13} className="mr-1.5 inline animate-spin" />
                    )}
                    {vmStatus.container === "missing"
                      ? t("computer.createVm", { name: bot.name })
                      : t("computer.replaceVm", { name: bot.name })}
                  </button>
                ) : (
                  <button
                    onClick={openVmSettings}
                    className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
                  >
                    {t("computer.openVmSetup")}
                  </button>
                )
              )}
              {!advanced && vpsPhase && (
                <>
                  <p className="text-[12px]">{t("computer.simple.needsSetup", { name: bot.name })}</p>
                  {!canProvisionVps && !canReplaceVps && <button
                    type="button"
                    onClick={() => setAdvancedMode(true)}
                    className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
                  >
                    {t("computer.simple.showAdvanced")}
                  </button>}
                </>
              )}
              {advanced && computerStatusCurrent && (phase === "vps-unconfigured" || phase === "vps-stopped") && (
                <button
                  onClick={openConnectionSettings}
                  className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
                >
                  {t("computer.openVpsSettings")}
                </button>
              )}
              {canProvisionVps && (
                <button
                  onClick={() => run("provision")}
                  disabled={pending === "provision"}
                  className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover disabled:opacity-50"
                >
                  {pending === "provision" && <Loader2 size={13} className="mr-1.5 inline animate-spin" />}
                  {phase === "vps-stopped" ? t("computer.startVps") : t("computer.prepareVps")}
                </button>
              )}
              {canReplaceVps && (
                <button
                  onClick={() => void replaceVpsComputer()}
                  disabled={pending === "vps-replace"}
                  className="mt-1 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-50"
                >
                  {pending === "vps-replace" && <Loader2 size={13} className="mr-1.5 inline animate-spin" />}
                  {t("computer.replaceVps")}
                </button>
              )}
            </div>
          )}
        </div>

        {errorText && !cloudRefused && (
          <div className="mt-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">
            {errorText}
          </div>
        )}
        {(boatKeyShown || (phase === "unconfigured" && cloudView.action?.id === "add-boat-key")) && (
          <div data-boat-key className="mt-3 rounded-xl bg-card py-1.5">
            <KeyRow id="box" via="computer_panel"
              onSaved={(configured) => { setBoatKeyShown(true); if (configured) setRetry((n) => n + 1); }}
            />
          </div>
        )}
        {advanced && phase === "vps-unconfigured" && (
          <div className="mt-3 rounded-xl bg-card p-4">
            <div className="mb-3 text-[13px] text-ink-secondary">
              {t("computer.vpsAliasHint")}
            </div>
            <button
              onClick={openConnectionSettings}
              className="rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover"
            >
              {t("computer.openVpsSettings")}
            </button>
          </div>
        )}

        {advanced &&
          phase === "vm" &&
          vmStatus?.mode === "per-bot" &&
          window.ogb?.desktopWorkspace &&
          onOpenVmWorkspace && (
            <button
              type="button"
              onClick={() => onOpenVmWorkspace(bot.id)}
              disabled={pending !== null}
              className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg border border-accent/30 bg-accent/10 py-2 text-[13px] font-medium text-ink hover:bg-accent/15 disabled:opacity-50"
              title={t("computer.twoDesktopsTitle")}
            >
              <Columns2 size={14} />
              {t("computer.twoDesktops")}
            </button>
          )}

        {(cloudPreviewReady || phase === "vm" || currentTeamComputer) && control.held && (
          <div className="mt-3 rounded-xl border border-accent/25 bg-accent/10 p-4">
            <div className="text-[13px] leading-relaxed text-ink">
              {t(phase === "vm" && !takeover.here ? "canvasComputers.inUseTitle" : "computer.youHaveWheel")}
              {cloudPreviewReady && !liveTarget && ` ${t(advanced ? "computer.useOpenDesktop" : "computer.simple.useFullScreen")}`}
            </div>
            <button
              onClick={() => void handBack()}
              disabled={controlPending || takeover.handingBack}
              className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg bg-accent py-2 text-[13px] font-medium text-white hover:brightness-110 disabled:opacity-50"
            >
              <Hand size={14} />
              {t("computer.handBack")}
            </button>
          </div>
        )}
        {advanced && phase === "vm" && (
          <div className="mt-3 flex flex-wrap gap-2">
            {!control.held && !bannerTakesControl && (
              <button
                type="button"
                onClick={() => void takeControl()}
                disabled={controlPending || takeBlocked}
                className="flex flex-auto items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-accent px-3 py-2 text-[13px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-50"
                title={t("computer.takeControlTitle")}
              >
                {pending === "join" ? <Loader2 size={14} className="animate-spin" /> : <Hand size={14} />}
                {t("computer.takeControl")}
              </button>
            )}
            <FullScreenButton held={control.held} frame={frameSrc} name={bot.name} onTakeControl={(expand) => void takeControl(expand)}
              disabled={control.held && takeBlocked} takeDisabled={controlPending || takeBlocked} error={errorText} />
          </div>
        )}
        {advanced && canManageVm && phase === "vm" && vmStatus?.mode === "per-bot" && (
          <button
            onClick={() => void runVmAction("vm-delete")}
            disabled={pending !== null || profileBot.busy}
            className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg border border-danger/30 py-2 text-[13px] text-danger hover:bg-danger/10 disabled:opacity-50"
            title={profileBot.busy ? t("computer.deleteVmBlocked") : t("computer.deleteVmTitle", { name: bot.name })}
          >
            {pending === "vm-delete" ? <Loader2 size={14} className="animate-spin" /> : <Power size={14} />}
            {t("computer.deleteVm")}
          </button>
        )}
        {!advanced && (cloudPreviewReady || phase === "vm") && (
          <div className="mt-3 flex flex-wrap gap-2" data-testid="computer-actions">
            {!control.held && !bannerTakesControl && (
              <button
                type="button"
                onClick={() => void takeControl()}
                disabled={controlPending || takeBlocked}
                className="flex flex-auto items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-accent px-3 py-2 text-[13px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-50"
                title={t("computer.takeControlTitle")}
              >
                {pending === "join" ? <Loader2 size={14} className="animate-spin" /> : <Hand size={14} />}
                {t("computer.takeControl")}
              </button>
            )}
            <FullScreenButton held={control.held} frame={frameSrc} name={bot.name} onTakeControl={(expand) => void takeControl(expand)}
              disabled={control.held && takeBlocked} takeDisabled={controlPending || takeBlocked} error={errorText} />
            {cloudPreviewReady && canManageCloud && (cloudBackend === "vps" || boatState !== "archived") && (
              <button
                type="button"
                onClick={() => run("sleep")}
                disabled={pending === "sleep" || profileBot.busy}
                className="flex flex-auto items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
                title={t("computer.sleepTitle")}
              >
                {pending === "sleep" ? <Loader2 size={14} className="animate-spin" /> : <Moon size={14} />}
                {t("vm.cloud.sleep")}
              </button>
            )}
          </div>
        )}
        {advanced && cloudPreviewReady && (
          <div className="mt-3 flex flex-wrap gap-2">
            {!control.held && !bannerTakesControl && (
              <button
                onClick={() => void takeControl()}
                disabled={controlPending || pending === "join"}
                className="flex flex-auto items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
                title={t("computer.takeControlTitle")}
              >
                {pending === "join" ? <Loader2 size={14} className="animate-spin" /> : <Hand size={14} />}
                {t("computer.takeControl")}
              </button>
            )}
            <FullScreenButton held={control.held} frame={frameSrc} name={bot.name} onTakeControl={(expand) => void takeControl(expand)}
              disabled={control.held && takeBlocked} takeDisabled={controlPending || takeBlocked} error={errorText} />
            {canManageCloud && (cloudBackend === "vps" || boatState !== "archived") && (
              <button
                onClick={() => run("sleep")}
                disabled={pending === "sleep" || profileBot.busy}
                className="flex flex-auto items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
                title={t("computer.sleepTitle")}
              >
                {pending === "sleep" ? <Loader2 size={14} className="animate-spin" /> : <Moon size={14} />}
                {t("vm.cloud.sleep")}
              </button>
            )}
          </div>
        )}
        {canManageCloud && cloudBackend !== "vps" && phase !== "unconfigured" && phase !== "team-boat" && teamComputer?.botId !== bot.id && <CloudComputerRecoveryRow botId={bot.id} name={bot.name} always={advanced} />}
        {phase !== "team-boat" && (bot.computer !== undefined || computerStatusCurrent) && <>
          <LocalScreenPreview />
          <LinuxLocalControl />
          <MacLocalControl /><WindowsLocalControl />
        </>}
          </>}</div>
        </section>

        <section className="mt-5 border-t border-hairline/50 pt-2" data-testid="bot-overview-works">
          <button type="button" aria-expanded={worksExpanded} aria-controls="bot-overview-works-content" onClick={() => setWorksExpanded((open) => !open)}
            className="flex w-full min-w-0 items-center gap-3 rounded-lg px-1 py-2 text-left hover:bg-inset focus-visible:outline-2 focus-visible:outline-accent">
            <Globe size={17} className="shrink-0 text-ink-secondary" aria-hidden="true" />
            <span className="min-w-0 flex-1"><span className="block truncate text-[15px] font-semibold text-ink">{t("computer.simple.whereWorks", { name: bot.name })}</span>
              <span className="block truncate text-[12px] text-ink-secondary" title={worksSummaryLine}>{worksSummaryLine}</span></span>
            <ChevronDown size={16} className={cn("shrink-0 text-ink-secondary transition-transform", worksExpanded && "rotate-180")} aria-hidden="true" />
          </button>
          <div id="bot-overview-works-content" hidden={!worksExpanded}>{worksExpanded && <>
        {advanced ? renderAdvancedWorks({ hintKey: worksOnHintKey(state.config, capabilities), options: placeOptions, selectPlace,
          sharedComputers, selectedSharedComputerId: profileBot.sharedComputerId, onSelectSharedComputer: selectSharedComputer, sharedSummaryLine,
          livePin, livePinLabel: livePin === "local" ? localPlaceLabel(hostName) : undefined, view: worksOnView, placeActionButton, cloudSelected: !profileBot.sharedComputerId && profileBot.computer === "cloud", cloudBackend,
          onBackend: (backend) => updateComputerSelection({ cloudBackend: backend }) }) : (
          <div className="mt-4 rounded-xl bg-card p-4" data-testid="where-works">
            <div className="text-[15px] font-medium text-ink">{t("computer.simple.whereWorks", { name: bot.name })}</div>
            <div role="group" aria-label={t("computer.destinationAria")} className="mt-3 grid grid-cols-3 gap-2">
              {placeOptions.map(({ mode, Icon, selected, disabled, unavailableTitle, simpleLabel, issue, view }) => (
                <button
                  key={mode ?? "auto"}
                  type="button"
                  disabled={disabled}
                  title={unavailableTitle}
                  aria-pressed={selected}
                  onClick={() => selectPlace(mode)}
                  className={cn(
                    "flex min-w-0 flex-col items-center gap-1.5 rounded-lg border px-1.5 py-2.5 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-card",
                    selected
                      ? "border-accent/60 bg-accent/10 text-ink"
                      : "border-hairline/50 bg-panel/30 text-ink-secondary",
                    disabled ? "cursor-not-allowed opacity-50" : "hover:border-accent/40 hover:bg-control/60",
                  )}
                >
                  <Icon size={16} className={cn("shrink-0", selected ? "text-accent" : "text-ink-secondary")} aria-hidden="true" />
                  <span className="w-full truncate text-[12px] font-medium leading-4" title={simpleLabel}>{simpleLabel}</span>
                  {issue && <span className="w-full truncate text-[11px] leading-3 text-ink-secondary">{view.short}</span>}
                </button>
              ))}
            </div>
            <SharedComputersWorksGrid compact computers={sharedComputers} selectedId={profileBot.sharedComputerId} onSelect={selectSharedComputer} />
            <div className="mt-3 text-[12px] leading-5 text-ink-secondary" data-testid="place-line">
              {worksSummaryLine}
              {!sharedSummaryLine && placeActionButton(worksOnView, "mt-1 block font-medium text-accent hover:underline")}
            </div>
            {heldPin && (
              <div className="mt-2 flex items-center gap-2">
                <p className="min-w-0 flex-1 text-[12px] leading-5 text-ink-secondary" data-testid="place-pinned-note">
                  {t("place.pinnedNoteSimple", {
                    place: placeOptions.find(({ mode }) => mode === heldPin)?.simpleLabel ?? t(placeLabelKey(heldPin)),
                  })}
                </p>
                <button
                  type="button"
                  disabled={Boolean(bot.busy)}
                  title={bot.busy ? t("place.busy") : undefined}
                  onClick={unpinToWorksOn}
                  className="shrink-0 rounded-md px-2 py-0.5 text-[12px] font-medium leading-5 text-accent-text transition-colors hover:bg-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                  data-testid="place-unpin"
                >
                  {t("place.unpinSimple", {
                    place: placeOptions.find(({ selected }) => selected)?.simpleLabel ?? t(placeLabelKey(profileBot.computer ?? "auto")),
                  })}
                </button>
              </div>
            )}
            {vpsPhase && <SimpleVpsChoices bot={bot} backend={cloudBackend} onBackend={(backend) => updateComputerSelection({ cloudBackend: backend })}
              onAutoStart={() => dispatch({ type: "updateBot", botId: bot.id, patch: { autoStartVps: !bot.autoStartVps } })} />}
          </div>
        )}
        <CollapsibleBrowserLogins bot={profileBot} browserEnabled={browserEnabled} onOpenBrowser={() => selectPanelView("browser")} />
          </>}</div>
        </section>
        </BotOverviewDocuments>

      </div>
      )}

    </aside>
    <LocalComputerAutoWarning
      open={localAutoWarningTarget !== null}
      onCancel={() => setLocalAutoWarningTarget(null)}
      onConfirm={() => {
        const targetBotId = localAutoWarningTarget;
        setLocalAutoWarningTarget(null);
        if (!targetBotId) return;
        if (targetBotId === bot.id) {
          setResolvedComputerSelection(null);
          setPhase("checking");
        }
        dispatch({
          type: "updateBot",
          botId: targetBotId,
          patch: { computer: "local", acknowledgeLocalAuto: true, ...(profileBot.sharedComputerId ? { sharedComputerId: null } : {}) },
        });
      }}
    />
    </>
  );
}
