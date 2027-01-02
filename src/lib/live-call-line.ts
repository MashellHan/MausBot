import { isLiveCallRunning, type LiveMediaState } from "@/lib/live-call-media";
import type { LiveCallState } from "../../shared/wire";

export function liveLineHeldElsewhere(media: LiveMediaState, server: LiveCallState | null): boolean {
  return Boolean(server && server.status !== "ended") && !isLiveCallRunning(media.phase);
}
