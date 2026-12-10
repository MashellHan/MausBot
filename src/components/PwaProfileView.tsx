import { useState } from "react";
import { UserRound } from "lucide-react";

import { HELP_CENTER_URL, openExternalLink } from "@/lib/app-links";
import { productName } from "@/lib/brand";
import { t } from "@/lib/i18n";
import { profileInitials, profileLabel } from "@/lib/profile-name";
import { clearPwaAuth, getPwaAuth } from "@/lib/pwa-config";
import { useMacOffline } from "@/lib/pwa-connection";
import { resolveSkin, SKINS } from "@/lib/skins";
import { api } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { AboutDialog } from "./AboutDialog";
import { LanguageRow } from "./AppSettingsRows";
import { PhoneHomeLayoutRow } from "./AppearanceSelectRows";
import { InitialsAvatar } from "./Avatar";
import { NotificationSoundsRow } from "./NotificationSettingsRows";
import {
  SettingRow,
  SettingsGroup,
  SettingsLinkRow,
  SettingsLook,
  SettingsRows,
  StatusDot,
} from "./SettingsPrimitives";
import { SkinPicker } from "./SkinPicker";
import { ThemeRow, useSkinChoice } from "./ThemeRow";
import { WebPushSettingsSection } from "./WebPushSettingsSection";
import { useAnnouncements } from "./announcements/use-announcements";
import { SignOutConfirm } from "./settings/SignOutConfirm";
import { useYou } from "./settings/account-summary";
import { useSettingsPlace } from "./settings/settings-place";

export function PwaProfileView({
  onOpenAnnouncements,
}: {
  onOpenAnnouncements?: () => void;
}) {
  const dispatch = useStoreDispatch();
  const connected = useStoreSelector((state) => state.connected);
  const { profile, session } = useYou();
  const place = useSettingsPlace();
  const pwaAuth = getPwaAuth();
  const macOffline = useMacOffline();
  const skinChoice = useSkinChoice();
  const news = useAnnouncements();
  const [themesOpen, setThemesOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  const initials = profileInitials(profile);
  const displayName = profileLabel(profile);
  const hostName = pwaAuth?.serverName || place.name;
  const currentSkinName = SKINS.find((skin) => skin.id === resolveSkin(skinChoice))?.name;
  const online = connected && !macOffline;
  const connectionTone: "success" | "warning" = online ? "success" : "warning";
  const connectionLabel = macOffline
    ? t("liveConnection.macOffline")
    : connected
      ? t("apps.connected")
      : t("liveConnection.connecting");

  const openAnnouncements = () => {
    if (onOpenAnnouncements) onOpenAnnouncements();
    else dispatch({ type: "showAnnouncements" });
  };

  return (
    <main
      data-testid="pwa-profile-view"
      aria-label={t("pwa.nav.profile")}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-app"
    >
      <header className="flex min-h-14 shrink-0 items-center justify-between gap-2 border-b border-hairline/40 bg-app px-4 py-2.5">
        <h1 className="min-w-0 truncate text-[17px] font-semibold text-ink">
          {t("settings.profile.title")}
        </h1>
      </header>

      <div data-settings-look="simple" data-pwa-profile-content="" className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-6">
        <SettingsLook.Provider value={true}>
          <div className="mx-auto flex max-w-xl flex-col gap-5">
            <SettingsGroup block="pwa-account">
              <SettingsRows icons>
                <SettingRow
                  title={displayName}
                  subtitle={profile?.email || t("settings.account.signedInTo", { place: hostName })}
                  leading={(
                    <InitialsAvatar
                      initials={initials}
                      avatarUrl={profile?.avatarUrl}
                      size={36}
                      fallback={
                        initials === "?" ? (
                          <UserRound size={18} aria-hidden="true" className="text-ink-secondary" />
                        ) : undefined
                      }
                      fontSize={14}
                    />
                  )}
                >
                  {null}
                </SettingRow>
                <SettingRow
                  title={hostName}
                  subtitle={(
                    <span className="inline-flex items-center gap-1.5">
                      <StatusDot tone={connectionTone} />
                      <span>{connectionLabel}</span>
                    </span>
                  )}
                >
                  <button
                    type="button"
                    data-pwa-profile-account=""
                    onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "account" })}
                    className="ui-button"
                  >
                    {t("accounts.title")}
                  </button>
                </SettingRow>
              </SettingsRows>
            </SettingsGroup>

            <SettingsGroup label={t("settings.appearance.look")} block="pwa-appearance">
              <SettingsRows>
                <ThemeRow simple />
                <SettingRow
                  title={t("settings.theme.title")}
                  subtitle={
                    skinChoice === "system"
                      ? t("settings.simple.themes.followHint")
                      : currentSkinName
                  }
                >
                  <button
                    type="button"
                    className="ui-button"
                    aria-expanded={themesOpen}
                    data-pwa-profile-themes=""
                    onClick={() => setThemesOpen((open) => !open)}
                  >
                    {t(themesOpen ? "settings.appearance.hideThemes" : "settings.simple.themes.browse")}
                  </button>
                </SettingRow>
                {themesOpen && (
                  <div data-pwa-profile-skin-picker="" className="p-4">
                    <SkinPicker />
                  </div>
                )}
                <PhoneHomeLayoutRow simple />
                <LanguageRow simple />
              </SettingsRows>
            </SettingsGroup>

            <SettingsGroup label={t("settings.webPush.title")} block="pwa-notifications">
              <SettingsRows>
                <WebPushSettingsSection simple />
                <NotificationSoundsRow simple />
              </SettingsRows>
            </SettingsGroup>

            <SettingsGroup block="pwa-app">
              <SettingsRows>
                <SettingsLinkRow
                  title={t("announcements.title")}
                  value={news.unread ? t("announcements.new") : undefined}
                  onClick={openAnnouncements}
                  data={{ "data-pwa-profile-announcements": "" }}
                />
                <SettingsLinkRow
                  title={t("sidebar.menu.settings")}
                  onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "overview" })}
                  data={{ "data-pwa-profile-settings": "" }}
                />
                <SettingsLinkRow
                  title={t("sidebar.menu.help")}
                  external
                  onClick={() => void openExternalLink(HELP_CENTER_URL)}
                />
                <SettingsLinkRow
                  title={t("sidebar.menu.aboutApp", { app: productName() })}
                  onClick={() => setAboutOpen(true)}
                  data={{ "data-pwa-profile-about": "" }}
                />
                {(session?.kind === "session" || Boolean(pwaAuth)) && (
                  <SettingRow title={t("settings.account.signOutBrowser")}>
                    <button
                      type="button"
                      data-pwa-profile-sign-out=""
                      data-danger=""
                      className="settings-quiet cursor-pointer"
                      onClick={() => setSigningOut(true)}
                    >
                      {t("settings.account.signOutShort")}
                    </button>
                  </SettingRow>
                )}
              </SettingsRows>
            </SettingsGroup>
          </div>
        </SettingsLook.Provider>
      </div>

      {aboutOpen && <AboutDialog open onClose={() => setAboutOpen(false)} />}
      {signingOut && (
        <SignOutConfirm
          browser
          here={hostName}
          onConfirm={() =>
            api("/api/auth/logout", { method: "POST" })
              .catch(() => undefined)
              .finally(() => clearPwaAuth().finally(() => location.reload()))
          }
          onClose={() => setSigningOut(false)}
        />
      )}
    </main>
  );
}
