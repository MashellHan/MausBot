import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { redoTurn } from "./run-again";

describe("redoTurn", () => {
  it("offers Redo for the latest step only while its own request is the newest user line, a peer's included", () => {
    const asked = { id: "asked", role: "user", kind: "text", text: "Write the report", at: 1 } as Message;
    const step = { id: "step", role: "bot", kind: "digest", at: 2, turnId: "t1", requestMessageId: "asked" } as Message;
    const peer = { id: "peer", role: "user", kind: "text", text: "[From Ask doubts · bot · information only] The numbers changed", at: 3, peerAsk: { botId: "b1", name: "Ask doubts" } } as Message;
    expect(redoTurn([asked, step])).toBe("t1");
    expect(redoTurn([asked, step, peer])).toBeUndefined();
    expect(redoTurn([asked, step, { id: "later", role: "user", kind: "text", text: "Shorter please", at: 4 } as Message])).toBeUndefined();
    expect(redoTurn([asked])).toBeUndefined();
  });
});
