import { describe, expect, it, vi } from "vitest";
import {
  formatQuestionAnswers,
  MAX_QUESTIONS,
  QUESTION_DISMISS_MESSAGE,
} from "../../shared/ask-question.ts";
import type { CodexAsk } from "./codex-questions.ts";
import {
  elicitationContent,
  elicitationForm,
  openCodexElicitationForm,
} from "./mcp-elicitation-form.ts";

describe("mcp-elicitation-form", () => {
  describe("elicitationForm", () => {
    it("parses flat string, enum, number, integer, and boolean fields with limits and optional flags", () => {
      const fields = elicitationForm({
        type: "object",
        required: ["env", "count"],
        properties: {
          env: {
            type: "string",
            title: "Environment",
            description: "Target deployment environment",
            enum: ["staging", "production"],
          },
          count: {
            type: "integer",
            minimum: 1,
            maximum: 10,
          },
          ratio: {
            type: "number",
            minimum: 0,
            maximum: 1,
          },
          dryRun: {
            type: "boolean",
            description: "Preview without applying",
          },
          tag: {
            type: "string",
            minLength: 2,
            maxLength: 16,
            pattern: "^[a-z0-9-]+$",
          },
        },
      });

      expect(fields).not.toBeNull();
      expect(fields).toHaveLength(5);
      expect(fields![0]).toEqual({
        name: "env",
        kind: "string",
        choices: ["staging", "production"],
        ask: {
          question: "env: Target deployment environment",
          header: "Environment",
          options: [{ label: "staging" }, { label: "production" }],
          custom: false,
        },
      });
      expect(fields![1]).toEqual({
        name: "count",
        kind: "integer",
        limits: { minimum: 1, maximum: 10 },
        ask: {
          question: "count",
          options: [],
        },
      });
      expect(fields![2]).toMatchObject({
        name: "ratio",
        kind: "number",
        limits: { minimum: 0, maximum: 1 },
        ask: { question: "ratio", optional: true, options: [] },
      });
      expect(fields![3]).toEqual({
        name: "dryRun",
        kind: "boolean",
        choices: ["true", "false"],
        ask: {
          question: "dryRun: Preview without applying",
          optional: true,
          options: [{ label: "true" }, { label: "false" }],
          custom: false,
        },
      });
      expect(fields![4]).toMatchObject({
        name: "tag",
        kind: "string",
        limits: { minLength: 2, maxLength: 16, pattern: "^[a-z0-9-]+$" },
        ask: { question: "tag", optional: true, options: [] },
      });
    });

    it("rejects secret, prototype-polluting, nested, unsupported, and over-limit schemas", () => {
      expect(elicitationForm(null)).toBeNull();
      expect(elicitationForm({ properties: {} })).toBeNull();
      expect(elicitationForm({ properties: { api_key: { type: "string" } } })).toBeNull();
      expect(elicitationForm({ properties: { userPassword: { type: "string" } } })).toBeNull();
      expect(elicitationForm({ properties: { note: { type: "string", writeOnly: true } } })).toBeNull();
      expect(elicitationForm({ properties: { note: { type: "string", format: "password" } } })).toBeNull();
      expect(elicitationForm({ properties: Object.fromEntries([["__proto__", { type: "string" }]]) })).toBeNull();
      expect(elicitationForm({ properties: { constructor: { type: "string" } } })).toBeNull();
      expect(elicitationForm({ properties: { nested: { type: "object", properties: { a: { type: "string" } } } } })).toBeNull();
      expect(elicitationForm({ properties: { list: { type: "array", items: { type: "string" } } } })).toBeNull();
      expect(elicitationForm({ properties: { union: { type: "string", oneOf: [{ const: "a" }] } } })).toBeNull();
      expect(elicitationForm({ properties: { a: { type: "string" } }, required: ["missing"] })).toBeNull();

      const tooMany = Object.fromEntries(
        Array.from({ length: MAX_QUESTIONS + 1 }, (_, i) => [`f${i}`, { type: "string" }]),
      );
      expect(elicitationForm({ properties: tooMany })).toBeNull();
    });

    it("rejects unsafe regex patterns, invalid numeric bounds, and ambiguous enums", () => {
      // Nested/alternation/backreference/multiple unbounded quantifiers are declined (ReDoS guard).
      expect(elicitationForm({ properties: { s: { type: "string", pattern: "(a+)+" } } })).toBeNull();
      expect(elicitationForm({ properties: { s: { type: "string", pattern: "foo|bar" } } })).toBeNull();
      expect(elicitationForm({ properties: { s: { type: "string", pattern: "a+b+" } } })).toBeNull();
      expect(elicitationForm({ properties: { s: { type: "string", pattern: "a\\1" } } })).toBeNull();
      expect(elicitationForm({ properties: { s: { type: "string", pattern: "[unclosed" } } })).toBeNull();
      expect(elicitationForm({ properties: { s: { type: "string", pattern: "a".repeat(201) } } })).toBeNull();

      // Bounds must be finite numbers / non-negative integers.
      expect(elicitationForm({ properties: { n: { type: "number", minimum: Number.NaN } } })).toBeNull();
      expect(elicitationForm({ properties: { s: { type: "string", minLength: -1 } } })).toBeNull();
      expect(elicitationForm({ properties: { s: { type: "string", maxLength: 2.5 } } })).toBeNull();

      // Enum choices must be non-empty strings with unique trimmed labels.
      expect(elicitationForm({ properties: { e: { type: "string", enum: [] } } })).toBeNull();
      expect(elicitationForm({ properties: { e: { type: "string", enum: ["a", 1] } } })).toBeNull();
      expect(elicitationForm({ properties: { e: { type: "string", enum: ["a", " a "] } } })).toBeNull();
    });
  });

  describe("elicitationContent", () => {
    it("parses typed answers, preserves exact enum strings, enforces Unicode code point lengths, and omits unanswered optional fields", () => {
      const fields = elicitationForm({
        required: ["mode", "retries", "confirm", "badge"],
        properties: {
          mode: { type: "string", enum: [" fast ", "safe"] },
          retries: { type: "integer", minimum: 1, maximum: 5 },
          ratio: { type: "number", minimum: 0, maximum: 1 },
          confirm: { type: "boolean" },
          badge: { type: "string", minLength: 1, maxLength: 2, pattern: "^[🚀🔥a-z]+$" },
          optionalNote: { type: "string" },
        },
      })!;

      const reply = formatQuestionAnswers(
        fields.map((f) => f.ask),
        [["fast"], ["3"], ["0.5"], ["true"], ["🚀🔥"], []],
      );

      expect(elicitationContent(fields, reply)).toEqual({
        mode: " fast ",
        retries: 3,
        ratio: 0.5,
        confirm: true,
        badge: "🚀🔥",
      });
    });

    it("returns null on dismiss, missing required field, type mismatch, or constraint violation", () => {
      const fields = elicitationForm({
        required: ["count", "enabled", "code"],
        properties: {
          count: { type: "integer", minimum: 1, maximum: 3 },
          enabled: { type: "boolean" },
          code: { type: "string", minLength: 2, maxLength: 4, pattern: "^[a-z]+$" },
        },
      })!;
      const questions = fields.map((f) => f.ask);

      expect(elicitationContent(fields, undefined)).toBeNull();
      expect(elicitationContent(fields, QUESTION_DISMISS_MESSAGE)).toBeNull();
      // Missing required field
      expect(elicitationContent(fields, formatQuestionAnswers(questions, [["2"], ["true"], []]))).toBeNull();
      // Non-integer for integer field
      expect(elicitationContent(fields, formatQuestionAnswers(questions, [["2.5"], ["true"], ["ab"]]))).toBeNull();
      // Out of numeric range
      expect(elicitationContent(fields, formatQuestionAnswers(questions, [["4"], ["true"], ["ab"]]))).toBeNull();
      // Invalid boolean
      expect(elicitationContent(fields, formatQuestionAnswers(questions, [["2"], ["maybe"], ["ab"]]))).toBeNull();
      // Pattern mismatch
      expect(elicitationContent(fields, formatQuestionAnswers(questions, [["2"], ["false"], ["AB"]]))).toBeNull();
      // Too long
      expect(elicitationContent(fields, formatQuestionAnswers(questions, [["2"], ["false"], ["abcde"]]))).toBeNull();
    });
  });

  describe("openCodexElicitationForm", () => {
    it("declines url mode or invalid schemas without registering an ask or emitting events", () => {
      const asks = new Map<string, CodexAsk>();
      const send = vi.fn();
      const emit = vi.fn();

      expect(
        openCodexElicitationForm({
          params: { mode: "url", requestedSchema: { properties: { q: { type: "string" } } } },
          cardId: "card-1",
          frameId: 1,
          asks,
          send,
          emit,
        }),
      ).toBe(false);
      expect(
        openCodexElicitationForm({
          params: { requestedSchema: { properties: { secretToken: { type: "string" } } } },
          cardId: "card-2",
          frameId: 2,
          asks,
          send,
          emit,
        }),
      ).toBe(false);
      expect(asks.size).toBe(0);
      expect(send).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it("opens a question card, accepts valid user replies, rejects non-user sources, and settles once", async () => {
      const asks = new Map<string, CodexAsk>();
      const send = vi.fn();
      const emit = vi.fn();

      const opened = openCodexElicitationForm({
        params: {
          serverName: "github",
          message: "Confirm release tag",
          requestedSchema: {
            required: ["tag"],
            properties: {
              tag: { type: "string", description: "Version tag" },
            },
          },
        },
        cardId: "card-10",
        frameId: "rpc-10",
        asks,
        send,
        emit,
      });

      expect(opened).toBe(true);
      expect(emit).toHaveBeenCalledWith({
        type: "request.opened",
        requestId: "card-10",
        requestType: "question",
        tool: "mcp__github",
        summary: "github: Confirm release tag",
        questions: [{ question: "tag: Version tag", options: [] }],
        declinable: true,
        requiresExplicitApproval: true,
      });

      const handler = asks.get("card-10")!;
      const outcome = await handler("answer", "v1.2.3", "user");
      expect(outcome).toBe("answered");
      expect(send).toHaveBeenCalledWith({
        jsonrpc: "2.0",
        id: "rpc-10",
        result: { action: "accept", content: { tag: "v1.2.3" } },
      });
      expect(emit).toHaveBeenLastCalledWith({
        type: "request.resolved",
        requestId: "card-10",
        behavior: "answer",
        source: "user",
      });

      // Second invocation is a no-op returning unavailable.
      expect(await handler("answer", "v1.2.4", "user")).toBe("unavailable");
    });

    it("declines when resolved by non-user source or deny behavior", async () => {
      const asks = new Map<string, CodexAsk>();
      const send = vi.fn();
      const emit = vi.fn();

      openCodexElicitationForm({
        params: {
          requestedSchema: {
            required: ["confirm"],
            properties: { confirm: { type: "boolean" } },
          },
        },
        cardId: "card-11",
        frameId: 11,
        asks,
        send,
        emit,
      });

      expect(emit).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "request.opened",
          tool: "mcp",
          summary: "confirm",
        }),
      );

      const handler = asks.get("card-11")!;
      const outcome = await handler("answer", "true", "system");
      expect(outcome).toBe("rejected");
      expect(send).toHaveBeenCalledWith({
        jsonrpc: "2.0",
        id: 11,
        result: { action: "decline" },
      });
      expect(emit).toHaveBeenLastCalledWith({
        type: "request.resolved",
        requestId: "card-11",
        behavior: "deny",
        source: "system",
      });
    });
  });
});
