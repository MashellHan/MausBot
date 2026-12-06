import { afterEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";

import type { RuntimeEvent } from "../shared/runtime-events.ts";
import type { AppConfig } from "./config.ts";
import { startSkillUsageHost } from "./host/skill-usage-host.ts";
import { installLibrarySkill, librarySkillFilePath, skillsLibraryRoot } from "./skill-library.ts";
import { skillUsageFor } from "./skill-usage.ts";
import type { Message, Store } from "./store.ts";

let unique = 0;
const nameFor = (prefix: string) => `${prefix}-${process.pid}-${(unique += 1)}`;
const created: string[] = [];

function installSkill(name: string): void {
  const installed = installLibrarySkill({
    name,
    instructions: `---\nname: ${name}\ndescription: ${name} skill\n---\nDo ${name}.`,
    source: "test",
    reviewState: "approved",
  });
  if ("error" in installed) throw new Error(installed.error);
  created.push(name);
}

afterEach(() => {
  for (const name of created.splice(0)) {
    rmSync(`${skillsLibraryRoot()}/skills/${name}`, { recursive: true, force: true });
  }
});

const CHAT = { botId: "chat-bot", threadId: "chat-thread" };
const ROUTINE = { botId: "routine-bot", threadId: "routine-run-thread" };
const HANDOFF = { botId: "teammate-bot", threadId: "handoff-thread" };

describe("skill use counts", () => {
  function usageHost() {
    const listeners: Array<(event: RuntimeEvent) => void> = [];
    const messages = new Map<string, Message[]>();
    const rooms = new Set<string>();
    const threadBots = new Map<string, string>();
    const store = {
      activePath: (threadId: string) => messages.get(threadId) ?? [],
      botByThread: (threadId: string) => (threadBots.has(threadId) ? { id: threadBots.get(threadId) } : undefined),
      groupByThread: (threadId: string) => (rooms.has(threadId) ? { id: "room" } : undefined),
    } as unknown as Pick<Store, "activePath" | "botByThread" | "groupByThread">;
    const usage = startSkillUsageHost({
      bus: { subscribe: (listener) => listeners.push(listener) },
      store, cfg: () => ({ features: { skillsLibrary: true } }) as AppConfig, ignore: () => false,
    });
    const finish = async (threadId: string, turnId: string, tools: Array<{ name: string; input: string; botId?: string }>) => {
      messages.set(threadId, tools.map((tool, index) => ({
        id: `${turnId}-${index}`, kind: "activity", turnId, tool: { name: tool.name, input: tool.input },
        ...(tool.botId ? { from: { botId: tool.botId } } : {}),
      }) as unknown as Message));
      for (const listener of listeners) listener({ type: "turn.completed", threadId, turnId } as RuntimeEvent);
      await new Promise((done) => setImmediate(done));
    };
    return { usage, finish, threadBots, rooms };
  }
  const readOf = (name: string) => ({ name: "Read", input: JSON.stringify({ file_path: librarySkillFilePath(name) }) });

  it("counts a library skill use once per bot per turn in a chat, a routine's thread and a hand-off in a room", async () => {
    const h = usageHost();
    const name = nameFor("counted");
    installSkill(name);
    h.threadBots.set(CHAT.threadId, CHAT.botId);
    h.threadBots.set(ROUTINE.threadId, ROUTINE.botId);
    h.rooms.add(HANDOFF.threadId);

    h.usage.ran({ name, ...CHAT });
    await h.finish(CHAT.threadId, "turn-1", [readOf(name)]);
    expect(skillUsageFor()[name]).toMatchObject({ uses: 1, lastBotId: CHAT.botId });

    h.usage.ran({ name, ...ROUTINE });
    h.usage.ran({ name, ...ROUTINE });
    await h.finish(ROUTINE.threadId, "turn-2", []);
    expect(skillUsageFor()[name]).toMatchObject({ uses: 2, lastBotId: ROUTINE.botId });

    h.usage.ran({ name, ...HANDOFF });
    await h.finish(HANDOFF.threadId, "turn-3", [{ ...readOf(name), botId: HANDOFF.botId }]);
    expect(skillUsageFor()[name]).toMatchObject({ uses: 3, lastBotId: HANDOFF.botId });

    await h.finish(CHAT.threadId, "turn-4", [readOf(name)]);
    expect(skillUsageFor()[name]).toMatchObject({ uses: 4, lastBotId: CHAT.botId });
  });
});
