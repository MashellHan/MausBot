import type { RuntimeEvent } from "../contracts.ts";
import { redactSecretsInText } from "../redact.ts";
import { stripThoughtTags } from "../../shared/thought-tags.ts";
import { visibleCoordinatorText } from "../group-goal-run.ts";

/** A finished reply as its saved message holds it. */
export function savedReplyText(text: string, botId?: string): string {
  const visible = text.includes("openmaus-goal>") ? visibleCoordinatorText(text) : text;
  return redactSecretsInText(stripThoughtTags(visible), botId);
}

/** Client view of a redacted bus event. Native executable input stays internal. */
export function publicReplyEvent(event: RuntimeEvent, speakerId?: string, botId?: string): RuntimeEvent {
  if (event.type === "request.opened") {
    const { command: _command, commandLine: _commandLine, reads: _reads, raw: _raw, ...request } = event;
    return request;
  }
  if (event.type === "item.completed" && event.itemType === "assistant_text") {
    const text = savedReplyText(event.text, botId);
    return text === event.text ? event : { ...event, text };
  }
  if (event.type === "content.delta" && event.streamKind === "assistant_text" && speakerId) return { ...event, botId: speakerId };
  return event;
}
