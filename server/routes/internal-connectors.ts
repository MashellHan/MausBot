import { connectorAccessDecision } from "../../shared/connector-scopes.ts";
import { connectorCallsIn, outboundCallsIn } from "../../shared/outbound.ts";
import { describeTool } from "../activity.ts";
import { LINK_APP_WRITE_REFUSAL, linkAppWriteRefused } from "../bot-link/far-side.ts";
import * as composioModule from "../composio.ts";
import type { AppConfig } from "../config.ts";
import { accountsByApp, withAccountHint } from "../connector-account-hint.ts";
import {
  connectorFileDeps,
  connectorFileScope,
  prepareConnectorFiles,
  withMissingFileHint,
} from "../connector-files.ts";
import { withScopeHint } from "../connector-scope-hint.ts";
import {
  appSandboxRule,
  connectorCallFromFrame,
  connectorRefusalText,
  connectorScopeRefusalText,
  connectorUnrecognizedText,
  evaluateConnectorTools,
} from "../connector-verdict.ts";
import { appendDecision, type DecisionRow } from "../decision-log.ts";
import { draftIdsIn, showDraftAnswer, type DraftCardStore, type DraftGuard } from "../email-draft-card.ts";
import { reserveGmailDrafts } from "../gmail-draft-policy.ts";
import type { ConnectionHealthHost } from "../host/connection-health-host.ts";
import type { ConnectorCards } from "../host/connector-cards.ts";
import type { TeamConnectionsHost } from "../host/team-connections-host.ts";
import type { OutboundHold, OutboundHoldAnswer } from "../outbound-hold.ts";
import { READ_AND_DRAFT_REFUSAL, recordsAnswer } from "../read-and-draft.ts";
import type { BotRecord } from "../store.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface InternalConnectorsCapability {
  botId: string;
  threadId: string;
  generation: string;
  connectorsFor?: string;
  gmailDrafts?: Set<string>;
}

export type InternalConnectorsComposio = Pick<
  typeof composioModule,
  "configured" | "connectedServiceSlugs" | "connectedServices" | "relayMcp"
>;

export interface InternalConnectorsRoutesDeps {
  capability: InternalConnectorsCapability;
  readBody: () => Promise<any>;
  requireActive: () => void;
  isActive: () => boolean;
  cfg: () => AppConfig;
  dataDir: string;
  attachmentsDir: string;
  appDataDirs: ReadonlyArray<string | undefined>;
  guestRoot: string;
  bot: (botId: string) => BotRecord | null | undefined;
  draftStore: DraftCardStore;
  messageFileRoots: (botId: string, threadId: string) => readonly string[];
  localVmTarget: (threadId: string) => { workspaceDir: string } | undefined;
  sendsFreely: () => boolean;
  linkHeld: (threadId: string) => boolean;
  refusesProactiveConnectorCall: (bot: BotRecord, threadId: string, frame: unknown) => boolean;
  confinesProactive: (threadId: string) => boolean;
  managedAppsCallRefusal: (calls: ReadonlyArray<{ slug: string }>, connected?: readonly string[]) => string | undefined;
  teamConnections: Pick<TeamConnectionsHost, "relayActor" | "via" | "callRefusal">;
  outboundHold: OutboundHold;
  draftGuard: DraftGuard;
  connectionHealth: Pick<ConnectionHealthHost, "appCall">;
  connectorCardRequests: Pick<ConnectorCards, "request">;
  conversationLanguage: (threadId: string) => string | undefined;
  composio?: InternalConnectorsComposio;
  appendDecision?: (dataDir: string, row: Omit<DecisionRow, "at">) => void;
  prepareConnectorFiles?: typeof prepareConnectorFiles;
  showDraftAnswer?: typeof showDraftAnswer;
}

export function createInternalConnectorsRoutes(deps: InternalConnectorsRoutesDeps): RouteHandler {
  const composio = deps.composio ?? composioModule;
  const recordDecision = deps.appendDecision ?? appendDecision;
  const stageFiles = deps.prepareConnectorFiles ?? prepareConnectorFiles;
  const showDraft = deps.showDraftAnswer ?? showDraftAnswer;

  return async ({ req, res, path, method, json }) => {
    const internalCapability = deps.capability;
    if (method === "POST" && path === "/api/internal/connectors/mcp") {
      const body = await deps.readBody();
      // Re-read the live bot right before relay, so turning Connected Apps off wins over a request authenticated under the old value.
      let currentSender = deps.bot(internalCapability.botId);
      if (!currentSender || currentSender.composio === false || !composio.configured(deps.cfg())) {
        return json(res, 403, { error: "connected apps are not enabled for this bot" });
      }
      // Security: a member's own bridge reaches only their own installation, and only in their own turn.
      const actor = deps.teamConnections.relayActor(internalCapability);
      if (actor.refusal) {
        return json(res, 200, {
          jsonrpc: "2.0",
          id: (body as { id?: unknown }).id ?? null,
          result: { content: [{ type: "text", text: actor.refusal }], isError: true },
        });
      }
      // Verdict every tools/call frame against connectorTools; a grants record makes every unrecognized shape a deny.
      const call = connectorCallFromFrame(body);
      let serviceSlugs: readonly string[] = [];
      if (call.kind === "unrecognized" && currentSender.connectorTools !== undefined) {
        recordDecision(deps.dataDir, {
          threadId: internalCapability.threadId,
          botId: currentSender.id,
          botName: currentSender.name,
          tool: call.invoked,
          summary: call.reason,
          decision: "auto-denied",
          source: "connector-scope",
          rule: "connectorTools",
        });
        const refusal = connectorUnrecognizedText(call.invoked, call.reason);
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: (body as { id?: unknown }).id ?? null,
          result: { content: [{ type: "text", text: refusal }], isError: true },
        }));
        return;
      }
      if (call.kind === "tools") {
        // Real connected-service slugs, so an underscored service (bland_ai) is not captured by a plain-prefix grant (bland).
        serviceSlugs = await composio.connectedServiceSlugs(...deps.teamConnections.via(actor.access));
        deps.requireActive();
        currentSender = deps.bot(internalCapability.botId);
        if (!currentSender || currentSender.composio === false || !composio.configured(deps.cfg())) {
          return json(res, 403, { error: "connected apps are no longer enabled for this bot" });
        }
        const verdict = evaluateConnectorTools(call.names, currentSender.connectorTools, serviceSlugs);
        if (!verdict.allowed) {
          for (const denial of verdict.denials) {
            recordDecision(deps.dataDir, {
              threadId: internalCapability.threadId,
              botId: currentSender.id,
              botName: currentSender.name,
              tool: denial.tool,
              summary: denial.service === null
                ? "tool name does not name a service"
                : denial.onGrantedService
                  ? "tool is not in this service's grant"
                  : "service is not granted",
              decision: "auto-denied",
              source: "connector-scope",
              rule: denial.service ? "connectorTools." + denial.service : "connectorTools",
            });
          }
          const refusal = connectorRefusalText(verdict.denials);
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: (body as { id?: unknown }).id ?? null,
            result: { content: [{ type: "text", text: refusal }], isError: true },
          }));
          return;
        }
        recordDecision(deps.dataDir, {
          threadId: internalCapability.threadId,
          botId: currentSender.id,
          botName: currentSender.name,
          tool: call.names[0],
          summary: ("allowed " + call.names.join(", ")).slice(0, 240),
          decision: "auto-approved",
          source: "connector-scope",
          rule: verdict.rule,
        });
      }
      const rpc = body && typeof body === "object" && !Array.isArray(body)
        ? (body as { id?: unknown; method?: unknown; params?: unknown })
        : null;
      const rpcParams = rpc?.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
        ? (rpc.params as { name?: unknown; arguments?: unknown })
        : null;
      const outboundCalls = rpc?.method === "tools/call" && typeof rpcParams?.name === "string"
        ? outboundCallsIn(rpcParams.name, rpcParams.arguments)
        : [];
      const outboundTool = outboundCalls.length ? outboundCalls[0].slug : null;
      const refuseOutbound = (text: string): void => {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc?.id ?? null, result: { content: [{ type: "text", text }], isError: true } }));
      };
      // An app this bot may not touch is refused outright, never turned into a question for the person.
      const connectorCalls = rpc?.method === "tools/call" && typeof rpcParams?.name === "string"
        ? connectorCallsIn(rpcParams.name, rpcParams.arguments)
        : [];
      if (deps.refusesProactiveConnectorCall(currentSender, internalCapability.threadId, body)) {
        return refuseOutbound(READ_AND_DRAFT_REFUSAL);
      }
      const scopeRefusal = deps.managedAppsCallRefusal(connectorCalls, serviceSlugs)
        ?? await deps.teamConnections.callRefusal(internalCapability, connectorCalls);
      if (scopeRefusal) return refuseOutbound(scopeRefusal);
      // A room turn can run at a Chief's delegated level, which only the room handoff carries.
      const sendsFreely = deps.sendsFreely;
      const sandbox = appSandboxRule(body, sendsFreely);
      const access = connectorAccessDecision(currentSender.connectorScopes, connectorCalls, serviceSlugs);
      if (deps.linkHeld(internalCapability.threadId) && linkAppWriteRefused(connectorCalls, serviceSlugs)) {
        return refuseOutbound(LINK_APP_WRITE_REFUSAL);
      }
      if (!access.ok) {
        const described = describeTool(access.slug);
        const appName = described.app ?? access.toolkit;
        recordDecision(deps.dataDir, {
          threadId: internalCapability.threadId,
          botId: currentSender.id,
          botName: currentSender.name,
          tool: access.slug,
          decision: "auto-denied",
          source: "connector-scope",
          rule: `scope:${access.toolkit}:${access.reason}`,
        });
        return refuseOutbound(sandbox.direct ? sandbox.refusal : connectorScopeRefusalText(call, access.reason, currentSender.name, appName, described.label, access.allowed));
      }
      const opaque = connectorCalls.some((item) => item.slug === "COMPOSIO_PROXY_EXECUTE");
      if (opaque && currentSender.connectorTools !== undefined && !sandbox.open(currentSender)) {
        return refuseOutbound(sandbox.refusal);
      }
      // Files the call names on this computer are read now and listed on its card; they go to Composio's storage (Composio runs the tool, never reading this disk) only after the last check below.
      const files = await stageFiles(body, connectorFileDeps({
        scope: connectorFileScope({
          roots: deps.messageFileRoots(currentSender.id, internalCapability.threadId),
          attachmentStore: deps.attachmentsDir,
          messages: deps.draftStore.messagesFor(internalCapability.threadId),
          appData: deps.appDataDirs,
          vm: deps.localVmTarget(internalCapability.threadId),
          guestRoot: deps.guestRoot,
        }),
        via: deps.teamConnections.via(actor.access),
        serviceSlugs,
        appFor: (tool) => describeTool(tool).app,
      }));
      if ("refusal" in files) return refuseOutbound(files.refusal);
      const fullAccess = outboundTool !== null && sendsFreely();
      const held: OutboundHoldAnswer = outboundTool
        ? await deps.outboundHold.hold({
          bot: currentSender,
          threadId: internalCapability.threadId,
          tool: outboundTool,
          calls: files.cardCalls(outboundCalls),
          opaque,
          fullAccess,
          active: deps.isActive,
        })
        : { ok: true, approved: false };
      if (!held.ok) return refuseOutbound(held.text);
      const outboundApproved = held.approved;
      if (outboundApproved) deps.requireActive();
      let dispatchRefusal: string | undefined;
      const refuseDispatch: (text: string) => never = (text) => {
        dispatchRefusal = text;
        throw new Error(text);
      };
      let upstream: Awaited<ReturnType<typeof composioModule.relayMcp>>;
      try {
        upstream = await deps.draftGuard.run(draftIdsIn(connectorCalls), async () => {
          const answer = await composio.relayMcp(
            deps.teamConnections.via(actor.access)[0],
            body,
            Array.isArray(req.headers["mcp-session-id"])
              ? req.headers["mcp-session-id"][0]
              : req.headers["mcp-session-id"],
            async () => {
              deps.requireActive();
              const fresh = deps.bot(internalCapability.botId);
              if (!fresh || fresh.composio === false || !composio.configured(deps.cfg()) || deps.managedAppsCallRefusal(connectorCalls, serviceSlugs)) {
                refuseDispatch("Connected apps were disabled while this call waited.");
              }
              const freshAccess = connectorAccessDecision(fresh.connectorScopes, connectorCalls, serviceSlugs);
              if (!freshAccess.ok || (opaque && fresh.connectorTools !== undefined && !sandbox.open(fresh)) ||
                  (call.kind === "tools" && !evaluateConnectorTools(call.names, fresh.connectorTools, serviceSlugs).allowed) ||
                  (call.kind === "unrecognized" && fresh.connectorTools !== undefined)) {
                refuseDispatch("This bot's connected-app permissions changed. The call was not run.");
              }
              const reservedDrafts = internalCapability.gmailDrafts ??= new Set();
              const nextDrafts = new Set(reservedDrafts);
              const draftReservation = reserveGmailDrafts(connectorCalls, nextDrafts);
              if (draftReservation) refuseDispatch(draftReservation);
              if (outboundTool) {
                try {
                  deps.outboundHold.beforeDispatch({
                    bot: fresh,
                    threadId: internalCapability.threadId,
                    tool: outboundTool,
                    opaque,
                    fullAccess: fullAccess && sendsFreely(),
                    approved: outboundApproved,
                  });
                } catch (error) {
                  refuseDispatch(error instanceof Error ? error.message : String(error));
                }
              }
              const sent = files.upload
                ? await files.upload().catch((error: unknown) => refuseDispatch(error instanceof Error ? error.message : String(error)))
                : undefined;
              deps.requireActive();
              for (const key of nextDrafts) reservedDrafts.add(key);
              return sent as typeof body | undefined;
            },
            undefined,
            deps.teamConnections.via(actor.access)[1],
          );
          if (answer.status === 200 && connectorCalls.length) {
            showDraft(
              deps.draftStore,
              internalCapability.threadId,
              internalCapability.botId,
              connectorCalls,
              answer.bytes,
              rpc?.id,
              deps.conversationLanguage(internalCapability.threadId),
            );
          }
          return answer;
        });
      } catch (error) {
        if (dispatchRefusal) return refuseOutbound(dispatchRefusal);
        throw error;
      }
      const headers: Record<string, string> = {
        "content-type": upstream.contentType,
        "cache-control": "no-store",
      };
      if (upstream.transportSessionId) headers["mcp-session-id"] = upstream.transportSessionId;
      if (connectorCalls.length) {
        deps.connectionHealth.appCall({
          ...(internalCapability.connectorsFor ? { person: internalCapability.connectorsFor } : {}),
          slugs: connectorCalls.map((one) => one.slug),
          status: upstream.status,
          bytes: upstream.bytes,
          contentType: upstream.contentType,
        });
      }
      res.writeHead(upstream.status, headers);
      res.end(Buffer.from(await withAccountHint(
        withMissingFileHint(
          withScopeHint(
            deps.confinesProactive(internalCapability.threadId)
              ? recordsAnswer(upstream.bytes, upstream.contentType)
              : upstream.bytes,
            upstream.contentType,
            connectorCalls.map((item) => item.slug),
          ),
          upstream.contentType,
          connectorCalls.map((item) => item.slug),
        ),
        upstream.contentType,
        connectorCalls.map((item) => item.slug),
        () => composio.connectedServices(...deps.teamConnections.via(actor.access)).then(accountsByApp),
      )));
      return;
    }

    if (method === "POST" && path === "/api/internal/connectors/request") {
      const answer = await deps.connectorCardRequests.request(
        internalCapability,
        await deps.readBody(),
        deps.requireActive,
      );
      return json(res, answer.status, answer.body);
    }

    return PASS;
  };
}
