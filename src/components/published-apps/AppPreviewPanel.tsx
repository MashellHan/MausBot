import { useEffect, useRef, useState } from "react";
import { AppWindow, ExternalLink, Maximize, Minimize, RotateCw, Shrink, X } from "lucide-react";

import { useCaptionChrome, useDesktopCapabilities } from "@/components/DesktopCapabilities";
import { openExternalLink } from "@/lib/app-links";
import { closeAppPreview, useAppPreview } from "@/lib/app-preview";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { PANEL_MIN_WIDTH, useComputerPanelResize } from "../computer-panel-resize";
import { useDualModeFullscreen } from "../use-dual-mode-fullscreen";
import { SiteFrame } from "../lazy-views";

/** The published app a card's Preview or a link in a message opened, beside the conversation where the Computer panel
 * sits. One panel has that side at a time: it gives way when another one opens. */
export function AppPreviewPanel() {
  const preview = useAppPreview();
  const { otherPanel, activeView } = useStoreSelector((s) => ({
    otherPanel: s.computerOpen || s.settingsOpen || s.inspectorOpen || s.activityOpen,
    activeView: s.activeView,
  }), sameFields);
  const hadOtherPanel = useRef(otherPanel);
  useEffect(() => {
    if (otherPanel && !hadOtherPanel.current) closeAppPreview();
    hadOtherPanel.current = otherPanel;
  }, [otherPanel]);
  if (!preview || otherPanel || activeView !== "chat") return null;
  return <PreviewPanel key={preview.url} url={preview.url} title={preview.title} loginOnly={preview.loginOnly === true} />;
}

function PreviewPanel({ url, title, loginOnly }: { url: string; title: string; loginOnly: boolean }) {
  const { dragProps } = useCaptionChrome();
  const macInset = useDesktopCapabilities().capabilities.windowChrome === "mac-inset";
  const { panelWidth, maxWidth, separatorRef, separatorWidth, onSeparatorKeyDown, onResizeStart, onResizeMove, onResizeEnd } = useComputerPanelResize();
  const [attempt, setAttempt] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [fullscreenError, setFullscreenError] = useState("");
  const panelRef = useRef<HTMLElement>(null);
  const { maximized, fullscreen, toggleMaximize, toggleFullscreen } = useDualModeFullscreen({
    panelRef,
    resetKey: url,
    onError: setFullscreenError,
  });
  return (
    <aside
      ref={panelRef}
      aria-label={t("publishedApps.preview.aria", { name: title })}
      data-app-preview={url}
      data-app-preview-maximized={maximized ? "true" : undefined}
      data-app-preview-fullscreen={fullscreen ? "true" : undefined}
      style={maximized ? undefined : { width: panelWidth }}
      className={maximized
        ? "fixed inset-0 z-50 flex flex-col bg-panel text-ink"
        : "animate-panel-in motion-reduce:animate-none relative flex h-full shrink-0 flex-col border-s border-hairline/40 bg-panel max-md:absolute max-md:inset-0 max-md:z-40 max-md:w-full!"}
    >
      {!maximized && (
        <div
          ref={separatorRef}
          role="separator"
          aria-orientation="vertical"
          aria-label={t("computer.resizeAria")}
          aria-valuemin={PANEL_MIN_WIDTH}
          aria-valuemax={maxWidth}
          aria-valuenow={separatorWidth ?? undefined}
          tabIndex={0}
          onKeyDown={onSeparatorKeyDown}
          onPointerDown={(event) => { setDragging(true); onResizeStart(event); }}
          onPointerMove={onResizeMove}
          onPointerUp={(event) => { setDragging(false); onResizeEnd(event); }}
          onPointerCancel={(event) => { setDragging(false); onResizeEnd(event); }}
          className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize hover:bg-accent/40 focus-visible:bg-accent/60 max-md:hidden"
        />
      )}
      <header
        {...dragProps}
        className={cn(
          "flex items-center gap-1 py-2.5 pr-3",
          maximized ? (macInset ? "pl-[86px]" : "pl-4") : "ml-1.5 pl-2.5",
        )}
      >
        <div className="min-w-0 flex-1">
          <h2 dir="auto" className="truncate text-[14px] font-semibold text-ink">{title}</h2>
          <p dir="ltr" className="truncate text-[12px] text-ink-secondary" title={url}>{new URL(url).host}</p>
        </div>
        <button type="button" className="ui-icon-button shrink-0" aria-label={t("webPanels.page.reload")} title={t("webPanels.page.reload")} onClick={() => setAttempt((n) => n + 1)}><RotateCw size={16} /></button>
        <button
          type="button"
          data-app-preview-maximize
          aria-pressed={maximized}
          aria-label={t(maximized ? "browser.panel.restore" : "browser.panel.maximize")}
          title={t(maximized ? "browser.panel.restore" : "browser.panel.maximizeHint")}
          onClick={toggleMaximize}
          className="ui-icon-button shrink-0"
        >
          {maximized ? <Shrink size={16} aria-hidden="true" /> : <AppWindow size={16} aria-hidden="true" />}
        </button>
        <button
          type="button"
          data-app-preview-fullscreen
          aria-pressed={fullscreen}
          aria-label={t(fullscreen ? "browser.panel.exitFullscreen" : "browser.panel.fullscreen")}
          title={t(fullscreen ? "browser.panel.exitFullscreen" : "browser.panel.fullscreenHint")}
          onClick={toggleFullscreen}
          className="ui-icon-button shrink-0"
        >
          {fullscreen ? <Minimize size={16} aria-hidden="true" /> : <Maximize size={16} aria-hidden="true" />}
        </button>
        <button type="button" className="ui-icon-button shrink-0" aria-label={t("webPanels.page.openInBrowser")} title={t("webPanels.page.openInBrowser")} onClick={() => void openExternalLink(url).catch(() => undefined)}><ExternalLink size={16} /></button>
        <button type="button" className="ui-icon-button shrink-0" aria-label={t("publishedApps.preview.close")} title={t("publishedApps.preview.close")} onClick={closeAppPreview}><X size={18} /></button>
      </header>
      {fullscreenError && (
        <p role="alert" className="mx-3 mb-2 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">
          {fullscreenError}
        </p>
      )}
      {/* A cross-origin frame swallows the pointer, so the resize drag would stop the moment it crossed the site. */}
      <div className={dragging ? "pointer-events-none flex min-h-0 flex-1 flex-col" : "flex min-h-0 flex-1 flex-col"}>
        <SiteFrame url={url} title={title} loginOnly={loginOnly} attempt={attempt} />
      </div>
    </aside>
  );
}
