export type SystemPermissionId =
  | "accessibility"
  | "screen"
  | "automation"
  | "localComputer"
  | "browserUse"
  | "microphone";

export type MacCuaPermission = "screen" | "accessibility";

export function missingMacCuaPermissions(reason: unknown): MacCuaPermission[] {
  if (typeof reason !== "string" || reason.length > 2_000) return [];
  const missingList = reason.match(/(Accessibility(?: and Screen Recording)?|Screen Recording(?: and Accessibility)?) required\b/i)?.[1];
  if (!missingList) return [];
  const missing: MacCuaPermission[] = [];
  if (/Screen Recording/i.test(missingList)) missing.push("screen");
  if (/Accessibility/i.test(missingList)) missing.push("accessibility");
  return missing;
}

export type PermissionCategory = "macos" | "computer" | "browser" | "media";
export type PermissionPlatform = "darwin" | "win32" | "linux";
export type SystemPermissionStatus = "granted" | "missing" | "pending" | "unavailable" | "not-applicable";
export type PrivacySettingsPane = "mic" | "screen" | "speech" | "accessibility" | "automation";

export interface SystemPermissionDefinition {
  id: SystemPermissionId;
  category: PermissionCategory;
  platforms: readonly PermissionPlatform[];
  settingsPane?: PrivacySettingsPane;
  requestable: boolean;
  requiresRelaunch: boolean;
  titleKey: string;
  descriptionKey: string;
}

export const SYSTEM_PERMISSIONS: readonly SystemPermissionDefinition[] = [
  {
    id: "accessibility",
    category: "macos",
    platforms: ["darwin"],
    settingsPane: "accessibility",
    requestable: false,
    requiresRelaunch: true,
    titleKey: "systemPermissions.item.accessibility.title",
    descriptionKey: "systemPermissions.item.accessibility.description",
  },
  {
    id: "screen",
    category: "macos",
    platforms: ["darwin"],
    settingsPane: "screen",
    requestable: false,
    requiresRelaunch: true,
    titleKey: "systemPermissions.item.screen.title",
    descriptionKey: "systemPermissions.item.screen.description",
  },
  {
    id: "automation",
    category: "macos",
    platforms: ["darwin"],
    settingsPane: "automation",
    requestable: false,
    requiresRelaunch: false,
    titleKey: "systemPermissions.item.automation.title",
    descriptionKey: "systemPermissions.item.automation.description",
  },
  {
    id: "localComputer",
    category: "computer",
    platforms: ["darwin", "win32", "linux"],
    requestable: true,
    requiresRelaunch: true,
    titleKey: "systemPermissions.item.localComputer.title",
    descriptionKey: "systemPermissions.item.localComputer.description",
  },
  {
    id: "browserUse",
    category: "browser",
    platforms: ["darwin", "win32", "linux"],
    requestable: true,
    requiresRelaunch: false,
    titleKey: "systemPermissions.item.browserUse.title",
    descriptionKey: "systemPermissions.item.browserUse.description",
  },
  {
    id: "microphone",
    category: "media",
    platforms: ["darwin", "win32", "linux"],
    settingsPane: "mic",
    requestable: true,
    requiresRelaunch: false,
    titleKey: "systemPermissions.item.microphone.title",
    descriptionKey: "systemPermissions.item.microphone.description",
  },
] as const;

export interface PermissionResolutionContext {
  platform: string;
  remote?: boolean;
  desktopBridge?: boolean;
  localComputer?: {
    available?: boolean;
    enabled?: boolean;
    status?: string;
    reasonCode?: string;
    message?: string;
  } | null;
  permStatus?: {
    mic?: string;
    pageMic?: "allowed" | "refused";
  } | null;
  browserEnabled?: boolean;
  browserAvailable?: boolean;
  browserInstallable?: boolean;
  missingHints?: ReadonlySet<SystemPermissionId>;
}

export interface ResolvedSystemPermission {
  definition: SystemPermissionDefinition;
  status: SystemPermissionStatus;
  detail?: string;
  highlighted: boolean;
}

const MAC_AUTOMATION_RE =
  /\b(?:-1743|privacy_automation|apple\s*events?|not authorized to send apple events|automation permission|system events)\b/i;
const MAC_LOCAL_CUA_RE =
  /\b(?:accessibility required|screen recording required|permissions-required|this_computer_not_ready|can't use this computer yet|could not control this computer|enable local control|accessibility permissions)\b/i;
const BROWSER_PERMISSION_RE =
  /\b(?:browser is switched off|built-in browser is off|browser-off|turn on browser|browser is unavailable|browser engine is unavailable|chromium.*not installed)\b/i;
const MIC_PERMISSION_RE =
  /\b(?:microphone permission|microphone access|mic permission|audio capture.*denied|notallowederror.*microphone|permission denied.*microphone)\b/i;

function isKnownPlatform(platform: string): platform is PermissionPlatform {
  return platform === "darwin" || platform === "win32" || platform === "linux";
}

function localFailureMessage(localComputer: PermissionResolutionContext["localComputer"]): string {
  return typeof localComputer?.message === "string" ? localComputer.message : "";
}

export function resolveSystemPermissions(context: PermissionResolutionContext): ResolvedSystemPermission[] {
  const knownPlatform = isKnownPlatform(context.platform);
  const remote = Boolean(context.remote || context.localComputer?.reasonCode === "remote-server");
  const desktopBridge = context.desktopBridge ?? (knownPlatform && !remote);
  const local = context.localComputer;
  const localMsg = localFailureMessage(local);
  const macMissing = new Set(missingMacCuaPermissions(localMsg));
  const hints = context.missingHints ?? new Set<SystemPermissionId>();

  return SYSTEM_PERMISSIONS.map((definition): ResolvedSystemPermission => {
    const highlighted = hints.has(definition.id);

    if (definition.id === "accessibility" || definition.id === "screen" || definition.id === "automation") {
      if (!knownPlatform || context.platform !== "darwin" || remote || !desktopBridge) {
        return { definition, status: "not-applicable", highlighted: false };
      }
      if (local?.reasonCode === "macos-version-unsupported") {
        return { definition, status: "unavailable", detail: localMsg || undefined, highlighted };
      }
      if (definition.id === "accessibility") {
        if (macMissing.has("accessibility") || hints.has("accessibility")) {
          return { definition, status: "missing", detail: localMsg || undefined, highlighted };
        }
        if (local?.available === true) {
          return { definition, status: "granted", highlighted };
        }
        return {
          definition,
          status: local?.reasonCode === "permissions-required" ? "missing" : "unavailable",
          detail: localMsg || undefined,
          highlighted,
        };
      }
      if (definition.id === "screen") {
        if (macMissing.has("screen") || hints.has("screen")) {
          return { definition, status: "missing", detail: localMsg || undefined, highlighted };
        }
        if (local?.available === true) {
          return { definition, status: "granted", highlighted };
        }
        return {
          definition,
          status: local?.reasonCode === "permissions-required" ? "missing" : "unavailable",
          detail: localMsg || undefined,
          highlighted,
        };
      }
      if (hints.has("automation") || MAC_AUTOMATION_RE.test(localMsg)) {
        return { definition, status: "missing", detail: localMsg || undefined, highlighted };
      }
      if (local?.available === true) {
        return { definition, status: "granted", highlighted };
      }
      if (local?.reasonCode === "permissions-required") {
        return { definition, status: "pending", detail: localMsg || undefined, highlighted };
      }
      return {
        definition,
        status: "unavailable",
        detail: localMsg || undefined,
        highlighted,
      };
    }

    if (definition.id === "localComputer") {
      if (!knownPlatform || remote || !desktopBridge) {
        return { definition, status: "not-applicable", highlighted: false };
      }
      if (local?.available === true) {
        return { definition, status: "granted", highlighted };
      }
      const blockedPlatform =
        local?.reasonCode === "macos-version-unsupported"
        || local?.reasonCode === "unsupported-platform"
        || local?.reasonCode === "linux-wayland-seat-safety-blocked"
        || local?.reasonCode === "wayland-compositor-unsupported"
        || local?.reasonCode === "headless-session";
      if (blockedPlatform) {
        return { definition, status: "unavailable", detail: localMsg || undefined, highlighted };
      }
      return { definition, status: "missing", detail: localMsg || undefined, highlighted };
    }

    if (definition.id === "browserUse") {
      if (remote) {
        return { definition, status: "not-applicable", highlighted: false };
      }
      if (context.browserEnabled === true && context.browserAvailable === true) {
        return { definition, status: "granted", highlighted };
      }
      if (context.browserEnabled === false || context.browserInstallable === true) {
        return { definition, status: "missing", highlighted };
      }
      if (context.browserAvailable === false) {
        return { definition, status: "unavailable", highlighted };
      }
      return { definition, status: "missing", highlighted };
    }

    if (!desktopBridge || remote) {
      return { definition, status: "not-applicable", highlighted: false };
    }
    const mic = context.permStatus?.mic;
    const pageMic = context.permStatus?.pageMic;
    if (mic === "unsupported") {
      return { definition, status: "unavailable", highlighted };
    }
    if (mic === "granted" && pageMic !== "refused") {
      return { definition, status: "granted", highlighted };
    }
    if (mic === "denied" || mic === "not-determined" || pageMic === "refused" || hints.has("microphone")) {
      return { definition, status: "missing", highlighted };
    }
    return { definition, status: "unavailable", highlighted };
  });
}

export function detectMissingPermissions(input: {
  platform?: string;
  remote?: boolean;
  message?: string | null;
  placeState?: string | null;
  localComputer?: PermissionResolutionContext["localComputer"];
  browserEnabled?: boolean;
  browserAvailable?: boolean;
  permStatus?: PermissionResolutionContext["permStatus"];
}): SystemPermissionId[] {
  const remote = Boolean(input.remote || input.localComputer?.reasonCode === "remote-server");
  if (remote) return [];

  const found = new Set<SystemPermissionId>();
  const text = `${input.message ?? ""}\n${input.localComputer?.message ?? ""}`;

  if (input.platform === "darwin") {
    for (const item of missingMacCuaPermissions(text)) {
      found.add(item);
    }
    if (MAC_AUTOMATION_RE.test(text)) {
      found.add("automation");
    }
  }

  if (
    input.placeState === "local-unavailable"
    || (input.localComputer?.available === false && input.localComputer?.reasonCode === "permissions-required")
    || MAC_LOCAL_CUA_RE.test(input.message ?? "")
  ) {
    found.add("localComputer");
    if (input.platform === "darwin" && !found.has("accessibility") && !found.has("screen")) {
      const fromLocal = missingMacCuaPermissions(input.localComputer?.message);
      for (const item of fromLocal) found.add(item);
    }
  }

  if (
    input.placeState === "browser-off"
    || input.placeState === "browser-cannot"
    || BROWSER_PERMISSION_RE.test(input.message ?? "")
    || (input.placeState === "browser" && input.browserEnabled === false)
  ) {
    found.add("browserUse");
  }

  if (
    MIC_PERMISSION_RE.test(input.message ?? "")
    || (input.permStatus?.mic === "denied" && /\b(?:mic|microphone|call|dictation|voice)\b/i.test(input.message ?? ""))
  ) {
    found.add("microphone");
  }

  return SYSTEM_PERMISSIONS.map((entry) => entry.id).filter((id) => found.has(id));
}

export function systemPermissionById(id: SystemPermissionId): SystemPermissionDefinition {
  const found = SYSTEM_PERMISSIONS.find((entry) => entry.id === id);
  if (!found) throw new Error(`Unknown permission id: ${id}`);
  return found;
}
