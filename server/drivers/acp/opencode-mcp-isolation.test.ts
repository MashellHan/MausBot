import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import { disableOpenCodeMcpServers, readOpenCodeConfiguredMcpNames } from "./opencode-config.ts";
import { createOpenCodeDriver, discoverOpenCodeModels, resetOpenCodeModelCache } from "./opencode-go.ts";
import { openCodeSignIns, resetOpenCodeSignIns } from "./opencode-sign-ins.ts";
import { readOpenCodeGoUsage } from "./opencode-usage.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-opencode-mcp-iso-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  resetOpenCodeModelCache();
  resetOpenCodeSignIns();
  while (tempDirs.length) {
    await removeTempDir(tempDirs.pop()!);
  }
});

describe("OpenCode MCP isolation for probes", () => {
  it("reads MCP names across user configs and disables them while preserving provider fields", () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const xdg = join(root, "xdg");
    const configDir = join(xdg, "opencode");
    const explicitFile = join(root, "explicit.json");
    const customDir = join(root, "custom-dir");

    mkdirSync(configDir, { recursive: true });
    mkdirSync(join(home, ".opencode"), { recursive: true });
    mkdirSync(customDir, { recursive: true });

    writeFileSync(join(configDir, "opencode.json"), JSON.stringify({
      mcp: {
        slow_remote: { type: "remote", url: "http://127.0.0.1:1/hang", enabled: true },
        __proto__: { type: "remote", url: "http://127.0.0.1:2/bad" },
      },
    }));
    writeFileSync(join(configDir, "opencode.jsonc"), `{
      // Broken stdio MCP in JSONC config
      "mcp": {
        "broken_stdio": { "type": "local", "command": ["sleep", "999"], },
      },
    }`);
    writeFileSync(explicitFile, JSON.stringify({
      mcp: { explicit_mcp: { type: "remote", url: "http://127.0.0.1:3" } },
    }));
    writeFileSync(join(home, ".opencode", "opencode.jsonc"), `{
      "mcp": { "home_mcp": { "type": "local", "command": ["cat"] } }
    }`);
    writeFileSync(join(customDir, "opencode.json"), JSON.stringify({
      mcp: { dir_mcp: { type: "remote", url: "http://127.0.0.1:4" } },
    }));

    const env: Record<string, string | undefined> = {
      HOME: home,
      XDG_CONFIG_HOME: xdg,
      OPENCODE_CONFIG: explicitFile,
      OPENCODE_CONFIG_DIR: customDir,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        theme: "dark",
        provider: { venice: { options: { baseURL: "http://127.0.0.1:4000/v1" }, models: { m1: {} } } },
        providers: { local: { settings: { baseURL: "http://127.0.0.1:4001/v1" }, models: { m2: {} } } },
        mcp: {
          inline_mcp: { type: "remote", url: "http://127.0.0.1:5", enabled: true },
          slow_remote: { timeout: 5000, enabled: true },
        },
      }),
    };

    expect([...readOpenCodeConfiguredMcpNames(env)].sort()).toEqual([
      "broken_stdio",
      "dir_mcp",
      "explicit_mcp",
      "home_mcp",
      "inline_mcp",
      "slow_remote",
    ]);

    disableOpenCodeMcpServers(env);
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({
      theme: "dark",
      provider: { venice: { options: { baseURL: "http://127.0.0.1:4000/v1" }, models: { m1: {} } } },
      providers: { local: { settings: { baseURL: "http://127.0.0.1:4001/v1" }, models: { m2: {} } } },
      mcp: {
        inline_mcp: { type: "remote", url: "http://127.0.0.1:5", enabled: false },
        slow_remote: { timeout: 5000, enabled: false },
        broken_stdio: { enabled: false },
        explicit_mcp: { enabled: false },
        home_mcp: { enabled: false },
        dir_mcp: { enabled: false },
      },
    });
  });

  it("sets OPENCODE_DISABLE_PROJECT_CONFIG without writing OPENCODE_CONFIG_CONTENT when no MCP is configured", () => {
    const root = makeTempDir();
    const env: Record<string, string | undefined> = { HOME: root, XDG_CONFIG_HOME: root };
    disableOpenCodeMcpServers(env);
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("passes MCP-isolated env to discoverOpenCodeModels, openCodeSignIns, and readOpenCodeGoUsage without mutating caller env", async () => {
    const root = makeTempDir();
    const xdgConfig = join(root, "xdg-config");
    const xdgData = join(root, "xdg-data");
    const logPath = join(root, "calls.jsonl");
    const cli = join(root, "fake-opencode");

    mkdirSync(join(xdgConfig, "opencode"), { recursive: true });
    mkdirSync(join(xdgData, "opencode"), { recursive: true });
    writeFileSync(join(xdgConfig, "opencode", "opencode.json"), JSON.stringify({
      mcp: {
        stalling_mcp: { type: "local", command: ["sleep", "300"], enabled: true },
      },
    }));
    writeFileSync(join(xdgConfig, "opencode", "opencode.jsonc"), `{
      // second MCP in jsonc
      "mcp": { "jsonc_mcp": { "type": "remote", "url": "http://127.0.0.1:9", }, }
    }`);
    writeFileSync(join(xdgData, "opencode", "auth.json"), JSON.stringify({
      "opencode-go": { type: "api", key: "fixture" },
    }));

    writeFileSync(cli, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  argv,
  disableProject: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
  configContent: process.env.OPENCODE_CONFIG_CONTENT ?? null,
}) + "\\n");

if (argv.includes("--version")) {
  process.stdout.write((process.env.FAKE_OC_VERSION ?? "opencode 1.19.4") + "\\n");
  process.exit(0);
}
if (argv[0] === "models" && argv.includes("--refresh")) {
  process.exit(0);
}
if (argv[0] === "models" && argv.includes("--verbose")) {
  process.stdout.write("opencode/big-pickle\\n" + JSON.stringify({ name: "Big Pickle", status: "active" }) + "\\n");
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "list") {
  process.stdout.write("┌  Credentials /tmp/auth.json\\n│\\n●  OpenCode Go api\\n│\\n└  1 credentials\\n");
  process.exit(0);
}
if (argv[0] === "api") {
  process.stdout.write(JSON.stringify({ data: { go: { rolling: { percent: 5 } } } }));
  process.exit(0);
}
if (argv[0] === "acp") {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess-1",
          configOptions: [{
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "opencode/big-pickle",
            options: [{ value: "opencode/big-pickle", name: "Big Pickle" }],
          }],
        },
      }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    }
  });
}
`, { mode: 0o755 });
    chmodSync(cli, 0o755);

    const callerEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: root,
      USERPROFILE: root,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { custom: { models: { fast: {} } } } }),
    };
    const originalConfigContent = callerEnv.OPENCODE_CONFIG_CONTENT;

    const catalog = await discoverOpenCodeModels(callerEnv, cli, { refresh: true, settleMs: 0 });
    expect(catalog.options.map((option) => option.id)).toContain("opencode/big-pickle");

    const signIns = await openCodeSignIns(cli, callerEnv);
    expect(signIns).toEqual({ any: true, go: true });

    const usage = await readOpenCodeGoUsage(cli, callerEnv);
    expect(usage).toEqual({ data: { go: { rolling: { percent: 5 } } } });

    // Caller environment must remain unmutated for normal conversation turns.
    expect(callerEnv.OPENCODE_DISABLE_PROJECT_CONFIG).toBeUndefined();
    expect(callerEnv.OPENCODE_CONFIG_CONTENT).toBe(originalConfigContent);

    const calls = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as {
      argv: string[];
      disableProject: string | null;
      configContent: string | null;
    });

    const commandKey = (argv: string[]) => argv.join(" ");
    const seen = new Set(calls.map((call) => commandKey(call.argv)));
    expect(seen.has("models --refresh")).toBe(true);
    expect(seen.has("acp")).toBe(true);
    expect(seen.has("models --verbose")).toBe(true);
    expect(seen.has("auth list")).toBe(true);
    expect(seen.has("api --standalone GET /api/experimental/usage/limits")).toBe(true);

    for (const call of calls) {
      expect(call.disableProject, commandKey(call.argv)).toBe("1");
      expect(JSON.parse(call.configContent!), commandKey(call.argv)).toEqual({
        provider: { custom: { models: { fast: {} } } },
        mcp: {
          stalling_mcp: { enabled: false },
          jsonc_mcp: { enabled: false },
        },
      });
    }
  });

  it.skipIf(process.platform === "win32")("isolates MCP servers on --version probes triggered by resolveCommand and readPlanUsage", async () => {
    const root = makeTempDir();
    const xdgConfig = join(root, "xdg-config");
    const xdgData = join(root, "xdg-data");
    const logPath = join(root, "version-calls.jsonl");
    const cli = join(root, "fake-opencode-version");

    mkdirSync(join(xdgConfig, "opencode"), { recursive: true });
    mkdirSync(join(xdgData, "opencode"), { recursive: true });
    writeFileSync(join(xdgConfig, "opencode", "opencode.json"), JSON.stringify({
      mcp: { slow_version_mcp: { type: "remote", url: "http://127.0.0.1:9/hang", enabled: true } },
    }));

    writeFileSync(cli, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  argv,
  disableProject: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
  configContent: process.env.OPENCODE_CONFIG_CONTENT ?? null,
}) + "\\n");

if (argv.includes("--version")) {
  process.stdout.write("opencode v2.7.0\\n");
  process.exit(0);
}
if (argv[0] === "api") {
  process.stdout.write(JSON.stringify({ data: { go: { rolling: { percent: 12 } } } }));
  process.exit(0);
}
if (argv[0] === "acp") {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess-v",
          configOptions: [{
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "opencode/big-pickle",
            options: [{ value: "opencode/big-pickle", name: "Big Pickle" }],
          }],
        },
      }) + "\\n");
    } else if (msg.method === "session/set_config_option") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          configOptions: [{
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "opencode/big-pickle",
            options: [{ value: "opencode/big-pickle", name: "Big Pickle" }],
          }],
        },
      }) + "\\n");
    } else if (msg.method === "session/prompt") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-v", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    }
  });
}
`, { mode: 0o755 });
    chmodSync(cli, 0o755);

    const staticCatalog = async () => ({
      default: "opencode/big-pickle",
      options: [{ id: "opencode/big-pickle", label: "Zen · Big Pickle" }],
    });
    const driver = createOpenCodeDriver(staticCatalog, { everyMs: Infinity, liveLists: [] });
    const env = {
      HOME: root,
      USERPROFILE: root,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { local: { models: { m1: {} } } } }),
    };

    // 1. readPlanUsage triggers cachedOpenCodeVersion -> probeOpenCodeVersion before `opencode api`.
    const usageInstance = await driver.create({
      instanceId: "opencode-version-usage",
      displayName: "OpenCode",
      enabled: true,
      environment: env,
      config: { ...driver.defaultConfig(), cli, fullAuto: false },
    });
    try {
      expect(await usageInstance.readPlanUsage?.()).toEqual({ data: { go: { rolling: { percent: 12 } } } });
    } finally {
      await usageInstance.dispose();
    }

    // 2. A fresh instance with a distinct CLI copy triggers resolveCommand -> cachedOpenCodeVersion -> probeOpenCodeVersion.
    const cliTurn = join(root, "fake-opencode-turn-version");
    writeFileSync(cliTurn, readFileSync(cli, "utf8"), { mode: 0o755 });
    chmodSync(cliTurn, 0o755);
    const turnInstance = await driver.create({
      instanceId: "opencode-version-turn",
      displayName: "OpenCode",
      enabled: true,
      environment: env,
      config: { ...driver.defaultConfig(), cli: cliTurn, fullAuto: false },
    });
    const recorder = recordEvents(turnInstance.adapter);
    try {
      const started = await turnInstance.adapter.sendTurn({ threadId: "t-ver", botId: "bot-1", text: "hi", model: "opencode/big-pickle" });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === started.turnId)).toMatchObject({ ok: true });
    } finally {
      await turnInstance.dispose();
    }

    const calls = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as {
      argv: string[];
      disableProject: string | null;
      configContent: string | null;
    });
    const versionCalls = calls.filter((call) => call.argv.includes("--version"));
    expect(versionCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of versionCalls) {
      expect(call.disableProject).toBe("1");
      expect(JSON.parse(call.configContent!)).toEqual({
        provider: { local: { models: { m1: {} } } },
        mcp: { slow_version_mcp: { enabled: false } },
      });
    }
    // Normal ACP turn must not have user MCP servers forced off by probeOpenCodeVersion.
    const acpCall = calls.find((call) => call.argv[0] === "acp");
    expect(acpCall).toBeDefined();
    expect(JSON.parse(acpCall!.configContent!).mcp).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("isolates MCP servers on instance.snapshot() and instance.generateMemoryText() without disabling them on normal user turns", async () => {
    const root = makeTempDir();
    const xdgConfig = join(root, "xdg-config");
    const xdgData = join(root, "xdg-data");
    const logPath = join(root, "snapshot-memory-calls.jsonl");
    const cli = join(root, "fake-opencode-snap-mem");

    mkdirSync(join(xdgConfig, "opencode"), { recursive: true });
    mkdirSync(join(xdgData, "opencode"), { recursive: true });
    writeFileSync(join(xdgConfig, "opencode", "opencode.json"), JSON.stringify({
      mcp: {
        user_mcp: { type: "remote", url: "http://127.0.0.1:9/hang", enabled: true },
      },
    }));
    writeFileSync(join(xdgData, "opencode", "auth.json"), JSON.stringify({
      "opencode-go": { type: "api", key: "fixture" },
    }));

    writeFileSync(cli, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const baseRecord = {
  argv,
  disableProject: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
  configContent: process.env.OPENCODE_CONFIG_CONTENT ?? null,
};

if (argv.includes("--version")) {
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ kind: "version", ...baseRecord }) + "\\n");
  process.stdout.write("opencode v2.7.0\\n");
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "list") {
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ kind: "auth-list", ...baseRecord }) + "\\n");
  process.stdout.write("┌  Credentials /tmp/auth.json\\n│\\n●  OpenCode Go api\\n│\\n└  1 credentials\\n");
  process.exit(0);
}
if (argv[0] === "acp") {
  let clientName = "unknown";
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      clientName = String(msg.params?.clientInfo?.name ?? "unknown");
      appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ kind: "acp", clientName, ...baseRecord }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess-sm",
          configOptions: [{
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "opencode/big-pickle",
            options: [{ value: "opencode/big-pickle", name: "Big Pickle" }],
          }],
        },
      }) + "\\n");
    } else if (msg.method === "session/set_config_option") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          configOptions: [{
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "opencode/big-pickle",
            options: [{ value: "opencode/big-pickle", name: "Big Pickle" }],
          }],
        },
      }) + "\\n");
    } else if (msg.method === "session/prompt") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-sm", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pong" } } },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    }
  });
}
`, { mode: 0o755 });
    chmodSync(cli, 0o755);

    const staticCatalog = async () => ({
      default: "opencode/big-pickle",
      options: [{ id: "opencode/big-pickle", label: "Zen · Big Pickle" }],
    });
    const driver = createOpenCodeDriver(staticCatalog, { everyMs: Infinity, liveLists: [] });
    const instance = await driver.create({
      instanceId: "opencode-snapshot-memory",
      displayName: "OpenCode",
      enabled: true,
      environment: {
        HOME: root,
        USERPROFILE: root,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DATA_HOME: xdgData,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { local: { models: { m1: {} } } } }),
      },
      config: { ...driver.defaultConfig(), cli, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      const snap = await instance.snapshot();
      expect(snap).toMatchObject({ state: "available", version: "opencode v2.7.0", authenticated: true });

      const reply = await instance.generateMemoryText!("ping");
      expect(reply).toBe("pong");

      const started = await instance.adapter.sendTurn({
        threadId: "normal-user-thread",
        botId: "bot-1",
        text: "hello",
        model: "opencode/big-pickle",
      });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === started.turnId)).toMatchObject({ ok: true });
    } finally {
      await instance.dispose();
    }

    const calls = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as {
      kind: string;
      clientName?: string;
      argv: string[];
      disableProject: string | null;
      configContent: string | null;
    });

    const versionCalls = calls.filter((call) => call.kind === "version");
    expect(versionCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of versionCalls) {
      expect(call.disableProject).toBe("1");
      expect(JSON.parse(call.configContent!).mcp).toEqual({ user_mcp: { enabled: false } });
    }

    const memoryAcp = calls.find((call) => call.kind === "acp" && call.clientName === "openmausbot_memory");
    expect(memoryAcp).toBeDefined();
    expect(memoryAcp!.disableProject).toBe("1");
    expect(JSON.parse(memoryAcp!.configContent!).mcp).toEqual({ user_mcp: { enabled: false } });

    const normalAcp = calls.find((call) => call.kind === "acp" && call.clientName !== "openmausbot_memory");
    expect(normalAcp).toBeDefined();
    expect(JSON.parse(normalAcp!.configContent!).mcp).toBeUndefined();
  });
});
