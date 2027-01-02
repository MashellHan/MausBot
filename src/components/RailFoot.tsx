import { useEffect, useState } from "react";
import { CreditCard, LifeBuoy, Megaphone, UsersRound } from "lucide-react";

import { FEEDBACK_URL, HELP_CENTER_URL, RELEASES_URL, openExternalLink } from "@/lib/app-links";
import { t } from "@/lib/i18n";

import { SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";
import { helpMenuItems, simpleUpdateTop, useRailPlanEntry, useUpdateEntry, type PlanEntry } from "./rail-foot-helpers";
import { buttonClass, UsageDial } from "./rail-foot-recipe";
import { RailUsage } from "./RailUsage";

interface FootView {
  plan: PlanEntry | null;
  /** This computer is the place on screen: the foot's rings read its AIs and its resources, and no other place's. */
  thisComputer: boolean;
  unread: boolean;
  help: SidebarMenuItem[];
  onMenu: (open: boolean) => void;
}

function FootButtons({ view }: { view: FootView }) {
  const { plan, unread, help, onMenu } = view;
  const [usageOpen, setUsageOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const expanded = usageOpen || helpOpen;
  useEffect(() => { onMenu(expanded); }, [expanded, onMenu]);
  const planLabel = plan?.line ? `${t("settings.page.plan")} · ${plan.line}` : t("settings.page.plan");
  const newsLabel = unread ? `${t("announcements.title")} · ${t("announcements.new")}` : t("announcements.title");
  const helpLabel = t("sidebar.menu.helpShort");
  const mapLabel = t("sidebar.nav.teamMap");
  return (
    <div data-rail-shortcuts="" className="group/shortcuts flex shrink-0 flex-col items-center gap-2">
      <button type="button" data-sidebar-shortcut="team-map" aria-label={mapLabel} title={mapLabel} onClick={() => railAct("team-map")} className={buttonClass()}>
        <UsersRound size={16} aria-hidden="true" />
      </button>
      {plan && <button type="button" data-sidebar-shortcut="plan" aria-label={planLabel} title={planLabel} onClick={() => railAct("plan")} className={buttonClass()}>
        <CreditCard size={16} aria-hidden="true" />
        {plan.percent !== null && <UsageDial percent={plan.percent} size={28} />}
      </button>}
      <RailUsage thisComputer={view.thisComputer} onMenu={setUsageOpen} />
      <button type="button" data-sidebar-shortcut="announcements" aria-label={newsLabel} title={newsLabel} onClick={() => railAct("announcements")} className={buttonClass()}>
        <Megaphone size={16} aria-hidden="true" />
        {unread && <span aria-hidden="true" data-shortcut-dot="" className="absolute end-0.5 top-0.5 size-2 rounded-full bg-danger ring-2 ring-(--rail-surface)" />}
      </button>
      <SidebarPopoverMenu
        items={help}
        ariaLabel={helpLabel}
        onOpenChange={setHelpOpen}
        triggerClassName="shrink-0 rounded-lg"
        triggerTitle={helpLabel}
        renderTrigger={({ open }) => (
          <span data-sidebar-shortcut="help" className={buttonClass(open)}>
            <LifeBuoy size={16} aria-hidden="true" />
          </span>
        )}
      />
    </div>
  );
}

/** What the foot asks the page beside it to open; main accepts only these (RAIL_ACTIONS, electron/chrome-rail.mjs). */
type RailAction = import("../../electron/chrome-rail.mjs").RailAction;
const railAct = (action: RailAction) => void window.ogb?.rail?.act?.(action)?.catch(() => {});

/** The window rail's foot, on the rail's own page: what it opens, it asks the page beside it to open (RailFootRelay), and
 * that page says when it has news. The rail's page has no store of its own; the plan comes from this desktop's account. */
export function RailFoot({ onMenu, thisComputer }: { onMenu: (open: boolean) => void; thisComputer: boolean }) {
  const plan = useRailPlanEntry();
  // Null until the page beside says it can open what these buttons ask for (RailFootRelay): none on an older Cloud's
  // page, or before a page is past its sign-in. That page's own account menu keeps them meanwhile.
  const [unread, setUnread] = useState<boolean | null>(null);
  useEffect(() => window.ogb?.rail?.onUnread?.(setUnread), []);
  useEffect(() => { if (unread === null) onMenu(false); }, [unread, onMenu]);
  const entry = useUpdateEntry(false);
  // A ready or failed update is raised to the account menu's top row, so Help doesn't offer it twice.
  const update = entry && !simpleUpdateTop(entry) ? entry.item : null;
  const help = helpMenuItems({ update,
    onShortcuts: () => railAct("shortcuts"),
    onAbout: () => railAct("about"),
    onHelp: () => void openExternalLink(HELP_CENTER_URL),
    onFeedback: () => void openExternalLink(FEEDBACK_URL),
    onWhatsNew: () => void openExternalLink(RELEASES_URL),
  });
  return unread === null ? null : <FootButtons view={{ plan, unread, help, thisComputer, onMenu }} />;
}
