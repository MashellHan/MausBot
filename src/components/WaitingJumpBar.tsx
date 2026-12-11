import { useEffect, useState, type RefObject } from "react";
import { ArrowUp, CircleAlert } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { openPersonWait, overtakenQuestions, type PersonWait } from "../../shared/person-wait";
import { signInWaits } from "../../shared/sign-in-request";
import type { Message } from "@/state/store";

export interface WaitingTarget {
  messageId: string;
  label: string;
  kind: PersonWait["kind"];
}

/** The newest open wait on `path` that the person can jump to directly. */
export function activeWaitingTarget(
  path: readonly Message[],
  opts: { busy?: boolean; room?: boolean } = {},
): WaitingTarget | null {
  if (!opts.busy) return null;
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const row = path[index]!;
    const detail = row.signIn?.reason ?? (row.signIn as { instruction?: string } | undefined)?.instruction;
    if (row.kind === "signin" && row.signIn && Boolean(detail?.trim()) && row.signIn.stopped !== true && signInWaits(row.signIn)) {
      return { messageId: row.id, label: row.signIn.site || detail!.trim(), kind: "sign-in" };
    }
  }
  const wait = openPersonWait(path, overtakenQuestions(path, Boolean(opts.room)));
  if (!wait) return null;
  return { messageId: wait.messageId, label: wait.label.trim(), kind: wait.kind };
}

/** True when `messageId` is currently drawn inside `scrollRef` and intersecting the viewport. */
function useTargetInView(
  scrollRef: RefObject<HTMLElement | null>,
  transcriptRef: RefObject<HTMLElement | null>,
  messageId: string | null,
  drawn: boolean,
): boolean {
  const [inView, setInView] = useState(true);
  useEffect(() => {
    if (!messageId) {
      setInView(true);
      return;
    }
    if (!drawn) {
      setInView(false);
      return;
    }
    const root = scrollRef.current;
    const list = transcriptRef.current;
    const wrapper = list?.querySelector<HTMLElement>(`[data-mid="${CSS.escape(messageId)}"]`);
    const element = (wrapper?.lastElementChild as HTMLElement | null) ?? wrapper ?? null;
    if (!root || !element) {
      setInView(false);
      return;
    }
    const checkRect = () => {
      const rootBox = root.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      if (rootBox.height <= 0 || box.height <= 0) return false;
      return box.bottom > rootBox.top + 8 && box.top < rootBox.bottom - 8;
    };
    setInView(checkRect());
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) setInView(entry.isIntersecting);
      },
      { root, threshold: 0.1 },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [scrollRef, transcriptRef, messageId, drawn]);
  return inView;
}

export function WaitingJumpBar({
  target,
  fallbackWaiting = false,
  drawn,
  scrollRef,
  transcriptRef,
  onJump,
  className,
}: {
  target: WaitingTarget | null;
  /** True when the turn is blocked waiting but the card is in an older unloaded page. */
  fallbackWaiting?: boolean;
  drawn: boolean;
  scrollRef: RefObject<HTMLElement | null>;
  transcriptRef: RefObject<HTMLElement | null>;
  onJump: () => void;
  className?: string;
}) {
  const inView = useTargetInView(scrollRef, transcriptRef, target?.messageId ?? null, drawn);
  const visible = target ? !inView : fallbackWaiting;
  if (!visible) return null;
  const label = target?.label
    ? t("chat.jumpToWaitingNamed", { label: target.label })
    : t("chat.jumpToWaiting");
  return (
    <div className={cn("pointer-events-none flex justify-center px-5 pb-2", className)}>
      <button
        type="button"
        data-waiting-jump=""
        onClick={onJump}
        aria-label={t("chat.jumpToWaitingAria")}
        title={label}
        className="ui-pill pointer-events-auto max-w-[min(100%,26rem)] border-warning/40 bg-panel text-ink shadow-md hover:bg-raised"
      >
        <CircleAlert size={14} aria-hidden="true" className="shrink-0 text-warning" />
        <span dir="auto" className="min-w-0 truncate">{label}</span>
        <ArrowUp size={13} aria-hidden="true" className="shrink-0 text-ink-secondary" />
      </button>
    </div>
  );
}
