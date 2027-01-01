import { useMemo, useRef, useState } from "react";
import type { Group } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { activeLocale, t } from "@/lib/i18n";
import { botHasBlockingWait } from "@/lib/blocking-wait";
import { roomThreadSpeakerId, roomThreadWorking } from "@/lib/room-threads";
import { groupDisplayName } from "@/lib/group-name";
import { BulkSelectFilters, ThreadListFooter, deleteThreadsInBulk, useBulkSelect } from "./BulkSelectBar";
import { SidebarThreadRow, stampClock, threadRecency, useRelativeNow, useRevealedThreadRow, visibleSidebarThreads } from "./SidebarThreadRow";
import { sortSidebarThreads, useSidebarView } from "@/lib/sidebar-view";

export function GroupThreadList({ group, selected, query = "" }: { group: Group; selected: boolean; query?: string }) {
  const { bots, revealThread } = useStoreSelector((state) => ({ bots: state.bots, revealThread: state.revealThread }), sameFields);
  const dispatch = useStoreDispatch();
  const now = useRelativeNow(), threadSort = useSidebarView().threads;
  const [showAll, setShowAll] = useState(false);
  const tasks = (group.tasks ?? [{ threadId: group.threadId, title: groupDisplayName(group), createdAt: group.createdAt }]).map((task) => {
    const busy = roomThreadWorking(group, task.threadId);
    const speakerId = roomThreadSpeakerId(group, task.threadId);
    const waiting = Boolean(speakerId) && botHasBlockingWait(bots.find((bot) => bot.id === speakerId));
    return {
      ...task, busy, unread: task.unread ?? (task.threadId === group.threadId && group.unread),
      activity: waiting || (busy && task.activity === "waiting-on-you") ? "waiting-on-you" as const : undefined,
    };
  });
  const bulk = useBulkSelect();
  const visible = sortSidebarThreads(visibleSidebarThreads(tasks, group.threadId, query, [], showAll || bulk.active, [], undefined, 6, threadSort), threadSort);
  const selection = bulk.forRows(visible);
  useRevealedThreadRow(revealThread, selected ? group.threadId : null);
  const latest = useRef(group);
  latest.current = group;
  const groupId = group.id;
  const actions = useMemo(() => ({
    onSelect: (task: { threadId: string }) => {
      if (task.threadId !== latest.current.threadId) dispatch({ type: "switchGroupTask", groupId, threadId: task.threadId });
      else dispatch({ type: "select", id: groupId });
    },
    onRename: (task: { threadId: string }, title: string) => dispatch({ type: "renameGroupTask", groupId, threadId: task.threadId, title }),
    onDelete: (task: { threadId: string }) => dispatch({ type: "deleteGroupTask", groupId, threadId: task.threadId }),
    onPin: (task: { threadId: string }, pinned: boolean) => dispatch({ type: "pinGroupTask", groupId, threadId: task.threadId, pinned }),
    onArchive: (task: { threadId: string }, archivedAt: number | null) => dispatch({ type: "archiveGroupTask", groupId, threadId: task.threadId, archivedAt }),
  }), [groupId, dispatch]);
  const locale = activeLocale();
  return <div className="mb-2 space-y-0.5" role="group" aria-label={t("task.namedList", { name: groupDisplayName(group) })}>
    {bulk.active && <BulkSelectFilters rows={visible} selected={selection} now={now} onChange={bulk.setSelected} onDone={bulk.finish} />}
    {visible.map((task) => <SidebarThreadRow key={task.threadId} task={task} ownerId={group.id} current={selected && task.threadId === group.threadId}
      now={stampClock(threadRecency(task), now)} locale={locale} {...actions} selectMode={bulk.active} checked={selection.has(task.threadId)} onToggleSelect={bulk.toggle} />)}
    <ThreadListFooter bulk={bulk} rows={visible} selected={selection} total={tasks.length} canShowAll={!query && !showAll && tasks.length > visible.length} canSelect={tasks.length > 1 && !group.dm}
      onShowAll={() => setShowAll(true)} maxDeletable={tasks.length - 1} freshConversation={false} onDelete={(threadIds) => deleteThreadsInBulk({ groupId }, threadIds, dispatch)}
      onArchive={(threadIds) => threadIds.forEach((threadId) => dispatch({ type: "archiveGroupTask", groupId, threadId, archivedAt: Date.now() }))} />
  </div>;
}
