import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const testState = {
  isPackaged: false,
  userDataDir: "",
  appPath: "",
  appVersion: "1.2.3-test",
  forkBehavior: null,
  originCreateBehavior: null,
  originHealthBehavior: null,
  originCleanups: [],
  entryBehavior: null,
  forkCalls: [],
};

globalThis.__companionTestState = testState;

const dataModule = (source) => `data:text/javascript,${encodeURIComponent(source)}`;

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/electron/companion.mjs")) {
      if (specifier === "electron") {
        return {
          shortCircuit: true,
          url: dataModule(`
            const state = globalThis.__companionTestState;
            export const app = {
              get isPackaged() { return state.isPackaged; },
              getPath: (name) => name === "userData" ? state.userDataDir : state.userDataDir,
              getAppPath: () => state.appPath,
              getVersion: () => state.appVersion,
            };
            export const utilityProcess = {
              fork: (entry, args, options) => {
                state.forkCalls.push({ entry, args, options });
                if (!state.forkBehavior) throw new Error("fork not configured");
                return state.forkBehavior(entry, args, options);
              },
            };
          `),
        };
      }
      if (specifier === "./companion-entry.mjs") {
        return {
          shortCircuit: true,
          url: dataModule(`
            const state = globalThis.__companionTestState;
            export function resolveCompanionEntry(opts) {
              if (state.entryBehavior) return state.entryBehavior(opts);
              return { entry: "/fake/companion/index.mjs", execArgv: ["--no-warnings"] };
            }
          `),
        };
      }
      if (specifier === "./companion-origin-gateway.mjs") {
        return {
          shortCircuit: true,
          url: dataModule(`
            const state = globalThis.__companionTestState;
            export function createCompanionOriginEndpoint() {
              if (state.originCreateBehavior) return state.originCreateBehavior();
              return { socketPath: "/tmp/fake-companion-origin.sock", dir: "/tmp/fake-companion-dir" };
            }
            export function cleanupCompanionOriginEndpoint(allocated) {
              state.originCleanups.push(allocated);
            }
            export async function companionOriginHealth(target) {
              if (state.originHealthBehavior) return state.originHealthBehavior(target);
              return true;
            }
          `),
        };
      }
    }
    return next(specifier, context);
  },
});

const companion = await import("./companion.mjs");

const originalFetch = globalThis.fetch;
const originalCompanionDir = process.env.OMB_COMPANION_DIR;

function createFakeChild(pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.messages = [];
  child.killed = false;
  child.postMessage = (msg) => {
    child.messages.push(msg);
  };
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => child.emit("exit", 0));
  };
  return child;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function setupEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-companion-test-"));
  const companionDir = path.join(dir, "companion-store");
  fs.mkdirSync(companionDir, { recursive: true });

  testState.isPackaged = false;
  testState.userDataDir = path.join(dir, "userData");
  testState.appPath = path.join(dir, "app");
  testState.appVersion = "1.2.3-test";
  testState.forkBehavior = null;
  testState.originCreateBehavior = null;
  testState.originHealthBehavior = null;
  testState.originCleanups = [];
  testState.entryBehavior = null;
  testState.forkCalls = [];
  process.env.OMB_COMPANION_DIR = companionDir;

  companion.setCompanionMigrationFacts(() => ({}));
  companion.setCompanionLifecycleListener(() => {});
  companion.setCompanionE2EHooks({ initialMessage: () => null, tokenRejected: () => {}, changed: () => {} });

  t.after(async () => {
    await companion.stopCompanion();
    globalThis.fetch = originalFetch;
    if (originalCompanionDir === undefined) delete process.env.OMB_COMPANION_DIR;
    else process.env.OMB_COMPANION_DIR = originalCompanionDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { dir, userDataDir: testState.userDataDir, companionDir };
}

test("settings persistence, legacy migration, keepAwake, notices, and launch rule", async (t) => {
  const { userDataDir, companionDir } = await setupEnv(t);

  // Fresh install defaults to all routes off and keepAwake false
  const initial = companion.companionSettings();
  assert.equal(initial.keepAwake, false);
  assert.equal(companion.companionEnabledAtRest(), false);
  assert.equal(companion.companionRouteOn("wifi"), false);
  assert.equal(companion.companionKeepAwakeAtRest(), false);
  assert.equal(companion.companionStartsAtLaunch({ remoteClient: false, serverReady: true }), false);

  // Turning on keepAwake and wifi route persists across reads
  companion.rememberCompanionKeepAwake(true);
  assert.equal(companion.companionKeepAwakeAtRest(), true);
  await companion.rememberCompanionRoute("wifi", true);
  assert.equal(companion.companionEnabledAtRest(), true);
  assert.equal(companion.companionRouteOn("wifi"), true);

  // Still won't launch at startup with 0 paired phones
  assert.equal(companion.companionStartsAtLaunch({ remoteClient: false, serverReady: true }), false);

  // Write paired devices store: tokenHash must be stripped in companionState() at rest
  fs.writeFileSync(
    path.join(companionDir, "devices.json"),
    JSON.stringify({
      devices: [
        { id: "phone-1", name: "Pixel", tokenHash: "secret-hash-must-not-leak", lastSeenAt: Date.now() },
      ],
    }),
  );
  assert.equal(companion.companionStartsAtLaunch({ remoteClient: false, serverReady: true }), true);
  assert.equal(companion.companionStartsAtLaunch({ remoteClient: true, serverReady: true }), false);
  assert.equal(companion.companionStartsAtLaunch({ remoteClient: false, serverReady: false }), false);

  const rest = await companion.companionState();
  assert.equal(rest.enabled, false);
  assert.equal(rest.keepAwake, true);
  assert.equal(rest.devices.length, 1);
  assert.equal(rest.devices[0].id, "phone-1");
  assert.equal("tokenHash" in rest.devices[0], false);

  // Legacy v1 settings file triggers one-time migration using migrationFacts() and sets notices
  const settingsPath = path.join(userDataDir, "companion-settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify({ enabled: true, keepAwake: true }));
  companion.setCompanionMigrationFacts(() => ({ managedAddress: true }));
  const migrated = companion.companionSettings();
  assert.equal(migrated.routes.wifi.on, true);
  assert.equal(migrated.routes.https.on, true);
  assert.ok(migrated.notices.includes("wifi"));
  assert.ok(migrated.notices.includes("https"));

  // Dismissing one notice keeps the others intact
  companion.dismissCompanionNotice("wifi");
  const afterDismiss = companion.companionSettings();
  assert.equal(afterDismiss.notices.includes("wifi"), false);
  assert.equal(afterDismiss.notices.includes("https"), true);
});

test("startCompanion surfaces entry-missing, origin-create, and fork failures cleanly without throwing", async (t) => {
  await setupEnv(t);

  // Missing entry in dev checkout
  testState.isPackaged = false;
  testState.entryBehavior = () => null;
  let state = await companion.startCompanion({ resourcesPath: "/res", harnessPort: 8799, mutationToken: "mut" });
  assert.equal(state.enabled, false);
  assert.match(state.error, /sources are missing/);

  // Missing entry in packaged build
  testState.isPackaged = true;
  state = await companion.startCompanion({ resourcesPath: "/res", harnessPort: 8799, mutationToken: "mut" });
  assert.match(state.error, /missing from this build/);

  // Origin allocation failure
  testState.entryBehavior = () => ({ entry: "/fake/companion.mjs", execArgv: [] });
  testState.originCreateBehavior = () => {
    throw new Error("socket create failed");
  };
  state = await companion.startCompanion({ resourcesPath: "/res", harnessPort: 8799, mutationToken: "mut" });
  assert.match(state.error, /private companion origin could not be created/);

  // utilityProcess.fork failure cleans up allocated origin
  testState.originCreateBehavior = null;
  testState.forkBehavior = () => {
    throw new Error("fork exploded");
  };
  state = await companion.startCompanion({ resourcesPath: "/res", harnessPort: 8799, mutationToken: "mut" });
  assert.match(state.error, /could not be started/);
  assert.equal(testState.originCleanups.length, 1);

  // Immediate child exit before /state responds surfaces exit error
  testState.forkBehavior = () => {
    const child = createFakeChild(5150);
    queueMicrotask(() => child.emit("exit", 1));
    return child;
  };
  state = await companion.startCompanion({ resourcesPath: "/res", harnessPort: 8799, mutationToken: "mut" });
  assert.equal(state.enabled, false);
  assert.match(state.error, /could not start/);
});

test("startCompanion detects foreign companion PID on control port and aborts cleanly", async (t) => {
  await setupEnv(t);
  let spawnedChild;
  testState.forkBehavior = () => {
    spawnedChild = createFakeChild(7001);
    return spawnedChild;
  };
  globalThis.fetch = async () => jsonResponse({ pid: 9999, devices: [] });

  const state = await companion.startCompanion({ resourcesPath: "/res", harnessPort: 8799, mutationToken: "mut" });
  assert.equal(state.enabled, false);
  assert.match(state.error, /port 8811 is already serving another companion/);
  assert.equal(spawnedChild.killed, true);
  assert.equal(companion.companionRunning(), false);
});

test("full lifecycle: start, auth/e2e messages, hosted URL, direct routes, pairing, renew, device grants, revoke, and unexpected vs expected exit", async (t) => {
  await setupEnv(t);

  const logs = [];
  const lifecycleEvents = [];
  let e2eTokenRejected = 0;
  let e2eChanges = 0;
  const controlRequests = [];
  let child;

  const validSecretKey = "A".repeat(87);
  const validPairToken = `omb_pair_${"b".repeat(43)}`;

  companion.setCompanionLifecycleListener((evt) => lifecycleEvents.push(evt));
  companion.setCompanionE2EHooks({
    initialMessage: () => ({ type: "openmausbot:companion-e2e-config", relay: "wss://relay.test" }),
    tokenRejected: () => {
      e2eTokenRejected += 1;
    },
    changed: () => {
      e2eChanges += 1;
    },
  });

  // Enable wifi + tailscale with name so startCompanion passes them via env
  await companion.rememberCompanionRoute("wifi", true);
  await companion.rememberCompanionRoute("tailscale", true, { name: "box.tailnet.ts.net" });

  // Inject sensitive env vars into process.env to verify startCompanion strips them from childEnvironment
  process.env.OMB_COMPANION_HOSTED_URL = "https://stale-env.bad.test";
  process.env.OMB_PHONE_SECRET_PUBLIC_KEY = "invalid-short-key";
  t.after(() => {
    delete process.env.OMB_COMPANION_HOSTED_URL;
    delete process.env.OMB_PHONE_SECRET_PUBLIC_KEY;
  });

  let devices = [{ id: "phone-1", name: "Phone One" }];
  let pairing = null;

  testState.forkBehavior = () => {
    child = createFakeChild(6001);
    queueMicrotask(() => child.emit("spawn"));
    return child;
  };

  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    controlRequests.push({
      method,
      path: `${parsed.pathname}${parsed.search}`,
      body,
      controlToken: init.headers?.["x-openmausbot-control-token"],
    });

    if (method === "GET" && parsed.pathname === "/state") {
      return jsonResponse({ pid: 6001, port: 8810, devices, connectedDeviceIds: ["phone-1"], pairing });
    }
    if (method === "PUT" && parsed.pathname === "/hosted-endpoint") {
      return jsonResponse({ pid: 6001, hostedUrl: body.url, devices });
    }
    if (method === "PUT" && parsed.pathname === "/routes") {
      return jsonResponse({ ok: true });
    }
    if (method === "POST" && parsed.pathname === "/pairing") {
      pairing = { token: validPairToken };
      return jsonResponse({ pid: 6001, devices, pairing });
    }
    if (method === "POST" && parsed.pathname === "/pairing/renew") {
      pairing = { token: `omb_pair_${"c".repeat(43)}` };
      return jsonResponse({ pid: 6001, devices, pairing });
    }
    if (method === "DELETE" && parsed.pathname === "/pairing") {
      pairing = null;
      return jsonResponse({ pid: 6001, devices, pairing });
    }
    if (method === "PUT" && parsed.pathname === "/devices/phone-1/routes") {
      return jsonResponse({ ok: true });
    }
    if ((method === "POST" || method === "DELETE") && parsed.pathname === "/devices/phone-1/cloud-desktop") {
      return jsonResponse({ ok: true });
    }
    if ((method === "POST" || method === "DELETE") && parsed.pathname === "/devices/phone-1/browser-control") {
      return jsonResponse({ ok: true });
    }
    if (method === "DELETE" && parsed.pathname === "/devices/phone-1") {
      devices = [];
      return jsonResponse({ pid: 6001, devices });
    }
    return jsonResponse({ error: "not found" }, 404);
  };

  const started = await companion.startCompanion({
    resourcesPath: "/res",
    harnessPort: 8799,
    mutationToken: "mut-secret",
    hostedUrl: "https://c-hosted.openmausbot.com",
    secretPublicKey: validSecretKey,
    log: (line) => logs.push(line),
  });

  assert.equal(started.enabled, true);
  assert.equal(companion.companionRunning(), true);
  assert.equal(companion.companionAdvertisedHostedUrl(), "https://c-hosted.openmausbot.com");
  assert.deepEqual(companion.companionOriginTarget(), { pid: 6001, socketPath: "/tmp/fake-companion-origin.sock" });

  // Verify child environment sanitization & wiring
  const env = testState.forkCalls[0].options.env;
  assert.equal(env.OMB_APP_VERSION, "1.2.3-test");
  assert.equal(env.OMB_COMPANION_HOSTED_URL, "https://c-hosted.openmausbot.com");
  assert.equal(env.OMB_PHONE_SECRET_PUBLIC_KEY, validSecretKey);
  assert.equal(env.OMB_COMPANION_ROUTES, "wifi,tailscale");
  assert.equal(env.OMB_COMPANION_TAILNET_NAME, "box.tailnet.ts.net");
  assert.equal(env.OMB_PORT, "8799");

  // Verify spawn delivered mutationToken + controlToken and e2e initialMessage over IPC (never in env)
  assert.equal(child.messages.length, 2);
  assert.equal(child.messages[0].type, "openmausbot:companion-mutation-token");
  assert.equal(child.messages[0].token, "mut-secret");
  assert.ok(child.messages[0].controlToken.length >= 32);
  assert.deepEqual(child.messages[1], { type: "openmausbot:companion-e2e-config", relay: "wss://relay.test" });

  // Every control request carried the exact per-launch controlToken
  assert.ok(controlRequests.every((r) => r.controlToken === child.messages[0].controlToken));

  // Child e2e rejection message & postCompanionMessage
  child.emit("message", { type: "openmausbot:companion-e2e-token-rejected" });
  assert.equal(e2eTokenRejected, 1);
  assert.equal(companion.postCompanionMessage({ type: "ping" }), true);

  // Updating hosted URL & direct routes pushes updates to running sidecar
  await companion.setCompanionHostedUrl("https://c-next.openmausbot.com");
  assert.equal(companion.companionAdvertisedHostedUrl(), "https://c-next.openmausbot.com");
  await companion.rememberCompanionRoute("wifi", false);
  assert.ok(controlRequests.some((r) => r.method === "PUT" && r.path === "/routes" && r.body.wifi === false && r.body.tailscale === true));

  // Pairing open, renew (validation + success), and conditional close (invalid token normalized)
  const opened = await companion.companionPairing(true);
  assert.equal(opened.pairing.token, validPairToken);
  await assert.rejects(() => companion.companionPairingRenew("bad-token"), /Invalid pairing token/);
  const renewed = await companion.companionPairingRenew(validPairToken);
  assert.match(renewed.pairing.token, /^omb_pair_c+/);
  await companion.companionPairing(false, "not-a-valid-token");
  assert.ok(controlRequests.some((r) => r.method === "DELETE" && r.path === "/pairing?expectedToken=invalid-pairing-token"));

  // Device routes, cloud-desktop, and browser-control access ignore malformed IDs and forward valid ones
  const beforeInvalid = controlRequests.length;
  await companion.companionDeviceRoutes("../bad", "local");
  await companion.companionDeviceRoutes("phone-1", "invalid-route");
  await companion.companionCloudDesktopAccess("../bad", true);
  await companion.companionBrowserControlAccess("../bad", true);
  // Only GET /state calls were made, no mutations
  assert.equal(controlRequests.slice(beforeInvalid).some((r) => r.method !== "GET"), false);

  await companion.companionDeviceRoutes("phone-1", "local");
  await companion.companionCloudDesktopAccess("phone-1", true);
  await companion.companionBrowserControlAccess("phone-1", false);
  assert.ok(controlRequests.some((r) => r.method === "PUT" && r.path === "/devices/phone-1/routes" && r.body.routes === "local"));
  assert.ok(controlRequests.some((r) => r.method === "POST" && r.path === "/devices/phone-1/cloud-desktop"));
  assert.ok(controlRequests.some((r) => r.method === "DELETE" && r.path === "/devices/phone-1/browser-control"));

  // Revoke validates ID and confirms removal
  await assert.rejects(() => companion.companionRevoke("../bad"), /Invalid phone identity/);
  const revoked = await companion.companionRevoke("phone-1");
  assert.deepEqual(revoked.devices, []);
  assert.ok(e2eChanges >= 4);

  // Stop marks exit as expected and clears running state
  await companion.stopCompanion();
  assert.equal(companion.companionRunning(), false);
  assert.equal(companion.companionAdvertisedHostedUrl(), null);
  assert.equal(companion.companionOriginTarget(), null);
  assert.equal(companion.postCompanionMessage({ type: "ping" }), false);
  assert.equal(testState.originCleanups.length, 1);

  // Restart and simulate unexpected crash: lifecycleListener sees expected: false with uptimeMs
  await companion.startCompanion({ resourcesPath: "/res", harnessPort: 8799, mutationToken: "mut-2" });
  assert.equal(companion.companionRunning(), true);
  child.emit("exit", 137);
  assert.equal(companion.companionRunning(), false);
  assert.equal(lifecycleEvents.length, 1);
  assert.equal(lifecycleEvents[0].type, "exit");
  assert.equal(lifecycleEvents[0].expected, false);
  assert.equal(lifecycleEvents[0].pid, 6001);
  assert.equal(typeof lifecycleEvents[0].uptimeMs, "number");
  assert.ok(lifecycleEvents[0].uptimeMs >= 0);
});

test("companionState and companionPairing handle unresponsive sidecar, and at-rest revoke removes device or rejects occupied port", async (t) => {
  const { companionDir } = await setupEnv(t);
  const devicesFile = path.join(companionDir, "devices.json");
  fs.writeFileSync(
    devicesFile,
    JSON.stringify({ devices: [{ id: "phone-a", name: "A" }, { id: "phone-b", name: "B" }] }),
  );

  // At rest, ECONNREFUSED means no foreign companion is running -> removePairedDeviceAtRest succeeds
  globalThis.fetch = async () => {
    const err = new Error("connect ECONNREFUSED");
    err.cause = { code: "ECONNREFUSED" };
    throw err;
  };
  const afterRemove = await companion.companionRevoke("phone-a");
  assert.equal(afterRemove.enabled, false);
  assert.deepEqual(afterRemove.devices.map((d) => d.id), ["phone-b"]);

  // At rest, if control port answers (foreign companion), revoke refuses and leaves store untouched
  globalThis.fetch = async () => jsonResponse({ pid: 1234 });
  await assert.rejects(() => companion.companionRevoke("phone-b"), /port 8811 is already serving another companion/);
  const stored = JSON.parse(fs.readFileSync(devicesFile, "utf8"));
  assert.deepEqual(stored.devices.map((d) => d.id), ["phone-b"]);

  // While running, unresponsive control port returns degraded error state without throwing
  testState.forkBehavior = () => {
    const c = createFakeChild(8080);
    queueMicrotask(() => c.emit("spawn"));
    return c;
  };
  let failControl = false;
  globalThis.fetch = async () => {
    if (failControl) throw new Error("timeout");
    return jsonResponse({ pid: 8080, port: 8810, devices: [] });
  };
  await companion.startCompanion({ resourcesPath: "/res", harnessPort: 8799, mutationToken: "mut" });
  failControl = true;
  const degraded = await companion.companionState();
  assert.equal(degraded.enabled, true);
  assert.match(degraded.error, /not responding/);

  const pairingErr = await companion.companionPairing(true);
  assert.equal(pairingErr.enabled, true);
  assert.ok(pairingErr.error);
});
