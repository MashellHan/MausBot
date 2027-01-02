import { afterEach, describe, expect, it, vi } from "vitest";

const sounds = vi.hoisted(() => ({ enabled: true, finished: true, changed: null as (() => void) | null }));
vi.mock("./notification-preferences", () => ({
  notificationSoundsEnabled: () => sounds.enabled,
  finishedNotificationsEnabled: () => sounds.finished,
  subscribeNotificationPreferences: (listener: () => void) => { sounds.changed = listener; return () => { sounds.changed = null; }; },
}));

import { setLocale, t } from "./i18n";
import {
  buildNotificationOptions,
  isPageAttended,
  requestNotificationPermission,
  shareNotificationChoices,
  showNotification,
  type NotifyFrame,
} from "./notify";

const frame: NotifyFrame = {
  kind: "done",
  botId: "bot-1",
  botName: "Maus",
  threadId: "thread-1",
  title: "Maus finished",
  body: "All done",
};

function installNotification(permission: NotificationPermission, focused = false) {
  const notices: Array<{ title: string; options?: NotificationOptions; onclick: (() => void) | null }> = [];
  const requestPermission = vi.fn(async () => "granted" as NotificationPermission);
  class FakeNotification {
    static permission = permission;
    static requestPermission = requestPermission;
    onclick: (() => void) | null = null;
    constructor(public title: string, public options?: NotificationOptions) {
      notices.push(this);
    }
  }
  vi.stubGlobal("Notification", FakeNotification);
  vi.stubGlobal("document", { hasFocus: () => focused });
  vi.stubGlobal("window", { focus: vi.fn() });
  return { notices, requestPermission };
}

afterEach(() => {
  vi.unstubAllGlobals();
  sounds.enabled = true;
  sounds.finished = true;
});

describe("desktop notifications", () => {
  it("does not request permission from a background notification frame", () => {
    const { notices, requestPermission } = installNotification("default");
    showNotification(frame, vi.fn());
    expect(requestPermission).not.toHaveBeenCalled();
    expect(notices).toHaveLength(0);
  });

  it("requests permission through the explicit settings action", async () => {
    const { requestPermission } = installNotification("default");
    await requestNotificationPermission();
    expect(requestPermission).toHaveBeenCalledOnce();
  });

  it("contains rejected and synchronous permission failures so Settings can retry", async () => {
    const { requestPermission } = installNotification("default");
    requestPermission.mockRejectedValueOnce(new Error("blocked"));
    await expect(requestNotificationPermission()).resolves.toBe("default");
    requestPermission.mockImplementationOnce(() => { throw new Error("unavailable"); });
    await expect(requestNotificationPermission()).resolves.toBe("default");
    await expect(requestNotificationPermission()).resolves.toBe("granted");
  });

  it("reports a permission already decided without asking again", async () => {
    const { requestPermission } = installNotification("granted");
    await expect(requestNotificationPermission()).resolves.toBe("granted");
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it("this device's switch mutes finished-work notices, never approval, sign-in or spend ones", () => {
    const { notices } = installNotification("granted");
    sounds.finished = false;
    showNotification(frame, vi.fn());
    expect(notices).toHaveLength(0);
    showNotification({ ...frame, kind: "approval" }, vi.fn());
    showNotification({ ...frame, kind: "sign-in" }, vi.fn());
    showNotification({ ...frame, kind: "spend" }, vi.fn());
    expect(notices).toHaveLength(3);
  });

  it("shows a notification after permission is granted", () => {
    const { notices } = installNotification("granted");
    showNotification(frame, vi.fn());
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ title: frame.title, options: { body: frame.body, tag: `openmausbot:${frame.botId}` } });
  });

  it("stays quiet only when the exact target thread is already visible", () => {
    const { notices } = installNotification("granted", true);

    showNotification(frame, vi.fn(), undefined, frame.threadId);

    expect(notices).toHaveLength(0);
  });

  it("shows a spend notice even over the thread it points at, in its own stack", () => {
    const { notices } = installNotification("granted", true);

    showNotification({ ...frame, kind: "spend", title: "Monthly spend limit reached" }, vi.fn(), "https://avatar.test/a.png", frame.threadId);

    expect(notices).toHaveLength(1);
    expect(notices[0]!.options).toMatchObject({ tag: "openmausbot:spend", icon: undefined });
  });

  it("shows a stored Markdown body as plain text", () => {
    const { notices } = installNotification("granted");
    showNotification({ ...frame, body: "**Facture reçue** — [voir](https://example.com)" }, vi.fn());
    expect(notices[0]?.options?.body).toBe("Facture reçue — voir");
  });

  it("keeps literal backticks and markup in a notification's code span", () => {
    const { notices } = installNotification("granted");
    showNotification({ ...frame, body: "Use ``**value** ` [name](target)`` now" }, vi.fn());
    expect(notices[0]?.options?.body).toBe("Use **value** ` [name](target) now");
  });

  it("still alerts a focused app when another task is visible", () => {
    const { notices } = installNotification("granted", true);

    showNotification(frame, vi.fn(), undefined, "another-thread");

    expect(notices).toHaveLength(1);
  });

  it("opens the exact detached task carried by the notification", () => {
    const { notices } = installNotification("granted");
    const onOpen = vi.fn();

    showNotification({ ...frame, threadId: "detached-routine-thread" }, onOpen);
    notices[0]!.onclick?.();

    expect(window.focus).toHaveBeenCalledOnce();
    expect(onOpen).toHaveBeenCalledOnce();
    expect(onOpen).toHaveBeenCalledWith({
      botId: frame.botId,
      threadId: "detached-routine-thread",
    });
  });

  it("groups under the bot, not the thread", () => {
    const { notices } = installNotification("granted");

    showNotification(frame, vi.fn());
    showNotification(
      { ...frame, threadId: "thread-2", body: "Second task done" },
      vi.fn(),
    );

    expect(notices[0]?.options?.tag).toBe(`openmausbot:${frame.botId}`);
    expect(notices[1]?.options?.tag).toBe(`openmausbot:${frame.botId}`);
    showNotification({ ...frame, botId: "bot-2" }, vi.fn());
    expect(notices[2]?.options?.tag).toBe(`openmausbot:bot-2`);
  });

  it("carries the bot's avatar when its profile has one", () => {
    const { notices } = installNotification("granted");
    const avatarUrl = "/api/attachments/123e4567-e89b-12d3-a456-426614174000.png";

    showNotification(frame, vi.fn(), avatarUrl);
    expect(notices[0]?.options?.icon).toBe(avatarUrl);

    showNotification(frame, vi.fn(), null);
    expect(notices[1]?.options?.icon).toBeUndefined();
  });
});

describe("on the desktop app, where main shows the banner so its click outlives the page", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  function installBridge(answer: (note?: unknown) => Promise<boolean>) {
    const installed = installNotification("granted");
    const show = vi.fn(answer);
    vi.stubGlobal("window", { focus: vi.fn(), ogb: { desktopNotifications: { show } } });
    return { ...installed, show };
  }

  it("asks main, with the thread to come back to, and shows no banner of its own", async () => {
    const { notices, show } = installBridge(async () => true);
    showNotification(frame, vi.fn(), "/api/attachments/face.png");
    await flush();
    expect(show).toHaveBeenCalledWith({
      title: frame.title, body: frame.body, tag: "openmausbot:bot-1", silent: false, picture: "/api/attachments/face.png", botId: "bot-1", threadId: "thread-1",
    });
    expect(notices).toHaveLength(0);
  });

  it("offers the translated denial only on the original approval banner", () => {
    installNotification("granted");
    const show = vi.fn(async (_note: object) => true);
    vi.stubGlobal("window", { ogb: { desktopNotifications: { show, onDeny: vi.fn() } } });
    const denial = { threadId: frame.threadId, requestId: "req", messageId: "card" };
    const approval: NotifyFrame = { ...frame, kind: "approval", denial };
    showNotification(approval, vi.fn());
    showNotification({ ...approval, threadId: "inbox" }, vi.fn());
    showNotification({ ...approval, kind: "question" }, vi.fn());
    expect(show.mock.calls[0][0]).toMatchObject({ denial: { ...denial, label: t("approval.action.deny") } });
    expect(show.mock.calls[1][0]).not.toHaveProperty("denial");
    expect(show.mock.calls[2][0]).not.toHaveProperty("denial");
  });

  it("hands main the same plain line for an older Markdown body", async () => {
    const { show } = installBridge(async () => true);
    showNotification({ ...frame, body: "**Facture reçue**" }, vi.fn());
    await flush();
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ body: "Facture reçue" }));
  });

  it("asks main for nothing without the person's permission or over the thread on screen, as ever", async () => {
    const denied = installBridge(async () => true);
    vi.stubGlobal("Notification", class { static permission = "denied"; });
    showNotification(frame, vi.fn());
    await flush();
    expect(denied.show).not.toHaveBeenCalled();
    const { show } = installBridge(async () => true);
    vi.stubGlobal("document", { hasFocus: () => true });
    showNotification(frame, vi.fn(), undefined, frame.threadId);
    await flush();
    expect(show).not.toHaveBeenCalled();
  });

  it.each([["says no", async () => false], ["fails", async () => { throw new Error("no handler"); }]])("shows its own when main %s, so a banner is never lost", async (_case, answer) => {
    const { notices } = installBridge(answer as () => Promise<boolean>);
    const onOpen = vi.fn();
    showNotification(frame, onOpen);
    await flush();
    expect(notices).toHaveLength(1);
    notices[0]!.onclick!();
    expect(onOpen).toHaveBeenCalledWith({ botId: "bot-1", threadId: "thread-1" });
  });

  it("asks main to suppress the banner if the desktop window is focused on the visible thread, even when renderer document.hasFocus() is false", async () => {
    const { show, notices } = installBridge(async () => true);
    showNotification(frame, vi.fn(), undefined, frame.threadId);
    await flush();
    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      botId: "bot-1",
      threadId: "thread-1",
      suppressIfFocused: true,
    }));
    expect(notices).toHaveLength(0);

    // Spend notifications are never suppressed on the active thread.
    showNotification({ ...frame, kind: "spend", title: "Spend cap" }, vi.fn(), undefined, frame.threadId);
    await flush();
    expect(show.mock.calls.at(-1)?.[0]).not.toHaveProperty("suppressIfFocused");
  });

  it("keeps the page's own banner on an older app, which has no bridge for it", () => {
    const { notices } = installNotification("granted");
    showNotification(frame, vi.fn());
    expect(notices).toHaveLength(1);
  });
});

describe("this device's switches, for what main shows with no window open", () => {
  it("reach main now and at each change, until the page lets go", () => {
    const keepChoices = vi.fn(async () => {});
    vi.stubGlobal("window", { ogb: { desktopNotifications: { keepChoices } } });
    const stop = shareNotificationChoices();
    expect(keepChoices).toHaveBeenLastCalledWith({ sounds: true, finished: true, reports: true });
    sounds.enabled = sounds.finished = false;
    sounds.changed?.();
    expect(keepChoices).toHaveBeenLastCalledWith({ sounds: false, finished: false, reports: false });
    stop();
    expect(sounds.changed).toBeNull();
  });

  it("stay with the page in a browser and in an older app", () => {
    vi.stubGlobal("window", {});
    expect(() => shareNotificationChoices()()).not.toThrow();
    vi.stubGlobal("window", { ogb: { desktopNotifications: { show: vi.fn() } } });
    expect(() => shareNotificationChoices()()).not.toThrow();
  });
});

describe("notification sounds", () => {
  it("lets the platform play its sound by default", () => {
    const { notices } = installNotification("granted");
    showNotification(frame, vi.fn());
    expect(notices[0]?.options?.silent).toBeUndefined();
  });

  it("posts silently when sounds are muted on this computer, keeping the banner", () => {
    sounds.enabled = false;
    const { notices } = installNotification("granted");
    showNotification(frame, vi.fn());
    expect(notices).toHaveLength(1);
    expect(notices[0]?.options).toMatchObject({ body: frame.body, silent: true });
  });
});

describe("buildNotificationOptions", () => {
  it("keys coalescing on botId and omits a missing avatar", () => {
    expect(buildNotificationOptions({ id: "bot-9" })).toEqual({
      tag: "openmausbot:bot-9",
      icon: undefined,
    });
  });
});

describe("notification titles", () => {
  afterEach(() => setLocale("en"));

  it.each(["en", "pt-br"] as const)("displays the server's title unchanged with client language %s", (language) => {
    const { notices } = installNotification("granted");
    setLocale(language);
    for (const title of ["Maus em Launch tem uma pergunta", "Maus in Launch has a question", "Maus in Launch hat eine Frage"]) {
      showNotification({ ...frame, kind: "question", groupId: "g1", title }, vi.fn());
      expect(notices.at(-1)?.title).toBe(title);
    }
  });
});

describe("iOS standalone PWA fallback", () => {
  it("falls back to ServiceWorkerRegistration.showNotification when in standalone PWA mode", async () => {
    const swShow = vi.fn(async () => {});
    vi.stubGlobal("Notification", class {
      static permission = "granted" as NotificationPermission;
      constructor() {
        throw new TypeError("Illegal constructor");
      }
    });
    vi.stubGlobal("document", { hasFocus: () => false });
    vi.stubGlobal("window", { focus: vi.fn(), matchMedia: () => ({ matches: true }) });
    vi.stubGlobal("navigator", {
      standalone: true,
      serviceWorker: {
        getRegistration: vi.fn(async () => ({ showNotification: swShow })),
      },
    });

    showNotification({ ...frame, groupId: "room-42" }, vi.fn(), "/api/attachments/face.png");
    await vi.waitFor(() => expect(swShow).toHaveBeenCalledOnce());
    expect(swShow).toHaveBeenCalledWith(frame.title, expect.objectContaining({
      body: frame.body,
      tag: `openmausbot:${frame.botId}`,
      data: expect.objectContaining({
        botId: frame.botId,
        threadId: frame.threadId,
        groupId: "room-42",
        kind: frame.kind,
      }),
    }));
  });

  it("suppresses local SW notification in standalone PWA mode when an active Web Push subscription covers the kind", async () => {
    const swShow = vi.fn(async () => {});
    const storage = new Map<string, string>([
      [
        "omb.webPush.sub.v1:local",
        JSON.stringify({
          endpoint: "https://web.push.apple.com/sub-1",
          endpointOrigin: "https://web.push.apple.com",
          preferences: {
            enabled: true,
            urgent: true,
            finished: true,
            failures: true,
            mentions: true,
            spend: true,
            liveActivities: false,
          },
          createdAt: 1,
          updatedAt: 1,
          hasKeys: true,
        }),
      ],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    vi.stubGlobal("Notification", class {
      static permission = "granted" as NotificationPermission;
      constructor() {
        throw new TypeError("Illegal constructor");
      }
    });
    vi.stubGlobal("document", { hasFocus: () => false });
    vi.stubGlobal("window", { focus: vi.fn(), matchMedia: () => ({ matches: true }) });
    vi.stubGlobal("navigator", {
      standalone: true,
      serviceWorker: {
        getRegistration: vi.fn(async () => ({ showNotification: swShow })),
      },
    });
    const { resetWebPushClientStateForTests } = await import("./web-push");
    resetWebPushClientStateForTests();

    showNotification({ ...frame, kind: "done" }, vi.fn());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(swShow).not.toHaveBeenCalled();

    // A kind disabled in Web Push preferences still falls back to local SW notification.
    showNotification({ ...frame, kind: "brief" }, vi.fn());
    await vi.waitFor(() => expect(swShow).toHaveBeenCalledOnce());
    resetWebPushClientStateForTests();
  });

  it("works in standalone PWA mode even when global Notification constructor throws in browser fallback", async () => {
    const swShow = vi.fn(async () => {});
    vi.stubGlobal("Notification", class {
      static permission = "granted" as NotificationPermission;
      constructor() {
        throw new TypeError("Notification constructor not allowed");
      }
    });
    vi.stubGlobal("document", { hasFocus: () => false });
    vi.stubGlobal("window", { focus: vi.fn() });
    vi.stubGlobal("navigator", {
      serviceWorker: {
        getRegistration: vi.fn(async () => ({ showNotification: swShow })),
      },
    });

    showNotification(frame, vi.fn());
    await vi.waitFor(() => expect(swShow).toHaveBeenCalledOnce());
  });

  it("treats a visible standalone PWA page as attended even when document.hasFocus() is false, and suppresses active-thread alerts", async () => {
    const swShow = vi.fn(async () => {});
    vi.stubGlobal("Notification", class {
      static permission = "granted" as NotificationPermission;
      constructor() {
        throw new TypeError("Illegal constructor");
      }
    });
    vi.stubGlobal("document", { hasFocus: () => false, visibilityState: "visible" });
    vi.stubGlobal("window", { focus: vi.fn(), matchMedia: () => ({ matches: true }) });
    vi.stubGlobal("navigator", {
      standalone: true,
      serviceWorker: {
        getRegistration: vi.fn(async () => ({ showNotification: swShow })),
      },
    });

    expect(isPageAttended()).toBe(true);
    showNotification(frame, vi.fn(), undefined, frame.threadId);
    showNotification({ ...frame, kind: "approval" }, vi.fn(), undefined, frame.threadId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(swShow).not.toHaveBeenCalled();

    // Another thread still notifies while foregrounded.
    showNotification(frame, vi.fn(), undefined, "other-thread");
    await vi.waitFor(() => expect(swShow).toHaveBeenCalledTimes(1));

    // Spend alert still notifies even on the active thread.
    showNotification({ ...frame, kind: "spend", title: "Spend limit" }, vi.fn(), undefined, frame.threadId);
    await vi.waitFor(() => expect(swShow).toHaveBeenCalledTimes(2));

    // Backgrounded standalone PWA is never treated as attended.
    vi.stubGlobal("document", { hasFocus: () => true, visibilityState: "hidden" });
    expect(isPageAttended()).toBe(false);
    showNotification(frame, vi.fn(), undefined, frame.threadId);
    await vi.waitFor(() => expect(swShow).toHaveBeenCalledTimes(3));
  });

  it("does not treat a blurred desktop browser tab as attended even while visible", () => {
    vi.stubGlobal("document", { hasFocus: () => false, visibilityState: "visible" });
    vi.stubGlobal("window", { focus: vi.fn(), matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("navigator", { standalone: false });
    expect(isPageAttended()).toBe(false);
  });
});
