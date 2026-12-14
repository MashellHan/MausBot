import { useEffect, useRef, useState } from "react";
import { CheckCircle2, ChevronDown, ChevronRight, Container, Github, Loader2, Upload, Wifi } from "lucide-react";
import { t } from "@/lib/i18n";
import { api, ApiError } from "@/state/store";
import type {
  MiniAppHubHealthResult,
  MiniAppHubPublishResult,
  MiniAppReleaseSourceConfig,
  MiniAppReleaseSourceMode,
  MiniAppSummary,
} from "../../../shared/mini-apps";
import { miniAppDisplayName } from "./mini-app-display";

const DEFAULT_HUB_URL = "http://127.0.0.1:8788";

export function suggestNextReleaseVersion(currentVersion: string | null | undefined): string {
  if (!currentVersion) return "1.0.0";
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(currentVersion.trim());
  if (!match) return "1.0.0";
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message || fallback;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function MiniAppReleaseSourceSection({
  selectedApp,
  onSourceSaved,
  onPublished,
}: {
  selectedApp?: MiniAppSummary | null;
  onSourceSaved?(): void;
  onPublished?(app: MiniAppSummary): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [publishing, setPublishing] = useState(false);

  const [savedConfig, setSavedConfig] = useState<MiniAppReleaseSourceConfig | null>(null);
  const loadedRef = useRef(false);
  const [mode, setMode] = useState<MiniAppReleaseSourceMode>("github");
  const [hubUrl, setHubUrl] = useState(DEFAULT_HUB_URL);
  const [token, setToken] = useState("");
  const [clearToken, setClearToken] = useState(false);

  const [publishVersion, setPublishVersion] = useState(() => suggestNextReleaseVersion(selectedApp?.release?.appVersion));
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [health, setHealth] = useState<MiniAppHubHealthResult | null>(null);

  useEffect(() => {
    setPublishVersion(suggestNextReleaseVersion(selectedApp?.release?.appVersion));
  }, [selectedApp?.id, selectedApp?.release?.appVersion]);

  useEffect(() => {
    if (!expanded || loadedRef.current) return;
    let active = true;
    setLoading(true);
    setErrorText(null);
    void api<MiniAppReleaseSourceConfig>("/api/mini-apps/release-source", { timeoutMs: 8_000 })
      .then((config) => {
        if (!active) return;
        loadedRef.current = true;
        setSavedConfig(config);
        setMode(config.mode);
        setHubUrl(config.hubUrl || DEFAULT_HUB_URL);
      })
      .catch((error) => {
        if (!active) return;
        setErrorText(errorMessage(error, t("computer.miniApps.releaseSource.loadFailed")));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [expanded]);

  const busy = loading || saving || testing || publishing;

  const handleSave = async () => {
    setSaving(true);
    setErrorText(null);
    setStatusMessage(null);
    try {
      const payload: { mode: MiniAppReleaseSourceMode; hubUrl?: string | null; token?: string | null } = {
        mode,
        hubUrl: mode === "local-hub" ? hubUrl.trim() : (hubUrl.trim() || null),
      };
      if (clearToken) payload.token = null;
      else if (token.trim()) payload.token = token.trim();
      const updated = await api<MiniAppReleaseSourceConfig>("/api/mini-apps/release-source", {
        method: "PUT",
        body: JSON.stringify(payload),
        timeoutMs: 10_000,
      });
      setSavedConfig(updated);
      setMode(updated.mode);
      if (updated.hubUrl) setHubUrl(updated.hubUrl);
      setToken("");
      setClearToken(false);
      setStatusMessage(t("computer.miniApps.releaseSource.saved"));
      onSourceSaved?.();
    } catch (error) {
      setErrorText(errorMessage(error, t("computer.miniApps.releaseSource.saveFailed")));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setErrorText(null);
    setStatusMessage(null);
    setHealth(null);
    try {
      const payload: { hubUrl?: string; token?: string | null } = { hubUrl: hubUrl.trim() };
      if (clearToken) payload.token = null;
      else if (token.trim()) payload.token = token.trim();
      const result = await api<MiniAppHubHealthResult>("/api/mini-apps/release-source/health", {
        method: "POST",
        body: JSON.stringify(payload),
        timeoutMs: 8_000,
      });
      setHealth(result);
      if (!result.ok) {
        setErrorText(result.error || t("computer.miniApps.releaseSource.unreachable"));
      }
    } catch (error) {
      setErrorText(errorMessage(error, t("computer.miniApps.releaseSource.unreachable")));
    } finally {
      setTesting(false);
    }
  };

  const handlePublish = async () => {
    if (!selectedApp) return;
    setPublishing(true);
    setErrorText(null);
    setStatusMessage(null);
    try {
      const result = await api<MiniAppHubPublishResult>(
        `/api/mini-apps/${encodeURIComponent(selectedApp.id)}/publish-release`,
        {
          method: "POST",
          body: JSON.stringify({ appVersion: publishVersion.trim() }),
          timeoutMs: 15_000,
        },
      );
      setStatusMessage(t("computer.miniApps.releaseSource.published", { tag: result.tagName }));
      setPublishVersion(suggestNextReleaseVersion(result.manifest.appVersion));
      onPublished?.(result.app);
    } catch (error) {
      setErrorText(errorMessage(error, t("computer.miniApps.releaseSource.publishFailed")));
    } finally {
      setPublishing(false);
    }
  };

  return (
    <section
      data-mini-app-release-source
      className="mt-3 border-t border-edge pt-2.5"
      aria-label={t("computer.miniApps.releaseSource.title")}
    >
      <button
        type="button"
        data-mini-app-release-source-toggle
        aria-expanded={expanded}
        onClick={() => setExpanded((open) => !open)}
        className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-start text-[12px] font-medium text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
      >
        <span className="inline-flex items-center gap-1.5">
          {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          {t("computer.miniApps.releaseSource.title")}
        </span>
        {savedConfig && (
          <span className="rounded bg-inset px-1.5 py-0.5 text-[11px] text-ink-secondary">
            {savedConfig.mode === "local-hub"
              ? t("computer.miniApps.releaseSource.modeLocalHub")
              : t("computer.miniApps.releaseSource.modeGithub")}
          </span>
        )}
      </button>

      {expanded && (
        <div className="mt-2 space-y-2.5 rounded-xl bg-inset/60 p-3 text-[12px]">
          {loading ? (
            <div className="flex items-center gap-1.5 text-ink-secondary">
              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
              <span>{t("computer.miniApps.releaseSource.loading")}</span>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label={t("computer.miniApps.releaseSource.title")}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === "github"}
                  data-release-source-mode="github"
                  disabled={busy}
                  onClick={() => { setMode("github"); setHealth(null); setErrorText(null); }}
                  className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                    mode === "github"
                      ? "border-accent bg-control text-ink"
                      : "border-edge bg-transparent text-ink-secondary hover:text-ink"
                  }`}
                >
                  <Github size={13} aria-hidden="true" />
                  {t("computer.miniApps.releaseSource.modeGithub")}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === "local-hub"}
                  data-release-source-mode="local-hub"
                  disabled={busy}
                  onClick={() => { setMode("local-hub"); setErrorText(null); }}
                  className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                    mode === "local-hub"
                      ? "border-accent bg-control text-ink"
                      : "border-edge bg-transparent text-ink-secondary hover:text-ink"
                  }`}
                >
                  <Container size={13} aria-hidden="true" />
                  {t("computer.miniApps.releaseSource.modeLocalHub")}
                </button>
              </div>

              <p className="text-[11px] leading-4 text-ink-secondary">
                {mode === "local-hub"
                  ? t("computer.miniApps.releaseSource.localHubDesc")
                  : t("computer.miniApps.releaseSource.githubDesc")}
              </p>

              {mode === "local-hub" && (
                <div className="space-y-2">
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-ink-secondary">{t("computer.miniApps.releaseSource.hubUrl")}</span>
                    <input
                      type="url"
                      data-release-source-url
                      value={hubUrl}
                      disabled={busy}
                      onChange={(event) => setHubUrl(event.target.value)}
                      placeholder={DEFAULT_HUB_URL}
                      className="w-full rounded-lg border border-edge bg-surface px-2.5 py-1.5 text-[12px] text-ink focus-visible:outline-2 focus-visible:outline-focus"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-ink-secondary">
                      {t("computer.miniApps.releaseSource.token")}
                      {savedConfig?.hasToken && !clearToken ? ` (${t("computer.miniApps.releaseSource.tokenSaved")})` : ""}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="password"
                        data-release-source-token
                        value={token}
                        disabled={busy || clearToken}
                        onChange={(event) => setToken(event.target.value)}
                        placeholder={savedConfig?.hasToken ? "••••••••" : t("computer.miniApps.releaseSource.tokenOptional")}
                        className="min-w-0 flex-1 rounded-lg border border-edge bg-surface px-2.5 py-1.5 text-[12px] text-ink focus-visible:outline-2 focus-visible:outline-focus"
                      />
                      {savedConfig?.hasToken && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => { setClearToken((v) => !v); setToken(""); }}
                          className="rounded-lg border border-edge px-2 py-1.5 text-[11px] text-ink-secondary hover:bg-control hover:text-ink"
                        >
                          {clearToken ? t("computer.miniApps.releaseSource.keepToken") : t("computer.miniApps.releaseSource.clearToken")}
                        </button>
                      )}
                    </div>
                  </label>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-release-source-save
                  disabled={busy}
                  onClick={() => void handleSave()}
                  className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-[12px] font-medium text-white hover:opacity-90 disabled:opacity-50"
                >
                  {saving && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
                  {t("computer.miniApps.releaseSource.save")}
                </button>
                {mode === "local-hub" && (
                  <button
                    type="button"
                    data-release-source-test
                    disabled={busy || !hubUrl.trim()}
                    onClick={() => void handleTest()}
                    className="inline-flex items-center gap-1 rounded-lg bg-control px-2.5 py-1 text-[12px] font-medium text-ink hover:bg-raised-hover disabled:opacity-50"
                  >
                    {testing ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Wifi size={12} aria-hidden="true" />}
                    {t("computer.miniApps.releaseSource.test")}
                  </button>
                )}
              </div>

              {health?.ok && (
                <p role="status" data-release-source-health className="flex items-center gap-1.5 text-[11px] text-ink-secondary">
                  <CheckCircle2 size={13} className="text-accent" aria-hidden="true" />
                  {t("computer.miniApps.releaseSource.connected", { count: String(health.appCount ?? 0) })}
                </p>
              )}

              {savedConfig?.mode === "local-hub" && selectedApp && selectedApp.status === "active" && (
                <div className="space-y-1.5 border-t border-edge pt-2.5" data-release-source-publish-box>
                  <p className="text-[11px] font-medium text-ink">
                    {t("computer.miniApps.releaseSource.publishTitle", { name: miniAppDisplayName(selectedApp) })}
                  </p>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      data-release-source-publish-version
                      value={publishVersion}
                      disabled={busy}
                      onChange={(event) => setPublishVersion(event.target.value)}
                      placeholder="1.0.0"
                      aria-label={t("computer.miniApps.releaseSource.versionLabel")}
                      className="w-28 rounded-lg border border-edge bg-surface px-2 py-1 text-[12px] tabular-nums text-ink focus-visible:outline-2 focus-visible:outline-focus"
                    />
                    <button
                      type="button"
                      data-release-source-publish
                      disabled={busy || !publishVersion.trim()}
                      onClick={() => void handlePublish()}
                      className="inline-flex items-center gap-1 rounded-lg bg-control px-2.5 py-1 text-[12px] font-medium text-ink hover:bg-raised-hover disabled:opacity-50"
                    >
                      {publishing ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Upload size={12} aria-hidden="true" />}
                      {t("computer.miniApps.releaseSource.publishAction")}
                    </button>
                  </div>
                </div>
              )}

              {statusMessage && (
                <p role="status" data-release-source-status className="text-[11px] text-ink-secondary">{statusMessage}</p>
              )}
              {errorText && (
                <p role="alert" data-release-source-error className="text-[11px] text-danger [overflow-wrap:anywhere]">{errorText}</p>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
