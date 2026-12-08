import { useRef, type KeyboardEvent } from "react";
import {
  ArrowUpRight,
  Crosshair,
  History,
  Highlighter,
  Loader2,
  RotateCw,
  Send,
  StickyNote,
  X,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { normalizeState } from "@/lib/mascot";
import { POINT_LIMITS, pointedLabel } from "../../../../../shared/app-frame/point";
import { BotAvatar } from "../../../Avatar";
import { Select } from "../../../Select";
import { miniAppDisplayName } from "../../mini-app-display";
import type { MiniAppHostExtensionSnapshot } from "../types";
import { useDevMode } from "./state";

export function DevModeDrawer({ host }: { host: MiniAppHostExtensionSnapshot }) {
  const devMode = useDevMode();
  const chipsListRef = useRef<HTMLDivElement>(null);

  if (!devMode || !devMode.open || !host.app || host.app.status !== "active") {
    return null;
  }

  const app = host.app;
  const appTitle = miniAppDisplayName(app);
  const currentRev = host.appState?.revision ?? app.revision;
  const currentTpl = host.document?.app.templateVersion ?? app.templateVersion;
  const baseline = devMode.baselineVersion;
  const versionUpdated = Boolean(
    baseline && (currentTpl > baseline.templateVersion || currentRev > baseline.revision),
  );
  const fromVersion = baseline
    ? (currentTpl > baseline.templateVersion ? baseline.templateVersion : baseline.revision)
    : currentTpl;
  const toVersion = currentTpl > (baseline?.templateVersion ?? currentTpl) ? currentTpl : currentRev;

  const {
    pointing,
    togglePointing,
    selectionState,
    text,
    setText,
    chips,
    editingChipId,
    setEditingChipId,
    setChipNote,
    removeChip,
    clearChips,
    bots,
    targetBot,
    setTargetBotId,
    threadMode,
    setThreadMode,
    effectiveThreadId,
    previewMessages,
    localSent,
    botActivity,
    sending,
    sendError,
    send,
    openInChat,
    setOpen,
  } = devMode;

  const editingChip = chips.find((chip) => chip.id === editingChipId) ?? null;
  const editingLabel = editingChip
    ? pointedLabel(editingChip) ?? t("computer.miniApps.devMode.pointedPart")
    : "";

  const seenSendIds = new Set(
    previewMessages.map((msg) => msg.sendId).filter((id): id is string => Boolean(id)),
  );
  const currentThreadId = effectiveThreadId ?? targetBot?.threadId ?? null;
  const pendingLocal = localSent.filter(
    (item) => targetBot && item.botId === targetBot.id && item.threadId === currentThreadId && !seenSendIds.has(item.sendId),
  );
  const recentMessages = previewMessages.slice(-8);

  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <aside
      data-mini-app-dev-drawer
      role="region"
      aria-label={`${t("computer.miniApps.devMode.drawerTitle")}: ${appTitle}`}
      className={cn(
        "animate-panel-in flex min-h-0 flex-col border-l border-hairline/50 bg-panel text-ink",
        "@max-[720px]/mini-apps:absolute @max-[720px]/mini-apps:inset-y-0 @max-[720px]/mini-apps:right-0 @max-[720px]/mini-apps:z-30 @max-[720px]/mini-apps:w-[min(360px,calc(100%-24px))] @max-[720px]/mini-apps:shadow-xl",
        "@min-[720px]/mini-apps:static @min-[720px]/mini-apps:w-[360px] @min-[720px]/mini-apps:shrink-0",
      )}
    >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline/50 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-semibold text-ink" title={appTitle}>
            {t("computer.miniApps.devMode.drawerTitle")}
          </span>
          {versionUpdated ? (
            <span
              data-mini-app-dev-version-updated
              className="shrink-0 rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-medium tabular-nums text-accent-text"
            >
              {t("computer.miniApps.devMode.updatedBadge", { from: fromVersion, to: toVersion })}
            </span>
          ) : (
            <span
              data-mini-app-dev-version
              className="shrink-0 rounded-full bg-inset px-2 py-0.5 text-[11px] font-medium tabular-nums text-ink-secondary"
            >
              {t("computer.miniApps.devMode.versionBadge", { version: currentTpl || currentRev })}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {host.onRefresh && (
            <button
              type="button"
              data-mini-app-dev-refresh
              onClick={host.onRefresh}
              aria-label={t("computer.miniApps.refresh")}
              title={t("computer.miniApps.refresh")}
              className="rounded-lg p-1 text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
            >
              <RotateCw size={14} aria-hidden="true" />
            </button>
          )}
          {host.canRestore && host.onRestorePrevious && (
            <button
              type="button"
              data-mini-app-dev-restore
              onClick={host.onRestorePrevious}
              aria-label={t("computer.miniApps.update.restorePrevious")}
              title={t("computer.miniApps.update.restorePrevious")}
              className="rounded-lg p-1 text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
            >
              <History size={14} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            data-mini-app-dev-close
            onClick={() => setOpen(false)}
            aria-label={t("common.close")}
            title={t("common.close")}
            className="rounded-lg p-1 text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Target Bot + Thread controls */}
      <div className="flex shrink-0 flex-col gap-2 border-b border-hairline/40 px-3 py-2.5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          {targetBot ? (
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <BotAvatar
                bot={targetBot}
                state={normalizeState(targetBot.mascotExpression) ?? (targetBot.busy ? "working" : "happy")}
                size={20}
                animated={false}
              />
              <Select
                variant="ghost"
                size="sm"
                data-mini-app-dev-bot-select
                aria-label={t("computer.miniApps.devMode.targetBot")}
                value={targetBot.id}
                onChange={(event) => setTargetBotId(event.target.value)}
                className="min-w-0 flex-1"
              >
                {bots.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.name}
                  </option>
                ))}
              </Select>
            </div>
          ) : (
            <span className="text-[12px] text-ink-secondary">{t("computer.miniApps.devMode.noBot")}</span>
          )}

          {host.supportsPointing && (
            <button
              type="button"
              data-mini-app-dev-point
              aria-pressed={pointing}
              onClick={togglePointing}
              title={t("computer.miniApps.devMode.pointHint")}
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-[12px] font-medium transition-colors motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-focus",
                pointing
                  ? "border-accent/50 bg-accent/15 text-accent-text"
                  : "border-hairline/60 bg-card text-ink-secondary hover:bg-inset hover:text-ink",
              )}
            >
              <Crosshair size={13} aria-hidden="true" />
              <span>{t("computer.miniApps.devMode.point")}</span>
            </button>
          )}
        </div>

        {targetBot && (
          <div className="flex items-center justify-between gap-2">
            <div
              role="group"
              aria-label={t("computer.miniApps.devMode.threadMode")}
              className="inline-flex rounded-full bg-inset p-0.5 text-[11px]"
            >
              <button
                type="button"
                data-mini-app-dev-thread-mode="active"
                aria-pressed={threadMode === "active"}
                onClick={() => setThreadMode("active")}
                className={cn(
                  "rounded-full px-2.5 py-0.5 font-medium transition-colors motion-reduce:transition-none",
                  threadMode === "active" ? "bg-card text-ink shadow-sm" : "text-ink-secondary hover:text-ink",
                )}
              >
                {t("computer.miniApps.devMode.threadActive")}
              </button>
              <button
                type="button"
                data-mini-app-dev-thread-mode="dedicated"
                aria-pressed={threadMode === "dedicated"}
                onClick={() => setThreadMode("dedicated")}
                className={cn(
                  "rounded-full px-2.5 py-0.5 font-medium transition-colors motion-reduce:transition-none",
                  threadMode === "dedicated" ? "bg-card text-ink shadow-sm" : "text-ink-secondary hover:text-ink",
                )}
              >
                {t("computer.miniApps.devMode.threadDedicated")}
              </button>
            </div>

            <button
              type="button"
              data-mini-app-dev-jump-chat
              onClick={openInChat}
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-accent-text hover:bg-accent/10 focus-visible:outline-2 focus-visible:outline-focus"
            >
              <span>{t("computer.miniApps.devMode.openInChat")}</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        {pointing && (
          <div
            role="status"
            data-mini-app-dev-point-hint
            className="rounded-lg bg-accent/10 px-2.5 py-1.5 text-[12px] leading-4 text-ink"
          >
            {t(
              selectionState === "too-long"
                ? "computer.miniApps.devMode.pointSelectionTooLong"
                : "computer.miniApps.devMode.pointHint",
            )}
          </div>
        )}
      </div>

      {/* Compact Conversation Preview */}
      <div
        data-mini-app-dev-preview
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 py-2.5"
      >
        {recentMessages.length === 0 && pendingLocal.length === 0 ? (
          <p className="my-auto px-2 py-4 text-center text-[12px] leading-5 text-ink-secondary">
            {targetBot
              ? t("computer.miniApps.devMode.emptyChat", { name: targetBot.name })
              : t("computer.miniApps.devMode.noBot")}
          </p>
        ) : (
          <>
            {recentMessages.map((msg) => {
              if (msg.kind === "activity") {
                return (
                  <div
                    key={msg.id}
                    className="truncate px-1 text-[11px] text-ink-tertiary"
                    title={msg.tool?.name}
                  >
                    {msg.tool?.summary ?? msg.tool?.name}
                  </div>
                );
              }
              const isUser = msg.role === "user";
              return (
                <div
                  key={msg.id}
                  data-mini-app-dev-msg={msg.role}
                  className={cn(
                    "max-w-[92%] rounded-xl px-2.5 py-1.5 text-[12px] leading-5",
                    isUser
                      ? "self-end bg-control text-ink"
                      : "self-start border border-hairline/50 bg-card text-ink",
                  )}
                >
                  {isUser && msg.pointed && msg.pointed.length > 0 && (
                    <div className="mb-1 text-[11px] font-medium text-accent-text">
                      {t("computer.miniApps.devMode.pointedCount", { count: msg.pointed.length })}
                    </div>
                  )}
                  <div className="line-clamp-6 whitespace-pre-wrap break-words">{msg.text}</div>
                </div>
              );
            })}

            {pendingLocal.map((item) => (
              <div
                key={item.sendId}
                data-mini-app-dev-msg="user"
                className="max-w-[92%] self-end rounded-xl bg-control px-2.5 py-1.5 text-[12px] leading-5 text-ink"
              >
                {item.pointedCount > 0 && (
                  <div className="mb-1 text-[11px] font-medium text-accent-text">
                    {t("computer.miniApps.devMode.pointedCount", { count: item.pointedCount })}
                  </div>
                )}
                <div className="line-clamp-6 whitespace-pre-wrap break-words">{item.text}</div>
              </div>
            ))}
          </>
        )}

        {(botActivity === "thinking" || botActivity === "working" || botActivity === "done") && (
          <div
            role="status"
            data-mini-app-dev-status={botActivity}
            className="mt-1 flex items-center gap-1.5 text-[11px] font-medium text-ink-secondary"
          >
            {(botActivity === "thinking" || botActivity === "working") && (
              <Loader2 size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
            )}
            <span>
              {t(
                botActivity === "thinking"
                  ? "computer.miniApps.devMode.statusThinking"
                  : botActivity === "working"
                    ? "computer.miniApps.devMode.statusWorking"
                    : "computer.miniApps.devMode.statusDone",
              )}
            </span>
          </div>
        )}
      </div>

      {/* Pointed Chips + Composer */}
      <div className="flex shrink-0 flex-col gap-2 border-t border-hairline/50 bg-panel p-3">
        {chips.length > 0 && (
          <div data-mini-app-dev-chips className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 text-[11px] text-ink-secondary">
              <span>{t("computer.miniApps.devMode.pointedCount", { count: chips.length })}</span>
              <button
                type="button"
                data-mini-app-dev-clear-chips
                onClick={clearChips}
                className="text-ink-tertiary hover:text-ink"
              >
                {t("computer.miniApps.devMode.clearPoints")}
              </button>
            </div>
            <div ref={chipsListRef} className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
              {chips.map((chip, index) => {
                const label = pointedLabel(chip) ?? t("computer.miniApps.devMode.pointedPart");
                const Icon = chip.range ? Highlighter : Crosshair;
                return (
                  <span
                    key={chip.id}
                    data-mini-app-dev-chip={chip.selector}
                    title={`<${chip.tag}> ${chip.selector}${chip.note ? `\n${chip.note}` : ""}`}
                    className="inline-flex h-6 max-w-full items-center gap-1 rounded-full border border-accent/40 bg-accent/10 ps-2 pe-1 text-[12px] text-ink"
                  >
                    <Icon size={12} aria-hidden="true" className="shrink-0 text-accent-text" />
                    <button
                      type="button"
                      data-mini-app-dev-chip-note-toggle={chip.id}
                      onClick={() => setEditingChipId(editingChipId === chip.id ? null : chip.id)}
                      aria-expanded={editingChipId === chip.id}
                      className="flex min-w-0 items-center gap-1"
                    >
                      <span className="shrink-0 text-[11px] font-semibold tabular-nums text-accent-text">
                        {index + 1}
                      </span>
                      <bdi dir="auto" className="min-w-0 truncate">{label}</bdi>
                      <span className="shrink-0 text-[11px] text-ink-tertiary">{`<${chip.tag}>`}</span>
                      {chip.note ? <StickyNote size={11} aria-hidden="true" className="shrink-0 text-accent-text" /> : null}
                    </button>
                    <button
                      type="button"
                      data-mini-app-dev-chip-remove={chip.id}
                      onClick={() => removeChip(chip.id)}
                      aria-label={t("computer.miniApps.devMode.removePoint", { label })}
                      className="flex size-4 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.08] hover:text-ink"
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </span>
                );
              })}
            </div>
            {editingChip && (
              <input
                data-mini-app-dev-chip-note-input
                autoFocus
                maxLength={POINT_LIMITS.note}
                value={editingChip.note ?? ""}
                onChange={(event) => setChipNote(editingChip.id, event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== "Escape") return;
                  event.preventDefault();
                  event.stopPropagation();
                  setEditingChipId(null);
                  chipsListRef.current
                    ?.querySelector<HTMLButtonElement>(`[data-mini-app-dev-chip-note-toggle="${CSS.escape(editingChip.id)}"]`)
                    ?.focus();
                }}
                placeholder={t("computer.miniApps.devMode.pointNote", { label: editingLabel })}
                aria-label={t("computer.miniApps.devMode.pointNote", { label: editingLabel })}
                className="h-7 w-full rounded-lg border border-hairline/70 bg-inset px-2 text-[12px] text-ink outline-none focus:border-accent/60"
              />
            )}
          </div>
        )}

        {sendError && (
          <p role="alert" data-mini-app-dev-error className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[12px] text-danger">
            {sendError}
          </p>
        )}

        <div className="flex flex-col gap-1.5 rounded-xl border border-hairline/60 bg-composer p-2 focus-within:border-accent/60">
          <textarea
            data-mini-app-dev-input
            rows={2}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={onComposerKeyDown}
            disabled={!targetBot || sending}
            placeholder={t("computer.miniApps.devMode.placeholder")}
            aria-label={t("computer.miniApps.devMode.placeholder")}
            className="w-full resize-none bg-transparent text-[13px] leading-5 text-ink placeholder:text-ink-tertiary focus:outline-none disabled:opacity-50"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-ink-tertiary">{t("computer.miniApps.devMode.sendShortcut")}</span>
            <button
              type="button"
              data-mini-app-dev-send
              disabled={!targetBot || !text.trim() || sending}
              onClick={() => void send()}
              className="inline-flex items-center gap-1 rounded-full bg-ink px-3 py-1 text-[12px] font-medium text-app transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-40"
            >
              {sending ? (
                <Loader2 size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : (
                <Send size={12} aria-hidden="true" />
              )}
              <span>{t("computer.miniApps.devMode.send")}</span>
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}
