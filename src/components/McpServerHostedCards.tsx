import type { ReactNode } from "react";
import { Check, ExternalLink, Globe, Loader2, ServerCog } from "lucide-react";

import { openExternalLink } from "@/lib/app-links";
import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { offForKey } from "@/lib/mcp-servers";
import { mcpSignInLink, type McpSignInStatus } from "@/lib/mcp-sign-in";
import { hostedEntry, hostedMcpApp, mcpServerConnected, type HostedApp, type HostedConnections, type HostedMcpAppId } from "@/lib/hosted-mcp-apps";
import type { Action, Bot } from "@/state/store";

import { HostedMcpIcon } from "./HostedMcpIcon";
import type { McpMessage } from "./McpResultBudgetField";
import { isRemoteMcpListing, type McpServerListing } from "./mcp-draft";
import { openBotSettings } from "./bot-panel/panel-link";
import { WebhookReachNote } from "./automations/WebhookReachNote";

export interface McpProbeSnapshot {
  ok: boolean;
  tools?: Array<{ name: string; description?: string }>;
  total?: number;
  error?: string;
  auth?: "required";
  /** `keys`: the server refused the headers it was sent; `unreachable` and `timeout` may pass on a second try; `starting`:
   * the test still runs, and the next request joins it. */
  reason?: "keys" | "unreachable" | "timeout" | "starting";
  status?: number;
  /** What a command server printed before it failed, scrubbed by the server. Any program's words: shown as plain text. */
  output?: string;
  /** This panel's own note: the test ran right after the server was saved, so a failure means it was saved but off. */
  saved?: boolean;
}

/** Security: names the headers, never their values. */
export function mcpProbeFailureReason(server: McpServerListing, result: McpProbeSnapshot): string {
  if (result.reason !== "keys" || !isRemoteMcpListing(server)) return result.error ?? "";
  const reason = result.status ? `HTTP ${result.status}` : t("mcp.check.unauthorized");
  if (!server.headerKeys.length) return t("mcp.check.keysNeeded", { reason });
  return t("mcp.check.keysRefused", {
    reason,
    names: new Intl.ListFormat(activeLocale(), { style: "long", type: "conjunction" }).format(server.headerKeys),
  });
}

function McpSignInPasteBack({
  server,
  callbackUrl,
  completingSignIn,
  onCallbackUrlChange,
  onCompleteSignIn,
}: {
  server: McpServerListing;
  callbackUrl: string;
  completingSignIn: boolean;
  onCallbackUrlChange: (value: string) => void;
  onCompleteSignIn: () => void;
}) {
  return (
    <>
      <label className="mt-3 block" htmlFor={`mcp-callback-${server.name}`}>{t("mcp.auth.callbackUrl")}</label>
      <input
        id={`mcp-callback-${server.name}`}
        type="text"
        value={callbackUrl}
        disabled={completingSignIn}
        onChange={(event) => onCallbackUrlChange(event.target.value)}
        autoComplete="off"
        spellCheck={false}
        placeholder="http://127.0.0.1:…/mcp-oauth/callback?…"
        className="mt-1 w-full rounded-lg border border-hairline bg-inset px-3 py-2 text-ink outline-none focus:border-accent"
      />
      <button
        type="button"
        disabled={!callbackUrl.trim() || completingSignIn}
        aria-busy={completingSignIn}
        onClick={onCompleteSignIn}
        className="mt-2 inline-flex items-center gap-2 rounded-lg bg-accent px-3 py-2 font-medium text-white disabled:opacity-40"
      >
        {completingSignIn && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
        {t(completingSignIn ? "mcp.auth.completing" : "mcp.auth.complete")}
      </button>
    </>
  );
}

export function McpSignInProgress({
  server,
  signingIn,
  signInFlow,
  callbackUrl,
  callbackError,
  completingSignIn,
  onCallbackUrlChange,
  onCallbackError,
  onCompleteSignIn,
}: {
  server: McpServerListing;
  signingIn: string | null;
  signInFlow: McpSignInStatus | null;
  callbackUrl: string;
  callbackError: string | null;
  completingSignIn: boolean;
  onCallbackUrlChange: (value: string) => void;
  onCallbackError: (value: string | null) => void;
  onCompleteSignIn: () => void;
}) {
  const hosted = isRemoteMcpListing(server) ? hostedMcpApp(server) : undefined;
  if (signingIn !== server.name) return null;
  return (
    <div className="mt-3 space-y-3 rounded-lg bg-raised px-3 py-3 text-[12px] text-ink-secondary">
      <div role="status" className="flex items-center gap-2">
        <Loader2 size={13} className="animate-spin" />{" "}
        {signInFlow?.phase !== "succeeded"
          ? t("mcp.auth.waiting")
          : hosted
            ? t("hostedMcp.loadingTools", { service: hosted.label })
            : t("mcp.auth.loadingTools")}
      </div>
      {signInFlow?.authorizationUrl && mcpSignInLink(signInFlow.authorizationUrl) && (
        <button
          type="button"
          onClick={() => {
            onCallbackError(null);
            void openExternalLink(signInFlow.authorizationUrl!).catch(() => onCallbackError(t("mcp.auth.openFailed")));
          }}
          className="text-accent hover:underline"
        >
          {t("mcp.auth.openAgain")}
        </button>
      )}
      {signInFlow?.flowId && (signInFlow.pasteBack
        ? <div>
            <p className="leading-relaxed text-ink">{t("mcp.auth.pasteBackHint")}</p>
            <McpSignInPasteBack
              server={server}
              callbackUrl={callbackUrl}
              completingSignIn={completingSignIn}
              onCallbackUrlChange={onCallbackUrlChange}
              onCompleteSignIn={onCompleteSignIn}
            />
          </div>
        : <details>
            <summary className="cursor-pointer font-medium text-ink">{t("mcp.auth.otherComputer")}</summary>
            <p className="mt-2 leading-relaxed">{t("mcp.auth.otherComputerHint")}</p>
            <McpSignInPasteBack
              server={server}
              callbackUrl={callbackUrl}
              completingSignIn={completingSignIn}
              onCallbackUrlChange={onCallbackUrlChange}
              onCompleteSignIn={onCompleteSignIn}
            />
          </details>)}
      {callbackError && <p role="alert" className="text-danger">{callbackError}</p>}
    </div>
  );
}

export function HostedMcpAppCard({
  app,
  servers,
  connections,
  probe,
  error,
  cardFailure,
  busy,
  signingIn,
  restricted,
  allowlistLength,
  apiKeyValue,
  bots,
  dispatch,
  onKeyChange,
  onCancelSignIn,
  onReload,
  onSignOut,
  onConnectHosted,
  renderSignIn,
}: {
  app: HostedApp;
  servers: McpServerListing[] | null;
  connections: HostedConnections | null;
  probe: Record<string, McpProbeSnapshot>;
  error: string | McpMessage | null;
  cardFailure: { id: HostedMcpAppId; message: string } | null;
  busy: string | null;
  signingIn: string | null;
  restricted: boolean;
  allowlistLength: number;
  apiKeyValue: string;
  bots: readonly Bot[] | undefined;
  dispatch: (action: Action) => void;
  onKeyChange: (value: string) => void;
  onCancelSignIn: () => void;
  onReload: () => void;
  onSignOut: (server: McpServerListing, card: HostedApp) => void;
  onConnectHosted: (app: HostedApp) => void;
  renderSignIn: (server: McpServerListing) => ReactNode;
}) {
  const server = hostedEntry(app, servers ?? [], signingIn);
  const connected = Boolean(connections?.[app.id]);
  const result = server && probe[server.name];
  const failed = error || (cardFailure?.id === app.id ? cardFailure.message : null) || (result && !result.ok ? result.error : null);
  const pending = busy !== null || signingIn !== null;
  const mine = busy === `hosted:${app.id}` || (server !== undefined && (signingIn === server.name || busy === `signout:${server.name}`));
  return (
    <div data-app-tile={app.id} className="flex min-w-0 flex-col rounded-xl px-2 py-2 transition-colors hover:bg-raised/40">
      <div className="flex items-center gap-3">
        <HostedMcpIcon app={app} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold leading-5 text-ink">{app.label}</span>
            {connected && <Check size={13} strokeWidth={2.5} className="shrink-0 text-success" aria-label={t("apps.connected")} />}
          </div>
          <p className="truncate text-[13px] leading-[18px] text-ink-secondary" title={t(app.description)}>{t(app.description)}</p>
        </div>
        {server && signingIn === server.name ? (
          <button type="button" onClick={onCancelSignIn} className="inline-flex h-7 shrink-0 items-center rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink">
            {t("mcp.auth.cancel")}
          </button>
        ) : (
          <button
            type="button"
            aria-label={t(connected ? "hostedMcp.disconnect" : "hostedMcp.connect", { service: app.label })}
            disabled={pending || (servers !== null && !connected && (Boolean(server?.managedBy) || (restricted && !allowlistLength) || ("key" in app && !apiKeyValue.trim())))}
            onClick={() => (servers === null ? onReload() : connected && server ? onSignOut(server, app) : onConnectHosted(app))}
            className="inline-flex h-7 min-w-[64px] shrink-0 items-center justify-center gap-2 rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink hover:bg-raised-hover disabled:opacity-40"
          >
            {pending && (mine || busy === "load") ? <Loader2 size={14} className="animate-spin" /> : servers === null ? t("connectors.action.retry") : t(connected ? "connectors.disconnect" : "connectors.action.connect")}
          </button>
        )}
      </div>
      <div className="ps-[52px]">
        {"key" in app && !connected && servers !== null && (
          <div className="mt-2 flex flex-col items-start gap-2">
            <input
              type="password"
              value={apiKeyValue}
              disabled={pending}
              autoComplete="off"
              spellCheck={false}
              aria-label={t("hostedMcp.keyLabel", { service: app.label })}
              placeholder={t("hostedMcp.keyPlaceholder", { service: app.label })}
              onChange={(event) => onKeyChange(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") onConnectHosted(app); }}
              className="h-8 w-full min-w-0 rounded-lg bg-inset px-2.5 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none focus:ring-1 focus:ring-accent/50"
            />
            <button type="button" onClick={() => void openExternalLink(app.key.url)} className="inline-flex items-center gap-1 text-[12px] font-medium text-accent-text hover:underline">
              {t("hostedMcp.getKey", { service: app.label })}
              <ExternalLink size={11} aria-hidden="true" />
            </button>
          </div>
        )}
        {failed && <p role="alert" className="mt-1.5 text-[12px] text-danger">{typeof failed === "string" ? failed : t(failed.key, failed.params)}</p>}
        {server && renderSignIn(server)}
        <details className="mt-1 text-[12px] text-ink-secondary">
          <summary className="cursor-pointer">{t("hostedMcp.access")}</summary>
          <p className="mt-2 leading-relaxed">{t(app.notice)}</p>
          {"webhook" in app && <WebhookReachNote className="mt-2" />}
          <p className="mt-2 leading-relaxed">{t("hostedMcp.accessHint")}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {(bots ?? []).filter((bot) => !bot.hidden).map((bot) => (
              <button
                key={bot.id}
                type="button"
                onClick={() => { dispatch({ type: "togglePlugins", open: false }); openBotSettings(dispatch, "access", { botId: bot.id, page: "mcp" }); }}
                className="rounded-lg bg-control px-2.5 py-1.5 text-ink hover:bg-raised-hover"
              >
                {t("hostedMcp.botSettings", { name: bot.name })}
              </button>
            ))}
          </div>
        </details>
      </div>
    </div>
  );
}

export function OwnMcpServerTile({
  server,
  probe,
  busy,
  signingIn,
  botName,
  signInsLocked = null,
  onCancelSignIn,
  onSignIn,
  onManage,
  renderSignIn,
}: {
  server: McpServerListing;
  probe: Record<string, McpProbeSnapshot>;
  busy: string | null;
  signingIn: string | null;
  botName: (id: string) => string;
  signInsLocked?: "keys" | "read" | null;
  onCancelSignIn: () => void;
  onSignIn: (server: McpServerListing) => void;
  onManage: () => void;
  renderSignIn: (server: McpServerListing) => ReactNode;
}) {
  const needsSignIn = isRemoteMcpListing(server) && server.auth === "needs-sign-in";
  const lockedOut = signInsLocked !== null && isRemoteMcpListing(server);
  const result = probe[server.name];
  const failure = result && !result.ok && !result.auth ? t("mcp.check.failed", { reason: mcpProbeFailureReason(server, result) }) : null;
  const status = lockedOut
    ? t("mcp.auth.lockedStatus")
    : needsSignIn
    ? t("mcp.auth.needsSignIn")
    : server.offFor?.length
      ? t(offForKey(server), { bots: server.offFor.map(botName).join(", ") })
      : isRemoteMcpListing(server)
        ? server.url
        : [server.command, ...server.args].join(" ");
  return (
    <div data-app-tile={server.name} data-mcp-tile="" className="flex min-w-0 flex-col rounded-xl px-2 py-2 transition-colors hover:bg-raised/40">
      <div className="flex items-center gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-[8px] bg-raised text-ink-secondary">
          {isRemoteMcpListing(server) ? <Globe size={19} /> : <ServerCog size={19} />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold leading-5 text-ink">{server.name}</span>
            {mcpServerConnected(server) && <Check size={13} strokeWidth={2.5} className="shrink-0 text-success" aria-label={t("apps.connected")} />}
          </div>
          <p className={cn("truncate text-[13px] leading-[18px]", needsSignIn || lockedOut ? "text-warning" : "text-ink-secondary")} title={status}>{status}</p>
        </div>
        {signingIn === server.name ? (
          <button type="button" onClick={onCancelSignIn} className="inline-flex h-7 shrink-0 items-center rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink">
            {t("mcp.auth.cancel")}
          </button>
        ) : (
          <button
            type="button"
            disabled={needsSignIn && (busy !== null || signingIn !== null || Boolean(server.managedBy))}
            onClick={() => (needsSignIn ? onSignIn(server) : onManage())}
            className="inline-flex h-7 min-w-[64px] shrink-0 items-center justify-center gap-2 rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink hover:bg-raised-hover disabled:opacity-40"
          >
            {t(needsSignIn ? "mcp.auth.signIn" : "apps.mcp.manage")}
          </button>
        )}
      </div>
      <div className="ps-[52px]">
        {failure && <p role="alert" className="mt-1.5 text-[12px] text-danger">{failure}</p>}
        {renderSignIn(server)}
      </div>
    </div>
  );
}
