import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as procs from "../procs.ts";
import { BACKGROUND_SYSTEM_PROMPT, backgroundCallArgs, spawnBackgroundCall } from "./claude-background.ts";

describe("backgroundCallArgs", () => {
  it("defines a short one-line system prompt and strips built-in tools", () => {
    const args = backgroundCallArgs({ model: "claude-haiku-5-5", outputFormat: "text", supports: () => true, isolated: true });
    expect(Buffer.byteLength(BACKGROUND_SYSTEM_PROMPT)).toBeLessThan(200);
    expect(args).toContain("--tools");
  });
});

describe("spawnBackgroundCall", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("attaches an error listener to child.stdin so async EPIPE does not throw uncaught", () => {
    const stdin = new PassThrough();
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      kill: () => true,
    });
    let spawnedCwd = "";
    vi.spyOn(procs, "spawnCli").mockImplementation((_cli, _args, opts) => {
      spawnedCwd = String(opts?.cwd ?? "");
      return fakeChild as unknown as ReturnType<typeof procs.spawnCli>;
    });

    const { child, removeCwd } = spawnBackgroundCall("claude", ["-p"], {});
    try {
      expect(child.stdin.listenerCount("error")).toBeGreaterThan(0);
      expect(existsSync(spawnedCwd)).toBe(true);
      const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      expect(() => child.stdin.emit("error", epipe)).not.toThrow();
    } finally {
      removeCwd();
    }
    expect(existsSync(spawnedCwd)).toBe(false);
  });
});
