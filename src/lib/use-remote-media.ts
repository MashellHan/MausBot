import { useCallback, useEffect, useRef, useState } from "react";

import {
  getPwaAuth,
  isRelayMediaPath,
  isRemotePwaMode,
} from "./pwa-config";
import {
  clearCachedMediaBlob,
  RemoteMediaError,
  resolveRemoteMediaUrl,
  retainMediaBlobUrl,
  subscribePwaMediaReconnect,
  type MediaPoolKind,
} from "./pwa-media";

const MAX_AUTO_RECOVERY_ATTEMPTS = 2;

export interface UseRemoteMediaOptions {
  enabled?: boolean;
  kind?: MediaPoolKind;
  priority?: "high" | "normal";
  autoRecover?: boolean;
}

export interface RemoteMediaState {
  url: string | null;
  loading: boolean;
  failed: boolean;
  errorCode: string | null;
  errorStatus: number | null;
  /** Re-fetches once after an active blob: URL fails inside an <img>/<video> element (e.g. Safari background eviction). */
  recoverBrokenBlob: () => boolean;
}

export function useRemoteMediaUrl(
  src: string | null | undefined,
  attempt = 0,
  options: UseRemoteMediaOptions = {},
): RemoteMediaState {
  const { enabled = true, kind, priority = "normal", autoRecover = true } = options;
  const needsRemoteResolution = Boolean(src && isRemotePwaMode() && isRelayMediaPath(src));
  const [internalAttempt, setInternalAttempt] = useState(0);
  const [resolved, setResolved] = useState<{
    src: string;
    attempt: number;
    internalAttempt: number;
    url: string | null;
    failed: boolean;
    errorCode: string | null;
    errorStatus: number | null;
  } | null>(null);
  const blobRecoveryCount = useRef<{ src: string | null | undefined; attempt: number; count: number }>({
    src,
    attempt,
    count: 0,
  });
  const reconnectRecoveryCount = useRef<{ src: string | null | undefined; attempt: number; count: number }>({
    src,
    attempt,
    count: 0,
  });

  if (blobRecoveryCount.current.src !== src || blobRecoveryCount.current.attempt !== attempt) {
    blobRecoveryCount.current = { src, attempt, count: 0 };
  }
  if (reconnectRecoveryCount.current.src !== src || reconnectRecoveryCount.current.attempt !== attempt) {
    reconnectRecoveryCount.current = { src, attempt, count: 0 };
  }

  useEffect(() => {
    setInternalAttempt(0);
  }, [src, attempt]);

  const effectiveAttempt = attempt + internalAttempt;

  useEffect(() => {
    if (!needsRemoteResolution || !src || !enabled) return;
    let active = true;
    let releaseBlob: (() => void) | null = null;
    const controller = new AbortController();
    if (effectiveAttempt > 0 && getPwaAuth()) {
      clearCachedMediaBlob(src);
    }
    void resolveRemoteMediaUrl(src, { signal: controller.signal, kind, priority }).then(
      (url) => {
        if (!active) return;
        releaseBlob = retainMediaBlobUrl(url);
        setResolved({
          src,
          attempt,
          internalAttempt,
          url,
          failed: false,
          errorCode: null,
          errorStatus: null,
        });
      },
      (reason: unknown) => {
        if (!active || controller.signal.aborted) return;
        const errorCode = reason instanceof RemoteMediaError ? (reason.code ?? null) : null;
        const errorStatus = reason instanceof RemoteMediaError ? (reason.status ?? null) : null;
        setResolved({
          src,
          attempt,
          internalAttempt,
          url: null,
          failed: true,
          errorCode,
          errorStatus,
        });
      },
    );
    return () => {
      active = false;
      controller.abort();
      releaseBlob?.();
    };
  }, [src, needsRemoteResolution, enabled, attempt, internalAttempt, effectiveAttempt, kind, priority]);

  const currentFailed = Boolean(
    needsRemoteResolution &&
    enabled &&
    resolved &&
    resolved.src === src &&
    resolved.attempt === attempt &&
    resolved.internalAttempt === internalAttempt &&
    resolved.failed,
  );
  const nonRecoverableFailure =
    currentFailed &&
    (resolved?.errorStatus === 401 ||
      resolved?.errorStatus === 403 ||
      (resolved?.errorStatus === 404 && resolved?.errorCode !== "media_link_expired"));

  useEffect(() => {
    if (!currentFailed || !autoRecover || nonRecoverableFailure || !enabled) return;
    const trigger = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (reconnectRecoveryCount.current.count >= MAX_AUTO_RECOVERY_ATTEMPTS) return;
      reconnectRecoveryCount.current.count += 1;
      setInternalAttempt((value) => value + 1);
    };
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") trigger();
    };
    if (typeof window !== "undefined") window.addEventListener("online", trigger);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    const unsubscribeReconnect = subscribePwaMediaReconnect(trigger);
    return () => {
      if (typeof window !== "undefined") window.removeEventListener("online", trigger);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
      unsubscribeReconnect();
    };
  }, [currentFailed, autoRecover, nonRecoverableFailure, enabled]);

  const recoverBrokenBlob = useCallback(() => {
    if (!needsRemoteResolution || !src || !enabled) return false;
    if (blobRecoveryCount.current.count >= 1) return false;
    blobRecoveryCount.current.count += 1;
    clearCachedMediaBlob(src);
    setInternalAttempt((value) => value + 1);
    return true;
  }, [needsRemoteResolution, src, enabled]);

  if (!src) {
    return { url: null, loading: false, failed: false, errorCode: null, errorStatus: null, recoverBrokenBlob };
  }
  if (!needsRemoteResolution) {
    return { url: src, loading: false, failed: false, errorCode: null, errorStatus: null, recoverBrokenBlob };
  }
  if (!enabled) {
    return { url: null, loading: true, failed: false, errorCode: null, errorStatus: null, recoverBrokenBlob };
  }
  if (
    resolved &&
    resolved.src === src &&
    resolved.attempt === attempt &&
    resolved.internalAttempt === internalAttempt
  ) {
    return {
      url: resolved.url,
      loading: false,
      failed: resolved.failed,
      errorCode: resolved.errorCode,
      errorStatus: resolved.errorStatus,
      recoverBrokenBlob,
    };
  }
  return { url: null, loading: true, failed: false, errorCode: null, errorStatus: null, recoverBrokenBlob };
}
