import { lazyScreen } from "./lazy-screen-factory";

// Mode-specific, onboarding, and preview views kept out of the initial App chunk and loaded on demand when shown.
export const GroupView = lazyScreen("GroupView", async () => (await import("./GroupView")).GroupView);
export const ForkPanel = lazyScreen("ForkPanel", async () => (await import("./ForkPanel")).ForkPanel);
export const WebPanelPage = lazyScreen("WebPanelPage", async () => (await import("./WebPanelPage")).WebPanelPage);
export const TeamWelcome = lazyScreen("TeamWelcome", async () => (await import("./TeamWelcome")).TeamWelcome);
export const CloudWelcome = lazyScreen("CloudWelcome", async () => (await import("./cloud-welcome/CloudWelcome")).CloudWelcome);
export const CloudIntent = lazyScreen("CloudIntent", async () => (await import("./CloudIntent")).CloudIntent);
export const CloudEngineSignIn = lazyScreen("CloudEngineSignIn", async () => (await import("./CloudEngineSignIn")).CloudEngineSignIn);
export const NoEngines = lazyScreen("NoEngines", async () => (await import("./NoEngines")).NoEngines);
export const MemberApps = lazyScreen("MemberApps", async () => (await import("./MemberApps")).MemberApps);
export const SiteFrame = lazyScreen("SiteFrame", async () => (await import("./published-apps/SiteFrame")).SiteFrame);
// Drawn only once someone opens them: a call with a room, a sidebar search, a new room, About and Sign out.
export const GroupCall = lazyScreen("GroupCall", async () => (await import("./GroupCallBody")).default);
export const SearchResults = lazyScreen("SearchResults", async () => (await import("./SearchResults")).SearchResults);
export const NewRoomPanel = lazyScreen("NewRoomPanel", async () => (await import("./SidebarNewRoomPanel")).NewRoomPanel);
export const AboutDialog = lazyScreen("AboutDialog", async () => (await import("./AboutDialog")).AboutDialog);
export const SignOutConfirm = lazyScreen("SignOutConfirm", async () => (await import("./settings/SignOutConfirm")).SignOutConfirm);
export const NewTaskFolderDialog = lazyScreen("NewTaskFolderDialog", async () => (await import("./NewTaskFolderDialog")).NewTaskFolderDialog);
export const LazyNewChatPanel = lazyScreen("SidebarNewChatPanel", async () => (await import("./SidebarNewChatPanel")).SidebarNewChatPanel);
export const LazyDesktopWorkspaceSwitcher = lazyScreen("DesktopWorkspaceSwitcher", async () => (await import("./DesktopWorkspaceSwitcher")).DesktopWorkspaceSwitcher);
export const LazyArchivedBotsPanel = lazyScreen("ArchivedBotsPanel", async () => (await import("./ArchivedBotsPanel")).ArchivedBotsPanel);
