import fs from "node:fs";
import path from "node:path";
import { randomUUID as defaultRandomUUID } from "node:crypto";
import { createCompanyBackups as defaultCreateCompanyBackups } from "./company-backups.mjs";
import { createCompanyBackupSchedule as defaultCreateCompanyBackupSchedule } from "./company-backup-schedule.mjs";

export function companyBackupDeferred() {
  return Object.assign(new Error("Wait for this installation to be available for its daily backup."), { code: "workspace_busy" });
}

/**
 * Coordinates company backups, scheduled daily backups, fresh renderer client-state collection,
 * and confirmed restore commits in the Electron main process.
 *
 * All state guards (in-flight transfer, pending restore preview, restore commit lock,
 * configuration revision, and client-state request authority) live here so `electron/main.mjs`
 * only supplies runtime accessors and invokes the lifecycle hooks.
 */
export function createCompanyBackupCoordinator({
  app,
  fsImpl = fs,
  pathImpl = path,
  fetchImpl = fetch,
  randomUUID = defaultRandomUUID,
  createCompanyBackups = defaultCreateCompanyBackups,
  createCompanyBackupSchedule = defaultCreateCompanyBackupSchedule,
  desktopDataDir,
  getManagedDesktop,
  ensureManagedDesktop,
  getServerProc,
  isServerReady,
  getServerPort,
  getDesktopRemoteAccess,
  isDesktopShutdownStarted,
  getMainWindow,
  getEnvironmentsState,
  rendererOrigin,
  activeEnvironment,
  activeRemote,
  workspaceSenderAllowed,
  desktopMutationHeader,
  desktopMutationToken,
}) {
  let controller = null;
  let state = { busy: false };
  let preparedRestore = null;
  let schedule = null;
  let clientStateRequest = null;
  let restoreCommitting = false;
  let configurationRevision = 0;

  function scope() {
    if (isDesktopShutdownStarted() || getDesktopRemoteAccess() || !isServerReady() || !getServerProc() || activeEnvironment(getEnvironmentsState())) return null;
    const client = getManagedDesktop(), connection = client?.connection(), clientState = client?.state();
    if (!connection || clientState?.status !== "connected" || !clientState.cloudBackups || connection.expiresAt <= Date.now()) return null;
    const dataDir = pathImpl.resolve(desktopDataDir());
    return {
      key: JSON.stringify([connection.portalOrigin, connection.organizationId, connection.email, dataDir]),
      adopts: saved => {
        try {
          const value = JSON.parse(saved);
          return Array.isArray(value) && value.length === 5 && typeof value[3] === "string" && value[0] === connection.portalOrigin &&
            value[1] === connection.organizationId && value[2] === connection.email && value[4] === dataDir;
        } catch { return false; }
      },
      generation: client.backupGeneration(),
    };
  }

  function collectClientState(signal, activeScope, proc) {
    const win = getMainWindow(), contents = win?.webContents, frame = contents?.mainFrame;
    if (clientStateRequest || !win || win.isDestroyed() || getDesktopRemoteAccess() || activeEnvironment(getEnvironmentsState()) ||
        !frame?.url.startsWith(`${rendererOrigin()}/`)) return Promise.reject(companyBackupDeferred());
    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const finish = (error, value) => {
        if (clientStateRequest?.requestId !== requestId) return;
        clientStateRequest = null;
        clearTimeout(timer); signal.removeEventListener("abort", abort);
        if (error) reject(error); else resolve(value);
      };
      const abort = () => finish(companyBackupDeferred());
      const timer = setTimeout(abort, 10_000); timer.unref?.();
      clientStateRequest = { requestId, win, contents, frame, url: frame.url, scope: activeScope, proc, finish };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) { abort(); return; }
      try { contents.send("company-backups:collect-client-state", { requestId }); }
      catch { abort(); }
    });
  }

  function receiveClientState(event, input) {
    const pending = clientStateRequest;
    if (!pending || input?.requestId !== pending.requestId || event.sender !== pending.contents || event.senderFrame !== pending.frame) return;
    const currentScope = scope();
    const win = getMainWindow();
    if (pending.win !== win || win.isDestroyed() || pending.url !== pending.frame.url ||
        !workspaceSenderAllowed(event, win.webContents, getEnvironmentsState(), rendererOrigin()) ||
        procUnavailable() || !currentScope || currentScope.key !== pending.scope.key || currentScope.generation !== pending.scope.generation) {
      pending.finish(companyBackupDeferred()); return;
    }
    function procUnavailable() { return pending.proc !== getServerProc() || !isServerReady() || getDesktopRemoteAccess() || isDesktopShutdownStarted(); }
    const value = input.clientState;
    if (input.unavailable || !value || typeof value !== "object" || Array.isArray(value) ||
        Object.values(value).some(entry => typeof entry !== "string") || Buffer.byteLength(JSON.stringify(value)) > 2 * 1024 ** 2) {
      pending.finish(companyBackupDeferred()); return;
    }
    pending.finish(null, Object.fromEntries(Object.entries(value)));
  }

  function publishState(value) {
    state = { ...value, ...(schedule ? { schedule: schedule.state() } : {}) };
    const win = getMainWindow();
    if (win && !win.isDestroyed() && !activeRemote(getEnvironmentsState()) && !getDesktopRemoteAccess() &&
        win.webContents.mainFrame.url.startsWith(`${rendererOrigin()}/`)) {
      win.webContents.send("company-backups:state-changed", state);
    }
  }

  function localRequest(proc, route, init = {}) {
    if (!proc || proc !== getServerProc() || !isServerReady() || !/^\/api\/workspace-backup\/(?:status|export|upload|preview|restore|download\/[A-Za-z0-9_-]+)$/.test(route)) {
      throw new Error("This installation changed. Start this backup operation again.");
    }
    return fetchImpl(`http://127.0.0.1:${getServerPort()}${route}`, {
      ...init,
      redirect: "error",
      credentials: "omit",
      headers: { ...Object.fromEntries(new Headers(init.headers)), [desktopMutationHeader]: desktopMutationToken },
    });
  }

  async function localStatus(proc) {
    const response = await localRequest(proc, "/api/workspace-backup/status", { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error("Local backup status is unavailable. Try again when this installation is ready.");
    const status = await response.json();
    if (proc !== getServerProc() || typeof status.busy !== "boolean" || typeof status.pendingRestore !== "boolean") {
      throw new Error("This installation changed. Check backup status again.");
    }
    return status;
  }

  async function run(kind, input, scheduled = null) {
    if (controller || restoreCommitting || isDesktopShutdownStarted() || (scheduled && preparedRestore)) throw companyBackupDeferred();
    const client = ensureManagedDesktop(), connection = client.connection();
    if (!connection || !client.state().cloudBackups) throw new Error("Connect your organization and ask its administrator to enable cloud backups first.");
    const generation = client.backupGeneration();
    if (scheduled) {
      scheduled.signal.throwIfAborted();
      const currentScope = scope();
      if (!currentScope || currentScope.key !== scheduled.scope.key || currentScope.generation !== scheduled.scope.generation) throw companyBackupDeferred();
    }
    const proc = getServerProc(), activeController = new AbortController();
    const cancelScheduled = () => activeController.abort();
    scheduled?.signal.addEventListener("abort", cancelScheduled, { once: true });
    const deadline = setTimeout(() => activeController.abort(), 2 * 60 * 60_000); deadline.unref?.();
    controller = activeController;
    preparedRestore = null;
    publishState({ busy: true, kind });
    const progress = value => publishState({ busy: true, kind, progress: value });
    try {
      const status = await localStatus(proc);
      if (status.pendingRestore) {
        publishState({ busy: false, pendingRestore: true });
        throw new Error("Restart MausBot to finish the pending restore before starting another backup operation.");
      }
      if (status.busy) throw companyBackupDeferred();
      const transfers = createCompanyBackups({
        tempRoot: pathImpl.join(app.getPath("temp"), "openmaus-company-backups"),
        localRequest: (route, init) => localRequest(proc, route, init),
        portalRequest: (route, options) => client.requestBackup(route, { ...options, generation }),
        availableBytes: async temporary => {
          const volumes = await Promise.all([fsImpl.promises.statfs(temporary), fsImpl.promises.statfs(desktopDataDir())]);
          return Math.min(...volumes.map(volume => volume.bavail * volume.bsize));
        },
      });
      const result = kind === "backup" ? await transfers.backup({ ...input, appVersion: app.getVersion() }, activeController.signal, progress)
        : await transfers.prepareRestore(input, activeController.signal, progress);
      activeController.signal.throwIfAborted();
      if (proc !== getServerProc() || client.backupGeneration() !== generation || client.connection()?.deviceId !== connection.deviceId) {
        throw new Error("This installation or its organization connection changed.");
      }
      if (kind === "restore") preparedRestore = { id: result.id, proc, deviceId: connection.deviceId };
      publishState({ busy: false, ...(kind === "backup" ? { lastBackupAt: Date.now() } : {}) });
      return result;
    } catch (error) {
      const message = activeController.signal.aborted ? "Cloud backup cancelled. This installation has not been replaced."
        : error?.name === "CompanyBackupError" ? error.message : "Cloud backup could not complete. Check your organization connection and available disk space, then try again.";
      publishState({ busy: false, pendingRestore: state.pendingRestore, message });
      throw Object.assign(new Error(message), error?.code === "workspace_busy" ? { code: "workspace_busy" } : {});
    } finally {
      clearTimeout(deadline);
      scheduled?.signal.removeEventListener("abort", cancelScheduled);
      if (controller === activeController) controller = null;
    }
  }

  function createSchedule(store) {
    schedule = createCompanyBackupSchedule({
      store,
      scope,
      run: async (signal, activeScope) => {
        if (controller || preparedRestore || restoreCommitting || isDesktopShutdownStarted()) throw companyBackupDeferred();
        const proc = getServerProc();
        const status = await localStatus(proc);
        if (status.busy || status.pendingRestore) throw companyBackupDeferred();
        const clientState = await collectClientState(signal, activeScope, proc);
        signal.throwIfAborted();
        const current = scope();
        if (!current || current.key !== activeScope.key || current.generation !== activeScope.generation || proc !== getServerProc() || preparedRestore || restoreCommitting) {
          throw companyBackupDeferred();
        }
        return run("backup", { clientState }, { signal, scope: activeScope });
      },
      onState: nextSchedule => publishState({ ...state, schedule: nextSchedule }),
    });
    return schedule;
  }

  function handleManagedDesktopState(managedState) {
    if (managedState.status === "license-expired") controller?.abort();
    const lost = ["signed-out", "reauth-required"].includes(managedState.status);
    const withoutStorage = managedState.status === "connected" && !managedState.cloudBackups;
    if (lost || withoutStorage) {
      configurationRevision++;
      controller?.abort();
      preparedRestore = null;
      if (withoutStorage) void schedule?.forget().catch(() => {});
      publishState({ busy: Boolean(controller) });
    }
    schedule?.reconcile();
  }

  function cancelForDisconnect() {
    configurationRevision++;
    controller?.abort();
    preparedRestore = null;
  }

  function installIpc({ ipcMain, localWorkspaceOnly }) {
    ipcMain.on("company-backups:client-state", receiveClientState);
    ipcMain.handle("company-backups:configure-schedule", localWorkspaceOnly("company-backups:configure-schedule", async (_event, input) => {
      ensureManagedDesktop();
      const revision = ++configurationRevision;
      if (input?.enabled === true) {
        const activeScope = scope(), proc = getServerProc();
        if (!activeScope || controller || preparedRestore || restoreCommitting) throw companyBackupDeferred();
        const status = await localStatus(proc), current = scope();
        if (revision !== configurationRevision || status.busy || status.pendingRestore || !current || activeScope.key !== current.key || activeScope.generation !== current.generation ||
            controller || preparedRestore || restoreCommitting) throw companyBackupDeferred();
      }
      await schedule.configure(input);
      return { ...state, schedule: schedule.state() };
    }));
    ipcMain.handle("company-backups:state", localWorkspaceOnly("company-backups:state", async () => {
      const status = await localStatus(getServerProc());
      return { ...state, pendingRestore: status.pendingRestore };
    }));
    ipcMain.handle("company-backups:list", localWorkspaceOnly("company-backups:list", () => ensureManagedDesktop().requestBackup("/api/desktop/backups")));
    ipcMain.handle("company-backups:create", localWorkspaceOnly("company-backups:create", (_event, input) => run("backup", input)));
    ipcMain.handle("company-backups:preview", localWorkspaceOnly("company-backups:preview", (_event, input) => run("restore", input)));
    ipcMain.handle("company-backups:cancel", localWorkspaceOnly("company-backups:cancel", () => { controller?.abort(); }));
    ipcMain.handle("company-backups:delete", localWorkspaceOnly("company-backups:delete", (_event, input) => {
      if (controller || input?.confirmation !== "DELETE" || !/^[a-f0-9-]{36}$/.test(input?.id)) {
        throw new Error("Confirm the exact backup to delete when no transfer is running.");
      }
      return ensureManagedDesktop().requestBackup(`/api/desktop/backups/${input.id}`, { method: "DELETE" });
    }));
    ipcMain.handle("company-backups:restore", localWorkspaceOnly("company-backups:restore", async (_event, input) => {
      const client = ensureManagedDesktop(), connection = client.connection();
      if (controller || restoreCommitting || !preparedRestore || preparedRestore.id !== input?.id || input?.confirmation !== "REPLACE" ||
          !connection || client.state().status !== "connected" || !client.state().cloudBackups || connection.expiresAt <= Date.now() ||
          preparedRestore.proc !== getServerProc() || preparedRestore.deviceId !== connection.deviceId) {
        throw new Error("Preview this backup again and type REPLACE to confirm.");
      }
      // Consume the preview before yielding, so duplicate IPC cannot commit it twice.
      preparedRestore = null;
      restoreCommitting = true;
      try {
        const response = await localRequest(getServerProc(), "/api/workspace-backup/restore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: input.id, confirmation: "REPLACE" }),
        });
        if (!response.ok) throw new Error("This installation could not be replaced. Check local backup status before trying again.");
        publishState({ busy: false, pendingRestore: true });
        return await response.json();
      } finally { restoreCommitting = false; }
    }));
  }

  return {
    scope,
    collectClientState,
    receiveClientState,
    publishState,
    localRequest,
    localStatus,
    run,
    createSchedule,
    handleManagedDesktopState,
    cancelForDisconnect,
    installIpc,
    startSchedule: () => schedule?.start(),
    reconcileSchedule: () => schedule?.reconcile(),
    closeSchedule: () => schedule?.close(),
    abortActive: () => controller?.abort(),
    isBusy: () => Boolean(controller || restoreCommitting),
    // Exposed for deterministic white-box state inspection in unit tests.
    getState: () => state,
    setStateForTest: value => { state = value; },
    getPreparedRestore: () => preparedRestore,
    setPreparedRestoreForTest: value => { preparedRestore = value; },
    getController: () => controller,
    setControllerForTest: value => { controller = value; },
    getClientStateRequest: () => clientStateRequest,
    setClientStateRequestForTest: value => { clientStateRequest = value; },
    isRestoreCommitting: () => restoreCommitting,
    setRestoreCommittingForTest: value => { restoreCommitting = value; },
  };
}
