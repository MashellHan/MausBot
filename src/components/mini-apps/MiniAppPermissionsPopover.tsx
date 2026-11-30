import { useEffect, useId, useRef, useState } from "react";
import { Loader2, Shield } from "lucide-react";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { t } from "@/lib/i18n";
import { randomUuid } from "@/lib/random-uuid";
import { api } from "@/state/store";
import type { MiniAppMutationResult, MiniAppSources, MiniAppSummary } from "../../../shared/mini-apps";
import { Select } from "../Select";

const MANAGED_CAPABILITIES = [
  { id: "action:dataset-write", labelKey: "computer.miniApps.permissions.cap.datasetWrite" },
  { id: "action:dataset-append", labelKey: "computer.miniApps.permissions.cap.datasetAppend" },
  { id: "action:bot-task", labelKey: "computer.miniApps.permissions.cap.botTask" },
  { id: "action:routine-run", labelKey: "computer.miniApps.permissions.cap.routineRun" },
] as const;

type ManagedCapability = (typeof MANAGED_CAPABILITIES)[number]["id"];
const MANAGED_CAPABILITY_SET = new Set<string>(MANAGED_CAPABILITIES.map((entry) => entry.id));

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every((item) => rightSet.has(item));
}

function mergeCapabilities(baseCapabilities: readonly string[], selectedManaged: ReadonlySet<string>): string[] {
  const preserved = baseCapabilities.filter((cap) => !MANAGED_CAPABILITY_SET.has(cap));
  const nextManaged = MANAGED_CAPABILITIES.filter((entry) => selectedManaged.has(entry.id)).map((entry) => entry.id);
  return [...new Set([...preserved, ...nextManaged])];
}

export function MiniAppPermissionsPopover({
  app,
  disabled = false,
  onSaved,
}: {
  app: MiniAppSummary;
  disabled?: boolean;
  onSaved(updated: MiniAppSummary): void;
}) {
  const [open, setOpen] = useState(false);
  const [sources, setSources] = useState<MiniAppSources | null>(null);
  const [loadingSources, setLoadingSources] = useState(false);
  const [sourcesError, setSourcesError] = useState("");
  const [responsibleBotId, setResponsibleBotId] = useState<string>(app.responsibleBotId ?? "");
  const [selectedCaps, setSelectedCaps] = useState<Set<string>>(() => new Set(app.capabilities ?? []));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);

  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const selectId = useId();
  const popoverId = useId();

  usePopoverDismiss(open, root, () => {
    if (saving) return;
    setOpen(false);
    trigger.current?.focus();
  });

  useEffect(() => {
    setOpen(false);
  }, [app.id]);

  useEffect(() => {
    setResponsibleBotId(app.responsibleBotId ?? "");
    setSelectedCaps(new Set(app.capabilities ?? []));
    setSaveError("");
  }, [app.id, app.revision, app.responsibleBotId, app.capabilities]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    const controller = new AbortController();
    setLoadingSources(true);
    setSourcesError("");
    void api<MiniAppSources>("/api/mini-apps/sources", { signal: controller.signal, timeoutMs: 10_000 })
      .then((res) => {
        if (!active) return;
        setSources(res);
      })
      .catch((cause: unknown) => {
        if (!active || controller.signal.aborted) return;
        setSourcesError(cause instanceof Error && cause.message ? cause.message : t("computer.miniApps.permissions.loadBotsFailed"));
      })
      .finally(() => {
        if (active) setLoadingSources(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [open, reloadNonce]);

  const initialBotId = app.responsibleBotId ?? "";
  const initialCaps = app.capabilities ?? [];
  const nextBotId = responsibleBotId.trim() ? responsibleBotId.trim() : null;
  const nextCapabilities = mergeCapabilities(initialCaps, selectedCaps);
  const dirty = (nextBotId ?? "") !== initialBotId || !sameStrings(nextCapabilities, initialCaps);

  const toggleCapability = (capability: ManagedCapability) => {
    setSelectedCaps((current) => {
      const next = new Set(current);
      if (next.has(capability)) next.delete(capability);
      else next.add(capability);
      return next;
    });
    setSaveError("");
  };

  const handleSave = async () => {
    if (saving || !dirty) return;
    setSaving(true);
    setSaveError("");
    try {
      const result = await api<MiniAppMutationResult>(`/api/mini-apps/${encodeURIComponent(app.id)}/grants`, {
        method: "POST",
        body: JSON.stringify({
          expectedRevision: app.revision,
          requestKey: randomUuid(),
          responsibleBotId: nextBotId,
          capabilities: nextCapabilities,
        }),
        timeoutMs: 15_000,
      });
      setOpen(false);
      onSaved(result.app);
      trigger.current?.focus();
    } catch (cause) {
      setSaveError(cause instanceof Error && cause.message ? cause.message : t("computer.miniApps.permissions.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const bots = sources?.bots ?? [];
  const hasMissingSelectedBot = Boolean(responsibleBotId) && !bots.some((bot) => bot.id === responsibleBotId);

  return (
    <div ref={root} className="relative shrink-0">
      <button
        ref={trigger}
        type="button"
        data-mini-app-permissions
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-label={t("computer.miniApps.permissions.title")}
        title={t("computer.miniApps.permissions.title")}
        onClick={() => setOpen((current) => !current)}
        className="rounded-lg p-1.5 text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
      >
        <Shield size={15} aria-hidden="true" />
      </button>
      {open && (
        <div
          id={popoverId}
          role="dialog"
          aria-modal="false"
          aria-label={t("computer.miniApps.permissions.title")}
          data-mini-app-permissions-popover
          className="popover-surface absolute end-0 top-full z-30 mt-2 rounded-xl border border-hairline/60 bg-panel p-3.5 text-ink shadow-xl"
          style={{ width: "min(340px, calc(100cqw - 24px))" }}
        >
          <div className="space-y-3">
            <div>
              <h3 className="text-[13px] font-semibold text-ink">{t("computer.miniApps.permissions.title")}</h3>
              <p className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{t("computer.miniApps.permissions.description")}</p>
            </div>

            <div className="space-y-1">
              <label htmlFor={selectId} className="block text-[12px] font-medium text-ink">
                {t("computer.miniApps.permissions.responsibleBot")}
              </label>
              <Select
                id={selectId}
                size="sm"
                disabled={loadingSources || saving}
                value={responsibleBotId}
                onChange={(event) => {
                  setResponsibleBotId(event.target.value);
                  setSaveError("");
                }}
                className="w-full"
              >
                <option value="">{t("computer.miniApps.permissions.noBot")}</option>
                {hasMissingSelectedBot && <option value={responsibleBotId}>{responsibleBotId}</option>}
                {bots.map((bot) => (
                  <option key={bot.id} value={bot.id}>
                    {bot.name}
                  </option>
                ))}
              </Select>
              {loadingSources && (
                <p role="status" className="flex items-center gap-1.5 text-[11px] text-ink-secondary">
                  <Loader2 size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  {t("computer.miniApps.permissions.loadingBots")}
                </p>
              )}
              {sourcesError && (
                <div className="flex items-center justify-between gap-2 text-[11px] text-danger" role="alert">
                  <span className="min-w-0 [overflow-wrap:anywhere]">{sourcesError}</span>
                  <button
                    type="button"
                    onClick={() => setReloadNonce((n) => n + 1)}
                    className="shrink-0 rounded px-1.5 py-0.5 font-medium text-ink underline hover:bg-inset focus-visible:outline-2 focus-visible:outline-accent"
                  >
                    {t("computer.miniApps.preview.retry")}
                  </button>
                </div>
              )}
            </div>

            <fieldset className="space-y-1.5">
              <legend className="text-[12px] font-medium text-ink">{t("computer.miniApps.permissions.capabilities")}</legend>
              <div className="space-y-1.5 pt-0.5">
                {MANAGED_CAPABILITIES.map(({ id, labelKey }) => {
                  const checked = selectedCaps.has(id);
                  return (
                    <label
                      key={id}
                      className="flex cursor-pointer items-start gap-2 rounded-lg px-1.5 py-1 text-[12px] text-ink hover:bg-inset"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={saving}
                        onChange={() => toggleCapability(id)}
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--color-accent)]"
                      />
                      <span className="min-w-0 leading-4">{t(labelKey)}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>

            {saveError && (
              <p role="alert" data-mini-app-permissions-error className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[12px] text-danger [overflow-wrap:anywhere]">
                {saveError}
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-0.5">
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  setResponsibleBotId(initialBotId);
                  setSelectedCaps(new Set(initialCaps));
                  setSaveError("");
                  setOpen(false);
                  trigger.current?.focus();
                }}
                className="rounded-lg px-2.5 py-1 text-[12px] font-medium text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
              >
                {t("computer.miniApps.cancel")}
              </button>
              <button
                type="button"
                data-mini-app-permissions-save
                disabled={saving || !dirty}
                onClick={() => void handleSave()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1 text-[12px] font-medium text-white hover:opacity-95 focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
              >
                {saving && <Loader2 size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                {t(saving ? "computer.miniApps.permissions.saving" : "computer.miniApps.permissions.save")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
