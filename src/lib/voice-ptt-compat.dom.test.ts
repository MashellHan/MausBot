// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MicrophoneSetting } from "@/components/MicrophoneSetting";
import { endCall, startCall } from "./call";
import { setLocale, t } from "./i18n";
import { MICROPHONE_KEY, chooseMicrophone } from "./microphone";
import { usePushToTalk } from "./push-to-talk";
import { fishSpeech } from "./fish-speech";
import { stopListening } from "./speech";

type Device = { kind: string; deviceId: string; label: string };
const keydown = () => new KeyboardEvent("keydown", { code: "AltLeft", ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
const keyup = () => new KeyboardEvent("keyup", { code: "AltLeft", ctrlKey: true, altKey: false, bubbles: true, cancelable: true });

describe("voice MicrophoneSetting + speech + usePushToTalk cross-module integration", () => {
  let host: HTMLDivElement;
  let root: Root;
  let devices: Device[];
  let listeners: Map<string, Set<() => void>>;
  const getUserMedia = vi.fn();
  const stopTrack = vi.fn();
  const ownMediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");

  beforeEach(() => {
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, String(v)); }, removeItem: (k: string) => { stored.delete(k); }, clear: () => { stored.clear(); } });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setLocale("en");
    localStorage.removeItem(MICROPHONE_KEY);
    chooseMicrophone("");
    devices = [
      { kind: "audioinput", deviceId: "built-in", label: "Built-in Microphone" },
      { kind: "audioinput", deviceId: "usb-mic", label: "USB Microphone" },
    ];
    listeners = new Map();
    stopTrack.mockReset();
    getUserMedia.mockReset();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: async () => devices,
        getUserMedia,
        addEventListener: (ev: string, fn: () => void) => { const s = listeners.get(ev) ?? new Set(); s.add(fn); listeners.set(ev, s); },
        removeEventListener: (ev: string, fn: () => void) => { listeners.get(ev)?.delete(fn); },
      },
    });
    vi.stubGlobal("AudioContext", class { createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() }); createScriptProcessor = () => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null }); destination = {}; resume = async () => {}; close = async () => {}; });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    stopListening();
    await act(async () => root.unmount());
    host.remove();
    endCall("bot-1");
    chooseMicrophone("");
    if (ownMediaDevices) Object.defineProperty(navigator, "mediaDevices", ownMediaDevices);
    else Reflect.deleteProperty(navigator, "mediaDevices");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("releases PTT on unplugged chosen mic, survives rapid press-release race, and recovers on system default", async () => {
    const ended: Array<{ code: number | null; reason?: string; message?: string }> = [];
    const offEnd = fishSpeech.onSpeechEnd((info) => ended.push(info));
    const onError = vi.fn();
    let activeNow = false;
    function Harness() {
      activeNow = usePushToTalk("bot-1", fishSpeech, true, onError);
      return createElement("div", null, createElement(MicrophoneSetting), createElement("span", { "data-ptt": String(activeNow) }));
    }
    try {
      startCall("bot-1");
      chooseMicrophone("usb-mic");
      await act(async () => root.render(createElement(Harness)));

      devices = [{ kind: "audioinput", deviceId: "built-in", label: "Built-in Microphone" }];
      await act(async () => { for (const fn of listeners.get("devicechange") ?? []) fn(); });
      const select = host.querySelector("select") as HTMLSelectElement;
      expect(Array.from(select.options).some((o) => o.textContent === t("voice.microphone.notConnected"))).toBe(true);
      getUserMedia.mockRejectedValueOnce(Object.assign(new Error("missing"), { name: "NotFoundError" }));
      await act(async () => { window.dispatchEvent(keydown()); });
      expect(activeNow).toBe(false);
      expect(ended.at(-1)).toMatchObject({ code: 1, reason: "microphone-missing", message: t("voice.microphone.missing") });

      let resolveMic!: (stream: { getTracks: () => Array<{ stop: () => void }> }) => void;
      getUserMedia.mockImplementationOnce(() => new Promise((resolve) => { resolveMic = resolve; }));
      await act(async () => { window.dispatchEvent(keydown()); });
      expect(activeNow).toBe(true);
      await act(async () => { window.dispatchEvent(keyup()); });
      expect(activeNow).toBe(false);
      await act(async () => { resolveMic({ getTracks: () => [{ stop: stopTrack }] }); });
      expect(stopTrack).toHaveBeenCalledTimes(1);

      await act(async () => { select.value = ""; select.dispatchEvent(new Event("change", { bubbles: true })); });
      getUserMedia.mockResolvedValueOnce({ getTracks: () => [{ stop: stopTrack }] });
      await act(async () => { window.dispatchEvent(keydown()); });
      expect(activeNow).toBe(true);
      expect(getUserMedia).toHaveBeenLastCalledWith({ audio: expect.not.objectContaining({ deviceId: expect.anything() }) });
      await act(async () => { window.dispatchEvent(keyup()); });
      expect(activeNow).toBe(false);
      expect(stopTrack).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      offEnd();
    }
  });
});
