import { describe, expect, it, vi } from "vitest";

import { TEXT_ONLY_ATTACHMENT_NOTE, TEXT_ONLY_SCREENSHOT_NOTE, type OpenAIChatMessage } from "./openai-chat.ts";
import { ChatProtocolError } from "./openai-chat-protocol.ts";
import {
  ChatCompletionError,
  ChatHttpError,
  RejectedToolCallError,
  StreamTruncatedError,
  UnsupportedChatToolsError,
  UnsupportedReasoningReplayError,
  completionError,
  dropRefusedImages,
  httpErrorDetail,
  refusedToolCall,
  refusedToolCallFailure,
  rejectsReasoningReplay,
  rejectsToolsParameter,
  sseData,
  toolCallRefusal,
} from "./openai-chat-refusals.ts";

describe("error classes and image refusal classification", () => {
  it("constructs protocol and refusal error classes with expected prototypes and fields", () => {
    const http = new ChatHttpError(502, "bad gateway");
    const completion = new ChatCompletionError(429, "rate limited");
    const truncated = new StreamTruncatedError("truncated");
    const tools = new UnsupportedChatToolsError("no tools");
    const reasoning = new UnsupportedReasoningReplayError("no reasoning");
    const rejected = new RejectedToolCallError("rejected", { code: "tool_use_failed", message: "bad call" });

    expect(http).toBeInstanceOf(Error);
    expect(http.status).toBe(502);
    expect(completion).toBeInstanceOf(ChatProtocolError);
    expect(completion.status).toBe(429);
    expect(truncated).toBeInstanceOf(ChatProtocolError);
    expect(tools).toBeInstanceOf(Error);
    expect(reasoning).toBeInstanceOf(Error);
    expect(rejected).toBeInstanceOf(ChatProtocolError);
    expect(rejected.refusal).toEqual({ code: "tool_use_failed", message: "bad call" });
  });

  it("classifies image refusals only for allowed statuses, error codes/types, and patterns", () => {
    const allowed400 = new ChatHttpError(400, "bad", JSON.stringify({ error: { message: "Image input is not supported", code: "invalid_request_error", type: "invalid_request_error" } }));
    const allowed422 = new ChatHttpError(422, "unprocessable", JSON.stringify({ error: { message: "messages.content.type is invalid, allowed values: ['text']", code: "422" } }));
    const allowed500Text = new ChatHttpError(500, "err", "This is not a multimodal model");
    const wrongStatus = new ChatHttpError(404, "not found", JSON.stringify({ error: { message: "Image input is not supported" } }));
    const wrongCode = new ChatHttpError(400, "bad", JSON.stringify({ error: { message: "Image input is not supported", code: "context_length_exceeded" } }));
    const wrongType = new ChatHttpError(400, "bad", JSON.stringify({ error: { message: "Image input is not supported", type: "server_error" } }));
    const malformedJson = new ChatHttpError(400, "bad", "{Image input is not supported");

    const hasImage = (): OpenAIChatMessage[] => [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }];
    expect(dropRefusedImages(allowed400, hasImage(), undefined, undefined)).toBe(true);
    expect(dropRefusedImages(allowed422, hasImage(), undefined, undefined)).toBe(true);
    expect(dropRefusedImages(allowed500Text, hasImage(), undefined, undefined)).toBe(true);
    expect(dropRefusedImages(wrongStatus, hasImage(), undefined, undefined)).toBe(false);
    expect(dropRefusedImages(wrongCode, hasImage(), undefined, undefined)).toBe(false);
    expect(dropRefusedImages(wrongType, hasImage(), undefined, undefined)).toBe(false);
    expect(dropRefusedImages(malformedJson, hasImage(), undefined, undefined)).toBe(false);
  });
});

describe("httpErrorDetail and completionError", () => {
  it("formats structured JSON errors, MiniMax base_resp, plain text, and truncated details", () => {
    expect(httpErrorDetail(JSON.stringify({ error: { message: "bad key", code: "invalid_api_key", type: "auth" } }))).toBe("bad key (invalid_api_key)");
    expect(httpErrorDetail(JSON.stringify({ error: { message: "bad key", code: 401 } }))).toBe("bad key");
    expect(httpErrorDetail(JSON.stringify({ error: "string error" }))).toBe("string error");
    expect(httpErrorDetail(JSON.stringify({ error: { code: "unknown_only" } }), 12)).toBe('{"error":{"c');
    expect(httpErrorDetail(JSON.stringify({ base_resp: { status_code: 1004, status_msg: "insufficient balance" } }))).toBe("upstream error 1004: insufficient balance");
    expect(httpErrorDetail(JSON.stringify({ base_resp: { status_code: 0, status_msg: "ok" } }))).toBe('{"base_resp":{"status_code":0,"status_msg":"ok"}}');
    expect(httpErrorDetail("plain text failure", 10)).toBe("plain text");
    expect(httpErrorDetail("{not-json", 5)).toBe("{not-");
  });

  it("maps completionError payloads to null, RejectedToolCallError, ChatHttpError, ChatCompletionError, or ChatProtocolError", () => {
    expect(completionError({}, "completion")).toBeNull();
    expect(completionError({ base_resp: { status_code: 0 } }, "completion")).toBeNull();

    for (const code of ["tool_use_failed", "invalid_tool_call", "incomplete_tool_call"]) {
      const err = completionError({ error: { code, message: "bad tool" } }, "chunk");
      expect(err).toBeInstanceOf(RejectedToolCallError);
      expect((err as RejectedToolCallError).refusal).toEqual({ code, message: "bad tool" });
    }

    const rateLimit = completionError({ error: { code: "rate_limit_exceeded", message: "slow down" } }, "completion");
    expect(rateLimit).toBeInstanceOf(ChatHttpError);
    expect((rateLimit as ChatHttpError).status).toBe(429);

    const quota = completionError({ error: { code: "rate_limit_exceeded", message: "insufficient quota" } }, "completion");
    expect(quota).toBeInstanceOf(ChatCompletionError);
    expect((quota as ChatCompletionError).status).toBe(429);

    const numeric = completionError({ error: { code: 503, message: "overloaded" } }, "completion");
    expect(numeric).toBeInstanceOf(ChatCompletionError);
    expect((numeric as ChatCompletionError).status).toBe(503);

    const longMessage = "x".repeat(250);
    const nonNumeric = completionError({ error: { code: "bad_request", message: longMessage } }, "frame");
    expect(nonNumeric).toBeInstanceOf(ChatProtocolError);
    expect(nonNumeric).not.toBeInstanceOf(ChatCompletionError);
    expect(nonNumeric?.message).toBe(`provider returned a frame: ${"x".repeat(200)}`);

    const streamImageRefusal = completionError({ error: { message: "Multimodal processing is not enabled for this model" } }, "chunk");
    expect(streamImageRefusal).toBeInstanceOf(ChatProtocolError);
    const messages: OpenAIChatMessage[] = [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }];
    expect(dropRefusedImages(streamImageRefusal!, messages, undefined, undefined)).toBe(true);
  });
});

describe("rejectsToolsParameter and rejectsReasoningReplay", () => {
  it("matches tools parameter refusals on 400/422 and rejects non-matching statuses or payloads", () => {
    expect(rejectsToolsParameter(400, JSON.stringify({ error: { param: "tools", code: "unsupported_parameter" } }))).toBe(true);
    expect(rejectsToolsParameter(422, JSON.stringify({ error: { message: "Model does not support tools." } }))).toBe(true);
    expect(rejectsToolsParameter(400, JSON.stringify({ error: { message: "This model does not support function calling in this mode" } }))).toBe(true);
    expect(rejectsToolsParameter(400, JSON.stringify({ error: "Tool calling is not supported" }))).toBe(true);
    expect(rejectsToolsParameter(422, JSON.stringify({ error: { message: "Unsupported parameter: 'tools'" } }))).toBe(true);
    expect(rejectsToolsParameter(400, JSON.stringify({ error: { message: "unknown field: tools." } }))).toBe(true);

    expect(rejectsToolsParameter(500, JSON.stringify({ error: { message: "Model does not support tools." } }))).toBe(false);
    expect(rejectsToolsParameter(404, JSON.stringify({ error: { param: "tools", code: "unsupported_parameter" } }))).toBe(false);
    expect(rejectsToolsParameter(400, "{bad json")).toBe(false);
    expect(rejectsToolsParameter(400, JSON.stringify({ error: { param: "model", code: "unsupported_parameter" } }))).toBe(false);
    expect(rejectsToolsParameter(400, JSON.stringify({ error: { message: "Unsupported parameter: 'temperature'" } }))).toBe(false);
  });

  it("matches reasoning_content replay refusals on 400/422 and rejects non-matching cases", () => {
    expect(rejectsReasoningReplay(400, JSON.stringify({ error: { message: "reasoning_content is not supported" } }))).toBe(true);
    expect(rejectsReasoningReplay(422, JSON.stringify({ error: "Unknown field: reasoning_content" }))).toBe(true);
    expect(rejectsReasoningReplay(400, JSON.stringify({ error: { message: "Unexpected property reasoning_content is not allowed" } }))).toBe(true);

    expect(rejectsReasoningReplay(500, JSON.stringify({ error: { message: "reasoning_content is not supported" } }))).toBe(false);
    expect(rejectsReasoningReplay(400, "{bad json")).toBe(false);
    expect(rejectsReasoningReplay(400, JSON.stringify({ error: { message: "reasoning_content must be a string" } }))).toBe(false);
    expect(rejectsReasoningReplay(400, JSON.stringify({ error: { message: "thinking is not supported" } }))).toBe(false);
  });
});

describe("dropRefusedImages", () => {
  it("returns false and leaves messages unchanged when error or content is not eligible", () => {
    const tagged = new ChatHttpError(400, "bad", JSON.stringify({ error: { message: "Image input is not supported" } }));
    const untaggedHttp = new ChatHttpError(400, "bad", JSON.stringify({ error: { message: "rate limit" } }));
    const badStatusCompletion = new ChatCompletionError(429, "rate limit");
    const textOnlyMessages: OpenAIChatMessage[] = [
      { role: "user", content: "hello" },
      { role: "user", content: [{ type: "text", text: "still text" }] },
    ];
    const withImage: OpenAIChatMessage[] = [
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] },
    ];

    expect(dropRefusedImages(new Error("Image input is not supported"), withImage, undefined, undefined)).toBe(false);
    expect(dropRefusedImages(badStatusCompletion, withImage, undefined, undefined)).toBe(false);
    expect(dropRefusedImages(untaggedHttp, withImage, undefined, undefined)).toBe(false);
    expect(dropRefusedImages(tagged, textOnlyMessages, textOnlyMessages[1], { sent: "orig" })).toBe(false);
    expect(withImage[0].content).toEqual([{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }]);
  });

  it("strips image_url parts from request and history messages and updates record.sent", () => {
    const tagged = new ChatHttpError(422, "bad", JSON.stringify({ error: { message: "Image input is not supported" } }));
    const history: OpenAIChatMessage = {
      role: "user",
      content: [
        { type: "text", text: "Earlier screenshot:" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
      ],
    };
    const request: OpenAIChatMessage = {
      role: "user",
      content: [
        { type: "text", text: "Current question" },
        { type: "image_url", image_url: { url: "data:image/png;base64,BB==" } },
      ],
    };
    const plain: OpenAIChatMessage = { role: "assistant", content: "ok" };
    const record = { sent: "before" };

    expect(dropRefusedImages(tagged, [history, plain, request], request, record)).toBe(true);
    expect(history.content).toBe(`Earlier screenshot:\n${TEXT_ONLY_SCREENSHOT_NOTE}`);
    expect(request.content).toBe(`Current question\n\n${TEXT_ONLY_ATTACHMENT_NOTE}`);
    expect(record.sent).toBe(request.content);
    expect(plain.content).toBe("ok");
  });
});

describe("toolCallRefusal, refusedToolCall, and refusedToolCallFailure", () => {
  it("validates tool-call refusal payloads and HTTP 400 status boundaries", () => {
    expect(toolCallRefusal({ code: "tool_use_failed", message: "oops" })).toEqual({ code: "tool_use_failed", message: "oops" });
    expect(toolCallRefusal({ code: "other_error" })).toBeUndefined();
    expect(toolCallRefusal("tool_use_failed")).toBeUndefined();

    const body = JSON.stringify({ error: { code: "invalid_tool_call", message: "bad json" } });
    expect(refusedToolCall(400, body)).toEqual({ code: "invalid_tool_call", message: "bad json" });
    expect(refusedToolCall(422, body)).toBeUndefined();
    expect(refusedToolCall(400, "{bad json")).toBeUndefined();
    expect(refusedToolCall(400, JSON.stringify({ error: { code: "unknown" } }))).toBeUndefined();
  });

  it("formats hallucinated tool names, earlierSteps guidance, and 200-char provider truncation", () => {
    const namedErr = new RejectedToolCallError("fallback", {
      code: "tool_use_failed",
      message: "Model attempted to call tool 'json' which is not in tools.",
    });
    expect(refusedToolCallFailure(namedErr, false)).toBe(
      'The model tried to use a tool it was not given ("json"). Nothing ran. Retry; if it keeps happening, rephrase the request or choose another model. Provider: Model attempted to call tool \'json\' which is not in tools.',
    );

    const longReason = "z".repeat(240);
    const genericErr = new RejectedToolCallError("fallback", { code: "incomplete_tool_call", message: longReason });
    expect(refusedToolCallFailure(genericErr, true)).toBe(
      `The model made a tool call the provider rejected. The steps before it already ran, so ask only for what's left. Provider: ${"z".repeat(200)}`,
    );

    const messageFallback = new RejectedToolCallError("outer error", { code: "invalid_tool_call" });
    expect(refusedToolCallFailure(messageFallback, false)).toContain("Provider: outer error");
  });
});

describe("sseData", () => {
  it("delegates standard data frames to sseFrameData", () => {
    const failure = vi.fn((status: number, body: string) => new ChatHttpError(status, body));
    expect(sseData('data: {"choices":[]}', failure)).toBe('{"choices":[]}');
    expect(sseData("event: ping\n: keepalive", failure)).toBeUndefined();
    expect(failure).not.toHaveBeenCalled();
  });

  it("handles bare error: lines with numeric codes via failure callback", () => {
    const failure = vi.fn((status: number, body: string) => new ChatHttpError(status, "failed", body));
    const payload = { code: 400, message: "Image input is not supported" };

    expect(() => sseData(`event: error\nerror: ${JSON.stringify(payload)}`, failure)).toThrow(ChatHttpError);
    expect(failure).toHaveBeenCalledWith(400, JSON.stringify({ error: payload }));
  });

  it("throws ChatProtocolError for non-numeric or unparseable error: lines and tags image refusals", () => {
    const failure = vi.fn((status: number, body: string) => new ChatHttpError(status, body));
    const jsonErr = { code: "invalid_request_error", message: "This is not a multimodal model" };

    let thrownJson: unknown;
    try {
      sseData(`error: ${JSON.stringify(jsonErr)}`, failure);
    } catch (err) {
      thrownJson = err;
    }
    expect(thrownJson).toBeInstanceOf(ChatProtocolError);
    expect(failure).not.toHaveBeenCalled();
    expect(dropRefusedImages(thrownJson as Error, [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }], undefined, undefined)).toBe(true);

    const longRaw = `Multimodal processing is not enabled ${"a".repeat(220)}`;
    let thrownRaw: unknown;
    try {
      sseData(`error: ${longRaw}`, failure);
    } catch (err) {
      thrownRaw = err;
    }
    expect(thrownRaw).toBeInstanceOf(ChatProtocolError);
    expect((thrownRaw as Error).message).toBe(`provider returned a streaming error: ${longRaw.slice(0, 200)}`);
    expect(dropRefusedImages(thrownRaw as Error, [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }], undefined, undefined)).toBe(true);
  });
});
