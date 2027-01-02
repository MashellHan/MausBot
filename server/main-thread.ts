import { MAIN_THREAD_TITLE } from "../shared/wire.ts";
import { UNTITLED_THREAD } from "./task-record.ts";
import { UNTITLED_TASK } from "./thread-title.ts";

interface MainThreadCandidate {
  threadId: string;
  createdAt: number;
  askedAt?: number;
  archivedAt?: number;
  routineRunId?: string;
  openedBy?: {
    botId?: string;
    threadId?: string;
    kind?: string;
  };
}

function isDelegatedSideThread(
  task: MainThreadCandidate,
  openIds: ReadonlySet<string>,
  botId?: string,
): boolean {
  const opener = task.openedBy;
  if (!opener) return false;
  if (opener.kind === "work") return true;
  if (botId && opener.botId === botId) return true;
  return Boolean(opener.threadId && opener.threadId !== task.threadId && openIds.has(opener.threadId));
}

export function oldestThread(tasks: readonly MainThreadCandidate[]): string | undefined {
  const visible = tasks.filter((task) => !task.routineRunId);
  const open = visible.filter((task) => task.archivedAt === undefined);
  return (open.length ? open : visible).reduce<MainThreadCandidate | undefined>(
    (oldest, task) => (!oldest || task.createdAt < oldest.createdAt ? task : oldest), undefined,
  )?.threadId;
}

export function wasOldestThread(tasks: readonly MainThreadCandidate[], threadId: string): boolean {
  const saved = tasks.find((task) => task.threadId === threadId && !task.routineRunId);
  return saved !== undefined && !tasks.some((task) => !task.routineRunId && task.archivedAt === undefined && task.createdAt < saved.createdAt);
}

/** The thread a bot opens to when threads are hidden: the one the person chose (while it is open), else the open
 * primary thread they last wrote in (excluding bot-spawned child and delegated work threads while a primary open
 * thread exists), else the selected one, else the oldest. */
export function mainThread(
  tasks: readonly MainThreadCandidate[],
  selectedId?: string,
  chosenId?: string,
  botId?: string,
): string | undefined {
  const open = tasks.filter((task) => !task.routineRunId && task.archivedAt === undefined);
  if (chosenId && open.some((task) => task.threadId === chosenId)) return chosenId;
  const openIds = new Set(open.map((task) => task.threadId));
  const primary = open.filter((task) => !isDelegatedSideThread(task, openIds, botId));
  const pool = primary.length > 0 ? primary : open;
  const asked = pool.reduce<MainThreadCandidate | undefined>(
    (latest, task) => ((task.askedAt ?? -1) > (latest?.askedAt ?? -1) ? task : latest), undefined,
  );
  return asked?.threadId ?? pool.find((task) => task.threadId === selectedId)?.threadId ?? oldestThread(pool.length > 0 ? pool : tasks);
}

interface TitledThread {
  threadId: string;
  title: string;
  titleMode?: "automatic" | "manual";
  titleFromFirstMessage?: true;
}

/** Clients see the main thread as MAIN_THREAD_TITLE until a person names it, never its first message or a generated title.
 * A title from before titleMode existed counts as a person's unless it is the factory one or came from the first message. */
export function withMainThreadTitle<T extends TitledThread>(tasks: T[], mainThreadId: string | undefined): T[] {
  const automatic = (task: T) => task.titleMode === "automatic" || (task.titleMode === undefined && (task.titleFromFirstMessage === true || task.title === UNTITLED_THREAD || task.title === UNTITLED_TASK));
  return tasks.map((task) => (task.threadId === mainThreadId && automatic(task) ? { ...task, title: MAIN_THREAD_TITLE } : task));
}

/** A bot's main thread stays outside folders: strip any legacy projectId before sending tasks to clients. */
export function withoutMainThreadFolder<T extends { threadId: string; projectId?: string }>(tasks: T[], mainThreadId: string | undefined): T[] {
  return tasks.map((task) => {
    if (task.threadId !== mainThreadId || task.projectId === undefined) return task;
    const { projectId: _projectId, ...rest } = task;
    return rest as T;
  });
}
