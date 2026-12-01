import { lazy, Suspense, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { t } from "@/lib/i18n";
import { MiniAppsHostContext, type MiniAppsAttach, type MiniAppsRequest } from "./mini-apps-host-context";
import type { MiniAppsBotContext } from "./mini-app-bot-pin";

const MiniAppsPanel = lazy(() => import("./MiniAppsPanel").then((module) => ({ default: module.MiniAppsPanel })));

function Apps({ requestedApp, bot }: { requestedApp?: MiniAppsRequest; bot?: MiniAppsBotContext }) {
  return <Suspense fallback={<div className="flex flex-1 items-center justify-center text-[13px] text-ink-secondary" role="status">{t("computer.miniApps.loading")}</div>}>
    <MiniAppsPanel requestedApp={requestedApp} bot={bot} />
  </Suspense>;
}

function moveContainer(container: HTMLDivElement, target: HTMLDivElement): void {
  if (container.isConnected && target.isConnected && typeof target.moveBefore === "function") target.moveBefore(container, null);
  else target.appendChild(container);
}

function useMiniAppsHostController(enabled: boolean) {
  const [container] = useState(() => {
    const element = document.createElement("div");
    element.className = "flex h-full min-h-0 flex-1 flex-col";
    return element;
  });
  const parking = useRef<HTMLDivElement>(null);
  const activeSlot = useRef<HTMLDivElement | null>(null);
  const [opened, setOpened] = useState(false);
  const [requestedApp, setRequestedApp] = useState<MiniAppsRequest>();
  const [activeBot, setActiveBot] = useState<MiniAppsBotContext>();
  const lastRequest = useRef<MiniAppsRequest>(undefined);
  const requestNonce = useRef(0);
  useLayoutEffect(() => {
    if (!enabled) {
      setOpened(false);
      setRequestedApp(undefined);
      setActiveBot(undefined);
      lastRequest.current = undefined;
    }
  }, [enabled]);
  const attach = useCallback<MiniAppsAttach>((slot, request, bot) => {
    if (!enabled) return () => {};
    if (activeSlot.current !== slot) {
      activeSlot.current = slot;
      moveContainer(container, slot);
    }
    setActiveBot((current) => current?.id === bot?.id && current?.name === bot?.name ? current : bot);
    if (request && request !== lastRequest.current) {
      lastRequest.current = request;
      setRequestedApp({ id: request.id, nonce: ++requestNonce.current });
    }
    setOpened(true);
    return () => {
      if (activeSlot.current !== slot) return;
      activeSlot.current = null;
      if (parking.current) moveContainer(container, parking.current);
    };
  }, [container, enabled]);
  const portal = (
    <>
      <div ref={parking} hidden aria-hidden="true" />
      {enabled && opened && createPortal(<Apps requestedApp={requestedApp} bot={activeBot} />, container)}
    </>
  );
  return { attach, portal };
}

export function MiniAppsHost({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const { attach, portal } = useMiniAppsHostController(enabled);
  return <MiniAppsHostContext value={attach}>
    {children}
    {portal}
  </MiniAppsHostContext>;
}

export function MiniAppsHostRuntime({ enabled, onAttach }: { enabled: boolean; onAttach: (next: MiniAppsAttach | null) => void }) {
  const { attach, portal } = useMiniAppsHostController(enabled);
  useLayoutEffect(() => {
    onAttach(attach);
  }, [attach, onAttach]);
  useLayoutEffect(() => () => {
    onAttach(null);
  }, [onAttach]);
  return portal;
}

export function MiniAppsSlot({ requestedApp, bot }: { requestedApp?: MiniAppsRequest; bot?: MiniAppsBotContext }) {
  const attach = useContext(MiniAppsHostContext);
  const slot = useRef<HTMLDivElement>(null);
  const botId = bot?.id;
  const botName = bot?.name;
  const latestBot = useRef(bot);
  latestBot.current = bot;
  useLayoutEffect(() => {
    if (attach && slot.current) return attach(slot.current, requestedApp, latestBot.current);
  }, [attach, requestedApp, botId]);
  useLayoutEffect(() => {
    if (attach && slot.current && botId && botName !== undefined) {
      // Update bot metadata in place without parking/unmounting the active slot on rename.
      attach(slot.current, undefined, { id: botId, name: botName });
    }
  }, [attach, botId, botName]);
  return attach ? <div ref={slot} className="flex min-h-0 flex-1 flex-col" /> : <Apps requestedApp={requestedApp} bot={bot} />;
}
