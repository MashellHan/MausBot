import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import localOrigin from "./local-origin.cjs";

import { createCompanionCoordinator } from "./companion-main.mjs";

test("browser grant bridge is local-only and keeps the exact device and boolean", async () => {
  const handlers = new Map();
  const calls = [];
  localOrigin.setLocalOrigin("http://127.0.0.1:49210");
  const coordinator = createCompanionCoordinator({
    app: { isPackaged: true, getAppPath: () => "/fixture", getPath: () => "/fixture", getVersion: () => "1.0.0" },
    powerSaveBlocker: { start: () => 1, isStarted: () => false, stop: () => {} },
    getServerPort: () => 8799,
    getServerProc: () => null,
    getCompanionMutationToken: () => "mut",
    readSecureCredentials: () => ({}),
    getLatestSecureCredentials: () => ({}),
    updateSecureCredentialDocument: async () => {},
    getCompanionE2E: () => null,
    getTailnetShare: () => ({ state: () => ({}), apply: async () => {} }),
    getPhoneLinkRoutes: () => ({ touched: () => {} }),
    managedRemoteAccessRefusal: () => null,
    log: () => {},
    managedCompanionTunnelAccess: () => null,
    companionBrowserControlAccess: (...args) => { calls.push(args); return Promise.resolve(); },
    companionState: async () => ({ enabled: true }),
  });
  coordinator.installCompanionIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    localOnly: localOrigin.localOnly,
  });
  const handle = handlers.get("companion:browser-control");
  const local = { senderFrame: { url: "http://127.0.0.1:49210/" } };
  assert.equal((await handle(local, "phone-1", true)).enabled, true);
  await handle(local, "phone-1", false);
  assert.deepEqual(calls, [["phone-1", true], ["phone-1", false]]);
  assert.throws(() => handle({ senderFrame: { url: "https://remote.invalid/" } }, "phone-1", true), /only available/);
  assert.equal(calls.length, 2);
});

test("browser access reaches only the fixed sidecar path, refuses bad ids, and reports save failure", async () => {
  const source = readFileSync(new URL("./companion.mjs", import.meta.url), "utf8");
  const start = source.indexOf("export async function companionBrowserControlAccess");
  assert.ok(start >= 0);
  const calls = [];
  let fail = false;
  const context = vm.createContext({
    proc: {},
    companionState: () => ({ enabled: true }),
    control: async (...args) => { if (fail) throw new Error("save failed"); calls.push(args); },
  });
  vm.runInContext(source.slice(start).replace("export ", ""), context);
  const change = context.companionBrowserControlAccess;
  await change("phone-1", true);
  await change("phone-1", false);
  for (const id of ["../other", "phone?all=1", "a".repeat(65), "", undefined]) await change(id, true);
  assert.deepEqual(calls, [["POST", "/devices/phone-1/browser-control"], ["DELETE", "/devices/phone-1/browser-control"]]);
  fail = true;
  await assert.rejects(change("phone-1", true), /save failed/);
});

test("phone removal requires the sidecar's confirmed durable response", async () => {
  const source = readFileSync(new URL("./companion.mjs", import.meta.url), "utf8");
  const start = source.indexOf("export async function companionRevoke");
  const end = source.indexOf("/** A fresh code", start);
  assert.ok(start >= 0 && end > start);
  let changed = 0;
  let removedAtRest = 0;
  const context = vm.createContext({
    proc: {},
    CONTROL_PORT: 8811,
    controlPortServed: async () => false,
    serialize: (work) => Promise.resolve().then(work),
    removePairedDeviceAtRest: () => { removedAtRest++; return true; },
    companionState: async () => ({ enabled: false, devices: [] }),
    control: async () => { throw new Error("save failed"); },
    e2eHooks: { changed: () => { changed++; } },
    companionKeepAwakeAtRest: () => false,
  });
  vm.runInContext(source.slice(start, end).replace("export ", ""), context);
  await assert.rejects(context.companionRevoke("../bad"), /Invalid phone identity/);
  await assert.rejects(context.companionRevoke("phone-1"), /save failed/);
  assert.equal(changed, 0);
  context.control = async () => ({ error: "no such device" });
  await assert.rejects(context.companionRevoke("phone-1"), /not confirmed/);
  context.control = async () => ({ devices: [] });
  assert.equal((await context.companionRevoke("phone-1")).devices.length, 0);
  assert.equal(changed, 1);
  context.proc = null;
  const asleepState = await context.companionRevoke("phone-1");
  assert.equal(asleepState.enabled, false);
  assert.equal(removedAtRest, 1);
});

test("pairing renewal carries the owned token through native control without fallback", async () => {
  const source = readFileSync(new URL("./companion.mjs", import.meta.url), "utf8");
  const start = source.indexOf("export async function companionPairingRenew");
  const end = source.indexOf("/** \"any\" or \"local\"", start);
  assert.ok(start >= 0 && end > start);
  const calls = [];
  const current = `omb_pair_${"a".repeat(43)}`;
  const next = `omb_pair_${"b".repeat(43)}`;
  const context = vm.createContext({
    proc: {},
    control: async (...args) => { calls.push(args); return { pairing: { token: next } }; },
    companionKeepAwakeAtRest: () => false,
  });
  vm.runInContext(source.slice(start, end).replace("export ", ""), context);
  await assert.rejects(context.companionPairingRenew(), /Invalid pairing token/);
  assert.equal((await context.companionPairingRenew(current)).pairing.token, next);
  assert.deepEqual(calls, [["POST", `/pairing/renew?expectedToken=${current}`]]);
  context.control = async () => { throw new Error("companion control 409"); };
  await assert.rejects(context.companionPairingRenew(current), /companion control 409/);
  assert.match(readFileSync(new URL("./companion-main.mjs", import.meta.url), "utf8"), /companionPairingRenew\(expectedToken\)/);
  assert.match(readFileSync(new URL("./preload.cjs", import.meta.url), "utf8"), /renewPairing: \(expectedToken\) => ipcRenderer\.invoke\("companion:pairing-renew", expectedToken\)/);
});
