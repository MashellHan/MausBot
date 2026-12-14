import { describe, expect, it } from "vitest";
import { isPanelOverlayAction, reducePanelOverlay } from "./panel-overlay";
import { initialState, reducer, type AppState, type Bot } from "./store";

function makeBot(id: string, hidden = false): Bot {
  return {
    id,
    threadId: `thread-${id}`,
    name: id,
    title: id,
    description: "",
    notifications: true,
    color: "blue",
    unread: false,
    hidden,
    modelSelection: { instanceId: "inst-1", model: "model-1" },
    messages: [],
  };
}

function stateWithBots(overrides: Partial<AppState> = {}): AppState {
  return {
    ...initialState,
    bots: [makeBot("bot-1"), makeBot("bot-hidden", true)],
    selectedId: "bot-1",
    ...overrides,
  };
}

describe("panel-overlay reducer slice", () => {
  it("recognizes panel/overlay actions and ignores unrelated actions", () => {
    expect(isPanelOverlayAction({ type: "showRoutines" })).toBe(true);
    expect(isPanelOverlayAction({ type: "showMiniApps" })).toBe(true);
    expect(isPanelOverlayAction({ type: "toggleAppSettings" })).toBe(true);
    expect(isPanelOverlayAction({ type: "toggleNotificationsPinned" })).toBe(true);
    expect(isPanelOverlayAction({ type: "send" })).toBe(false);
    expect(isPanelOverlayAction({ type: "openDataResult" })).toBe(false);
  });

  it("handles view switches (showRoutines, showChat, showFiles, showWebPanel, showMiniApps) and clears competing panels", () => {
    const busy = stateWithBots({
      settingsOpen: true,
      computerOpen: true,
      inspectorOpen: true,
      activityOpen: true,
      notificationsOpen: true,
      appSettingsOpen: true,
      pluginsOpen: true,
    });

    const routines = reducePanelOverlay(busy, {
      type: "showRoutines",
      section: "logs",
      view: "list",
      botId: "bot-1",
      routineId: "r-1",
      runStatus: "failed",
    });
    expect(routines.activeView).toBe("routines");
    expect(routines.routinesFocus).toEqual({
      section: "logs",
      view: "list",
      botId: "bot-1",
      routineId: "r-1",
      runStatus: "failed",
      nonce: 1,
    });
    expect(routines.settingsOpen).toBe(false);
    expect(routines.computerOpen).toBe(false);
    expect(routines.notificationsOpen).toBe(false);
    expect(routines.pluginsOpen).toBe(false);

    const files = reducePanelOverlay(busy, { type: "showFiles", suggest: ["/tmp/a"] });
    expect(files.activeView).toBe("files");
    expect(files.filesSuggest).toEqual(["/tmp/a"]);
    expect(files.requestedMiniAppId).toBeNull();

    const web = reducePanelOverlay(files, { type: "showWebPanel", id: "panel-7" });
    expect(web.activeView).toBe("web-panel");
    expect(web.webPanelId).toBe("panel-7");
    expect(web.filesSuggest).toBeNull();

    const mini = reducePanelOverlay(web, { type: "showMiniApps", appId: "app-42" });
    expect(mini.activeView).toBe("mini-apps");
    expect(mini.requestedMiniAppId).toBe("app-42");

    const skills = reducePanelOverlay(mini, { type: "showSkills", botId: "scout", tab: "mcp-tools" });
    expect(skills.activeView).toBe("skills");
    expect(skills.skillsFocusBotId).toBe("scout");
    expect(skills.skillsFocusTab).toBe("mcp-tools");

    const chat = reducePanelOverlay(skills, { type: "showChat" });
    expect(chat.activeView).toBe("chat");
    expect(reducePanelOverlay(chat, { type: "showChat" })).toBe(chat);
  });

  it("handles toggleSettings section memory and refuses hidden/unknown botId", () => {
    const base = stateWithBots();
    expect(reducePanelOverlay(base, { type: "toggleSettings", botId: "bot-hidden" })).toBe(base);
    expect(reducePanelOverlay(base, { type: "toggleSettings", botId: "missing" })).toBe(base);

    const openedNamed = reducePanelOverlay(base, { type: "toggleSettings", section: "model" });
    expect(openedNamed.settingsOpen).toBe(true);
    expect(openedNamed.botSettingsSection).toBe("model");
    expect(openedNamed.botSettingsExpandAccordion).toBe(true);
    expect(openedNamed.botSettingsExpandRemembered).toBe(false);
    expect(openedNamed.botSettingsSectionStored).toBe(true);

    const closed = reducePanelOverlay(openedNamed, { type: "toggleSettings", open: false });
    expect(closed.settingsOpen).toBe(false);
    expect(closed.botSettingsExpandAccordion).toBe(false);

    const reopened = reducePanelOverlay(closed, { type: "toggleSettings", open: true });
    expect(reopened.settingsOpen).toBe(true);
    expect(reopened.botSettingsExpandAccordion).toBe(true);
    expect(reopened.botSettingsExpandRemembered).toBe(true);
  });

  it("enforces mutual exclusion across side panels while respecting notificationsPinned", () => {
    const base = stateWithBots({ notificationsOpen: true, notificationsPinned: false, settingsOpen: true });

    const withComputer = reducePanelOverlay(base, { type: "toggleComputer", open: true, botId: "bot-1" });
    expect(withComputer.computerOpen).toBe(true);
    expect(withComputer.settingsOpen).toBe(false);
    expect(withComputer.notificationsOpen).toBe(false);

    const pinned = reducePanelOverlay(
      stateWithBots({ notificationsOpen: true, notificationsPinned: true }),
      { type: "toggleInspector", open: true },
    );
    expect(pinned.inspectorOpen).toBe(true);
    expect(pinned.notificationsOpen).toBe(true);

    const appSettings = reducePanelOverlay(
      stateWithBots({ pluginsOpen: true, computerOpen: true }),
      { type: "toggleAppSettings", open: true, section: "cloudAccount", cloudLink: true, phonePairing: true },
    );
    expect(appSettings.appSettingsOpen).toBe(true);
    expect(appSettings.appSettingsSection).toBe("cloudAccount");
    expect(appSettings.appSettingsCloudLink).toBe(1);
    expect(appSettings.appSettingsPhonePairing).toBe(1);
    expect(appSettings.pluginsOpen).toBe(false);
    expect(appSettings.computerOpen).toBe(false);
  });

  it("handles focus, reveal, unreadDivider, cloud modal, and tour/welcome transitions identically through root reducer", () => {
    const base = stateWithBots({
      appSettingsOpen: true,
      shortcutsOpen: true,
      pluginsOpen: true,
      unreadDivider: { threadId: "t-1", messageId: "m-1" },
      dataResultFocus: { botId: "bot-1", id: "card-1", requestId: 2, consumed: false },
      signInFocus: { botId: "bot-1", messageId: "m-2", url: "https://example.test", site: "github", place: "local", requestId: 3, consumed: false },
    });

    const focused = reducer(base, { type: "focusMessage", threadId: "t-1", messageId: "m-9", matchText: "hi" });
    expect(focused.focusMessage).toEqual({ threadId: "t-1", messageId: "m-9", matchText: "hi", nonce: 1, consumed: false });
    expect(reducer(focused, { type: "focusMessageConsumed", nonce: 99 })).toBe(focused);
    expect(reducer(focused, { type: "focusMessageConsumed", nonce: 1 }).focusMessage?.consumed).toBe(true);

    const revealed = reducer(base, { type: "revealThread", threadId: "t-2" });
    expect(revealed.revealThread).toEqual({ threadId: "t-2", nonce: 1 });
    expect(revealed.appSettingsOpen).toBe(false);
    expect(revealed.shortcutsOpen).toBe(false);
    expect(revealed.pluginsOpen).toBe(false);

    expect(reducer(base, { type: "unreadDividerDone", threadId: "t-other" })).toBe(base);
    expect(reducer(base, { type: "unreadDividerDone", threadId: "t-1" }).unreadDivider).toBeNull();
    expect(reducer(base, { type: "dataResultFocusConsumed", requestId: 2 }).dataResultFocus?.consumed).toBe(true);
    expect(reducer(base, { type: "signInFocusConsumed", requestId: 3 }).signInFocus?.consumed).toBe(true);

    const cloud = reducer(base, { type: "openCloudAdd", source: "app_menu", signIn: true });
    expect(cloud.cloudAdd).toEqual({ source: "app_menu", signIn: true });
    expect(reducer(cloud, { type: "openCloudAdd", source: "app_settings" }).cloudAdd).toEqual({ source: "app_menu", signIn: true });
    expect(reducer(cloud, { type: "closeCloudAdd" }).cloudAdd).toBeNull();
    expect(reducer(base, { type: "cloudHowTo", open: true }).cloudHowTo).toBe(true);
    expect(reducer(base, { type: "toggleWelcome", open: true })).toMatchObject({ welcomeOpen: true, appSettingsOpen: false, shortcutsOpen: false });
    expect(reducer(base, { type: "toggleTour", open: true })).toMatchObject({ tourOpen: true, appSettingsOpen: false });
  });
});
