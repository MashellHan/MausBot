import { memo, use } from "react";

import { liveToolLabel, steerCaption } from "@/lib/steer-caption";
import { useTurnLive } from "@/state/turn-status";
import type { Message } from "@/state/store";
import { ChatBusyContext } from "./MessageActions";
import { useChatRows } from "./ChatBubble";

/** Live tool frames redraw only this note, not the saved bubble around it. */
export const SteerNote = memo(function SteerNote({ message, continued }: { message: Message; continued: boolean }) {
  const { threadId } = useChatRows();
  const busy = use(ChatBusyContext);
  const live = useTurnLive(threadId);
  return (
    <div className="mt-1 text-[12px] leading-4 text-ink-tertiary">
      {steerCaption({
        steered: true,
        steerUnconfirmed: message.steerUnconfirmed,
        busy,
        continued,
        liveTool: liveToolLabel(live.status),
      })}
    </div>
  );
});
