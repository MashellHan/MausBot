import { useState } from "react";
import { t } from "@/lib/i18n";
import { AdminOnly } from "../../AdminOnly";
import { BrowserProfilesRow } from "../../AppSettingsRows";
import { BrowserIdleTimeoutRow, BrowserProxyRow, BuiltInBrowserRow, NewBrowserSettings, ServerSitesRow } from "../../BrowserSettingsRows";
import { LocalComputerSection } from "../../LocalComputerSection";
import { SavedStepsRow } from "../../SavedStepsRow";
import { SettingsDisclosureRow, SettingsGroup, SettingsRows } from "../../SettingsPrimitives";
import { AdvancedSection } from "../AdvancedSection";
import { DesktopKinds } from "../DesktopKinds";
import { useSettingsShell } from "../settings-shell";

export function DesktopsPage() {
  const { anchor } = useSettingsShell();
  const [details, setDetails] = useState(anchor === "desktop-details");
  return <>
    <SettingsGroup label={t("settings.desktops.browserSection")} block="browser">
      <SettingsRows><BuiltInBrowserRow /><BrowserIdleTimeoutRow /><ServerSitesRow /><BrowserProxyRow /><AdvancedSection anchor="new-browser" also={["browser"]}><div data-settings-block="new-browser" className="contents"><NewBrowserSettings /></div></AdvancedSection></SettingsRows>
    </SettingsGroup>
    <AdminOnly><DesktopKinds /></AdminOnly>
    <BrowserProfilesRow />
    <AdvancedSection anchor="desktop-details">
      <AdminOnly>
        <SettingsDisclosureRow id="desktop-details" block="desktop-details" title={t("settings.desktops.detailsTitle")} subtitle={t("settings.desktops.detailsLine")}
          open={details} onToggle={() => setDetails((open) => !open)}>
          <div className="flex flex-col gap-6 px-4 py-4"><LocalComputerSection /></div>
        </SettingsDisclosureRow>
      </AdminOnly>
    </AdvancedSection>
    <AdvancedSection anchor="automation"><SettingsGroup label={t("settings.desktops.automation")} block="automation"><SettingsRows><SavedStepsRow /></SettingsRows></SettingsGroup></AdvancedSection>
  </>;
}
