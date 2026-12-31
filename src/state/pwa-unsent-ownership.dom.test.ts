// @vitest-environment happy-dom
import { createElement, type Dispatch } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdUnsentSend, confirmSend } from "@/lib/drafts";
import { makePwaOwnerKey } from "@/lib/pwa-config";
import { setActivePwaAuth } from "@/lib/pwa-transport";
import { defaultOutboxManager } from "./pwa-outbox";
import { initialState, StoreProvider, useStore, type Action, type AppState } from "./store";

const UNSENT_KEY = "omb-unsent-sends";
const storedUnsentIds = (): string[] =>
  (JSON.parse(localStorage.getItem(UNSENT_KEY) ?? "[]") as Array<{ sendId: string }>).map((entry) => entry.sendId);
const flush = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};
const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("store unsent-send ownership for Remote PWA outbox and missing receipts", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    localStorage.clear();
    setActivePwaAuth(null);
    defaultOutboxManager.resetForTests({
      locks: null,
      createBroadcastChannel: () => null,
      isOnline: () => false,
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    setActivePwaAuth(null);
    defaultOutboxManager.resetForTests();
    initialState.bots = [];
    initialState.groups = [];
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mountStore(fetchImpl: typeof fetch) {
    vi.stubGlobal("fetch", fetchImpl);
    let dispatch!: Dispatch<Action>;
    let latestState!: AppState;
    function Capture() {
      const store = useStore();
      dispatch = store.dispatch;
      latestState = store.state;
      return null;
    }
    flushSync(() => {
      root.render(createElement(StoreProvider, null, createElement(Capture)));
    });
    return { dispatch, getState: () => latestState };
  }

  it("clears omb-unsent-sends as soon as Remote PWA outbox takes ownership of bot and group sends", async () => {
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1");
    setActivePwaAuth({
      relayUrl: "https://relay.mxhan.com",
      sessionId: "ses-1",
      deviceId: "dev-1",
      token: "tok",
      environmentId: "env-1",
      ownerKey,
      serverName: "Mac mini",
      scopes: ["admin"],
      pairedAt: 100,
    });
    vi.stubGlobal("window", Object.assign(window, { ogb: undefined }));
    const { dispatch } = mountStore(vi.fn<typeof fetch>(async () => jsonResponse({})));

    holdUnsentSend("bot:b1:t1", {
      sendId: "pwa-bot-send-1",
      text: "hello bot",
      requestText: "hello bot",
      threadId: "t1",
    });
    expect(storedUnsentIds()).toEqual(["pwa-bot-send-1"]);

    dispatch({ type: "send", botId: "b1", threadId: "t1", text: "hello bot", sendId: "pwa-bot-send-1" });
    await flush();
    expect(storedUnsentIds()).toEqual([]);
    expect(defaultOutboxManager.getRecord("pwa-bot-send-1")).toBeDefined();

    holdUnsentSend("group:g1:gt1", {
      sendId: "pwa-group-send-1",
      text: "hello room",
      requestText: "hello room",
      threadId: "gt1",
    });
    expect(storedUnsentIds()).toEqual(["pwa-group-send-1"]);

    dispatch({ type: "sendGroup", groupId: "g1", threadId: "gt1", text: "hello room", sendId: "pwa-group-send-1" });
    await flush();
    expect(storedUnsentIds()).toEqual([]);
    expect(defaultOutboxManager.getRecord("pwa-group-send-1")).toBeDefined();
  });

  it("preserves omb-unsent-sends on a non-PWA missing direct-send receipt and clears it on an accepted receipt", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (path, init) => {
      if (path !== "/api/bots/b1/messages") return jsonResponse({});
      const body = JSON.parse(String(init?.body ?? "{}")) as { sendId?: string };
      if (body.sendId === "direct-missing-1") {
        return jsonResponse({ ok: true }, 200);
      }
      if (body.sendId === "direct-queued-1") {
        return jsonResponse({ queued: true, threadId: "t1", queueId: "q-1" }, 202);
      }
      return jsonResponse({
        threadId: "t1",
        message: { id: "srv-1", sendId: body.sendId, role: "user", kind: "text", text: "accepted", at: 1 },
      }, 202);
    });
    const { dispatch } = mountStore(fetchMock);

    holdUnsentSend("bot:b1:t1", {
      sendId: "direct-missing-1",
      text: "dropped receipt",
      requestText: "dropped receipt",
      threadId: "t1",
    });
    const missingOnError = vi.fn();
    dispatch({
      type: "send",
      botId: "b1",
      threadId: "t1",
      text: "dropped receipt",
      sendId: "direct-missing-1",
      onError: missingOnError,
    });
    await flush();
    expect(missingOnError).toHaveBeenCalledOnce();
    expect(storedUnsentIds()).toEqual(["direct-missing-1"]);
    confirmSend("direct-missing-1");

    holdUnsentSend("bot:b1:t1", {
      sendId: "direct-queued-1",
      text: "queued receipt",
      requestText: "queued receipt",
      threadId: "t1",
    });
    dispatch({
      type: "send",
      botId: "b1",
      threadId: "t1",
      text: "queued receipt",
      sendId: "direct-queued-1",
    });
    await flush();
    expect(storedUnsentIds()).toEqual([]);

    holdUnsentSend("bot:b1:t1", {
      sendId: "direct-sent-1",
      text: "accepted",
      requestText: "accepted",
      threadId: "t1",
    });
    dispatch({
      type: "send",
      botId: "b1",
      threadId: "t1",
      text: "accepted",
      sendId: "direct-sent-1",
    });
    await flush();
    expect(storedUnsentIds()).toEqual([]);
  });

  it("clears omb-unsent-sends on an empty direct-send receipt when the server copy already arrived in the transcript", async () => {
    initialState.bots = [{
      id: "b1",
      threadId: "t1",
      name: "Bot",
      title: "",
      description: "",
      color: "blue",
      notifications: false,
      unread: false,
      busy: false,
      modelSelection: { instanceId: "i1", model: "m1" },
      messages: [{ id: "srv-arrived", sendId: "direct-arrived-1", role: "user", kind: "text", text: "already arrived", at: 1 }],
    }];
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ ok: true }, 200));
    const { dispatch } = mountStore(fetchMock);
    holdUnsentSend("bot:b1:t1", {
      sendId: "direct-arrived-1",
      text: "already arrived",
      requestText: "already arrived",
      threadId: "t1",
    });
    const onError = vi.fn();
    dispatch({
      type: "send",
      botId: "b1",
      threadId: "t1",
      text: "already arrived",
      sendId: "direct-arrived-1",
      onError,
    });
    await flush();
    expect(onError).not.toHaveBeenCalled();
    expect(storedUnsentIds()).toEqual([]);
  });

  it("preserves omb-unsent-sends on a non-PWA missing group-send receipt and clears only on a valid receipt", async () => {
    initialState.groups = [{
      id: "g1",
      threadId: "gt1",
      name: "Room",
      memberIds: ["b1"],
      defaultResponder: { kind: "auto" },
      bulletin: "",
      unread: false,
      createdAt: 1,
      working: false,
      busyBotId: null,
      messages: [],
    }];
    let missingAttempts = 0;
    const fetchMock = vi.fn<typeof fetch>(async (path, init) => {
      if (path !== "/api/groups/g1/messages") return jsonResponse({});
      const body = JSON.parse(String(init?.body ?? "{}")) as { sendId?: string };
      if (body.sendId === "group-missing-1" && missingAttempts === 0) {
        missingAttempts += 1;
        return jsonResponse({}, 200);
      }
      if (body.sendId === "group-queued-1") {
        return jsonResponse({ queued: true, threadId: "gt1", queueId: "gq-1" }, 202);
      }
      return jsonResponse({
        threadId: "gt1",
        message: { id: "gsrv-1", sendId: body.sendId, role: "user", kind: "text", text: "accepted group", at: 1 },
      }, 202);
    });
    const { dispatch, getState } = mountStore(fetchMock);

    holdUnsentSend("group:g1:gt1", {
      sendId: "group-missing-1",
      text: "dropped group receipt",
      requestText: "dropped group receipt",
      threadId: "gt1",
    });
    const missingOnError = vi.fn();
    flushSync(() => {
      dispatch({
        type: "sendGroup",
        groupId: "g1",
        threadId: "gt1",
        text: "dropped group receipt",
        sendId: "group-missing-1",
        onError: missingOnError,
      });
    });
    expect(getState().groups.find((g) => g.id === "g1")?.messages.some((m) => m.sendId === "group-missing-1")).toBe(true);
    await flush();
    expect(missingOnError).toHaveBeenCalledOnce();
    expect(storedUnsentIds()).toEqual(["group-missing-1"]);
    expect(getState().groups.find((g) => g.id === "g1")?.messages.some((m) => m.sendId === "group-missing-1")).toBe(false);
    expect(getState().error).toBeTruthy();

    // Valid queued receipt clears its own unsent send while leaving the unconfirmed one intact.
    holdUnsentSend("group:g1:gt1", {
      sendId: "group-queued-1",
      text: "queued group receipt",
      requestText: "queued group receipt",
      threadId: "gt1",
    });
    dispatch({
      type: "sendGroup",
      groupId: "g1",
      threadId: "gt1",
      text: "queued group receipt",
      sendId: "group-queued-1",
    });
    await flush();
    expect(storedUnsentIds()).toEqual(["group-missing-1"]);

    // Retrying with a valid message receipt clears the matching sendId.
    dispatch({
      type: "sendGroup",
      groupId: "g1",
      threadId: "gt1",
      text: "accepted group",
      sendId: "group-missing-1",
    });
    await flush();
    expect(storedUnsentIds()).toEqual([]);
  });
});
