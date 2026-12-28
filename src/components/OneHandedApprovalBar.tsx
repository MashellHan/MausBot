// Thumb-friendly one-handed approval bar docked directly above the Composer on mobile / remote PWA viewports.
import { useState } from "react";
import { ArrowUp, ChevronDown, ShieldCheck } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { approvalDetailText, outboundSummary } from "@/lib/approval-summary";
import { isRemotePwaMode } from "@/lib/pwa-transport";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { titledCard, toolLabel } from "./ApprovalCard";
import { isProfileApproval, isRoutineApproval, isSkillApproval, type Pending } from "./PendingApproval";

const COMMAND_TOOLS = new Set(["Bash", "shell"]);

/** True when `pending` is a standard single-step approval safe for one-handed quick confirmation above Composer.
 * Complex cards (skillBatch SHA review, profile/routine/titled durable flows) stay on their inline transcript cards. */
export function isOneHandedApprovalEligible(pending: Pending | null | undefined): pending is Pending {
  if (!pending) return false;
  const card = pending.message.card;
  if (!card) return false;
  if (card.computerAsk || card.skillBatch || card.skillRequest || card.routineRequest || card.profileRequest || card.modelRequest) return false;
  if (isSkillApproval(pending) || isRoutineApproval(pending) || isProfileApproval(pending)) return false;
  if (titledCard(card)) return false;
  return true;
}

function approvalHeadline(pending: Pending): { title: string; detail: string } {
  const card = pending.message.card;
  const outbound = card ? outboundSummary(card) : undefined;
  const detail = (pending.commandAllowlist?.command ?? (card ? approvalDetailText(card) : undefined) ?? pending.detail ?? "").trim();
  if (outbound) {
    return {
      title: outbound.headline,
      detail: outbound.summary ? `${outbound.summary}${detail ? `\n${detail}` : ""}` : detail,
    };
  }
  const action = COMMAND_TOOLS.has(pending.tool) ? t("approval.tool.runCommand") : toolLabel(pending.tool);
  return { title: action, detail };
}

export function OneHandedApprovalBar({
  pending,
  count,
  threadId,
  bot,
  onJumpToCard,
}: {
  pending: Pending;
  count: number;
  threadId: string;
  bot?: Bot;
  onJumpToCard?: () => void;
}) {
  const dispatch = useStoreDispatch();
  const ownerOrAdmin = useOwnerOrAdmin();
  const remotePwa = isRemotePwaMode();
  const [expanded, setExpanded] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const appGrant = Boolean(pending.message.card?.outboundRequest && pending.allowKey?.startsWith("app-tool:"));
  const canRememberCommand = !remotePwa && ownerOrAdmin === true && !pending.allowKey && Boolean(pending.commandAllowlist);
  const permanentGrantSuppressed =
    remotePwa && (Boolean(bot && pending.allowKey) || (ownerOrAdmin === true && !pending.allowKey && Boolean(pending.commandAllowlist)));
  const alwaysAvailable = !(appGrant && !ownerOrAdmin) && ((!remotePwa && Boolean(bot && pending.allowKey)) || canRememberCommand);
  const allowSessionAvailable = !(appGrant && !ownerOrAdmin) && !alwaysAvailable && (!pending.allowKey || remotePwa) && Boolean(pending.allowSession);
  const allowTurnAvailable = !(appGrant && !ownerOrAdmin) && Boolean(pending.allowTurn);

  const { title, detail } = approvalHeadline(pending);
  const detailsId = `one-hand-approval-${pending.requestId}`;

  const decide = (behavior: "allow" | "deny", opts: { always?: boolean; rememberCommand?: boolean; allowTurn?: boolean } = {}) => {
    if (submitting) return;
    setSubmitting(true);
    dispatch({
      type: "decideRequest",
      threadId,
      requestId: pending.requestId,
      behavior,
      message: behavior === "deny" ? "Denied by the user." : undefined,
      alwaysAllow: opts.always && !remotePwa && bot && pending.allowKey ? { botId: bot.id, key: pending.allowKey } : undefined,
      always: opts.always && (!pending.allowKey || remotePwa) && pending.allowSession ? true : undefined,
      rememberCommand: opts.rememberCommand && canRememberCommand ? true : undefined,
      allowTurn: opts.allowTurn && behavior === "allow" && pending.allowTurn ? true : undefined,
    });
  };

  return (
    <section
      role="region"
      aria-label={t("approval.aria.pending")}
      data-one-handed-approval={pending.requestId}
      className="pointer-events-auto mx-auto mb-2 w-full max-w-[var(--chat-column-max,48rem)] px-3 sm:px-4"
    >
      <div className="rounded-2xl border border-warning/40 bg-card/98 p-2.5 shadow-lg backdrop-blur">
        <div className="flex min-w-0 items-center gap-2">
          <ShieldCheck size={15} aria-hidden="true" className="shrink-0 text-warning" />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <span dir="auto" className="min-w-0 truncate text-[13px] font-medium text-ink">
                {title}
              </span>
              {count > 1 && (
                <span className="shrink-0 rounded-full bg-warning/15 px-1.5 text-[11px] leading-4 tabular-nums text-warning">
                  1/{count}
                </span>
              )}
            </div>
            {detail && !expanded && (
              <p dir="auto" className="truncate font-mono text-[11px] text-ink-secondary">
                {detail}
              </p>
            )}
          </div>
          <button
            type="button"
            data-one-handed-approval-details=""
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={() => setExpanded((open) => !open)}
            className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-[12px] font-medium text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
          >
            <span>{expanded ? t("approval.applied.hideDetails") : t("approval.applied.details")}</span>
            <ChevronDown size={13} aria-hidden="true" className={cn("transition-transform motion-reduce:transition-none", expanded && "rotate-180")} />
          </button>
        </div>

        <div id={detailsId} hidden={!expanded} className="mt-2 space-y-2 border-t border-hairline/40 pt-2">
          {detail && (
            <pre
              tabIndex={0}
              aria-label={t("approval.aria.reviewDetails")}
              className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-ink/[0.045] px-2.5 py-2 font-mono text-[12px] leading-[18px] text-ink-secondary"
            >
              {detail}
            </pre>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {allowTurnAvailable && (
              <button
                type="button"
                disabled={submitting}
                data-one-handed-approval-action="allow-turn"
                onClick={() => decide("allow", { allowTurn: true })}
                className="inline-flex min-h-9 items-center rounded-lg border border-hairline/60 bg-panel px-2.5 text-[12px] font-medium text-ink hover:bg-raised disabled:opacity-45"
              >
                {t("approval.action.allowTurn")}
              </button>
            )}
            {allowSessionAvailable && (
              <button
                type="button"
                disabled={submitting}
                data-one-handed-approval-action="allow-session"
                onClick={() => decide("allow", { always: true })}
                className="inline-flex min-h-9 items-center rounded-lg border border-hairline/60 bg-panel px-2.5 text-[12px] font-medium text-ink hover:bg-raised disabled:opacity-45"
              >
                {t("approval.action.allowSession")}
              </button>
            )}
            {alwaysAvailable && (
              <button
                type="button"
                disabled={submitting}
                data-one-handed-approval-action="always"
                onClick={() => decide("allow", canRememberCommand ? { rememberCommand: true } : { always: true })}
                className="inline-flex min-h-9 items-center rounded-lg border border-hairline/60 bg-panel px-2.5 text-[12px] font-medium text-ink hover:bg-raised disabled:opacity-45"
              >
                {t(appGrant ? "approval.action.alwaysAllowForBot" : "approval.action.alwaysAllow")}
              </button>
            )}
            {onJumpToCard && (
              <button
                type="button"
                data-one-handed-approval-jump=""
                onClick={onJumpToCard}
                className="ml-auto inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-[12px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink"
              >
                <ArrowUp size={13} aria-hidden="true" />
                <span>{t("pwa.approval.viewCard")}</span>
              </button>
            )}
          </div>
          {permanentGrantSuppressed && (
            <p className="text-[11px] text-ink-tertiary">{t("approvalMode.needsDesktopApp")}</p>
          )}
        </div>

        <div className="mt-2.5 grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={submitting}
            data-one-handed-approval-action="deny"
            onClick={() => decide("deny")}
            className="inline-flex min-h-11 items-center justify-center rounded-xl border border-hairline/70 bg-panel px-3 text-[14px] font-medium text-ink transition-colors hover:bg-raised active:scale-[0.99] focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
          >
            {t("approval.action.deny")}
          </button>
          <button
            type="button"
            disabled={submitting}
            data-one-handed-approval-action="allow"
            onClick={() => decide("allow")}
            className="inline-flex min-h-11 items-center justify-center rounded-xl bg-accent px-3 text-[14px] font-semibold text-white transition-colors hover:bg-accent/90 active:scale-[0.99] focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
          >
            {t("approval.action.allowOnce")}
          </button>
        </div>
      </div>
    </section>
  );
}
