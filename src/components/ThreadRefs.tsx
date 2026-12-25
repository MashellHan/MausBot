import { groupDisplayName } from "@/lib/group-name";
import { MentionText } from "./MentionText";
import { LINK_CLASS } from "./ChatLinks";
import type { MentionPeer } from "@/lib/mentions";
import { createContext, Fragment, useContext, useMemo, type ReactNode } from "react";
import { botOpensTo, openBot, openThread, type Action, type AppState, type Bot, type Group, type ThreadTarget } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { useShowThreads } from "@/lib/thread-preferences";
import { useStoreRef } from "@/state/store-ref";
import { t } from "@/lib/i18n";
import { parseBotRefUrl, parseThreadRefUrl, resolveThreadRefAddress, splitThreadRefsForDisplay, type ThreadRefCandidate } from "@/lib/thread-refs";

export interface ThreadRefsValue {
  threads: ThreadRefCandidate[];
  currentBotId?: string;
}

export const ThreadRefsContext = createContext<ThreadRefsValue>({ threads: [] });

export function useThreadRefs(): ThreadRefsValue {
  return useContext(ThreadRefsContext);
}

export function collectThreadRefs(
  bots: ReadonlyArray<Pick<Bot, "id" | "name" | "tasks">>,
  groups: ReadonlyArray<Pick<Group, "id" | "name" | "tasks" | "dm" | "defaultKind">>,
): ThreadRefCandidate[] {
  const refs: ThreadRefCandidate[] = [];
  for (const bot of bots) {
    for (const task of bot.tasks ?? []) {
      refs.push({ botId: bot.id, botName: bot.name, threadId: task.threadId, title: task.title, activeAt: task.createdAt });
    }
  }
  for (const group of groups) {
    if (group.dm) continue;
    for (const task of group.tasks ?? []) {
      refs.push({ botId: group.id, botName: groupDisplayName(group), threadId: task.threadId, title: task.title, activeAt: task.createdAt });
    }
  }
  return refs;
}

interface OwnerRefSlice {
  id: string;
  name: string;
  tasks: ReadonlyArray<{ threadId: string; title: string; createdAt?: number }> | undefined;
  refs: ThreadRefCandidate[];
}

const botSliceCache = new WeakMap<object, OwnerRefSlice>();
const groupSliceCache = new WeakMap<object, OwnerRefSlice>();

function sameTaskRefs(
  a: ReadonlyArray<{ threadId: string; title: string; createdAt?: number }> | undefined,
  b: ReadonlyArray<{ threadId: string; title: string; createdAt?: number }> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (left === right) continue;
    if (left.threadId !== right.threadId || left.title !== right.title || left.createdAt !== right.createdAt) return false;
  }
  return true;
}

function ownerSlicesMatch(a: readonly OwnerRefSlice[], b: readonly OwnerRefSlice[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (left === right) continue;
    if (left.id !== right.id || left.name !== right.name || !sameTaskRefs(left.tasks, right.tasks)) return false;
  }
  return true;
}

function sliceForBot(bot: Pick<Bot, "id" | "name" | "tasks">): OwnerRefSlice {
  const cached = botSliceCache.get(bot);
  if (cached) return cached;
  const refs: ThreadRefCandidate[] = [];
  for (const task of bot.tasks ?? []) {
    refs.push({ botId: bot.id, botName: bot.name, threadId: task.threadId, title: task.title, activeAt: task.createdAt });
  }
  const slice: OwnerRefSlice = { id: bot.id, name: bot.name, tasks: bot.tasks, refs };
  botSliceCache.set(bot, slice);
  return slice;
}

function sliceForGroup(group: Pick<Group, "id" | "name" | "tasks" | "dm" | "defaultKind">): OwnerRefSlice {
  const cached = groupSliceCache.get(group);
  if (cached) return cached;
  const name = groupDisplayName(group);
  const refs: ThreadRefCandidate[] = [];
  for (const task of group.tasks ?? []) {
    refs.push({ botId: group.id, botName: name, threadId: task.threadId, title: task.title, activeAt: task.createdAt });
  }
  const slice: OwnerRefSlice = { id: group.id, name, tasks: group.tasks, refs };
  groupSliceCache.set(group, slice);
  return slice;
}

interface ThreadRefsSelection {
  bots: AppState["bots"];
  groups: AppState["groups"];
  botSlices: OwnerRefSlice[];
  groupSlices: OwnerRefSlice[];
  threads: ThreadRefCandidate[];
}

function buildThreadRefsSelection(state: AppState): ThreadRefsSelection {
  const botSlices: OwnerRefSlice[] = [];
  for (const bot of state.bots) botSlices.push(sliceForBot(bot));
  const groupSlices: OwnerRefSlice[] = [];
  for (const group of state.groups) {
    if (!group.dm) groupSlices.push(sliceForGroup(group));
  }
  const threads: ThreadRefCandidate[] = [];
  for (const slice of botSlices) threads.push(...slice.refs);
  for (const slice of groupSlices) threads.push(...slice.refs);
  return { bots: state.bots, groups: state.groups, botSlices, groupSlices, threads };
}

function sameThreadRefsSelection(a: ThreadRefsSelection, b: ThreadRefsSelection): boolean {
  if (a.bots === b.bots && a.groups === b.groups) return true;
  return ownerSlicesMatch(a.botSlices, b.botSlices) && ownerSlicesMatch(a.groupSlices, b.groupSlices);
}

export function ThreadRefsProvider({ children }: { children: ReactNode }) {
  const { threads } = useStoreSelector(buildThreadRefsSelection, sameThreadRefsSelection);
  const currentBotId = useStoreSelector((state) => state.selectedId);
  const value = useMemo(() => ({ threads, currentBotId }), [threads, currentBotId]);
  return <ThreadRefsContext.Provider value={value}>{children}</ThreadRefsContext.Provider>;
}

export interface ThreadLinkTarget extends ThreadTarget {
  title: string;
  botName: string;
}

export function ThreadLink({ target, ambiguous, children }: { target: ThreadLinkTarget; ambiguous: boolean; children?: ReactNode }) {
  const store = useStoreRef();
  const showThreads = useShowThreads();
  return (
    <button
      type="button"
      data-thread-link={target.threadId}
      onClick={() => openThread(store.dispatch, target, store.state(), showThreads)}
      title={ambiguous ? t("chat.openThreadOn", { title: target.title, name: target.botName }) : t("chat.openThread", { title: target.title })}
      className="inline break-words text-start text-accent underline decoration-accent/40 hover:decoration-accent"
    >
      {children}
    </button>
  );
}

/** Security: a link from outside the app only navigates. */
export function openChatLink(dispatch: (action: Action) => void, link: string, state: AppState, threadsShown: boolean): boolean {
  const openOwner = (id: string) => {
    const bot = state.bots.find((candidate) => candidate.id === id);
    if (bot) {
      openBot(dispatch, bot, threadsShown);
      return { name: bot.name, threadId: botOpensTo(bot, threadsShown) };
    }
    const room = state.groups.find((group) => group.id === id && !group.dm);
    if (room) dispatch({ type: "select", id: room.id });
    return room && { name: room.name, threadId: room.threadId };
  };
  const ownerAddress = parseBotRefUrl(link);
  if (ownerAddress) {
    const owner = openOwner(ownerAddress.botId);
    if (owner) {
      if (owner.threadId) dispatch({ type: "revealThread", threadId: owner.threadId });
      return true;
    }
    showLinkNotice(dispatch, state, { kind: "bot-gone", botName: null });
    return false;
  }
  const address = parseThreadRefUrl(link);
  const ref = address ? resolveThreadRefAddress(collectThreadRefs(state.bots, state.groups), address) : null;
  if (ref) return openThread(dispatch, ref, state, threadsShown);
  const owner = address?.botId ? openOwner(address.botId) : undefined;
  if (owner) {
    dispatch({ type: "notice", notice: { kind: "thread-gone", botName: owner.name } });
  } else {
    showLinkNotice(dispatch, state, { kind: "thread-gone", botName: null });
  }
  return false;
}

function showLinkNotice(dispatch: (action: Action) => void, state: AppState, notice: NonNullable<AppState["notice"]>) {
  if (state.activeView !== "chat" && state.selectedId) dispatch({ type: "select", id: state.selectedId });
  dispatch({ type: "notice", notice });
}

export function threadLinkFromProps(props: Record<string, unknown>): { target: ThreadLinkTarget; ambiguous: boolean } | null {
  const threadId = props["data-thread-id"];
  if (typeof threadId !== "string") return null;
  const text = (key: string) => {
    const value = props[key];
    return typeof value === "string" ? value : "";
  };
  return {
    target: { threadId, botId: text("data-thread-bot"), title: text("data-thread-title"), botName: text("data-thread-bot-name") },
    ambiguous: props["data-thread-ambiguous"] === "true",
  };
}

export function ThreadRefText({ text, peers, everyone = false }: {
  text: string; peers?: readonly MentionPeer[]; everyone?: boolean;
}) {
  const { threads, currentBotId } = useThreadRefs();
  const spans = useMemo(() => splitThreadRefsForDisplay(text, threads, currentBotId), [text, threads, currentBotId]);
  const plain = (run: string, key: number) =>
    peers ? <MentionText key={key} text={run} peers={peers} everyone={everyone} /> : <Fragment key={key}>{run}</Fragment>;
  if (!spans.some((span) => span.ref || span.href)) return plain(text, 0);
  return (
    <>
      {spans.map((span, index) => (span.ref
        ? <ThreadLink key={index} target={span.ref} ambiguous={span.ref.ambiguous}>{span.text}</ThreadLink>
        : span.href
          ? <a key={index} href={span.href} target="_blank" rel="noreferrer" dir="auto" title={span.href} className={LINK_CLASS}>{span.text}</a>
          : plain(span.text, index)))}
    </>
  );
}
