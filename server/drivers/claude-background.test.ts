import { describe, expect, it } from "vitest";

import { BACKGROUND_SYSTEM_PROMPT, backgroundCallArgs } from "./claude-background.ts";

describe("backgroundCallArgs", () => {
  it("defines a short one-line system prompt and strips built-in tools", () => {
    const args = backgroundCallArgs({ model: "claude-haiku-5-5", outputFormat: "text", supports: () => true, isolated: true });
    expect(Buffer.byteLength(BACKGROUND_SYSTEM_PROMPT)).toBeLessThan(200);
    expect(args).toContain("--tools");
  });
});
