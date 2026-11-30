import type { DataEngine } from "../data/types.ts";
import type { DirectSendInput, DirectSendReceipt } from "../direct-send.ts";
import type { RoutineManager } from "../routines.ts";
import type { Store } from "../store.ts";
import type { MiniAppActionHandlers } from "./actions.ts";
import { MINI_APPS_OWNER } from "./registry.ts";
import { appFailure } from "./validation.ts";

export interface MiniAppActionHandlersDeps {
  data: Pick<DataEngine, "forDataset">;
  store: Pick<Store, "bot" | "taskByThread">;
  routines(): Pick<RoutineManager, "listRoutines" | "runNow"> | null;
  acceptDirectSend(input: DirectSendInput): Promise<DirectSendReceipt>;
}

function formatBotActionText(appId: string, appTitle: string, prompt: string, context?: Record<string, unknown>): string {
  const header = `[Mini App Action: ${appTitle} (${appId})]`;
  if (!context || Object.keys(context).length === 0) return `${header}\n\n${prompt}`;
  const contextLines = Object.entries(context).map(([key, value]) => `- ${key}: ${value === null ? "null" : String(value)}`);
  return `${header}\n\n${prompt}\n\nContext:\n${contextLines.join("\n")}`;
}

export function createMiniAppActionHandlers(deps: MiniAppActionHandlersDeps): MiniAppActionHandlers {
  const mutate = async (
    datasetId: string,
    mutation: Parameters<NonNullable<Awaited<ReturnType<DataEngine["forDataset"]>>["mutateBoundRows"]>>[0],
  ) => {
    const database = await deps.data.forDataset(datasetId, MINI_APPS_OWNER);
    if (!database.mutateBoundRows) {
      throw appFailure(503, "Bound dataset writes are unavailable.", "action_unavailable");
    }
    const { affectedRows, revision } = await database.mutateBoundRows(mutation);
    return { datasetId, table: mutation.table, affectedRows, dataRevision: revision, revision };
  };

  return {
    appendRecord: ({ datasetId, schema, table, row }) =>
      mutate(datasetId, { kind: "insert", schema, table, row }),

    updateRecord: ({ datasetId, schema, table, where, set, maxAffected }) =>
      mutate(datasetId, { kind: "update", schema, table, where, set, maxAffected }),

    deleteRecord: ({ datasetId, schema, table, where, maxAffected }) =>
      mutate(datasetId, { kind: "delete", schema, table, where, maxAffected }),

    async sendBotMessage({ appId, appTitle, responsibleBotId, threadId, prompt, context }) {
      const bot = deps.store.bot(responsibleBotId);
      if (!bot) throw appFailure(404, "The responsible Bot no longer exists.", "missing_responsible_bot");
      const targetThreadId = threadId ?? bot.threadId;
      if (!deps.store.taskByThread(bot.id, targetThreadId)) {
        throw appFailure(403, "Target thread does not belong to the assigned responsible Bot.", "thread_not_owned");
      }
      const receipt = await deps.acceptDirectSend({
        botId: bot.id,
        threadId: targetThreadId,
        text: formatBotActionText(appId, appTitle, prompt, context),
        trigger: { kind: "owner" },
        personPresent: true,
        admin: true,
      });
      if ("queued" in receipt) {
        return { botId: bot.id, threadId: receipt.threadId, queued: true, queueId: receipt.queueId };
      }
      return {
        botId: bot.id,
        threadId: receipt.threadId,
        queued: false,
        started: !receipt.steered,
        ...(receipt.steered ? { steered: true } : {}),
        messageId: receipt.message.id,
      };
    },

    async runRoutine({ responsibleBotId, routineId }) {
      if (!responsibleBotId) {
        throw appFailure(403, "This Mini App has no assigned responsible Bot for running Automations.", "missing_responsible_bot");
      }
      const manager = deps.routines();
      if (!manager) throw appFailure(503, "Automations are unavailable.", "action_unavailable");
      const routine = manager.listRoutines().find((candidate) => candidate.id === routineId);
      if (!routine) throw appFailure(404, "Automation not found.", "routine_not_found");
      if (routine.botId !== responsibleBotId) {
        throw appFailure(403, "Automation does not belong to this Mini App's responsible Bot.", "routine_bot_mismatch");
      }
      if (!routine.enabled || routine.target !== "bot" || routine.runOn !== "maus") {
        throw appFailure(409, "Choose an enabled local Bot Automation.", "routine_not_runnable");
      }
      const run = manager.runNow(routine.id);
      if (!run) throw appFailure(409, "Automation could not be started.", "routine_start_refused");
      return { routineId: routine.id, started: true, runId: run.id };
    },
  };
}
