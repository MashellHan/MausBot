import type { CSSProperties } from "react";
import { AppWindow } from "lucide-react";

import { t } from "@/lib/i18n";
import { isRemotePwaMode } from "@/lib/pwa-transport";
import { useStoreDispatch } from "@/state/store-select";

export function HeaderMiniAppsButton({ noDragStyle }: { noDragStyle?: CSSProperties }) {
  const dispatch = useStoreDispatch();
  if (!isRemotePwaMode()) return null;
  const label = t("sidebar.nav.miniApps");
  return (
    <button
      type="button"
      data-header-mini-apps=""
      onClick={() => dispatch({ type: "showMiniApps" })}
      aria-label={label}
      title={label}
      style={noDragStyle}
      className="flex size-9 touch:size-11 shrink-0 items-center justify-center rounded-full border border-hairline bg-card text-ink transition-colors hover:bg-raised active:scale-95 motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
    >
      <AppWindow size={18} aria-hidden="true" />
    </button>
  );
}
