import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { currentEngineCatalog } from "../../model-manifest/manifest.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import {
  applyKimiLocalModelEnv,
  ensureKimiInjectAlias,
  KIMI_DEVICE_SIGN_IN,
  KimiAgentDriver,
  kimiSignInRefused,
} from "./kimi.ts";

const FAKE_CLI = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));

function writeToken(root: string, file: string, content: string): string {
  const dir = join(root, "credentials");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, file);
  writeFileSync(path, content);
  return path;
}

describe("Kimi credential and device sign-in helpers", () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "omb-kimi-creds-"));
  });

  afterEach(async () => {
    await removeTempDir(scratch);
  });

  it("recognizes kimi.com and kimi.ai env-hashed token files while ignoring unrelated files", () => {
    const env = { KIMI_CODE_HOME: scratch };
    expect(KIMI_DEVICE_SIGN_IN.signedIn!(env, "kimi")).toBe(false);
    expect(KIMI_DEVICE_SIGN_IN.signInState!(env)).toBe("signed-out");
    expect(kimiSignInRefused(env)).toBe(false);

    writeToken(scratch, "other.json", JSON.stringify({ access_token: "at-other", refresh_token: "rt-other" }));
    expect(KIMI_DEVICE_SIGN_IN.signedIn!(env, "kimi")).toBe(false);
    expect(KIMI_DEVICE_SIGN_IN.signInState!(env)).toBe("signed-out");

    writeToken(scratch, "kimi-code-env-deadbeef.json", JSON.stringify({ access_token: "at-global", refresh_token: "rt-global" }));
    expect(KIMI_DEVICE_SIGN_IN.signedIn!(env, "kimi")).toBe(true);
    expect(KIMI_DEVICE_SIGN_IN.signInState!(env)).toBe("signed-in");
    expect(kimiSignInRefused(env)).toBe(false);
  });

  it("treats unparseable or non-object token files as signed-out without flagging refused", () => {
    const env = { KIMI_CODE_HOME: scratch };
    writeToken(scratch, "kimi-code.json", "{not-json");
    expect(KIMI_DEVICE_SIGN_IN.signedIn!(env, "kimi")).toBe(false);
    expect(KIMI_DEVICE_SIGN_IN.signInState!(env)).toBe("signed-out");
    expect(kimiSignInRefused(env)).toBe(false);

    writeToken(scratch, "kimi-code.json", "null");
    expect(KIMI_DEVICE_SIGN_IN.signedIn!(env, "kimi")).toBe(false);
    expect(kimiSignInRefused(env)).toBe(false);
  });

  it("reports kimiSignInRefused only when every held token is a revoked tombstone", () => {
    const env = { KIMI_CODE_HOME: scratch };
    writeToken(scratch, "kimi-code.json", JSON.stringify({ access_token: "", refresh_token: "" }));
    expect(kimiSignInRefused(env)).toBe(true);
    expect(KIMI_DEVICE_SIGN_IN.signedIn!(env, "kimi")).toBe(false);
    expect(KIMI_DEVICE_SIGN_IN.signInState!(env)).toBe("signed-out");

    // A valid regional login alongside a tombstone still counts as signed in and not refused.
    writeToken(scratch, "kimi-code-env-0123abcd.json", JSON.stringify({ access_token: "at-live", refresh_token: "" }));
    expect(KIMI_DEVICE_SIGN_IN.signedIn!(env, "kimi")).toBe(true);
    expect(kimiSignInRefused(env)).toBe(false);
  });

  it("removes only Kimi credential files during removeCredentials", () => {
    const env = { KIMI_CODE_HOME: scratch };
    const main = writeToken(scratch, "kimi-code.json", JSON.stringify({ access_token: "a", refresh_token: "r" }));
    const regional = writeToken(scratch, "kimi-code-env-abcdef09.json", JSON.stringify({ access_token: "a2", refresh_token: "r2" }));
    const unrelated = writeToken(scratch, "keep-me.json", JSON.stringify({ keep: true }));

    KIMI_DEVICE_SIGN_IN.removeCredentials!(env);

    expect(existsSync(main)).toBe(false);
    expect(existsSync(regional)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
    expect(KIMI_DEVICE_SIGN_IN.signInState!(env)).toBe("signed-out");
  });

  it("maps CLI login failures to sanitized messages without leaking raw output", () => {
    expect(KIMI_DEVICE_SIGN_IN.failure("Login failed: Device authorization timed out (token=secret-123)")).toBe(
      "The Kimi sign-in code expired. Start sign-in again for a new code.",
    );
    expect(KIMI_DEVICE_SIGN_IN.failure("Code EXPIRED while polling")).toBe(
      "The Kimi sign-in code expired. Start sign-in again for a new code.",
    );
    expect(KIMI_DEVICE_SIGN_IN.failure("Login cancelled: user declined")).toBe(
      "Kimi sign-in was declined in the browser. Start sign-in again to try once more.",
    );
    expect(KIMI_DEVICE_SIGN_IN.failure("access_denied by authorization server")).toBe(
      "Kimi sign-in was declined in the browser. Start sign-in again to try once more.",
    );
    expect(KIMI_DEVICE_SIGN_IN.failure("ECONNREFUSED secret-bearer-value")).toBe(
      "Kimi sign-in did not finish. Check the server's connection, then try again.",
    );
  });
});

describe("ensureKimiInjectAlias and applyKimiLocalModelEnv edge cases", () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "omb-kimi-toml-"));
  });

  afterEach(async () => {
    await removeTempDir(scratch);
  });

  it("returns non-inject and unknown-host model ids unchanged without writing config.toml", () => {
    const env = { KIMI_CODE_HOME: scratch };
    expect(ensureKimiInjectAlias("kimi-code/kimi-for-coding", env)).toBe("kimi-code/kimi-for-coding");
    expect(ensureKimiInjectAlias("unknown::model-x", env)).toBe("unknown::model-x");
    expect(existsSync(join(scratch, "config.toml"))).toBe(false);
  });

  it("writes config under KIMI_CODE_HOME, replaces slashes in alias, and escapes special keys", () => {
    const env = { KIMI_CODE_HOME: scratch };
    const alias = ensureKimiInjectAlias("omlx::org/qwen3-coder", env);
    expect(alias).toBe("omlx/org-qwen3-coder");
    const text = readFileSync(join(scratch, "config.toml"), "utf8");
    expect(text).toContain("[providers.omlx]");
    expect(text).toContain('[models."omlx/org-qwen3-coder"]');
    expect(text).toContain('model = "org/qwen3-coder"');
    expect(text).toContain('protocol = "openai"');
    expect(text).toContain("max_context_size = 262144");
  });

  it("handles \\U unicode escapes, rejects surrogate or out-of-range escapes, and skips multiline literal strings", () => {
    writeFileSync(
      join(scratch, "config.toml"),
      [
        '[models."omlx/GLM-\\U00000035.2-fp8"]',
        'provider = "omlx"',
        'model = "GLM-5.2-fp8"',
        "notes = '''",
        '[models."omlx/fake"]',
        "protocol = \"ignored\"",
        "'''",
        "",
        '[models."omlx/bad-\\uD800"]',
        'provider = "omlx"',
        "",
        '[models."omlx/bad-\\U00110000"]',
        'provider = "omlx"',
        "",
      ].join("\n"),
    );

    ensureKimiInjectAlias("omlx::GLM-5.2-fp8", { KIMI_CODE_HOME: scratch });
    const text = readFileSync(join(scratch, "config.toml"), "utf8");
    // Matched the \U-escaped heading instead of appending a duplicate table.
    expect(text.match(/\[models\."omlx\/GLM-/g)?.length).toBe(1);
    expect(text).toContain('protocol = "openai"');
    expect(text).toContain("max_context_size = 262144");
    expect(text).toContain("[providers.omlx]");
  });

  it("sets KIMI_MODEL_DISPLAY_NAME and ignores unknown local hosts in applyKimiLocalModelEnv", () => {
    const env: Record<string, string | undefined> = {};
    applyKimiLocalModelEnv(env, "lmstudio::qwen3:14b");
    expect(env).toEqual({
      KIMI_MODEL_NAME: "qwen3:14b",
      KIMI_MODEL_API_KEY: "lm-studio",
      KIMI_MODEL_BASE_URL: "http://127.0.0.1:1234/v1",
      KIMI_MODEL_PROVIDER_TYPE: "openai",
      KIMI_MODEL_DISPLAY_NAME: "qwen3:14b (LM Studio)",
    });

    const untouched: Record<string, string | undefined> = {};
    applyKimiLocalModelEnv(untouched, "not-a-host::qwen3");
    expect(untouched).toEqual({});
  });
});

describe("KimiAgentDriver catalog, env isolation, and turn execution", () => {
  let scratch: string;
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;

  beforeEach(() => {
    ensureDirs();
    scratch = mkdtempSync(join(tmpdir(), "omb-kimi-driver-"));
  });

  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
    recorder = undefined;
    await removeTempDir(scratch);
  });

  it("merges custom [model.*] and [models.*] entries from config.toml while filtering local inject aliases, duplicates, and invalid slugs", async () => {
    const fixed = currentEngineCatalog("kimi");
    const existingId = fixed.options[0]!.id;
    writeFileSync(
      join(scratch, "config.toml"),
      [
        "# Custom Kimi models",
        `[models."${existingId}"]`,
        'name = "Duplicate Fixed Model"',
        "",
        '[model."moonshot-cn/kimi-k2.6"]',
        'name = "Moonshot CN K2.6"',
        "",
        "[models.team-custom]",
        'label = "Team Custom Label"',
        "",
        '[models."omlx/GLM-5.2-fp8"]',
        'name = "Injected Local Should Be Hidden"',
        "",
        '[models."bad slug with spaces"]',
        'name = "Invalid Slug"',
        "",
        "[providers.omlx]",
        'type = "openai_legacy"',
        "",
      ].join("\n"),
    );

    instance = await KimiAgentDriver.create({
      instanceId: "kimi-catalog-custom",
      displayName: "Kimi",
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
      environment: {
        HOME: scratch,
        USERPROFILE: scratch,
        KIMI_CODE_HOME: scratch,
        OPENMAUSBOT_PROBE_LOCAL_INJECT: "0",
      },
    });
    const catalog = instance.models!;

    expect(catalog.default).toBe(fixed.default);
    expect(catalog.options.filter((opt) => opt.id === existingId)).toHaveLength(1);
    expect(catalog.options).toContainEqual({
      id: "moonshot-cn/kimi-k2.6",
      label: "Moonshot CN K2.6",
      custom: true,
    });
    expect(catalog.options).toContainEqual({
      id: "team-custom",
      label: "Team Custom Label",
      custom: true,
    });
    expect(catalog.options.some((opt) => opt.id === "omlx/GLM-5.2-fp8")).toBe(false);
    expect(catalog.options.some((opt) => opt.id === "bad slug with spaces")).toBe(false);
  });

  it("falls back to the fixed manifest catalog when config.toml is absent", async () => {
    const fixed = currentEngineCatalog("kimi");
    instance = await KimiAgentDriver.create({
      instanceId: "kimi-catalog-fallback",
      displayName: "Kimi",
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
      environment: {
        HOME: scratch,
        USERPROFILE: scratch,
        KIMI_CODE_HOME: join(scratch, "missing-root"),
        OPENMAUSBOT_PROBE_LOCAL_INJECT: "0",
      },
    });
    const catalog = instance.models!;
    expect(catalog).toEqual(fixed);
  });

  it("strips API keys and stale KIMI_MODEL_* vars, passes -m before acp, and prepends system text to prompts", async () => {
    const dumpPath = join(scratch, "launch.json");
    const kimiHome = join(scratch, "kimi-home");
    mkdirSync(kimiHome, { recursive: true });
    writeToken(kimiHome, "kimi-code.json", JSON.stringify({ access_token: "at-1", refresh_token: "rt-1" }));

    instance = await KimiAgentDriver.create({
      instanceId: "kimi-driver-fixture",
      displayName: "Kimi",
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
      environment: {
        HOME: scratch,
        USERPROFILE: scratch,
        KIMI_CODE_HOME: kimiHome,
        OPENMAUSBOT_PROBE_LOCAL_INJECT: "0",
        MOONSHOT_API_KEY: "sk-moonshot-leak",
        KIMI_API_KEY: "sk-kimi-leak",
        KIMI_MODEL_NAME: "stale-local-model",
        KIMI_MODEL_BASE_URL: "http://127.0.0.1:9999/v1",
        KIMI_MODEL_API_KEY: "stale-key",
        KIMI_MODEL_PROVIDER_TYPE: "openai",
        KIMI_MODEL_DISPLAY_NAME: "Stale Local",
        FAKE_ACP_DUMP: dumpPath,
        FAKE_ACP_DUMP_PROMPT: "1",
        FAKE_ACP_MODELS: "kimi-code/kimi-for-coding,moonshot-cn/kimi-k2.6",
      },
    });
    recorder = recordEvents(instance.adapter);

    const { turnId } = await instance.adapter.sendTurn({
      threadId: "kimi-env-chat",
      system: "Follow strict rules.",
      text: "Say hello.",
      model: "moonshot-cn/kimi-k2.6",
    });

    await expect(
      recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId),
    ).resolves.toMatchObject({ ok: true });

    const dumped = JSON.parse(readFileSync(dumpPath, "utf8")) as {
      argv: string[];
      env: Record<string, string | undefined>;
    };
    expect(dumped.argv).toEqual(["-m", "moonshot-cn/kimi-k2.6", "acp"]);
    expect(dumped.env.MOONSHOT_API_KEY).toBeUndefined();
    expect(dumped.env.KIMI_API_KEY).toBeUndefined();
    expect(dumped.env.KIMI_MODEL_NAME).toBeUndefined();
    expect(dumped.env.KIMI_MODEL_BASE_URL).toBeUndefined();
    expect(dumped.env.KIMI_MODEL_API_KEY).toBeUndefined();
    expect(dumped.env.KIMI_MODEL_PROVIDER_TYPE).toBeUndefined();
    expect(dumped.env.KIMI_MODEL_DISPLAY_NAME).toBeUndefined();

    const promptParts = JSON.parse(readFileSync(`${dumpPath}.prompt.json`, "utf8")) as Array<{
      type?: string;
      text?: string;
    }>;
    expect(promptParts[0]).toMatchObject({ type: "text", text: "Follow strict rules.\n\nSay hello." });
  });

  it("does not trigger expired sign-in notice on an empty reply during a local inject turn even if OAuth was refused", async () => {
    const kimiHome = join(scratch, "kimi-local");
    writeToken(kimiHome, "kimi-code.json", JSON.stringify({ access_token: "", refresh_token: "" }));

    instance = await KimiAgentDriver.create({
      instanceId: "kimi-local-empty",
      displayName: "Kimi",
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
      environment: {
        HOME: scratch,
        USERPROFILE: scratch,
        KIMI_CODE_HOME: kimiHome,
        OPENMAUSBOT_PROBE_LOCAL_INJECT: "0",
        FAKE_ACP_MODE: "empty-reply",
        FAKE_ACP_MODELS: "omlx/local-model",
      },
    });
    recorder = recordEvents(instance.adapter);

    const { turnId } = await instance.adapter.sendTurn({
      threadId: "kimi-local-chat",
      text: "ping",
      model: "omlx::local-model",
    });

    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "empty_turn" });
    expect(recorder.events).not.toContainEqual(
      expect.objectContaining({
        type: "runtime.error",
        text: expect.objectContaining({ key: "chat.notice.kimiSignInExpired" }),
      }),
    );
  });
});
