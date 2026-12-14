import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatMarkdown } from "@/components/ChatMarkdown";
import { parseInlineCodeHttpUrl } from "./inline-code-urls";

const render = (text: string) => renderToStaticMarkup(createElement(ChatMarkdown, { text }));

describe("parseInlineCodeHttpUrl", () => {
  it("accepts real http(s) URLs including GitHub repos, localhost, IPs, and host:port", () => {
    expect(parseInlineCodeHttpUrl("https://github.com/MashellHan/cs16-arena")).toBe("https://github.com/MashellHan/cs16-arena");
    expect(parseInlineCodeHttpUrl("  https://github.com/yohimik/webxash3d-fwgs  ")).toBe("https://github.com/yohimik/webxash3d-fwgs");
    expect(parseInlineCodeHttpUrl("http://localhost:8799/api/health")).toBe("http://localhost:8799/api/health");
    expect(parseInlineCodeHttpUrl("http://127.0.0.1:8799/api/health?x=1#top")).toBe("http://127.0.0.1:8799/api/health?x=1#top");
    expect(parseInlineCodeHttpUrl("http://[::1]:8799/status")).toBe("http://[::1]:8799/status");
    expect(parseInlineCodeHttpUrl("http://homeserver:8799/pair")).toBe("http://homeserver:8799/pair");
    expect(parseInlineCodeHttpUrl("https://shop.test/item/$5")).toBe("https://shop.test/item/$5");
  });

  it("rejects non-http schemes, commands, templates, and truncated placeholders", () => {
    for (const sample of [
      "",
      "xash3d-fwgs",
      "javascript:alert(1)",
      "file:///Users/maus/report.md",
      "https://...",
      "https://github.com/org/repo…",
      "https://api.example.com/users/{id}",
      "https://api.example.com/<token>",
      "curl https://github.com/MashellHan/cs16-arena",
      "https://foo",
      "https://a..b.com/path",
    ]) {
      expect(parseInlineCodeHttpUrl(sample), sample).toBeNull();
    }
  });
});

describe("ChatMarkdown clickable inline-code URLs", () => {
  it("turns backticked http(s) URLs into clickable external links while keeping the code chip", () => {
    const html = render(
      "- Repo: `https://github.com/MashellHan/cs16-arena`\n- Package: `xash3d-fwgs`",
    );
    expect(html).toContain('href="https://github.com/MashellHan/cs16-arena"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('<code dir="ltr" class="ui-code-chip break-words [unicode-bidi:isolate]">https://github.com/MashellHan/cs16-arena</code></a>');
    expect(html).not.toContain('href="xash3d-fwgs"');
    expect(html).toContain('<code dir="ltr" class="ui-code-chip break-words [unicode-bidi:isolate]">xash3d-fwgs</code>');
  });

  it("does not double-wrap a backticked URL that is already inside an explicit Markdown link", () => {
    const html = render("[`https://example.test/label`](https://example.test/target)");
    expect(html).toContain('href="https://example.test/target"');
    expect(html).not.toContain('href="https://example.test/label"');
    expect(html.match(/<a /g)).toHaveLength(1);
  });

  it("keeps fenced code blocks and template URLs unlinked", () => {
    const html = render("```\nhttps://github.com/MashellHan/cs16-arena\n```\n\n`https://api.example.test/{id}`");
    expect(html).not.toContain("href=");
  });

  it("preserves backticked GitHub PR URLs as full code-chip links instead of rewriting their text", () => {
    const html = render("PR: `https://github.com/a/app/pull/7`");
    expect(html).toContain('href="https://github.com/a/app/pull/7"');
    expect(html).toContain(">https://github.com/a/app/pull/7</code></a>");
    expect(html).not.toContain("data-github-ref");
  });
});
