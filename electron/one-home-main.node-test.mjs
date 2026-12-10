import assert from "node:assert/strict";
import test from "node:test";

test("a computer whose bots live on My Cloud hands its MCP link over from its own copy's folder, and a link record it can't write never stops the move", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-link-handover-"));
  const origin = "https://omb-u-1.fly.dev", secret = "k".repeat(43), keyFile = join(dir, "own-copy", "grok-connector-key");
  mkdirSync(join(dir, "own-copy"));
  writeFileSync(keyFile, `${secret}\n`);
  const install = () => {
    const sent = [], logs = [];
    // Done a moment ago, so the move only waits: its next look is days away.
    let journal = { v: 1, phase: "done", doneAt: Date.now(), switched: true, cloud: { origin, account: "acct-1" } };
    const main = installOneHome({
      ipcMain: { handle: () => {} }, cloudPage: () => "local", server: () => null, home: () => null, cookieFetch: async () => json({}, 401),
      reconnect: async () => false, power: { asleep: () => false }, file: () => join(dir, "cloud-send.json"), window: () => null, localOrigin: () => "http://127.0.0.1:4100",
      fetch: async (url, init) => {
        const route = new URL(url).pathname;
        sent.push({ route, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers.authorization });
        if (route === "/api/auth/pair") return json({ token: "omb_sess_1" });
        if (route === "/api/setup-import/grok/connector") return json({ link: { url: "https://mcp.test/mcp/move/abc", reach: "connected" } });
        return json({});
      },
      localRequest: async (route) => (route === "/api/move/freeze" ? json({ frozen: true, cloud: origin }) : json({}, 404)),
      account: () => ({ state: () => ({ status: "connected", account: { id: "acct-1" }, machine: { status: "ready", origin, moves: true } }), pairHome: async () => ({ origin, code: "c1" }) }),
      journalFile: () => join(dir, "one-home.json"), tempRoot: () => dir, journal: { read: () => journal, write: (value) => { journal = value; } },
      linkKeyFile: () => keyFile, keep: { read: () => ({ v: 1, on: false }), write: () => {} }, log: (line) => logs.push(line),
    });
    return { main, sent, logs };
  };
  try {
    const moved = install();
    await moved.main.kick();
    await moved.main.link();
    assert.deepEqual(moved.sent.filter((one) => one.route !== "/api/auth/pair"), [
      { route: "/api/setup-import/grok/connector", body: { adopt: secret }, auth: "Bearer omb_sess_1" },
      { route: "/api/auth/logout", body: {}, auth: "Bearer omb_sess_1" },
    ]);
    const handed = JSON.parse(readFileSync(join(dir, "mcp-link-handed.json"), "utf8"));
    assert.deepEqual({ ...handed, at: typeof handed.at }, { v: 1, origin, url: "https://mcp.test/mcp/move/abc", at: "number" });
    moved.main.close();

    rmSync(join(dir, "mcp-link-handed.json"));
    mkdirSync(join(dir, "mcp-link-handed.json"));
    const broken = install();
    await broken.main.kick();
    await broken.main.link();
    assert.match(broken.logs.join("\n"), /mcp link:/u, "the record that could not be written is logged");
    broken.main.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
