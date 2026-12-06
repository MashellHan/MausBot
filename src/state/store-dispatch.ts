import type { Dispatch } from "react";
import { approvalModeFor } from "../../shared/approval-mode";
import { DATA_ROUTES, type DataSheet, type DataTable } from "../../shared/data-surface";
import { reviewedSkillSha256, skillRequestBehavior } from "../../shared/skill-request";
import type { ServerFrame } from "../../shared/wire";
import { duplicateBotProfile, restrictedCopyRequest } from "@/lib/bot-duplicate";
import { isBotLimitRefusal, showCreatedPaused, stoppedAtBotLimit } from "@/lib/bot-limit";
import { answerResponse, dismissResponse } from "@/lib/card-answer";
import { askResetBridge } from "@/lib/desktop";
import { t } from "@/lib/i18n";
import { getPwaAuth, isRemotePwaMode, remoteFetch } from "@/lib/pwa-config";
import { randomUuid } from "@/lib/random-uuid";
import { sendStop } from "@/lib/stop-turn";
import { api, retryRequest } from "./api";
import type { AppStore } from "./app-store";
import type { BotPatchQueue } from "./bot-patch-queue";
import { desktopApprovalBridge, persistTaskApproval, requestConfirmedBotDeletion } from "./bot-persistence";
import { readOneBot } from "./bot-read";
import { isNoAiRefusal } from "./chat-error";
import { runForkEffect } from "./fork-panel";
import { MESSAGE_PAGE_SIZE } from "./message-history";
import { createNewChat } from "./new-chat";
import { createNewTaskOnce } from "./new-task-once";
import { createOlderMessagesLoader } from "./older-message-pages";
import { sendArrived, sendReconciled } from "./optimistic-send";
import { enqueuePwaBotSend, enqueuePwaGroupSend } from "./pwa-outbox";
import { roomAnswers } from "./room-frames";
import { savedStateAction, type SavedOwner, type SavedSnapshot } from "./saved-state";
import { cardMessages, currentTaskBot, openOnboardingCard, pinBotThreadAction } from "./store-reducer";
import { focusSwitchedWait } from "./thread-navigation";
import type { Action, AppState, Bot, BotAnnouncement, Group, Message, OptionCardData, TaskUpdatePatch } from "./store";

/** Messages per snapshot thread and per scrollback page: the server's own page maximum. */
export const SWITCH_MESSAGE_COUNT = 80;

export function dataTablesFromResponse(body: unknown): DataTable[] {
  const tables = body && typeof body === "object" && "tables" in body ? (body as { tables: unknown }).tables : undefined;
  return Array.isArray(tables) ? (tables as DataTable[]).filter((table) => table && typeof table.name === "string") : [];
}

export function dataSheetFromResponse(body: unknown, botId: string): DataSheet {
  const candidate = body && typeof body === "object" && "sheet" in body ? (body as { sheet: unknown }).sheet : body;
  if (candidate && typeof candidate === "object" && Array.isArray((candidate as DataSheet).cards)) {
    const sheet = candidate as DataSheet;
    return { ...sheet, botId: sheet.botId || botId, sources: Array.isArray(sheet.sources) ? sheet.sources : [] };
  }
  return { version: 1, botId, cards: [], sources: [], updatedAt: new Date(0).toISOString() };
}

export interface PendingTaskWrite {
  botId: string;
  updatesDefault: boolean;
  promise: Promise<BotAnnouncement>;
  execution: Promise<unknown>;
  patch: TaskUpdatePatch;
}

export interface StoreDispatchDeps {
  store: Pick<AppStore<AppState, Action, ServerFrame>, "getState" | "flushFrames">;
  rawDispatch: (action: Action) => void;
  stateRef: { current: AppState };
  selectionRevision: { current: number };
  showThreadsRef: { current: boolean };
  taskWrites: Map<string, PendingTaskWrite>;
  withTaskWrites: (bot: BotAnnouncement) => BotAnnouncement;
  botPatchQueue: Pick<BotPatchQueue, "enqueue" | "flush" | "cancel" | "overlayFor">;
}

export function createStoreDispatch({
  store,
  rawDispatch,
  stateRef,
  selectionRevision,
  showThreadsRef,
  taskWrites,
  withTaskWrites,
  botPatchQueue,
}: StoreDispatchDeps): Dispatch<Action> {
  const navigation = new Map<string, number>();
  const roomAnswer = roomAnswers(() => stateRef.current, rawDispatch);
  const newTaskOnce = createNewTaskOnce(), runNewChat = createNewChat({
    state: () => store.getState(),
    rawDispatch,
    dispatch: (action) => wrapped(action),
    showError: (error) => showError(error),
    settled: (botId, threadId) => waitForExecutionSettings(stateRef.current.bots.filter((bot) => bot.id === botId), threadId),
    navigated: (botId) => navigation.set(botId, (navigation.get(botId) ?? 0) + 1),
    create: (botId, projectId) => botPatchQueue.flush(botId).then(() => api<{ bot: Bot }>(`/api/bots/${botId}/tasks`, { method: "POST", body: JSON.stringify({ projectId }) })),
  });
  let creatingBot = false;
  const showError = (e: unknown) => {
    if (isBotLimitRefusal(e)) return;
    if (isNoAiRefusal(e)) wrapped({ type: "notice", notice: { kind: "note", botName: null, text: e.message } });
    else rawDispatch({ type: "error", message: e instanceof Error ? e.message : String(e) });
  };
  const loadOlderMessages = createOlderMessagesLoader(
    () => stateRef.current,
    rawDispatch,
    () => selectionRevision.current,
    (threadId, before) => api<{ messages: Message[]; hasMore?: boolean }>(
      `/api/threads/${threadId}/messages?limit=${MESSAGE_PAGE_SIZE}&before=${encodeURIComponent(before)}`,
    ),
    showError,
  );
  const showSavedState = (owner: SavedOwner) => (error: unknown) => {
    showError(error);
    void api<SavedSnapshot>("/api/bots?messages=0").then((snapshot) => {
      const saved = savedStateAction(owner, snapshot);
      if (saved?.type === "botPatched") rawDispatch({ ...saved, bot: withTaskWrites({ ...saved.bot, ...botPatchQueue.overlayFor(saved.bot.id) }) });
      else if (saved) rawDispatch(saved);
    }).catch(() => {});
  };
  const cardTarget = (action: { botId: string; messageId: string; threadId?: string; groupId?: string }) => {
    const host = action.groupId
      ? stateRef.current.groups.find((g) => g.id === action.groupId)
      : stateRef.current.bots.find((b) => b.id === action.botId);
    return { host, card: cardMessages(stateRef.current, action.botId, action.groupId, action.threadId)?.find((m) => m.id === action.messageId)?.card, inRoom: !!action.groupId };
  };
  const persistCard = (botId: string, messageId: string, patch: Partial<OptionCardData>, threadId?: string) => {
    remoteFetch(`/api/bots/${botId}/cards/${messageId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...patch, threadId }),
    }).catch(() => {});
  };

  const waitForExecutionSettings = async (expectedBots: Bot[], threadId?: string) => {
    // Capture this send's task save before waiting on slower profile saves.
    const taskWrite = threadId ? taskWrites.get(threadId)?.execution : undefined;
    const defaultWrites = [...taskWrites.values()].filter((write) => write.updatesDefault && expectedBots.some((bot) => bot.id === write.botId));
    await Promise.all([taskWrite, ...defaultWrites.map((write) => write.execution), ...expectedBots.map(async (expected) => {
      const persisted = await botPatchQueue.flush(expected.id);
      if (!persisted) return;
      const expectedSelection = expected.modelSelection;
      if (
        approvalModeFor(persisted) !== approvalModeFor(expected) ||
        (persisted.memoryEnabled !== false) !== (expected.memoryEnabled !== false) ||
        persisted.modelSelection.instanceId !== expectedSelection.instanceId ||
        persisted.modelSelection.model !== expectedSelection.model ||
        persisted.modelSelection.effort !== expectedSelection.effort ||
        persisted.modelSelection.variant !== expectedSelection.variant
      ) {
        throw new Error(t("approvalMode.settingsNotSaved"));
      }
    })]);
    if (threadId) await taskWrites.get(threadId)?.execution;
  };

  const persistTaskPatch = (botId: string, threadId: string, patch: TaskUpdatePatch) => {
    const previous = taskWrites.get(threadId);
    const defaults = patch.updateBotDefault || patch.approvalMode !== undefined
      ? [...taskWrites.values()].filter((write) => write.botId === botId) : [];
    const promise = Promise.all([previous?.promise, ...defaults.map((write) => write.promise)].map((save) => save?.catch(() => {})))
      .then(async () => {
        const askBridge = patch.resetApprovalToAsk ? askResetBridge() : undefined;
        if (askBridge) {
          return askBridge.setMode(botId, "ask", {
            threadId, modelSelection: patch.modelSelection, updateBotDefault: Boolean(patch.updateBotDefault),
          });
        }
        return persistTaskApproval(botId, threadId, patch, desktopApprovalBridge());
      });
    const execution = Promise.all([previous?.execution, promise]);
    void execution.catch(() => {});
    const pending = { botId, updatesDefault: Boolean(patch.updateBotDefault || previous?.updatesDefault), patch: { ...previous?.patch, ...patch }, promise, execution };
    taskWrites.set(threadId, pending);
    void pending.promise.then((bot) => {
      if (taskWrites.get(threadId) !== pending) return;
      taskWrites.delete(threadId);
      if (bot) rawDispatch({ type: "botPatched", bot: withTaskWrites(bot) });
    }).catch((error) => {
      showError(error);
      // Keep blocking sends while reconciliation fails (it is asked again) or a newer write owns this lane.
      if (taskWrites.get(threadId) === pending) {
        pending.patch = {};
        retryRequest(() => taskWrites.get(threadId) === pending, () => readOneBot(botId, MESSAGE_PAGE_SIZE).then((read) => {
          const bot = taskWrites.get(threadId) === pending ? read : null;
          if (bot) {
            rawDispatch({ type: "botPatched", bot: withTaskWrites(bot) });
            taskWrites.delete(threadId);
          }
        }));
      }
    });
  };

  /** Capture before the optimistic reducer runs, so approval/model writes cannot race a resuming response. */
  const executionBotsForThread = (threadId: string): Bot[] => {
    const snapshot = stateRef.current;
    const botIds = new Set<string>();
    for (const bot of snapshot.bots) {
      if (bot.threadId === threadId || bot.tasks?.some((task) => task.threadId === threadId)) {
        botIds.add(bot.id);
      }
    }
    for (const group of snapshot.groups) {
      if (group.threadId === threadId || group.tasks?.some((task) => task.threadId === threadId)) {
        for (const memberId of group.memberIds) botIds.add(memberId);
      }
    }
    return snapshot.bots.filter((bot) => botIds.has(bot.id));
  };

  const wrapped: Dispatch<Action> = (action) => {
    store.flushFrames();
    if (["select", "newTask", "switchTask", "newGroupTask", "switchGroupTask", "showChat", "showRoutines", "showTeamMap", "showFiles", "showWebPanel", "showPublishedApps", "showTeamFiles", "showAnnouncements", "showMiniApps"].includes(action.type)) selectionRevision.current++;
    // Pin before any await or optimistic state change.
    action = pinBotThreadAction(action, stateRef.current.bots);
    if (runNewChat(action)) return;
    if (action.type === "taskSwitched") action = { ...action, bot: withTaskWrites(action.bot) as Bot };
    if (action.type === "botPatched") action = { ...action, bot: withTaskWrites(action.bot) };
    if (action.type === "openForkPanel" && !action.loadId) action = { ...action, loadId: randomUuid() };
    if ((action.type === "send" || action.type === "sendGroup" || action.type === "editMessage") && !action.sendId) action = { ...action, sendId: randomUuid() };
    const botBeforeUpdate =
      action.type === "updateBot" || action.type === "setModel"
        ? stateRef.current.bots.find((candidate) => candidate.id === action.botId)
        : undefined;
    const botBeforeSend = action.type === "send" ? stateRef.current.bots.find((candidate) => candidate.id === action.botId) : undefined;
    const leafBeforeEdit = action.type === "editMessage" ? stateRef.current.bots.find((candidate) => candidate.id === action.botId)?.activeLeafId ?? null : null;
    const executionBotsBeforeAction = (() => {
      if (action.type === "editMessage" || action.type === "answerCard") {
        const bot = stateRef.current.bots.find((candidate) => candidate.id === action.botId);
        return bot ? [bot] : [];
      }
      if (action.type === "decideRequest") {
        const bots = executionBotsForThread(action.threadId);
        if (!action.alwaysAllow || bots.some((bot) => bot.id === action.alwaysAllow?.botId)) {
          return bots;
        }
        const grantBot = stateRef.current.bots.find((bot) => bot.id === action.alwaysAllow?.botId);
        return grantBot ? [...bots, grantBot] : bots;
      }
      if (action.type === "sendGroup") {
        const memberIds = stateRef.current.groups.find((group) => group.id === action.groupId)?.memberIds ?? [];
        return stateRef.current.bots.filter((candidate) => memberIds.includes(candidate.id));
      }
      if (action.type === "runRoutine") {
        const routine = stateRef.current.routines.find((candidate) => candidate.id === action.routineId);
        if (!routine) return [];
        const ids = new Set([routine.botId]);
        if (routine.target === "room-goal" && routine.groupId) {
          const group = stateRef.current.groups.find((candidate) => candidate.id === routine.groupId);
          for (const memberId of group?.memberIds ?? []) ids.add(memberId);
        }
        return stateRef.current.bots.filter((candidate) => ids.has(candidate.id));
      }
      return [];
    })();
    const quizBeforeSend = (() => {
      if (action.type !== "send") return undefined;
      return botBeforeSend ? openOnboardingCard(botBeforeSend) : undefined;
    })();
    if (
      action.type !== "cancelQueued" &&
      action.type !== "cancelGroupQueued" &&
      action.type !== "deleteBot"
    ) rawDispatch(action);
    switch (action.type) {
      case "loadOlderMessages": {
        loadOlderMessages(action);
        break;
      }
      case "notice":
        if (action.notice) setTimeout(() => rawDispatch({ type: "notice", notice: null }), action.notice.kind === "note" ? 20_000 : 6000);
        break;
      case "createRoutine":
        api("/api/routines", { method: "POST", body: JSON.stringify(action.input) }).catch(showError);
        break;
      case "updateRoutine":
        api(`/api/routines/${action.routineId}`, { method: "PATCH", body: JSON.stringify(action.patch) })
          .then(({ routine }) => rawDispatch({ type: "routinePatched", routine }), showError);
        break;
      case "deleteRoutine":
        api(`/api/routines/${action.routineId}`, { method: "DELETE" }).catch(showError);
        break;
      case "runRoutine":
        void waitForExecutionSettings(executionBotsBeforeAction)
          .then(() => api(`/api/routines/${action.routineId}/run`, { method: "POST" }))
          .then(({ run }) => action.onStarted?.(run))
          .catch((error) => {
            if (action.onError) action.onError(error);
            else showError(error);
          })
          .finally(() => action.onSettled?.());
        break;
      case "cancelRoutineRun":
        api(`/api/routine-runs/${action.runId}/cancel`, { method: "POST" }).catch(showError);
        break;
      case "loadDataSheet":
        api(DATA_ROUTES.sheet(action.botId))
          .then((body) => rawDispatch({ type: "dataSheet", sheet: dataSheetFromResponse(body, action.botId), tables: dataTablesFromResponse(body) }))
          .catch((error) => (action.onError ?? showError)(error instanceof Error ? error.message : String(error)));
        break;
      case "markRoutineRunSeen":
        api(`/api/routine-runs/${action.runId}/seen`, { method: "POST" }).catch(showError);
        break;
      case "markAllRoutineRunsSeen":
        api("/api/routine-runs/seen-all", { method: "POST" }).catch(showError);
        break;
      case "cancelQueued":
        void api(`/api/bots/${action.botId}/queue/${action.queueId}`, { method: "DELETE", body: JSON.stringify({ threadId: action.threadId }) })
          .then(() => {
            rawDispatch(action);
            action.onCancelled?.();
          })
          .catch(showError);
        break;
      case "steerQueued":
        void api(`/api/bots/${action.botId}/queue/${action.queueId}/steer`, { method: "POST", body: JSON.stringify({ threadId: action.threadId }) })
          .then((body) => {
            if (body?.steered === true && Array.isArray(body.messages) && typeof body.threadId === "string") {
              for (const message of body.messages) {
                rawDispatch({ type: "messageAdded", threadId: body.threadId, message });
              }
              for (const queueId of body.queueIds ?? []) {
                rawDispatch({ type: "consumePendingQueued", threadId: body.threadId, queueId });
              }
            } else if (body?.queued === true && body.blockedBy === "images") {
              wrapped({ type: "notice", notice: { kind: "steer-images", botName: null } });
            }
            action.onSettled?.();
          })
          .catch((error) => {
            showError(error);
            action.onError?.();
          });
        break;
      case "cancelGroupQueued":
        void api(`/api/groups/${action.groupId}/queue/${action.queueId}`, { method: "DELETE" })
          .then(() => {
            rawDispatch(action);
            action.onCancelled?.();
          })
          .catch(showError);
        break;
      case "steerGroupQueued":
        void api(`/api/groups/${action.groupId}/queue/${action.queueId}/steer`, {
          method: "POST",
          body: JSON.stringify({ threadId: action.threadId }),
        })
          .then((body) => {
            if (body?.steered === true && Array.isArray(body.messages) && typeof body.threadId === "string") {
              for (const message of body.messages) {
                rawDispatch({ type: "messageAdded", threadId: body.threadId, message });
              }
              for (const queueId of body.queueIds ?? []) {
                rawDispatch({ type: "consumePendingQueued", threadId: body.threadId, queueId });
              }
            } else if (body?.queued === true) {
              wrapped({ type: "notice", notice: body.blockedBy === "images" ? { kind: "steer-images", botName: null } : { kind: "note", botName: null, text: t("composer.queued.roomSteerHeld") } });
            }
            action.onSettled?.();
          })
          .catch((error) => {
            showError(error);
            action.onError?.();
          });
        break;
      case "send": {
        if (quizBeforeSend) persistCard(action.botId, quizBeforeSend.id, { dismissed: true });
        const threadId =
          action.threadId ?? stateRef.current.bots.find((bot) => bot.id === action.botId)?.threadId;
        const sendId = action.sendId ?? randomUuid();
        if (threadId && isRemotePwaMode() && getPwaAuth() && enqueuePwaBotSend({ sendId, threadId, targetId: action.botId, text: action.text, ...(action.outboxAttachments?.length ? { rawText: action.text, attachments: action.outboxAttachments } : {}), replyToId: action.replyToId, dataContext: action.dataContext, pointed: action.pointed, openPage: action.openPage, mode: action.mode, followUp: action.followUp, mentions: action.mentions }, () => waitForExecutionSettings(botBeforeSend ? [botBeforeSend] : [], threadId))) break;
        const arrived = () => {
          const panel = stateRef.current.forkPanel;
          return sendArrived(panel?.kind === "bot" && panel.ownerId === action.botId && panel.threadId === threadId
            ? panel.messages : stateRef.current.bots.find((bot) => bot.id === action.botId && bot.threadId === threadId)?.messages, sendId);
        };
        void waitForExecutionSettings(botBeforeSend ? [botBeforeSend] : [], threadId)
          .then(() => sendReconciled(() => api(`/api/bots/${action.botId}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: action.text, replyToId: action.replyToId, threadId, sendId, ...(action.dataContext ? { dataContext: action.dataContext } : {}), ...(action.pointed?.length ? { pointed: action.pointed } : {}), ...(action.openPage ? { openPage: action.openPage } : {}), ...(action.mode === "goal" ? { mode: "goal" } : {}), ...(action.followUp ? { followUp: action.followUp } : {}), ...(action.mentions?.length ? { mentions: action.mentions } : {}) }),
          }), arrived))
          .then((sent) => {
            if (!("body" in sent)) return;
            const body = sent.body;
            if (body?.message && typeof body.threadId === "string") {
              rawDispatch({ type: "messageAdded", threadId: body.threadId, message: body.message });
              rawDispatch({ type: "forkPanelMessage", threadId: body.threadId, message: body.message });
            }
            if (body?.queued && typeof body.threadId === "string" && typeof body.queueId === "string") {
              const alreadyInTranscript = Boolean(body.message && body.message.queueId === body.queueId);
              rawDispatch({ type: "optimisticMessageRemoved", threadId: body.threadId, sendId });
              if (!alreadyInTranscript) {
                rawDispatch({
                  type: "pendingQueued",
                  threadId: body.threadId,
                  queueId: body.queueId,
                  text: action.text,
                  reason: body.reason === "capacity" || body.reason === "group-turn" ? body.reason : undefined,
                });
              }
            }
          })
          .catch((error) => {
            if (threadId) {
              rawDispatch({ type: "optimisticMessageRemoved", threadId, sendId });
            }
            showError(error);
            action.onError?.();
          });
        break;
      }
      case "editMessage": {
        const threadId =
          action.threadId ?? stateRef.current.bots.find((bot) => bot.id === action.botId)?.threadId;
        const sendId = action.sendId ?? randomUuid();
        void waitForExecutionSettings(executionBotsBeforeAction, threadId)
          .then(() => api(`/api/bots/${action.botId}/messages/${action.messageId}/edit`, {
            method: "POST",
            body: JSON.stringify({ text: action.text.trim(), threadId, sendId }),
          }))
          .then((body) => {
            if (body?.message && threadId) {
              rawDispatch({ type: "messageAdded", threadId, message: body.message });
            }
          })
          .catch((error) => {
            if (threadId) {
              rawDispatch({ type: "optimisticMessageRemoved", threadId, sendId, restoreLeafId: leafBeforeEdit });
            }
            showError(error);
          });
        break;
      }
      case "switchBranch":
        api(`/api/bots/${action.botId}/active-branch`, {
          method: "POST",
          body: JSON.stringify({ messageId: action.messageId, threadId: action.threadId }),
        }).catch(showError);
        break;
      case "decideRequest": {
        const respond = () =>
          api(`/api/threads/${action.threadId}/respond`, {
            method: "POST",
            body: JSON.stringify({
              requestId: action.requestId,
              behavior: action.behavior,
              message: action.message,
              reviewedSha256: action.reviewedSha256,
              always: action.always,
              rememberCommand: action.rememberCommand,
            }),
          });
        void waitForExecutionSettings(executionBotsBeforeAction, action.threadId)
          .then(async () => {
            if (action.alwaysAllow) {
              const bot = stateRef.current.bots.find((candidate) => candidate.id === action.alwaysAllow?.botId);
              const owner = bot?.tasks?.some((task) => task.threadId === action.threadId);
              const next = [...new Set([...(bot ? currentTaskBot(bot, action.threadId).alwaysAllow ?? [] : []), action.alwaysAllow.key])];
              // Save the grant BEFORE releasing the bot: it may ask again within milliseconds. A grant that was not
              // saved leaves the request waiting (the catch below), never allowed as if it had been remembered.
              await api(owner ? `/api/bots/${action.alwaysAllow.botId}/always-allow` : `/api/bots/${action.alwaysAllow.botId}`, {
                method: owner ? "POST" : "PATCH",
                body: JSON.stringify(owner ? { threadId: action.threadId, allowKey: action.alwaysAllow.key } : { alwaysAllow: next }),
              });
            }
            const response = await respond();
            if (response?.settlementPending && typeof response.message === "string") {
              showError(new Error(response.message));
            }
          })
          .catch((error) => {
            // A failed settings flush or grant save stops the response so work never resumes under a stale approval level.
            showError(error);
            action.onError?.(error instanceof Error ? error.message : String(error));
          });
        break;
      }
      case "answerCard": {
        const { host, card, inRoom } = cardTarget(action);
        void waitForExecutionSettings(executionBotsBeforeAction, action.threadId)
          .then(() => {
            if (card?.requestId && host) {
              const response = card.skillRequest
                ? { behavior: skillRequestBehavior(action.answer) }
                : answerResponse(card, action.answer);
              return api(`/api/threads/${action.threadId ?? host.threadId}/respond`, {
                method: "POST",
                body: JSON.stringify({
                  requestId: card.requestId,
                  ...response,
                  reviewedSha256: response.behavior === "allow" && card.skillRequest
                    ? reviewedSkillSha256(card.skillRequest)
                    : undefined,
                }),
              });
            }
            if (inRoom) return;
            persistCard(action.botId, action.messageId, { answered: action.answer, dismissed: true }, action.threadId);
            return api(`/api/bots/${action.botId}/messages`, {
              method: "POST",
              body: JSON.stringify({ text: action.answer, threadId: action.threadId }),
            });
          })
          .catch((error) => {
            if (card?.requestId && host) {
              rawDispatch({ type: "answerCardFailed", botId: action.botId, messageId: action.messageId, answer: action.answer, threadId: action.threadId, groupId: action.groupId });
            }
            showError(error);
          });
        break;
      }
      case "dismissCard": {
        const { host, card, inRoom } = cardTarget(action);
        if (card?.requestId && host) {
          api(`/api/threads/${action.threadId ?? host.threadId}/respond`, {
            method: "POST",
            body: JSON.stringify({ requestId: card.requestId, ...dismissResponse(card) }),
          }).catch(() => {});
        } else if (!inRoom) {
          persistCard(action.botId, action.messageId, { dismissed: true }, action.threadId);
        }
        break;
      }
      case "newBot": {
        if (stoppedAtBotLimit(stateRef.current)) break;
        // A double click lands before React paints the pending state.
        if (creatingBot || stateRef.current.botCreationPending) break;
        creatingBot = true;
        rawDispatch({ type: "botCreationPending", on: true });
        void import("@/lib/new-bot")
          .then(({ makeNewBot }) => makeNewBot(action, stateRef.current.bots, wrapped, showThreadsRef.current))
          .catch(showError)
          .finally(() => {
            creatingBot = false;
            rawDispatch({ type: "botCreationPending", on: false });
          });
        break;
      }
      case "duplicateBot": {
        if (stoppedAtBotLimit(stateRef.current)) break;
        const source = stateRef.current.bots.find((b) => b.id === action.botId);
        if (!source) break;
        const duplicateProfile = duplicateBotProfile(source);
        // A copy of a restricted bot is restricted from its first moment.
        api("/api/bots", {
          method: "POST",
          body: JSON.stringify(restrictedCopyRequest(source)),
        })
          .then(({ bot, paused }) =>
            api(`/api/bots/${bot.id}`, {
              method: "PATCH",
              body: JSON.stringify(duplicateProfile),
            }).then(({ bot: patched }) => {
              rawDispatch({ type: "botAdded", bot: { ...bot, ...patched, messages: bot.messages } });
              if (paused) showCreatedPaused(bot.id);
            }),
          )
          .catch(showError);
        break;
      }
      case "deleteBot":
        rawDispatch({ type: "botDeletionPending", botId: action.botId, on: true });
        void requestConfirmedBotDeletion(
          action.botId,
          async (botId) => {
            // Flush first so an older debounced PATCH cannot land after a successful DELETE.
            await botPatchQueue.flush(botId);
            return api<{ notice?: string } | undefined>(`/api/bots/${botId}`, { method: "DELETE" });
          },
          (botId, answer) => {
            botPatchQueue.cancel(botId);
            rawDispatch({ type: "deleteBot", botId });
            if (answer?.notice) wrapped({ type: "notice", notice: { kind: "note", botName: null, text: answer.notice } });
          },
        )
          .catch(showError)
          .finally(() => rawDispatch({ type: "botDeletionPending", botId: action.botId, on: false }));
        break;
      case "markUnread":
        api(`/api/bots/${action.botId}`, { method: "PATCH", body: JSON.stringify({ unread: true }) }).catch(
          () => {},
        );
        break;
      case "openDataResult":
      case "select": {
        const id = action.type === "select" ? action.id : action.botId;
        const bot = stateRef.current.bots.find((b) => b.id === id);
        const group = stateRef.current.groups.find((g) => g.id === id);
        if (bot?.unread) {
          api(`/api/bots/${id}/read`, { method: "POST", body: JSON.stringify({ threadId: bot.threadId }) }).catch(() => {});
        } else if (group?.tasks?.find((task) => task.threadId === group.threadId)?.unread ?? group?.unread) {
          api(`/api/groups/${id}/read`, { method: "POST" }).catch(() => {});
        }
        break;
      }
      case "createGroup":
        api("/api/groups", {
          method: "POST",
          body: JSON.stringify({
            memberIds: action.memberIds,
            name: action.name,
            section: action.section,
            ...(window.ogb?.remoteClient?.active
              ? { setup: { bulletin: "", defaultResponder: { kind: "mentions" } } }
              : {}),
          }),
        })
          .then(({ group }) => {
            rawDispatch({ type: "groupPatched", group });
            rawDispatch({ type: "select", id: group.id });
          })
          .catch(showError);
        break;
      case "sendGroup": {
        const threadId =
          action.threadId ?? stateRef.current.groups.find((group) => group.id === action.groupId)?.threadId;
        const sendId = action.sendId ?? randomUuid();
        if (threadId && isRemotePwaMode() && getPwaAuth() && enqueuePwaGroupSend({ sendId, threadId, targetId: action.groupId, text: action.text, ...(action.outboxAttachments?.length ? { rawText: action.text, attachments: action.outboxAttachments } : {}), replyToId: action.replyToId, mode: action.mode, mentions: action.mentions, pointed: action.pointed, pointedChips: action.pointedChips }, () => waitForExecutionSettings(executionBotsBeforeAction))) break;
        const arrived = () => {
          const panel = stateRef.current.forkPanel;
          return sendArrived(panel?.kind === "group" && panel.ownerId === action.groupId && panel.threadId === threadId
            ? panel.messages : stateRef.current.groups.find((group) => group.id === action.groupId && group.threadId === threadId)?.messages, sendId);
        };
        void waitForExecutionSettings(executionBotsBeforeAction)
          .then(() => sendReconciled(() => api(`/api/groups/${action.groupId}/messages`, {
            method: "POST",
            body: JSON.stringify({
              text: action.text,
              replyToId: action.replyToId,
              threadId,
              sendId,
              mode: action.mode ?? "chat", ...(action.mentions?.length ? { mentions: action.mentions } : {}), ...(action.pointed?.length ? { pointed: action.pointed } : {}),
            }),
          }), arrived))
          .then((sent) => {
            if (!("body" in sent)) return;
            const body = sent.body;
            if (body?.message && typeof body.threadId === "string") {
              rawDispatch({ type: "messageAdded", threadId: body.threadId, message: body.message });
              rawDispatch({ type: "forkPanelMessage", threadId: body.threadId, message: body.message });
            }
            if (
              body?.queued &&
              typeof body.threadId === "string" &&
              typeof body.queueId === "string"
            ) {
              rawDispatch({
                type: "optimisticMessageRemoved",
                threadId: body.threadId,
                sendId,
              });
              rawDispatch({
                type: "pendingQueued",
                threadId: body.threadId,
                queueId: body.queueId,
                text: action.text,
                pointedChips: action.pointedChips,
                pointed: action.pointed,
                mentions: action.mentions,
                replyToId: action.replyToId,
                channelMode: action.mode,
              });
            }
          })
          .catch((error) => {
            if (threadId) {
              rawDispatch({ type: "optimisticMessageRemoved", threadId, sendId });
            }
            showError(error);
            action.onError?.();
          });
        break;
      }
      case "patchGroup":
        api(`/api/groups/${action.groupId}`, {
          method: "PATCH",
          body: JSON.stringify(action.patch),
        }).catch(showSavedState({ groupId: action.groupId }));
        break;
      case "deleteGroup":
        api(`/api/groups/${action.groupId}`, { method: "DELETE" }).catch(showError);
        break;
      case "setModel":
        if (action.threadId) {
          persistTaskPatch(action.botId, action.threadId, {
            modelSelection: action.selection,
            ...(action.updateBotDefault ? { updateBotDefault: true } : {}),
            ...(action.resetApprovalToAsk ? { resetApprovalToAsk: true } : {}),
          });
          break;
        }
        if (botBeforeUpdate) {
          botPatchQueue.enqueue(
            action.botId,
            { modelSelection: action.selection, threadId: botBeforeUpdate.switchingTo ?? botBeforeUpdate.threadId },
            botBeforeUpdate,
          );
        }
        break;
      case "updateTask":
        persistTaskPatch(action.botId, action.threadId, action.patch);
        break;
      case "refreshTaskPermissions": {
        const bot = stateRef.current.bots.find((candidate) => candidate.id === action.botId);
        const task = bot?.tasks?.find((candidate) => candidate.threadId === action.threadId);
        if (!bot || !task) {
          showError(new Error(t("task.threadGone")));
          break;
        }
        const mode = approvalModeFor(bot);
        const current = approvalModeFor(currentTaskBot(bot, action.threadId));
        const acknowledgeLocalAuto = action.acknowledgeLocalAuto === true;
        const bridge = desktopApprovalBridge();
        const viaBridge = mode === "custom" || current === "custom" || (mode === "full" && bridge !== undefined);
        const refreshed = viaBridge
          ? bridge
            ? bridge.setMode(action.botId, mode, {
              threadId: action.threadId, threadOnly: true, refreshPermissions: true, acknowledgeLocalAuto,
            })
            : Promise.reject(new Error(t("approvalMode.needsDesktopApp")))
          : api<{ bot: BotAnnouncement }>(`/api/bots/${action.botId}/tasks/${action.threadId}`, {
            method: "PATCH",
            body: JSON.stringify({ refreshPermissions: true, ...(acknowledgeLocalAuto ? { acknowledgeLocalAuto: true } : {}) }),
          }).then((result) => result.bot);
        void refreshed.then((updated) => {
          if (updated) rawDispatch({ type: "botPatched", bot: withTaskWrites(updated) });
        }).catch(showError);
        break;
      }
      case "followBotModel":
        void api<{ bot: BotAnnouncement; busy?: number }>(`/api/bots/${action.botId}/threads/follow-model`, { method: "POST", body: "{}" })
          .then(({ bot, busy }) => { rawDispatch({ type: "botPatched", bot: withTaskWrites(bot) }); action.onSettled?.({ busy: busy ?? 0 }); })
          .catch(showError);
        break;
      case "createProject":
        api(`/api/bots/${action.botId}/projects`, { method: "POST", body: JSON.stringify({ name: action.name, emoji: action.emoji }) })
          .then(({ bot, project }) => {
            wrapped({ type: "botPatched", bot });
            action.onCreated?.(project);
          }).catch((error) => { showError(error); action.onError?.(error instanceof Error ? error.message : String(error)); });
        break;
      case "updateProject":
        api(`/api/bots/${action.botId}/projects/${action.projectId}`, { method: "PATCH", body: JSON.stringify(action.patch) })
          .then(({ bot }) => { wrapped({ type: "botPatched", bot }); action.onSaved?.(); })
          .catch((error) => { showError(error); action.onError?.(error instanceof Error ? error.message : String(error)); });
        break;
      case "deleteProject":
        api(`/api/bots/${action.botId}/projects/${action.projectId}`, { method: "DELETE" })
          .then(({ bot }) => { wrapped({ type: "botPatched", bot }); action.onDeleted?.(); })
          .catch((error) => { showError(error); action.onError?.(error instanceof Error ? error.message : String(error)); });
        break;
      case "reorderProjects":
        api(`/api/bots/${action.botId}/projects/order`, { method: "PATCH", body: JSON.stringify({ projectIds: action.projectIds }) })
          .then(({ bot }) => { wrapped({ type: "botPatched", bot }); action.onSaved?.(); })
          .catch((error) => { showError(error); action.onError?.(error instanceof Error ? error.message : String(error)); });
        break;
      case "interrupt":
        sendStop(api, action, showError);
        break;
      case "newTask":
      case "switchTask": {
        const settle: ((failure: string | null) => void) | null = action.type === "newTask" ? newTaskOnce(action, () => wrapped(action)) : () => {};
        if (!settle) break;
        const revision = (navigation.get(action.botId) ?? 0) + 1;
        navigation.set(action.botId, revision);
        const selectedAtStart = selectionRevision.current;
        const ready = action.type === "newTask"
          ? botPatchQueue.flush(action.botId)
          : Promise.resolve();
        void ready.then(() => api<{ bot: Bot }>(action.type === "newTask"
          ? `/api/bots/${action.botId}/tasks`
          : `/api/bots/${action.botId}/tasks/${action.threadId}${action.whole ? "" : `?messages=${SWITCH_MESSAGE_COUNT}`}`, { method: "POST", body: JSON.stringify(action.type === "newTask" ? { projectId: action.projectId, cwd: action.cwd } : {}) }))
          .then((r) => {
            if (action.type === "newTask") { settle(null); action.onCreated?.(); }
            if (navigation.get(action.botId) !== revision) return;
            if (!r?.bot) { if (action.type === "switchTask") rawDispatch({ type: "switchTaskFailed", botId: action.botId, threadId: action.threadId }); return; }
            const selectsAfterCreation = action.type === "newTask" && action.cwd !== undefined;
            if (selectsAfterCreation && selectionRevision.current !== selectedAtStart) return;
            wrapped({ type: "taskSwitched", bot: r.bot });
            if (selectsAfterCreation) rawDispatch({ type: "select", id: action.botId });
            else if (action.type === "switchTask" && action.focusWait && selectionRevision.current === selectedAtStart)
              focusSwitchedWait(rawDispatch, store.getState(), action.botId, action.threadId, action.whole ? undefined : wrapped);
          })
          .catch((error) => {
            if (action.type === "switchTask" && navigation.get(action.botId) === revision) {
              rawDispatch({ type: "switchTaskFailed", botId: action.botId, threadId: action.threadId });
            }
            const message = error instanceof Error ? error.message : String(error);
            settle(message);
            if (action.type === "newTask" && action.onError) action.onError(message);
            else showError(error);
          });
        break;
      }
      case "forkMessage": case "openForkPanel": {
        runForkEffect(action, wrapped, rawDispatch, showError);
        break;
      }
      case "renameTask":
        api(`/api/bots/${action.botId}/tasks/${action.threadId}`, {
          method: "PATCH",
          body: JSON.stringify({ title: action.title }),
        }).catch(showSavedState({ botId: action.botId }));
        break;
      case "regenerateTaskTitle":
        api(`/api/bots/${action.botId}/tasks/${action.threadId}/title`, { method: "POST" })
          .then(() => action.onSettled?.(true))
          .catch((error) => { showError(error); action.onSettled?.(false); });
        break;
      case "deleteTask":
        api<{ bot?: BotAnnouncement }>(`/api/bots/${action.botId}/tasks/${action.threadId}`, { method: "DELETE" })
          .then((r) => r?.bot && wrapped({ type: "botPatched", bot: r.bot }))
          .catch(showError);
        break;
      case "newGroupTask":
        api<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${action.groupId}/tasks`, { method: "POST", body: "{}" })
          .then(roomAnswer(action.groupId, true))
          .catch(showError);
        break;
      case "switchGroupTask":
        api<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${action.groupId}/tasks/${action.threadId}?messages=${SWITCH_MESSAGE_COUNT}`, { method: "POST" })
          .then(roomAnswer(action.groupId, true))
          .catch(showError);
        break;
      case "renameGroupTask":
      case "pinGroupTask":
      case "archiveGroupTask":
      case "setConversationTurnLimit": {
        const body = action.type === "renameGroupTask" ? { title: action.title }
          : action.type === "pinGroupTask" ? { pinned: action.pinned }
          : action.type === "archiveGroupTask" ? { archivedAt: action.archivedAt } : { turnTimeoutMinutes: action.minutes };
        const path = action.type === "setConversationTurnLimit" && action.dm ? `/api/groups/${action.groupId}` : `/api/groups/${action.groupId}/tasks/${action.threadId}`;
        api(path, { method: "PATCH", body: JSON.stringify(body) }).catch(showSavedState({ groupId: action.groupId }));
        break;
      }
      case "deleteGroupTask":
        api<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${action.groupId}/tasks/${action.threadId}`, { method: "DELETE" })
          .then(roomAnswer(action.groupId, false))
          .catch(showError);
        break;
      case "setGroupHold":
        api<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${action.groupId}/holds`, {
          method: "POST",
          body: JSON.stringify({ botId: action.botId, held: action.held }),
        })
          .then(roomAnswer(action.groupId, false))
          .catch(showError);
        break;
      case "interruptGroup":
        api(`/api/groups/${action.groupId}/interrupt`, {
          method: "POST",
          body: action.threadId ? JSON.stringify({ threadId: action.threadId }) : undefined,
        }).catch((error) => {
          showError(error);
          action.onError?.();
        });
        break;
      case "updateBot": {
        if (botBeforeUpdate) {
          botPatchQueue.enqueue(action.botId, action.patch, botBeforeUpdate);
        }
        break;
      }
      default:
        break;
    }
  };
  return wrapped;
}
