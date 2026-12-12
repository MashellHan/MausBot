// GET /api/updates/check: whether a newer version exists, and how this install is updated. Read-only, so client sessions may ask.
// GET and POST /api/updates/server: the Update server button, for an admin's session only (server/server-update.ts).
// GET /api/updates/clis and POST /api/updates/clis/:key: the AI command-line apps installed outside the app with a newer
// release, and a press of one's Update, for the same admin (server/cli-updates.ts). Not on a Cloud or hosted workspace.
import type { IncomingMessage } from "node:http";

import type { AdminActor } from "../admin-activity.ts";
import { serverVersion } from "../environment.ts";
import { SERVER_ROOT } from "../proxy-paths.ts";
import type { CliUpdatesAnswer } from "../../shared/cli-update.ts";
import type { CliUpdates } from "../cli-updates.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createServerUpdater, SERVER_UPDATE_DIR, SERVER_UPDATE_DIR_ENV, type ServerUpdater } from "../server-update.ts";
import { createUpdateChecker, installKind, updateChannel, type UpdateCheck } from "../update-check.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface UpdateCheckRouteDeps {
  check(): Promise<UpdateCheck>;
  server?: ServerUpdater;
  actor?(auth: RequestAuth, req: IncomingMessage): AdminActor;
  desktopManaged?: boolean;
  clis?: CliUpdates;
}

/** SECURITY: a person's admin session, never loopback: on a server, loopback is a bot's shell or a process beside it. This
 * guards the button only. The request file it leaves is in a folder of the server's user (under /run, which a bot's box
 * does not have); where the bots' sandbox is off (--no-sandbox, or an install from before it) anything running as that
 * user, a bot included, can leave it too; what that can cause is only the standard update (server/server-update.ts). */
export function mayUpdateServer(auth: RequestAuth): boolean {
  return auth.kind === "session" && auth.scopes.includes("admin");
}

/** SECURITY: as `mayUpdateServer`, or the desktop app's own page; a local service never presses it. */
export function mayUpdateClis(auth: RequestAuth, desktopManaged: boolean): boolean {
  return mayUpdateServer(auth) || (desktopManaged && auth.kind === "loopback" && auth.trust !== "service");
}

export function createUpdateCheckRoutes(deps: UpdateCheckRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, json, auth }) => {
    const cliKey = /^\/api\/updates\/clis(?:\/([\w-]+))?$/.exec(path);
    if (cliKey && deps.clis && (cliKey[1] ? method === "POST" : method === "GET")) {
      if (!mayUpdateClis(auth, deps.desktopManaged === true)) return json(res, 403, { error: "Only an admin, signed in, can update AI apps here.", code: "admin_only" });
      if (!cliKey[1]) {
        const answer: CliUpdatesAnswer = { clis: await deps.clis.rows({ fresh: url.searchParams.get("fresh") === "1" }) };
        return json(res, 200, answer);
      }
      const started = await deps.clis.start(cliKey[1]);
      if (started === null) return json(res, 404, { error: "There is no update for that app." });
      if (started === "manual") return json(res, 409, { error: "Update this app with its command in a terminal." });
      return json(res, 202, { cli: started });
    }
    if (path === "/api/updates/server" && deps.server && (method === "GET" || method === "POST")) {
      if (!mayUpdateServer(auth)) return json(res, 403, { error: "Only an admin of this server, signed in, can update it.", code: "admin_only" });
      if (method === "GET") return json(res, 200, await deps.server.status());
      const done = await deps.server.request(deps.actor?.(auth, req) ?? { kind: "loopback" });
      return json(res, done.status, done.body);
    }
    if (path !== "/api/updates/check" || method !== "GET") return PASS;
    try {
      return json(res, 200, await deps.check());
    } catch (error) {
      return json(res, 502, { error: `Could not check for updates: ${error instanceof Error ? error.message : String(error)}` });
    }
  };
}

/** A check for the setup doctor: an answer from the last few minutes or a new lookup, never a day-old one that could
 * call this version the newest. */
export function serverUpdateChecker(where: { desktopManaged: boolean; managed: boolean }): () => Promise<UpdateCheck> {
  const check = createUpdateChecker({ current: serverVersion(), install: installKind({ ...where, serverRoot: SERVER_ROOT }), serverRoot: SERVER_ROOT, channel: updateChannel() });
  return () => check({ fresh: true });
}

/** Both routes' parts for this server: one shared check, and the button where the install has one. */
export function updateRouteDeps(where: {
  desktopManaged: boolean;
  managed: boolean;
  dataDir: string;
  activeTurns(): number;
  actor(auth: RequestAuth, req: IncomingMessage): AdminActor;
  clis?: CliUpdates;
}): UpdateCheckRouteDeps {
  const install = installKind({ ...where, serverRoot: SERVER_ROOT });
  const channel = updateChannel();
  const check = createUpdateChecker({ current: serverVersion(), install, serverRoot: SERVER_ROOT, channel });
  const dir = process.env[SERVER_UPDATE_DIR_ENV]?.trim() || (install === "docker" ? SERVER_UPDATE_DIR : undefined);
  const server = createServerUpdater({ dir, dataDir: where.dataDir, install, serverRoot: SERVER_ROOT, version: serverVersion(), check, activeTurns: where.activeTurns, followsStable: channel === "stable" });
  const clis = where.managed ? undefined : where.clis;
  return { check, server, actor: where.actor, desktopManaged: where.desktopManaged, ...(clis ? { clis } : {}) };
}
