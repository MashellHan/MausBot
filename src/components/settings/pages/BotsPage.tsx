import { productName } from "@/lib/brand";
import { skillsLibraryEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { useStore } from "@/state/store";
import { ExperimentalFeaturesRow, NewBotEffortRow } from "../../AppSettingsRows";
import { AwayEmailsSetting } from "../../AwayEmailsSetting";
import { PausedBotsButton } from "../../AwakeBotsPicker";
import { CacheKeepWarmSettings } from "../../CacheKeepWarmSettings";
import { DisplayNameSetting } from "../../DisplayNameSetting";
import { McpCallTimeoutSettings } from "../../McpCallTimeoutSettings";
import { DefaultBotSettings } from "../../NewBotDialog";
import { ProfileFields } from "../../ProfileSettings";
import { RoomTurnTimeoutSettings } from "../../RoomTurnTimeoutSettings";
import { Card, SettingRow, SettingsGroup, SettingsRows } from "../../SettingsPrimitives";
import { SkillsSection } from "../../SkillsSection";
import { TeammateSkillsSettings } from "../../TeammateSkillsSettings";
import { ThreadConcurrencySettings } from "../../ThreadConcurrencySettings";
import { AdvancedSection } from "../AdvancedSection";
import { useSettingsShell } from "../settings-shell";

export function BotsPage() {
  const { ctx } = useSettingsShell();
  const { state } = useStore();
  const paused = (state.config?.pausedBots?.length ?? 0) > 0;
  return <>
    {paused && <SettingsGroup block="awake"><SettingsRows><SettingRow title={t("settings.bots.awakeTitle")} subtitle={t("settings.bots.awakeLine")}><PausedBotsButton /></SettingRow></SettingsRows></SettingsGroup>}
    <SettingsGroup label={t("settings.bots.aboutYou")} block="about-you"
      footnote={ctx.here || !ctx.desktop ? t("settings.bots.aboutYouHome", { app: productName() }) : undefined}>
      <div className="flex flex-col gap-2">
        <Card><ProfileFields /></Card>
        <SettingsRows><DisplayNameSetting /><AwayEmailsSetting row /></SettingsRows>
      </div>
    </SettingsGroup>
    <SettingsGroup label={t("settings.bots.newBots")} block="new-bots">
      <SettingsRows><NewBotEffortRow /><DefaultBotSettings simple /></SettingsRows>
    </SettingsGroup>
    {!(ctx.team && !ctx.admin) && <AdvancedSection anchor="limits" also={["parallel", "group-turns", "tool-time", "keep-warm", "teammate-skills"]}><SettingsGroup label={t("settings.simple.more.limits")} block="limits">
      <SettingsRows selectWidth={160}>
        <div data-settings-block="group-turns" className="contents"><RoomTurnTimeoutSettings /></div>
        <div data-settings-block="tool-time" className="contents"><McpCallTimeoutSettings /></div>
        <ThreadConcurrencySettings />
        <div data-settings-block="keep-warm" className="contents"><CacheKeepWarmSettings /></div>
        <TeammateSkillsSettings />
      </SettingsRows>
    </SettingsGroup></AdvancedSection>}
    {skillsLibraryEnabled(state.config) && <div data-settings-block="skills"><SkillsSection /></div>}
    <AdvancedSection anchor="early"><div data-settings-block="early"><ExperimentalFeaturesRow /></div></AdvancedSection>
  </>;
}
