import { describe, expect, it } from "vitest";
import { ToolCallDetails } from "./tool-call-details.ts";

describe("ToolCallDetails", () => {
  it("keeps a field an update leaves out or sends as null, and replaces content", () => {
    const details = new ToolCallDetails();
    details.record({ toolCallId: "a", name: "update_steps", title: "Bash", kind: "execute", content: [{ type: "content", content: { type: "text", text: "one" } }] });
    details.record({ toolCallId: "a", title: null, rawInput: { command: "ls" }, content: [] });
    expect(details.merged({ toolCallId: "a" })).toEqual({ name: "update_steps", title: "Bash", kind: "execute", rawInput: { command: "ls" }, content: [] });
  });

  it("puts the request's own fields over what was recorded and ignores calls it does not name", () => {
    const details = new ToolCallDetails();
    details.record({ toolCallId: "a", title: "Bash", kind: "execute" });
    expect(details.merged({ toolCallId: "a", title: "Run ls", kind: null })).toEqual({ title: "Run ls", kind: "execute" });
    expect(details.merged({ toolCallId: "b", title: "Edit" })).toEqual({ title: "Edit" });
    expect(details.merged({ title: "Edit" })).toEqual({ title: "Edit" });
  });

  it("drops the oldest call past its limit", () => {
    const details = new ToolCallDetails();
    for (let i = 0; i <= 256; i++) details.record({ toolCallId: `c${i}`, title: `t${i}` });
    expect(details.merged({ toolCallId: "c0" })).toEqual({});
    expect(details.merged({ toolCallId: "c1" })).toEqual({ title: "t1" });
    expect(details.merged({ toolCallId: "c256" })).toEqual({ title: "t256" });
  });

  it("strips multi-megabyte diff text while keeping card metadata, locations, command, and justification", () => {
    const details = new ToolCallDetails();
    const hugeOld = "a".repeat(200_000);
    const hugeNew = "b".repeat(300_000);
    const locations = Array.from({ length: 80 }, (_, i) => ({ path: `/work/file-${i}.ts`, line: i + 1 }));
    details.record({
      toolCallId: "edit-1",
      title: "Edit large bundle",
      kind: "edit",
      locations,
      content: [{ type: "diff", path: "/work/file-0.ts", oldText: hugeOld, newText: hugeNew }],
      rawInput: {
        blob: "z".repeat(100_000),
        items: Array.from({ length: 100 }, (_, i) => `item-${i}`),
        command: "pnpm test",
        justification: "Need to verify edits",
      },
    }, true);

    const merged = details.merged({ toolCallId: "edit-1" });
    expect(merged.title).toBe("Edit large bundle");
    expect(merged.kind).toBe("edit");
    expect(merged.locations).toHaveLength(64);
    expect(merged.locations[0]).toEqual({ path: "/work/file-0.ts", line: 1 });
    expect(merged.content).toEqual([{ type: "diff", path: "/work/file-0.ts", oldBytes: 200_000, newBytes: 300_000 }]);
    expect(merged.rawInput.command).toBe("pnpm test");
    expect(merged.rawInput.justification).toBe("Need to verify edits");
    expect(merged.rawInput.items.length).toBeLessThanOrEqual(40);
    expect(JSON.stringify(merged).length).toBeLessThan(24_000);
  });
});
