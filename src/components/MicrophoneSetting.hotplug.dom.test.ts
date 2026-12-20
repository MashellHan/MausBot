// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import { MICROPHONE_KEY, chooseMicrophone, chosenMicrophone } from "@/lib/microphone";
import { MicrophoneSetting } from "./MicrophoneSetting";
type Device = { kind: string; deviceId: string; label: string };
let devices: Device[], host: HTMLDivElement, root: Root;
const listeners = new Map<string, Set<() => void>>();
const enumerateDevices = vi.fn<() => Promise<Device[]>>();
const getUserMedia = vi.fn<() => Promise<{ getTracks: () => Array<{ stop: () => void }> }>>();
const ownMediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
const show = () => act(async () => root.render(createElement(MicrophoneSetting)));
const picker = () => host.querySelector("select") as HTMLSelectElement;
const emitDeviceChange = () => act(async () => { for (const fn of listeners.get("devicechange") ?? []) fn(); });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  chooseMicrophone("");
  listeners.clear();
  devices = [{ kind: "audioinput", deviceId: "built-in", label: "Built-in Microphone" }, { kind: "audioinput", deviceId: "usb-mic", label: "USB Microphone" }];
  enumerateDevices.mockReset().mockImplementation(async () => devices);
  getUserMedia.mockReset();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      enumerateDevices, getUserMedia,
      addEventListener: (name: string, fn: () => void) => listeners.set(name, (listeners.get(name) ?? new Set()).add(fn)),
      removeEventListener: (name: string, fn: () => void) => listeners.get(name)?.delete(fn),
    },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  host?.remove();
  chooseMicrophone("");
  if (ownMediaDevices) Object.defineProperty(navigator, "mediaDevices", ownMediaDevices);
  vi.unstubAllGlobals();
});
describe("MicrophoneSetting hotplug, permission refusal, and cross-window sync", () => {
  it("tracks devicechange unplug/replug and ignores stale out-of-order listings", async () => {
    chooseMicrophone("usb-mic");
    await show();
    expect(picker().selectedOptions[0]?.textContent).toBe("USB Microphone");
    let resolveStale!: (list: Device[]) => void;
    enumerateDevices.mockImplementationOnce(() => new Promise<Device[]>((resolve) => { resolveStale = resolve; }));
    await emitDeviceChange();
    devices = [{ kind: "audioinput", deviceId: "built-in", label: "Built-in Microphone" }];
    await emitDeviceChange();
    expect(picker().selectedOptions[0]?.textContent).toBe(t("voice.microphone.notConnected"));
    await act(async () => resolveStale([{ kind: "audioinput", deviceId: "usb-mic", label: "Stale USB" }]));
    expect(picker().selectedOptions[0]?.textContent).toBe(t("voice.microphone.notConnected"));
    devices = [{ kind: "audioinput", deviceId: "usb-mic", label: "USB Microphone" }];
    await emitDeviceChange();
    expect(picker().selectedOptions[0]?.textContent).toBe("USB Microphone");
  });
  it("re-enables Show names when permission is denied and syncs storage events", async () => {
    devices = [{ kind: "audioinput", deviceId: "usb-mic", label: "" }];
    getUserMedia.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
    await show();
    const button = Array.from(host.querySelectorAll("button")).find((el) => el.textContent === t("voice.microphone.showNames"))!;
    await act(async () => button.click());
    expect(button.disabled).toBe(false);
    localStorage.setItem(MICROPHONE_KEY, "usb-mic");
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: MICROPHONE_KEY, newValue: "usb-mic", storageArea: localStorage })); });
    expect(chosenMicrophone()).toBe("usb-mic");
    expect(picker().value).toBe("usb-mic");
  });
});
