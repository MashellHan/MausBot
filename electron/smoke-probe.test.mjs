import { EventEmitter } from "node:events";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { attachDesktopSmokeProbe, buildSmokeRendererProbeScript } from "./smoke-probe.mjs";

function makeFakeWindow(execImpl) {
  const webContents = new EventEmitter();
  webContents.executeJavaScript = vi.fn(execImpl);
  return {
    webContents,
    close: vi.fn(),
  };
}

describe("smoke-probe", () => {
  it("does not register a did-finish-load listener when OMB_SMOKE_TEST is not enabled", () => {
    const win = makeFakeWindow(async () => ({}));
    attachDesktopSmokeProbe(win, {
      env: {},
      resourcesPath: "/opt/app/resources",
      appImageStagePrefix: "omb-cua-",
      serverPort: () => 8799,
      cuaReady: async () => null,
      isHardwareAccelerationEnabled: () => true,
      getDisplayMediaRequestCount: () => 0,
    });
    expect(win.webContents.listenerCount("did-finish-load")).toBe(0);
  });

  it("logs renderer-ready with bundled CUA runtime details and closes the window by default", async () => {
    const logs = [];
    const errors = [];
    const win = makeFakeWindow(async (script) => {
      expect(script).toContain("if (true)");
      return {
        location: "http://127.0.0.1:8799/",
        title: "MausBot",
        health: { ok: true },
      };
    });

    attachDesktopSmokeProbe(win, {
      env: {
        OMB_SMOKE_TEST: "1",
        OMB_SMOKE_CUA: "1",
        OMB_SMOKE_BUNDLED_CUA: "1",
        APPIMAGE: "/tmp/MausBot.AppImage",
      },
      resourcesPath: "/opt/app/resources",
      appImageStagePrefix: "omb-cua-",
      serverPort: () => 8799,
      cuaReady: async () => ({
        driver: {
          source: "bundled",
          path: "/tmp/omb-cua-1234/cua-driver",
          version: "1.2.3",
        },
        daemon: {
          pid: 4242,
          socketPath: "/tmp/cua-run/cua.sock",
        },
        mcp: { env: { CUA_MODE: "local" } },
      }),
      isHardwareAccelerationEnabled: () => false,
      getDisplayMediaRequestCount: () => 2,
      realpathSync: (target) => target,
      log: (line) => logs.push(line),
      errorLog: (line) => errors.push(line),
    });

    win.webContents.emit("did-finish-load");
    await vi.waitFor(() => expect(win.close).toHaveBeenCalledTimes(1));

    expect(errors).toEqual([]);
    expect(logs).toHaveLength(1);
    const payload = JSON.parse(logs[0].replace("[smoke] renderer-ready ", ""));
    expect(payload).toMatchObject({
      location: "http://127.0.0.1:8799/",
      hardwareAccelerationEnabled: false,
      displayMediaRequests: 2,
      cuaRuntime: {
        driverSource: "bundled",
        exactBundledPath: false,
        appImagePrivateStage: true,
        driverPath: "/tmp/omb-cua-1234/cua-driver",
        driverVersion: "1.2.3",
        daemonPid: 4242,
        socketPath: "/tmp/cua-run/cua.sock",
        pidFile: path.join("/tmp/cua-run", "driver.pid"),
        mcpEnv: { CUA_MODE: "local" },
      },
    });
  });

  it("logs renderer-failed on unexpected renderer URL and respects OMB_SMOKE_KEEP_OPEN=1", async () => {
    const logs = [];
    const errors = [];
    const win = makeFakeWindow(async () => ({
      location: "http://127.0.0.1:9999/",
      title: "Wrong",
    }));

    attachDesktopSmokeProbe(win, {
      env: {
        OMB_SMOKE_TEST: "1",
        OMB_SMOKE_KEEP_OPEN: "1",
      },
      resourcesPath: "/opt/app/resources",
      appImageStagePrefix: "omb-cua-",
      serverPort: () => 8799,
      cuaReady: async () => null,
      isHardwareAccelerationEnabled: () => true,
      getDisplayMediaRequestCount: () => 0,
      log: (line) => logs.push(line),
      errorLog: (line) => errors.push(line),
    });

    win.webContents.emit("did-finish-load");
    await vi.waitFor(() => expect(errors).toHaveLength(1));

    expect(logs).toEqual([]);
    expect(errors[0]).toContain("[smoke] renderer-failed");
    expect(errors[0]).toContain("unexpected packaged renderer URL: http://127.0.0.1:9999/ (expected http://127.0.0.1:8799/)");
    expect(win.close).not.toHaveBeenCalled();
  });

  it("encodes smokeCua flag cleanly in buildSmokeRendererProbeScript", () => {
    expect(buildSmokeRendererProbeScript({ smokeCua: false })).toContain("if (false)");
    expect(buildSmokeRendererProbeScript({ smokeCua: true })).toContain("if (true)");
  });
});
