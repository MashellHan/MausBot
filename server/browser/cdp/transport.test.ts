import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pipeTransport, tracingTransport, webSocketTransport, type CdpTransport, type SendMeta, type SentCommand } from "./transport.ts";

class FakeWebSocket extends EventEmitter {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  readonly sent: string[] = [];
  closeCalls = 0;

  constructor(url: string) {
    super();
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: any) => void, options?: { once?: boolean }): void {
    if (options?.once) this.once(type, listener);
    else this.on(type, listener);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closeCalls += 1;
    this.readyState = FakeWebSocket.CLOSED;
  }

  emitOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open", {});
  }

  emitMessage(data: unknown): void {
    this.emit("message", { data });
  }

  emitError(): void {
    this.emit("error", {});
  }

  emitClose(code = 1006): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", { code });
  }
}

afterEach(() => {
  FakeWebSocket.instances = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("pipeTransport", () => {
  it("splits NUL-delimited frames across chunks, skips empty frames, and isolates throwing listeners", () => {
    const toChrome = new PassThrough();
    const fromChrome = new PassThrough();
    const transport = pipeTransport(toChrome, fromChrome);

    const received: string[] = [];
    transport.onMessage(() => {
      throw new Error("listener failed");
    });
    transport.onMessage((message) => received.push(message));

    fromChrome.write(Buffer.from('{"id":1,"text":"hé'));
    fromChrome.write(Buffer.from('llo"}\0\0{"id":2}\0{"id":3'));
    expect(received).toEqual(['{"id":1,"text":"héllo"}', '{"id":2}']);

    fromChrome.write(Buffer.from("}\0"));
    expect(received).toEqual(['{"id":1,"text":"héllo"}', '{"id":2}', '{"id":3}']);

    const written: Buffer[] = [];
    toChrome.on("data", (chunk: Buffer) => written.push(chunk));
    transport.send('{"id":4}');
    expect(Buffer.concat(written).toString("utf8")).toBe('{"id":4}\0');
  });

  it("closes once on close(), stops sending, ends writable, destroys readable, and notifies late onClose listeners", () => {
    const toChrome = new PassThrough();
    const fromChrome = new PassThrough();
    const transport = pipeTransport(toChrome, fromChrome);

    const endSpy = vi.spyOn(toChrome, "end");
    const destroySpy = vi.spyOn(fromChrome, "destroy");
    const reasons: string[] = [];

    transport.onClose(() => {
      throw new Error("close listener failed");
    });
    transport.onClose((reason) => reasons.push(reason));

    transport.close();
    expect(reasons).toEqual(["closed by the driver"]);
    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(destroySpy).toHaveBeenCalledTimes(1);

    transport.close();
    expect(reasons).toEqual(["closed by the driver"]);

    const written: Buffer[] = [];
    toChrome.on("data", (chunk: Buffer) => written.push(chunk));
    transport.send('{"id":1}');
    expect(written).toEqual([]);

    const lateReasons: string[] = [];
    transport.onClose((reason) => lateReasons.push(reason));
    expect(lateReasons).toEqual(["closed by the driver"]);
  });

  it("propagates readable end/close and stream errors as close reasons", () => {
    const r1 = new PassThrough();
    const t1 = pipeTransport(new PassThrough(), r1);
    const reasons1: string[] = [];
    t1.onClose((reason) => reasons1.push(reason));
    r1.emit("end");
    r1.emit("close");
    expect(reasons1).toEqual(["the browser closed its pipe"]);

    const r2 = new PassThrough();
    const t2 = pipeTransport(new PassThrough(), r2);
    const reasons2: string[] = [];
    t2.onClose((reason) => reasons2.push(reason));
    r2.emit("error", new Error("read pipe broken"));
    expect(reasons2).toEqual(["read pipe broken"]);

    const w3 = new PassThrough();
    const t3 = pipeTransport(w3, new PassThrough());
    const reasons3: string[] = [];
    t3.onClose((reason) => reasons3.push(reason));
    w3.emit("error", new Error("write pipe broken"));
    expect(reasons3).toEqual(["write pipe broken"]);
  });
});

describe("webSocketTransport", () => {
  it("rejects non-WebSocket URLs before constructing a socket", async () => {
    const ctor = vi.fn();
    vi.stubGlobal("WebSocket", ctor);
    await expect(webSocketTransport("http://127.0.0.1:9222/devtools/browser/1")).rejects.toThrow(
      "Not a DevTools WebSocket address: http://127.0.0.1:9222/devtools/browser/1",
    );
    expect(ctor).not.toHaveBeenCalled();
  });

  it("rejects immediately when signal is already aborted", async () => {
    const ctor = vi.fn();
    vi.stubGlobal("WebSocket", ctor);
    const controller = new AbortController();
    const reason = new Error("already aborted");
    controller.abort(reason);

    await expect(webSocketTransport("ws://127.0.0.1:9222/devtools/browser/1", { signal: controller.signal })).rejects.toBe(reason);
    expect(ctor).not.toHaveBeenCalled();
  });

  it("rejects and closes the socket when the connection times out", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket);

    const pending = webSocketTransport("ws://127.0.0.1:9222/devtools/browser/1", { timeoutMs: 250 });
    const socket = FakeWebSocket.instances[0]!;
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(250);
    await expect(pending).rejects.toThrow("The browser at 127.0.0.1:9222 did not accept a DevTools connection within 250 ms.");
    expect(socket.closeCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects and closes the socket when aborted during connect", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket);

    const controller = new AbortController();
    const pending = webSocketTransport("wss://browser.example.test:9443/cdp", { signal: controller.signal });
    const socket = FakeWebSocket.instances[0]!;
    const abortReason = new Error("user cancelled");
    controller.abort(abortReason);

    await expect(pending).rejects.toBe(abortReason);
    expect(socket.closeCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects on pre-open error or close and notifies close listeners", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket);

    const p1 = webSocketTransport("ws://127.0.0.1:9222/a");
    FakeWebSocket.instances[0]!.emitError();
    await expect(p1).rejects.toThrow("Could not open a DevTools connection to 127.0.0.1:9222.");
    expect(vi.getTimerCount()).toBe(0);

    const p2 = webSocketTransport("WS://127.0.0.1:9222/b");
    FakeWebSocket.instances[1]!.emitClose(1011);
    await expect(p2).rejects.toThrow("The DevTools connection closed (1011).");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears connect timers/abort listeners on open, handles string & binary messages, guards send, and closes cleanly", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket);

    const controller = new AbortController();
    const pending = webSocketTransport("ws://127.0.0.1:9222/devtools/browser/1", {
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    const socket = FakeWebSocket.instances[0]!;
    socket.emitOpen();

    const transport = await pending;
    expect(vi.getTimerCount()).toBe(0);

    // Aborting after open must not close an already established transport.
    controller.abort(new Error("late abort"));

    const messages: string[] = [];
    const closes: string[] = [];
    transport.onMessage((message) => messages.push(message));
    transport.onClose((reason) => closes.push(reason));

    socket.emitMessage('{"id":1}');
    const encoded = new TextEncoder().encode('{"id":2,"ok":true}');
    socket.emitMessage(encoded.buffer);
    expect(messages).toEqual(['{"id":1}', '{"id":2,"ok":true}']);

    transport.send('{"method":"Browser.getVersion"}');
    expect(socket.sent).toEqual(['{"method":"Browser.getVersion"}']);

    socket.readyState = FakeWebSocket.CLOSING;
    transport.send('{"method":"ignoredWhileNotOpen"}');
    expect(socket.sent).toEqual(['{"method":"Browser.getVersion"}']);

    socket.readyState = FakeWebSocket.OPEN;
    transport.close();
    transport.send('{"method":"ignoredAfterClose"}');
    expect(socket.sent).toEqual(['{"method":"Browser.getVersion"}']);
    expect(socket.closeCalls).toBe(1);
    expect(closes).toEqual(["closed by the driver"]);

    // Subsequent socket error/close after driver close does not re-fire onClose.
    socket.emitError();
    socket.emitClose(1000);
    expect(closes).toEqual(["closed by the driver"]);

    const late: string[] = [];
    transport.onClose((reason) => late.push(reason));
    expect(late).toEqual(["closed by the driver"]);
  });

  it("propagates post-open socket error and close reasons", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);

    const p1 = webSocketTransport("ws://127.0.0.1:9222/one");
    const s1 = FakeWebSocket.instances[0]!;
    s1.emitOpen();
    const t1 = await p1;
    const reasons1: string[] = [];
    t1.onClose((reason) => reasons1.push(reason));
    s1.emitError();
    s1.emitClose(1006);
    expect(reasons1).toEqual(["the DevTools connection failed"]);

    const p2 = webSocketTransport("ws://127.0.0.1:9222/two");
    const s2 = FakeWebSocket.instances[1]!;
    s2.emitOpen();
    const t2 = await p2;
    const reasons2: string[] = [];
    t2.onClose((reason) => reasons2.push(reason));
    s2.emitClose(1001);
    expect(reasons2).toEqual(["the DevTools connection closed (1001)"]);
  });
});

describe("tracingTransport", () => {
  it("records parsed commands, forwards send meta, ignores malformed/non-command payloads, and delegates lifecycle", () => {
    const sent: Array<{ message: string; meta: SendMeta | undefined }> = [];
    const messageListeners: Array<(message: string) => void> = [];
    const closeListeners: Array<(reason: string) => void> = [];
    let closed = false;

    const inner: CdpTransport = {
      send(message, meta) {
        sent.push({ message, meta });
      },
      onMessage(listener) {
        messageListeners.push(listener);
      },
      onClose(listener) {
        closeListeners.push(listener);
      },
      close() {
        closed = true;
      },
    };

    const recorded: SentCommand[] = [];
    const traced = tracingTransport(inner, (command) => recorded.push(command));

    traced.send(JSON.stringify({ id: 1, method: "Page.navigate", sessionId: "S1", params: { url: "https://example.com" } }), { readOnly: true });
    traced.send(JSON.stringify({ id: 2, method: "Browser.getVersion", sessionId: 42, params: null }));
    traced.send(JSON.stringify({ id: 3, result: {} }));
    traced.send("{not-json");

    expect(recorded).toEqual([
      { method: "Page.navigate", sessionId: "S1", params: { url: "https://example.com" } },
      { method: "Browser.getVersion", sessionId: null, params: {} },
    ]);
    expect(sent).toHaveLength(4);
    expect(sent[0]?.meta).toEqual({ readOnly: true });

    const seenMessages: string[] = [];
    const seenCloses: string[] = [];
    traced.onMessage((message) => seenMessages.push(message));
    traced.onClose((reason) => seenCloses.push(reason));
    messageListeners.forEach((listener) => listener('{"id":1}'));
    closeListeners.forEach((listener) => listener("eof"));
    expect(seenMessages).toEqual(['{"id":1}']);
    expect(seenCloses).toEqual(["eof"]);

    traced.close();
    expect(closed).toBe(true);
  });
});
