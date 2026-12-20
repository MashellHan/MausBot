// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import { MICROPHONE_KEY, chooseMicrophone, chosenMicrophone } from "@/lib/microphone";
import { MicrophoneSetting } from "./MicrophoneSetting";

type Device = { kind: string; deviceId: string; label: string };
let devices: Device[];
let host: HTMLDivElement;
let root: Root;
const stopTrack = vi.fn();
const getUserMedia = vi.fn();
const hadMediaDevices = Object.prototype.hasOwnProperty.call(navigator, "mediaDevices");
const ownMediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");

const show = async () => {
  await act(async () => root.render(createElement(MicrophoneSetting)));
};
const picker = () => host.querySelector("select") as HTMLSelectElement;
const optionTexts = () => Array.from(picker().options).map((option) => option.textContent);

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, String(value)); },
    removeItem: (key: string) => { stored.delete(key); },
    clear: () => { stored.clear(); },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  localStorage.removeItem(MICROPHONE_KEY);
  chooseMicrophone("");
  devices = [
    { kind: "audioinput", deviceId: "default", label: "Default" },
    { kind: "audioinput", deviceId: "built-in", label: "Built-in Microphone" },
    { kind: "audioinput", deviceId: "usb-mic", label: "USB Microphone" },
    { kind: "audiooutput", deviceId: "speakers", label: "Speakers" },
  ];
  stopTrack.mockReset();
  getUserMedia.mockReset();
  getUserMedia.mockImplementation(async () => {
    devices = devices.map((device, index) => ({ ...device, label: device.label || `Named ${index}` }));
    return { getTracks: () => [{ stop: stopTrack }] };
  });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { enumerateDevices: async () => devices, getUserMedia, addEventListener: vi.fn(), removeEventListener: vi.fn() },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  chooseMicrophone("");
  if (ownMediaDevices) Object.defineProperty(navigator, "mediaDevices", ownMediaDevices);
  else if (!hadMediaDevices) delete (navigator as { mediaDevices?: unknown }).mediaDevices;
  vi.unstubAllGlobals();
});

describe("the microphone setting", () => {
  it("starts at System default and lists this computer's microphones", async () => {
    await show();
    expect(picker().value).toBe("");
    expect(optionTexts()).toEqual([t("voice.microphone.default"), "Built-in Microphone", "USB Microphone"]);
    expect(host.textContent).not.toContain(t("voice.microphone.showNames"));
  });

  it("keeps the microphone chosen on this computer", async () => {
    await show();
    await act(async () => {
      picker().value = "usb-mic";
      picker().dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(chosenMicrophone()).toBe("usb-mic");
    expect(localStorage.getItem(MICROPHONE_KEY)).toBe("usb-mic");
    expect(picker().value).toBe("usb-mic");
  });

  it("still shows a chosen microphone that is not connected", async () => {
    chooseMicrophone("gone-mic");
    await show();
    expect(picker().value).toBe("gone-mic");
    expect(picker().selectedOptions[0]?.textContent).toBe(t("voice.microphone.notConnected"));
  });

  it("offers the microphone names when the browser hides the microphone ids too", async () => {
    devices = devices.map((device) => ({ ...device, deviceId: "", label: "" }));
    await show();
    expect(optionTexts()).toEqual([t("voice.microphone.default")]);
    expect(host.textContent).toContain(t("voice.microphone.showNames"));
  });

  it("does not call the chosen microphone disconnected before the list arrives or when listing fails", async () => {
    chooseMicrophone("usb-mic");
    let answer: (list: Device[]) => void = () => {};
    const enumerateDevices = vi.fn(() => new Promise<Device[]>((resolve) => { answer = resolve; }));
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { enumerateDevices, getUserMedia, addEventListener: vi.fn(), removeEventListener: vi.fn() } });
    await show();
    expect(picker().value).toBe("usb-mic");
    expect(picker().selectedOptions[0]?.textContent).not.toBe(t("voice.microphone.notConnected"));
    await act(async () => answer(devices));
    expect(picker().selectedOptions[0]?.textContent).toBe("USB Microphone");
    await act(async () => root.unmount());
    root = createRoot(host);
    enumerateDevices.mockImplementation(() => Promise.reject(new Error("busy")));
    await show();
    expect(picker().value).toBe("usb-mic");
    expect(picker().selectedOptions[0]?.textContent).not.toBe(t("voice.microphone.notConnected"));
  });

  it("says the microphone list is unavailable when the first listing fails, and lists again on retry", async () => {
    chooseMicrophone("usb-mic");
    const enumerateDevices = vi.fn((): Promise<Device[]> => Promise.reject(new Error("busy")));
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { enumerateDevices, getUserMedia, addEventListener: vi.fn(), removeEventListener: vi.fn() } });
    await show();
    expect(picker().value).toBe("usb-mic");
    expect(picker().selectedOptions[0]?.textContent).toBe(t("voice.microphone.chosen"));
    expect(host.textContent).toContain(t("voice.microphone.listFailed"));
    const retry = Array.from(host.querySelectorAll("button")).find((element) => element.textContent === t("chat.retry"));
    expect(retry).toBeDefined();
    enumerateDevices.mockImplementation(async () => devices);
    await act(async () => retry!.click());
    expect(picker().selectedOptions[0]?.textContent).toBe("USB Microphone");
    expect(host.textContent).not.toContain(t("voice.microphone.listFailed"));
    expect(chosenMicrophone()).toBe("usb-mic");
  });

  it("asks for the microphone names when the browser hides them, then closes the microphone", async () => {
    devices = devices.map((device) => ({ ...device, label: "" }));
    await show();
    expect(optionTexts()).toEqual([t("voice.microphone.default"), t("voice.microphone.unnamed", { n: 1 }), t("voice.microphone.unnamed", { n: 2 })]);
    const button = Array.from(host.querySelectorAll("button")).find((element) => element.textContent === t("voice.microphone.showNames"));
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(stopTrack).toHaveBeenCalled();
    expect(optionTexts()).toEqual([t("voice.microphone.default"), "Named 1", "Named 2"]);
  });

  it("recovers cleanly when getUserMedia is unavailable without wedging Show microphone names", async () => {
    devices = devices.map((device) => ({ ...device, label: "" }));
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { enumerateDevices: async () => devices, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    });
    await show();
    const button = Array.from(host.querySelectorAll("button")).find((element) => element.textContent === t("voice.microphone.showNames"))!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(button.disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("voice.microphone.listFailed"));
  });

  it("shows a blocked-microphone notice on NotAllowedError and clears it once granted", async () => {
    devices = devices.map((device) => ({ ...device, label: "" }));
    getUserMedia.mockRejectedValueOnce(new DOMException("Permission denied", "NotAllowedError"));
    await show();
    const button = Array.from(host.querySelectorAll("button")).find((element) => element.textContent === t("voice.microphone.showNames"))!;
    await act(async () => button.click());
    expect(button.disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("call.live.micBlockedBrowser"));

    // Retry succeeds: names appear and alert clears.
    await act(async () => button.click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(optionTexts()).toEqual([t("voice.microphone.default"), "Named 1", "Named 2"]);
  });

  it("refreshes on devicechange and ignores late callbacks after unmount", async () => {
    const listeners = new Map<string, Set<() => void>>();
    const addEventListener = vi.fn((event: string, fn: () => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
    });
    const removeEventListener = vi.fn((event: string, fn: () => void) => {
      listeners.get(event)?.delete(fn);
    });
    let lateResolve: (list: Device[]) => void = () => {};
    let call = 0;
    const enumerateDevices = vi.fn(() => {
      call += 1;
      if (call === 1) return Promise.resolve(devices);
      if (call === 2) return Promise.resolve([...devices, { kind: "audioinput", deviceId: "airpods", label: "AirPods" }]);
      return new Promise<Device[]>((resolve) => { lateResolve = resolve; });
    });
    let lateGumResolve: (stream: { getTracks: () => Array<{ stop: () => void }> }) => void = () => {};
    const slowGum = vi.fn(() => new Promise<{ getTracks: () => Array<{ stop: () => void }> }>((resolve) => { lateGumResolve = resolve; }));
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { enumerateDevices, getUserMedia: slowGum, addEventListener, removeEventListener },
    });

    await show();
    expect(optionTexts()).toEqual([t("voice.microphone.default"), "Built-in Microphone", "USB Microphone"]);
    await act(async () => {
      for (const fn of listeners.get("devicechange") ?? []) fn();
    });
    expect(optionTexts()).toContain("AirPods");

    // Trigger unnamed state + pending getUserMedia + pending refresh, then unmount before they settle.
    devices = devices.map((device) => ({ ...device, label: "" }));
    enumerateDevices.mockImplementationOnce(async () => devices);
    await act(async () => {
      for (const fn of listeners.get("devicechange") ?? []) fn();
    });
    const showBtn = Array.from(host.querySelectorAll("button")).find((el) => el.textContent === t("voice.microphone.showNames"))!;
    await act(async () => { showBtn.click(); });
    await act(async () => {
      for (const fn of listeners.get("devicechange") ?? []) fn();
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    await act(async () => root.unmount());
    expect(removeEventListener).toHaveBeenCalledWith("devicechange", expect.any(Function));
    await act(async () => {
      lateResolve(devices);
      lateGumResolve({ getTracks: () => [{ stop: stopTrack }] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(stopTrack).toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });
});
