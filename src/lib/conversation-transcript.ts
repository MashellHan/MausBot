import { loadFullThread } from "@/state/message-history";
import { optimisticMessageId } from "@/state/optimistic-send";
import { visibleMessages } from "@/state/snapshot-navigation";
import { formatTranscriptJson, formatTranscriptMarkdown, type ExportTranscriptOptions } from "./export-transcript";

export type TranscriptFormat = "markdown" | "json";

interface ConversationTranscriptOptions extends ExportTranscriptOptions {
  threadId: string;
  hasMore?: boolean;
  activeLeafId?: string | null;
  format?: TranscriptFormat;
}

function formatTranscript(format: TranscriptFormat, options: ExportTranscriptOptions): string {
  return format === "json" ? formatTranscriptJson(options) : formatTranscriptMarkdown(options);
}

/** An export reads the whole selected branch without filling the UI's bounded message cache. */
export function conversationTranscript({
  threadId,
  hasMore,
  activeLeafId,
  format = "markdown",
  ...options
}: ConversationTranscriptOptions): string | Promise<string> {
  if (!hasMore) return formatTranscript(format, options);
  return loadFullThread(threadId).then((thread) => {
    // Keep the clicked rows, including streamed text, while filling their earlier history.
    // A server-confirmed send replaces only its actual optimistic identity.
    const confirmed = new Map<string, string>();
    for (const message of thread.messages) {
      if (message.sendId && message.id !== optimisticMessageId(message.sendId)) confirmed.set(message.sendId, message.id);
    }
    const aliases = new Map<string, string>();
    for (const message of options.messages) {
      if (message.sendId && message.id === optimisticMessageId(message.sendId)) {
        const id = confirmed.get(message.sendId);
        if (id) aliases.set(message.id, id);
      }
    }
    const held = new Map(options.messages.filter((message) => !aliases.has(message.id)).map((message) => {
      const parentId = message.parentId ? aliases.get(message.parentId) : undefined;
      return [message.id, parentId ? { ...message, parentId } : message] as const;
    }));
    const loaded = new Set(thread.messages.map((message) => message.id));
    const messages = [...thread.messages.map((message) => held.get(message.id) ?? message),
      ...[...held.values()].filter((message) => !loaded.has(message.id))];
    const leaf = activeLeafId ? aliases.get(activeLeafId) ?? activeLeafId : activeLeafId;
    if (leaf && !messages.some((message) => message.id === leaf)) {
      throw new Error("The selected conversation branch is no longer available");
    }
    return formatTranscript(format, { ...options, messages: visibleMessages({ messages, activeLeafId: leaf }) });
  });
}
