import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { AppWindow, ArrowLeft, History, LayoutGrid, Loader2, Maximize, Minimize, PanelTopClose, PanelTopOpen, PictureInPicture2, Pin, RotateCw, Shrink } from "lucide-react";
import { activeLocale, t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import type { DefaultMiniAppKind, MiniAppDocument, MiniAppState, MiniAppSummary } from "../../../shared/mini-apps";
import { revealSelectedTab, scrollTabsWithWheel } from "../computer-panel-tabs";
import { InfoHint } from "../InfoHint";
import { anchoredMenuPosition } from "../SidebarPopoverMenu";
import { DailyXWholePage } from "./DailyXWholePage";
import { GitHubActivityWholePage } from "./GitHubActivityWholePage";
import { HongguoView } from "./HongguoView";
import { MiniAppDashboard } from "./MiniAppDashboard";
import { MiniAppFrame } from "./MiniAppFrame";
import { MiniAppIcon, iconKindForApp } from "./MiniAppIcon";
import { MojoWholePage } from "./MojoWholePage";
import { dailyXHostEligible } from "./daily-x-host";
import { githubActivityHostEligible } from "./github-activity-host";
import { hongguoText } from "./hongguo-copy";
import { isManagedHongguoDocument } from "./hongguo-frame-host";
import { miniAppDisplayDescription, miniAppDisplayName } from "./mini-app-display";
import { managedMiniAppSites } from "./mini-app-site";
import { readAppReleaseMeta, shortCommit, type MiniAppUpdateInfo } from "./mini-app-update";
import { mojoHostEligible } from "./mojo-host";
import { reorderMiniAppByOffset, useMiniAppLongPressReorder } from "./mini-app-reorder";
import { MiniAppDragOverlay, MiniAppDropLine } from "./MiniAppDragOverlay";
import { canRunMiniAppFrame, isLocalDesktopMiniAppOwner, isTrustedDesktopMiniAppPage } from "./native-frame-guard";
import { MiniAppHeaderActionsSlot } from "./extensions/host";

function stamp(value: number): string {
  return Number.isFinite(value) && value > 0 ? new Date(value).toLocaleString(activeLocale()) : t("computer.miniApps.timeUnavailable");
}

function MiniAppPinButton({ pinBotName, pinnedToBot, portalContainer, onToggle }: {
  pinBotName: string;
  pinnedToBot: boolean;
  portalContainer?: HTMLElement | null;
  onToggle(): void;
}) {
  const tooltipId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [tipOpen, setTipOpen] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const pinLabel = t(pinnedToBot ? "computer.miniApps.unpinFromBot" : "computer.miniApps.pinToBot", { name: pinBotName });

  useLayoutEffect(() => {
    if (!tipOpen) return;
    const place = () => {
      if (!buttonRef.current || !tooltipRef.current) return;
      setPosition(anchoredMenuPosition(
        buttonRef.current.getBoundingClientRect(),
        tooltipRef.current.getBoundingClientRect(),
        { width: window.innerWidth, height: window.innerHeight },
        getComputedStyle(buttonRef.current).direction === "rtl",
        "end",
      ));
    };
    const hide = () => setTipOpen(false);
    place();
    window.addEventListener("blur", hide);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("blur", hide);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [tipOpen, pinLabel]);

  return <>
    <button
      ref={buttonRef}
      type="button"
      data-mini-app-pin-bot
      aria-pressed={pinnedToBot}
      aria-label={pinLabel}
      aria-describedby={tipOpen ? tooltipId : undefined}
      title={pinLabel}
      onMouseEnter={() => setTipOpen(true)}
      onMouseLeave={() => setTipOpen(false)}
      onFocus={() => setTipOpen(true)}
      onBlur={() => setTipOpen(false)}
      onClick={onToggle}
      className={cn(
        "rounded-lg p-1.5 transition-colors motion-reduce:transition-none hover:bg-inset focus-visible:outline-2 focus-visible:outline-focus",
        pinnedToBot ? "bg-accent/10 text-accent hover:bg-accent/15" : "text-ink-secondary hover:text-ink",
      )}
    >
      <Pin size={15} aria-hidden="true" className={pinnedToBot ? "fill-current" : undefined} />
    </button>
    {tipOpen && typeof document !== "undefined" && createPortal(
      <div
        ref={tooltipRef}
        id={tooltipId}
        role="tooltip"
        data-mini-app-pin-tooltip
        className="pointer-events-none fixed z-[110] max-w-[min(280px,calc(100vw-1rem))] whitespace-nowrap rounded-lg border border-hairline/70 bg-menu px-2.5 py-1 text-[12px] font-medium leading-4 text-ink shadow-lg"
        style={position}
      >
        {pinLabel}
      </div>,
      portalContainer ?? document.body,
    )}
  </>;
}

export function MiniAppsHeader({ apps, selected, selectedId, selectedUpdate, barCollapsed, archivedKind, actionsBusy, checking,
  canRestore, canReorder = false, pinBotName, pinnedToBot = false, maximized = false, fullscreen = false, pipOpen = false, portalContainer = null,
  canGoBack = false, backLabel, onBack, libraryPopover, tabListRef, choose, toggleBar, onTogglePinBot, onAddArchived, onRefresh, onRestorePrevious, onReorder, onMaximize, onFullscreen, onTogglePip }: {
  apps: MiniAppSummary[] | null;
  selected: MiniAppSummary | null;
  selectedId: string | null;
  selectedUpdate: MiniAppUpdateInfo | null;
  barCollapsed: boolean;
  archivedKind: DefaultMiniAppKind | null;
  actionsBusy: boolean;
  checking: boolean;
  canRestore: boolean;
  canReorder?: boolean;
  pinBotName?: string | null;
  pinnedToBot?: boolean;
  maximized?: boolean;
  fullscreen?: boolean;
  pipOpen?: boolean;
  portalContainer?: HTMLElement | null;
  canGoBack?: boolean;
  backLabel?: string;
  onBack?(): void;
  libraryPopover: ReactNode;
  tabListRef: RefObject<HTMLDivElement | null>;
  choose(id: string): void;
  toggleBar(): void;
  onTogglePinBot?(): void;
  onAddArchived(): void;
  onRefresh(): void;
  onRestorePrevious(): void;
  onReorder?(appIds: string[]): void;
  onMaximize?(): void;
  onFullscreen?(): void;
  onTogglePip?(): void;
}) {
  const macInset = useDesktopCapabilities().capabilities.windowChrome === "mac-inset";
  const appIds = apps?.map((app) => app.id) ?? [];
  const { draggingId, dropTarget, dragPreview, startPress, consumeSuppressedClick } = useMiniAppLongPressReorder({
    appIds,
    enabled: canReorder && !actionsBusy && !barCollapsed,
    tabListRef,
    onReorder,
  });
  const draggedApp = draggingId ? apps?.find((app) => app.id === draggingId) ?? null : null;
  const focusableTabId = apps?.some((app) => app.id === selectedId) ? selectedId : apps?.[0]?.id ?? null;

  const onNavKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || !apps?.length) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const at = buttons.findIndex((button) => button === event.target);
    if (at < 0) return;
    if (event.altKey) {
      if (!canReorder || actionsBusy || !onReorder) return;
      const rtl = document.documentElement.dir === "rtl";
      const delta = event.key === "ArrowLeft" ? (rtl ? 1 : -1) : event.key === "ArrowRight" ? (rtl ? -1 : 1) : 0;
      if (!delta) return;
      const movedId = buttons[at]?.dataset.appId;
      if (!movedId) return;
      const nextIds = reorderMiniAppByOffset(appIds, movedId, delta as -1 | 1);
      if (!nextIds) return;
      event.preventDefault();
      onReorder(nextIds);
      return;
    }
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : event.key === "ArrowRight" ? (at + 1) % buttons.length : event.key === "ArrowLeft" ? (at - 1 + buttons.length) % buttons.length : -1;
    if (next < 0) return;
    event.preventDefault();
    const button = buttons[next]!;
    choose(button.dataset.appId!);
    button.focus();
    revealSelectedTab(event.currentTarget);
  };

  return (
    <header className={cn("shrink-0 border-b border-hairline/50 px-4", barCollapsed ? "py-2" : "pb-3 pt-2", maximized && macInset && "pl-[86px]")}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            data-mini-app-back=""
            disabled={!canGoBack}
            aria-label={backLabel || t("computer.miniApps.back")}
            title={backLabel || t("computer.miniApps.back")}
            onClick={onBack}
            className="rounded-lg p-1.5 text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:pointer-events-none disabled:opacity-35"
          >
            <ArrowLeft size={15} aria-hidden="true" className="rtl:-scale-x-100" />
          </button>
          <h2 className="shrink-0 text-[15px] font-semibold text-ink">{t("computer.miniApps.heading")}</h2>
          {barCollapsed && selected && <button id={`mini-app-tab-${selected.id}`} data-mini-app-collapsed-current data-app-id={selected.id} type="button"
            onClick={toggleBar} title={miniAppDisplayName(selected)}
            className="flex min-w-0 items-center gap-1.5 rounded-lg bg-control px-2 py-1 text-[12px] font-medium text-ink hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-focus">
            <MiniAppIcon kind={iconKindForApp(selected)} app={selected} />
            <span className="truncate">{miniAppDisplayName(selected)}</span>
          </button>}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {archivedKind
            && <button type="button" data-mini-app-add className="rounded-lg px-2.5 py-1.5 text-[12px] text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
              onClick={onAddArchived}>{t("computer.miniApps.add")}</button>}
          {apps && barCollapsed && libraryPopover}
          {canRestore && selected && <button type="button" data-mini-app-restore-version
            disabled={actionsBusy}
            aria-label={t("computer.miniApps.update.restorePrevious")} title={t("computer.miniApps.update.restorePrevious")}
            onClick={onRestorePrevious}
            className="rounded-lg p-1.5 text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50">
            <History size={15} aria-hidden="true" />
          </button>}
          {pinBotName && selected && onTogglePinBot && (
            <MiniAppPinButton pinBotName={pinBotName} pinnedToBot={pinnedToBot} portalContainer={portalContainer} onToggle={onTogglePinBot} />
          )}
          <MiniAppHeaderActionsSlot />
          <button type="button" disabled={checking || actionsBusy} aria-label={t("computer.miniApps.refresh")} title={t("computer.miniApps.refresh")} onClick={onRefresh} className="rounded-lg p-1.5 text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"><RotateCw size={15} aria-hidden="true" /></button>
          {onTogglePip && (
            <button
              type="button"
              data-mini-app-pip
              aria-pressed={pipOpen}
              aria-label={t(pipOpen ? "browser.pip.close" : "browser.pip.open")}
              title={t(pipOpen ? "browser.pip.close" : "browser.pip.open")}
              onClick={onTogglePip}
              className="rounded-lg p-1.5 text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
            >
              <PictureInPicture2 size={15} aria-hidden="true" />
            </button>
          )}
          {onMaximize && (
            <button
              type="button"
              data-mini-app-maximize
              aria-pressed={maximized}
              aria-label={t(maximized ? "browser.panel.restore" : "browser.panel.maximize")}
              title={t(maximized ? "browser.panel.restore" : "browser.panel.maximizeHint")}
              onClick={onMaximize}
              className="rounded-lg p-1.5 text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
            >
              {maximized ? <Shrink size={15} aria-hidden="true" /> : <AppWindow size={15} aria-hidden="true" />}
            </button>
          )}
          {onFullscreen && (
            <button
              type="button"
              data-mini-app-fullscreen
              aria-pressed={fullscreen}
              aria-label={t(fullscreen ? "browser.panel.exitFullscreen" : "browser.panel.fullscreen")}
              title={t(fullscreen ? "browser.panel.exitFullscreen" : "browser.panel.fullscreenHint")}
              onClick={onFullscreen}
              className="rounded-lg p-1.5 text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
            >
              {fullscreen ? <Minimize size={15} aria-hidden="true" /> : <Maximize size={15} aria-hidden="true" />}
            </button>
          )}
          {apps && <button type="button" data-mini-app-bar-toggle aria-expanded={!barCollapsed} aria-controls="mini-apps-bar"
            aria-label={t(barCollapsed ? "computer.miniApps.expandApps" : "computer.miniApps.collapseApps")}
            title={t(barCollapsed ? "computer.miniApps.expandApps" : "computer.miniApps.collapseApps")}
            onClick={toggleBar}
            className="rounded-lg p-1.5 text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-focus">
            {barCollapsed ? <PanelTopOpen size={15} aria-hidden="true" /> : <PanelTopClose size={15} aria-hidden="true" />}
          </button>}
        </div>
      </div>
      {apps && !barCollapsed && <div id="mini-apps-bar" className="mt-2 flex min-w-0 items-center gap-2">
        {apps.length ? <div ref={tabListRef} role="tablist" aria-label={t("computer.miniApps.chooseApp")} onKeyDown={onNavKey} onWheel={scrollTabsWithWheel} className="flex min-w-0 flex-1 flex-nowrap gap-1 overflow-x-auto p-0.5 pb-1 [scrollbar-width:thin]">
          {apps.map((app) => {
            const isDragging = draggingId === app.id;
            const drop = dropTarget?.id === app.id && !isDragging ? dropTarget.place : null;
            return <div key={app.id} data-mini-app-item={app.id} data-mini-app-dragging={isDragging ? "true" : undefined} data-mini-app-drop={drop ?? undefined}
              className={cn(
                "relative w-[104px] shrink-0 rounded-xl transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none",
                isDragging && "opacity-40 scale-[0.985] cursor-grabbing motion-reduce:scale-100",
              )}>
              <MiniAppDropLine place={drop} />
              <button id={`mini-app-tab-${app.id}`} data-app-id={app.id} type="button" role="tab" aria-selected={app.id === selectedId} aria-controls="mini-app-content" tabIndex={app.id === focusableTabId ? 0 : -1}
                draggable={false}
                onDragStart={(event) => event.preventDefault()}
                onPointerDown={(event) => startPress(app.id, event)}
                onClick={() => { if (!consumeSuppressedClick()) choose(app.id); }}
                aria-label={miniAppDisplayName(app)} title={miniAppDisplayName(app)}
                className={cn(
                  "flex w-full select-none flex-col items-center gap-1 rounded-xl px-1.5 py-2 text-[11px] font-medium focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus",
                  canReorder && !actionsBusy ? (isDragging ? "cursor-grabbing" : "cursor-grab") : "",
                  app.id === selectedId ? "bg-control text-ink" : "text-ink-secondary hover:bg-inset hover:text-ink",
                )}>
                <MiniAppIcon kind={iconKindForApp(app)} app={app} launcher /><span className="line-clamp-2 min-h-8 w-full text-center leading-4">{miniAppDisplayName(app)}</span>
              </button>
              {app.id === selectedId && !isDragging && (() => {
                const release = readAppReleaseMeta(app, selectedUpdate);
                return <InfoHint className="absolute end-0 top-1" label={`${miniAppDisplayName(app)}: ${t("app.info")}`} portalContainer={portalContainer}>
                  <p>{miniAppDisplayDescription(app)}</p>
                  {release.version && <p data-mini-app-release-version className="tabular-nums text-ink-secondary">{t("computer.miniApps.update.installedVersion", { version: release.version })}</p>}
                  {release.sourceCommit && <p data-mini-app-source-commit title={release.sourceCommit} className="tabular-nums text-ink-secondary">{t("computer.miniApps.update.sourceCommit", { commit: shortCommit(release.sourceCommit) })}</p>}
                  {selectedUpdate?.status === "incompatible" && <p className="text-ink-secondary">{t("computer.miniApps.update.incompatible")}</p>}
                  {selectedUpdate?.status === "custom" && <p className="text-ink-secondary">{t("computer.miniApps.update.custom")}</p>}
                  <p className="tabular-nums text-ink-secondary">{t("computer.miniApps.published", { time: stamp(app.updatedAt) })}</p>
                </InfoHint>;
              })()}
            </div>;
          })}
        </div> : <div className="min-w-0 flex-1" />}
        {libraryPopover}
      </div>}
      <MiniAppDragOverlay preview={dragPreview} app={draggedApp} variant="tab" />
    </header>
  );
}

export function MiniAppsEmptyState({ onOpenLibrary }: { onOpenLibrary(): void }) {
  return (
    <section
      data-mini-apps-empty=""
      className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-12 text-center"
    >
      <div className="flex max-w-sm flex-col items-center gap-3">
        <span className="flex size-10 items-center justify-center rounded-xl bg-raised text-ink-secondary">
          <LayoutGrid size={18} aria-hidden="true" />
        </span>
        <p className="text-[13px] leading-5 text-ink-secondary">{t("computer.miniApps.empty")}</p>
        <button
          type="button"
          data-mini-apps-empty-open=""
          onClick={onOpenLibrary}
          className="rounded-lg bg-control px-3 py-1.5 text-[13px] font-medium text-ink transition-colors motion-reduce:transition-none hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-focus"
        >
          {t("computer.miniApps.allApps")}
        </button>
      </div>
    </section>
  );
}

export function MiniAppContent({ selected, document, appState, owner, nativeGuard, currentHead, stale, storageKey, frameEpoch,
  refreshKey, error, addDefault, revoked, changed, handleRuntimeReady, onSiteUrlChange, onInAppBackChange }: {
  selected: MiniAppSummary;
  document: MiniAppDocument | null;
  appState: MiniAppState | null;
  owner: boolean | null;
  nativeGuard: boolean;
  currentHead: boolean;
  stale: boolean;
  storageKey: string | null;
  frameEpoch: number;
  refreshKey: number;
  error: string;
  addDefault(kind: DefaultMiniAppKind): Promise<void>;
  revoked(): void;
  changed(): void;
  handleRuntimeReady(info: { appId: string; revision: number; templateVersion: number }): void;
  onSiteUrlChange?(url: string): void;
  onInAppBackChange?(goBack: (() => void) | null): void;
}) {
  const frameGuard = nativeGuard || canRunMiniAppFrame();
  const trustedDesktopPage = isTrustedDesktopMiniAppPage();
  const localOwnerPage = isLocalDesktopMiniAppOwner();
  const dashboard = document?.app.dashboard;
  const dashboardCurrent = currentHead && !!selected && !!dashboard && owner === true && frameGuard
    && selected.dashboard?.kind === dashboard.kind && dashboard.renderer === "native" && dashboard.htmlRole === "fallback-only";
  const teamHtmlCurrent = currentHead && owner === true && frameGuard && selected?.dashboard?.kind === "agent-team"
    && selected.dashboard.renderer === "html" && document?.app.dashboard?.kind === "agent-team"
    && document.app.dashboard.renderer === "html" && document.app.dashboardIdentity === "agent-team";
  const usageHtmlCurrent = currentHead && owner === true && frameGuard
    && (trustedDesktopPage || canRunMiniAppFrame() && !nativeGuard)
    && selected?.dashboardIdentity === "usage"
    && selected.dashboard?.kind === "usage" && selected.dashboard.renderer === "html"
    && document?.app.dashboardIdentity === "usage" && dashboard?.kind === "usage" && dashboard.renderer === "html"
    && document.bindings.length === 0 && appState?.data.length === 0;
  const recoveryKind = currentHead && selected && document && !dashboard && !selected.dashboard && selected.dashboardIdentity
    && document.app.dashboardIdentity === selected.dashboardIdentity ? selected.dashboardIdentity : null;
  const dashboardInstalled = !!(selected?.dashboardIdentity || document?.app.dashboardIdentity || selected?.dashboard || dashboard);
  const nativeInstalled = !!(selected?.nativeIdentity || document?.app.nativeIdentity || selected?.nativeKind || document?.app.nativeKind);
  const hongguoCurrent = currentHead && owner === true && selected?.nativeIdentity === "hongguo" && document?.app.nativeIdentity === "hongguo"
    && selected?.nativeKind === "hongguo" && document?.app.nativeKind === "hongguo";
  const managedScope = !stale && currentHead && owner === true && nativeGuard && trustedDesktopPage;
  const managedSites = managedScope ? managedMiniAppSites(document) : [];
  const managedSite = managedSites.length === 1 ? managedSites[0] : undefined;
  const managedHongguo = managedScope && hongguoCurrent && isManagedHongguoDocument(document);
  const hongguoRecovery = currentHead && owner === true && localOwnerPage && selected?.nativeIdentity === "hongguo" && document?.app.nativeIdentity === "hongguo"
    && !selected?.nativeKind && !document?.app.nativeKind;
  const mojoCurrent = !stale && mojoHostEligible({ selected, document, state: appState,
    localOwner: owner === true && trustedDesktopPage, nativeGuard });
  const dailyXCurrent = !stale && dailyXHostEligible({ selected, document, state: appState,
    localOwner: owner === true && trustedDesktopPage, nativeGuard });
  const githubActivityCurrent = !stale && githubActivityHostEligible({ selected, document, state: appState,
    localOwner: owner === true && trustedDesktopPage, nativeGuard });


  const switching = !!document && !!appState && (document.app.id !== selected.id || appState.appId !== selected.id);

  return (
    <div id="mini-app-content" role="tabpanel" aria-labelledby={`mini-app-tab-${selected.id}`} tabIndex={0} className="flex min-h-0 min-w-0 flex-1 flex-col focus-visible:outline-2 focus-visible:outline-focus">
      {document && appState && !switching ? <>
        {managedSites.length > 0 || managedHongguo
          ? <MiniAppFrame key={`${document.app.id}:${frameEpoch}`} document={document} state={appState}
            site={managedSite} sites={managedSites.length > 0 ? managedSites : undefined} hongguo={managedHongguo} refreshKey={refreshKey} onRevoked={revoked} onChanged={changed} onRuntimeReady={handleRuntimeReady} onSiteUrlChange={onSiteUrlChange} onInAppBackChange={onInAppBackChange} />
          : appState.status === "active" && frameGuard && nativeInstalled ? hongguoCurrent
          ? <HongguoView key={JSON.stringify([storageKey, document.app.id, document.app.revision])} document={document} state={appState}
            storageKey={storageKey} refreshKey={refreshKey} onRevoked={revoked} onChanged={changed} onInAppBackChange={onInAppBackChange} />
          : hongguoRecovery ? <section lang="zh-CN" className="mx-4 mt-4 rounded-lg bg-inset px-3 py-3 text-[13px] text-ink-secondary" data-testid="hongguo-recovery">
            <p>{hongguoText("computer.miniApps.dashboard.recovery")}</p>
            <button type="button" onClick={() => void addDefault("hongguo")}
              className="mt-3 rounded-lg bg-control px-3 py-1.5 font-medium text-ink hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-focus">{hongguoText("computer.miniApps.dashboard.reauthorize")}</button>
          </section>
          : <p role="status" className="mx-4 mt-4 rounded-lg bg-inset px-3 py-3 text-[13px] text-ink-secondary">{t(owner === true ? "computer.miniApps.changedDuringRead" : "computer.miniApps.accessEnded")}</p>
          : appState.status === "active" && frameGuard && dashboardInstalled ? dashboardCurrent
          ? <MiniAppDashboard key={`${document.app.id}:${document.app.revision}:${frameEpoch}`} document={document} state={appState} refreshKey={refreshKey} onRevoked={revoked} onChanged={changed} />
          : teamHtmlCurrent || usageHtmlCurrent ? <MiniAppFrame key={`${document.app.id}:${frameEpoch}`} document={document} state={appState} onRevoked={revoked} onChanged={changed} onRuntimeReady={handleRuntimeReady} onInAppBackChange={onInAppBackChange} />
          : recoveryKind && owner === true && localOwnerPage ? <section className="mx-4 mt-4 rounded-lg bg-inset px-3 py-3 text-[13px] text-ink-secondary" data-testid="dashboard-recovery">
            <p>{t("computer.miniApps.dashboard.recovery")}</p>
            <button type="button" onClick={() => void addDefault(recoveryKind)} className="mt-3 rounded-lg bg-control px-3 py-1.5 font-medium text-ink hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-focus">{t("computer.miniApps.dashboard.reauthorize")}</button>
          </section>
          : <p role="status" className="mx-4 mt-4 rounded-lg bg-inset px-3 py-3 text-[13px] text-ink-secondary">{t(owner === null ? "computer.miniApps.opening" : owner === true ? "computer.miniApps.changedDuringRead" : "computer.miniApps.accessEnded")}</p>
          : appState.status === "active" && frameGuard ? mojoCurrent
            ? <MojoWholePage key={`${document.app.id}:${document.app.revision}:${document.app.templateVersion}:${frameEpoch}`}
              document={document} state={appState} onRevoked={revoked} onInAppBackChange={onInAppBackChange} />
            : dailyXCurrent ? <DailyXWholePage key={`${document.app.id}:${document.app.revision}:${document.app.templateVersion}:${frameEpoch}`}
              document={document} state={appState} onRevoked={revoked} onSiteUrlChange={onSiteUrlChange} onInAppBackChange={onInAppBackChange} />
            : githubActivityCurrent ? <GitHubActivityWholePage key={`${document.app.id}:${document.app.revision}:${document.app.templateVersion}:${frameEpoch}`}
              document={document} state={appState} onRevoked={revoked} onInAppBackChange={onInAppBackChange} />
            : <MiniAppFrame key={`${document.app.id}:${frameEpoch}`} document={document} state={appState} onRevoked={revoked} onRuntimeReady={handleRuntimeReady} onInAppBackChange={onInAppBackChange} />
          : appState.status === "active" ? <p role="status" className="mx-4 mt-4 rounded-lg bg-inset px-3 py-3 text-[13px] text-ink-secondary">{t("computer.miniApps.desktopRequired")}</p>
          : <p role="status" className="mx-4 mt-4 rounded-lg bg-inset px-3 py-3 text-[13px] text-ink-secondary">{t("computer.miniApps.archivedContent")}</p>}
      </> : !error && <p role="status" className="flex items-center gap-2 px-4 py-8 text-[13px] text-ink-secondary"><Loader2 size={15} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />{t("computer.miniApps.opening")}</p>}
    </div>
  );
}
