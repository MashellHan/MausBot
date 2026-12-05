import { api, ApiError, retryRequest } from "./api";
import { MESSAGE_PAGE_SIZE } from "./message-history"; import { EMPTY_DEPARTMENT_META, type DepartmentMetaSnapshot } from "../../shared/departments";
import { followHeldTails } from "./held-tails";
export { MESSAGE_PAGE_SIZE } from "./message-history";
import { use, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createAppStore } from "./app-store"; import { readOneBot } from "./bot-read"; import { StoreContext, StoreSourceContext } from "./store-context";
import { runForkEffect, type ForkPanelAction, type ForkPanelState } from "./fork-panel";
import type { BotMovedTo, BotVisibility, CardAnswerer, CloudBackend, ConnectorToolGrant, EffortLevel, InstalledPackageMetadata, LiveCallState, ServerFrame, GroupThreadUsage, ResolvedSender, SteerQueueReason, WireBot, WireGroup, WireTask, OptionCardData as WireOptionCard } from "../../shared/wire"; import type { InstanceEndpointInfo } from "../../shared/claude-endpoint";
import type { DefaultBotFields } from "../../shared/default-bot";
import { DATA_ROUTES, type DataSheet, type DataTable } from "../../shared/data-surface";
import type { NotificationLogEntry } from "../../shared/notification";
import type { NotificationFeedAction } from "./notification-feed";
import { botOpensTo, openBot, withRememberedTrayPin } from "./thread-navigation";
import type { EngineInstall } from "./engine-install";
import { sendArrived, sendReconciled } from "./optimistic-send"; import type { ConcurrentWorkerMeta, MessageIntake } from "@/lib/progressive-intake-ui";
import { roomAnswers } from "./room-frames";
import { savedStateAction, type SavedOwner, type SavedSnapshot } from "./saved-state";
import { createOlderMessagesLoader } from "./older-message-pages";
export { visibleMessages } from "./snapshot-navigation";
export { awayFromMainThread, botOpensTo, markedThread, openBot, openBotRow, openBotThread, openRoomThread, openThread, visibleNotificationThread, type ThreadTarget } from "./thread-navigation";
import type { TurnDigest } from "../../shared/digest";
import type { ToolScope } from "../../shared/tool-scope";
import type { ModelListProblem } from "../../shared/model-selection";
import type { ModelVariantOption, RuntimeEvent } from "../../shared/runtime-events";
import type { MausColor, MausMotion } from "@/lib/mascot";
import type { BotAvatarCrop } from "../../shared/bot-avatar";
import { approvalModeFor, type ApprovalMode } from "../../shared/approval-mode";
import { askResetBridge } from "@/lib/desktop"; import { isBotLimitRefusal, showCreatedPaused, stoppedAtBotLimit } from "@/lib/bot-limit";
import type { BotBodyId } from "../../shared/bot-body";
import { StoreRefContext } from "./store-ref-context";
import type { QuestionRequestCardData } from "../../shared/ask-question";
import type { ProfileRequestCardData } from "../../shared/profile-request";
import type { ModelRequestCardData } from "../../shared/model-request";
import type { RoutineRequestCardData } from "../../shared/routine-request";
import type { RoutineRunCardData } from "../../shared/routine-run";
import type { GroupGoalRunCardData } from "../../shared/group-goal-run"; import type { BurstCardData } from "../../shared/burst";
import type { PlaceRow } from "../../shared/place-view";
import { reviewedSkillSha256, skillRequestBehavior, type SkillRequestCardData } from "../../shared/skill-request";
import type { Routine, RoutineInput, RoutineRun, RoutineRunLimits, RoutineRunStatusFilter } from "@/lib/routines";
import type { WebhookAttempt, WebhookIngressStatus, WebhookTrigger } from "@/lib/webhooks";
import { duplicateBotProfile, restrictedCopyRequest } from "@/lib/bot-duplicate";
import type { UnreadDivider } from "@/lib/unread-divider";
import type { ComputerStart } from "@/lib/computer-start";
import { answerResponse, dismissResponse } from "@/lib/card-answer";
import { noteRuntimeTurn, sendStop } from "@/lib/stop-turn";
import { rememberConversation } from "@/lib/last-conversation";
import { readLastBotSection, rememberBotSection } from "@/lib/last-bot-section";
import { randomUuid } from "@/lib/random-uuid";
import { useShowThreads } from "@/lib/thread-preferences";
import { t } from "@/lib/i18n";
export { formatTime } from "@/lib/clock-time";
import { createBotPatchQueue, flushWhenLeaving, type BotUpdatePatch } from "./bot-patch-queue"; import { createNewTaskOnce } from "./new-task-once"; import { createNewChat, type MakeNewChatAction, type NewChat } from "./new-chat";
import {
  desktopApprovalBridge,
  loadSnapshotBoundary,
  persistBotUpdate,
  persistTaskApproval,
  requestConfirmedBotDeletion,
  threadApprovalModes,
  type PeripheralSnapshotLoad,
  type TrustedApprovalBridge,
} from "./bot-persistence";
import { liveCallFromFrame, nextLiveCallLookup } from "./live-call";
import { isNoAiRefusal, useChatErrorClear } from "./chat-error";
import { getPwaAuth, isRemoteClientSession, isRemotePwaMode, remoteFetch } from "@/lib/pwa-config"; import { initialStoreStateFromPwaCache, usePwaCacheSync, type HydrateFromCacheAction } from "./pwa-boot"; import { enqueuePwaBotSend, enqueuePwaGroupSend } from "./pwa-outbox";
import { startStoreLiveSync } from "./store-live-sync";
import { cardMessages, currentTaskBot, openOnboardingCard, pinBotThreadAction, reducer, taskPatchFields } from "./store-reducer";

export type { MausColor } from "@/lib/mascot";
export type { RoutineRunCardData } from "../../shared/routine-run";

export interface OptionCardData extends Pick<WireOptionCard, "fixedOptions" | "lendingLift" | "webhookRequest" | "appTriggerRequest" | "yourComputer" | "computerAsk" | "waitRequest" | "stopped" | "accessRequest" | "mcpRequest" | "appSettingRequest" | "summaryCode" | "summaryParams"> {
  title: string;
  subtitle: string;
  options: string[];
  requestType?: "permission" | "question";
  optionHints?: Record<string, string>;
  multiSelect?: boolean;
  answered?: string;
  answeredText?: string;
  answeredBy?: CardAnswerer;
  pendingAnswer?: string;
  dismissed?: boolean;
  requestId?: string;
  tool?: string;
  held?: string;
  expired?: boolean;
  heldCode?: string;
  allowKey?: string;
  allowSession?: boolean;
  commandAllowlist?: { command: string; cwd: string; providerInstanceId: string };
  approvalScope?: "local-computer";
  autoApplied?: boolean;
  undone?: boolean;
  routineRequest?: RoutineRequestCardData;
  skillRequest?: SkillRequestCardData;
  outboundRequest?: { tool: string; app: string | null; calls?: Array<{ app: string | null; label: string }> };
  teamMemoryRequest?: { section: string; entryId: string; kind: string; revision?: string; forget?: true };
  profileRequest?: ProfileRequestCardData;
  modelRequest?: ModelRequestCardData;
  teamSetupRequest?: import("../../shared/team-setup").TeamSetupRequest;
  questionRequest?: QuestionRequestCardData;
}

export type ConnectorCardData = import("../../shared/connector-card").ConnectorCardData;

export type SecretRequestCardData = Omit<import("../../shared/wire").SecretRequestCardData, "phoneOperationId" | "vm">;

export type ComputerControlState = { held: boolean; helpReason: string | null; help?: import("../../shared/wire").ComputerHelpRef | null };

export interface Message extends Pick<import("../../shared/wire").WireMessage, "widget" | "app" | "fromApp" | "pointed" | "routedBy" | "quickModel" | "aside" | "relayed" | "automated" | "waitId" | "waitContinuation" | "automation" | "publishedPage" | "template" | "media" | "sender" | "setupSuggestion" | "settingsCard" | "emailDraft" | "draftBlock" | "helperIntro" | "helperFollowup" | "setupOffer" | "savedSteps" | "setupChoices" | "setupChoicesPending" | "setupChoicesUpdating" | "setupRequest" | "relay" | "inbox" | "sentDirectly" | "doneWhen" | "checkBack" | "checkRound" | "handoff" | "bugReport" | "engineCompaction" | "stoppedBy" | "askedBy"> {
  id: string;
  role: "bot" | "user";
  kind: "text" | "options" | "activity" | "screen" | "connector" | "secret" | "signin" | "routine.run" | "goal.run" | "burst" | "digest" | "compaction" | "call" | "widget" | "app";
  text?: string;
  digest?: TurnDigest;
  compaction?: import("../../shared/wire").WireMessage["compaction"];
  attachments?: import("../../shared/wire").WireMessage["attachments"];
  card?: OptionCardData;
  connector?: ConnectorCardData;
  secret?: SecretRequestCardData;
  signIn?: import("../../shared/wire").SignInRequestCardData;
  routineRun?: RoutineRunCardData;
  goalRun?: GroupGoalRunCardData; burst?: BurstCardData;
  call?: import("../../shared/wire").LiveCallRecord;
  channelMode?: "chat" | "goal";
  tool?: { name: string; ok?: boolean; spoken?: string; setup?: boolean; claudeUpdate?: boolean; place?: PlaceRow; limitResetsAt?: number; partial?: boolean; summary?: string; input?: string; output?: string ; itemId?: string; outputPath?: string; fullResult?: boolean; clipped?: boolean; nameCode?: string; nameParams?: Record<string, string | number>; summaryCode?: string; summaryParams?: Record<string, string | number>; rescue?: import("../../shared/first-reply-rescue").FirstReplyRescue; step?: import("../../shared/turn-progress").LiveStep; whose?: { person: string; app: string }; label?: string; problem?: string };
  steered?: boolean;
  via?: "api" | "call";
  callId?: string;
  requestMessageId?: string;
  turnId?: string;
  turnTerminal?: boolean;
  turnCompletedAt?: number;
  optimisticThreadOrderAt?: number;
  hasImage?: boolean;
  png?: string;
  mime?: string;
  at: number;
  parentId?: string | null;
  replyToId?: string;
  sendId?: string;
  from?: { botId: string; name: string; color: MausColor };
  peerAsk?: { botId: string; name: string; unattended?: boolean };
  roomRequest?: { id: string; phase: "request" | "result" };
  reactions?: import("../../shared/wire").WireMessage["reactions"];
  reaction?: string;
  comm?: { groupId: string; threadId?: string; withBotId: string; withName: string; withColor: MausColor };
  threadRef?: { botId: string; threadId: string; title: string };
  dataResult?: import("../../shared/wire").WireMessage["dataResult"];
  queued?: boolean;
  queueId?: string;
  intake?: MessageIntake; concurrentWorker?: ConcurrentWorkerMeta;
  liveSendNonce?: number; outboxRestored?: boolean;
}

export type GroupDefaultResponder = import("../../shared/wire").GroupDefaultResponder;

export interface Group extends Pick<WireGroup, "memberContext" | "queue" | "chiefAbsent" | "farMembers" | "turnsPerMember" | "defaultKind" | "crossDepartment"> {
  usage?: GroupThreadUsage | null;
  id: string;
  threadId: string;
  name: string;
  memberIds: string[];
  defaultResponder: GroupDefaultResponder;
  bulletin: string;
  description?: string;
  unread: boolean;
  lastReadMessageId?: string;
  createdAt: number;
  dm?: boolean;
  busyBotId?: string | null;
  turnStartedAt?: number | null;
  working?: boolean;
  cwd?: string;
  pinnedCwd?: string | null;
  pinnedMessageId?: string;
  section?: string;
  setupCompletedAt?: number | null;
  setupSkippedAt?: number | null;
  turnTimeoutMinutes?: number | null;
  holds?: Record<string, import("../../shared/wire").RoomHold>;
  heldMessages?: Record<string, import("../../shared/wire").RoomHeldMessage[]>;
  tasks?: GroupTask[];
  messages: Message[];
  hasMore?: boolean;
}

export interface GroupTask {
  threadId: string;
  unread?: boolean;
  lastReadMessageId?: string;
  origin?: import("../../shared/wire").ForkOrigin;
  title: string; titleMode?: "automatic" | "manual";
  createdAt: number;
  pinnedCwd?: string | null;
  pinnedMessageId?: string;
  pinned?: boolean;
  updatedAt?: number;
  turnTimeoutMinutes?: number;
  archivedAt?: number; activity?: "waiting-on-you"; closedAt?: number; owner?: import("../../shared/room-threads").RoomThreadOwner;
  lastThreadOrderAt?: number;
  working?: boolean;
  busyBotId?: string | null;
}

export type ModelSelection = import("../../shared/model-selection").ModelSelection;

export interface Task extends Pick<WireTask, "private" | "shared" | "sharedWith" | "setupRequest" | "inbox" | "openAsks" | "askedBy" | "handoff"> {
  waitingForTeammates?: boolean; sharedChat?: true;
  threadId: string;
  origin?: import("../../shared/wire").ForkOrigin;
  routineRunId?: string;
  projectId?: string;
  title: string;
  createdAt: number;
  pinned?: boolean;
  link?: string;
  updatedAt?: number;
  lastThreadOrderAt?: number;
  usage?: TaskUsage;
  cacheKeepWarm?: import("../../shared/wire").CacheKeepWarmStatus;
  cwd?: string | null;
  modelSelection?: ModelSelection;
  followsBotModel?: boolean;
  approvalMode?: ApprovalMode;
  autoApprove?: boolean;
  alwaysAllow?: string[];
  activity?: Bot["activity"];
  busy?: boolean;
  turnStartedAt?: number;
  unread?: boolean;
  lastReadMessageId?: string;
  pinnedMessageId?: string;
  surface?: "cloud" | "vm" | "local" | "browser";
  surfaceAuto?: true;
  openedBy?: ThreadOpener;
  closedBy?: ThreadCloser;
  archivedAt?: number;
  snoozedUntil?: number;
}

export interface ThreadOpener {
  botId: string;
  name: string;
  delegationId?: string;
  at: number; burstId?: string;
}

export type RoomThreadOwner = import("../../shared/room-threads").RoomThreadOwner;
export interface ThreadCloser {
  botId: string;
  name: string;
  at: number;
}

export interface TaskUsage {
  input: number;
  output: number;
  cachedInput?: number;
  costUsd: number | null;
  turns: number;
  lastTurn?: { input: number; output: number; cachedInput?: number; costUsd: number | null };
  context?: { tokens: number; window?: number };
}

export interface Bot extends DefaultBotFields, Pick<WireBot, "mascotFaceColor" | "mascotBodyColor" | "mascotMaterial" | "access" | "yourAccess" | "onlyPeopleAdded" | "voicePlaybackRate" | "liveOverride" | "newThreadModel"> {
  toolScope?: ToolScope;
  waitingForTeammates?: boolean;
  id: string;
  threadId: string;
  mainThreadId?: string;
  tasks?: Task[];
  projects?: BotProject[];
  name: string;
  title: string;
  description: string; movedTo?: BotMovedTo;
  soul?: string;
  soulDrift?: boolean;
  notifications: boolean;
  color: MausColor;
  mascotExpression?: string | null;
  mascotBody?: BotBodyId | null;
  avatarUrl?: string | null;
  avatarCrop?: BotAvatarCrop;
  avatarZoom?: number;
  avatarFocusX?: number;
  avatarFocusY?: number;
  unread: boolean;
  busy?: boolean;
  activity?: "working" | "waiting-on-you" | "idle" | "no-signal" | "dead" | "parked.computer";
  turnStartedAt?: number | null;
  modelSelection: ModelSelection;
  computer?: "cloud" | "vm" | "local" | "browser" | "off"; sharedComputerId?: string; sharedComputerName?: string;
  cloudBackend?: CloudBackend;
  autoStartVps?: boolean;
  vpsAlias?: string;
  cwd?: string;
  autoApprove?: boolean;
  approvalMode?: ApprovalMode;
  alwaysAllow?: string[];
  speakReplies?: boolean;
  replyStyle?: import("../../shared/wire").WireBot["replyStyle"];
  voice?: string; liveVoice?: string; // liveVoice: the bot's own Live call voice; "" or absent: the app's
  voiceNotes?: boolean; xResearch?: boolean; teamFilesEdit?: boolean; toolsOff?: import("../../shared/tool-groups").ToolGroup[]; voiceNoteEveryReply?: boolean | null; // null or absent: follows the Voice setting
  memoryEnabled?: boolean;
  pinned?: boolean;
  hidden?: boolean;
  section?: string;
  pinnedMessageId?: string;
  chiefOfStaff?: boolean;
  managedSections?: string[]; localVm?: { keepDesktopRunning?: boolean };
  createdBy?: string; reportsTo?: string;
  approvePeerComms?: boolean;
  peers?: string[];
  composio?: boolean;
  connectorTools?: Record<string, ConnectorToolGrant>;
  connectorScopes?: { apps: Record<string, "read" | "write"> }; phoneApps?: import("../../shared/phone-apps").PhoneApps;
  outbound?: { policy: "ask" | "allow" };
  fallback?: ModelSelection[];
  browser?: boolean;
  recordBrowserSteps?: boolean;
  memoryUpkeep?: boolean; memoryLearnAboutMe?: boolean;
  cacheKeepWarm?: boolean | null;
  helperModel?: boolean; checkWork?: import("../../shared/check-work").CheckWork | null;
  mcpServers?: string[] | null;
  browserProfile?: string | null;
  visibility?: BotVisibility;
  installedPackage?: InstalledPackageMetadata;
  messages: Message[];
  hasMore?: boolean;
  awaitingThreadSnapshot?: boolean;
  /** The server announces a switch before its snapshot lands; until then this, not threadId, is on screen. */
  switchingTo?: string;
  activeLeafId?: string | null;
}

export interface BotProject {
  id: string;
  name: string;
  emoji?: string;
}

export type ProjectUpdatePatch = { name?: string; emoji?: string | null };

export { threadApprovalModes };

export { currentTaskBot };

export type TaskUpdatePatch = Partial<Pick<Task, "modelSelection" | "approvalMode" | "autoApprove" | "pinnedMessageId">> & {
  acknowledgeLocalAuto?: boolean;
  updateBotDefault?: boolean;
  resetApprovalToAsk?: boolean;
  projectId?: string | null;
  archivedAt?: number | null;
  snoozedUntil?: number | null;
  surface?: Task["surface"] | null;
  pinned?: boolean;
  link?: string | null;
};

import type { BrowserEngineSummary, BrowserProfile, ConfigStatus, ManagedPolicySummary, OpenAiCompatCustomHeadersSummary } from "./config-status";
export type { BrowserEngineSummary, BrowserProfile, ConfigStatus, ManagedPolicySummary, OpenAiCompatCustomHeadersSummary };

import { configStatusFromFrame, type ConfigStatusFrame } from "@/lib/config-status-frame";
export { configStatusFromFrame, type ConfigStatusFrame };

export type { EngineInstall } from "./engine-install";

export interface InstanceInfo extends InstanceEndpointInfo {
  instanceId: string;
  driverKind: string;
  displayName: string;
  icon?: import("../../shared/provider-icon").ProviderIcon; /** An OpenAI-compatible server recognised as Ollama. */ serverKind?: "ollama";
  readOnly?: boolean;
  trialCredit?: "active" | "used_up" | "ended";
  managed?: { organizationId: string; organizationName: string };
  policy?: { organizationName: string; reason: string; team?: boolean };
  snapshot: {
    state: "available" | "unavailable";
    reason?: string;
    authenticated?: boolean; /** Its status check could not finish (a busy machine): not a sign that it is missing. */ busy?: true; /** Installed, not yet confirmed. */ unverified?: true; /** The CLI path runs another program, not this engine's CLI. */ notEngineCli?: true; /** Runs Google's native Antigravity CLI. */ nativeCli?: true; /** Runs the Antigravity CLI the person installed on that machine themselves. */ ownCli?: true; /** Its runtime is being installed now. */ installing?: true; /** Its runtime is not installed yet. */ missing?: true; /** With `missing`: the person's own CLI found there, too old. */ oldCli?: { path: string; version: string };
    chatgptPlan?: boolean;
    /** Ready only through OpenCode's free no-login models: a backup, never "an AI already works". */
    freeFallback?: boolean;
    authenticationUnavailableReason?: string;
    account?: { email?: string; organization?: string; method?: "login" | "api-key" };
    version?: string | null;
    update?: { title: string; message: string; command?: string; serverInstall?: false };
    billing?: "metered" | "subscription";
    warning?: { title: string; message: string }; ollama?: import("../../shared/local-model").OllamaProblem;
  };
  /** What one tiny test message through this AI showed, for its current sign-in; absent until one is sent. */
  aiTest?: import("../../shared/ai-ranking").AiTestState;
  /** Why it didn't answer, in plain words, when it said (signed out, a used-up limit…). */
  aiTestError?: string;
  models: { default: string; options: Array<{ id: string; label: string; custom?: boolean; loaded?: boolean; provider?: string; providerRoute?: import("../../shared/model-provider-route").ModelProviderRoute; effortLevels?: readonly EffortLevel[]; protocolUnsupported?: true; variants?: ModelVariantOption[]; contextWindow?: number; orgBlocked?: true; needsCliUpdate?: string; local?: import("../../shared/local-model").LocalModelFacts }> };
  capabilities?: {
    computerMcp?: boolean;
    agentsMcp?: boolean;
    composioMcp?: boolean;
    /** the engine can mount the native Email tools (a connected app without Composio), the paired phone's app tools and the Data tools */
    emailMcp?: boolean; deviceMcp?: boolean; dataMcp?: boolean;
    browserMcp?: boolean;
    images?: boolean;
    effortLevels?: readonly EffortLevel[];
    modelVariants?: boolean;
    configurableContextWindow?: boolean;
    queueing?: boolean;
    localComputerMcp?: boolean;
    approvalReview?: boolean;
    backgroundText?: boolean;
  };
  access?: "subscription" | "custom" | "api";
  authentication?: { method: "device-code" | "paste-code" | "browser" | "browser-pkce" | "callback-url"; signOut?: boolean };
  install?: EngineInstall;
  cli?: string;
  cliDefault?: string;
  cliCandidates?: string[];
  claudeAccount?: { configDir: string; signInCommand: string; signInShell: "powershell" | "sh"; isDefault: boolean };
  freeUpSpace?: boolean; replyWaitMinutes?: number; customHeaders?: OpenAiCompatCustomHeadersSummary; modelsUnconfirmed?: true; /** Why the engine's last read of its list failed. */ modelsUnreadable?: ModelListProblem; /** The app updated its own copy of this engine to this version lately. */ autoUpdated?: { version: string; at: number };
}

/** A Settings page (`SettingsPageId`) or an older page name that `settings-index.ts` sends to its new page and section. */
export type AppSettingsSection = SettingsPageId
  | "desktopWorkspaces" | "organization" | "cloudAccount" | "experimental" | "connections" | "decisionModel" | "imageGeneration"
  | "engines" | "companion" | "remote" | "computer" | "logins" | "botAccess" | "activity" | "backups" | "workspaces"
  | "skills" | "import" | "updates" | "notifications";
export type SettingsPageId = "overview" | "phone" | "ai" | "bots" | "desktops" | "vault" | "usage" | "transfer" | "data" | "people"
  | "installations" | "account" | "plan" | "app" | "general" | "appearance";

export type BotSettingsSection =
  | "overview"
  | "identity"
  | "slack"
  | "soul"
  | "skills"
  | "memory"
  | "library"
  | "routines"
  | "access"
  | "model"
  | "permissions"
  | "voice"
  | "visibility"
  | "history"
  | "usage";

export interface ModelVariantSession {
  instanceId: string;
  model: string;
  turnId: string;
  startedAt: string;
  acceptingUpdates: boolean;
  variants?: { options: ModelVariantOption[]; currentValue?: string };
}

type QueuedPointedElement = import("../../shared/app-frame/point").PointedElement;
type QueuedPointedChip = QueuedPointedElement & { id: string; title: string };

export interface AppState {
  bots: Bot[];
  groups: Group[];
  sections?: string[]; departmentMeta: DepartmentMetaSnapshot;
  instances: InstanceInfo[];
  instancesLoaded: boolean;
  modelVariantSessions: Record<string, ModelVariantSession>;
  config: ConfigStatus | null;
  liveCall: LiveCallState | null;
  liveCallVersion: number;
  liveCallLookupSeq: number;
  selectedId: string;
  activeView: "chat" | "team-map" | "routines" | "files" | "web-panel" | "published-apps" | "team-files" | "announcements" | "mini-apps";
  requestedMiniAppId?: string | null;
  /** Folders a finished move left on this computer, for Files to offer sharing. */
  filesSuggest: string[] | null; webPanelId?: string;
  routines: Routine[]; routineRunLimits?: RoutineRunLimits;
  routineRuns: RoutineRun[];
  routinesLoadState: "loading" | "ready" | "error"; routineRunsSince: number | null;
  routinesFocus: { section?: "schedule" | "logs"; view?: "calendar" | "list"; botId?: string; routineId?: string; runStatus?: RoutineRunStatusFilter; nonce: number };
  webhooks: WebhookTrigger[];
  webhookAttempts: WebhookAttempt[];
  webhookIngress: WebhookIngressStatus | null;
  settingsOpen: boolean;
  pluginsOpen: boolean;
  pluginsSurface: "apps" | "mcp";
  botCreationPending: boolean;
  computerOpen: boolean;
  inspectorOpen: boolean;
  forkPanel: ForkPanelState | null;
  activityOpen: boolean;
  /** Shared across bots. Unpinned, it closes on a chat switch and when another side panel opens; pinned, it stays open. */
  notificationsOpen: boolean;
  notificationsPinned: boolean;
  notifications: NotificationLogEntry[];
  appSettingsOpen: boolean;
  appSettingsSection: AppSettingsSection;
  appSettingsCloudLink: number;
  appSettingsPhonePairing: number;
  shortcutsOpen: boolean;
  cloudAdd: { source: import("@/lib/cloud-plan").CloudSource; signIn?: true } | null;
  cloudHowTo: boolean;
  welcomeOpen: boolean;
  tourOpen: boolean;
  botSettingsSection: BotSettingsSection;
  botSettingsExpandAccordion: boolean;
  botSettingsSectionStored: boolean;
  botSettingsExpandRemembered: boolean;
  computerStarts: Record<string, ComputerStart>;
  deletingBots: Record<string, true>;
  computerControl: Record<string, ComputerControlState>;
  dataSheets: Record<string, DataSheet>;
  dataTables: Record<string, DataTable[]>;
  dataResultFocus: { botId: string; id: string; requestId: number; consumed: boolean } | null;
  signInFocus: { botId: string; messageId: string; url: string; site: string; place: import("../../shared/wire").Surface; requestId: number; consumed: boolean } | null;
  dataView: import("@/lib/composer-attachments").DataViewContext | null;
  focusMessage: { threadId: string; messageId: string; matchText?: string; nonce: number; consumed: boolean } | null;
  unreadDivider: UnreadDivider | null;
  connected: boolean;
  hydrated?: true; cachedHydrated?: boolean;
  error: string | null;
  notice: { kind: "thread-gone" | "bot-gone" | "steer-images" | "note"; botName: string | null; text?: string } | null;
  revealThread: { threadId: string; nonce: number } | null;
  newChat?: NewChat | null;
  mascotMotion: {
    botId: string;
    nonce: number;
    kind: Exclude<MausMotion, "none">;
  } | null;
  pendingQueued: Record<string, Array<{ queueId: string; text: string; reason?: SteerQueueReason; sender?: ResolvedSender; pointed?: QueuedPointedElement[]; pointedChips?: QueuedPointedChip[]; mentions?: string[]; replyToId?: string; channelMode?: "chat" | "goal" }>>;
  consumedQueueIds: Record<string, true>;
  backgroundThreadEvents: Record<string, Array<Extract<Action, { type: "messageAdded" | "messagePatched" | "threadActive" | "optimisticMessageRemoved" }>>>;
  loadingOlder: Record<string, true>;
  /** Bumped when a transcript is replaced or its branch moves, never on append; stale scrollback pages are dropped. */
  transcriptGeneration: Record<string, number>;
}

export type BotAnnouncement = Omit<Bot, "messages"> & { messages?: Message[] };

export type Action =
  | HydrateFromCacheAction
  | {
      type: "hydrate";
      bots: Bot[];
      groups: Group[];
      sections?: string[]; departmentMeta?: DepartmentMetaSnapshot;
      computerControl: Record<string, ComputerControlState>;
      botQueuedMessages?: AppState["pendingQueued"];
      preserveNavigation?: boolean;
      navigationSince?: AppState["transcriptGeneration"];
      taskIdsAtStart?: ReadonlySet<string>;
      resumeId?: string;
    }
  | { type: "botQueues"; queues: AppState["pendingQueued"] }
  | { type: "sections"; sections: string[] } | { type: "departmentMeta"; departmentMeta: DepartmentMetaSnapshot }
  | { type: "botsOrdered"; botIds: string[] } | { type: "groupsOrdered"; groupIds: string[] }
  | { type: "sectionDeleted"; section: string; sections: string[] }
  | { type: "showRoutines"; section?: "schedule" | "logs"; view?: "calendar" | "list"; botId?: string; routineId?: string; runStatus?: RoutineRunStatusFilter }
  | { type: "showTeamMap" } | { type: "showPublishedApps" } | { type: "showTeamFiles" } | { type: "showAnnouncements" } | { type: "showMiniApps"; appId?: string | null } | { type: "showWebPanel"; id: string }
  | { type: "showFiles"; suggest?: string[] }
  | { type: "showChat" }
  | { type: "peripheralSnapshot"; snapshot: Action; updates: readonly Action[] }
  | { type: "routinesHydrated"; routines: Routine[]; runs: RoutineRun[]; since?: number; runLimits?: RoutineRunLimits }
  | { type: "routinesLoadFailed" } | { type: "routineRunsLoaded"; runs: RoutineRun[]; from?: number; to?: number }
  | { type: "routinePatched"; routine: Routine }
  | { type: "routineDeleted"; routineId: string }
  | { type: "routineRunPatched"; run: RoutineRun }
  | NotificationFeedAction
  | { type: "toggleNotifications"; open?: boolean }
  | { type: "toggleNotificationsPinned"; pinned?: boolean }
  | { type: "webhooksHydrated"; webhooks: WebhookTrigger[]; attempts: WebhookAttempt[]; ingress: WebhookIngressStatus }
  | { type: "webhookPatched"; webhook: WebhookTrigger }
  | { type: "webhookAttempted"; attempt: WebhookAttempt }
  | { type: "webhookDeleted"; webhookId: string }
  | { type: "createRoutine"; input: RoutineInput }
  | { type: "updateRoutine"; routineId: string; patch: Partial<RoutineInput> }
  | { type: "deleteRoutine"; routineId: string }
  | { type: "runRoutine"; routineId: string; onStarted?: (run: RoutineRun) => void; onError?: (error: unknown) => void; onSettled?: () => void }
  | { type: "cancelRoutineRun"; runId: string }
  | { type: "markRoutineRunSeen"; runId: string }
  | { type: "markAllRoutineRunsSeen" }
  | { type: "groupPatched"; group: Partial<Group> & { id: string } }
  | {
      type: "groupSnapshot";
      group: Partial<Group> & { id: string };
      since: AppState["transcriptGeneration"];
      heldAtStart: readonly Message[];
    }
  | { type: "groupDeleted"; groupId: string }
  | { type: "createGroup"; memberIds: string[]; name?: string; section?: string }
  | {
      type: "sendGroup";
      groupId: string;
      text: string;
      outboxAttachments?: import("./pwa-outbox-types").OutboxImageAttachment[];
      sendId?: string;
      replyToId?: string;
      threadId?: string;
      mode?: "chat" | "goal"; mentions?: string[]; pointed?: import("../../shared/app-frame/point").PointedElement[]; pointedChips?: QueuedPointedChip[];
      onError?: () => void;
    }
  | {
      type: "patchGroup";
      groupId: string;
      patch: Partial<Pick<Group, "name" | "bulletin" | "description" | "memberIds" | "defaultResponder" | "turnsPerMember" | "pinnedMessageId" | "section">>;
    }
  | { type: "deleteGroup"; groupId: string }
  | { type: "newGroupTask"; groupId: string }
  | ForkPanelAction
  | MakeNewChatAction
  | { type: "switchGroupTask"; groupId: string; threadId: string }
  | { type: "renameGroupTask"; groupId: string; threadId: string; title: string }
  | { type: "pinGroupTask"; groupId: string; threadId: string; pinned: boolean }
  | { type: "archiveGroupTask"; groupId: string; threadId: string; archivedAt: number | null }
  | { type: "setConversationTurnLimit"; groupId: string; threadId: string; minutes: number | null; dm: boolean }
  | { type: "deleteGroupTask"; groupId: string; threadId: string }
  | { type: "interruptGroup"; groupId: string; threadId?: string; onError?: () => void }
  | { type: "setGroupHold"; groupId: string; botId: string; held: boolean }
  | { type: "instances"; instances: InstanceInfo[] }
  | { type: "configStatus"; config: ConfigStatus }
  | { type: "liveCall"; call: LiveCallState | null }
  /** Applied only if no live.call frame landed and no later lookup answered while it was out. */
  | { type: "liveCallLookup"; call: LiveCallState | null; since: number; seq: number }
  | { type: "profileSaved"; profile: Partial<NonNullable<ConfigStatus["profile"]>> }
  | { type: "select"; id: string; keepPanel?: boolean }
  | {
      type: "send";
      botId: string;
      text: string;
      outboxAttachments?: import("./pwa-outbox-types").OutboxImageAttachment[];
      sendId?: string;
      replyToId?: string;
      threadId?: string;
      dataContext?: import("../../shared/data-context").DataContext; pointed?: import("../../shared/app-frame/point").PointedElement[]; openPage?: import("../lib/open-page").OpenPage; mode?: "chat" | "goal";
      followUp?: import("../../shared/follow-up").FollowUp; mentions?: string[]; onError?: () => void;
    }
  | { type: "pendingQueued"; threadId: string; queueId: string; text: string; reason?: SteerQueueReason; pointed?: QueuedPointedElement[]; pointedChips?: QueuedPointedChip[]; mentions?: string[]; replyToId?: string; channelMode?: "chat" | "goal" }
  | { type: "consumePendingQueued"; threadId: string; queueId: string }
  | { type: "cancelQueued"; botId: string; queueId: string; threadId?: string; onCancelled?: () => void }
  | { type: "steerQueued"; botId: string; queueId: string; threadId?: string; onError?: () => void; onSettled?: () => void }
  | { type: "cancelGroupQueued"; groupId: string; threadId: string; queueId: string; onCancelled?: () => void }
  | { type: "steerGroupQueued"; groupId: string; queueId: string; threadId?: string; onError?: () => void; onSettled?: () => void }
  | { type: "editMessage"; botId: string; messageId: string; text: string; threadId?: string; sendId?: string }
  | { type: "switchBranch"; botId: string; messageId: string; threadId?: string }
  | { type: "threadActive"; threadId: string; activeLeafId: string }
  | { type: "loadOlderMessages"; threadId: string; onError?: (error: Error) => void }
  | { type: "trimHeldMessages"; threadId: string; keepFromId?: string }
  | { type: "olderMessages"; threadId: string; generation: number; before?: string; messages: Message[]; hasMore: boolean }
  | { type: "answerCard"; botId: string; messageId: string; answer: string; threadId?: string; groupId?: string }
  | { type: "answerCardFailed"; botId: string; messageId: string; answer: string; threadId?: string; groupId?: string }
  | { type: "dismissCard"; botId: string; messageId: string; threadId?: string; groupId?: string }
  | {
      type: "decideRequest";
      threadId: string;
      requestId: string;
      behavior: "allow" | "deny" | "answer";
      message?: string;
      reviewedSha256?: string;
      alwaysAllow?: { botId: string; key: string };
      always?: boolean;
      rememberCommand?: boolean;
      onError?: (message: string) => void;
    }
  | { type: "newTask"; botId: string; projectId?: string; cwd?: string; onCreated?: () => void; onError?: (message: string) => void; blankChat?: number }
  | { type: "switchTask"; botId: string; threadId: string; whole?: true }
  | { type: "switchTaskFailed"; botId: string; threadId: string }
  | { type: "taskSwitched"; bot: Bot }
  | { type: "renameTask"; botId: string; threadId: string; title: string }
  | { type: "regenerateTaskTitle"; botId: string; threadId: string; onSettled?: (ok: boolean) => void }
  | { type: "deleteTask"; botId: string; threadId: string }
  | { type: "newBot"; section?: string; preserveSelection?: boolean; onCreated?: (bot: Bot) => void; onError?: (message: string) => void }
  | { type: "botCreationPending"; on: boolean }
  | { type: "updateTask"; botId: string; threadId: string; patch: TaskUpdatePatch }
  | { type: "refreshTaskPermissions"; botId: string; threadId: string; acknowledgeLocalAuto?: boolean }
  | { type: "followBotModel"; botId: string; onSettled?: (result: { busy: number }) => void }
  | { type: "createProject"; botId: string; name: string; emoji?: string | null; onCreated?: (project: BotProject) => void; onError?: (message: string) => void }
  | { type: "updateProject"; botId: string; projectId: string; patch: ProjectUpdatePatch; onSaved?: () => void; onError?: (message: string) => void }
  | { type: "deleteProject"; botId: string; projectId: string; onDeleted?: () => void; onError?: (message: string) => void }
  | { type: "reorderProjects"; botId: string; projectIds: string[]; onSaved?: () => void; onError?: (message: string) => void }
  | { type: "botAdded"; bot: Bot; preserveSelection?: boolean }
  | { type: "deleteBot"; botId: string }
  | { type: "botDeletionPending"; botId: string; on: boolean }
  | { type: "duplicateBot"; botId: string }
  | { type: "markUnread"; botId: string }
  | { type: "botPatched"; bot: BotAnnouncement; tasksPartial?: true }
  | { type: "messageAdded"; threadId: string; message: Message }
  | { type: "messagePatched"; threadId: string; message: Message }
  | { type: "optimisticMessageRemoved"; threadId: string; sendId: string; restoreLeafId?: string | null }
  | { type: "computerStart"; botId: string; start: ComputerStart | null }
  | ({ type: "computerControl"; botId: string } & ComputerControlState)
  | { type: "dataSheet"; sheet: DataSheet; tables?: DataTable[] }
  | { type: "dataView"; view: AppState["dataView"] }
  | { type: "loadDataSheet"; botId: string; onError?: (message: string) => void }
  | { type: "modelVariantRuntime"; event: RuntimeEvent }
  | { type: "setModel"; botId: string; selection: ModelSelection; threadId?: string; updateBotDefault?: boolean; resetApprovalToAsk?: boolean }
  | { type: "interrupt"; botId: string; threadId?: string; onError?: () => void }
  | { type: "connected"; value: boolean }
  | { type: "error"; message: string | null }
  | { type: "notice"; notice: AppState["notice"] }
  | { type: "revealThread"; threadId: string }
  | { type: "toggleSettings"; open?: boolean; section?: BotSettingsSection; botId?: string }
  | { type: "togglePlugins"; open?: boolean; surface?: "apps" | "mcp" }
  | { type: "toggleComputer"; open?: boolean; botId?: string }
  | { type: "openDataResult"; botId: string; cardId: string }
  | { type: "dataResultFocusConsumed"; requestId: number }
  | { type: "openSignIn"; botId: string; messageId: string; url: string; site: string; place: import("../../shared/wire").Surface }
  | { type: "signInFocusConsumed"; requestId: number }
  | { type: "toggleInspector"; open?: boolean }
  | { type: "toggleActivity"; open?: boolean }
  | { type: "focusMessage"; threadId: string; messageId: string; matchText?: string }
  | { type: "focusMessageConsumed"; nonce: number }
  | { type: "unreadDividerDone"; threadId: string }
  | { type: "toggleAppSettings"; open?: boolean; section?: AppSettingsSection; cloudLink?: boolean; phonePairing?: boolean }
  | { type: "toggleShortcuts"; open?: boolean }
  | { type: "openCloudAdd"; source: import("@/lib/cloud-plan").CloudSource; signIn?: true }
  | { type: "closeCloudAdd" }
  | { type: "cloudHowTo"; open: boolean }
  | { type: "toggleWelcome"; open?: boolean }
  | { type: "toggleTour"; open?: boolean }
  | { type: "updateBot"; botId: string; patch: BotUpdatePatch }
  | { type: "pwaOutboxOverlay" };

export const CLOUD_LINK_SETTINGS = { type: "toggleAppSettings", open: true, section: "cloudAccount", cloudLink: true } as const satisfies Action;
export { pinBotThreadAction, reducer };

export function dataTablesFromResponse(body: unknown): DataTable[] {
  const tables = body && typeof body === "object" && "tables" in body ? (body as { tables: unknown }).tables : undefined;
  return Array.isArray(tables) ? (tables as DataTable[]).filter((table) => table && typeof table.name === "string") : [];
}

export function dataSheetFromResponse(body: unknown, botId: string): DataSheet {
  const candidate = body && typeof body === "object" && "sheet" in body ? (body as { sheet: unknown }).sheet : body;
  if (candidate && typeof candidate === "object" && Array.isArray((candidate as DataSheet).cards)) {
    const sheet = candidate as DataSheet;
    return { ...sheet, botId: sheet.botId || botId, sources: Array.isArray(sheet.sources) ? sheet.sources : [] };
  }
  return { version: 1, botId, cards: [], sources: [], updatedAt: new Date(0).toISOString() };
}

export const initialState: AppState = {
  modelVariantSessions: {},
  backgroundThreadEvents: {},
  loadingOlder: {},
  transcriptGeneration: {},
  bots: [],
  groups: [],
  sections: [], departmentMeta: EMPTY_DEPARTMENT_META,
  instances: [],
  instancesLoaded: false,
  config: null,
  liveCall: null,
  liveCallVersion: 0,
  liveCallLookupSeq: 0,
  selectedId: "",
  activeView: "chat",
  routines: [],
  routineRuns: [], routineRunsSince: null,
  routinesLoadState: "loading",
  routinesFocus: { nonce: 0 },
  filesSuggest: null,
  webhooks: [],
  webhookAttempts: [],
  webhookIngress: null,
  settingsOpen: false,
  pluginsOpen: false,
  pluginsSurface: "apps",
  botCreationPending: false,
  computerOpen: false,
  inspectorOpen: false,
  forkPanel: null,
  activityOpen: false,
  notificationsOpen: false,
  notificationsPinned: false,
  notifications: [],
  appSettingsOpen: false,
  appSettingsSection: "overview",
  appSettingsCloudLink: 0,
  appSettingsPhonePairing: 0,
  shortcutsOpen: false,
  cloudAdd: null,
  cloudHowTo: false,
  welcomeOpen: false,
  tourOpen: false,
  botSettingsSection: "overview",
  botSettingsExpandAccordion: false,
  botSettingsSectionStored: false,
  botSettingsExpandRemembered: false,
  computerStarts: {},
  deletingBots: {},
  computerControl: {},
  dataSheets: {},
  dataTables: {},
  dataResultFocus: null,
  signInFocus: null,
  dataView: null,
  focusMessage: null,
  unreadDivider: null,
  connected: false,
  error: null,
  notice: null,
  revealThread: null,
  mascotMotion: null,
  pendingQueued: {},
  consumedQueueIds: {},
};

export { api, ApiError, liveCallFromFrame, nextLiveCallLookup };

/** Messages per snapshot thread and per scrollback page: the server's own page maximum. */
export const SWITCH_MESSAGE_COUNT = 80;

export { desktopApprovalBridge, loadSnapshotBoundary, persistBotUpdate, persistTaskApproval, requestConfirmedBotDeletion, type PeripheralSnapshotLoad, type TrustedApprovalBridge };

export function runtimeFrameAction(event: RuntimeEvent): Action | null {
  noteRuntimeTurn(event);
  return event.type === "turn.started" || event.type === "session.model-variants" || event.type === "turn.completed"
    ? { type: "modelVariantRuntime", event }
    : null;
}

export { StoreContext } from "./store-context";

function restoreBotSettingsSection(state: AppState): AppState {
  const section = readLastBotSection();
  return section ? { ...state, botSettingsSection: section, botSettingsSectionStored: true } : state;
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const taskWrites = useRef(new Map<string, { botId: string; updatesDefault: boolean; promise: Promise<BotAnnouncement>; execution: Promise<unknown>; patch: TaskUpdatePatch }>()).current;
  const withTaskWrites = (bot: BotAnnouncement): BotAnnouncement => ({
    ...bot,
    tasks: bot.tasks?.map((task) => ({ ...task, ...taskPatchFields(taskWrites.get(task.threadId)?.patch ?? {}) })),
  });
  const [store] = useState(() => createAppStore<AppState, Action, ServerFrame>(reducer, initialStoreStateFromPwaCache(withRememberedTrayPin(restoreBotSettingsSection(initialState)))));
  const rawDispatch = store.dispatch, state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const stateRef = useRef(state), selectionRevision = useRef(0);
  stateRef.current = state;
  usePwaCacheSync(state, rawDispatch, () => stateRef.current);
  const showThreads = useShowThreads();
  const showThreadsRef = useRef(showThreads);
  showThreadsRef.current = showThreads;
  const clearChatError = useCallback(() => {
    rawDispatch({ type: "error", message: null });
  }, []);
  useChatErrorClear(state.error, clearChatError);
  useEffect(() => {
    if (state.selectedId) rememberConversation(state.selectedId);
  }, [state.selectedId]);
  useEffect(() => {
    if (state.settingsOpen && state.botSettingsExpandAccordion) rememberBotSection(state.botSettingsSection);
  }, [state.settingsOpen, state.botSettingsExpandAccordion, state.botSettingsSection]);
  const botPatchQueue = useMemo(
    () =>
      createBotPatchQueue({
        send: (botId, patch, signal, currentBot, leaving) =>
          persistBotUpdate(botId, patch, signal, api, desktopApprovalBridge(), currentBot, leaving),
        reconcile: (botId, signal) => readOneBot(botId, MESSAGE_PAGE_SIZE, signal),
        onAuthoritative: (bot, optimisticOverlay) => {
          rawDispatch({ type: "botPatched", bot: withTaskWrites({ ...bot, ...optimisticOverlay }) });
        },
        onError: (error) => {
          rawDispatch({ type: "error", message: error.message });
        },
      }),
    [],
  );

  useEffect(() => {
    // StrictMode runs this cleanup once against the same memoized queue; revive undoes it.
    botPatchQueue.revive();
    const stopFlushing = flushWhenLeaving(botPatchQueue, window);
    return () => { stopFlushing(); botPatchQueue.dispose(); };
  }, [botPatchQueue]);

  const dispatch = useMemo(() => {
    const navigation = new Map<string, number>();
    const roomAnswer = roomAnswers(() => stateRef.current, rawDispatch);
    const newTaskOnce = createNewTaskOnce(), runNewChat = createNewChat({ state: () => store.getState(), rawDispatch, dispatch: (action) => wrapped(action), showError: (error) => showError(error),
      settled: (botId, threadId) => waitForExecutionSettings(stateRef.current.bots.filter((bot) => bot.id === botId), threadId),
      navigated: (botId) => navigation.set(botId, (navigation.get(botId) ?? 0) + 1), create: (botId, projectId) => botPatchQueue.flush(botId).then(() => api<{ bot: Bot }>(`/api/bots/${botId}/tasks`, { method: "POST", body: JSON.stringify({ projectId }) })) });
    let creatingBot = false;
    const showError = (e: unknown) => { if (isBotLimitRefusal(e)) return; if (isNoAiRefusal(e)) wrapped({ type: "notice", notice: { kind: "note", botName: null, text: e.message } }); else rawDispatch({ type: "error", message: e instanceof Error ? e.message : String(e) }); };
    const loadOlderMessages = createOlderMessagesLoader(
      () => stateRef.current, rawDispatch, () => selectionRevision.current,
      (threadId, before) => api<{ messages: Message[]; hasMore?: boolean }>(
        `/api/threads/${threadId}/messages?limit=${MESSAGE_PAGE_SIZE}&before=${encodeURIComponent(before)}`),
      showError,
    );
    const showSavedState = (owner: SavedOwner) => (error: unknown) => {
      showError(error);
      void api<SavedSnapshot>("/api/bots?messages=0").then((snapshot) => {
        const saved = savedStateAction(owner, snapshot);
        if (saved?.type === "botPatched") rawDispatch({ ...saved, bot: withTaskWrites({ ...saved.bot, ...botPatchQueue.overlayFor(saved.bot.id) }) });
        else if (saved) rawDispatch(saved);
      }).catch(() => {});
    };
    const cardTarget = (action: { botId: string; messageId: string; threadId?: string; groupId?: string }) => {
      const host = action.groupId
        ? stateRef.current.groups.find((g) => g.id === action.groupId)
        : stateRef.current.bots.find((b) => b.id === action.botId);
      return { host, card: cardMessages(stateRef.current, action.botId, action.groupId, action.threadId)?.find((m) => m.id === action.messageId)?.card, inRoom: !!action.groupId };
    };
    const persistCard = (botId: string, messageId: string, patch: Partial<OptionCardData>, threadId?: string) => {
      remoteFetch(`/api/bots/${botId}/cards/${messageId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...patch, threadId }),
      }).catch(() => {});
    };

    const waitForExecutionSettings = async (expectedBots: Bot[], threadId?: string) => {
      // Capture this send's task save before waiting on slower profile saves.
      const taskWrite = threadId ? taskWrites.get(threadId)?.execution : undefined;
      const defaultWrites = [...taskWrites.values()].filter((write) => write.updatesDefault && expectedBots.some((bot) => bot.id === write.botId));
      await Promise.all([taskWrite, ...defaultWrites.map((write) => write.execution), ...expectedBots.map(async (expected) => {
        const persisted = await botPatchQueue.flush(expected.id);
        if (!persisted) return;
        const expectedSelection = expected.modelSelection;
        if (
          approvalModeFor(persisted) !== approvalModeFor(expected) ||
          (persisted.memoryEnabled !== false) !== (expected.memoryEnabled !== false) ||
          persisted.modelSelection.instanceId !== expectedSelection.instanceId ||
          persisted.modelSelection.model !== expectedSelection.model ||
          persisted.modelSelection.effort !== expectedSelection.effort ||
          persisted.modelSelection.variant !== expectedSelection.variant
        ) {
          throw new Error(t("approvalMode.settingsNotSaved"));
        }
      })]);
      if (threadId) await taskWrites.get(threadId)?.execution;
    };

    const persistTaskPatch = (botId: string, threadId: string, patch: TaskUpdatePatch) => {
      const previous = taskWrites.get(threadId);
      const defaults = patch.updateBotDefault || patch.approvalMode !== undefined
        ? [...taskWrites.values()].filter((write) => write.botId === botId) : [];
      const promise = Promise.all([previous?.promise, ...defaults.map((write) => write.promise)].map((save) => save?.catch(() => {})))
        .then(async () => {
          const askBridge = patch.resetApprovalToAsk ? askResetBridge() : undefined;
          if (askBridge) return askBridge.setMode(botId, "ask", {
            threadId, modelSelection: patch.modelSelection, updateBotDefault: Boolean(patch.updateBotDefault),
          });
          return persistTaskApproval(botId, threadId, patch, desktopApprovalBridge());
        });
      const execution = Promise.all([previous?.execution, promise]);
      void execution.catch(() => {});
      const pending = { botId, updatesDefault: Boolean(patch.updateBotDefault || previous?.updatesDefault), patch: { ...previous?.patch, ...patch }, promise, execution };
      taskWrites.set(threadId, pending);
      void pending.promise.then((bot) => {
        if (taskWrites.get(threadId) !== pending) return;
        taskWrites.delete(threadId);
        if (bot) rawDispatch({ type: "botPatched", bot: withTaskWrites(bot) });
      }).catch((error) => {
        showError(error);
        // Keep blocking sends while reconciliation fails (it is asked again) or a newer write owns this lane.
        if (taskWrites.get(threadId) === pending) {
          pending.patch = {};
          retryRequest(() => taskWrites.get(threadId) === pending, () => readOneBot(botId, MESSAGE_PAGE_SIZE).then((read) => {
            const bot = taskWrites.get(threadId) === pending ? read : null;
            if (bot) {
              rawDispatch({ type: "botPatched", bot: withTaskWrites(bot) });
              taskWrites.delete(threadId);
            }
          }));
        }
      });
    };

    /** Capture before the optimistic reducer runs, so approval/model writes cannot race a resuming response. */
    const executionBotsForThread = (threadId: string): Bot[] => {
      const snapshot = stateRef.current;
      const botIds = new Set<string>();
      for (const bot of snapshot.bots) {
        if (bot.threadId === threadId || bot.tasks?.some((task) => task.threadId === threadId)) {
          botIds.add(bot.id);
        }
      }
      for (const group of snapshot.groups) {
        if (group.threadId === threadId || group.tasks?.some((task) => task.threadId === threadId)) {
          for (const memberId of group.memberIds) botIds.add(memberId);
        }
      }
      return snapshot.bots.filter((bot) => botIds.has(bot.id));
    };

    const wrapped: React.Dispatch<Action> = (action) => {
      store.flushFrames(); if (["select", "newTask", "switchTask", "newGroupTask", "switchGroupTask", "showChat", "showRoutines", "showTeamMap", "showFiles", "showWebPanel", "showPublishedApps", "showTeamFiles", "showAnnouncements", "showMiniApps"].includes(action.type)) selectionRevision.current++;
      // Pin before any await or optimistic state change.
      action = pinBotThreadAction(action, stateRef.current.bots);
      if (runNewChat(action)) return;
      if (action.type === "taskSwitched") action = { ...action, bot: withTaskWrites(action.bot) as Bot };
      if (action.type === "botPatched") action = { ...action, bot: withTaskWrites(action.bot) };
      if (action.type === "openForkPanel" && !action.loadId) action = { ...action, loadId: randomUuid() };
      if ((action.type === "send" || action.type === "sendGroup" || action.type === "editMessage") && !action.sendId) action = { ...action, sendId: randomUuid() };
      const botBeforeUpdate =
        action.type === "updateBot" || action.type === "setModel"
          ? stateRef.current.bots.find((candidate) => candidate.id === action.botId)
          : undefined;
      const botBeforeSend = action.type === "send" ? stateRef.current.bots.find((candidate) => candidate.id === action.botId) : undefined;
      const leafBeforeEdit = action.type === "editMessage" ? stateRef.current.bots.find((candidate) => candidate.id === action.botId)?.activeLeafId ?? null : null;
      const executionBotsBeforeAction = (() => {
        if (action.type === "editMessage" || action.type === "answerCard") {
          const bot = stateRef.current.bots.find((candidate) => candidate.id === action.botId);
          return bot ? [bot] : [];
        }
        if (action.type === "decideRequest") {
          const bots = executionBotsForThread(action.threadId);
          if (!action.alwaysAllow || bots.some((bot) => bot.id === action.alwaysAllow?.botId)) {
            return bots;
          }
          const grantBot = stateRef.current.bots.find((bot) => bot.id === action.alwaysAllow?.botId);
          return grantBot ? [...bots, grantBot] : bots;
        }
        if (action.type === "sendGroup") {
          const memberIds = stateRef.current.groups.find((group) => group.id === action.groupId)?.memberIds ?? [];
          return stateRef.current.bots.filter((candidate) => memberIds.includes(candidate.id));
        }
        if (action.type === "runRoutine") {
          const routine = stateRef.current.routines.find((candidate) => candidate.id === action.routineId);
          if (!routine) return [];
          const ids = new Set([routine.botId]);
          if (routine.target === "room-goal" && routine.groupId) {
            const group = stateRef.current.groups.find((candidate) => candidate.id === routine.groupId);
            for (const memberId of group?.memberIds ?? []) ids.add(memberId);
          }
          return stateRef.current.bots.filter((candidate) => ids.has(candidate.id));
        }
        return [];
      })();
      const quizBeforeSend = (() => {
        if (action.type !== "send") return undefined;
        return botBeforeSend ? openOnboardingCard(botBeforeSend) : undefined;
      })();
      if (
        action.type !== "cancelQueued" &&
        action.type !== "cancelGroupQueued" &&
        action.type !== "deleteBot"
      ) rawDispatch(action);
      switch (action.type) {
        case "loadOlderMessages": {
          loadOlderMessages(action);
          break;
        }
        case "notice":
          if (action.notice) setTimeout(() => rawDispatch({ type: "notice", notice: null }), action.notice.kind === "note" ? 20_000 : 6000);
          break;
        case "createRoutine":
          api("/api/routines", { method: "POST", body: JSON.stringify(action.input) }).catch(showError);
          break;
        case "updateRoutine":
          api(`/api/routines/${action.routineId}`, { method: "PATCH", body: JSON.stringify(action.patch) })
            .then(({ routine }) => rawDispatch({ type: "routinePatched", routine }), showError);
          break;
        case "deleteRoutine":
          api(`/api/routines/${action.routineId}`, { method: "DELETE" }).catch(showError);
          break;
        case "runRoutine":
          void waitForExecutionSettings(executionBotsBeforeAction)
            .then(() => api(`/api/routines/${action.routineId}/run`, { method: "POST" }))
            .then(({ run }) => action.onStarted?.(run))
            .catch((error) => {
              if (action.onError) action.onError(error);
              else showError(error);
            })
            .finally(() => action.onSettled?.());
          break;
        case "cancelRoutineRun":
          api(`/api/routine-runs/${action.runId}/cancel`, { method: "POST" }).catch(showError);
          break;
        case "loadDataSheet":
          api(DATA_ROUTES.sheet(action.botId))
            .then((body) => rawDispatch({ type: "dataSheet", sheet: dataSheetFromResponse(body, action.botId), tables: dataTablesFromResponse(body) }))
            .catch((error) => (action.onError ?? showError)(error instanceof Error ? error.message : String(error)));
          break;
        case "markRoutineRunSeen":
          api(`/api/routine-runs/${action.runId}/seen`, { method: "POST" }).catch(showError);
          break;
        case "markAllRoutineRunsSeen":
          api("/api/routine-runs/seen-all", { method: "POST" }).catch(showError);
          break;
        case "cancelQueued":
          void api(`/api/bots/${action.botId}/queue/${action.queueId}`, { method: "DELETE", body: JSON.stringify({ threadId: action.threadId }) })
            .then(() => {
              rawDispatch(action);
              action.onCancelled?.();
            })
            .catch(showError);
          break;
        case "steerQueued":
          void api(`/api/bots/${action.botId}/queue/${action.queueId}/steer`, { method: "POST", body: JSON.stringify({ threadId: action.threadId }) })
            .then((body) => {
              if (body?.steered === true && Array.isArray(body.messages) && typeof body.threadId === "string") {
                for (const message of body.messages) {
                  rawDispatch({ type: "messageAdded", threadId: body.threadId, message });
                }
                for (const queueId of body.queueIds ?? []) {
                  rawDispatch({ type: "consumePendingQueued", threadId: body.threadId, queueId });
                }
              } else if (body?.queued === true && body.blockedBy === "images") {
                wrapped({ type: "notice", notice: { kind: "steer-images", botName: null } });
              }
              action.onSettled?.();
            })
            .catch((error) => {
              showError(error);
              action.onError?.();
            });
          break;
        case "cancelGroupQueued":
          void api(`/api/groups/${action.groupId}/queue/${action.queueId}`, { method: "DELETE" })
            .then(() => {
              rawDispatch(action);
              action.onCancelled?.();
            })
            .catch(showError);
          break;
        case "steerGroupQueued":
          void api(`/api/groups/${action.groupId}/queue/${action.queueId}/steer`, {
            method: "POST",
            body: JSON.stringify({ threadId: action.threadId }),
          })
            .then((body) => {
              if (body?.steered === true && Array.isArray(body.messages) && typeof body.threadId === "string") {
                for (const message of body.messages) {
                  rawDispatch({ type: "messageAdded", threadId: body.threadId, message });
                }
                for (const queueId of body.queueIds ?? []) {
                  rawDispatch({ type: "consumePendingQueued", threadId: body.threadId, queueId });
                }
              } else if (body?.queued === true) {
                wrapped({ type: "notice", notice: body.blockedBy === "images" ? { kind: "steer-images", botName: null } : { kind: "note", botName: null, text: t("composer.queued.roomSteerHeld") } });
              }
              action.onSettled?.();
            })
            .catch((error) => {
              showError(error);
              action.onError?.();
            });
          break;
        case "send": {
          if (quizBeforeSend) persistCard(action.botId, quizBeforeSend.id, { dismissed: true });
          const threadId =
            action.threadId ?? stateRef.current.bots.find((bot) => bot.id === action.botId)?.threadId;
          const sendId = action.sendId ?? randomUuid();
          if (threadId && isRemotePwaMode() && getPwaAuth() && enqueuePwaBotSend({ sendId, threadId, targetId: action.botId, text: action.text, ...(action.outboxAttachments?.length ? { rawText: action.text, attachments: action.outboxAttachments } : {}), replyToId: action.replyToId, dataContext: action.dataContext, pointed: action.pointed, openPage: action.openPage, mode: action.mode, followUp: action.followUp, mentions: action.mentions }, () => waitForExecutionSettings(botBeforeSend ? [botBeforeSend] : [], threadId))) break;
          const arrived = () => {
            const panel = stateRef.current.forkPanel;
            return sendArrived(panel?.kind === "bot" && panel.ownerId === action.botId && panel.threadId === threadId
              ? panel.messages : stateRef.current.bots.find((bot) => bot.id === action.botId && bot.threadId === threadId)?.messages, sendId);
          };
          void waitForExecutionSettings(botBeforeSend ? [botBeforeSend] : [], threadId)
            .then(() => sendReconciled(() => api(`/api/bots/${action.botId}/messages`, {
                method: "POST",
                body: JSON.stringify({ text: action.text, replyToId: action.replyToId, threadId, sendId, ...(action.dataContext ? { dataContext: action.dataContext } : {}), ...(action.pointed?.length ? { pointed: action.pointed } : {}), ...(action.openPage ? { openPage: action.openPage } : {}), ...(action.mode === "goal" ? { mode: "goal" } : {}), ...(action.followUp ? { followUp: action.followUp } : {}), ...(action.mentions?.length ? { mentions: action.mentions } : {}) }),
              }), arrived))
            .then((sent) => {
              if (!("body" in sent)) return;
              const body = sent.body;
              if (body?.message && typeof body.threadId === "string") {
                rawDispatch({ type: "messageAdded", threadId: body.threadId, message: body.message });
                rawDispatch({ type: "forkPanelMessage", threadId: body.threadId, message: body.message });
              }
              if (body?.queued && typeof body.threadId === "string" && typeof body.queueId === "string") {
                const alreadyInTranscript = Boolean(body.message && body.message.queueId === body.queueId);
                rawDispatch({ type: "optimisticMessageRemoved", threadId: body.threadId, sendId });
                if (!alreadyInTranscript) {
                  rawDispatch({
                    type: "pendingQueued",
                    threadId: body.threadId,
                    queueId: body.queueId,
                    text: action.text,
                    reason: body.reason === "capacity" || body.reason === "group-turn" ? body.reason : undefined,
                  });
                }
              }
            })
            .catch((error) => {
              if (threadId) {
                rawDispatch({ type: "optimisticMessageRemoved", threadId, sendId });
              }
              showError(error);
              action.onError?.();
            });
          break;
        }
        case "editMessage": {
          const threadId =
            action.threadId ?? stateRef.current.bots.find((bot) => bot.id === action.botId)?.threadId;
          const sendId = action.sendId ?? randomUuid();
          void waitForExecutionSettings(executionBotsBeforeAction, threadId)
            .then(() => api(`/api/bots/${action.botId}/messages/${action.messageId}/edit`, {
              method: "POST",
              body: JSON.stringify({ text: action.text.trim(), threadId, sendId }),
            }))
            .then((body) => {
              if (body?.message && threadId) {
                rawDispatch({ type: "messageAdded", threadId, message: body.message });
              }
            })
            .catch((error) => {
              if (threadId) {
                rawDispatch({ type: "optimisticMessageRemoved", threadId, sendId, restoreLeafId: leafBeforeEdit });
              }
              showError(error);
            });
          break;
        }
        case "switchBranch":
          api(`/api/bots/${action.botId}/active-branch`, {
            method: "POST",
            body: JSON.stringify({ messageId: action.messageId, threadId: action.threadId }),
          }).catch(showError);
          break;
        case "decideRequest": {
          const respond = () =>
            api(`/api/threads/${action.threadId}/respond`, {
              method: "POST",
              body: JSON.stringify({
                requestId: action.requestId,
                behavior: action.behavior,
                message: action.message,
                reviewedSha256: action.reviewedSha256,
                always: action.always,
                rememberCommand: action.rememberCommand,
              }),
            });
          void waitForExecutionSettings(executionBotsBeforeAction, action.threadId)
            .then(async () => {
              if (action.alwaysAllow) {
                const bot = stateRef.current.bots.find((candidate) => candidate.id === action.alwaysAllow?.botId);
                const owner = bot?.tasks?.some((task) => task.threadId === action.threadId);
                const next = [...new Set([...(bot ? currentTaskBot(bot, action.threadId).alwaysAllow ?? [] : []), action.alwaysAllow.key])];
                // Save the grant BEFORE releasing the bot: it may ask again within milliseconds. A grant that was not
                // saved leaves the request waiting (the catch below), never allowed as if it had been remembered.
                await api(owner ? `/api/bots/${action.alwaysAllow.botId}/always-allow` : `/api/bots/${action.alwaysAllow.botId}`, {
                  method: owner ? "POST" : "PATCH",
                  body: JSON.stringify(owner ? { threadId: action.threadId, allowKey: action.alwaysAllow.key } : { alwaysAllow: next }),
                });
              }
              const response = await respond();
              if (response?.settlementPending && typeof response.message === "string") {
                showError(new Error(response.message));
              }
            })
            .catch((error) => {
              // A failed settings flush or grant save stops the response so work never resumes under a stale approval level.
              showError(error);
              action.onError?.(error instanceof Error ? error.message : String(error));
            });
          break;
        }
        case "answerCard": {
          const { host, card, inRoom } = cardTarget(action);
          void waitForExecutionSettings(executionBotsBeforeAction, action.threadId)
            .then(() => {
              if (card?.requestId && host) {
                const response = card.skillRequest
                  ? { behavior: skillRequestBehavior(action.answer) }
                  : answerResponse(card, action.answer);
                return api(`/api/threads/${action.threadId ?? host.threadId}/respond`, {
                  method: "POST",
                  body: JSON.stringify({
                    requestId: card.requestId,
                    ...response,
                    reviewedSha256: response.behavior === "allow" && card.skillRequest
                      ? reviewedSkillSha256(card.skillRequest)
                      : undefined,
                  }),
                });
              }
              if (inRoom) return;
              persistCard(action.botId, action.messageId, { answered: action.answer, dismissed: true }, action.threadId);
              return api(`/api/bots/${action.botId}/messages`, {
                method: "POST",
                body: JSON.stringify({ text: action.answer, threadId: action.threadId }),
              });
            })
            .catch((error) => {
              if (card?.requestId && host) {
                rawDispatch({ type: "answerCardFailed", botId: action.botId, messageId: action.messageId, answer: action.answer, threadId: action.threadId, groupId: action.groupId });
              }
              showError(error);
            });
          break;
        }
        case "dismissCard": {
          const { host, card, inRoom } = cardTarget(action);
          if (card?.requestId && host) {
            api(`/api/threads/${action.threadId ?? host.threadId}/respond`, {
              method: "POST",
              body: JSON.stringify({ requestId: card.requestId, ...dismissResponse(card) }),
            }).catch(() => {});
          } else if (!inRoom) {
            persistCard(action.botId, action.messageId, { dismissed: true }, action.threadId);
          }
          break;
        }
        case "newBot": { if (stoppedAtBotLimit(stateRef.current)) break;
          // A double click lands before React paints the pending state.
          if (creatingBot || stateRef.current.botCreationPending) break;
          creatingBot = true;
          rawDispatch({ type: "botCreationPending", on: true });
          void import("@/lib/new-bot")
            .then(({ makeNewBot }) => makeNewBot(action, stateRef.current.bots, wrapped, showThreadsRef.current))
            .catch(showError)
            .finally(() => {
              creatingBot = false;
              rawDispatch({ type: "botCreationPending", on: false });
            });
          break;
        }
        case "duplicateBot": { if (stoppedAtBotLimit(stateRef.current)) break;
          const source = stateRef.current.bots.find((b) => b.id === action.botId);
          if (!source) break;
          const duplicateProfile = duplicateBotProfile(source);
          // A copy of a restricted bot is restricted from its first moment.
          api("/api/bots", {
            method: "POST",
            body: JSON.stringify(restrictedCopyRequest(source)),
          })
            .then(({ bot, paused }) =>
              api(`/api/bots/${bot.id}`, {
                method: "PATCH",
                body: JSON.stringify(duplicateProfile),
              }).then(({ bot: patched }) => {
                rawDispatch({ type: "botAdded", bot: { ...bot, ...patched, messages: bot.messages } });
                if (paused) showCreatedPaused(bot.id);
              }),
            )
            .catch(showError);
          break;
        }
        case "deleteBot":
          rawDispatch({ type: "botDeletionPending", botId: action.botId, on: true });
          void requestConfirmedBotDeletion(
            action.botId,
            async (botId) => {
              // Flush first so an older debounced PATCH cannot land after a successful DELETE.
              await botPatchQueue.flush(botId);
              return api<{ notice?: string } | undefined>(`/api/bots/${botId}`, { method: "DELETE" });
            },
            (botId, answer) => {
              botPatchQueue.cancel(botId);
              rawDispatch({ type: "deleteBot", botId });
              if (answer?.notice) wrapped({ type: "notice", notice: { kind: "note", botName: null, text: answer.notice } });
            },
          )
            .catch(showError)
            .finally(() => rawDispatch({ type: "botDeletionPending", botId: action.botId, on: false }));
          break;
        case "markUnread":
          api(`/api/bots/${action.botId}`, { method: "PATCH", body: JSON.stringify({ unread: true }) }).catch(
            () => {},
          );
          break;
        case "openDataResult":
        case "select": {
          const id = action.type === "select" ? action.id : action.botId;
          const bot = stateRef.current.bots.find((b) => b.id === id);
          const group = stateRef.current.groups.find((g) => g.id === id);
          if (bot?.unread) {
            api(`/api/bots/${id}/read`, { method: "POST", body: JSON.stringify({ threadId: bot.threadId }) }).catch(() => {});
          } else if (group?.tasks?.find((task) => task.threadId === group.threadId)?.unread ?? group?.unread) {
            api(`/api/groups/${id}/read`, { method: "POST" }).catch(() => {});
          }
          break;
        }
        case "createGroup":
          api(`/api/groups`, {
            method: "POST",
            body: JSON.stringify({
              memberIds: action.memberIds,
              name: action.name,
              section: action.section,
              ...(window.ogb?.remoteClient?.active
                ? { setup: { bulletin: "", defaultResponder: { kind: "mentions" } } }
                : {}),
            }),
          })
            .then(({ group }) => {
              rawDispatch({ type: "groupPatched", group });
              rawDispatch({ type: "select", id: group.id });
            })
            .catch(showError);
          break;
        case "sendGroup": {
          const threadId =
            action.threadId ?? stateRef.current.groups.find((group) => group.id === action.groupId)?.threadId;
          const sendId = action.sendId ?? randomUuid();
          if (threadId && isRemotePwaMode() && getPwaAuth() && enqueuePwaGroupSend({ sendId, threadId, targetId: action.groupId, text: action.text, ...(action.outboxAttachments?.length ? { rawText: action.text, attachments: action.outboxAttachments } : {}), replyToId: action.replyToId, mode: action.mode, mentions: action.mentions, pointed: action.pointed, pointedChips: action.pointedChips }, () => waitForExecutionSettings(executionBotsBeforeAction))) break;
          const arrived = () => {
            const panel = stateRef.current.forkPanel;
            return sendArrived(panel?.kind === "group" && panel.ownerId === action.groupId && panel.threadId === threadId
              ? panel.messages : stateRef.current.groups.find((group) => group.id === action.groupId && group.threadId === threadId)?.messages, sendId);
          };
          void waitForExecutionSettings(executionBotsBeforeAction)
            .then(() => sendReconciled(() => api(`/api/groups/${action.groupId}/messages`, {
              method: "POST",
              body: JSON.stringify({
                text: action.text,
                replyToId: action.replyToId,
                threadId,
                sendId,
                mode: action.mode ?? "chat", ...(action.mentions?.length ? { mentions: action.mentions } : {}), ...(action.pointed?.length ? { pointed: action.pointed } : {}),
              }),
            }), arrived))
            .then((sent) => {
              if (!("body" in sent)) return;
              const body = sent.body;
              if (body?.message && typeof body.threadId === "string") {
                rawDispatch({ type: "messageAdded", threadId: body.threadId, message: body.message });
                rawDispatch({ type: "forkPanelMessage", threadId: body.threadId, message: body.message });
              }
              if (
                body?.queued &&
                typeof body.threadId === "string" &&
                typeof body.queueId === "string"
              ) {
                rawDispatch({
                  type: "optimisticMessageRemoved",
                  threadId: body.threadId,
                  sendId,
                });
                rawDispatch({
                  type: "pendingQueued",
                  threadId: body.threadId,
                  queueId: body.queueId,
                  text: action.text,
                  pointedChips: action.pointedChips,
                  pointed: action.pointed,
                  mentions: action.mentions,
                  replyToId: action.replyToId,
                  channelMode: action.mode,
                });
              }
            })
            .catch((error) => {
              if (threadId) {
                rawDispatch({ type: "optimisticMessageRemoved", threadId, sendId });
              }
              showError(error);
              action.onError?.();
            });
          break;
        }
        case "patchGroup":
          api(`/api/groups/${action.groupId}`, {
            method: "PATCH",
            body: JSON.stringify(action.patch),
          }).catch(showSavedState({ groupId: action.groupId }));
          break;
        case "deleteGroup":
          api(`/api/groups/${action.groupId}`, { method: "DELETE" }).catch(showError);
          break;
        case "setModel":
          if (action.threadId) {
            persistTaskPatch(action.botId, action.threadId, {
              modelSelection: action.selection,
              ...(action.updateBotDefault ? { updateBotDefault: true } : {}),
              ...(action.resetApprovalToAsk ? { resetApprovalToAsk: true } : {}),
            });
            break;
          }
          if (botBeforeUpdate) {
            botPatchQueue.enqueue(
              action.botId,
              { modelSelection: action.selection, threadId: botBeforeUpdate.switchingTo ?? botBeforeUpdate.threadId },
              botBeforeUpdate,
            );
          }
          break;
        case "updateTask":
          persistTaskPatch(action.botId, action.threadId, action.patch);
          break;
        case "refreshTaskPermissions": {
          const bot = stateRef.current.bots.find((candidate) => candidate.id === action.botId);
          const task = bot?.tasks?.find((candidate) => candidate.threadId === action.threadId);
          if (!bot || !task) {
            showError(new Error(t("task.threadGone")));
            break;
          }
          const mode = approvalModeFor(bot);
          const current = approvalModeFor(currentTaskBot(bot, action.threadId));
          const acknowledgeLocalAuto = action.acknowledgeLocalAuto === true;
          const bridge = desktopApprovalBridge();
          const viaBridge = mode === "custom" || current === "custom" || (mode === "full" && bridge !== undefined);
          const refreshed = viaBridge
            ? bridge
              ? bridge.setMode(action.botId, mode, {
                threadId: action.threadId, threadOnly: true, refreshPermissions: true, acknowledgeLocalAuto,
              })
              : Promise.reject(new Error(t("approvalMode.needsDesktopApp")))
            : api<{ bot: BotAnnouncement }>(`/api/bots/${action.botId}/tasks/${action.threadId}`, {
              method: "PATCH",
              body: JSON.stringify({ refreshPermissions: true, ...(acknowledgeLocalAuto ? { acknowledgeLocalAuto: true } : {}) }),
            }).then((result) => result.bot);
          void refreshed.then((updated) => {
            if (updated) rawDispatch({ type: "botPatched", bot: withTaskWrites(updated) });
          }).catch(showError);
          break;
        }
        case "followBotModel":
          void api<{ bot: BotAnnouncement; busy?: number }>(`/api/bots/${action.botId}/threads/follow-model`, { method: "POST", body: "{}" })
            .then(({ bot, busy }) => { rawDispatch({ type: "botPatched", bot: withTaskWrites(bot) }); action.onSettled?.({ busy: busy ?? 0 }); })
            .catch(showError);
          break;
        case "createProject":
          api(`/api/bots/${action.botId}/projects`, { method: "POST", body: JSON.stringify({ name: action.name, emoji: action.emoji }) })
            .then(({ bot, project }) => {
              dispatch({ type: "botPatched", bot });
              action.onCreated?.(project);
            }).catch((error) => { showError(error); action.onError?.(error instanceof Error ? error.message : String(error)); });
          break;
        case "updateProject":
          api(`/api/bots/${action.botId}/projects/${action.projectId}`, { method: "PATCH", body: JSON.stringify(action.patch) })
            .then(({ bot }) => { dispatch({ type: "botPatched", bot }); action.onSaved?.(); })
            .catch((error) => { showError(error); action.onError?.(error instanceof Error ? error.message : String(error)); });
          break;
        case "deleteProject":
          api(`/api/bots/${action.botId}/projects/${action.projectId}`, { method: "DELETE" })
            .then(({ bot }) => { dispatch({ type: "botPatched", bot }); action.onDeleted?.(); })
            .catch((error) => { showError(error); action.onError?.(error instanceof Error ? error.message : String(error)); });
          break;
        case "reorderProjects":
          api(`/api/bots/${action.botId}/projects/order`, { method: "PATCH", body: JSON.stringify({ projectIds: action.projectIds }) })
            .then(({ bot }) => { dispatch({ type: "botPatched", bot }); action.onSaved?.(); })
            .catch((error) => { showError(error); action.onError?.(error instanceof Error ? error.message : String(error)); });
          break;
        case "interrupt":
          sendStop(api, action, showError);
          break;
        case "newTask":
        case "switchTask": {
          const settle: ((failure: string | null) => void) | null = action.type === "newTask" ? newTaskOnce(action, () => dispatch(action)) : () => {};
          if (!settle) break;
          const revision = (navigation.get(action.botId) ?? 0) + 1;
          navigation.set(action.botId, revision);
          const selectedAtStart = selectionRevision.current;
          const ready = action.type === "newTask"
            ? botPatchQueue.flush(action.botId)
            : Promise.resolve();
          void ready.then(() => api<{ bot: Bot }>(action.type === "newTask"
            ? `/api/bots/${action.botId}/tasks`
            : `/api/bots/${action.botId}/tasks/${action.threadId}${action.whole ? "" : `?messages=${SWITCH_MESSAGE_COUNT}`}`, { method: "POST", body: JSON.stringify(action.type === "newTask" ? { projectId: action.projectId, cwd: action.cwd } : {}) }))
            .then((r) => {
              if (action.type === "newTask") { settle(null); action.onCreated?.(); }
              if (navigation.get(action.botId) !== revision) return;
              if (!r?.bot) { if (action.type === "switchTask") rawDispatch({ type: "switchTaskFailed", botId: action.botId, threadId: action.threadId }); return; }
              const selectsAfterCreation = action.type === "newTask" && action.cwd !== undefined;
              if (selectsAfterCreation && selectionRevision.current !== selectedAtStart) return;
              dispatch({ type: "taskSwitched", bot: r.bot });
              if (selectsAfterCreation) rawDispatch({ type: "select", id: action.botId });
            })
            .catch((error) => {
              if (action.type === "switchTask" && navigation.get(action.botId) === revision) {
                rawDispatch({ type: "switchTaskFailed", botId: action.botId, threadId: action.threadId });
              }
              const message = error instanceof Error ? error.message : String(error);
              settle(message);
              if (action.type === "newTask" && action.onError) action.onError(message);
              else showError(error);
            });
          break;
        }
        case "forkMessage": case "openForkPanel": {
          runForkEffect(action, wrapped, rawDispatch, showError);
          break;
        }
        case "renameTask":
          api(`/api/bots/${action.botId}/tasks/${action.threadId}`, {
            method: "PATCH",
            body: JSON.stringify({ title: action.title }),
          }).catch(showSavedState({ botId: action.botId }));
          break;
        case "regenerateTaskTitle":
          api(`/api/bots/${action.botId}/tasks/${action.threadId}/title`, { method: "POST" })
            .then(() => action.onSettled?.(true))
            .catch((error) => { showError(error); action.onSettled?.(false); });
          break;
        case "deleteTask":
          api<{ bot?: BotAnnouncement }>(`/api/bots/${action.botId}/tasks/${action.threadId}`, { method: "DELETE" })
            .then((r) => r?.bot && dispatch({ type: "botPatched", bot: r.bot }))
            .catch(showError);
          break;
        case "newGroupTask":
          api<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${action.groupId}/tasks`, { method: "POST", body: "{}" })
            .then(roomAnswer(action.groupId, true))
            .catch(showError);
          break;
        case "switchGroupTask":
          api<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${action.groupId}/tasks/${action.threadId}?messages=${SWITCH_MESSAGE_COUNT}`, { method: "POST" })
            .then(roomAnswer(action.groupId, true))
            .catch(showError);
          break;
        case "renameGroupTask":
        case "pinGroupTask":
        case "archiveGroupTask":
        case "setConversationTurnLimit": {
          const body = action.type === "renameGroupTask" ? { title: action.title }
            : action.type === "pinGroupTask" ? { pinned: action.pinned }
            : action.type === "archiveGroupTask" ? { archivedAt: action.archivedAt } : { turnTimeoutMinutes: action.minutes };
          const path = action.type === "setConversationTurnLimit" && action.dm ? `/api/groups/${action.groupId}` : `/api/groups/${action.groupId}/tasks/${action.threadId}`;
          api(path, { method: "PATCH", body: JSON.stringify(body) }).catch(showSavedState({ groupId: action.groupId }));
          break;
        }
        case "deleteGroupTask":
          api<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${action.groupId}/tasks/${action.threadId}`, { method: "DELETE" })
            .then(roomAnswer(action.groupId, false))
            .catch(showError);
          break;
        case "setGroupHold":
          api<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${action.groupId}/holds`, {
            method: "POST",
            body: JSON.stringify({ botId: action.botId, held: action.held }),
          })
            .then(roomAnswer(action.groupId, false))
            .catch(showError);
          break;
        case "interruptGroup":
          api(`/api/groups/${action.groupId}/interrupt`, {
            method: "POST",
            body: action.threadId ? JSON.stringify({ threadId: action.threadId }) : undefined,
          }).catch((error) => {
            showError(error);
            action.onError?.();
          });
          break;
        case "updateBot": {
          if (botBeforeUpdate) {
            botPatchQueue.enqueue(action.botId, action.patch, botBeforeUpdate);
          }
          break;
        }
        default:
          break;
      }
    };
    return wrapped;
  }, [botPatchQueue]);
  useEffect(() => followHeldTails(store, dispatch), [store, dispatch]);

  const launched = useRef(false);
  useEffect(() => {
    if (!state.hydrated || !state.config || state.cachedHydrated || launched.current) return;
    launched.current = true;
    const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
    if (bot && state.activeView === "chat" && botOpensTo(bot, showThreads) !== bot.threadId) openBot(dispatch, bot, showThreads);
  }, [state.hydrated, state.config, state.bots, state.selectedId, state.activeView, showThreads, dispatch]);

  useEffect(
    () =>
      startStoreLiveSync({
        store,
        rawDispatch,
        dispatch,
        stateRef,
        selectionRevision,
        showThreadsRef,
        botPatchQueue,
        withTaskWrites,
        runtimeFrameAction,
      }),
    [],
  );

  const instanceProbes = useRef(new Map<string, Promise<void>>());
  const refreshInstances = useCallback(async (options?: { reportErrors?: boolean; cached?: boolean }) => {
    if (isRemoteClientSession()) return;
    const path = options?.cached ? "/api/instances" : "/api/instances?fresh=1", probes = instanceProbes.current;
    const probe = probes.get(path) ?? api(path, { timeoutMs: 120_000 }).then(({ instances }) => {
      if (!Array.isArray(instances)) throw new Error(t("engineSetup.invalidStatus"));
      rawDispatch({ type: "instances", instances });
    });
    probes.set(path, probe);
    await probe.catch((error) => { if (options?.reportErrors) throw error; })
      .finally(() => { if (probes.get(path) === probe) probes.delete(path); });
  }, []);

  const refreshModels = useCallback(async (instanceId: string) => {
    const { instances } = await api(`/api/instances/${encodeURIComponent(instanceId)}/refresh-models`, {
      method: "POST",
    });
    rawDispatch({ type: "instances", instances });
  }, []);

  const lastFocusProbe = useRef(0);
  useEffect(() => {
    const onFocus = () => {
      if (isRemoteClientSession()) return;
      const now = Date.now();
      if (now - lastFocusProbe.current < 30_000) return; // a status read can run engine CLIs, and a Keychain prompt refocuses the window
      lastFocusProbe.current = now;
      void refreshInstances({ cached: true });
    };
    window.addEventListener("focus", onFocus);
    const onVisible = () => { if (document.visibilityState === "visible") onFocus(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshInstances]);

  const flushBotPatches = useCallback(
    (botId: string) => botPatchQueue.flush(botId),
    [botPatchQueue],
  );
  const value = useMemo(
    () => ({ state, dispatch, flushBotPatches, refreshInstances, refreshModels }),
    [state, dispatch, flushBotPatches, refreshInstances, refreshModels],
  );
  const ref = useMemo(() => ({ dispatch, state: () => stateRef.current }), [dispatch]), source = useMemo(() => ({ getState: store.getState, subscribe: store.subscribe, dispatch, flushBotPatches, refreshInstances, refreshModels }), [store, dispatch, flushBotPatches, refreshInstances, refreshModels]);
  return <StoreRefContext value={ref}><StoreSourceContext value={source}><StoreContext.Provider value={value}>{children}</StoreContext.Provider></StoreSourceContext></StoreRefContext>;
}

export function useStore() {
  const ctx = use(StoreContext);
  if (!ctx) throw new Error("useStore outside provider");
  return ctx;
}

export function BotEditorStore({ value, children }: { value: ReturnType<typeof useStore>; children: ReactNode }) {
  return <StoreRefContext value={null}><StoreSourceContext value={null}><StoreContext.Provider value={value}>{children}</StoreContext.Provider></StoreSourceContext></StoreRefContext>;
}
