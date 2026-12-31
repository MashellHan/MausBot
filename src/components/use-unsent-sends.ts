import { useLayoutEffect } from "react";
import { confirmSend, useFailedComposerSends, type FailedComposerSend } from "@/lib/drafts";
import { sendArrived } from "@/state/optimistic-send";
import type { Message } from "@/state/store";

/** The messages waiting beside this draft to be sent again, less those the conversation shows the server already has. */
export function useUnsentSends(draftId: string, messages: readonly Message[] | undefined): FailedComposerSend[] {
  const failedSends = useFailedComposerSends(draftId);
  useLayoutEffect(() => {
    for (const failed of failedSends) if (sendArrived(messages, failed.sendId)) confirmSend(failed.sendId);
  }, [failedSends, messages]);
  return failedSends;
}
