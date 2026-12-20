// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { endCall, startCall } from "./call";
import { chooseMicrophone } from "./microphone";
import { isPushToTalkPress, usePushToTalk } from "./push-to-talk";
import { helperBridge } from "./speech";

describe("isPushToTalkPress", () => {
  it("starts only when Control and Option are held on a modifier keydown", () => {
    expect(isPushToTalkPress({ code: "ControlLeft", ctrlKey: true, altKey: true, repeat: false })).toBe(true);
    expect(isPushToTalkPress({ code: "AltRight", ctrlKey: true, altKey: true, repeat: false })).toBe(true);
    expect(isPushToTalkPress({ code: "KeyK", ctrlKey: true, altKey: true, repeat: false })).toBe(false);
    expect(isPushToTalkPress({ code: "ControlLeft", ctrlKey: true, altKey: false, repeat: false })).toBe(false);
    expect(isPushToTalkPress({ code: "ControlLeft", ctrlKey: true, altKey: true, repeat: true })).toBe(false);
  });
});

describe("usePushToTalk with helperBridge and chosen microphone", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    endCall("bot-1");
    chooseMicrophone("");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("resets active and does not call native speechFinish when helper rejects chosen microphone", async () => {
    const ogb = {
      speechStart: vi.fn(async () => {}),
      speechStop: vi.fn(async () => {}),
      speechFinish: vi.fn(async () => {}),
      onSpeechTranscript: vi.fn(() => () => {}),
      onSpeechEnd: vi.fn(() => () => {}),
    };
    const bridge = helperBridge(ogb as unknown as NonNullable<Window["ogb"]>);
    const onError = vi.fn();
    let activeNow = false;

    function Harness() {
      activeNow = usePushToTalk("bot-1", bridge, true, onError);
      return createElement("div", { "data-ptt-active": String(activeNow) });
    }

    startCall("bot-1");
    chooseMicrophone("usb-mic");
    await act(async () => root.render(createElement(Harness)));

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "AltLeft", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    });
    expect(activeNow).toBe(false);
    expect(host.querySelector("[data-ptt-active]")?.getAttribute("data-ptt-active")).toBe("false");
    expect(ogb.speechStart).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keyup", { code: "AltLeft", ctrlKey: true, altKey: false, bubbles: true, cancelable: true }));
    });
    expect(ogb.speechFinish).not.toHaveBeenCalled();
    expect(activeNow).toBe(false);

    // Switching back to System default lets PTT activate and call native speechStart / speechFinish normally.
    chooseMicrophone("");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "AltLeft", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    });
    expect(activeNow).toBe(true);
    expect(ogb.speechStart).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keyup", { code: "AltLeft", ctrlKey: true, altKey: false, bubbles: true, cancelable: true }));
    });
    expect(activeNow).toBe(false);
    expect(ogb.speechFinish).toHaveBeenCalledTimes(1);
  });
});
