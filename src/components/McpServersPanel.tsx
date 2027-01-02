import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  FlaskConical,
  Globe,
  Loader2,
  LogIn,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  ServerCog,
  Trash2,
} from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { offForKey, updateMcpServers } from "@/lib/mcp-servers";
import { reserveConnectionPage } from "@/lib/connector-oauth";
import { completeMcpSignIn, runMcpSignIn, type McpSignInStatus } from "@/lib/mcp-sign-in";
import { listenLiveFrames } from "@/lib/live-events";
import { api } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

import { McpAppsSwitch } from "./McpAppsSwitch";
import { Switch } from "./SettingsPrimitives";
import { TooltipIconButton } from "./TooltipIconButton";
import { ClaudeCodeSwitches } from "./ClaudeCodeSwitches";
import { HostedMcpIcon } from "./HostedMcpIcon";
import { WebhookReachNote } from "./automations/WebhookReachNote";
import { HostedMcpAppCard, McpSignInProgress, OwnMcpServerTile, mcpProbeFailureReason, type McpProbeSnapshot } from "./McpServerHostedCards";
import type { McpMessage } from "./McpResultBudgetField";
import { McpServerEditor, type McpServerSubmission } from "./McpServerEditor";
import { SavedKeysReset } from "./SavedKeysReset";
import { isRemoteMcpListing, type McpServerListing } from "./mcp-draft";
import { HOSTED_KEY_HEADER, HOSTED_MCP_APPS, hostedConnections, hostedMcpApp, hostedServerName, ownMcpServer, type HostedApp, type HostedConnections, type HostedMcpAppId } from "@/lib/hosted-mcp-apps";
import { packageRunnerArgs } from "../../shared/package-runner";
import { CHAT_TOOL_LIMIT, chatToolBudgetFit } from "../../shared/tool-budget";
import { openBotSettings } from "./bot-panel/panel-link";

export type ProbeResult = McpProbeSnapshot;

/** A passing test after a save switches the server on by itself. A click on its switch this soon after was aimed at the
 * Off the person saw, so it keeps the server on instead of switching it straight back off. */
export const SWITCH_SETTLE_MS = 1_500;

const TOOLS_CHECK_MAX_ATTEMPTS = 180;

async function toolsCheck(
  name: string,
  request: (path: string, init?: RequestInit) => Promise<ProbeResult>,
  signal?: AbortSignal,
): Promise<ProbeResult> {
  try {
    let last: ProbeResult | undefined;
    for (let attempt = 0; attempt < TOOLS_CHECK_MAX_ATTEMPTS; attempt += 1) {
      if (signal?.aborted) throw new DOMException("aborted", "AbortError");
      const result = await request(`/api/mcp/servers/${encodeURIComponent(name)}/test`, { method: "POST", signal });
      if (signal?.aborted) throw new DOMException("aborted", "AbortError");
      if (result.reason !== "starting") return result;
      last = result;
    }
    return last ? { ...last, reason: "timeout" } : { ok: false, error: "Timed out waiting for MCP server startup.", reason: "timeout" };
  } catch (cause) {
    if (signal?.aborted) throw cause;
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause), reason: "unreachable" };
  }
}

export async function signedInToolsCheck(
  name: string,
  request: (path: string, init?: RequestInit) => Promise<ProbeResult>,
  signal: AbortSignal | undefined,
  service: string,
  failed: LocaleKey = "hostedMcp.testFailed",
): Promise<ProbeResult> {
  const tested = await toolsCheck(name, request, signal);
  if (tested.ok) return tested;
  const reason = (tested.error ?? "").trim();
  return { ...tested, error: t(failed, { service, reason: reason && !/[.!?]$/.test(reason) ? `${reason}.` : reason }) };
}

/** The test's answer, with what the server's tool count alone does to an AI that takes a limited number of tools. */
export function connectedLabel(result: Pick<ProbeResult, "tools" | "total">): string {
  const count = Math.max(result.total ?? 0, result.tools?.length ?? 0);
  if (!count) return t("mcp.check.connectedNone");
  const connected = count === 1 ? t("mcp.check.connectedOne") : t("mcp.check.connectedMany", { count });
  const fit = chatToolBudgetFit(count);
  return fit === "fits" ? connected : `${connected}. ${t(fit === "exceeds" ? "mcp.check.overLimit" : "mcp.check.crowdsLimit", { count, limit: CHAT_TOOL_LIMIT })}`;
}

export interface HostedCardsProps {
  /** Whether this app's card shows now (search, filter, category view). A hidden card stays mounted. */
  shown(id: HostedMcpAppId): boolean;
  onConnections(connected: HostedConnections): void;
  /** Every server listed, for the Connected count. */
  onServers?(servers: McpServerListing[]): void;
  /** Set in the Connected view: which of the person's own switched-on servers show as tiles beside the apps. */
  ownServers?: { shown(server: McpServerListing): boolean; manage(): void };
}

/** `hostedCards`: render the one-click card of each hosted MCP app (one instance, one server load, one sign-in at a time)
 * instead of the server list. `hideHosted`: leave hosted apps' servers (and Postiz's) out of the list, since their cards show them. */
export function McpServersPanel({ embedded = false, hostedCards, hideHosted = false, refreshKey = 0 }: {
  embedded?: boolean;
  hostedCards?: HostedCardsProps;
  hideHosted?: boolean;
  refreshKey?: number;
} = {}) {
  const dispatch = useStoreDispatch();
  const { policy, team } = useStoreSelector((state) => ({ policy: state.config?.managedPolicy, team: Boolean(state.config?.team) }), sameFields);
  const bots = useStoreSelector((state) => state.bots, (a, b) => {
    if (a === b) return true;
    const left = a ?? [], right = b ?? [];
    return left.length === right.length && left.every((bot, i) => bot.id === right[i].id && bot.name === right[i].name && bot.hidden === right[i].hidden);
  });
  const botName = (id: string) => bots?.find((bot) => bot.id === id)?.name ?? id;
  const restricted = Boolean(policy && !policy.mcp.allowCustom);
  const [servers, setServers] = useState<McpServerListing[] | null>(null);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | McpMessage | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<(McpMessage & { stateKey?: LocaleKey }) | null>(null);
  const [probe, setProbe] = useState<Record<string, ProbeResult>>({});
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const signInAbort = useRef<AbortController | null>(null);
  const testAborts = useRef<Map<string, AbortController>>(new Map());
  const signInComplete = useRef<((result: McpSignInStatus) => void) | null>(null);
  const [signInFlow, setSignInFlow] = useState<McpSignInStatus | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [callbackError, setCallbackError] = useState<string | null>(null);
  const [completingSignIn, setCompletingSignIn] = useState(false);
  const [fixingKeys, setFixingKeys] = useState(false);
  /** Each server a passing test just switched on, and when. */
  const switchedOn = useRef<Record<string, number>>({});
  /** The servers being tested now, and whether passing switches the server on. */
  const [testing, setTesting] = useState<Record<string, "test" | "connect">>({});
  /** A failed card action belongs to that card alone: the cards share one instance, and `error` shows on every one. */
  const [cardFailure, setCardFailure] = useState<{ id: HostedMcpAppId; message: string } | null>(null);
  const [keys, setKeys] = useState<Partial<Record<HostedMcpAppId, string>>>({});
  const [signInsLocked, setSignInsLocked] = useState<"keys" | "read" | null>(null);
  const loadGeneration = useRef(0);
  const mounted = useRef(true);
  const hostedOf = (server: McpServerListing) => isRemoteMcpListing(server) ? hostedMcpApp(server) : undefined;
  const connections = useMemo(() => servers && hostedConnections(servers), [servers]);
  const onConnections = hostedCards?.onConnections;
  useEffect(() => { if (connections) onConnections?.(connections); }, [connections, onConnections]);
  const onServers = hostedCards?.onServers;
  useEffect(() => { if (servers) onServers?.(servers); }, [servers, onServers]);

  const listed = (next: McpServerListing[] | undefined) => {
    setServers(next ?? []);
    updateMcpServers(next ?? []);
    return next ?? [];
  };
  const forgetProbe = (name: string) => setProbe(({ [name]: _forgotten, ...others }) => others);
  const startTesting = (name: string, why: "test" | "connect") => {
    setTesting((current) => ({ ...current, [name]: why }));
    forgetProbe(name);
  };
  const endTesting = (name: string, result: ProbeResult) => {
    setProbe((current) => ({ ...current, [name]: result }));
    setTesting(({ [name]: _ended, ...others }) => others);
  };

  const load = useCallback(() => {
    const generation = ++loadGeneration.current;
    setBusy("load");
    setError(null);
    setLoadError(null);
    return api("/api/mcp/servers")
      .then((result) => {
        if (generation === loadGeneration.current) {
          setServers(result.servers ?? []);
          setSignInsLocked(result.signInsLocked === "keys" || result.signInsLocked === "read" ? result.signInsLocked : null);
          updateMcpServers(result.servers ?? []);
        }
      })
      .catch((cause) => {
        if (generation === loadGeneration.current) setLoadError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (generation === loadGeneration.current) setBusy(null);
      });
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; loadGeneration.current += 1; };
  }, [load, refreshKey]);

  const busyNow = useRef<string | null>(null);
  busyNow.current = busy;
  useEffect(() => {
    const refresh = () => {
      if (busyNow.current !== null) return;
      const generation = loadGeneration.current;
      void api("/api/mcp/servers").then((result) => {
        if (!mounted.current || busyNow.current !== null || generation !== loadGeneration.current) return;
        setServers(result.servers ?? []);
        setSignInsLocked(result.signInsLocked === "keys" || result.signInsLocked === "read" ? result.signInsLocked : null);
        updateMcpServers(result.servers ?? []);
      }).catch(() => {});
    };
    return listenLiveFrames({
      onFrame: (frame) => { if (frame.kind === "mcp.changed") refresh(); },
      onMissedFrames: refresh,
    });
  }, []);

  const closeEditor = () => { setEditing(null); setFixingKeys(false); };
  const openEditor = (name: string | "new", keys = false) => {
    setEditing(name);
    setFixingKeys(keys);
    setError(null);
    setNotice(null);
  };

  const startTestAbort = (name: string) => {
    testAborts.current.get(name)?.abort();
    const controller = new AbortController();
    testAborts.current.set(name, controller);
    return controller;
  };
  const releaseTestAbort = (name: string, controller: AbortController) => {
    if (testAborts.current.get(name) === controller) testAborts.current.delete(name);
  };

  /** Tests a server and turns it on when it answers; what it said stays on its row. `saved`: it was just saved. */
  const connect = async (name: string, saved = false): Promise<ProbeResult> => {
    const controller = startTestAbort(name);
    startTesting(name, "connect");
    try {
      let result: ProbeResult;
      try {
        result = await toolsCheck(name, api, controller.signal);
      } catch {
        return { ok: false, error: "aborted" };
      }
      if (controller.signal.aborted || !mounted.current) return result;
      if (result.ok) {
        try {
          loadGeneration.current += 1;
          const enabled = await api(`/api/mcp/servers/${encodeURIComponent(name)}`, {
            method: "PATCH",
            body: JSON.stringify({ enabled: true }),
            signal: controller.signal,
          });
          if (controller.signal.aborted || !mounted.current) return result;
          loadGeneration.current += 1;
          listed(enabled.servers);
          switchedOn.current[name] = Date.now();
        } catch (cause) {
          if (controller.signal.aborted || !mounted.current) return result;
          result = { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
        }
      }
      if (saved) result = { ...result, saved: true };
      if (!controller.signal.aborted && mounted.current) endTesting(name, result);
      return result;
    } finally {
      releaseTestAbort(name, controller);
    }
  };

  const addServers = async (items: McpServerSubmission[]) => {
    setBusy("save");
    loadGeneration.current += 1;
    setError(null);
    setNotice(null);
    const added: string[] = [];
    let latest = servers ?? [];
    try {
      for (const item of items) {
        const body = item.ownKey
          ? { ...item.body, headers: Object.fromEntries(Object.keys(item.body.headers ?? {}).map((name) => [name, ""])) }
          : item.body;
        latest = listed((await api("/api/mcp/servers", { method: "POST", body: JSON.stringify({ name: item.name, ...body }) })).servers);
        if (item.forTeam) await api("/api/team/connection-scopes", { method: "PUT", body: JSON.stringify({ kind: "mcp", id: item.name, scope: "team" }) });
        if (item.ownKey) {
          await api("/api/team/connection-scopes", { method: "PUT", body: JSON.stringify({ kind: "mcp", id: item.name, scope: "person" }) });
          await api(`/api/team/my-connections/mcp/${encodeURIComponent(item.name)}/key`, { method: "PUT", body: JSON.stringify({ value: item.ownKey, url: body.url }) });
          latest = listed((await api(`/api/mcp/servers/${encodeURIComponent(item.name)}`, {
            method: "PUT", body: JSON.stringify({ ...body, enabled: false }),
          })).servers);
        }
        added.push(item.name);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setBusy(null);
    if (added.length) closeEditor();
    for (const name of added) {
      if (!mounted.current) break;
      const result = await connect(name, true);
      const server = latest.find((each) => each.name === name);
      if (result.auth === "required" && server && added.length === 1 && mounted.current) await signIn(server);
    }
  };

  const saveEdit = async ([item]: McpServerSubmission[]) => {
    const existing = servers?.find((server) => server.name === editing);
    if (!item || !existing) return;
    setBusy("save");
    loadGeneration.current += 1;
    setError(null);
    setNotice(null);
    try {
      let body = item.body;
      let ownKey: string | undefined;
      if (team && existing.scope !== "team" && typeof body.url === "string" && !(body.oauth as { clientId?: string } | undefined)?.clientId) {
        const connections = await api("/api/team/my-connections");
        if (connections.mcp.some((connection: { name: string }) => connection.name === item.name)) {
          const headers = (body.headers ?? {}) as Record<string, string | true>;
          if (Object.keys(headers).length > 1) {
            throw new Error(t("mcp.personal.oneHeader"));
          }
          const value = Object.values(headers)[0];
          ownKey = typeof value === "string" ? value : undefined;
          body = { ...body, headers: Object.fromEntries(Object.keys(headers).map((name) => [name, ""])) };
        }
      }
      listed((await api(`/api/mcp/servers/${encodeURIComponent(item.name)}`, { method: "PUT", body: JSON.stringify({ ...body, enabled: existing.enabled }) })).servers);
      if (ownKey) await api(`/api/team/my-connections/mcp/${encodeURIComponent(item.name)}/key`, { method: "PUT", body: JSON.stringify({ value: ownKey, url: body.url }) });
      closeEditor();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(null);
      return;
    }
    setBusy(null);
    if (!existing.runsOn) await connect(item.name, true);
  };

  const toggle = async (server: McpServerListing) => {
    if (server.enabled && Date.now() - (switchedOn.current[server.name] ?? 0) < SWITCH_SETTLE_MS) {
      setNotice({ key: "mcp.switchedOnByTest", params: { name: server.name } });
      return;
    }
    setBusy(`toggle:${server.name}`);
    loadGeneration.current += 1;
    setError(null);
    try {
      listed((await api(`/api/mcp/servers/${server.name}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !server.enabled }),
      })).servers);
      setNotice({
        key: "mcp.toggled",
        params: { name: server.name },
        stateKey: server.enabled ? "mcp.state.off" : "mcp.state.on",
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const test = async (server: McpServerListing) => {
    setError(null);
    const controller = startTestAbort(server.name);
    startTesting(server.name, "test");
    try {
      const result = await toolsCheck(server.name, api, controller.signal);
      if (!controller.signal.aborted && mounted.current) endTesting(server.name, result);
    } catch {
      // Aborted by unmount or a newer probe for the same server.
    } finally {
      releaseTestAbort(server.name, controller);
    }
  };

  async function signIn(server: McpServerListing) {
    const launch = reserveConnectionPage();
    const controller = new AbortController();
    signInAbort.current = controller;
    setSigningIn(server.name);
    setSignInFlow(null);
    setCallbackUrl("");
    setCallbackError(null);
    setError(null);
    setCardFailure(null);
    setNotice(null);
    forgetProbe(server.name);
    const hosted = hostedOf(server);
    try {
      const open = async (url: string) => {
        if (!await launch.open(url) && mounted.current && !controller.signal.aborted) setCallbackError(t("connectors.card.popupBlocked"));
      };
      const result = await runMcpSignIn(server.name, { api, open, signal: controller.signal, onStarted: (status, complete) => {
        setSignInFlow(status);
        signInComplete.current = complete;
      } });
      if (!mounted.current || controller.signal.aborted) return;
      if (result.phase === "succeeded") {
        setSignInFlow({ ...result, flowId: null, authorizationUrl: null });
        const tested = hosted ? await signedInToolsCheck(server.name, api, controller.signal, hosted.label) : await toolsCheck(server.name, api, controller.signal);
        if (controller.signal.aborted || !mounted.current) return;
        setProbe((current) => ({ ...current, [server.name]: tested }));
        if (!tested.ok) return;
        loadGeneration.current += 1;
        const enabled = await api(`/api/mcp/servers/${server.name}`, {
          method: "PATCH",
          body: JSON.stringify({ enabled: true }),
          signal: controller.signal,
        });
        if (!mounted.current || controller.signal.aborted) return;
        loadGeneration.current += 1;
        listed(enabled.servers);
        if (hosted) setNotice({ key: "hostedMcp.connected", params: { service: hosted.label } });
      } else if (result.phase !== "cancelled") {
        setProbe((current) => ({ ...current, [server.name]: { ok: false, error: result.message || t("mcp.auth.failed") } }));
      }
    } catch (cause) {
      if (mounted.current && !controller.signal.aborted) setProbe((current) => ({ ...current, [server.name]: { ok: false, error: cause instanceof Error ? cause.message : String(cause) } }));
    } finally {
      launch.cancel();
      if (signInAbort.current === controller) {
        signInAbort.current = null;
        signInComplete.current = null;
        setCompletingSignIn(false);
        setSigningIn(null);
        setSignInFlow(null);
        setCallbackUrl("");
        setCallbackError(null);
        if (mounted.current) void load();
      }
    }
  }

  const connectHosted = async (app: HostedApp) => {
    if (!servers || busy !== null || signingIn !== null) return;
    const existing = servers.find((server) => hostedOf(server) === app);
    if ("key" in app) { await connectWithKey(app, existing); return; }
    if (existing) { await signIn(existing); return; }
    setBusy(`hosted:${app.id}`);
    loadGeneration.current += 1;
    setError(null);
    setCardFailure(null);
    setNotice(null);
    let added: McpServerListing | undefined;
    try {
      const name = hostedServerName(app, servers);
      const result = await api("/api/mcp/servers", { method: "POST", body: JSON.stringify({ name, type: "http", url: app.url, enabled: false }) });
      if (!mounted.current) return;
      added = listed(result.servers).find((server: McpServerListing) => server.name === name && hostedOf(server) === app);
      if (!added) throw new Error(t("hostedMcp.setupFailed", { service: app.label }));
    } catch (cause) {
      if (mounted.current) setCardFailure({ id: app.id, message: cause instanceof Error ? cause.message : String(cause) });
    } finally { if (mounted.current) setBusy(null); }
    if (added && mounted.current) await signIn(added);
  };

  const connectWithKey = async (app: Extract<HostedApp, { key: unknown }>, existing: McpServerListing | undefined) => {
    const key = keys[app.id]?.trim();
    if (!servers || !key) return;
    setBusy(`hosted:${app.id}`);
    loadGeneration.current += 1;
    setError(null);
    setCardFailure(null);
    setNotice(null);
    const name = existing?.name ?? hostedServerName(app, servers);
    const controller = startTestAbort(name);
    forgetProbe(name);
    try {
      const entry = { type: "http", url: app.url, headers: { [HOSTED_KEY_HEADER]: `Bearer ${key}` }, enabled: false };
      const saved = await api(existing ? `/api/mcp/servers/${name}` : "/api/mcp/servers", {
        method: existing ? "PUT" : "POST",
        body: JSON.stringify(existing ? entry : { name, ...entry }),
        signal: controller.signal,
      });
      if (!mounted.current || controller.signal.aborted) return;
      loadGeneration.current += 1;
      listed(saved.servers);
      const tested = await signedInToolsCheck(name, api, controller.signal, app.label, "hostedMcp.keyTestFailed");
      if (!mounted.current || controller.signal.aborted) return;
      setProbe((current) => ({ ...current, [name]: tested.reason === "keys" ? { ...tested, error: t("hostedMcp.keyRefused", { service: app.label }) } : tested }));
      if (!tested.ok) return;
      loadGeneration.current += 1;
      const enabled = await api(`/api/mcp/servers/${name}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: true }),
        signal: controller.signal,
      });
      if (!mounted.current || controller.signal.aborted) return;
      loadGeneration.current += 1;
      listed(enabled.servers);
      setKeys((current) => ({ ...current, [app.id]: "" }));
      setNotice({ key: "hostedMcp.connected", params: { service: app.label } });
    } catch (cause) {
      if (mounted.current && !controller.signal.aborted) setCardFailure({ id: app.id, message: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      releaseTestAbort(name, controller);
      if (mounted.current && !controller.signal.aborted) setBusy(null);
    }
  };

  const completeSignIn = async () => {
    if (!signingIn || !signInFlow?.flowId || completingSignIn) return;
    const controller = signInAbort.current;
    setCompletingSignIn(true);
    setCallbackError(null);
    try {
      const result = await completeMcpSignIn(signingIn, signInFlow.flowId, callbackUrl, api);
      if (signInAbort.current === controller) signInComplete.current?.(result);
    } catch (cause) {
      if (signInAbort.current === controller) setCallbackError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (signInAbort.current === controller) setCompletingSignIn(false);
    }
  };

  const signOut = async (server: McpServerListing, card?: HostedApp) => {
    setBusy(`signout:${server.name}`);
    loadGeneration.current += 1;
    setError(null);
    setCardFailure(null);
    setNotice(null);
    forgetProbe(server.name);
    try {
      // A key card's server is the key, so disconnecting removes it and the key with it.
      if (card && "key" in card) {
        listed((await api(`/api/mcp/servers/${server.name}`, { method: "DELETE" })).servers);
        return;
      }
      if (hostedOf(server)) {
        listed((await api(`/api/mcp/servers/${server.name}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) })).servers);
      }
      listed((await api(`/api/mcp/servers/${server.name}/sign-out`, { method: "POST" })).servers);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (card) setCardFailure({ id: card.id, message }); else setError(message);
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => () => {
    signInAbort.current?.abort();
    for (const controller of testAborts.current.values()) controller.abort();
    testAborts.current.clear();
  }, []);

  const remove = async (server: McpServerListing) => {
    if (!window.confirm(t("mcp.removeConfirm", { name: server.name }))) return;
    setBusy(`delete:${server.name}`);
    loadGeneration.current += 1;
    setError(null);
    try {
      listed((await api(`/api/mcp/servers/${server.name}`, { method: "DELETE" })).servers);
      forgetProbe(server.name);
      if (editing === server.name) closeEditor();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const editingServer = editing && editing !== "new" ? servers?.find((server) => server.name === editing) : undefined;

  const renderSignIn = (server: McpServerListing) => (
    <McpSignInProgress
      server={server}
      signingIn={signingIn}
      signInFlow={signInFlow}
      callbackUrl={callbackUrl}
      callbackError={callbackError}
      completingSignIn={completingSignIn}
      onCallbackUrlChange={setCallbackUrl}
      onCallbackError={setCallbackError}
      onCompleteSignIn={() => void completeSignIn()}
    />
  );

  if (hostedCards) {
    const own = hostedCards.ownServers;
    if (loadError !== null) {
      if (!own && !HOSTED_MCP_APPS.some((app) => hostedCards.shown(app.id))) return null;
      return (
        <div className="col-span-full flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg bg-danger/10 px-3 py-2">
          <p role="alert" className="min-w-0 break-words text-[13px] text-danger">{t("mcp.loadAppsFailed", { reason: loadError })}</p>
          <button type="button" onClick={() => void load()} disabled={busy !== null} className="rounded-full bg-control px-3 py-1 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-40">
            {t("connectors.action.retry")}
          </button>
        </div>
      );
    }
    return <>
      {HOSTED_MCP_APPS.map((app) => (
        <div key={app.id} className={hostedCards.shown(app.id) ? "contents" : "hidden"}>
          <HostedMcpAppCard
            app={app}
            servers={servers}
            connections={connections}
            probe={probe}
            error={error}
            cardFailure={cardFailure}
            busy={busy}
            signingIn={signingIn}
            restricted={restricted}
            allowlistLength={policy?.mcp.allowlist.length ?? 0}
            apiKeyValue={keys[app.id] ?? ""}
            bots={bots}
            dispatch={dispatch}
            onKeyChange={(value) => setKeys((current) => ({ ...current, [app.id]: value }))}
            onCancelSignIn={() => signInAbort.current?.abort()}
            onReload={() => void load()}
            onSignOut={(server, card) => void signOut(server, card)}
            onConnectHosted={(target) => void connectHosted(target)}
            renderSignIn={renderSignIn}
          />
        </div>
      ))}
      {own && servers?.filter((server) => server.enabled && ownMcpServer(server) && own.shown(server)).map((server) => (
        <OwnMcpServerTile
          key={server.name}
          server={server}
          probe={probe}
          busy={busy}
          signingIn={signingIn}
          botName={botName}
          signInsLocked={signInsLocked}
          onCancelSignIn={() => signInAbort.current?.abort()}
          onSignIn={(target) => void signIn(target)}
          onManage={own.manage}
          renderSignIn={renderSignIn}
        />
      ))}
    </>;
  }

  const visibleServers = servers?.filter((server) => !hideHosted || ownMcpServer(server));
  const panelError = loadError ?? error;

  return (
    <section
      data-mcp-servers
      aria-labelledby="mcp-servers-title"
      className={embedded ? "" : "min-h-0 flex-1 overflow-y-auto px-6 pb-7 pt-5 sm:px-8"}
    >
      <div className={embedded ? "" : "mx-auto max-w-[840px]"}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-[1_1_280px]">
            <h3 id="mcp-servers-title" className="text-[15px] font-semibold text-ink">{t("mcp.title")}</h3>
            <p className="mt-1 max-w-[610px] break-words text-[13px] leading-relaxed text-ink-secondary">
              {t("mcp.subtitle")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void load()}
              disabled={busy !== null}
              className="rounded-lg p-2 text-ink-secondary transition-colors hover:bg-raised hover:text-ink disabled:opacity-40"
              aria-label={t("mcp.refreshAria")}
            >
              <RefreshCw size={16} className={cn(busy === "load" && "animate-spin")} />
            </button>
            <button
              type="button"
              disabled={busy !== null || (restricted && !policy?.mcp.allowlist.length)}
              title={restricted && policy ? t("policy.managedBy", { organization: policy.organizationName }) : undefined}
              onClick={() => openEditor("new")}
              className="flex items-center gap-1.5 rounded-lg bg-control/80 px-3 py-2 text-[13px] font-medium text-ink hover:bg-raised-hover disabled:opacity-40"
            >
              <Plus size={14} /> {t(embedded ? "apps.mcp.add" : "mcp.addServer")}
            </button>
          </div>
        </div>

        {restricted && policy && <p role="status" className="mt-3 text-[13px] leading-relaxed text-ink-secondary">{t("policy.mcpRestricted", { organization: policy.organizationName })}</p>}
        {signInsLocked && <div role="status" className="mt-3 rounded-lg bg-warning/10 px-3 py-2 text-[12px] text-warning">{t(signInsLocked === "keys" ? "mcp.auth.locked" : "mcp.auth.unreadable")}{signInsLocked === "keys" && <SavedKeysReset />}</div>}
        {(editing === "new" || editingServer) && (
          <McpServerEditor key={`${editing}${fixingKeys ? ":keys" : ""}`} server={editingServer} fixKeys={fixingKeys} taken={(servers ?? []).map((server) => server.name)} team={team}
            busy={busy !== null} onCancel={closeEditor} onSubmit={(items) => void (editing === "new" ? addServers(items) : saveEdit(items))} />
        )}
        {panelError && <div role="alert" className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">{typeof panelError === "string" ? panelError : t(panelError.key, panelError.params)}</div>}
        {notice && <div role="status" className="mt-3 rounded-lg bg-success/10 px-3 py-2 text-[12px] text-success">{t(notice.key, {
          ...notice.params,
          ...(notice.stateKey ? { state: t(notice.stateKey) } : {}),
        })}</div>}
        <ClaudeCodeSwitches />

        <div className="mt-4 rounded-xl border border-hairline/50 bg-raised/35 px-4 py-3 text-[12px] leading-relaxed text-ink-secondary">
          {t("mcp.trustNotice")}
        </div>

        {servers === null ? (
          <div className="flex items-center justify-center gap-2 py-24 text-[13px] text-ink-secondary"><Loader2 size={14} className="animate-spin" /> {t("mcp.loading")}</div>
        ) : visibleServers?.length === 0 && !editing ? (
          <div className="mt-5 flex min-h-32 flex-col items-center justify-center rounded-2xl border border-dashed border-hairline/60 text-center">
            <div className="flex size-11 items-center justify-center rounded-xl bg-raised text-ink-secondary"><ServerCog size={21} /></div>
            <div className="mt-3 text-[14px] font-medium text-ink">{t("mcp.empty.title")}</div>
            <div className="mt-1 max-w-sm text-[13px] text-ink-secondary">{t("mcp.empty.desc")}</div>
          </div>
        ) : (
          <div className="mt-5 space-y-3">
            {visibleServers?.map((server) => {
              const hosted = hostedOf(server);
              const result = probe[server.name];
              const testingNow = testing[server.name];
              const locked = busy !== null || signingIn !== null || testingNow !== undefined;
              const testingLine = [
                testingNow === "connect" && !server.enabled && t("mcp.check.testingOff"),
                testingNow && !isRemoteMcpListing(server) && !server.runsOn && packageRunnerArgs(server) && t("mcp.check.firstDownload"),
              ].filter(Boolean).join(" ");
              const auth = isRemoteMcpListing(server) ? server.auth : undefined;
              const canSignIn = isRemoteMcpListing(server) && !server.runsOn
                && (auth === "needs-sign-in" || result?.auth === "required" || ((Boolean(hosted) || Boolean(server.oauth)) && auth !== "signed-in"));
              return (
                <div key={server.name} data-hosted-server={hosted?.id} className="rounded-2xl border border-hairline/50 bg-card px-4 py-4 sm:px-5">
                  <div data-mcp-row className="flex flex-wrap items-center gap-3">
                    <div className={cn("flex size-10 shrink-0 items-center justify-center rounded-xl", server.enabled ? "bg-success/10 text-success" : "bg-raised text-ink-secondary")}>
                      {hosted ? <HostedMcpIcon app={hosted} /> : isRemoteMcpListing(server) ? <Globe size={19} /> : <ServerCog size={19} />}
                    </div>
                    <div className="min-w-0 flex-[1_1_220px]">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="min-w-0 truncate text-[14px] font-medium text-ink">{hosted ? hosted.label : server.name}</span>
                        <span className={cn("rounded-full px-2 py-0.5 text-[11px]", server.enabled ? "bg-success/10 text-success" : "bg-raised text-ink-secondary")}>{t(server.enabled ? "mcp.badge.on" : "mcp.badge.off")}</span>
                        {signInsLocked !== null && isRemoteMcpListing(server)
                          ? <span className="rounded-full bg-warning/10 px-2 py-0.5 text-[11px] text-warning">{t("mcp.auth.lockedStatus")}</span>
                          : auth && <span className={cn("rounded-full px-2 py-0.5 text-[11px]", auth === "signed-in" ? "bg-success/10 text-success" : "bg-warning/10 text-warning")}>{t(auth === "signed-in" ? "mcp.auth.signedIn" : "mcp.auth.needsSignIn")}</span>}
                        {server.managedBy && <span className="rounded-full bg-raised px-2 py-0.5 text-[11px] text-ink-secondary">{t("policy.managedBy", { organization: server.managedBy })}</span>}
                      </div>
                      {server.managedBy && <div className="mt-1 text-[12px] text-ink-secondary">{t("policy.mcpBlocked", { organization: server.managedBy })}</div>}
                      {server.runsOn && <div data-mcp-runs-on className="mt-1 text-[12px] text-ink-secondary">{t("mcp.runsOn", { computer: server.runsOn.label })}</div>}
                      {server.bot && <div data-mcp-own-bot className="mt-1 text-[12px] text-ink-secondary">{t("mcp.ownBot", { bot: botName(server.bot) })}</div>}
                      {server.offFor?.length ? <div data-mcp-off-for className="mt-1 text-[12px] text-ink-secondary">{t(offForKey(server), { bots: server.offFor.map(botName).join(", ") })}</div> : null}
                      {server.keyOff && <div data-mcp-key-off className="mt-1 text-[12px] text-warning">{t("mcp.keyOff")}</div>}
                      <div className="mt-1 truncate font-mono text-[12px] text-ink-secondary">{isRemoteMcpListing(server) ? server.url : [server.command, ...server.args].join(" ")}</div>
                      {isRemoteMcpListing(server)
                        ? server.headerKeys.length > 0 && <div className="mt-1 truncate text-[11px] text-ink-secondary">{t("mcp.headersSaved", { keys: server.headerKeys.join(", ") })}</div>
                        : server.envKeys.length > 0 && <div className="mt-1 truncate text-[11px] text-ink-secondary">{t("mcp.secretsSaved", { keys: server.envKeys.join(", ") })}</div>}
                      {isRemoteMcpListing(server) && server.oauth?.clientId && <div className="mt-1 truncate text-[11px] text-ink-secondary">{t(server.oauth.clientSecretConfigured ? "mcp.oauth.savedWithSecret" : "mcp.oauth.saved", { clientId: server.oauth.clientId })}</div>}
                    </div>
                    <div data-mcp-row-actions className="ml-auto flex flex-wrap items-center justify-end gap-1">
                      {signingIn === server.name ? (
                        <button type="button" onClick={() => signInAbort.current?.abort()} className="flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink">
                          <Loader2 size={14} className="animate-spin" /> {t("mcp.auth.cancel")}
                        </button>
                      ) : canSignIn ? (
                        <button type="button" disabled={locked || Boolean(server.managedBy)} onClick={() => void signIn(server)} className="flex items-center gap-1.5 rounded-lg bg-accent px-2.5 py-2 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-40">
                          <LogIn size={14} /> {hosted ? t("hostedMcp.connect", { service: hosted.label }) : t("mcp.auth.signIn")}
                        </button>
                      ) : auth === "signed-in" ? (
                        <button type="button" disabled={locked} onClick={() => void signOut(server)} className="flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40">
                          {busy === `signout:${server.name}` ? <Loader2 size={14} className="animate-spin" /> : <LogOut size={14} />} {hosted ? t("hostedMcp.disconnect", { service: hosted.label }) : t("mcp.auth.signOut")}
                        </button>
                      ) : null}
                      <button type="button" disabled={locked} onClick={() => void test(server)} className="flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40">
                        {testingNow ? <Loader2 size={14} className="animate-spin" /> : <FlaskConical size={14} />} {t("mcp.test")}
                      </button>
                      <TooltipIconButton disabled={locked} onClick={() => openEditor(server.name)} className="rounded-lg p-2 text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40" aria-label={t("mcp.editAria", { name: server.name })} tooltip={t("mcp.editAria", { name: server.name })}><Pencil size={14} /></TooltipIconButton>
                      <TooltipIconButton disabled={locked} onClick={() => void remove(server)} className="rounded-lg p-2 text-ink-secondary hover:bg-danger/10 hover:text-danger disabled:opacity-40" aria-label={t("mcp.removeAria", { name: server.name })} tooltip={t("mcp.removeAria", { name: server.name })}><Trash2 size={14} /></TooltipIconButton>
                      <span className="ml-1 flex items-center">
                        {busy === `toggle:${server.name}` && <Loader2 size={13} className="mr-1.5 animate-spin text-ink-secondary" />}
                        <Switch
                          checked={server.enabled}
                          disabled={locked}
                          onClick={() => void toggle(server)}
                          aria-label={t("mcp.toggleAria", {
                            name: server.name,
                            state: t(server.enabled ? "mcp.state.off" : "mcp.state.on"),
                          })}
                          className="disabled:opacity-40"
                        />
                      </span>
                    </div>
                  </div>
                  {hosted && <div className="mt-3 text-[12px] leading-relaxed text-ink-secondary">
                    <p>{t(hosted.notice)}</p>
                    {"webhook" in hosted && <WebhookReachNote className="mt-2" />}
                    <details className="mt-2">
                      <summary className="cursor-pointer font-medium text-ink">{t("hostedMcp.access")}</summary>
                      <p className="mt-2">{t("hostedMcp.accessHint")}</p>
                      <div className="mt-2 flex flex-wrap gap-2">{(bots ?? []).filter((bot) => !bot.hidden).map((bot) => <button key={bot.id} type="button" onClick={() => { dispatch({ type: "togglePlugins", open: false }); openBotSettings(dispatch, "access", { botId: bot.id, page: "mcp" }); }} className="rounded-lg bg-control px-2.5 py-1.5 text-ink hover:bg-raised-hover">{t("hostedMcp.botSettings", { name: bot.name })}</button>)}</div>
                    </details>
                  </div>}
                  <McpAppsSwitch<McpServerListing> server={server} disabled={locked} onSaved={(next) => { loadGeneration.current += 1; listed(next); }} />{renderSignIn(server)}
                  {testingLine && (
                    <div role="status" data-mcp-testing className="mt-3 flex items-center gap-2 rounded-lg bg-raised px-3 py-2 text-[12px] text-ink-secondary">
                      <Loader2 size={13} className="animate-spin" aria-hidden="true" /> <span>{testingLine}</span>
                    </div>
                  )}
                  {result && signingIn !== server.name && (
                    <div role="status" className={cn("mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-[12px]", result.ok ? "bg-success/10 text-success" : result.auth === "required" ? "bg-warning/10 text-warning" : "bg-danger/10 text-danger")}>
                      {result.auth === "required" ? t("mcp.auth.required") : result.ok ? (
                        <span className="flex items-start gap-2"><CheckCircle2 size={14} className="mt-px shrink-0" /> {connectedLabel(result)}</span>
                      ) : (
                        <>
                          <span className="min-w-0 flex-1">{t(server.enabled ? "mcp.check.failed" : result.saved ? "mcp.check.savedOff" : "mcp.check.failedOff", { reason: mcpProbeFailureReason(server, result) })}</span>
                          {(result.reason === "keys" && isRemoteMcpListing(server)) || result.reason === "unreachable" || result.reason === "timeout" ? (
                            <button type="button" disabled={locked}
                              onClick={() => result.reason === "keys" ? openEditor(server.name, true) : void connect(server.name)}
                              className="shrink-0 rounded-lg bg-card px-2.5 py-1.5 font-medium text-ink hover:bg-raised-hover disabled:opacity-40">
                              {t(result.reason === "keys" ? "mcp.check.fixKeys" : "mcp.check.tryAgain")}
                            </button>
                          ) : null}
                          {result.output && (
                            <div className="w-full min-w-0">
                              <p>{t("mcp.check.output")}</p>
                              <pre dir="ltr" data-mcp-output className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed">{result.output}</pre>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
