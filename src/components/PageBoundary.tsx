import { Component, type ErrorInfo, type ReactNode } from "react";

import { crashArea, crashComponent } from "@/lib/crash-area";
import { t } from "@/lib/i18n";
import {
  clearPwaLocalCachePreservingPairing,
  reportPwaClientError,
} from "@/lib/pwa-crash-log";
import { isRemotePwaMode } from "@/lib/pwa-transport";
import {
  attemptStaleModuleAutoReload,
  clearPwaBootRecoveryLocks,
  clearPwaShellCaches,
  isStaleModuleError,
} from "@/lib/stale-module-recovery";

type UploadStatus = "idle" | "sending" | "sent" | "failed";

interface PageBoundaryState {
  error: Error | null;
  autoReloading: boolean;
  where: string | null;
  area: string | null;
  component: string | null;
  uploadStatus: UploadStatus;
  clearingCache: boolean;
}

// React unmounts everything below a root that has no error boundary when a render or an effect throws (react.dev,
// "Catching rendering errors with an error boundary"), which left a page showing only the body's background.
export class PageBoundary extends Component<{ children: ReactNode; frameError?: (page: ReactNode) => ReactNode }, PageBoundaryState> {
  state: PageBoundaryState = {
    error: null,
    autoReloading: false,
    where: null,
    area: null,
    component: null,
    uploadStatus: "idle",
    clearingCache: false,
  };
  private unmounted = false;
  private reportedOnce = false;

  static getDerivedStateFromError(error: unknown) {
    const err = error instanceof Error ? error : new Error(String(error));
    return { error: err, autoReloading: isStaleModuleError(err) };
  }

  componentWillUnmount() {
    this.unmounted = true;
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    const err = error instanceof Error ? error : new Error(String(error));
    if (attemptStaleModuleAutoReload(err)) {
      this.setState({ autoReloading: true });
    } else if (this.state.autoReloading) {
      this.setState({ autoReloading: false });
    }
    // The area the failing component came from, from a fixed list (crash-area.ts); never the error's text.
    const area = crashArea(info.componentStack);
    // For a report: the same fixed area, and the failing component's own name. No message, data or address.
    const component = crashComponent(info.componentStack);
    this.setState({
      area,
      component,
      where: component ? t("page.broken.where", { area, component }) : t("page.broken.whereArea", { area }),
    });
    if (!this.reportedOnce) {
      this.reportedOnce = true;
      void this.uploadCrashReport(err, area, component, "auto");
    }
  }

  private uploadCrashReport = async (
    err: Error,
    area: string | null,
    component: string | null,
    source: "auto" | "manual",
  ): Promise<void> => {
    if (!isRemotePwaMode()) return;
    if (!this.unmounted) this.setState({ uploadStatus: "sending" });
    const ok = await reportPwaClientError({
      kind: source === "manual" ? "manual_report" : "react_error_boundary",
      errorName: err.name || "Error",
      errorMessage: err.message,
      crashArea: area ?? undefined,
      crashComponent: component ?? undefined,
      stack: err.stack,
      source,
    });
    if (!this.unmounted) {
      this.setState({ uploadStatus: ok ? "sent" : "failed" });
    }
  };

  private handleManualReload = () => {
    clearPwaBootRecoveryLocks();
    void clearPwaShellCaches().finally(() => {
      location.reload();
    });
  };

  private handleRetryUpload = () => {
    if (!this.state.error) return;
    void this.uploadCrashReport(this.state.error, this.state.area, this.state.component, "manual");
  };

  private handleClearCacheRecover = () => {
    if (this.state.clearingCache) return;
    this.setState({ clearingCache: true });
    void clearPwaLocalCachePreservingPairing();
  };

  render() {
    if (!this.state.error) return this.props.children;
    if (this.state.autoReloading) return null;
    const { uploadStatus, clearingCache } = this.state;
    const page = (
      <div role="alert" className="flex min-h-screen items-center justify-center p-6 text-center">
        <div className="max-w-md space-y-3">
          <h1 className="text-lg font-semibold">{t("page.broken.title")}</h1>
          <p className="text-sm opacity-75">{t("page.broken.body")}</p>
          <p className="break-words text-xs opacity-60">{this.state.error.message}</p>
          {this.state.where && <p data-crash-where="" className="break-words text-xs opacity-60">{this.state.where}</p>}
          {uploadStatus === "sending" && (
            <p data-crash-upload-status="sending" className="text-xs opacity-60">{t("page.broken.logUploading")}</p>
          )}
          {uploadStatus === "sent" && (
            <p data-crash-upload-status="sent" className="text-xs opacity-60">{t("page.broken.logUploaded")}</p>
          )}
          {uploadStatus === "failed" && (
            <div data-crash-upload-status="failed" className="space-y-1.5">
              <p className="text-xs opacity-60">{t("page.broken.logUploadFailed")}</p>
              <button
                type="button"
                data-crash-upload-retry=""
                className="rounded-md border px-2.5 py-1 text-xs"
                onClick={this.handleRetryUpload}
              >
                {t("page.broken.logUploadRetry")}
              </button>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            <button type="button" className="rounded-md border px-3 py-1.5 text-sm" onClick={this.handleManualReload}>
              {t("page.broken.reload")}
            </button>
            {isRemotePwaMode() && (
              <button
                type="button"
                data-crash-clear-cache=""
                disabled={clearingCache}
                className="rounded-md border px-3 py-1.5 text-xs opacity-80 disabled:opacity-50"
                onClick={this.handleClearCacheRecover}
              >
                {t("page.broken.clearCacheRecover")}
              </button>
            )}
          </div>
        </div>
      </div>
    );
    return this.props.frameError ? this.props.frameError(page) : page;
  }
}
