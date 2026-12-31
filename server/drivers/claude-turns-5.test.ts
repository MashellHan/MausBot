// Claude turns on the fake CLI, part 5; the fixture is server/testing/claude-driver-turns.ts.
import { describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { connect, createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { NATIVE_DIR } from "../config.ts";
import { recordEvents } from "../testing/events.ts";
import { BACKGROUND_CALL_TIMEOUT_MS, BACKGROUND_SETTINGS, backgroundCallArgs } from "./claude-background.ts";
import { ClaudeDriver, permissionSocketPath } from "./claude.ts";
import { claudeCliSupports } from "./claude-cli-version.ts";
import * as localInject from "./local-inject.ts";
import { COLLISION_THREAD_IDS, answerQueue, connectSocket, useClaudeTurns } from "../testing/claude-driver-turns.ts";
describe("ClaudeDriver turns (fake CLI, part 5)", () => {
  const fx = useClaudeTurns();
  it("names the changed contract fields when a warm process is replaced", async () => {
    await fx.create();
    await fx.instance.adapter.sendTurn({
      threadId: "t-contract-diff",
      text: "one",
      integrations: { agents: { command: "node", args: ["agents"], env: {} } },
    });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const announced = (fx.recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await fx.instance.adapter.sendTurn({
      threadId: "t-contract-diff",
      text: "two",
      resumeCursor: announced,
    });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    // The native log flushes after the turn; poll for the close line instead of sleeping.
    const close = await new Promise<{ contractChanged?: string[] }>((resolve, reject) => {
      const deadline = Date.now() + 10_000;
      const log = join(NATIVE_DIR, "t-contract-diff.ndjson");
      const check = () => {
        if (Date.now() > deadline) return reject(new Error("contract-change close was never logged"));
        try {
          const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
          for (const line of lines) {
            let entry: { msg?: { close?: string; contractChanged?: string[] } };
            try {
              entry = JSON.parse(line);
            } catch {
              continue;
            }
            if (entry.msg?.close === "spawn contract changed" && entry.msg.contractChanged) return resolve(entry.msg);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") return reject(error);
        }
        setTimeout(check, 50);
      };
      check();
    });
    expect(close.contractChanged).toContain("mcpServers:-agents");
  }, 20_000);

  it.skipIf(process.platform === "win32")("stops a warm engine's whole tree before dispose returns: a server that exits leaves nothing running", async () => {
    const marker = join(fx.scratch, "background.pid");
    const saved = { bash: process.env.FAKE_CLAUDE_RUN_BASH, calls: process.env.FAKE_CLAUDE_TOOL_CALLS };
    // A tool call leaves a process behind in the engine's group, as a dev server or an MCP server does.
    process.env.FAKE_CLAUDE_RUN_BASH = "1";
    process.env.FAKE_CLAUDE_TOOL_CALLS = JSON.stringify([{ name: "Bash", input: { command: `"${process.execPath}" -e "setTimeout(() => {}, 60000)" >/dev/null 2>&1 & echo $! > "${marker}"` } }]);
    // An exited process its new parent has not collected yet still answers kill(pid, 0); on Linux it is gone once /proc
    // says Z or X, as stopCliTree counts it (procs.ts linuxGroupOnlyExited).
    const alive = (value: number) => {
      try { process.kill(value, 0); } catch { return false; }
      if (process.platform !== "linux") return true;
      try { const stat = readFileSync(`/proc/${value}/stat`, "utf8"); return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]!); } catch { return false; }
    };
    let left = 0;
    try {
      await fx.create();
      await fx.instance.adapter.sendTurn({ threadId: "t-dispose-tree", text: "one" });
      await fx.recorder.until((e) => e.type === "turn.completed");
      left = Number(readFileSync(marker, "utf8").trim());
      expect(alive(left)).toBe(true);
      await fx.instance.dispose();
      expect(alive(left)).toBe(false);
    } finally {
      if (left && alive(left)) process.kill(left, "SIGKILL");
      for (const [key, value] of [["FAKE_CLAUDE_RUN_BASH", saved.bash], ["FAKE_CLAUDE_TOOL_CALLS", saved.calls]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  }, 20_000);

  it("closes an idle session after the configured window", async () => {
    // Ten seconds is the floor. The clock runs as it does, but jumps the window once the turn is done, so the test
    // does not sit through it; then poll the native log for the close.
    process.env.OMB_CLAUDE_SESSION_IDLE_MIN_MS = "10000";
    process.env.OMB_CLAUDE_SESSION_IDLE_MS = "10000";
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await fx.create();
      await fx.instance.adapter.sendTurn({ threadId: "t-idle", text: "one" });
      await fx.recorder.until((e) => e.type === "turn.completed");
      process.env.FAKE_CLAUDE_DUMP = join(fx.scratch, "idle-dump.json");
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      vi.useRealTimers();
    }
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 20_000;
      const log = join(NATIVE_DIR, "t-idle.ndjson");
      const check = () => {
        if (Date.now() > deadline) return reject(new Error("idle close was never logged"));
        try {
          if (readFileSync(log, "utf8").includes('"close":"idle"')) return resolve();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") return reject(error);
        }
        setTimeout(check, 50);
      };
      check();
    });
    const announced = (fx.recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await fx.instance.adapter.sendTurn({ threadId: "t-idle", text: "two", resumeCursor: announced });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(JSON.parse(readFileSync(join(fx.scratch, "idle-dump.json"), "utf8")).argv).toContain("--resume");
  }, 30_000);

  it("an exit before result becomes runtime.error + failed turn", async () => {
    await fx.create("exit-early");
    await fx.instance.adapter.sendTurn({ threadId: "t-crash", text: "go" });
    const done = await fx.recorder.until((e) => e.type === "turn.completed");

    expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    const error = fx.recorder.events.find((e) => e.type === "runtime.error")!;
    expect(error.message).toContain("simulated crash");
  });

  it.skipIf(process.platform === "win32")("reports a CLI signal after streaming without resending the turn", async () => {
    await fx.create("signal-after-delta");
    const turn = await fx.instance.adapter.sendTurn({ threadId: "t-signaled", text: "go" });
    const done = await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turn.turnId);

    expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    expect(fx.recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", message: "claude exited SIGTERM before result" }));
    expect(fx.recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  });

  it("auto-retries transient exits, then completes with exactly one final message", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "2";
    process.env.FAKE_CLAUDE_STATE = join(fx.scratch, "launches");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    const dump = join(fx.scratch, "retry-images.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const image = Buffer.from([0x52, 0x49, 0x46, 0x46]);
    const imagePath = join(fx.scratch, "retry.webp");
    writeFileSync(imagePath, image);
    await fx.create();
    const dispatch = await fx.instance.adapter.sendTurn({
      threadId: "t-retry",
      text: "go",
      images: [{ path: imagePath, mime: "image/webp", bytes: image.length }],
    });

    const completed = await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === true);
    expect(completed.turnId).toBe(dispatch.turnId);
    const retries = fx.recorder.events.filter((e) => e.type === "turn.retrying");
    expect(retries.map((e) => e.attempt)).toEqual([1, 2]);
    expect(retries.every((e) => e.delayMs > 0 && typeof e.reason === "string")).toBe(true);
    const replies = fx.recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(replies).toHaveLength(1);
    expect(replies[0].turnId).toBe(dispatch.turnId);
    expect(JSON.parse(readFileSync(dump, "utf8")).prompt.message.content).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/webp", data: image.toString("base64") },
      },
      { type: "text", text: "go" },
    ]);
  }, 20_000);

  it("consumes a context reset once and resumes the replacement on a transient retry", async () => {
    const dump = join(fx.scratch, "reset-retry.json");
    const state = join(fx.scratch, "reset-retry-count");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_STATE = state;
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    writeFileSync(state, "1");
    await fx.create();
    const first = await fx.instance.adapter.sendTurn({ threadId: "t-reset-retry", text: "old history" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const oldSession = (fx.recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    writeFileSync(state, "0");
    const second = await fx.instance.adapter.sendTurn({
      threadId: "t-reset-retry", text: "replacement history", sessionReset: true, resumeCursor: oldSession,
    });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const sessionIds = fx.recorder.events.filter((e) => e.type === "session.started" && e.turnId === second.turnId)
      .map((e) => (e as { sessionId: string }).sessionId);
    expect(new Set(sessionIds).size).toBe(1);
    expect(sessionIds[0]).not.toBe(oldSession);
    const retried = JSON.parse(readFileSync(dump, "utf8"));
    expect(retried.argv).toContain("--resume");
    expect(retried.argv[retried.argv.indexOf("--resume") + 1]).toBe(sessionIds[0]);
    expect(retried.prompt.message.content).toBe("replacement history");
    expect(fx.recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === second.turnId))
      .toMatchObject([{ ok: true }]);
  });

  it("never sends a turn again once one of its model calls answered, even when the exit reads transient", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_ANSWERED_FAILS = "1";
    const state = join(fx.scratch, "launches-answered");
    process.env.FAKE_CLAUDE_STATE = state;
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await fx.create();
    await fx.instance.adapter.sendTurn({ threadId: "t-answered", text: "go" });

    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.filter((e) => e.type === "turn.retrying")).toEqual([]);
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toMatchObject([{ ok: false, stopReason: "exit_before_result" }]);
    expect(readFileSync(state, "utf8")).toBe("1");
  }, 20_000);

  it("stops retrying at the attempt cap and settles the turn as failed", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_STATE = join(fx.scratch, "launches-cap");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await fx.create();
    await fx.instance.adapter.sendTurn({ threadId: "t-cap", text: "go" });

    await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === false);
    const retries = fx.recorder.events.filter((e) => e.type === "turn.retrying");
    expect(retries.map((e) => e.attempt)).toEqual([1, 2]);
    expect(fx.recorder.events.some((e) => e.type === "runtime.error")).toBe(true);
  }, 20_000);

  it("keeps the second retained turn's prompt and ACK identity across a retry", async () => {
    const state = join(fx.scratch, "retained-launches");
    const dump = join(fx.scratch, "retained-retry.json");
    process.env.FAKE_CLAUDE_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_STATE = state;
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    process.env.FAKE_CLAUDE_DUMP = dump;
    writeFileSync(state, "1"); // first turn succeeds in the retained process
    await fx.create();
    const first = await fx.instance.adapter.sendTurn({ threadId: "t-retained-retry", text: "first request" });
    await fx.recorder.until(e => e.type === "turn.completed" && e.turnId === first.turnId);
    const firstPid = JSON.parse(readFileSync(dump, "utf8")).pid;
    writeFileSync(state, "0"); // second turn, same process, fails before output
    const second = await fx.instance.adapter.sendTurn({ threadId: "t-retained-retry", text: "second request" });
    expect(second.turnId).not.toBe(first.turnId);
    const retry = await fx.recorder.until(e => e.type === "turn.retrying");
    expect(retry.turnId).toBe(second.turnId);
    const completed = await fx.recorder.until(e => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(completed).toMatchObject({ ok: true });
    const recovered = JSON.parse(readFileSync(dump, "utf8"));
    expect(recovered.pid).not.toBe(firstPid);
    expect(recovered.prompt.message.content).toBe("second request");
    expect(fx.recorder.events.filter(e => e.type === "turn.completed")).toHaveLength(2);
  }, 20_000);

  it("gives a later turn on the same thread a fresh retry budget", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_STATE = join(fx.scratch, "launches-fresh-budget");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await fx.create();

    await fx.instance.adapter.sendTurn({ threadId: "t-fresh-budget", text: "one" });
    const firstDone = await fx.recorder.until((e) => e.type === "turn.completed");
    await fx.instance.adapter.sendTurn({ threadId: "t-fresh-budget", text: "two" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.eventId !== firstDone.eventId);

    expect(fx.recorder.events.filter((e) => e.type === "turn.retrying").map((e) => e.attempt)).toEqual([1, 2, 1, 2]);
  }, 20_000);

  it("never retries a terminal (auth-shaped) exit", async () => {
    await fx.create("exit-early"); // exit 3 with no transient vocabulary — terminal
    await fx.instance.adapter.sendTurn({ threadId: "t-terminal", text: "go" });

    await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === false);
    expect(fx.recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  }, 20_000);

  it("never retries after assistant text already streamed (duplicate-text hazard)", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_PARTIAL_FAILS = "1";
    process.env.FAKE_CLAUDE_STATE = join(fx.scratch, "launches-partial");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await fx.create();
    await fx.instance.adapter.sendTurn({ threadId: "t-partial", text: "go" });

    await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === false);
    expect(fx.recorder.events.some((e) => e.type === "content.delta" && e.streamKind === "assistant_text")).toBe(true);
    expect(fx.recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  }, 20_000);

  it("an interrupt during the retry backoff cancels cleanly without a zombie relaunch", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_STATE = join(fx.scratch, "launches-cancel");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "60"; // long backoff — we cancel inside it
    await fx.create();
    await fx.instance.adapter.sendTurn({ threadId: "t-cancel-backoff", text: "go" });

    await fx.recorder.until((e) => e.type === "turn.retrying");
    await fx.instance.adapter.interruptTurn("t-cancel-backoff");
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
    expect(fx.recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toHaveLength(0);
  }, 30_000);

  it("an interrupt during the relaunch window (after backoff, before the new process) still stops the turn", async () => {
    // A custom model routes through the local-model probe; holding it open keeps the relaunch window deterministic.
    const probe = vi.spyOn(localInject, "probeLocalInjects").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return [];
    });
    try {
      process.env.FAKE_CLAUDE_TRANSIENTS = "1";
      process.env.FAKE_CLAUDE_STATE = join(fx.scratch, "launches-relaunch-window");
      process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
      await fx.create("hang"); // a relaunched CLI would run until killed
      const threadId = "t-stop-relaunch-window";
      await fx.instance.adapter.sendTurn({ threadId, text: "go", model: "custom-slow-model" });
      await fx.recorder.until((e) => e.type === "turn.retrying");
      const deadline = Date.now() + 5_000;
      while (probe.mock.calls.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(probe.mock.calls.length).toBe(2);
      await fx.instance.adapter.interruptTurn(threadId);

      const done = await Promise.race([
        fx.recorder.until((e) => e.type === "turn.completed"),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
      ]);
      expect(done).toMatchObject({ ok: false, stopReason: "interrupted" });
      expect(fx.recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
      expect(fx.instance.adapter.hasSession(threadId)).toBe(false);
    } finally {
      probe.mockRestore();
    }
  }, 30_000);

  it("skips malformed protocol lines without losing the turn", async () => {
    await fx.create("malformed");
    await fx.instance.adapter.sendTurn({ threadId: "t-noise", text: "go" });
    const done = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
  });

  it("a missing binary surfaces as spawn_error, and snapshot says unavailable", async () => {
    fx.instance = await ClaudeDriver.create({
      instanceId: "claude-missing",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: join(fx.scratch, "does-not-exist"), permissionMode: "acceptEdits" },
    });
    fx.recorder = recordEvents(fx.instance.adapter);

    await fx.instance.adapter.sendTurn({ threadId: "t-missing", text: "go" });
    const done = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "spawn_error" });

    expect(await fx.instance.snapshot()).toMatchObject({ state: "unavailable" });
  });

  it("tags each ask with whether the CLI's own reviewer is running, read from init", async () => {
    // The CLI accepts `--permission-mode auto` for every model and silently runs Manual where auto is
    // unavailable (Haiku 4.5, Sonnet 4.5 on 2.1.266); only init's permissionMode says so.
    process.env.FAKE_CLAUDE_AUTO_UNAVAILABLE_MODELS = "claude-haiku-4-5";
    await fx.create("hang", {}, { permissionMode: "bypassPermissions" });
    const raise = async (threadId: string, id: string) => {
      const conn = connect(permissionSocketPath(threadId));
      await new Promise<void>((resolve, reject) => {
        conn.on("connect", resolve);
        conn.on("error", reject);
      });
      conn.write(JSON.stringify({ t: "ask", id, tool: "Bash", input: { command: "wc -l notes.md" } }) + "\n");
      const opened = await fx.recorder.until((e) => e.type === "request.opened" && e.requestId === id);
      conn.destroy();
      return opened;
    };

    await fx.instance.adapter.sendTurn({ threadId: "t-review-off", text: "go", approvalMode: "auto", model: "claude-haiku-4-5" });
    await fx.recorder.until((e) => e.type === "session.started" && e.threadId === "t-review-off");
    expect(await raise("t-review-off", "ask-off")).toMatchObject({ nativeReview: "inactive" });

    await fx.instance.adapter.sendTurn({ threadId: "t-review-on", text: "go", approvalMode: "auto", model: "claude-sonnet-5" });
    await fx.recorder.until((e) => e.type === "session.started" && e.threadId === "t-review-on");
    expect(await raise("t-review-on", "ask-on")).toMatchObject({ nativeReview: "active" });

    await fx.instance.adapter.sendTurn({ threadId: "t-review-ask", text: "go", approvalMode: "ask", model: "claude-haiku-4-5" });
    await fx.recorder.until((e) => e.type === "session.started" && e.threadId === "t-review-ask");
    expect(await raise("t-review-ask", "ask-ask")).toHaveProperty("nativeReview", undefined);
  });

  it("attaches exact native Bash command input with the launch directory only to shell permissions", async () => {
    await fx.create("hang");
    const threadId = "t-command-descriptor";
    await fx.instance.adapter.sendTurn({ threadId, text: "go", cwd: fx.scratch });
    const conn = await connectSocket(permissionSocketPath(threadId));
    const command = `printf '  ${"complete input ".repeat(30)}'\n  pwd  `;
    try {
      for (const [index, ask] of [
        { tool: "Bash", input: { command }, expected: { command, cwd: realpathSync(fx.scratch) } },
        { tool: "Bash", input: { command, dangerouslyDisableSandbox: true }, expected: { command, cwd: realpathSync(fx.scratch) } },
        { tool: "Bash", input: { command: ["echo", "do not join argv"] }, expected: undefined },
        { tool: "Bash", input: { description: "echo display only" }, expected: undefined },
        { tool: "mcp__shell__run", input: { command }, expected: undefined },
        { tool: "AskUserQuestion", kind: "question", input: { command, question: "Run this?" }, expected: undefined },
      ].entries()) {
        const id = `command-descriptor-${index}`;
        conn.write(JSON.stringify({ t: "ask", id, ...ask }) + "\n");
        const opened = await fx.recorder.until((event) => event.type === "request.opened" && event.requestId === id);
        expect(opened).toHaveProperty("command", ask.expected);
        if (ask.input.dangerouslyDisableSandbox === true) expect(opened).toHaveProperty("requiresExplicitApproval", true);
        await fx.instance.adapter.respondToRequest(threadId, id, { behavior: ask.kind === "question" ? "answer" : "deny", message: "No" });
      }
    } finally {
      conn.destroy();
    }
    await fx.instance.adapter.interruptTurn(threadId);
    await fx.recorder.until((event) => event.type === "turn.completed");
  });

  it("brokers a permission ask into request.opened and answers over the socket", async () => {
    await fx.create("hang", {}, { permissionMode: "bypassPermissions" });
    await fx.instance.adapter.sendTurn({
      threadId: "t-perm-abc",
      text: "go",
      approvalMode: "ask",
      integrations: {
        localComputer: {
          command: "/cua-driver",
          args: ["mcp"],
          env: {},
          platform: "linux",
          scope: "local-computer",
        },
      },
    });
    await fx.recorder.until((e) => e.type === "session.started");

    const conn = connect(permissionSocketPath("t-perm-abc"));
    const answered = new Promise<{ behavior: string }>((resolve) => {
      let buf = "";
      conn.on("data", (c) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
      });
    });
    await new Promise<void>((resolve, reject) => {
      conn.on("connect", resolve);
      conn.on("error", reject);
    });
    conn.write(JSON.stringify({ t: "ask", id: "ask-1", tool: "Bash", input: { command: "rm -rf scratch" } }) + "\n");

    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "permission",
      tool: "Bash",
      summary: "rm -rf scratch",
      requestId: "ask-1",
    });
    expect(opened).toHaveProperty("approvalScope", undefined);

    expect(opened).toHaveProperty("allowSession", true);
    await expect(fx.instance.adapter.respondToRequest("t-perm-abc", "ask-1", { behavior: "allow", always: true })).resolves.toBe("allowed-once");
    expect(await answered).toMatchObject({ behavior: "allow", always: true });
    const resolved = await fx.recorder.until((e) => e.type === "request.resolved");
    expect(resolved).toMatchObject({ behavior: "allow", source: "user" });
    expect(resolved).toHaveProperty("approvalScope", undefined);

    const answered2 = new Promise<{ behavior: string }>((resolve) => {
      let buf = "";
      conn.on("data", (c) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
      });
    });
    conn.write(
      JSON.stringify({ t: "ask", id: "ask-2", tool: "mcp__computer__screenshot", input: {} }) + "\n",
    );
    const opened2 = await fx.recorder.until((e) => e.requestId === "ask-2" && e.type === "request.opened");
    expect(opened2).toHaveProperty("approvalScope", "local-computer");
    expect(opened2).toHaveProperty("allowSession", undefined);
    await expect(fx.instance.adapter.respondToRequest("t-perm-abc", "ask-2", { behavior: "allow" })).resolves.toBe("allowed-once");
    const plain = await answered2;
    expect(plain).toMatchObject({ behavior: "allow" });
    expect(plain).not.toHaveProperty("always");
    const resolved2 = await fx.recorder.until((e) => e.requestId === "ask-2" && e.type === "request.resolved");
    expect(resolved2).toHaveProperty("approvalScope", "local-computer");

    conn.end();
    await fx.instance.adapter.interruptTurn("t-perm-abc");
    await fx.recorder.until((e) => e.type === "turn.completed");
  });

  it("binds a fallback pipe when the thread's broker path is already held", async () => {
    await fx.create("hang");
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const basePath = permissionSocketPath("t-perm-squat");
    // Squat the deterministic path like a hung child: POSIX steals the socket file, Windows must bind a fallback.
    const squatter = createNetServer(() => {});
    await new Promise<void>((resolve, reject) => {
      squatter.once("listening", () => resolve());
      squatter.once("error", reject);
      squatter.listen(basePath);
    });
    try {
      await fx.instance.adapter.sendTurn({ threadId: "t-perm-squat", text: "go" });
      await fx.recorder.until((e) => e.type === "session.started");
      await expect.poll(() => existsSync(dump), { timeout: 5_000 }).toBe(true);
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const mcpPath = seen.argv[seen.argv.indexOf("--mcp-config") + 1];
      const actual = JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers.ogb.args[1];
      if (process.platform === "win32") expect(actual).not.toBe(basePath);
      const conn = connect(actual);
      await new Promise<void>((resolve, reject) => {
        conn.on("connect", resolve);
        conn.on("error", reject);
      });
      const answered = new Promise<{ behavior: string }>((resolve) => {
        let buf = "";
        conn.on("data", (c) => {
          buf += c;
          const nl = buf.indexOf("\n");
          if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
        });
      });
      conn.write(JSON.stringify({ t: "ask", id: "ask-squat", tool: "Bash", input: { command: "echo hi" } }) + "\n");
      await fx.recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-squat");
      await expect(fx.instance.adapter.respondToRequest("t-perm-squat", "ask-squat", { behavior: "allow" })).resolves.toBe("allowed-once");
      expect(await answered).toMatchObject({ behavior: "allow" });
      conn.end();
      await fx.instance.adapter.interruptTurn("t-perm-squat");
      await fx.recorder.until((e) => e.type === "turn.completed");
    } finally {
      squatter.close();
    }
  });

  it("answers to unknown or already-resolved asks resolve `unavailable` — typed, never a throw", async () => {
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: "t-perm-2", text: "go" });
    await expect(fx.instance.adapter.respondToRequest("t-perm-2", "never-asked", { behavior: "allow" })).resolves.toBe("unavailable");
    await expect(fx.instance.adapter.respondToRequest("no-such-thread", "x", { behavior: "deny" })).resolves.toBe("unavailable");
    await fx.instance.adapter.interruptTurn("t-perm-2");
    await fx.recorder.until((e) => e.type === "turn.completed");
  });

  it("resolves a pending ask as a system denial when the turn is interrupted", async () => {
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: "t-perm-stop", text: "go" });
    await fx.recorder.until((e) => e.type === "session.started");

    const conn = connect(permissionSocketPath("t-perm-stop"));
    await new Promise<void>((resolve, reject) => {
      conn.on("connect", resolve);
      conn.on("error", reject);
    });
    conn.write(JSON.stringify({ t: "ask", id: "ask-stop", tool: "Bash", input: { command: "sleep 60" } }) + "\n");
    await fx.recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-stop");

    await fx.instance.adapter.interruptTurn("t-perm-stop");
    const resolved = await fx.recorder.until((e) => e.type === "request.resolved" && e.requestId === "ask-stop");
    expect(resolved).toMatchObject({ behavior: "deny", source: "system" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    conn.end();
  });

  it("denies a colliding ask id on the same connection without orphaning the original", async () => {
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: COLLISION_THREAD_IDS[0], text: "go" });
    await fx.recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[0]));
    const nextAnswer = answerQueue(conn);

    conn.write(JSON.stringify({ t: "ask", id: "dup-1", tool: "Bash", input: { command: "echo one" } }) + "\n");
    await fx.recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-1");
    conn.write(JSON.stringify({ t: "ask", id: "dup-1", tool: "Bash", input: { command: "echo two" } }) + "\n");

    expect(await nextAnswer()).toMatchObject({
      id: "dup-1",
      behavior: "deny",
      message: "OpenMausBot: duplicate ask id — skipping this request.",
    });
    expect(fx.recorder.events.filter((e) => e.type === "request.opened" && e.requestId === "dup-1")).toHaveLength(1);

    await expect(fx.instance.adapter.respondToRequest(COLLISION_THREAD_IDS[0], "dup-1", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );
    expect(await nextAnswer()).toMatchObject({ behavior: "allow" });

    conn.end();
    await fx.instance.adapter.interruptTurn(COLLISION_THREAD_IDS[0]);
    await fx.recorder.until((e) => e.type === "turn.completed");
  });

  it("denies a colliding ask id from a second connection on the same broker", async () => {
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: COLLISION_THREAD_IDS[1], text: "go" });
    await fx.recorder.until((e) => e.type === "session.started");

    const conn1 = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[1]));
    conn1.write(JSON.stringify({ t: "ask", id: "dup-2", tool: "Bash", input: { command: "echo one" } }) + "\n");
    await fx.recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-2");

    const conn2 = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[1]));
    const conn2Answer = answerQueue(conn2)();
    conn2.write(JSON.stringify({ t: "ask", id: "dup-2", tool: "Bash", input: { command: "echo two" } }) + "\n");
    expect(await conn2Answer).toMatchObject({
      id: "dup-2",
      behavior: "deny",
      message: "OpenMausBot: duplicate ask id — skipping this request.",
    });
    expect(fx.recorder.events.filter((e) => e.type === "request.opened" && e.requestId === "dup-2")).toHaveLength(1);

    await expect(fx.instance.adapter.respondToRequest(COLLISION_THREAD_IDS[1], "dup-2", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );

    conn1.end();
    conn2.end();
    await fx.instance.adapter.interruptTurn(COLLISION_THREAD_IDS[1]);
    await fx.recorder.until((e) => e.type === "turn.completed");
  });

  it("accepts an ask id reused after the original already resolved — not a collision", async () => {
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: COLLISION_THREAD_IDS[2], text: "go" });
    await fx.recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[2]));

    conn.write(JSON.stringify({ t: "ask", id: "dup-3", tool: "Bash", input: { command: "echo one" } }) + "\n");
    await fx.recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-3" && e.summary === "echo one");
    await expect(fx.instance.adapter.respondToRequest(COLLISION_THREAD_IDS[2], "dup-3", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );

    conn.write(JSON.stringify({ t: "ask", id: "dup-3", tool: "Bash", input: { command: "echo two" } }) + "\n");
    await fx.recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-3" && e.summary === "echo two");
    await expect(fx.instance.adapter.respondToRequest(COLLISION_THREAD_IDS[2], "dup-3", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );

    conn.end();
    await fx.instance.adapter.interruptTurn(COLLISION_THREAD_IDS[2]);
    await fx.recorder.until((e) => e.type === "turn.completed");
  });

  it("denies a colliding ask id for question-kind asks too, without disturbing the original", async () => {
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: COLLISION_THREAD_IDS[3], text: "go" });
    await fx.recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[3]));
    const nextAnswer = answerQueue(conn);

    conn.write(JSON.stringify({ t: "ask", id: "dup-4", kind: "question", tool: "ask_user", input: { question: "one?" } }) + "\n");
    await fx.recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-4");
    conn.write(JSON.stringify({ t: "ask", id: "dup-4", kind: "question", tool: "ask_user", input: { question: "two?" } }) + "\n");

    expect(await nextAnswer()).toMatchObject({
      id: "dup-4",
      behavior: "deny",
      message: "OpenMausBot: duplicate ask id — skipping this request.",
    });
    expect(fx.recorder.events.filter((e) => e.type === "request.opened" && e.requestId === "dup-4")).toHaveLength(1);

    await expect(
      fx.instance.adapter.respondToRequest(COLLISION_THREAD_IDS[3], "dup-4", { behavior: "answer", message: "yes" }),
    ).resolves.toBe("answered");
    expect(await nextAnswer()).toMatchObject({ behavior: "answer" });

    conn.end();
    await fx.instance.adapter.interruptTurn(COLLISION_THREAD_IDS[3]);
    await fx.recorder.until((e) => e.type === "turn.completed");
  });

  it("drops a late ask on an already-closed broker instead of a dead card (#211)", async () => {
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: "t-perm-late", text: "go" });
    await fx.recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath("t-perm-late"));
    const nextAnswer = answerQueue(conn);
    const initialReply = nextAnswer();
    conn.write(JSON.stringify({ t: "ask", id: "ask-ready", tool: "Bash", input: { command: "echo ready" } }) + "\n");
    // Windows can signal client connect before the server accepts the pipe.
    await fx.recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-ready");

    await fx.instance.adapter.interruptTurn("t-perm-late");
    await expect(initialReply).resolves.toMatchObject({ id: "ask-ready", behavior: "deny" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const opensBefore = fx.recorder.events.filter((e) => e.type === "request.opened").length;
    const reply = nextAnswer();
    conn.write(JSON.stringify({ t: "ask", id: "ask-late", tool: "Bash", input: { command: "rm -rf /" } }) + "\n");

    expect(await reply).toMatchObject({
      id: "ask-late",
      behavior: "deny",
      message: "OpenMausBot: the turn ended",
    });
    expect(fx.recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(opensBefore);
    await expect(fx.instance.adapter.respondToRequest("t-perm-late", "ask-late", { behavior: "allow" })).resolves.toBe(
      "unavailable",
    );

    conn.end();
  });

  it("drops a late question on an already-closed broker with an answer, not a deny (#211)", async () => {
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: "t-question-late", text: "go" });
    await fx.recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath("t-question-late"));
    const nextAnswer = answerQueue(conn);
    const initialReply = nextAnswer();
    conn.write(JSON.stringify({ t: "ask", kind: "question", id: "q-ready", tool: "ask_user", input: { question: "ready?" } }) + "\n");
    // Windows can signal a named-pipe connect before the server accepts it.
    await fx.recorder.until((e) => e.type === "request.opened" && e.requestId === "q-ready");

    await fx.instance.adapter.interruptTurn("t-question-late");
    await expect(initialReply).resolves.toMatchObject({ id: "q-ready", behavior: "answer" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const opensBefore = fx.recorder.events.filter((e) => e.type === "request.opened").length;
    const reply = nextAnswer();
    conn.write(JSON.stringify({ t: "ask", kind: "question", id: "q-late", tool: "ask_user", input: { question: "still there?" } }) + "\n");

    expect(await reply).toMatchObject({
      id: "q-late",
      behavior: "answer",
      message: "OpenMausBot: the turn is ending — wrap up.",
    });
    expect(fx.recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(opensBefore);
    await expect(
      fx.instance.adapter.respondToRequest("t-question-late", "q-late", { behavior: "answer", message: "yes" }),
    ).resolves.toBe("unavailable");

    conn.end();
  });

  it("passes effort to the CLI, and omits the flag when unset", async () => {
    await fx.create();
    const dump = join(fx.scratch, "effort.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-effort", text: "hi", effort: "xhigh" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--effort");
    expect(seen.argv[seen.argv.indexOf("--effort") + 1]).toBe("xhigh");
    expect(seen.argv.filter((a: string) => a === "--effort")).toHaveLength(1);
  });

  it("adds no effort flag when the turn has none", async () => {
    await fx.create();
    const dump = join(fx.scratch, "no-effort.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-no-effort", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--effort");
  });

  it("strips workspace credentials from generateText helper children", async () => {
    const instanceConfigDir = join(fx.scratch, "instance-claude-config");
    await fx.create(undefined, { CLAUDE_CONFIG_DIR: instanceConfigDir });
    const dump = join(fx.scratch, "generate-text-env.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const names = ["XAI_API_KEY", "COMPOSIO_API_KEY", "BOX_TOKEN", "OPENCODE_API_KEY", "OMB_TTS_KEY"] as const;
    for (const name of names) process.env[name] = `${name}-must-not-leak`;

    await expect(fx.instance.generateText?.("summarize safely")).resolves.toBe("fake generated text");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.prompt).toBe("summarize safely");
    expect(seen.argv).not.toContain("summarize safely");
    expect(seen.argv[seen.argv.indexOf("--output-format") + 1]).toBe("text");
    expect(seen.env.CLAUDE_CONFIG_DIR).toBe(instanceConfigDir);
    for (const name of names) expect(seen.env[name]).toBeUndefined();
  });

  it("declares safe same-provider permission review", async () => {
    await fx.create();
    const dump = join(fx.scratch, "permission-review.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await expect(fx.instance.reviewPermission?.("review this request")).resolves.toBe("fake generated text");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--output-format") + 1]).toBe("text");
  });

  it("runs helper calls tool-free and isolated, in an empty folder it then removes", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.296" });
    const dump = join(fx.scratch, "isolated-helper.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await expect(fx.instance.generateText!("summarize")).resolves.toBe("fake generated text");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--tools") + 1]).toBe("");
    expect(seen.argv).toContain("--strict-mcp-config");
    expect(seen.argv[seen.argv.indexOf("--setting-sources") + 1]).toBe("project");
    expect(seen.argv).toContain("--no-session-persistence");
    expect(seen.cwd).toContain("omb-claude-background-");
    expect(existsSync(seen.cwd)).toBe(false);
  });

  it("runs every one-off call on Haiku 5.5 without thinking or hooks, by settings, and leaves a chat turn as it was", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.296" });
    const dump = join(fx.scratch, "no-thinking.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const seen = () => JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; env: Record<string, string | undefined> };
    for (const call of [() => fx.instance.generateText!("summarize"), () => fx.instance.reviewPermission!("review this request")]) {
      await call();
      const { argv, env } = seen();
      expect(argv[argv.indexOf("--model") + 1]).toBe("claude-haiku-5-5");
      expect(JSON.parse(argv[argv.indexOf("--settings") + 1]!)).toEqual({ alwaysThinkingEnabled: false, disableAllHooks: true });
      expect(argv).not.toContain("--effort");
      expect(env.MAX_THINKING_TOKENS).toBeUndefined();
    }
    const turnDump = join(fx.scratch, "own-thinking-turn.json");
    process.env.FAKE_CLAUDE_DUMP = turnDump;
    await fx.instance.adapter.sendTurn({ threadId: "t-own-thinking", text: "go", approvalMode: "ask", model: "claude-sonnet-5" });
    await vi.waitFor(() => expect(existsSync(turnDump)).toBe(true));
    const turn = JSON.parse(readFileSync(turnDump, "utf8")) as { argv: string[] };
    expect(turn.argv[turn.argv.indexOf("--model") + 1]).toBe("claude-sonnet-5");
    expect(turn.argv.join(" ")).not.toContain("alwaysThinkingEnabled");
  });

  it("reads the CLI version before a helper call, so an older CLI gets no --tools", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.250" });
    const dump = join(fx.scratch, "older-helper.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await expect(fx.instance.generateText!("summarize")).resolves.toBe("fake generated text");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--tools");
    expect(seen.argv).toContain("--strict-mcp-config");
  });

  it("waits as long as the caller says for a helper call, and no longer", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_TEXT_HANG: "1" });
    const started = Date.now();
    await expect(fx.instance.generateText!("summarize", { timeoutMs: 300 })).rejects.toThrow("Claude review timed out");
    expect(Date.now() - started).toBeLessThan(BACKGROUND_CALL_TIMEOUT_MS);
  });

  it("passes only the background flags the installed CLI accepts", () => {
    const base = { model: "claude-haiku-5-5", outputFormat: "text" as const };
    const cli = (version: [number, number, number]) => (flag: Parameters<typeof claudeCliSupports>[1]) => claudeCliSupports(version, flag);
    expect(backgroundCallArgs({ ...base, supports: cli([2, 1, 296]), isolated: true })).toEqual([
      "-p", "--model", "claude-haiku-5-5", "--output-format", "text", "--settings", BACKGROUND_SETTINGS,
      "--tools", "", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", "project",
    ]);
    // OMB_CLAUDE_INHERIT_USER_CONFIG keeps user auth settings while still blocking MCP servers on toolless background calls
    const inherited = backgroundCallArgs({ ...base, supports: cli([2, 1, 296]), isolated: false });
    expect(inherited).toContain("--strict-mcp-config");
    expect(inherited).not.toContain("--setting-sources");
    expect(backgroundCallArgs({ ...base, supports: cli([1, 0, 100]), isolated: true })).toEqual([
      "-p", "--model", "claude-haiku-5-5", "--output-format", "text", "--settings", BACKGROUND_SETTINGS, "--strict-mcp-config",
    ]);
  });

  it("never falls back to personal authentication for API-key-only helper calls", async () => {
    process.env.ANTHROPIC_API_KEY = "unselected-personal-key";
    await fx.create(undefined, {}, { requireApiKey: true });
    const dump = join(fx.scratch, "missing-api-key-helper.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await expect(fx.instance.generateText!("summarize")).rejects.toThrow("No Anthropic API key");
    await expect(fx.instance.reviewPermission!("review request")).rejects.toThrow("No Anthropic API key");
    await expect(fx.instance.adapter.sendTurn({ threadId: "t-api-no-key", text: "hello" })).rejects.toThrow("No Anthropic API key");
    expect(existsSync(dump)).toBe(false);
  });

  it("uses the selected API key for API-key-only helper calls", async () => {
    await fx.create(undefined, { ANTHROPIC_API_KEY: "selected-api-key" }, { requireApiKey: true });
    const dump = join(fx.scratch, "api-key-helper.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await expect(fx.instance.generateText!("summarize")).resolves.toBe("fake generated text");
    expect(JSON.parse(readFileSync(dump, "utf8")).env.ANTHROPIC_API_KEY).toBe("selected-api-key");
    await expect(fx.instance.reviewPermission!("review request")).resolves.toBe("fake generated text");
    expect(JSON.parse(readFileSync(dump, "utf8")).env.ANTHROPIC_API_KEY).toBe("selected-api-key");
  });

  it("reports the actual one-shot model, total input, cached input and cost once", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_TEXT_RESULT: JSON.stringify({
      type: "result", result: "  captured memory  ", is_error: false,
      usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 3, output_tokens: 5 },
      total_cost_usd: 0.004,
      modelUsage: { "claude-haiku-4-5-20251001": { costUSD: 0.004 } },
    }) });
    const dump = join(fx.scratch, "text-usage.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const onUsage = vi.fn();
    await expect(fx.instance.generateText!("capture memory", { onUsage })).resolves.toBe("captured memory");
    expect(onUsage.mock.calls).toEqual([[{ model: "claude-haiku-4-5-20251001", input: 33, output: 5, cachedInput: 20, costUsd: 0.004 }]]);
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--output-format") + 1]).toBe("json");
    expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("claude-haiku-5-5");
    expect(fx.recorder.events).toEqual([]);
  });

  it.each([
    [{}, undefined],
    [{ usage: { input_tokens: "12", output_tokens: -1 }, total_cost_usd: null }, undefined],
    [{ usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 }, total_cost_usd: 0 }, 0],
  ])("keeps missing usage unknown and preserves explicit zeroes (%j)", async (metadata, expected) => {
    await fx.create(undefined, { FAKE_CLAUDE_TEXT_RESULT: JSON.stringify({ type: "result", result: "done", ...metadata }) }, { managedModels: ["managed-helper"] });
    const onUsage = vi.fn();
    await expect(fx.instance.generateText!("summarize", { onUsage })).resolves.toBe("done");
    expect(onUsage.mock.calls).toEqual([[{ model: "managed-helper", input: expected, output: expected, cachedInput: expected, costUsd: expected }]]);
  });

  it.each([false, true])("reports usage before rejecting an error result (nonzero exit: %s)", async nonzeroExit => {
    const failureFile = join(fx.scratch, "failure.txt");
    writeFileSync(failureFile, "__FAIL__");
    await fx.create(undefined, {
      ...(nonzeroExit ? { FAKE_CLAUDE_TEXT_FILE: failureFile } : {}),
      FAKE_CLAUDE_TEXT_RESULT: JSON.stringify({ type: "result", is_error: true, result: "synthetic billed failure", total_cost_usd: 0.01 }),
    });
    const onUsage = vi.fn();
    await expect(fx.instance.generateText!("summarize", { onUsage })).rejects.toThrow("synthetic billed failure");
    expect(onUsage.mock.calls).toEqual([[{ model: "claude-haiku-5-5", input: undefined, output: undefined, cachedInput: undefined, costUsd: 0.01 }]]);
  });

  it("writes a one-shot with the model a caller names, while permission review keeps its own", async () => {
    await fx.create();
    const dump = join(fx.scratch, "named-model.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const model = () => {
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      return seen.argv[seen.argv.indexOf("--model") + 1];
    };
    await expect(fx.instance.generateText!("summarize", { model: "claude-haiku-4-5" })).resolves.toBe("fake generated text");
    expect(model()).toBe("claude-haiku-4-5");
    await expect(fx.instance.generateText!("summarize")).resolves.toBe("fake generated text");
    expect(model()).toBe("claude-haiku-5-5");
    // the contract gives permission review no way to name a model
    await expect(fx.instance.reviewPermission!("review this request")).resolves.toBe("fake generated text");
    expect(model()).toBe("claude-haiku-5-5");
  });

  it.each(["not JSON", '{"type":"assistant"}'])("rejects malformed one-shot output without invented usage (%s)", async result => {
    await fx.create(undefined, { FAKE_CLAUDE_TEXT_RESULT: result });
    const onUsage = vi.fn();
    await expect(fx.instance.generateText!("summarize", { onUsage })).rejects.toThrow();
    expect(onUsage).not.toHaveBeenCalled();
  });

  it("stops the one-shot text call when its caller aborts mid-flight", async () => {
    await fx.create();
    process.env.FAKE_CLAUDE_TEXT_HANG = "1";
    const controller = new AbortController();
    const onUsage = vi.fn();
    setTimeout(() => controller.abort(), 100);
    await expect(fx.instance.generateText?.("summarize safely", { signal: controller.signal, onUsage }))
      .rejects.toThrow(/aborted/);
    expect(onUsage).not.toHaveBeenCalled();
  });

  it("stops permission review when its caller gives up", async () => {
    await fx.create();
    const controller = new AbortController();
    controller.abort();
    await expect(fx.instance.reviewPermission?.("review this request", controller.signal)).rejects.toThrow(/aborted/);
  });

  it("declares the effort levels the CLI accepts", async () => {
    await fx.create();
    expect(fx.instance.adapter.capabilities.effortLevels).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ]);
  });
});