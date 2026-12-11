// Synced bots from other same-account computers on Tailscale, shown directly in the sidebar.
// Clicking any bot opens it seamlessly on the machine where it runs without manual pairing codes.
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
import { AvatarActivityDot, WorkingActivityIcon, rowSurface } from "./SidebarRowMarkers";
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
  const simpleRow = simple && !iconOnly;
  const waiting = Boolean(row.waiting);
  const working = !waiting && Boolean(row.working);
  const unread = Boolean(row.unread);
  const line = waiting
    ? t("sidebar.preview.waiting")
    : working
      ? t("sidebar.preview.working")
      : row.preview || row.title || "";
  const hostNote = t("tailnetSync.runsOn", { name: row.peerName });
  const label = [row.name, hostNote, line, unread ? t("task.unread") : ""].filter(Boolean).join(" · ");
  const avatarSize = iconOnly ? 36 : simpleRow ? 42 : 44;
  return (
    <button
      type="button"
      data-tailnet-bot={syncedBotKey(row.peerId, row.id)}
      data-tailnet-peer={row.peerId}
      title={iconOnly ? label : undefined}
      aria-label={label}
      onClick={() => openTailnetSyncedBot(row.peerId, row.id)}
      className={cn(
        "group relative flex w-full items-center rounded-xl text-left transition-colors duration-150 hover:bg-raised/50",
        SIMPLE_ROW_FOCUS,
        iconOnly
          ? "h-[54px] justify-center"
          : simpleRow
            ? cn("gap-2 rounded-[8px] py-2 pl-2 pr-2 max-md:gap-3 md:h-[54px] md:py-0", rowSurface(false))
            : "gap-3 py-2 pl-2.5 pr-3",
        dim && "opacity-60",
      )}
    >
      <span className={cn("relative flex shrink-0", simpleRow && "-m-[3px]")}>
        <BotAvatar bot={avatarOf(row)} state={working ? "working" : "idle"} size={avatarSize} motion="none" animated={working} />
        {simpleRow && <AvatarActivityDot activity={working ? "working" : null} />}
        {!simpleRow && (waiting || working) && (
          <span
            aria-hidden="true"
            className={cn(
              "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border-2 border-panel",
              waiting ? "bg-warning" : "bg-success",
            )}
          />
        )}
      </span>
      {!iconOnly && (
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline justify-between gap-2">
            <span dir="auto" className={cn("truncate text-ink", simpleRow ? "text-[14px] font-medium leading-5" : "text-[15px] font-semibold leading-5")}>
              {row.name}
            </span>
            {simpleRow && (unread || waiting) && <span aria-hidden="true" data-testid={waiting ? "waiting-dot" : "unread-dot"} className={cn("size-2 shrink-0 self-center rounded-full", waiting ? "bg-warning" : "bg-accent")} />}
          </span>
          {line && (
            <span className={cn("flex min-w-0 items-center gap-1.5 truncate text-[13px] leading-[18px]", waiting ? (simpleRow ? "text-warning" : "font-semibold text-warning") : "text-ink-secondary")}>
              {working && <WorkingActivityIcon size={12} />}
              <span dir="auto" className="min-w-0 truncate">{line}</span>
            </span>
          )}
        </span>
      )}
      {!iconOnly && !simpleRow && unread && <span aria-hidden="true" data-testid="unread-dot" className="size-2 shrink-0 rounded-full bg-accent" />}
    </button>
  );
}

function SyncedPeerGroup({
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
  const rows = matchingSyncedRows(peer.bots, query);
  const statusLine = peerStateLine(peer);
  if (!rows.length && (query.trim() || !statusLine)) return null;
  return (
    <div data-tailnet-sync-peer={peer.id} data-tailnet-sync-state={peer.state} className="flex flex-col gap-0.5">
      {statusLine && !iconOnly && (
        <p role="status" data-tailnet-sync-status="" className="px-2 py-1 text-[12px] leading-4 text-ink-secondary">
          {statusLine}
        </p>
      )}
      {rows.map((row) => (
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
        <SyncedPeerGroup key={peer.id} peer={peer} query={query} iconOnly={iconOnly} simple={simple} />
      ))}
    </>
  );
}
