import { z } from "zod";

import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import type { BackgroundTaskStatus, RestartRecoveryStore } from "../restart-recovery.ts";
import type { Store } from "../store.ts";
import { PASS, type RouteHandler } from "./table.ts";

const THREAD_SETTINGS_PATH = /^\/api\/threads\/([\w-]+)\/restart-recovery$/;
const DISMISS_TASK_PATH = /^\/api\/restart-recovery\/tasks\/([^/]+)\/dismiss$/;
const VALID_STATUSES = new Set<BackgroundTaskStatus>([
  "running",
  "interrupted",
  "recovered",
  "completed",
  "failed",
  "expired",
  "dismissed",
]);

const patchBodySchema = z.object({ autoRecover: z.boolean() }).strict();

export interface RestartRecoveryRouteDeps {
  hostedWorkspace: boolean;
  store: Pick<Store, "botByThread">;
  recoveryStore: Pick<RestartRecoveryStore, "listTasks" | "getTask" | "setThreadAutoRecover" | "getThreadAutoRecover" | "dismissTask">;
  cloudThreadRefusal(auth: RequestAuth, threadId: string): string | null;
}

export function createRestartRecoveryRoutes(deps: RestartRecoveryRouteDeps): RouteHandler {
  const denied = (auth: RequestAuth): boolean => deps.hostedWorkspace || !ownerOrAdmin(auth);

  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (method === "GET" && path === "/api/restart-recovery/tasks") {
      if (denied(auth)) return json(res, 403, { error: "Only workspace owners or admins can view restart recovery tasks." });
      const threadId = url.searchParams.get("threadId")?.trim() || undefined;
      if (threadId) {
        const refused = deps.cloudThreadRefusal(auth, threadId);
        if (refused) return json(res, 403, { error: refused });
      }
      const statusParam = url.searchParams.get("status")?.trim() as BackgroundTaskStatus | undefined;
      if (statusParam && !VALID_STATUSES.has(statusParam)) {
        return json(res, 400, { error: "invalid status filter" });
      }
      const tasks = deps.recoveryStore.listTasks({ ...(threadId ? { threadId } : {}), ...(statusParam ? { status: statusParam } : {}) });
      return json(res, 200, {
        tasks,
        ...(threadId ? { autoRecover: deps.recoveryStore.getThreadAutoRecover(threadId) } : {}),
      });
    }

    const threadMatch = path.match(THREAD_SETTINGS_PATH);
    if (threadMatch && method === "PATCH") {
      if (denied(auth)) return json(res, 403, { error: "Only workspace owners or admins can update restart recovery settings." });
      const threadId = threadMatch[1]!;
      const refused = deps.cloudThreadRefusal(auth, threadId);
      if (refused) return json(res, 403, { error: refused });
      if (!deps.store.botByThread(threadId)) return json(res, 404, { error: "no such thread" });
      const body = await readBody(req, 4_096).catch(() => null);
      const parsed = patchBodySchema.safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "Send { autoRecover: boolean }." });
      deps.recoveryStore.setThreadAutoRecover(threadId, parsed.data.autoRecover);
      return json(res, 200, { threadId, autoRecover: parsed.data.autoRecover });
    }

    const dismissMatch = path.match(DISMISS_TASK_PATH);
    if (dismissMatch && method === "POST") {
      if (denied(auth)) return json(res, 403, { error: "Only workspace owners or admins can dismiss restart recovery tasks." });
      let taskId: string;
      try {
        taskId = decodeURIComponent(dismissMatch[1]!);
      } catch {
        return json(res, 400, { error: "invalid task id encoding" });
      }
      const task = deps.recoveryStore.getTask(taskId);
      if (!task) return json(res, 404, { error: "no such restart recovery task" });
      const refused = deps.cloudThreadRefusal(auth, task.parentThreadId);
      if (refused) return json(res, 403, { error: refused });
      const dismissed = deps.recoveryStore.dismissTask(taskId);
      return json(res, 200, { ok: true, dismissed, taskId });
    }

    return PASS;
  };
}
