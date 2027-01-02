import { popoutAddress } from "./chat-popout";

export interface ThreadRefAddress {
  threadId: string;
  botId?: string;
}

const THREAD_URL_PREFIX = "openmausbot://thread/";
const BOT_URL_PREFIX = "openmausbot://bot/";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_LIMIT = 256;

const plainId = (value: string): string | null => {
  // oxlint-disable-next-line no-control-regex -- a thread id never carries control characters
  if (!value || value.length > ID_LIMIT || /[\u0000-\u001f]/.test(value)) return null;
  return value;
};

// DNS caps a host name at 253 characters; the port is checked apart from it.
const HOST_LIMIT = 253;

const linkServer = (value: string): string | null => {
  const host = value.replace(/:\d{1,5}$/, "");
  // oxlint-disable-next-line no-control-regex -- a host never carries C0, DEL or C1 control characters
  if (!host || host.length > HOST_LIMIT || /[\u0000-\u001f\u007f-\u009f]/.test(value)) return null;
  return value;
};

/** `server` names the computer the chat lives on (`&server=<host>`), so a phone with several saved servers opens it there. */
export function threadRefUrl(ref: { botId: string; threadId: string }, server?: string | null): string {
  return THREAD_URL_PREFIX + encodeURIComponent(ref.threadId) + "?bot=" + encodeURIComponent(ref.botId) + (server ? "&server=" + encodeURIComponent(server) : "");
}

/** A chat link's `server=` part for this server's public address: its host, with the port when it isn't the default. */
export function threadLinkServer(publicUrl: string): string | null {
  try {
    const url = new URL(publicUrl);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && url.host ? url.host : null;
  } catch {
    return null;
  }
}

export function threadWebRefUrl(ref: { botId: string; threadId: string }, base: string): string | null {
  try {
    const url = new URL(base);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    url.search = "";
    url.hash = "";
    url.searchParams.set("thread", ref.threadId);
    url.searchParams.set("bot", ref.botId);
    return url.href;
  } catch {
    return null;
  }
}

/** `?thread=<threadId>&bot=<botId>` on the web app's address: a chat link that works outside the app. A chat's own window
 * keeps its address, so a reload finds the same chat. */
export function takeThreadLinkFromLocation(): string | null {
  const location = window.location;
  if (!location) return null;
  const params = new URLSearchParams(location.search);
  const thread = params.get("thread");
  if (thread === null) return null;
  const bot = params.get("bot");
  if (!popoutAddress()) {
    params.delete("thread");
    params.delete("bot");
  }
  const search = params.toString();
  window.history.replaceState(null, "", location.pathname + (search ? `?${search}` : "") + location.hash);
  return THREAD_URL_PREFIX + encodeURIComponent(thread) + (bot === null ? "" : "?bot=" + encodeURIComponent(bot));
}

export interface PwaNotificationTarget {
  botId?: string;
  threadId?: string;
  groupId?: string;
  notificationId?: string;
}

/** Reads PWA Web Push deep-link params (`?bot=...&thread=...&group=...`) and strips them from the URL. */
export function takePwaNotificationTargetFromLocation(): PwaNotificationTarget | null {
  if (typeof window === "undefined") return null;
  const location = window.location;
  if (!location) return null;
  const params = new URLSearchParams(location.search);
  const rawBot = params.get("bot");
  const rawThread = params.get("thread");
  const rawGroup = params.get("group");
  const rawNotif = params.get("notificationId");
  if (rawBot === null && rawThread === null && rawGroup === null && rawNotif === null) return null;
  params.delete("bot");
  params.delete("thread");
  params.delete("group");
  params.delete("notificationId");
  const search = params.toString();
  window.history?.replaceState?.(null, "", location.pathname + (search ? `?${search}` : "") + location.hash);
  const botId = rawBot ? (plainId(rawBot) ?? undefined) : undefined;
  const threadId = rawThread ? (plainId(rawThread) ?? undefined) : undefined;
  const groupId = rawGroup ? (plainId(rawGroup) ?? undefined) : undefined;
  const notificationId = rawNotif ? (plainId(rawNotif) ?? undefined) : undefined;
  if (!botId && !threadId && !groupId) return null;
  return {
    ...(botId ? { botId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(groupId ? { groupId } : {}),
    ...(notificationId ? { notificationId } : {}),
  };
}

export function parseThreadRefUrl(value: string): ThreadRefAddress | null {
  const raw = value.trim();
  if (!raw.toLowerCase().startsWith(THREAD_URL_PREFIX)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password || url.port || url.hash) return null;
  if (url.hostname.toLowerCase() !== "thread") return null;
  let threadId: string;
  try {
    threadId = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return null;
  }
  if (!threadId || threadId.includes("/") || url.pathname.slice(1) !== encodeURIComponent(threadId)) return null;
  const keys = [...url.searchParams.keys()];
  if (keys.some((key) => key !== "bot" && key !== "server") || new Set(keys).size !== keys.length) return null;
  const bot = url.searchParams.get("bot");
  const server = url.searchParams.get("server");
  if ((bot !== null && !bot) || (server !== null && !linkServer(server))) return null;
  const thread = plainId(threadId);
  const owner = bot === null ? undefined : plainId(bot);
  if (!thread || owner === null) return null;
  return owner ? { threadId: thread, botId: owner } : { threadId: thread };
}

export function parseBotRefUrl(value: string): { botId: string } | null {
  const raw = value.trim();
  if (!raw.toLowerCase().startsWith(BOT_URL_PREFIX)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password || url.port || url.hash) return null;
  if (url.hostname.toLowerCase() !== "bot") return null;
  if ([...url.searchParams.keys()].length) return null;
  let botId: string;
  try {
    botId = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return null;
  }
  if (!botId || botId.includes("/") || url.pathname.slice(1) !== encodeURIComponent(botId)) return null;
  const bot = plainId(botId);
  return bot ? { botId: bot } : null;
}

/** Even a link that fails strict parsing must never reach the shell as an external link. */
export function looksLikeThreadRefUrl(value: string): boolean {
  return value.trim().toLowerCase().startsWith(THREAD_URL_PREFIX);
}

export function isThreadUuid(value: string): boolean {
  return UUID.test(value.trim());
}
