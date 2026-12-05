import os from "node:os";
import path from "node:path";
import { randomUUID as defaultRandomUUID } from "node:crypto";
import {
  createPhoneSecretIdentity as defaultCreatePhoneSecretIdentity,
  phoneSecretPrivateKeyMessage as defaultPhoneSecretPrivateKeyMessage,
  readPhoneSecretIdentity as defaultReadPhoneSecretIdentity,
  withPhoneSecretIdentity as defaultWithPhoneSecretIdentity,
} from "./phone-secret-identity.mjs";
import { createControlPlaneClient as defaultCreateControlPlaneClient } from "./control-plane-client.mjs";
import {
  companionAccountCleanupPending as defaultCompanionAccountCleanupPending,
  createCompanionAccountService as defaultCreateCompanionAccountService,
  managedEndpointNeed as defaultManagedEndpointNeed,
  resolveCompanionControlPlaneURL as defaultResolveCompanionControlPlaneURL,
} from "./companion-account-service.mjs";
import { startCheckedManagedConnection as defaultStartCheckedManagedConnection } from "./managed-companion-start.mjs";
import { reachableForKeepAwake as defaultReachableForKeepAwake } from "./keep-awake.mjs";

export function installationDisplayName(hostnameImpl = os.hostname) {
  const hostname = [...hostnameImpl()]
    .filter((character) => character.codePointAt(0) >= 32 && character.codePointAt(0) !== 127)
    .join("")
    .trim();
  return hostname.slice(0, 80) || "This computer";
}

/**
 * Coordinates desktop companion lifecycle, keep-awake power blocker, phone secret identity,
 * managed HTTPS tunnel connector, hosted URL advertisement serialization, account service,
 * and `companion:*` / `companion-account:*` IPC handlers.
 *
 * Electron-dependent modules (`companion.mjs`, `managed-companion-tunnel.mjs`) are injected
 * by `electron/main.mjs` so this module can be imported and tested directly under plain Node.
 */
export function createCompanionCoordinator({
  app,
  processObj = process,
  pathImpl = path,
  hostnameImpl = os.hostname,
  randomUUID = defaultRandomUUID,
  powerSaveBlocker,
  getServerPort,
  getServerProc,
  getCompanionMutationToken,
  readSecureCredentials,
  getLatestSecureCredentials,
  updateSecureCredentialDocument,
  getCompanionE2E,
  getTailnetShare,
  getPhoneLinkRoutes,
  managedRemoteAccessRefusal,
  log,
  // Electron-dependent companion & tunnel collaborators injected by main.mjs (or faked in tests).
  createManagedCompanionTunnel,
  managedCompanionTunnelAccess,
  resolveCloudflaredBinary,
  resolveManagedCompanionGuardian,
  companionAdvertisedHostedUrl,
  companionBrowserControlAccess,
  companionCloudDesktopAccess,
  companionDeviceRoutes,
  companionOriginTarget,
  companionPairing,
  companionPairingRenew,
  companionRevoke,
  companionRouteOn,
  companionRunning,
  companionSettings,
  companionState,
  rememberCompanionKeepAwake,
  rememberCompanionRoute,
  setCompanionHostedUrl,
  setCompanionLifecycleListener,
  setCompanionMigrationFacts,
  startCompanion,
  stopCompanion,
  // Pure collaborators with real defaults (overridable in unit tests).
  createPhoneSecretIdentity = defaultCreatePhoneSecretIdentity,
  phoneSecretPrivateKeyMessage = defaultPhoneSecretPrivateKeyMessage,
  readPhoneSecretIdentity = defaultReadPhoneSecretIdentity,
  withPhoneSecretIdentity = defaultWithPhoneSecretIdentity,
  createControlPlaneClient = defaultCreateControlPlaneClient,
  companionAccountCleanupPending = defaultCompanionAccountCleanupPending,
  createCompanionAccountService = defaultCreateCompanionAccountService,
  managedEndpointNeed = defaultManagedEndpointNeed,
  resolveCompanionControlPlaneURL = defaultResolveCompanionControlPlaneURL,
  deviceCounts,
  startCheckedManagedConnection = defaultStartCheckedManagedConnection,
  reachableForKeepAwake = defaultReachableForKeepAwake,
}) {
  let companionPowerBlocker = null;
  let phoneSecretIdentity = null;
  let managedCompanionConnector = null;
  let companionAccountService = null;
  let companionDesiredThisLaunch = false;
  let companionLaunchGeneration = 0;
  let advertisementTransition = Promise.resolve();

  function syncKeepAwake(companionEnabled, keepAwake) {
    const shouldBlock = companionEnabled && keepAwake;
    if (shouldBlock && companionPowerBlocker === null) {
      companionPowerBlocker = powerSaveBlocker.start("prevent-app-suspension");
    } else if (!shouldBlock && companionPowerBlocker !== null) {
      if (powerSaveBlocker.isStarted(companionPowerBlocker)) powerSaveBlocker.stop(companionPowerBlocker);
      companionPowerBlocker = null;
    }
  }

  async function ensurePhoneSecretIdentity() {
    const existing = readPhoneSecretIdentity(getLatestSecureCredentials());
    if (existing) {
      phoneSecretIdentity = existing;
      return existing;
    }
    try {
      const created = await createPhoneSecretIdentity();
      await updateSecureCredentialDocument((credentials) =>
        withPhoneSecretIdentity(credentials, created),
      );
      phoneSecretIdentity = created;
      return created;
    } catch (error) {
      phoneSecretIdentity = null;
      log(`phone credential key unavailable: ${error?.message ?? error}`);
      return null;
    }
  }

  function syncPhoneSecretKey(proc) {
    const message = phoneSecretPrivateKeyMessage(phoneSecretIdentity);
    if (!message) return;
    try {
      proc.postMessage(message);
    } catch (error) {
      log(`phone credential key sync failed: ${error?.message ?? error}`);
    }
  }

  function publicManagedState() {
    const access = managedCompanionTunnelAccess(readSecureCredentials());
    const status = managedCompanionConnector?.getStatus();
    if (status) {
      const publicState = {
        status: status.status,
        configured: status.configured,
        ready: status.ready,
      };
      if (status.endpoint) publicState.url = status.endpoint;
      if (status.retryInMs) publicState.retryInMs = status.retryInMs;
      if (status.error) publicState.error = status.error;
      return publicState;
    }
    return access
      ? { status: "stopped", configured: true, ready: false, url: access.endpoint }
      : { status: "unconfigured", configured: false, ready: false };
  }

  function decorateState(state) {
    const tailnetState = getTailnetShare().state();
    syncKeepAwake(reachableForKeepAwake(state, tailnetState), state.keepAwake === true);
    return {
      ...state,
      managedConnection: publicManagedState(),
      tailnetShare: tailnetState,
      relayToken: getCompanionE2E()?.relayToken ?? null,
    };
  }

  async function desktopState() {
    return decorateState(await companionState());
  }

  function launchOptions(hostedUrl = null) {
    return {
      resourcesPath: processObj.resourcesPath,
      harnessPort: getServerPort(),
      mutationToken: getCompanionMutationToken(),
      hostedUrl,
      // Only an embedded server receives the private half; a dev server must not advertise the public key.
      secretPublicKey: app.isPackaged && getServerProc() ? phoneSecretIdentity?.publicKey ?? null : null,
      log,
    };
  }

  function ensureManagedConnector() {
    if (managedCompanionConnector) return managedCompanionConnector;
    managedCompanionConnector = createManagedCompanionTunnel({
      binaryPath: resolveCloudflaredBinary({
        isPackaged: app.isPackaged,
        resourcesPath: processObj.resourcesPath,
        appPath: app.getAppPath(),
      }),
      guardianEntry: resolveManagedCompanionGuardian({ appPath: app.getAppPath() }),
      runtimeExecutable: processObj.execPath,
      runtimeRoot: pathImpl.join(app.getPath("userData"), "managed-companion-tunnel"),
      onChange: (status) => {
        log(`managed companion connection ${status.status}`);
        companionAccountService?.connectorChanged(status);
        if (!companionDesiredThisLaunch) return;
        void reconcileAdvertisement(status.ready ? status.endpoint : null);
      },
      log,
    });
    return managedCompanionConnector;
  }

  function reconcileAdvertisement(
    endpoint,
    ownedGeneration = companionLaunchGeneration,
  ) {
    const normalizedEndpoint = endpoint || null;
    const work = advertisementTransition.then(async () => {
      if (
        ownedGeneration !== companionLaunchGeneration ||
        !companionDesiredThisLaunch ||
        !companionRunning() ||
        companionAdvertisedHostedUrl() === normalizedEndpoint
      ) {
        return desktopState();
      }
      const updated = await setCompanionHostedUrl(normalizedEndpoint);
      return { ...updated, managedConnection: publicManagedState() };
    });
    advertisementTransition = work.then(
      () => {},
      () => {},
    );
    return work;
  }

  async function startManagedConnection({ waitForVerification = true } = {}) {
    const credentials = readSecureCredentials();
    if (companionAccountCleanupPending(credentials)) {
      return publicManagedState();
    }
    const access = companionRouteOn("https") ? managedCompanionTunnelAccess(credentials) : null;
    if (!access) return publicManagedState();
    const target = companionOriginTarget();
    if (!target) return publicManagedState();
    const operation = ensureManagedConnector().start({ ...access, originTarget: target });
    if (!waitForVerification) {
      void operation.catch(() => {});
      return publicManagedState();
    }
    const status = await operation;
    await reconcileAdvertisement(status.ready ? status.endpoint : null);
    return publicManagedState();
  }

  async function startDesktop({ waitForHosted = true, remember = true, routes = ["wifi", "relay"] } = {}) {
    const refusal = managedRemoteAccessRefusal();
    if (refusal) throw new Error(refusal);
    companionDesiredThisLaunch = true;
    companionLaunchGeneration += 1;
    const localState = await startCompanion(launchOptions());
    if (!localState.enabled || localState.error) {
      companionDesiredThisLaunch = false;
      return desktopState();
    }
    if (remember) {
      for (const route of routes.filter((name) => ["wifi", "relay"].includes(name))) {
        await rememberCompanionRoute(route, true);
      }
    }
    getPhoneLinkRoutes().touched();
    await startCheckedManagedConnection({
      check: () => (companionRouteOn("https") && managedCompanionTunnelAccess(readSecureCredentials()) ? companionAccountService?.checkStoredAddress() : null),
      start: startManagedConnection,
      wait: waitForHosted && routes.length > 0 && !companionRouteOn("relay"),
      desired: () => companionDesiredThisLaunch,
    });
    return desktopState();
  }

  async function stopDesktop({ remember = true } = {}) {
    companionDesiredThisLaunch = false;
    companionLaunchGeneration += 1;
    if (remember) {
      for (const route of ["wifi", "relay", "tailscale", "https"]) {
        await rememberCompanionRoute(route, false);
      }
      await getTailnetShare().apply(companionSettings().routes.tailscale);
    }
    syncKeepAwake(false, false);
    await managedCompanionConnector?.stop();
    await stopCompanion();
    return desktopState();
  }

  /** Stops advertising the hosted route but keeps the retry credentials until remote cleanup is scheduled. */
  async function stopManagedEndpointLocally() {
    await managedCompanionConnector?.stop();
    if (companionDesiredThisLaunch) await reconcileAdvertisement(null);
    return publicManagedState();
  }

  async function activatePersistedManagedEndpoint() {
    if (companionDesiredThisLaunch) {
      return startManagedConnection({ waitForVerification: true });
    }
    return publicManagedState();
  }

  function ensureAccountService() {
    if (companionAccountService) return companionAccountService;
    const baseURL = resolveCompanionControlPlaneURL({
      isPackaged: app.isPackaged,
      environment: processObj.env,
    });
    let client = null;
    if (baseURL) {
      try {
        client = createControlPlaneClient({ baseURL });
      } catch {
      }
    }
    companionAccountService = createCompanionAccountService({
      client,
      readCredentials: () => getLatestSecureCredentials(),
      updateCredentials: updateSecureCredentialDocument,
      identity: {
        name: installationDisplayName(hostnameImpl),
        platform:
          processObj.platform === "win32"
            ? "windows"
            : processObj.platform === "darwin"
              ? "darwin"
              : "linux",
        appVersion: app.getVersion().slice(0, 64),
      },
      newClientInstanceId: randomUUID,
      activatePersistedEndpoint: activatePersistedManagedEndpoint,
      stopManagedEndpoint: stopManagedEndpointLocally,
      managedConnectionState: publicManagedState,
      companionIsOn: () => companionDesiredThisLaunch,
      autoRecover: true,
      onDemand: true,
      managedEndpointNeeded: async () =>
        companionRunning() ? managedEndpointNeed(await companionState().catch(() => null)) : null,
      relay: {
        capable: () => getCompanionE2E()?.enabled === true,
        legacyDevices: async () => (companionRunning() ? deviceCounts(await companionState().catch(() => null)).legacy : null),
      },
      installationChanged: () => void getCompanionE2E()?.prime(),
      log: (line) => log(line),
    });
    return companionAccountService;
  }

  function registerCompanionHooks() {
    setCompanionMigrationFacts(() => ({ managedAddress: Boolean(managedCompanionTunnelAccess(readSecureCredentials())) }));
    setCompanionLifecycleListener(({ expected, pid }) => {
      if (expected) return;
      log(`owned companion exited unexpectedly pid=${pid ?? "unknown"}`);
      companionDesiredThisLaunch = false;
      companionLaunchGeneration += 1;
      syncKeepAwake(false, false);
      void managedCompanionConnector?.stop().catch(() => {});
    });
  }

  function installCompanionIpc({ ipcMain, localOnly }) {
    ipcMain.handle("companion:state", localOnly("companion:state", () => desktopState()));
    ipcMain.handle("companion:start", localOnly("companion:start", (_event, routes) =>
      startDesktop({ routes: Array.isArray(routes) ? routes : undefined }),
    ));
    ipcMain.handle("companion:stop", localOnly("companion:stop", () => stopDesktop()));
    ipcMain.handle("companion:keep-awake", localOnly("companion:keep-awake", async (_event, enabled) => {
      rememberCompanionKeepAwake(Boolean(enabled));
      return desktopState();
    }));
    ipcMain.handle("companion:pairing", localOnly("companion:pairing", (_event, open, expectedToken) => {
      const refusal = open ? managedRemoteAccessRefusal() : null;
      if (refusal) throw new Error(refusal);
      getPhoneLinkRoutes().touched();
      return companionPairing(Boolean(open), expectedToken).then(decorateState);
    }));
    ipcMain.handle("companion:cloud-desktop", localOnly("companion:cloud-desktop", (_event, deviceId, allowed) =>
      companionCloudDesktopAccess(deviceId, Boolean(allowed)).then(() => desktopState()),
    ));
    ipcMain.handle("companion:browser-control", localOnly("companion:browser-control", (_event, deviceId, allowed) =>
      companionBrowserControlAccess(deviceId, Boolean(allowed)).then(() => desktopState()),
    ));
    ipcMain.handle("companion:revoke", localOnly("companion:revoke", (_event, deviceId) =>
      companionRevoke(deviceId).then(() => desktopState()),
    ));
    ipcMain.handle("companion:pairing-renew", localOnly("companion:pairing-renew", (_event, expectedToken) =>
      companionPairingRenew(expectedToken).then(decorateState),
    ));
    ipcMain.handle("companion:routes", localOnly("companion:routes", (_event, deviceId, routes) =>
      companionDeviceRoutes(deviceId, routes === "local" ? "local" : "any").then(() => desktopState()),
    ));
  }

  function installAccountIpc({ ipcMain, localOnly }) {
    // Auth and connector credentials never cross this boundary.
    ipcMain.handle("companion-account:state", localOnly("companion-account:state", () => ensureAccountService().state()));
    ipcMain.handle("companion-account:request-code", localOnly("companion-account:request-code", (_event, email) =>
      ensureAccountService().requestCode(email),
    ));
    ipcMain.handle("companion-account:verify-code", localOnly("companion-account:verify-code", (_event, email, code) =>
      ensureAccountService().verifyCode(email, code),
    ));
    ipcMain.handle("companion-account:retry", localOnly("companion-account:retry", () => ensureAccountService().retry()));
    ipcMain.handle("companion-account:prepare", localOnly("companion-account:prepare", () => {
      const refusal = managedRemoteAccessRefusal();
      if (refusal) throw new Error(refusal);
      void getCompanionE2E()?.prime(); // a person is pairing: with Anywhere on, the encrypted connection starts before a code opens
      return rememberCompanionRoute("https", true).then(() => ensureAccountService().prepare());
    }));
    ipcMain.handle("companion-account:sign-out", localOnly("companion-account:sign-out", () => ensureAccountService().signOut()));
  }

  return {
    syncKeepAwake,
    ensurePhoneSecretIdentity,
    syncPhoneSecretKey,
    publicManagedState,
    decorateState,
    desktopState,
    launchOptions,
    ensureManagedConnector,
    reconcileAdvertisement,
    startManagedConnection,
    startDesktop,
    stopDesktop,
    stopManagedEndpointLocally,
    activatePersistedManagedEndpoint,
    ensureAccountService,
    registerCompanionHooks,
    installCompanionIpc,
    installAccountIpc,
    getAccountService: () => companionAccountService,
    getDesiredThisLaunch: () => companionDesiredThisLaunch,
    getLaunchGeneration: () => companionLaunchGeneration,
  };
}
