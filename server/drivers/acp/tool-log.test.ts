import { describe, expect, it } from "vitest";

import { acpNativeLogMessage } from "./tool-log.ts";

describe("acpNativeLogMessage", () => {
  it("keeps the file path and strips diff text by default for all ACP drivers", () => {
    const diff = { type: "diff", path: "/file", oldText: "before", newText: "after" };
    const update = { sessionUpdate: "tool_call_update", content: [diff] };
    const logged = acpNativeLogMessage({ method: "session/update", params: { update } });
    expect(logged).toMatchObject({ params: { update: { content: [{ type: "diff", path: "/file" }] } } });
    expect(JSON.stringify(logged)).not.toMatch(/before|after/);
    expect(update.content[0]).toMatchObject({ oldText: "before", newText: "after" });

    const perm = acpNativeLogMessage({
      method: "session/request_permission",
      params: { toolCall: { toolCallId: "p1", content: [diff] } },
    });
    expect(perm).toMatchObject({ params: { toolCall: { toolCallId: "p1", content: [{ type: "diff", path: "/file" }] } } });
    expect(JSON.stringify(perm)).not.toMatch(/before|after/);
  });

  it("stops scanning giant arrays as soon as the node budget is exhausted", () => {
    let accessed = 0;
    const giant = new Proxy(Array.from({ length: 50_000 }, (_, i) => i), {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) accessed += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const logged = acpNativeLogMessage({
      method: "session/update",
      params: { update: { sessionUpdate: "tool_call_update", rawInput: { giant } } },
    }) as { params: { update: { rawInput: { giant: unknown[] } } } };

    expect(logged.params.update.rawInput.giant.length).toBeLessThanOrEqual(512);
    expect(accessed).toBeLessThan(1_000);
  });

  it("redacts authenticate _meta in the log copy without changing the wire message", () => {
    const wire = {
      jsonrpc: "2.0", id: 7, method: "authenticate",
      params: { methodId: "devin-browser", _meta: { api_key: "fixture-secret" } },
    };

    const logged = acpNativeLogMessage(wire, false) as { params: { methodId: string; _meta: string } };

    expect(logged.params).toEqual({ methodId: "devin-browser", _meta: "[redacted]" });
    expect(JSON.stringify(logged)).not.toContain("fixture-secret");
    expect(wire.params._meta).toEqual({ api_key: "fixture-secret" });
  });
});
