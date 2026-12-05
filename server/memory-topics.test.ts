import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  extractInlineWikilinks,
  mergeTopicText,
  normalizeTopicSlug,
  parseTopicHeader,
  readTopicHead,
  renderTopicIndex,
  TOPIC_INDEX_MAX_CHARS,
  TOPIC_INDEX_MAX_TOPICS,
  TOPIC_MAX_ENTITIES,
  TOPIC_MAX_LINKS,
  topicBody,
  topicWords,
  type TopicHeader,
} from "./memory-topics.ts";

const dirs: string[] = [];

function makeTempFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-memory-topics-"));
  dirs.push(dir);
  const filePath = join(dir, name);
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("normalizeTopicSlug", () => {
  it("strips memory/ prefix, .md suffix, punctuation, and caps length at 40", () => {
    expect(normalizeTopicSlug("  Memory/Build_Pipeline.MD  ")).toBe("build-pipeline");
    expect(normalizeTopicSlug("API & Auth (v2)!!!")).toBe("api-auth-v2");
    expect(normalizeTopicSlug("项目 计划 / Q4")).toBe("项目-计划-q4");
    expect(normalizeTopicSlug("a".repeat(60))).toBe("a".repeat(40));
  });

  it("rejects empty, punctuation-only, and reserved archive/memory slugs", () => {
    expect(normalizeTopicSlug("")).toBeNull();
    expect(normalizeTopicSlug("   ---   ")).toBeNull();
    expect(normalizeTopicSlug("memory/archive.md")).toBeNull();
    expect(normalizeTopicSlug("ARCHIVE")).toBeNull();
    expect(normalizeTopicSlug("memory")).toBeNull();
    expect(normalizeTopicSlug("memory/memory.md")).toBeNull();
  });
});

describe("extractInlineWikilinks", () => {
  it("extracts normalized unique wikilinks, supports display labels, skips reserved targets, and caps at 2x TOPIC_MAX_LINKS", () => {
    const text = [
      "See [[Memory/Deploy Guide.md|Deploy]] and [[deploy-guide]] again.",
      "Ignore [[archive]] and [[memory]] and [[bad\nline]].",
      "Keep [[Release Notes|v1.2]] and [[项目计划]].",
    ].join(" ");
    expect(extractInlineWikilinks(text)).toEqual(["deploy-guide", "release-notes", "项目计划"]);

    const many = Array.from({ length: TOPIC_MAX_LINKS * 3 }, (_, i) => `[[topic-${i}]]`).join(" ");
    const extracted = extractInlineWikilinks(many);
    expect(extracted).toHaveLength(TOPIC_MAX_LINKS * 2);
    expect(extracted[0]).toBe("topic-0");
    expect(extracted.at(-1)).toBe(`topic-${TOPIC_MAX_LINKS * 2 - 1}`);
  });
});

describe("parseTopicHeader", () => {
  it("parses frontmatter fields across inline bracket, comma-separated, and bullet list formats with CRLF", () => {
    const raw = [
      "# Ignored Fallback Heading",
      "---",
      'title: "Deployment Runbook"',
      "description: 'How services ship to production'",
      "aliases: [deploy, 'ship-it', deploy]",
      "tags: ops, release",
      "links:",
      "  - memory/ci-pipeline.md",
      "  - archive",
      "  - CI Pipeline",
      "  - rollback-plan",
      "entities:",
      '  - "GitHub Actions"',
      "  - Kubernetes",
      "  - Kubernetes",
      "updated: 2026-12-05T01:00:00Z",
      "---",
      "Body text",
    ].join("\r\n");

    expect(parseTopicHeader(raw)).toEqual({
      title: "Deployment Runbook",
      description: "How services ship to production",
      aliases: ["deploy", "ship-it", "ops", "release"],
      links: ["ci-pipeline", "rollback-plan"],
      entities: ["GitHub Actions", "Kubernetes"],
      updated: "2026-12-05T01:00",
    });
  });

  it("falls back to leading markdown heading when frontmatter or frontmatter title is absent", () => {
    expect(parseTopicHeader("\n\n# Weekly Sync\nNotes here")).toEqual({
      aliases: [],
      title: "Weekly Sync",
    });

    const withoutTitle = ["# Heading Title", "---", "aliases: [sync]", "---", "Body"].join("\n");
    expect(parseTopicHeader(withoutTitle)).toEqual({
      aliases: ["sync"],
      title: "Heading Title",
    });

    expect(parseTopicHeader("Plain notes without heading or frontmatter")).toEqual({
      aliases: [],
    });
  });

  it("enforces field length and collection caps", () => {
    const longTitle = "T".repeat(200);
    const aliases = Array.from({ length: 15 }, (_, i) => `alias-${i}-${"x".repeat(40)}`).join(", ");
    const links = Array.from({ length: 12 }, (_, i) => `link-${i}`).join(", ");
    const entities = Array.from({ length: 16 }, (_, i) => `entity-${i}-${"e".repeat(70)}`).join(", ");
    const raw = [
      "---",
      `title: ${longTitle}`,
      `aliases: [${aliases}]`,
      `links: [${links}]`,
      `entities: [${entities}]`,
      "---",
    ].join("\n");

    const parsed = parseTopicHeader(raw);
    expect(parsed.title).toHaveLength(160);
    expect(parsed.aliases).toHaveLength(12);
    expect(parsed.aliases.every((alias) => alias.length <= 40)).toBe(true);
    expect(parsed.links).toHaveLength(TOPIC_MAX_LINKS);
    expect(parsed.entities).toHaveLength(TOPIC_MAX_ENTITIES);
    expect(parsed.entities?.every((entity) => entity.length <= 60)).toBe(true);
  });
});

describe("topicWords and topicBody", () => {
  it("extracts lowercase unique searchable words with CJK length >= 2 and Latin length >= 3", () => {
    const header: TopicHeader = {
      title: "AI CI/CD Pipeline",
      description: "Go to 部署流程 in AWS",
      aliases: ["ops", "a", "发布"],
      entities: ["GitHub", "中"],
    };
    const words = topicWords("release_guide.md", header);
    expect(words).toEqual(
      expect.arrayContaining(["release", "guide", "pipeline", "部署流程", "aws", "ops", "发布", "github"]),
    );
    expect(words).not.toContain("ai");
    expect(words).not.toContain("ci");
    expect(words).not.toContain("cd");
    expect(words).not.toContain("go");
    expect(words).not.toContain("to");
    expect(words).not.toContain("in");
    expect(words).not.toContain("a");
    expect(words).not.toContain("中");
  });

  it("strips leading headings and frontmatter in topicBody", () => {
    const withFrontmatter = "# Heading\n---\ntitle: Test\n---\n\n  First line\nSecond line  \n";
    expect(topicBody(withFrontmatter)).toBe("First line\nSecond line");

    const withoutFrontmatter = "\n# Heading\n## Subheading\nActual body\n";
    expect(topicBody(withoutFrontmatter)).toBe("Actual body");
  });
});

describe("readTopicHead", () => {
  it("reads up to 2048 bytes from a file and returns empty string for missing paths", () => {
    const smallPath = makeTempFile("small.md", "---\ntitle: Small\n---\nHello");
    expect(readTopicHead(smallPath)).toBe("---\ntitle: Small\n---\nHello");

    const bigContent = "A".repeat(2048) + "B".repeat(500);
    const bigPath = makeTempFile("big.md", bigContent);
    const head = readTopicHead(bigPath);
    expect(head).toHaveLength(2048);
    expect(head).toBe("A".repeat(2048));

    expect(readTopicHead(join(tmpdir(), "definitely-missing-memory-topic-file.md"))).toBe("");
  });
});

describe("renderTopicIndex", () => {
  it("returns empty string for empty list and sorts alphabetically with archive.md last", () => {
    expect(renderTopicIndex([])).toBe("");

    const output = renderTopicIndex([
      { name: "archive.md", header: { title: "Custom Archive", aliases: [] } },
      { name: "zeta.md", header: { title: "Zeta", description: "Last topic", aliases: ["z1", "z2"] } },
      { name: "alpha.md", header: { title: "Alpha\nTitle", aliases: [] } },
    ]);

    expect(output).toBe(
      [
        "- memory/alpha.md — Alpha Title",
        "- memory/zeta.md — Zeta — Last topic (also: z1, z2)",
        "- memory/archive.md — older notes moved out of MEMORY.md, kept for the record",
      ].join("\n"),
    );
  });

  it("caps rendered lines by TOPIC_INDEX_MAX_TOPICS and TOPIC_INDEX_MAX_CHARS with an omitted summary", () => {
    const manyTopics = Array.from({ length: TOPIC_INDEX_MAX_TOPICS + 5 }, (_, i) => ({
      name: `t-${String(i).padStart(2, "0")}.md`,
      header: { aliases: [] },
    }));
    const topicCapped = renderTopicIndex(manyTopics).split("\n");
    expect(topicCapped).toHaveLength(TOPIC_INDEX_MAX_TOPICS + 1);
    expect(topicCapped.at(-1)).toBe("- …and 5 more in memory/");

    const verboseTopics = Array.from({ length: 20 }, (_, i) => ({
      name: `topic-${String(i).padStart(2, "0")}.md`,
      header: { title: "X".repeat(120), description: "Y".repeat(120), aliases: [] },
    }));
    const charCapped = renderTopicIndex(verboseTopics);
    const charLines = charCapped.split("\n");
    expect(charLines.at(-1)).toMatch(/^- …and \d+ more in memory\/$/);
    const keptLength = charLines.slice(0, -1).reduce((sum, line) => sum + line.length + 1, 0);
    expect(keptLength).toBeLessThanOrEqual(TOPIC_INDEX_MAX_CHARS);
  });
});

describe("mergeTopicText", () => {
  it("creates frontmatter and body when existing text is null or blank", () => {
    const created = mergeTopicText(null, {
      title: "Release Checklist",
      aliases: ["release", "release", "ship"],
      links: ["Memory/CI.md", "archive", "ci"],
      entities: ["  GitHub  ", "GitHub", ""],
      updated: "2026-12-05",
      lines: ["- Verify tests", "- Tag build"],
    });

    expect(created).toBe(
      [
        "---",
        "title: Release Checklist",
        "aliases: [release, ship]",
        "links: [ci]",
        "entities: [GitHub]",
        "updated: 2026-12-05",
        "---",
        "",
        "- Verify tests",
        "- Tag build",
        "",
      ].join("\n"),
    );

    expect(
      mergeTopicText("   \n\t ", {
        title: "Empty Start",
        aliases: [],
        lines: ["- Fresh"],
      }),
    ).toBe("---\ntitle: Empty Start\n---\n\n- Fresh\n");
  });

  it("prepends frontmatter to existing plain markdown while keeping its heading title", () => {
    const merged = mergeTopicText("# Existing Heading\nOld note", {
      title: "Fallback Title",
      aliases: ["note"],
      links: ["related-topic"],
      lines: ["- New note"],
    });

    expect(merged).toBe(
      [
        "---",
        "title: Existing Heading",
        "aliases: [note]",
        "links: [related-topic]",
        "---",
        "",
        "# Existing Heading",
        "Old note",
        "- New note",
        "",
      ].join("\n"),
    );
  });

  it("merges new aliases, links, entities, and updated date into existing frontmatter and skips redundant edits", () => {
    const existing = [
      "# Top Heading",
      "---",
      "title: Infra",
      "aliases:",
      "  - Ops",
      "  - infra",
      "updated: 2026-12-01",
      "---",
      "",
      "- Existing bullet",
      "",
    ].join("\n");

    const unchanged = mergeTopicText(existing, {
      title: "Infra",
      aliases: ["ops"],
      updated: "2026-12-01",
      lines: [],
    });
    expect(unchanged).toBe(existing);

    const updated = mergeTopicText(existing, {
      title: "Infra",
      aliases: ["ops", "platform"],
      links: ["deploy-guide"],
      entities: ["Terraform"],
      updated: "2026-12-05",
      lines: ["- Added Terraform state note"],
    });

    expect(updated).toBe(
      [
        "# Top Heading",
        "---",
        "title: Infra",
        "aliases: [Ops, infra, platform]",
        "updated: 2026-12-05",
        "links: [deploy-guide]",
        "entities: [Terraform]",
        "---",
        "",
        "- Existing bullet",
        "- Added Terraform state note",
        "",
      ].join("\n"),
    );
  });

  it("respects collection caps when merging into existing frontmatter", () => {
    const existingLinks = Array.from({ length: TOPIC_MAX_LINKS - 1 }, (_, i) => `old-${i}`);
    const existing = [
      "---",
      "title: Capped",
      `links: [${existingLinks.join(", ")}]`,
      "---",
      "",
      "Body",
      "",
    ].join("\n");

    const merged = mergeTopicText(existing, {
      title: "Capped",
      aliases: [],
      links: ["new-1", "new-2", "new-3"],
      lines: [],
    });
    const parsed = parseTopicHeader(merged);
    expect(parsed.links).toHaveLength(TOPIC_MAX_LINKS);
    expect(parsed.links).toContain("new-1");
    expect(parsed.links).not.toContain("new-2");
  });
});
