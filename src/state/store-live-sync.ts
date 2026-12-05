import { flushSync } from "react-dom";
import type { ServerFrame } from "../../shared/wire";
import { unlessRefused } from "@/lib/admin-scope";
import { appCatalogAnnounced } from "@/lib/app-catalog-signal";
import { cloudAsleep, onCloudPower } from "@/lib/cloud-power";
import { parseComputerHelp } from "@/lib/computer-control";
import { configStatusFromFrame, type ConfigStatusFrame } from "@/lib/config-status-frame";
import { readLastConversation } from "@/lib/last-conversation";
import { openLiveEvents, publishLiveFrame, publishMissedFrames, withoutScreenPixels } from "@/lib/live-events";
import { isPageAttended, showNotification } from "@/lib/notify";
import { isRemoteClientSession, isRemotePwaMode, remoteFetch } from "@/lib/pwa-config";
import { setMacOffline } from "@/lib/pwa-transport";
import { noteRefusedRequest } from "@/lib/session-ended";
import { forgetSharedSession } from "@/lib/session-reuse";
import { speechOwner, spokenReplyStream } from "@/lib/spoken-reply-stream";
import { forgetLiveTurns } from "@/lib/stop-turn";
import { applyThemeFrame } from "@/lib/theme/runtime";
import { applyWindowPref, reportWindowPrefs } from "@/lib/window-prefs";
import { api, snapshotArrays } from "./api";
import type { AppStore } from "./app-store";
import type { BotPatchQueue } from "./bot-patch-queue";
import { loadSnapshotBoundary, normalizeSnapshotFailure } from "./bot-persistence";
import { unreadBeyondFrame } from "./bot-thread-frame";
import { readChatSnapshot } from "./chat-snapshot";
import { noteAppPagePatch } from "./held-tails";
import { liveCallFromFrame, nextLiveCallLookup } from "./live-call";
import { appendPeripheralUpdate, peripheralUpdate } from "./peripheral-snapshot";
import { resolveLiveResumeId } from "./pwa-boot";
import { noteOutboxSendArrived } from "./pwa-outbox";
import { markVisibleBotThreadsRead, markVisibleGroupThreadsRead } from "./read-visible";
import { routinesSnapshotRequest } from "./routine-runs";
import { sameJson } from "./same-json";
import { openThread, visibleNotificationThread } from "./thread-navigation";
import type { Action, AppState, BotAnnouncement, Group, InstanceInfo, Message } from "./store";

export type PeripheralKey = "instances" | "config" | "routines" | "webhooks" | "notifications";

type PeripheralPart = {
  key: PeripheralKey;
  request: () => Promise<(updates: readonly Action[]) => void>;
};

type PeripheralRefresh = {
  attempt: number;
  generation: number;
  timer: ReturnType<typeof setTimeout> | null;
  version: number;
  updates: Action[] | null;
};

export interface StoreLiveSyncDeps {
  store: AppStore<AppState, Action, ServerFrame>;
  rawDispatch: (action: Action) => void;
  dispatch: (action: Action) => void;
  stateRef: { current: AppState };
  selectionRevision: { current: number };
  showThreadsRef: { current: boolean };
  botPatchQueue: Pick<BotPatchQueue, "cancel" | "overlayFor">;
  withTaskWrites: (bot: BotAnnouncement) => BotAnnouncement;
  runtimeFrameAction: (event: Extract<ServerFrame, { kind: "runtime" }>["event"]) => Action | null;
}

export function startStoreLiveSync({
  store,
  rawDispatch,
  dispatch,
  stateRef,
  selectionRevision,
  showThreadsRef,
  botPatchQueue,
  withTaskWrites,
  runtimeFrameAction,
}: StoreLiveSyncDeps): () => void {
  let alive = true;
  const peripheralRefresh = new Map<PeripheralKey, PeripheralRefresh>();
  const refreshState = (key: PeripheralKey) => {
    let current = peripheralRefresh.get(key);
    if (!current) {
      current = { attempt: 0, generation: 0, timer: null, version: 0, updates: null };
      peripheralRefresh.set(key, current);
    }
    return current;
  };
  const applyPeripheralSnapshot = (snapshot: Action, updates: readonly Action[]) =>
    rawDispatch(updates.length ? { type: "peripheralSnapshot", snapshot, updates } : snapshot);
  const peripheralParts: PeripheralPart[] = [
    ...(isRemoteClientSession() ? [] : [{
      key: "instances",
      request: async () => {
        const answer = await unlessRefused<{ instances: InstanceInfo[] } | null>("/api/instances", async () => snapshotArrays<{ instances: InstanceInfo[] }>(await api("/api/instances"), "instances"), null);
        return () => {
          const { instances, instancesLoaded } = store.getState();
          if (answer && (!instancesLoaded || !sameJson(instances, answer.instances))) rawDispatch({ type: "instances", instances: answer.instances });
        };
      },
    } satisfies PeripheralPart]),
    {
      key: "config",
      request: async () => {
        const config = await api("/api/config");
        return () => rawDispatch({ type: "configStatus", config });
      },
    },
    {
      key: "routines",
      request: async () => {
        const { path, since } = routinesSnapshotRequest(isRemotePwaMode()), answer = await api(path), { routines, runs } = snapshotArrays(answer, "routines", "runs");
        return (updates) => applyPeripheralSnapshot({ type: "routinesHydrated", routines, runs, since, runLimits: answer.runLimits }, updates);
      },
    },
    {
      key: "notifications",
      request: async () => {
        const { notifications } = await api(isRemotePwaMode() ? "/api/notifications?limit=80" : "/api/notifications");
        return (updates) => applyPeripheralSnapshot({ type: "notificationsHydrated", notifications: Array.isArray(notifications) ? notifications : [] }, updates);
      },
    },
    ...(isRemoteClientSession() ? [] : [{
      key: "webhooks",
      request: async () => {
        const { webhooks, attempts, ingress } = snapshotArrays(await api("/api/webhooks"), "webhooks");
        return (updates) => applyPeripheralSnapshot({ type: "webhooksHydrated", webhooks, attempts: attempts ?? [], ingress }, updates);
      },
    } satisfies PeripheralPart]),
  ];
  const partByKey = new Map(peripheralParts.map((part) => [part.key, part]));
  const schedulePeripheralRetry = (part: PeripheralPart, error?: Error) => {
    if (!alive) return;
    const refresh = refreshState(part.key);
    if (refresh.timer) return;
    if (error !== undefined) {
      if (part.key === "routines") rawDispatch({ type: "routinesLoadFailed" });
      console.warn(`snapshot: ${part.key} refresh failed; retrying`, error);
    }
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(refresh.attempt, 5));
    refresh.attempt += 1;
    refresh.timer = setTimeout(() => {
      refresh.timer = null;
      const retry = () => void loadPeripheral(part).catch((nextError) => schedulePeripheralRetry(part, nextError));
      // A Cloud home asleep: retry once it is awake again, never wake it for this.
      if (!cloudAsleep()) return retry();
      const stop = onCloudPower((asleep) => { if (!asleep) { stop(); if (alive) retry(); } });
    }, delay);
  };
  const loadPeripheral = async (part: PeripheralPart): Promise<void> => {
    const refresh = refreshState(part.key);
    if (refresh.timer) {
      clearTimeout(refresh.timer);
      refresh.timer = null;
    }
    const generation = ++refresh.generation;
    const version = refresh.version;
    refresh.updates = part.key === "config" || part.key === "instances" ? null : [];
    try {
      const apply = await part.request();
      if (!alive) return;
      store.flushFrames();
      if (!alive || refresh.generation !== generation) return;
      if (refresh.version !== version && !refresh.updates) {
        schedulePeripheralRetry(part);
        return;
      }
      apply(refresh.updates ?? []);
      refresh.attempt = 0;
    } catch (error) {
      // A newer refresh owns this lane now.
      if (!alive || refresh.generation !== generation) return;
      throw normalizeSnapshotFailure(error);
    } finally {
      if (refresh.generation === generation) refresh.updates = null;
    }
  };
  const loadAll = async (): Promise<boolean> => {
    const navigationAtStart = selectionRevision.current;
    const navigationSince = stateRef.current.transcriptGeneration;
    const taskIdsAtStart = new Set([...stateRef.current.bots, ...stateRef.current.groups].flatMap((owner) => owner.tasks?.map((task) => task.threadId) ?? []));
    const since = stateRef.current.liveCallVersion;
    const seq = nextLiveCallLookup();
    if (!isRemoteClientSession()) {
      void unlessRefused<unknown>("/api/live/call", () => api<unknown>("/api/live/call"), null)
        .then((body) => {
          const answer = liveCallFromFrame(body);
          if (alive && answer) flushSync(() => rawDispatch({ type: "liveCallLookup", call: answer.call, since, seq }));
        })
        .catch(() => {});
    }
    const chat = () =>
      readChatSnapshot(store.getState, readLastConversation() ?? undefined).then(({ bots, groups, sections, departmentMeta, computerControl, botQueuedMessages }) => {
        if (!alive) return;
        rawDispatch({
          type: "hydrate",
          bots,
          groups: groups ?? [],
          sections: sections ?? [],
          departmentMeta,
          computerControl: computerControl ?? {},
          botQueuedMessages,
          preserveNavigation: selectionRevision.current !== navigationAtStart,
          navigationSince,
          taskIdsAtStart,
          resumeId: resolveLiveResumeId(bots, groups ?? [], readLastConversation() ?? undefined),
        });
      });
    const peripherals = peripheralParts.map((part) => ({
      key: part.key,
      load: () => loadPeripheral(part),
    }));
    const chatReady = await loadSnapshotBoundary(chat, peripherals, (failed, error) => {
      const part = partByKey.get(failed.key);
      if (part) schedulePeripheralRetry(part, error);
    });
    return alive && chatReady;
  };

  // Hydrate only after the stream's hello; queue frames during the REST snapshot and apply them on top.
  let hydrated = false;
  let hydrationPromise: Promise<boolean> | null = null;
  let rehydrateRequested = false;
  const pendingFrames: ServerFrame[] = [];
  let handleFrame: (frame: ServerFrame) => void;
  const hydrate = (): Promise<boolean> => {
    if (hydrationPromise) {
      rehydrateRequested = true;
      return hydrationPromise;
    }
    hydrated = false;
    hydrationPromise = (async () => {
      let loaded = false;
      do {
        rehydrateRequested = false;
        loaded = await loadAll();
      } while (alive && rehydrateRequested);
      if (!alive || !loaded) return false;
      hydrated = true;
      for (const frame of pendingFrames.splice(0)) store.enqueueFrame(frame);
      store.flushFrames();
      return true;
    })().finally(() => {
      hydrationPromise = null;
    });
    return hydrationPromise;
  };
  const hydrationFallback = setTimeout(hydrate, isRemotePwaMode() ? 3_500 : 1_000);

  // One read per conversation at a time, covering its newest message (the task's updatedAt). An unread frame meanwhile
  // with a newer message asks for exactly one more once it finishes; one re-announcing what the read covers does not.
  const readsInFlight = new Map<string, { covers: number; again: boolean }>();
  const sendRead = (botId: string, threadId: string | undefined, key: string, covers: number): void => {
    readsInFlight.set(key, { covers, again: false });
    void remoteFetch(`/api/bots/${botId}/read`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId }) }).catch(() => {}).finally(() => {
      const open = readsInFlight.get(key); readsInFlight.delete(key);
      if (open?.again && alive) sendRead(botId, threadId, key, open.covers);
    });
  };
  const stopFrames = store.handleFrames((frame) => { handleFrame(frame); stateRef.current = store.getState(); });
  handleFrame = (frame) => {
    if (frame.kind === "config") {
      refreshState("config").version++;
      refreshState("instances").version++;
    }
    const update = peripheralUpdate(frame);
    if (update) {
      const refresh = refreshState(update.key);
      refresh.version++;
      refresh.updates = appendPeripheralUpdate(refresh.updates, update.action);
      rawDispatch(update.action);
      return;
    }
    switch (frame.kind) {
      case "sections": rawDispatch({ type: "sections", sections: frame.sections }); break;
      case "departmentMeta": rawDispatch({ type: "departmentMeta", departmentMeta: frame.departmentMeta }); break;
      case "bots.order":
        rawDispatch({ type: "botsOrdered", botIds: frame.botIds });
        break;
      case "groups.order": rawDispatch({ type: "groupsOrdered", groupIds: frame.groupIds }); break;
      case "bot.queued":
        rawDispatch({ type: "botQueues", queues: frame.queues });
        break;
      case "message": {
        if (typeof frame.message?.sendId === "string") noteOutboxSendArrived(frame.threadId, frame.message.sendId);
        rawDispatch({ type: "messageAdded", threadId: frame.threadId, message: frame.message as Message });
        if (frame.message?.role === "user" && typeof frame.message.queueId === "string") {
          rawDispatch({
            type: "consumePendingQueued",
            threadId: frame.threadId,
            queueId: frame.message.queueId,
          });
        }
        if (frame.message?.role === "bot" && frame.message?.kind === "text") {
          const owner = speechOwner(stateRef.current, frame.threadId, stateRef.current.config?.tts?.playbackRate);
          spokenReplyStream.completeBotText(frame.threadId, frame.message.turnId, frame.message.text ?? "", owner, frame.message.id);
        }
        break;
      }
      case "message.patch":
        rawDispatch({ type: "messagePatched", threadId: frame.threadId, message: frame.message as Message });
        noteAppPagePatch(frame.threadId, frame.message as Message);
        break;
      case "thread":
        rawDispatch({ type: "threadActive", threadId: frame.threadId, activeLeafId: frame.activeLeafId });
        break;
      case "bot": {
        const bot = frame.bot as BotAnnouncement, serverUnread = bot.unread;
        markVisibleBotThreadsRead(stateRef.current, bot, isPageAttended(), (_path, threadId, newest) => {
          const read = `${bot.id}:${threadId}`, open = readsInFlight.get(read);
          if (!open) sendRead(bot.id, threadId, read, newest);
          else if (newest > open.covers) readsInFlight.set(read, { covers: newest, again: true });
        });
        if (frame.tasksPartial && serverUnread && !bot.unread) bot.unread = unreadBeyondFrame(stateRef.current.bots.find((known) => known.id === bot.id), bot);
        rawDispatch({ type: "botPatched", bot: withTaskWrites({ ...bot, ...botPatchQueue.overlayFor(bot.id) }), ...(frame.tasksPartial ? { tasksPartial: true as const } : {}) });
        break;
      }
      case "group": {
        const group = frame.group as Partial<Group> & { id: string };
        markVisibleGroupThreadsRead(stateRef.current, group, isPageAttended());
        rawDispatch({ type: "groupPatched", group });
        break;
      }
      case "notify":
        // The wrapped dispatch: only it PATCHes unread:false back to the server.
        showNotification(
          frame.notification,
          (target) => openThread(dispatch, target, stateRef.current, showThreadsRef.current),
          stateRef.current.bots.find((bot) => bot.id === frame.notification.botId)?.avatarUrl,
          visibleNotificationThread(stateRef.current, frame.notification.threadId),
        );
        rawDispatch({ type: "notificationReceived", entry: frame.notification });
        break;
      case "group.deleted":
        rawDispatch({ type: "groupDeleted", groupId: frame.groupId });
        break;
      case "runtime": {
        spokenReplyStream.onRuntimeEvent(frame.event, speechOwner(stateRef.current, frame.event.threadId, stateRef.current.config?.tts?.playbackRate));
        const action = runtimeFrameAction(frame.event);
        if (action) rawDispatch(action);
        break;
      }
      case "screen":
        if (stateRef.current.computerStarts[frame.botId]) {
          rawDispatch({ type: "computerStart", botId: frame.botId, start: null });
        }
        break;
      case "computer":
        rawDispatch({
          type: "computerStart",
          botId: frame.botId,
          start: { state: frame.state, ...(frame.place ? { place: frame.place } : {}) },
        });
        break;
      case "computer-control":
        rawDispatch({
          type: "computerControl",
          botId: frame.botId,
          held: frame.held === true,
          helpReason: typeof frame.helpReason === "string" ? frame.helpReason : null,
          help: parseComputerHelp(frame.help),
        });
        break;
      case "data":
        rawDispatch({ type: "dataSheet", sheet: frame.sheet });
        break;
      case "bot.deleted":
        botPatchQueue.cancel(frame.botId);
        rawDispatch({ type: "deleteBot", botId: frame.botId });
        break;
      case "live.call": {
        const framed = liveCallFromFrame(frame);
        // Rendered at once: the next bot frame decides auto-speak from stateRef.
        if (framed) {
          spokenReplyStream.onLiveCall(framed.call);
          flushSync(() => rawDispatch({ type: "liveCall", call: framed.call }));
        }
        break;
      }
      case "window-pref": applyWindowPref(frame); break;
      case "theme": applyThemeFrame(frame); break;
      case "apps-catalog": appCatalogAnnounced(); break;
      case "config": forgetSharedSession();
        rawDispatch({
          type: "configStatus",
          config: configStatusFromFrame(frame as unknown as ConfigStatusFrame, store.getState().config),
        });
        {
          const instances = partByKey.get("instances");
          if (instances) {
            void loadPeripheral(instances).catch((error) =>
              schedulePeripheralRetry(instances, error),
            );
          }
        }
        break;
    }
  };
  const stopLive = openLiveEvents({
    onOpen: () => { forgetSharedSession(); setMacOffline(false); rawDispatch({ type: "connected", value: true }); reportWindowPrefs(); },
    onError: () => { forgetSharedSession(); rawDispatch({ type: "connected", value: false }); },
    onUnauthenticated: () => { forgetSharedSession(); rawDispatch({ type: "connected", value: false }); noteRefusedRequest(); },
    onSnapshotRequired: () => {
      forgetSharedSession(); store.flushFrames(); // the old stream's waiting frames go first, so forgetLiveTurns() below has the last word
      clearTimeout(hydrationFallback);
      publishMissedFrames();
      // Frames buffered before a non-resumable stream belong to an abandoned generation, and so do the turns they named.
      pendingFrames.splice(0);
      forgetLiveTurns();
      return hydrate();
    },
    onFrame: (frame) => {
      publishLiveFrame(frame as ServerFrame);
      const queued = withoutScreenPixels(frame as ServerFrame); // the store reads only a screen frame's botId
      if (hydrated) store.enqueueFrame(queued, frame.kind === "live.call"); else pendingFrames.push(queued);
    },
  });
  return () => {
    alive = false;
    clearTimeout(hydrationFallback);
    for (const refresh of peripheralRefresh.values()) {
      if (refresh.timer) clearTimeout(refresh.timer);
      refresh.updates = null;
    }
    stopLive();
    stopFrames();
  };
}
