import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { SettingsLook } from "./SettingsPrimitives";
import { useUpdatedOnce } from "@/hooks/use-updated-once";
import { ArrowUpRight, Check, ChevronDown, Loader2, RefreshCw } from "lucide-react";
import { useStore, type InstanceInfo } from "@/state/store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { InstanceProviderMark } from "./ProviderIcons";
import { useStoreActions, useStoreSelector } from "@/state/store-select";
import { engineDisplayName, warnedInstanceIds } from "@/lib/engine-rail";
import { cliUpdateStatus, useCliUpdate } from "./CliUpdates";
import { keyOnlyEngine } from "../../shared/engine-sign-in";

export function engineReady(instance: InstanceInfo): boolean {
  // Only found installed while its checks could not finish: its sign-in is not known yet.
  if (instance.snapshot.unverified === true) return false;
  if (instance.driverKind === "clineAgent" || instance.driverKind === "freehandAgent") {
    return instance.snapshot.state === "available" && instance.snapshot.authenticated === true;
  }
  return instance.snapshot.state === "available" &&
    ((instance.access === "custom" && !keyOnlyEngine(instance)) || instance.snapshot.authenticated !== false);
}

const providers: Record<string, string> = {
  claudeAgent: "Anthropic", codex: "OpenAI", grok: "xAI", grokAgent: "xAI",
  kimiAgent: "Moonshot AI", droidAgent: "Factory", cursorAgent: "Cursor",
  antigravityAgent: "Google", opencodeGo: "OpenCode", qwenAgent: "Qwen",
  hermesAgent: "Nous Research", clineAgent: "Cline", copilotAgent: "GitHub", commandCodeAgent: "Command Code", minimaxCodeAgent: "MiniMax", qoderAgent: "Qoder", kiroAgent: "Amazon Web Services", devinAgent: "Cognition", freehandAgent: "Freehand", piAgent: "pi.dev", mistral: "Mistral AI", mistralVibeAgent: "Mistral AI", minimax: "MiniMax", cerebras: "Cerebras", groq: "Groq", greenference: "Greenference", modelgo: "ModelGo", meta: "Meta", museCode: "Meta", deepseekAgent: "DeepSeek",
};

export function providerName(instance: InstanceInfo): string {
  return providers[instance.driverKind] ?? instance.driverKind;
}

/** What a card that stands for several accounts says about all of them. */
export interface EngineCardSummary { title: string; subtitle: string; ready: boolean; status: string; action: string }

/** The dot of an AI, or of a card's AIs, that can't run now: a warning only where something is set to run on one of them. */
export function NotReadyDot({ ids }: { ids: readonly string[] }) {
  const used = useStoreSelector((state) => { const warned = warnedInstanceIds(state); return ids.some((id) => warned.has(id)); });
  return <span className={cn("size-1.5 rounded-full", used ? "bg-warning" : "bg-ink-tertiary")} aria-hidden="true" />;
}

/** Children stay mounted so closing a card does not abandon an in-progress sign-in or a CLI path draft. `accounts`: every
 * AI the card stands for, when it stands for several. */
export function EngineCard({ instance, children, summary, bare = false, accounts }: { instance: InstanceInfo; children: ReactNode; summary?: EngineCardSummary; bare?: boolean; accounts?: readonly string[] }) {
  if (bare) return <div data-engine-card={instance.instanceId} className="min-w-0">{children}</div>;
  const ready = summary?.ready ?? engineReady(instance);
  const email = instance.snapshot.authenticated === true ? instance.snapshot.account?.email : undefined;
  const title = summary?.title ?? instance.displayName;
  const subtitle = summary?.subtitle ?? email ?? (instance.access === "custom"
    ? t("engines.library.custom")
    : providerName(instance));
  // Some CLIs return their executable name rather than a version.
  const version = instance.snapshot.version?.match(/\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?/)?.[0];
  const updatedTo = useUpdatedOnce(instance);
  const cli = useCliUpdate(instance);
  const cliStatus = ready && cli ? cliUpdateStatus(cli.row) : null;
  const cliOffered = cli?.row.state === "available";
  return (
    <details data-engine-card={instance.instanceId} className="group/engine min-w-0 rounded-2xl border border-hairline/40 bg-card transition-colors open:col-span-full open:border-hairline/70 hover:border-hairline/70">
      <summary className="cursor-pointer list-none rounded-2xl p-4 outline-none focus-visible:ring-2 focus-visible:ring-accent [&::-webkit-details-marker]:hidden">
        <div className="flex min-w-0 items-center gap-3">
          <span aria-hidden="true" className="flex size-12 shrink-0 items-center justify-center rounded-xl border border-hairline/30 bg-panel">
            <InstanceProviderMark instance={instance} size={28} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] font-semibold tracking-[-0.015em] text-ink" title={title}>{title}</div>
            <div className="mt-1 truncate text-[12px] text-ink-secondary" title={subtitle}>{subtitle}</div>
          </div>
          <ChevronDown size={16} aria-hidden="true" className="shrink-0 text-ink-secondary transition-transform group-open/engine:rotate-180 motion-reduce:transition-none" />
        </div>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-[11px] font-medium", ready ? "bg-success/10 text-success" : "bg-control text-ink-secondary")}>
            {ready ? <Check size={12} aria-hidden="true" /> : <NotReadyDot ids={accounts ?? [instance.instanceId]} />}
            {summary?.status ?? (ready ? t("onboarding.engines.ready") : instance.snapshot.state === "available" && instance.snapshot.authenticated === false
              ? t("model.signInRequired") : t("onboarding.engines.needsSetup"))}
          </span>
          {cliStatus ? (
            <span data-cli-update-status="" className={cn("text-[11px] font-medium tabular-nums", cliOffered ? "text-accent-text" : "text-ink-secondary")}>{cliStatus}</span>
          ) : summary ? (
            <span className={cn("text-[11px] font-medium", ready ? "text-ink-secondary" : "text-accent-text")}>{summary.action}</span>
          ) : ready ? (
            <span className="text-[11px] tabular-nums text-ink-secondary">{updatedTo ? t("engines.updatedTo", { version: updatedTo }) : version ? `v${version}` : t("engines.library.manage")}</span>
          ) : (
            <span className="inline-flex items-center gap-1 text-[12px] font-semibold text-accent-text">
              {t("engines.library.setup")}<ArrowUpRight size={13} aria-hidden="true" />
            </span>
          )}
        </div>
      </summary>
      <div className="min-w-0 border-t border-hairline/40 p-4">{children}</div>
    </details>
  );
}

export function EngineSections({ instances, renderEngine, isReady = engineReady }: {
  instances: InstanceInfo[];
  renderEngine: (instance: InstanceInfo) => ReactNode;
  isReady?: (instance: InstanceInfo) => boolean;
}) {
  // Flat, instance-keyed siblings: separate section parents would remount a card that moves between groups and drop
  // unsaved input.
  return <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,280px),1fr))] items-start gap-3">
    {[true, false].flatMap((ready) => {
      const rows = instances.filter((instance) => isReady(instance) === ready);
      if (!rows.length) return [];
      const label = t(ready ? "onboarding.engines.ready" : "onboarding.engines.needsSetup");
      return [
        <div key={`heading-${ready}`} className={cn("col-span-full flex items-center justify-between gap-3 px-4", !ready && instances.some(isReady) && "mt-4")}>
          <h2 className="text-[12px] font-semibold text-ink-secondary">{label}</h2>
          <span className="text-[11px] tabular-nums text-ink-secondary">{t(rows.length === 1 ? "engines.library.countOne" : "engines.library.count", { count: rows.length })}</span>
        </div>,
        ...rows.map((instance) => <div key={instance.instanceId} className="contents">{renderEngine(instance)}</div>),
      ];
    })}
    {instances.length === 0 && <p className="col-span-full py-4 text-[13px] text-ink-secondary">{t("engines.none")}</p>}
  </div>;
}

export function canRefreshEngine(instance: InstanceInfo): boolean {
  return !instance.readOnly && !instance.trialCredit && engineReady(instance);
}

export function EngineRefreshModels({ instances }: { instances: readonly InstanceInfo[] }) {
  const { refreshModels } = useStoreActions();
  const targets = instances.filter((instance) => canRefreshEngine(instance) && instance.driverKind !== "freehandAgent");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const genRef = useRef(0);
  const targetKey = targets.map((instance) => instance.instanceId).join("\0");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      genRef.current += 1;
    };
  }, []);

  useEffect(() => {
    genRef.current += 1;
    setRefreshing(false);
    setRefreshed(false);
    setError(null);
  }, [targetKey]);

  if (targets.length === 0) return null;
  const primary = targets[0]!;
  const labelName = engineDisplayName(primary);
  const run = async () => {
    if (refreshing) return;
    const gen = genRef.current;
    setRefreshing(true);
    setRefreshed(false);
    setError(null);
    try {
      for (const instance of targets) {
        await refreshModels(instance.instanceId, Boolean(instance.claudeEndpoint));
        if (!mountedRef.current || gen !== genRef.current) return;
      }
      setRefreshed(true);
    } catch (cause) {
      if (!mountedRef.current || gen !== genRef.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mountedRef.current && gen === genRef.current) setRefreshing(false);
    }
  };

  return (
    <div data-engine-refresh-models={primary.instanceId} className="mt-3 space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={refreshing}
          onClick={() => void run()}
          aria-label={refreshing
            ? t("model.refreshing", { name: labelName })
            : t("model.refresh", { name: labelName })}
          title={t("model.refreshTitle")}
          className="inline-flex items-center gap-1.5 rounded-lg bg-raised px-2.5 py-1.5 text-[12px] font-medium text-ink-secondary hover:bg-raised-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-wait disabled:opacity-50"
        >
          {refreshing
            ? <Loader2 size={12} className="animate-spin" aria-hidden="true" />
            : <RefreshCw size={12} aria-hidden="true" />}
          {t("model.refreshTitle")}
        </button>
        {refreshed && !refreshing && (
          <span role="status" className="inline-flex items-center gap-1 text-[12px] text-success">
            <Check size={12} aria-hidden="true" />
          </span>
        )}
      </div>
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
    </div>
  );
}

export function RefreshEngines() {
  const { refreshInstances } = useStore();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const settings = useContext(SettingsLook);
  const check = async () => {
    setBusy(true);
    setError(null);
    setChecked(false);
    try { await refreshInstances({ reportErrors: true }); setChecked(true); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  // In Settings it is a section header's quiet button, a direct child of the header's action slot, so its text ends on
  // the card's control edge like every other quiet button; a failure is the button's tooltip and its status.
  if (settings) {
    return <button type="button" disabled={busy} onClick={() => void check()} className="settings-quiet cursor-pointer disabled:opacity-40"
      title={error ? t("engineSetup.checkFailed", { reason: error }) : undefined} aria-live="polite">
      {busy ? t("common.checking") : error ? t("common.tryAgain") : t("engines.library.refresh")}
    </button>;
  }
  return <div>
    <button type="button" disabled={busy} onClick={() => void check()} className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-2 text-[12px] font-medium text-ink-secondary hover:bg-control hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50">
      <RefreshCw size={13} aria-hidden="true" className={cn(busy && "animate-spin")} />
      {busy ? t("common.checking") : t("engines.library.refresh")}
    </button>
    {error && <p role="alert" className="mt-1 text-[12px] text-danger">{t("engineSetup.checkFailed", { reason: error })}</p>}
    {checked && <p role="status" className="mt-1 text-[11px] text-ink-secondary">{t("engineSetup.checked")}</p>}
  </div>;
}
