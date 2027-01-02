import type { Message } from "@/state/store";
import { closeUnfinishedCodeFence } from "../../shared/markdown-code-fence";
import { redactSecretsInText } from "../../shared/redact";
import { trimBlankLines } from "../../shared/system-message-guard";
import { attachmentBasename, splitTranscriptAttachments } from "./composer-attachments";
import { copyText } from "./copy-text";

export interface ExportTranscriptOptions {
  title: string;
  messages: readonly Message[];
  botName?: string;
  isGroup?: boolean;
  exportedAt?: Date;
  includeTools?: boolean;
}

export interface ExportedAttachment {
  kind: "image" | "file" | "audio";
  name: string;
  mime?: string;
  durationMs?: number;
  transcript?: string;
}

export interface ExportedCard {
  title: string;
  subtitle?: string;
  options?: string[];
  answered?: string;
}

export interface ExportedTool {
  name: string;
  label: string;
  ok?: boolean;
}

export interface ExportedTranscriptMessage {
  id: string;
  role: Message["role"];
  author: string;
  kind: Message["kind"];
  at: number;
  text?: string;
  attachments?: ExportedAttachment[];
  card?: ExportedCard;
  tool?: ExportedTool;
  hasScreenCapture?: boolean;
  replyToId?: string;
  parentId?: string | null;
}

export interface ExportedTranscriptJson {
  version: 1;
  title: string;
  isGroup: boolean;
  exportedAt: string;
  messages: ExportedTranscriptMessage[];
}

export function formatExportDate(date: Date): string {
  try {
    return date.toLocaleString("en-US", {
      dateStyle: "long",
      timeStyle: "short",
    });
  } catch {
    return date.toISOString();
  }
}

export function formatMessageTime(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return new Date(timestamp).toISOString();
  }
}

function markdownLabel(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>]/g, "\\$&");
}

function inlineCode(value: string): string {
  let delimiter = "`";
  for (const match of value.matchAll(/`+/g)) {
    if (match[0].length >= delimiter.length) delimiter = "`".repeat(match[0].length + 1);
  }
  const text = value.replace(/[\r\n]+/g, " ");
  const padding = /^[` ]|[` ]$/.test(text) ? " " : "";
  return `${delimiter}${padding}${text}${padding}${delimiter}`;
}

function safeAttachmentName(raw: string | undefined, fallback: string): string {
  return redactSecretsInText(attachmentBasename(raw ?? "") || fallback);
}

function messageAuthor(message: Message, botName?: string): string {
  if (message.role === "user") return redactSecretsInText(message.sender?.name || "User");
  return redactSecretsInText(message.from?.name || botName || "Assistant");
}

function extractMessageAttachments(
  message: Message,
  userContent: ReturnType<typeof splitTranscriptAttachments> | null,
): ExportedAttachment[] {
  const out: ExportedAttachment[] = [];
  for (const image of userContent?.images ?? []) {
    out.push({ kind: "image", name: safeAttachmentName(image.name, "image") });
  }
  for (const file of userContent?.files ?? []) {
    out.push({ kind: "file", name: safeAttachmentName(file.name, "file") });
  }
  for (const att of message.attachments ?? []) {
    if (att.kind === "file") {
      out.push({ kind: "file", name: safeAttachmentName(att.name, "file"), mime: att.mime });
    } else if (att.kind === "image") {
      out.push({ kind: "image", name: safeAttachmentName(att.name || att.path, "image"), mime: att.mime });
    } else {
      const transcript = att.text?.trim() ? redactSecretsInText(att.text.trim()) : undefined;
      out.push({
        kind: "audio",
        name: "Voice note",
        mime: att.mime,
        ...(typeof att.durationMs === "number" ? { durationMs: att.durationMs } : {}),
        ...(transcript ? { transcript } : {}),
      });
    }
  }
  return out;
}

function safeCard(message: Message): ExportedCard | undefined {
  if (message.kind === "secret" || !message.card) return undefined;
  const card: ExportedCard = { title: redactSecretsInText(message.card.title) };
  if (message.card.subtitle) card.subtitle = redactSecretsInText(message.card.subtitle);
  if (message.card.options && message.card.options.length > 0) {
    card.options = message.card.options.map((option) => redactSecretsInText(option));
  }
  if (message.card.answered) card.answered = redactSecretsInText(message.card.answered);
  return card;
}

function safeTool(message: Message, includeTools: boolean): ExportedTool | undefined {
  if (!includeTools || message.kind !== "activity" || !message.tool) return undefined;
  const name = redactSecretsInText(message.tool.name);
  const label = redactSecretsInText(message.tool.spoken || message.tool.name);
  return { name, label, ...(message.tool.ok !== undefined ? { ok: message.tool.ok } : {}) };
}

export function formatTranscriptMarkdown(options: ExportTranscriptOptions): string {
  const {
    title,
    messages,
    botName,
    isGroup = false,
    exportedAt = new Date(),
    includeTools = true,
  } = options;

  const safeTitle = redactSecretsInText(title);
  const headerTitle = isGroup ? `# Group: ${markdownLabel(safeTitle)}` : `# Thread with ${markdownLabel(safeTitle)}`;
  const lines: string[] = [
    headerTitle,
    `_Exported on ${formatExportDate(exportedAt)}_`,
    "",
    "---",
  ];

  if (!messages || messages.length === 0) {
    lines.push("", "_No messages in this conversation yet._");
    return lines.join("\n");
  }

  for (const message of messages) {
    const isUser = message.role === "user";
    const author = messageAuthor(message, botName);
    const time = formatMessageTime(message.at);

    const messageLines: string[] = [];

    const userContent = isUser ? splitTranscriptAttachments(message.text ?? "", false, false) : null;
    const rawText = userContent?.display ?? message.text;
    if (rawText?.trim()) {
      messageLines.push(closeUnfinishedCodeFence(redactSecretsInText(rawText)));
    }

    // Export display names, never private storage paths or actionable image URLs.
    for (const attachment of extractMessageAttachments(message, userContent)) {
      if (attachment.kind === "audio") {
        messageLines.push(
          attachment.transcript
            ? `🎤 _Voice note:_ ${markdownLabel(attachment.transcript)}`
            : "🎤 _Voice note_",
        );
      } else {
        messageLines.push(`📎 _Attachment:_ ${inlineCode(attachment.name)}`);
      }
    }

    const card = safeCard(message);
    if (card) {
      const cardLines = [`> 📋 **${markdownLabel(card.title)}**`];
      if (card.subtitle) {
        cardLines.push(`> ${markdownLabel(card.subtitle)}`);
      }
      if (card.options && card.options.length > 0) {
        cardLines.push(
          `> Options: ${card.options.map(inlineCode).join(", ")}`,
        );
      }
      if (card.answered) {
        cardLines.push(`> Selected: **${markdownLabel(card.answered)}**`);
      }
      messageLines.push(cardLines.join("\n"));
    }

    const tool = safeTool(message, includeTools);
    if (tool) {
      const statusIcon = tool.ok === false ? "❌" : "🔧";
      messageLines.push(`> ${statusIcon} _Used tool:_ ${inlineCode(tool.label)}`);
    }

    if (message.kind === "screen" && (message.hasImage || message.png)) {
      messageLines.push("📷 _Screen capture (image not included in Markdown export)._");
    }

    if (messageLines.length > 0) {
      lines.push("");
      lines.push(`### **${markdownLabel(author)}** _(${time})_`);
      lines.push("");
      lines.push(messageLines.join("\n\n"));
      lines.push("");
      lines.push("---");
    }
  }

  return lines.join("\n");
}

export function formatTranscriptJson(options: ExportTranscriptOptions): string {
  const {
    title,
    messages,
    botName,
    isGroup = false,
    exportedAt = new Date(),
    includeTools = true,
  } = options;

  const exportedMessages: ExportedTranscriptMessage[] = [];
  for (const message of messages ?? []) {
    const isUser = message.role === "user";
    const userContent = isUser ? splitTranscriptAttachments(message.text ?? "", false, false) : null;
    const rawText = userContent?.display ?? message.text;
    const text = rawText?.trim() ? redactSecretsInText(rawText) : undefined;
    const attachments = extractMessageAttachments(message, userContent);
    const card = safeCard(message);
    const tool = safeTool(message, includeTools);
    const hasScreenCapture = message.kind === "screen" && Boolean(message.hasImage || message.png);

    if (!text && attachments.length === 0 && !card && !tool && !hasScreenCapture) continue;

    exportedMessages.push({
      id: message.id,
      role: message.role,
      author: messageAuthor(message, botName),
      kind: message.kind,
      at: message.at,
      ...(text !== undefined ? { text } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(card ? { card } : {}),
      ...(tool ? { tool } : {}),
      ...(hasScreenCapture ? { hasScreenCapture: true } : {}),
      ...(message.replyToId !== undefined ? { replyToId: message.replyToId } : {}),
      ...(message.parentId !== undefined ? { parentId: message.parentId } : {}),
    });
  }

  const payload: ExportedTranscriptJson = {
    version: 1,
    title: redactSecretsInText(title),
    isGroup,
    exportedAt: exportedAt.toISOString(),
    messages: exportedMessages,
  };
  return JSON.stringify(payload, null, 2);
}

function filenameSlug(value: string, fallback: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 120)
      .replace(/^-|-$/g, "") || fallback
  );
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function fileDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function slugifyTranscriptFilename(title: string, date = new Date(), ext: "md" | "json" = "md"): string {
  return `${filenameSlug(title, "conversation")}-transcript-${fileDate(date)}.${ext}`;
}

export interface ExportReplyOptions {
  text: string;
  author: string;
  at: number;
}

export function formatReplyMarkdown({ text, author, at }: ExportReplyOptions): string {
  return [
    `# Reply from ${markdownLabel(redactSecretsInText(author))}`,
    `_Sent on ${formatExportDate(new Date(at))}_`,
    "",
    "---",
    "",
    closeUnfinishedCodeFence(redactSecretsInText(trimBlankLines(text))),
    "",
  ].join("\n");
}

export function replyFilename(author: string, at: number): string {
  const date = new Date(at);
  return `${filenameSlug(author, "bot")}-reply-${fileDate(date)}-${pad2(date.getHours())}${pad2(date.getMinutes())}.md`;
}

function downloadBlobFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function downloadMarkdownTranscript(filename: string, content: string): void {
  downloadBlobFile(filename, content, "text/markdown;charset=utf-8");
}

export function downloadJsonTranscript(filename: string, content: string): void {
  downloadBlobFile(filename, content, "application/json;charset=utf-8");
}

export async function copyTranscriptToClipboard(content: string | Promise<string>): Promise<boolean> {
  return (await copyText(content)) === "copied";
}
