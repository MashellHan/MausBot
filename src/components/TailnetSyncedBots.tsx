// Synced bots from other same-account computers on Tailscale, shown directly in the sidebar.
// Clicking any bot opens it seamlessly on the machine where it runs without manual pairing codes.
import { useState } from "react";
import { Laptop } from "lucide-react";
import { BOT_BODY_IDS, type BotBodyId } from "../../shared/bot-body";
import { MASCOT_FACE_COLORS, type MascotFaceColor } from "../../shared/bot-avatar";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { MAUS_COLOR_NAMES, type MausColor } from "@/lib/mascot";
import { useSidebarDensity } from "@/lib/sidebar-preferences";
import {
  matchingSyncedRows,
  openTailnetSyncedBot,
  syncedBotKey,
  useTailnetAutoSync,
  type TailnetSyncedBotRow,
  type TailnetSyncedPeer,
} from "@/lib/tailnet-auto-sync";
import { BotAvatar } from "./Avatar";
import { SidebarSectionHeader } from "./SidebarSectionHeader";
import { SIMPLE_ROW_FOCUS } from "./SidebarSimpleTop";

function avatarOf(row: TailnetSyncedBotRow) {
  const color = (MAUS_COLOR_NAMES as readonly string[]).includes(row.color ?? "") ? (row.color as MausColor) : "green";
  const body = (BOT_BODY_IDS as readonly string[]).includes(row.mascotBody ?? "") ? (row.mascotBody as BotBodyId) : null;
  const face = (MASCOT_FACE_COLORS as readonly string[]).includes(row.mascotFaceColor ?? "") ? (row.mascotFaceColor as MascotFaceColor) : null;
  return { name: row.name, color, mascotBody: body, mascotFaceColor: face };
}

function peerStateLine(peer: TailnetSyncedPeer): string | null {
  if (peer.state === "offline") return t("tailnetSync.peerOffline", { name: peer.name });
  if (peer.state === "signin") return t("tailnetSync.peerNeedsAuth", { name: peer.name });
  return null;
}

function SyncedPeerBotRow({
  row,
  dim,
  iconOnly,
  simple,
}: {
  row: TailnetSyncedBotRow;
  dim: boolean;
  iconOnly: boolean;
  simple: boolean;
}) {
  const line = row.waiting ? t("sidebar.preview.waiting") : row.working ? t("sidebar.preview.working") : row.title ?? "";
  const hostNote = t("tailnetSync.runsOn", { name: row.peerName });
  const label = [row.name, hostNote, line, row.unread ? t("task.unread") : ""].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      data-tailnet-bot={syncedBotKey(row.peerId, row.id)}
      data-tailnet-peer={row.peerId}
      title={iconOnly ? label : undefined}
      aria-label={label}
      onClick={() => openTailnetSyncedBot(row.peerId, row.id)}
      className={cn(
        "flex w-full items-center rounded-xl text-left transition-colors duration-150 hover:bg-raised/50",
        SIMPLE_ROW_FOCUS,
        iconOnly ? "justify-center px-1 py-1.5" : simple ? "gap-2 rounded-[8px] px-2 py-2" : "gap-3 py-2 pl-2.5 pr-3",
        dim && "opacity-60",
      )}
    >
      <span className="relative flex shrink-0">
        <BotAvatar bot={avatarOf(row)} state="idle" size={iconOnly || !simple ? 44 : 36} motion="none" animated={false} />
        {iconOnly && (
          <span className="absolute -bottom-0.5 -left-0.5 flex size-[18px] items-center justify-center rounded-full border-2 border-panel bg-panel text-ink-secondary">
            <Laptop size={10} aria-hidden="true" />
          </span>
        )}
        {(row.waiting || row.working) && (
          <span
            aria-hidden="true"
            className={cn(
              "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border-2 border-panel",
              row.waiting ? "bg-warning" : "bg-success",
            )}
          />
        )}
      </span>
      {!iconOnly && (
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1.5">
            <span dir="auto" className={cn("truncate text-ink", simple ? "text-[14px] font-medium leading-5" : "text-[15px] font-semibold leading-5")}>
              {row.name}
            </span>
            <Laptop size={12} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
          </span>
          {line && (
            <span dir="auto" className={cn("truncate text-[13px] leading-[18px]", row.waiting ? "text-warning" : "text-ink-secondary")}>
              {line}
            </span>
          )}
        </span>
      )}
      {!iconOnly && row.unread && <span aria-hidden="true" data-testid="unread-dot" className="size-2 shrink-0 rounded-full bg-accent" />}
    </button>
  );
}

function SyncedPeerSection({
  peer,
  query,
  iconOnly,
  simple,
}: {
  peer: TailnetSyncedPeer;
  query: string;
  iconOnly: boolean;
  simple: boolean;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const rows = matchingSyncedRows(peer.bots, query);
  const statusLine = peerStateLine(peer);
  if (!rows.length && (query.trim() || !statusLine)) return null;
  const heading = t("tailnetSync.sectionHeading", { name: peer.name });
  return (
    <div data-tailnet-sync-peer={peer.id} data-tailnet-sync-state={peer.state} className={cn("flex flex-col gap-0.5", !iconOnly && "pt-3")}>
      {!iconOnly && (
        <SidebarSectionHeader
          name={heading}
          line={simple}
          collapsed={collapsed}
          onToggle={() => setCollapsed((was) => !was)}
          reorderable={false}
          dragging={false}
        />
      )}
      {statusLine && !iconOnly && (
        <p role="status" data-tailnet-sync-status="" className="px-2 pb-1 text-[12px] leading-4 text-ink-secondary">
          {statusLine}
        </p>
      )}
      {!collapsed &&
        rows.map((row) => (
          <SyncedPeerBotRow
            key={syncedBotKey(row.peerId, row.id)}
            row={row}
            dim={peer.state !== "ready"}
            iconOnly={iconOnly}
            simple={simple}
          />
        ))}
    </div>
  );
}

export function TailnetSyncedBots({ query = "" }: { query?: string }) {
  const sync = useTailnetAutoSync();
  const density = useSidebarDensity();
  const simple = !useAdvancedMode();
  if (!sync?.enabled || sync.peers.length === 0) return null;
  const iconOnly = density === "icons";
  return (
    <>
      {sync.peers.map((peer) => (
        <SyncedPeerSection key={peer.id} peer={peer} query={query} iconOnly={iconOnly} simple={simple} />
      ))}
    </>
  );
}
