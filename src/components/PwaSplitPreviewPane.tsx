import { useEffect, useState, useSyncExternalStore } from "react";
import { PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import { cn } from "@/lib/cn";
import {
  closePwaSplitPreview,
  currentPwaSplitPreview,
  setPwaSplitPreviewActive,
  subscribePwaSplitPreview,
  type PanelFilePreview,
} from "@/lib/file-preview";
import { t } from "@/lib/i18n";
import { MessageFilePreview } from "./MessageFilePreview";

const TABLET_SIDEBAR_COLLAPSED_KEY = "openmausbot.pwaTabletSidebarCollapsed.v1";

function readTabletSidebarCollapsed(): boolean {
  try {
    return globalThis.sessionStorage?.getItem(TABLET_SIDEBAR_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeTabletSidebarCollapsed(collapsed: boolean): void {
  try {
    if (collapsed) globalThis.sessionStorage?.setItem(TABLET_SIDEBAR_COLLAPSED_KEY, "1");
    else globalThis.sessionStorage?.removeItem(TABLET_SIDEBAR_COLLAPSED_KEY);
  } catch {}
}

/** Persistent/collapsible left list state for Remote PWA tablet split-view (`>= 768px`). */
export function usePwaTabletSidebarCollapsed(enabled: boolean): [boolean, () => void, () => void] {
  const [collapsed, setCollapsed] = useState<boolean>(() => (enabled ? readTabletSidebarCollapsed() : false));
  useEffect(() => {
    if (!enabled) return;
    setCollapsed(readTabletSidebarCollapsed());
  }, [enabled]);
  const toggle = () => {
    setCollapsed((prev) => {
      const next = !prev;
      writeTabletSidebarCollapsed(next);
      return next;
    });
  };
  const expand = () => {
    setCollapsed(false);
    writeTabletSidebarCollapsed(false);
  };
  return [enabled && collapsed, toggle, expand];
}

/** Floating/corner sidebar collapse toggle shown in Remote PWA tablet split-view (`>= 768px`). */
export function PwaTabletSidebarToggle({
  collapsed,
  onToggle,
}: {
  collapsed: boolean;
  onToggle: () => void;
}) {
  const label = t(collapsed ? "pwa.tablet.showSidebar" : "pwa.tablet.hideSidebar");
  return (
    <button
      type="button"
      data-pwa-tablet-sidebar-toggle
      aria-label={label}
      aria-expanded={!collapsed}
      title={label}
      onClick={onToggle}
      className={cn(
        "hidden md:inline-flex size-9 shrink-0 items-center justify-center rounded-full border border-hairline/70 bg-card/90 text-ink-secondary shadow-xs backdrop-blur-sm transition-colors hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
        collapsed ? "absolute left-3 top-3 z-30" : "size-8 border-transparent bg-transparent shadow-none",
      )}
    >
      {collapsed ? <PanelLeftOpen size={17} aria-hidden="true" /> : <PanelLeftClose size={17} aria-hidden="true" />}
    </button>
  );
}

/**
 * Wide-tablet (`>= 1024px`) side-by-side preview & diff container for Remote PWA.
 * Renders beside ChatView so code diffs, markdown documents, and tables stay visible alongside chat,
 * with a one-click close control that returns to full-width chat.
 */
export function PwaSplitPreviewPane({
  enabled,
  botId,
  threadId,
}: {
  enabled: boolean;
  botId?: string;
  threadId?: string;
}) {
  useEffect(() => {
    setPwaSplitPreviewActive(enabled);
    return () => setPwaSplitPreviewActive(false);
  }, [enabled]);

  const file: PanelFilePreview | null = useSyncExternalStore(
    subscribePwaSplitPreview,
    currentPwaSplitPreview,
    () => null,
  );

  useEffect(() => {
    if (!enabled || !file) return;
    if (file.botId !== botId || file.message.threadId !== threadId) {
      closePwaSplitPreview();
    }
  }, [enabled, file, botId, threadId]);

  if (!enabled || !file) return null;
  if (file.botId !== botId || file.message.threadId !== threadId) return null;

  const isDiff = file.kind === "changes" && Boolean(file.original);
  return (
    <aside
      data-pwa-split-preview
      data-pwa-split-preview-kind={isDiff ? "changes" : (file.kind ?? "file")}
      aria-label={isDiff ? t("changes.title", { name: file.name }) : t("file.preview", { name: file.name })}
      className="relative flex h-full min-h-0 w-[clamp(360px,42vw,560px)] shrink-0 flex-col border-l-[0.5px] border-edge bg-panel text-ink"
    >
      <div className="flex items-center justify-between gap-2 border-b border-hairline/40 px-3 py-2">
        <span className="truncate text-[12px] font-medium text-ink-secondary">
          {t(isDiff ? "pwa.tablet.diffPane" : "pwa.tablet.previewPane")}
        </span>
        <button
          type="button"
          data-pwa-split-preview-close
          onClick={closePwaSplitPreview}
          aria-label={t("pwa.tablet.closePreview")}
          title={t("pwa.tablet.closePreview")}
          className="inline-flex min-h-8 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          <X size={14} aria-hidden="true" />
          <span>{t("pwa.tablet.closePreview")}</span>
        </button>
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <MessageFilePreview key={file.nonce} file={file} onBack={closePwaSplitPreview} />
      </div>
    </aside>
  );
}
