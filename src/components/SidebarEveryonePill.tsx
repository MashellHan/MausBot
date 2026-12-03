import { useRef, type CSSProperties } from "react";
import { Users } from "lucide-react";

import { cn } from "@/lib/cn";
import { ensureDefaultGroup } from "@/lib/department-api";
import { t } from "@/lib/i18n";
import type { Bot, Group } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { hasTeamHubStandIn } from "./DefaultGroupRow";

export function SidebarEveryonePill({
  group,
  standIn,
  bots,
  sections,
  onMenu,
  onOpened,
  style,
}: {
  group: Group | undefined;
  standIn: boolean;
  bots: readonly Bot[];
  sections?: readonly string[];
  onMenu: (menu: { groupId: string; x: number; y: number }) => void;
  onOpened?: () => void;
  style?: CSSProperties;
}) {
  const dispatch = useStoreDispatch();
  const opening = useRef(false);
  const selected = useStoreSelector((s) => Boolean(group) && s.activeView === "chat" && s.selectedId === group!.id);
  const showStandIn = !group && standIn && hasTeamHubStandIn(bots, sections);
  if (!group && !showStandIn) return null;

  const label = group ? group.name : t("team.defaultGroup.teamHub");
  const unread = Boolean(group?.unread);

  const open = () => {
    if (group) {
      dispatch({ type: "select", id: group.id });
      onOpened?.();
      return;
    }
    if (opening.current) return;
    opening.current = true;
    void ensureDefaultGroup({ kind: "team" })
      .then(({ group: created }) => {
        dispatch({ type: "groupPatched", group: created });
        dispatch({ type: "select", id: created.id });
        onOpened?.();
      })
      .catch((error) => {
        dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => {
        opening.current = false;
      });
  };

  return (
    <button
      type="button"
      data-sidebar-everyone-pill={group ? group.id : "standin"}
      aria-label={unread ? `${label} · ${t("task.unread")}` : label}
      aria-current={selected ? "page" : undefined}
      title={label}
      style={style}
      onClick={open}
      onContextMenu={(event) => {
        event.preventDefault();
        if (group) onMenu({ groupId: group.id, x: event.clientX, y: event.clientY });
      }}
      onKeyDown={(event) => {
        if (!group || (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))) return;
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        onMenu({ groupId: group.id, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
      }}
      className={cn(
        "relative flex h-10 min-w-0 max-w-[144px] shrink items-center justify-center gap-1.5 rounded-full border border-hairline bg-card px-3 text-[13px] font-medium leading-[18px] text-ink transition-[transform,background-color] duration-100 motion-reduce:transition-none hover:bg-raised active:scale-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
        selected && "bg-raised text-ink",
      )}
    >
      <Users size={15} aria-hidden="true" className="shrink-0 text-ink-secondary" />
      <span className="min-w-0 truncate">{label}</span>
      {unread && (
        <span
          aria-hidden="true"
          data-everyone-unread=""
          className="size-2 shrink-0 rounded-full bg-accent"
        />
      )}
    </button>
  );
}
