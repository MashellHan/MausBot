import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  MANAGED_COMPANION_ENDPOINT_FIELD,
  MANAGED_COMPANION_ORIGIN_VERSION,
  MANAGED_COMPANION_ORIGIN_VERSION_FIELD,
  MANAGED_COMPANION_RELEASE_AT_FIELD,
  MANAGED_COMPANION_TOKEN_FIELD,
  cleanupStaleManagedCompanionTokens,
  createManagedCompanionTunnel,
  managedCompanionTunnelAccess,
  normalizeManagedCompanionEndpoint,
  resolveCloudflaredBinary,
  resolveManagedCompanionGuardian,
  stagedCloudflaredPath,
  withManagedCompanionTunnelAccess,
  withoutManagedCompanionTunnelAccess,
} from "./managed-companion-tunnel.mjs";

const TOKEN = `eyJ${"x".repeat(80)}=`;
const ENDPOINT = "https://c-device-edge.openmausbot.com";
const BINARY = "/trusted/cloudflared";
const GUARDIAN = "/trusted/managed-companion-guardian-main.mjs";
const RUNTIME = "/trusted/electron";
const ORIGIN_TARGET =
  process.platform === "win32"
    ? {
        pid: 41414,
        socketPath:
          "\\\\.\\pipe\\openmausbot-companion-origin-41414-12345678-1234-1234-1234-123456789abc",
      }
    : { pid: 41414, socketPath: "/tmp/omb-companion-origin-node-test/origin.sock" };

function mkTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-managed-tunnel-node-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeChild({ pid = 5001, ignoreStdinEnd = false } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdinEnded = 0;
  child.killSignals = [];
  child.stdin = {
    end: () => {
      child.stdinEnded += 1;
      if (ignoreStdinEnd) return;
      queueMicrotask(() => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.exitCode = 0;
        child.emit("exit", 0, null);
      });
    },
  };
  child.kill = (signal) => {
    child.killSignals.push(signal);
    if (child.exitCode !== null || child.signalCode !== null) return true;
    child.signalCode = signal;
    queueMicrotask(() => child.emit("exit", null, signal));
    return true;
  };
  return child;
}

test("normalizeManagedCompanionEndpoint and credential helpers enforce strict origin, token bounds, and version gate", () => {
  // Valid origins normalize case and trailing slash
  assert.equal(normalizeManagedCompanionEndpoint("  https://C-Edge.OpenMausBot.com/  "), "https://c-edge.openmausbot.com");
  assert.equal(normalizeManagedCompanionEndpoint("https://c-edge.openmausbot.com:8443"), "https://c-edge.openmausbot.com:8443");

  // Reject non-strings, fragments, queries, non-root paths, credentials, and http
  for (const invalid of [
    null,
    undefined,
    123,
    "",
    "   ",
    "not-a-url",
    "http://c-edge.openmausbot.com",
    "https://c-edge.openmausbot.com/subpath",
    "https://c-edge.openmausbot.com#hash",
    "https://c-edge.openmausbot.com?foo=1",
    "https://user@c-edge.openmausbot.com",
    "https://user:pass@c-edge.openmausbot.com",
  ]) {
    assert.equal(normalizeManagedCompanionEndpoint(invalid), "");
  }

  // Token bounds: whitespace, NUL, too short (<40 bytes), too long (>16 KiB)
  const validCreds = {
    [MANAGED_COMPANION_ENDPOINT_FIELD]: ENDPOINT,
    [MANAGED_COMPANION_TOKEN_FIELD]: TOKEN,
    [MANAGED_COMPANION_ORIGIN_VERSION_FIELD]: MANAGED_COMPANION_ORIGIN_VERSION,
  };
  assert.deepEqual(managedCompanionTunnelAccess(validCreds), { endpoint: ENDPOINT, token: TOKEN });

  for (const badToken of [
    "x".repeat(39),
    "x".repeat(16 * 1024 + 1),
    ` ${"x".repeat(50)}`,
    `${"x".repeat(25)}\n${"x".repeat(25)}`,
    `${"x".repeat(25)}\t${"x".repeat(25)}`,
    `${"x".repeat(25)}\0${"x".repeat(25)}`,
    `${"x".repeat(25)} ${"x".repeat(25)}`,
    12345,
  ]) {
    assert.equal(
      managedCompanionTunnelAccess({ ...validCreds, [MANAGED_COMPANION_TOKEN_FIELD]: badToken }),
      null,
    );
  }

  // Version gate rejects version 1 and missing version
  assert.equal(
    managedCompanionTunnelAccess({ ...validCreds, [MANAGED_COMPANION_ORIGIN_VERSION_FIELD]: 1 }),
    null,
  );
  assert.equal(
    managedCompanionTunnelAccess({ ...validCreds, [MANAGED_COMPANION_ORIGIN_VERSION_FIELD]: undefined }),
    null,
  );

  // withManagedCompanionTunnelAccess clears release timestamp and preserves unrelated fields
  const next = withManagedCompanionTunnelAccess(
    { otherSecret: "keep", [MANAGED_COMPANION_RELEASE_AT_FIELD]: 999 },
    { endpoint: { url: `${ENDPOINT}/` }, connectorToken: TOKEN },
  );
  assert.equal(next.otherSecret, "keep");
  assert.equal(next[MANAGED_COMPANION_ENDPOINT_FIELD], ENDPOINT);
  assert.equal(next[MANAGED_COMPANION_ORIGIN_VERSION_FIELD], MANAGED_COMPANION_ORIGIN_VERSION);
  assert.equal(MANAGED_COMPANION_RELEASE_AT_FIELD in next, false);

  assert.deepEqual(withoutManagedCompanionTunnelAccess(next), { otherSecret: "keep" });
  assert.throws(
    () => withManagedCompanionTunnelAccess({}, { endpoint: { url: ENDPOINT }, connectorToken: "short" }),
    /invalid managed endpoint/,
  );
});

test("stagedCloudflaredPath, resolveCloudflaredBinary, and resolveManagedCompanionGuardian cover platform/PATH/override branches", () => {
  assert.equal(
    stagedCloudflaredPath({ appPath: "/app", platform: "win32", arch: "x64" }),
    path.join("/app", "dist-native", "cloudflared", "win32-x64", "cloudflared.exe"),
  );
  assert.equal(
    stagedCloudflaredPath({ appPath: "/app", platform: "darwin", arch: "arm64" }),
    path.join("/app", "dist-native", "cloudflared", "darwin-arm64", "cloudflared"),
  );

  // Absolute OMB_CLOUDFLARED_PATH wins when it exists; nonexistent override returns null (no fallback)
  assert.equal(
    resolveCloudflaredBinary({
      isPackaged: false,
      appPath: "/app",
      platform: "darwin",
      arch: "arm64",
      environment: { OMB_CLOUDFLARED_PATH: "/opt/custom/cloudflared", PATH: "/usr/local/bin" },
      exists: (p) => p === "/opt/custom/cloudflared",
    }),
    "/opt/custom/cloudflared",
  );
  assert.equal(
    resolveCloudflaredBinary({
      isPackaged: false,
      appPath: "/app",
      platform: "darwin",
      arch: "arm64",
      environment: { OMB_CLOUDFLARED_PATH: "/opt/missing/cloudflared", PATH: "/usr/local/bin" },
      exists: (p) => p === "/usr/local/bin/cloudflared",
    }),
    null,
  );

  // PATH fallback skips relative directories and handles case-insensitive Path key
  assert.equal(
    resolveCloudflaredBinary({
      isPackaged: false,
      appPath: "/app",
      platform: "linux",
      arch: "x64",
      environment: { Path: "./relative:/nope:/usr/bin" },
      exists: (p) => p === "/usr/bin/cloudflared",
    }),
    "/usr/bin/cloudflared",
  );
  assert.equal(
    resolveCloudflaredBinary({
      isPackaged: false,
      appPath: "/app",
      platform: "linux",
      arch: "x64",
      environment: {},
      exists: () => false,
    }),
    null,
  );

  // Guardian resolution
  const expectedGuardian = path.join("/app", "electron", "managed-companion-guardian-main.mjs");
  assert.equal(
    resolveManagedCompanionGuardian({ appPath: "/app", exists: (p) => p === expectedGuardian }),
    expectedGuardian,
  );
  assert.equal(resolveManagedCompanionGuardian({ appPath: "/app", exists: () => false }), null);
});

test("cleanupStaleManagedCompanionTokens preserves symlinks, loose permissions, and foreign-owned paths", (t) => {
  const dir = mkTempDir(t);
  const runtimeRoot = path.join(dir, "runtime");
  fs.mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });

  const deadClean = path.join(runtimeRoot, "connector-111-12345678-1234-1234-1234-123456789abc.token");
  const deadWorldReadable = path.join(runtimeRoot, "connector-222-12345678-1234-1234-1234-123456789abc.token");
  const symlinkToken = path.join(runtimeRoot, "connector-333-12345678-1234-1234-1234-123456789abc.token");
  const symlinkTarget = path.join(dir, "outside-secret.txt");

  fs.writeFileSync(deadClean, TOKEN, { mode: 0o600 });
  fs.writeFileSync(deadWorldReadable, TOKEN, { mode: 0o644 });
  fs.writeFileSync(symlinkTarget, "keep-me", { mode: 0o600 });
  fs.symlinkSync(symlinkTarget, symlinkToken);

  const removed = cleanupStaleManagedCompanionTokens(runtimeRoot, {
    isProcessAlive: () => false,
  });
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(deadClean), false);
  if (process.platform !== "win32") {
    assert.equal(fs.existsSync(deadWorldReadable), true);
  }
  assert.equal(fs.lstatSync(symlinkToken).isSymbolicLink(), true);
  assert.equal(fs.existsSync(symlinkTarget), true);

  // Unsafe symlinked runtimeRoot returns 0 safely instead of throwing
  const linkRoot = path.join(dir, "linked-runtime");
  fs.symlinkSync(runtimeRoot, linkRoot);
  assert.equal(cleanupStaleManagedCompanionTokens(linkRoot, { isProcessAlive: () => false }), 0);

  // Unexpected UID on runtimeRoot returns 0 safely
  assert.equal(
    cleanupStaleManagedCompanionTokens(runtimeRoot, {
      currentUid: (process.getuid?.() ?? 0) + 99999,
      isProcessAlive: () => false,
    }),
    0,
  );
});

test("createManagedCompanionTunnel handles unconfigured, unavailable, idempotent start, and oversized/malformed health responses", async (t) => {
  const dir = mkTempDir(t);
  const runtimeRoot = path.join(dir, "runtime");

  // Unconfigured credentials
  const unconfigured = createManagedCompanionTunnel({
    binaryPath: BINARY,
    guardianEntry: GUARDIAN,
    runtimeExecutable: RUNTIME,
    runtimeRoot,
  });
  const unconfState = await unconfigured.start({ endpoint: "http://bad.example", token: "short" });
  assert.equal(unconfState.status, "unconfigured");
  assert.equal(unconfState.configured, false);
  assert.equal(unconfState.ready, false);

  // Unavailable when binary/guardian/originTarget are invalid
  const unavailable = createManagedCompanionTunnel({
    binaryPath: "relative/cloudflared",
    guardianEntry: GUARDIAN,
    runtimeExecutable: RUNTIME,
    runtimeRoot,
  });
  const unavailState = await unavailable.start({
    endpoint: ENDPOINT,
    token: TOKEN,
    originTarget: ORIGIN_TARGET,
  });
  assert.equal(unavailState.status, "unavailable");
  assert.equal(unavailState.configured, true);
  assert.match(unavailState.error, /missing from this build/);

  // Oversized (>4096 bytes), invalid JSON, and wrong app name fail health check before valid response passes
  const healthResponses = [
    { ok: true, text: async () => JSON.stringify({ app: "openmausbot", pad: "a".repeat(5000) }) },
    { ok: true, text: async () => "not-json" },
    { ok: true, text: async () => JSON.stringify({ app: "something-else" }) },
    { ok: true, text: async () => JSON.stringify({ app: "openmausbot" }) },
  ];
  let spawns = 0;
  const child = createFakeChild();
  const manager = createManagedCompanionTunnel({
    binaryPath: BINARY,
    guardianEntry: GUARDIAN,
    runtimeExecutable: RUNTIME,
    runtimeRoot,
    verifyIntervalMs: 5,
    verifyTimeoutMs: 2_000,
    spawnProcess: () => {
      spawns += 1;
      return child;
    },
    fetchImpl: async () => healthResponses.shift() ?? { ok: true, text: async () => JSON.stringify({ app: "openmausbot" }) },
  });
  t.after(() => manager.shutdown());

  const ready = await manager.start({ endpoint: ENDPOINT, token: TOKEN, originTarget: ORIGIN_TARGET });
  assert.equal(ready.status, "ready");
  assert.equal(ready.ready, true);
  assert.equal(spawns, 1);

  // Idempotent start with identical endpoint/token/originTarget does not respawn
  const again = await manager.start({ endpoint: `${ENDPOINT}/`, token: TOKEN, originTarget: ORIGIN_TARGET });
  assert.equal(again.status, "ready");
  assert.equal(spawns, 1);
});

test("createManagedCompanionTunnel falls back to SIGTERM on stubborn guardian, handles spawn throw, and cleans up token on error event", async (t) => {
  const dir = mkTempDir(t);
  const runtimeRoot = path.join(dir, "runtime");

  // 1) Spawn throws -> schedules retry without leaking token file
  const throwingManager = createManagedCompanionTunnel({
    binaryPath: BINARY,
    guardianEntry: GUARDIAN,
    runtimeExecutable: RUNTIME,
    runtimeRoot,
    spawnProcess: () => {
      throw new Error("ENOENT");
    },
  });
  const failedStart = await throwingManager.start({
    endpoint: ENDPOINT,
    token: TOKEN,
    originTarget: ORIGIN_TARGET,
  });
  assert.equal(failedStart.status, "retrying");
  assert.match(failedStart.error, /could not start/);
  assert.deepEqual(fs.readdirSync(runtimeRoot), []);
  await throwingManager.shutdown();

  // 2) Child emits `error` before exit -> schedules unexpected-stop retry and removes token file
  const errorChild = createFakeChild({ pid: 6100 });
  const errorManager = createManagedCompanionTunnel({
    binaryPath: BINARY,
    guardianEntry: GUARDIAN,
    runtimeExecutable: RUNTIME,
    runtimeRoot,
    verifyIntervalMs: 5,
    spawnProcess: () => {
      queueMicrotask(() => errorChild.emit("error", new Error("spawn EACCES")));
      return errorChild;
    },
    fetchImpl: () => new Promise(() => {}),
  });
  const afterError = await errorManager.start({
    endpoint: ENDPOINT,
    token: TOKEN,
    originTarget: ORIGIN_TARGET,
  });
  assert.equal(afterError.status, "retrying");
  assert.match(afterError.error, /stopped unexpectedly/);
  assert.deepEqual(fs.readdirSync(runtimeRoot), []);
  await errorManager.shutdown();

  // 3) Stubborn child ignores stdin.end() -> terminateChild escalates to SIGTERM (never SIGKILL)
  const stubbornChild = createFakeChild({ pid: 6200, ignoreStdinEnd: true });
  const stubbornManager = createManagedCompanionTunnel({
    binaryPath: BINARY,
    guardianEntry: GUARDIAN,
    runtimeExecutable: RUNTIME,
    runtimeRoot,
    stopGraceMs: 25,
    spawnProcess: () => stubbornChild,
    fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ app: "openmausbot" }) }),
  });
  const started = await stubbornManager.start({
    endpoint: ENDPOINT,
    token: TOKEN,
    originTarget: ORIGIN_TARGET,
  });
  assert.equal(started.status, "ready");

  const stopped = await stubbornManager.shutdown();
  assert.equal(stopped.status, "stopped");
  assert.equal(stubbornChild.stdinEnded, 1);
  assert.deepEqual(stubbornChild.killSignals, ["SIGTERM"]);
});
