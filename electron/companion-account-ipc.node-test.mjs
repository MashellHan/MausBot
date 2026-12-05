import assert from "node:assert/strict";
import test from "node:test";

import { managedEndpointNeed } from "./companion-account-service.mjs";
import { createCompanionCoordinator } from "./companion-main.mjs";
import localOrigin from "./local-origin.cjs";

function makeCoordinator(overrides = {}) {
  return createCompanionCoordinator({
    app: { isPackaged: true, getAppPath: () => "/fixture", getPath: () => "/fixture", getVersion: () => "1.2.3" },
    processObj: { env: {}, platform: "darwin", resourcesPath: "/fixture", execPath: "/fixture/node" },
    hostnameImpl: () => "Fixture Mac",
    randomUUID: () => "11111111-1111-4111-8111-111111111111",
    powerSaveBlocker: { start: () => 1, isStarted: () => false, stop: () => {} },
    getServerPort: () => 8799,
    getServerProc: () => null,
    getCompanionMutationToken: () => "mut",
    readSecureCredentials: () => ({}),
    getLatestSecureCredentials: () => ({}),
    updateSecureCredentialDocument: async () => {},
    getCompanionE2E: () => ({ enabled: false, relayToken: null, prime: async () => {} }),
    getTailnetShare: () => ({ state: () => ({}), apply: async () => {} }),
    getPhoneLinkRoutes: () => ({ touched: () => {} }),
    managedRemoteAccessRefusal: () => null,
    log: () => {},
    managedCompanionTunnelAccess: () => null,
    ...overrides,
  });
}

test("the desktop holds its address on demand, read from the running companion", async () => {
  let options;
  let running = false;
  let answer = async () => ({ enabled: true, devices: [], pairing: null });
  const stateReads = [];
  const primed = [];
  const coordinator = makeCoordinator({
    resolveCompanionControlPlaneURL: () => "",
    createControlPlaneClient: () => null,
    createCompanionAccountService: (passed) => {
      options = passed;
      return { fixture: true };
    },
    companionRunning: () => running,
    companionState: () => {
      stateReads.push(1);
      return answer();
    },
    managedEndpointNeed,
    getCompanionE2E: () => ({ prime: async () => { primed.push(1); } }),
  });
  coordinator.ensureAccountService();

  assert.equal(options.onDemand, true);
  assert.equal(options.autoRecover, true);
  assert.equal(await options.managedEndpointNeeded(), null);
  assert.equal(stateReads.length, 0);
  // A new installation credential asks for the relay token at once.
  options.installationChanged();
  assert.equal(primed.length, 1);

  running = true;
  assert.equal(await options.managedEndpointNeeded(), false);
  answer = async () => ({ enabled: true, devices: [{ id: "phone-1" }], pairing: null });
  assert.equal(await options.managedEndpointNeeded(), true);
  answer = async () => ({ enabled: true, devices: [], pairing: null, devicesUnreadable: true });
  assert.equal(await options.managedEndpointNeeded(), null);
  answer = async () => {
    throw new Error("control port closed");
  };
  assert.equal(await options.managedEndpointNeeded(), null);
});

test("prepare is local-only, takes nothing from the page, and an organisation can refuse it", async () => {
  const origin = "http://127.0.0.1:49210";
  const handlers = new Map();
  const prepared = [];
  const routes = [];
  const primed = [];
  let refusal = null;
  localOrigin.setLocalOrigin(origin);
  const coordinator = makeCoordinator({
    managedRemoteAccessRefusal: () => refusal,
    rememberCompanionRoute: async (route, on) => { routes.push([route, on]); },
    getCompanionE2E: () => ({ prime: async () => { primed.push(1); } }),
    resolveCompanionControlPlaneURL: () => "",
    createCompanionAccountService: () => ({
      state: () => ({ status: "ready" }),
      requestCode: () => ({}),
      verifyCode: () => ({}),
      retry: () => ({}),
      signOut: () => ({}),
      prepare: (...args) => {
        prepared.push(args);
        return { available: true, status: "ready" };
      },
    }),
  });
  coordinator.installAccountIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    localOnly: localOrigin.localOnly,
  });
  const prepare = handlers.get("companion-account:prepare");
  assert.equal(typeof prepare, "function");

  const local = { senderFrame: { url: `${origin}/` } };
  assert.deepEqual(await prepare(local, { endpoint: "https://evil.example.test" }), { available: true, status: "ready" });
  assert.deepEqual(prepared, [[]]);
  assert.deepEqual(routes, [["https", true]], "setting up the secure address is the person turning the HTTPS address on");
  assert.equal(primed.length, 1, "a person pairing asks for the relay token before a code opens");
  assert.throws(() => prepare({ senderFrame: { url: "https://remote.example.test/" } }), /only available/);

  refusal = "Example Org does not allow remote access to this computer.";
  assert.throws(() => prepare(local), /Example Org does not allow remote access/);
  assert.equal(prepared.length, 1);
  assert.equal(primed.length, 1);
});

test("the connector reports every status to the account service", () => {
  let options;
  const reported = [];
  const coordinator = makeCoordinator({
    createManagedCompanionTunnel: (passed) => {
      options = passed;
      return { fixture: true };
    },
    resolveCloudflaredBinary: () => "/fixture/cloudflared",
    resolveManagedCompanionGuardian: () => "/fixture/guardian.mjs",
    resolveCompanionControlPlaneURL: () => "",
    createCompanionAccountService: () => ({
      connectorChanged: (status) => reported.push(status.status),
    }),
  });
  coordinator.ensureAccountService();
  coordinator.ensureManagedConnector();
  for (const status of ["starting", "retrying", "ready"]) options.onChange({ status, ready: status === "ready" });
  assert.deepEqual(reported, ["starting", "retrying", "ready"]);
});

test("starting the phone link checks a stored address first and waits on it only without Anywhere", async () => {
  const starts = [];
  const routesOn = new Set();
  const coordinator = makeCoordinator({
    startCompanion: async () => ({ enabled: true }),
    rememberCompanionRoute: async (route, on) => { if (on) routesOn.add(route); },
    companionRouteOn: (route) => routesOn.has(route),
    managedCompanionTunnelAccess: () => ({ endpoint: "https://c-fixture.example.test", token: "fixture" }),
    resolveCompanionControlPlaneURL: () => "",
    createCompanionAccountService: () => ({ checkStoredAddress: async () => null }),
    startCheckedManagedConnection: async (options) => { starts.push(options); },
    companionState: async () => ({ enabled: true }),
  });
  coordinator.ensureAccountService();

  // Pairing's start turns Same Wi-Fi and Anywhere on: it never waits on the HTTPS address.
  await coordinator.startDesktop();
  // A Wi-Fi or Tailscale start (explicit, no routes) does not wait either.
  await coordinator.startDesktop({ routes: [] });
  // Only a start without Anywhere that turns a route on still waits for the address to verify.
  routesOn.clear();
  await coordinator.startDesktop({ routes: ["wifi"] });
  await coordinator.startDesktop({ waitForHosted: false, remember: false });
  assert.deepEqual(starts.map((options) => options.wait), [false, false, true, false]);
  // The check asks the account service only while the HTTPS address is on and stored.
  assert.equal(starts[0].check(), null);
  routesOn.add("https");
  assert.equal(typeof starts[0].check()?.then, "function");
  assert.equal(starts[0].start, coordinator.startManagedConnection);
  assert.equal(starts[0].desired(), true);
});
