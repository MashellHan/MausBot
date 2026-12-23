// Parallel task routing (Fast-path Router + Worker mode) switch in a bot's settings.
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { Switch } from "../SettingsPrimitives";

export function RouterModeSetting({ bot, bare = false }: { bot: Bot; bare?: boolean }) {
  const dispatch = useStoreDispatch();
  const on = bot.routerMode === true;
  const toggle = () => dispatch({ type: "updateBot", botId: bot.id, patch: { routerMode: !on } });
  return (
    <div className={bare ? undefined : "rounded-xl bg-card p-4"} data-router-mode>
      <div className="flex items-center justify-between gap-4">
        <div>
          {!bare && <div className="text-[15px] font-medium text-ink">{t("botSettings.routerMode.title")}</div>}
          <div className={bare ? "text-[13px] text-ink-secondary" : "mt-0.5 text-[13px] text-ink-secondary"}>
            {t("botSettings.routerMode.help")}
          </div>
        </div>
        <Switch checked={on} aria-label={t("botSettings.routerMode.title")} onClick={toggle} />
      </div>
    </div>
  );
}
