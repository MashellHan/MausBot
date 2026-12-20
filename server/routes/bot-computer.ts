import type { BotAccessLevel } from "../../shared/bot-access.ts";
import { DESKTOP_VIEWER_TARGET, viewerTargetId } from "../../shared/desktop-viewer.ts";
import * as boat from "../boat.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { ControlSnapshot, ComputerControl } from "../computer-control.ts";
import type { createComputerPreviews } from "../computer-previews.ts";
import type { AppConfig } from "../config.ts";
import type { createCloudComputerPower } from "../host/cloud-computer-power.ts";
import { resetBotCloudComputer } from "../host/cloud-computer-reset.ts";
import type { createSharedVmControl } from "../host/shared-vm-control.ts";
import { localVmMode } from "../config.ts";
import { perBotLocalVmTarget } from "../container-computer.ts";
import { memberPerBotControlAllowed, memberPerBotViewerCloseAllowed } from "../desktop-viewer-targets.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { userError } from "../user-errors.ts";
import type { BotRecord } from "../store.ts";
import type { TeamComputerRecord } from "../team-computers.ts";
import * as vps from "../vps-computer.ts";
import { vpsConfigForBot } from "../vps-hosts.ts";
import type { createDesktopViewer } from "./desktop-viewer.ts";
import { PASS, type RouteHandler } from "./table.ts";

export type RemoteComputerProvider = "box" | "vps";

export interface BotComputerRouteDeps {
  cfg(): AppConfig;
  bot(id: string): BotRecord | null | undefined;
  projectBotForTask(botId: string, threadId: string): BotRecord | null | undefined;
  computerPreviewBot(botId: string, url: URL): BotRecord | null | undefined;
  computerPreviewSurface(bot: BotRecord, threadId: string): Promise<string>;
  inheritedTeamComputer(bot: BotRecord): TeamComputerRecord | undefined;
  teamComputerOwner(id: string): string;
  botComputerControlKey(bot: BotRecord): string;
  visibleFor(auth: RequestAuth): VisibleSet;
  sharedVm: Pick<ReturnType<typeof createSharedVmControl>, "shown" | "botSnapshot" | "release" | "check" | "holdKey" | "takeRefusal" | "armed" | "computerKind">;
  computerControl: Pick<ComputerControl, "snapshot" | "release" | "releaseLease" | "beat" | "take" | "acquireLease">;
  cloudComputerPower: Pick<ReturnType<typeof createCloudComputerPower>, "renew" | "used">;
  desktopViewer: Pick<ReturnType<typeof createDesktopViewer>, "closeForOwner">;
  desktopViewerUrl(target: string, threadId?: string): string;
  computerPreviews: Pick<ReturnType<typeof createComputerPreviews>, "capture">;
  boatLifecycleBusyBots: ReadonlySet<string>;
  vpsJoinRequests: Map<string, Promise<void>>;
  computerProviderConfigTransitions: ReadonlySet<RemoteComputerProvider>;
  providerTransitionMessage(provider: RemoteComputerProvider): string;
  claimTeamComputerLifecycle(computer: TeamComputerRecord): () => void;
  claimBotComputerLifecycle(botId: string, allowWhileBusy?: boolean): () => void;
  activeVpsThreads: ReadonlyMap<string, ReadonlySet<string>>;
  botHasActiveTurn(botId: string): boolean;
  cloudComputerBusyError: string;
  managedBoatOwners(): boat.ManagedBoatOwner[];
  claimManagedBoatMutation: boat.ManagedBoatMutationClaim;
  controlLeaseIdSchema: { safeParse(value: unknown): { success: true; data: string } | { success: false } };
  cloudHome?: boolean;
  sessionLive?(sessionId: string): boolean;
  levelOf?(auth: RequestAuth, botId: string): BotAccessLevel;
  turnSurfacePlan?(bot: BotRecord, threadId: string): { computer?: unknown };
}

function isJsonRequest(headers: Record<string, string | string[] | undefined>): boolean {
  return String(headers["content-type"] ?? "").toLowerCase().startsWith("application/json");
}

export function createBotComputerRoutes(deps: BotComputerRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    const cfg = deps.cfg();

    let m = path.match(/^\/api\/bots\/([\w-]+)\/computer$/);
    if (m && method === "GET") {
      const bot = deps.computerPreviewBot(m[1]!, url);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const surface = url.searchParams.has("threadId") ? await deps.computerPreviewSurface(bot, bot.threadId) : "cloud";
      if (surface !== "cloud") return json(res, 200, { surface, configured: false, backend: bot.cloudBackend === "vps" ? "vps" : "box" });
      const teamComputer = deps.inheritedTeamComputer(bot);
      if (teamComputer) {
        return json(res, 200, {
          surface,
          backend: "box",
          teamComputer: { id: teamComputer.id, name: teamComputer.name },
          ...(await boat.boatStatus(cfg, deps.teamComputerOwner(teamComputer.id))),
        });
      }
      return bot.cloudBackend === "vps"
        ? json(res, 200, { surface, backend: "vps", ...(await vps.vpsComputerStatus(vpsConfigForBot(cfg, bot), bot.id)) })
        : json(res, 200, { surface, backend: "box", ...(await boat.boatStatus(cfg, bot.id)) });
    }

    // Security invariant: only a person may take or release interactive control; the bot has no verb here.
    m = path.match(/^\/api\/bots\/([\w-]+)\/computer\/control$/);
    if (m) {
      const botId = m[1]!;
      const named = url.searchParams.get("threadId");
      const gone = Boolean(named && deps.bot(botId) && !deps.projectBotForTask(botId, named));
      if (gone && method === "POST") url.searchParams.delete("threadId");
      if (!deps.computerPreviewBot(botId, url)) return json(res, 404, { error: "no such bot" });
      if (method === "POST" && !isJsonRequest(req.headers)) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      const body = method === "POST" ? await readBody(req) : undefined;
      if (auth.kind === "session" && deps.sessionLive && !deps.sessionLive(auth.session.id)) return json(res, 401, userError("serverError.auth.sessionExpired"));
      const bot = deps.computerPreviewBot(botId, url);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const threadId = url.searchParams.get("threadId") ?? undefined;
      if (deps.levelOf && !memberPerBotControlAllowed(auth, { cloudHome: Boolean(deps.cloudHome), mode: localVmMode(cfg), cloudBackend: bot.cloudBackend, hidden: bot.hidden, level: deps.levelOf(auth, bot.id), teamComputer: Boolean(deps.inheritedTeamComputer(bot)), place: threadId && deps.turnSurfacePlan ? deps.turnSurfacePlan(bot, threadId).computer as any : bot.computer })) return json(res, 403, { error: "forbidden: this session lacks the admin scope" });
      const shown = <T extends ControlSnapshot>(snapshot: T) =>
        deps.sharedVm.shown(snapshot, bot.id, (id) => deps.visibleFor(auth).hides(id));
      if (method === "GET") return json(res, 200, shown(deps.sharedVm.botSnapshot(bot.id)));
      if (method === "POST") {
        const action = String(body.action ?? "");
        const currentBot = deps.bot(bot.id);
        if (!currentBot) return json(res, 404, { error: "no such bot" });
        const boatKey = deps.botComputerControlKey(currentBot);
        const leaseResult =
          body.controlLeaseId === undefined
            ? null
            : deps.controlLeaseIdSchema.safeParse(body.controlLeaseId);
        if (leaseResult && !leaseResult.success) {
          return json(res, 400, { error: "controlLeaseId is invalid" });
        }
        const controlLeaseId = leaseResult?.data;
        // A viewer's lease outlives the conversation it was taken through, so only its release is still served.
        if (gone && !(action === "release" && controlLeaseId)) return json(res, 404, { error: "no such task" });
        if (action === "release") deps.cloudComputerPower.renew(boatKey);
        if (action === "release" && controlLeaseId) {
          const result = ownerOrAdmin(auth) ? deps.sharedVm.release(bot, threadId, controlLeaseId) : deps.computerControl.releaseLease(bot.id, controlLeaseId);
          return json(res, 200, { ...shown(result.snapshot), released: result.released });
        }
        if (action === "check" && controlLeaseId) {
          const checked = ownerOrAdmin(auth) ? deps.sharedVm.check(bot, threadId, controlLeaseId) : { ...deps.computerControl.snapshot(bot.id), owned: deps.computerControl.beat(bot.id, controlLeaseId) };
          return json(res, 200, shown(checked));
        }
        if (action !== "take" && action !== "release") return json(res, 400, { error: "action must be take, release, or check" });
        if (body.target !== undefined && (typeof body.target !== "string" || !DESKTOP_VIEWER_TARGET.test(body.target))) {
          return json(res, 400, { error: "target is not a desktop" });
        }
        if (!ownerOrAdmin(auth) && body.target !== undefined && body.target !== viewerTargetId(perBotLocalVmTarget(bot.id))) return json(res, 403, { error: "forbidden: this session lacks the admin scope" });
        const controlKey = deps.sharedVm.holdKey(bot, threadId, body.target);
        if (controlKey === null) return json(res, 409, { error: "This conversation does not show that desktop" });
        if (!ownerOrAdmin(auth) && controlKey !== bot.id) return json(res, 403, { error: "forbidden: this session lacks the admin scope" });
        if (action === "release") return json(res, 200, shown(deps.computerControl.release(controlKey)));
        if (deps.boatLifecycleBusyBots.has(bot.id) || deps.boatLifecycleBusyBots.has(boatKey)) {
          return json(res, 409, { error: "this bot's cloud computer is being changed — wait before taking control" });
        }
        const refusal = deps.sharedVm.takeRefusal(controlKey);
        if (refusal) return json(res, 409, { error: refusal });
        const phoneVm = deps.sharedVm.armed(auth, bot, threadId, controlKey, body.target);
        if (!controlLeaseId) {
          return phoneVm
            ? json(res, 400, { error: "A phone's take of a Local VM needs a controlLeaseId, so its hold can lapse when the phone goes away" })
            : json(res, 200, shown(deps.computerControl.take(controlKey, deps.sharedVm.computerKind(bot, threadId, controlKey, body.target))));
        }
        const result = deps.computerControl.acquireLease(controlKey, controlLeaseId, { armed: phoneVm, computer: deps.sharedVm.computerKind(bot, threadId, controlKey, body.target) });
        return json(res, 200, { ...shown(result.snapshot), owned: result.owned, acquired: result.acquired, observed: result.observed });
      }
      return json(res, 405, { error: "method not allowed" });
    }

    m = path.match(/^\/api\/bots\/([\w-]+)\/computer\/viewer-close$/);
    if (m && method === "POST") {
      const bot = deps.computerPreviewBot(m[1]!, url);
      if (!bot) return json(res, 404, { error: "no such bot" });
      if (deps.levelOf && !memberPerBotViewerCloseAllowed(auth, { cloudHome: Boolean(deps.cloudHome), mode: localVmMode(cfg), cloudBackend: bot.cloudBackend, hidden: bot.hidden, level: deps.levelOf(auth, bot.id) })) return json(res, 403, { error: "forbidden: this session lacks the admin scope" });
      if (!isJsonRequest(req.headers)) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      const closedViewers = auth.kind === "session" ? deps.desktopViewer.closeForOwner(auth.session.id, bot.id) : 0;
      if (ownerOrAdmin(auth) && bot.cloudBackend === "vps") return json(res, 200, vps.closeVpsDesktopTunnel(bot.id));
      return json(res, 200, { closed: closedViewers > 0 });
    }

    m = path.match(/^\/api\/bots\/([\w-]+)\/computer\/(provision|join|sleep|exec|screenshot|remove)$/);
    if (m && method === "POST") {
      const botId = m[1]!;
      const verb = m[2]!;
      const previewOnly = verb === "screenshot" || verb === "join";
      const bot = previewOnly ? deps.computerPreviewBot(botId, url) : deps.bot(botId);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const threadPreview = previewOnly && url.searchParams.has("threadId");
      if (threadPreview && (await deps.computerPreviewSurface(bot, bot.threadId)) !== "cloud") {
        return json(res, 409, { error: "This conversation is not using the cloud computer" });
      }
      // Security invariant: JSON-only makes computer mutations non-simple requests so hostile forms cannot submit them.
      if (!isJsonRequest(req.headers)) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      if (verb === "join" && bot.cloudBackend === "vps") {
        for (let pending; (pending = deps.vpsJoinRequests.get(botId));) await pending;
      }
      const remoteProvider: RemoteComputerProvider = bot.cloudBackend === "vps" ? "vps" : "box";
      if (deps.computerProviderConfigTransitions.has(remoteProvider)) {
        return json(res, 409, { error: deps.providerTransitionMessage(remoteProvider) });
      }
      if (deps.boatLifecycleBusyBots.has(botId)) {
        return json(res, 409, { error: "this bot's cloud computer is being changed — wait for it to finish" });
      }
      const teamComputer = deps.inheritedTeamComputer(bot);
      if (teamComputer) {
        const key = deps.teamComputerOwner(teamComputer.id);
        if (deps.boatLifecycleBusyBots.has(key)) {
          return json(res, 409, { error: "This team computer is being changed; wait for it to finish" });
        }
        if (verb === "provision" || verb === "remove") {
          return json(res, 409, { error: "Manage this shared computer from the Team map" });
        }
        if (verb === "exec") {
          return json(res, 409, { error: "Use the bot's scoped computer tools for this shared desktop" });
        }
        if (verb === "join" && !deps.computerControl.snapshot(key).held) {
          return json(res, 409, { error: "Take control before opening this shared desktop" });
        }
        if (verb === "screenshot") {
          res.setHeader("cache-control", "private, no-store");
          try {
            return json(res, 200, await deps.computerPreviews.capture(key, () => boat.screenshotBoat(cfg, key)));
          } finally {
            deps.cloudComputerPower.used(key);
          }
        }
        const release = verb === "sleep" ? deps.claimTeamComputerLifecycle(teamComputer) : deps.claimBotComputerLifecycle(key, true);
        try {
          if (verb === "join") return json(res, 200, await boat.joinReadyBoat(cfg, key));
          return json(res, 200, await boat.sleepBoat(cfg, key));
        } finally {
          release();
          if (verb !== "sleep") deps.cloudComputerPower.used(key);
        }
      }
      if (bot.cloudBackend === "vps") {
        if (verb === "screenshot") {
          res.setHeader("cache-control", "private, no-store");
          return json(res, 200, await deps.computerPreviews.capture(botId, () => vps.vpsComputerScreenshot(vpsConfigForBot(cfg, bot), botId)));
        }
        const releaseComputerLifecycle = deps.claimBotComputerLifecycle(botId, verb === "join");
        let joinSettled: (() => void) | undefined;
        if (verb === "join") {
          deps.vpsJoinRequests.set(botId, new Promise((resolve) => {
            joinSettled = resolve;
          }));
        }
        try {
          if (verb === "exec") {
            return json(res, 409, { error: "the VPS console is available to the bot through its scoped computer tools" });
          }
          if (verb === "provision" && bot.computer !== "cloud" && !bot.autoStartVps) {
            return json(res, 409, { error: "Auto may start this VPS only after Start VPS automatically is enabled" });
          }
          if ((verb === "sleep" || verb === "remove") && (bot.busy || deps.activeVpsThreads.has(botId))) {
            return json(res, 409, { error: "the VPS computer is being used by this bot — interrupt the turn first" });
          }
          if (verb === "join") {
            const remote = auth.kind !== "loopback";
            const result = await vps.vpsComputerJoin(vpsConfigForBot(cfg, bot), botId, undefined, remote);
            return json(res, 200, {
              ...result,
              joinUrl: remote ? deps.desktopViewerUrl(`vps/${botId}`, bot.threadId) : result.joinUrl,
            });
          }
          const action = verb === "provision" ? "provision" : verb === "remove" ? "remove" : "stop";
          return json(res, 200, await vps.vpsComputerAction(action, vpsConfigForBot(cfg, bot), botId));
        } finally {
          releaseComputerLifecycle();
          if (joinSettled) {
            deps.vpsJoinRequests.delete(botId);
            joinSettled();
          }
        }
      }
      const activeBoatTurn = deps.botHasActiveTurn(botId);
      if (["provision", "sleep"].includes(verb) && activeBoatTurn) {
        return json(res, 409, { error: deps.cloudComputerBusyError });
      }
      let boatCommand: string | undefined;
      if (verb === "exec") {
        const body = await readBody(req);
        boatCommand = String(body?.command ?? "");
        if (boatCommand.length > boat.MAX_REMOTE_COMMAND_LENGTH) {
          return json(res, 400, {
            error: `command is too long (maximum ${boat.MAX_REMOTE_COMMAND_LENGTH} characters)`,
          });
        }
      }
      if (bot.computer !== "cloud" && !threadPreview) {
        return json(res, 409, {
          error: "Choose Cloud computer before changing or opening this cloud computer. Auto only checks existing computer state.",
        });
      }
      if (verb === "remove") {
        return json(res, 202, await resetBotCloudComputer(cfg, botId, deps.managedBoatOwners(), deps.claimManagedBoatMutation));
      }
      if (verb === "screenshot") {
        res.setHeader("cache-control", "private, no-store");
        try {
          return json(res, 200, await deps.computerPreviews.capture(botId, () => boat.screenshotBoat(cfg, botId)));
        } finally {
          deps.cloudComputerPower.used(botId);
        }
      }
      const releaseComputerLifecycle = deps.claimBotComputerLifecycle(botId, verb === "join");
      try {
        switch (verb) {
          case "provision":
            return json(res, 200, await boat.provisionBoat(cfg, botId, bot.name));
          case "join":
            return json(res, 200, await (activeBoatTurn || (threadPreview && bot.computer !== "cloud") ? boat.joinReadyBoat(cfg, botId) : boat.joinBoat(cfg, botId)));
          case "sleep":
            return json(res, 200, await boat.sleepBoat(cfg, botId));
          case "exec":
            return json(res, 200, await boat.execOnBoat(cfg, botId, boatCommand ?? ""));
        }
      } finally {
        releaseComputerLifecycle();
        if (verb !== "sleep") deps.cloudComputerPower.used(botId);
      }
    }

    return PASS;
  };
}
