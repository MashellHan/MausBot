import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { bringableBots, installTeamMove, moveTeams, teamMoveConfirmWords } from "./team-move-main.mjs";

const MY_CLOUD = "https://my-cloud.example.test";
const TEAM_ORIGIN = "https://team-acme.example.test";

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function createHarness(overrides = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "omb-team-move-main-"));
  const handlers = new Map();
  const openedTeams = [];
  const logs = [];
  let changes = 0;

  let cloudPageRole = overrides.cloudPageRole ?? "cloud";
  let pageOriginValue = overrides.pageOriginValue ?? TEAM_ORIGIN;
  let accountState = overrides.accountState ?? {
    status: "connected",
    account: { id: "acct-1", email: "ada@example.test" },
    teams: [
      { id: "team-acme", name: "Acme", machine: { origin: TEAM_ORIGIN, status: "ready" } },
      { id: "team-beta", name: "Beta", machine: { origin: "https://team-beta.example.test", status: "provisioning" } },
    ],
  };
  let homePresent = overrides.homePresent ?? true;

  const calls = [];
  const fetchImpl = overrides.fetchImpl ?? (async (url, init = {}) => {
    const parsed = new URL(url);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" && init.body ? JSON.parse(init.body) : null;
    calls.push({ origin: parsed.origin, method, path: parsed.pathname, query: parsed.search, body, auth: init.headers?.authorization ?? null });

    if (parsed.pathname === "/api/auth/pair") {
      return jsonResponse({ token: `omb_sess_${parsed.hostname}` });
    }
    if (parsed.pathname === "/api/auth/logout") {
      return jsonResponse({ ok: true });
    }
    if (overrides.onRequest) {
      const handled = await overrides.onRequest({
        origin: parsed.origin,
        method,
        path: parsed.pathname,
        query: parsed.search,
        body,
        init,
        parsed,
      });
      if (handled) return handled;
    }
    return jsonResponse({ error: "unexpected route" }, 404);
  });

  const installed = installTeamMove({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    cloudPage: () => cloudPageRole,
    pageOrigin: () => pageOriginValue,
    confirmMove: overrides.confirmMove ?? (async () => true),
    home: () => (homePresent ? { origin: MY_CLOUD, grant: async () => ({ origin: MY_CLOUD, code: "code-home" }) } : null),
    account: () => (accountState ? {
      state: () => accountState,
      pairTeam: async (teamId) => {
        const team = accountState.teams?.find((t) => t.id === teamId);
        return { origin: team?.machine?.origin ?? TEAM_ORIGIN, code: `code-${teamId}` };
      },
    } : null),
    file: () => path.join(dir, "cloud-send.json"),
    journalFile: () => path.join(dir, "team-moves.json"),
    openTeam: (team) => openedTeams.push(team),
    onChange: () => { changes += 1; },
    fetch: fetchImpl,
    log: (line) => logs.push(line),
  });

  return {
    dir,
    installed,
    handlers,
    openedTeams,
    logs,
    calls,
    getChanges: () => changes,
    setCloudPageRole: (role) => { cloudPageRole = role; },
    setPageOrigin: (origin) => { pageOriginValue = origin; },
    setAccountState: (next) => { accountState = next; },
    setHomePresent: (present) => { homePresent = present; },
    cleanup: () => {
      installed.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("moveTeams filters verified connected teams and normalizes readiness", () => {
  assert.deepEqual(moveTeams(null), []);
  assert.deepEqual(moveTeams({ status: "signed-out", teams: [{ id: "t1", name: "Acme", machine: { origin: TEAM_ORIGIN, status: "ready" } }] }), []);
  assert.deepEqual(moveTeams({ status: "connected", teams: "not-an-array" }), []);

  const result = moveTeams({
    status: "connected",
    teams: [
      { id: "team-1", name: "Alpha", machine: { origin: "https://a.test", status: "ready" } },
      { id: "team-2", name: "Beta", machine: { origin: "https://b.test", status: "waking" } },
      { id: "../bad", name: "BadId", machine: { origin: "https://bad.test", status: "ready" } },
      { id: "no-origin", name: "NoOrigin", machine: {} },
      { id: "no-name", name: 123, machine: { origin: "https://c.test", status: "ready" } },
      null,
    ],
  });

  assert.deepEqual(result, [
    { id: "team-1", name: "Alpha", origin: "https://a.test", ready: true },
    { id: "team-2", name: "Beta", origin: "https://b.test", ready: false },
  ]);
});

test("bringableBots classifies default, chief-of-staff, and last remaining bot while excluding hidden/moved entries", () => {
  assert.deepEqual(bringableBots(null), []);
  assert.deepEqual(bringableBots([
    { id: "b1", name: "Solo" },
    { id: "b2", name: "Hidden", hidden: true },
    { id: "b3", name: "Moved", movedTo: { team: { id: "t1" } } },
    { id: "../invalid", name: "BadId" },
  ]), [{ id: "b1", name: "Solo", stays: "last" }]);

  assert.deepEqual(bringableBots([
    { id: "b1", name: "DefaultBot", defaultBot: true },
    { id: "b2", name: "Chief", chiefOfStaff: true },
    { id: "b3", name: "Helper" },
  ]), [
    { id: "b1", name: "DefaultBot", stays: "default" },
    { id: "b2", name: "Chief", stays: "chief" },
    { id: "b3", name: "Helper" },
  ]);
});

test("teamMoveConfirmWords builds complete confirmation dialog text using translator", () => {
  const words = teamMoveConfirmWords({ bot: "Scout", team: "Acme" });
  assert.match(words.message, /Scout/);
  assert.match(words.message, /Acme/);
  assert.equal(words.buttons.length, 2);
  assert.ok(words.detail.split("\n\n").length === 6);

  const custom = teamMoveConfirmWords({ bot: "Scout", team: "Acme" }, (key, params) =>
    params ? `${key}:${params.bot}:${params.team}` : key,
  );
  assert.equal(custom.message, "teamMove.title:Scout:Acme");
  assert.deepEqual(custom.buttons, ["teamMove.confirm:Scout:Acme", "native.common.cancel"]);
});

test("IPC channel access control: cloud-send:teams returns empty off My Cloud, and move/retry/open reject non-cloud senders", () => {
  const h = createHarness({ cloudPageRole: "local" });
  try {
    assert.deepEqual(h.handlers.get("cloud-send:teams")({}), { teams: [] });
    for (const channel of [
      "cloud-send:team-move",
      "cloud-send:team-move-coded",
      "cloud-send:team-retry",
      "cloud-send:team-open",
    ]) {
      assert.throws(() => h.handlers.get(channel)({}, "bot-1", "team-acme"), /only available on My Cloud/, channel);
    }

    // On My Cloud, cloud-send:teams lists only safe public fields (no machine origin leaked)
    h.setCloudPageRole("cloud");
    assert.deepEqual(h.handlers.get("cloud-send:teams")({}), {
      teams: [
        { id: "team-acme", name: "Acme", ready: true },
        { id: "team-beta", name: "Beta", ready: false },
      ],
    });
  } finally {
    h.cleanup();
  }
});

test("cloud-send:team-move, team-move-coded, and team-open validate team membership and bot IDs", () => {
  const h = createHarness({ cloudPageRole: "cloud" });
  try {
    assert.throws(
      () => h.handlers.get("cloud-send:team-move")({}, "bot-1", "unknown-team", "Scout"),
      /not in that team/,
    );
    assert.throws(
      () => h.handlers.get("cloud-send:team-move")({}, "../bad-bot", "team-acme", "Scout"),
      /Choose one of your bots/,
    );

    const notInTeam = h.handlers.get("cloud-send:team-move-coded")({}, "bot-1", "unknown-team", "Scout");
    assert.equal(notInTeam.refused.code, "notInTeam");
    assert.match(notInTeam.refused.message, /not in that team/);

    const badBot = h.handlers.get("cloud-send:team-move-coded")({}, "bad/id", "team-acme", "Scout");
    assert.equal(badBot.refused.code, "notABot");
    assert.match(badBot.refused.message, /Choose one of your bots/);

    assert.throws(() => h.handlers.get("cloud-send:team-open")({}, "unknown-team"), /not in that team/);
    h.handlers.get("cloud-send:team-open")({}, "team-acme");
    assert.deepEqual(h.openedTeams, [{ id: "team-acme", name: "Acme" }]);
  } finally {
    h.cleanup();
  }
});

test("prepare() stops Chief of Staff, moved-elsewhere, and missing bots as final errors persisted in journal", async () => {
  let botsResponse = [{ id: "bot-chief", name: "Chief", chiefOfStaff: true }];
  const h = createHarness({
    cloudPageRole: "cloud",
    onRequest: async ({ origin, method, path: route }) => {
      if (origin === MY_CLOUD && method === "GET" && route === "/api/bots") {
        return jsonResponse({ bots: botsResponse });
      }
      if (origin === MY_CLOUD && method === "GET" && route === "/api/config") {
        return jsonResponse({ profile: { name: "Ada" } });
      }
      return null;
    },
  });
  try {
    const coded = h.handlers.get("cloud-send:team-move-coded")({}, "bot-chief", "team-acme", "  Chief\n  Bot  ");
    assert.ok(coded.view);
    assert.equal(coded.view.bot.name, "Chief Bot");
    assert.equal(coded.view.team.id, "team-acme");

    // Wait for async kick() to stop Chief of Staff as a final error
    const waitStopped = async (botId) => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const entry = h.installed.journal()?.moves?.find((m) => m.bot.id === botId);
        if (entry?.stopped) return entry;
        await new Promise((r) => setTimeout(r, 15));
      }
      return h.installed.journal()?.moves?.find((m) => m.bot.id === botId) ?? null;
    };

    const chiefEntry = await waitStopped("bot-chief");
    assert.equal(chiefEntry?.stopped, true);
    assert.equal(chiefEntry?.failing, true);
    assert.match(chiefEntry?.error ?? "", /Chief of Staff/);
    assert.equal(h.installed.view()?.phase, "failed");
    assert.ok(h.getChanges() > 0);

    // Bot already moving to another team stops with final error
    botsResponse = [{ id: "bot-elsewhere", name: "Mover", movedTo: { team: { id: "team-beta", name: "Beta" } } }];
    h.handlers.get("cloud-send:team-move")({}, "bot-elsewhere", "team-acme", "Mover");
    const elsewhereEntry = await waitStopped("bot-elsewhere");
    assert.equal(elsewhereEntry?.stopped, true);
    assert.match(elsewhereEntry?.error ?? "", /moving to Beta/);

    // Missing bot also stops with final error and defaults empty name to "This bot"
    botsResponse = [{ id: "other-bot", name: "Other" }];
    h.handlers.get("cloud-send:team-move")({}, "missing-bot", "team-acme", "   ");
    const missingEntry = await waitStopped("missing-bot");
    assert.equal(missingEntry?.stopped, true);
    assert.equal(missingEntry?.bot.name, "This bot");
    assert.match(missingEntry?.error ?? "", /no longer on My Cloud/);
  } finally {
    h.cleanup();
  }
});

test("cloud-send:team-retry recovers a failed move, team-move-in already-done switches over cleanly, and movingElsewhere refuses concurrent target", async () => {
  let failFirst = true;
  const h = createHarness({
    cloudPageRole: "cloud",
    onRequest: async ({ origin, method, path: route, body }) => {
      if (origin === MY_CLOUD && method === "GET" && route === "/api/bots") {
        if (failFirst) return jsonResponse({ error: "temporary outage" }, 503);
        return jsonResponse({ bots: [{ id: "bot-1", name: "Scout", threadId: "th-1" }] });
      }
      if (origin === MY_CLOUD && method === "GET" && route === "/api/config") {
        return jsonResponse({ profile: { name: "Ada" } });
      }
      if (origin === TEAM_ORIGIN && method === "POST" && route === "/api/team-move-in") {
        return jsonResponse({ done: true, name: "Scout" });
      }
      if (origin === MY_CLOUD && method === "POST" && route === "/api/bot-moves/bot-1" && body?.state === "moved") {
        return jsonResponse({ ok: true });
      }
      return null;
    },
  });
  try {
    h.handlers.get("cloud-send:team-move")({}, "bot-1", "team-acme", "Scout");
    // Wait for first attempt to enter failed state (retryable 503)
    let deadline = Date.now() + 3_000;
    while (h.installed.view()?.phase !== "failed" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(h.installed.view()?.phase, "failed");

    // While bot-1 is actively moving to team-acme, moving it to team-beta is refused with movingElsewhere
    const conflict = h.handlers.get("cloud-send:team-move-coded")({}, "bot-1", "team-beta", "Scout");
    assert.equal(conflict.refused?.code, "movingElsewhere");
    assert.match(conflict.refused?.message ?? "", /Scout is moving to Acme/);

    // Retry succeeds via already-done team-move-in response and records state:"moved" on My Cloud
    failFirst = false;
    h.handlers.get("cloud-send:team-retry")({});
    deadline = Date.now() + 3_000;
    while (h.installed.view()?.phase !== "done" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(h.installed.view(), {
      bot: { id: "bot-1", name: "Scout" },
      team: { id: "team-acme", name: "Acme" },
      phase: "done",
    });
    const teamMoveInCall = h.calls.find((c) => c.origin === TEAM_ORIGIN && c.path === "/api/team-move-in");
    assert.ok(teamMoveInCall);
    assert.equal(teamMoveInCall.body?.bot?.threadId, "th-1");
    assert.equal(teamMoveInCall.body?.label, "Ada");
    assert.ok(h.calls.some((c) => c.origin === MY_CLOUD && c.path === "/api/bot-moves/bot-1" && c.body?.state === "moved"));

    // Team page status reflects the move for that team only
    assert.deepEqual(h.handlers.get("cloud-send:team-bring-status")({}), {
      bot: { id: "bot-1", name: "Scout" },
      team: { id: "team-acme", name: "Acme" },
      phase: "done",
    });

    h.installed.seen();
    assert.equal(h.installed.view(), null);
    assert.equal(h.handlers.get("cloud-send:team-bring-status")({}), null);
  } finally {
    h.cleanup();
  }
});
