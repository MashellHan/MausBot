import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  gatherDesktopDiagnostics,
  installDiagnosticsExportIpc,
  writeDiagnosticsReportFile,
} from "./diagnostics-export.mjs";

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "omb-diag-export-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("diagnostics-export", () => {
  it("gathers server config, performance timings, and safe log tails with resilient fallbacks", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "server.log"), "server booted\n");
    writeFileSync(path.join(dir, "desktop-crashes.log"), "crash line\n");
    writeFileSync(path.join(dir, "updater.log"), "updater line\n");

    const fetchImpl = vi.fn(async (url) => {
      if (url === "http://127.0.0.1:8799/api/config") {
        return { ok: true, json: async () => ({ box: { configured: true } }) };
      }
      if (url === "http://127.0.0.1:8799/api/diagnostics/performance") {
        return { ok: true, json: async () => ({ text: "## Performance\nLast hour: 2 turns" }) };
      }
      throw new Error(`unexpected url ${url}`);
    });

    const report = await gatherDesktopDiagnostics({
      serverPort: () => 8799,
      logDir: dir,
      crashLogPath: path.join(dir, "desktop-crashes.log"),
      appInfo: () => ({
        version: "0.2.0",
        platform: "darwin",
        arch: "arm64",
        electron: "43.4.0",
        node: "24.0.0",
        packaged: true,
        uptimeSeconds: 12,
      }),
      fetchImpl,
    });

    expect(report).toContain("version=0.2.0");
    expect(report).toContain("box.configured=true");
    expect(report).toContain("Last hour: 2 turns");
    expect(report).toContain("server booted");
    expect(report).toContain("crash line");
    expect(report).toContain("updater line");

    // Network failures degrade cleanly to empty config/performance instead of throwing.
    const fallbackReport = await gatherDesktopDiagnostics({
      serverPort: () => 8799,
      logDir: path.join(dir, "missing"),
      crashLogPath: path.join(dir, "missing", "desktop-crashes.log"),
      appInfo: () => ({
        version: "0.2.0",
        platform: "darwin",
        arch: "arm64",
        electron: "43.4.0",
        node: "24.0.0",
        packaged: false,
        uptimeSeconds: 1,
      }),
      fetchImpl: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    });
    expect(fallbackReport).toContain("(server timings unavailable)");
    expect(fallbackReport).toContain("(server log unavailable)");
  });

  it("writes reports with 0600 permissions, refuses symlinks on POSIX, and uses mode 0600 on win32", () => {
    const dir = makeTempDir();
    const outFile = path.join(dir, "diag.txt");
    writeDiagnosticsReportFile(outFile, "hello diagnostics", { platform: "darwin" });
    expect(readFileSync(outFile, "utf8")).toBe("hello diagnostics");
    expect(statSync(outFile).mode & 0o777).toBe(0o600);

    const target = path.join(dir, "target.txt");
    const link = path.join(dir, "link.txt");
    writeFileSync(target, "original");
    symlinkSync(target, link);
    expect(() => writeDiagnosticsReportFile(link, "overwrite", { platform: "darwin" })).toThrow();
    expect(readFileSync(target, "utf8")).toBe("original");

    const winWrite = vi.fn();
    writeDiagnosticsReportFile("C:\\diag.txt", "win report", {
      platform: "win32",
      fsImpl: { writeFileSync: winWrite },
    });
    expect(winWrite).toHaveBeenCalledWith("C:\\diag.txt", "win report", { mode: 0o600 });
  });

  it("registers desktop:export-diagnostics IPC handler, handles cancel, and writes chosen file", async () => {
    const handlers = new Map();
    const guardCalls = [];
    const ipcMain = {
      handle: (channel, handler) => handlers.set(channel, handler),
    };
    const guard = (channel, handler) => {
      guardCalls.push(channel);
      return handler;
    };
    const showSaveDialog = vi.fn();
    const writeReport = vi.fn();
    const ownerWindow = { id: 1 };

    installDiagnosticsExportIpc({
      ipcMain,
      guard,
      windowFor: () => ownerWindow,
      dialog: { showSaveDialog },
      t: (key) => key,
      gather: async () => "redacted-report",
      fileName: () => "mausbot-diag.txt",
      writeReport,
    });

    expect(guardCalls).toEqual(["desktop:export-diagnostics"]);
    const handler = handlers.get("desktop:export-diagnostics");
    expect(typeof handler).toBe("function");

    showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: "" });
    expect(await handler({ sender: "s1" })).toBeNull();
    expect(writeReport).not.toHaveBeenCalled();

    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: "/tmp/out.txt" });
    expect(await handler({ sender: "s1" })).toBe("/tmp/out.txt");
    expect(showSaveDialog).toHaveBeenLastCalledWith(ownerWindow, {
      title: "native.picker.diagnostics",
      defaultPath: "mausbot-diag.txt",
      filters: [{ name: "native.picker.textFilter", extensions: ["txt"] }],
    });
    expect(writeReport).toHaveBeenCalledWith("/tmp/out.txt", "redacted-report");
  });
});
