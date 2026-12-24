import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queueChannelMessage, restoreChannelMessages, unrecordedChannelSteer } from "../channel-queue.ts";
import { json, readBody } from "../harness/http.ts";
import { chatFollowups, settleChatFollowups } from "../message-db.ts";
import type { BotRecord, GroupRecord, Message } from "../store.ts";
import { createChannelRoutes, type ChannelRouteDeps } from "./channels.ts";
import { dispatchRoutes } from "./table.ts";
const servers: Server[] = [];
beforeEach(() => { settleChatFollowups(chatFollowups().map((row) => row.id), null); restoreChannelMessages(); });
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done)))); });
const group: GroupRecord = { id: "g1", name: "Room", threadId: "t1", memberIds: ["b1"], bulletin: "", unread: false, createdAt: 0, defaultResponder: { kind: "member", botId: "b1" } };
const bot: BotRecord = { id: "b1", threadId: "b1", name: "Lead", title: "", description: "", notifications: false, color: "green", unread: false, modelSelection: { instanceId: "i1", model: "m1" }, resumeCursors: {}, busy: true, createdAt: 0 };
function makeHarness(overrides: Partial<ChannelRouteDeps> = {}) {
  const appended: Message[] = [];
  const store: ChannelRouteDeps["store"] = {
    patchMessage: () => null,
    group: () => group, groupTaskByThread: (_id, tid) => (tid === "t1" ? { threadId: "t1", title: "Room", createdAt: 0 } as never : undefined),
    bot: (id) => (id === "b1" ? bot : null), switchGroupTask: () => group, patchGroupTask: () => null, patchGroup: () => group,
    markGroupThreadUnread: () => group, messagesFor: () => appended, groupTasks: () => [], deleteGroupTasks: () => ({ ok: true } as never),
    deleteGroup: () => true, createGroupTask: () => ({ threadId: "t1", title: "Room", createdAt: 0 } as never), forkGroupTask: () => null,
    appendMessage: (_tid, msg) => { const saved = { ...msg, id: `m${appended.length + 1}`, at: 0 } as Message; appended.push(saved); return saved; },
  };
  const deps: ChannelRouteDeps = {
    store, cfg: { budgets: {} as never }, userName: () => ({ name: "Owner", kind: "person" }) as never, desktopManaged: true,
    routines: () => null, broadcast: () => {}, notificationListed: () => () => false, actorKey: () => "local",
    threadStarters: { set: () => {} }, phoneSecretSubmissions: { hasGroup: () => false, hasThread: () => false },
    sendSequencer: { run: async (_k, _fp, fn) => fn() }, roomMemberContexts: { request: () => false },
    skillReview: { dropThread: () => {} }, groupSpeakers: new Map([["t1", { botId: "b1" }]]), groupTurnOperations: new Map(),
    lastReply: new Map(), cloudThreadRefusal: () => null, messageSender: () => undefined, usageTriggerFor: () => ({ kind: "user" }),
    publicGroupState: (g) => g as never, groupWithThread: (g) => g as never, updateChannel: () => group,
    groupIsWorking: () => true, groupThreadIsWorking: () => false, readCursor: () => ({}), pageSize: () => undefined,
    messagePage: () => ({ messages: [], activeLeafId: null }), resolveReplyTarget: () => undefined,
    runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true, steerImages: false }, steer: async () => "refused" } } as never),
    engineSteersImages: () => false, startGroupTurn: () => ({ id: "m0", at: 0, role: "user", kind: "text", text: "" } as Message),
    applyRoomHoldsFromMessage: () => {}, cancelGroupTurnOperations: () => {}, speakerOnHandedWork: () => false,
    drainQueuedChannelSends: () => "started", clearTurnDigestState: () => {}, closeOpenApprovals: () => {},
    revokeInternalCapabilitiesForThread: () => {}, stagedSkillCleanupsForThread: () => [], rejectDeletedThreadSkillStages: () => {},
    ...overrides,
  };
  return { deps, appended };
}
async function postSteer(deps: ChannelRouteDeps, queueId: string): Promise<{ status: number; body: any }> {
  const routes = [createChannelRoutes(deps)];
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: { kind: "loopback", scopes: ["admin", "client"] }, json, readBody } as never);
      if (!handled) json(res, 404, { error: "not here" });
    } catch (error) { json(res, 500, { error: error instanceof Error ? error.message : String(error) }); }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/groups/g1/queue/${queueId}/steer`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: "t1" }),
  });
  return { status: response.status, body: await response.json() };
}
describe("POST /api/groups/:id/queue/:queueId/steer edge settlement", () => {
  it.each([
    ["started", 200, { ok: true, started: true, threadId: "t1" }],
    ["failed", 200, { ok: true, queued: true, threadId: "t1", blockedBy: "interrupted" }],
    ["missing", 409, { error: "the channel switched tasks before it could receive the message" }],
  ] as const)("handles refused steer when speaker settled (%s)", async (drainResult, expectedStatus, expectedBody) => {
    const q = queueChannelMessage("g1", "t1", "follow up");
    const { deps } = makeHarness({ drainQueuedChannelSends: () => drainResult });
    expect(await postSteer(deps, q.id)).toEqual({ status: expectedStatus, body: expectedBody });
  });
  it("reports blockedBy: turn when refused after speaker switched", async () => {
    const q = queueChannelMessage("g1", "t1", "follow up");
    const groupSpeakers = new Map([["t1", { botId: "b1" }]]);
    const { deps } = makeHarness({
      groupSpeakers, groupThreadIsWorking: () => true,
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true, steerImages: false }, steer: async () => { groupSpeakers.set("t1", { botId: "b2" }); return "refused"; } } } as never),
    });
    expect(await postSteer(deps, q.id)).toEqual({ status: 200, body: { ok: true, queued: true, threadId: "t1", blockedBy: "turn" } });
  });
  it("keeps unrecordedChannelSteer and drains idle room when appendMessage fails mid-group", async () => {
    const first = queueChannelMessage("g1", "t1", "first", { sendId: "s1" });
    const second = queueChannelMessage("g1", "t1", "second", { sendId: "s2" });
    const drain = vi.fn(() => "started" as const);
    let count = 0;
    const { deps, appended } = makeHarness({
      runningTurnInstance: () => ({ adapter: { capabilities: { queueing: true, steerImages: false }, steer: async () => "steered" } } as never),
      drainQueuedChannelSends: drain,
    });
    const origAppend = deps.store.appendMessage;
    deps.store.appendMessage = (tid, msg) => { if (count++ === 1) throw new Error("disk full"); return origAppend(tid, msg); };
    const res = await postSteer(deps, first.id);
    expect(res.status).toBe(500);
    expect(appended).toHaveLength(1);
    expect(unrecordedChannelSteer("g1", "t1", { queueId: second.id })).toMatchObject({ id: second.id, sendId: "s2" });
    expect(unrecordedChannelSteer("g1", "t1", { queueId: first.id })).toBeNull();
    expect(drain).toHaveBeenCalledWith("t1");
  });
});
