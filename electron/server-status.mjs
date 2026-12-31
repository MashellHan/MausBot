// How each server saved by hand is doing, for Settings → Servers and the rail: connected, reconnecting after a passing
// problem, or blocked on something only the person can fix. Clouds and teams are the Admin's to report, never checked here.
import { allowedServerOrigin } from "./server-address.mjs";
import { bareAddress, isTailnetHost } from "./tailnet.mjs";

export const RECONNECT = Object.freeze({ baseMs: 2_000, capMs: 300_000, healthyMs: 60_000, cantReachAfterMs: 120_000, timeoutMs: 15_000, refocusMs: 5_000 });
const INSTALLS = new Set(["npx", "global", "docker", "source"]);
const SAFE_HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|[0-9a-f:]+)$/i;

/** Equal jitter: half of the doubled wait for sure, the other half at random, never past the cap. */
export function reconnectDelay(attempt, random = Math.random, { baseMs, capMs } = RECONNECT) {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.min(attempt, 30));
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

const release = (version) => {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ""));
  return parts ? parts.slice(1).map(Number) : null;
};

/** Whether `server` is an older release than `app`; an unknown version is never called behind. */
export function versionBehind(server, app) {
  const [ours, theirs] = [release(app), release(server)];
  if (!ours || !theirs) return false;
  for (let index = 0; index < 3; index++) if (theirs[index] !== ours[index]) return theirs[index] < ours[index];
  return false;
}

/** The addresses of the person's Clouds in the session (`state`, cloud-account.mjs): My Cloud, the others of their own and
 * their teams'. */
export function accountCloudOrigins(state) {
  const origins = new Set();
  if (state?.status !== "connected") return origins;
  for (const origin of [state.machine?.origin, ...(state.clouds ?? []).map((cloud) => cloud?.origin), ...(state.teams ?? []).map((team) => team?.machine?.origin)]) {
    if (typeof origin === "string" && origin) origins.add(origin);
  }
  return origins;
}

/** Validated Tailscale host for `tailscale ping <host>` when `origin` targets a tailnet address, else null. */
export function tailscaleHostOfOrigin(origin) {
  let hostname;
  try {
    hostname = new URL(origin).hostname;
  } catch {
    return null;
  }
  const host = bareAddress(hostname).replace(/\.$/, "");
  if (!host || !SAFE_HOST.test(host) || !isTailnetHost(host)) return null;
  return host;
}

function transientReason(error, { tailscaleHost, tailnet }) {
  if (tailscaleHost && typeof tailnet === "function" && !tailnet()) return "tailscaleOff";
  const text = `${error?.message ?? ""} ${error?.cause?.code ?? ""} ${error?.cause?.message ?? ""} ${error?.name ?? ""}`;
  if (/TimeoutError|TIMED_OUT|ETIMEDOUT|aborted/i.test(text)) return "timeout";
  return "unreachable";
}

/**
 * One look at a saved server: `{ kind: "ok", version, install }`; `{ kind: "transient", reason? }` for the network,
 * a timeout, local Tailscale being off (`tailscaleOff`), or a server restarting; `{ kind: "blocked", reason }` for a
 * session it no longer takes (`signedOut`) or an address on the open internet over plain http (`insecure`), where
 * nothing is sent at all.
 */
export async function checkServer(origin, fetchImpl, timeoutMs = RECONNECT.timeoutMs, { tailnet } = {}) {
  if (!allowedServerOrigin(origin)) return { kind: "blocked", reason: "insecure" };
  const tailscaleHost = tailscaleHostOfOrigin(origin);
  if (tailscaleHost && typeof tailnet === "function" && !tailnet()) return { kind: "transient", reason: "tailscaleOff" };
  const get = (path, init = {}) => fetchImpl(`${origin}${path}`, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(timeoutMs), ...init });
  try {
    const described = await get("/.well-known/openmausbot/environment", { credentials: "omit" });
    const body = described.ok ? await described.json().catch(() => null) : null;
    if (typeof body?.environmentId !== "string") return { kind: "transient", reason: "unreachable" };
    const session = await get("/api/auth/session", { credentials: "include", headers: { origin } });
    await session.body?.cancel?.().catch(() => {});
    if (session.status === 401 || session.status === 403) return { kind: "blocked", reason: "signedOut" };
    if (!session.ok) return { kind: "transient", reason: "unreachable" };
    const install = body.capabilities?.install;
    return { kind: "ok", version: typeof body.version === "string" ? body.version.slice(0, 32) : null, install: INSTALLS.has(install) ? install : null };
  } catch (error) {
    return { kind: "transient", reason: transientReason(error, { tailscaleHost, tailnet }) };
  }
}

/**
 * Keeps one timer per saved server. A reachable one is looked at again each minute; a passing problem retries with
 * `reconnectDelay` and reads "Can't reach" after two minutes; a blocked one waits for the person. `retry()` (a network
 * `entries()`: the saved servers, `{ id, origin }`. `cloud(origin)`: that address is one of the person's Clouds (My Cloud,
 * another of theirs, a team's), even saved here by hand: never looked at here. The Admin reports on those, and this look's
 * signed-in session check would count as someone using the Cloud, keeping one on a plan that sleeps awake for good.
 */
export function createServerStatus({ entries: saved, check, appVersion, onChange = () => {}, random = Math.random, now = Date.now, setTimeout: later = setTimeout, clearTimeout: cancel = clearTimeout, cloud = () => false }) {
  const entries = () => saved().filter((entry) => !entry.origin || !cloud(entry.origin));
  const rows = new Map();
  let stopped = false;
  let started = false;
  let lastRefocus = -Infinity;

  const schedule = (row, ms) => {
    cancel(row.timer);
    row.timer = stopped ? null : later(() => void look(row), ms);
    row.timer?.unref?.();
  };

  async function look(row) {
    cancel(row.timer);
    row.timer = null;
    const generation = ++row.generation;
    const result = await check(row.origin).catch(() => ({ kind: "transient", reason: "unreachable" }));
    if (stopped || rows.get(row.id) !== row || generation !== row.generation) return;
    const at = now();
    if (result.kind === "ok") {
      if (row.state !== "connected") row.since = at;
      Object.assign(row, { state: "connected", attempt: 0, failingSince: null, lastHealthyAt: at, reason: null, version: result.version, install: result.install });
      schedule(row, RECONNECT.healthyMs);
    } else if (result.kind === "blocked") {
      if (row.state !== result.reason) row.since = at;
      Object.assign(row, { state: result.reason, attempt: 0, failingSince: null, reason: result.reason });
    } else {
      row.failingSince ??= at;
      const state = at - row.failingSince >= RECONNECT.cantReachAfterMs ? "cantReach" : "reconnecting";
      if (state === "reconnecting" || row.state !== "cantReach") row.since = row.failingSince;
      row.state = state;
      row.reason = typeof result.reason === "string" ? result.reason : "unreachable";
      schedule(row, reconnectDelay(row.attempt++, random));
    }
    onChange();
  }

  const failing = (row) => row.state === "reconnecting" || row.state === "cantReach";

  const status = {
    sync() {
      if (stopped) return;
      started = true;
      const wanted = new Map(entries().filter((entry) => entry.origin).map((entry) => [entry.id, entry.origin]));
      let changed = false;
      for (const [id, row] of rows) {
        if (wanted.get(id) === row.origin) continue;
        cancel(row.timer);
        rows.delete(id);
        changed = true;
      }
      for (const [id, origin] of wanted) {
        if (rows.has(id)) continue;
        const row = {
          id,
          origin,
          tailscaleHost: tailscaleHostOfOrigin(origin),
          state: "checking",
          since: now(),
          attempt: 0,
          failingSince: null,
          lastHealthyAt: null,
          reason: null,
          version: null,
          install: null,
          timer: null,
          generation: 0,
        };
        rows.set(id, row);
        void look(row);
        changed = true;
      }
      if (changed) onChange();
    },
    retry(id, { force = false } = {}) {
      if (id !== undefined) {
        const row = rows.get(id);
        if (row) void look(row);
        return;
      }
      const at = now();
      if (!force && at - lastRefocus < RECONNECT.refocusMs) return;
      lastRefocus = at;
      for (const row of rows.values()) if (failing(row)) void look(row);
    },
    recheck(id) {
      if (!started || stopped) return;
      const known = rows.has(id);
      status.sync();
      if (known) status.retry(id);
    },
    /** The saved servers it checks, `{ id, origin }`, whether or not they were looked at yet. */
    saved() {
      return entries().filter((entry) => entry.origin).map(({ id, origin }) => ({ id, origin }));
    },
    list() {
      return [...rows.values()].map((row) => ({
        id: row.id,
        state: row.state,
        since: row.since,
        failingSince: row.failingSince,
        downSince: row.failingSince,
        lastHealthyAt: row.lastHealthyAt,
        reason: row.reason,
        tailscaleHost: row.tailscaleHost,
        version: row.version,
        behind: versionBehind(row.version, appVersion),
        install: row.install,
      }));
    },
    stop() {
      stopped = true;
      for (const row of rows.values()) cancel(row.timer);
      rows.clear();
    },
  };
  return status;
}

/**
 * Settings → Servers' channels (`guard`: this computer's own page only), and the moments worth an immediate retry: the
 * app coming to the front, the computer waking, the network coming back (`online()`), and Tailscale reconnecting
 * (`tailnet()`, looked at every 10 s). Auto-syncs when saved servers exist so the rail reflects live health without
 * waiting for Settings → Servers to open. `alsoRetry`: anything else that waits for the network, told at the same moments.
 */
export function installServerStatus({ ipcMain, guard, status, app, powerMonitor, online = () => true, tailnet = null, alsoRetry = () => {}, setInterval: every = setInterval }) {
  ipcMain.handle("environments:status", guard("environments:status", () => { status.sync(); return status.list(); }));
  ipcMain.handle("environments:retry", guard("environments:retry", (_event, id) => { status.sync(); status.retry(typeof id === "string" ? id : undefined); }));
  app.on("browser-window-focus", () => { status.retry(); alsoRetry(); });
  powerMonitor.on("resume", () => { status.retry(undefined, { force: true }); alsoRetry(); });
  let wasOnline = online();
  let wasOnTailnet = typeof tailnet === "function" ? tailnet() : null;
  every(() => {
    const isOnline = online();
    const isOnTailnet = typeof tailnet === "function" ? tailnet() : null;
    const networkReturned = isOnline && !wasOnline;
    const tailnetReturned = isOnTailnet === true && wasOnTailnet === false;
    wasOnline = isOnline;
    wasOnTailnet = isOnTailnet;
    if (networkReturned || tailnetReturned) status.retry(undefined, { force: true });
    if (networkReturned) alsoRetry();
  }, 10_000).unref?.();
}
