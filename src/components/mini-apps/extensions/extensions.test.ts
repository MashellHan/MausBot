// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  APP_POINT_SOURCE,
  MARKS_METHOD,
  POINT_ENDED_METHOD,
  POINT_METHOD,
  POINTED_METHOD,
} from "../../../../shared/app-frame/point";
import type { MiniAppDocument, MiniAppState } from "../../../../shared/mini-apps";
import { MINI_APP_CSP, miniAppFrameDocument } from "../mini-app-document";
import { createMiniAppExtensionRegistry } from "./registry";
import { devModeFrameBridge, DEV_MODE_BRIDGE_EVENT_TOPIC, DEV_MODE_POINTING_TOPIC } from "./dev-mode/bridge";
import {
  MINI_APP_SLOT_FRAME_BRIDGE,
  MINI_APP_SLOT_FRAME_DRAWER,
  MINI_APP_SLOT_HEADER_ACTIONS,
  type MiniAppBridgeChannel,
} from "./types";

const sampleDoc: MiniAppDocument = {
  app: {
    id: "app-1",
    slug: "sample",
    title: "Sample",
    description: "Demo",
    status: "active",
    revision: 3,
    templateVersion: 2,
    publisherBotIds: ["bot-1"],
    responsibleBotId: "bot-1",
    createdAt: 1,
    updatedAt: 2,
  },
  html: "<!doctype html><html><body><button id=\"save\">Save</button></body></html>",
  bindings: [],
  versions: [],
};

const sampleState: MiniAppState = {
  appId: "app-1",
  revision: 3,
  templateVersion: 2,
  status: "active",
  data: [],
};

describe("Mini App extension slot registry", () => {
  it("registers extensions in order, notifies subscribers, and cleans up on unmount", () => {
    const registry = createMiniAppExtensionRegistry();
    const listener = vi.fn();
    const unsub = registry.subscribe(listener);

    const disposeSecond = registry.register({
      id: "second",
      order: 20,
      slots: {
        [MINI_APP_SLOT_HEADER_ACTIONS]: () => createElement("span", null, "B"),
        [MINI_APP_SLOT_FRAME_BRIDGE]: {
          documentScripts: () => ["/* second */"],
        },
      },
    });
    const disposeFirst = registry.register({
      id: "first",
      order: 10,
      slots: {
        [MINI_APP_SLOT_HEADER_ACTIONS]: () => createElement("span", null, "A"),
        [MINI_APP_SLOT_FRAME_DRAWER]: () => createElement("div", null, "Drawer"),
        [MINI_APP_SLOT_FRAME_BRIDGE]: {
          documentScripts: () => ["/* first */"],
        },
      },
    });

    expect(listener).toHaveBeenCalledTimes(2);
    expect(registry.list().map((ext) => ext.id)).toEqual(["first", "second"]);
    expect(registry.documentScripts({ document: sampleDoc })).toEqual(["/* first */", "/* second */"]);

    disposeFirst();
    expect(registry.list().map((ext) => ext.id)).toEqual(["second"]);
    expect(registry.documentScripts({ document: sampleDoc })).toEqual(["/* second */"]);

    disposeSecond();
    expect(registry.list()).toEqual([]);
    unsub();
  });

  it("injects APP_POINT_SOURCE via bridge slot while keeping MINI_APP_CSP unchanged", () => {
    const expectedCsp = [
      "default-src 'none'",
      "script-src 'unsafe-inline'",
      "style-src 'unsafe-inline'",
      "font-src data:",
      "img-src data: blob:",
      "media-src data: blob:",
      "connect-src 'none'",
      "worker-src 'none'",
      "frame-src 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
    ].join("; ");
    expect(MINI_APP_CSP).toBe(expectedCsp);

    const frameDoc = miniAppFrameDocument(sampleDoc, true);
    expect(frameDoc.csp).toBe(expectedCsp);
    expect(frameDoc.srcdoc).toContain(APP_POINT_SOURCE);
  });

  it("filters unauthorized message sources and ignores pointed picks when pointing is off", () => {
    const registry = createMiniAppExtensionRegistry();
    registry.register({
      id: "dev-mode-bridge",
      slots: { [MINI_APP_SLOT_FRAME_BRIDGE]: devModeFrameBridge },
    });

    const iframeWindow = { marker: "real-iframe" } as unknown as Window;
    const rogueWindow = { marker: "rogue" } as unknown as Window;
    const iframe = { contentWindow: iframeWindow } as unknown as HTMLIFrameElement;

    const subscribers = new Map<string, Set<(payload: unknown) => void>>();
    const emitted: Array<{ topic: string; payload: unknown }> = [];
    const registerRelease = vi.fn();
    const channel: MiniAppBridgeChannel = {
      registerFrame: () => registerRelease,
      publish(topic, payload) {
        emitted.push({ topic, payload });
        for (const fn of subscribers.get(topic) ?? []) fn(payload);
      },
      subscribe(topic, listener) {
        const set = subscribers.get(topic) ?? new Set();
        set.add(listener);
        subscribers.set(topic, set);
        return () => set.delete(listener);
      },
      postToActiveFrames: vi.fn(),
    };

    const handle = registry.mountBridges({
      document: sampleDoc,
      state: sampleState,
      iframe,
      channel,
      getInitialized: () => true,
      postToFrame: vi.fn(),
    });

    const validPointPayload = {
      jsonrpc: "2.0",
      method: POINTED_METHOD,
      params: { tag: "button", role: "button", text: "Save", selector: "#save", html: "<button>Save</button>" },
    };

    // Unauthorized source is rejected (not handled).
    expect(handle.onMessage?.(new MessageEvent("message", { source: rogueWindow as unknown as MessageEventSource, data: validPointPayload }))).toBe(false);
    expect(emitted.filter((e) => e.topic === DEV_MODE_BRIDGE_EVENT_TOPIC)).toEqual([]);

    // Valid source while pointing is OFF is swallowed and not emitted.
    expect(handle.onMessage?.(new MessageEvent("message", { source: iframeWindow as unknown as MessageEventSource, data: validPointPayload }))).toBe(true);
    expect(emitted.filter((e) => e.topic === DEV_MODE_BRIDGE_EVENT_TOPIC)).toEqual([]);

    // Turn pointing ON -> valid source is emitted.
    channel.publish(DEV_MODE_POINTING_TOPIC, true);
    expect(handle.onMessage?.(new MessageEvent("message", { source: iframeWindow as unknown as MessageEventSource, data: validPointPayload }))).toBe(true);
    const pointEvents = emitted.filter((e) => e.topic === DEV_MODE_BRIDGE_EVENT_TOPIC);
    expect(pointEvents).toHaveLength(1);
    expect(pointEvents[0]!.payload).toMatchObject({
      appId: "app-1",
      revision: 3,
      event: { kind: "pointed", part: { tag: "button", selector: "#save", text: "Save" } },
    });

    // Escape / point-ended from iframe is always forwarded.
    expect(handle.onMessage?.(new MessageEvent("message", {
      source: iframeWindow as unknown as MessageEventSource,
      data: { jsonrpc: "2.0", method: POINT_ENDED_METHOD, params: {} },
    }))).toBe(true);
    expect(emitted.filter((e) => e.topic === DEV_MODE_BRIDGE_EVENT_TOPIC)).toHaveLength(2);

    // Unrelated host/protocol messages are ignored.
    expect(handle.onMessage?.(new MessageEvent("message", {
      source: iframeWindow as unknown as MessageEventSource,
      data: { jsonrpc: "2.0", method: POINT_METHOD, params: { on: true } },
    }))).toBe(false);
    expect(handle.onMessage?.(new MessageEvent("message", {
      source: iframeWindow as unknown as MessageEventSource,
      data: { jsonrpc: "2.0", method: MARKS_METHOD, params: { selectors: [] } },
    }))).toBe(false);

    handle.dispose?.();
    expect(registerRelease).toHaveBeenCalledTimes(1);
  });
});
