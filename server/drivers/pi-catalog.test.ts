import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelCatalog } from "../contracts.ts";

const {
  spawnCliMock,
  killCliTreeMock,
  assertPiAuthReachableInBoxMock,
  readPiDefaultModelMock,
} = vi.hoisted(() => ({
  spawnCliMock: vi.fn(),
  killCliTreeMock: vi.fn(async () => undefined),
  assertPiAuthReachableInBoxMock: vi.fn(),
  readPiDefaultModelMock: vi.fn(() => ""),
}));

vi.mock("../procs.ts", () => ({
  spawnCli: spawnCliMock,
  killCliTree: killCliTreeMock,
}));

vi.mock("./pi-agent-dir.ts", () => ({
  assertPiAuthReachableInBox: assertPiAuthReachableInBoxMock,
  readPiDefaultModel: readPiDefaultModelMock,
}));

import {
  fetchPiModels,
  parsePiCatalog,
  piCatalogFromFrame,
  piThinkingLevel,
} from "./pi-catalog.ts";

function makeFakeChild() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: { on: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> };
    stdout: PassThrough;
    stderr: PassThrough;
  };
  proc.stdin = { on: vi.fn(), write: vi.fn() };
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  return proc;
}

describe("server/drivers/pi-catalog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    killCliTreeMock.mockResolvedValue(undefined);
    readPiDefaultModelMock.mockReturnValue("");
  });

  describe("piThinkingLevel", () => {
    it("maps none -> off, persistent -> max, and passes standard levels through", () => {
      expect(piThinkingLevel("none")).toBe("off");
      expect(piThinkingLevel("persistent")).toBe("max");
      expect(piThinkingLevel("low")).toBe("low");
      expect(piThinkingLevel("medium")).toBe("medium");
      expect(piThinkingLevel("high")).toBe("high");
      expect(piThinkingLevel("xhigh")).toBe("xhigh");
      expect(piThinkingLevel("max")).toBe("max");
    });
  });

  describe("piCatalogFromFrame", () => {
    it("returns null for non-matching or unsuccessful frames", () => {
      expect(piCatalogFromFrame(null, "")).toBeNull();
      expect(piCatalogFromFrame({ type: "event", command: "get_available_models", success: true }, "")).toBeNull();
      expect(piCatalogFromFrame({ type: "response", command: "other", success: true }, "")).toBeNull();
      expect(piCatalogFromFrame({ type: "response", command: "get_available_models", success: false }, "")).toBeNull();
    });

    it("parses models, skips malformed entries, computes effort levels, contextWindow, providerRoute, and loopbackOrigin", () => {
      const frame = {
        type: "response",
        command: "get_available_models",
        success: true,
        data: {
          models: [
            { provider: "", id: "skip-empty-provider" },
            { provider: "openai", id: "" },
            null,
            {
              provider: "anthropic",
              id: "claude-4",
              name: "Claude 4",
              contextWindow: 200_000.9,
              reasoning: true,
              thinkingLevelMap: { low: null, xhigh: "ultra", max: null },
            },
            {
              provider: "ollama",
              id: "qwen-3",
              baseUrl: "http://127.0.0.1:11434/v1",
              contextWindow: -10,
              reasoning: false,
            },
            {
              provider: "openai",
              id: "gpt-5",
              contextWindow: Number.POSITIVE_INFINITY,
              reasoning: true,
              thinkingLevelMap: { max: "max-effort" },
            },
          ],
        },
      };

      const catalog = piCatalogFromFrame(frame, "");
      expect(catalog).not.toBeNull();
      expect(catalog?.default).toBe("anthropic/claude-4");
      expect(catalog?.options).toHaveLength(3);

      // Anthropic model: low excluded (null), xhigh included (explicit string), max excluded (null)
      expect(catalog?.options[0]).toEqual({
        id: "anthropic/claude-4",
        label: "Claude 4",
        custom: true,
        provider: "anthropic",
        contextWindow: 200_000,
        effortLevels: ["none", "medium", "high", "xhigh"],
      });

      // Ollama model: falls back to id for label, invalid contextWindow omitted, reasoning=false -> [], loopback tagged
      expect(catalog?.options[1]).toMatchObject({
        id: "ollama/qwen-3",
        label: "qwen-3",
        custom: true,
        provider: "ollama",
        effortLevels: [],
        loopbackOrigin: expect.stringMatching(/^origin:[0-9a-f]{16}$/),
      });
      expect(catalog?.options[1]?.contextWindow).toBeUndefined();
      expect(catalog?.options[1]?.providerRoute).toBeDefined();

      // OpenAI model: xhigh excluded (not explicit string), max included (explicit string), Infinity omitted
      expect(catalog?.options[2]).toEqual({
        id: "openai/gpt-5",
        label: "gpt-5",
        custom: true,
        provider: "openai",
        effortLevels: ["none", "low", "medium", "high", "max"],
      });
    });

    it("honors explicit fallbackDefault even when options are non-empty or empty", () => {
      const empty = piCatalogFromFrame(
        { type: "response", command: "get_available_models", success: true, data: {} },
        "openai/default-1",
      );
      expect(empty).toEqual({ default: "openai/default-1", options: [] });
    });
  });

  describe("parsePiCatalog", () => {
    it("skips blank lines, invalid JSON, and unrelated frames before returning the first valid catalog", () => {
      const stdout = [
        "",
        "not json at all",
        JSON.stringify({ type: "response", command: "negotiate_protocol", success: true }),
        JSON.stringify({
          type: "response",
          command: "get_available_models",
          success: true,
          data: { models: [{ provider: "google", id: "gemini-3", name: "Gemini 3" }] },
        }),
      ].join("\n");

      const result = parsePiCatalog(stdout, "fallback/id");
      expect(result).toEqual({
        default: "fallback/id",
        options: [{ id: "google/gemini-3", label: "Gemini 3", custom: true, provider: "google" }],
      });

      expect(parsePiCatalog("junk\n{}\n", "keep-me")).toEqual({ default: "keep-me", options: [] });
    });
  });

  describe("fetchPiModels", () => {
    it("verifies box auth reachability when agentDir is given and sends negotiate + get_available_models with MCP/extensions disabled", async () => {
      const child = makeFakeChild();
      readPiDefaultModelMock.mockReturnValue("anthropic/default");
      spawnCliMock.mockImplementationOnce(() => {
        queueMicrotask(() => {
          child.stdout.write(
            `${JSON.stringify({
              type: "response",
              command: "get_available_models",
              success: true,
              data: { models: [{ provider: "anthropic", id: "claude-4", name: "Claude 4" }] },
            })}\n`,
          );
        });
        return child;
      });

      const env = { PI_API_KEY: "test" };
      const catalog: ModelCatalog = await fetchPiModels("pi", env, ["PI_API_KEY"], "/tmp/pi-agent");

      expect(assertPiAuthReachableInBoxMock).toHaveBeenCalledWith("/tmp/pi-agent", env, "pi");
      expect(spawnCliMock).toHaveBeenCalledTimes(1);
      expect(spawnCliMock).toHaveBeenCalledWith(
        "pi",
        ["--mode", "rpc", "--no-session", "--no-mcp", "--no-extensions"],
        expect.objectContaining({
          env,
          box: { allowEnv: ["PI_API_KEY"], engine: "piAgent", rw: ["/tmp/pi-agent"] },
        }),
      );
      expect(child.stdin.write).toHaveBeenCalledTimes(2);
      expect(killCliTreeMock).toHaveBeenCalledWith(child);
      expect(catalog).toEqual({
        default: "anthropic/default",
        options: [{ id: "anthropic/claude-4", label: "Claude 4", custom: true, provider: "anthropic" }],
      });
    });

    it("falls back to legacy args only when the first probe fails with unknown --no-mcp/--no-extensions flags", async () => {
      const firstChild = makeFakeChild();
      const secondChild = makeFakeChild();
      spawnCliMock
        .mockImplementationOnce(() => {
          queueMicrotask(() => {
            firstChild.stderr.write("error: unknown option '--no-mcp'\n");
            firstChild.emit("close", 2);
          });
          return firstChild;
        })
        .mockImplementationOnce(() => {
          queueMicrotask(() => {
            secondChild.stdout.write(
              `${JSON.stringify({
                type: "response",
                command: "get_available_models",
                success: true,
                data: { models: [{ provider: "openai", id: "gpt-4o" }] },
              })}\n`,
            );
          });
          return secondChild;
        });

      const catalog = await fetchPiModels("pi", {});
      expect(assertPiAuthReachableInBoxMock).not.toHaveBeenCalled();
      expect(spawnCliMock).toHaveBeenCalledTimes(2);
      expect(spawnCliMock).toHaveBeenNthCalledWith(
        2,
        "pi",
        ["--mode", "rpc", "--no-session"],
        expect.objectContaining({
          box: { allowEnv: [], engine: "piAgent", rw: [] },
        }),
      );
      expect(catalog).toEqual({
        default: "openai/gpt-4o",
        options: [{ id: "openai/gpt-4o", label: "gpt-4o", custom: true, provider: "openai" }],
      });
    });

    it("does not retry when first probe fails without flag rejection or when spawnCli throws", async () => {
      const failedChild = makeFakeChild();
      spawnCliMock.mockImplementationOnce(() => {
        queueMicrotask(() => {
          failedChild.stderr.write("authentication expired\n");
          failedChild.emit("close", 1);
        });
        return failedChild;
      });
      await expect(fetchPiModels("pi", {})).resolves.toEqual({ default: "", options: [] });
      expect(spawnCliMock).toHaveBeenCalledTimes(1);

      spawnCliMock.mockImplementationOnce(() => {
        throw new Error("ENOENT");
      });
      await expect(fetchPiModels("pi", {})).resolves.toEqual({ default: "", options: [] });
      expect(spawnCliMock).toHaveBeenCalledTimes(2);
    });
  });
});
