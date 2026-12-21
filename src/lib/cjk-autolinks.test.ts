// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fromMarkdown } from "mdast-util-from-markdown";
import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vitest";
import { AgentDocumentMarkdown } from "@/components/AgentDocumentMarkdown";
import { ChatMarkdown } from "@/components/ChatMarkdown";
import { remarkCjkAutolinks } from "./cjk-autolinks";

function extractAnchors(html: string): Array<{ href: string; text: string }> {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return [...doc.querySelectorAll("a")].map((a) => ({ href: a.getAttribute("href") ?? "", text: a.textContent ?? "" }));
}

describe("remarkCjkAutolinks", () => {
  it("splits glued bare URLs across full-width parentheses and Chinese prose in ChatMarkdown", () => {
    const text = "直接刷新线上 Portal（https://aka.ms/copilot-safety）或本地预览（http://127.0.0.1:7055/analysis?report=dim-user-age-alignment-2026-12-21）即可看到效果。";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(extractAnchors(html)).toEqual([
      { href: "https://aka.ms/copilot-safety", text: "https://aka.ms/copilot-safety" },
      { href: "http://127.0.0.1:7055/analysis?report=dim-user-age-alignment-2026-12-21", text: "http://127.0.0.1:7055/analysis?report=dim-user-age-alignment-2026-12-21" },
    ]);
    expect(new DOMParser().parseFromString(html, "text/html").body.textContent).toBe(text);
  });

  it("stops bare URLs at CJK characters and common full-width punctuation marks", () => {
    const cases: Array<[string, string]> = [
      ["看https://example.com/a中文结尾", "https://example.com/a"],
      ["地址https://example.com/b。", "https://example.com/b"],
      ["地址https://example.com/c，继续", "https://example.com/c"],
      ["地址https://example.com/d、列表", "https://example.com/d"],
      ["说明：https://example.com/e：附注", "https://example.com/e"],
      ["《https://example.com/f》", "https://example.com/f"],
      ["【https://example.com/g】", "https://example.com/g"],
      ["“https://example.com/h”", "https://example.com/h"],
      ["https://example.com/i—破折号", "https://example.com/i"],
      ["https://example.com/j…省略", "https://example.com/j"],
      ["访问www.example.com/k）说明", "http://www.example.com/k"],
    ];
    for (const [text, expectedHref] of cases) {
      const anchors = extractAnchors(renderToStaticMarkup(createElement(ChatMarkdown, { text })));
      expect(anchors, text).toHaveLength(1);
      expect(anchors[0]?.href, text).toBe(expectedHref);
      expect(anchors[0]?.text, text).not.toMatch(/[）》。，、：】”’—…\u4e00-\u9fff]/);
    }
  });

  it("preserves explicit Markdown links, code spans/blocks, balanced ASCII parens, percent-encoding, and query/hash", () => {
    const text = [
      "[查看（详情）](https://example.com/a)",
      "[中文](https://example.com/路径)",
      "[https://example.com/路径](https://example.com/路径)",
      "```\nhttps://aka.ms/copilot-safety）中文\n```",
      "`curl https://aka.ms/copilot-safety）中文`",
      "百科（https://en.wikipedia.org/wiki/Foo_(bar)）和编码（https://example.com/%E4%B8%AD%E6%96%87?a=1#top）结束",
    ].join("\n\n");
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(extractAnchors(html)).toEqual([
      { href: "https://example.com/a", text: "查看（详情）" },
      { href: "https://example.com/%E8%B7%AF%E5%BE%84", text: "中文" },
      { href: "https://example.com/%E8%B7%AF%E5%BE%84", text: "https://example.com/路径" },
      { href: "https://en.wikipedia.org/wiki/Foo_(bar)", text: "https://en.wikipedia.org/wiki/Foo_(bar)" },
      { href: "https://example.com/%E4%B8%AD%E6%96%87?a=1#top", text: "https://example.com/%E4%B8%AD%E6%96%87?a=1#top" },
    ]);
    expect(html).toContain("curl https://aka.ms/copilot-safety）中文</code>");

    const data: { micromarkExtensions?: unknown[]; fromMarkdownExtensions?: unknown[] } = {};
    remarkGfm.call({ data: () => data }, { singleTilde: false });
    const tree = fromMarkdown("`https://aka.ms/copilot-safety）中文`", {
      extensions: data.micromarkExtensions as never,
      mdastExtensions: data.fromMarkdownExtensions as never,
    });
    remarkCjkAutolinks()(tree as never);
    const para = tree.children[0] as { children?: Array<{ type: string; value?: string }> };
    expect(para.children).toEqual([expect.objectContaining({ type: "inlineCode", value: "https://aka.ms/copilot-safety）中文" })]);
  });

  it("applies the same CJK autolink boundary splitting in AgentDocumentMarkdown", () => {
    const text = "参见（https://aka.ms/copilot-safety）或（http://127.0.0.1:7055/analysis?k=1）结束。";
    const html = renderToStaticMarkup(createElement(AgentDocumentMarkdown, { markdown: text }));
    expect(new DOMParser().parseFromString(html, "text/html").body.textContent).toBe(text);
    expect(html).not.toContain("(https://aka.ms/copilot-safety）");
    expect(html).toContain("<span>https://aka.ms/copilot-safety</span>");
    expect(html).toContain("<span>http://127.0.0.1:7055/analysis?k=1</span>");
  });
});
