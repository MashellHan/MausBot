import { describe, expect, it } from "vitest";

import { ROUTER_MODE_PROMPT, routerModePrompt } from "./router-mode-prompt.ts";

describe("routerModePrompt", () => {
  it("returns the Fast-path Router + Worker prompt on enabled direct main chats with dispatch tools (default-on)", () => {
    const text = routerModePrompt({
      enabled: true,
      canDispatch: true,
      isChildWorker: false,
      isDirectPersonChat: true,
    });
    expect(text).toBe(ROUTER_MODE_PROMPT);
    expect(text).toContain("start_thread");
    expect(text).toContain("report_back: true");
    expect(text).toContain("coordinate_bots");
  });

  it("stays empty when explicitly disabled, on child workers, without dispatch tools, or outside direct person chat", () => {
    expect(routerModePrompt({ enabled: false, canDispatch: true, isChildWorker: false, isDirectPersonChat: true })).toBe("");
    expect(routerModePrompt({ enabled: true, canDispatch: false, isChildWorker: false, isDirectPersonChat: true })).toBe("");
    expect(routerModePrompt({ enabled: true, canDispatch: true, isChildWorker: true, isDirectPersonChat: true })).toBe("");
    expect(routerModePrompt({ enabled: true, canDispatch: true, isChildWorker: false, isDirectPersonChat: false })).toBe("");
  });
});
