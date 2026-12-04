// Multi-responder room rounds (@everyone, multi-@mention, and default everyone)
// run members in parallel by default when turnsPerMember === 1, without blocking
// free members on a teammate busy elsewhere.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { handleToolCall, request } from "../scripts/mcp-server.ts";
import { openSse } from "./testing/sse.ts";

describe.skipIf(process.platform === "win32")("parallel room rounds", () => {
  it("runs @everyone responders concurrently and reports running members without waitingFor chains", async () => {
    const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
    const env = { OPENMAUSBOT_URL: session.info.url };
    const cli = (...args: string[]) => runControlOmb(args, { env }) as Promise<any>;
    const api = (path: string, body?: unknown, method = "POST") =>
      request(path, body === undefined ? {} : { method, headers: { Origin: session.info.url }, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
    const tool = (name: string, args: Record<string, unknown>) =>
      handleToolCall(name, args, (path, options) => request(path, options, session.info.url)) as Promise<any>;
    const events = await openSse(`${session.info.url}/api/events`, { Origin: session.info.url });
    try {
      const alpha = (await cli("new-bot", "--name", "Alpha", "--section", "A")).bot;
      const beta = (await cli("new-bot", "--name", "Beta", "--section", "A")).bot;
      const gamma = (await cli("new-bot", "--name", "Gamma", "--section", "A")).bot;
      const room = (await tool("create_channel", { name: "All Hands", member_ids: [alpha.id, beta.id, gamma.id] })).channel;
      const planPath = join(session.info.dataDir, "room-plan.json");
      const file = (name: string) => join(session.info.dataDir, name);
      writeFileSync(planPath, JSON.stringify({
        [alpha.id]: { reply: "Alpha status clear", gateFile: file("alpha.gate"), readyFile: file("alpha.ready") },
        [beta.id]: { reply: "Beta status clear", gateFile: file("beta.gate"), readyFile: file("beta.ready") },
        [gamma.id]: { reply: "Gamma status clear", gateFile: file("gamma.gate"), readyFile: file("gamma.ready") },
      }));

      await cli("send-channel", "--channel", room.id, "--text", "@everyone status check");
      // All three members must reach their turn gate at the same time — proving true concurrent dispatch.
      await expect.poll(
        () => existsSync(file("alpha.ready")) && existsSync(file("beta.ready")) && existsSync(file("gamma.ready")),
        { timeout: 30_000 },
      ).toBe(true);

      const state = await api("/api/bots?messages=0", undefined, "GET");
      const currentRoom = state.groups.find((g: any) => g.id === room.id);
      const running = (currentRoom.queue ?? []).filter((entry: any) => entry.state === "running");
      expect(running.map((entry: any) => entry.botId).sort()).toEqual([alpha.id, beta.id, gamma.id].sort());
      expect((currentRoom.queue ?? []).every((entry: any) => !entry.waitingForBotId)).toBe(true);

      writeFileSync(file("alpha.gate"), "go");
      writeFileSync(file("beta.gate"), "go");
      writeFileSync(file("gamma.gate"), "go");
      expect((await cli("wait", "--channel", room.id, "--timeout", "45")).status).toBe("settled");

      const messages = (await api(`/api/threads/${room.activeTaskId}/messages`, undefined, "GET")).messages;
      const botReplies = messages.filter((m: any) => m.role === "bot" && m.kind === "text");
      expect(botReplies.map((m: any) => m.text).sort()).toEqual([
        "Alpha status clear",
        "Beta status clear",
        "Gamma status clear",
      ]);
      await events.until(
        (frame) => frame.kind === "group" && frame.group?.id === room.id && Array.isArray(frame.group.queue) && frame.group.queue.length === 0,
        15_000,
      );
    } finally {
      events.close();
      await session.close();
    }
  }, 90_000);

  it("lets free @everyone members reply immediately while one busy member waits elsewhere, and supports per-member hold + room interrupt", async () => {
    const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
    const env = { OPENMAUSBOT_URL: session.info.url };
    const cli = (...args: string[]) => runControlOmb(args, { env }) as Promise<any>;
    const api = (path: string, body?: unknown, method = "POST") =>
      request(path, body === undefined ? {} : { method, headers: { Origin: session.info.url }, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
    const tool = (name: string, args: Record<string, unknown>) =>
      handleToolCall(name, args, (path, options) => request(path, options, session.info.url)) as Promise<any>;
    try {
      const busy = (await cli("new-bot", "--name", "Busy", "--section", "A")).bot;
      const fast = (await cli("new-bot", "--name", "Fast", "--section", "A")).bot;
      const steady = (await cli("new-bot", "--name", "Steady", "--section", "A")).bot;
      const room = (await tool("create_channel", { name: "Standup", member_ids: [busy.id, fast.id, steady.id] })).channel;
      const planPath = join(session.info.dataDir, "room-plan.json");
      const file = (name: string) => join(session.info.dataDir, name);
      writeFileSync(planPath, JSON.stringify({
        [busy.id]: { turns: [
          { reply: "Direct done", gateFile: file("direct.gate"), readyFile: file("direct.ready") },
          { reply: "Busy room reply" },
        ] },
        [fast.id]: { reply: "Fast room reply" },
        [steady.id]: { reply: "Steady room reply", gateFile: file("steady.gate"), readyFile: file("steady.ready") },
      }));

      // Keep Busy occupied in its own 1:1 thread.
      await cli("send", "--bot", busy.id, "--text", "Hold this direct turn");
      await expect.poll(() => existsSync(file("direct.ready")), { timeout: 30_000 }).toBe(true);

      await cli("send-channel", "--channel", room.id, "--text", "@everyone report in");

      // Fast finishes and Steady starts even while Busy is still blocked in its 1:1.
      await expect.poll(async () => {
        const messages = (await api(`/api/threads/${room.activeTaskId}/messages`, undefined, "GET")).messages;
        return {
          fastDone: messages.some((m: any) => m.role === "bot" && m.kind === "text" && m.text === "Fast room reply"),
          steadyReady: existsSync(file("steady.ready")),
        };
      }, { timeout: 30_000 }).toEqual({ fastDone: true, steadyReady: true });

      // Busy's queue entry points to its 1:1 without claiming it waits on another room member.
      const midState = await api("/api/bots?messages=0", undefined, "GET");
      const midRoom = midState.groups.find((g: any) => g.id === room.id);
      const busyEntry = (midRoom.queue ?? []).find((entry: any) => entry.botId === busy.id);
      expect(busyEntry).toMatchObject({ state: "queued", busyIn: { threadId: expect.any(String) } });
      expect(busyEntry.waitingForBotId).toBeUndefined();

      // Release Busy's direct turn and Steady's gate — both finish cleanly.
      writeFileSync(file("direct.gate"), "go");
      writeFileSync(file("steady.gate"), "go");
      expect((await cli("wait", "--channel", room.id, "--timeout", "45")).status).toBe("settled");

      const finalMessages = (await api(`/api/threads/${room.activeTaskId}/messages`, undefined, "GET")).messages;
      expect(finalMessages.filter((m: any) => m.role === "bot" && m.kind === "text").map((m: any) => m.text).sort()).toEqual([
        "Busy room reply",
        "Fast room reply",
        "Steady room reply",
      ]);

      // Per-member hold stops only that bot while siblings continue, and room interrupt stops everyone left.
      writeFileSync(planPath, JSON.stringify({
        [busy.id]: { reply: "Busy round 2", gateFile: file("stop-a.gate"), readyFile: file("stop-a.ready") },
        [fast.id]: { reply: "Fast round 2", gateFile: file("stop-b.gate"), readyFile: file("stop-b.ready") },
        [steady.id]: { reply: "Steady round 2", gateFile: file("stop-c.gate"), readyFile: file("stop-c.ready") },
      }));
      await cli("send-channel", "--channel", room.id, "--text", "@everyone round two");
      await expect.poll(
        () => existsSync(file("stop-a.ready")) && existsSync(file("stop-b.ready")) && existsSync(file("stop-c.ready")),
        { timeout: 30_000 },
      ).toBe(true);
      await api(`/api/groups/${room.id}/holds`, { botId: fast.id, held: true });
      await expect.poll(async () => {
        const mid = await api("/api/bots?messages=0", undefined, "GET");
        return {
          fastBusy: mid.bots.find((b: any) => b.id === fast.id)?.busy,
          busyBusy: mid.bots.find((b: any) => b.id === busy.id)?.busy,
          steadyBusy: mid.bots.find((b: any) => b.id === steady.id)?.busy,
        };
      }, { timeout: 20_000 }).toEqual({ fastBusy: false, busyBusy: true, steadyBusy: true });

      const stopRes = await api(`/api/groups/${room.id}/interrupt`, { threadId: room.activeTaskId });
      expect(stopRes).toMatchObject({ ok: true });
      await expect.poll(async () => {
        const after = await api("/api/bots?messages=0", undefined, "GET");
        const g = after.groups.find((candidate: any) => candidate.id === room.id);
        return {
          working: g?.working,
          busyBots: after.bots.filter((b: any) => [busy.id, fast.id, steady.id].includes(b.id) && b.busy).map((b: any) => b.name),
          queue: g?.queue,
          busyBotId: g?.busyBotId,
        };
      }, { timeout: 20_000 }).toEqual({ working: false, busyBots: [], queue: [], busyBotId: null });
    } finally {
      await session.close();
    }
  }, 120_000);
});
