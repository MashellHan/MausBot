import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCloudPowerGate, CLOUD_POWER_HEADER } from "./cloud-power.mjs";
import {
  automaticGrant,
  cloudLendingVerdict,
  createComputerSharing,
  existingFolders,
  isHomeFolder,
  lendsAsWanted,
  ownServerSession,
  saidNo,
  sharedCuaConnection,
  validSharedOperation,
  validateSharedFolders,
} from "./computer-sharing.mjs";

const COMPUTER_ID = "11111111-1111-4111-8111-111111111111";
const FOLDER_ID = "22222222-2222-4222-8222-222222222222";
const FOLDER_ID_2 = "33333333-3333-4333-8333-333333333333";
const SESSION_ID = "44444444-4444-4444-8444-444444444444";
const SESSION_ID_2 = "55555555-5555-4555-8555-555555555555";
const ENV_UUID = "66666666-6666-4666-8666-666666666666";
const ENV_UUID_2 = "77777777-7777-4777-8777-777777777777";
const JOB_ID = "88888888-8888-4888-8888-888888888888";
const SECRET_HEX = "a".repeat(64);
const SHA256_HEX = "b".repeat(64);

const tempDirs = [];
const controllers = [];

function makeTempDir(prefix = "omb-computer-sharing-test-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function abortablePending(signal) {
  return new Promise((_, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    signal?.addEventListener(
      "abort",
      () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")),
      { once: true },
    );
  });
}

function trackController(sharing) {
  controllers.push(sharing);
  return sharing;
}

function stubSocketClass() {
  return class StubWebSocket {
    constructor() {
      queueMicrotask(() => {
        this.onclose?.({ code: 1000, reason: "closed" });
      });
    }
    close() {}
    send() {}
  };
}

afterEach(() => {
  for (const controller of controllers.splice(0)) {
    controller.close();
  }
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("sharedCuaConnection", () => {
  it("normalizes direct and ready Linux connection shapes and rejects invalid ones", () => {
    expect(sharedCuaConnection(null)).toBeNull();
    expect(sharedCuaConnection({ mcpCommand: "/bin/cua", mcpArgs: "bad" })).toBeNull();
    expect(sharedCuaConnection({ mcpCommand: "/bin/cua", mcpArgs: ["--stdio"], mcpEnv: { DISPLAY: ":0" } })).toEqual({
      mcpCommand: "/bin/cua",
      mcpArgs: ["--stdio"],
      mcpEnv: { DISPLAY: ":0" },
    });

    expect(sharedCuaConnection({
      status: "starting",
      mcp: { command: "/usr/bin/cua", args: ["--mcp"] },
    })).toBeNull();

    expect(sharedCuaConnection({
      status: "ready",
      mcp: { command: "/usr/bin/cua", args: ["--mcp"] },
      commandEnv: { WAYLAND_DISPLAY: "wayland-0" },
    })).toEqual({
      mcpCommand: "/usr/bin/cua",
      mcpArgs: ["--mcp"],
      mcpEnv: { WAYLAND_DISPLAY: "wayland-0" },
    });
  });
});

describe("cloudLendingVerdict, ownServerSession, and saidNo", () => {
  const env = { id: "cloud-1", origin: "https://cloud.example.com" };
  const binding = { accountId: "acct-1", origin: "https://cloud.example.com" };

  it("evaluates stop, pause, and allow verdicts for cloud bindings", () => {
    expect(cloudLendingVerdict(null, { status: "connected" }, env)).toEqual({ stop: "signed-out" });
    expect(cloudLendingVerdict(binding, { status: "signed-out" }, env)).toEqual({ stop: "signed-out" });
    expect(cloudLendingVerdict(binding, { status: "restoring" }, env)).toEqual({ pause: "restoring" });
    expect(cloudLendingVerdict(binding, { status: "connected", accountId: "acct-2", origin: env.origin }, env))
      .toEqual({ stop: "account-changed" });
    expect(cloudLendingVerdict(binding, { status: "connected", accountId: "acct-1", origin: env.origin }, { origin: "https://other.example.com" }))
      .toEqual({ stop: "machine-changed" });
    expect(cloudLendingVerdict(binding, { status: "connected", accountId: "acct-1", origin: "https://mismatch.example.com" }, env))
      .toEqual({ stop: "machine-changed" });
    expect(cloudLendingVerdict(binding, { status: "connected" }, env)).toEqual({ pause: "unverified" });
    expect(cloudLendingVerdict(binding, { status: "connecting", accountId: "acct-1", origin: env.origin }, env))
      .toEqual({ pause: "connecting" });
    expect(cloudLendingVerdict(binding, { status: "connected", accountId: "acct-1", origin: env.origin }, env))
      .toEqual({ allow: true });
    expect(cloudLendingVerdict(binding, { status: "unavailable", accountId: "acct-1", origin: env.origin }, env))
      .toEqual({ allow: true });
  });

  it("accepts only non-cloud, non-team, non-hosted admin session objects for ownServerSession", () => {
    expect(ownServerSession({ kind: "session", own: true, scopes: ["admin"] })).toBe(true);
    expect(ownServerSession({ kind: "token", own: true, scopes: ["admin"] })).toBe(false);
    expect(ownServerSession({ kind: "session", own: false, scopes: ["admin"] })).toBe(false);
    expect(ownServerSession({ kind: "session", own: true, scopes: ["member"] })).toBe(false);
    expect(ownServerSession({ kind: "session", own: true, scopes: ["admin"], cloudHome: true })).toBe(false);
    expect(ownServerSession({ kind: "session", own: true, scopes: ["admin"], team: true })).toBe(false);
    expect(ownServerSession({ kind: "session", own: true, scopes: ["admin"], hosted: true })).toBe(false);
  });

  it("recognizes explicit user opt-out in legacy and cloud records via saidNo", () => {
    expect(saidNo(null)).toBe(false);
    expect(saidNo({ enabled: false })).toBe(false);
    expect(saidNo({ cloud: { accountId: "a" }, enabled: false, stopped: { reason: "you" } })).toBe(true);
    expect(saidNo({ cloud: { accountId: "a" }, enabled: false })).toBe(true);
    expect(saidNo({ cloud: { accountId: "a" }, enabled: false, stopped: { reason: "machine-changed" } })).toBe(false);
    expect(saidNo({ cloud: { accountId: "a" }, enabled: true, internet: false })).toBe(true);
    expect(saidNo({ cloud: { accountId: "a" }, enabled: true })).toBe(false);
  });
});

describe("automaticGrant and lendsAsWanted", () => {
  it("puts home first, merges write permissions across duplicate paths, caps at 20 folders, and compares grants", () => {
    const home = { id: FOLDER_ID, path: "/home/user", name: "user", write: true, home: true };
    const keptHomeRo = { id: FOLDER_ID_2, path: "/home/user", name: "user-ro", write: false };
    const extraProjects = Array.from({ length: 22 }, (_, index) => ({
      id: `99999999-9999-4999-8999-${String(index).padStart(12, "0")}`,
      path: `/work/project-${index}`,
      name: `project-${index}`,
      write: index % 2 === 0,
    }));

    const wanted = automaticGrant({
      kept: [keptHomeRo, { id: extraProjects[0].id, path: "/work/project-0", name: "p0", write: true }],
      home,
      screen: true,
      projects: extraProjects,
      terminal: true,
    });

    expect(wanted.folders).toHaveLength(20);
    expect(wanted.folders[0]).toEqual({ id: FOLDER_ID_2, path: "/home/user", name: "user-ro", write: true, home: true });
    expect(wanted.folders[1]).toMatchObject({ path: "/work/project-0", write: true });
    expect(wanted).toMatchObject({ screen: true, internet: true, chrome: true, terminal: true });

    const matchingRecord = {
      enabled: true,
      cloud: { accountId: "a1", origin: "https://c.example.com" },
      folders: wanted.folders,
      internet: true,
      chrome: true,
      computer: true,
      terminal: true,
    };
    expect(lendsAsWanted(matchingRecord, wanted)).toBe(true);
    expect(lendsAsWanted({ ...matchingRecord, internet: false }, wanted)).toBe(false);
    expect(lendsAsWanted({ ...matchingRecord, terminal: false }, wanted)).toBe(false);
    expect(lendsAsWanted({ ...matchingRecord, folders: wanted.folders.slice(1) }, wanted)).toBe(false);
  });
});

describe("validSharedOperation", () => {
  it("accepts well-formed file, command, screen, and lent-MCP operations", () => {
    expect(validSharedOperation({
      computer_id: COMPUTER_ID,
      action: "write_file",
      folder_id: FOLDER_ID,
      path: "notes/todo.txt",
      content: "hello",
      encoding: "utf8",
      expected_sha256: SHA256_HEX,
    }, COMPUTER_ID)).toBe(true);

    expect(validSharedOperation({
      computer_id: COMPUTER_ID,
      action: "run_command",
      command: "echo ok",
      timeout_seconds: 30,
    }, COMPUTER_ID)).toBe(true);

    expect(validSharedOperation({
      computer_id: COMPUTER_ID,
      action: "computer_call",
      tool_name: "click",
      arguments: { x: 10, y: 20 },
    }, COMPUTER_ID)).toBe(true);

    expect(validSharedOperation({
      computer_id: COMPUTER_ID,
      action: "mcp_call",
      server: { name: "local", command: "node", args: ["server.js"], env: {} },
      tool_name: "mcp_local_ping",
      arguments: { ok: true },
      caller: { botId: "bot-1", threadId: "thread-1" },
    }, COMPUTER_ID)).toBe(true);
  });

  it("rejects unknown keys, mismatched computer_id, oversized fields, and invalid MCP jobs", () => {
    expect(validSharedOperation(null, COMPUTER_ID)).toBe(false);
    expect(validSharedOperation([], COMPUTER_ID)).toBe(false);
    expect(validSharedOperation({ computer_id: FOLDER_ID, action: "list_files" }, COMPUTER_ID)).toBe(false);
    expect(validSharedOperation({ computer_id: COMPUTER_ID, action: "drop_db" }, COMPUTER_ID)).toBe(false);
    expect(validSharedOperation({ computer_id: COMPUTER_ID, action: "list_files", extra: 1 }, COMPUTER_ID)).toBe(false);
    expect(validSharedOperation({ computer_id: COMPUTER_ID, action: "read_file", folder_id: "not-a-uuid" }, COMPUTER_ID)).toBe(false);
    expect(validSharedOperation({ computer_id: COMPUTER_ID, action: "read_file", encoding: "latin1" }, COMPUTER_ID)).toBe(false);
    expect(validSharedOperation({ computer_id: COMPUTER_ID, action: "write_file", expected_sha256: "xyz" }, COMPUTER_ID)).toBe(false);
    expect(validSharedOperation({ computer_id: COMPUTER_ID, action: "run_command", timeout_seconds: 901 }, COMPUTER_ID)).toBe(false);
    expect(validSharedOperation({ computer_id: COMPUTER_ID, action: "computer_call", arguments: ["bad"] }, COMPUTER_ID)).toBe(false);
    expect(validSharedOperation({
      computer_id: COMPUTER_ID,
      action: "mcp_tools",
      server: { name: "local", command: "node", args: [] },
      caller: { bot: "Maus" },
    }, COMPUTER_ID)).toBe(false);
    expect(validSharedOperation({
      computer_id: COMPUTER_ID,
      action: "mcp_call",
      server: { name: "local", command: "node", args: [] },
      tool_name: "unprefixed_tool",
    }, COMPUTER_ID)).toBe(false);
  });
});

describe("folder boundary validation (isHomeFolder, validateSharedFolders, existingFolders)", () => {
  it("enforces folder count, picker shape, file vs directory, and home/ancestor boundaries inside an isolated home", async () => {
    const root = makeTempDir("omb-folders-");
    const fakeHome = path.join(root, "Users", "tester");
    const projectDir = path.join(fakeHome, "projects", "a".repeat(140));
    const regularFile = path.join(fakeHome, "file.txt");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(regularFile, "data");

    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);

    expect(await isHomeFolder(fakeHome)).toBe(true);
    expect(await isHomeFolder(projectDir)).toBe(false);
    expect(await isHomeFolder(path.join(root, "missing"))).toBe(false);

    const tooMany = Array.from({ length: 21 }, (_, idx) => ({
      id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(idx).padStart(12, "0")}`,
      path: projectDir,
      write: false,
    }));
    await expect(validateSharedFolders(tooMany)).rejects.toMatchObject({ code: "TOO_MANY" });
    await expect(validateSharedFolders([{ id: "bad", path: projectDir, write: false }])).rejects.toMatchObject({ code: "NOT_PICKED" });
    await expect(validateSharedFolders([{ id: FOLDER_ID, path: "relative/dir", write: false }])).rejects.toMatchObject({ code: "NOT_PICKED" });
    await expect(validateSharedFolders([{ id: FOLDER_ID, path: regularFile, write: false }])).rejects.toMatchObject({ code: "NOT_FOLDER" });

    // Refuses fake home without `home: true` and refuses ancestors of fake home.
    await expect(validateSharedFolders([{ id: FOLDER_ID, path: fakeHome, write: true }])).rejects.toMatchObject({ code: "HOME_OR_ROOT" });
    await expect(validateSharedFolders([{ id: FOLDER_ID, path: path.dirname(fakeHome), write: false, home: true }])).rejects.toMatchObject({ code: "HOME_OR_ROOT" });

    // Allows `home: true` (downgraded to read-only unless `homeEdits: true`) and deduplicates by id/path + truncates name.
    const homeOnly = await validateSharedFolders([
      { id: FOLDER_ID, path: fakeHome, write: true, home: true },
      { id: FOLDER_ID, path: projectDir, write: true },
      { id: FOLDER_ID_2, path: projectDir, write: true },
    ]);
    expect(homeOnly).toEqual([
      { id: FOLDER_ID, path: fakeHome, name: "tester", write: false, home: true },
      { id: FOLDER_ID_2, path: projectDir, name: "a".repeat(120), write: true },
    ]);

    const editableHome = await validateSharedFolders(
      [{ id: FOLDER_ID, path: fakeHome, write: true, home: true }],
      { homeEdits: true },
    );
    expect(editableHome).toEqual([{ id: FOLDER_ID, path: fakeHome, name: "tester", write: true, home: true }]);

    // existingFolders skips missing entries and preserves non-gone validation errors.
    const missingDir = path.join(fakeHome, "removed");
    const kept = await existingFolders(
      [
        { id: FOLDER_ID, path: missingDir, write: false },
        { id: FOLDER_ID_2, path: projectDir, write: true },
      ],
      validateSharedFolders,
    );
    expect(kept).toHaveLength(1);
    expect(kept[0].id).toBe(FOLDER_ID_2);

    await expect(
      existingFolders([{ id: FOLDER_ID, path: regularFile, write: false }], validateSharedFolders),
    ).rejects.toMatchObject({ code: "NOT_FOLDER" });
  });
});

describe("createComputerSharing controller", () => {
  it("loads corrupt store safely and migrates pre-automatic terminalAccount only when unambiguously enabled", () => {
    const dir = makeTempDir();
    const corruptFile = path.join(dir, "sharing.json");
    fs.writeFileSync(corruptFile, "{not valid json");
    const c1 = trackController(createComputerSharing({
      file: corruptFile,
      fetch: vi.fn(),
      environments: () => [],
      cuaConnection: async () => null,
      WebSocket: stubSocketClass(),
    }));
    expect(c1.paused()).toBe(false);
    expect(c1.state("any")).toEqual({ enabled: false, folders: [], terminal: false, computer: false });

    // Single account where every non-saidNo grant enabled terminal => migrates terminalAccount, paused if any saidNo.
    const legacySingle = path.join(dir, "legacy-single.json");
    fs.writeFileSync(legacySingle, JSON.stringify({
      version: 1,
      records: {
        c1: { enabled: true, terminal: true, cloud: { accountId: "acct-1", origin: "https://c1.example.com" } },
        c2: { enabled: false, stopped: { reason: "you" }, cloud: { accountId: "acct-1", origin: "https://c2.example.com" } },
      },
    }));
    const env = { id: "c1", name: "Cloud", origin: "https://c1.example.com" };
    let latestSummary = null;
    const c2 = trackController(createComputerSharing({
      file: legacySingle,
      fetch: vi.fn(),
      environments: () => [env],
      ownClouds: () => [env],
      cloud: () => ({ status: "connected", accountId: "acct-1", origin: env.origin }),
      onChange: (summary) => { latestSummary = summary; },
      cuaConnection: async () => null,
      WebSocket: stubSocketClass(),
    }));
    expect(c2.paused()).toBe(true);
    c2.start();
    expect(latestSummary?.terminal).toBe(true);

    // Two different accounts with terminal=true => refuses implicit migration.
    const legacyAmbiguous = path.join(dir, "legacy-ambiguous.json");
    fs.writeFileSync(legacyAmbiguous, JSON.stringify({
      version: 1,
      records: {
        c1: { enabled: true, terminal: true, cloud: { accountId: "acct-1", origin: "https://c1.example.com" } },
        c2: { enabled: true, terminal: true, cloud: { accountId: "acct-2", origin: "https://c2.example.com" } },
      },
    }));
    let ambiguousSummary = null;
    const c3 = trackController(createComputerSharing({
      file: legacyAmbiguous,
      fetch: vi.fn(),
      environments: () => [env],
      ownClouds: () => [env],
      cloud: () => ({ status: "connected", accountId: "acct-1", origin: env.origin }),
      onChange: (summary) => { ambiguousSummary = summary; },
      cuaConnection: async () => null,
      WebSocket: stubSocketClass(),
    }));
    c3.start();
    expect(ambiguousSummary?.terminal).toBe(false);
  });

  it("handles manual observe/save/read_file/protected-path refusal/revoke/forget and maintainer gate", async () => {
    const dir = makeTempDir();
    const stateDir = path.join(dir, "app-state");
    const homeDir = path.join(dir, "home");
    const shareDir = path.join(dir, "shared");
    const secretDir = path.join(dir, "extra-protected");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(shareDir, { recursive: true });
    fs.mkdirSync(secretDir, { recursive: true });
    fs.writeFileSync(path.join(shareDir, "hello.txt"), "hello world");
    fs.writeFileSync(path.join(secretDir, "token.txt"), "secret");

    vi.spyOn(os, "homedir").mockReturnValue(homeDir);

    const file = path.join(stateDir, "computer-sharing.json");
    const env = { id: "srv-1", name: "Office", origin: "https://office.example.com" };
    let localEnabled = true;
    const pollGate = deferred();
    const postedResults = [];
    const disconnects = [];
    let pollCalls = 0;

    const fetchMock = vi.fn(async (url, init) => {
      if (url === `${env.origin}/api/auth/session`) {
        return jsonResponse({ kind: "session", id: SESSION_ID });
      }
      if (url === `${env.origin}/.well-known/openmausbot/environment`) {
        return jsonResponse({
          environmentId: ENV_UUID,
          capabilities: { sharedComputers: true, fileEdits: true, commandTimeouts: true },
        });
      }
      if (url === `${env.origin}/api/shared-computers/connect`) {
        return jsonResponse({ ok: true });
      }
      if (url.endsWith("/poll")) {
        pollCalls++;
        if (pollCalls === 1) {
          const parsedBody = JSON.parse(fs.readFileSync(file, "utf8"));
          const computerId = parsedBody.records[env.id].id;
          return jsonResponse({
            job: {
              id: JOB_ID,
              operation: { computer_id: computerId, action: "read_file", folder_id: FOLDER_ID, path: "hello.txt" },
            },
          });
        }
        if (pollCalls === 2) {
          await pollGate.promise;
          return jsonResponse({ job: null });
        }
        return abortablePending(init?.signal);
      }
      if (url.endsWith("/lease")) {
        return jsonResponse({ active: true });
      }
      if (url.endsWith("/result")) {
        postedResults.push(JSON.parse(init.body));
        return jsonResponse({ ok: true });
      }
      if (url.endsWith("/disconnect")) {
        disconnects.push(url);
        return jsonResponse({ ok: true });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const controller = trackController(createComputerSharing({
      file,
      home: homeDir,
      protectedPaths: [secretDir],
      fetch: fetchMock,
      environments: () => [env],
      enabled: async () => localEnabled,
      cuaConnection: async () => null,
      WebSocket: stubSocketClass(),
    }));

    const observed = await controller.observe(env);
    expect(observed).toEqual({ sessionId: SESSION_ID, environmentId: ENV_UUID });

    await expect(controller.save(env, { folders: [], terminal: false, computer: false }, observed))
      .rejects.toThrow("Choose at least one folder or capability to share");
    await expect(controller.save(env, { folders: [], terminal: true }, { sessionId: SESSION_ID_2, environmentId: ENV_UUID }))
      .rejects.toThrow("Server sign-in changed");
    await expect(controller.save({ id: "pub", name: "Public", origin: "http://example.com" }, { folders: [], terminal: true }, observed))
      .rejects.toThrow("HTTPS address");

    const saved = await controller.save(
      env,
      { folders: [{ id: FOLDER_ID, path: shareDir, write: false }], terminal: false, computer: false },
      observed,
    );
    expect(saved.enabled).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }

    await vi.waitFor(() => {
      expect(postedResults).toHaveLength(1);
    });
    expect(postedResults[0].jobId).toBe(JOB_ID);
    const parsedRead = JSON.parse(postedResults[0].result.content[0].text);
    expect(parsedRead.content).toBe("hello world");
    expect(parsedRead.sha256).toBe(crypto.createHash("sha256").update("hello world").digest("hex"));
    expect(controller.activity(env.id, 10)).toEqual([
      expect.objectContaining({ action: "read_file", ok: true, origin: env.origin }),
    ]);

    // Turning off the local maintainer flag stops the worker cleanly on the next gate check.
    localEnabled = false;
    pollGate.resolve();
    await vi.waitFor(() => {
      expect(disconnects.length).toBeGreaterThanOrEqual(1);
    });
    await expect(controller.identity(env)).rejects.toThrow("Computer sharing is turned off");

    const revoked = controller.revoke(env);
    expect(revoked.enabled).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).records[env.id].stopped.reason).toBe("you");

    controller.forget(env);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).records[env.id]).toBeUndefined();
  });

  it("handles ownServer / ownOffer / lendOwn / declineOwn and ends on not-own", async () => {
    const dir = makeTempDir();
    const homeDir = path.join(dir, "home");
    const shareDir = path.join(dir, "shared");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(shareDir, { recursive: true });
    vi.spyOn(os, "homedir").mockReturnValue(homeDir);

    const file = path.join(dir, "sharing.json");
    const env = { id: "own-1", name: "Home Server", origin: "https://own.example.com" };
    let isOwn = true;

    const fetchMock = vi.fn(async (url, init) => {
      if (url.endsWith("/api/auth/session")) {
        return jsonResponse(isOwn
          ? { kind: "session", id: SESSION_ID, own: true, scopes: ["admin"], lending: { sharedComputers: true } }
          : { kind: "session", id: SESSION_ID, own: false, scopes: ["admin"], hosted: true });
      }
      if (url.endsWith("/.well-known/openmausbot/environment")) {
        return jsonResponse({ environmentId: ENV_UUID, capabilities: { sharedComputers: false } });
      }
      if (url.endsWith("/connect")) return jsonResponse({ ok: true });
      if (url.endsWith("/poll")) return abortablePending(init?.signal);
      if (url.endsWith("/disconnect")) return jsonResponse({ ok: true });
      throw new Error(`Unexpected URL: ${url}`);
    });

    const controller = trackController(createComputerSharing({
      file,
      home: homeDir,
      fetch: fetchMock,
      environments: () => [env],
      cuaConnection: async () => null,
      WebSocket: stubSocketClass(),
    }));

    expect(await controller.ownServer(env)).toEqual({ sessionId: SESSION_ID, environmentId: ENV_UUID });
    expect(await controller.ownOffer(env)).toEqual({ sessionId: SESSION_ID, environmentId: ENV_UUID });

    await expect(controller.lendOwn(env, { folders: [] })).rejects.toThrow("Choose at least one folder");

    const state = await controller.lendOwn(env, {
      folders: [{ id: FOLDER_ID, path: shareDir, write: false }],
    });
    expect(state).toMatchObject({ enabled: true, own: true });
    expect(await controller.ownOffer(env)).toBeNull();

    // Now the server stops identifying as an own server -> future offer returns false.
    isOwn = false;
    expect(await controller.ownOffer(env)).toBe(false);

    controller.declineOwn(env, { sessionId: SESSION_ID, environmentId: ENV_UUID });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).records[env.id]).toMatchObject({ enabled: false, own: true });

    controller.close();
    await expect(controller.lendOwn(env, { folders: [{ id: FOLDER_ID, path: shareDir, write: false }] }))
      .rejects.toThrow("unavailable while the app is closing");
  });

  it("runs automatic Cloud lending, saveCloud, lentToCloud, pause/resume retries, lendTerminal, lendProjects, leaveAccount, and cloudChanged", async () => {
    const dir = makeTempDir();
    const homeDir = path.join(dir, "home");
    const projectDir = path.join(dir, "project");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    vi.spyOn(os, "homedir").mockReturnValue(homeDir);

    const file = path.join(dir, "state", "computer-sharing.json");
    const env = { id: "cloud-main", name: "My Cloud", origin: "https://mycloud.example.com" };
    let cloudSession = { status: "connected", accountId: "acct-1", origin: env.origin };
    let latestSummary = null;
    const connectBodies = [];
    const disconnects = [];
    const power = createCloudPowerGate();
    let cloudPollCount = 0;

    const fetchMock = vi.fn(async (url, init) => {
      if (url.endsWith("/api/auth/session")) {
        return jsonResponse({ kind: "session", id: SESSION_ID, cloudHome: true, scopes: ["admin"] });
      }
      if (url.endsWith("/.well-known/openmausbot/environment")) {
        return jsonResponse({
          environmentId: ENV_UUID,
          capabilities: {
            sharedComputers: true,
            lendingDetails: true,
            deviceLink: true,
            myChromeLink: true,
            commandTimeouts: true,
            longCommands: true,
            fileEdits: true,
            lentMcp: true,
            mcpCaller: true,
          },
        });
      }
      if (url.endsWith("/api/shared-computers/connect")) {
        connectBodies.push(JSON.parse(init.body));
        return jsonResponse({ ok: true });
      }
      if (url.endsWith("/poll")) {
        cloudPollCount++;
        if (cloudPollCount === 1) {
          return jsonResponse({
            job: {
              id: JOB_ID,
              by: { name: "Maus", color: "blue" },
              operation: {
                computer_id: connectBodies.at(-1).id,
                action: "list_files",
                folder_id: connectBodies.at(-1).folders[0].id,
                path: "",
              },
            },
          });
        }
        return abortablePending(init?.signal);
      }
      if (url.endsWith("/lease")) {
        return jsonResponse({ active: true });
      }
      if (url.endsWith("/result")) {
        return jsonResponse({ ok: true });
      }
      if (url.endsWith("/disconnect")) {
        disconnects.push(JSON.parse(init.body));
        return jsonResponse({ ok: true });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const controller = trackController(createComputerSharing({
      file,
      home: homeDir,
      fetch: fetchMock,
      environments: () => [env],
      localEnvironments: () => [ENV_UUID_2],
      ownClouds: () => [env],
      myCloud: () => env,
      cloud: () => cloudSession,
      onChange: (summary) => { latestSummary = summary; },
      screen: () => ({ ready: true, lent: true }),
      power,
      cuaConnection: async () => null,
      WebSocket: stubSocketClass(),
    }));

    expect(controller.lentToCloud(env)).toEqual({ off: true });
    controller.start();

    await vi.waitFor(() => {
      expect(connectBodies.length).toBeGreaterThanOrEqual(1);
      expect(controller.cloudState(env).connected).toBe(true);
    });
    expect(connectBodies[0]).toMatchObject({
      internet: true,
      chrome: true,
      commandTimeouts: true,
      longCommands: true,
      fileEdits: true,
      mcpServers: true,
      environments: [ENV_UUID_2],
      mcpCaller: true,
    });
    expect(controller.lendingToCloud()).toBe(true);
    expect(controller.cloudState(env)).toMatchObject({
      enabled: true,
      screen: true,
      internet: true,
      chrome: true,
      connected: true,
    });
    expect(controller.lentToCloud(env)).toMatchObject({
      lendingId: connectBodies[0].id,
      folders: expect.arrayContaining([expect.objectContaining({ path: homeDir, write: true })]),
    });

    // Block store by creating a directory at `${file}.tmp`, exercising pauseError and recovery on retry.
    const tmpBlocker = `${file}.tmp`;
    fs.mkdirSync(tmpBlocker, { recursive: true });
    controller.pause();
    expect(controller.paused()).toBe(true);
    expect(latestSummary?.pauseError).toBeTruthy();
    expect(controller.lentToCloud(env)).toMatchObject({ paused: true });

    fs.rmSync(tmpBlocker, { recursive: true, force: true });
    controller.pause();
    expect(latestSummary?.pauseError).toBeUndefined();

    // lendProjects rejects while paused, then works once resumed.
    await expect(controller.lendProjects([projectDir])).rejects.toThrow();
    await controller.resume();
    expect(controller.paused()).toBe(false);
    await controller.lendProjects([projectDir]);
    expect(controller.lentToCloud(env).folders.some((f) => f.path === projectDir)).toBe(true);

    // saveCloud explicit grant check: refuses signed out, allows with connect-first fallback.
    await expect(controller.saveCloud(env, { folders: [] })).rejects.toThrow();
    const explicit = await controller.saveCloud(env, { folders: [], internet: true, chrome: false, screen: false });
    expect(explicit.internet).toBe(true);

    // lendTerminal error when signed out + rollback if persistence fails + enable/disable.
    await controller.lendTerminal(true);
    expect(latestSummary?.terminal).toBe(true);
    fs.mkdirSync(tmpBlocker, { recursive: true });
    expect(() => controller.lendTerminal(false)).toThrow();
    expect(latestSummary?.terminal).toBe(true);
    fs.rmSync(tmpBlocker, { recursive: true, force: true });
    await controller.lendTerminal(false);
    expect(latestSummary?.terminal).toBe(false);

    // cloudChanged pauses when restoring and stops when signed out, leaveAccount stops silently.
    cloudSession = { status: "restoring", accountId: "acct-1", origin: env.origin };
    controller.cloudChanged();
    expect(controller.cloudState(env)).toMatchObject({ connected: false, problem: "paused" });

    cloudSession = { status: "connected", accountId: "acct-1", origin: env.origin };
    controller.cloudChanged();
    await vi.waitFor(() => {
      expect(controller.cloudState(env).connected).toBe(true);
    });

    controller.leaveAccount("acct-1");
    expect(controller.lendingToCloud()).toBe(false);

    await controller.goodbyesDone();
    expect(disconnects.length).toBeGreaterThanOrEqual(1);
  });

  it("handles poll errors (asleep 503, 401 reconnect, malformed JSON, invalid job, busy job, screen lock, inactive lease)", async () => {
    const dir = makeTempDir();
    const homeDir = path.join(dir, "home");
    const shareDir = path.join(dir, "shared");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(shareDir, { recursive: true });
    vi.spyOn(os, "homedir").mockReturnValue(homeDir);

    const file = path.join(dir, "computer-sharing.json");
    const env = { id: "srv-err", name: "ErrCloud", origin: "https://err.example.com" };
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      records: {
        [env.id]: {
          id: COMPUTER_ID,
          secret: SECRET_HEX,
          sessionId: SESSION_ID,
          environmentId: ENV_UUID,
          enabled: true,
          folders: [{ id: FOLDER_ID, path: shareDir, name: "shared", write: false }],
          terminal: false,
          computer: true,
          internet: false,
          chrome: false,
          cloud: { accountId: "acct-err", origin: env.origin },
        },
      },
      automatic: { paused: false },
    }));

    const power = createCloudPowerGate();
    const reconnect = vi.fn(async () => true);
    const postedResults = [];
    let pollPhase = 0;
    let firstJobLeaseGate = deferred();
    let secondJobResult = deferred();

    const fetchMock = vi.fn(async (url, init) => {
      if (url.endsWith("/api/auth/session")) {
        return jsonResponse({ kind: "session", id: SESSION_ID, cloudHome: true, scopes: ["admin"] });
      }
      if (url.endsWith("/.well-known/openmausbot/environment")) {
        return jsonResponse({ environmentId: ENV_UUID, capabilities: { sharedComputers: true } });
      }
      if (url.endsWith("/api/shared-computers/connect")) {
        return jsonResponse({ ok: true });
      }
      if (url.endsWith("/poll")) {
        pollPhase++;
        if (pollPhase === 1) {
          // Bad JSON from server triggers waiting/error branch.
          return new Response("not-json", { status: 200 });
        }
        if (pollPhase === 2) {
          // 401 triggers connect-first + reconnect().
          return jsonResponse({ error: "unauthorized" }, { status: 401 });
        }
        if (pollPhase === 3) {
          // 503 asleep header holds power gate until power.woke().
          return new Response("", { status: 503, headers: { [CLOUD_POWER_HEADER]: "asleep" } });
        }
        if (pollPhase === 4) {
          // Malformed job operation -> records invalid activity + returns error result.
          return jsonResponse({ job: { id: JOB_ID, operation: { computer_id: "wrong", action: "list_files" } } });
        }
        if (pollPhase === 5) {
          // computer_call while screenLocked() -> fails cleanly with SCREEN_LOCKED.
          return jsonResponse({
            job: {
              id: JOB_ID,
              by: { name: "Atlas", color: "green" },
              operation: { computer_id: COMPUTER_ID, action: "computer_call", tool_name: "click", arguments: { x: 1, y: 2 } },
            },
          });
        }
        if (pollPhase === 6) {
          await firstJobLeaseGate.promise;
          return abortablePending(init?.signal);
        }
        return abortablePending(init?.signal);
      }
      if (url.endsWith("/lease")) {
        // Inactive lease aborts the job before touching screen or cuaConnection.
        return jsonResponse({ active: false });
      }
      if (url.endsWith("/result")) {
        postedResults.push(JSON.parse(init.body));
        if (postedResults.length >= 2) secondJobResult.resolve();
        return jsonResponse({ ok: true });
      }
      if (url.endsWith("/disconnect")) {
        return jsonResponse({ ok: true });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const controller = trackController(createComputerSharing({
      file,
      home: homeDir,
      fetch: fetchMock,
      environments: () => [env],
      ownClouds: () => [],
      cloud: () => ({ status: "connected", accountId: "acct-err", origin: env.origin }),
      screenLocked: () => true,
      cuaConnection: async () => null,
      reconnect,
      power,
      WebSocket: stubSocketClass(),
    }));

    controller.start();

    await vi.waitFor(() => {
      expect(reconnect).toHaveBeenCalledWith(env.origin);
    }, { timeout: 10_000 });

    await vi.waitFor(() => {
      expect(controller.cloudState(env).problem).toBe("asleep");
    }, { timeout: 10_000 });

    power.woke();

    await secondJobResult.promise;
    firstJobLeaseGate.resolve();

    expect(postedResults).toHaveLength(2);
    expect(postedResults[0].result.isError).toBe(true);
    expect(postedResults[0].result.content[0].text).toContain("Invalid computer request");
    expect(postedResults[1].result.isError).toBe(true);

    const entries = controller.activity(env.id, 10);
    expect(entries.some((entry) => entry.action === "invalid" && entry.ok === false)).toBe(true);
    expect(entries.some((entry) => entry.action === "computer_call" && entry.ok === false)).toBe(true);
  }, 15_000);
});
