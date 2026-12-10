import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  ArrowUpRight,
  Crosshair,
  History,
  Highlighter,
  Loader2,
  MessageSquare,
  Plus,
  RotateCw,
  Send,
  Sparkles,
  StickyNote,
  X,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { normalizeState } from "@/lib/mascot";
import { POINT_LIMITS, pointedLabel, type PointRect } from "../../../../../shared/app-frame/point";
import { BotAvatar } from "../../../Avatar";
import { Select } from "../../../Select";
import { miniAppDisplayName } from "../../mini-app-display";
import type { MiniAppHostExtensionSnapshot } from "../types";
import { useDevMode } from "./state";

interface DragBox {
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  active: boolean;
}

function normalizedDragRect(box: DragBox): PointRect {
  const left = Math.max(0, Math.round(Math.min(box.startX, box.currentX)));
  const top = Math.max(0, Math.round(Math.min(box.startY, box.currentY)));
  const width = Math.max(1, Math.round(Math.abs(box.currentX - box.startX)));
  const height = Math.max(1, Math.round(Math.abs(box.currentY - box.startY)));
  return { left, top, width, height };
}

function computeAnchoredPopoverPosition(
  anchor: PointRect | null,
  containerWidth: number,
  containerHeight: number,
  popoverWidth: number,
  popoverHeight: number,
): { left: number; top: number } {
  const pad = 12;
  const maxW = Math.max(240, containerWidth - pad * 2);
  const w = Math.min(popoverWidth || 340, maxW);
  const h = popoverHeight || 220;
  if (!anchor || containerWidth <= 0 || containerHeight <= 0) {
    return {
      left: Math.max(pad, Math.round((containerWidth - w) / 2)),
      top: Math.max(pad, Math.round(Math.min(containerHeight - h - pad, 56))),
    };
  }
  const scaleX = anchor.viewportWidth && containerWidth > 0 ? containerWidth / anchor.viewportWidth : 1;
  const scaleY = anchor.viewportHeight && containerHeight > 0 ? containerHeight / anchor.viewportHeight : 1;
  const ax = anchor.left * scaleX;
  const ay = anchor.top * scaleY;
  const aw = anchor.width * scaleX;
  const ah = anchor.height * scaleY;

  let left = ax + aw + 10;
  if (left + w > containerWidth - pad) {
    left = ax - w - 10;
  }
  if (left < pad) {
    left = Math.max(pad, Math.min(containerWidth - w - pad, ax));
  }

  let top = ay;
  if (top + h > containerHeight - pad) {
    top = Math.max(pad, Math.min(containerHeight - h - pad, ay + ah - h));
  }
  if (top < pad) top = pad;
  return { left: Math.round(left), top: Math.round(top) };
}

export function DevModeOverlay({ host }: { host: MiniAppHostExtensionSnapshot }) {
  const devMode = useDevMode();
  const overlayRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const chipsListRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [dragBox, setDragBox] = useState<DragBox | null>(null);
  const dragBoxRef = useRef<DragBox | null>(null);
  const [dragMode, setDragMode] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ left: number; top: number }>({ left: 16, top: 48 });

  const app = host.app;
  const isActive = Boolean(devMode && app && app.status === "active");
  const {
    open = false,
    setOpen,
    popoverOpen = false,
    setPopoverOpen,
    historyOpen = false,
    setHistoryOpen,
    anchorRect = null,
    probeRegion,
    pointing = false,
    setPointing,
    selectionState = "none",
    text = "",
    setText,
    chips = [],
    editingChipId = null,
    setEditingChipId,
    setChipNote,
    removeChip,
    clearChips,
    bots = [],
    targetBot = null,
    setTargetBotId,
    threadMode = "active",
    setThreadMode,
    effectiveThreadId = null,
    previewMessages = [],
    localSent = [],
    botActivity = "idle",
    sending = false,
    sendError = "",
    send,
    openInChat,
    baselineVersion = null,
    dismissVersionPill,
    versionPillDismissed = false,
  } = devMode ?? {};

  useLayoutEffect(() => {
    if (!popoverOpen) return;
    const place = () => {
      const container = overlayRef.current?.parentElement;
      const cw = container?.clientWidth || window.innerWidth || 640;
      const ch = container?.clientHeight || window.innerHeight || 480;
      const pw = popoverRef.current?.offsetWidth || 340;
      const ph = popoverRef.current?.offsetHeight || 220;
      setPopoverPos(computeAnchoredPopoverPosition(anchorRect, cw, ch, pw, ph));
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [popoverOpen, anchorRect, chips.length, editingChipId, sendError]);

  useEffect(() => {
    if (popoverOpen) {
      inputRef.current?.focus();
    }
  }, [popoverOpen, anchorRect]);

  useEffect(() => {
    if (dragBoxRef.current) {
      dragBoxRef.current = null;
    }
    if (!pointing) {
      setDragBox(null);
      setDragMode(false);
    }
  }, [pointing]);

  if (!isActive || !devMode || !app) {
    return null;
  }

  const appTitle = miniAppDisplayName(app);
  const currentRev = host.appState?.revision ?? app.revision;
  const currentTpl = host.document?.app.templateVersion ?? app.templateVersion;
  const versionUpdated = Boolean(
    baselineVersion && (currentTpl > baselineVersion.templateVersion || currentRev > baselineVersion.revision),
  );
  const fromVersion = baselineVersion
    ? (currentTpl > baselineVersion.templateVersion ? baselineVersion.templateVersion : baselineVersion.revision)
    : currentTpl;
  const toVersion = currentTpl > (baselineVersion?.templateVersion ?? currentTpl) ? currentTpl : currentRev;

  const editingChip = chips.find((chip) => chip.id === editingChipId) ?? null;
  const editingLabel = editingChip
    ? pointedLabel(editingChip) ?? t("computer.miniApps.devMode.pointedPart")
    : "";

  const seenSendIds = new Set(
    previewMessages.map((msg) => msg.sendId).filter((id): id is string => Boolean(id)),
  );
  const currentThreadId = effectiveThreadId ?? targetBot?.threadId ?? null;
  const scopedSent = localSent.filter(
    (item) => targetBot && item.botId === targetBot.id && item.threadId === currentThreadId,
  );
  const pendingLocal = scopedSent.filter((item) => !seenSendIds.has(item.sendId));
  const recentMessages = previewMessages.slice(-8);
  const hasConversation = recentMessages.length > 0 || pendingLocal.length > 0;
  const showProgressPill = !popoverOpen && (
    botActivity === "thinking"
    || botActivity === "working"
    || (scopedSent.length > 0 && (botActivity === "done" || versionUpdated))
    || (versionUpdated && !versionPillDismissed)
  );

  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send?.();
    }
  };

  const onDragPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragMode || event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const nextBox = { startX: x, startY: y, currentX: x, currentY: y, active: true };
    dragBoxRef.current = nextBox;
    setDragBox(nextBox);
  };

  const onDragPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragBoxRef.current?.active) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const nextBox = {
      ...dragBoxRef.current,
      currentX: Math.max(0, Math.min(rect.width, event.clientX - rect.left)),
      currentY: Math.max(0, Math.min(rect.height, event.clientY - rect.top)),
    };
    dragBoxRef.current = nextBox;
    setDragBox(nextBox);
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const activeBox = dragBoxRef.current;
    if (!activeBox?.active) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    const bounds = event.currentTarget.getBoundingClientRect();
    const rect = normalizedDragRect(activeBox);
    const viewportWidth = Math.round(bounds.width || overlayRef.current?.clientWidth || 0);
    const viewportHeight = Math.round(bounds.height || overlayRef.current?.clientHeight || 0);
    dragBoxRef.current = null;
    setDragBox(null);
    setDragMode(false);
    if (rect.width >= 8 && rect.height >= 8) {
      probeRegion?.({
        ...rect,
        ...(viewportWidth > 0 ? { viewportWidth } : {}),
        ...(viewportHeight > 0 ? { viewportHeight } : {}),
      });
    }
  };

  const cancelDrag = () => {
    dragBoxRef.current = null;
    setDragBox(null);
  };

  const dragRectStyle = dragBox ? normalizedDragRect(dragBox) : null;

  return (
    <div
      ref={overlayRef}
      data-mini-app-dev-overlay
      className="pointer-events-none absolute inset-0 z-30 overflow-hidden"
    >
      {/* Top lightweight selection banner when Ask Bot selection mode is active */}
      {open && pointing && (
        <div
          role="status"
          data-mini-app-dev-point-hint
          className="pointer-events-auto absolute left-1/2 top-3 z-40 flex max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-2 rounded-full border border-hairline/70 bg-panel/95 px-3 py-1.5 text-[12px] text-ink shadow-lg backdrop-blur"
        >
          <Sparkles size={13} className="shrink-0 text-accent-text" aria-hidden="true" />
          <span className="truncate">
            {t(
              selectionState === "too-long"
                ? "computer.miniApps.devMode.pointSelectionTooLong"
                : dragMode
                  ? "computer.miniApps.devMode.dragHint"
                  : "computer.miniApps.devMode.overlayHint",
            )}
          </span>
          {host.supportsPointing && (
            <button
              type="button"
              data-mini-app-dev-drag-toggle
              aria-pressed={dragMode}
              onClick={() => setDragMode((prev) => !prev)}
              className={cn(
                "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors",
                dragMode ? "bg-accent text-white" : "bg-inset text-ink-secondary hover:text-ink",
              )}
            >
              {t("computer.miniApps.devMode.dragRegion")}
            </button>
          )}
          <button
            type="button"
            data-mini-app-dev-open-composer
            onClick={() => setPopoverOpen?.(true)}
            className="shrink-0 rounded-full bg-inset px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:text-ink"
          >
            {t("computer.miniApps.devMode.askDirectly")}
          </button>
          {hasConversation && (
            <button
              type="button"
              data-mini-app-dev-history-toggle
              onClick={() => setHistoryOpen?.(!historyOpen)}
              className="shrink-0 rounded-full bg-inset px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:text-ink"
            >
              {t("computer.miniApps.devMode.historyToggle")}
            </button>
          )}
          <button
            type="button"
            data-mini-app-dev-close
            onClick={() => setOpen?.(false)}
            aria-label={t("common.close")}
            className="rounded-full p-0.5 text-ink-secondary hover:bg-inset hover:text-ink"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Host-side drag region capture layer (only mounted while drag-region mode is active) */}
      {pointing && dragMode && (
        <div
          data-mini-app-dev-drag-surface
          onPointerDown={onDragPointerDown}
          onPointerMove={onDragPointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={cancelDrag}
          className="pointer-events-auto absolute inset-0 z-30 cursor-crosshair bg-accent/[0.03]"
        >
          {dragRectStyle && (
            <div
              data-mini-app-dev-drag-rect
              style={{
                left: `${dragRectStyle.left}px`,
                top: `${dragRectStyle.top}px`,
                width: `${dragRectStyle.width}px`,
                height: `${dragRectStyle.height}px`,
              }}
              className="pointer-events-none absolute rounded border-2 border-accent bg-accent/15"
            />
          )}
        </div>
      )}

      {/* Anchored Ask Bot Popover */}
      {popoverOpen && (
        <div
          ref={popoverRef}
          data-mini-app-dev-popover
          role="dialog"
          aria-label={`${t("computer.miniApps.devMode.drawerTitle")}: ${appTitle}`}
          style={{ left: `${popoverPos.left}px`, top: `${popoverPos.top}px` }}
          className="pointer-events-auto absolute z-40 flex w-[min(340px,calc(100%-24px))] flex-col gap-2 rounded-2xl border border-hairline/70 bg-panel/98 p-3 text-ink shadow-2xl backdrop-blur"
        >
          {/* Compact top row: Bot + thread mode + chat jump + close */}
          <div className="flex min-w-0 items-center justify-between gap-1.5">
            {targetBot ? (
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <BotAvatar
                  bot={targetBot}
                  state={normalizeState(targetBot.mascotExpression) ?? (targetBot.busy ? "working" : "happy")}
                  size={18}
                  animated={false}
                />
                <Select
                  variant="ghost"
                  size="sm"
                  data-mini-app-dev-bot-select
                  aria-label={t("computer.miniApps.devMode.targetBot")}
                  value={targetBot.id}
                  onChange={(event) => setTargetBotId?.(event.target.value)}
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

            <div className="flex shrink-0 items-center gap-1">
              {targetBot && (
                <>
                  <button
                    type="button"
                    data-mini-app-dev-thread-mode={threadMode === "active" ? "dedicated" : "active"}
                    onClick={() => setThreadMode?.(threadMode === "active" ? "dedicated" : "active")}
                    title={t(threadMode === "active" ? "computer.miniApps.devMode.threadActive" : "computer.miniApps.devMode.threadDedicated")}
                    className="rounded-md bg-inset px-1.5 py-0.5 text-[11px] font-medium text-ink-secondary hover:text-ink"
                  >
                    {t(threadMode === "active" ? "computer.miniApps.devMode.threadActive" : "computer.miniApps.devMode.threadDedicated")}
                  </button>
                  <button
                    type="button"
                    data-mini-app-dev-jump-chat
                    onClick={() => openInChat?.()}
                    aria-label={t("computer.miniApps.devMode.openInChat")}
                    title={t("computer.miniApps.devMode.openInChat")}
                    className="rounded-md p-1 text-ink-secondary hover:bg-inset hover:text-ink"
                  >
                    <ArrowUpRight size={13} aria-hidden="true" />
                  </button>
                </>
              )}
              {hasConversation && (
                <button
                  type="button"
                  data-mini-app-dev-history-toggle
                  onClick={() => setHistoryOpen?.(!historyOpen)}
                  aria-label={t("computer.miniApps.devMode.historyToggle")}
                  title={t("computer.miniApps.devMode.historyToggle")}
                  className="rounded-md p-1 text-ink-secondary hover:bg-inset hover:text-ink"
                >
                  <MessageSquare size={13} aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                data-mini-app-dev-popover-close
                onClick={() => {
                  setPopoverOpen?.(false);
                  if (!pointing) setOpen?.(false);
                }}
                aria-label={t("common.close")}
                className="rounded-md p-1 text-ink-secondary hover:bg-inset hover:text-ink"
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Selected targets */}
          <div data-mini-app-dev-chips className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 text-[11px] text-ink-secondary">
              <span>
                {chips.length > 0
                  ? t("computer.miniApps.devMode.pointedCount", { count: chips.length })
                  : t("computer.miniApps.devMode.wholeAppTarget")}
              </span>
              <div className="flex items-center gap-2">
                {host.supportsPointing && (
                  <button
                    type="button"
                    data-mini-app-dev-add-more
                    onClick={() => setPointing?.(true)}
                    className="inline-flex items-center gap-0.5 font-medium text-accent-text hover:underline"
                  >
                    <Plus size={11} aria-hidden="true" />
                    <span>{t("computer.miniApps.devMode.addPick")}</span>
                  </button>
                )}
                {chips.length > 0 && (
                  <button
                    type="button"
                    data-mini-app-dev-clear-chips
                    onClick={() => clearChips?.()}
                    className="text-ink-tertiary hover:text-ink"
                  >
                    {t("computer.miniApps.devMode.clearPoints")}
                  </button>
                )}
              </div>
            </div>

            {chips.length > 0 && (
              <div ref={chipsListRef} className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
                {chips.map((chip, index) => {
                  const label = pointedLabel(chip) ?? (chip.region?.length ? t("computer.miniApps.devMode.regionPick", { count: chip.region.length }) : t("computer.miniApps.devMode.pointedPart"));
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
                        onClick={() => setEditingChipId?.(editingChipId === chip.id ? null : chip.id)}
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
                        onClick={() => removeChip?.(chip.id)}
                        aria-label={t("computer.miniApps.devMode.removePoint", { label })}
                        className="flex size-4 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.08] hover:text-ink"
                      >
                        <X size={11} aria-hidden="true" />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}

            {editingChip && (
              <input
                data-mini-app-dev-chip-note-input
                autoFocus
                maxLength={POINT_LIMITS.note}
                value={editingChip.note ?? ""}
                onChange={(event) => setChipNote?.(editingChip.id, event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== "Escape") return;
                  event.preventDefault();
                  event.stopPropagation();
                  setEditingChipId?.(null);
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

          {sendError && (
            <p role="alert" data-mini-app-dev-error className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[12px] text-danger">
              {sendError}
            </p>
          )}

          {/* Minimal Enter-to-send composer */}
          <div className="flex flex-col gap-1.5 rounded-xl border border-hairline/60 bg-composer p-2 focus-within:border-accent/60">
            <textarea
              ref={inputRef}
              data-mini-app-dev-input
              rows={2}
              value={text}
              onChange={(event) => setText?.(event.target.value)}
              onKeyDown={onComposerKeyDown}
              disabled={!targetBot || sending}
              placeholder={targetBot
                ? t("computer.miniApps.devMode.quickPlaceholder", { name: targetBot.name })
                : t("computer.miniApps.devMode.placeholder")}
              aria-label={t("computer.miniApps.devMode.placeholder")}
              className="w-full resize-none bg-transparent text-[13px] leading-5 text-ink placeholder:text-ink-tertiary focus:outline-none disabled:opacity-50"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-ink-tertiary">{t("computer.miniApps.devMode.enterSendHint")}</span>
              <button
                type="button"
                data-mini-app-dev-send
                disabled={!targetBot || !text.trim() || sending}
                onClick={() => void send?.()}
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
      )}

      {/* On-demand floating reply history sheet */}
      {historyOpen && (
        <div
          data-mini-app-dev-history
          role="dialog"
          aria-label={`${t("computer.miniApps.devMode.drawerTitle")}: ${appTitle}`}
          className="pointer-events-auto absolute bottom-12 right-3 z-40 flex max-h-[min(380px,calc(100%-64px))] w-[min(340px,calc(100%-24px))] flex-col rounded-2xl border border-hairline/70 bg-panel/98 text-ink shadow-2xl backdrop-blur"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline/50 px-3 py-2">
            <span className="truncate text-[12px] font-semibold">
              {targetBot ? targetBot.name : t("computer.miniApps.devMode.drawerTitle")}
            </span>
            <div className="flex items-center gap-1">
              {host.onRefresh && (
                <button
                  type="button"
                  data-mini-app-dev-refresh
                  onClick={host.onRefresh}
                  aria-label={t("computer.miniApps.refresh")}
                  className="rounded-md p-1 text-ink-secondary hover:bg-inset hover:text-ink"
                >
                  <RotateCw size={12} aria-hidden="true" />
                </button>
              )}
              {host.canRestore && host.onRestorePrevious && (
                <button
                  type="button"
                  data-mini-app-dev-restore
                  onClick={host.onRestorePrevious}
                  aria-label={t("computer.miniApps.update.restorePrevious")}
                  className="rounded-md p-1 text-ink-secondary hover:bg-inset hover:text-ink"
                >
                  <History size={12} aria-hidden="true" />
                </button>
              )}
              {targetBot && (
                <button
                  type="button"
                  data-mini-app-dev-jump-chat
                  onClick={() => openInChat?.()}
                  aria-label={t("computer.miniApps.devMode.openInChat")}
                  className="rounded-md p-1 text-ink-secondary hover:bg-inset hover:text-ink"
                >
                  <ArrowUpRight size={12} aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setHistoryOpen?.(false)}
                aria-label={t("common.close")}
                className="rounded-md p-1 text-ink-secondary hover:bg-inset hover:text-ink"
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          </div>
          <div data-mini-app-dev-preview className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 py-2.5">
            {recentMessages.length === 0 && pendingLocal.length === 0 ? (
              <p className="py-4 text-center text-[12px] text-ink-secondary">
                {targetBot
                  ? t("computer.miniApps.devMode.emptyChat", { name: targetBot.name })
                  : t("computer.miniApps.devMode.noBot")}
              </p>
            ) : (
              <>
                {recentMessages.map((msg) => {
                  if (msg.kind === "activity") {
                    return (
                      <div key={msg.id} className="truncate px-1 text-[11px] text-ink-tertiary" title={msg.tool?.name}>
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
                        isUser ? "self-end bg-control text-ink" : "self-start border border-hairline/50 bg-card text-ink",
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
          </div>
          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-hairline/40 px-3 py-2">
            <button
              type="button"
              onClick={() => {
                setHistoryOpen?.(false);
                setOpen?.(true);
              }}
              className="inline-flex items-center gap-1 rounded-full bg-accent/15 px-2.5 py-1 text-[11px] font-medium text-accent-text hover:bg-accent/20"
            >
              <Sparkles size={11} aria-hidden="true" />
              <span>{t("computer.miniApps.devMode.askAgain")}</span>
            </button>
          </div>
        </div>
      )}

      {/* Lightweight collapsed progress / version-updated pill */}
      {showProgressPill && (
        <div
          role="status"
          data-mini-app-dev-progress-pill
          className="pointer-events-auto absolute bottom-3 right-3 z-30 flex items-center gap-2 rounded-full border border-hairline/70 bg-panel/95 px-3 py-1.5 text-[12px] text-ink shadow-lg backdrop-blur"
        >
          {(botActivity === "thinking" || botActivity === "working") && (
            <Loader2 size={12} className="animate-spin text-accent-text motion-reduce:animate-none" aria-hidden="true" />
          )}
          <button
            type="button"
            data-mini-app-dev-pill-open
            onClick={() => setHistoryOpen?.(!historyOpen)}
            className="font-medium hover:underline"
          >
            {botActivity === "thinking" || botActivity === "working"
              ? t("computer.miniApps.devMode.botHandling", { name: targetBot?.name ?? "Bot" })
              : versionUpdated
                ? t("computer.miniApps.devMode.updatedPill", { from: fromVersion, to: toVersion })
                : t("computer.miniApps.devMode.repliedPill")}
          </button>
          {versionUpdated && host.canRestore && host.onRestorePrevious && (
            <button
              type="button"
              data-mini-app-dev-restore
              onClick={host.onRestorePrevious}
              className="inline-flex items-center gap-1 rounded-full bg-inset px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:text-ink"
            >
              <History size={11} aria-hidden="true" />
              <span>{t("computer.miniApps.update.restorePrevious")}</span>
            </button>
          )}
          {versionUpdated && !versionPillDismissed && (
            <button
              type="button"
              onClick={() => dismissVersionPill?.()}
              aria-label={t("common.close")}
              className="rounded-full p-0.5 text-ink-tertiary hover:text-ink"
            >
              <X size={11} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
