import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const LOCAL = "http://127.0.0.1:8799";
const CLOUD = "https://home-7f3k2.fly.dev";
const PRELOAD = readFileSync(new URL("./preload.cjs", import.meta.url), "utf8");

function preload(origin, { home = false, ownHome = false, activation = false, pairedElsewhere = false } = {}) {
  let bridge; const invoked = [], synced = [], listeners = new Map();
  vm.runInNewContext(PRELOAD, {
    process: { platform: "darwin", argv: [`--omb-local-origin=${LOCAL}`, ...(pairedElsewhere ? ["--openmausbot-remote-client"] : ["--omb-company-desktop=1"])] },
    location: { origin }, navigator: { userActivation: { isActive: activation } }, TextEncoder, localStorage: { getItem: () => null },
    queueMicrotask,
    require: () => ({ webUtils: {}, contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
      ipcRenderer: { on: (channel, listener) => listeners.set(channel, listener), removeListener() {}, send() {}, sendSync: (channel) => { synced.push(channel); return channel === "home:page" ? home : channel === "own-home:page" ? ownHome : null; },
        invoke: (...args) => { invoked.push(args); return Promise.resolve(); } } }),
  });
  const tell = (channel, ...args) => listeners.get(channel)?.({}, ...args);
  return { bridge, invoked, synced, tell };
}

test("the self-hosted server chosen as home gets this app's own keys (diagnostics, logs, open at login, call state) and nothing of My Cloud's; another server gets none", async () => {
  const own = preload("https://homelab.example.test", { ownHome: true });
  for (const key of ["exportDiagnostics", "openLogsFolder", "openAtLogin", "callActive"]) assert.ok(own.bridge[key], key);
  for (const key of ["home", "onChatLink", "onPackageInstall", "localApps", "cloudAccount", "companion", "environments", "credential", "saveFile", "pickFolder"]) assert.equal(own.bridge[key], undefined, key);
  assert.equal(own.bridge.app.ownHomePage, true);
  assert.ok(own.synced.includes("own-home:page"));
  const other = preload("https://bots.example.test");
  for (const key of ["exportDiagnostics", "openLogsFolder", "openAtLogin", "callActive", "home"]) assert.equal(other.bridge[key], undefined, key);
  assert.equal(other.bridge.app.ownHomePage, false);
  const cloud = preload(CLOUD, { home: true });
  assert.equal(cloud.synced.includes("own-home:page"), false, "My Cloud's home page never needs to ask");
  assert.equal(cloud.bridge.app.ownHomePage, false);
  const local = preload(LOCAL);
  assert.equal(local.synced.includes("own-home:page"), false, "this computer's page never needs to ask");
  await assert.rejects(own.bridge.openAtLogin.set(true), /Use the switch/, "never turned on without the person's click");
  await assert.rejects(own.bridge.openAtLogin.set(false), /Use the switch/, "nor off");
  assert.equal(own.invoked.some(([channel]) => channel === "open-at-login:set"), false);
  const clicked = preload("https://homelab.example.test", { ownHome: true, activation: true });
  await clicked.bridge.openAtLogin.set(false);
  assert.deepEqual(clicked.invoked.find(([channel]) => channel === "open-at-login:set"), ["open-at-login:set", false]);
  await local.bridge.openAtLogin.set(true);
  assert.deepEqual(local.invoked.find(([channel]) => channel === "open-at-login:set"), ["open-at-login:set", true], "this computer's own page needs no click");
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(main, /const localOrHome = \(channel, handler\) => \(event, \.\.\.args\) => \(homeWindow\.homePage\(event\) \|\| ownHomePage\(event\) \? handler/);
  assert.match(main, /place: \(\) => homeWindow\.placeOrigin\(\) \?\? ownHome\?\.home\(\)\?\.origin \?\? null,/, "no update installs mid-call on the own-home server's page");
});
