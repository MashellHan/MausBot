import { useMemo } from "react";
import type { LocaleKey } from "@/locales";
import type { Bot, Message } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import type { TurnLive } from "@/state/turn-status";
import { cn } from "@/lib/cn";
import { focusActivityRun } from "@/lib/activity-focus";
import { activePlanSummary, activeSubagentSummary, hasPriorityLiveStatus, useChatLiveStatusKey, useTurnStatusLanguage } from "@/lib/chat-live-status";
import { useAdvancedMode } from "@/lib/interface-mode";
import { t } from "@/lib/i18n";
import { currentTurnPlanFromMessages, nowSteps, runningStep, type NowStep, type NowStepState } from "@/lib/now-steps";
import type { TurnPlanStep, TurnPlanStepStatus } from "../../shared/turn-progress";

const MARK: Record<NowStepState, string> = { done: "✓", failed: "✕", now: "●" };
const STATE: Record<NowStepState, LocaleKey> = { done: "chat.now.stateDone", failed: "chat.now.stateFailed", now: "chat.now.stateNow" };
const PLAN_MARK: Record<TurnPlanStepStatus, string> = { completed: "✓", in_progress: "●", pending: "○" };
const PLAN_STATE: Record<TurnPlanStepStatus, LocaleKey> = {
  completed: "chat.now.stateDone",
  in_progress: "chat.now.stateNow",
  pending: "chat.now.statePending",
};

export function NowCard({
  plan,
  steps,
  tail,
  onOpenActivity,
}: {
  plan?: readonly TurnPlanStep[];
  steps: readonly NowStep[];
  tail?: readonly string[];
  onOpenActivity?: () => void;
}) {
  const hasPlan = Boolean(plan && plan.length > 0);
  const completedCount = hasPlan ? plan!.filter((step) => step.status === "completed").length : 0;
  return (
    <div className="flex flex-col gap-2" data-now-card="">
      {hasPlan && (
        <div className="flex flex-col gap-1" data-now-plan="">
          <div className="flex items-baseline justify-between gap-2 text-[11px] leading-4 text-ink-tertiary">
            <span>{t("chat.now.planHeading")}</span>
            <span className="tabular-nums" data-now-plan-count="">{completedCount}/{plan!.length}</span>
          </div>
          <ol className="flex flex-col gap-1">
            {plan!.map((step, index) => (
              <li
                key={`${index}:${step.label}`}
                className="flex min-w-0 items-baseline gap-2 text-[13px] leading-5"
                data-now-plan-step={step.status}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "w-3 shrink-0 text-center text-[11px]",
                    step.status === "in_progress" ? "text-ink" : "text-ink-tertiary",
                  )}
                >
                  {PLAN_MARK[step.status]}
                </span>
                <span
                  dir="auto"
                  className={cn(
                    "min-w-0 truncate",
                    step.status === "in_progress"
                      ? "font-medium text-ink"
                      : step.status === "completed"
                        ? "text-ink-tertiary"
                        : "text-ink-secondary",
                  )}
                >
                  {step.status === "in_progress" ? (step.activeLabel ?? step.label) : step.label}
                </span>
                <span className="sr-only">{t(PLAN_STATE[step.status])}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {steps.length > 0 && (
        <ol className={cn("flex flex-col gap-1", hasPlan && "border-t border-hairline/40 pt-2")}>
          {steps.map((step) => (
            <li key={step.id} className="flex min-w-0 items-baseline gap-2 text-[13px] leading-5" data-now-step={step.state}>
              <span aria-hidden="true" className="w-3 shrink-0 text-center text-[11px] text-ink-tertiary">{MARK[step.state]}</span>
              <span dir="auto" className={cn("min-w-0 truncate", step.state === "now" ? "text-ink" : "text-ink-secondary")}>{step.label}</span>
              <span className="sr-only">{t(STATE[step.state])}</span>
            </li>
          ))}
        </ol>
      )}
      {tail && tail.length > 0 && (
        <div>
          <span className="sr-only">{t("chat.now.output")}</span>
          <pre dir="ltr" data-now-output="" className="whitespace-pre-wrap break-words rounded-lg bg-ink/[0.04] px-2 py-1.5 font-mono text-[12px] leading-[18px] text-ink-secondary">{tail.join("\n")}</pre>
        </div>
      )}
      {onOpenActivity && (
        <button type="button" onClick={onOpenActivity} className="self-start rounded text-[13px] text-ink-secondary underline-offset-2 hover:text-ink hover:underline">
          {t("chat.now.openActivity")}
        </button>
      )}
    </div>
  );
}

/** Everything the working line of a bot's chat shows: what is happening now, in each mode's words, how a long step is
 * doing, and the card it unfolds. */
export function useTurnNow(bot: Pick<Bot, "id" | "name" | "threadId">, messages: readonly Message[], lastMessage: Message | undefined, live: TurnLive) {
  const dispatch = useStoreDispatch();
  const advanced = useAdvancedMode();
  const { language, pack } = useTurnStatusLanguage(messages, live.requestMessageId);
  const phase = useChatLiveStatusKey(live);
  const turnId = live.turnId ?? lastMessage?.turnId;
  const persistedPlan = useMemo(() => (live.ended || live.plan?.length ? undefined : currentTurnPlanFromMessages(messages, turnId)), [live.ended, live.plan, messages, turnId]);
  const plan = live.ended ? undefined : (live.plan?.length ? live.plan : persistedPlan);
  const planSummary = useMemo(() => (hasPriorityLiveStatus(live) ? null : activePlanSummary(plan)), [live, plan]);
  const subagentSummary = useMemo(
    () => (hasPriorityLiveStatus(live) ? null : activeSubagentSummary(live, messages, turnId)),
    [live, messages, turnId],
  );
  const subagentPhrase = useMemo(() => {
    if (!subagentSummary || !pack) return undefined;
    if (subagentSummary.count > 1) {
      if (subagentSummary.targets.length > 0) {
        const shown = subagentSummary.targets.slice(0, 2);
        const hidden = subagentSummary.count - shown.length;
        const targets = hidden > 0 ? `${shown.join(" · ")} +${hidden}` : shown.join(" · ");
        return t("chat.activity.runningSubagentsNamed", { count: subagentSummary.count, targets }, pack);
      }
      return t("chat.activity.runningSubagents", { count: subagentSummary.count }, pack);
    }
    return subagentSummary.targets[0]
      ? t("chat.activity.runningSubagentNamed", { target: subagentSummary.targets[0] }, pack)
      : t("chat.activity.runningSubagent", undefined, pack);
  }, [subagentSummary, pack]);
  const status = live.status?.itemId && live.startedTools?.some((tool) => tool.id === live.status?.itemId) ? live.status : null;
  const steps = useMemo(() => nowSteps(messages, status), [messages, status]);
  const step = useMemo(() => runningStep(messages, live, !advanced), [messages, live, advanced]);
  const quiet = live.status && "quiet" in live.status ? live.status.quiet : undefined;
  const tail = status?.activity === "command" && "tail" in status ? status.tail : undefined;
  const remote = typeof window !== "undefined" && window.ogb?.remoteClient?.active === true;
  const openActivity = remote ? undefined : () => {
    focusActivityRun({ botId: bot.id, threadId: bot.threadId, ...(turnId ? { turnId } : {}) });
    dispatch({ type: "toggleActivity", open: true });
  };
  const planCoversSubagents = Boolean(
    planSummary
    && subagentSummary
    && subagentSummary.targets.length >= subagentSummary.count
    && subagentSummary.targets.every((target) => planSummary.text.includes(target)),
  );
  const showSubagentBesidePlan = Boolean(planSummary && subagentPhrase && !planCoversSubagents);
  const notice = !live.ended && !live.status && lastMessage?.kind === "activity" && lastMessage.tool?.name.startsWith("notice:")
    ? /[^.!?。！？]+[.!?。！？]?/u.exec(lastMessage.tool.name.slice("notice:".length).trim())?.[0]
    : undefined;
  const phrases = planSummary
    ? [showSubagentBesidePlan ? `${planSummary.text} · ${subagentPhrase}` : planSummary.text]
    : subagentPhrase
      ? [subagentPhrase]
      : phase && pack
        ? [t(phase, undefined, pack)]
        : notice
          ? [notice]
          : undefined;
  return {
    phrases,
    phase: planSummary
      ? (showSubagentBesidePlan && subagentSummary ? `${planSummary.phase}|${subagentSummary.phase}` : planSummary.phase)
      : (subagentSummary?.phase ?? phase ?? (notice ? `notice:${notice}` : undefined)),
    lang: language,
    pack,
    quiet,
    step,
    stepCount: advanced ? live.toolSteps : undefined,
    cardLabel: t("chat.now.title", { name: bot.name }),
    card: plan?.length || steps.length > 0 || tail?.length ? <NowCard plan={plan} steps={steps} tail={tail} onOpenActivity={openActivity} /> : undefined,
  };
}
