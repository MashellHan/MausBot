import { describe, expect, it } from "vitest";

import { floorReading, floorVerdict } from "./safety-floor.ts";
import {
  applyDirectoryBuiltin,
  cloneDirectoryState,
  createDirectoryState,
  DYNAMIC_MARKER,
  HOME_MARKER,
  popDirectoryFrame,
  pushDirectoryFrame,
  resolveDirectoryPath,
  resolveTargetWithCwd,
  shellCwdOfToolCall,
} from "./safety-floor-cwd.ts";

describe("createDirectoryState, cloneDirectoryState, and subshell frames", () => {
  it("normalizes POSIX and PowerShell initial cwds and rejects invalid inputs", () => {
    expect(createDirectoryState()).toEqual({ cwd: null, previous: null, stack: [], frames: [] });
    expect(createDirectoryState("")).toEqual({ cwd: null, previous: null, stack: [], frames: [] });
    expect(createDirectoryState("   \t\n  ")).toEqual({ cwd: null, previous: null, stack: [], frames: [] });
    expect(createDirectoryState("  /etc//ssh/../ssl/./  ").cwd).toBe("/etc/ssl");
    expect(createDirectoryState("/../../").cwd).toBe("/");
    expect(createDirectoryState("/Users/alice/./app/../proj", "powershell").cwd).toBe("/Users/alice/proj");

    expect(createDirectoryState("relative/path").cwd).toBeNull();
    expect(createDirectoryState(HOME_MARKER).cwd).toBeNull();
    expect(createDirectoryState(`${HOME_MARKER}/work`).cwd).toBeNull();
    expect(createDirectoryState(`/tmp/${DYNAMIC_MARKER}`).cwd).toBeNull();
    expect(createDirectoryState("C:\\work", "powershell").cwd).toBeNull();
  });

  it("normalizes Windows initial cwds and rejects UNC or marker paths", () => {
    expect(createDirectoryState("  d:/work/app/../dist/.  ", "windows").cwd).toBe("d:\\work\\dist");
    expect(createDirectoryState("C:\\..\\..", "windows").cwd).toBe("C:\\");
    expect(createDirectoryState("C:", "windows").cwd).toBe("C:\\");
    expect(createDirectoryState("C:\\\\foo\\\\bar", "windows").cwd).toBe("C:\\foo\\bar");
    expect(createDirectoryState("\\var\\log\\..", "windows").cwd).toBe("\\var");

    expect(createDirectoryState("work\\dir", "windows").cwd).toBeNull();
    expect(createDirectoryState("C:relative", "windows").cwd).toBeNull();
    expect(createDirectoryState("\\\\server\\share\\dir", "windows").cwd).toBeNull();
    expect(createDirectoryState(`${HOME_MARKER}\\sub`, "windows").cwd).toBeNull();
    expect(createDirectoryState(`C:\\${DYNAMIC_MARKER}`, "windows").cwd).toBeNull();
  });

  it("isolates subshell frames and cloned directory stacks", () => {
    const outer = createDirectoryState("/work/app");
    outer.previous = "/work";
    outer.stack.push("/tmp");

    const cloned = cloneDirectoryState(outer);
    expect(cloned).toEqual({ cwd: "/work/app", previous: "/work", stack: ["/tmp"], frames: [] });
    cloned.stack.push("/var");
    cloned.cwd = "/etc";
    expect(outer.stack).toEqual(["/tmp"]);
    expect(outer.cwd).toBe("/work/app");

    popDirectoryFrame(outer);
    expect(outer).toEqual({ cwd: "/work/app", previous: "/work", stack: ["/tmp"], frames: [] });

    pushDirectoryFrame(outer);
    outer.cwd = "/etc";
    outer.previous = "/work/app";
    outer.stack.push("/opt");

    pushDirectoryFrame(outer);
    outer.cwd = "/";
    outer.stack.push("/bin");

    popDirectoryFrame(outer);
    expect(outer.cwd).toBe("/etc");
    expect(outer.previous).toBe("/work/app");
    expect(outer.stack).toEqual(["/tmp", "/opt"]);

    popDirectoryFrame(outer);
    expect(outer.cwd).toBe("/work/app");
    expect(outer.previous).toBe("/work");
    expect(outer.stack).toEqual(["/tmp"]);
  });
});

describe("resolveDirectoryPath and applyDirectoryBuiltin", () => {
  it("resolves POSIX, PowerShell, and Windows directory paths", () => {
    expect(resolveDirectoryPath(undefined, "/work", "posix")).toBeNull();
    expect(resolveDirectoryPath("", "/work", "posix")).toBeNull();
    expect(resolveDirectoryPath(`/tmp/${DYNAMIC_MARKER}`, "/work", "posix")).toBeNull();
    expect(resolveDirectoryPath("sub", null, "posix")).toBeNull();

    expect(resolveDirectoryPath("../lib", "/usr/bin", "posix")).toBe("/usr/lib");
    expect(resolveDirectoryPath("etc/ssh/..", "/", "posix")).toBe("/etc");
    expect(resolveDirectoryPath(`${HOME_MARKER}/docs/..`, "/work", "posix")).toBe(HOME_MARKER);
    expect(resolveDirectoryPath("../..", `${HOME_MARKER}/sub`, "posix")).toBeNull();
    expect(resolveDirectoryPath(`${HOME_MARKER}bad`, "/work", "posix")).toBeNull();

    expect(resolveDirectoryPath("..\\app", "/srv/web", "powershell")).toBe("/srv/app");
    expect(resolveDirectoryPath("\\etc\\ssh", "/srv/web", "powershell")).toBe("/etc/ssh");

    expect(resolveDirectoryPath("sub/dir/../leaf", "D:\\work", "windows")).toBe("D:\\work\\sub\\leaf");
    expect(resolveDirectoryPath("\\etc", "C:\\Users\\alice", "windows")).toBe("C:\\etc");
    expect(resolveDirectoryPath("..", "D:\\", "windows")).toBe("D:\\");
    expect(resolveDirectoryPath("..\\..", `${HOME_MARKER}\\sub`, "windows")).toBeNull();
    expect(resolveDirectoryPath("\\\\fileserver\\share", "C:\\work", "windows")).toBeNull();
  });

  it("tracks cd, cd -, home invalidation, flags, and -- operands", () => {
    const state = createDirectoryState("/work/app");

    expect(applyDirectoryBuiltin("rm", ["-rf", "/tmp"], state, "posix")).toBe(false);
    expect(state.cwd).toBe("/work/app");

    expect(applyDirectoryBuiltin("cd", ["/etc"], state, "posix")).toBe(true);
    expect(state.cwd).toBe("/etc");
    expect(state.previous).toBe("/work/app");

    expect(applyDirectoryBuiltin("cd", ["-"], state, "posix")).toBe(true);
    expect(state.cwd).toBe("/work/app");
    expect(state.previous).toBe("/etc");

    expect(applyDirectoryBuiltin("cd", [], state, "posix")).toBe(true);
    expect(state.cwd).toBe(HOME_MARKER);
    expect(state.previous).toBe("/work/app");

    expect(applyDirectoryBuiltin("cd", ["proj"], state, "posix")).toBe(true);
    expect(state.cwd).toBe(`${HOME_MARKER}/proj`);

    expect(applyDirectoryBuiltin("cd", ["../.."], state, "posix")).toBe(true);
    expect(state.cwd).toBeNull();
    expect(state.previous).toBe(`${HOME_MARKER}/proj`);

    expect(applyDirectoryBuiltin("cd", ["/work"], state, "posix")).toBe(true);
    expect(applyDirectoryBuiltin("cd", ["--", "-weird"], state, "posix")).toBe(true);
    expect(state.cwd).toBe("/work/-weird");

    expect(applyDirectoryBuiltin("cd", ["-L", "-P", "/etc"], state, "posix")).toBe(true);
    expect(state.cwd).toBe("/etc");

    expect(applyDirectoryBuiltin("cd", ["-e", "../var"], state, "posix")).toBe(true);
    expect(state.cwd).toBe("/var");

    expect(applyDirectoryBuiltin("cd", [`/tmp/${DYNAMIC_MARKER}`], state, "posix")).toBe(true);
    expect(state.cwd).toBeNull();
    expect(state.previous).toBe("/var");

    expect(applyDirectoryBuiltin("cd", ["sub"], state, "posix")).toBe(true);
    expect(state.cwd).toBeNull();

    expect(applyDirectoryBuiltin("cd", ["/d"], state, "posix")).toBe(true);
    expect(state.cwd).toBe("/d");

    expect(applyDirectoryBuiltin("cd", [`${HOME_MARKER}/work`], state, "posix")).toBe(true);
    expect(state.cwd).toBe(`${HOME_MARKER}/work`);

    expect(applyDirectoryBuiltin("cd", ["/a", "/b"], state, "posix")).toBe(true);
    expect(state.cwd).toBeNull();
  });

  it("tracks pushd and popd stacks including empty popd", () => {
    const state = createDirectoryState("/work");

    expect(applyDirectoryBuiltin("pushd", ["/etc"], state, "posix")).toBe(true);
    expect(state.cwd).toBe("/etc");
    expect(state.previous).toBe("/work");
    expect(state.stack).toEqual(["/work"]);

    expect(applyDirectoryBuiltin("pushd", ["/var/log"], state, "posix")).toBe(true);
    expect(state.cwd).toBe("/var/log");
    expect(state.stack).toEqual(["/work", "/etc"]);

    expect(applyDirectoryBuiltin("popd", [], state, "posix")).toBe(true);
    expect(state.cwd).toBe("/etc");
    expect(state.previous).toBe("/var/log");
    expect(state.stack).toEqual(["/work"]);

    expect(applyDirectoryBuiltin("popd", [], state, "posix")).toBe(true);
    expect(state.cwd).toBe("/work");
    expect(state.stack).toEqual([]);

    expect(applyDirectoryBuiltin("popd", [], state, "posix")).toBe(true);
    expect(state.cwd).toBeNull();
    expect(state.previous).toBe("/work");

    expect(applyDirectoryBuiltin("pushd", [], state, "posix")).toBe(true);
    expect(state.cwd).toBeNull();
    expect(state.stack).toEqual([""]);
  });

  it("handles Windows and PowerShell directory builtins", () => {
    const winState = createDirectoryState("C:\\Users\\alice", "windows");
    expect(applyDirectoryBuiltin("cd", ["/d", "D:/work"], winState, "windows")).toBe(true);
    expect(winState.cwd).toBe("D:\\work");

    expect(applyDirectoryBuiltin("chdir", ["sub\\app"], winState, "windows")).toBe(true);
    expect(winState.cwd).toBe("D:\\work\\sub\\app");

    expect(applyDirectoryBuiltin("push-location", ["-Path", "C:\\Windows"], winState, "windows")).toBe(true);
    expect(winState.cwd).toBe("C:\\Windows");
    expect(winState.stack).toEqual(["D:\\work\\sub\\app"]);

    expect(applyDirectoryBuiltin("pop-location", [], winState, "windows")).toBe(true);
    expect(winState.cwd).toBe("D:\\work\\sub\\app");

    const psState = createDirectoryState("/srv/api", "powershell");
    expect(applyDirectoryBuiltin("set-location", ["-LiteralPath", "..\\etc"], psState, "powershell")).toBe(true);
    expect(psState.cwd).toBe("/srv/etc");

    expect(applyDirectoryBuiltin("sl", ["-Path", "/var/tmp"], psState, "powershell")).toBe(true);
    expect(psState.cwd).toBe("/var/tmp");

    expect(applyDirectoryBuiltin("set-location", ["-Path"], psState, "powershell")).toBe(true);
    expect(psState.cwd).toBe(HOME_MARKER);
  });
});

describe("resolveTargetWithCwd and shellCwdOfToolCall", () => {
  it("resolves relative targets while preserving absolute and marker paths", () => {
    expect(resolveTargetWithCwd("./data", "/etc", "posix")).toBe("/etc/./data");
    expect(resolveTargetWithCwd("etc", "/", "posix")).toBe("/etc");
    expect(resolveTargetWithCwd("../passwd", `${HOME_MARKER}/app`, "posix")).toBe(`${HOME_MARKER}/app/../passwd`);
    expect(resolveTargetWithCwd("/tmp/a", "/etc", "posix")).toBe("/tmp/a");
    expect(resolveTargetWithCwd(HOME_MARKER, "/etc", "posix")).toBe(HOME_MARKER);
    expect(resolveTargetWithCwd("C:/Users/a", "/etc", "posix")).toBe("C:/Users/a");
    expect(resolveTargetWithCwd(`./${DYNAMIC_MARKER}`, "/etc", "posix")).toBe(`./${DYNAMIC_MARKER}`);
    expect(resolveTargetWithCwd("data", null, "posix")).toBe("data");
    expect(resolveTargetWithCwd("", "/etc", "posix")).toBe("");

    expect(resolveTargetWithCwd("sub\\file", "/work", "powershell")).toBe("/work/sub/file");
    expect(resolveTargetWithCwd("\\etc\\passwd", "/work", "powershell")).toBe("\\etc\\passwd");

    expect(resolveTargetWithCwd("etc\\hosts", "C:\\", "windows")).toBe("C:\\etc\\hosts");
    expect(resolveTargetWithCwd("sub/file", "D:\\work\\", "windows")).toBe("D:\\work\\sub\\file");
    expect(resolveTargetWithCwd("\\Windows", "D:\\work", "windows")).toBe("D:\\Windows");
    expect(resolveTargetWithCwd("\\Windows", HOME_MARKER, "windows")).toBe("\\Windows");
    expect(resolveTargetWithCwd("sub\\file", HOME_MARKER, "windows")).toBe(`${HOME_MARKER}\\sub\\file`);
    expect(resolveTargetWithCwd("E:\\temp", "D:\\work", "windows")).toBe("E:\\temp");
    expect(resolveTargetWithCwd(`${HOME_MARKER}\\temp`, "D:\\work", "windows")).toBe(`${HOME_MARKER}\\temp`);
    expect(resolveTargetWithCwd("\\\\server\\share\\file", "D:\\work", "windows")).toBe("\\\\server\\share\\file");
  });

  it("extracts tool-call cwd fields in priority order and ignores invalid values", () => {
    expect(shellCwdOfToolCall({ cwd: "  /work/app  ", workdir: "/other" })).toBe("/work/app");
    expect(shellCwdOfToolCall({ cwd: "   ", workdir: "/srv/api", working_directory: "/tmp" })).toBe("/srv/api");
    expect(shellCwdOfToolCall({ working_directory: " /var/log " })).toBe("/var/log");
    expect(shellCwdOfToolCall({ workingDirectory: "C:\\work" })).toBe("C:\\work");

    expect(shellCwdOfToolCall({})).toBeUndefined();
    expect(shellCwdOfToolCall({ cwd: "", workdir: "\t\n" })).toBeUndefined();
    expect(shellCwdOfToolCall({ cwd: 123, workdir: null, working_directory: true, workingDirectory: {} })).toBeUndefined();
  });
});

describe("safety-floor integration with cwd and wrapper overrides", () => {
  it("blocks dangerous relative deletes after cd, env -C, and sudo -D overrides", () => {
    expect(floorVerdict("cd / && rm -rf .", "linux", "/home/alice")?.rule).toBe("delete-root");
    expect(floorVerdict("env -C / rm -rf etc", "linux", "/home/alice")?.rule).toBe("delete-system-directory");
    expect(floorVerdict("env --chdir=/var rm -rf *", "linux", "/home/alice")?.rule).toBe("delete-system-directory");
    expect(floorVerdict("sudo -D /var rm -rf .", "linux", "/home/alice")?.rule).toBe("delete-system-directory");
    expect(floorVerdict("sudo --chdir /opt rm -rf ../etc", "linux", "/home/alice")?.rule).toBe("delete-system-directory");
    expect(floorVerdict("cd /d C:\\ && rd /s /q Windows", "win32", "C:\\Users\\alice")?.rule).toBe("delete-system-directory");

    expect(floorReading("env -C / true && rm -rf *", "linux", "/home/alice", "/tmp/work")).toEqual({
      read: true,
      verdict: null,
    });
  });
});
