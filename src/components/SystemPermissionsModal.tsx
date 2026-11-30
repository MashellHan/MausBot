import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Accessibility,
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ExternalLink,
  Globe,
  Loader2,
  Mic,
  Monitor,
  RefreshCw,
  RotateCcw,
  Shield,
  X,
  type LucideIcon,
} from "lucide-react";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { browserAvailable, builtInBrowserEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { pageOnRemoteServer } from "@/lib/local-computer";
import { isRemoteClientSession } from "@/lib/pwa-transport";
import {
  closeSystemPermissionsModal,
  openSystemPermissionsModal,
  useSystemPermissionsModal,
} from "@/lib/system-permissions-modal";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { api, useStore, type ConfigStatus } from "@/state/store";
import type { LocaleKey } from "@/locales";
import {
  resolveSystemPermissions,
  type ResolvedSystemPermission,
  type SystemPermissionId,
  type SystemPermissionStatus,
} from "../../shared/permissions";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { Layer, useIsTopLayer } from "./Layer";
import { SettingRow } from "./SettingsPrimitives";

const POLL_INTERVAL_MS = 3_000;
const AUTO_CLOSE_DELAY_MS = 950;

const PERMISSION_ICON: Record<SystemPermissionId, LucideIcon> = {
  accessibility: Accessibility,
  screen: Monitor,
  automation: Bot,
  localComputer: Shield,
  browserUse: Globe,
  microphone: Mic,
};

function statusLabel(status: SystemPermissionStatus): string {
  switch (status) {
    case "granted":
      return t("systemPermissions.status.granted");
    case "missing":
      return t("systemPermissions.status.missing");
    case "unavailable":
      return t("systemPermissions.status.unavailable");
    case "not-applicable":
      return t("systemPermissions.status.notApplicable");
  }
}

function statusPillClasses(status: SystemPermissionStatus): string {
  switch (status) {
    case "granted":
      return "bg-success/15 text-success";
    case "missing":
      return "bg-warning/15 text-warning";
    case "unavailable":
      return "bg-danger/15 text-danger";
    case "not-applicable":
      return "bg-raised text-ink-tertiary";
  }
}

function iconStatusClass(status: SystemPermissionStatus): string {
  switch (status) {
    case "granted":
      return "text-success";
    case "missing":
      return "text-warning";
    case "unavailable":
      return "text-danger";
    case "not-applicable":
      return "text-ink-tertiary";
  }
}

function sortResolvedPermissions(items: readonly ResolvedSystemPermission[]): ResolvedSystemPermission[] {
  const rank = (entry: ResolvedSystemPermission): number => {
    if (entry.highlighted && entry.status !== "granted") return 0;
    if (entry.status === "missing") return 1;
    if (entry.status === "unavailable") return 2;
    if (entry.highlighted) return 3;
    return 4;
  };
  return [...items].sort((a, b) => rank(a) - rank(b));
}

function SystemPermissionsDialog() {
  const modal = useSystemPermissionsModal();
  const isTop = useIsTopLayer();
  const { state, dispatch } = useStore();
  const { capabilities } = useDesktopCapabilities();
  const ownerOrAdmin = useOwnerOrAdmin();
  const [permSnapshot, setPermSnapshot] = useState<{ mic: string; pageMic?: "allowed" | "refused" } | null>(null);
  const [liveCaps, setLiveCaps] = useState<DesktopCapabilities>(capabilities);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<SystemPermissionId | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [allFocusedReady, setAllFocusedReady] = useState(false);
  const hadMissingOnOpen = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  const dismiss = useCallback(() => {
    if (!isTop()) return;
    closeSystemPermissionsModal({ dismissForSession: true });
  }, [isTop]);

  useModalDialog(dialogRef, dismiss);

  useEffect(() => {
    setLiveCaps(capabilities);
  }, [capabilities]);

  const refreshAll = useCallback(async () => {
    setRefreshing(true);
    try {
      const [nextPerm, nextCaps, nextConfig] = await Promise.all([
        window.ogb?.permStatus?.().catch(() => null) ?? Promise.resolve(null),
        window.ogb?.getCapabilities?.().catch(() => null) ?? Promise.resolve(null),
        api<ConfigStatus>("/api/config").catch(() => null),
      ]);
      if (nextPerm) setPermSnapshot(nextPerm);
      if (nextCaps) setLiveCaps(nextCaps);
      if (nextConfig) dispatch({ type: "configStatus", config: nextConfig });
    } finally {
      setRefreshing(false);
    }
  }, [dispatch]);

  useEffect(() => {
    void refreshAll();
    const timer = window.setInterval(() => {
      void refreshAll();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [refreshAll]);

  const focusSet = useMemo(() => new Set<SystemPermissionId>(modal.focusPermissions), [modal.focusPermissions]);

  const resolved = useMemo(() => {
    const items = resolveSystemPermissions({
      platform: liveCaps.host.platform,
      remote: isRemoteClientSession() || pageOnRemoteServer(liveCaps),
      desktopBridge: Boolean(window.ogb),
      localComputer: liveCaps.localComputer,
      permStatus: permSnapshot,
      browserEnabled: builtInBrowserEnabled(state.config),
      browserAvailable: browserAvailable(state.config),
      browserInstallable: state.config?.browserEngine?.installable === true,
      missingHints: focusSet,
    }).filter((entry) => entry.status !== "not-applicable");
    return sortResolvedPermissions(items);
  }, [focusSet, liveCaps, permSnapshot, state.config]);

  const targetEntries = useMemo(
    () => (focusSet.size > 0
      ? resolved.filter((entry) => focusSet.has(entry.definition.id))
      : resolved.filter((entry) => entry.status === "missing")),
    [focusSet, resolved],
  );

  const targetsPending = focusSet.size > 0
    ? targetEntries.some((entry) => entry.status !== "granted")
    : targetEntries.length > 0;

  const primaryActionId = useMemo(() => {
    const actionable = resolved.find((entry) => {
      if (entry.status === "granted") return false;
      const canPrimary =
        entry.definition.id === "microphone"
        || entry.definition.id === "localComputer"
        || (entry.definition.id === "browserUse" && ownerOrAdmin !== false)
        || Boolean(entry.definition.settingsPane && window.ogb?.permOpenSettings);
      return canPrimary;
    });
    return actionable?.definition.id ?? null;
  }, [ownerOrAdmin, resolved]);

  const needsRelaunch = resolved.some(
    (entry) => entry.definition.requiresRelaunch && entry.status !== "granted",
  );

  useEffect(() => {
    if (targetsPending) {
      hadMissingOnOpen.current = true;
      setAllFocusedReady(false);
      return;
    }
    if (hadMissingOnOpen.current && resolved.length > 0) {
      setAllFocusedReady(true);
      const timer = window.setTimeout(() => {
        closeSystemPermissionsModal({ dismissForSession: false });
      }, AUTO_CLOSE_DELAY_MS);
      return () => window.clearTimeout(timer);
    }
  }, [resolved.length, targetsPending]);

  const runAction = async (id: SystemPermissionId, fn: () => Promise<void>) => {
    setBusyId(id);
    setActionError(null);
    try {
      await fn();
      await refreshAll();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleRequest = (item: ResolvedSystemPermission) => {
    const id = item.definition.id;
    if (id === "microphone") {
      return void runAction(id, async () => {
        const granted = await window.ogb?.permRequestMic?.();
        if (granted === false) {
          await window.ogb?.permOpenSettings?.("mic");
        }
      });
    }
    if (id === "localComputer") {
      return void runAction(id, async () => {
        await window.ogb?.localControl?.retry?.();
      });
    }
    if (id === "browserUse") {
      return void runAction(id, async () => {
        if (!builtInBrowserEnabled(state.config) && ownerOrAdmin !== false) {
          const config = await api<ConfigStatus>("/api/config", {
            method: "PATCH",
            body: JSON.stringify({ features: { browser: true } }),
          });
          dispatch({ type: "configStatus", config });
        } else {
          closeSystemPermissionsModal({ dismissForSession: false });
          dispatch({ type: "toggleAppSettings", open: true, section: "desktops" });
        }
      });
    }
    if (item.definition.settingsPane) {
      const pane = item.definition.settingsPane;
      return void runAction(id, async () => {
        await window.ogb?.permOpenSettings?.(pane);
      });
    }
  };

  const handleOpenSettings = (item: ResolvedSystemPermission) => {
    const pane = item.definition.settingsPane;
    if (!pane) return;
    void runAction(item.definition.id, async () => {
      await window.ogb?.permOpenSettings?.(pane);
    });
  };

  const relaunch = () => {
    void window.ogb?.relaunch?.().catch((cause) => {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    });
  };

  return (
    <Layer modal>
      <div
        className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-4"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) {
            closeSystemPermissionsModal({ dismissForSession: true });
          }
        }}
      >
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="system-permissions-title"
          tabIndex={-1}
          data-system-permissions-modal=""
          className="ui-modal flex max-h-[85vh] w-full max-w-[560px] flex-col overflow-hidden text-ink focus:outline-none"
        >
          <div className="flex items-start justify-between gap-3 px-5 py-4">
            <div className="flex min-w-0 items-start gap-3">
              <Shield size={16} aria-hidden="true" className="mt-1 shrink-0 text-accent" />
              <div className="min-w-0">
                <h2 id="system-permissions-title" className="text-[20px] font-semibold leading-6 tracking-[-0.01em] text-ink">
                  {t("systemPermissions.modal.title")}
                </h2>
                <p className="mt-1 text-[13px] leading-5 text-ink-secondary">
                  {modal.reason ? modal.reason : t("systemPermissions.modal.subtitle")}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => closeSystemPermissionsModal({ dismissForSession: true })}
              aria-label={t("common.close")}
              className="ui-icon-button shrink-0"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>

          <div className="ui-modal-divider" />

          {allFocusedReady && (
            <div
              role="status"
              data-permissions-ready=""
              className="mx-5 mt-3 flex items-center gap-2 rounded-xl border border-success/30 bg-success/10 px-3 py-2 text-[13px] font-medium text-success"
            >
              <CheckCircle2 size={14} aria-hidden="true" />
              <span>{t("systemPermissions.modal.readyBanner")}</span>
            </div>
          )}

          {actionError && (
            <div
              role="alert"
              className="mx-5 mt-3 flex items-center gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-[13px] text-danger"
            >
              <AlertTriangle size={14} aria-hidden="true" />
              <span className="min-w-0 flex-1 break-words">{actionError}</span>
            </div>
          )}

          <div className="flex-1 space-y-2 overflow-y-auto px-5 py-4">
            {resolved.map((entry) => {
              const { definition, status, highlighted } = entry;
              const Icon = PERMISSION_ICON[definition.id];
              const isBusy = busyId === definition.id;
              const isActionable = status !== "granted";
              const isPrimaryCard = primaryActionId === definition.id;
              const canOpenSystemSettings = Boolean(definition.settingsPane && window.ogb?.permOpenSettings);
              const showRequestButton =
                isActionable
                && (definition.id === "microphone"
                  || definition.id === "localComputer"
                  || (definition.id === "browserUse" && ownerOrAdmin !== false));

              return (
                <div
                  key={definition.id}
                  data-permission-id={definition.id}
                  data-permission-status={status}
                  className={cn(
                    "flex flex-col gap-2 rounded-xl border p-3 transition-colors motion-reduce:transition-none",
                    highlighted && isActionable
                      ? "border-warning/40 bg-warning/[0.06]"
                      : "border-hairline bg-card",
                  )}
                >
                  <div className="flex items-start gap-3">
                    <Icon size={16} aria-hidden="true" className={cn("mt-0.5 shrink-0", iconStatusClass(status))} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13px] font-medium leading-[18px] text-ink">
                          {t(definition.titleKey as LocaleKey)}
                        </span>
                        <span className={cn("ui-chip", statusPillClasses(status))}>
                          {status === "granted" && <Check size={14} aria-hidden="true" />}
                          {statusLabel(status)}
                        </span>
                      </div>
                      <p className="mt-1 text-[12px] leading-4 text-ink-secondary">
                        {t(definition.descriptionKey as LocaleKey)}
                      </p>
                    </div>
                  </div>

                  {isActionable && (showRequestButton || canOpenSystemSettings) && (
                    <div className="flex flex-wrap items-center gap-2 ps-7">
                      {showRequestButton && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleRequest(entry)}
                          className={cn(
                            "ui-button ui-button-md",
                            isPrimaryCard && "ui-button-primary",
                          )}
                        >
                          {isBusy && <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                          {definition.id === "browserUse"
                            ? t("systemPermissions.action.enableBrowser")
                            : definition.id === "localComputer"
                              ? t("systemPermissions.action.checkControl")
                              : t("systemPermissions.action.grant")}
                        </button>
                      )}
                      {canOpenSystemSettings && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleOpenSettings(entry)}
                          className={cn(
                            "ui-button ui-button-md",
                            !showRequestButton && isPrimaryCard && "ui-button-primary",
                          )}
                        >
                          <ExternalLink size={14} aria-hidden="true" />
                          {t("systemPermissions.action.openSettings")}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="ui-modal-divider" />

          <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void refreshAll()}
                disabled={refreshing}
                className="ui-button ui-button-md"
              >
                <RefreshCw size={14} className={cn(refreshing && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
                {t("systemPermissions.action.refresh")}
              </button>
              {typeof window.ogb?.relaunch === "function" && needsRelaunch && (
                <button
                  type="button"
                  onClick={relaunch}
                  className="ui-button ui-button-md"
                >
                  <RotateCcw size={14} aria-hidden="true" />
                  {t("systemPermissions.action.relaunch")}
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => closeSystemPermissionsModal({ dismissForSession: true })}
              className="ui-button ui-button-md"
            >
              {t("notice.notNow")}
            </button>
          </div>
        </div>
      </div>
    </Layer>
  );
}

export function SystemPermissionsModal() {
  const modal = useSystemPermissionsModal();
  if (!modal.open) return null;
  return <SystemPermissionsDialog />;
}

/** Settings row for opening SystemPermissionsModal directly from Settings -> This app / Desktops. */
export function SystemPermissionsSettingsRow() {
  const { capabilities } = useDesktopCapabilities();
  const { state } = useStore();
  const [permSnapshot, setPermSnapshot] = useState<{ mic: string; pageMic?: "allowed" | "refused" } | null>(null);

  useEffect(() => {
    if (!window.ogb?.permStatus) return;
    let alive = true;
    void window.ogb.permStatus().then((snap) => {
      if (alive) setPermSnapshot(snap);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  if (isRemoteClientSession() || pageOnRemoteServer(capabilities)) return null;

  const missingCount = resolveSystemPermissions({
    platform: capabilities.host.platform,
    remote: false,
    desktopBridge: Boolean(window.ogb),
    localComputer: capabilities.localComputer,
    permStatus: permSnapshot,
    browserEnabled: builtInBrowserEnabled(state.config),
    browserAvailable: browserAvailable(state.config),
    browserInstallable: state.config?.browserEngine?.installable === true,
  }).filter((entry) => entry.status === "missing").length;

  return (
    <SettingRow
      title={t("systemPermissions.settings.title")}
      subtitle={
        missingCount > 0
          ? t("systemPermissions.settings.missingCount", { count: missingCount })
          : t("systemPermissions.settings.allReady")
      }
    >
      <button
        type="button"
        data-open-system-permissions=""
        onClick={() => openSystemPermissionsModal()}
        className="ui-button"
      >
        {t("systemPermissions.settings.manage")}
      </button>
    </SettingRow>
  );
}
