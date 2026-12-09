// Every test file gets a throwaway home, so DATA_DIR (~/.openmausbot) never touches the real one;
// os.homedir() reads HOME / USERPROFILE at call time, and this runs before server/config.ts is imported.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, afterEach } from "vitest";

import { removeTempDir } from "./cleanup.ts";
import { noHostContainerEnv } from "./container-env.ts";

// Every server and fake CLI a test starts compiles the same TypeScript again; a cache shared by all of a run's workers
// keeps the compiled code (keyed by its source, so a changed file or a clock hook's rewrite compiles afresh).
process.env.NODE_COMPILE_CACHE ??= join(tmpdir(), "omb-node-compile-cache");
// Hosted Linux runners may expose working bwrap. Cloud fixtures exercise fake engines without a box;
// mask its probe through PATH so their child servers get the same test environment on every runner image.
if (process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" &&
    process.env.RUNNER_ENVIRONMENT !== "self-hosted" && !process.env.OMB_TEST_BWRAP_SHIM) {
  const shimDir = mkdtempSync(join(tmpdir(), "omb-test-no-bwrap-"));
  writeFileSync(join(shimDir, "bwrap"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  process.env.PATH = `${shimDir}${process.env.PATH ? delimiter + process.env.PATH : ""}`;
  process.env.OMB_TEST_BWRAP_SHIM = shimDir;
  process.once("exit", () => rmSync(shimDir, { recursive: true, force: true }));
}

const home = mkdtempSync(join(tmpdir(), "omb-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
Object.assign(process.env, noHostContainerEnv(home));
// A provider that answers 5xx retries with backoff: no test should wait out real seconds.
process.env.FAKE_OPENAI_COMPAT_RETRY_SCALE ??= "0.001";
// OMB_DATA_DIR must never escape the throwaway home the suite deletes.
delete process.env.OMB_DATA_DIR;
// The model manifest comes from the bundled copy in tests; refreshing it would be a network call in every server boot.
process.env.OMB_DISABLE_MODEL_MANIFEST_FETCH = "1";
// Do not let a developer's Hermes global config path leak into per-test homes.
delete process.env.HERMES_HOME;
// A ChatGPT-plan turn links the person's Codex home ($CODEX_HOME or ~/.codex) into its own: keep it in the throwaway home.
delete process.env.CODEX_HOME;
// Pi turns copy from the person's Pi agent folder ($PI_CODING_AGENT_DIR or ~/.pi/agent): keep it in the throwaway home.
delete process.env.PI_CODING_AGENT_DIR;
// Do not let host Gemini/Antigravity API or CLI env vars leak into test runtime resolution.
for (const name of ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL", "AGY_RAVEN_BASE_URL", "AGY_CLI_DISABLE_AUTO_UPDATE"]) delete process.env[name];
// The canonical event log's bounds are server settings; a developer's shell must not shrink a test bus's queue.
for (const name of ["OMB_EVENT_LOG_BATCH_LINES", "OMB_EVENT_LOG_QUEUE_BYTES", "OMB_EVENT_LOG_QUEUE_EVENTS", "OMB_EVENT_LOG_DRAIN_THREADS"]) delete process.env[name];
// No server in a test downloads the project's announcement cards; its tests hand the store a fake fetch.
process.env.OMB_DISABLE_ANNOUNCEMENTS = "1";
// Named explicitly although homedir() already covers it: the device tests delete this directory wholesale.
process.env.OMB_COMPANION_DIR = join(home, ".openmausbot-companion");

// Product code follows navigator.language; pin it so English assertions do not depend on the host locale.
Object.defineProperty(globalThis.navigator, "language", { value: "en", configurable: true });
// Page tests drive the live feed through a fake EventSource; without this a direct page would open a real socket first.
if ("window" in globalThis) Reflect.deleteProperty(globalThis, "WebSocket");

// Windows will not remove a directory holding an open SQLite database: close it before the reset. message-db.ts
// registers its close once a test loads it: importing it here would load SQLite (about 0.25 s) in every file, most of
// which never open it.
const hooks = globalThis as { ombCloseMessageDb?: () => void };
const closeMessageDb = () => hooks.ombCloseMessageDb?.();
afterEach(closeMessageDb);

// Windows holds a live process's cwd, and a just-killed CLI lets go a beat after the kill returns.
afterAll(async () => {
  closeMessageDb();
  await removeTempDir(home);
});
