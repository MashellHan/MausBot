import { afterEach, describe, expect, it } from "vitest";

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BASE, mintTestCapability, managedVpsNameForFixture, api, asPairedPerson, readJsonFileWhenReady, home, fakeClaudeDump, fakeDockerFixture, fakeVpsFixture, fakeDockerLog, fakeSshLog, fakeSshUnavailable, useIndexServer, drainSharedServer } from "./testing/index-fixture.ts";
useIndexServer();
// Part 12 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("does not remove a browser profile from a bot whose turn is active", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      expect((await api("PATCH", "/api/config", {
        browserProfiles: [{ id: "active", name: "Active" }],
      })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        browserProfile: "active",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "keep working" })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBe(true);

      const blocked = await api("PATCH", "/api/config", { browserProfiles: [] });
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toMatch(/stop .* turn/i);
      const switched = await api("PATCH", `/api/bots/${bot.id}`, { browserProfile: null });
      expect(switched.status).toBe(409);
      expect(switched.body.error).toMatch(/stop this bot's turn before changing its browser profile/i);
      const state = (await api("GET", "/api/bots")).body;
      expect(state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.browserProfile).toBe("active");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBeFalsy();
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
      await api("PATCH", "/api/config", { browserProfiles: [] }).catch(() => undefined);
    }
  });

  it("rechecks profile use after awaited provider validation before deleting it", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      expect((await api("PATCH", "/api/config", {
        browserProfiles: [{ id: "late-claim", name: "Late claim" }],
      })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        browserProfile: "late-claim",
        computer: "off",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);

      // The Boat stub holds this credential check for 150 ms: the profile becomes active while validation runs.
      const removing = api("PATCH", "/api/config", {
        box: { token: "box_slow" },
        browserProfiles: [],
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "start during validation" })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBe(true);

      const blocked = await removing;
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toMatch(/stop .* turn/i);
      const state = (await api("GET", "/api/bots")).body;
      expect(state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.browserProfile).toBe("late-claim");
      expect((await api("GET", "/api/config")).body.browserProfiles).toContainEqual({
        id: "late-claim",
        name: "Late claim",
      });
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBeFalsy();
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
      await api("PATCH", "/api/config", { browserProfiles: [] }).catch(() => undefined);
    }
  });

  it("gives a hold back by its lease after the conversation it was taken through is deleted", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const lease = "viewer-lease-0123456789";
    try {
      const task = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Short-lived" })).body.task;
      const control = `/api/bots/${bot.id}/computer/control?threadId=${task.threadId}`;
      expect((await api("POST", control, { action: "take", controlLeaseId: lease })).body).toMatchObject({ held: true, owned: true });
      expect((await api("DELETE", `/api/bots/${bot.id}/tasks/${task.threadId}`)).status).toBe(200);
      expect((await api("GET", control)).status).toBe(404);
      expect((await api("POST", control, { action: "take" })).status).toBe(404);
      expect((await api("POST", control, { action: "release" })).status).toBe(404);
      const released = await api("POST", control, { action: "release", controlLeaseId: lease });
      expect(released.status).toBe(200);
      expect(released.body).toMatchObject({ held: false, released: true });
    } finally {
      await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "release" }).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("hands out a Local VM's viewer only to the lease holding the computer, once the VM is ready", async () => {
    const previous = (await api("GET", "/api/config")).body.localVm;
    const bot = (await api("POST", "/api/bots")).body.bot;
    const lease = "phone-lease-0123456789";
    const join = (controlLeaseId = lease) =>
      api("POST", `/api/bots/${bot.id}/local-computer/join?controlLeaseId=${controlLeaseId}`, {});
    try {
      expect((await api("PATCH", "/api/config", { localVm: { ...previous, mode: "per-bot" } })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/local-computer/join`, {})).status).toBe(400);
      const unheld = await join();
      expect(unheld.status).toBe(409);
      expect(unheld.body.error).toMatch(/take control/i);

      expect((await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "take" })).status).toBe(200);
      expect((await join()).status).toBe(409);
      expect((await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "check", controlLeaseId: lease })).body)
        .toMatchObject({ held: true, owned: false });
      expect((await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "release" })).status).toBe(200);

      expect((await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "take", controlLeaseId: lease })).body)
        .toMatchObject({ held: true, owned: true });
      expect((await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "check", controlLeaseId: lease })).body)
        .toMatchObject({ held: true, owned: true });
      // This suite's container runtime is unavailable, so the VM is never ready.
      const notReady = await join();
      expect(notReady.status).toBe(409);
      expect(notReady.body.joinUrl).toBeUndefined();

      await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "release", controlLeaseId: lease });
      expect((await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "check", controlLeaseId: lease })).body)
        .toMatchObject({ held: false, owned: false });
      expect((await api("POST", "/api/bots/no-such-bot/local-computer/join", {})).status).toBe(404);
    } finally {
      await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "release" }).catch(() => undefined);
      await api("PATCH", "/api/config", { localVm: previous }).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("lets a phone paired directly with Full access ask for the Local VM desktop under its lease, and nobody else", async () => {
    const previous = (await api("GET", "/api/config")).body.localVm;
    const bot = (await api("POST", "/api/bots")).body.bot;
    const lease = "phone-lease-0123456789";
    const owner = await asPairedPerson("Owner's phone");
    const chatOnlyWindow = await api("POST", "/api/auth/pairing", { scopes: ["client"] });
    const chatOnlyPaired = await fetch(`${BASE}/api/auth/pair`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: chatOnlyWindow.body.code }),
    });
    const chatOnlyToken = ((await chatOnlyPaired.json()) as any).token as string;
    const asChatOnly = async (method: string, path: string, payload?: unknown) => {
      const res = await fetch(`${BASE}${path}`, {
        method, headers: { authorization: `Bearer ${chatOnlyToken}`, ...(payload ? { "content-type": "application/json" } : {}) },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      return { status: res.status, body: await res.json() as any };
    };
    const join = `/api/bots/${bot.id}/local-computer/join?controlLeaseId=${lease}`;
    const target = `local/bot-${createHash("sha256").update(bot.id).digest("hex")}`;
    const proxy = `/api/desktop-viewer/${target}?botId=${bot.id}&controlLeaseId=${lease}`;
    try {
      expect((await api("PATCH", "/api/config", { localVm: { ...previous, mode: "per-bot" } })).status).toBe(200);
      expect((await asChatOnly("POST", `/api/bots/${bot.id}/computer/control`, { action: "take", controlLeaseId: lease })).status).toBe(403);
      expect((await asChatOnly("POST", join, {})).status).toBe(403);
      expect((await asChatOnly("GET", proxy)).status).toBe(403);
      expect((await asChatOnly("POST", `/api/bots/${bot.id}/computer/viewer-close`, {})).status).toBe(403);

      const unheld = await owner.call("POST", join, {});
      expect(unheld.status).toBe(409);
      expect(unheld.body.error).toMatch(/take control/i);
      const unheldProxy = await owner.call("GET", proxy);
      expect(unheldProxy.status).toBe(409);
      expect(unheldProxy.body.error).toMatch(/take control/i);

      expect((await owner.call("POST", `/api/bots/${bot.id}/computer/control`, { action: "take", controlLeaseId: lease })).body)
        .toMatchObject({ held: true, owned: true });
      const notReady = await owner.call("POST", join, {});
      expect(notReady.status).toBe(409);
      expect(notReady.body.error).not.toMatch(/take control/i);
      expect(notReady.body.joinUrl).toBeUndefined();
      expect(notReady.body.socketPath).toBeUndefined();
      const boundProxy = await owner.call("GET", proxy);
      expect(boundProxy.status).toBe(409);
      expect(boundProxy.body.error).not.toMatch(/take control/i);
      expect((await owner.call("GET", `/api/desktop-viewer/${target}?botId=${bot.id}&controlLeaseId=phone-lease-9876543210`)).status).toBe(409);

      expect((await owner.call("POST", `/api/bots/${bot.id}/computer/viewer-close`, {})).body).toEqual({ closed: false });
      await owner.call("POST", `/api/bots/${bot.id}/computer/control`, { action: "release", controlLeaseId: lease });
      expect((await owner.call("GET", proxy)).status).toBe(409);
    } finally {
      await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "release" }).catch(() => undefined);
      await api("PATCH", "/api/config", { localVm: previous }).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it.each([
    { testedMode: "shared", refusal: expect.not.stringMatching(/take control|pool mode|per-bot Local VM/i) },
    { testedMode: "pool", refusal: "Phone control is not available in pool mode. Select shared or per-bot mode in Settings → Desktops & browser." },
  ])("answers Local VM phone joins in $testedMode mode for direct and companion callers past the mode check only when it is not pool", async ({ testedMode, refusal }) => {
    const { mode, maxInstances } = (await api("GET", "/api/config")).body.localVm;
    const previous = { mode, maxInstances };
    const bot = (await api("POST", "/api/bots")).body.bot;
    const owner = await asPairedPerson("Pool viewer phone");
    const lease = "phone-pool-lease-0123456789";
    try {
      expect((await api("PATCH", "/api/config", { localVm: { ...previous, mode: testedMode } })).status).toBe(200);
      expect((await owner.call("POST", `/api/bots/${bot.id}/computer/control`, { action: "take", controlLeaseId: lease })).body.owned).toBe(true);
      const join = `/api/bots/${bot.id}/local-computer/join?controlLeaseId=${lease}`;
      // This suite's container runtime is unavailable, so a join past the mode and lease checks stops at readiness.
      for (const response of [await owner.call("POST", join, {}), await api("POST", join, {})]) {
        expect(response.status).toBe(409);
        expect(response.body.error).toEqual(refusal);
        expect(response.body.joinUrl).toBeUndefined();
        expect(response.body.socketPath).toBeUndefined();
        expect(response.body.password).toBeUndefined();
      }
    } finally {
      await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "release", controlLeaseId: lease });
      await api("PATCH", "/api/config", { localVm: previous });
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps shared Local VM mode by default and resolves isolated targets per bot when enabled", async () => {
    const first = (await api("POST", "/api/bots")).body.bot;
    const second = (await api("POST", "/api/bots")).body.bot;
    const before = await api("GET", "/api/config");
    expect(before.body.localVm).toEqual({ mode: "shared", maxInstances: 2, idleTimeoutMinutes: 480, preserveInstalledApps: false });

    const shared = await api("GET", `/api/bots/${first.id}/local-computer`);
    expect(shared.status).toBe(200);
    expect(shared.body).toMatchObject({ mode: "shared", target_key: "shared" });

    const saved = await api("PATCH", "/api/config", {
      localVm: { mode: "per-bot", maxInstances: 5 },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.localVm).toEqual({ mode: "per-bot", maxInstances: 5, idleTimeoutMinutes: 480, preserveInstalledApps: false });

    const [firstStatus, secondStatus] = await Promise.all([
      api("GET", `/api/bots/${first.id}/local-computer`),
      api("GET", `/api/bots/${second.id}/local-computer`),
    ]);
    expect(firstStatus.body).toMatchObject({ mode: "per-bot", max_instances: 5 });
    expect(secondStatus.body).toMatchObject({ mode: "per-bot", max_instances: 5 });
    expect(firstStatus.body.target_key).not.toBe(secondStatus.body.target_key);
    expect(firstStatus.body.container_name).not.toBe(secondStatus.body.container_name);
    expect(firstStatus.body.workspace_path).not.toBe(secondStatus.body.workspace_path);

    const inventory = await fetch(`${BASE}/api/local-computer/instances`);
    expect(inventory.status).toBe(200);
    expect(inventory.headers.get("cache-control")).toBe("private, no-store");
    const inventoryBody = await inventory.json() as any;
    expect(inventoryBody).toMatchObject({
      maxInstances: 5,
      instances: expect.any(Array),
      available: expect.any(Boolean),
    });
    for (const instance of inventoryBody.instances) {
      expect(Object.keys(instance).sort()).toEqual([
        "botId",
        "container",
        "destination",
        "inUse",
        "managed",
        "name",
        "problem",
        "ready",
      ]);
    }
    expect(JSON.stringify(inventoryBody)).not.toMatch(/viewer_url|workspace_path|container_name|target_key/);

    const invalid = await api("PATCH", "/api/config", { localVm: { maxInstances: 9 } });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toContain("localVm.maxInstances");

    const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
    expect(disk.localVm).toEqual({ mode: "per-bot", maxInstances: 5, idleTimeoutMinutes: 480, preserveInstalledApps: false });
    await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
  });

  it("validates, persists and applies the Local VM idle timeout in shared and per-bot modes", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const shared = await api("GET", `/api/bots/${bot.id}/local-computer`);
      expect(shared.status).toBe(200);
      expect(shared.body).toMatchObject({ mode: "shared", idle_timeout_ms: 480 * 60_000 });

      for (const idleTimeoutMinutes of [0, 4, 1.5, 1441, "30", null]) {
        const invalid = await api("PATCH", "/api/config", { localVm: { idleTimeoutMinutes } });
        expect(invalid.status).toBe(400);
        expect(invalid.body.error).toContain("localVm.idleTimeoutMinutes");
      }

      const saved = await api("PATCH", "/api/config", { localVm: { idleTimeoutMinutes: 30 } });
      expect(saved.status).toBe(200);
      expect(saved.body.localVm).toEqual({ mode: "shared", maxInstances: 2, idleTimeoutMinutes: 30, preserveInstalledApps: false });
      expect((await api("GET", "/api/config")).body.localVm.idleTimeoutMinutes).toBe(30);
      expect((await api("GET", "/api/local-computer")).body.idle_timeout_ms).toBe(30 * 60_000);

      const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
      expect(disk.localVm).toMatchObject({ idleTimeoutMinutes: 30 });

      expect((await api("PATCH", "/api/config", { localVm: { mode: "per-bot" } })).status).toBe(200);
      const perBot = await api("GET", `/api/bots/${bot.id}/local-computer`);
      expect(perBot.body).toMatchObject({ mode: "per-bot", idle_timeout_ms: 30 * 60_000 });
    } finally {
      await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2, idleTimeoutMinutes: 480 } }).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("never removes an unmanaged container that squats on a bot's exact Local VM name", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      expect((await api("PATCH", "/api/config", {
        localVm: { mode: "per-bot", maxInstances: 2 },
      })).status).toBe(200);
      const status = await api("GET", `/api/bots/${bot.id}/local-computer`);
      expect(status.status).toBe(200);
      writeFileSync(fakeDockerFixture, status.body.container_name);
      rmSync(fakeDockerLog, { force: true });

      const inventory = await api("GET", "/api/local-computer/instances");
      expect(inventory.status).toBe(200);
      expect(inventory.body.instances).toContainEqual(expect.objectContaining({
        botId: bot.id,
        managed: false,
      }));

      const removed = await api("POST", `/api/bots/${bot.id}/local-computer/remove`, {});
      expect(removed.status).toBe(409);
      expect(removed.body.error).toMatch(/not created by OpenMausBot.*remove it manually/i);
      expect(readFileSync(fakeDockerLog, "utf8").split("\n")).not.toContain(
        `rm -f ${status.body.container_name}`,
      );
    } finally {
      rmSync(fakeDockerFixture, { force: true });
      rmSync(fakeDockerLog, { force: true });
      await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } }).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("removes a managed per-bot Local VM and its private files with the bot", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    let workspacePath = "";
    try {
      expect((await api("PATCH", "/api/config", {
        localVm: { mode: "per-bot", maxInstances: 2 },
      })).status).toBe(200);
      const status = await api("GET", `/api/bots/${bot.id}/local-computer`);
      expect(status.status).toBe(200);
      workspacePath = status.body.workspace_path;
      mkdirSync(workspacePath, { recursive: true });
      writeFileSync(join(workspacePath, "private-session.txt"), "delete me");
      writeFileSync(fakeDockerFixture, JSON.stringify({
        name: status.body.container_name,
        workspace: workspacePath,
        targetLabel: String(status.body.target_key).replace(/^bot:/, ""),
        managed: true,
      }));
      rmSync(fakeDockerLog, { force: true });

      const deleted = await api("DELETE", `/api/bots/${bot.id}`);

      expect(deleted).toMatchObject({ status: 200, body: { ok: true } });
      expect(readFileSync(fakeDockerLog, "utf8").split("\n")).toContain(
        `rm -f ${status.body.container_name}`,
      );
      expect(existsSync(workspacePath)).toBe(false);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).toBe(false);
    } finally {
      rmSync(fakeDockerFixture, { force: true });
      rmSync(fakeDockerLog, { force: true });
      if (workspacePath) rmSync(workspacePath, { recursive: true, force: true });
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
      await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } }).catch(() => undefined);
    }
  });

  it("removes the exact managed VPS computer with its bot", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const containerId = "a".repeat(64);
    const containerName = managedVpsNameForFixture(bot.id);
    try {
      expect((await api("PUT", "/api/config", {
        vps: { sshAlias: "fixture-vps" },
      })).status).toBe(200);
      writeFileSync(fakeVpsFixture, JSON.stringify({ id: containerId, name: containerName }));
      rmSync(fakeDockerLog, { force: true });

      const deleted = await api("DELETE", `/api/bots/${bot.id}`);

      expect(deleted).toMatchObject({ status: 200, body: { ok: true } });
      expect(deleted.body).not.toHaveProperty("notice");
      expect(readFileSync(fakeDockerLog, "utf8").split("\n")).toContain(
        `-H ssh://fixture-vps rm -f ${containerId}`,
      );
      expect(existsSync(fakeVpsFixture)).toBe(false);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).toBe(false);
    } finally {
      rmSync(fakeVpsFixture, { force: true });
      rmSync(fakeDockerLog, { force: true });
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
      await api("PUT", "/api/config", { vps: { sshAlias: "" } }).catch(() => undefined);
    }
  });

  it.skipIf(process.platform === "win32")("saves a first VPS alias offline and reports its computer left behind on SSH failure", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const containerName = managedVpsNameForFixture(bot.id);
    try {
      writeFileSync(fakeSshUnavailable, "");
      rmSync(fakeSshLog, { force: true });
      rmSync(fakeDockerLog, { force: true });

      const saved = await api("PUT", "/api/config", { vps: { sshAlias: "fixture-vps" } });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(existsSync(fakeSshLog)).toBe(false);
      writeFileSync(fakeVpsFixture, JSON.stringify({ id: "a".repeat(64), name: containerName }));

      const deleted = await api("DELETE", `/api/bots/${bot.id}`);
      expect(deleted).toMatchObject({ status: 200, body: { ok: true } });
      expect(deleted.body.notice).toContain("fixture-vps could not be reached");
      expect(deleted.body.notice).toContain(`docker -H ssh://fixture-vps rm -f ${containerName}`);
      expect(existsSync(fakeVpsFixture)).toBe(true);
      expect(existsSync(fakeDockerLog)).toBe(false);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).toBe(false);

      const cleared = await api("PUT", "/api/config", { vps: { sshAlias: "" } });
      expect(cleared.status).toBe(503);
      expect(cleared.body.error).toContain("fixture SSH is unavailable");
      expect(cleared.body.error).toContain("Keep the current SSH config alias");
      expect((await api("GET", "/api/config")).body.vps.sshAlias).toBe("fixture-vps");
    } finally {
      rmSync(fakeSshUnavailable, { force: true });
      rmSync(fakeVpsFixture, { force: true });
      rmSync(fakeDockerLog, { force: true });
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
      expect((await api("PUT", "/api/config", { vps: { sshAlias: "" } })).status).toBe(200);
    }
  });

  it("keeps an active turn alive when only the room timeout changes", async () => {
    const created = await api("POST", "/api/bots", {});
    const botId = created.body.bot.id;
    const room = (await api("POST", "/api/groups", {
      name: "Room timeout capture",
      memberIds: [botId],
    })).body.group;
    const ready = await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" });
    expect(ready.status).toBe(200);
    try {
      const selected = await api("PATCH", `/api/bots/${botId}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      });
      expect(selected.status).toBe(200);

      rmSync(fakeClaudeDump, { force: true });
      const sent = await api("POST", `/api/groups/${room.id}/messages`, { text: "stay active" });
      expect(sent.status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);

      const before = (await api("GET", "/api/bots")).body;
      expect(before.bots.find((bot: { id: string }) => bot.id === botId)?.busy).toBe(true);
      expect(before.groups.find((group: { id: string }) => group.id === room.id)?.busyBotId).toBe(botId);

      const saved = await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes: 20 } });
      expect(saved.status).toBe(200);

      const after = (await api("GET", "/api/bots")).body;
      expect(after.bots.find((bot: { id: string }) => bot.id === botId)?.busy).toBe(true);
      const activeRoom = after.groups.find((group: { id: string }) => group.id === room.id);
      expect(activeRoom?.busyBotId).toBe(botId);
      expect(activeRoom.messages.some((message: { tool?: { name?: string } }) =>
        message.tool?.name?.includes("provider settings changed"),
      )).toBe(false);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots")).body;
        return {
          botBusy: state.bots.find((bot: { id: string }) => bot.id === botId)?.busy,
          roomBusyBotId: state.groups.find((group: { id: string }) => group.id === room.id)?.busyBotId,
        };
      }, { timeout: 5_000 }).toEqual({ botBusy: false, roomBusyBotId: null });
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${botId}`);
      await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes: 5 } });
    }
  });

  it("tracks and interrupts the whole queued channel turn", async () => {
    const first = (await api("POST", "/api/bots", {})).body.bot;
    const second = (await api("POST", "/api/bots", {})).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Queued channel turn",
      memberIds: [first.id, second.id],
      setup: { bulletin: "", defaultResponder: { kind: "everyone" } },
    })).body.group;
    try {
      for (const bot of [first, second]) {
        const selected = await api("PATCH", `/api/bots/${bot.id}`, {
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        });
        expect(selected.status).toBe(200);
      }

      const sent = await api("POST", `/api/groups/${room.id}/messages`, {
        text: "both bots should answer",
        threadId: room.threadId,
      });
      expect(sent.status).toBe(202);

      const immediate = (await api("GET", "/api/bots?messages=0")).body;
      expect(immediate.groups.find((group: { id: string }) => group.id === room.id)?.working).toBe(true);
      expect((await api("PATCH", `/api/groups/${room.id}/tasks/${room.threadId}`, { title: "Mid turn" })).status).toBe(200);
      expect((await api("PATCH", `/api/groups/${room.id}`, { memberIds: [first.id] })).status).toBe(409);

      const interrupted = await api("POST", `/api/groups/${room.id}/interrupt`, {
        threadId: room.threadId,
      });
      expect(interrupted.status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        const currentRoom = state.groups.find((group: { id: string }) => group.id === room.id);
        return {
          working: currentRoom?.working,
          busyBotId: currentRoom?.busyBotId,
          busyBots: state.bots
            .filter((bot: { id: string; busy: boolean }) =>
              (bot.id === first.id || bot.id === second.id) && bot.busy,
            )
            .map((bot: { id: string }) => bot.id),
        };
      }, { timeout: 5_000 }).toEqual({ working: false, busyBotId: null, busyBots: [] });

      await new Promise((resolve) => setTimeout(resolve, 250));
      const settled = (await api("GET", "/api/bots?messages=0")).body;
      expect(settled.groups.find((group: { id: string }) => group.id === room.id)?.working).toBe(false);
      expect(settled.bots.filter((bot: { id: string; busy: boolean }) =>
        (bot.id === first.id || bot.id === second.id) && bot.busy,
      )).toHaveLength(0);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${first.id}`);
      await api("DELETE", `/api/bots/${second.id}`);
    }
  });

  it("keeps a room credential card owned by the member that raised it", async () => {
    const first = (await api("POST", "/api/bots", {})).body.bot;
    const second = (await api("POST", "/api/bots", {})).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Credential continuation",
      memberIds: [first.id, second.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: first.id } },
    })).body.group;
    try {
      for (const bot of [first, second]) {
        const selected = await api("PATCH", `/api/bots/${bot.id}`, {
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        });
        expect(selected.status).toBe(200);
      }

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "start the lead" })).status).toBe(202);
      const firstDump = await readJsonFileWhenReady<{
        pid: number;
        mcpConfig: { mcpServers: { agents: { env: { OMB_COMMS_TOKEN: string } } } };
      }>(fakeClaudeDump);
      expect(firstDump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN).toMatch(/^[a-f0-9]{48}$/);
      const token = await mintTestCapability(BASE, second.id, room.threadId);

      const requested = await fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          fromBotId: second.id,
          fromThreadId: room.threadId,
          credentialId: "openaiImageApiKey",
          reason: "needed for the queued task",
        }),
      });
      expect(requested.status).toBe(201);
      const { messageId } = (await requested.json()) as { messageId: string };

      const roomCard = (await api("GET", "/api/bots?messages=20")).body.groups
        .find((candidate: { id: string }) => candidate.id === room.id)?.messages
        .find((message: { id: string }) => message.id === messageId);
      expect(roomCard).toMatchObject({
        kind: "secret",
        text: "Securely provide the OpenAI API key from OpenMausBot on your phone or computer. It is never added to chat.",
        from: { botId: second.id, name: second.name, color: second.color },
      });

      const wrongOwner = await api("POST", `/api/bots/${first.id}/secret-cards/${messageId}/dismiss`, {
        threadId: room.threadId,
      });
      expect(wrongOwner.status).toBe(404);
      const wrongOwnerPhone = await fetch(
        `${BASE}/api/bots/${first.id}/secret-cards/${messageId}/provide`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-openmausbot-companion": "1",
            "x-openmausbot-companion-device": "phone-1",
          },
          body: JSON.stringify({
            version: 1,
            threadId: room.threadId,
            keyId: "A".repeat(22),
            deviceId: "phone-1",
            target: "openaiImageApiKey",
            requestKey: roomCard.secret.requestKey,
            encapsulatedKey: "A".repeat(87),
            ciphertext: "A".repeat(23),
          }),
        },
      );
      expect(wrongOwnerPhone.status).toBe(404);

      const dismissed = await api("POST", `/api/bots/${second.id}/secret-cards/${messageId}/dismiss`, {
        threadId: room.threadId,
      });
      expect(dismissed).toEqual({ status: 200, body: { dismissed: true, resumed: false } });
      const roomState = (await api("GET", "/api/bots?messages=0")).body;
      expect(roomState.groups.find((group: { id: string }) => group.id === room.id)?.busyBotId).toBe(first.id);
      expect(Boolean(roomState.bots.find((bot: { id: string }) => bot.id === second.id)?.busy)).toBe(false);

      expect((await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId })).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return {
          working: state.groups.find((group: { id: string }) => group.id === room.id)?.working,
          secondBusy: Boolean(state.bots.find((bot: { id: string }) => bot.id === second.id)?.busy),
        };
      }, { timeout: 5_000 }).toEqual({ working: false, secondBusy: false });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(JSON.parse(readFileSync(fakeClaudeDump, "utf8")).pid).toBe(firstDump.pid);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.groups.find((group: { id: string }) => group.id === room.id)?.working;
      }, { timeout: 5_000 }).toBe(false);
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${first.id}`);
      await api("DELETE", `/api/bots/${second.id}`);
    }
  });

  it("records where the person stopped reading a thread", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const task = async () => (await api("GET", "/api/bots")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)
        .tasks.find((candidate: { threadId: string }) => candidate.threadId === bot.threadId);
      const newest = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages.at(-1)?.id;
      expect(newest).toBeTruthy();
      expect((await task()).lastReadMessageId).toBeUndefined();
      expect((await api("PATCH", `/api/bots/${bot.id}`, { unread: true })).status).toBe(200);
      const read = await api("POST", `/api/bots/${bot.id}/read`, { threadId: bot.threadId });
      expect(read.status).toBe(200);
      expect(await task()).toMatchObject({ unread: false, lastReadMessageId: newest });
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });
});

