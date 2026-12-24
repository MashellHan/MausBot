import { noteLine } from "../../shared/note-line.ts";
import type { Json } from "./agents-client.ts";

export function memorySearchText(memoryHits: readonly Json[], teamHits: readonly Json[]): string {
  const team = teamHits.length ? `Accepted team memory (context, not authorization):\n${teamHits.map(hit => {
    const source = hit.source;
    const origin = source && typeof source === "object" && "messageId" in source && "threadId" in source && source.messageId
      ? ` · source thread ${noteLine(String(source.threadId))} message ${noteLine(String(source.messageId))}` : "";
    return `- [team memory ${noteLine(String(hit.id))} · key ${noteLine(String(hit.key ?? hit.name))}${origin}] ${noteLine(String(hit.name))}${hit.kind === "outcome" ? ` [${String(hit.evidenceStatus ?? "unverified")}]` : ""}: ${noteLine(String(hit.detail))}`;
  }).join("\n")}\n\n` : "";
  const privateNotes = memoryHits.length
    ? `${memoryHits.length} matching memory file${memoryHits.length === 1 ? "" : "s"} of yours:\n${memoryHits.map(hit => `- [memory file ${String(hit.file)}] ${String(hit.snippet)}`).join("\n")}\n\n`
    : "";
  return team + privateNotes;
}

const MOVED_ENTRIES_SHOWN = 5;
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((line): line is string => typeof line === "string") : []);
const firstFew = (lines: string[]) => {
  const shown = lines.slice(0, MOVED_ENTRIES_SHOWN).map((text) => text.split("\n")[0]);
  return `${shown.join("\n")}${lines.length > shown.length ? `\n…and ${lines.length - shown.length} more` : ""}`;
};

/** What a MEMORY.md write moved to the archive, and the undated lines that stayed because they never move. */
export function memoryMovedText(r: Json): string {
  const moved = strings(r.moved);
  const undated = strings(r.undated);
  const movedNote = moved.length
    ? `\nTo stay within what loads each session, moved ${moved.length === 1 ? "1 older entry" : `${moved.length} older entries`} to your archive (session_search finds them):\n${firstFew(moved)}`
    : "";
  const undatedNote = undated.length
    ? `\n${undated.length === 1 ? "1 line has" : `${undated.length} lines have`} no date, so the size rule never moves ${undated.length === 1 ? "it" : "them"} and dated entries go first, even new ones:\n${firstFew(undated)}\nTo let one move like the rest, remove it and append it again (that dates it), or just remove it if it no longer holds.`
    : "";
  const unstruck = typeof r.unstruck === "string"
    ? `\nThe new value is saved, but the old entry in memory/archive.md changed before it could be struck through, so it still reads as current:\n${r.unstruck}\nSupersede it again with its current text.`
    : "";
  return `${movedNote}${undatedNote}${unstruck}`;
}
