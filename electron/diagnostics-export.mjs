import fs from "node:fs";
import path from "node:path";
import {
  buildDiagnosticsReport,
  diagnosticsFileName,
  readSafeLogTail,
} from "./diagnostics.mjs";

// Everything the bug-report bundle needs: config is booleans only and the log is redacted, since it is pasted into public issues.
export async function gatherDesktopDiagnostics({
  serverPort,
  logDir,
  crashLogPath,
  appInfo,
  fetchImpl = fetch,
  readLogTail = readSafeLogTail,
  buildReport = buildDiagnosticsReport,
}) {
  const port = serverPort();
  const serverStatus = await fetchImpl(`http://127.0.0.1:${port}/api/config`, {
    signal: AbortSignal.timeout(3_000),
  })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
  const performance = await fetchImpl(`http://127.0.0.1:${port}/api/diagnostics/performance`, {
    signal: AbortSignal.timeout(3_000),
  })
    .then((res) => (res.ok ? res.json() : null))
    .then((body) => (typeof body?.text === "string" ? body.text : ""))
    .catch(() => "");
  const log = readLogTail(path.join(logDir, "server.log"));
  const desktopLog = readLogTail(crashLogPath);
  const updaterLog = readLogTail(path.join(logDir, "updater.log"));
  return buildReport({
    appInfo: appInfo(),
    configSummary: serverStatus ?? {},
    performance,
    desktopLogTail: desktopLog?.tail ?? "",
    updaterLogTail: updaterLog?.tail ?? "",
    logTail: log?.tail ?? "",
  });
}

export function writeDiagnosticsReportFile(filePath, report, {
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  if (platform === "win32") {
    fsImpl.writeFileSync(filePath, report, { mode: 0o600 });
    return;
  }
  const flags = fsImpl.constants.O_WRONLY | fsImpl.constants.O_CREAT | fsImpl.constants.O_TRUNC | fsImpl.constants.O_NOFOLLOW;
  const handle = fsImpl.openSync(filePath, flags, 0o600);
  try {
    fsImpl.fchmodSync(handle, 0o600);
    fsImpl.writeFileSync(handle, report, "utf8");
  } finally {
    fsImpl.closeSync(handle);
  }
}

export function installDiagnosticsExportIpc({
  ipcMain,
  guard,
  windowFor,
  dialog,
  t,
  gather,
  fileName = diagnosticsFileName,
  writeReport = writeDiagnosticsReportFile,
}) {
  // Secrets are never read, and the report is redacted again on the way out.
  ipcMain.handle("desktop:export-diagnostics", guard("desktop:export-diagnostics", async (event) => {
    const owner = windowFor(event.sender) ?? undefined;
    const report = await gather();
    const result = await dialog.showSaveDialog(owner, {
      title: t("native.picker.diagnostics"),
      defaultPath: fileName(),
      filters: [{ name: t("native.picker.textFilter"), extensions: ["txt"] }],
    });
    if (result.canceled || !result.filePath) return null;
    writeReport(result.filePath, report);
    return result.filePath;
  }));
}
