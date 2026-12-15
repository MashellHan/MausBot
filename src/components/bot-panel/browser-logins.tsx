import { ChevronDown, LogIn, Plus } from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { useStore, type Bot } from "@/state/store";
import { SignedInSites } from "../SignedInSites";
import { CookieImportDialog, cookieImportAvailable } from "../browser/CookieImportDialog";
import { browserScope } from "@/lib/team-browser";
import { Card, ColRow, LinkRow, NoteRow } from "./rows";

export function CollapsibleBrowserLogins({ bot, browserEnabled, onOpenBrowser }: {
  bot: Bot;
  browserEnabled: boolean;
  onOpenBrowser: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="mt-4 border-t border-hairline/50 pt-2" data-testid="bot-overview-sites">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls="bot-overview-sites-content"
        onClick={() => setExpanded((open) => !open)}
        className="flex w-full min-w-0 items-center gap-3 rounded-lg px-1 py-2 text-left hover:bg-inset focus-visible:outline-2 focus-visible:outline-accent"
      >
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink-secondary">{t("settings.sites.title")}</span>
        <ChevronDown size={15} className={cn("shrink-0 text-ink-secondary transition-transform", expanded && "rotate-180")} aria-hidden="true" />
      </button>
      <div id="bot-overview-sites-content" hidden={!expanded} className="pt-1">
        {expanded && <BrowserLogins bot={bot} browserEnabled={browserEnabled} onOpenBrowser={onOpenBrowser} />}
      </div>
    </div>
  );
}

export function BrowserLogins({ bot, browserEnabled, onOpenBrowser }: {
  bot: Bot;
  browserEnabled: boolean;
  onOpenBrowser: () => void;
}) {
  const { state } = useStore();
  const [importing, setImporting] = useState(false);
  const ownerOrAdmin = useOwnerOrAdmin();
  const profileId = bot.browserProfile ?? "";
  const profile = (state.config?.browserProfiles ?? []).find((candidate) => candidate.id === profileId);
  const temporary = profileId === "guest";
  const ownChrome = profile?.browser === "chrome" && state.config?.browserEngine?.myChrome === true;
  const sharedBy = profileId && !temporary
    ? state.bots.filter((candidate) => candidate.browserProfile === profileId).map((candidate) => candidate.name)
    : [bot.name];

  return (
    <Card anchor="logins">
      {!browserEnabled ? (
        <NoteRow>{t("botSettings.simple.loginsOff", { name: bot.name })}</NoteRow>
      ) : temporary ? (
        <NoteRow>{t("settings.profiles.temporaryHint")}</NoteRow>
      ) : ownChrome ? (
        <NoteRow>{t("settings.profiles.myChromeHint")}</NoteRow>
      ) : (
        <>
          {/* Security: reading and clearing a browser's sign-ins is the owner's or an admin's; the server refuses anyone else. */}
          {ownerOrAdmin !== false && (profileId === "" || profile) && (
            <ColRow>
              <SignedInSites bare key={`${bot.id}:${profileId}`} target={{ bot: bot.id }} sharedBy={sharedBy} disabled={Boolean(bot.busy)} />
            </ColRow>
          )}
          <NoteRow>{t("botSettings.simple.loginsHint", { name: bot.name })}</NoteRow>
          <LinkRow data-panel-action="add-login" icon={Plus} onClick={onOpenBrowser}>{t("botSettings.simple.addLogin")}</LinkRow>
          {cookieImportAvailable(state.config) && ownerOrAdmin !== false ? (
            <>
              <LinkRow data-panel-action="import-login" icon={LogIn} onClick={() => setImporting(true)}>{t("botSettings.simple.importLogin")}</LinkRow>
              <CookieImportDialog open={importing} botId={bot.id} botName={bot.name} threadId={browserScope(state.config?.team, bot.threadId).threadId ?? null} site="" onClose={() => setImporting(false)} />
            </>
          ) : null}
        </>
      )}
    </Card>
  );
}
