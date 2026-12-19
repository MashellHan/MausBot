import { useEffect, useRef, useState } from "react";
import { Check, Loader2, RefreshCw } from "lucide-react";

import { api, type InstanceInfo } from "@/state/store";
import { useShowInstances } from "@/state/use-show-instances";
import { t } from "@/lib/i18n";

interface FreehandSettings {
  apiBase: string;
  apiKeyEnv: string;
  model: string;
  hasSavedKey: boolean;
  hasGateway: boolean;
}

export function FreehandSetupPanel({ instance, compact = false }: { instance: InstanceInfo; compact?: boolean }) {
  const showInstances = useShowInstances();
  const [loaded, setLoaded] = useState(false);
  const [apiBase, setApiBase] = useState("");
  const [apiKeyEnv, setApiKeyEnv] = useState("FREEHAND_API_KEY");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [hasSavedKey, setHasSavedKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const instanceGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      instanceGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const gen = ++instanceGenRef.current;
    setLoaded(false);
    setApiBase("");
    setApiKeyEnv("FREEHAND_API_KEY");
    setApiKey("");
    setModel("");
    setHasSavedKey(false);
    setSaving(false);
    setRefreshing(false);
    setSaved(false);
    setError(null);
    api<{ settings: FreehandSettings }>(`/api/instances/${encodeURIComponent(instance.instanceId)}/freehand-config`)
      .then(({ settings }) => {
        if (!mountedRef.current || gen !== instanceGenRef.current) return;
        setApiBase(settings.apiBase);
        setApiKeyEnv(settings.apiKeyEnv || "FREEHAND_API_KEY");
        setModel(settings.model);
        setHasSavedKey(settings.hasSavedKey);
        setLoaded(true);
      })
      .catch((cause) => {
        if (!mountedRef.current || gen !== instanceGenRef.current) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setLoaded(true);
      });
    return () => {
      instanceGenRef.current += 1;
    };
  }, [instance.instanceId]);

  const save = async () => {
    if (saving) return;
    const gen = instanceGenRef.current;
    const targetId = instance.instanceId;
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const payload: Record<string, string> = {
        apiBase: apiBase.trim(),
        apiKeyEnv: apiKeyEnv.trim() || "FREEHAND_API_KEY",
        model: model.trim(),
      };
      if (apiKey.trim()) payload.apiKey = apiKey.trim();
      const response = await api<{ settings: FreehandSettings; instances?: unknown }>(
        `/api/instances/${encodeURIComponent(targetId)}/freehand-config`,
        { method: "PATCH", body: JSON.stringify(payload) },
      );
      if (!mountedRef.current || gen !== instanceGenRef.current) return;
      setApiBase(response.settings.apiBase);
      setApiKeyEnv(response.settings.apiKeyEnv || "FREEHAND_API_KEY");
      setModel(response.settings.model);
      setHasSavedKey(response.settings.hasSavedKey);
      setApiKey("");
      setSaved(true);
      if (response.instances) await showInstances({ instances: response.instances });
    } catch (cause) {
      if (!mountedRef.current || gen !== instanceGenRef.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mountedRef.current && gen === instanceGenRef.current) {
        setSaving(false);
      }
    }
  };

  const refreshModels = async () => {
    if (refreshing) return;
    const gen = instanceGenRef.current;
    const targetId = instance.instanceId;
    setRefreshing(true);
    setError(null);
    try {
      await api(`/api/instances/${encodeURIComponent(targetId)}/refresh-models`, {
        method: "POST",
        body: "{}",
      });
      if (!mountedRef.current || gen !== instanceGenRef.current) return;
      const next = await api("/api/instances?fresh=1");
      if (!mountedRef.current || gen !== instanceGenRef.current) return;
      await showInstances(next);
    } catch (cause) {
      if (!mountedRef.current || gen !== instanceGenRef.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mountedRef.current && gen === instanceGenRef.current) {
        setRefreshing(false);
      }
    }
  };

  return (
    <div data-freehand-setup={instance.instanceId} className={compact ? "mt-3 space-y-2" : "mt-3 space-y-3 rounded-xl bg-control/40 p-3"}>
      <div className="flex items-center justify-between gap-2">
        <div className="text-[13px] font-medium text-ink">{t("engineSetup.freehand.gatewayTitle")}</div>
        <button
          type="button"
          onClick={() => void refreshModels()}
          disabled={refreshing || saving}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-50"
        >
          <RefreshCw size={12} className={refreshing ? "animate-spin" : ""} aria-hidden="true" />
          {t("engineSetup.freehand.refreshModels")}
        </button>
      </div>
      <p className="text-[12px] text-ink-secondary">{t("engineSetup.freehand.gatewayHint")}</p>
      <div className="grid gap-2">
        <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">
          <span>{t("engineSetup.freehand.apiBase")}</span>
          <input
            type="url"
            value={apiBase}
            onChange={(event) => { setApiBase(event.target.value); setSaved(false); }}
            placeholder="http://127.0.0.1:7024/v1"
            disabled={!loaded || saving}
            spellCheck={false}
            className="w-full rounded-lg border border-hairline/40 bg-panel px-3 py-1.5 font-mono text-[12px] text-ink placeholder:text-ink-tertiary focus:outline-none focus:ring-2 focus:ring-accent/50 disabled:opacity-50"
          />
        </label>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">
            <span>{t("engineSetup.freehand.apiKey")}</span>
            <input
              type="password"
              value={apiKey}
              onChange={(event) => { setApiKey(event.target.value); setSaved(false); }}
              placeholder={hasSavedKey ? t("engineSetup.freehand.apiKeySaved") : t("engineSetup.freehand.apiKeyPlaceholder")}
              disabled={!loaded || saving}
              autoComplete="off"
              spellCheck={false}
              className="w-full rounded-lg border border-hairline/40 bg-panel px-3 py-1.5 font-mono text-[12px] text-ink placeholder:font-sans placeholder:text-ink-tertiary focus:outline-none focus:ring-2 focus:ring-accent/50 disabled:opacity-50"
            />
          </label>
          <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">
            <span>{t("engineSetup.freehand.apiKeyEnv")}</span>
            <input
              type="text"
              value={apiKeyEnv}
              onChange={(event) => { setApiKeyEnv(event.target.value); setSaved(false); }}
              placeholder="FREEHAND_API_KEY"
              disabled={!loaded || saving}
              spellCheck={false}
              className="w-full rounded-lg border border-hairline/40 bg-panel px-3 py-1.5 font-mono text-[12px] text-ink placeholder:text-ink-tertiary focus:outline-none focus:ring-2 focus:ring-accent/50 disabled:opacity-50"
            />
          </label>
        </div>
        <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">
          <span>{t("engineSetup.freehand.defaultModel")}</span>
          <input
            type="text"
            value={model}
            onChange={(event) => { setModel(event.target.value); setSaved(false); }}
            placeholder="gemini-4-neon"
            disabled={!loaded || saving}
            spellCheck={false}
            className="w-full rounded-lg border border-hairline/40 bg-panel px-3 py-1.5 font-mono text-[12px] text-ink placeholder:text-ink-tertiary focus:outline-none focus:ring-2 focus:ring-accent/50 disabled:opacity-50"
          />
        </label>
      </div>
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      <div className="flex items-center justify-between gap-2 pt-1">
        <span className="text-[12px] text-ink-secondary">
          {saved ? <span className="inline-flex items-center gap-1 text-success"><Check size={12} aria-hidden="true" />{t("engineSetup.freehand.saved")}</span>
            : hasSavedKey ? t("engineSetup.freehand.keyPresent", { env: apiKeyEnv }) : ""}
        </span>
        <button
          type="button"
          onClick={() => void save()}
          disabled={!loaded || saving}
          className="ui-button shrink-0"
        >
          {saving ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : t("common.save")}
        </button>
      </div>
    </div>
  );
}
