import {
  Accessibility,
  Bot,
  Check,
  ExternalLink,
  Globe,
  Loader2,
  Mic,
  Monitor,
  Shield,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type {
  ResolvedSystemPermission,
  SystemPermissionId,
  SystemPermissionStatus,
} from "../../shared/permissions";

export const PERMISSION_ICON: Record<SystemPermissionId, LucideIcon> = {
  accessibility: Accessibility,
  screen: Monitor,
  automation: Bot,
  localComputer: Shield,
  browserUse: Globe,
  microphone: Mic,
};

export function statusLabel(status: SystemPermissionStatus): string {
  switch (status) {
    case "granted":
      return t("systemPermissions.status.granted");
    case "missing":
      return t("systemPermissions.status.missing");
    case "pending":
      return t("systemPermissions.status.pending");
    case "unavailable":
      return t("systemPermissions.status.unavailable");
    case "not-applicable":
      return t("systemPermissions.status.notApplicable");
  }
}

export function statusPillClasses(status: SystemPermissionStatus): string {
  switch (status) {
    case "granted":
      return "bg-success/15 text-success";
    case "missing":
      return "bg-warning/15 text-warning";
    case "pending":
      return "bg-raised text-ink-secondary";
    case "unavailable":
      return "bg-danger/15 text-danger";
    case "not-applicable":
      return "bg-raised text-ink-tertiary";
  }
}

export function iconStatusClass(status: SystemPermissionStatus): string {
  switch (status) {
    case "granted":
      return "text-success";
    case "missing":
      return "text-warning";
    case "pending":
      return "text-ink-secondary";
    case "unavailable":
      return "text-danger";
    case "not-applicable":
      return "text-ink-tertiary";
  }
}

export function sortResolvedPermissions(items: readonly ResolvedSystemPermission[]): ResolvedSystemPermission[] {
  const rank = (entry: ResolvedSystemPermission): number => {
    if (entry.highlighted && entry.status !== "granted") return 0;
    if (entry.status === "missing") return 1;
    if (entry.status === "pending") return 2;
    if (entry.status === "unavailable") return 3;
    if (entry.highlighted) return 4;
    return 5;
  };
  return [...items].sort((a, b) => rank(a) - rank(b));
}

export function canShowPermissionRequestButton(
  entry: ResolvedSystemPermission,
  ownerOrAdmin: boolean | null,
): boolean {
  if (entry.status === "granted") return false;
  return (
    entry.definition.id === "microphone"
    || entry.definition.id === "localComputer"
    || (entry.definition.id === "browserUse" && ownerOrAdmin !== false)
  );
}

export function primaryPermissionActionId(
  resolved: readonly ResolvedSystemPermission[],
  ownerOrAdmin: boolean | null,
  canOpenSettingsBridge: boolean,
): SystemPermissionId | null {
  const hasAction = (entry: ResolvedSystemPermission): boolean => (
    entry.status !== "granted" && (
      canShowPermissionRequestButton(entry, ownerOrAdmin)
      || Boolean(entry.definition.settingsPane && canOpenSettingsBridge)
    )
  );
  const missingActionable = resolved.find((entry) => entry.status === "missing" && hasAction(entry));
  if (missingActionable) return missingActionable.definition.id;
  const fallbackActionable = resolved.find((entry) => entry.status !== "pending" && hasAction(entry));
  return fallbackActionable?.definition.id ?? null;
}

export function permissionRequestLabel(id: SystemPermissionId): string {
  if (id === "browserUse") return t("systemPermissions.action.enableBrowser");
  if (id === "localComputer") return t("systemPermissions.action.checkControl");
  return t("systemPermissions.action.grant");
}

export function SystemPermissionCard({
  entry,
  isBusy,
  isPrimaryCard,
  ownerOrAdmin,
  canOpenSettingsBridge,
  onRequest,
  onOpenSettings,
}: {
  entry: ResolvedSystemPermission;
  isBusy: boolean;
  isPrimaryCard: boolean;
  ownerOrAdmin: boolean | null;
  canOpenSettingsBridge: boolean;
  onRequest: (entry: ResolvedSystemPermission) => void;
  onOpenSettings: (entry: ResolvedSystemPermission) => void;
}) {
  const { definition, status, highlighted } = entry;
  const Icon = PERMISSION_ICON[definition.id];
  const isActionable = status !== "granted";
  const canOpenSystemSettings = Boolean(definition.settingsPane && canOpenSettingsBridge);
  const showRequestButton = canShowPermissionRequestButton(entry, ownerOrAdmin);

  return (
    <div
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
            {definition.id === "automation" && status === "pending"
              ? t("systemPermissions.item.automation.pendingDescription")
              : t(definition.descriptionKey as LocaleKey)}
          </p>
        </div>
      </div>

      {isActionable && (showRequestButton || canOpenSystemSettings) && (
        <div className="flex flex-wrap items-center gap-2 ps-7">
          {showRequestButton && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => onRequest(entry)}
              className={cn(
                "ui-button ui-button-md",
                isPrimaryCard && "ui-button-primary",
              )}
            >
              {isBusy && <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}
              {permissionRequestLabel(definition.id)}
            </button>
          )}
          {canOpenSystemSettings && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => onOpenSettings(entry)}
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
}
