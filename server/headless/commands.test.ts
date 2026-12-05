import { afterEach, describe, expect, it, vi } from "vitest";

import { EXIT, HeadlessError, type Flags } from "./args.ts";
import type { HeadlessClient } from "./client.ts";
import { doctor, edit, interrupt, list, messages, newBot, newChannel, send, setModel } from "./commands.ts";
import type { VerbContext } from "./context.ts";
import { Output, type HeadlessIo } from "./output.ts";

type ToolHandler = (name: string, args: Record<string, unknown>) => Promise<unknown>;
type JsonHandler = (path: string, init?: RequestInit) => Promise<unknown>;

function makeContext(options: {
  verb: string;
  flags?: Flags;
  positionals?: string[];
  stdin?: string;
  baseUrl?: string;
  tool?: ToolHandler;
  json?: JsonHandler;
  raw?: HeadlessClient["raw"];
  clientError?: () => Promise<HeadlessClient>;
}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: HeadlessIo = {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    readStdin: async () => options.stdin ?? "",
  };
  const output = new Output(io, {
    json: options.flags?.json === true,
    quiet: options.flags?.quiet === true,
  });

  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const jsonCalls: Array<{ path: string; init?: RequestInit }> = [];

  const client: HeadlessClient = {
    baseUrl: options.baseUrl ?? "http://127.0.0.1:19999",
    explicit: true,
    json: vi.fn(async <T = unknown>(path: string, init?: RequestInit): Promise<T> => {
      jsonCalls.push({ path, ...(init ? { init } : {}) });
      if (!options.json) throw new Error(`unexpected json ${path}`);
      return (await options.json(path, init)) as T;
    }),
    raw: options.raw ?? vi.fn(async () => new Response(null, { status: 200 })),
    tool: vi.fn(async (name: string, args: Record<string, unknown>) => {
      toolCalls.push({ name, args });
      if (!options.tool) throw new Error(`unexpected tool ${name}`);
      return options.tool(name, args);
    }),
  };

  const clientFactory = vi.fn(options.clientError ?? (async () => client));
  const ctx: VerbContext = {
    verb: options.verb,
    flags: options.flags ?? {},
    positionals: options.positionals ?? [],
    env: {},
    io,
    output,
    client: clientFactory,
    signal: new AbortController().signal,
    defaultWaitMs: 30_000,
  };

  return { ctx, client, clientFactory, toolCalls, jsonCalls, out, err };
}

async function expectUsageError(promise: Promise<unknown>, messagePattern: RegExp | string): Promise<HeadlessError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(HeadlessError);
    const headless = error as HeadlessError;
    expect(headless.exitCode).toBe(EXIT.usage);
    if (typeof messagePattern === "string") expect(headless.message).toContain(messagePattern);
    else expect(headless.message).toMatch(messagePattern);
    return headless;
  }
  throw new Error("expected HeadlessError with EXIT.usage");
}

afterEach(() => {
  vi.useRealTimers();
});

describe("doctor", () => {
  it("rejects conflicting flag combinations before contacting a server", async () => {
    const hostWithWait = makeContext({ verb: "doctor", flags: { host: true, wait: "5s" } });
    await expectUsageError(doctor(hostWithWait.ctx), "doctor --host checks this machine: drop --wait and --url");
    expect(hostWithWait.clientFactory).not.toHaveBeenCalled();

    const hostWithUrl = makeContext({ verb: "doctor", flags: { host: true, url: "http://127.0.0.1:8799" } });
    await expectUsageError(doctor(hostWithUrl.ctx), "drop --wait and --url");

    const dataDirWithoutHost = makeContext({ verb: "doctor", flags: { "data-dir": "/tmp/omb" } });
    await expectUsageError(doctor(dataDirWithoutHost.ctx), "--data-dir and --domain go with doctor --host");

    const domainWithoutHost = makeContext({ verb: "doctor", flags: { domain: "omb.example.com" } });
    await expectUsageError(doctor(domainWithoutHost.ctx), "--data-dir and --domain go with doctor --host");
  });

  it("reports ready state with server metadata, owner loopback session, engines, and installed browser", async () => {
    const { ctx } = makeContext({
      verb: "doctor",
      tool: async (name) => {
        if (name === "get_system_health") return { app: "openmausbot", status: "connected" };
        if (name === "list_available_models") {
          return {
            instances: [
              { instanceId: "claude", snapshot: { state: "available" } },
              { instanceId: "openai", snapshot: { state: "unconfigured" } },
            ],
          };
        }
        throw new Error(`unexpected tool ${name}`);
      },
      json: async (path) => {
        if (path === "/.well-known/openmausbot/environment") {
          return { version: "0.2.0", label: "Workstation", environmentId: "env-1", capabilities: { jobs: true } };
        }
        if (path === "/api/auth/session") return { kind: "loopback", scopes: ["admin"] };
        if (path === "/api/config") return { browserEngine: { kind: "engine", version: "131.0" } };
        throw new Error(`unexpected json ${path}`);
      },
    });

    const outcome = await doctor(ctx);
    expect(outcome.exitCode).toBe(EXIT.done);
    expect(outcome.result).toMatchObject({
      ok: true,
      availableEngines: ["claude"],
      availableEngineCount: 1,
      problems: [],
      warnings: [],
      server: { version: "0.2.0", label: "Workstation", environmentId: "env-1" },
      session: { kind: "loopback", scopes: ["admin"] },
    });
    expect(outcome.human).toEqual([
      'OpenMausBot 0.2.0 ("Workstation") at http://127.0.0.1:19999: ready',
      "You are: this computer (the owner)",
      "Engines available: claude",
      "Bots' browser: installed (131.0)",
    ]);
  });

  it("reports non-OpenMausBot responses and too-old servers as unreachable, and zero engines as failed", async () => {
    const notOmb = makeContext({
      verb: "doctor",
      tool: async (name) => (name === "get_system_health" ? { app: "other" } : { instances: [] }),
      json: async () => { throw new Error("unavailable"); },
    });
    const notOmbOutcome = await doctor(notOmb.ctx);
    expect(notOmbOutcome.exitCode).toBe(EXIT.unreachable);
    expect(notOmbOutcome.result).toMatchObject({
      ok: false,
      problems: ["http://127.0.0.1:19999 answered, but it is not OpenMausBot"],
    });
    expect(notOmbOutcome.human).toContain("You are: unknown");

    const oldServer = makeContext({
      verb: "doctor",
      tool: async (name) => (name === "get_system_health"
        ? { app: "openmausbot" }
        : { instances: [{ instanceId: "claude", snapshot: { state: "available" } }] }),
      json: async (path) => {
        if (path === "/.well-known/openmausbot/environment") return { version: "0.1.0", label: "Old", capabilities: { jobs: false } };
        throw new Error("no endpoint");
      },
    });
    const oldOutcome = await doctor(oldServer.ctx);
    expect(oldOutcome.exitCode).toBe(EXIT.unreachable);
    expect(oldOutcome.result).toMatchObject({
      ok: false,
      problems: [expect.stringContaining("OpenMausBot 0.1.0 is too old for the headless commands")],
    });

    const noEngines = makeContext({
      verb: "doctor",
      tool: async (name) => (name === "get_system_health" ? { app: "openmausbot" } : { instances: [] }),
      json: async (path) => {
        if (path === "/.well-known/openmausbot/environment") return { version: "0.2.0", label: "Fresh", capabilities: { jobs: true } };
        throw new Error("no endpoint");
      },
    });
    const noEnginesOutcome = await doctor(noEngines.ctx);
    expect(noEnginesOutcome.exitCode).toBe(EXIT.failed);
    expect(noEnginesOutcome.result).toMatchObject({
      ok: false,
      availableEngineCount: 0,
      problems: [expect.stringContaining("no engine is available")],
    });
  });

  it("falls back to /api/health/engines on 403 and emits expiring session and missing browser warnings", async () => {
    const expiresAt = Date.now() + 3 * 24 * 3_600_000 + 3_600_000;
    const { ctx } = makeContext({
      verb: "doctor",
      tool: async (name) => {
        if (name === "get_system_health") return { app: "openmausbot" };
        if (name === "list_available_models") throw Object.assign(new Error("forbidden"), { status: 403 });
        throw new Error(`unexpected tool ${name}`);
      },
      json: async (path) => {
        if (path === "/api/health/engines") return { engines: 2 };
        if (path === "/.well-known/openmausbot/environment") return { version: "0.2.1", label: "Shared", capabilities: { jobs: true } };
        if (path === "/api/auth/session") return { kind: "session", label: "CI bot", scopes: ["admin"], expiresAt };
        if (path === "/api/config") return { browserEngine: { kind: "missing", reason: "chromium missing", installable: true } };
        throw new Error(`unexpected json ${path}`);
      },
    });

    const outcome = await doctor(ctx);
    expect(outcome.exitCode).toBe(EXIT.done);
    expect(outcome.result).toMatchObject({
      ok: true,
      availableEngines: [],
      availableEngineCount: 2,
      warnings: [
        expect.stringContaining("this session expires in 3 days"),
        expect.stringContaining("openmausbot browser install"),
      ],
    });
    expect(outcome.human.join("\n")).toContain('You are: session "CI bot" with full access, until ');
    expect(outcome.human.join("\n")).toContain("Engines available: 2 (which ones needs a session)");
    expect(outcome.human.join("\n")).toContain("Bots' browser: not available");
  });

  it("retries until ready under --wait and reports progress to stderr", async () => {
    vi.useFakeTimers();
    let attempt = 0;
    const { ctx, err } = makeContext({
      verb: "doctor",
      flags: { wait: "5s" },
      tool: async (name) => {
        if (name === "get_system_health") {
          attempt += 1;
          if (attempt === 1) throw new Error("connection refused");
          return { app: "openmausbot" };
        }
        if (name === "list_available_models") {
          return {
            instances: attempt >= 3 ? [{ instanceId: "claude", snapshot: { state: "available" } }] : [],
          };
        }
        throw new Error(`unexpected tool ${name}`);
      },
      json: async (path) => {
        if (path === "/.well-known/openmausbot/environment") return { version: "0.2.0", label: "Booting", capabilities: { jobs: true } };
        throw new Error("no endpoint");
      },
    });

    const pending = doctor(ctx);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    const outcome = await pending;

    expect(outcome.exitCode).toBe(EXIT.done);
    expect(attempt).toBe(3);
    expect(err).toHaveLength(2);
    expect(JSON.parse(err[0]!)).toEqual({ event: "doctor", ready: false, problems: ["the server did not answer"] });
    expect(JSON.parse(err[1]!)).toMatchObject({ event: "doctor", ready: false, problems: [expect.stringContaining("no engine is available")] });
  });
});

describe("list", () => {
  it("dispatches bots, channels, and models and formats human lines including empty states", async () => {
    const bots = makeContext({
      verb: "bots",
      tool: async (name) => {
        expect(name).toBe("list_bots");
        return {
          bots: [
            { id: "b1", name: "Ada", title: "Lead", section: "Core", chiefOfStaff: true, activity: "waiting-on-you" },
            { id: "b2", name: "Bob", busy: true },
            { id: "b3", name: "Cora", waitingForTeammates: true },
            { id: "b4", name: "Dan" },
          ],
        };
      },
    });
    const botsOutcome = await list(bots.ctx);
    expect(botsOutcome.exitCode).toBe(EXIT.done);
    expect(botsOutcome.human).toEqual([
      "Ada — Lead · team Core · Chief of Staff · waiting on you · id b1",
      "Bob · no team · working · id b2",
      "Cora · no team · waiting on teammates · id b3",
      "Dan · no team · idle · id b4",
    ]);

    const emptyBots = makeContext({ verb: "bots", tool: async () => ({ bots: [] }) });
    expect((await list(emptyBots.ctx)).human).toEqual(["No bots yet."]);

    const channels = makeContext({
      verb: "channels",
      tool: async (name) => {
        expect(name).toBe("list_channels");
        return {
          channels: [
            { id: "r1", name: "Launch", memberIds: ["b1", "b2"], working: true },
            { id: "r2", name: "Quiet", working: false },
          ],
        };
      },
    });
    expect((await list(channels.ctx)).human).toEqual([
      "Launch · 2 members · working · id r1",
      "Quiet · 0 members · idle · id r2",
    ]);
    const emptyChannels = makeContext({ verb: "channels", tool: async () => ({ channels: [] }) });
    expect((await list(emptyChannels.ctx)).human).toEqual(["No channels yet."]);

    const models = makeContext({
      verb: "models",
      tool: async (name) => {
        expect(name).toBe("list_available_models");
        return {
          instances: [
            { instanceId: "claude", snapshot: { state: "available" }, models: { default: "sonnet", options: ["sonnet", "opus"] } },
            { instanceId: "custom" },
          ],
        };
      },
    });
    expect((await list(models.ctx)).human).toEqual([
      "claude · available · default sonnet · 2 models",
      "custom · unknown",
    ]);
    const emptyModels = makeContext({ verb: "models", tool: async () => ({ instances: [] }) });
    expect((await list(emptyModels.ctx)).human).toEqual(["No engines yet."]);
  });
});

describe("messages", () => {
  it("fetches bot and channel messages, formats all message kinds, and validates --limit", async () => {
    const botCtx = makeContext({
      verb: "messages",
      flags: { bot: "b1", task: "t1", limit: "15" },
      tool: async () => ({
        messages: [
          { role: "user", kind: "text", text: "Hello\n  world" },
          { role: "bot", kind: "text", from: { name: "Ada" }, text: "Hi there" },
          { role: "bot", kind: "activity", tool: { name: "bash", ok: true } },
          { role: "bot", kind: "activity", tool: { name: "fetch", ok: false } },
          { role: "bot", kind: "options", card: { title: "Pick env", answered: "prod" } },
          { role: "bot", kind: "options", card: { title: "Approve?" } },
          { role: "bot", kind: "image" },
        ],
      }),
    });

    const botOutcome = await messages(botCtx.ctx);
    expect(botOutcome.exitCode).toBe(EXIT.done);
    expect(botCtx.toolCalls).toEqual([{ name: "get_bot_messages", args: { bot_id: "b1", task_id: "t1", limit: 15 } }]);
    expect(botOutcome.human).toEqual([
      "you: Hello world",
      "Ada: Hi there",
      "bot: [bash]",
      "bot: [fetch, failed]",
      "bot: [card: Pick env — prod]",
      "bot: [card: Approve?]",
      "bot: [image]",
    ]);

    const channelCtx = makeContext({
      verb: "messages",
      flags: { channel: "r1" },
      tool: async () => ({ messages: [] }),
    });
    const channelOutcome = await messages(channelCtx.ctx);
    expect(channelCtx.toolCalls).toEqual([{ name: "get_channel_messages", args: { channel_id: "r1", limit: 30 } }]);
    expect(channelOutcome.human).toEqual(["No messages yet."]);

    const badLimit = makeContext({ verb: "messages", flags: { bot: "b1", limit: "201" } });
    await expectUsageError(messages(badLimit.ctx), "--limit must be a whole number from 1 to 200");
  });
});

describe("send", () => {
  it("sends to a bot with explicit --send-id, handles queued receipts, and enforces send-channel room-only targets", async () => {
    const queued = makeContext({
      verb: "send",
      flags: { bot: "b1", "send-id": "fixed-id" },
      positionals: ["Run the report"],
      tool: async () => ({ success: true, taskId: "thread-1", queued: true, at: 1_700_000_000_123 }),
    });
    const queuedOutcome = await send(queued.ctx);
    expect(queuedOutcome.exitCode).toBe(EXIT.done);
    expect(queued.toolCalls).toEqual([
      { name: "send_bot_message", args: { bot_id: "b1", text: "Run the report", send_id: "fixed-id" } },
    ]);
    expect(queuedOutcome.result).toMatchObject({ taskId: "thread-1", since: 1_700_000_000_123, queued: true });
    expect(queuedOutcome.human).toEqual([
      "Sent to b1 (thread thread-1); it waits until the turn running there ends.",
      "Follow it with: openmausbot wait --thread thread-1 --since 1700000000123",
    ]);

    const wrongKind = makeContext({
      verb: "send-channel",
      flags: { bot: "b1" },
      positionals: ["hi"],
    });
    await expectUsageError(send(wrongKind.ctx), "send-channel needs a room; that is a bot");
  });

  it("handles --task new, --task current, --dry-run, and rejects --title without --task new", async () => {
    const badTitle = makeContext({
      verb: "send",
      flags: { bot: "b1", title: "Weekly" },
      positionals: ["hello"],
    });
    await expectUsageError(send(badTitle.ctx), "--title names a new conversation: add --task new");

    const preview = makeContext({
      verb: "send",
      flags: { bot: "b1", task: "new", title: "Weekly sync", "send-id": "s-1", "dry-run": true },
      positionals: ["hello"],
    });
    const previewOutcome = await send(preview.ctx);
    expect(previewOutcome.exitCode).toBe(EXIT.done);
    expect(preview.toolCalls).toEqual([]);
    expect(previewOutcome.result).toMatchObject({
      ok: true,
      dryRun: true,
      command: "send",
      tool: "send_bot_message",
      arguments: { bot_id: "b1", text: "hello", send_id: "s-1" },
      newConversation: { title: "Weekly sync" },
    });
    expect(previewOutcome.human[0]).toContain('Would start a new conversation, "Weekly sync", then call send_bot_message');

    const current = makeContext({
      verb: "send",
      flags: { bot: "b1", task: "current", "send-id": "s-2" },
      positionals: ["ping"],
      json: async (path) => {
        if (path === "/api/bots?messages=0") return { bots: [{ id: "b1", name: "Ada", threadId: "t-open" }], groups: [] };
        throw new Error(`unexpected json ${path}`);
      },
      tool: async () => ({ success: true, taskId: "t-open" }),
    });
    await send(current.ctx);
    expect(current.toolCalls).toEqual([
      { name: "send_bot_message", args: { bot_id: "b1", task_id: "t-open", text: "ping", send_id: "s-2" } },
    ]);
  });
});

describe("interrupt", () => {
  it("supports --dry-run preview with and without --tree, and stops active teammates when --tree is set", async () => {
    const preview = makeContext({
      verb: "interrupt",
      flags: { bot: "b1", task: "t1", tree: true, "dry-run": true },
    });
    const previewOutcome = await interrupt(preview.ctx);
    expect(previewOutcome.exitCode).toBe(EXIT.done);
    expect(preview.toolCalls).toEqual([]);
    expect(previewOutcome.result).toEqual({
      ok: true,
      dryRun: true,
      command: "interrupt",
      tool: "interrupt_conversation",
      arguments: { target_type: "bot", target_id: "b1", task_id: "t1" },
      tree: true,
    });
    expect(previewOutcome.human[0]).toContain(", then stop every teammate still working on it. Nothing was sent.");

    let jobReads = 0;
    const treeStop = makeContext({
      verb: "interrupt",
      flags: { bot: "b1", task: "t-root", tree: true },
      tool: async () => ({ taskId: "t-root" }),
      json: async (path) => {
        if (path.startsWith("/api/threads/t-root/job")) {
          jobReads += 1;
          if (jobReads === 1) {
            return {
              since: 42,
              nodes: [{ id: "n1", botId: "b2", botName: "Helper", threadId: "t-child", status: "running" }],
            };
          }
          return {
            since: 42,
            nodes: [{ id: "n1", botId: "b2", botName: "Helper", threadId: "t-child", status: "running" }],
          };
        }
        if (path === "/api/bots/b2/interrupt") return { ok: true };
        throw new Error(`unexpected json ${path}`);
      },
    });
    const treeOutcome = await interrupt(treeStop.ctx);
    expect(treeOutcome.exitCode).toBe(EXIT.done);
    expect(treeOutcome.result).toMatchObject({
      taskId: "t-root",
      teammates: [{ id: "n1", botId: "b2", botName: "Helper", threadId: "t-child" }],
    });
    expect(treeOutcome.human).toEqual([
      "Stopped b1's turn in thread t-root.",
      "Also stopped 1 teammate task: Helper.",
    ]);

    const simple = makeContext({
      verb: "interrupt",
      flags: { channel: "r1" },
      tool: async () => ({ taskId: "t-room" }),
    });
    const simpleOutcome = await interrupt(simple.ctx);
    expect(simple.toolCalls).toEqual([{ name: "interrupt_conversation", args: { target_type: "channel", target_id: "r1" } }]);
    expect(simpleOutcome.human).toEqual(["Stopped r1's turn in thread t-room."]);
  });
});

describe("newBot", () => {
  it("validates required name and model flags, and forwards optional metadata to create_bot", async () => {
    const missingName = makeContext({ verb: "new-bot" });
    await expectUsageError(newBot(missingName.ctx), "--name is required");

    const effortWithoutModel = makeContext({ verb: "new-bot", positionals: ["Scout"], flags: { effort: "high" } });
    await expectUsageError(newBot(effortWithoutModel.ctx), "--model is required");

    const badSlash = makeContext({ verb: "new-bot", positionals: ["Scout"], flags: { model: "claude/" } });
    await expectUsageError(newBot(badSlash.ctx), "--model must be INSTANCE/MODEL");

    const withSplitModel = makeContext({
      verb: "new-bot",
      positionals: ["Scout"],
      flags: { title: "Researcher", section: "Ops", instance: "openai", model: "gpt-5", effort: "high" },
      tool: async () => ({ bot: { id: "b-new", name: "Scout" } }),
    });
    const splitOutcome = await newBot(withSplitModel.ctx);
    expect(splitOutcome.exitCode).toBe(EXIT.done);
    expect(withSplitModel.toolCalls).toEqual([
      {
        name: "create_bot",
        args: { name: "Scout", title: "Researcher", section: "Ops", instance_id: "openai", model: "gpt-5", effort: "high" },
      },
    ]);
    expect(splitOutcome.human).toEqual(["Created Scout in team Ops (id b-new)."]);

    const withSlashModel = makeContext({
      verb: "new-bot",
      flags: { name: "Writer", model: "claude/claude-sonnet-5-5" },
      tool: async () => ({ bot: { id: "b-2", name: "Writer" } }),
    });
    const slashOutcome = await newBot(withSlashModel.ctx);
    expect(withSlashModel.toolCalls).toEqual([
      { name: "create_bot", args: { name: "Writer", instance_id: "claude", model: "claude-sonnet-5-5" } },
    ]);
    expect(slashOutcome.human).toEqual(["Created Writer (id b-2)."]);
  });
});

describe("newChannel", () => {
  it("resolves members by id or name and rejects missing, duplicate, unknown, or ambiguous members", async () => {
    await expectUsageError(newChannel(makeContext({ verb: "new-channel", flags: { members: "Ada" } }).ctx), "--name is required");
    await expectUsageError(newChannel(makeContext({ verb: "new-channel", positionals: ["Launch"] }).ctx), "--members is required");
    await expectUsageError(
      newChannel(makeContext({ verb: "new-channel", positionals: ["Launch"], flags: { members: " , " } }).ctx),
      "--members must contain unique comma-separated bot names or ids",
    );
    await expectUsageError(
      newChannel(makeContext({ verb: "new-channel", positionals: ["Launch"], flags: { members: "Ada,Ada" } }).ctx),
      "--members must contain unique comma-separated bot names or ids",
    );

    const fleet = {
      bots: [
        { id: "b1", name: "Ada" },
        { id: "b2", name: "Bob" },
        { id: "b3", name: "Dup" },
        { id: "b4", name: "dup" },
      ],
    };

    const unknownMember = makeContext({
      verb: "new-channel",
      positionals: ["Launch"],
      flags: { members: "Ghost" },
      json: async () => fleet,
    });
    await expectUsageError(newChannel(unknownMember.ctx), 'no bot named "Ghost"');

    const ambiguousMember = makeContext({
      verb: "new-channel",
      positionals: ["Launch"],
      flags: { members: "Dup" },
      json: async () => fleet,
    });
    await expectUsageError(newChannel(ambiguousMember.ctx), '"Dup" names 2 bots: use their ids');

    const created = makeContext({
      verb: "new-channel",
      flags: { name: "Launch", members: "b1, bob", team: "Product" },
      json: async (path) => {
        expect(path).toBe("/api/bots?messages=0");
        return fleet;
      },
      tool: async () => ({ channel: { id: "r-new", name: "Launch" } }),
    });
    const outcome = await newChannel(created.ctx);
    expect(outcome.exitCode).toBe(EXIT.done);
    expect(created.toolCalls).toEqual([
      { name: "create_channel", args: { name: "Launch", member_ids: ["b1", "b2"], section: "Product" } },
    ]);
    expect(outcome.human).toEqual(["Created room Launch with 2 members (id r-new)."]);
  });
});

describe("setModel", () => {
  it("requires --model, supports --dry-run, and calls set_bot_model for explicit or named bot targets", async () => {
    const missingModel = makeContext({ verb: "set-model", flags: { bot: "b1" } });
    await expectUsageError(setModel(missingModel.ctx), "--model is required");

    const preview = makeContext({
      verb: "set-model",
      flags: { bot: "b1", task: "thread-1234567890", model: "claude/sonnet", effort: "low", "dry-run": true },
    });
    const previewOutcome = await setModel(preview.ctx);
    expect(previewOutcome.exitCode).toBe(EXIT.done);
    expect(preview.toolCalls).toEqual([]);
    expect(previewOutcome.result).toMatchObject({
      ok: true,
      dryRun: true,
      command: "set-model",
      tool: "set_bot_model",
      arguments: { bot_id: "b1", task_id: "thread-1234567890", instance_id: "claude", model: "sonnet", effort: "low" },
    });

    const explicitRun = makeContext({
      verb: "set-model",
      flags: { bot: "b1", task: "thread-1234567890", model: "claude/sonnet" },
      tool: async () => ({ ok: true }),
    });
    const explicitOutcome = await setModel(explicitRun.ctx);
    expect(explicitRun.toolCalls).toEqual([
      { name: "set_bot_model", args: { bot_id: "b1", task_id: "thread-1234567890", instance_id: "claude", model: "sonnet" } },
    ]);
    expect(explicitOutcome.human).toEqual(["b1 now runs on claude/sonnet in thread thread-1…."]);

    const namedRun = makeContext({
      verb: "set-model",
      positionals: ["Ada"],
      flags: { model: "openai/gpt-5" },
      json: async () => ({ bots: [{ id: "b1", name: "Ada" }], groups: [] }),
      tool: async () => ({ ok: true }),
    });
    const namedOutcome = await setModel(namedRun.ctx);
    expect(namedRun.toolCalls).toEqual([
      { name: "set_bot_model", args: { bot_id: "b1", instance_id: "openai", model: "gpt-5" } },
    ]);
    expect(namedOutcome.human).toEqual(["Ada now runs on openai/gpt-5."]);
  });
});

describe("edit", () => {
  it("validates required bot and --message, supports --dry-run, and edits via explicit or named targets", async () => {
    await expectUsageError(edit(makeContext({ verb: "edit", flags: { message: "m1" } }).ctx), "a bot is required");
    await expectUsageError(edit(makeContext({ verb: "edit", flags: { bot: "b1" }, positionals: ["new text"] }).ctx), "--message is required");

    const preview = makeContext({
      verb: "edit",
      flags: { bot: "b1", task: "t1", message: "m1", "dry-run": true },
      positionals: ["Updated prompt"],
    });
    const previewOutcome = await edit(preview.ctx);
    expect(previewOutcome.exitCode).toBe(EXIT.done);
    expect(preview.toolCalls).toEqual([]);
    expect(previewOutcome.result).toMatchObject({
      ok: true,
      dryRun: true,
      command: "edit",
      tool: "edit_bot_message",
      arguments: { bot_id: "b1", message_id: "m1", text: "Updated prompt", task_id: "t1" },
    });

    const positionalBot = makeContext({
      verb: "edit",
      flags: { message: "m2" },
      positionals: ["Ada", "Try again"],
      json: async () => ({ bots: [{ id: "b1", name: "Ada" }], groups: [] }),
      tool: async () => ({ ok: true, messageId: "m2" }),
    });
    const outcome = await edit(positionalBot.ctx);
    expect(outcome.exitCode).toBe(EXIT.done);
    expect(positionalBot.toolCalls).toEqual([
      { name: "edit_bot_message", args: { bot_id: "b1", message_id: "m2", text: "Try again" } },
    ]);
    expect(outcome.human).toEqual(["Edited the message and asked Ada again."]);
  });
});
