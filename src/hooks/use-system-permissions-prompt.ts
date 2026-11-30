import { useEffect, useRef } from "react";
import { browserAvailable, builtInBrowserEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { failedTurnCause } from "@/lib/failed-turn";
import { promptSystemPermissionsModal } from "@/lib/system-permissions-modal";
import { useDesktopCapabilities } from "@/components/DesktopCapabilities";
import type { Bot, ConfigStatus } from "@/state/store";
import { detectMissingPermissions } from "../../shared/permissions";

/**
 * Proactively prompts with SystemPermissionsModal when:
 * 1) Desktop startup detects an active bot targeting This computer ("local") while local control needs OS permissions.
 * 2) The active chat surfaces a task failure caused by missing macOS/browser/localComputer/microphone permissions.
 */
export function useSystemPermissionsPrompt(options: {
  enabled: boolean;
  bot: Bot | undefined;
  config: ConfigStatus | null | undefined;
  activeView: string;
}) {
  const { enabled, bot, config, activeView } = options;
  const { capabilities, ready } = useDesktopCapabilities();
  const lastHandledActivityRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled || !ready || !window.ogb) return;
    if (capabilities.remote || window.ogb.remoteClient?.active) return;
    if (bot?.computer !== "local") return;
    if (capabilities.localComputer.available !== false) return;
    const missing = detectMissingPermissions({
      platform: capabilities.host.platform,
      remote: capabilities.remote,
      localComputer: capabilities.localComputer,
      browserEnabled: builtInBrowserEnabled(config),
      browserAvailable: browserAvailable(config),
    });
    if (missing.length === 0) return;
    promptSystemPermissionsModal({
      trigger: "startup",
      focusPermissions: missing,
      reason: t("systemPermissions.prompt.localRequired"),
    });
  }, [
    bot?.computer,
    capabilities.host.platform,
    capabilities.localComputer,
    capabilities.remote,
    config,
    enabled,
    ready,
  ]);

  useEffect(() => {
    if (!enabled || !ready || activeView !== "chat" || !bot) return;
    if (capabilities.remote || window.ogb?.remoteClient?.active) return;

    const latestFailed = [...bot.messages]
      .reverse()
      .find(
        (message) =>
          message.kind === "activity"
          && message.tool
          && (failedTurnCause(message.tool.name) !== null || Boolean(message.tool.place)),
      );
    if (!latestFailed?.tool) return;
    const causeText = failedTurnCause(latestFailed.tool.name) ?? latestFailed.tool.name;
    const activityKey = `${bot.id}:${bot.threadId}:${latestFailed.id}:${causeText}:${latestFailed.tool.place?.state ?? ""}`;
    if (lastHandledActivityRef.current === activityKey) return;

    const missing = detectMissingPermissions({
      platform: capabilities.host.platform,
      remote: capabilities.remote,
      message: causeText,
      placeState: latestFailed.tool.place?.state,
      localComputer: capabilities.localComputer,
      browserEnabled: builtInBrowserEnabled(config),
      browserAvailable: browserAvailable(config),
    });
    lastHandledActivityRef.current = activityKey;
    if (missing.length === 0) return;

    promptSystemPermissionsModal({
      trigger: "task",
      focusPermissions: missing,
      reason: t("systemPermissions.prompt.taskRequired"),
    });
  }, [
    activeView,
    bot,
    capabilities.host.platform,
    capabilities.localComputer,
    capabilities.remote,
    config,
    enabled,
    ready,
  ]);
}
