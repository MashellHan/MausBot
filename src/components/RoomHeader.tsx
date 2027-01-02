import { RoomBrowsers } from "./RoomBrowsers";
import { groupDisplayName } from "@/lib/group-name";
import type { ReactNode, RefObject } from "react";
import { ChevronRight, Monitor, Pause, Plus, Search } from "lucide-react";

import { cn } from "@/lib/cn";
import { rememberComputerPanelOpen } from "@/lib/computer-panel-focus";
import { roomContextWarnings } from "@/lib/context-warning";
import { effectiveDefaultResponder, jevRoomRoutingOn } from "@/lib/group-routing";
import { t } from "@/lib/i18n";
import { normalizeState } from "@/lib/mascot";
import { effectivePlace, liveScreenTool, placeLabelKey } from "@/lib/place";
import { useLiveToolIds } from "@/hooks/use-live-tool-ids";
import { toolStepLabel } from "@/lib/tool-step-label";
import { isRemoteClientSession, isRemotePwaMode } from "@/lib/pwa-transport";
import { MOBILE_DRAWER_HEADER_PADDING_CLASS } from "@/lib/pwa-header-status";
import { closeRoomPanel, openRoomPanel } from "@/lib/room-panel";
import { chosenResponder, responderChoice, responderTitle } from "@/lib/room-responder";
import { busyPlaceOf, roomSpeakerIds, roomThreadRunningIds } from "@/lib/room-threads";
import { formatTokens } from "@/lib/usage";
import { useStore, type Bot, type Group } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { RoomQueueEntry } from "../../shared/wire";
import { BotAvatar } from "./Avatar";
import { RoomContextBadge } from "./ContextWarning";
import { ConversationTurnLimit } from "./ConversationTurnLimit";
import { useCaptionChrome } from "./DesktopCapabilities";
import { ExportTranscriptMenu } from "./ExportTranscriptMenu";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated";
import { LazyRoomHeaderCallButton } from "./lazy-overlays";
import { GroupUsageChip } from "./GroupUsageChip";
import { HeaderMiniAppsButton } from "./HeaderMiniAppsButton";
import { PinnedMessagesMenu, pinnedPreview } from "./PinnedMessagesMenu";
import { PlaceIcon } from "./PlaceIcon";
import { roomMemberQueueTitle } from "./RoomQueueList";
import { RoomWorkingFolderChip } from "./RoomWorkingFolder";
import { Select } from "./Select";
import { RoomMoreMenu } from "./RoomMoreMenu";
import { GroupTaskPicker } from "./TaskPicker";
import { ThreadPresenceFaces } from "./TeamPresence";
import { RoomAudienceMark } from "./TeamPrivateChatsLine";

export function DefaultResponderSelect({ group, members }: { group: Group; members: Bot[] }) {
  const jevOn = useStoreSelector((state) => jevRoomRoutingOn(state.config));
  const dispatch = useStoreDispatch();
  const responder = effectiveDefaultResponder(group, members);

  const change = (nextValue: string) => {
    dispatch({ type: "patchGroup", groupId: group.id, patch: { defaultResponder: chosenResponder(nextValue, responder) } });
  };

  return (
    <Select
      variant="pill"
      size="sm"
      className="shrink-0 max-w-[190px]"
      title={responderTitle(group, members, jevOn)}
      aria-label={t("room.responder.aria")}
      value={responderChoice(responder)}
      onChange={(event) => change(event.target.value)}
    >
      <optgroup label={t("room.responder.groupLead")}>
        {members.map((member) => (
          <option key={member.id} value={`member:${member.id}`}>
            {t("room.responder.leadOption", { name: member.name })}
          </option>
        ))}
      </optgroup>
      <optgroup label={t("room.responder.groupBehavior")}>
        <option value="auto">{jevOn ? t("room.responder.autoOption") : t("room.responder.autoOptionOff")}</option>
        <option value="everyone">{t("room.responder.everyoneOption")}</option>
        <option value="mentions">{t("room.responder.mentionsOption")}</option>
      </optgroup>
    </Select>
  );
}

function memberMauses(group: Group, members: Bot[], placeOf: (entry: RoomQueueEntry) => string | undefined) {
  const contextWarnings = roomContextWarnings(group, members);
  const runningHere = new Set([group.busyBotId, ...roomThreadRunningIds(group, group.threadId)].filter((id): id is string => Boolean(id)));
  const speakersElsewhere = new Set(roomSpeakerIds(group).filter((id) => !runningHere.has(id)));
  // Only the first few faces show, so the ones with something to say come first: working, then working elsewhere or
  // queued, then held; the rest keep the room's order.
  const rank = (b: Bot) => runningHere.has(b.id) ? 0 : speakersElsewhere.has(b.id) || roomMemberQueueTitle(group, members, b, placeOf) ? 1 : !group.dm && group.holds?.[b.id] ? 2 : 3;
  return [...members].sort((a, b) => rank(a) - rank(b)).map((b) => {
    const busy = runningHere.has(b.id);
    const queueTitle = busy ? undefined : roomMemberQueueTitle(group, members, b, placeOf);
    const contextWarning = contextWarnings.find((warning) => warning.bot.id === b.id);
    const busyElsewhere = !busy && speakersElsewhere.has(b.id);
    const held = !group.dm && Boolean(group.holds?.[b.id]);
    const task = b.tasks?.find((candidate) => candidate.threadId === group.threadId);
    const effective = busy ? effectivePlace(b, task) : "off";
    const showPlace = busy && effective !== "off" && effective !== "auto";
    return (
      <span
        key={b.id}
        data-held={held || undefined}
        title={
          held
            ? t("room.holds.avatarHeld", { name: b.name })
            : queueTitle ?? (busyElsewhere
              ? t("room.memberWorkingElsewhere", { name: b.name })
              : `${b.name}${busy ? ` — ${t("room.member.working")}` : ""}${contextWarning ? ` — ${t("contextWarning.short", { tokens: formatTokens(contextWarning.tokens) })}` : ""}`)
        }
        className={cn(
          "relative inline-flex rounded-full",
          busy && "ring-2 ring-accent/50 ring-offset-1 ring-offset-app",
          busyElsewhere && "ring-1 ring-hairline ring-offset-1 ring-offset-app",
          queueTitle && !busyElsewhere && "ring-1 ring-accent/30 ring-offset-1 ring-offset-app",
        )}
      >
        <span className={cn("inline-flex", held && "opacity-50 grayscale")}>
          <BotAvatar bot={b} state={normalizeState(b.mascotExpression) ?? "happy"} size={24} animated={false} />
        </span>
        {held && !busy && (
          <span
            className="absolute -right-1 -top-1 flex size-3.5 items-center justify-center rounded-full border border-app bg-raised text-ink-secondary"
            role="img"
            aria-label={t("room.holds.avatarHeld", { name: b.name })}
          >
            <Pause size={8} strokeWidth={3} aria-hidden="true" />
          </span>
        )}
        {contextWarning && <RoomContextBadge tokens={formatTokens(contextWarning.tokens)} />}
        {busy && (
          showPlace ? (
            <span
              className="absolute -end-1 -top-1 flex size-3.5 items-center justify-center rounded-full border border-app bg-accent text-accent-ink"
              role="img"
              aria-label={t("place.chipAria", { place: t(placeLabelKey(effective)) })}
            >
              <PlaceIcon place={effective} size={9} strokeWidth={2.5} aria-hidden="true" />
            </span>
          ) : (
            <span className="absolute -end-0.5 -top-0.5 size-2 rounded-full border border-app bg-accent" />
          )
        )}
      </span>
    );
  });
}

const SIMPLE_FACES = 3;
const PWA_FACES = 2;
/** Advanced shows a few more, and never so many that a big team's faces run under the panels beside the room. */
const ADVANCED_FACES = 6;

function cappedFaces(faces: ReactNode[], max: number) {
  const more = faces.length - max;
  return (
    <>
      {faces.slice(0, max)}
      {more > 0 && (
        <span className="relative flex h-6 min-w-6 items-center justify-center rounded-full border border-app bg-raised px-1 text-[11px] font-medium tabular-nums text-ink-secondary">
          +{more}
        </span>
      )}
    </>
  );
}

export function RoomHeader({
  group,
  members,
  simple,
  setupPending,
  remoteClient,
  findOpen,
  onToggleFind,
  onToggleFolder,
  onOpenMembers,
  membersTriggerRef,
}: {
  group: Group;
  members: Bot[];
  simple: boolean;
  setupPending: boolean;
  remoteClient: boolean;
  findOpen: boolean;
  onToggleFind: () => void;
  onToggleFolder: () => void;
  onOpenMembers: () => void;
  membersTriggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const { state, dispatch } = useStore();
  const remotePwa = isRemotePwaMode();
  const remote = remoteClient || isRemoteClientSession();
  const { dragProps: headerDragProps, noDragStyle: headerNoDragStyle } = useCaptionChrome();
  const team = useStoreSelector(state => Boolean(state.config?.team));
  const browsers = team && !remote && !group.dm && roomSpeakerIds(group).length > 0
    ? <span style={headerNoDragStyle}><RoomBrowsers key={group.id} groupId={group.id} members={members} /></span> : null;
  const faces = memberMauses(group, members, busyPlaceOf(state.groups, state.bots));
  const pinned = (!remotePwa && (
    <PinnedMessagesMenu
      pins={pinnedPreview(group.messages, group.pinnedMessageId, t("room.aBot"), false)}
      triggerClassName="transition-colors hover:bg-ink/[0.06]"
      onJump={(messageId) => dispatch({ type: "focusMessage", threadId: group.threadId, messageId })}
      onUnpin={remote ? undefined : () => dispatch({ type: "patchGroup", groupId: group.id, patch: { pinnedMessageId: "" } })}
    />
  ));
  const membersLabel = members.length === 1
    ? t("room.members.ariaOne")
    : t("room.members.ariaMany", { count: members.length });
  const busyBot = group.busyBotId ? members.find((member) => member.id === group.busyBotId) : undefined;
  const busyTask = busyBot?.tasks?.find((candidate) => candidate.threadId === group.threadId);
  const busyEffective = busyBot ? effectivePlace(busyBot, busyTask) : "off";
  const roomLiveTools = useLiveToolIds(group.messages, { busy: Boolean(busyBot), turnStartedAt: group.turnStartedAt });
  const activeScreen = busyBot ? liveScreenTool(group.messages, roomLiveTools, busyEffective) : null;
  const busySignInHelp = busyBot ? state.computerControl?.[busyBot.id]?.help ?? null : null;
  const computerLive = Boolean(activeScreen || busySignInHelp);
  const computerLiveReason = activeScreen ? toolStepLabel(activeScreen.tool) : busySignInHelp ? t("signIn.title") : null;
  const computerLabel = t("botPanel.tab.computer");
  const computerButton = !remote && (
    <button
      type="button"
      data-tour="computer"
      onClick={(event) => {
        if (!state.computerOpen) {
          closeRoomPanel();
          const openBrowser = activeScreen?.place === "browser" || busySignInHelp?.place === "browser";
          rememberComputerPanelOpen({ botId: `group:${group.id}`, opener: event.currentTarget, tabs: event.detail === 0, browser: openBrowser });
        }
        dispatch({ type: "toggleComputer" });
      }}
      style={headerNoDragStyle}
      className={cn(
        "relative flex size-8 shrink-0 items-center justify-center rounded-full", ELEVATED_FLOAT, ELEVATED_HOVER,
        state.computerOpen ? "text-accent" : "text-ink-secondary hover:text-ink",
      )}
      title={computerLiveReason ? `${computerLabel} · ${computerLiveReason}` : computerLabel}
      aria-label={computerLiveReason ? `${computerLabel}, ${computerLiveReason}` : computerLabel}
      aria-pressed={state.computerOpen}
    >
      <Monitor size={16} aria-hidden="true" />
      {computerLive && <span aria-hidden="true" className="absolute right-1 top-1 size-1.5 animate-pulse rounded-full bg-success" data-testid="computer-button-live" />}
    </button>
  );
  if (simple) {
    const more = members.length - SIMPLE_FACES;
    return (
      <div {...headerDragProps} className={cn("@container/roomhead px-5 py-3 pl-11 md:pl-5", MOBILE_DRAWER_HEADER_PADDING_CLASS)}>
        <div data-roomhead-row className="flex items-center justify-between gap-3">
          <div data-roomhead-identity className="flex min-w-0 flex-1 flex-col items-start" style={headerNoDragStyle}>
            <button
              type="button"
              data-room-name
              onClick={(event) => {
                dispatch({ type: "toggleComputer", open: false });
                openRoomPanel(group.id, event.currentTarget);
              }}
              title={t("room.panel.open")}
              aria-label={t("room.panel.openAria", { name: groupDisplayName(group) })}
              aria-haspopup="dialog"
              style={headerNoDragStyle}
              className="group -mx-2 flex min-w-0 max-w-[calc(100%+1rem)] items-center gap-1 rounded-lg px-2 py-0.5 hover:bg-raised/60 focus-visible:bg-raised/60"
            >
              <span className="truncate whitespace-nowrap text-[15px] font-semibold text-ink">{groupDisplayName(group)}</span><RoomAudienceMark />
              <ChevronRight size={14} aria-hidden="true" className="-ml-1 w-0 shrink-0 text-ink-secondary opacity-0 transition-[width,margin,opacity] duration-150 group-hover:ml-0 group-hover:w-3.5 group-hover:opacity-100 group-focus-visible:ml-0 group-focus-visible:w-3.5 group-focus-visible:opacity-100" />
            </button>
            {!remotePwa && group.description && <p className="max-w-full truncate text-[12px] leading-4 text-ink-secondary">{group.description}</p>}
          </div>
          <div data-roomhead-controls className="flex shrink-0 items-center gap-1.5">
            <ThreadPresenceFaces threadId={group.threadId} />
            {browsers}{pinned}
            {!remotePwa && <button
              ref={membersTriggerRef}
              type="button"
              data-room-faces
              onClick={onOpenMembers}
              title={t("room.members.manage")}
              aria-label={membersLabel}
              style={headerNoDragStyle}
              className="flex items-center rounded-full py-0.5 pl-1 pr-1.5 hover:bg-raised/60"
            >
              <span className="flex items-center -space-x-1.5">
                {faces.slice(0, SIMPLE_FACES)}
                {more > 0 && (
                  <span className="relative flex h-6 min-w-6 items-center justify-center rounded-full border border-app bg-raised px-1 text-[11px] font-medium tabular-nums text-ink-secondary">
                    +{more}
                  </span>
                )}
              </span>
            </button>}
            <HeaderMiniAppsButton noDragStyle={headerNoDragStyle} />
            {remotePwa && <RoomMoreMenu group={group} />}
            {computerButton}
          </div>
        </div>
      </div>
    );
  }
  return (
      <div
        {...headerDragProps}
        className={cn(
          // A container query never matches the container itself, so the row that wraps is the child below.
          "@container/roomhead px-5 py-3",
          "pl-11 md:pl-5",
          MOBILE_DRAWER_HEADER_PADDING_CLASS,
        )}
      >
        <div data-roomhead-row className={cn("flex items-center justify-between", remotePwa ? "gap-2" : "@max-3xl/roomhead:flex-wrap @max-3xl/roomhead:gap-y-1")}>
        <div data-roomhead-identity className={cn("flex min-w-0 items-center gap-2", remotePwa ? "flex-1" : "@max-3xl/roomhead:basis-full")} style={headerNoDragStyle}>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate whitespace-nowrap text-[15px] font-semibold text-ink">{groupDisplayName(group)}</span><RoomAudienceMark />
              {!remotePwa && !setupPending && !group.dm && <GroupTaskPicker group={group} />}
            </div>
            {!remotePwa && group.description && <p className="truncate text-[12px] leading-4 text-ink-secondary">{group.description}</p>}
          </div>
        </div>
        <div
          data-roomhead-controls
          className={cn("flex shrink-0 items-center gap-1.5", !remotePwa && "@max-3xl/roomhead:ml-auto @max-3xl/roomhead:flex-wrap @max-3xl/roomhead:justify-end")}
        >
          <ThreadPresenceFaces threadId={group.threadId} />
          {browsers}{pinned}
          {!remotePwa && <button
            type="button"
            onClick={onToggleFind}
            aria-label={t("chat.find")}
            aria-pressed={findOpen}
            className={cn(
              "flex size-8 items-center justify-center rounded-full transition-colors hover:bg-ink/[0.06]",
              findOpen ? "text-accent" : "text-ink-secondary hover:text-ink",
            )}
            title={t("chat.findShortcut")}
          >
            <Search size={18} />
          </button>}
          {!remotePwa && <ExportTranscriptMenu
            title={groupDisplayName(group)}
            messages={group.messages}
            isGroup
          />}
          {!remotePwa && !setupPending && <ConversationTurnLimit group={group} />}
          {!remotePwa && <LazyRoomHeaderCallButton group={group} members={members} />}
          {!remotePwa && <GroupUsageChip usage={group.usage} />}
          {!remote && !setupPending && !group.dm && <RoomWorkingFolderChip group={group} onToggle={onToggleFolder} />}
          {!remote && !setupPending && !group.dm && <DefaultResponderSelect group={group} members={members} />}
          {remotePwa && !group.dm ? (
            <span className="flex shrink-0 items-center -space-x-1.5" aria-label={membersLabel} title={membersLabel}>
              {faces.slice(0, PWA_FACES)}
              {members.length > PWA_FACES && (
                <span className="relative flex h-6 min-w-6 items-center justify-center rounded-full border border-app bg-raised px-1 text-[11px] font-medium tabular-nums text-ink-secondary">
                  +{members.length - PWA_FACES}
                </span>
              )}
            </span>
          ) : null}
          <HeaderMiniAppsButton noDragStyle={headerNoDragStyle} />
          {remotePwa ? (
            <RoomMoreMenu group={group} />
          ) : group.dm || remote ? (
            <span className="flex items-center gap-1.5">{cappedFaces(faces, ADVANCED_FACES)}</span>
          ) : (
            <button
              ref={membersTriggerRef}
              type="button"
              onClick={onOpenMembers}
              title={t("room.members.manage")}
              aria-label={membersLabel}
              className="flex items-center gap-1.5 rounded-full py-0.5 pl-1 pr-1.5 hover:bg-raised/60"
            >
              {cappedFaces(faces, ADVANCED_FACES)}
              <span className="flex size-[18px] items-center justify-center rounded-full border border-dashed border-hairline/70 text-ink-secondary">
                <Plus size={11} />
              </span>
            </button>
          )}
          {computerButton}
        </div>
        </div>
      </div>
  );
}
