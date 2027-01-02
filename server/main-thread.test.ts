import { describe, expect, it } from "vitest";

import { mainThread, oldestThread, wasOldestThread, withMainThreadTitle, withoutMainThreadFolder } from "./main-thread.ts";

const first = { threadId: "first", createdAt: 1 };
const later = { threadId: "later", createdAt: 2 };
const latest = { threadId: "latest", createdAt: 3 };

describe("a bot's main thread", () => {
  it("is the open thread a person last wrote in, wherever the selection is", () => {
    const tasks = [{ ...latest, askedAt: 10 }, { ...later, askedAt: 30 }, { ...first, askedAt: 20 }];
    expect(mainThread(tasks, "first")).toBe("later");
    expect(mainThread(tasks)).toBe("later");
  });

  it("is the thread the person chose while it is open, else the usual pick", () => {
    const tasks = [{ ...latest, askedAt: 10 }, { ...later, askedAt: 30 }, { ...first, askedAt: 20 }];
    expect(mainThread(tasks, "later", "first")).toBe("first");
    expect(mainThread([{ ...latest, archivedAt: 5 }, { ...later, askedAt: 30 }], "later", "latest")).toBe("later");
    expect(mainThread([{ ...latest, routineRunId: "run" }, later], "later", "latest")).toBe("later");
    expect(mainThread(tasks, "later", "deleted")).toBe("later");
  });

  it("is never a routine run or an archived thread, however recently written in", () => {
    const tasks = [
      { ...latest, askedAt: 50, routineRunId: "run" },
      { ...later, askedAt: 40, archivedAt: 41 },
      { ...first, askedAt: 10 },
    ];
    expect(mainThread(tasks, "later")).toBe("first");
  });

  it("is the selected thread before anyone writes, while that is an open conversation", () => {
    expect(mainThread([latest, later, first], "later")).toBe("later");
    expect(mainThread([latest, { ...later, archivedAt: 5 }, first], "later")).toBe("first");
    expect(mainThread([{ ...latest, routineRunId: "run" }, later, first], "latest")).toBe("first");
    expect(mainThread([latest, later, first], "deleted")).toBe("first");
  });

  it("is the oldest archived thread when every thread is archived, and nothing without threads", () => {
    expect(mainThread([{ ...latest, archivedAt: 9, askedAt: 9 }, { ...later, archivedAt: 8 }], "latest")).toBe("later");
    expect(mainThread([{ ...first, routineRunId: "run" }])).toBeUndefined();
    expect(mainThread([])).toBeUndefined();
  });

  it("never lets a bot-spawned child or delegated work thread hijack the main thread when a person replies in it", () => {
    const daily = {
      ...later,
      askedAt: 20,
      openedBy: { botId: "peer-bot", threadId: "peer-thread" },
    };
    const selfChild = {
      ...latest,
      askedAt: 50,
      openedBy: { botId: "mausbot", threadId: "later" },
    };
    expect(mainThread([first, daily, selfChild], "latest", undefined, "mausbot")).toBe("later");
    // Even without botId, a child thread whose parent is another open thread on this bot stays a side thread.
    expect(mainThread([first, daily, selfChild], "latest")).toBe("later");
    // Delegated teammate work threads never steal mainThreadId from an open primary thread either.
    const work = {
      ...latest,
      askedAt: 60,
      openedBy: { botId: "peer-bot", threadId: "peer-thread", kind: "work" },
    };
    expect(mainThread([first, work], "latest", undefined, "mausbot")).toBe("first");
    // Explicit user pin (mainThreadChoice) still overrides.
    expect(mainThread([first, daily, selfChild], "latest", "latest", "mausbot")).toBe("latest");
    // When every open thread is a side thread, fall back safely instead of returning undefined.
    const onlyWork = {
      ...latest,
      askedAt: 60,
      openedBy: { botId: "mausbot", threadId: "archived-parent", kind: "work" },
    };
    expect(mainThread([onlyWork], "latest", undefined, "mausbot")).toBe("latest");
  });
});

describe("the oldest thread", () => {
  it("is the oldest open conversation, else the oldest archived one, never a routine run", () => {
    expect(oldestThread([latest, later, { ...first, routineRunId: "run" }])).toBe("later");
    expect(oldestThread([latest, { ...first, archivedAt: 4 }])).toBe("latest");
    expect(oldestThread([{ ...latest, archivedAt: 6 }, { ...later, archivedAt: 5 }])).toBe("later");
  });
});

describe("a thread saved on a routine as the oldest one", () => {
  it("is a conversation no open thread is older than, open still or archived since", () => {
    expect(wasOldestThread([latest, later, first], "first")).toBe(true);
    expect(wasOldestThread([latest, later, { ...first, archivedAt: 9 }], "first")).toBe(true);
    expect(wasOldestThread([latest, { ...later, archivedAt: 9 }, { ...first, archivedAt: 8 }], "later")).toBe(true);
    expect(wasOldestThread([latest, later, first], "later")).toBe(false);
    expect(wasOldestThread([latest, { ...later, archivedAt: 9 }, first], "later")).toBe(false);
    expect(wasOldestThread([latest, later, { ...first, routineRunId: "run" }], "later")).toBe(true);
    expect(wasOldestThread([latest, { ...later, routineRunId: "run" }], "later")).toBe(false);
    expect(wasOldestThread([latest, later], "deleted")).toBe(false);
  });
});

describe("the main thread's title on the wire", () => {
  const titled = (title: string, extra: object = {}) => ({ threadId: "main", title, ...extra });
  const shown = (task: ReturnType<typeof titled>, main = "main") => withMainThreadTitle([task], main)[0].title;

  it("is Main, not the first message or a generated title", () => {
    expect(shown(titled("hey there, good morning", { titleMode: "automatic", titleFromFirstMessage: true }))).toBe("Main");
    expect(shown(titled("Weekly planning", { titleMode: "automatic" }))).toBe("Main");
    expect(shown(titled("New thread"))).toBe("Main");
    expect(shown(titled("hey there", { titleFromFirstMessage: true }))).toBe("Main");
  });

  it("keeps a name a person gave it, and every other thread's title", () => {
    expect(shown(titled("My plans", { titleMode: "manual" }))).toBe("My plans");
    expect(shown(titled("Named before title modes"))).toBe("Named before title modes");
    expect(shown(titled("plan my week", { titleMode: "automatic" }), "other")).toBe("plan my week");
    expect(withMainThreadTitle([titled("New thread")], undefined)[0].title).toBe("New thread");
  });
});

describe("withoutMainThreadFolder", () => {
  it("strips any legacy projectId from the main thread while keeping other threads in their folders", () => {
    const tasks = [
      { threadId: "main", title: "Main", projectId: "folder-1" },
      { threadId: "other", title: "Other", projectId: "folder-1" },
      { threadId: "plain", title: "Plain" },
    ];
    expect(withoutMainThreadFolder(tasks, "main")).toEqual([
      { threadId: "main", title: "Main" },
      { threadId: "other", title: "Other", projectId: "folder-1" },
      { threadId: "plain", title: "Plain" },
    ]);
    expect(withoutMainThreadFolder(tasks, undefined)).toEqual(tasks);
  });
});
