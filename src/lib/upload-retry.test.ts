import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({
  remoteFetch: vi.fn<typeof fetch>(),
}));

vi.mock("./pwa-transport.ts", () => ({
  remoteFetch: transport.remoteFetch,
}));

import { UPLOAD_ATTEMPTS, uploadWithRetry } from "./upload-retry.ts";

function jsonRes(status: number, body: unknown, headers: Record<string, string> = {}, statusText = ""): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    statusText,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeCancelableRes(status: number, headers: Record<string, string> = {}) {
  const cancel = vi.fn(async () => undefined);
  const res = {
    ok: status >= 200 && status < 300,
    status,
    statusText: `HTTP ${status}`,
    headers: new Headers(headers),
    body: { cancel },
    json: async () => ({ error: `failed-${status}` }),
  } as unknown as Response;
  return { res, cancel };
}

beforeEach(() => {
  transport.remoteFetch.mockReset();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-29T01:00:00.000Z"));
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("uploadWithRetry", () => {
  it("returns parsed JSON on first success and passes url and init verbatim", async () => {
    transport.remoteFetch.mockResolvedValueOnce(jsonRes(200, { path: "/uploads/a.png", size: 42 }));
    const init: RequestInit = { method: "POST", body: "data", headers: { "x-upload-id": "u-1" } };

    const result = await uploadWithRetry<{ path: string; size: number }>("/api/upload", init);

    expect(result).toEqual({ path: "/uploads/a.png", size: 42 });
    expect(transport.remoteFetch).toHaveBeenCalledTimes(1);
    expect(transport.remoteFetch).toHaveBeenCalledWith("/api/upload", init);
  });

  it("rejects immediately without calling remoteFetch when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      uploadWithRetry("/api/upload", { method: "POST", signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError", message: "Upload cancelled" });
    expect(transport.remoteFetch).not.toHaveBeenCalled();
  });

  it("retries transient network failures up to UPLOAD_ATTEMPTS with backoff and rethrows AbortError without retrying", async () => {
    transport.remoteFetch
      .mockRejectedValueOnce(new TypeError("network down 1"))
      .mockRejectedValueOnce(new TypeError("network down 2"))
      .mockResolvedValueOnce(jsonRes(200, { ok: true }));

    const promise = uploadWithRetry<{ ok: boolean }>("/api/upload", { method: "POST" });
    await vi.advanceTimersByTimeAsync(399);
    expect(transport.remoteFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.remoteFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1199);
    expect(transport.remoteFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toEqual({ ok: true });
    expect(transport.remoteFetch).toHaveBeenCalledTimes(UPLOAD_ATTEMPTS);

    transport.remoteFetch.mockReset();
    transport.remoteFetch.mockRejectedValue(new TypeError("offline"));
    const exhausted = uploadWithRetry("/api/upload", { method: "POST" });
    const exhaustedCheck = expect(exhausted).rejects.toThrow("offline");
    await vi.advanceTimersByTimeAsync(2000);
    await exhaustedCheck;
    expect(transport.remoteFetch).toHaveBeenCalledTimes(UPLOAD_ATTEMPTS);

    transport.remoteFetch.mockReset();
    transport.remoteFetch.mockRejectedValueOnce(new DOMException("aborted", "AbortError"));
    await expect(uploadWithRetry("/api/upload", { method: "POST" })).rejects.toMatchObject({ name: "AbortError" });
    expect(transport.remoteFetch).toHaveBeenCalledTimes(1);
  });

  it("retries 408/425/429/5xx statuses, cancels bodies, honors Retry-After seconds/HTTP-date/10s cap, and fails on exhaustion", async () => {
    const first = makeCancelableRes(429, { "retry-after": "2.5" });
    const second = makeCancelableRes(503, { "retry-after": "99" });
    transport.remoteFetch
      .mockResolvedValueOnce(first.res)
      .mockResolvedValueOnce(second.res)
      .mockResolvedValueOnce(jsonRes(200, { id: "done" }));

    const promise = uploadWithRetry<{ id: string }>("/api/upload", { method: "POST" });
    await vi.advanceTimersByTimeAsync(2499);
    expect(transport.remoteFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.remoteFetch).toHaveBeenCalledTimes(2);
    expect(first.cancel).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(9999);
    expect(transport.remoteFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toEqual({ id: "done" });
    expect(second.cancel).toHaveBeenCalledTimes(1);
    expect(transport.remoteFetch).toHaveBeenCalledTimes(3);

    transport.remoteFetch.mockReset();
    vi.setSystemTime(new Date("2026-12-29T01:01:00.000Z"));
    const retryDate = new Date(Date.now() + 3000).toUTCString();
    const third = makeCancelableRes(408, { "retry-after": retryDate });
    const fourth = makeCancelableRes(425, { "retry-after": "not-a-date" });
    transport.remoteFetch
      .mockResolvedValueOnce(third.res)
      .mockResolvedValueOnce(fourth.res)
      .mockResolvedValueOnce(jsonRes(502, { error: "bad gateway", errorKey: "gw.down", errorParams: { code: 502 } }));

    const failPromise = uploadWithRetry("/api/upload", { method: "POST" });
    const failCheck = expect(failPromise).rejects.toMatchObject({
      message: "bad gateway",
      status: 502,
      errorKey: "gw.down",
      errorParams: { code: 502 },
    });
    await vi.advanceTimersByTimeAsync(2999);
    expect(transport.remoteFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.remoteFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1200);
    await failCheck;
    expect(third.cancel).toHaveBeenCalledTimes(1);
    expect(fourth.cancel).toHaveBeenCalledTimes(1);
    expect(transport.remoteFetch).toHaveBeenCalledTimes(UPLOAD_ATTEMPTS);
  });

  it("does not retry non-retryable 4xx statuses and preserves status, errorKey, errorParams, or statusText fallback", async () => {
    transport.remoteFetch.mockResolvedValueOnce(
      jsonRes(413, { error: "File too large", errorKey: "attach.tooLarge", errorParams: { maxMb: 10 } }),
    );
    await expect(uploadWithRetry("/api/upload", { method: "POST" })).rejects.toMatchObject({
      message: "File too large",
      status: 413,
      errorKey: "attach.tooLarge",
      errorParams: { maxMb: 10 },
    });
    expect(transport.remoteFetch).toHaveBeenCalledTimes(1);

    transport.remoteFetch.mockResolvedValueOnce(jsonRes(400, "plain-text-error", {}, "Bad Request"));
    await expect(uploadWithRetry("/api/upload", { method: "POST" })).rejects.toMatchObject({
      message: "Bad Request",
      status: 400,
    });
    expect(transport.remoteFetch).toHaveBeenCalledTimes(2);

    transport.remoteFetch.mockResolvedValueOnce(jsonRes(403, {}));
    await expect(uploadWithRetry("/api/upload", { method: "POST" })).rejects.toMatchObject({
      message: "upload failed",
      status: 403,
    });
    expect(transport.remoteFetch).toHaveBeenCalledTimes(3);
  });

  it("retries malformed 200 JSON responses and throws an invalid-response error with cause on final attempt", async () => {
    transport.remoteFetch
      .mockResolvedValueOnce(jsonRes(200, "{broken"))
      .mockResolvedValueOnce(jsonRes(200, { recovered: true }));

    const recovered = uploadWithRetry<{ recovered: boolean }>("/api/upload", { method: "POST" });
    await vi.advanceTimersByTimeAsync(400);
    await expect(recovered).resolves.toEqual({ recovered: true });
    expect(transport.remoteFetch).toHaveBeenCalledTimes(2);

    transport.remoteFetch.mockReset();
    transport.remoteFetch
      .mockResolvedValueOnce(jsonRes(200, "bad-1"))
      .mockResolvedValueOnce(jsonRes(200, "bad-2"))
      .mockResolvedValueOnce(jsonRes(200, "bad-3"));

    const invalid = uploadWithRetry("/api/upload", { method: "POST" });
    const invalidCheck = expect(invalid).rejects.toMatchObject({
      message: "upload returned an invalid response",
      cause: expect.any(Error),
    });
    await vi.advanceTimersByTimeAsync(2000);
    await invalidCheck;
    expect(transport.remoteFetch).toHaveBeenCalledTimes(UPLOAD_ATTEMPTS);
  });

  it("aborts cleanly during retry backoff sleep without firing further attempts", async () => {
    const controller = new AbortController();
    transport.remoteFetch.mockResolvedValueOnce(makeCancelableRes(500).res);

    const promise = uploadWithRetry("/api/upload", { method: "POST", signal: controller.signal });
    const check = expect(promise).rejects.toMatchObject({ name: "AbortError", message: "Upload cancelled" });

    await vi.advanceTimersByTimeAsync(150);
    expect(transport.remoteFetch).toHaveBeenCalledTimes(1);
    controller.abort();
    await check;

    await vi.advanceTimersByTimeAsync(5000);
    expect(transport.remoteFetch).toHaveBeenCalledTimes(1);
  });
});
