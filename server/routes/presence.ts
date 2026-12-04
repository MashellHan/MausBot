import { validZone } from "../host/check-plan.ts";
import type { PresenceAnswer } from "../host/brief.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface PresenceRouteDeps {
  isOwner(auth: RequestAuth): boolean;
  /** Devices allowed to report focused threads for push suppression (defaults to owner or team member). */
  canFocus?(auth: RequestAuth): boolean;
  active(source: "desktop" | "phone", timeZone?: string, language?: string): Promise<PresenceAnswer>;
  /** A Team Cloud: every member's arrival counts, for their own brief, in the language their app shows. */
  member?(auth: RequestAuth, language?: string): PresenceAnswer;
  /** The language the app of a ping that counts shows (the owner's, or a member's), for the lines the server writes for
   * that person (host/person-languages.ts). */
  heard?(auth: RequestAuth, language: string): void;
  /** The conversation open in the app while a person who counts was active (the owner, or on a Team Cloud any
   * member): it is the one in front of them. */
  sawChat?(auth: RequestAuth, threadId: string, typing: boolean): void;
  /** The threads currently focused on screen for this device, or empty when blurred/backgrounded/away from chat. */
  setFocus?(auth: RequestAuth, threadIds: string[]): void;
}

const IANA_ZONE = /^(?:UTC|[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+)$/;
const LANGUAGE_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/i;
const THREAD_ID = /^[\w-]{1,100}$/;
const MAX_FOCUSED_THREADS = 2;

function validFocusedThreads(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const valid: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && THREAD_ID.test(item) && !valid.includes(item)) {
      valid.push(item);
      if (valid.length >= MAX_FOCUSED_THREADS) break;
    }
  }
  return valid;
}

/** POST /api/presence/active {source, timeZone, language, threadId, typing, focusedThreadIds, focusOnly}: the person
 * opened or used the app, or updated which conversation threads are currently focused on screen. */
export function createPresenceRoutes(deps: PresenceRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (method !== "POST" || path !== "/api/presence/active") return PASS;
    const body: unknown = await readBody(req, 4096);
    const given = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
    const counts = Boolean(deps.member) || deps.isOwner(auth);
    const focusAllowed = deps.canFocus ? deps.canFocus(auth) : counts;
    const hasFocusedArray = Array.isArray(given.focusedThreadIds);
    const focusedThreads = hasFocusedArray ? validFocusedThreads(given.focusedThreadIds) : null;
    const validThreadId = typeof given.threadId === "string" && THREAD_ID.test(given.threadId) ? given.threadId : null;
    if (focusAllowed) {
      if (focusedThreads !== null) deps.setFocus?.(auth, focusedThreads);
      else if (given.threadId === null) deps.setFocus?.(auth, []);
      else if (validThreadId) deps.setFocus?.(auth, [validThreadId]);
    }
    if (given.focusOnly === true) return json(res, 200, { ok: true });
    const source = given.source === "phone" ? "phone" : "desktop";
    const timeZone = typeof given.timeZone === "string" && given.timeZone.length <= 128 && IANA_ZONE.test(given.timeZone) ? validZone(given.timeZone) : undefined;
    const language = typeof given.language === "string" && LANGUAGE_TAG.test(given.language) ? given.language.toLowerCase() : undefined;
    if (language && counts) deps.heard?.(auth, language);
    if (counts && validThreadId) deps.sawChat?.(auth, validThreadId, given.typing === true);
    if (deps.member) return json(res, 200, { ok: true, ...deps.member(auth, language) });
    // A guest's activation is not the person's: answered, never recorded.
    if (!deps.isOwner(auth)) return json(res, 200, { ok: true, returned: false });
    return json(res, 200, { ok: true, ...(await deps.active(source, timeZone, language)) });
  };
}
