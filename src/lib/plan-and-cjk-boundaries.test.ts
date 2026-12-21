// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AgentDocumentMarkdown } from "@/components/AgentDocumentMarkdown";
import { ChatMarkdown } from "@/components/ChatMarkdown";
import type { Message } from "@/state/store";
import { currentTurnPlanFromMessages } from "./now-steps";
import { isPlanStep, planStoppedIds, taskPlans } from "./task-plan";

let seq = 0;
const ask = (text: string, extra: Partial<Message> = {}): Message => ({
  id: `u-${++seq}`,
  role: "user",
  kind: "text",
  at: seq,
  text,
  ...extra,
});
const toolMsg = (name: string, input: string | undefined, extra: Partial<Message> = {}): Message => ({
  id: `t-${++seq}`,
  role: "bot",
  kind: "activity",
  at: seq,
  turnId: "turn-1",
  tool: { name, itemId: `item-${seq}`, ok: true, input },
  ...extra,
});

function anchorsOf(html: string): Array<{ href: string; text: string }> {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return [...doc.querySelectorAll("a")].map((a) => ({ href: a.getAttribute("href") ?? "", text: a.textContent ?? "" }));
}

describe("persisted plan recovery and task-plan boundaries", () => {
  it("normalizes all statuses, caps steps at 12 and labels at 80 chars, and isolates by turnId and ask", () => {
    const longLabel = "A".repeat(90);
    const steps = [
      { title: "Step 1", status: "done" },
      { label: "Step 2", status: "inProgress" },
      { content: "Step 3", status: "running" },
      { step: "Step 4", status: "active" },
      { title: longLabel, status: "unexpected_status" },
      ...Array.from({ length: 10 }, (_, idx) => ({ title: `Extra ${idx + 1}`, status: "pending" })),
    ];
    const plan = currentTurnPlanFromMessages([
      ask("old ask"),
      toolMsg("update_steps", JSON.stringify({ steps: [{ title: "Stale", status: "done" }] }), { turnId: "turn-0" }),
      ask("current ask"),
      toolMsg("update_steps", JSON.stringify({ steps }), { turnId: "turn-1" }),
      toolMsg("TodoWrite", JSON.stringify({ todos: [] }), { turnId: "turn-1" }),
      toolMsg("update_plan", "{bad-json", { turnId: "turn-1" }),
      toolMsg("set_plan", JSON.stringify({ steps: [{ title: "Other turn", status: "done" }] }), { turnId: "turn-2" }),
    ], "turn-1");
    expect(plan).toHaveLength(12);
    expect(plan?.slice(0, 5)).toEqual([
      { label: "Step 1", status: "completed" },
      { label: "Step 2", status: "in_progress" },
      { label: "Step 3", status: "in_progress" },
      { label: "Step 4", status: "in_progress" },
      { label: "A".repeat(80), status: "pending" },
    ]);
    expect(currentTurnPlanFromMessages([
      ask("first"),
      toolMsg("update_steps", JSON.stringify({ steps: [{ title: "Earlier", status: "done" }] })),
      ask("second"),
    ])).toBeUndefined();
  });

  it("recognizes update_steps and set_plan as plan rows without polluting planStoppedIds on JSON inputs", () => {
    const jsonSteps = toolMsg("update_steps", JSON.stringify({ steps: [{ title: "One", status: "done" }] }));
    const setPlan = toolMsg("mcp__agents__set_plan", "- [~] Check\n- [ ] Ship");
    const stopped = toolMsg("Cancelled by user", undefined);
    expect(isPlanStep(jsonSteps)).toBe(true);
    expect(isPlanStep(setPlan)).toBe(true);
    expect(isPlanStep(toolMsg("update_steps_log", "- [x] Nope"))).toBe(false);
    expect(taskPlans([ask("go"), jsonSteps])[0]?.steps).toEqual([]);
    expect([...planStoppedIds([ask("go"), jsonSteps, stopped])]).toEqual([]);
    expect(currentTurnPlanFromMessages([ask("go"), setPlan])).toEqual([
      { label: "Check", status: "in_progress" },
      { label: "Ship", status: "pending" },
    ]);
  });
});

describe("CJK and full-width autolink boundaries", () => {
  it("stops URLs before Japanese, Korean, and additional full-width boundaries", () => {
    const cases: Array<[string, string]> = [
      ["見るhttps://example.com/jpあいう", "https://example.com/jp"],
      ["カタカナhttps://example.com/katakanaテスト", "https://example.com/katakana"],
      ["확인https://example.com/kr테스트", "https://example.com/kr"],
      ["通知！https://example.com/bang！確認", "https://example.com/bang"],
      ["質問？https://example.com/q？次", "https://example.com/q"],
      ["引用‘https://example.com/sq’終", "https://example.com/sq"],
      ["空白\u3000https://example.com/space\u3000次", "https://example.com/space"],
    ];
    for (const [text, expectedHref] of cases) {
      const anchors = anchorsOf(renderToStaticMarkup(createElement(ChatMarkdown, { text })));
      expect(anchors, text).toEqual([{ href: expectedHref, text: expectedHref }]);
    }
  });

  it("handles mailto, nested ASCII parens, table cells, strong text, and rejects invalid or attached URLs", () => {
    const text = [
      "联系user@example.com）或<mailto:team@example.com>（说明）",
      "邮箱user@www.example.com中文 与 嵌套https://a.com/www.b.com）",
      "维基（https://en.wikipedia.org/wiki/Foo_(a_(b))中文",
      "**（https://example.com/bold）**",
      "| 列 |\n| --- |\n| 链接（https://example.com/cell） |",
      "无效主机 https://中文 不应成链",
    ].join("\n\n");
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(anchorsOf(html)).toEqual([
      { href: "mailto:user@example.com", text: "user@example.com" },
      { href: "mailto:team@example.com", text: "mailto:team@example.com" },
      { href: "mailto:user@www.example.com", text: "user@www.example.com" },
      { href: "https://a.com/www.b.com", text: "https://a.com/www.b.com" },
      { href: "https://en.wikipedia.org/wiki/Foo_(a_(b))", text: "https://en.wikipedia.org/wiki/Foo_(a_(b))" },
      { href: "https://example.com/bold", text: "https://example.com/bold" },
      { href: "https://example.com/cell", text: "https://example.com/cell" },
    ]);
  });

  it("enables GitHub ref chips inside full-width parens in ChatMarkdown and splits cleanly in AgentDocumentMarkdown", () => {
    const chatHtml = renderToStaticMarkup(createElement(ChatMarkdown, { text: "参见（https://github.com/org/repo/pull/123）" }));
    const doc = new DOMParser().parseFromString(chatHtml, "text/html");
    const link = doc.querySelector('a[data-github-ref="pull"]');
    expect(link?.getAttribute("href")).toBe("https://github.com/org/repo/pull/123");

    const agentHtml = renderToStaticMarkup(createElement(AgentDocumentMarkdown, { markdown: "参考（https://example.com/docテスト）" }));
    expect(new DOMParser().parseFromString(agentHtml, "text/html").body.textContent).toBe("参考（https://example.com/docテスト）");
    expect(agentHtml).toContain("<span>https://example.com/doc</span>");
  });
});
