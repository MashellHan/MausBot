// Automatic same-account Tailscale peer sync for desktop apps.
// Discovers online MausBot computers on the same Tailnet, authenticates automatically via
// POST /api/auth/tailnet-peer (no manual pairing codes), registers them as saved places, and
// aggregates their bots so every synced computer's sidebar shows the unified bot list across devices.

const SYNC_EVERY_MS = 20_000;
const FRESH_MS = 4_000;
const TIMEOUT_MS = 5_000;
const OPEN_WAIT_MS = 30_000;
const MAX_BOTS_PER_PEER = 500;
const ID = /^[\w-]{1,128}$/;
const COLOR = /^[\w#(),.% -]{1,64}$/;

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value, limit) => (typeof value === "string" ? value.trim().slice(0, limit) : "");
const look = (value) => (typeof value === "string" && COLOR.test(value) ? value : null);

const RECEIPT_KINDS = new Set(["digest", "compaction", "screen"]);

function cleanPreview(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~>#]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
}

function previewLine(bot) {
  const list = Array.isArray(bot.messages) ? bot.messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!record(msg) || RECEIPT_KINDS.has(msg.kind)) continue;
    if (msg.kind === "text") {
      const line = cleanPreview(msg.text);
      if (line) return line;
    } else if (msg.kind === "options" && record(msg.card)) {
      const line = cleanPreview(msg.card.title || msg.card.subtitle);
      if (line) return line;
    }
  }
  return "";
}

const isBlockingWait = (item) => item?.activity === "waiting-on-you" && item?.busy !== false;

function rowState(bot) {
  const tasks = Array.isArray(bot.tasks)
    ? bot.tasks.filter((task) => record(task) && !task.routineRunId && task.archivedAt === undefined)
    : [];
  const waiting = tasks.length
    ? tasks.some(isBlockingWait) || (isBlockingWait(bot) && !tasks.some((task) => task.activity === "waiting-on-you"))
    : isBlockingWait(bot);
  const working = !waiting && (Boolean(bot.busy) || tasks.some((task) => task.busy || task.activity === "working"));
  const unread = tasks.length ? tasks.some((task) => task.unread === true) : bot.unread === true;
  return { ...(waiting ? { waiting: true } : {}), ...(working ? { working: true } : {}), ...(unread ? { unread: true } : {}) };
}

function peerBotRow(bot, peer) {
  // Skip each peer's built-in default starter MausBot: every device already has its own primary MausBot.
  if (!record(bot) || !ID.test(String(bot.id)) || !ID.test(String(bot.threadId)) || bot.hidden || bot.sidebarHidden || bot.movedTo || bot.defaultBot) return null;
  const name = text(bot.name, 80);
  if (!name) return null;
  const title = text(bot.title, 80);
  const preview = previewLine(bot);
  const color = look(bot.color);
  const body = look(bot.mascotBody);
  const face = look(bot.mascotFaceColor);
  return {
    peerId: peer.id,
    peerName: peer.name,
    id: bot.id,
    threadId: bot.threadId,
    name,
    ...(title ? { title } : {}),
    ...(preview ? { preview } : {}),
    ...(color ? { color } : {}),
    ...(body ? { mascotBody: body } : {}),
    ...(face ? { mascotFaceColor: face } : {}),
    ...(bot.chiefOfStaff === true ? { chief: true } : {}),
    ...rowState(bot),
  };
}

function parsePeerBots(body, peer) {
  const list = record(body) && Array.isArray(body.bots) ? body.bots : [];
  const rows = [];
  for (const bot of list) {
    const parsed = peerBotRow(bot, peer);
    if (parsed) rows.push(parsed);
    if (rows.length >= MAX_BOTS_PER_PEER) break;
  }
  return rows;
}

function cleanOrigin(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/**
 * Coordinates automatic Tailscale peer discovery, zero-code session authentication, and cross-computer bot listing.
 *
 * Security:
 * - Only runs when this computer is on Tailscale and allowed by policy.
 * - Uses Electron's `browserSession().fetch` (`credentials: "include"`) so HttpOnly session cookies issued by
 *   `POST /api/auth/tailnet-peer` live strictly in the Chromium cookie jar and are never exposed to renderer JS.
 * - Exposes only sanitized bot summaries (id, threadId, name, title, avatar, status) and host labels — never URLs,
 *   cookies, or tokens — to renderer pages, and opens only bots main listed itself.
 */
export function createTailnetAutoSync({
  discoverPeers,
  ensureLocalShare = async () => {},
  fetch: fetchImpl,
  localRequest,
  localHostName = () => "This computer",
  accountEmail = () => null,
  registerPeer,
  localOrigin,
  savedPeers = () => [],
  shownOrigin = () => null,
  focused = () => true,
  openOrigin,
  sendToShown,
  changed = () => {},
  syncServerPeers = () => {},
  enabled = () => true,
  now = Date.now,
  setTimer = setInterval,
  clearTimer = clearInterval,
  later = setTimeout,
  cancelLater = clearTimeout,
  log = () => {},
}) {
  /** Peer records keyed by stable id (`"local"` or environment/peer id). */
  const peerState = new Map();
  /** Verified same-account Tailnet peer origins that authenticated via `/api/auth/tailnet-peer`. */
  const verifiedOrigins = new Set();
  /** Per-origin refusal backoff timestamps (epoch ms) so refused/rate-limited peers aren't spammed every 20s. */
  const authBackoffUntil = new Map();
  let timer = null;
  let syncing = null;
  let lastSnapshotKey = "";
  let lastSyncAt = -Infinity;
  let pendingOpen = null;
  let localShareEnsured = false;

  function allowsOrigin(rawOrigin) {
    const origin = cleanOrigin(rawOrigin);
    if (!origin) return false;
    const localOrig = cleanOrigin(localOrigin());
    if (localOrig && origin === localOrig) return true;
    return verifiedOrigins.has(origin);
  }

  const publish = () => {
    const key = JSON.stringify(buildSnapshot());
    if (key !== lastSnapshotKey) {
      lastSnapshotKey = key;
      try { changed(); } catch {}
    }
    try {
      const serverPeers = [...peerState.values()]
        .filter((entry) => entry.local !== true && (entry.sameAccount === true || verifiedOrigins.has(entry.origin)))
        .map((entry) => ({
          id: entry.id,
          name: entry.name,
          origin: entry.origin,
          online: entry.state === "ready",
          ...(entry.platform ? { platform: entry.platform } : {}),
        }));
      void syncServerPeers(serverPeers);
    } catch {}
  };

  function clearPending() {
    if (!pendingOpen) return;
    cancelLater(pendingOpen.timer);
    pendingOpen = null;
  }

  async function authenticatePeer(origin, { force = false } = {}) {
    if (!force && (authBackoffUntil.get(origin) ?? 0) > now()) return false;
    try {
      const response = await fetchImpl(`${origin}/api/auth/tailnet-peer`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          cookie: true,
          label: localHostName(),
          ...(accountEmail() ? { email: accountEmail() } : {}),
        }),
      });
      await response.body?.cancel?.().catch(() => {});
      if (response.ok) {
        authBackoffUntil.delete(origin);
        verifiedOrigins.add(origin);
        return true;
      }
      if (response.status === 403 || response.status === 429) {
        authBackoffUntil.set(origin, now() + 5 * 60_000);
      }
      return false;
    } catch {
      return false;
    }
  }

  async function verifyFallbackDescriptor(origin, expectedEnvironmentId) {
    try {
      const response = await fetchImpl(`${origin}/.well-known/openmausbot/environment`, {
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { accept: "application/json" },
      });
      if (!response?.ok) {
        await response?.body?.cancel?.().catch(() => {});
        return null;
      }
      const body = await response.json().catch(() => null);
      const envId = typeof body?.environmentId === "string" ? body.environmentId.trim() : "";
      if (!envId) return null;
      if (expectedEnvironmentId && envId !== expectedEnvironmentId) return null;
      return envId;
    } catch {
      return null;
    }
  }

  async function authenticateWithFallback(origin, fallbackOrigin, expectedEnvironmentId, { force = false } = {}) {
    if (await authenticatePeer(origin, { force })) {
      return { origin, usedFallback: false, environmentId: expectedEnvironmentId ?? null };
    }
    const fallback = cleanOrigin(fallbackOrigin);
    if (!fallback || fallback === origin) return null;
    const verifiedEnvId = await verifyFallbackDescriptor(fallback, expectedEnvironmentId);
    if (!verifiedEnvId) return null;
    if (!(await authenticatePeer(fallback, { force }))) return null;
    return { origin: fallback, usedFallback: true, environmentId: verifiedEnvId };
  }

  async function readPeerBots(peer, { alreadyAuthed = false, force = false } = {}) {
    const fetchBotsFrom = (origin) => fetchImpl(`${origin}/api/bots?messages=4&compact=1`, {
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: "application/json" },
    });

    const tryFallback = async () => {
      if (peer.sameAccount !== true || !peer.fallbackOrigin || peer.fallbackOrigin === peer.origin) return null;
      const verifiedEnvId = await verifyFallbackDescriptor(peer.fallbackOrigin, peer.environmentId);
      if (!verifiedEnvId) return null;
      const authed = await authenticatePeer(peer.fallbackOrigin, { force });
      if (!authed) return null;
      const registered = await Promise.resolve()
        .then(() => registerPeer({
          origin: peer.fallbackOrigin,
          previousOrigin: peer.origin,
          previousId: peer.id,
          name: peer.name,
          environmentId: verifiedEnvId,
        }))
        .catch(() => null);
      verifiedOrigins.delete(peer.origin);
      const nextPeer = {
        ...peer,
        id: registered?.id ?? peer.id,
        name: String(registered?.name || peer.name || "").replace(/\.local$/i, "").trim() || peer.name,
        origin: peer.fallbackOrigin,
        environmentId: verifiedEnvId,
        discovered: true,
      };
      try {
        const res = await fetchBotsFrom(nextPeer.origin);
        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          return null;
        }
        const body = await res.json();
        verifiedOrigins.add(nextPeer.origin);
        return { state: "ready", bots: parsePeerBots(body, nextPeer), peer: nextPeer };
      } catch {
        return null;
      }
    };

    try {
      let response = await fetchBotsFrom(peer.origin);
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel?.().catch(() => {});
        if (alreadyAuthed || peer.sameAccount !== true) return { state: "signin", bots: [] };
        const authed = await authenticatePeer(peer.origin, { force });
        if (!authed) {
          const fallbackResult = await tryFallback();
          if (fallbackResult) return fallbackResult;
          return { state: "signin", bots: [] };
        }
        response = await fetchBotsFrom(peer.origin);
      }
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        if (response.status === 401 || response.status === 403) {
          const fallbackResult = await tryFallback();
          if (fallbackResult) return fallbackResult;
        }
        return { state: response.status === 401 || response.status === 403 ? "signin" : "offline", bots: [] };
      }
      const body = await response.json();
      if (peer.sameAccount === true || peer.discovered === true) {
        verifiedOrigins.add(peer.origin);
      }
      return { state: "ready", bots: parsePeerBots(body, peer) };
    } catch {
      const fallbackResult = await tryFallback();
      if (fallbackResult) return fallbackResult;
      return { state: "offline", bots: [] };
    }
  }

  async function readLocalBots(localPeer) {
    try {
      const response = await localRequest("/api/bots?messages=4&compact=1", {
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { accept: "application/json" },
      });
      if (!response?.ok) {
        await response?.body?.cancel?.().catch(() => {});
        return { state: "offline", bots: [] };
      }
      const body = await response.json();
      return { state: "ready", bots: parsePeerBots(body, localPeer) };
    } catch {
      return { state: "offline", bots: [] };
    }
  }

  function buildSnapshot(askingOrigin = null) {
    const current = cleanOrigin(askingOrigin) ?? cleanOrigin(shownOrigin()) ?? cleanOrigin(localOrigin());
    const localOrig = cleanOrigin(localOrigin());
    const peers = [];
    let hereName = localHostName();
    let hereId = "local";
    let hereIsLocal = true;

    for (const entry of peerState.values()) {
      if (current && entry.origin === current) {
        hereName = entry.name;
        hereId = entry.id;
        hereIsLocal = entry.local === true;
        continue;
      }
      if (entry.local && current === localOrig) {
        hereName = entry.name;
        hereId = entry.id;
        hereIsLocal = true;
        continue;
      }
      peers.push({
        id: entry.id,
        name: entry.name,
        local: entry.local === true,
        state: entry.state,
        bots: entry.bots,
      });
    }

    peers.sort((a, b) => Number(b.local) - Number(a.local) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    return {
      v: 1,
      enabled: Boolean(enabled()),
      here: { id: hereId, name: hereName, local: hereIsLocal },
      peers,
    };
  }

  async function sync({ force = false } = {}) {
    if (!enabled()) {
      if (peerState.size > 0) {
        peerState.clear();
        publish();
      }
      return buildSnapshot();
    }
    if (!force && now() - lastSyncAt < FRESH_MS && peerState.size > 0) {
      return buildSnapshot();
    }
    if (syncing) return syncing;

    syncing = (async () => {
      try {
        if (!localShareEnsured || force) {
          localShareEnsured = true;
          await Promise.resolve().then(() => ensureLocalShare()).catch((error) => {
            log(`tailnet-auto-sync: local share check skipped (${error?.message ?? error})`);
          });
        }

        const localOrig = cleanOrigin(localOrigin());
        const localEntry = {
          id: "local",
          name: localHostName(),
          origin: localOrig,
          local: true,
        };

        const snapshot = await discoverPeers({ force, sameAccountOnly: true, includeSaved: true }).catch(() => ({ tailnetReady: false, peers: [] }));
        const sameAccountOrigins = new Set();
        const discoveredByOrigin = new Map();
        if (snapshot?.tailnetReady && Array.isArray(snapshot.peers)) {
          for (const discovered of snapshot.peers) {
            if (discovered?.sameAccount !== true) continue;
            const orig = cleanOrigin(discovered.origin);
            const fallback = cleanOrigin(discovered.fallbackOrigin);
            if (orig) {
              sameAccountOrigins.add(orig);
              discoveredByOrigin.set(orig, discovered);
            }
            if (fallback) {
              sameAccountOrigins.add(fallback);
              if (!discoveredByOrigin.has(fallback)) discoveredByOrigin.set(fallback, discovered);
            }
          }
        }
        const savedList = (savedPeers() ?? []).filter((saved) => {
          const orig = cleanOrigin(saved?.origin);
          return Boolean(orig && orig !== localOrig);
        });
        const savedOriginSet = new Set(savedList.map((saved) => cleanOrigin(saved.origin)));
        const targets = new Map();
        for (const saved of savedList) {
          const orig = cleanOrigin(saved.origin);
          const matched = discoveredByOrigin.get(orig);
          const fallbackOrig = cleanOrigin(matched?.fallbackOrigin);
          // If both the primary 443 origin and its :8799 fallback are saved, prefer the working fallback entry.
          if (fallbackOrig && fallbackOrig !== orig && savedOriginSet.has(fallbackOrig)) continue;
          if (targets.has(orig) || (fallbackOrig && targets.has(fallbackOrig))) continue;
          const isSameAccount = sameAccountOrigins.has(orig) || verifiedOrigins.has(orig);
          const cleanName = typeof saved.name === "string" ? saved.name.replace(/\.local$/i, "").trim() : "";
          const normalized = saved.tailnetAuto === undefined && isSameAccount
            ? await Promise.resolve().then(() => registerPeer({ origin: orig, name: cleanName || saved.name })).catch(() => saved)
            : saved;
          targets.set(orig, {
            id: normalized?.id ?? saved.id,
            name: cleanName || normalized?.name || new URL(orig).hostname,
            origin: orig,
            ...(fallbackOrig && fallbackOrig !== orig && fallbackOrig !== localOrig ? { fallbackOrigin: fallbackOrig } : {}),
            ...(matched?.environmentId ? { environmentId: matched.environmentId } : {}),
            ...(typeof matched?.os === "string" && matched.os.trim() ? { platform: matched.os.trim() } : {}),
            local: false,
            discovered: false,
            sameAccount: isSameAccount,
            alreadyAuthed: false,
          });
        }
        if (snapshot?.tailnetReady && Array.isArray(snapshot.peers)) {
          const candidates = snapshot.peers.filter((discovered) => {
            if (discovered?.status !== "ready" || discovered?.sameAccount !== true) return false;
            const orig = cleanOrigin(discovered.origin);
            const fallback = cleanOrigin(discovered.fallbackOrigin);
            return Boolean(orig && orig !== localOrig && !targets.has(orig) && (!fallback || !targets.has(fallback)));
          });
          await Promise.all(candidates.map(async (discovered) => {
            const orig = cleanOrigin(discovered.origin);
            if (!orig) return;
            const fallback = cleanOrigin(discovered.fallbackOrigin);
            const safeFallback = fallback && fallback !== localOrig ? fallback : null;
            // Only persist and sync a newly discovered peer after same-account authentication succeeds.
            const authResult = await authenticateWithFallback(orig, safeFallback, discovered.environmentId, { force });
            if (!authResult) return;
            const workingOrigin = authResult.origin;
            const cleanDiscoveredName = String(discovered.label || discovered.hostName || discovered.dnsName || "").replace(/\.local$/i, "").trim();
            const registered = await Promise.resolve()
              .then(() => registerPeer({ origin: workingOrigin, name: cleanDiscoveredName || discovered.dnsName, environmentId: authResult.environmentId ?? discovered.environmentId }))
              .catch(() => null);
            if (registered?.id) {
              targets.set(workingOrigin, {
                id: registered.id,
                name: String(registered.name || cleanDiscoveredName || discovered.hostName || "").replace(/\.local$/i, "").trim() || discovered.dnsName,
                origin: workingOrigin,
                ...(typeof discovered.os === "string" && discovered.os.trim() ? { platform: discovered.os.trim() } : {}),
                local: false,
                discovered: true,
                sameAccount: true,
                alreadyAuthed: true,
              });
            }
          }));
        }

        const nextIds = new Set(["local"]);
        const localBots = await readLocalBots(localEntry);
        peerState.set("local", {
          ...localEntry,
          state: localBots.state,
          bots: localBots.bots,
        });

        await Promise.all([...targets.values()].map(async (target) => {
          const previous = peerState.get(target.id);
          const result = await readPeerBots(target, { alreadyAuthed: target.alreadyAuthed === true, force });
          const effective = result.peer ?? target;
          if (result.peer && result.peer.origin !== target.origin) {
            targets.delete(target.origin);
            targets.set(effective.origin, effective);
          }
          if (effective.sameAccount === true || result.state === "ready" || verifiedOrigins.has(effective.origin)) {
            nextIds.add(effective.id);
            peerState.set(effective.id, {
              ...effective,
              state: result.state,
              bots: result.state === "ready" ? result.bots : (previous?.bots ?? []),
            });
          }
        }));

        const liveOrigins = new Set(targets.keys());
        for (const origin of verifiedOrigins) {
          if (!liveOrigins.has(origin)) verifiedOrigins.delete(origin);
        }

        for (const id of peerState.keys()) {
          if (!nextIds.has(id)) peerState.delete(id);
        }

        lastSyncAt = now();
        publish();
        return buildSnapshot();
      } finally {
        syncing = null;
      }
    })();

    return syncing;
  }

  function start() {
    if (timer !== null) return;
    void sync({ force: false });
    timer = setTimer(() => {
      if (enabled() && focused()) void sync({ force: false });
    }, SYNC_EVERY_MS);
    timer?.unref?.();
  }

  function stop() {
    if (timer !== null) clearTimer(timer);
    timer = null;
    clearPending();
  }

  async function openBot(peerId, botId) {
    const peer = peerState.get(peerId);
    if (!peer) return false;
    const row = peer.bots.find((bot) => bot.id === botId);
    if (!row) return false;

    const current = cleanOrigin(shownOrigin());
    if (current && current === peer.origin) {
      sendToShown("desktop-notifications:open", { botId: row.id, threadId: row.threadId }, peer.origin);
      return true;
    }

    if (!peer.local) {
      // Ensure the browser session has a valid cookie before navigating the window to the peer's origin.
      const probe = await fetchImpl(`${peer.origin}/api/auth/session`, {
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }).catch(() => null);
      const signedIn = probe?.ok ? await probe.json().then((body) => body?.kind === "session").catch(() => false) : false;
      if (signedIn && !verifiedOrigins.has(peer.origin)) {
        const authed = await authenticatePeer(peer.origin, { force: true });
        if (!authed) return false;
      } else if (!signedIn) {
        const authed = await authenticatePeer(peer.origin, { force: true });
        if (!authed) return false;
      }
    }

    clearPending();
    const mine = {
      origin: peer.origin,
      target: { botId: row.id, threadId: row.threadId },
      timer: null,
    };
    mine.timer = later(() => {
      if (pendingOpen === mine) pendingOpen = null;
    }, OPEN_WAIT_MS);
    mine.timer?.unref?.();
    pendingOpen = mine;

    try {
      await openOrigin(peer);
      return true;
    } catch {
      if (pendingOpen === mine) clearPending();
      return false;
    }
  }

  function arrived(url) {
    if (!pendingOpen) return;
    const arrivedOrigin = cleanOrigin(url) ?? cleanOrigin(shownOrigin());
    if (!arrivedOrigin || arrivedOrigin !== pendingOpen.origin) return;
    const { target, origin } = pendingOpen;
    clearPending();
    sendToShown("desktop-notifications:open", target, origin);
  }

  return {
    start,
    stop,
    sync,
    state(askingOrigin = null) {
      if (enabled() && now() - lastSyncAt >= SYNC_EVERY_MS) {
        void sync({ force: false });
      }
      return buildSnapshot(askingOrigin);
    },
    allowsOrigin,
    openBot,
    arrived,
  };
}

export function installTailnetAutoSync({ ipcMain, guard, autoSync }) {
  const originOf = (event) => cleanOrigin(event?.senderFrame?.url ?? event?.sender?.getURL?.());
  const allowed = (channel, handler) => guard((event, ...args) => {
    const origin = originOf(event);
    if (!origin || !autoSync.allowsOrigin(origin)) {
      throw new Error(`${channel} is only available on this computer or verified Tailscale peers`);
    }
    return handler(event, ...args);
  });
  ipcMain.handle("tailnet-sync:state", allowed("tailnet-sync:state", (event) => autoSync.state(originOf(event))));
  ipcMain.handle("tailnet-sync:refresh", allowed("tailnet-sync:refresh", async (event) => {
    await autoSync.sync({ force: true });
    return autoSync.state(originOf(event));
  }));
  ipcMain.handle("tailnet-sync:open-bot", allowed("tailnet-sync:open-bot", (_event, peerId, botId) => autoSync.openBot(String(peerId), String(botId))));
  if (typeof ipcMain.on === "function") {
    ipcMain.on("tailnet-sync:offered", (event) => {
      try {
        guard(() => {})(event);
        const origin = originOf(event);
        event.returnValue = Boolean(origin && autoSync.allowsOrigin(origin));
      } catch {
        event.returnValue = false;
      }
    });
  }
  return autoSync;
}

export function installDesktopTailnetAutoSync(deps) {
  const shownOrigin = () => {
    const win = deps.window();
    const page = win && !win.isDestroyed() ? win.webContents : null;
    if (!page || page.isLoadingMainFrame()) return null;
    return cleanOrigin(page.getURL());
  };

  let autoSync;
  autoSync = createTailnetAutoSync({
    discoverPeers: ({ force = false, sameAccountOnly = true, includeSaved = true } = {}) => deps.tailnetPeers.scan({ force, sameAccountOnly, includeSaved }),
    ensureLocalShare: async () => {
      if (deps.remoteClient() || !deps.policyAllowed()) return;
      if (!deps.onTailnet()) return;
      const tailscaleRoute = deps.companionSettings().routes?.tailscale;
      if (tailscaleRoute?.computers === true || tailscaleRoute?.computersOptOut === true) return;
      await deps.phoneLinkRoutes.setTailscaleComputers(true);
    },
    fetch: deps.fetch,
    localRequest: deps.localRequest,
    localHostName: deps.localHostName,
    accountEmail: deps.accountEmail,
    registerPeer: ({ origin, name, previousOrigin }) => {
      const cleanName = typeof name === "string" ? name.replace(/\.local$/i, "").trim() : name;
      let state = deps.environments();
      const stale = previousOrigin && previousOrigin !== origin
        ? state.environments.find((entry) =>
          entry.origin === previousOrigin
          && entry.kind !== "local"
          && !entry.home
          && !entry.cloud
          && !entry.team)
        : null;
      const existing = state.environments.find((entry) => entry.origin === origin);
      if (existing) {
        if (stale) {
          state = {
            ...state,
            ...(state.activeId === stale.id ? { activeId: existing.tailnetAuto === true ? "local" : existing.id } : {}),
            environments: state.environments.filter((entry) => entry !== stale),
          };
          deps.persistEnvironments(state);
        }
        const shouldMarkAuto = !existing.home && !existing.cloud && !existing.team && existing.tailnetAuto === undefined;
        if (shouldMarkAuto || (existing.tailnetAuto === true && cleanName && existing.name !== cleanName)) {
          const updated = deps.withEnvironment(state, { origin, name: cleanName || existing.name, tailnetAuto: true }, deps.randomUUID);
          const finalState = updated.activeId === existing.id ? { ...updated, activeId: "local" } : updated;
          deps.persistEnvironments(finalState);
          return finalState.environments.find((entry) => entry.origin === origin) ?? existing;
        }
        return existing;
      }
      if (stale) {
        const replaced = {
          ...stale,
          kind: "remote",
          origin,
          name: cleanName || stale.name,
          tailnetAuto: true,
        };
        const updated = {
          ...state,
          ...(state.activeId === stale.id ? { activeId: "local" } : {}),
          environments: state.environments.map((entry) => (entry === stale ? replaced : entry)),
        };
        deps.persistEnvironments(updated);
        return replaced;
      }
      const next = deps.withEnvironment(state, { origin, name: cleanName, tailnetAuto: true }, deps.randomUUID);
      deps.persistEnvironments(next);
      return next.environments.find((entry) => entry.origin === origin) ?? null;
    },
    localOrigin: deps.localOrigin,
    savedPeers: () => deps.environments().environments.filter((entry) => {
      if (entry.kind === "local" || !entry.origin || entry.cloud || entry.team || entry.home) return false;
      try {
        return /\.ts\.net$/i.test(new URL(entry.origin).hostname);
      } catch {
        return false;
      }
    }),
    shownOrigin,
    focused: () => deps.focused(),
    openOrigin: async (peer) => {
      if (peer.local) {
        await deps.switchToLocal();
        return;
      }
      const state = deps.environments();
      const existing = state.environments.find((entry) => entry.origin === peer.origin);
      if (existing) {
        deps.persistEnvironments(deps.withActive(state, existing.id));
        await deps.navigateMainWindow(peer.origin);
      } else {
        await deps.switchToId(peer.id);
      }
    },
    sendToShown: (channel, value, expectedOrigin = null) => {
      const win = deps.window();
      if (!win || win.isDestroyed()) return;
      const current = shownOrigin();
      if (!current) return;
      if (expectedOrigin && current !== cleanOrigin(expectedOrigin)) return;
      if (!autoSync.allowsOrigin(current)) return;
      win.webContents.send(channel, value);
    },
    changed: () => {
      const win = deps.window();
      if (!win || win.isDestroyed()) return;
      const current = shownOrigin();
      if (!current || !autoSync.allowsOrigin(current)) return;
      win.webContents.send("tailnet-sync:changed");
    },
    syncServerPeers: deps.syncServerPeers,
    enabled: () => !deps.remoteClient() && deps.serverReady() && deps.onTailnet() && deps.policyAllowed(),
    log: deps.log,
  });
  return installTailnetAutoSync({ ipcMain: deps.ipcMain, guard: deps.guard, autoSync });
}
