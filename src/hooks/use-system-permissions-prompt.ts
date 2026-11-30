import { useEffect, useRef } from "react";
import { browserAvailable, builtInBrowserEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { failedTurnCause } from "@/lib/failed-turn";
import { pageOnRemoteServer } from "@/lib/local-computer";
import { isRemoteClientSession } from "@/lib/pwa-transport";
import { promptSystemPermissionsModal } from "@/lib/system-permissions-modal";
import { useDesktopCapabilities } from "@/components/DesktopCapabilities";
import type { Bot, ConfigStatus, Message } from "@/state/store";
import { detectMissingPermissions } from "../../shared/permissions";

function failedActivityKey(bot: Bot, message: Message): string | null {
  if (message.kind !== "activity" || !message.tool) return null;
  if (failedTurnCause(message.tool.name) === null && !message.tool.place) return null;
  const causeText = failedTurnCause(message.tool.name) ?? message.tool.name;
  return `${bot.id}:${bot.threadId}:${message.id}:${causeText}:${message.tool.place?.state ?? ""}`;
}

function latestFailedActivity(bot: Bot | undefined): { message: Message; key: string } | null {
  if (!bot) return null;
  for (let i = bot.messages.length - 1; i >= 0; i -= 1) {
    const message = bot.messages[i]!;
    const key = failedActivityKey(bot, message);
    if (key) return { message, key };
  }
  return null;
}

/**
 * Proactively prompts with SystemPermissionsModal when:
 * 1) Desktop startup detects an active bot targeting This computer ("local") while local control needs OS permissions.
 * 2) The active chat surfaces a newly arrived task failure caused by missing macOS/browser/localComputer/microphone permissions.
 */
export function useSystemPermissionsPrompt(options: {
  enabled: boolean;
  bot: Bot | undefined;
  config: ConfigStatus | null | undefined;
  activeView: string;
}) {
  const { enabled, bot, config, activeView } = options;
  const { capabilities, ready } = useDesktopCapabilities();
  const seededScopeRef = useRef<string | null>(null);
  const lastHandledActivityRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled || !ready || !window.ogb) return;
    if (isRemoteClientSession() || pageOnRemoteServer(capabilities)) return;
    if (bot?.computer !== "local") return;
    if (capabilities.localComputer?.available !== false) return;
    const missing = detectMissingPermissions({
      platform: capabilities.host.platform,
      remote: false,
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
    capabilities,
    config,
    enabled,
    ready,
  ]);

  useEffect(() => {
    if (!enabled || !ready || activeView !== "chat" || !bot) {
      seededScopeRef.current = null;
      return;
    }
    if (isRemoteClientSession() || pageOnRemoteServer(capabilities)) return;
    if (bot.awaitingThreadSnapshot) return;

    const scopeKey = `${bot.id}:${bot.threadId}`;
    const latest = latestFailedActivity(bot);

    // Switching onto an existing conversation or mounting with pre-existing transcript history must not popup on stale failures.
    if (seededScopeRef.current !== scopeKey) {
      seededScopeRef.current = scopeKey;
      lastHandledActivityRef.current = latest?.key ?? null;
      return;
    }

    if (!latest?.message.tool) return;
    if (lastHandledActivityRef.current === latest.key) return;
    lastHandledActivityRef.current = latest.key;

    const causeText = failedTurnCause(latest.message.tool.name) ?? latest.message.tool.name;
    const missing = detectMissingPermissions({
      platform: capabilities.host.platform,
      remote: false,
      message: causeText,
      placeState: latest.message.tool.place?.state,
      localComputer: capabilities.localComputer,
      browserEnabled: builtInBrowserEnabled(config),
      browserAvailable: browserAvailable(config),
    });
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
    config,
    enabled,
    ready,
  ]);
}
