import { useEffect, useState } from "react";
import { ArrowDownToLine, ArrowUpRight, Check, HelpCircle, Info, Keyboard, Loader2, MessageSquare, RefreshCw, Sparkles } from "lucide-react";

import { appVersion, openExternalLink } from "@/lib/app-links";
import { productName } from "@/lib/brand";
import { cloudPlanLabel } from "@/lib/cloud-plan";
import { pageIsThisComputer } from "@/lib/companion-bridge";
import { t } from "@/lib/i18n";
import { useOtherServerName } from "@/lib/other-server";
import { serverCheckPhase, serverUpdateRow, type ServerUpdateCheck, type ServerUpdatePhase } from "@/lib/server-update";
import { updaterMessage, useUpdaterState, type UpdaterState } from "@/lib/updater";
import { includedUsePercent } from "@/lib/usage-meter";
import { api } from "@/state/api";

import { useCloudPlanSnapshot } from "./CloudTrialNotice";
import { useAccountSummary } from "./settings/account-summary-core";
import { shortcutLabel } from "./ShortcutHint";
import type { SidebarMenuItem } from "./SidebarPopoverMenu";

export type UpdatePhase =
  | UpdaterState["status"]
  | "up-to-date"
  | "available"
  | "reload";

export function updatePhase(state: UpdaterState | null, upToDate: boolean): UpdatePhase {
  const status = state?.status ?? "idle";
  if (status !== "idle") return status;
  return upToDate ? "up-to-date" : "idle";
}

export function updateLabel(phase: UpdatePhase, state: UpdaterState | null): string {
  switch (phase) {
    case "downloading":
      return state?.percent == null
        ? t("sidebar.update.startingDownload")
        : t("sidebar.update.downloading", { percent: Math.round(state.percent) });
    case "preparing":
      return t("sidebar.update.preparing");
    case "downloaded":
      return (
        state?.installMode === "handoff"
          ? t("sidebar.update.readyInstall", { app: productName(), version: state?.version ?? "" })
          : t("sidebar.update.ready", { app: productName(), version: state?.version ?? "" })
      ).replace("  ", " ");
    case "installing":
      return (
        updaterMessage(state) ||
        (state?.installMode === "handoff"
          ? t("sidebar.update.openingTerminal")
          : t("sidebar.update.installing"))
      );
    case "checking":
      return t("sidebar.update.checking");
    case "handed-off":
      return t("sidebar.update.handedOff");
    case "error":
      return updaterMessage(state)?.trim() || t("sidebar.update.failed");
    case "up-to-date":
      return t("sidebar.update.upToDate");
    default:
      return t("sidebar.update.check");
  }
}

export function updateBusy(phase: UpdatePhase, pending = false): boolean {
  return pending || phase === "checking" || phase === "downloading" || phase === "preparing" || phase === "installing";
}

export function UpdateIcon({ phase, pending, size = 18 }: { phase: UpdatePhase; pending: boolean; size?: number }) {
  if (updateBusy(phase, pending)) return <Loader2 size={size} className="animate-spin" />;
  if (phase === "up-to-date") return <Check size={size} />;
  if (phase === "downloaded") return <ArrowDownToLine size={size} />;
  return <RefreshCw size={size} />;
}

export function updateHasButton(phase: UpdatePhase): boolean {
  return phase === "downloading" || phase === "preparing" || phase === "downloaded" || phase === "installing";
}

export function updateNoteworthy(phase: UpdatePhase, pending = false): boolean {
  return pending || (phase !== "idle" && phase !== "up-to-date" && phase !== "checking");
}

export interface UpdateEntry {
  item: SidebarMenuItem;
  phase: UpdatePhase;
  pending: boolean;
  label: string;
  source?: "desktop" | "server";
  installMode?: string;
  manualReleaseUrl?: string;
}

/** The update a Simple account menu raises to its top row: one waiting to be installed, or one that failed. */
export function simpleUpdateTop(entry: Pick<UpdateEntry, "phase" | "source" | "installMode" | "manualReleaseUrl"> | null): { label: string; action: string } | null {
  const ready = () => t("sidebar.update.readyShort");
  if (entry?.source === "desktop") {
    if (entry.phase === "downloaded") return { label: ready(), action: t(entry.installMode === "handoff" ? "sidebar.update.installAction" : "sidebar.update.restartAction") };
    if (entry.phase === "error") return { label: t("sidebar.update.failedShort"), action: t(entry.manualReleaseUrl ? "sidebar.update.openReleases" : "sidebar.update.retryAction") };
  }
  if (entry?.source === "server") {
    if (entry.phase === "available") return { label: ready(), action: t("sidebar.update.installAction") };
    if (entry.phase === "reload") return { label: ready(), action: t("sidebar.update.restartAction") };
  }
  return null;
}

export function useUpdateItem(): UpdateEntry | null {
  const state = useUpdaterState();
  const updater = window.ogb?.updater;
  const [pending, setPending] = useState(false);
  const [checkedAt, setCheckedAt] = useState(0);
  const status = state?.status ?? "idle";

  useEffect(() => setPending(false), [status]);

  const upToDate = Boolean(checkedAt) && (!state || state.status === "idle") && Date.now() - checkedAt < 3000;
  useEffect(() => {
    if (!upToDate) return;
    const timer = setTimeout(() => setCheckedAt(0), 3000);
    return () => clearTimeout(timer);
  }, [upToDate]);

  if (!updater || !state) return null;

  const phase = updatePhase(state, upToDate);
  const label = state.manualReleaseUrl
    ? t(state.status === "error" ? "sidebar.update.manualFailed" : "sidebar.update.manual")
    : updateLabel(phase, state);
  return {
    phase,
    pending,
    label,
    source: "desktop",
    installMode: state.installMode,
    manualReleaseUrl: state.manualReleaseUrl,
    item: {
      key: "update",
      label,
      icon: <UpdateIcon phase={phase} pending={pending} />,
      disabled: updateBusy(phase, pending) || (state.retryable === false && !state.manualReleaseUrl),
      keepOpen: true,
      attention: phase === "downloaded" || phase === "error",
      attentionTone: phase === "error" ? "danger" : "accent",
      onSelect: () => {
        if (state.manualReleaseUrl) return void openExternalLink(state.manualReleaseUrl);
        if (phase === "downloaded") {
          setPending(true);
          return void updater.install();
        }
        setCheckedAt(Date.now());
        void updater.check();
      },
    },
  };
}

/** Without the packaged app's updater the server cannot replace itself, so the row says whether a newer release exists and how to install it. */
export function useServerUpdateItem(enabled: boolean): UpdateEntry | null {
  const [phase, setPhase] = useState<ServerUpdatePhase>("idle");
  const [check, setCheck] = useState<ServerUpdateCheck | null>(null);
  const otherServer = useOtherServerName(enabled);

  useEffect(() => {
    if (phase !== "up-to-date") return;
    const timer = setTimeout(() => setPhase("idle"), 3000);
    return () => clearTimeout(timer);
  }, [phase]);

  if (!enabled) return null;
  const row = serverUpdateRow(phase, check, appVersion(), otherServer);
  return {
    phase,
    pending: false,
    label: row.label,
    source: "server",
    item: {
      key: "update",
      label: row.label,
      subtitle: row.subtitle,
      icon: <UpdateIcon phase={phase} pending={false} />,
      disabled: phase === "checking",
      keepOpen: true,
      attention: phase === "available" || phase === "reload" || phase === "error",
      attentionTone: phase === "error" ? "danger" : "accent",
      onSelect: () => {
        if (phase === "available" && check?.releaseUrl) return void openExternalLink(check.releaseUrl);
        if (phase === "reload") return window.location.reload();
        setPhase("checking");
        void api<ServerUpdateCheck>("/api/updates/check", { timeoutMs: 20_000 })
          .then((next) => {
            setCheck(next);
            setPhase(serverCheckPhase(next));
          })
          .catch(() => setPhase("error"));
      },
    },
  };
}

function keyHint(label: string | null | undefined): React.ReactNode {
  return label ? <span aria-hidden="true" className="shrink-0 text-[12px] leading-4 text-ink-tertiary">{label}</span> : undefined;
}

export interface HelpActions {
  onShortcuts: () => void;
  onAbout: () => void;
  onHelp: () => void;
  onFeedback: () => void;
  onWhatsNew?: () => void;
}

/** Help's rows, in the account menu's Help submenu on a phone and behind the sidebar's Help button elsewhere. */
export function helpMenuItems({ update, onShortcuts, onAbout, onHelp, onFeedback, onWhatsNew }: HelpActions & { update: SidebarMenuItem | null }): SidebarMenuItem[] {
  return [
    { key: "help", label: t("sidebar.menu.help"), icon: <HelpCircle size={16} />, onSelect: onHelp },
    ...(onWhatsNew ? [{ key: "whats-new", label: t("sidebar.menu.whatsNew"), icon: <Sparkles size={16} />, onSelect: onWhatsNew }] : []),
    { key: "shortcuts", label: t("sidebar.menu.shortcuts"), icon: <Keyboard size={16} />, trailing: keyHint(shortcutLabel("shortcuts-cheat-sheet")), onSelect: onShortcuts },
    { key: "feedback", label: t("sidebar.menu.feedback"), icon: <MessageSquare size={16} />, onSelect: onFeedback },
    ...(update ? [{ ...update, separatorBefore: true }] : []),
    { key: "about", label: t("sidebar.menu.aboutApp", { app: productName() }), icon: <Info size={16} />, separatorBefore: !update, onSelect: onAbout },
  ];
}

/** The update row: this app's updater, else (a Cloud's page in the desktop window, which can't update the app) where that
 * happens, else the server's own check. */
export function useUpdateEntry(cloudHome: boolean): UpdateEntry | null {
  const desktopUpdate = useUpdateItem();
  const serverUpdate = useServerUpdateItem(!window.ogb?.updater);
  const openComputer = window.ogb?.rail?.openComputer;
  const elsewhere = !desktopUpdate && !pageIsThisComputer() && Boolean(window.ogb) && cloudHome && openComputer;
  if (desktopUpdate) return desktopUpdate;
  if (elsewhere) {
    const label = t("settings.updates.checkFrom", { place: t("rail.thisComputer") });
    return { phase: "idle", pending: false, label,
      item: { key: "update", label, wrap: true, icon: <RefreshCw size={16} />, trailing: <ArrowUpRight size={12} aria-hidden="true" className="text-ink-tertiary" />, onSelect: () => void openComputer("app").catch(() => {}) } };
  }
  return serverUpdate;
}

export interface PlanEntry {
  /** "Pro · 8% used this week", "Free · Add a Cloud" or the plan's name; none in a browser */
  line?: string;
  /** the paid Cloud plan's tightest meter, for the sidebar button's dial */
  percent: number | null;
  open: () => void;
}

/** Desktop-only plan summary for the standalone chrome rail, which runs outside the app's StoreProvider. */
export function useRailPlanEntry(): PlanEntry | null {
  const remote = window.ogb?.remoteClient?.active === true;
  const desktop = Boolean(window.ogb);
  const bridge = remote ? undefined : (window.ogb?.cloudAccount ? window.ogb?.cloudPlan : undefined);
  const snapshot = useCloudPlanSnapshot(bridge);
  const summary = useAccountSummary();
  const here = !remote && desktop && Boolean(window.ogb?.cloudAccount);
  if (!here) return null;
  const percent = snapshot?.status === "paid" && snapshot.usage?.meters.length ? includedUsePercent(snapshot.usage) : null;
  const line = percent !== null ? t("sidebar.menu.plan.used", { plan: summary.plan ?? cloudPlanLabel(snapshot?.tier), percent })
    : summary.signedIn === false || summary.plan === t("settings.account.free") ? t("sidebar.menu.plan.free") : summary.plan ?? undefined;
  return { ...(line ? { line } : {}), percent, open: () => {} };
}
