import type { Message } from "@/state/store";
import { formatElapsed } from "@/lib/working-time";
import { t } from "@/lib/i18n";
import { activityText } from "@/lib/activity-text";
import { failedTurnCause } from "../../shared/failed-turn";
import { isStoppedTurnName } from "../../shared/client-cancel";
import { localDay } from "@/lib/transcript-derivations";

export type ActivityTranscriptItem =
  | { kind: "message"; message: Message }
  | { kind: "run"; id: string; messages: Message[] };

export type TranscriptItem =
  | ActivityTranscriptItem
  | { kind: "turn"; id: string; turnId: string; label: string; messages: Message[] }
  | { kind: "files"; id: string; messages: Message[] }
  | { kind: "bundle"; id: string; message: Message; fileMessages: Message[]; messages: Message[] }
  | { kind: "handoffs"; id: string; messages: Message[] };

export function statusActivity(message: Message): { kind: "recovery" | "notice" | "stopped"; text: string } | null {
  const tool = message.kind === "activity" ? message.tool : undefined;
  const name = tool?.name;
  if (name?.startsWith("recovery:")) return { kind: "recovery", text: activityText(tool!, name.slice("recovery:".length).trim()) };
  if (name?.startsWith("notice:")) return { kind: "notice", text: activityText(tool!, name.slice("notice:".length).trim()) };
  if (name && isStoppedTurnName(name)) return { kind: "stopped", text: name.slice("stopped:".length).trim() };
  return null;
}

export function isRecoveryActivity(message: Message): boolean {
  return statusActivity(message)?.kind === "recovery";
}

export function isStatusActivity(message: Message): boolean {
  return statusActivity(message) !== null;
}

export function isToolStep(message: Message): message is Message & { tool: NonNullable<Message["tool"]> } {
  const tool = message.tool;
  if (message.kind !== "activity" || !tool) return false;
  if (message.comm || message.threadRef || message.relay || message.checkBack || message.dataResult || isStatusActivity(message)) return false;
  return failedTurnCause(tool.name) === null;
}

function foldable(message: Message): boolean {
  return isToolStep(message) && message.tool.ok === true;
}

function isFilesOnly(message: Message): boolean {
  return message.role === "bot" && message.kind === "text" && !message.text?.trim() && Boolean(message.attachments?.length)
    && message.attachments!.every((attachment) => attachment.kind !== "audio")
    && !message.media && !message.publishedPage && !message.template && !message.automation && !message.relay && !message.inbox && !message.setupOffer && !message.savedSteps;
}

type TurnFold = Extract<TranscriptItem, { kind: "turn" }>;

const isNarration = (message: Message, turnId: string) =>
  message.role === "bot" && message.kind === "text" && message.turnId === turnId && !message.turnTerminal;

/** A turn starts with the person's last message before its first row, or with that row when nobody wrote first. */
function turnStartedAt(messages: readonly Message[], firstIndex: number, fallback: number): number {
  for (let i = firstIndex - 1; i >= 0; i -= 1) if (messages[i]!.role === "user") return messages[i]!.at;
  return messages[firstIndex]?.at ?? fallback;
}

/** "Worked for 29s", or plain "Worked" for a turn under a second. */
export function workedLabel(elapsed: number): string {
  return elapsed >= 1_000 ? t("chat.run.workedFor", { elapsed: formatElapsed(elapsed) }) : t("chat.run.worked");
}

/** How long each finished turn took, keyed by its answer's id: from its start to the answer. */
export function turnDurations(messages: readonly Message[]): Map<string, number> {
  const firstIndex = new Map<string, number>();
  const durations = new Map<string, number>();
  messages.forEach((message, index) => {
    if (!message.turnId) return;
    if (!firstIndex.has(message.turnId)) firstIndex.set(message.turnId, index);
    if (message.role !== "bot" || message.kind !== "text" || !message.turnTerminal) return;
    durations.set(message.id, Math.max(0, message.at - turnStartedAt(messages, firstIndex.get(message.turnId)!, message.at)));
  });
  return durations;
}

/** Once a turn has its answer, the rows `folded` picks go behind one "Worked for 29s" chip at the first of them. */
function settledTurnFolds(messages: Message[], folded: (message: Message, turnId: string) => boolean): {
  byAnchorId: Map<string, TurnFold>;
  hiddenIds: Set<string>;
} {
  const byAnchorId = new Map<string, TurnFold>();
  const hiddenIds = new Set<string>();

  messages.forEach((terminal, terminalIndex) => {
    if (
      terminal.role !== "bot" ||
      terminal.kind !== "text" ||
      !terminal.turnId ||
      !terminal.turnTerminal
    ) return;
    const turnId = terminal.turnId;
    const before = messages.slice(0, terminalIndex);
    const rows = before.filter((message) => folded(message, turnId));
    if (!rows.length) return;

    const firstIndex = before.findIndex((message) => message.turnId === turnId);
    const startedAt = turnStartedAt(messages, firstIndex, rows[0].at);
    const label = workedLabel(Math.max(0, terminal.at - startedAt));
    byAnchorId.set(rows[0].id, { kind: "turn", id: `turn:${turnId}`, turnId, label, messages: rows });
    for (const message of rows) hiddenIds.add(message.id);
  });

  return { byAnchorId, hiddenIds };
}

/** The text a member wrote just before its question card is what the card asks about, so it is part of the answer. */
function askedAboutIds(messages: readonly Message[]): Set<string> {
  const ids = new Set<string>();
  let lastText: Message | undefined;
  for (const message of messages) {
    if (message.role === "user") lastText = undefined;
    else if (message.kind === "text") lastText = message;
    else if (message.kind === "options" && message.card?.requestType === "question" && lastText && lastText.from?.botId === message.from?.botId) {
      ids.add(lastText.id);
      lastText = undefined;
    }
  }
  return ids;
}

/** A room shows a member's answer, not its working notes. */
function assistantTurnFolds(messages: Message[]) {
  const askedAbout = askedAboutIds(messages);
  return settledTurnFolds(messages, (message, turnId) => isNarration(message, turnId) && !askedAbout.has(message.id));
}

/** A conversation keeps the bot's own progress lines and folds only its finished tool steps. */
function toolStepFolds(messages: Message[]) {
  return settledTurnFolds(messages, (message, turnId) => message.turnId === turnId && foldable(message));
}

export function roomTurnFolds(messages: Message[]): {
  byTerminalId: Map<string, TurnFold>;
  hiddenIds: Set<string>;
} {
  const { byAnchorId, hiddenIds } = assistantTurnFolds(messages);
  const terminals = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "bot" && message.kind === "text" && message.turnId && message.turnTerminal) terminals.set(message.turnId, message.id);
  }
  const byTerminalId = new Map<string, TurnFold>();
  for (const fold of byAnchorId.values()) {
    const terminalId = terminals.get(fold.turnId);
    if (terminalId) byTerminalId.set(terminalId, fold);
  }
  return { byTerminalId, hiddenIds };
}

function group(messages: Message[], foldAssistantTurns: boolean): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const folds = foldAssistantTurns
    ? toolStepFolds(messages)
    : { byAnchorId: new Map<string, TurnFold>(), hiddenIds: new Set<string>() };
  let run: Message[] = [];
  let files: Message[] = [];
  const flush = () => {
    if (run.length > 1) items.push({ kind: "run", id: `run:${run[0].id}`, messages: run });
    else if (files.length > 1) items.push({ kind: "files", id: `files:${files[0].id}`, messages: files });
    else for (const message of [...run, ...files]) items.push({ kind: "message", message });
    run = [];
    files = [];
  };
  for (const message of messages) {
    const turn = folds.byAnchorId.get(message.id);
    if (turn) {
      flush();
      items.push(turn);
      continue;
    }
    if (folds.hiddenIds.has(message.id) || message.reaction || message.waitContinuation) continue;
    if (foldable(message)) {
      const first = run[0];
      if (
        files.length ||
        first &&
        (first.role !== message.role ||
          first.from?.botId !== message.from?.botId ||
          localDay(first.at) !== localDay(message.at))
      ) {
        flush();
      }
      run.push(message);
      continue;
    }
    if (foldAssistantTurns && isFilesOnly(message)) {
      const first = files[0];
      if (!first || message.reactions?.length || turnKeyOf(first) !== turnKeyOf(message) || first.from?.botId !== message.from?.botId || localDay(first.at) !== localDay(message.at)) flush();
      files.push(message);
      continue;
    }
    flush();
    items.push({ kind: "message", message });
  }
  flush();
  return items;
}

export function groupActivityRuns(messages: Message[]): ActivityTranscriptItem[] {
  return group(messages, false) as ActivityTranscriptItem[];
}

const turnKeyOf = (message: Message): string | undefined => message.turnId ?? message.sentInTurn;

function isMergeableReplyText(message: Message): boolean {
  return message.role === "bot" && message.kind === "text" && Boolean(message.text?.trim())
    && !message.media && !message.publishedPage && !message.template && !message.automation
    && !message.relay && !message.inbox && !message.setupOffer && !message.savedSteps
    && !message.reactions?.length;
}

function isQuietBetween(item: TranscriptItem, showToolCalls: boolean): boolean {
  if (showToolCalls) return false;
  if (item.kind === "turn" || item.kind === "run") return true;
  return item.kind === "message" && item.message.kind === "activity" && isToolStep(item.message);
}

/** Merge files-only bot lines (`attach_file` in the same turn, before or after the reply text) directly into
 * the turn's text reply so attachments and prose render together in a single human-like message bubble. */
export function mergeTurnReplyFiles(items: readonly TranscriptItem[], showToolCalls: boolean): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  let pendingFiles: Message[] = [];
  let betweenQuiet: TranscriptItem[] = [];

  const canAttachToReply = (reply: Message, files: readonly Message[]): boolean => {
    const first = files[0];
    if (!first || !isMergeableReplyText(reply)) return false;
    const fileTurn = turnKeyOf(first);
    const replyTurn = turnKeyOf(reply);
    if (!fileTurn || !replyTurn || fileTurn !== replyTurn) return false;
    if (files.some((row) => Boolean(row.reactions?.length))) return false;
    return first.from?.botId === reply.from?.botId && localDay(first.at) === localDay(reply.at);
  };

  /** Look back past any hidden tool rows to find a preceding reply or bundle from the same turn. */
  const findTrailingReplyIndex = (): number => {
    for (let i = out.length - 1; i >= 0; i -= 1) {
      const candidate = out[i]!;
      if (isQuietBetween(candidate, showToolCalls)) continue;
      if (candidate.kind === "bundle" || (candidate.kind === "message" && isMergeableReplyText(candidate.message))) return i;
      return -1;
    }
    return -1;
  };

  const flushFiles = () => {
    if (pendingFiles.length) {
      const targetIndex = findTrailingReplyIndex();
      if (targetIndex >= 0) {
        const target = out[targetIndex]!;
        const reply = target.kind === "bundle" ? target.message : (target as Extract<TranscriptItem, { kind: "message" }>).message;
        if (canAttachToReply(reply, pendingFiles)) {
          const prevFiles = target.kind === "bundle" ? target.fileMessages : [];
          const nextFiles = [...prevFiles, ...pendingFiles];
          const nextMessages = target.kind === "bundle"
            ? [...target.messages, ...pendingFiles]
            : [reply, ...pendingFiles];
          out[targetIndex] = { kind: "bundle", id: reply.id, message: reply, fileMessages: nextFiles, messages: nextMessages };
          if (betweenQuiet.length) out.push(...betweenQuiet);
          pendingFiles = [];
          betweenQuiet = [];
          return;
        }
      }
    }
    if (pendingFiles.length > 1) out.push({ kind: "files", id: `files:${pendingFiles[0]!.id}`, messages: pendingFiles });
    else if (pendingFiles.length === 1) out.push({ kind: "message", message: pendingFiles[0]! });
    if (betweenQuiet.length) out.push(...betweenQuiet);
    pendingFiles = [];
    betweenQuiet = [];
  };

  for (const item of items) {
    if (item.kind === "files" || (item.kind === "message" && isFilesOnly(item.message))) {
      const incoming = item.kind === "files" ? item.messages : [item.message];
      const first = pendingFiles[0];
      const incomingFirst = incoming[0]!;
      const firstKey = first ? turnKeyOf(first) : undefined;
      const incomingKey = turnKeyOf(incomingFirst);
      const sameGroup = Boolean(
        first
        && firstKey
        && firstKey === incomingKey
        && !incomingFirst.reactions?.length
        && first.from?.botId === incomingFirst.from?.botId
        && localDay(first.at) === localDay(incomingFirst.at),
      );
      if (pendingFiles.length && !sameGroup) flushFiles();
      if (pendingFiles.length && betweenQuiet.length) {
        out.push(...betweenQuiet);
        betweenQuiet = [];
      }
      pendingFiles.push(...incoming);
      continue;
    }

    if (pendingFiles.length && isQuietBetween(item, showToolCalls)) {
      betweenQuiet.push(item);
      continue;
    }

    if (pendingFiles.length && item.kind === "message" && canAttachToReply(item.message, pendingFiles)) {
      if (betweenQuiet.length) out.push(...betweenQuiet);
      out.push({ kind: "bundle", id: item.message.id, message: item.message, fileMessages: pendingFiles, messages: [...pendingFiles, item.message] });
      pendingFiles = [];
      betweenQuiet = [];
      continue;
    }

    flushFiles();
    out.push(item);
  }
  flushFiles();
  return out;
}

function isCompactableHandoff(message: Message): boolean {
  if (message.kind !== "activity" || !message.tool) return false;
  if (message.dataResult || isStatusActivity(message) || failedTurnCause(message.tool.name) !== null) return false;
  return Boolean(message.threadRef || message.comm || message.relay || message.checkBack);
}

/** In Raw mode, merge consecutive thread/handoff activity chips into a single collapsible group
 * so multiple dispatch/waiting/reply pills do not stack vertically in the transcript. */
export function compactRawHandoffItems(items: readonly TranscriptItem[], showToolCalls: boolean): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  let cluster: Message[] = [];
  let trailingQuiet: TranscriptItem[] = [];
  const flush = () => {
    if (cluster.length > 1) {
      out.push({ kind: "handoffs", id: `handoffs:${cluster[0]!.id}`, messages: cluster });
    } else if (cluster.length === 1) {
      out.push({ kind: "message", message: cluster[0]! });
    }
    if (trailingQuiet.length) out.push(...trailingQuiet);
    cluster = [];
    trailingQuiet = [];
  };
  for (const item of items) {
    if (item.kind === "message" && isCompactableHandoff(item.message)) {
      const first = cluster[0];
      if (first && localDay(first.at) !== localDay(item.message.at)) flush();
      // Keep any hidden tool/digest rows that sat between consecutive handoffs outside the cluster only if no cluster matched.
      if (cluster.length && trailingQuiet.length) {
        out.push(...trailingQuiet);
        trailingQuiet = [];
      }
      cluster.push(item.message);
      continue;
    }
    if (cluster.length && !showToolCalls && (item.kind === "turn" || item.kind === "run")) {
      trailingQuiet.push(item);
      continue;
    }
    if (cluster.length && !showToolCalls && item.kind === "message" && item.message.kind === "activity" && isToolStep(item.message)) {
      trailingQuiet.push(item);
      continue;
    }
    flush();
    out.push(item);
  }
  flush();
  return out;
}

export function groupTranscript(messages: Message[]): TranscriptItem[] {
  return group(messages, true);
}

const MAX_NAMES = 3;

export function describeRun(messages: Message[], label: (tool: NonNullable<Message["tool"]>) => string = (tool) => tool.label ?? activityText(tool, tool.name)): string {
  const counts = new Map<string, number>();
  for (const message of messages) {
    const name = message.tool ? label(message.tool) : "";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const names = [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
  const shown = names.slice(0, MAX_NAMES).join(", ");
  const rest = names.length > MAX_NAMES ? ` ${t("chat.run.more", { count: names.length - MAX_NAMES })}` : "";
  return t("chat.run.steps", { count: messages.length, tools: `${shown}${rest}` });
}
