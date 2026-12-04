import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { burstRow, openBurstStore, sampleOf, type BurstStore } from "./store.ts";

const tempDirs: string[] = [];
const openStores: BurstStore[] = [];

function makeTempDir(prefix = "omb-burst-store-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackStore(store: BurstStore): BurstStore {
  openStores.push(store);
  return store;
}

function makeBurstInput(overrides: Partial<Parameters<BurstStore["create"]>[0]> = {}): Parameters<BurstStore["create"]>[0] {
  return {
    id: "burst-1",
    botId: "bot-a",
    threadId: "thread-a",
    task: "Summarize files",
    instructions: "Be concise",
    model: { instanceId: "inst-1", modelId: "model-1" },
    modelName: "Model One",
    requested: 3,
    createdAt: 1_000,
    items: ["Item zero", "Item one", "Item two"],
    ...overrides,
  };
}

afterEach(() => {
  for (const store of openStores.splice(0)) {
    try { store.close(); } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("sampleOf & burstRow helpers", () => {
  it("normalizes whitespace, truncates titles over 80 chars with an ellipsis, and limits samples to 5 items", () => {
    const longItem = `   ${"a".repeat(95)}   `;
    const samples = sampleOf([
      "  first\n\tline  ",
      longItem,
      "third",
      "fourth",
      "fifth",
      "sixth-omitted",
    ]);
    expect(samples).toHaveLength(5);
    expect(samples[0]).toBe("first line");
    expect(samples[1]!.length).toBe(80);
    expect(samples[1]!.endsWith("…")).toBe(true);
    expect(samples[4]).toBe("fifth");
  });

  it("projects BurstChild into BurstChildRow omitting unset optional fields", () => {
    expect(burstRow({
      burstId: "b1",
      seq: 0,
      item: "raw",
      title: "Title",
      status: "queued",
      attempts: 0,
    })).toEqual({ seq: 0, title: "Title", status: "queued" });

    expect(burstRow({
      burstId: "b1",
      seq: 2,
      item: "raw",
      title: "Title 2",
      status: "failed",
      attempts: 1,
      threadId: "th-2",
      error: "boom",
      result: "ignored-in-row",
    })).toEqual({ seq: 2, title: "Title 2", status: "failed", threadId: "th-2", error: "boom" });
  });
});

describe("openBurstStore lifecycle, persistence, and count invariants", () => {
  it("persists bursts and children to disk with 0600 permissions and survives reopen", () => {
    const dir = makeTempDir();
    const store1 = trackStore(openBurstStore(dir));
    const dbPath = join(dir, "bursts.db");
    if (process.platform !== "win32") {
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    }

    const created = store1.create(makeBurstInput({ id: "b-disk", items: ["Alpha", "Beta"], requested: 5 }));
    expect(created.phase).toBe("preview");
    expect(created.counts).toEqual({ queued: 2, running: 0, done: 0, failed: 0, cancelled: 0 });
    expect(created.sample).toEqual(["Alpha", "Beta"]);

    store1.update("b-disk", { phase: "running", cardMessageId: "msg-1", mergeRestarts: 1 });
    const first = store1.takeQueued("b-disk")!;
    expect(first).toMatchObject({ seq: 0, status: "running", attempts: 1 });
    store1.setThread("b-disk", 0, "child-thread-0");
    store1.settle("b-disk", 0, "done", { result: "ok-0" });
    store1.close();
    openStores.pop();

    const store2 = trackStore(openBurstStore(dir));
    const loaded = store2.get("b-disk");
    expect(loaded).toMatchObject({
      id: "b-disk",
      phase: "running",
      cardMessageId: "msg-1",
      mergeRestarts: 1,
      counts: { queued: 1, running: 0, done: 1, failed: 0, cancelled: 0 },
    });
    expect(store2.child("b-disk", 0)).toMatchObject({
      seq: 0,
      status: "done",
      attempts: 1,
      threadId: "child-thread-0",
      result: "ok-0",
    });
    expect(store2.children("b-disk").map((c) => c.seq)).toEqual([0, 1]);
  });

  it("maintains accurate counts across takeQueued, settle, requeue, requeueRunning, requeueFailed, and cancelQueued", () => {
    const store = trackStore(openBurstStore(":memory:"));
    store.create(makeBurstInput({ id: "b1", items: ["One", "Two", "Three", "Four"] }));

    // Take 0, 1, 2 -> 3 running, 1 queued
    const c0 = store.takeQueued("b1")!;
    const c1 = store.takeQueued("b1")!;
    const c2 = store.takeQueued("b1")!;
    expect([c0.seq, c1.seq, c2.seq]).toEqual([0, 1, 2]);
    expect(store.get("b1")?.counts).toEqual({ queued: 1, running: 3, done: 0, failed: 0, cancelled: 0 });

    // Settle c0 as done, c1 as failed; non-running settle is a no-op
    expect(store.settle("b1", 0, "done", { result: "r0" })?.status).toBe("done");
    expect(store.settle("b1", 0, "failed", { error: "late" })).toBeUndefined();
    expect(store.settle("b1", 3, "done", { result: "not-running" })).toBeUndefined();
    expect(store.settle("b1", 1, "failed", { error: "err-1" })?.error).toBe("err-1");
    expect(store.get("b1")?.counts).toEqual({ queued: 1, running: 1, done: 1, failed: 1, cancelled: 0 });

    // requeueRunning increments restarts; exceeding maxRestarts transitions to failed with stopped reason
    const kept1 = store.requeueRunning("b1", 1, "cut too many times");
    expect(kept1.map((c) => [c.seq, c.restarts])).toEqual([[2, 1]]);
    expect(store.child("b1", 2)).toMatchObject({ status: "queued", restarts: 1 });
    expect(store.get("b1")?.counts).toEqual({ queued: 2, running: 0, done: 1, failed: 1, cancelled: 0 });

    // Take c2 again and hit maxRestarts=1 -> restarts becomes 2 > 1 -> failed
    expect(store.takeQueued("b1")?.seq).toBe(2);
    const kept2 = store.requeueRunning("b1", 1, "restart limit hit");
    expect(kept2).toEqual([]);
    expect(store.child("b1", 2)).toMatchObject({ status: "failed", restarts: 2, error: "restart limit hit" });
    expect(store.get("b1")?.counts).toEqual({ queued: 1, running: 0, done: 1, failed: 2, cancelled: 0 });

    // requeueFailed returns failed children to queued and clears error/result
    const retried = store.requeueFailed("b1");
    expect(retried.map((c) => c.seq)).toEqual([1, 2]);
    expect(store.child("b1", 1)?.error).toBeUndefined();
    expect(store.child("b1", 2)?.error).toBeUndefined();
    expect(store.childrenIn("b1", "queued").map((c) => c.seq)).toEqual([1, 2, 3]);
    expect(store.get("b1")?.counts).toEqual({ queued: 3, running: 0, done: 1, failed: 0, cancelled: 0 });

    // Explicit single requeue from running -> queued
    expect(store.takeQueued("b1")?.seq).toBe(1);
    expect(store.requeue("b1", 1)?.status).toBe("queued");

    // cancelQueued moves all queued children to cancelled
    const cancelled = store.cancelQueued("b1");
    expect(cancelled.map((c) => c.seq)).toEqual([1, 2, 3]);
    expect(store.takeQueued("b1")).toBeUndefined();
    expect(store.get("b1")?.counts).toEqual({ queued: 0, running: 0, done: 1, failed: 0, cancelled: 3 });
  });

  it("replaces preview plan atomically and returns undefined for missing bursts", () => {
    const store = trackStore(openBurstStore(":memory:"));
    store.create(makeBurstInput({ id: "b-plan", items: ["Old 1", "Old 2"], requested: 2 }));

    const replaced = store.replacePlan("b-plan", {
      instructions: "Updated instructions",
      items: ["New A", "New B", "New C"],
      requested: 10,
    });
    expect(replaced).toMatchObject({
      instructions: "Updated instructions",
      requested: 10,
      sample: ["New A", "New B", "New C"],
      counts: { queued: 3, running: 0, done: 0, failed: 0, cancelled: 0 },
    });
    expect(store.children("b-plan").map((c) => c.item)).toEqual(["New A", "New B", "New C"]);

    // Updating only instructions keeps existing children intact
    const instrOnly = store.replacePlan("b-plan", { instructions: "Only text" });
    expect(instrOnly?.instructions).toBe("Only text");
    expect(store.children("b-plan")).toHaveLength(3);

    // Missing burst IDs fail safely without mutating state
    expect(store.get("missing")).toBeUndefined();
    expect(store.child("missing", 0)).toBeUndefined();
    expect(store.update("missing", { phase: "done" })).toBeUndefined();
    expect(store.replacePlan("missing", { instructions: "x" })).toBeUndefined();
    expect(store.takeQueued("missing")).toBeUndefined();
    expect(store.requeue("missing", 0)).toBeUndefined();
    expect(store.requeueRunning("missing")).toEqual([]);
    expect(store.requeueFailed("missing")).toEqual([]);
    expect(store.cancelQueued("missing")).toEqual([]);
    expect(() => store.setThread("missing", 0, "t")).not.toThrow();
  });

  it("isolates multiple bursts, lists only active bursts in createdAt order, and prunes only old done/cancelled bursts", () => {
    const store = trackStore(openBurstStore(":memory:"));
    store.create(makeBurstInput({ id: "old-done", createdAt: 100, items: ["a"] }));
    store.update("old-done", { phase: "done" });

    store.create(makeBurstInput({ id: "old-cancelled", createdAt: 200, items: ["b"] }));
    store.update("old-cancelled", { phase: "cancelled" });

    store.create(makeBurstInput({ id: "old-running", createdAt: 150, items: ["c", "d"] }));
    store.update("old-running", { phase: "running" });

    store.create(makeBurstInput({ id: "old-merging", createdAt: 50, items: ["e"] }));
    store.update("old-merging", { phase: "merging" });

    store.create(makeBurstInput({ id: "recent-done", createdAt: 500, items: ["f"] }));
    store.update("recent-done", { phase: "done" });

    store.create(makeBurstInput({ id: "preview-only", createdAt: 10, items: ["g"] }));

    // active() returns only running and merging sorted by createdAt ascending
    expect(store.active().map((b) => b.id)).toEqual(["old-merging", "old-running"]);

    // State isolation: taking a child from old-running does not touch old-merging
    expect(store.takeQueued("old-running")?.item).toBe("c");
    expect(store.get("old-running")?.counts.running).toBe(1);
    expect(store.get("old-merging")?.counts.queued).toBe(1);

    // prune(300) deletes old-done and old-cancelled (plus their children), preserving active, preview, and recent-done
    expect(store.prune(300)).toBe(2);
    expect(store.get("old-done")).toBeUndefined();
    expect(store.children("old-done")).toEqual([]);
    expect(store.get("old-cancelled")).toBeUndefined();
    expect(store.children("old-cancelled")).toEqual([]);
    expect(store.get("old-running")).toBeDefined();
    expect(store.get("old-merging")).toBeDefined();
    expect(store.get("recent-done")).toBeDefined();
    expect(store.get("preview-only")).toBeDefined();
  });

  it("rolls back failed duplicate burst creation and surfaces corrupt stored JSON without corrupting unrelated rows", () => {
    const dir = makeTempDir();
    const store = trackStore(openBurstStore(dir));
    store.create(makeBurstInput({ id: "dup", items: ["x", "y"] }));
    expect(() => store.create(makeBurstInput({ id: "dup", items: ["z"] }))).toThrow();
    // Original burst and children remain intact after rolled-back transaction
    expect(store.children("dup").map((c) => c.item)).toEqual(["x", "y"]);

    // Inject corrupt JSON directly into another row and confirm unaffected bursts still work
    const rawDb = new DatabaseSync(join(dir, "bursts.db"));
    try {
      rawDb.prepare("INSERT INTO bursts (id, json, phase, created_at) VALUES (?, ?, ?, ?)").run("corrupt", "{bad-json", "running", 999);
    } finally {
      rawDb.close();
    }
    expect(() => store.get("corrupt")).toThrow(SyntaxError);
    expect(store.get("dup")?.id).toBe("dup");
  });
});
