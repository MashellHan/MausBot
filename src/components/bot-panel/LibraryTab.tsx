import { AppWindow, Brain, ChevronDown, FileText, Folder, Globe, Zap } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import { t } from "@/lib/i18n";
import { usePageOpener } from "@/lib/page-open";
import { isRemotePwaMode } from "@/lib/pwa-transport";
import { shortPath } from "@/lib/short-path";
import { SIDEBAR_INLINE, TWO_SIDE_PANELS_FIT, useMediaQuery } from "@/lib/use-media-query";
import { useShowThreads } from "@/lib/thread-preferences";
import { openBotThread, type Bot } from "@/state/store";
import { AttachedFileChip } from "../AttachmentPreview";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { skillSwitchOn, useManagedSkills } from "../bot-settings/SkillsSection";
import type { SimplePageId } from "./page-registry";
import { Card, CardLabel, NavRow, panelTabStackCls } from "./rows";
import { panelMemoryNotes } from "./memory-notes";
import { useMemoryDoc } from "./use-memory-doc";
import { useStoreDispatch } from "@/state/store-select";
import { LibraryThumbnail } from "./LibraryThumbnail";
import { allLibraryItems, libraryItems, threadLabel } from "./library-items";
import { useBotLibrary } from "./use-bot-library";

export { libraryItems, type LibraryItems } from "./library-items";

/** Each group shows its newest few; Show all opens the rest in place. */
export const LIBRARY_SHOWN = 20;

const fileName = (path: string) => path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);

function ShowAll({ group, onClick }: { group: string; onClick: () => void }) {
  return (
    <button type="button" data-library-more={group} aria-expanded={false} onClick={onClick}
      className="mt-0.5 flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-ink/[0.04] hover:text-ink">
      <ChevronDown size={14} aria-hidden="true" />
      {t("botPanel.library.showAll")}
    </button>
  );
}

/** `onOpened`: shown inside every bot's Library (AllBotsLibrary), which closes once a page, app or chat is opened. */
export function LibraryTab({ bot, onOpen, embedded = false, onOpened }: { bot: Bot; onOpen?: (page: SimplePageId) => void; embedded?: boolean; onOpened?: () => void }) {
  const dispatch = useStoreDispatch();
  const { capabilities } = useDesktopCapabilities();
  const openPage = usePageOpener();
  const phone = !useMediaQuery(SIDEBAR_INLINE, true);
  const computerOverlay = !useMediaQuery(TWO_SIDE_PANELS_FIT, true);
  const skills = useManagedSkills(bot);
  const memory = useMemoryDoc(bot);
  const showThreads = useShowThreads();
  const remote = useBotLibrary(bot);
  const local = useMemo(() => libraryItems(bot, undefined, !embedded), [bot, embedded]);
  const { pages, apps, shared, unshared } = useMemo(() => allLibraryItems(bot, local, remote), [bot, local, remote]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const shown = <T,>(group: string, items: T[]) => (open.has(group) ? items : items.slice(0, LIBRARY_SHOWN));
  const more = (group: string, items: readonly unknown[]): ReactNode => !open.has(group) && items.length > LIBRARY_SHOWN
    ? <ShowAll group={group} onClick={() => setOpen((groups) => new Set(groups).add(group))} /> : null;
  const showInChat = (threadId: string, messageId: string) => {
    // The window over every bot's Library may belong to another bot: its own open chat only needs the bot selected,
    // which keeps the loaded messages, so the focus below finds the item.
    if (threadId !== bot.threadId) openBotThread(dispatch, bot, threadId, showThreads);
    else if (onOpened) dispatch({ type: "select", id: bot.id });
    dispatch({ type: "focusMessage", threadId, messageId });
    if (embedded ? computerOverlay : phone) dispatch({ type: embedded ? "toggleComputer" : "toggleSettings", open: false });
    onOpened?.();
  };
  const skillsOn = skills.skills.filter(skillSwitchOn).length;
  const notes = memory.docs ? panelMemoryNotes(memory.docs).length : null;
  const pinnedFolder = bot.tasks?.find((task) => task.threadId === bot.threadId)?.cwd;
  const currentFolder = pinnedFolder === undefined ? bot.cwd : pinnedFolder;
  const memoryValue = bot.memoryEnabled === false ? t("botPanel.memory.off")
    : notes === null ? (memory.error ? t("botPanel.memory.nothingYet") : undefined)
    : notes === 0 ? t("botPanel.memory.nothingYet")
    : notes === 1 ? t("botPanel.memory.note") : t("botPanel.memory.notes", { count: notes });
  const keeps = (
    <Card anchor="keeps">
      {!isRemotePwaMode() && <NavRow data-panel-page="memory" icon={Brain} title={t("botPanel.memoryRow")} value={memoryValue} onClick={() => onOpen?.("memory")} />}
      <NavRow
        data-panel-page="skills"
        icon={Zap}
        title={t("botSettings.simple.skills")}
        value={skills.loading ? undefined : skillsOn > 0 ? skillsOn : t("botPanel.none")}
        onClick={() => onOpen?.("skills")}
      />
      <NavRow
        data-panel-page="folder"
        icon={Folder}
        title={t("computer.files.folder")}
        hint={embedded && pinnedFolder !== undefined ? t("computer.files.pinnedFolderHint") : undefined}
        value={embedded
          ? currentFolder ? shortPath(currentFolder, capabilities.host?.homeDir)
            : currentFolder === null ? t("computer.files.homeFolder") : t("computer.files.privateFolder", { name: bot.name })
          : bot.cwd ? shortPath(bot.cwd, capabilities.host?.homeDir) : t("botPanel.folder.private")}
        onClick={() => onOpen?.("folder")}
      />
    </Card>
  );

  if (!embedded && pages.length + apps.length + shared.length + unshared.length === 0) {
    return (
      <div data-panel-tabpanel="library" className={panelTabStackCls}>
        <p data-panel-empty="library" className="px-3 py-7 text-center text-[13px] leading-[18px] text-ink-tertiary">
          {t("botPanel.library.empty")}
        </p>
        {!onOpened && keeps}
      </div>
    );
  }
  return (
    <div data-panel-tabpanel={embedded ? undefined : "library"} className={panelTabStackCls}>
      {embedded && keeps}
      {/* A card and its Show all are one item of the stack, so the button stays right under its card. */}
      {pages.length > 0 && (
        <div>
          <Card label={t("botPanel.library.pages")} anchor="pages">
            {shown("pages", pages).map((page) => (
              <NavRow key={page.url} data-panel-row="page" icon={Globe} title={<span className="block truncate">{page.title}</span>}
                hint={<span className="block truncate">{threadLabel(bot, page.threadId, showThreads) ?? page.url}</span>} onClick={() => { openPage(page.url); onOpened?.(); }} />
            ))}
          </Card>
          {more("pages", pages)}
        </div>
      )}
      {apps.length > 0 && (
        <div>
          <Card label={t("botPanel.library.apps")} anchor="apps">
            {shown("apps", apps).map((app) => {
              const label = threadLabel(bot, app.threadId, showThreads);
              return <NavRow key={`${app.threadId}:${app.messageId}`} data-panel-row="app" icon={AppWindow} title={<span className="block truncate">{app.title}</span>}
                hint={label && <span className="block truncate">{label}</span>} onClick={() => showInChat(app.threadId, app.messageId)} />;
            })}
          </Card>
          {more("apps", apps)}
        </div>
      )}
      {!embedded && shared.length + unshared.length > 0 && (
        <section data-panel-card="files">
          <CardLabel>{t("botPanel.library.files")}</CardLabel>
          <ul className="flex flex-col gap-1.5">
            {shown("files", shared).map((item) => (
              <li key={`${item.threadId}:${item.messageId}:${item.file.path}`} className="min-w-0">
                <AttachedFileChip file={item.file} message={{ threadId: item.threadId, messageId: item.messageId }} linked={item.file.linked} note={threadLabel(bot, item.threadId, showThreads)} className="w-full max-w-none"
                  icon={<LibraryThumbnail file={item.file} message={{ threadId: item.threadId, messageId: item.messageId }} />} />
              </li>
            ))}
            {(open.has("files") ? unshared : unshared.slice(0, Math.max(0, LIBRARY_SHOWN - shared.length))).map((path) => (
              <li key={path} title={t("computer.files.notSharedHint")} className="flex min-w-0 items-center gap-2 rounded-lg border border-hairline/40 px-2.5 py-2">
                <FileText size={14} className="shrink-0 text-ink-secondary" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{fileName(path)}</span>
                <span className="shrink-0 text-[11px] text-ink-tertiary">{t("computer.files.notShared")}</span>
              </li>
            ))}
          </ul>
          {more("files", [...shared, ...unshared])}
        </section>
      )}
      {!embedded && keeps}
    </div>
  );
}
