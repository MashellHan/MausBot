import { z } from "zod";
import { CLOUD_COMPUTER_BUSY_ERROR } from "../../shared/computer-contention.ts";
import { DESKTOP_VIEWER_TARGET } from "../../shared/desktop-viewer.ts";
import * as boat from "../boat.ts";
import type { ControlLeaseReleaseResult, ControlLeaseResult, ControlSnapshot } from "../computer-control.ts";
import type { AppConfig } from "../config.ts";
import { resetBotCloudComputer } from "../host/cloud-computer-reset.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import { teamComputerOwner, type TeamComputerRecord } from "../team-computers.ts";
import * as vps from "../vps-computer.ts";
import { desktopViewerUrl } from "./desktop-viewer.ts";
import { PASS, type RouteHandler } from "./table.ts";

export type RemoteComputerProvider = "box" | "vps";

export interface BotComputerSharedVm {
  shown<T extends ControlSnapshot>(snapshot: T, botId: string, hides: (threadId: string) => boolean): T;
  botSnapshot(botId: string): ControlSnapshot;
  release(bot: BotRecord, threadId: string | undefined, controlLeaseId: string): ControlLeaseReleaseResult;
  check(bot: BotRecord, threadId: string | undefined, controlLeaseId: string): ControlSnapshot & { owned: boolean };
  holdKey(bot: BotRecord, threadId: string | undefined, target?: string): string | null;
  takeRefusal(controlKey: string): string | null;
  armed(auth: RequestAuth, bot: BotRecord, threadId: string | undefined, key: string, target?: string): boolean;
}

export interface BotComputerRoutesDeps {
  cfg: AppConfig;
  store: {
    bot(botId: string): BotRecord | null;
    projectBotForTask(botId: string, threadId: string): BotRecord | null;
  };
  computerPreviewBot(botId: string, url: URL): BotRecord | null;
  computerPreviewSurface(bot: BotRecord, threadId?: string): Promise<string>;
  inheritedTeamComputer(bot: BotRecord): TeamComputerRecord | undefined;
  vpsConfigForBot(cfg: AppConfig, bot: BotRecord): AppConfig;
  hidesThread(auth: RequestAuth, threadId: string): boolean;
  sharedVm: BotComputerSharedVm;
  botComputerControlKey(bot: BotRecord): string;
  controlLeaseIdSchema: z.ZodType<string>;
  cloudComputerPower: {
    renew(key: string): void;
    used(key: string): void;
  };
  computerControl: {
    snapshot(key: string): ControlSnapshot;
    take(key: string): ControlSnapshot;
    release(key: string): ControlSnapshot;
    acquireLease(key: string, controlLeaseId: string, options?: { armed?: boolean }): ControlLeaseResult;
  };
  boatLifecycleBusyBots: ReadonlySet<string>;
  desktopViewer: {
    closeForOwner(owner: string, botId?: string): number;
  };
  vpsJoinRequests: Map<string, Promise<void>>;
  computerProviderConfigTransitions: ReadonlySet<RemoteComputerProvider>;
  providerTransitionMessage(provider: RemoteComputerProvider): string;
  computerPreviews: {
    capture<T>(key: string, fn: () => Promise<T>): Promise<T>;
  };
  claimTeamComputerLifecycle(computer: TeamComputerRecord): () => void;
  claimBotComputerLifecycle(botId: string, allowPreview?: boolean): () => void;
  activeVpsThreads: { has(botId: string): boolean };
  botHasActiveTurn(botId: string): boolean;
  managedBoatOwners(): boat.ManagedBoatOwner[];
  claimManagedBoatMutation: boat.ManagedBoatMutationClaim;
  boatApi?: Pick<
    typeof boat,
    | "MAX_REMOTE_COMMAND_LENGTH"
    | "boatStatus"
    | "screenshotBoat"
    | "joinReadyBoat"
    | "joinBoat"
    | "sleepBoat"
    | "provisionBoat"
    | "execOnBoat"
  >;
  vpsApi?: Pick<
    typeof vps,
    "vpsComputerStatus" | "closeVpsDesktopTunnel" | "vpsComputerScreenshot" | "vpsComputerJoin" | "vpsComputerAction"
  >;
  resetCloudComputer?: typeof resetBotCloudComputer;
}

export function createBotComputerRoutes(deps: BotComputerRoutesDeps): RouteHandler {
  const boatApi = deps.boatApi ?? boat;
  const vpsApi = deps.vpsApi ?? vps;
  const resetCloud = deps.resetCloudComputer ?? resetBotCloudComputer;

  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    let m = path.match(/^\/api\/bots\/([\w-]+)\/computer$/);
    if (m && method === "GET") {
      const bot = deps.computerPreviewBot(m[1], url);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const surface = url.searchParams.has("threadId") ? await deps.computerPreviewSurface(bot, bot.threadId) : "cloud";
      if (surface !== "cloud") return json(res, 200, { surface, configured: false, backend: bot.cloudBackend === "vps" ? "vps" : "box" });
      const teamComputer = deps.inheritedTeamComputer(bot);
      if (teamComputer) {
        return json(res, 200, {
          surface,
          backend: "box",
          teamComputer: { id: teamComputer.id, name: teamComputer.name },
          ...(await boatApi.boatStatus(deps.cfg, teamComputerOwner(teamComputer.id))),
        });
      }
      return bot.cloudBackend === "vps"
        ? json(res, 200, { surface, backend: "vps", ...(await vpsApi.vpsComputerStatus(deps.vpsConfigForBot(deps.cfg, bot), bot.id)) })
        : json(res, 200, { surface, backend: "box", ...(await boatApi.boatStatus(deps.cfg, bot.id)) });
    }

    // The person's take and release; the bot has no verb here, only a sign-in request its card settles.
    m = path.match(/^\/api\/bots\/([\w-]+)\/computer\/control$/);
    if (m) {
      const named = url.searchParams.get("threadId");
      const gone = Boolean(named && deps.store.bot(m[1]) && !deps.store.projectBotForTask(m[1], named));
      if (gone && method === "POST") url.searchParams.delete("threadId");
      if (!deps.computerPreviewBot(m[1], url)) return json(res, 404, { error: "no such bot" });
      if (method === "POST" && !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      const body = method === "POST" ? await readBody(req) : undefined;
      const bot = deps.computerPreviewBot(m[1], url);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const threadId = url.searchParams.get("threadId") ?? undefined;
      const shown = <T extends ControlSnapshot>(snapshot: T) =>
        deps.sharedVm.shown(snapshot, bot.id, (id) => deps.hidesThread(auth, id));
      if (method === "GET") return json(res, 200, shown(deps.sharedVm.botSnapshot(bot.id)));
      if (method === "POST") {
        const action = String(body.action ?? "");
        const currentBot = deps.store.bot(bot.id);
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
          const result = deps.sharedVm.release(bot, threadId, controlLeaseId);
          return json(res, 200, { ...shown(result.snapshot), released: result.released });
        }
        if (action === "check" && controlLeaseId) {
          return json(res, 200, shown(deps.sharedVm.check(bot, threadId, controlLeaseId)));
        }
        if (action !== "take" && action !== "release") return json(res, 400, { error: "action must be take, release, or check" });
        if (body.target !== undefined && (typeof body.target !== "string" || !DESKTOP_VIEWER_TARGET.test(body.target))) {
          return json(res, 400, { error: "target is not a desktop" });
        }
        const controlKey = deps.sharedVm.holdKey(bot, threadId, body.target);
        if (controlKey === null) return json(res, 409, { error: "This conversation does not show that desktop" });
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
            : json(res, 200, shown(deps.computerControl.take(controlKey)));
        }
        const result = deps.computerControl.acquireLease(controlKey, controlLeaseId, { armed: phoneVm });
        return json(res, 200, { ...shown(result.snapshot), owned: result.owned, acquired: result.acquired });
      }
      return json(res, 405, { error: "method not allowed" });
    }

    m = path.match(/^\/api\/bots\/([\w-]+)\/computer\/viewer-close$/);
    if (m && method === "POST") {
      const bot = deps.computerPreviewBot(m[1], url);
      if (!bot) return json(res, 404, { error: "no such bot" });
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      const closedViewers = auth.kind === "session" ? deps.desktopViewer.closeForOwner(auth.session.id, bot.id) : 0;
      if (bot.cloudBackend === "vps") return json(res, 200, vpsApi.closeVpsDesktopTunnel(bot.id));
      return json(res, 200, { closed: closedViewers > 0 });
    }

    m = path.match(/^\/api\/bots\/([\w-]+)\/computer\/(provision|join|sleep|exec|screenshot|remove)$/);
    if (m && method === "POST") {
      const botId = m[1];
      const previewOnly = m[2] === "screenshot" || m[2] === "join";
      const bot = previewOnly ? deps.computerPreviewBot(botId, url) : deps.store.bot(botId);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const threadPreview = previewOnly && url.searchParams.has("threadId");
      if (threadPreview && (await deps.computerPreviewSurface(bot, bot.threadId)) !== "cloud") {
        return json(res, 409, { error: "This conversation is not using the cloud computer" });
      }
      // JSON only makes every computer mutation a non-simple request: a hostile page cannot submit it with a form.
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      if (m[2] === "join" && bot.cloudBackend === "vps") {
        for (let pending; (pending = deps.vpsJoinRequests.get(botId)); ) await pending;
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
        const key = teamComputerOwner(teamComputer.id);
        if (deps.boatLifecycleBusyBots.has(key)) return json(res, 409, { error: "This team computer is being changed; wait for it to finish" });
        if (m[2] === "provision" || m[2] === "remove") return json(res, 409, { error: "Manage this shared computer from the Team map" });
        if (m[2] === "exec") return json(res, 409, { error: "Use the bot's scoped computer tools for this shared desktop" });
        if (m[2] === "join" && !deps.computerControl.snapshot(key).held) {
          return json(res, 409, { error: "Take control before opening this shared desktop" });
        }
        if (m[2] === "screenshot") {
          res.setHeader("cache-control", "private, no-store");
          try {
            return json(res, 200, await deps.computerPreviews.capture(key, () => boatApi.screenshotBoat(deps.cfg, key)));
          } finally {
            deps.cloudComputerPower.used(key);
          }
        }
        const release = m[2] === "sleep" ? deps.claimTeamComputerLifecycle(teamComputer) : deps.claimBotComputerLifecycle(key, true);
        try {
          if (m[2] === "join") return json(res, 200, await boatApi.joinReadyBoat(deps.cfg, key));
          return json(res, 200, await boatApi.sleepBoat(deps.cfg, key));
        } finally {
          release();
          if (m[2] !== "sleep") deps.cloudComputerPower.used(key);
        }
      }
      if (bot.cloudBackend === "vps") {
        if (m[2] === "screenshot") {
          res.setHeader("cache-control", "private, no-store");
          return json(
            res,
            200,
            await deps.computerPreviews.capture(botId, () => vpsApi.vpsComputerScreenshot(deps.vpsConfigForBot(deps.cfg, bot), botId)),
          );
        }
        const releaseComputerLifecycle = deps.claimBotComputerLifecycle(botId, m[2] === "join");
        // Settles only after the lane is released, so a waiter can claim it.
        let joinSettled: (() => void) | undefined;
        if (m[2] === "join") {
          deps.vpsJoinRequests.set(botId, new Promise((resolve) => { joinSettled = resolve; }));
        }
        try {
          if (m[2] === "exec") {
            return json(res, 409, { error: "the VPS console is available to the bot through its scoped computer tools" });
          }
          if (m[2] === "provision" && bot.computer !== "cloud" && !bot.autoStartVps) {
            return json(res, 409, { error: "Auto may start this VPS only after Start VPS automatically is enabled" });
          }
          if ((m[2] === "sleep" || m[2] === "remove") && (bot.busy || deps.activeVpsThreads.has(botId))) {
            return json(res, 409, { error: "the VPS computer is being used by this bot — interrupt the turn first" });
          }
          if (m[2] === "join") {
            const remote = auth.kind !== "loopback";
            const result = await vpsApi.vpsComputerJoin(deps.vpsConfigForBot(deps.cfg, bot), botId, undefined, remote);
            return json(res, 200, {
              ...result,
              joinUrl: remote ? desktopViewerUrl(`vps/${botId}`, bot.threadId) : result.joinUrl,
            });
          }
          const action = m[2] === "provision" ? "provision" : m[2] === "remove" ? "remove" : "stop";
          return json(res, 200, await vpsApi.vpsComputerAction(action, deps.vpsConfigForBot(deps.cfg, bot), botId));
        } finally {
          releaseComputerLifecycle();
          if (joinSettled) {
            deps.vpsJoinRequests.delete(botId);
            joinSettled();
          }
        }
      }
      const activeBoatTurn = deps.botHasActiveTurn(botId);
      if (["provision", "sleep"].includes(m[2]) && activeBoatTurn) {
        return json(res, 409, { error: CLOUD_COMPUTER_BUSY_ERROR });
      }
      let boatCommand: string | undefined;
      if (m[2] === "exec") {
        const body = await readBody(req);
        boatCommand = String(body?.command ?? "");
        if (boatCommand.length > boatApi.MAX_REMOTE_COMMAND_LENGTH) {
          return json(res, 400, {
            error: `command is too long (maximum ${boatApi.MAX_REMOTE_COMMAND_LENGTH} characters)`,
          });
        }
      }
      if (bot.computer !== "cloud" && !threadPreview) {
        return json(res, 409, {
          error: "Choose Cloud computer before changing or opening this cloud computer. Auto only checks existing computer state.",
        });
      }
      if (m[2] === "remove") {
        return json(res, 202, await resetCloud(deps.cfg, botId, deps.managedBoatOwners(), deps.claimManagedBoatMutation));
      }
      if (m[2] === "screenshot") {
        res.setHeader("cache-control", "private, no-store");
        try {
          return json(res, 200, await deps.computerPreviews.capture(botId, () => boatApi.screenshotBoat(deps.cfg, botId)));
        } finally {
          deps.cloudComputerPower.used(botId);
        }
      }
      const releaseComputerLifecycle = deps.claimBotComputerLifecycle(botId, m[2] === "join");
      try {
        switch (m[2]) {
          case "provision":
            return json(res, 200, await boatApi.provisionBoat(deps.cfg, botId, bot.name));
          case "join":
            return json(
              res,
              200,
              await (activeBoatTurn || (threadPreview && bot.computer !== "cloud")
                ? boatApi.joinReadyBoat(deps.cfg, botId)
                : boatApi.joinBoat(deps.cfg, botId)),
            );
          case "sleep":
            return json(res, 200, await boatApi.sleepBoat(deps.cfg, botId));
          case "exec":
            return json(res, 200, await boatApi.execOnBoat(deps.cfg, botId, boatCommand ?? ""));
        }
      } finally {
        releaseComputerLifecycle();
        if (m[2] !== "sleep") deps.cloudComputerPower.used(botId);
      }
    }

    return PASS;
  };
}
