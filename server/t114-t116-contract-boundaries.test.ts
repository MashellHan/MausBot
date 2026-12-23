import { once } from "node:events";
import { createServer, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, type Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TurnPlanStep } from "../shared/turn-progress.ts";
import { MAUS_COLOR_NAMES } from "../shared/wire.ts";
import { botEntries } from "./app-settings/registry-bots.ts";
import { display, type RegistryDeps, type SettingEntry, type WritableEntry, type WritableSpec } from "./app-settings/registry.ts";
import { destroyUpstreamOnClose, pipeUpstreamAnswer } from "./bot-box/broker-shared.ts";
import type { ChatToolDefinition } from "./drivers/chat-mcp-tools.ts";
import type { OpenAIChatMessage } from "./drivers/openai-chat.ts";
import { responsesRequest } from "./drivers/openai-responses.ts";
import { json, readBody } from "./harness/http.ts";
import { classifyBusyIntake } from "./progressive-intake.ts";
import {
  adminOnlyBotSetting, clientBotPatchViolation, fromPairedDevice, memberBotPatchViolation,
  pairedDeviceBotPatchViolation, resolveRequestAuth, type RequestAuth,
} from "./request-auth.ts";
import { ROUTER_MODE_PROMPT, routerModePrompt } from "./router-mode-prompt.ts";
import { createDesktopViewer } from "./routes/desktop-viewer.ts";
import { SessionRegistry } from "./sessions.ts";
import type { BotRecord } from "./store.ts";
import { createTurnPlanTracker, formatPlanProgress } from "./turn-plan-store.ts";

describe("multi-delegation broadcast guard", () => {
  it("blocks delegation forwarding when activeDelegationCount != 1, on images, or from app", () => {
    expect(classifyBusyIntake({ text: "Also add logging", engineCanSteer: true, hasActiveDelegation: true, activeDelegationCount: 2 }))
      .toMatchObject({ allowDelegationForward: false, mode: "live-steer" });
    expect(classifyBusyIntake({ text: "Cancel that refactor and write tests instead", engineCanSteer: false, hasActiveDelegation: true, activeDelegationCount: 2 }))
      .toMatchObject({ allowDelegationForward: false, mode: "soft-redirect", redirect: true, shouldInterrupt: true });
    expect(classifyBusyIntake({ text: "Check status", engineCanSteer: true, hasActiveDelegation: true, activeDelegationCount: 0 }))
      .toMatchObject({ allowDelegationForward: false });
    expect(classifyBusyIntake({ text: "See screenshot", engineCanSteer: true, activeDelegationCount: 1, carriesImages: true }))
      .toMatchObject({ allowDelegationForward: false });
    expect(classifyBusyIntake({ text: "Cancel that refactor and switch", engineCanSteer: true, activeDelegationCount: 1, fromApp: true }))
      .toMatchObject({ allowDelegationForward: false, redirect: false });
    expect(classifyBusyIntake({ text: "Please also check edge cases", engineCanSteer: true, activeDelegationCount: 1 }))
      .toMatchObject({ allowDelegationForward: true, mode: "live-steer" });
  });
});

describe("router mode, live plan tracking, and paired-device auth", () => {
  it("formats activeLabel/label progress, clears on empty or terminal events, preserves non-terminal, and evicts LRU past 500", () => {
    expect(formatPlanProgress(undefined)).toBeUndefined();
    expect(formatPlanProgress([])).toBeUndefined();
    expect(formatPlanProgress([
      { label: "Setup", status: "completed" },
      { label: "Build UI", activeLabel: "Building UI", status: "in_progress" },
      { label: "Verify", status: "pending" },
    ])).toBe("2/3 · Building UI");
    expect(formatPlanProgress([
      { label: "Setup", status: "completed" },
      { label: "Build UI", status: "in_progress" },
    ])).toBe("2/2 · Build UI");
    expect(formatPlanProgress([
      { label: "Setup", status: "completed" },
      { label: "Verify", status: "pending" },
    ])).toBe("1/2 · Verify");

    const tracker = createTurnPlanTracker();
    const activeSteps: TurnPlanStep[] = [{ label: "Draft", activeLabel: "Drafting", status: "in_progress" }];
    tracker.noteEvent({ type: "turn.progress", threadId: "th-main", plan: activeSteps });
    expect(tracker.summary("th-main")).toBe("1/1 · Drafting");

    tracker.noteEvent({ type: "turn.progress", threadId: "th-main", plan: [] });
    expect(tracker.summary("th-main")).toBe("1/1 · Drafting");
    tracker.noteEvent({ type: "runtime.error", threadId: "th-main", terminal: false });
    tracker.noteEvent({ type: "content.delta", threadId: "th-main" });
    tracker.noteEvent({ type: "item.started", threadId: "th-main" });
    expect(tracker.summary("th-main")).toBe("1/1 · Drafting");

    for (const ev of [
      { type: "turn.completed" as const, threadId: "th-main" },
      { type: "cap.exhausted" as const, threadId: "th-main" },
      { type: "session.exited" as const, threadId: "th-main" },
      { type: "turn.started" as const, threadId: "th-main" },
      { type: "turn.retrying" as const, threadId: "th-main" },
      { type: "runtime.error" as const, threadId: "th-main", terminal: true },
    ]) {
      tracker.set("th-main", activeSteps);
      tracker.noteEvent(ev);
      expect(tracker.get("th-main")).toBeUndefined();
      expect(tracker.summary("th-main")).toBeUndefined();
    }

    tracker.set("th-empty", activeSteps);
    tracker.set("th-empty", []);
    expect(tracker.get("th-empty")).toBeUndefined();

    const lru = createTurnPlanTracker();
    for (let i = 0; i < 500; i++) lru.set(`t-${i}`, [{ label: `Step ${i}`, status: "pending" }]);
    lru.set("t-0", [{ label: "Refreshed", status: "in_progress" }]);
    lru.set("t-500", [{ label: "Newest", status: "pending" }]);
    expect(lru.get("t-1")).toBeUndefined();
    expect(lru.summary("t-0")).toBe("1/1 · Refreshed");
    expect(lru.summary("t-2")).toBe("0/1 · Step 2");
    expect(lru.summary("t-500")).toBe("0/1 · Newest");
  });

  it("enforces routerModePrompt guards and registry-bots routerMode default-on semantics", async () => {
    expect(routerModePrompt({ enabled: true, canDispatch: true, isChildWorker: false, isDirectPersonChat: true })).toBe(ROUTER_MODE_PROMPT);
    for (const guard of [
      { enabled: false, canDispatch: true, isChildWorker: false, isDirectPersonChat: true },
      { enabled: true, canDispatch: false, isChildWorker: false, isDirectPersonChat: true },
      { enabled: true, canDispatch: true, isChildWorker: true, isDirectPersonChat: true },
      { enabled: true, canDispatch: true, isChildWorker: false, isDirectPersonChat: false },
    ]) expect(routerModePrompt(guard)).toBe("");

    const makeBot = (id: string, routerMode?: boolean): BotRecord => ({
      id, name: id, color: MAUS_COLOR_NAMES[0], approvalMode: "ask",
      modelSelection: { instanceId: "claude-1", model: "claude-sonnet-4" },
      ...(routerMode === undefined ? {} : { routerMode }),
    }) as BotRecord;
    const patchBot = vi.fn(async () => null);
    const deps: Pick<RegistryDeps, "bots" | "engines" | "patchBot"> = {
      bots: () => [makeBot("b-default"), makeBot("b-off", false)], engines: () => [], patchBot,
    };
    const writable = (spec: WritableSpec): SettingEntry => ({
      ...spec, tier: spec.tier ?? "safe", read: spec.read ?? (() => display((spec.current as () => unknown)())),
      current: spec.current as WritableEntry["current"], write: spec.write as WritableEntry["write"],
      ...(spec.describe ? { describe: spec.describe as WritableEntry["describe"] } : {}),
    });
    const settings = botEntries(deps, writable).find((entry): entry is WritableEntry => entry.id === "bots.settings");
    expect(settings).toBeDefined();
    expect(settings!.current({ botId: "b-default", routerMode: false })).toEqual({ botId: "b-default", routerMode: true });
    expect(settings!.current({ botId: "b-off", routerMode: true })).toEqual({ botId: "b-off", routerMode: false });
    expect(settings!.describe?.({ botId: "b-default", routerMode: false })).toEqual({ change: "b-default: parallel task routing (Router + Worker mode) off" });
    expect(settings!.describe?.({ botId: "b-off", routerMode: true })).toEqual({ change: "b-off: parallel task routing (Router + Worker mode) on" });
    expect(settings!.value.safeParse({ botId: "b-default", routerMode: "on" }).success).toBe(false);
    expect(settings!.value.safeParse({ botId: "b-default", routerMode: false }).success).toBe(true);
    await expect(settings!.write({ botId: "b-default", routerMode: false })).resolves.toBeNull();
    expect(patchBot).toHaveBeenCalledWith("b-default", { routerMode: false });
  });

  it("authorizes routerMode on paired-device PATCH while rejecting client, member, and non-admin profile paths", () => {
    expect(pairedDeviceBotPatchViolation({ routerMode: true })).toBeNull();
    expect(pairedDeviceBotPatchViolation({ routerMode: false })).toBeNull();
    expect(clientBotPatchViolation({ routerMode: true })).toBe("routerMode");
    expect(memberBotPatchViolation({ routerMode: true }, "edit")).toBe("routerMode");
    expect(memberBotPatchViolation({ routerMode: true }, "chat")).toBe("routerMode");
    expect(memberBotPatchViolation({ routerMode: true }, "view")).toBe("routerMode");
    expect(adminOnlyBotSetting({ routerMode: true })).toBe("routerMode");

    const pairedReq = { headers: { "x-openmausbot-companion": "1" }, method: "PATCH" } as unknown as IncomingMessage;
    const loopbackAuth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone-1" };
    expect(fromPairedDevice(pairedReq, loopbackAuth)).toBe(true);
  });
});

describe("OpenAI Responses stateless encrypted reasoning", () => {
  it("always sets store: false and include reasoning.encrypted_content without mutating inputs", () => {
    const messages = Object.freeze([
      Object.freeze({ role: "system" as const, content: "Be concise." }),
      Object.freeze({ role: "user" as const, content: "Solve it." }),
    ]) as readonly OpenAIChatMessage[];
    const params = Object.freeze({ type: "object", properties: Object.freeze({ q: Object.freeze({ type: "string" }) }) });
    const tools = Object.freeze([
      Object.freeze({ type: "function" as const, function: Object.freeze({ name: "lookup", description: "Looks up data", parameters: params }) }),
    ]) as readonly ChatToolDefinition[];
    const replayed = Object.freeze([{ id: "rs_1", type: "reasoning", encrypted_content: "enc-payload" }]);

    const withEffort = responsesRequest({
      model: "gpt-6.1-sol", messages, tools, replay: () => undefined, summaries: true, effort: "high",
    });
    expect(withEffort).toMatchObject({
      store: false, stream: true, include: ["reasoning.encrypted_content"],
      instructions: "Be concise.", reasoning: { effort: "high", summary: "auto" },
    });
    expect(withEffort).not.toHaveProperty("previous_response_id");
    expect(withEffort).not.toHaveProperty("reasoning_effort");
    expect(withEffort).not.toHaveProperty("messages");

    const defaultTurn = responsesRequest({
      model: "gpt-6.1-sol", messages, tools, summaries: false,
      replay: (msg) => (msg.role === "user" ? [...replayed, { role: "user", content: "Solve it." }] : undefined),
    });
    expect(defaultTurn).toMatchObject({
      store: false, stream: true, include: ["reasoning.encrypted_content"],
      input: [...replayed, { role: "user", content: "Solve it." }],
    });
    expect(defaultTurn).not.toHaveProperty("reasoning");
    expect(messages[0]!.role).toBe("system");
    expect(tools[0]!.function.parameters).toBe(params);
  });
});

describe("bot-box proxy teardown and desktop-viewer handshake failure", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  it("destroys extra and res on premature upstream close, preserves clean responses, and guards destroyUpstreamOnClose", async () => {
    const answerPremature = Object.assign(new PassThrough({ autoDestroy: false }), { complete: false });
    const extraPremature = new PassThrough({ autoDestroy: false });
    const resPremature = new PassThrough({ autoDestroy: false });
    pipeUpstreamAnswer(answerPremature as unknown as IncomingMessage, resPremature as unknown as ServerResponse, extraPremature);
    answerPremature.write("partial");
    const prematureClosed = once(answerPremature, "close");
    answerPremature.destroy();
    await prematureClosed;
    expect(extraPremature.destroyed).toBe(true);
    expect(resPremature.destroyed).toBe(true);

    const answerClean = Object.assign(new PassThrough({ autoDestroy: false }), { complete: true });
    const extraClean = new PassThrough({ autoDestroy: false });
    const resClean = new PassThrough({ autoDestroy: false });
    const chunks: Buffer[] = [];
    resClean.on("data", (chunk: Buffer) => chunks.push(chunk));
    pipeUpstreamAnswer(answerClean as unknown as IncomingMessage, resClean as unknown as ServerResponse, extraClean);
    const cleanFinished = once(resClean, "finish");
    answerClean.end("complete-body");
    await cleanFinished;
    const cleanClosed = once(answerClean, "close");
    answerClean.destroy();
    await cleanClosed;
    expect(Buffer.concat(chunks).toString("utf8")).toBe("complete-body");
    expect(resClean.writableFinished).toBe(true);
    expect(resClean.destroyed).toBe(false);
    expect(extraClean.destroyed).toBe(false);

    const resAborted = new PassThrough({ autoDestroy: false });
    const upstreamAborted = new PassThrough({ autoDestroy: false });
    destroyUpstreamOnClose(resAborted as unknown as ServerResponse, upstreamAborted as unknown as ClientRequest);
    const abortedClosed = once(resAborted, "close");
    resAborted.destroy();
    await abortedClosed;
    expect(upstreamAborted.destroyed).toBe(true);

    const resFinished = new PassThrough({ autoDestroy: false });
    const upstreamFinished = new PassThrough({ autoDestroy: false });
    destroyUpstreamOnClose(resFinished as unknown as ServerResponse, upstreamFinished as unknown as ClientRequest);
    const finishedDone = once(resFinished, "finish");
    resFinished.end();
    await finishedDone;
    const finishedClosed = once(resFinished, "close");
    resFinished.destroy();
    await finishedClosed;
    expect(upstreamFinished.destroyed).toBe(false);
  });

  it.each(["error", "timeout"] as const)("releases retain() once and returns 502 on pre-upgrade %s without leaking timers", async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), "omb-t116-viewer-"));
    const sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
    const admin = sessions.issue({ label: "Mac", scopes: ["admin", "client"] });
    const sockets = new Set<Duplex>();

    let upstreamPort: number;
    let upstream: Server | undefined;
    if (mode === "error") {
      const dead = createServer(() => {});
      await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
      upstreamPort = (dead.address() as { port: number }).port;
      await new Promise<void>((resolve) => dead.close(() => resolve()));
    } else {
      upstream = createServer((_req, res) => res.writeHead(404).end());
      upstream.on("upgrade", (_req, sock) => { sockets.add(sock); });
      await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", resolve));
      upstreamPort = (upstream.address() as { port: number }).port;
    }

    const releaseSpy = vi.fn();
    const retainSpy = vi.fn(() => releaseSpy);
    const viewer = createDesktopViewer({
      timing: { handshakeMs: 40, recheckMs: 500 },
      target: (id) => id === "vps/bot-1"
        ? { key: "vps/bot-1", resolve: async () => ({ port: upstreamPort, password: "pw", retain: retainSpy }) }
        : undefined,
      live: (auth) => auth.kind === "loopback" || sessions.isLive(auth.session.id),
    });
    const handle = async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url!, "http://localhost");
      const gate = resolveRequestAuth(req, { sessions, cookieName: "sid", url, streamPath: "/api/events", loopbackTrust: "service" });
      if (!gate.auth) return json(res, gate.status, { error: gate.error });
      await viewer.route({ req, res, url, path: url.pathname, method: req.method!, auth: gate.auth, json, readBody });
    };
    const app = createServer((req, res) => void handle(req, res));
    viewer.attach(app, handle);
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    const appPort = (app.address() as { port: number }).port;

    cleanups.push(async () => {
      viewer.closeAll();
      for (const sock of sockets) sock.destroy();
      await Promise.all([app, ...(upstream ? [upstream] : [])].map((srv) => new Promise<void>((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections();
      })));
      rmSync(dir, { recursive: true, force: true });
    });

    const raw = new Socket();
    sockets.add(raw);
    await new Promise<void>((resolve, reject) => {
      raw.once("error", reject);
      raw.connect(appPort, "127.0.0.1", () => { raw.off("error", reject); resolve(); });
    });
    const got502 = new Promise<string>((resolve) => {
      let buf = "";
      raw.on("data", (chunk: Buffer) => { buf += chunk.toString("latin1"); if (buf.includes(" 502 ")) resolve(buf); });
    });
    raw.write(
      `GET /api/desktop-viewer/vps/bot-1/websockify HTTP/1.1\r\nHost: workspace.example\r\nOrigin: https://workspace.example\r\n`
        + `X-Forwarded-Proto: https\r\nCookie: sid=${admin.token}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    expect(await got502).toContain("HTTP/1.1 502");
    expect(retainSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy).toHaveBeenCalledTimes(1);

    const closed = once(raw, "close");
    raw.destroy();
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(releaseSpy).toHaveBeenCalledTimes(1);
  });
});
