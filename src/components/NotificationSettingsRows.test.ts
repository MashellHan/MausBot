// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { setActivePwaAuth } from "@/lib/pwa-transport";
import { DeviceNotificationsRow, NotificationRows } from "./NotificationSettingsRows";

const fixture = vi.hoisted(() => ({ optedIn: true, setFinishedNotifications: vi.fn() }));
vi.mock("@/lib/notification-preferences", () => ({
  useNotificationSounds: () => true,
  setNotificationSounds: vi.fn(),
  useNotificationFeed: () => false,
  setNotificationFeed: vi.fn(),
  useFinishedNotifications: () => fixture.optedIn,
  setFinishedNotifications: fixture.setFinishedNotifications,
}));
vi.mock("./WebPushSettingsSection", () => ({
  WebPushSettingsSection: () => createElement("div", { "data-web-push-section": "" }),
}));

let root: Root | undefined;
let container: HTMLDivElement;
let permission: NotificationPermission;
const readPermission = vi.fn(() => permission);
const requestPermission = vi.fn(async (): Promise<NotificationPermission> => "granted");

beforeEach(() => {
  vi.clearAllMocks();
  fixture.optedIn = true;
  permission = "granted";
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("Notification", { get permission() { return readPermission(); }, requestPermission });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  setActivePwaAuth(null);
  if (root) await act(async () => root!.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"]')!;
const mount = async () => { await act(async () => root!.render(createElement(StrictMode, null, createElement(DeviceNotificationsRow)))); };
const resume = async (event: "visibilitychange" | "focus") => {
  await act(async () => (event === "focus" ? window : document).dispatchEvent(new Event(event)));
};

it.each(["visibilitychange", "focus"] as const)("follows a permission changed in the browser on %s, without asking", async (event) => {
  await mount();
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  permission = "denied";
  await resume(event);
  expect(toggle().disabled).toBe(true);
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(container.textContent).toContain("Notifications are blocked for this site");
  permission = "granted";
  await resume(event);
  expect(toggle().disabled).toBe(false);
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(requestPermission).not.toHaveBeenCalled();
  expect(fixture.setFinishedNotifications).not.toHaveBeenCalled();
});

it("asks the browser only from the switch, and turns finished notices on once allowed", async () => {
  permission = "default";
  fixture.optedIn = false;
  await mount();
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(requestPermission).not.toHaveBeenCalled();
  await act(async () => toggle().click());
  expect(requestPermission).toHaveBeenCalledOnce();
  expect(fixture.setFinishedNotifications).toHaveBeenCalledWith(true);

  requestPermission.mockResolvedValueOnce("denied");
  fixture.setFinishedNotifications.mockClear();
  permission = "default";
  await resume("focus");
  await act(async () => toggle().click());
  expect(fixture.setFinishedNotifications).not.toHaveBeenCalled();
  expect(toggle().disabled).toBe(true);
});

it("keeps a muted device muted when permission is granted elsewhere, and toggles without asking once allowed", async () => {
  fixture.optedIn = false;
  await mount();
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  await act(async () => toggle().click());
  expect(requestPermission).not.toHaveBeenCalled();
  expect(fixture.setFinishedNotifications).toHaveBeenCalledWith(true);
});

it("ignores hidden pages and stops listening once unmounted", async () => {
  await mount();
  permission = "denied";
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await resume("focus");
  expect(toggle().disabled).toBe(false);
  await act(async () => root!.unmount());
  root = undefined;
  readPermission.mockClear();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await resume("visibilitychange");
  await resume("focus");
  expect(readPermission).not.toHaveBeenCalled();
});

it("renders WebPushSettingsSection only in paired remote PWA mode and hides the desktop NotificationFeedRow there", async () => {
  setActivePwaAuth(null);
  await act(async () => root!.render(createElement(StrictMode, null, createElement(NotificationRows, { advanced: true }))));
  expect(container.querySelector("[data-web-push-section]")).toBeNull();
  expect(container.textContent).toContain("Notifications on this device");
  expect(container.textContent).toContain("Notification feed");
  expect(container.querySelector('[aria-label="Show the notification feed"]')).not.toBeNull();

  setActivePwaAuth({
    ownerKey: "https://relay.mxhan.com::env::s1",
    relayUrl: "https://relay.mxhan.com",
    token: "omb_sess_1",
    deviceId: "d1",
    environmentId: "env",
    sessionId: "s1",
    serverName: "Mac",
    scopes: ["client"],
    pairedAt: 1,
  });
  await act(async () => root!.render(createElement(StrictMode, null, createElement(NotificationRows, { advanced: true }))));
  expect(container.querySelector("[data-web-push-section]")).not.toBeNull();
  expect(container.textContent).not.toContain("Notification feed");
  expect(container.querySelector('[aria-label="Show the notification feed"]')).toBeNull();
});
