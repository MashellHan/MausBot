import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { t } from "@/lib/i18n";

export function useDualModeFullscreen<T extends HTMLElement>({
  panelRef,
  resetKey,
  onError,
}: {
  panelRef: RefObject<T | null>;
  resetKey?: string | null;
  onError?: (message: string) => void;
}) {
  const [maximized, setMaximized] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const wasFullscreenRef = useRef(false);

  useEffect(() => {
    const doc = window.document;
    const onChange = () => {
      const active = Boolean(panelRef.current) && doc.fullscreenElement === panelRef.current;
      wasFullscreenRef.current = active;
      setFullscreen(active);
    };
    doc.addEventListener("fullscreenchange", onChange);
    return () => doc.removeEventListener("fullscreenchange", onChange);
  }, [panelRef]);

  useEffect(() => {
    setMaximized(false);
    if (window.document.fullscreenElement === panelRef.current) {
      void window.document.exitFullscreen?.().catch(() => {});
    }
  }, [panelRef, resetKey]);

  useEffect(() => () => {
    if (wasFullscreenRef.current || (panelRef.current && window.document.fullscreenElement === panelRef.current)) {
      void window.document.exitFullscreen?.().catch(() => {});
    }
  }, [panelRef]);

  useEffect(() => {
    if (!maximized) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (fullscreen && window.document.fullscreenElement === panelRef.current) {
        void window.document.exitFullscreen?.().catch(() => {});
      }
      setMaximized(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [panelRef, maximized, fullscreen]);

  const toggleMaximize = useCallback(() => {
    onErrorRef.current?.("");
    if (fullscreen && window.document.fullscreenElement === panelRef.current) {
      void window.document.exitFullscreen?.().catch(() => {});
    }
    setMaximized((value) => !value);
  }, [panelRef, fullscreen]);

  const toggleFullscreen = useCallback(() => {
    onErrorRef.current?.("");
    const doc = window.document;
    const leaving = Boolean(panelRef.current) && doc.fullscreenElement === panelRef.current;
    if (leaving) {
      setMaximized(false);
      void doc.exitFullscreen?.().catch(() => onErrorRef.current?.(t("browser.panel.exitFullscreenFailed")));
      return;
    }
    setMaximized(false);
    const req = panelRef.current?.requestFullscreen?.();
    if (!req) {
      onErrorRef.current?.(t("browser.panel.fullscreenUnavailable"));
      return;
    }
    void req.catch(() => onErrorRef.current?.(t("browser.panel.fullscreenUnavailable")));
  }, [panelRef]);

  return { maximized, fullscreen, toggleMaximize, toggleFullscreen };
}
