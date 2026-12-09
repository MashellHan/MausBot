import { Sparkles } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { MiniAppHostExtensionSnapshot } from "../types";
import { useDevMode } from "./state";

export function DevModeHeaderButton({ host }: { host: MiniAppHostExtensionSnapshot }) {
  const devMode = useDevMode();
  if (!devMode || !host.app || host.app.status !== "active") return null;

  const active = devMode.open || devMode.pointing;
  return (
    <button
      type="button"
      data-mini-app-dev-toggle
      aria-pressed={active}
      aria-label={t(active ? "computer.miniApps.devMode.selectingHint" : "computer.miniApps.devMode.toggleHint")}
      title={t(active ? "computer.miniApps.devMode.selectingHint" : "computer.miniApps.devMode.toggleHint")}
      onClick={devMode.toggleOpen}
      className={cn(
        "inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[12px] font-medium transition-colors motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-focus",
        active
          ? "bg-accent/15 text-accent-text hover:bg-accent/20"
          : "text-ink-secondary hover:bg-inset hover:text-ink",
      )}
    >
      <Sparkles size={14} aria-hidden="true" />
      <span className="@max-[28rem]/mini-apps:hidden">
        {t(active ? "computer.miniApps.devMode.selecting" : "computer.miniApps.devMode.toggle")}
      </span>
    </button>
  );
}
