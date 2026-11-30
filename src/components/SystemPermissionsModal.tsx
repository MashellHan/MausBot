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
import { cn } from "@/lib/cn";
import { browserAvailable, builtInBrowserEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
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
const FOCUSABLE =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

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

export function SystemPermissionsModal() {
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
    if (!modal.open) {
      hadMissingOnOpen.current = false;
      setAllFocusedReady(false);
      setActionError(null);
      return;
    }
    void refreshAll();
    const timer = window.setInterval(() => {
      void refreshAll();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [modal.open, refreshAll]);

  const focusSet = useMemo(() => new Set<SystemPermissionId>(modal.focusPermissions), [modal.focusPermissions]);

  const resolved = useMemo(() => {
    const items = resolveSystemPermissions({
      platform: liveCaps.host.platform,
      remote: liveCaps.remote || window.ogb?.remoteClient?.active === true,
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

  const missingCount = resolved.filter((entry) => entry.status === "missing").length;
  const focusedMissing = resolved.filter(
    (entry) => (focusSet.size === 0 || focusSet.has(entry.definition.id)) && entry.status !== "granted",
  ).length;
  const needsRelaunch = resolved.some(
    (entry) => entry.definition.requiresRelaunch && entry.status !== "granted",
  );

  useEffect(() => {
    if (!modal.open) return;
    if (focusedMissing > 0 || missingCount > 0) {
      hadMissingOnOpen.current = true;
      setAllFocusedReady(false);
      return;
    }
    if (hadMissingOnOpen.current && focusedMissing === 0 && resolved.length > 0) {
      setAllFocusedReady(true);
      const timer = window.setTimeout(() => {
        closeSystemPermissionsModal({ dismissForSession: false });
      }, AUTO_CLOSE_DELAY_MS);
      return () => window.clearTimeout(timer);
    }
  }, [focusedMissing, missingCount, modal.open, resolved.length]);

  useEffect(() => {
    if (!modal.open) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (!isTop() || !dialogRef.current) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closeSystemPermissionsModal({ dismissForSession: true });
        return;
      }
      if (event.key === "Tab") {
        const controls = [...dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
        if (controls.length === 0) return;
        const idx = controls.indexOf(document.activeElement as HTMLElement);
        const next = idx < 0 ? 0 : (idx + (event.shiftKey ? -1 : 1) + controls.length) % controls.length;
        event.preventDefault();
        controls[next]?.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [isTop, modal.open]);

  if (!modal.open) return null;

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
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent/15 text-accent">
                <Shield size={18} aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <h2 id="system-permissions-title" className="text-[16px] font-semibold leading-6 text-ink">
                  {t("systemPermissions.modal.title")}
                </h2>
                <p className="mt-0.5 text-[13px] leading-5 text-ink-secondary">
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
              <CheckCircle2 size={16} aria-hidden="true" />
              <span>{t("systemPermissions.modal.readyBanner")}</span>
            </div>
          )}

          {actionError && (
            <div
              role="alert"
              className="mx-5 mt-3 flex items-center gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-[13px] text-danger"
            >
              <AlertTriangle size={15} aria-hidden="true" />
              <span className="min-w-0 flex-1 break-words">{actionError}</span>
            </div>
          )}

          <div className="flex-1 space-y-2.5 overflow-y-auto px-5 py-4">
            {resolved.map((entry) => {
              const { definition, status, highlighted } = entry;
              const Icon = PERMISSION_ICON[definition.id];
              const isBusy = busyId === definition.id;
              const isActionable = status !== "granted";
              const canOpenSystemSettings = Boolean(definition.settingsPane && window.ogb?.permOpenSettings);
              const showPrimaryGrant =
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
                    "flex flex-col gap-2.5 rounded-xl border p-3.5 transition-colors",
                    highlighted && isActionable
                      ? "border-warning/40 bg-warning/[0.06]"
                      : "border-hairline/40 bg-card",
                  )}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <span
                        className={cn(
                          "mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg",
                          status === "granted"
                            ? "bg-success/15 text-success"
                            : status === "missing"
                              ? "bg-warning/15 text-warning"
                              : "bg-raised text-ink-secondary",
                        )}
                      >
                        <Icon size={15} aria-hidden="true" />
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[14px] font-medium leading-5 text-ink">
                            {t(definition.titleKey as LocaleKey)}
                          </span>
                          <span className={cn("ui-chip", statusPillClasses(status))}>
                            {status === "granted" && <Check size={12} aria-hidden="true" />}
                            {statusLabel(status)}
                          </span>
                        </div>
                        <p className="mt-0.5 text-[12px] leading-4 text-ink-secondary">
                          {t(definition.descriptionKey as LocaleKey)}
                        </p>
                      </div>
                    </div>
                  </div>

                  {isActionable && (showPrimaryGrant || canOpenSystemSettings) && (
                    <div className="flex flex-wrap items-center gap-2 ps-9">
                      {showPrimaryGrant && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleRequest(entry)}
                          className="ui-button ui-button-md ui-button-primary"
                        >
                          {isBusy && <Loader2 size={13} className="animate-spin" />}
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
                            !showPrimaryGrant && "ui-button-primary",
                          )}
                        >
                          <ExternalLink size={13} aria-hidden="true" />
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
                <RefreshCw size={13} className={cn(refreshing && "animate-spin")} aria-hidden="true" />
                {t("systemPermissions.action.refresh")}
              </button>
              {typeof window.ogb?.relaunch === "function" && needsRelaunch && (
                <button
                  type="button"
                  onClick={relaunch}
                  className="ui-button ui-button-md"
                >
                  <RotateCcw size={13} aria-hidden="true" />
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

  if (capabilities.remote || window.ogb?.remoteClient?.active) return null;

  const missingCount = resolveSystemPermissions({
    platform: capabilities.host.platform,
    remote: capabilities.remote,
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
