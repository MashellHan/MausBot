import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  isPwaTabletSplit,
  resolvePwaSplitMode,
  shouldMountAppPreviewPanel,
  shouldMountDesktopCloudChrome,
  shouldMountDesktopRecoveryWrapper,
  shouldMountPlacesRail,
  shouldMountPwaSplitPreview,
} from "./pwa-shell-gate";

const ROOT = resolve(__dirname, "../..");

describe("pwa-shell-gate and App.tsx static dependency split", () => {
  it("resolves responsive Remote PWA split modes across phone, tablet, wide tablet, and desktop", () => {
    expect(resolvePwaSplitMode({ remotePwa: false, sidebarInline: true, wideTablet: true })).toBe("desktop");
    expect(resolvePwaSplitMode({ remotePwa: true, sidebarInline: false, wideTablet: false })).toBe("phone");
    expect(resolvePwaSplitMode({ remotePwa: true, sidebarInline: true, wideTablet: false })).toBe("tablet-two-pane");
    expect(resolvePwaSplitMode({ remotePwa: true, sidebarInline: true, wideTablet: true })).toBe("tablet-three-pane");

    expect(isPwaTabletSplit({ remotePwa: false, sidebarInline: true })).toBe(false);
    expect(isPwaTabletSplit({ remotePwa: true, sidebarInline: false })).toBe(false);
    expect(isPwaTabletSplit({ remotePwa: true, sidebarInline: true })).toBe(true);

    expect(shouldMountPwaSplitPreview({ remotePwa: false, sidebarInline: true, wideTablet: true })).toBe(false);
    expect(shouldMountPwaSplitPreview({ remotePwa: true, sidebarInline: true, wideTablet: false })).toBe(false);
    expect(shouldMountPwaSplitPreview({ remotePwa: true, sidebarInline: true, wideTablet: true, activeView: "files" })).toBe(false);
    expect(shouldMountPwaSplitPreview({ remotePwa: true, sidebarInline: true, wideTablet: true, activeView: "chat" })).toBe(true);
  });

  it("gates desktop/cloud chrome off on Remote PWA and keeps it on for desktop/local/cloud web", () => {
    expect(shouldMountDesktopCloudChrome({ remotePwa: true })).toBe(false);
    expect(shouldMountDesktopCloudChrome({ remotePwa: false })).toBe(true);

    expect(shouldMountDesktopRecoveryWrapper({ remotePwa: true })).toBe(false);
    expect(shouldMountDesktopRecoveryWrapper({ remotePwa: false })).toBe(true);

    expect(shouldMountPlacesRail({ remotePwa: true, remoteClient: true, calendarFocus: false, interfaceMode: "simple" })).toBe(false);
    expect(shouldMountPlacesRail({ remotePwa: false, remoteClient: false, calendarFocus: false, interfaceMode: "simple" })).toBe(true);
    expect(shouldMountPlacesRail({ remotePwa: false, remoteClient: false, calendarFocus: true, interfaceMode: "simple" })).toBe(false);
    expect(shouldMountPlacesRail({ remotePwa: false, remoteClient: false, calendarFocus: false, interfaceMode: "raw" })).toBe(false);

    expect(shouldMountAppPreviewPanel({ remotePwa: true, remoteClient: true })).toBe(false);
    expect(shouldMountAppPreviewPanel({ remotePwa: false, remoteClient: true })).toBe(false);
    expect(shouldMountAppPreviewPanel({ remotePwa: false, remoteClient: false })).toBe(true);
  });

  it("ensures src/App.tsx no longer statically imports heavy desktop/cloud-only trees", () => {
    const appSource = readFileSync(resolve(ROOT, "src/App.tsx"), "utf8");
    const forbiddenStaticImports = [
      "@/components/mini-apps/MiniAppsHost",
      "@/components/mini-apps/MiniAppDefaultsBootstrap",
      "@/components/WorkspaceBackupRecovery",
      "@/components/PlacesRail",
      "@/components/PlaceAddSheet",
      "@/components/ForkPanel",
      "@/components/conversation-share/ConversationShareDialogs",
      "@/components/onboarding/GuidedTour",
      "@/components/onboarding/FirstConversationTour",
      "@/components/onboarding/EmptyChatShell",
      "@/components/cloud-welcome/CloudWelcome",
      "@/components/cloud-welcome/WelcomeKeeper",
      "@/components/CloudSetup",
      "@/components/CloudHowTo",
      "@/components/CloudIntent",
      "@/components/CloudEngineSignIn",
      "@/components/TeamWelcome",
      "@/components/MausBotWelcome",
      "@/components/CloudTimeZone",
      "@/components/LiveCallHost",
      "@/components/published-apps/AppPreviewPanel",
      "@/components/WebPanelPage",
      "@/components/WindowCaptionButtons",
      "@/components/WindowFrameBar",
      "@/components/CommandPalette",
      "@/components/PwaLiveActivityBar",
    ];
    for (const specifier of forbiddenStaticImports) {
      expect(appSource).not.toContain(`"${specifier}"`);
    }
  });
});
