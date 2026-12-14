import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { RuntimeEvent } from "../contracts.ts";
import { withModelProviderRoutes } from "../model-provider-routes.ts";
import { BUILT_IN_DRIVERS } from "./builtIn.ts";
import {
  buildFreehandArgs,
  FreehandDriver,
  parseFreehandModels,
  readFreehandLocalMeta,
  readFreehandSettings,
  saveFreehandSettings,
} from "./freehand.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFakeFreehandCli(dir: string): string {
  const script = join(dir, "fake-freehand");
  writeFileSync(
    script,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("freehand 0.1.3\\n");
  process.exit(0);
}
if (args[0] === "status") {
  process.stdout.write("Provider of new sessions: openai-responses\\n");
  process.exit(0);
}
if (args[0] === "models") {
  process.stdout.write("gemini-4-neon\\ngpt-6.1-sol\\n");
  process.exit(0);
}
const input = fs.readFileSync(0, "utf8");
const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 ? args[modelIdx + 1] : "gemini-4-neon";
const effortIdx = args.indexOf("--effort");
const effort = effortIdx >= 0 ? args[effortIdx + 1] : "none";
const resumeIdx = args.indexOf("--resume");
const resume = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
emit({ type: "session", schema: 1, id: resume || "20261210-120000-abc123", version: "0.1.3", resumed: Boolean(resume) });
emit({ type: "reasoning", delta: "checking " });
emit({ type: "tool_start", name: "bash", args: { command: "echo ok" } });
emit({ type: "tool_end", name: "bash", result: "ok\\n[exit 0]" });
emit({ type: "text", delta: "reply:" + model + ":" + effort + ":" + input.trim().slice(0, 40) });
emit({
  type: "result",
  status: "done",
  summary: "done",
  model,
  usage: { input_tokens: 120, cached_tokens: 40, output_tokens: 25, cost_usd: 0.002 },
});
`,
    "utf8",
  );
  chmodSync(script, 0o755);
  return script;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("FreehandDriver", () => {
  it("is registered in BUILT_IN_DRIVERS", () => {
    expect(BUILT_IN_DRIVERS.some((driver) => driver.driverKind === "freehandAgent")).toBe(true);
  });

  it("parses models and local gateway metadata, grouping loopback origins with other engines", () => {
    const home = makeTempDir("omb-freehand-home-");
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        gateway: { api_base: "http://127.0.0.1:7024/v1", api_key_env: "RAVEN_API_KEY" },
        model: "gemini-4-neon",
      }),
    );
    writeFileSync(
      join(home, "models.json"),
      JSON.stringify({
        models: {
          "gemini-4-neon": { display_name: "Gemini 4 Neon", context_window: 1048576 },
          "gpt-6.1-sol": { display_name: "GPT-6.1 Sol", context_window: 1050000 },
        },
      }),
    );

    const meta = readFreehandLocalMeta({ FREEHAND_HOME: home });
    expect(meta.defaultModel).toBe("gemini-4-neon");
    expect(meta.hasGateway).toBe(true);
    expect(meta.apiBase).toBe("http://127.0.0.1:7024/v1");

    const catalog = parseFreehandModels("gemini-4-neon\ngpt-6.1-sol\n", meta);
    expect(catalog.default).toBe("gemini-4-neon");
    expect(catalog.options.map((o) => [o.id, o.label, o.contextWindow])).toEqual([
      ["gemini-4-neon", "Gemini 4 Neon", 1048576],
      ["gpt-6.1-sol", "GPT-6.1 Sol", 1050000],
    ]);

    const resolved = withModelProviderRoutes(
      [
        {
          instanceId: "pi",
          driverKind: "piAgent",
          models: {
            default: "raven/gpt-6.1-sol",
            options: [{
              id: "raven/gpt-6.1-sol",
              label: "GPT-6.1 Sol",
              providerRoute: { id: "configured:raven", label: "Raven (Local)", provenance: "configured", connectionGroup: "loopback:1111222233334444" },
              loopbackOrigin: catalog.options[0]!.loopbackOrigin!.replace("origin-only:", "origin:"),
            }],
          },
        },
        { instanceId: "freehand", driverKind: "freehandAgent", models: catalog },
      ],
      {},
    ) as Array<{ instanceId: string; models: { options: Array<{ providerRoute?: { connectionGroup?: string; label?: string } }> } }>;

    expect(resolved[1]!.models.options[0]!.providerRoute).toMatchObject({
      connectionGroup: "loopback:1111222233334444",
      label: "Raven (Local)",
    });
  });

  it("builds CLI arguments for model, effort, and session resume", () => {
    expect(buildFreehandArgs({ model: "gemini-4-neon", effort: "high" })).toEqual([
      "-p", "-", "--json", "--model", "gemini-4-neon", "--effort", "high",
    ]);
    expect(buildFreehandArgs({ model: "gemini-4-neon", resumeCursor: "20261210-120000-abc123" })).toEqual([
      "-p", "-", "--json", "--model", "gemini-4-neon", "--resume", "20261210-120000-abc123",
    ]);
    expect(buildFreehandArgs({ model: "gemini-4-neon", resumeCursor: "20261210-120000-abc123", sessionReset: true })).toEqual([
      "-p", "-", "--json", "--model", "gemini-4-neon",
    ]);
  });

  it("discovers models, checks availability, and streams a turn end-to-end", async () => {
    const dir = makeTempDir("omb-freehand-cli-");
    const home = join(dir, "freehand-home");
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ gateway: { api_base: "http://127.0.0.1:7024/v1" }, model: "gemini-4-neon" }),
    );
    writeFileSync(
      join(home, "models.json"),
      JSON.stringify({ models: { "gemini-4-neon": { display_name: "Gemini 4 Neon", context_window: 1048576 } } }),
    );
    const cli = writeFakeFreehandCli(dir);

    const instance = await FreehandDriver.create({
      instanceId: "freehand-test",
      displayName: "Freehand",
      environment: { FREEHAND_HOME: home },
      enabled: true,
      config: { cli },
    });
    try {
      await instance.refreshModels?.();
      expect(instance.models.options.map((option) => option.id)).toEqual(["gemini-4-neon", "gpt-6.1-sol"]);
      expect(await instance.snapshot()).toEqual({ state: "available", version: "freehand 0.1.3", authenticated: true });

      const events: RuntimeEvent[] = [];
      const done = new Promise<void>((resolve) => {
        instance.adapter.onEvent((event) => {
          events.push(event);
          if (event.type === "turn.completed") resolve();
        });
      });

      await instance.adapter.sendTurn({
        threadId: "t-1",
        text: "hello freehand",
        model: "gemini-4-neon",
        effort: "medium",
        cwd: dir,
      });
      await done;

      expect(events.some((e) => e.type === "session.started" && e.sessionId === "20261210-120000-abc123")).toBe(true);
      expect(events.some((e) => e.type === "content.delta" && e.streamKind === "reasoning_text")).toBe(true);
      expect(events.some((e) => e.type === "item.started" && e.itemType === "tool" && e.title === "bash")).toBe(true);
      expect(events.some((e) => e.type === "item.completed" && e.itemType === "tool" && e.ok === true)).toBe(true);
      expect(events.some((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("reply:gemini-4-neon:medium:hello freehand"))).toBe(true);
      expect(events.some((e) => e.type === "thread.token-usage.updated" && e.input === 80 && e.cachedInput === 40 && e.output === 25 && e.contextWindow === 1048576)).toBe(true);
      expect(events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: true, stopReason: "end_turn", cost: 0.002 });
    } finally {
      await instance.dispose();
    }
  });

  it("reads and persists Freehand gateway settings atomically with private auth.json permissions", () => {
    const home = makeTempDir("omb-freehand-settings-");
    const env = { FREEHAND_HOME: home };
    expect(FreehandDriver.install?.signInCommand).toBe("freehand login");
    expect(readFreehandSettings(env)).toEqual({
      apiBase: "",
      apiKeyEnv: "FREEHAND_API_KEY",
      model: "",
      hasSavedKey: false,
      hasGateway: false,
    });

    const saved = saveFreehandSettings({
      apiBase: "http://127.0.0.1:7024/v1",
      apiKeyEnv: "RAVEN_API_KEY",
      apiKey: "sk-freehand-secret",
      model: "gemini-4-neon",
    }, env);
    expect(saved).toEqual({
      apiBase: "http://127.0.0.1:7024/v1",
      apiKeyEnv: "RAVEN_API_KEY",
      model: "gemini-4-neon",
      hasSavedKey: true,
      hasGateway: true,
    });
    expect(readFreehandLocalMeta(env)).toMatchObject({
      defaultModel: "gemini-4-neon",
      apiBase: "http://127.0.0.1:7024/v1",
      hasGateway: true,
    });

    expect(() => saveFreehandSettings({ apiBase: "ftp://invalid.test" }, env)).toThrow(/http/i);
    expect(() => saveFreehandSettings({ apiKeyEnv: "bad-name" }, env)).toThrow(/uppercase/i);
  });
});
