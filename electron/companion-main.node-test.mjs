import assert from "node:assert/strict";
import test from "node:test";

import { createCompanionCoordinator, installationDisplayName } from "./companion-main.mjs";
import localOrigin from "./local-origin.cjs";

function createFakeBlocker() {
  let nextId = 1;
  const active = new Set();
  return {
    active,
    start(type) {
      assert.equal(type, "prevent-app-suspension");
      const id = nextId++;
      active.add(id);
      return id;
    },
    isStarted(id) {
      return active.has(id);
    },
    stop(id) {
      active.delete(id);
    },
  };
}

function makeHarness(overrides = {}) {
  const blocker = createFakeBlocker();
  const logs = [];
  const handlers = new Map();
  const rememberedRoutes = [];
  const appliedTailnet = [];
  const hostedUpdates = [];
  const connectorStops = [];
  const connectorStarts = [];
  const stopCompanionCalls = [];
  const startCompanionCalls = [];
  const primed = [];
  const keepAwakeCalls = [];
  const pairingCalls = [];
  const cloudDesktopCalls = [];
  const browserControlCalls = [];
  const revokeCalls = [];
  const renewCalls = [];
  const deviceRouteCalls = [];
  const touched = [];

  let secureCredentials = overrides.secureCredentials ?? {};
  let tailnetState = overrides.tailnetState ?? { running: false };
  let running = overrides.running ?? false;
  let advertisedUrl = overrides.advertisedUrl ?? null;
  let companionStateValue = overrides.companionStateValue ?? { enabled: false, keepAwake: false, devices: [] };
  let connectorStatus = overrides.connectorStatus ?? null;
  let connectorOnChange = null;
  let lifecycleListener = null;
  let migrationFacts = null;
  let refusal = overrides.refusal ?? null;
  const routesOn = new Set(overrides.routesOn ?? []);

  const accountService = overrides.accountService ?? {
    connectorChangedCalls: [],
    connectorChanged(s) { this.connectorChangedCalls.push(s); },
    checkStoredAddress: async () => null,
    state: () => ({ status: "ready" }),
    requestCode: (email) => ({ sent: email }),
    verifyCode: (email, code) => ({ verified: `${email}:${code}` }),
    retry: () => ({ retried: true }),
    prepare: () => ({ available: true, status: "ready" }),
    signOut: () => ({ signedOut: true }),
  };

  let createdAccountServiceOptions = null;
  const coordinator = createCompanionCoordinator({
    app: {
      isPackaged: overrides.isPackaged ?? true,
      getAppPath: () => "/fixture/app",
      getPath: () => "/fixture/userData",
      getVersion: () => "1.2.3",
    },
    processObj: {
      platform: overrides.platform ?? "darwin",
      env: overrides.env ?? {},
      resourcesPath: "/fixture/resources",
      execPath: "/fixture/node",
    },
    hostnameImpl: overrides.hostnameImpl ?? (() => "Fixture-Mac"),
    randomUUID: () => "11111111-2222-4333-8444-555555555555",
    powerSaveBlocker: blocker,
    getServerPort: () => 8799,
    getServerProc: () => overrides.serverProc ?? { pid: 10 },
    getCompanionMutationToken: () => "mut-token",
    readSecureCredentials: () => secureCredentials,
    getLatestSecureCredentials: () => secureCredentials,
    updateSecureCredentialDocument: async (derive) => {
      secureCredentials = derive(secureCredentials);
      return secureCredentials;
    },
    getCompanionE2E: () => overrides.companionE2E ?? { enabled: true, relayToken: "relay-tok", prime: async () => { primed.push(1); } },
    getTailnetShare: () => ({
      state: () => tailnetState,
      apply: async (v) => { appliedTailnet.push(v); },
    }),
    getPhoneLinkRoutes: () => ({ touched: () => { touched.push(1); } }),
    managedRemoteAccessRefusal: () => refusal,
    log: (line) => logs.push(line),
    managedCompanionTunnelAccess: (creds) => creds.managedCompanion ?? null,
    companionAccountCleanupPending: (creds) => Boolean(creds.cleanupPending),
    resolveCloudflaredBinary: () => "/fixture/cloudflared",
    resolveManagedCompanionGuardian: () => "/fixture/guardian.mjs",
    createManagedCompanionTunnel: (opts) => {
      connectorOnChange = opts.onChange;
      return {
        getStatus: () => connectorStatus,
        start: async (startOpts) => {
          connectorStarts.push(startOpts);
          connectorStatus = overrides.startTunnelStatus ?? {
            status: "ready",
            configured: true,
            ready: true,
            endpoint: startOpts.endpoint,
          };
          return connectorStatus;
        },
        stop: async () => {
          connectorStops.push(1);
          connectorStatus = null;
        },
      };
    },
    resolveCompanionControlPlaneURL: () => overrides.controlPlaneUrl ?? "",
    createControlPlaneClient: (opts) => ({ baseURL: opts.baseURL }),
    createCompanionAccountService: (opts) => {
      createdAccountServiceOptions = opts;
      return accountService;
    },
    createPhoneSecretIdentity: overrides.createPhoneSecretIdentity ?? (async () => ({ publicKey: "pub-1", privateKey: "priv-1" })),
    readPhoneSecretIdentity: (creds) => creds.phoneSecret ?? null,
    withPhoneSecretIdentity: (creds, id) => ({ ...creds, phoneSecret: id }),
    phoneSecretPrivateKeyMessage: (id) => (id ? { type: "phone-key", key: id.privateKey } : null),
    companionAdvertisedHostedUrl: () => advertisedUrl,
    companionOriginTarget: () => overrides.originTarget ?? "http://127.0.0.1:8799",
    companionRouteOn: (route) => routesOn.has(route),
    companionRunning: () => running,
    companionSettings: () => ({ routes: { tailscale: false } }),
    companionState: async () => companionStateValue,
    rememberCompanionKeepAwake: (v) => { keepAwakeCalls.push(v); },
    rememberCompanionRoute: async (route, on) => {
      rememberedRoutes.push([route, on]);
      if (on) routesOn.add(route);
      else routesOn.delete(route);
    },
    setCompanionHostedUrl: async (url) => {
      hostedUpdates.push(url);
      advertisedUrl = url;
      return { ...companionStateValue, hostedUrl: url };
    },
    setCompanionLifecycleListener: (fn) => { lifecycleListener = fn; },
    setCompanionMigrationFacts: (fn) => { migrationFacts = fn; },
    startCompanion: async (opts) => {
      startCompanionCalls.push(opts);
      running = true;
      companionStateValue = overrides.startCompanionResult ?? { enabled: true, keepAwake: true, devices: [] };
      return companionStateValue;
    },
    stopCompanion: async () => {
      stopCompanionCalls.push(1);
      running = false;
      companionStateValue = { enabled: false, keepAwake: false, devices: [] };
    },
    companionPairing: async (open, expectedToken) => {
      pairingCalls.push([open, expectedToken]);
      return { enabled: true, keepAwake: false, pairingOpen: open };
    },
    companionCloudDesktopAccess: async (deviceId, allowed) => { cloudDesktopCalls.push([deviceId, allowed]); },
    companionBrowserControlAccess: async (deviceId, allowed) => { browserControlCalls.push([deviceId, allowed]); },
    companionRevoke: async (deviceId) => { revokeCalls.push(deviceId); },
    companionPairingRenew: async (expectedToken) => {
      renewCalls.push(expectedToken);
      return { enabled: true, keepAwake: false, renewed: expectedToken };
    },
    companionDeviceRoutes: async (deviceId, routes) => { deviceRouteCalls.push([deviceId, routes]); },
    startCheckedManagedConnection: overrides.startCheckedManagedConnection ?? (async ({ start, wait }) => {
      if (wait) await start({ waitForVerification: true });
    }),
  });

  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
  return {
    coordinator,
    blocker,
    logs,
    handlers,
    ipcMain,
    rememberedRoutes,
    appliedTailnet,
    hostedUpdates,
    connectorStops,
    connectorStarts,
    stopCompanionCalls,
    startCompanionCalls,
    primed,
    keepAwakeCalls,
    pairingCalls,
    cloudDesktopCalls,
    browserControlCalls,
    revokeCalls,
    renewCalls,
    deviceRouteCalls,
    touched,
    accountService,
    routesOn,
    setCredentials: (next) => { secureCredentials = next; },
    setRefusal: (next) => { refusal = next; },
    setRunning: (next) => { running = next; },
    setCompanionState: (next) => { companionStateValue = next; },
    getConnectorOnChange: () => connectorOnChange,
    getLifecycleListener: () => lifecycleListener,
    getMigrationFacts: () => migrationFacts,
    getAccountServiceOptions: () => createdAccountServiceOptions,
  };
}

test("installationDisplayName strips control characters, caps at 80 chars, and falls back when empty", () => {
  assert.equal(installationDisplayName(() => "  \u0000Studio\u0007-Mac\u007f  "), "Studio-Mac");
  assert.equal(installationDisplayName(() => "\u0000\u001f\u007f   "), "This computer");
  assert.equal(installationDisplayName(() => "x".repeat(120)).length, 80);
});

test("syncKeepAwake toggles powerSaveBlocker cleanly without duplicate blockers", () => {
  const h = makeHarness();
  h.coordinator.syncKeepAwake(false, true);
  assert.equal(h.blocker.active.size, 0);

  h.coordinator.syncKeepAwake(true, true);
  assert.equal(h.blocker.active.size, 1);
  // Idempotent second enable keeps the same single blocker.
  h.coordinator.syncKeepAwake(true, true);
  assert.equal(h.blocker.active.size, 1);

  h.coordinator.syncKeepAwake(false, false);
  assert.equal(h.blocker.active.size, 0);
  // Idempotent stop is a no-op.
  h.coordinator.syncKeepAwake(false, false);
  assert.equal(h.blocker.active.size, 0);
});

test("phone secret identity is persisted once, synced to server child, and handles creation failure", async () => {
  const h = makeHarness();
  const created = await h.coordinator.ensurePhoneSecretIdentity();
  assert.deepEqual(created, { publicKey: "pub-1", privateKey: "priv-1" });
  assert.equal(h.coordinator.launchOptions().secretPublicKey, "pub-1");

  const posted = [];
  h.coordinator.syncPhoneSecretKey({ postMessage: (msg) => posted.push(msg) });
  assert.deepEqual(posted, [{ type: "phone-key", key: "priv-1" }]);

  // Subsequent call returns existing identity without recreating.
  const again = await h.coordinator.ensurePhoneSecretIdentity();
  assert.deepEqual(again, created);

  // Creation error degrades gracefully to null and logs.
  const failing = makeHarness({
    createPhoneSecretIdentity: async () => { throw new Error("crypto failed"); },
  });
  assert.equal(await failing.coordinator.ensurePhoneSecretIdentity(), null);
  assert.match(failing.logs[0], /phone credential key unavailable: crypto failed/);
});

test("startDesktop / stopDesktop manage launch generations, stale advertisement rejection, and unexpected exit cleanup", async () => {
  const h = makeHarness({
    secureCredentials: { managedCompanion: { endpoint: "https://c-1.example.test", token: "tok" } },
    routesOn: ["https"],
  });
  h.coordinator.registerCompanionHooks();
  assert.deepEqual(h.getMigrationFacts()(), { managedAddress: true });

  // Refusal prevents startup and leaves generation unchanged.
  h.setRefusal("Org policy blocks remote access");
  await assert.rejects(h.coordinator.startDesktop(), /Org policy blocks remote access/);
  assert.equal(h.coordinator.getDesiredThisLaunch(), false);
  assert.equal(h.coordinator.getLaunchGeneration(), 0);

  // Starting increments generation, remembers requested routes, and starts hosted tunnel.
  h.setRefusal(null);
  const started = await h.coordinator.startDesktop({ routes: ["wifi"], waitForHosted: true });
  assert.equal(started.enabled, true);
  assert.equal(h.coordinator.getDesiredThisLaunch(), true);
  assert.equal(h.coordinator.getLaunchGeneration(), 1);
  assert.deepEqual(h.rememberedRoutes, [["wifi", true]]);
  assert.deepEqual(h.hostedUpdates, ["https://c-1.example.test"]);

  // Stale generation advertisement is ignored.
  await h.coordinator.reconcileAdvertisement("https://stale.example.test", 0);
  assert.deepEqual(h.hostedUpdates, ["https://c-1.example.test"]);

  // Stopping clears desired state, bumps generation, clears keep-awake, stops connector & companion, and resets routes.
  await h.coordinator.stopDesktop({ remember: true });
  assert.equal(h.coordinator.getDesiredThisLaunch(), false);
  assert.equal(h.coordinator.getLaunchGeneration(), 2);
  assert.equal(h.blocker.active.size, 0);
  assert.equal(h.connectorStops.length, 1);
  assert.equal(h.stopCompanionCalls.length, 1);
  assert.deepEqual(h.appliedTailnet, [false]);

  // Unexpected exit resets desired state, bumps generation, clears keep-awake, and stops connector.
  await h.coordinator.startDesktop({ routes: [], waitForHosted: false });
  assert.equal(h.coordinator.getDesiredThisLaunch(), true);
  const genBeforeCrash = h.coordinator.getLaunchGeneration();
  h.getLifecycleListener()({ expected: true, pid: 100 });
  assert.equal(h.coordinator.getDesiredThisLaunch(), true);
  h.getLifecycleListener()({ expected: false, pid: 101 });
  assert.equal(h.coordinator.getDesiredThisLaunch(), false);
  assert.equal(h.coordinator.getLaunchGeneration(), genBeforeCrash + 1);
  assert.equal(h.blocker.active.size, 0);
  assert.equal(h.connectorStops.length, 2);
});

test("companion and companion-account IPC enforce local-only origin checks, policy refusals, and argument normalization", async () => {
  const origin = "http://127.0.0.1:49211";
  localOrigin.setLocalOrigin(origin);
  const h = makeHarness();
  h.coordinator.installCompanionIpc({ ipcMain: h.ipcMain, localOnly: localOrigin.localOnly });
  h.coordinator.installAccountIpc({ ipcMain: h.ipcMain, localOnly: localOrigin.localOnly });

  const local = { senderFrame: { url: `${origin}/` } };
  const remote = { senderFrame: { url: "https://remote.invalid/" } };

  // Remote origins are rejected across companion and companion-account channels.
  for (const ch of [
    "companion:state", "companion:start", "companion:stop", "companion:keep-awake",
    "companion:pairing", "companion:cloud-desktop", "companion:browser-control",
    "companion:revoke", "companion:pairing-renew", "companion:routes",
    "companion-account:state", "companion-account:request-code", "companion-account:verify-code",
    "companion-account:retry", "companion-account:prepare", "companion-account:sign-out",
  ]) {
    assert.throws(() => h.handlers.get(ch)(remote), /only available/, ch);
  }

  // Pairing open checks refusal, touches routes, and decorates state.
  h.setRefusal("Blocked by org");
  assert.throws(() => h.handlers.get("companion:pairing")(local, true, "tok-1"), /Blocked by org/);
  // Closing pairing is still allowed while refused.
  const closedPairing = await h.handlers.get("companion:pairing")(local, false, "tok-1");
  assert.equal(closedPairing.pairingOpen, false);
  assert.equal(h.touched.length, 1);

  h.setRefusal(null);
  await h.handlers.get("companion:keep-awake")(local, 1);
  assert.deepEqual(h.keepAwakeCalls, [true]);

  await h.handlers.get("companion:cloud-desktop")(local, "dev-1", 1);
  assert.deepEqual(h.cloudDesktopCalls, [["dev-1", true]]);

  await h.handlers.get("companion:browser-control")(local, "dev-1", 0);
  assert.deepEqual(h.browserControlCalls, [["dev-1", false]]);

  await h.handlers.get("companion:revoke")(local, "dev-1");
  assert.deepEqual(h.revokeCalls, ["dev-1"]);

  const renewed = await h.handlers.get("companion:pairing-renew")(local, "tok-2");
  assert.equal(renewed.renewed, "tok-2");
  assert.deepEqual(h.renewCalls, ["tok-2"]);

  await h.handlers.get("companion:routes")(local, "dev-1", "local");
  await h.handlers.get("companion:routes")(local, "dev-1", "invalid");
  assert.deepEqual(h.deviceRouteCalls, [["dev-1", "local"], ["dev-1", "any"]]);

  // companion-account:prepare primes E2E, remembers https route, and forwards no renderer args.
  assert.deepEqual(await h.handlers.get("companion-account:prepare")(local, { evil: true }), { available: true, status: "ready" });
  assert.equal(h.primed.length, 1);
  assert.deepEqual(h.rememberedRoutes, [["https", true]]);
  assert.deepEqual(h.handlers.get("companion-account:request-code")(local, "a@b.test"), { sent: "a@b.test" });
  assert.deepEqual(h.handlers.get("companion-account:verify-code")(local, "a@b.test", "123456"), { verified: "a@b.test:123456" });
  assert.deepEqual(h.handlers.get("companion-account:retry")(local), { retried: true });
  assert.deepEqual(h.handlers.get("companion-account:sign-out")(local), { signedOut: true });
});
