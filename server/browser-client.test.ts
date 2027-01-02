import { ChildProcess, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BrowserClient, browserRuntimeEnv, MAX_RESPONSE_BYTES, type BrowserSpawnSpec } from "./browser-client.ts";
import { TransportError } from "./browser-lost-call.ts";
import { killCliTree, spawnCli } from "./procs.ts";

vi.mock("./procs.ts", () => ({
  spawnCli: vi.fn(),
  killCliTree: vi.fn(async () => true),
}));

const BASE_SPEC: BrowserSpawnSpec = {
  command: "agent-browser-mcp",
  args: ["--session", "bot-1"],
  env: { AGENT_BROWSER_SESSION: "bot-1" },
};

type FakeChild = ChildProcess & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  pid: number | undefined;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ReturnType<typeof vi.fn>;
};

const activeClients: BrowserClient[] = [];

function createFakeChild(pid: number | undefined): {
  child: FakeChild;
  sent: () => Array<Record<string, unknown>>;
  sendLine: (payload: unknown) => void;
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let written = "";
  stdin.on("data", (chunk: Buffer) => {
    written += chunk.toString("utf8");
  });
  const child = Object.assign(new ChildProcess(), {
    stdin,
    stdout,
    stderr,
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn(() => true),
  }) as FakeChild;
  vi.mocked(spawnCli).mockReturnValueOnce(child as unknown as ReturnType<typeof spawnCli>);
  return {
    child,
    sent: () => written.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>),
    sendLine: (payload: unknown) => {
      stdout.write(`${JSON.stringify(payload)}\n`);
    },
  };
}

function createClient(options: {
  spec?: BrowserSpawnSpec;
  requestTimeoutMs?: number;
  idleMs?: number;
  maxPending?: number;
  onClose?: () => void;
  onRequestTimeout?: (params: unknown) => void;
  pid?: number | undefined;
} = {}) {
  const fake = createFakeChild("pid" in options ? options.pid : 4242);
  const onClose = options.onClose ?? vi.fn();
  const onRequestTimeout = options.onRequestTimeout ?? vi.fn();
  const client = new BrowserClient(
    options.spec ?? BASE_SPEC,
    options.requestTimeoutMs ?? 2_000,
    options.idleMs ?? 5_000,
    options.maxPending ?? 4,
    onClose,
    onRequestTimeout,
  );
  activeClients.push(client);
  return { ...fake, client, onClose, onRequestTimeout };
}

async function createReadyClient(options: Parameters<typeof createClient>[0] = {}) {
  const fixture = createClient(options);
  fixture.sendLine({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: {} } });
  await fixture.client.ready;
  return fixture;
}

afterEach(async () => {
  for (const client of activeClients.splice(0)) {
    await client.stop().catch(() => undefined);
  }
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(spawnCli).mockReset();
  vi.mocked(killCliTree).mockReset().mockResolvedValue(true);
});

describe("browserRuntimeEnv", () => {
  it("keeps allowlisted host plumbing, drops provider secrets, and applies overrides", () => {
    vi.stubEnv("HOME", "/host/home");
    vi.stubEnv("TMPDIR", "/host/tmp");
    vi.stubEnv("XDG_RUNTIME_DIR", "/host/run");
    vi.stubEnv("OPENAI_API_KEY", "sk-secret");
    vi.stubEnv("ANTHROPIC_API_KEY", "ak-secret");
    vi.stubEnv("CUSTOM_LEAK", "do-not-inherit");

    const env = browserRuntimeEnv({
      HOME: "/isolated/home",
      AGENT_BROWSER_SESSION: "bot-42",
      TMPDIR: undefined,
    });

    expect(env.HOME).toBe("/isolated/home");
    expect(env.TMPDIR).toBeUndefined();
    expect(env.XDG_RUNTIME_DIR).toBe("/host/run");
    expect(env.AGENT_BROWSER_SESSION).toBe("bot-42");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CUSTOM_LEAK).toBeUndefined();
  });

  it("omits unset host keys rather than filling them with undefined", () => {
    const saved = process.env.XDG_CACHE_HOME;
    delete process.env.XDG_CACHE_HOME;
    try {
      const env = browserRuntimeEnv({});
      expect(Object.hasOwn(env, "XDG_CACHE_HOME")).toBe(false);
    } finally {
      if (saved !== undefined) process.env.XDG_CACHE_HOME = saved;
    }
  });
});

describe("BrowserClient spawn and MCP handshake", () => {
  it("spawns the child with filtered env, piped stdio, no shell, botWork, and completes the initialize handshake", async () => {
    vi.stubEnv("OPENAI_API_KEY", "must-not-pass");
    const { client, sent, sendLine, child } = createClient();

    expect(spawnCli).toHaveBeenCalledExactlyOnceWith(BASE_SPEC.command, BASE_SPEC.args, {
      env: expect.objectContaining({ AGENT_BROWSER_SESSION: "bot-1" }),
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      botWork: true,
    });
    const spawnedEnv = vi.mocked(spawnCli).mock.calls[0]![2]!.env as Record<string, string | undefined>;
    expect(spawnedEnv.OPENAI_API_KEY).toBeUndefined();
    expect(child.stderr.isPaused()).toBe(false);

    expect(sent()).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "openmausbot-browser", version: "1" },
        },
      },
    ]);

    sendLine({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} } } });
    await expect(client.ready).resolves.toBeUndefined();

    expect(sent()).toEqual([
      expect.objectContaining({ id: 1, method: "initialize" }),
      { jsonrpc: "2.0", method: "notifications/initialized" },
    ]);
  });

  it.each([
    ["null", null],
    ["primitive string", "2024-11-05"],
    ["object without protocolVersion", { capabilities: {} }],
  ])("rejects ready and stops the client when initialize returns %s", async (_label, result) => {
    const { client, sendLine, onClose } = createClient();
    sendLine({ jsonrpc: "2.0", id: 1, result });

    await expect(client.ready).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser engine returned an invalid handshake.",
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(killCliTree).toHaveBeenCalledTimes(1);
  });

  it("propagates an invalid handshake error to concurrent RPCs queued before ready settles", async () => {
    const { client, sendLine, onClose } = createClient();
    const queued = client.rpc("tools/call", { name: "early" });
    sendLine({ jsonrpc: "2.0", id: 1, result: { missingVersion: true } });

    await expect(client.ready).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser engine returned an invalid handshake.",
    );
    await expect(queued).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser engine returned an invalid handshake.",
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("rejects ready and stops the client when initialize returns a JSON-RPC error", async () => {
    const { client, sendLine, onClose } = createClient();
    sendLine({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "unsupported protocol" } });

    await expect(client.ready).rejects.toSatisfy(
      (err: unknown) => err instanceof Error && !(err instanceof TransportError) && err.message === "unsupported protocol",
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(killCliTree).toHaveBeenCalledTimes(1);
  });

  it("rejects ready and stops the client if writing notifications/initialized throws", async () => {
    const { client, child, sendLine, onClose } = createClient();
    vi.spyOn(child.stdin, "write").mockImplementationOnce(() => {
      throw new Error("broken pipe");
    });
    sendLine({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05" } });

    await expect(client.ready).rejects.toThrow("broken pipe");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(killCliTree).toHaveBeenCalledTimes(1);
  });

  it("enforces at least the 10s handshake floor when requestTimeoutMs is shorter", async () => {
    vi.useFakeTimers();
    const onRequestTimeout = vi.fn();
    const { client, onClose } = createClient({ requestTimeoutMs: 500, onRequestTimeout });
    const settled = expect(client.ready).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message.includes("Browser request timed out"),
    );

    await vi.advanceTimersByTimeAsync(9_999);
    expect(onRequestTimeout).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await settled;
    expect(onRequestTimeout).toHaveBeenCalledExactlyOnceWith({
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "openmausbot-browser", version: "1" },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("allows requestTimeoutMs above 10s to extend the handshake deadline", async () => {
    vi.useFakeTimers();
    const onRequestTimeout = vi.fn();
    const { client, sendLine } = createClient({ requestTimeoutMs: 15_000, onRequestTimeout });

    await vi.advanceTimersByTimeAsync(12_000);
    expect(onRequestTimeout).not.toHaveBeenCalled();

    sendLine({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05" } });
    await expect(client.ready).resolves.toBeUndefined();
  });

  it("drains child stderr without surfacing it in RPC results", async () => {
    const { client, child, sendLine } = await createReadyClient();
    child.stderr.write("sensitive stderr diagnostic with secret=xyz\n");
    const call = client.rpc("tools/call", { name: "echo" });
    sendLine({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "ok" }] } });
    await expect(call).resolves.toEqual({ content: [{ type: "text", text: "ok" }] });
  });
});

describe("BrowserClient framing, response routing, and size guards", () => {
  it("reassembles split UTF-8 chunks, handles batched lines, skips blank lines and unknown/non-numeric ids, and routes out-of-order replies", async () => {
    const { client, child } = await createReadyClient({ maxPending: 4 });
    const first = client.rpc("tools/call", { name: "first" });
    const second = client.rpc("tools/call", { name: "second" });

    const reply2 = JSON.stringify({ jsonrpc: "2.0", id: 3, result: { text: "café 🚀" } });
    const reply1 = JSON.stringify({ jsonrpc: "2.0", id: 2, result: null });
    const notification = JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info" } });
    const unknownId = JSON.stringify({ jsonrpc: "2.0", id: 999, result: { ignored: true } });
    const stringId = JSON.stringify({ jsonrpc: "2.0", id: "2", result: { ignored: true } });

    const combined = Buffer.from(`\r\n   \n${notification}\n${unknownId}\n${stringId}\r\n${reply2}\r\n${reply1}\n`, "utf8");
    const splitAt = combined.indexOf(Buffer.from("🚀", "utf8")) + 2;
    child.stdout.write(combined.subarray(0, splitAt));
    child.stdout.write(combined.subarray(splitAt));

    await expect(second).resolves.toEqual({ text: "café 🚀" });
    await expect(first).resolves.toBeNull();
  });

  it("maps JSON-RPC error envelopes, fallback error messages, daemonSocketTimeout, and missing result fields", async () => {
    const { client, sendLine } = await createReadyClient({ maxPending: 8 });

    const explicitErr = client.rpc("tools/call", { name: "a" });
    const emptyErr = client.rpc("tools/call", { name: "b" });
    const outcomeUnknown = client.rpc("tools/call", { name: "c" });
    const winSocketTimeout = client.rpc("tools/call", { name: "d" });
    const missingResult = client.rpc("tools/call", { name: "e" });

    sendLine({ jsonrpc: "2.0", id: 2, error: { code: -32000, message: "Element detached" } });
    sendLine({ jsonrpc: "2.0", id: 3, error: { code: -32001 } });
    sendLine({
      jsonrpc: "2.0",
      id: 4,
      result: { isError: true, structuredContent: { response: { success: false, code: "outcome_unknown" } } },
    });
    sendLine({
      jsonrpc: "2.0",
      id: 5,
      result: {
        isError: true,
        structuredContent: { response: { success: false, error: "Failed to read: timed out. (os error 10060)" } },
      },
    });
    sendLine({ jsonrpc: "2.0", id: 6 });

    await expect(explicitErr).rejects.toSatisfy(
      (err: unknown) => err instanceof Error && !(err instanceof TransportError) && err.message === "Element detached",
    );
    await expect(emptyErr).rejects.toSatisfy(
      (err: unknown) => err instanceof Error && !(err instanceof TransportError) && err.message === "Browser request failed.",
    );
    await expect(outcomeUnknown).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser daemon connection timed out.",
    );
    await expect(winSocketTimeout).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser daemon connection timed out.",
    );
    await expect(missingResult).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser response has no result.",
    );

    const healthy = client.rpc("tools/call", { name: "still-open" });
    sendLine({ jsonrpc: "2.0", id: 7, result: { ok: true } });
    await expect(healthy).resolves.toEqual({ ok: true });
  });

  it.each([
    ["malformed JSON", "{not valid json\n"],
    ["JSON array", "[1, 2, 3]\n"],
    ["JSON primitive", "42\n"],
    ["JSON null", "null\n"],
  ])("stops the client with TransportError when stdout emits %s", async (_label, line) => {
    const { client, child, onClose } = await createReadyClient();
    const pending = client.rpc("tools/call", { name: "echo" });
    child.stdout.write(line);

    await expect(pending).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser engine returned invalid JSON.",
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    await expect(client.rpc("tools/call", { name: "after" })).rejects.toThrow("Browser connection closed.");
  });

  it("stops the client when a single response line exceeds MAX_RESPONSE_BYTES (with or without newline)", async () => {
    const withNewline = await createReadyClient();
    const pending1 = withNewline.client.rpc("tools/call", { name: "big1" });
    withNewline.child.stdout.write(Buffer.alloc(MAX_RESPONSE_BYTES + 1, 0x78));
    withNewline.child.stdout.write("\n");
    await expect(pending1).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser response exceeded the size limit.",
    );
    expect(withNewline.onClose).toHaveBeenCalledTimes(1);

    const withoutNewline = await createReadyClient();
    const pending2 = withoutNewline.client.rpc("tools/call", { name: "big2" });
    withoutNewline.child.stdout.write(Buffer.alloc(MAX_RESPONSE_BYTES + 1, 0x78));
    await expect(pending2).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser response exceeded the size limit.",
    );
    expect(withoutNewline.onClose).toHaveBeenCalledTimes(1);
  });

  it("accepts requests at the exact 1 MiB byte boundary and rejects requests over 1 MiB without closing the transport", async () => {
    expect(MAX_RESPONSE_BYTES).toBe(16_777_216);
    const { client, sendLine, onClose } = await createReadyClient();
    const emptyEnvelopeBytes = Buffer.byteLength(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { payload: "" } }),
    );
    const exactPayload = "a".repeat(1_048_576 - emptyEnvelopeBytes);
    const exact = client.rpc("tools/call", { payload: exactPayload });
    sendLine({ jsonrpc: "2.0", id: 2, result: { exact: true } });
    await expect(exact).resolves.toEqual({ exact: true });

    const multibyte = "é".repeat(600_000);
    await expect(client.rpc("tools/call", { payload: multibyte })).rejects.toSatisfy(
      (err: unknown) => err instanceof Error && !(err instanceof TransportError) && err.message === "Browser request exceeded the size limit.",
    );
    expect(onClose).not.toHaveBeenCalled();

    const ok = client.rpc("tools/call", { payload: "small" });
    sendLine({ jsonrpc: "2.0", id: 4, result: { ok: true } });
    await expect(ok).resolves.toEqual({ ok: true });
  });

  it("enforces maxPending without closing the transport and allows new requests once one settles", async () => {
    const { client, sendLine, onClose } = await createReadyClient({ maxPending: 2 });

    const r1 = client.rpc("tools/call", { name: "1" });
    const r2 = client.rpc("tools/call", { name: "2" });
    await expect(client.rpc("tools/call", { name: "3" })).rejects.toSatisfy(
      (err: unknown) => err instanceof Error && !(err instanceof TransportError) && err.message.includes("Too many pending browser requests"),
    );
    expect(onClose).not.toHaveBeenCalled();

    sendLine({ jsonrpc: "2.0", id: 2, result: "one" });
    await expect(r1).resolves.toBe("one");

    const r3 = client.rpc("tools/call", { name: "3-retry" });
    sendLine({ jsonrpc: "2.0", id: 3, result: "two" });
    sendLine({ jsonrpc: "2.0", id: 4, result: "three" });
    await expect(r2).resolves.toBe("two");
    await expect(r3).resolves.toBe("three");
  });
});

describe("BrowserClient timeouts, idle retirement, and transport failures", () => {
  it("invokes onRequestTimeout synchronously before stopping when an RPC times out", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const onClose = vi.fn(() => order.push("close"));
    const onRequestTimeout = vi.fn(() => order.push("timeout"));
    const { client } = await createReadyClient({ requestTimeoutMs: 250, onClose, onRequestTimeout });

    const params = { name: "agent_browser_click", arguments: { selector: "@e1" } };
    const pending = client.rpc("tools/call", params, 100);
    const settled = expect(pending).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser request timed out; restart the browser before taking control.",
    );

    await vi.advanceTimersByTimeAsync(100);
    await settled;
    expect(onRequestTimeout).toHaveBeenCalledExactlyOnceWith(params);
    expect(order).toEqual(["timeout", "close"]);
  });

  it("arms the idle timer when pending drains, cancels it on a new RPC, and retires transport via stdin EOF without killCliTree", async () => {
    vi.useFakeTimers();
    const { client, child, sendLine, onClose } = await createReadyClient({ idleMs: 300 });

    let stdinEnded = false;
    child.stdin.on("finish", () => {
      stdinEnded = true;
      child.exitCode = 0;
      child.emit("exit", 0, null);
    });

    await vi.advanceTimersByTimeAsync(200);
    expect(stdinEnded).toBe(false);

    const pending = client.rpc("tools/call", { name: "keepalive" });
    await vi.advanceTimersByTimeAsync(500);
    expect(stdinEnded).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    sendLine({ jsonrpc: "2.0", id: 2, result: { alive: true } });
    await expect(pending).resolves.toEqual({ alive: true });

    await vi.advanceTimersByTimeAsync(300);
    expect(stdinEnded).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(killCliTree).not.toHaveBeenCalled();
  });

  it("only arms the idle timer once every concurrent pending request settles, and rejects oversized calls without resetting it", async () => {
    vi.useFakeTimers();
    const { client, child, sendLine, onClose } = await createReadyClient({ idleMs: 300, maxPending: 3 });

    child.stdin.on("finish", () => {
      child.exitCode = 0;
      child.emit("exit", 0, null);
    });

    const p1 = client.rpc("tools/call", { name: "one" });
    const p2 = client.rpc("tools/call", { name: "two" });

    sendLine({ jsonrpc: "2.0", id: 2, result: "one" });
    await expect(p1).resolves.toBe("one");

    await vi.advanceTimersByTimeAsync(500);
    expect(onClose).not.toHaveBeenCalled();

    sendLine({ jsonrpc: "2.0", id: 3, result: "two" });
    await expect(p2).resolves.toBe("two");

    await vi.advanceTimersByTimeAsync(200);
    await expect(client.rpc("tools/call", { payload: "x".repeat(1_100_000) })).rejects.toThrow(
      "Browser request exceeded the size limit.",
    );

    await vi.advanceTimersByTimeAsync(100);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("falls back to SIGKILL in retireTransport when the child ignores stdin EOF for 1s", async () => {
    vi.useFakeTimers();
    const { client, child } = await createReadyClient({ idleMs: 5_000 });

    const stopping = client.stop(undefined, "transport");
    expect(child.kill).not.toHaveBeenCalled();
    expect(killCliTree).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(999);
    expect(child.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  });

  it("resolves retireTransport immediately when the child already exited or was signalled", async () => {
    const exited = await createReadyClient();
    exited.child.exitCode = 0;
    const endSpy1 = vi.spyOn(exited.child.stdin, "end");
    await exited.client.stop(undefined, "transport");
    expect(endSpy1).not.toHaveBeenCalled();

    const signalled = await createReadyClient();
    signalled.child.signalCode = "SIGTERM";
    const endSpy2 = vi.spyOn(signalled.child.stdin, "end");
    await signalled.client.stop(undefined, "transport");
    expect(endSpy2).not.toHaveBeenCalled();
  });

  it("escalates to force kill when killCliTree returns false during tree stop", async () => {
    vi.mocked(killCliTree).mockResolvedValueOnce(false);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const { client, child } = await createReadyClient({ pid: 9876 });

    await client.stop(undefined, "tree");
    expect(killCliTree).toHaveBeenCalledExactlyOnceWith(child, 1_000);
    if (process.platform !== "win32") {
      expect(killSpy).toHaveBeenCalledExactlyOnceWith(-9876, "SIGKILL");
      expect(child.kill).not.toHaveBeenCalled();
    } else {
      expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    }
  });

  it("falls back to child.kill(SIGKILL) when killCliTree returns false and child has no pid", async () => {
    vi.mocked(killCliTree).mockResolvedValueOnce(false);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const { client, child } = await createReadyClient({ pid: undefined });

    await client.stop(undefined, "tree");
    expect(killSpy).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  });

  it("stops cleanly on child error, close, stdin error, async stdin write error, and synchronous stdin write throw", async () => {
    const childErr = createClient();
    childErr.child.emit("error", new Error("ENOENT"));
    await expect(childErr.client.ready).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Could not start the browser engine.",
    );

    const closed = await createReadyClient();
    const pendingClose = closed.client.rpc("tools/call", { name: "x" });
    closed.child.emit("close", 1, null);
    await expect(pendingClose).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser connection closed.",
    );

    const stdinErr = await createReadyClient();
    const pendingStdinErr = stdinErr.client.rpc("tools/call", { name: "x" });
    stdinErr.child.stdin.emit("error", new Error("EPIPE"));
    await expect(pendingStdinErr).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser connection closed.",
    );

    const asyncWriteErr = await createReadyClient();
    vi.spyOn(asyncWriteErr.child.stdin, "write").mockImplementation(((_chunk: unknown, cb?: unknown) => {
      if (typeof cb === "function") (cb as (err: Error) => void)(new Error("write failed"));
      return false;
    }) as typeof asyncWriteErr.child.stdin.write);
    await expect(asyncWriteErr.client.rpc("tools/call", { name: "x" })).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser connection closed.",
    );

    const syncWriteThrow = await createReadyClient();
    vi.spyOn(syncWriteThrow.child.stdin, "write").mockImplementation(() => {
      throw new Error("stream destroyed");
    });
    await expect(syncWriteThrow.client.rpc("tools/call", { name: "x" })).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser connection closed.",
    );
  });

  it("makes stop idempotent, rejects all pending calls once, and ignores late stdout chunks", async () => {
    const { client, child, onClose } = await createReadyClient({ maxPending: 4 });
    const p1 = client.rpc("tools/call", { name: "1" });
    const p2 = client.rpc("tools/call", { name: "2" });

    const customErr = new TransportError("Shutting down");
    const s1 = client.stop(customErr);
    const s2 = client.stop(new TransportError("Second call ignored"));
    expect(s1).toBe(s2);
    await s1;

    await expect(p1).rejects.toBe(customErr);
    await expect(p2).rejects.toBe(customErr);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(killCliTree).toHaveBeenCalledTimes(1);

    child.stdout.write("not-json-after-stop\n");
    await expect(client.rpc("tools/call", { name: "3" })).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportError && err.message === "Browser connection closed.",
    );
  });

  it("swallows kill errors during force-kill fallback in both tree and transport stops", async () => {
    vi.useFakeTimers();
    vi.mocked(killCliTree).mockResolvedValueOnce(false);
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    });
    const treeFixture = await createReadyClient({ pid: 9999 });
    treeFixture.child.kill.mockImplementation(() => {
      throw new Error("ESRCH");
    });
    await expect(treeFixture.client.stop(undefined, "tree")).resolves.toBeUndefined();

    const transportFixture = await createReadyClient({ pid: 9998 });
    transportFixture.child.kill.mockImplementation(() => {
      throw new Error("ESRCH");
    });
    const stopping = transportFixture.client.stop(undefined, "transport");
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(stopping).resolves.toBeUndefined();
  });

  it("arms the idle timer right after handshake completes even with no follow-up RPCs", async () => {
    vi.useFakeTimers();
    const { child, onClose } = await createReadyClient({ idleMs: 250 });
    child.stdin.on("finish", () => {
      child.exitCode = 0;
      child.emit("exit", 0, null);
    });

    await vi.advanceTimersByTimeAsync(249);
    expect(onClose).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(killCliTree).not.toHaveBeenCalled();
  });

  it("communicates over real stdio pipes and retires cleanly on stdin EOF", async () => {
    vi.mocked(spawnCli).mockImplementationOnce((command, args, opts) =>
      spawn(command, args, {
        env: opts.env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
      }) as unknown as ReturnType<typeof spawnCli>,
    );

    const script = [
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "let initialized = false;",
      "rl.on('line', (line) => {",
      "  const msg = JSON.parse(line);",
      "  if (msg.method === 'notifications/initialized') { initialized = true; return; }",
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }) + '\\n');",
      "    return;",
      "  }",
      "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { echo: msg.params, initialized } }) + '\\n');",
      "});",
      "rl.on('close', () => process.exit(0));",
    ].join("\n");

    const onClose = vi.fn();
    const client = new BrowserClient(
      { command: process.execPath, args: ["-e", script], env: { PATH: process.env.PATH } },
      2_000,
      5_000,
      4,
      onClose,
      vi.fn(),
    );
    activeClients.push(client);

    await client.ready;
    await expect(client.rpc("tools/call", { name: "ping" })).resolves.toEqual({
      echo: { name: "ping" },
      initialized: true,
    });

    await client.stop(undefined, "transport");
    expect(client.child.exitCode).toBe(0);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
